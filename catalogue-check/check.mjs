import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const cwd = import.meta.dirname;
const readJson = async (path) => JSON.parse(await readFile(join(cwd, path), "utf8"));

/** Reuse a matching npm install, including one created outside the checker. */
const installed = async (hasImages) => {
    const { packages } = await readJson("package-lock.json");
    try {
        const local = await readJson("node_modules/.package-lock.json");
        if (!local?.packages) return false;
        for (const [path, dependency] of Object.entries(packages)) {
            if (!path || (dependency.optional && !local.packages[path])) continue;
            if (local.packages[path]?.integrity !== dependency.integrity) return false;
            if ((await readJson(`${path}/package.json`)).version !== dependency.version) return false;
        }
        // A prior --omit=optional install may be missing this platform's native decoder.
        if (hasImages) {
            try {
                createRequire(import.meta.url)("sharp");
            } catch {
                return false;
            }
        }
        return true;
    } catch (error) {
        if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
        return false;
    }
};

/** Run npm through Node so Windows needs neither a shell script nor npm.cmd. */
export const ensureDependencies = async (hasImages) => {
    if (await installed(hasImages)) return;

    const npm = process.env.npm_execpath;
    if (!npm) throw new Error("Run npm --prefix catalogue-check run check from the repository root.");
    console.log("Installing the locked catalogue checker dependencies…");
    const result = spawnSync(process.execPath, [
        npm, "ci", "--ignore-scripts", "--include=optional", "--prefer-offline", "--no-audit", "--no-fund",
    ], { cwd, stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0)
        throw new Error("npm could not install the checker. See the npm output above and retry.");
};

/** Cache only predicate digests, keyed by immutable blobs and the validation code. */
const signatureCache = async () => {
    const hash = createHash("sha256");
    for (const path of [
        "package-lock.json", "../rule.schema.json", "schema.ts", "money.ts", "regex.ts",
        "stashguard/documents.mjs", "stashguard/planner.mjs",
    ]) hash.update(await readFile(join(cwd, path)));

    const path = join(cwd, "node_modules", ".catalogue-signatures.json");
    const version = hash.digest("hex");
    const cache = await readJson("node_modules/.catalogue-signatures.json").catch(() => null);
    const signatures = new Map();
    if (cache?.version === version && Array.isArray(cache.entries)) {
        for (const entry of cache.entries) {
            if (Array.isArray(entry) && /^[a-f0-9]{64}$/.test(entry[1]))
                signatures.set(entry[0], entry[1]);
        }
    }
    return { signatures, path, version };
};

/** Local checks use the same rules, rights and image preparation as pull requests. */
export const check = async (changes) => {
    const { validateEntries } = await import("./stashguard/planner.mjs");
    const changedRule = [...changes.touched].some((path) => path.startsWith("rules/") && changes.entries.has(path));
    const hasReferences = [...changes.entries].some(([path, entry]) =>
        path.startsWith("rules/") && entry.object && !changes.touched.has(path));
    if (!changedRule || !hasReferences) return validateEntries(changes);

    const { signatures, path, version } = await signatureCache();
    const before = signatures.size;
    const result = await validateEntries({ ...changes, signatures });
    if (signatures.size !== before) {
        const current = new Set([...changes.entries.values()].map((entry) => entry.object));
        const entries = [...signatures].filter(([object]) => current.has(object));
        // A missing or read-only cache must never prevent validation.
        const temp = `${path}.${randomUUID()}`;
        try {
            await writeFile(temp, JSON.stringify({ version, entries }), { flag: "wx" });
            await rename(temp, path);
        } catch {
            await rm(temp, { force: true }).catch(() => {});
        }
    }
    return result;
};
