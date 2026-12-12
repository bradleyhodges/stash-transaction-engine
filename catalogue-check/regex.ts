import { RE2JS } from "re2js";

/** Compile portable, non-backtracking RE2 syntax; regex flags never inherit text settings. */
export function compileRegex(
    value: string | { pattern: string; flags?: string },
) {
    const pattern = typeof value === "string" ? value : value.pattern;
    const flags = typeof value === "string" ? "" : (value.flags ?? "");
    const bits =
        (flags.includes("i") ? RE2JS.CASE_INSENSITIVE : 0) |
        (flags.includes("m") ? RE2JS.MULTILINE : 0) |
        (flags.includes("s") ? RE2JS.DOTALL : 0);

    return RE2JS.compile(pattern, bits);
}
