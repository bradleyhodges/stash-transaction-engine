import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";

import sharp from "sharp";
import { parseDocument } from "yaml";

import { createMatcher } from "../matcher.ts";
import { ruleDocumentSchema, ruleSchema } from "../schema.ts";

/** YAML is a development input only. Reject ambiguous and executable source constructs. */
export function parseRule(id, source) {
    const document = parseDocument(source, {
        schema: "core",
        version: "1.2",
        uniqueKeys: true,
        resolveKnownTags: false,
        merge: false,
    });
    if (document.errors.length || document.warnings.length)
        throw new Error(`Invalid YAML: ${id}`);
    const data = ruleDocumentSchema.parse(document.toJS({ maxAliasCount: 0 }));

    return ruleSchema.parse({ ...data, id });
}

async function boundedFile(path, limit) {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > limit)
        throw new Error(`Invalid or oversized file: ${path}`);

    return readFile(path);
}

/** Validate every contribution and produce reproducible catalogue and image hashes. */
export async function loadCatalogue(root) {
    const rules = [];
    for (const name of (await readdir(join(root, "rules"))).sort()) {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.yaml$/.test(name))
            throw new Error(`Invalid rule filename: ${name}`);
        rules.push(
            parseRule(
                basename(name, ".yaml"),
                (await boundedFile(join(root, "rules", name), 65536)).toString(
                    "utf8",
                ),
            ),
        );
    }
    createMatcher(rules);
    const ids = new Set(rules.map((rule) => rule.id));
    const icons = {};
    const legacyIconDigests = [];
    for (const name of (await readdir(join(root, "icons"))).sort()) {
        const extension = extname(name);
        const id = basename(name, extension);
        if (!ids.has(id)) throw new Error(`Orphan icon: ${name}`);
        if (icons[id]) throw new Error(`Duplicate icon for ${id}`);
        const formats = {
            ".png": "png",
            ".jpg": "jpeg",
            ".jpeg": "jpeg",
            ".webp": "webp",
        };
        if (!formats[extension]) throw new Error(`Unsupported icon: ${name}`);
        const bytes = await boundedFile(join(root, "icons", name), 262144);
        const decoder = sharp(bytes, {
            limitInputPixels: 2048 * 2048,
            failOn: "warning",
        });
        const metadata = await decoder.metadata();
        if (
            metadata.format !== formats[extension] ||
            (metadata.pages ?? 1) !== 1 ||
            !metadata.width ||
            !metadata.height ||
            metadata.width > 2048 ||
            metadata.height > 2048
        )
            throw new Error(`Invalid icon: ${name}`);
        await decoder.raw().toBuffer();
        icons[id] = {
            filename: name,
            content_type: `image/${metadata.format}`,
            sha512: createHash("sha512").update(bytes).digest("hex"),
            base64: bytes.toString("base64"),
        };
        legacyIconDigests.push([
            id,
            createHash("sha256").update(bytes).digest("hex"),
        ]);
    }
    let manifest;
    try {
        manifest = JSON.parse(
            await readFile(join(root, "package.json"), "utf8"),
        );
    } catch (cause) {
        throw new Error("Unable to read catalogue package.json", { cause });
    }
    if (
        !manifest ||
        typeof manifest !== "object" ||
        Array.isArray(manifest) ||
        typeof manifest.version !== "string" ||
        !manifest.version.trim()
    )
        throw new Error(
            "Catalogue package.json must contain a non-empty version",
        );
    const release = manifest.version;

    // Retain the 64 hexadecimal characters accepted by existing database schemas.
    const version = createHash("sha512")
        .update(
            JSON.stringify({
                format: 2,
                release,
                rules,
                icons: Object.entries(icons).map(([id, icon]) => [
                    id,
                    icon.sha512,
                ]),
            }),
        )
        .digest()
        .subarray(0, 32)
        .toString("hex");

    // Recognize the earlier stamp only when it describes this exact content.
    const legacyVersion = createHash("sha256")
        .update(
            JSON.stringify({
                format: 1,
                release,
                rules,
                icons: legacyIconDigests,
            }),
        )
        .digest("hex");

    return { release, version, legacyVersion, rules, icons };
}
