const repositoryPattern = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;

export class GitHubError extends Error {
    constructor(method, route, status, details) {
        super(`GitHub ${method} ${route} returned ${status}: ${details}`);
        this.status = status;
    }
}

/** Creates a client confined to the configured GitHub API and repository. */
export const github = ({ token, repository, apiUrl, graphqlUrl }) => {
    if (!token || !repositoryPattern.test(repository))
        throw new Error("Stashguard requires a GitHub token and repository");

    /** Sends an API request without following redirects that could change its destination. */
    const send = async (method, url, body) => {
        const response = await fetch(url, {
            method,
            headers: {
                Accept: "application/vnd.github+json",
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
                "X-GitHub-Api-Version": "2026-03-10",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
        });

        if (response.status === 204) return undefined;

        const data = await response.json();
        if (!response.ok) throw new GitHubError(method, url.pathname, response.status, data.message ?? "Request failed");

        return data;
    };

    /** Calls a REST endpoint within the repository. */
    const request = (method, route, body) => {
        if (!route.startsWith("/") || route.includes("\\") || route.split("/").includes(".."))
            throw new Error("Expected a repository-relative GitHub API path");

        return send(method, new URL(`${apiUrl}/repos/${repository}${route}`), body);
    };

    /** Retrieves every page of a REST list endpoint. */
    const pages = async (route) => {
        const rows = [];

        for (let page = 1; ; page += 1) {
            const response = await request("GET", `${route}${route.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
            if (!Array.isArray(response)) throw new Error("Expected a paginated GitHub list");
            rows.push(...response);
            if (response.length < 100) return rows;
        }
    };

    /** Executes a GitHub GraphQL operation with separately encoded variables. */
    const graphql = async (query, variables) => {
        const { data, errors } = await send("POST", new URL(graphqlUrl), { query, variables });

        if (errors?.length) {
            // Input validation failures indicate a bot request error rather than a denied branch write.
            const invalid = errors.some(({ extensions }) => Array.isArray(extensions?.problems));
            const forbidden = errors.some(({ type }) => ["FORBIDDEN", "NOT_FOUND"].includes(type));
            const status = invalid ? 400 : forbidden ? 403 : 422;
            throw new GitHubError("POST", "/graphql", status, errors.map(({ message }) => message).join("; "));
        }

        return data;
    };

    return { request, pages, graphql };
};

/** Reads the target branch's current commit, independent of the PR's cached base SHA. */
export const readBranchTip = async (api, branch) => {
    const name = branch.split("/").map(encodeURIComponent).join("/");
    const { object } = await api.request("GET", `/git/ref/heads/${name}`);
    return object.sha;
};

/** Atomically applies icon replacements only to the branch revision being reviewed. */
export const commitIcons = async (api, { repository, branch, expectedHead }, updates) => {
    const { createCommitOnBranch } = await api.graphql(`mutation NormalizeIcons($input: CreateCommitOnBranchInput!) {
        createCommitOnBranch(input: $input) { commit { oid url } }
    }`, {
        input: {
            branch: { repositoryNameWithOwner: repository, branchName: branch },
            expectedHeadOid: expectedHead,
            message: { headline: "chore(icons): normalize merchant artwork" },
            fileChanges: {
                additions: updates.map(({ target, content }) => ({ path: target, contents: content })),
                deletions: updates.filter(({ path, target }) => path !== target).map(({ path }) => ({ path })),
            },
        },
    });

    return createCommitOnBranch.commit;
};

/** Creates the client from the isolated job's environment. */
export const workflowClient = (token) => github({
    token,
    repository: process.env.GITHUB_REPOSITORY,
    apiUrl: process.env.GITHUB_API_URL,
    graphqlUrl: process.env.GITHUB_GRAPHQL_URL,
});
