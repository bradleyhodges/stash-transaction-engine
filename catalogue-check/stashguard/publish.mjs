import { readFile, stat } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isFullObjectId } from "./git-object.mjs";
import { readBranchTip, workflowClient } from "./github.mjs";
import { reportPullRequest } from "./review.mjs";

const commitQuery = `mutation NormalizeIcons($input: CreateCommitOnBranchInput!) {
    createCommitOnBranch(input: $input) { commit { oid url } }
}`;
const iconPath = /^icons\/([a-z0-9]+(?:-[a-z0-9]+)*)\.[a-z0-9]+$/i;

/** Checks the analysis artifact before allowing any write to a contributor's branch. */
export const validatePlan = ({ number, base, baseRef, head, plan }) => {
    if (!Number.isSafeInteger(number) || number < 1 || !isFullObjectId(base) || !isFullObjectId(head)
        || typeof baseRef !== "string" || !baseRef)
        throw new Error("Invalid PR identity in the analysis artifact");
    if (!Array.isArray(plan?.issues) || !Array.isArray(plan.updates) || !plan.counts)
        throw new Error("Invalid catalogue analysis artifact");

    /** Checks numeric fields before using them in a check or Markdown report. */
    const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
    if (!["icons", "rules", "rights"].every((key) => isCount(plan.counts[key])))
        throw new Error("Invalid counts in catalogue analysis");

    for (const { path, anchorPath, message, line } of plan.issues) {
        if ((path !== null && typeof path !== "string") || (anchorPath !== undefined && typeof anchorPath !== "string")
            || typeof message !== "string" || (line !== undefined && (!isCount(line) || line === 0)))
            throw new Error("Invalid finding in catalogue analysis");
    }

    const targets = new Set();
    for (const { path, target, content, width, height, beforeBytes, afterBytes } of plan.updates) {
        if (typeof path !== "string" || typeof content !== "string" ||
            ![width, height, beforeBytes, afterBytes].every(isCount))
            throw new Error("Invalid icon update in the analysis artifact");

        const id = iconPath.exec(path)?.[1];
        const bytes = Buffer.from(content, "base64");

        // Limit writes to a single JPEG at the original icon's rule ID.
        if (!id || id !== id.toLowerCase() || target !== `icons/${id}.jpg` || targets.has(target)
            || bytes.length !== afterBytes || bytes.length > 131_072 || bytes[0] !== 255 || bytes[1] !== 216
            || bytes.at(-2) !== 255 || bytes.at(-1) !== 217)
            throw new Error("Invalid icon update in the analysis artifact");

        targets.add(target);
    }
};

/** Records the App-owned gate on the exact assessed branch head. */
const recordCheck = async (api, pr, plan, detailsUrl) => {
    const name = pr.base.ref === pr.base.repo.default_branch
        ? "Stashguard / catalogue"
        : `Stashguard / catalogue (${pr.base.ref})`.slice(0, 100);
    const externalId = `stashguard:${pr.number}:${pr.head.sha}`;
    const { check_runs: runs } = await api.request(
        "GET", `/commits/${pr.head.sha}/check-runs?filter=all&per_page=100&check_name=${encodeURIComponent(name)}`,
    );
    const existing = runs.find((run) => run.app?.slug === "stashguard" && run.external_id === externalId);
    const failed = plan.issues.length > 0;
    const check = {
        name,
        external_id: externalId,
        status: "completed",
        conclusion: failed ? "failure" : "success",
        completed_at: new Date().toISOString(),
        details_url: detailsUrl,
        output: {
            title: failed ? "Changes required" : "Catalogue checks passed",
            summary: failed
                ? `Stashguard found ${plan.issues.length} issue(s). See the pull request review for details.`
                : "Stashguard verified the catalogue changes.",
        },
    };

    if (existing) return api.request("PATCH", `/check-runs/${existing.id}`, check);

    return api.request("POST", "/check-runs", { ...check, head_sha: pr.head.sha });
};

/** Commits every valid icon update together and protects against a concurrent push. */
const commitIcons = async (api, pr, updates) => {
    const { createCommitOnBranch } = await api.graphql(commitQuery, {
        input: {
            branch: { repositoryNameWithOwner: pr.head.repo.full_name, refName: `refs/heads/${pr.head.ref}` },
            expectedHeadOid: pr.head.sha,
            message: { headline: "chore(icons): normalize merchant artwork" },
            fileChanges: {
                additions: updates.map(({ target, content }) => ({ path: target, contents: content })),
                deletions: updates.filter(({ path, target }) => path !== target).map(({ path }) => ({ path })),
            },
        },
    });

    return createCommitOnBranch.commit;
};

/** Polls for GitHub to reflect a new commit and calculate its mergeability. */
const readPullRequest = async (api, path, { previous, expected = previous }) => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
        const pr = await api.request("GET", path);
        if (pr.state !== "open" || (pr.head.sha !== previous && pr.head.sha !== expected)) return pr;
        if (pr.head.sha === expected && pr.mergeable !== null) return pr;
        if (attempt === 11) return pr;

        await wait(1_000);
    }
};

/** Publishes an assessment only while the PR still points at the assessed refs. */
export const publishAssessment = async ({ api, assessment, maintainers, artworkUrl, runUrl, eventNumber }) => {
    validatePlan(assessment);
    const { number, base, baseRef, head, plan } = assessment;
    if (number !== eventNumber) throw new Error("Assessment is for a different pull request");
    const path = `/pulls/${number}`;
    /** Confirm the assessed head and the current target branch before publishing. */
    const isCurrent = async (pull, expectedHead) => pull.state === "open" && pull.head.repo
        && pull.head.sha === expectedHead && pull.base.ref === baseRef
        && await readBranchTip(api, pull.base.ref) === base;

    let pr = await readPullRequest(api, path, { previous: head });
    if (!await isCurrent(pr, head)) return;

    let commitUrl;
    let downloadUrl;
    if (plan.updates.length) {
        const sameRepo = pr.head.repo.id === pr.base.repo.id;
        const protectedSource = sameRepo && (pr.head.ref === pr.base.repo.default_branch || pr.head.ref.startsWith("releases/"));
        const canAttemptWrite = !protectedSource && (sameRepo || pr.maintainer_can_modify);

        if (canAttemptWrite) {
            try {
                const commit = await commitIcons(api, pr, plan.updates);
                pr = await readPullRequest(api, path, { previous: head, expected: commit.oid });

                if (pr.state !== "open") return;
                if (pr.head.sha === head) throw new Error("GitHub has not yet reflected the icon commit. Rerun Stashguard.");
                if (!await isCurrent(pr, commit.oid)) return;

                commitUrl = commit.url;
                const renamed = new Map(plan.updates.map(({ path, target }) => [path, target]));
                plan.issues = plan.issues.map((issue) => ({ ...issue, path: renamed.get(issue.path) ?? issue.path }));
            } catch (error) {
                if (![403, 404, 409, 422].includes(error.status)) throw error;

                // A newer push wins. For a branch GitHub will not let the App edit, offer the prepared files.
                pr = await api.request("GET", path);
                if (!await isCurrent(pr, head)) return;
            }
        }

        if (!commitUrl) {
            downloadUrl = artworkUrl;
            for (const { path, target } of plan.updates) {
                plan.issues.push({
                    path,
                    message: `Stashguard could not write to this branch. Replace this icon with the prepared 128×128 JPEG at ${target}${path !== target ? " and remove the original" : ""}.`,
                });
            }
        }
    }

    if (pr.mergeable === false)
        plan.issues.push({ path: null, message: `Resolve the pull request's merge conflicts with ${pr.base.ref} and push the result.` });

    if (plan.issues.length === 0 && pr.mergeable === null)
        throw new Error("GitHub is still calculating mergeability. Rerun Stashguard.");

    // A failed gate takes effect even if the review API is temporarily unavailable.
    if (plan.issues.length) await recordCheck(api, pr, plan, runUrl);
    await reportPullRequest({
        api, pr, plan, maintainers, previousHead: head, commitUrl, downloadUrl, checkUrl: runUrl,
    });

    // Never publish a passing result after a newer contributor revision has taken over.
    if (plan.issues.length === 0) {
        const latest = await api.request("GET", path);
        if (await isCurrent(latest, pr.head.sha)) await recordCheck(api, latest, plan, runUrl);
    }
};

/** Loads only the current trusted workflow's analysis artifact and publishes its result. */
const main = async () => {
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
    const artifact = process.env.STASHGUARD_PLAN;
    if ((await stat(artifact)).size > 32 * 1024 * 1024) throw new Error("Stashguard plan is too large");

    const assessment = JSON.parse(await readFile(artifact, "utf8"));
    const repository = process.env.GITHUB_REPOSITORY;
    const maintainers = (process.env.STASHGUARD_MAINTAINERS?.trim() || repository.split("/")[0])
        .split(/[\s,]+/).filter(Boolean);

    await publishAssessment({
        api: workflowClient(process.env.STASHGUARD_TOKEN),
        assessment,
        maintainers: [...new Set(maintainers)],
        artworkUrl: process.env.STASHGUARD_ARTWORK_URL,
        runUrl: `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`,
        eventNumber: Number(event.pull_request?.number ?? event.inputs?.pull_request),
    });
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
