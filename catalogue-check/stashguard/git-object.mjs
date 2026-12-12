/** Accepts complete SHA-1 and SHA-256 Git object IDs in their standard hexadecimal form. */
export const isFullObjectId = (value) => typeof value === "string"
    && (value.length === 40 || value.length === 64) && !/[^0-9a-f]/.test(value);
