import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { LineCounter, parseDocument } from "yaml";
import rightsSchema from "../../rights.schema.json" with { type: "json" };
import ruleSchema from "../../rule.schema.json" with { type: "json" };
import { ruleDocumentSchema } from "../schema.ts";

export const maxRuleBytes = 65_536;
export const maxRightsBytes = 4_096;

const utf8 = new TextDecoder("utf-8", { fatal: true });
const ajv = new Ajv2020({ allErrors: true, ownProperties: true, strictTypes: false });
addFormats(ajv, ["uri"]);

// Compile only the schemas shipped with the trusted workflow code.
const validateRuleSchema = ajv.compile(ruleSchema);
const validateRightsSchema = ajv.compile(rightsSchema);

/** Sort object keys while preserving array order in matching conditions. */
const canonicalize = (value) => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value === null || typeof value !== "object") return value;

    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
};

/** Compare rules by their priority and matching conditions, irrespective of key order. */
export const predicateSignature = ({ priority, match }) => JSON.stringify(canonicalize({ priority, match }));

/** Read the syntax tree for field positions without resolving aliases or external tags. */
const readDocument = (bytes, label, isJson) => {
    let source;
    try {
        source = utf8.decode(bytes);
    } catch {
        return { issues: [{ message: `Save the ${label} as UTF-8 text.` }] };
    }

    const lines = new LineCounter();
    let document;
    try {
        document = parseDocument(source, {
            schema: isJson ? "json" : "core",
            version: "1.2",
            lineCounter: lines,
            uniqueKeys: true,
            merge: false,
            resolveKnownTags: false,
            prettyErrors: false,
        });
    } catch (error) {
        if (!(error instanceof RangeError)) throw error;

        return { issues: [{ message: `Simplify the nesting of the ${label} document.` }] };
    }

    const syntaxErrors = [...document.errors, ...document.warnings];
    if (syntaxErrors.length > 0) {
        return {
            issues: syntaxErrors.map((error) => ({
                line: lines.linePos(error.pos[0]).line,
                message: `Fix the ${label} syntax. ${error.message}`,
            })),
        };
    }

    try {
        const value = isJson ? JSON.parse(source) : document.toJS({ maxAliasCount: 0 });
        return { document, lines, value };
    } catch (error) {
        if (isJson) {
            const offset = /\bat position (\d+) \(line \d+ column \d+\)$/.exec(error.message)?.[1];
            const line = offset === undefined ? undefined : lines.linePos(Number(offset)).line;
            return { issues: [{ line, message: "Use strict JSON syntax for the rights document." }] };
        }

        const message = error instanceof RangeError && !error.message.includes("Alias")
            ? "Simplify the nesting of the YAML rule."
            : "Write rule values directly without YAML aliases.";
        return { issues: [{ message }] };
    }
};

/** Find the field or its closest existing parent for missing properties. */
const lineFor = ({ document, lines }, path) => {
    for (let length = path.length; length > 0; length -= 1) {
        const field = document.getIn(path.slice(0, length), true);
        if (field?.range) return lines.linePos(field.range[0]).line;
    }

    return lines.linePos(document.contents?.range?.[0] ?? 0).line;
};

/** Translate schema errors to messages and one-based source lines for reviews. */
const schemaIssues = (parsed, errors) => {
    // Keep actionable failures inside a union and collapse its type alternatives.
    const alternatives = errors
        .filter((error) => error.keyword === "anyOf")
        .map(({ schemaPath }) => `${schemaPath}/`);
    const descriptive = errors.filter((error) => !["anyOf", "type"].includes(error.keyword));
    return errors
        .filter((error) => {
            if (error.keyword === "anyOf")
                return !descriptive.some((detail) => detail.schemaPath.startsWith(`${error.schemaPath}/`));
            if (error.keyword === "type")
                return !alternatives.some((prefix) => error.schemaPath.startsWith(prefix));

            return true;
        })
        .map(({ keyword, instancePath, params, message }) => {
            const path = instancePath.split("/").slice(1)
                .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
            const field = path.join(".") || "The document";
            if (keyword === "required") {
                const required = [...path, params.missingProperty].join(".");
                return { line: lineFor(parsed, path), message: `Add the required ${required} field.` };
            }
            if (keyword === "additionalProperties") {
                const extra = [...path, params.additionalProperty];
                return {
                    line: lineFor(parsed, extra),
                    message: `Remove the unsupported ${extra.join(".")} field.`,
                };
            }

            const instruction = keyword === "anyOf" ? "must use a value allowed by the schema" : message;
            return { line: lineFor(parsed, path), message: `${field} ${instruction}.` };
        });
};

/** Validate a rule against its public schema and the matching engine's constraints. */
export const parseRule = (bytes) => {
    const parsed = readDocument(bytes, "YAML", false);
    if (parsed.issues) return parsed;
    if (!validateRuleSchema(parsed.value))
        return { issues: schemaIssues(parsed, validateRuleSchema.errors) };

    const rule = ruleDocumentSchema.safeParse(parsed.value);
    if (!rule.success) {
        return {
            issues: rule.error.issues.map(({ path, message }) => ({
                line: lineFor(parsed, path),
                message: path.length > 0 ? `${path.join(".")} — ${message}` : message,
            })),
        };
    }

    return { issues: [], value: rule.data };
};

/** Validate icon provenance against the trusted rights schema. */
export const parseRights = (bytes) => {
    const parsed = readDocument(bytes, "JSON", true);
    if (parsed.issues) return parsed;
    if (!validateRightsSchema(parsed.value))
        return { issues: schemaIssues(parsed, validateRightsSchema.errors) };

    return { issues: [], value: parsed.value };
};
