import { createHash } from "node:crypto";

const botLogin = "stashguard[bot]";
const reportMarker = "<!-- stashguard-report -->";
const reviewPrefix = "<!-- stashguard-review:";
const threadPrefix = "<!-- stashguard-thread:";
const fileOnlyMarker = "<!-- stashguard-file-only -->";
const transformationsStart = "<!-- stashguard-transformations-start -->";
const transformationsEnd = "<!-- stashguard-transformations-end -->";
const commentLimit = 25;

/** Keep contributor-controlled paths and messages inert in GitHub Markdown. */
const escapeText = (value, maxLength = 400) => {
    const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "@": "&#64;" };
    const singleLine = String(value).replace(/\s+/gu, " ");
    const shortened = singleLine.length > maxLength
        ? `${singleLine.slice(0, maxLength)}…`
        : singleLine;

    return shortened
        .replace(/[\\`*_\[\]{}()#|~]/gu, "\\$&")
        .replace(/[&<>@]/gu, (char) => entities[char]);
};

/** Assert the PR still represents the revision and stage being published. */
const assertCurrent = async (api, pr) => {
    const live = await api.request("GET", `/pulls/${pr.number}`);

    if (
        live.state !== "open" || live.head.sha !== pr.head.sha ||
        live.base.ref !== pr.base.ref || live.draft !== pr.draft
    ) throw new Error("The pull request changed while Stashguard was reporting.");

    return live;
};

/** Return the right-side lines GitHub exposes in this file's diff hunks. */
const rightLines = (patch = "") => {
    const lines = new Set();
    let lineNumber;

    for (const line of patch.split("\n")) {
        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);

        if (hunk) {
            lineNumber = Number(hunk[1]);
        } else if (lineNumber !== undefined && /^[ +]/u.test(line)) {
            lines.add(lineNumber);
            lineNumber += 1;
        }
    }

    return lines;
};

/** Group findings by their exact diff line, using the changed file as a fallback. */
const reviewTargets = (files, issues, updates, fileOnly) => {
    const fileMap = new Map(files.map((file) => [file.filename, file]));
    const renamed = new Map(updates.map(({ path, target }) => [path, target]));
    const patches = new Map();
    const targets = new Map();

    for (const issue of issues) {
        const originalPath = issue.anchorPath ?? issue.path;
        const path = renamed.get(originalPath) ?? originalPath;
        const file = fileMap.get(path);

        if (!file) continue;

        if (!patches.has(path)) patches.set(path, rightLines(file.patch ?? ""));

        const line = !fileOnly && path === issue.path &&
            patches.get(path).has(issue.line) ? issue.line : undefined;
        const key = JSON.stringify([path, line]);
        const target = targets.get(key) ?? { path, line, messages: new Set() };

        target.messages.add(escapeText(issue.message));
        targets.set(key, target);
    }

    return [...targets.values()].slice(0, commentLimit);
};

/** Keep individual review threads bounded even when a file has many errors. */
const threadBody = (marker, messages) => [
    marker,
    ...[...messages].slice(0, 8),
    messages.size > 8 ? "See the Stashguard summary for the remaining findings." : "",
].filter(Boolean).join("\n\n");

/** Submit a blocking review and add one file-level thread where no line can be used. */
const publishBlockingReview = async ({ api, pr, route, plan, active, commitUrl }) => {
    const digest = createHash("sha256").update(pr.head.sha).update(
        JSON.stringify(plan.issues.map((issue) => JSON.stringify(issue)).sort()),
    ).digest("hex");
    const marker = `${reviewPrefix}${digest} -->`;
    const lineMarker = `${threadPrefix}${digest}:line -->`;
    const fileMarker = `${threadPrefix}${digest}:file -->`;
    const files = await api.pages(`${route}/files`);
    const matching = active.find((review) => review.body?.startsWith(marker));
    const updates = commitUrl ? plan.updates : [];
    let targets = reviewTargets(files, plan.issues, updates,
        matching?.body.includes(fileOnlyMarker));
    let review = matching;

    if (!matching) {
        const body = `${marker}\nPlease address the catalogue findings in the Stashguard summary.`;
        const inline = targets.filter(({ line }) => line !== undefined).map(
            ({ path, line, messages }) => ({
                body: threadBody(lineMarker, messages),
                path,
                line,
                side: "RIGHT",
            }),
        );

        await assertCurrent(api, pr);

        try {
            review = await api.request("POST", `${route}/reviews`, {
                body,
                commit_id: pr.head.sha,
                event: "REQUEST_CHANGES",
                ...(inline.length ? { comments: inline } : {}),
            });
        } catch (error) {
            // GitHub can reject an anchor despite returning its line in the patch.
            if (error.status !== 422 || inline.length === 0) throw error;

            await assertCurrent(api, pr);

            review = await api.request("POST", `${route}/reviews`, {
                body: `${body}\n${fileOnlyMarker}`,
                commit_id: pr.head.sha,
                event: "REQUEST_CHANGES",
            });
            targets = reviewTargets(files, plan.issues, updates, true);
        }
    }

    const fileTargets = targets.filter(({ line }) => line === undefined);

    if (fileTargets.length > 0) {
        const existing = await api.pages(`${route}/comments`);
        const alreadyCommented = new Set(existing.filter((comment) =>
            comment.user?.login === botLogin && comment.body?.startsWith(fileMarker),
        ).map(({ path }) => path));

        await assertCurrent(api, pr);

        for (const { path, messages } of fileTargets) {
            if (alreadyCommented.has(path)) continue;

            try {
                await api.request("POST", `${route}/comments`, {
                    body: threadBody(fileMarker, messages),
                    commit_id: pr.head.sha,
                    path,
                    subject_type: "file",
                });
            } catch (error) {
                // Binary, deleted, and suppressed diffs may still reject file-level comments.
                if (error.status !== 422) throw error;
            }
        }
    }

    return { id: review.id, digest };
};

/** Dismiss superseded Stashguard reviews and resolve their own conversations. */
const clearEarlierFeedback = async (api, pr, route, earlier, current) => {
    let needsMaintainer = false;
    let cursor = null;

    await assertCurrent(api, pr);

    for (const review of earlier) {
        if (review.id === current?.id) continue;

        try {
            await api.request("PUT", `${route}/reviews/${review.id}/dismissals`, {
                event: "DISMISS",
                message: current
                    ? "Stashguard replaced this review with the findings for the current revision."
                    : "The current revision passed Stashguard's catalogue checks.",
            });
        } catch (error) {
            if (![403, 404, 422].includes(error.status)) throw error;

            needsMaintainer = true;
        }
    }

    do {
        const { node } = await api.graphql(`
            query StashguardThreads($id: ID!, $cursor: String) {
                node(id: $id) {
                    ... on PullRequest {
                        headRefOid
                        reviewThreads(first: 100, after: $cursor) {
                            pageInfo { hasNextPage endCursor }
                            nodes {
                                id isResolved viewerCanResolve
                                comments(first: 1) { nodes { body author { login } } }
                            }
                        }
                    }
                }
            }
        `, { id: pr.node_id, cursor });

        if (node?.headRefOid !== pr.head.sha)
            throw new Error("The pull request changed while Stashguard was clearing feedback.");

        for (const thread of node.reviewThreads.nodes) {
            const first = thread.comments.nodes[0];

            if (thread.isResolved || first?.author?.login !== botLogin ||
                !first.body?.startsWith(threadPrefix) ||
                first.body.startsWith(`${threadPrefix}${current?.digest}:`)) continue;

            if (!thread.viewerCanResolve) {
                needsMaintainer = true;
                continue;
            }

            await api.graphql(`
                mutation ResolveStashguardThread($id: ID!) {
                    resolveReviewThread(input: { threadId: $id }) { thread { id } }
                }
            `, { id: thread.id });
        }

        const page = node.reviewThreads.pageInfo;
        cursor = page.hasNextPage ? page.endCursor : null;
    } while (cursor);

    return needsMaintainer;
};

/** Start maintainer handoff once per passing head, after bot checks clear. */
const requestMaintainers = async ({ api, pr, route, maintainers, previous, reviews }) => {
    if (pr.draft) return { message: "Mark this draft ready for review to request a maintainer." };

    const author = pr.user?.login.toLowerCase();
    const eligible = maintainers.filter((login) => ![author, botLogin].includes(login.toLowerCase()));

    if (!eligible.length) return { message: "No other maintainer is configured for review." };

    const marker = `<!-- stashguard-handoff:${pr.head.sha} -->`;
    const message = `Maintainer review requested or recorded for ${eligible.map((login) =>
        `<code>${escapeText(login)}</code>`,
    ).join(", ")}.`;

    if (previous?.includes(marker)) return { marker, message };

    const live = await assertCurrent(api, pr);
    const requested = new Set(live.requested_reviewers.map(({ login }) => login.toLowerCase()));
    const reviewed = new Set(reviews.filter(({ commit_id, state }) =>
        commit_id === pr.head.sha && !["PENDING", "DISMISSED"].includes(state),
    ).map((review) => review.user?.login.toLowerCase()));
    const reviewers = eligible.filter((login) => !requested.has(login.toLowerCase()) &&
        !reviewed.has(login.toLowerCase()));

    if (reviewers.length > 0)
        await api.request("POST", `${route}/requested_reviewers`, { reviewers });

    return { marker, message };
};

/** List transformations and keep them visible when GitHub reruns a bot-authored head. */
const transformationSummary = (plan, commitUrl, previousHead, previous, headMarker) => {
    if (!commitUrl || !plan.updates.length) {
        if (!previous?.includes(headMarker)) return "";

        const start = previous.indexOf(transformationsStart);
        const end = previous.indexOf(transformationsEnd);

        return start >= 0 && end > start
            ? previous.slice(start, end + transformationsEnd.length) : "";
    }

    const changes = plan.updates.slice(0, 30).map((update) => {
        const file = `<code>${escapeText(update.path, 160)}</code>`;
        const target = update.path === update.target
            ? "" : ` → <code>${escapeText(update.target, 160)}</code>`;
        return `- ${file}${target} · ${update.width}×${update.height} → 128×128 · ` +
            `${update.beforeBytes} → ${update.afterBytes} bytes`;
    });

    if (plan.updates.length > changes.length)
        changes.push(`- ${plan.updates.length - changes.length} more icons in the commit.`);

    return [
        transformationsStart,
        `#### ${plan.updates.length} ${plan.updates.length === 1 ? "icon" : "icons"} updated`,
        "",
        "Stashguard normalized the icons to 128×128 JPEGs, optimized the encoding, and removed metadata.",
        `[View the normalization commit](${commitUrl}).` + (previousHead
            ? ` Source revision <code>${previousHead.slice(0, 7)}</code>.` : ""),
        "",
        ...changes,
        transformationsEnd,
    ].join("\n");
};

/** Update the bot's public verdict and bring GitHub reviews in sync with that verdict. */
export const reportPullRequest = async ({
    api, pr, plan, maintainers, previousHead, commitUrl, checkUrl, downloadUrl, deferred,
}) => {
    const route = `/pulls/${pr.number}`;
    const commentsRoute = `/issues/${pr.number}/comments`;
    const [comments, reviews] = await Promise.all([
        api.pages(commentsRoute), api.pages(`${route}/reviews`),
    ]);
    const existing = comments.find((comment) => comment.user?.login === botLogin &&
        comment.body?.startsWith(reportMarker));
    const active = reviews.filter((review) => review.user?.login === botLogin &&
        review.state === "CHANGES_REQUESTED" && review.body?.startsWith(reviewPrefix));
    const blocked = plan.issues.length > 0;
    const current = blocked && pr.user?.login !== botLogin
        ? await publishBlockingReview({ api, pr, route, plan, active, commitUrl }) : undefined;
    const earlier = active.some(({ id }) => id !== current?.id);
    const possiblyUnresolved = existing?.body.includes("A maintainer may need to clear") ||
        (!blocked && existing?.body.includes("**Changes requested.**"));
    const needsMaintainer = (earlier || possiblyUnresolved) &&
        await clearEarlierFeedback(api, pr, route, active, current);
    const handoff = blocked ? undefined : await requestMaintainers({
        api, pr, route, maintainers, previous: existing?.body, reviews,
    });
    const headMarker = `<!-- stashguard-head:${pr.head.sha} -->`;
    const transforms = transformationSummary(
        plan, commitUrl, previousHead, existing?.body, headMarker,
    );
    const findings = plan.issues.slice(0, 40).map(({ path, line, message }) => {
        const location = path ? `<code>${escapeText(path, 160)}${line ? `:${line}` : ""}</code> ` : "";

        return `- ${location}${escapeText(message)}`;
    });

    if (plan.issues.length > findings.length)
        findings.push(`- ${plan.issues.length - findings.length} more findings in the stashguard-plan artifact on the workflow run.`);

    const verdict = blocked ? "**Changes requested.**" : "**Catalogue checks passed.**";
    const { icons, rules, rights } = plan.counts;
    const checked = `Checked ${icons} ${icons === 1 ? "icon" : "icons"}, ` +
        `${rules} ${rules === 1 ? "rule" : "rules"}, and ` +
        `${rights} ${rights === 1 ? "rights record" : "rights records"} ` +
        `on <code>${pr.head.sha.slice(0, 7)}</code>.`;
    const body = [
        [reportMarker, headMarker, handoff?.marker].filter(Boolean).join("\n"),
        "### Stashguard catalogue review",
        `${verdict} ${checked}`,
        ...(blocked ? ["#### What to fix", findings.join("\n")] : []),
        deferred ? "Stashguard will normalize the eligible icons on the target branch after merge." : "",
        deferred && downloadUrl ? `[Preview the prepared JPEGs](${downloadUrl}).` : "",
        transforms,
        handoff?.message,
        needsMaintainer ? "A maintainer may need to clear earlier Stashguard review feedback." : "",
        checkUrl ? `[Open the Stashguard check](${checkUrl})` : "",
    ].filter(Boolean).join("\n\n");

    if (body === existing?.body) return;

    await assertCurrent(api, pr);

    if (existing) {
        await api.request("PATCH", `/issues/comments/${existing.id}`, { body });
    } else {
        await api.request("POST", commentsRoute, { body });
    }
};
