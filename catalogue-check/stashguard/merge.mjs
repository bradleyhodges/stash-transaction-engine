import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { isFullObjectId } from "./git-object.mjs";
import { commitIcons, readBranchTip } from "./github.mjs";

const botLogin = "stashguard[bot]";

/** Verify a retry's existing commit before using it in an automatic merge. */
const verifyFollowUp = async (api, sha, base, updates) => {
    const prior = await api.request("GET", `/commits/${sha}`);
    if (prior.author?.login !== botLogin || prior.parents.length !== 1 || prior.parents[0].sha !== base)
        throw new Error("The normalization branch has an unexpected author or parent");

    // Compare Git's blob IDs so a user edit to the follow-up branch cannot be merged by the bot.
    const expected = new Map();
    for (const { path, target, content } of updates) {
        const bytes = Buffer.from(content, "base64");
        const hash = createHash(base.length === 64 ? "sha256" : "sha1");
        const blob = hash.update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        if (target !== path) expected.set(path, null);
        expected.set(target, blob);
    }

    const actual = new Map();
    for (const file of prior.files) {
        if (file.status === "renamed") actual.set(file.previous_filename, null);
        actual.set(file.filename, file.status === "removed" ? null : file.sha);
    }

    if (actual.size !== expected.size || [...expected].some(([path, blob]) => actual.get(path) !== blob))
        throw new Error("The normalization branch contains unexpected file changes");
};

/** Submit a scoped follow-up when branch rules require the artwork to go through a PR. */
const submitFollowUp = async (api, { repository, number, baseRef, expectedHead }, updates) => {
    const branch = `stashguard/normalize-pr-${number}-${expectedHead}`;
    const source = encodeURIComponent(`${repository.split("/")[0]}:${branch}`);
    const existing = await api.pages(`/pulls?state=open&head=${source}&base=${encodeURIComponent(baseRef)}`);
    let [followUp] = existing;
    let sha;

    if (followUp) {
        if (followUp.user.login !== botLogin) throw new Error("Unexpected pull request on the normalization branch");
        sha = followUp.head.sha;
        await verifyFollowUp(api, sha, expectedHead, updates);
    } else {
        try {
            const created = await api.request("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: expectedHead });
            sha = created.object.sha;
        } catch (error) {
            // Another run may already have created this deterministic branch.
            if (error.status !== 422) throw error;
            sha = await readBranchTip(api, branch);
        }

        if (sha === expectedHead) {
            const commit = await commitIcons(api, { repository, branch, expectedHead }, updates);
            sha = commit.oid;
        } else {
            await verifyFollowUp(api, sha, expectedHead, updates);
        }

        followUp = await api.request("POST", "/pulls", {
            title: `Normalize merchant artwork from #${number}`,
            body: `Stashguard prepared these 128×128 JPEGs after #${number} merged.`,
            head: branch,
            base: baseRef,
        });
    }

    const route = `/pulls/${followUp.number}`;
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            const result = await api.request("PUT", `${route}/merge`, { sha, merge_method: "squash" });
            if (!result.merged) throw new Error(result.message);
            console.log(`Merged post-merge artwork in ${followUp.html_url}.`);
            return;
        } catch (error) {
            // Give GitHub time to calculate mergeability while respecting its review and check requirements.
            if (![405, 409, 422].includes(error.status)) throw error;
            const latest = await api.request("GET", route);
            if (latest.merged) return;
            if (latest.mergeable !== null || attempt === 4) {
                console.log(`Post-merge artwork is ready in ${followUp.html_url}. GitHub is withholding the merge.`);
                return;
            }

            await wait(2_000);
        }
    }
};

/** Keep updates whose accepted source and companions still match the current target tree. */
const pendingUpdates = async (api, head, updates) => {
    const { tree, truncated } = await api.request("GET", `/git/trees/${head}?recursive=1`);
    if (truncated) throw new Error("Cannot verify post-merge artwork in a truncated GitHub tree");

    const entries = new Map(tree.map((entry) => [entry.path, entry]));
    return updates.filter(({ path, target, objects }) => {
        if (path !== target && entries.has(target)) return false;

        const id = target.slice("icons/".length, -4);
        return [path, `rights/${id}.json`, `rules/${id}.yaml`].every((name, index) => {
            const entry = entries.get(name);
            return entry?.sha === objects[index] && ["100644", "100755"].includes(entry.mode);
        });
    });
};

/** Commit prepared artwork to the accepted PR's target branch, with retries for concurrent merges. */
export const publishMergedAssessment = async ({ api, repository, assessment }) => {
    const { number, head, base, baseRef, mergedCommit, plan } = assessment;
    if (!isFullObjectId(mergedCommit) || head !== base || !plan.updates.every(({ objects }) =>
        Array.isArray(objects) && objects.length === 3 && objects.every(isFullObjectId),
    )) throw new Error("Invalid merged artwork assessment");

    const pr = await api.request("GET", `/pulls/${number}`);
    if (!pr.merged || pr.merge_commit_sha !== mergedCommit || pr.base.ref !== baseRef ||
        pr.base.repo.full_name !== repository) throw new Error("The merged pull request no longer matches the assessment");

    const files = await api.pages(`/pulls/${number}/files`);
    const acceptedPaths = new Set(files.filter(({ status }) => status !== "removed").map(({ filename }) => filename));
    if (plan.updates.some(({ path }) => !acceptedPaths.has(path)))
        throw new Error("Post-merge artwork update outside the accepted pull request");

    for (let attempt = 0; attempt < 3; attempt += 1) {
        const expectedHead = await readBranchTip(api, baseRef);
        if (expectedHead !== head) {
            const { status } = await api.request("GET", `/compare/${head}...${expectedHead}?per_page=1`);
            if (status !== "ahead") throw new Error("The target branch history changed. Rerun Stashguard.");
        }

        const updates = await pendingUpdates(api, expectedHead, plan.updates);
        if (!updates.length) return;

        try {
            const commit = await commitIcons(api, { repository, branch: baseRef, expectedHead }, updates);
            console.log(`Normalized ${updates.length} icon(s) for merged PR #${number} in ${commit.url}.`);
            return;
        } catch (error) {
            if (await readBranchTip(api, baseRef) !== expectedHead) {
                if (attempt === 2) throw error;
                continue;
            }

            // This retry stays inside GitHub's rules when direct commits to the target are blocked.
            if (![403, 405, 422].includes(error.status)) throw error;
            await submitFollowUp(api, { repository, number, baseRef, expectedHead }, updates);
            return;
        }
    }
};
