import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { localChanges } from "./local.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const count = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
const usage = "npm run check [-- --base <ref> | --all | --release]";

/** Keep contributor-controlled file names and diagnostics on a single terminal line. */
const clean = (text) => text.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");

/** Discover changes before loading npm packages, schemas or the image decoder. */
const main = async () => {
    const { values } = parseArgs({ options: {
        base: { type: "string" },
        all: { type: "boolean" },
        release: { type: "boolean" },
        help: { type: "boolean", short: "h" },
    } });
    if (values.help) {
        console.log(usage);
        return;
    }
    if (values.base === "" || Object.keys(values).length > 1) throw new Error(usage);

    const changes = await localChanges(root, { base: values.base, all: values.all || values.release });
    if (values.release && ![...changes.entries.keys()].some((path) => path.startsWith("rules/")))
        throw new Error("No rules found for release.");
    if (!changes.touched.size) {
        if (values.all || values.release) throw new Error("No catalogue files found.");
        console.log("No catalogue changes to check.");
        return;
    }

    if (!process.features.typescript)
        throw new Error("Use Node.js 24 with built-in TypeScript support enabled.");

    const { ensureDependencies, check } = await import("./check.mjs");
    const hasImages = [...changes.touched].some((path) => path.startsWith("icons/") && changes.entries.has(path));
    await ensureDependencies(hasImages);
    if (values.release && hasImages) changes.auditIcon = (await import("./audit.mjs")).auditIcon;

    const { issues, counts, updates } = await check(changes);
    const { rules, icons, rights } = counts;
    const deleted = [...changes.touched].filter((path) => !changes.entries.has(path)).length;
    const summary = [count(rules, "rule"), count(icons, "icon"), count(rights, "rights record")];
    if (deleted) summary.push(count(deleted, "deletion"));
    console.log(`Checked ${summary.join(", ")}.`);
    for (const { path, line, message } of issues)
        console.error(clean(`${path}${line ? `:${line}` : ""} — ${message}`));

    if (issues.length) {
        console.error(`Found ${count(issues.length, "issue")}. Fix the files above and run the check again.`);
        process.exitCode = 1;
        return;
    }
    if (updates.length)
        console.log(`Stashguard would convert ${count(updates.length, "icon")} to 128×128 JPEG if submitted. Local files are unchanged.`);
    console.log("Catalogue checks passed.");
};

main().catch((error) => {
    console.error(`Catalogue check failed. ${clean(error.message)}`);
    process.exitCode = 1;
});
