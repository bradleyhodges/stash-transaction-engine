import sharp from "sharp";

const iconSize = 128;
export const maxIconBytes = 25 * 1024 * 1024;

// Keep the encoding policy aligned with Stash's scripts/optimize-images/index.mjs.
const jpegOptions = {
    quality: 84,
    mozjpeg: true,
    progressive: true,
    chromaSubsampling: "4:2:0",
};

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
let canonicalQuantization;

/** A problem with the supplied artwork that the contributor can correct. */
export class IconInputError extends Error {}

/** Checks formats by their bytes before letting the native raster decoders read them. */
const identifyRaster = (input) => {
    if (input[0] === 0xff && input[1] === 0xd8) return "jpeg";

    if (input.subarray(0, 8).equals(pngSignature)) {
        // Some PNG decoders read only the first frame, so look for the animation chunk.
        for (let offset = 8; offset + 12 <= input.length;) {
            const type = input.toString("latin1", offset + 4, offset + 8);
            if (type === "acTL") throw new IconInputError("Upload a single still image.");
            if (type === "IDAT" || type === "IEND") break;

            offset += 12 + input.readUInt32BE(offset);
        }

        return "png";
    }

    if (input.toString("latin1", 0, 4) === "RIFF" && input.toString("latin1", 8, 12) === "WEBP")
        return "webp";

    if (input.length >= 16 && input.toString("latin1", 4, 8) === "ftyp") {
        const size = input.readUInt32BE(0);
        if (size > input.length) return null;

        let avif = false;
        for (let offset = 8; offset + 4 <= size; offset += offset === 8 ? 8 : 4) {
            const brand = input.toString("latin1", offset, offset + 4);
            if (brand === "avis") throw new IconInputError("Upload a single still image.");
            if (brand === "avif") avif = true;
        }

        if (avif) return "heif";
    }

    return null;
};

/** Reads JPEG tables and tracks payloads that cannot be kept in the final icon. */
const inspectJpeg = (input, inspectAllScans) => {
    const tables = [];
    let inScan = false;
    let hasMetadata = false;

    for (let offset = 2; offset < input.length;) {
        // After a scan header, advance over Huffman-coded data and escaped marker bytes.
        if (inScan) offset = input.indexOf(0xff, offset);
        if (offset < 0 || input[offset] !== 0xff) break;
        while (input[offset] === 0xff) offset += 1;

        const marker = input[offset++];
        if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
        if (marker === 0xd9) return { tables, clean: !hasMetadata && offset === input.length };
        if (marker === 0xda && !inspectAllScans) break;

        if (offset + 2 > input.length) break;
        const length = input.readUInt16BE(offset);
        if (length < 2 || offset + length > input.length) break;

        // APP1–APP15 and COM carry user metadata. The optional standard JFIF framing
        // conveys pixel layout only. Arbitrary APP0 payloads and thumbnails are re-encoded.
        if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) hasMetadata = true;
        if (marker === 0xe0 &&
            input.toString("hex", offset + 2, offset + length) !== "4a46494600010100000100010000")
            hasMetadata = true;

        if (marker === 0xdb) tables.push(input.subarray(offset + 2, offset + length));

        inScan = marker === 0xda;
        offset += length;
    }

    return { tables, clean: false };
};

/** Identifies the precise quantization profile from the installed Stash encoder. */
const getCanonicalQuantization = () => {
    canonicalQuantization ??= sharp({ create: {
        width: 16, height: 16, channels: 3, background: "#123456",
    } }).jpeg(jpegOptions).toBuffer().then((sample) =>
        Buffer.concat(inspectJpeg(sample, false).tables),
    );

    return canonicalQuantization;
};

/** Uses the largest channel change so equally bright colours still count as an edge. */
const colourDifference = (pixels, first, second) => Math.max(
    Math.abs(pixels[first] - pixels[second]),
    Math.abs(pixels[first + 1] - pixels[second + 1]),
    Math.abs(pixels[first + 2] - pixels[second + 2]),
);

/** Measures edge spread and records the positions of abrupt transitions along an axis. */
const measureEdges = (pixels, acrossRows) => {
    const stride = acrossRows ? iconSize * 3 : 3;
    const rowStride = acrossRows ? 3 : iconSize * 3;
    const abrupt = new Float64Array(iconSize);
    const contrast = new Float64Array(iconSize);
    let broadEdges = 0;
    let distinctEdges = 0;

    for (let row = 0; row < iconSize; row += 1) {
        for (let position = 1; position < iconSize; position += 1) {
            const at = row * rowStride + position * stride;
            const step = colourDifference(pixels, at, at - stride);
            contrast[position] += step;
            if (step >= 20) abrupt[position] += 1;

            if (position < 3 || position + 2 >= iconSize) continue;
            const spread = colourDifference(pixels, at - 3 * stride, at + 2 * stride);
            if (spread < 32) continue;

            broadEdges += 1;
            if (step >= Math.max(12, spread * 0.28)) distinctEdges += 1;
        }
    }

    return { abrupt, contrast, broadEdges, distinctEdges };
};

/** Looks for abrupt changes repeating on many boundaries at the same grid spacing. */
const hasPixelGrid = (edges, spacing) => {
    const counts = new Uint8Array(spacing);
    const weight = new Uint32Array(spacing);
    let total = 0;

    for (let position = 1; position < iconSize; position += 1) {
        const strength = Math.min(edges[position], 24);
        const phase = position % spacing;
        if (strength >= 8) counts[phase] += 1;
        weight[phase] += strength;
        total += strength;
    }

    return total >= 120 && weight.some((value, phase) => counts[phase] >= 5 && value / total > 0.76);
};

/** Measures visible 8-pixel block seams independently of JPEG quantization. */
const jpegBlockRatio = (contrast) => {
    let seams = 0;
    let neighbors = 0;

    for (let position = 8; position < iconSize; position += 8) {
        seams += contrast[position];
        neighbors += (contrast[position - 1] + contrast[position + 1]) / 2;
    }

    return seams / Math.max(neighbors, 2 * 15 * iconSize);
};

/** Flags only pronounced defects in the proposed crop; sparse and flat logos are valid. */
const checkQuality = (pixels, table) => {
    const x = measureEdges(pixels, false);
    const y = measureEdges(pixels, true);
    const broadEdges = x.broadEdges + y.broadEdges;

    if (broadEdges >= 100 && (x.distinctEdges + y.distinctEdges) / broadEdges < 0.015)
        throw new IconInputError("The artwork is visibly blurry at icon size. Upload a sharper original without upscaling it.");

    // Require both axes and many individual transition lines to avoid flagging geometric logos.
    for (let spacing = 3; spacing <= 16; spacing += 1) {
        if (hasPixelGrid(x.abrupt, spacing) && hasPixelGrid(y.abrupt, spacing))
            throw new IconInputError("The artwork shows a visible pixel grid. Upload a larger, original-resolution image.");
    }

    // Large low-frequency quantization steps plus visible block seams indicate heavy compression.
    const coarseJpeg = table?.length >= 65 && table[0] === 0 &&
        (table[2] + table[3] + table[4] + table[5] + table[6]) / 5 >= 55;
    if (coarseJpeg && jpegBlockRatio(x.contrast) > 2.3 && jpegBlockRatio(y.contrast) > 2.3)
        throw new IconInputError("The JPEG shows heavy compression artifacts. Upload an original PNG or a higher-quality JPEG.");
};

/** Checks an icon source and prepares one metadata-free JPEG encoding at 128×128. */
export const prepareIcon = async (input) => {
    if (input.length > maxIconBytes) throw new IconInputError("Upload an image under 25 MiB.");

    const format = identifyRaster(input);
    if (!format) throw new IconInputError("Upload a JPEG, PNG, WebP or AVIF still image.");

    const source = sharp(input, { failOn: "warning", limitInputPixels: 100_000_000 });
    let metadata;
    let pixels;

    try {
        metadata = await source.metadata();
        if (metadata.format !== format || (metadata.pages ?? 1) !== 1)
            throw new IconInputError("Upload a single still image in JPEG, PNG, WebP or AVIF format.");

        if (metadata.width < iconSize || metadata.height < iconSize)
            throw new IconInputError(`The image is ${metadata.width}×${metadata.height}. Use an original at least 128×128 pixels.`);

        // Use the EXIF orientation before taking the centre crop; composite transparency to white.
        pixels = await source.autoOrient()
            .resize(iconSize, iconSize, { fit: "cover", position: "centre", fastShrinkOnLoad: false })
            .flatten({ background: "#ffffff" })
            .toColourspace("srgb")
            .raw()
            .timeout({ seconds: 15 })
            .toBuffer();
    } catch (error) {
        if (error instanceof IconInputError) throw error;
        throw new IconInputError("The image could not be decoded. Upload an undamaged still image within 100 megapixels.", { cause: error });
    }

    const { width, height } = metadata;
    const canonicalDimensions = width === iconSize && height === iconSize;
    const jpeg = format === "jpeg" ? inspectJpeg(input, canonicalDimensions) : null;
    checkQuality(pixels, jpeg?.tables[0]);

    // Reusing canonical bytes makes a second run harmless, including after a bot fix commit.
    const canonical = canonicalDimensions && jpeg?.clean && metadata.isProgressive &&
        metadata.chromaSubsampling === "4:2:0" && metadata.space === "srgb" &&
        Buffer.concat(jpeg.tables).equals(await getCanonicalQuantization());
    if (canonical) return { width, height, output: null };

    // Encoding the final crop directly avoids a lossy intermediate or carrying metadata through.
    const output = await sharp(pixels, { raw: { width: iconSize, height: iconSize, channels: 3 } })
        .jpeg(jpegOptions).toBuffer();

    return { width, height, output };
};
