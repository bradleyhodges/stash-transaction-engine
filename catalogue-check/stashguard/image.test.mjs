import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";

import { IconInputError, prepareIcon } from "./image.mjs";

/** Builds a clear off-centre mark without relying on operating-system fonts or assets. */
const artwork = (width, height, transparent = false) => {
    const channels = transparent ? 4 : 3;
    const pixels = Buffer.alloc(width * height * channels);

    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const mark = ((x / width - 0.43) / 0.31) ** 2 + ((y / height - 0.47) / 0.39) ** 2 < 1;
            const colour = mark ? [235, 80, 31, 255] : [11, 32, 115, 0];
            pixels.set(colour.slice(0, channels), (y * width + x) * channels);
        }
    }

    return sharp(pixels, { raw: { width, height, channels } });
};

test("normalizes a large PNG to a white-backed, metadata-free JPEG once", async () => {
    const source = await artwork(512, 256, true).withMetadata().png().toBuffer();
    const result = await prepareIcon(source);
    assert.equal(result.width, 512);
    assert.equal(result.height, 256);

    const decoder = sharp(result.output);
    const { format, width, height, exif, icc, iptc, xmp, isProgressive } = await decoder.metadata();
    assert.deepEqual([format, width, height, isProgressive], ["jpeg", 128, 128, true]);
    assert.equal(exif ?? icc ?? iptc ?? xmp, undefined);
    assert.ok((await decoder.raw().toBuffer()).subarray(0, 3).every((value) => value >= 250));
    assert.equal((await prepareIcon(result.output)).output, null);
});

test("applies EXIF orientation before cropping a JPEG and removes its metadata", async () => {
    const pixels = Buffer.alloc(256 * 128 * 3);
    for (let y = 0; y < 128; y += 1) {
        for (let x = 0; x < 256; x += 1) {
            pixels.set(x < 128 ? [255, 0, 0] : [0, 0, 255], (y * 256 + x) * 3);
        }
    }

    const source = await sharp(pixels, { raw: { width: 256, height: 128, channels: 3 } })
        .withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const { output } = await prepareIcon(source);
    const decoder = sharp(output);
    const metadata = await decoder.metadata();
    const raw = await decoder.raw().toBuffer();

    assert.equal(metadata.orientation ?? metadata.exif, undefined);
    assert.ok(raw[(12 * 128 + 64) * 3] > 240, "top contains the original left side");
    assert.ok(raw[(116 * 128 + 64) * 3 + 2] > 240, "bottom contains the original right side");
});

test("optimizes an exact-size contributor JPEG and removes trailing payloads", async () => {
    const submitted = await artwork(128, 128).jpeg().toBuffer();
    const { output } = await prepareIcon(submitted);
    assert.ok(output.length > 0);

    const withTrailingPayload = Buffer.concat([output, Buffer.from("unwanted trailing data")]);
    const cleaned = await prepareIcon(withTrailingPayload);
    assert.ok(cleaned.output.length > 0);
    assert.equal(cleaned.output.readUInt16BE(cleaned.output.length - 2), 0xffd9);
});

test("rejects undersized, unsupported and corrupt files with actionable messages", async () => {
    const small = await artwork(256, 127).png().toBuffer();
    await assert.rejects(prepareIcon(small), /256×127.*128×128/);
    await assert.rejects(prepareIcon(Buffer.from("<svg />")), /JPEG, PNG, WebP or AVIF/);
    await assert.rejects(prepareIcon(Buffer.from([0xff, 0xd8])), /could not be decoded/);
});

test("rejects severely blurred, pixelated and heavily compressed sources", async () => {
    const blurred = await artwork(128, 128).blur(4).png().toBuffer();
    const enlarged = await artwork(32, 32).resize(128, 128, { kernel: "nearest" }).png().toBuffer();
    const compressed = await artwork(128, 128).jpeg({ quality: 1 }).toBuffer();

    await assert.rejects(prepareIcon(blurred), { message: /visibly blurry/ });
    await assert.rejects(prepareIcon(enlarged), { message: /visible pixel grid/ });
    await assert.rejects(prepareIcon(compressed), { message: /heavy compression artifacts/ });
});

test("accepts still WebP and AVIF and rejects animated artwork", async () => {
    assert.ok((await prepareIcon(await artwork(128, 128).webp().toBuffer())).output);
    assert.ok((await prepareIcon(await artwork(128, 128).avif().toBuffer())).output);

    const frames = Buffer.alloc(128 * 256 * 3, 12);
    frames.fill(220, frames.length / 2);
    const animated = await sharp(frames, { raw: { width: 128, height: 256, channels: 3, pageHeight: 128 } })
        .webp({ delay: [100, 120] }).toBuffer();
    await assert.rejects(prepareIcon(animated), IconInputError);
});
