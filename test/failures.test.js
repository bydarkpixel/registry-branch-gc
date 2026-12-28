import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branch, image, mergeRequest, startFakeGitLab } from './support/fake-gitlab.js';
import { run, start } from './support/run.js';

const args = ['--tag', '{branch}', '--delete'];
const deadImage = { images: [image('web', ['done'])], mergeRequests: [mergeRequest(1, 'done')] };

function manyOfEverything() {
    const numbers = Array.from({ length: 150 }, (_, index) => index + 1);

    return {
        images: numbers.map((number) => image(`image-${number}`, number === 1 ? numbers.map(String) : [], number)),
        branches: [branch('main', { default: true }), ...numbers.map((number) => branch(`branch-${number}`))],
        gitTags: numbers.map((number) => ({ name: `tag-${number}` })),
        protectedBranches: numbers.map((number) => ({ name: `rule-${number}` })),
        mergeRequests: numbers.map((number) => mergeRequest(number, `dead-${number}`)),
    };
}

const lists = [
    '/registry/repositories',
    '/registry/repositories/1/tags',
    '/protected_branches',
    '/merge_requests',
    '/repository/tags',
    '/repository/branches',
];

for (const path of lists) {
    test(`a failure on the second page of ${path} deletes nothing`, async (context) => {
        const gitlab = await start(context, {
            ...manyOfEverything(),
            intercept: (request) =>
                request.path === path && (request.query.page === '2' || request.query.last)
                    ? { status: 500, body: { message: 'broken' } }
                    : undefined,
        });
        gitlab.state.images[1].tags = image('', ['dead-1']).tags;

        const result = await run(gitlab, args);

        assert.equal(result.code, 1);
        assert.equal(result.output, '');
        assert.match(result.errors, new RegExp(`^GET ${path}: status 500\\.\\nNothing was deleted`));
        assert.equal(gitlab.countRequests('DELETE', /./), 0);
        assert.deepEqual(gitlab.tagsLeft('image-2'), ['dead-1']);
    });
}

test('answers that are not a complete list delete nothing', async (context) => {
    const link = '<http://fake/?page=1&per_page=100>; rel="first"';
    const main = branch('main', { default: true });
    const circle = '<http://fake/?per_page=100>; rel="next"';
    const answers = {
        'a missing Link header': [{ status: 200, body: [main] }, /no Link header/],
        'an object': [{ status: 200, headers: { link }, body: { message: 'hello' } }, /not a list/],
        'a login page': [{ status: 200, headers: { link }, body: '<html>' }, /not JSON/],
        'an entry without a name': [{ status: 200, headers: { link }, body: [main, {}] }, /has no name/],
        'an empty list': [{ status: 200, headers: { link }, body: [] }, /no default branch/],
        'page links in a circle': [{ status: 200, headers: { link: circle }, body: [main] }, /in a circle/],
        'a broken page link': [
            { status: 200, headers: { link: '<http://[broken>; rel="next"' }, body: [main] },
            /the link to the next page is not a URL/,
        ],
        'no access': [{ status: 403, body: {} }, /no permission/],
        'an unknown project': [{ status: 404, body: {} }, /Not found/],
    };

    for (const [name, [answer, expected]] of Object.entries(answers)) {
        const gitlab = await start(context, {
            ...deadImage,
            intercept: ({ path }) => (path === '/repository/branches' ? answer : undefined),
        });
        const result = await run(gitlab, args);

        assert.equal(result.code, 1, name);
        assert.match(result.errors, expected, name);
        assert.deepEqual(gitlab.tagsLeft(), ['done'], name);
    }
});

test('short problems are tried again, with the waiting time that GitLab asks for', async (context) => {
    const problems = [
        { status: 429, headers: { 'retry-after': '17' }, body: {} },
        { status: 502, body: '<html>' },
        'disconnect',
    ];
    const gitlab = await start(context, {
        ...deadImage,
        intercept: ({ path }) => (path === '/repository/branches' ? problems.shift() : undefined),
    });

    const result = await run(gitlab, args);

    assert.equal(result.code, 0);
    assert.deepEqual(result.waits, [17_000, 2000, 4000]);
    assert.deepEqual(gitlab.tagsLeft(), []);
});

test('a refused deletion is sent again after the waiting time', async (context) => {
    const answers = [{ status: 429, headers: { 'retry-after': '3' }, body: {} }];
    const gitlab = await start(context, {
        ...deadImage,
        intercept: ({ method }) => (method === 'DELETE' ? answers.shift() : undefined),
    });

    const result = await run(gitlab, args);

    assert.deepEqual(result.waits, [3000]);
    assert.deepEqual(gitlab.tagsLeft(), []);
});

test('a very long waiting time ends the run', async (context) => {
    const gitlab = await start(context, {
        ...deadImage,
        intercept: () => ({ status: 429, headers: { 'retry-after': '3600' }, body: {} }),
    });

    const result = await run(gitlab, args);

    assert.equal(result.code, 1);
    assert.deepEqual(result.waits, []);
    assert.match(result.errors, /Too many requests/);
});

test('no connection ends the run', async () => {
    const gitlab = await startFakeGitLab(deadImage);
    await gitlab.close();

    const result = await run(gitlab, args);

    assert.equal(result.code, 1);
    assert.match(result.errors, /no connection \(ECONNREFUSED\)/);
});

test('the token never goes to another address', async (context) => {
    const other = await start(context, deadImage);
    const redirecting = await start(context, {
        ...deadImage,
        intercept: () => ({ status: 302, headers: { location: `${other.url}/api/v4/projects/1` }, body: '' }),
    });
    const linking = await start(context, {
        ...deadImage,
        intercept: ({ path, query }) =>
            path === '/repository/branches' && !query.page
                ? {
                      status: 200,
                      headers: { link: `<${other.url}/steal?page=2&per_page=100>; rel="next"` },
                      body: [branch('main', { default: true })],
                  }
                : undefined,
    });

    const redirected = await run(redirecting, args);
    await run(linking, args);

    assert.equal(redirected.code, 1);
    assert.match(redirected.errors, /sends a redirect, which is not followed/);
    assert.ok(linking.requests.some(({ path, query }) => path === '/repository/branches' && query.page === '2'));
    assert.equal(other.requests.length, 0);
});

test('GitLab can live under a path', async (context) => {
    const gitlab = await start(context, { ...deadImage, basePath: '/tools/gitlab' });

    const result = await run({ url: `${gitlab.url}/` }, args);

    assert.equal(result.code, 0);
    assert.deepEqual(gitlab.tagsLeft(), []);
});
