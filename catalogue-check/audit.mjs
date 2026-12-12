import sharp from "sharp";

/** Published icons must already be safe to distribute without any conversion. */
export const auditIcon = async (path, read) => {
    if (!path.endsWith(".jpg")) return "Use the .jpg extension for published artwork.";

    const image = await read(path, 131_072);
    if (image.message) return image.message;

    try {
        const decoder = sharp(image.bytes, { limitInputPixels: 128 * 128, failOn: "warning" });
        const info = await decoder.metadata();
        if (info.format !== "jpeg" || info.width !== 128 || info.height !== 128 || (info.pages ?? 1) !== 1)
            return "Use a single 128×128 JPEG for published artwork.";
        if (info.exif || info.iptc || info.icc || info.xmp || info.comments?.length)
            return "Remove embedded metadata from the published JPEG.";

        await decoder.raw().toBuffer();
    } catch {
        return "Unable to decode a 128×128 JPEG. Check the image dimensions and encoding.";
    }
};
