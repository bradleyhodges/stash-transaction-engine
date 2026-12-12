import { lstat, readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import sharp from "sharp";
import { parseDocument } from "yaml";
import { ruleDocumentSchema } from "./schema.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

/** Reads a bounded regular file, rejecting symlinks and oversized input. */
const readBounded = async (path, limit) => {
    const info = await lstat(path);
    if (!info.isFile() || info.size > limit) throw new Error(`Invalid file: ${path}`);

    return readFile(path);
};

/** Lists optional artwork while preserving real filesystem errors. */
const artworkNames = async () => {
    try {
        return await readdir(resolve(root, "icons"));
    } catch (error) {
        if (error.code !== "ENOENT") throw error;

        return [];
    }
};

/** Canonicalizes objects for key-order independent duplicate predicate checks. */
const canonicalize = (value) => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value === null || typeof value !== "object") return value;

    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
};

const ids = new Set();
const predicates = new Map();
const names = (await readdir(resolve(root, "rules"))).sort();
if (names.length > 10_000) throw new Error("Too many catalogue rules");

// Parse authoring data using the same validator and RE2 syntax as Stash
for (const name of names) {
    if (name.length > 105 || !/^[a-z0-9]+(?:-[a-z0-9]+)*\.yaml$/.test(name))
        throw new Error(`Invalid rule filename: ${name}`);

    const bytes = await readBounded(resolve(root, "rules", name), 65_536);
    const document = parseDocument(bytes.toString("utf8"), {
        schema: "core", version: "1.2", uniqueKeys: true, merge: false, resolveKnownTags: false,
    });
    if (document.errors.length || document.warnings.length) throw new Error(`Invalid rule YAML: ${name}`);

    const rule = ruleDocumentSchema.parse(document.toJS({maxAliasCount: 0}));
    const signature = JSON.stringify(canonicalize({priority: rule.priority, match: rule.match}));
    const other = predicates.get(signature);
    if (other) throw new Error(`Duplicate matching predicate: ${other} and ${name}`);

    predicates.set(signature, name);
    ids.add(name.slice(0, -5));
}

// Decode artwork and require documented provenance before review
for (const name of await artworkNames()) {
    if (!name.endsWith(".jpg") || !ids.has(name.slice(0, -4))) throw new Error(`Unlinked artwork: ${name}`);

    const bytes = await readBounded(resolve(root, "icons", name), 131_072);
    const decoder = sharp(bytes, {limitInputPixels: 128 * 128, failOn: "warning"});
    const info = await decoder.metadata();
    if (info.format !== "jpeg" || info.width !== 128 || info.height !== 128 ||
        info.exif || info.iptc || info.xmp || (info.pages ?? 1) !== 1)
        throw new Error(`Use a metadata-free 128×128 JPEG for ${name}`);

    await decoder.raw().toBuffer();
    const rights = JSON.parse((await readBounded(resolve(root, "rights", `${name.slice(0, -4)}.json`), 4096)).toString("utf8"));
    if (!rights || typeof rights.source !== "string" || !rights.source.startsWith("https://") ||
        typeof rights.permission !== "string" || !rights.permission.trim())
        throw new Error(`Document the source and redistribution rights for ${name}`);
}

console.log(`Validated ${ids.size} merchant rules.`);
