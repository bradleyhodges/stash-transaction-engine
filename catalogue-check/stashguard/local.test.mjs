import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtempDisposable, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { auditIcon } from "../audit.mjs";
import { localChanges } from "../local.mjs";
import { validateEntries } from "./planner.mjs";

const rule = "match:\n  description:\n    eq: ACME\nidentity:\n  brand: Acme\n";
const rights = JSON.stringify({ source: "https://example.test/acme.png", owner: "Acme" });

/** Exercise the actual Git index and worktree in a path containing spaces. */
const makeRepo = async (context) => {
    const repo = await mkdtempDisposable(join(tmpdir(), "catalogue check-"));
    context.after(() => repo.remove());
    const cwd = repo.path;
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "--quiet", "--initial-branch=base");
    git("config", "user.name", "Catalogue Test");
    git("config", "user.email", "catalogue@example.test");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");

    const put = async (path, data) => {
        const file = join(cwd, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, data);
    };
    const commit = () => {
        git("add", "--all");
        git("commit", "--quiet", "--no-verify", "--allow-empty", "-m", "fixture");
    };
    return { cwd, git, put, commit };
};

test("checks staged, unstaged and untracked files against unchanged predicates", async (context) => {
    const { cwd, git, put, commit } = await makeRepo(context);
    await put(".gitignore", "rules/ignored.yaml\n");
    await put("rules/existing.yaml", rule);
    await put("rules/legacy.yaml", "Unsupported historical rule");
    await put("icons/existing.jpg", "Unrelated historical artwork");
    await put("rights/existing.json", rights);
    commit();

    await put("rules/staged.yaml", rule.replace("ACME", "STAGED"));
    git("add", "rules/staged.yaml");
    await put("rights/existing.json", rights.replace("Acme", "Acme Ltd"));
    await put("rules/copy.yaml", `priority: 0\n${rule}`);
    await put("rules/ignored.yaml", "ignored");
    await put("README.md", "unrelated");
    const changes = await localChanges(cwd);
    assert.deepEqual(changes.touched, new Set([
        "rights/existing.json", "rules/copy.yaml", "rules/staged.yaml",
    ]));
    const { issues, counts } = await validateEntries(changes);
    assert.deepEqual(counts, { icons: 0, rules: 2, rights: 1 });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].path, "rules/copy.yaml");
    assert.match(issues[0].message, /rules\/existing\.yaml/);
});

test("uses the fork point for --base and reads the latest working copy", async (context) => {
    const { cwd, git, put, commit } = await makeRepo(context);
    commit();
    git("switch", "--quiet", "--create", "feature");
    await put("rules/committed.yaml", rule);
    commit();
    git("switch", "--quiet", "base");
    await put("rules/upstream.yaml", rule);
    commit();
    git("switch", "--quiet", "feature");
    await put("rules/new.yaml", rule);
    git("add", "rules/new.yaml");
    await put("rules/new.yaml", rule.replace("brand: Acme", "brand: 42"));
    const changes = await localChanges(cwd, { base: "base" });
    assert.deepEqual(changes.touched, new Set(["rules/committed.yaml", "rules/new.yaml"]));
    const { issues } = await validateEntries(changes);
    assert.deepEqual(issues.map(({ path, line }) => [path, line]), [["rules/new.yaml", 5]]);
});

test("detects orphaned artwork after a staged rename and an unstaged deletion", async (context) => {
    const { cwd, git, put, commit } = await makeRepo(context);
    await put("rules/acme.yaml", rule);
    await put("icons/acme.jpg", "Unchanged");
    await put("rights/acme.json", rights);
    commit();
    git("mv", "rules/acme.yaml", "rules/renamed.yaml");
    await unlink(join(cwd, "rights/acme.json"));
    const { issues, counts } = await validateEntries(await localChanges(cwd));
    assert.deepEqual(counts, { icons: 0, rules: 1, rights: 0 });
    assert.deepEqual(issues.map(({ path }) => path).sort(), ["rights/acme.json", "rules/acme.yaml"]);
    assert.ok(issues.every(({ message }) => message.includes("icons/acme.jpg")));
});

test("reports malformed paths and oversized input even before the first commit", async (context) => {
    const { cwd, put } = await makeRepo(context);
    await put("rules/Bad Name.yaml", rule);
    await put("rules/nested/acme.yaml", rule);
    await put("rules/large.yaml", rule.padEnd(65_537));
    const { issues } = await validateEntries(await localChanges(cwd));
    assert.deepEqual(issues.map(({ path }) => path).sort(), [
        "rules/Bad Name.yaml", "rules/large.yaml", "rules/nested/acme.yaml",
    ]);
});

test("refuses to follow a linked rule", { skip: process.platform === "win32" }, async (context) => {
    const { cwd, put } = await makeRepo(context);
    await put("source", rule);
    await mkdir(join(cwd, "rules"));
    await symlink("../source", join(cwd, "rules/acme.yaml"));
    const { issues } = await validateEntries(await localChanges(cwd));
    assert.equal(issues[0].path, "rules/acme.yaml");
    assert.match(issues[0].message, /regular file/);
});

test("clean CLI runs without installed dependencies or a package manifest", async (context) => {
    const { cwd, put, commit } = await makeRepo(context);
    await put("rules/legacy.yaml", "Historical rule");
    commit();
    await mkdir(join(cwd, "catalogue-check"));
    for (const name of ["local.mjs", "validate.mjs"])
        await copyFile(new URL(`../${name}`, import.meta.url), join(cwd, "catalogue-check", name));
    const output = execFileSync(process.execPath, ["catalogue-check/validate.mjs"], { cwd, encoding: "utf8" });
    assert.match(output, /no .*changes|no .*changed/i);
});

test("uses one public GitHub tree for ZIP additions, same-size edits and deletions", async (context) => {
    const { cwd, git, put } = await makeRepo(context);
    const tree = [];
    for (const [path, text] of [
        ["rules/acme.yaml", rule], ["icons/acme.jpg", "historical image"], ["rights/acme.json", rights],
    ]) {
        await put(path, text);
        tree.push({ type: "blob", path, sha: git("hash-object", path), size: Buffer.byteLength(text) });
    }
    await rename(join(cwd, ".git"), join(cwd, "unused"));
    await put("rules/acme.yaml", rule.replace("ACME", "EDIT"));
    await put("rules/new.yaml", rule);
    await unlink(join(cwd, "rights/acme.json"));

    const request = context.mock.method(globalThis, "fetch", async () => Response.json({ tree, truncated: false }));
    const changes = await localChanges(cwd);
    assert.equal(request.mock.callCount(), 1);
    const [url, options] = request.mock.calls[0].arguments;
    assert.equal(url, "https://api.github.com/repos/bradleyhodges/stash-transaction-engine/git/trees/main?recursive=1");
    assert.deepEqual(Object.keys(options), ["signal"]);
    assert.deepEqual(changes.touched, new Set(["rules/acme.yaml", "rules/new.yaml", "rights/acme.json"]));
    const { counts, issues } = await validateEntries(changes);
    assert.deepEqual(counts, { icons: 0, rules: 2, rights: 0 });
    assert.deepEqual(issues.map(({ path }) => path), ["rights/acme.json"]);
});

test("falls back visibly on a truncated tree or offline ZIP and skips GitHub with --all", async (context) => {
    const { cwd, put } = await makeRepo(context);
    await rename(join(cwd, ".git"), join(cwd, "unused"));
    await put("rules/acme.yaml", rule);
    const warn = context.mock.method(console, "warn", () => {});
    const request = context.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
    request.mock.mockImplementationOnce(async () => Response.json({ tree: [], truncated: true }));
    for (const options of [{}, {}, { all: true }])
        assert.deepEqual((await localChanges(cwd, options)).touched, new Set(["rules/acme.yaml"]));
    assert.equal(request.mock.callCount(), 2);
    assert.equal(warn.mock.callCount(), 2);
    await assert.rejects(localChanges(cwd, { base: "main" }), /requires a Git checkout/);
});

test("reuses unchanged predicate digests without reopening unrelated files", async (context) => {
    const { cwd, put, commit } = await makeRepo(context);
    await put("rules/acme.yaml", rule);
    commit();
    await put("rules/copy.yaml", rule);
    const source = await localChanges(cwd);
    const signatures = new Map();
    const first = await validateEntries({ ...source, signatures });
    assert.equal(first.issues.length, 1);
    assert.equal(signatures.size, 1);
    const read = context.mock.fn(source.read);
    assert.deepEqual(await validateEntries({ ...source, signatures, read }), first);
    assert.deepEqual(read.mock.calls.map(({ arguments: [path] }) => path), ["rules/copy.yaml"]);
});

test("accepts source artwork without rewriting it and enforces the final format separately", async (context) => {
    const { cwd, put, commit } = await makeRepo(context);
    await put("rules/acme.yaml", rule);
    await put("rights/acme.json", rights);
    commit();
    const image = sharp({ create: { width: 192, height: 144, channels: 3, background: "#234567" } });
    const original = await image.png().toBuffer();
    await put("icons/acme.png", original);
    const source = await localChanges(cwd);
    const plan = await validateEntries(source);
    assert.deepEqual(plan.issues, []);
    assert.deepEqual(plan.counts, { icons: 1, rules: 0, rights: 1 });
    assert.equal(plan.updates[0].target, "icons/acme.jpg");
    assert.equal(plan.updates[0].content, undefined);
    assert.deepEqual(await readFile(join(cwd, "icons/acme.png")), original);
    const audit = () => localChanges(cwd, { all: true }).then((files) => validateEntries({ ...files, auditIcon }));
    assert.equal((await audit()).issues.length, 1);
    await unlink(join(cwd, "icons/acme.png"));
    await put("icons/acme.jpg", await image.resize(128, 128).jpeg().toBuffer());
    assert.deepEqual((await audit()).issues, []);
});

test("bootstraps once with the npm entry point and disables install scripts", async (context) => {
    const { cwd, put } = await makeRepo(context);
    const lock = JSON.stringify({ packages: { "node_modules/example": { version: "1.0.0", integrity: "abc" } } });
    await put("package-lock.json", lock);
    await copyFile(new URL("../check.mjs", import.meta.url), join(cwd, "check.mjs"));
    await put("npm fixture.mjs", `
        import { appendFileSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
        appendFileSync("calls.log", JSON.stringify(process.argv.slice(2)) + "\\n");
        mkdirSync("node_modules/example", { recursive: true });
        copyFileSync("package-lock.json", "node_modules/.package-lock.json");
        writeFileSync("node_modules/example/package.json", '{"version":"1.0.0"}');
    `);
    const env = { ...process.env, npm_execpath: join(cwd, "npm fixture.mjs") };
    const run = () => execFileSync(process.execPath, ["--input-type=module", "-e",
        'import { ensureDependencies } from "./check.mjs"; await ensureDependencies(false);'], { cwd, env });
    run();
    run();
    const args = JSON.parse(await readFile(join(cwd, "calls.log"), "utf8"));
    assert.equal(args[0], "ci");
    assert.ok(args.includes("--ignore-scripts"));
    assert.ok(args.includes("--include=optional"));
    await unlink(join(cwd, "node_modules/example/package.json"));
    run();
    assert.equal((await readFile(join(cwd, "calls.log"), "utf8")).trim().split("\n").length, 2);
});
