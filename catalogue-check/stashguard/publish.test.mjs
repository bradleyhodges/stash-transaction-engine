import assert from "node:assert/strict";
import { test } from "node:test";
import { github } from "./github.mjs";
import { publishAssessment } from "./publish.mjs";

const jpeg = Buffer.from([255, 216, 255, 217]);
const update = {
    path: "icons/example.png", target: "icons/example.jpg", content: jpeg.toString("base64"),
    width: 256, height: 144, beforeBytes: 512, afterBytes: jpeg.length,
};

/** Mimic the head transition and keep a log of writes so ordering can be checked. */
const simulate = ({ fork = false, moved = false, baseAdvanced = false, idLength = 40 } = {}) => {
    const base = "a".repeat(idLength);
    const head = "b".repeat(idLength);
    const normalized = "c".repeat(idLength);
    const repo = { id: 1, full_name: "stash/catalogue", default_branch: "main" };
    const pr = {
        number: 42, node_id: "PR_test", state: "open", draft: false, mergeable: true,
        maintainer_can_modify: true, user: { login: "contributor" }, requested_reviewers: [],
        head: { sha: moved ? "d".repeat(idLength) : head, ref: "contribution", repo: fork ? { id: 2, full_name: "contributor/catalogue" } : repo },
        base: { sha: "e".repeat(idLength), ref: "main", repo },
    };
    const calls = [];
    const api = {
        request: async (method, route, body) => {
            if (method === "GET" && route === "/pulls/42") return structuredClone(pr);
            if (method === "GET" && route === "/git/ref/heads/main")
                return { object: { sha: baseAdvanced ? "f".repeat(idLength) : base } };
            if (method === "GET" && route.includes("/check-runs?")) return { check_runs: [] };
            calls.push({ method, route, body });
            return { id: 1 };
        },
        pages: async (route) => route.endsWith("/files") ? [{ filename: update.path }] : [],
        graphql: async (query, variables) => {
            calls.push({ route: "graphql", body: variables });
            if (!query.includes("createCommitOnBranch")) throw new Error("Unexpected GraphQL call");
            if (fork) throw Object.assign(new Error("Fork is outside the App installation"), { status: 403 });

            pr.head.sha = normalized;
            return { createCommitOnBranch: { commit: {
                oid: normalized, url: `https://github.com/stash/catalogue/commit/${normalized}`,
            } } };
        },
    };

    const options = {
        api, eventNumber: 42,
        assessment: {
            number: 42, base, baseRef: "main", head,
            plan: { issues: [], updates: [update], counts: { icons: 1, rules: 1, rights: 1 } },
        },
        maintainers: ["maintainer"], artworkUrl: "https://github.com/stash/catalogue/actions/runs/123/artifacts/456",
        runUrl: "https://github.com/stash/catalogue/actions/runs/123",
    };
    return { calls, options, head, normalized };
};

test("commits image changes and records the check using full SHA-256 IDs", async () => {
    const { calls, options, head, normalized } = simulate({ idLength: 64 });
    await publishAssessment(options);

    assert.equal(calls[0].body.input.expectedHeadOid, head);
    assert.deepEqual(calls[0].body.input.branch, {
        repositoryNameWithOwner: "stash/catalogue", branchName: "contribution",
    });
    assert.deepEqual(calls[0].body.input.fileChanges.deletions, [{ path: update.path }]);
    assert.deepEqual(calls.find(({ route }) => route.endsWith("/requested_reviewers")).body.reviewers, ["maintainer"]);
    const check = calls.find(({ route }) => route === "/check-runs");
    assert.equal(check.body.head_sha, normalized);
    assert.equal(check.body.conclusion, "success");
});

test("reports an invalid GraphQL request as a bot error", async (context) => {
    const { calls, options } = simulate();
    context.mock.method(globalThis, "fetch", async () => Response.json({
        errors: [{
            message: "Invalid branch input",
            extensions: { problems: [{ path: ["branch"] }] },
        }],
    }));
    options.api.graphql = github({
        token: "test", repository: "stash/catalogue",
        apiUrl: "https://api.github.test", graphqlUrl: "https://api.github.test/graphql",
    }).graphql;

    await assert.rejects(publishAssessment(options), { status: 400 });
    assert.deepEqual(calls, []);
});

test("offers the prepared JPEG and blocks review handoff when GitHub denies a fork write", async () => {
    const { calls, options, head } = simulate({ fork: true });
    await publishAssessment(options);

    assert.equal(calls[1].body.head_sha, head);
    assert.equal(calls[1].body.conclusion, "failure");
    assert.equal(calls.some(({ route }) => route.endsWith("/requested_reviewers")), false);
    assert.equal(calls.find(({ route }) => route.endsWith("/reviews")).body.event, "REQUEST_CHANGES");
    assert.match(calls.find(({ route }) => route === "/issues/42/comments").body.body, /Download the optimized JPEGs/);
});

test("skips publication when the target branch advances beyond the assessed base", async () => {
    const { calls, options } = simulate({ baseAdvanced: true });
    await publishAssessment(options);
    assert.deepEqual(calls, []);
});

test("skips newer heads and refuses out-of-scope artifact paths", async () => {
    const { calls, options } = simulate({ moved: true });
    await publishAssessment(options);
    assert.deepEqual(calls, []);

    options.assessment.plan.updates = [{ ...update, target: ".github/workflows/other.jpg" }];
    await assert.rejects(publishAssessment(options), /Invalid icon update/);
    assert.deepEqual(calls, []);
});
