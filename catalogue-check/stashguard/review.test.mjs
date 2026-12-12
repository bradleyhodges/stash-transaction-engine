import assert from "node:assert/strict";
import { test } from "node:test";

import { reportPullRequest } from "./review.mjs";

const bot = { login: "stashguard[bot]" };
const pr = {
    number: 14,
    node_id: "PR_14",
    state: "open",
    draft: false,
    user: { login: "contributor" },
    base: { ref: "main", sha: "1".repeat(40) },
    head: { sha: "2".repeat(40) },
    requested_reviewers: [],
};

/** Simulate just the GitHub state the reporter must reconcile across runs. */
const stubGitHub = () => {
    const comments = [];
    const reviews = [];
    const threads = [];
    const calls = [];
    const pulls = { ...pr };
    const files = [
        { filename: "icons/merchant.png" },
        {
            filename: "rules/merchant.yaml",
            patch: "@@ -1,3 +1,4 @@\n match:\n-  invalid: true\n+  unknown: true\n identity:\n+  alsoUnknown: merchant",
        },
    ];
    const api = {
        pages: async (route) => {
            switch (route) {
                case "/issues/14/comments": return [...comments];
                case "/pulls/14/comments": return [...threads];
                case "/pulls/14/files": return files;
                case "/pulls/14/reviews": return [...reviews];
                default: throw new Error(`Unexpected paginated route ${route}`);
            }
        },
        request: async (method, route, body) => {
            if (method === "GET" && route === "/pulls/14") return pulls;

            calls.push({ method, route, body });

            switch (route) {
                case "/pulls/14/reviews": {
                    const review = { ...body, id: 20, user: bot, state: "CHANGES_REQUESTED" };

                    reviews.push(review);
                    threads.push(...(body.comments ?? []).map((comment) => ({ ...comment, user: bot })));
                    return review;
                }
                case "/pulls/14/reviews/20/dismissals":
                    reviews[0].state = "DISMISSED";
                    return reviews[0];
                case "/pulls/14/comments": threads.push({ ...body, user: bot }); break;
                case "/issues/14/comments": comments.push({ ...body, id: 70, user: bot }); break;
                case "/issues/comments/70": comments[0].body = body.body; break;
                case "/pulls/14/requested_reviewers": break;
                default: throw new Error(`Unexpected route ${route}`);
            }
        },
        graphql: async (query, { id }) => {
            if (query.includes("ResolveStashguardThread")) {
                threads[id].isResolved = true;
                return {};
            }

            assert.equal(id, pr.node_id);
            return {
                node: {
                    headRefOid: pulls.head.sha,
                    reviewThreads: {
                        pageInfo: { hasNextPage: false },
                        nodes: threads.map((thread, index) => ({
                            id: index,
                            isResolved: thread.isResolved ?? false,
                            viewerCanResolve: true,
                            comments: { nodes: [{ ...thread, author: thread.user }] },
                        })),
                    },
                },
            };
        },
    };

    return { api, pulls, comments, reviews, threads, calls };
};

const passingPlan = { issues: [], updates: [], counts: { icons: 1, rules: 1, rights: 1 } };

test("requests changes at diff lines or files, deduplicates retries, and clears only its own feedback", async () => {
    const { api, pulls, comments, reviews, threads, calls } = stubGitHub();
    const plan = {
        ...passingPlan,
        issues: [
            { path: "rules/merchant.yaml", line: 4, message: "Remove unknown field." },
            { path: "icons/merchant.png", message: "Replace the low-resolution icon." },
            { path: "rights/<script>@maintainer.json", message: "Add the missing rights record." },
        ],
    };
    const publish = (data = {}) => reportPullRequest({
        api, pr: pulls, plan, maintainers: ["maintainer"], ...data,
    });

    await publish();
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /&lt;script&gt;&#64;maintainer\.json/u);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].event, "REQUEST_CHANGES");
    assert.deepEqual(threads.map(({ path, line, subject_type }) => [path, line, subject_type]), [
        ["rules/merchant.yaml", 4, undefined],
        ["icons/merchant.png", undefined, "file"],
    ]);
    assert.ok(!calls.some(({ route }) => route.endsWith("/requested_reviewers")));

    await publish();
    assert.equal(calls.length, 3);

    reviews.push({ id: 21, user: { login: "maintainer" }, state: "CHANGES_REQUESTED" });
    threads.push({ user: { login: "maintainer" }, body: "A human conversation." });
    pulls.head = { sha: "3".repeat(40) };
    await publish({ plan: passingPlan });
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /Catalogue checks passed/u);
    assert.deepEqual(reviews.map(({ state }) => state), ["DISMISSED", "CHANGES_REQUESTED"]);
    assert.deepEqual(threads.map((thread) => thread.isResolved), [true, true, undefined]);
    assert.deepEqual(calls.find(({ route }) => route.endsWith("/requested_reviewers")).body, {
        reviewers: ["maintainer"],
    });

    const totalCalls = calls.length;
    await publish({ plan: passingPlan });
    assert.equal(calls.length, totalCalls);
});

test("retains applied changes when the bot commit is checked again, preserving drafts", async () => {
    const { api, pulls, comments, calls } = stubGitHub();

    pulls.draft = true;
    await reportPullRequest({
        api,
        pr: pulls,
        plan: {
            ...passingPlan,
            updates: [{
                path: "icons/merchant.png", target: "icons/merchant.jpg",
                width: 256, height: 256, beforeBytes: 2000, afterBytes: 900,
            }],
        },
        maintainers: ["maintainer"],
        previousHead: "a".repeat(40),
        commitUrl: "https://github.com/example/catalogue/commit/example",
    });
    assert.match(comments[0].body, /256×256 → 128×128/u);
    assert.match(comments[0].body, /Mark this draft ready for review/u);
    assert.equal(calls.length, 1);

    await reportPullRequest({ api, pr: pulls, plan: passingPlan, maintainers: ["maintainer"] });
    assert.match(comments[0].body, /icons\/merchant\.jpg/u);
    assert.equal(calls.length, 1);
});

test("does not publish a result for a superseded head", async () => {
    const { api, pulls, calls } = stubGitHub();

    pulls.head = { sha: "3".repeat(40) };
    await assert.rejects(reportPullRequest({
        api, pr, plan: passingPlan, maintainers: ["maintainer"],
    }), /pull request changed/u);
    assert.equal(calls.length, 0);
});
