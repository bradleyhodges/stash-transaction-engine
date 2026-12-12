/** Compare decimal major units exactly, with a bounded 30+18 digit representation. */
export const decimal = (value: unknown): bigint | null => {
    if (typeof value !== "string" && typeof value !== "number") return null;
    if (typeof value === "string" && value.length > 49) return null;
    if (
        typeof value === "number" &&
        (!Number.isFinite(value) ||
            value < 0 ||
            value > Number.MAX_SAFE_INTEGER)
    )
        return null;
    const text = String(value);
    if (!/^(?:0|[1-9][0-9]{0,29})(?:\.[0-9]{1,18})?$/.test(text)) return null;
    const [whole = "0", fraction = ""] = text.split(".");

    return BigInt(whole + fraction.padEnd(18, "0"));
};
