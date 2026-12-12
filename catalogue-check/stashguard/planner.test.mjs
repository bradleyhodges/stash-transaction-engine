import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtempDisposable, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { planCatalogue, planMergedCatalogue } from "./planner.mjs";

const validRule = "match:\n  description:\n    eq: ACME\nidentity:\n  brand: Acme\n";
const validRights = JSON.stringify({
    $schema: "https://example.test/rights.schema.json",
    source: "https://example.test/acme.png",
    owner: "Acme",
});

/** Create isolated Git commits without depending on local contributor configuration. */
const makeRepo = async (context, objectFormat = "sha1") => {
    const repo = await mkdtempDisposable(join(tmpdir(), "stashguard-planner-"));
    context.after(() => repo.remove());
    const cwd = repo.path;
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "--quiet", `--object-format=${objectFormat}`);
    git("config", "user.name", "Stashguard Test");
    git("config", "user.email", "stashguard@example.test");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");

    const put = async (path, bytes) => {
        const file = join(cwd, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, bytes);
    };

    const commit = (message) => {
        git("add", "--all");
        git("commit", "--quiet", "--no-verify", "--allow-empty", "-m", message);
        return git("rev-parse", "HEAD");
    };

    return { cwd, git, put, commit };
};

/** Produce a simple, valid source image for the Git integration fixtures. */
const makeIcon = () => sharp({ create: {
    width: 240, height: 160, channels: 3, background: "#247739",
} }).png().toBuffer();

test("plans icon updates and schema findings in a SHA-256 repository", async (context) => {
    const { cwd, put, commit } = await makeRepo(context, "sha256");
    await put("icons/legacy.jpeg", "Unrelated artwork outside this PR");
    const base = commit("baseline");
    await put("icons/acme.PNG", await makeIcon());
    const withoutCompanions = commit("add icon");

    const missing = await planCatalogue({ base, cwd, head: withoutCompanions });
    assert.equal(missing.issues.length, 2);
    assert.ok(missing.issues.every(({ path }) => path === "icons/acme.PNG"));
    assert.ok(missing.issues.some(({ message }) => message.includes("rules/acme.yaml")));
    assert.ok(missing.issues.some(({ message }) => message.includes("rights/acme.json")));

    await put("rights/acme.json", '{\n  "source": "relative/path",\n  "owner": "Acme"\n}\n');
    await put("rules/acme.yaml", validRule.replace("brand: Acme", "brand: 42"));
    const malformed = commit("add malformed companions");
    const plan = await planCatalogue({ base, cwd, head: malformed });
    assert.deepEqual(plan.counts, { icons: 1, rules: 1, rights: 1 });
    assert.deepEqual(plan.issues.map(({ path, line }) => [path, line]), [
        ["rights/acme.json", 2],
        ["rules/acme.yaml", 5],
    ]);
    assert.equal(plan.updates.length, 1);
    assert.equal(plan.updates[0].path, "icons/acme.PNG");
    assert.equal(plan.updates[0].target, "icons/acme.jpg");
    const normalized = Buffer.from(plan.updates[0].content, "base64");
    const { format, width, height } = await sharp(normalized).metadata();
    assert.deepEqual([format, width, height], ["jpeg", 128, 128]);

    await unlink(join(cwd, "icons/acme.PNG"));
    await put("icons/acme.jpg", normalized);
    await put("rights/acme.json", validRights);
    await put("rules/acme.yaml", validRule);
    const fixed = commit("resolve findings and normalize artwork");
    assert.deepEqual(await planCatalogue({ base, cwd, head: fixed }), {
        issues: [], updates: [], counts: { icons: 1, rules: 1, rights: 1 },
    });
});

test("rejects an icon rename collision and deleted provenance for an unchanged icon", async (context) => {
    const { cwd, put, commit } = await makeRepo(context);
    const image = await makeIcon();
    await put("icons/acme.jpg", image);
    await put("rules/acme.yaml", validRule);
    await put("rights/acme.json", validRights);
    await put("icons/existing.jpg", image);
    await put("rights/existing.json", validRights);
    const base = commit("baseline");

    await put("icons/acme.webp", image);
    await unlink(join(cwd, "rights/existing.json"));
    const head = commit("add duplicate icon and orphan a second icon");
    const { issues, updates } = await planCatalogue({ base, cwd, head });
    assert.deepEqual(updates, []);
    assert.deepEqual(issues.map(({ path }) => path), ["icons/acme.webp", "rights/existing.json"]);
    assert.match(issues[0].message, /icons\/acme\.jpg/);
    assert.match(issues[1].message, /icons\/existing\.jpg/);
});

test("treats a Git symlink as invalid data rather than following it", async (context) => {
    const { cwd, git, put, commit } = await makeRepo(context);
    await put("pointer", "../rules-secret");
    const base = commit("baseline");
    const object = git("hash-object", "pointer");
    git("update-index", "--add", "--cacheinfo", `120000,${object},rules/acme.yaml`);
    git("commit", "--quiet", "--no-verify", "-m", "add symlink in the source branch");
    const head = git("rev-parse", "HEAD");

    const { issues } = await planCatalogue({ base, cwd, head });
    assert.deepEqual(issues, [{
        path: "rules/acme.yaml", message: "Replace rules/acme.yaml with a regular file.",
    }]);
});

test("keeps contribution and merge resolution paths while excluding imported base files", async (context) => {
    const { cwd, git, put, commit } = await makeRepo(context);
    const start = commit("start");
    git("switch", "--quiet", "--create", "feature");
    await put("rules/acme.yaml", validRule);
    commit("add feature rule");

    git("switch", "--quiet", "--create", "helper", start);
    await put("rules/helper.yaml", validRule.replace("eq: ACME", "eq: HELPER"));
    commit("add helper rule");
    git("switch", "--quiet", "feature");
    git("merge", "--quiet", "--no-edit", "helper");

    git("switch", "--quiet", "--create", "base", start);
    await put("icons/legacy.jpeg", "Imported upstream artwork");
    const base = commit("add base-branch icon");

    git("switch", "--quiet", "feature");
    git("merge", "--quiet", "--no-ff", "--no-commit", "base");
    await put("rules/resolution.yaml", validRule.replace("eq: ACME", "eq: RESOLUTION"));
    const head = commit("merge base with a new rule");

    assert.deepEqual(await planCatalogue({ base, cwd, head }), {
        issues: [], updates: [], counts: { icons: 0, rules: 3, rights: 0 },
    });
});

test("reports duplicate predicates against valid existing and changed rules", async (context) => {
    const { cwd, put, commit } = await makeRepo(context);
    await put("rules/existing.yaml", validRule.replace("  description:", "  debit: true\n  description:"));
    await put("rules/legacy.yaml", "Unsupported old file");
    const base = commit("existing rules");

    await put("rules/acme.yaml", `priority: 0\n${validRule.replace("identity:", "  debit: true\nidentity:")}`);
    await put("rules/a.yaml", validRule);
    await put("rules/b.yaml", validRule);
    const head = commit("duplicate existing and added rules");
    const { counts, issues } = await planCatalogue({ base, cwd, head });

    assert.equal(counts.rules, 3);
    assert.deepEqual(issues.map(({ path }) => path), ["rules/a.yaml", "rules/b.yaml", "rules/acme.yaml"]);
    assert.match(issues[0].message, /rules\/b\.yaml/);
    assert.match(issues[1].message, /rules\/a\.yaml/);
    assert.match(issues[2].message, /rules\/existing\.yaml/);
});

test("prepares only accepted, unchanged and valid icon sources after merge", async (context) => {
    const { cwd, git, put, commit } = await makeRepo(context, "sha256");
    const source = await makeIcon();
    await put("icons/unrelated.png", source);
    commit("existing catalogue");

    for (const id of ["acme", "replaced", "undersized", "missing-rights"]) {
        await put(`icons/${id}.png`, source);
        await put(`rules/${id}.yaml`, validRule);
        if (id !== "missing-rights") await put(`rights/${id}.json`, validRights);
    }
    await put("icons/undersized.png", await sharp(source).resize(64, 64).png().toBuffer());
    const mergedCommit = commit("squash contribution");
    await put("icons/replaced.png", await sharp(source).resize(160, 160).png().toBuffer());
    const head = commit("replace one source after merge");

    const plan = await planMergedCatalogue({
        cwd, head, mergedCommit,
        paths: ["icons/acme.png", "icons/replaced.png", "icons/undersized.png", "icons/missing-rights.png"],
    });
    assert.deepEqual(plan.updates.map(({ path, target, objects }) => ({ path, target, objects })), [{
        path: "icons/acme.png", target: "icons/acme.jpg",
        objects: ["icons/acme.png", "rights/acme.json", "rules/acme.yaml"].map((path) => git("rev-parse", `${head}:${path}`)),
    }]);
    assert.deepEqual(plan.issues.map(({ path }) => path), ["icons/undersized.png", "icons/missing-rights.png"]);
});
