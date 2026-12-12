import { isFullObjectId } from "./git-object.mjs";
import { commitIcons, readBranchTip } from "./github.mjs";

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
            // Retry only if the target actually moved. Surface write restrictions and other API failures.
            if (attempt === 2 || await readBranchTip(api, baseRef) === expectedHead) throw error;
        }
    }
};
