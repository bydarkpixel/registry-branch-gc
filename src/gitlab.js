import { GitLabError } from './errors.js';

const attempts = 4;
const longestWaitInSeconds = 300;
const timeoutInMilliseconds = 60_000;

export function createGitLab({ url, token, project, wait }) {
    const base = `${url}/api/v4/projects/${encodeURIComponent(project)}`;

    async function send(method, path) {
        try {
            const response = await fetch(base + path, {
                method,
                headers: { 'PRIVATE-TOKEN': token, Accept: 'application/json' },
                // A followed redirect could carry the token to another host.
                redirect: 'manual',
                signal: AbortSignal.timeout(timeoutInMilliseconds),
            });

            return { status: response.status, headers: response.headers, text: await response.text() };
        } catch (error) {
            return { status: 0, problem: error.cause?.code ?? error.name };
        }
    }

    async function request(method, path) {
        for (let attempt = 1; ; attempt++) {
            const response = await send(method, path);

            if (attempt === attempts || !shouldRetry(method, response.status)) {
                return response;
            }

            const seconds = findWaitingTime(response, attempt);

            if (seconds > longestWaitInSeconds) {
                return response;
            }

            await wait(seconds * 1000);
        }
    }

    async function get(path) {
        const response = await request('GET', path);

        if (response.status !== 200) {
            throw new GitLabError(describeProblem(`GET ${withoutQuery(path)}`, response), response.status);
        }

        try {
            return { data: JSON.parse(response.text), link: response.headers.get('link') };
        } catch {
            throw new GitLabError(`GET ${withoutQuery(path)}: the answer is not JSON.`);
        }
    }

    /** Reads all pages or throws. Half of a list must never look like a whole one. */
    async function list(path, fields, query = {}) {
        const items = [];
        const seen = new Set();
        let search = new URLSearchParams({ per_page: 100, ...query }).toString();

        while (search !== undefined) {
            if (seen.has(search)) {
                throw new GitLabError(`GET ${path}: the page links go in a circle.`);
            }

            seen.add(search);

            const { data, link } = await get(`${path}?${search}`);

            if (!Array.isArray(data)) {
                throw new GitLabError(`GET ${path}: the answer is not a list.`);
            }

            // Only keyset pagination ends without a Link header.
            if (!link && query.pagination !== 'keyset') {
                throw new GitLabError(`GET ${path}: there is no Link header, so the list may be incomplete.`);
            }

            items.push(...data);
            search = findNextSearch(path, link);
        }

        return checkFields(path, items, fields);
    }

    async function listImageTags(imageId) {
        const path = `/registry/repositories/${imageId}/tags`;

        try {
            return await list(path, { name: 'string' }, { pagination: 'keyset', order_by: 'name', sort: 'asc' });
        } catch (error) {
            // A self-managed registry without the metadata database has only offset pagination.
            if (error.status !== 405) {
                throw error;
            }

            return list(path, { name: 'string' });
        }
    }

    async function getOrNull(path) {
        try {
            return (await get(path)).data;
        } catch (error) {
            if (error.status !== 404) {
                throw error;
            }

            return null;
        }
    }

    /** Returns false when the tag was not there anymore. */
    async function deleteImageTag(imageId, tagName) {
        const path = imageTagPath(imageId, tagName);
        const response = await request('DELETE', path);

        if (response.status !== 404 && (response.status < 200 || response.status > 299)) {
            throw new GitLabError(describeProblem('DELETE', response), response.status);
        }

        return response.status !== 404;
    }

    return {
        listImages: () => list('/registry/repositories', { id: 'number', name: 'string' }),
        listImageTags,
        listProtectedBranches: () => list('/protected_branches', { name: 'string' }),
        listMergeRequests: () =>
            list(
                '/merge_requests',
                { iid: 'number', state: 'string', source_branch: 'string' },
                { scope: 'all', state: 'all', order_by: 'created_at', sort: 'asc' },
            ),
        listGitTags: (search) => list('/repository/tags', { name: 'string' }, search && { search }),
        listBranches: (search) => list('/repository/branches', { name: 'string' }, search && { search }),
        getMergeRequest: (iid) => getOrNull(`/merge_requests/${iid}`),
        getImageTag: (imageId, tagName) => getOrNull(imageTagPath(imageId, tagName)),
        deleteImageTag,
    };
}

/** An entry without its name could be the live branch that protects an image. */
function checkFields(path, items, fields) {
    const isComplete = items.every((item) =>
        Object.entries(fields).every(([field, type]) => typeof item?.[field] === type),
    );

    if (!isComplete) {
        throw new GitLabError(`GET ${path}: an entry has no ${Object.keys(fields).join(' or ')}.`);
    }

    return items;
}

function imageTagPath(imageId, tagName) {
    return `/registry/repositories/${imageId}/tags/${encodeURIComponent(tagName)}`;
}

/** After an unclear answer to DELETE nobody knows if it worked, so only a refusal (429) is sent again. */
function shouldRetry(method, status) {
    return status === 429 || (method === 'GET' && (status === 0 || status >= 500));
}

function findWaitingTime(response, attempt) {
    const retryAfter = Number.parseInt(response.headers?.get('retry-after'), 10);

    return retryAfter >= 0 ? retryAfter : 2 ** (attempt - 1);
}

/** Uses only the query of the link, so that the token always goes to the configured address. */
function findNextSearch(path, link) {
    const next = link?.match(/<([^>]*)>\s*;\s*rel="?next"?/);

    if (!next) {
        return undefined;
    }

    if (!URL.canParse(next[1], 'http://localhost')) {
        throw new GitLabError(`GET ${path}: the link to the next page is not a URL.`);
    }

    return new URL(next[1], 'http://localhost').searchParams.toString();
}

function withoutQuery(path) {
    return path.split('?')[0];
}

function describeProblem(what, { status, problem }) {
    if (status === 0) {
        return `${what}: no connection (${problem}).`;
    }

    const hints = {
        401: 'The token is wrong or has expired.',
        403: 'The token has no permission. See "Token" in the README.',
        404: 'Not found. Check the URL and the project, and that the token can see it.',
        429: 'Too many requests. Try again later.',
    };
    const redirectHint = 'The server sends a redirect, which is not followed. Use the final address of GitLab.';

    return `${what}: status ${status}. ${status >= 300 && status < 400 ? redirectHint : (hints[status] ?? '')}`.trim();
}
