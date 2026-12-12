import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { maxRightsBytes, maxRuleBytes, parseRights, parseRule, predicateSignature } from "./documents.mjs";
import { isFullObjectId } from "./git-object.mjs";

const exec = promisify(execFile);
const iconFile = /^icons\/([a-z0-9]+(?:-[a-z0-9]+)*)\.(jpg|jpeg|png|webp|avif)$/i;
const ruleFile = /^rules\/([a-z0-9]+(?:-[a-z0-9]+)*)\.yaml$/;
const rightsFile = /^rights\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/;
const areas = ["icons", "rules", "rights"];

/** Execute Git with separate arguments and a bounded output buffer. */
const git = async (cwd, args, maxBuffer = 8 * 1024 * 1024) => {
    const { stdout } = await exec("git", args, { cwd, encoding: "buffer", maxBuffer });
    return stdout;
};

/** Collect paths from every PR commit and index the entries at its current head. */
const getChanges = async (cwd, base, head) => {
    if (!isFullObjectId(base) || !isFullObjectId(head))
        throw new Error("Catalogue validation requires full commit IDs");

    // Merging upstream introduces its files relative to the first parent only.
    // Inspect contributions and resolutions unique to the merge instead.
    const [changes, tree] = await Promise.all([
        git(cwd, [
            "log", "--format=", "--name-only", "-z", "--full-history", "--diff-merges=combined",
            "--no-renames", "--no-ext-diff", "--no-textconv", `${base}..${head}`, "--", ...areas,
        ]),
        git(cwd, ["ls-tree", "-r", "-t", "-l", "-z", "--full-tree", head, "--", ...areas]),
    ]);

    const entries = new Map();
    for (const row of tree.toString("utf8").split("\0").filter(Boolean)) {
        const tab = row.indexOf("\t");
        const [mode, type, object, bytes] = row.slice(0, tab).trim().split(/\s+/);
        entries.set(row.slice(tab + 1), { mode, type, object, bytes: Number(bytes) });
    }
    const touched = new Set(changes.toString("utf8").split("\0").filter(Boolean).sort());

    return { entries, touched };
};

/** Extract a lower-case rule ID from a supported catalogue path. */
const idFor = (path, pattern) => {
    const id = pattern.exec(path)?.[1];
    if (id && id.length <= 100 && id === id.toLowerCase()) return id;
};

/** Read only regular bounded Git blobs, without checking PR paths out. */
const readBlob = async (cwd, entry, path, limit) => {
    if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode))
        return { message: `Replace ${path} with a regular file.` };
    if (entry.bytes > limit)
        return { message: `Reduce ${path} to at most ${limit.toLocaleString("en-US")} bytes.` };

    return { bytes: await git(cwd, ["cat-file", "blob", entry.object], limit + 1) };
};

/** Keep raw matching conditions out of the local signature cache. */
const digestPredicate = (rule) => createHash("sha256").update(predicateSignature(rule)).digest("hex");

/** Compare changed predicates with valid rules in the final catalogue. */
const findDuplicatePredicates = async ({ entries, touched, read, signatures }, changedPredicates) => {
    if (changedPredicates.size === 0) return [];

    // Keep an unchanged reference for each changed signature so issues point to contributor files.
    const existingPredicates = new Map();
    for (const [path, entry] of entries) {
        if (touched.has(path) || !idFor(path, ruleFile)) continue;

        // Local runs can reuse a digest for the same unchanged Git blob.
        let signature = signatures?.get(entry.object);
        if (!signature) {
            const { bytes } = await read(path, maxRuleBytes);
            if (!bytes) continue;

            const { value } = parseRule(bytes);
            if (!value) continue;

            signature = digestPredicate(value);
            if (entry.object) signatures?.set(entry.object, signature);
        }
        if (!changedPredicates.has(signature) || existingPredicates.has(signature)) continue;

        existingPredicates.set(signature, path);
        if (existingPredicates.size === changedPredicates.size) break;
    }

    const issues = [];
    for (const [signature, paths] of changedPredicates) {
        const existing = existingPredicates.get(signature);
        for (const [index, path] of paths.entries()) {
            const other = existing ?? paths[index === 0 ? 1 : 0];
            if (!other) continue;

            issues.push({
                path,
                message: `This rule duplicates the priority and matching conditions in ${other}. Update the existing rule or give this one distinct conditions.`,
            });
        }
    }

    return issues;
};

/** Validate catalogue data from the current PR and plan atomic icon replacements. */
export const planCatalogue = async ({ base, head, cwd }) => {
    const { entries, touched } = await getChanges(cwd, base, head);
    return validateEntries({
        entries, touched,
        read: (path, limit) => readBlob(cwd, entries.get(path), path, limit),
        includeContent: true,
    });
};

/** Apply the same submission checks to Git blobs and local files without writing artwork. */
export const validateEntries = async (source) => {
    const { entries, touched, read, includeContent } = source;
    const issues = [];
    const updates = [];
    const counts = { icons: 0, rules: 0, rights: 0 };
    const currentIcons = new Map();
    const auditedRights = new Set();
    const changedPredicates = new Map();

    // Keep every icon path for an ID visible before considering a JPEG rename.
    for (const path of entries.keys()) {
        const id = idFor(path, iconFile);
        if (!id) continue;
        if (!currentIcons.has(id)) currentIcons.set(id, []);
        currentIcons.get(id).push(path);
    }

    /** Validate provenance once even when both the icon and its rights file changed. */
    const auditRights = async (path) => {
        if (auditedRights.has(path)) return;

        auditedRights.add(path);
        counts.rights += 1;
        const rights = await read(path, maxRightsBytes);
        if (rights.message) {
            issues.push({ path, message: rights.message });
            return;
        }

        issues.push(...parseRights(rights.bytes).issues.map((issue) => ({ path, ...issue })));
    };

    /** Check the links before evaluating or modifying the uploaded image. */
    const inspectIcon = async (path) => {
        const id = idFor(path, iconFile);
        if (!id) {
            issues.push({
                path,
                message: "Use icons/<rule-id>.{jpg,jpeg,png,webp,avif} with a lowercase, hyphenated rule ID.",
            });
            return;
        }

        counts.icons += 1;
        const rule = `rules/${id}.yaml`;
        const rights = `rights/${id}.json`;
        if (!entries.has(rule))
            issues.push({ path, message: `Add ${rule} with the same rule ID as this icon.` });
        else if (!["100644", "100755"].includes(entries.get(rule).mode))
            issues.push({ path: rule, message: `Replace ${rule} with a regular YAML file for this icon.` });

        if (entries.has(rights))
            await auditRights(rights);
        else
            issues.push({ path, message: `Add ${rights} with the icon's source and owner.` });

        const target = `icons/${id}.jpg`;
        const duplicates = currentIcons.get(id).filter((candidate) => candidate !== path);
        if (duplicates.length > 0) {
            issues.push({
                path,
                message: `Keep one icon for ${id}. This file conflicts with ${duplicates.join(", ")}.`,
            });
            return;
        }

        if (source.auditIcon) {
            const message = await source.auditIcon(path, read);
            if (message) issues.push({ path, message });
            return;
        }

        const { IconInputError, maxIconBytes, prepareIcon } = await import("./image.mjs");
        const image = await read(path, maxIconBytes);
        if (image.message) {
            issues.push({ path, message: image.message });
            return;
        }

        let prepared;
        try {
            prepared = await prepareIcon(image.bytes);
        } catch (error) {
            if (!(error instanceof IconInputError)) throw error;

            issues.push({ path, message: error.message });
            return;
        }

        if (!prepared.output && path === target) return;

        const output = prepared.output ?? image.bytes;
        updates.push({
            path,
            target,
            ...(includeContent ? { content: output.toString("base64") } : {}),
            width: prepared.width,
            height: prepared.height,
            beforeBytes: image.bytes.length,
            afterBytes: output.length,
        });
    };

    for (const path of touched) {
        const entry = entries.get(path);
        if (!entry) {
            // A companion deletion can orphan an icon whose pixels did not change.
            const id = idFor(path, ruleFile) ?? idFor(path, rightsFile);
            const linked = currentIcons.get(id);
            if (linked?.length && !linked.some((icon) => touched.has(icon))) {
                issues.push({
                    path,
                    message: `Restore ${path} or remove the linked icon ${linked[0]}.`,
                });
            }
            continue;
        }

        const area = path.split("/")[0];
        if (area === "icons") {
            await inspectIcon(path);
            continue;
        }

        const isRule = area === "rules";
        const id = idFor(path, isRule ? ruleFile : rightsFile);
        if (!id) {
            const extension = isRule ? "yaml" : "json";
            issues.push({
                path,
                message: `Use ${area}/<rule-id>.${extension} with a lowercase, hyphenated rule ID.`,
            });
            continue;
        }

        if (!isRule) {
            await auditRights(path);
            continue;
        }

        counts.rules += 1;
        const rule = await read(path, maxRuleBytes);
        if (rule.message) {
            issues.push({ path, message: rule.message });
            continue;
        }

        const { issues: schemaIssues, value } = parseRule(rule.bytes);
        issues.push(...schemaIssues.map((issue) => ({ path, ...issue })));
        if (!value) continue;

        const signature = digestPredicate(value);
        if (!changedPredicates.has(signature)) changedPredicates.set(signature, []);
        changedPredicates.get(signature).push(path);
    }

    issues.push(...await findDuplicatePredicates(source, changedPredicates));

    return { issues, updates, counts };
};
