import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import sharp from "sharp";

import { loadCatalogue, parseRule } from "../scripts/catalogue.mjs";

const source =
    "match:\n  description:\n    contains: EXAMPLE\nidentity:\n  brand: Example\n";

test("source parsing rejects duplicate keys, aliases, tags, unknown properties and IDs in YAML", () => {
    assert.equal(parseRule("example", source).id, "example");
    for (const yaml of [
        `${source}identity: {}\n`,
        `${source}priority: &p 1\nextra: *p\n`,
        source.replace("Example", "!!timestamp 2020-01-01"),
        `${source}extra: true\n`,
        `${source}id: other\n`,
    ]) {
        assert.throws(() => parseRule("example", yaml));
    }
});

test("catalogue accepts YAML without examples and checks optional icons and deterministic hashes", async () => {
    const root = await mkdtemp(join(tmpdir(), "txn-merchants-test-"));
    try {
        for (const dir of ["rules", "icons"]) await mkdir(join(root, dir));
        await writeFile(
            join(root, "package.json"),
            JSON.stringify({ version: "0.1.0" }),
        );
        await writeFile(join(root, "rules/example.yaml"), source);
        const withoutIcon = await loadCatalogue(root);
        assert.equal(withoutIcon.rules[0].id, "example");
        assert.deepEqual(withoutIcon.icons, {});
        const image = await sharp({
            create: { width: 16, height: 16, channels: 4, background: "#fff" },
        })
            .png()
            .toBuffer();
        await writeFile(join(root, "icons/example.png"), image);
        const first = await loadCatalogue(root);
        assert.equal(first.rules[0].id, "example");
        assert.equal(first.icons.example.content_type, "image/png");
        const iconDigest = createHash("sha512").update(image).digest("hex");
        assert.equal(first.icons.example.sha512, iconDigest);
        assert.equal(
            first.version,
            createHash("sha512")
                .update(
                    JSON.stringify({
                        format: 2,
                        release: first.release,
                        rules: first.rules,
                        icons: [["example", iconDigest]],
                    }),
                )
                .digest("hex")
                .slice(0, 64),
        );
        assert.equal(
            first.legacyVersion,
            createHash("sha256")
                .update(
                    JSON.stringify({
                        format: 1,
                        release: first.release,
                        rules: first.rules,
                        icons: [
                            [
                                "example",
                                createHash("sha256")
                                    .update(image)
                                    .digest("hex"),
                            ],
                        ],
                    }),
                )
                .digest("hex"),
        );
        assert.notEqual(first.version, withoutIcon.version);
        assert.equal(first.version, (await loadCatalogue(root)).version);
        await writeFile(join(root, "icons/example.png"), "not an image");
        await assert.rejects(loadCatalogue(root));
        await writeFile(join(root, "icons/example.png"), image);
        await writeFile(join(root, "icons/orphan.png"), image);
        await assert.rejects(loadCatalogue(root), /orphan/i);
        await rm(join(root, "icons/orphan.png"));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("catalogue rejects malformed manifests and missing release versions", async () => {
    const root = await mkdtemp(join(tmpdir(), "txn-merchants-manifest-"));
    try {
        for (const dir of ["rules", "icons"]) await mkdir(join(root, dir));
        for (const manifest of [
            "{",
            "null",
            "[]",
            "{}",
            '{"version":4}',
            '{"version":" "}',
        ]) {
            await writeFile(join(root, "package.json"), manifest);
            await assert.rejects(loadCatalogue(root), /package.json/);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
