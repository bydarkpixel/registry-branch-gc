import { createServer } from 'node:http';

export const token = 'glpat-secret-0123456789';

const projectPath = 'shop/web-app';

/**
 * A GitLab API on 127.0.0.1 that keeps state, so that a test can look at what is left after a run.
 *
 * `intercept(request, state)` runs before every request. It can change the state, or return
 * `{ status, headers, body }` or 'disconnect' to answer in place of the server.
 */
export async function startFakeGitLab(overrides = {}) {
    const state = {
        basePath: '',
        hasMetadataDatabase: true,
        images: [],
        manifests: new Set(),
        protectedImageTags: [],
        branches: [branch('main', { default: true, protected: true })],
        gitTags: [],
        protectedBranches: [{ name: 'main' }],
        mergeRequests: [],
        intercept: () => undefined,
        ...overrides,
    };
    const requests = [];

    // Deletions of one test must not reach the data of the next one.
    state.images = structuredClone(state.images);
    state.images.flatMap(({ tags }) => tags).forEach(({ digest }) => state.manifests.add(digest));

    const server = createServer(({ method, url, headers }, response) => {
        const { pathname, searchParams } = new URL(url, 'http://fake');
        const prefix = `${state.basePath}/api/v4/projects/${encodeURIComponent(projectPath)}`;
        const path = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : undefined;
        const request = { method, path, query: Object.fromEntries(searchParams), headers };

        requests.push(request);

        const intercepted = state.intercept(request, state);

        if (intercepted === 'disconnect') {
            response.socket.destroy();

            return;
        }

        const origin = `http://${headers.host}${prefix}`;
        const { status, headers: extra = {}, body } = intercepted ?? answer(request, { state, origin });
        const text = typeof body === 'string' ? body : JSON.stringify(body);

        response.writeHead(status, { 'content-type': 'application/json', ...extra }).end(text);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    return {
        state,
        requests,
        url: `http://127.0.0.1:${server.address().port}${state.basePath}`,
        countRequests: (method, pattern) =>
            requests.filter((request) => request.method === method && pattern.test(request.path)).length,
        tagsLeft: (imageName = 'web') => findImage(state, { name: imageName }).tags.map(({ name }) => name),
        // A pull works when the tag points to a manifest that still exists.
        canPull: (tagName, imageName = 'web') =>
            state.manifests.has(
                findImage(state, { name: imageName }).tags.find(({ name }) => name === tagName)?.digest,
            ),
        close: () =>
            new Promise((resolve) => {
                server.close(resolve);
                server.closeAllConnections();
            }),
    };
}

export function branch(name, fields = {}) {
    return { name, default: false, protected: false, ...fields };
}

export function mergeRequest(iid, sourceBranch, fields = {}) {
    return {
        iid,
        state: 'merged',
        source_branch: sourceBranch,
        source_project_id: 1,
        target_project_id: 1,
        merged_at: '2026-01-01T00:00:00Z',
        closed_at: null,
        updated_at: '2026-01-01T00:00:00Z',
        ...fields,
    };
}

export function image(name, tags, id = 1) {
    return { id, name, tags: tags.map((tag) => (typeof tag === 'string' ? imageTag(tag) : tag)) };
}

export function imageTag(name, fields = {}) {
    return { name, digest: `sha256:${name}`, created_at: '2025-12-01T00:00:00Z', ...fields };
}

function answer(request, { state, origin }) {
    const { method, path, headers, query } = request;

    if (headers['private-token'] !== token) {
        return { status: 401, body: { message: '401 Unauthorized' } };
    }

    if (path === undefined) {
        return notFound();
    }

    const lists = {
        '/registry/repositories': () => state.images.map(({ id, name }) => ({ id, name })),
        '/protected_branches': () => state.protectedBranches,
        '/merge_requests': () => state.mergeRequests,
        '/repository/tags': () => search(state.gitTags, query),
        '/repository/branches': () => search(state.branches, query),
    };

    if (method === 'GET' && lists[path]) {
        return offsetPage(lists[path](), { path, query, origin });
    }

    const [, iid] = path.match(/^\/merge_requests\/(\d+)$/) ?? [];

    if (method === 'GET' && iid) {
        const found = state.mergeRequests.find((item) => item.iid === Number(iid));

        return found ? { status: 200, body: found } : notFound();
    }

    return answerImageTags(request, { state, origin });
}

function answerImageTags({ method, path, query }, { state, origin }) {
    const [, id, tagName] = path.match(/^\/registry\/repositories\/(\d+)\/tags(?:\/([^/]+))?$/) ?? [];
    const found = findImage(state, { id: Number(id) });

    if (!found) {
        return notFound();
    }

    if (!tagName) {
        const names = found.tags.map(({ name }) => ({ name }));

        return query.pagination === 'keyset'
            ? keysetPage(names, { path, query, origin, state })
            : offsetPage(names, { path, query, origin });
    }

    const tag = found.tags.find(({ name }) => name === decodeURIComponent(tagName));

    if (!tag) {
        return notFound();
    }

    return method === 'DELETE' ? deleteTag(tag, found, state) : { status: 200, body: tag };
}

/** Like the GitLab registry: removes the tag, never the manifest that other tags may use. */
function deleteTag(tag, found, state) {
    if (state.protectedImageTags.includes(tag.name)) {
        return { status: 403, body: { message: '403 Forbidden' } };
    }

    found.tags = found.tags.filter((item) => item !== tag);

    return { status: 200, body: '' };
}

function offsetPage(items, { path, query, origin }) {
    const size = Number(query.per_page ?? 20);
    const page = Number(query.page ?? 1);
    const link = (rel, number) =>
        `<${origin}${path}?${new URLSearchParams({ ...query, page: number, per_page: size })}>; rel="${rel}"`;
    const links = [link('first', 1), link('last', Math.max(1, Math.ceil(items.length / size)))];

    if (page * size < items.length) {
        links.unshift(link('next', page + 1));
    }

    return { status: 200, headers: { link: links.join(', ') }, body: items.slice((page - 1) * size, page * size) };
}

function keysetPage(items, { path, query, origin, state }) {
    if (!state.hasMetadataDatabase) {
        return { status: 405, body: { message: '405 Method Not Allowed' } };
    }

    const size = Number(query.per_page ?? 20);
    const sorted = items.toSorted((first, second) => (first.name < second.name ? -1 : 1));
    const rest = sorted.filter(({ name }) => !query.last || name > query.last);
    const body = rest.slice(0, size);
    const next = `${origin}${path}?${new URLSearchParams({ ...query, last: body.at(-1)?.name })}`;

    return { status: 200, headers: rest.length > size ? { link: `<${next}>; rel="next"` } : {}, body };
}

function search(items, query) {
    return items.filter(({ name }) => name.toLowerCase().includes((query.search ?? '').toLowerCase()));
}

function findImage(state, { id, name }) {
    return state.images.find((item) => item.id === id || item.name === name);
}

function notFound() {
    return { status: 404, body: { message: '404 Not Found' } };
}
