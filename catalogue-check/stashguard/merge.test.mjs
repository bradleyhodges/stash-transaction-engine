import assert from "node:assert/strict";
import { test } from "node:test";
import { publishMergedAssessment } from "./merge.mjs";

const repository = "stash/catalogue";
const mergedCommit = "a".repeat(64);
const initialTip = "b".repeat(64);
const advancedTip = "c".repeat(64);
const normalizedTip = "1".repeat(64);
const followUpBranch = `stashguard/normalize-pr-10-${initialTip}`;
const followUpUrl = "https://github.test/stash/catalogue/pull/11";
const objects = ["d".repeat(64), "e".repeat(64), "f".repeat(64)];
const source = "icons/acme.png";
const target = "icons/acme.jpg";
const tree = [source, "rights/acme.json", "rules/acme.yaml"].map((path, index) => ({
    path, sha: objects[index], mode: "100644",
}));

/** Simulate the merged PR, current target tree and atomic branch update. */
const simulate = ({
    currentTree = tree, concurrentMerge = false, merged = true, comparison = "ahead",
    protectedBranch = false, mergeBlocked = false, followUpFiles,
} = {}) => {
    let head = initialTip;
    const commits = [];
    const writes = [];
    const api = {
        request: async (method, route, body) => {
            if (method !== "GET") {
                writes.push({ route, body });
                if (route === "/git/refs") return { object: { sha: initialTip } };
                if (route === "/pulls") return { number: 11, html_url: followUpUrl };
                if (route === "/pulls/11/merge") {
                    if (mergeBlocked) throw Object.assign(new Error("Review required"), { status: 405 });
                    return { merged: true };
                }

                throw new Error(`Unexpected write to ${route}`);
            }
            if (route === "/pulls/10") return {
                merged, merge_commit_sha: mergedCommit, base: { ref: "main", repo: { full_name: repository } },
            };
            if (route === "/git/ref/heads/main") return { object: { sha: head } };
            if (route === "/pulls/11") return { merged: false, mergeable: true };
            if (route === `/commits/${normalizedTip}`) return {
                author: { login: "stashguard[bot]" }, parents: [{ sha: initialTip }], files: followUpFiles,
            };
            if (route === `/git/trees/${head}?recursive=1`) return { tree: currentTree };
            if (route === `/compare/${initialTip}...${advancedTip}?per_page=1`) return { status: comparison };

            throw new Error(`Unexpected API path ${route}`);
        },
        pages: async (route) => {
            if (!route.startsWith("/pulls?")) return [{ filename: source, status: "added" }];
            if (!followUpFiles) return [];
            return [{ number: 11, html_url: followUpUrl, user: { login: "stashguard[bot]" }, head: { sha: normalizedTip } }];
        },
        graphql: async (query, { input }) => {
            assert.match(query, /createCommitOnBranch/);
            commits.push(input);
            if (concurrentMerge && commits.length === 1) {
                head = advancedTip;
                throw new Error("Target branch moved");
            }

            if (protectedBranch && input.branch.branchName === "main")
                throw Object.assign(new Error("Changes must be made through a pull request"), { status: 422 });

            return { createCommitOnBranch: { commit: {
                oid: normalizedTip, url: "https://github.test/stash/catalogue/commit/test",
            } } };
        },
    };

    return { commits, writes, options: {
        api, repository,
        assessment: {
            number: 10, base: initialTip, head: initialTip, baseRef: "main", mergedCommit,
            plan: { updates: [{ path: source, target, objects, content: "prepared-jpeg" }] },
        },
    } };
};

test("retries the post-merge commit at the latest target SHA with unchanged accepted inputs", async () => {
    const { commits, options } = simulate({ concurrentMerge: true });
    await publishMergedAssessment(options);
    assert.deepEqual(commits.map(({ expectedHeadOid }) => expectedHeadOid), [initialTip, advancedTip]);
    assert.deepEqual(commits[1].branch, { repositoryNameWithOwner: repository, branchName: "main" });
    assert.deepEqual(commits[1].fileChanges, {
        additions: [{ path: target, contents: "prepared-jpeg" }],
        deletions: [{ path: source }],
    });
});

test("uses a bot-owned follow-up PR when target rules forbid a direct commit", async () => {
    const { commits, writes, options } = simulate({ protectedBranch: true });
    await publishMergedAssessment(options);
    assert.deepEqual(commits.map(({ branch }) => branch.branchName), ["main", followUpBranch]);
    assert.deepEqual(writes.map(({ route }) => route), ["/git/refs", "/pulls", "/pulls/11/merge"]);
    assert.equal(writes[1].body.base, "main");
    assert.equal(writes[1].body.head, followUpBranch);
    assert.equal(writes[2].body.sha, normalizedTip);
});

test("leaves a protected follow-up open if GitHub requires further review", async () => {
    const { writes, options } = simulate({ protectedBranch: true, mergeBlocked: true });
    await publishMergedAssessment(options);
    assert.deepEqual(writes.map(({ route }) => route), ["/git/refs", "/pulls", "/pulls/11/merge"]);
});

test("refuses to merge a follow-up with unexpected changes", async () => {
    const { writes, options } = simulate({
        protectedBranch: true,
        followUpFiles: [{ filename: "README.md", status: "modified", sha: "0".repeat(64) }],
    });
    await assert.rejects(publishMergedAssessment(options), /unexpected file changes/);
    assert.deepEqual(writes, []);
});

test("stops if the target branch was rewritten after inspection", async () => {
    const { commits, options } = simulate({ concurrentMerge: true, comparison: "diverged" });
    await assert.rejects(publishMergedAssessment(options), /history changed/);
    assert.deepEqual(commits.map(({ expectedHeadOid }) => expectedHeadOid), [initialTip]);
});

test("preserves replaced sources and existing JPEGs when replaying a merged PR", async () => {
    const changed = [{ ...tree[0], sha: "0".repeat(64) }, ...tree.slice(1)];
    const alreadyNormalized = [{ ...tree[0], path: target }, ...tree.slice(1)];
    for (const currentTree of [changed, [...tree, { ...tree[0], path: target }], alreadyNormalized]) {
        const { commits, options } = simulate({ currentTree });
        await publishMergedAssessment(options);
        assert.deepEqual(commits, []);
    }
});

test("rejects writes for unmerged PRs and paths outside an accepted PR", async () => {
    const unmerged = simulate({ merged: false });
    await assert.rejects(publishMergedAssessment(unmerged.options), /no longer matches/);
    assert.deepEqual(unmerged.commits, []);

    const foreign = simulate();
    foreign.options.assessment.plan.updates[0].path = "icons/foreign.png";
    await assert.rejects(publishMergedAssessment(foreign.options), /outside the accepted pull request/);
    assert.deepEqual(foreign.commits, []);
});
