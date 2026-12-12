import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { workflowClient } from "./github.mjs";
import { planCatalogue, planMergedCatalogue } from "./planner.mjs";

const git = promisify(execFile);
const api = workflowClient(process.env.GH_TOKEN);
const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
const number = event.pull_request?.number ?? event.inputs?.pull_request;
if (!/^[1-9]\d{0,9}$/.test(String(number))) throw new Error("Expected a pull request number");

const pr = await api.request("GET", `/pulls/${number}`);
const merged = event.pull_request ? event.action === "closed" && event.pull_request.merged === true : pr.merged === true;
if (merged && !pr.merged) throw new Error("GitHub has not recorded the merge yet. Rerun Stashguard.");
if (!merged && (pr.state !== "open" || !pr.head.repo)) process.exit(0);

// Read Git objects from the base repository while keeping the worktree at the trusted workflow SHA.
await git("git", ["check-ref-format", `refs/heads/${pr.base.ref}`]);
const refs = [`+refs/heads/${pr.base.ref}:refs/stashguard/base`];
if (!merged) refs.push(`+refs/pull/${number}/head:refs/stashguard/head`);
await git("git", ["fetch", "--no-tags", "--no-recurse-submodules", "origin", ...refs]);

const cwd = process.cwd();
const base = (await git("git", ["rev-parse", "refs/stashguard/base"])).stdout.trim();
const assessment = { number: pr.number, base, baseRef: pr.base.ref };

if (merged) {
    const files = await api.pages(`/pulls/${number}/files`);
    const paths = files.filter(({ status }) => status !== "removed").map(({ filename }) => filename);
    const plan = await planMergedCatalogue({ cwd, head: base, mergedCommit: pr.merge_commit_sha, paths });
    for (const issue of plan.issues) console.log(JSON.stringify(issue));
    if (!plan.updates.length) {
        console.log("No eligible merged icons need normalization.");
        process.exit(0);
    }

    Object.assign(assessment, { head: base, mergedCommit: pr.merge_commit_sha, plan });
} else {
    const head = (await git("git", ["rev-parse", "refs/stashguard/head"])).stdout.trim();
    if (pr.head.sha !== head) throw new Error("The PR moved during inspection. Rerun Stashguard to assess its latest revision.");

    Object.assign(assessment, { head, plan: await planCatalogue({ base, head, cwd }) });
}

const out = process.env.STASHGUARD_PLAN_DIR;
await mkdir(out, { recursive: true });
await writeFile(join(out, "plan.json"), JSON.stringify(assessment));

// Offer the prepared JPEGs to contributors if the App cannot update the PR branch.
const artwork = process.env.STASHGUARD_ARTWORK_DIR;
const hasArtwork = !merged && assessment.plan.updates.length > 0;
if (hasArtwork) {
    await mkdir(artwork, { recursive: true });

    for (const { target, content } of assessment.plan.updates) {
        if (!/^icons\/[a-z0-9]+(?:-[a-z0-9]+)*\.jpg$/.test(target))
            throw new Error("Invalid normalized icon path");

        await writeFile(join(artwork, target.slice("icons/".length)), Buffer.from(content, "base64"));
    }
}

await appendFile(process.env.GITHUB_OUTPUT, `collected=true\nartwork=${hasArtwork}\n`);
