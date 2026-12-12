import { decimal } from "./money.ts";
import { compileRegex } from "./regex.ts";
import { type Rule, ruleSchema } from "./schema.ts";

/** Provider-neutral input. Amount.value is an absolute decimal in major units. */
export interface TransactionInput {
    description?: string | null;
    amount?: {
        value?: string | number | null;
        currency?: string | null;
    } | null;
    debit?: boolean | null;
}
export type MatchResult =
    | { status: "matched"; rule: Rule }
    | { status: "unmatched" }
    | { status: "ambiguous"; ruleIds: string[] };

function normalize(text: string, caseSensitive = false) {
    const result = text.normalize("NFKC").replace(/\s+/gu, " ").trim();

    return caseSensitive ? result : result.toLowerCase();
}
function list(value: string | string[] | undefined) {
    return value === undefined
        ? []
        : typeof value === "string"
          ? [value]
          : value;
}
function compile(rule: Rule) {
    const d = rule.match.description;
    const clean = (value: string) => normalize(value, d?.case_sensitive);
    const eq = d?.eq === undefined ? undefined : clean(d.eq);
    const contains = list(d?.contains).map(clean);
    const excludes = list(d?.not_contains).map(clean);
    const regex = d?.regex === undefined ? undefined : compileRegex(d.regex);
    const a = rule.match.amount;
    const comparisons = (["eq", "gt", "gte", "lt", "lte"] as const).flatMap(
        (op) => {
            const value = a?.[op];
            if (value === undefined) return [];
            const parsed = decimal(value);
            if (parsed === null) throw new Error("Invalid compiled decimal");

            return [{ op, value: parsed }];
        },
    );

    return (
        input: TransactionInput,
        currency: string | undefined,
        value: bigint | null,
    ) => {
        if (rule.match.debit !== undefined && input.debit !== rule.match.debit)
            return false;
        if (d) {
            if (
                typeof input.description !== "string" ||
                input.description.length > 4096
            )
                return false;
            const text = clean(input.description);
            if (!text || (eq !== undefined && text !== eq)) return false;
            if (
                !contains.every((part) => text.includes(part)) ||
                excludes.some((part) => text.includes(part))
            )
                return false;
            if (regex && !regex.test(normalize(input.description, true)))
                return false;
        }
        if (a?.currency) {
            if (
                !currency ||
                (a.currency.eq && currency !== a.currency.eq) ||
                (a.currency.in && !a.currency.in.includes(currency))
            )
                return false;
        }
        if (comparisons.length) {
            if (value === null) return false;
            for (const c of comparisons) {
                if (
                    (c.op === "eq" && value !== c.value) ||
                    (c.op === "gt" && value <= c.value) ||
                    (c.op === "gte" && value < c.value) ||
                    (c.op === "lt" && value >= c.value) ||
                    (c.op === "lte" && value > c.value)
                )
                    return false;
            }
        }

        return true;
    };
}

/** Validate and compile once. Equal-priority matches never choose an arbitrary merchant. */
export function createMatcher(
    source: readonly unknown[],
): (input: TransactionInput) => MatchResult {
    if (source.length > 10000) throw new Error("Catalogue exceeds 10000 rules");
    const rules = source.map((value) => ruleSchema.parse(value));
    if (new Set(rules.map((rule) => rule.id)).size !== rules.length)
        throw new Error("Duplicate rule ID");
    const compiled = rules
        .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
        .map((rule) => ({ rule, matches: compile(rule) }));

    return (input) => {
        if (!input || typeof input !== "object" || Array.isArray(input))
            return { status: "unmatched" };

        // Normalize only the bounded transaction amount once, even for a large catalogue.
        const rawCurrency = input.amount?.currency;
        const currency =
            typeof rawCurrency === "string" && rawCurrency.length === 3
                ? rawCurrency.toUpperCase()
                : undefined;
        const value = decimal(input.amount?.value);
        let winner: Rule | undefined;
        const ids: string[] = [];
        for (const entry of compiled) {
            if (winner && entry.rule.priority < winner.priority) break;
            if (!entry.matches(input, currency, value)) continue;
            winner ??= entry.rule;
            ids.push(entry.rule.id);
        }
        if (ids.length > 1) return { status: "ambiguous", ruleIds: ids.sort() };

        return winner
            ? { status: "matched", rule: winner }
            : { status: "unmatched" };
    };
}
