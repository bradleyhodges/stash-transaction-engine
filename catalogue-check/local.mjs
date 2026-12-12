import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const areas = ["icons", "rights", "rules"];
const treeUrl = "https://api.github.com/repos/bradleyhodges/stash-transaction-engine/git/trees/main?recursive=1";

/** Missing paths are expected for optional directories and deleted files. */
const statIfPresent = async (path) => {
    try {
        return await lstat(path);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
};

/** Read a regular file through one handle, bounding the read even if the file grows. */
const readLocal = async (root, path, limit) => {
    const filename = join(root, path);
    const invalid = { message: `Replace ${path} with a regular file.` };
    if (!(await lstat(filename)).isFile()) return invalid;

    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const info = await file.stat();
        if (!info.isFile()) return invalid;
        if (info.size > limit)
            return { message: `Reduce ${path} to at most ${limit.toLocaleString("en-US")} bytes.` };

        const bytes = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
            if (!bytesRead) break;
            offset += bytesRead;
        }
        if (offset !== info.size) throw new Error(`${path} changed during validation. Run the check again.`);
        return { bytes: bytes.subarray(0, offset) };
    } finally {
        await file.close();
    }
};

/** Keep paths NUL-delimited, including filenames with whitespace or newlines. */
const git = async (cwd, ...args) => {
    try {
        const { stdout } = await exec("git", args, { cwd, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
        return stdout.split("\0").filter(Boolean);
    } catch (error) {
        if (error.code === "ENOENT")
            throw new Error("Install Git or use --all to check the entire catalogue.", { cause: error });
        throw error;
    }
};

/** Index file names and unchanged blob IDs without opening unrelated artwork or rules. */
const workingTree = async (root, base) => {
    const status = await git(root, "status", "--porcelain=v1", "-z", "--no-renames",
        "--untracked-files=all", "--", ...areas);
    for (const row of status) {
        if (/^(?:U.|.U|AA|DD)/.test(row)) throw new Error(`Resolve the Git conflict in ${row.slice(3)} first.`);
    }
    const touched = new Set(status.map((row) => row.slice(3)));
    if (base) {
        const [fork] = await git(root, "merge-base", "--", base, "HEAD");
        const committed = await git(root, "diff", "--no-renames", "--name-only", "-z",
            "--no-ext-diff", "--no-textconv", fork.trim(), "HEAD", "--", ...areas);
        for (const path of committed) touched.add(path);
    }

    const entries = new Map();
    if (!touched.size) return { entries, touched };

    const index = await git(root, "ls-files", "--stage", "-z", "--", ...areas);
    for (const row of index) {
        const tab = row.indexOf("\t");
        const [mode, object] = row.slice(0, tab).split(" ");
        entries.set(row.slice(tab + 1), { mode, object });
    }

    // The index omits new files and still contains unstaged deletions.
    for (const row of status) {
        const path = row.slice(3);
        if (row[1] === "D") entries.delete(path);
        else if (row.startsWith("??") || row[1] === "T") {
            const regular = path.split("/").length === 2 && (await lstat(join(root, path))).isFile();
            entries.set(path, { mode: regular ? "100644" : "120000" });
        }
    }

    return { entries, touched };
};

/** A GitHub tree contains public names, byte lengths and blob IDs only. */
const mainTree = async () => {
    const response = await fetch(treeUrl, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
    const { tree, truncated } = await response.json();
    if (truncated || !Array.isArray(tree)) throw new Error("Incomplete GitHub tree");

    const files = new Map();
    for (const entry of tree) {
        if (entry.type !== "blob" || !areas.includes(entry.path.split("/")[0])) continue;
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.sha) || !Number.isSafeInteger(entry.size))
            throw new Error("Invalid GitHub blob metadata");
        files.set(entry.path, entry);
    }
    if (!files.size) throw new Error("No catalogue files in the GitHub tree");
    return files;
};

/** Compare an extracted archive locally. Never send contributor data to GitHub. */
const archiveChanges = async (root, entries) => {
    let upstream;
    try {
        upstream = await mainTree();
    } catch (error) {
        console.warn(`Cannot compare with GitHub main (${error.message}). Checking all catalogue files.`);
        return new Set(entries.keys());
    }

    const touched = new Set(upstream.keys());
    for (const [path, entry] of entries) {
        const reference = upstream.get(path);
        if (!reference || entry.mode !== "100644" || reference.size > 25 * 1024 * 1024 ||
            (await lstat(join(root, path))).size !== reference.size) {
            touched.add(path);
            continue;
        }

        const { bytes } = await readLocal(root, path, reference.size);
        if (!bytes) continue;
        const algorithm = reference.sha.length === 40 ? "sha1" : "sha256";
        const object = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        if (object === reference.sha) {
            touched.delete(path);
            entry.object = object;
        }
    }
    return touched;
};

/** Select the current working copy, a downloaded archive, or an explicit full check. */
export const localChanges = async (root, { base, all } = {}) => {
    const directories = [];
    for (const area of areas) {
        const info = await statIfPresent(join(root, area));
        if (!info) continue;
        if (!info.isDirectory()) throw new Error(`Use a regular directory for ${area}/.`);
        directories.push(area);
    }

    const checkout = !all && await statIfPresent(join(root, ".git"));
    let entries, touched;
    if (checkout) {
        ({ entries, touched } = await workingTree(root, base));
    } else {
        if (base) throw new Error("--base requires a Git checkout.");
        entries = new Map();
        for (const area of directories) {
            for (const file of await readdir(join(root, area), { withFileTypes: true }))
                entries.set(`${area}/${file.name}`, { mode: file.isFile() ? "100644" : "120000" });
        }
    }

    if ([...entries.keys()].filter((path) => path.startsWith("rules/")).length > 10_000)
        throw new Error("Too many catalogue rules (maximum 10,000).");

    if (!checkout) {
        if (!all) console.log("No Git checkout found. Comparing with GitHub main…");
        touched = all ? new Set(entries.keys()) : await archiveChanges(root, entries);
    }

    return {
        entries, touched: new Set([...touched].sort()),
        read: (path, limit) => ["100644", "100755"].includes(entries.get(path)?.mode)
            ? readLocal(root, path, limit)
            : { message: `Replace ${path} with a regular file.` },
    };
};
