import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branch, image, imageTag, mergeRequest } from './support/fake-gitlab.js';
import { run, start } from './support/run.js';

const args = ['--tag', '{branch}', '--tag', 'mr-{mr}', '--delete'];

function manyDead(count) {
    const numbers = Array.from({ length: count }, (_, index) => index + 1);

    return {
        images: [image('web', [...numbers.map((number) => `topic-${number}-x`), 'main'])],
        mergeRequests: numbers.map((number) => mergeRequest(number, `topic/${number}-x`)),
    };
}

test('a kept tag stays pullable when a deleted tag has the same digest', async (context) => {
    const digest = 'sha256:shared';
    const gitlab = await start(context, {
        images: [
            image('web', [imageTag('done', { digest }), imageTag('main', { digest }), imageTag('v1', { digest })]),
        ],
        mergeRequests: [mergeRequest(1, 'done')],
    });

    await run(gitlab, args);

    assert.deepEqual(gitlab.tagsLeft(), ['main', 'v1']);
    assert.ok(gitlab.canPull('main') && gitlab.canPull('v1'));
    assert.equal(gitlab.countRequests('DELETE', /./), 1);
    assert.equal(gitlab.countRequests('DELETE', /^\/registry\/repositories\/1\/tags\/done$/), 1);
});

for (const hasMetadataDatabase of [true, false]) {
    test(`all pages are read, ${hasMetadataDatabase ? 'with' : 'without'} the metadata database`, async (context) => {
        const gitlab = await start(context, { ...manyDead(250), hasMetadataDatabase });

        const result = await run(gitlab, [...args, '--max', '1000']);

        assert.equal(result.code, 0);
        assert.deepEqual(gitlab.tagsLeft(), ['main']);
    });
}

test('a live branch on the last page of a long list protects its image', async (context) => {
    const gitlab = await start(context, {
        ...manyDead(3),
        branches: [
            branch('main', { default: true }),
            ...Array.from({ length: 230 }, (_, index) => branch(`other-${index}`)),
            branch('topic/2-x'),
        ],
    });

    await run(gitlab, args);

    assert.deepEqual(gitlab.tagsLeft(), ['topic-2-x', 'main']);
});

test('--max limits one run, the next run continues', async (context) => {
    const gitlab = await start(context, manyDead(5));

    const dryRun = await run(gitlab, ['--tag', '{branch}', '--max', '2']);
    const first = await run(gitlab, [...args, '--max', '2']);

    assert.match(dryRun.output, /2 delete,/);
    assert.equal(first.row('web:topic-5-x'), 'keep: over the limit of 2 in one run, maybe next time');
    assert.equal(gitlab.tagsLeft().length, 4);

    await run(gitlab, [...args, '--max', '2']);

    assert.equal(gitlab.tagsLeft().length, 2);
});

test('a branch, git tag or merge request that comes back during the run saves its image', async (context) => {
    const gitlab = await start(context, {
        images: [image('web', ['a-dead', 'back-as-branch', 'back-as-tag', 'mr-4'])],
        mergeRequests: [
            mergeRequest(1, 'a-dead'),
            mergeRequest(2, 'back/as-branch'),
            mergeRequest(3, 'back-as-tag'),
            mergeRequest(4, 'other'),
        ],
        intercept({ method }, state) {
            // The first deletion happens after all lists were read.
            if (method === 'DELETE') {
                state.branches.push(branch('Back_As_Branch'));
                state.gitTags.push({ name: 'back/as.tag' });
                state.mergeRequests[3] = mergeRequest(4, 'other', { state: 'opened' });
            }
        },
    });

    const result = await run(gitlab, args);

    assert.equal(result.code, 0);
    assert.deepEqual(gitlab.tagsLeft(), ['back-as-branch', 'back-as-tag', 'mr-4']);
    assert.equal(result.row('web:back-as-branch'), 'keep: Back_As_Branch was created during this run');
    assert.equal(result.row('web:back-as-tag'), 'keep: back/as.tag was created during this run');
    assert.equal(result.row('web:mr-4'), 'keep: !4 is not merged or closed anymore');
});

test('with a suffix pattern a new branch for any possible name saves the image', async (context) => {
    for (const name of ['topic', 'topic-longword-abc', 'topic/longword']) {
        const gitlab = await start(context, {
            images: [image('web', ['topic-longword-abc'])],
            mergeRequests: [mergeRequest(1, 'topic-longword')],
            intercept({ query }, state) {
                if (query.search && state.branches.length === 1) {
                    state.branches.push(branch(name));
                }
            },
        });

        await run(gitlab, ['--tag', '{branch}-*', '--delete']);

        assert.equal(gitlab.tagsLeft().length, 1, name);
    }
});

test('a tag that somebody else deleted is not an error', async (context) => {
    const gitlab = await start(context, {
        ...manyDead(2),
        intercept({ method, path }, state) {
            if (path.endsWith('/tags/topic-1-x') || method === 'DELETE') {
                state.images[0].tags = state.images[0].tags.filter(({ name }) => name === 'main');
            }
        },
    });

    const result = await run(gitlab, args);

    assert.equal(result.code, 0);
    assert.equal(result.row('web:topic-1-x'), 'gone: was already deleted');
});

test('a refused deletion is reported and the others go on', async (context) => {
    const gitlab = await start(context, { ...manyDead(8), protectedImageTags: ['topic-1-x', 'topic-2-x'] });

    const result = await run(gitlab, args);

    assert.equal(result.code, 3);
    assert.match(result.row('web:topic-1-x'), /^error: DELETE: status 403\./);
    assert.deepEqual(gitlab.tagsLeft(), ['topic-1-x', 'topic-2-x', 'main']);
});

test('a failed check directly before the deletion keeps the image', async (context) => {
    const gitlab = await start(context, {
        ...manyDead(1),
        intercept: ({ query }) => (query.search ? { status: 500, body: {} } : undefined),
    });

    const result = await run(gitlab, args);

    assert.equal(result.code, 3);
    assert.deepEqual(gitlab.tagsLeft(), ['topic-1-x', 'main']);
});

test('the run stops after five errors in a row', async (context) => {
    const gitlab = await start(context, {
        ...manyDead(20),
        intercept: ({ method }) => (method === 'DELETE' ? { status: 500, body: {} } : undefined),
    });

    const result = await run(gitlab, args);

    assert.equal(result.code, 3);
    assert.match(result.output, /Stopped after 5 errors in a row/);
    // A deletion with an unclear answer is not sent again.
    assert.equal(gitlab.countRequests('DELETE', /./), 5);
});
