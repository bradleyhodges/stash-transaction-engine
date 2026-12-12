import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { workflowClient } from "./github.mjs";
import { planCatalogue } from "./planner.mjs";

const git = promisify(execFile);
const api = workflowClient(process.env.GH_TOKEN);
const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
const number = event.pull_request?.number ?? event.inputs?.pull_request;
if (!/^[1-9]\d{0,9}$/.test(String(number))) throw new Error("Expected a pull request number");

const pr = await api.request("GET", `/pulls/${number}`);
if (pr.state !== "open" || !pr.head.repo) process.exit(0);

// Fetch immutable candidates from the base repository. The worktree stays at the workflow's trusted SHA.
await git("git", ["check-ref-format", `refs/heads/${pr.base.ref}`]);
await git("git", [
    "fetch", "--no-tags", "--no-recurse-submodules", "origin",
    `+refs/pull/${number}/head:refs/stashguard/head`,
    `+refs/heads/${pr.base.ref}:refs/stashguard/base`,
]);

const head = (await git("git", ["rev-parse", "refs/stashguard/head"])).stdout.trim();
const base = (await git("git", ["rev-parse", "refs/stashguard/base"])).stdout.trim();
// The PR's base SHA can lag behind the branch. Publishing will recheck the fetched tip.
if (pr.head.sha !== head) throw new Error("The PR moved during inspection. Rerun Stashguard to assess its latest revision.");

const plan = await planCatalogue({ base, head, cwd: process.cwd() });
const out = process.env.STASHGUARD_PLAN_DIR;
await mkdir(out, { recursive: true });
await writeFile(join(out, "plan.json"), JSON.stringify({ number: pr.number, base, baseRef: pr.base.ref, head, plan }));

// Publish only normalized artwork in the separate download for contributors whose branches are read-only.
const artwork = process.env.STASHGUARD_ARTWORK_DIR;
if (plan.updates.length) {
    await mkdir(artwork, { recursive: true });

    for (const { target, content } of plan.updates) {
        if (!/^icons\/[a-z0-9]+(?:-[a-z0-9]+)*\.jpg$/.test(target))
            throw new Error("Invalid normalized icon path");

        await writeFile(join(artwork, target.slice("icons/".length)), Buffer.from(content, "base64"));
    }
}

await appendFile(process.env.GITHUB_OUTPUT, `collected=true\nartwork=${Boolean(plan.updates.length)}\n`);
