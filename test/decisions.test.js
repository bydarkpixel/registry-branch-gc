import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTagPattern } from '../src/patterns.js';
import { sweep } from '../src/sweep.js';
import { branch, image, imageTag, mergeRequest } from './support/fake-gitlab.js';
import { run, start } from './support/run.js';

const allPatterns = ['--tag', '{branch}', '--tag', 'mr-{mr}'];

test('every kind of tag gets the right decision, and only the proven dead ones are deleted', async (context) => {
    const tags = {
        'feature-done': 'deleted: branch is gone, !10 is merged',
        'feature-closed': 'deleted: branch is gone, !11 is closed',
        'mr-10': 'deleted: !10 is merged',
        main: 'keep: default branch main',
        production: 'keep: protected branch production',
        'feature-live': 'keep: live branch feature/Live',
        'feature-merged-but-live': 'keep: live branch feature/merged-but-live',
        nightly: 'keep: git tag nightly',
        latest: 'keep: latest',
        15: 'keep: looks like a version',
        'release-1-2': 'keep: looks like a version',
        'stable-old': 'keep: --keep stable-*',
        'hotfix-7': 'keep: protected branch hotfix/*',
        'fork-open': 'keep: open merge request !20',
        'mr-20': 'keep: open merge request !20',
        'mr-22': 'keep: open merge request !22',
        'just-merged': 'keep: !13 ended less than 7 days ago',
        'fresh-image': 'keep: younger than 7 days',
        'no-date': 'keep: GitLab does not know its age',
        'future-image': 'keep: younger than 7 days',
        'fork-gone': 'unknown: no live branch, and no merge request proves that there was one',
        base: 'unknown: no live branch, and no merge request proves that there was one',
        'mr-99': 'unknown: no live branch, and no merge request proves that there was one',
        Custom_Tag: undefined,
    };
    const created = {
        'fresh-image': '2026-01-30T00:00:00Z',
        'no-date': null,
        'future-image': '2030-01-01T00:00:00Z',
    };
    const gitlab = await start(context, {
        images: [
            image(
                'web',
                Object.keys(tags).map((name) =>
                    imageTag(name, name in created ? { created_at: created[name] } : undefined),
                ),
            ),
        ],
        branches: [
            branch('main', { default: true, protected: true }),
            branch('production', { protected: true }),
            branch('feature/Live'),
            branch('feature/merged-but-live'),
        ],
        gitTags: [{ name: 'nightly' }],
        protectedBranches: [{ name: 'main' }, { name: 'production' }, { name: 'hotfix/*' }],
        mergeRequests: [
            mergeRequest(10, 'feature/done'),
            mergeRequest(11, 'feature/closed', { state: 'closed', merged_at: null, closed_at: '2026-01-02T00:00:00Z' }),
            mergeRequest(12, 'feature/merged-but-live'),
            mergeRequest(13, 'just-merged', { merged_at: '2026-01-30T00:00:00Z' }),
            mergeRequest(14, 'hotfix/7'),
            mergeRequest(15, 'fresh-image'),
            mergeRequest(16, 'no-date'),
            mergeRequest(17, 'future-image'),
            mergeRequest(18, 'latest'),
            mergeRequest(19, 'release/1.2'),
            mergeRequest(20, 'fork-open', { state: 'opened', source_project_id: 2 }),
            mergeRequest(21, 'fork-gone', { source_project_id: 2 }),
            mergeRequest(22, 'locked', { state: 'locked' }),
            mergeRequest(23, 'stable-old'),
            mergeRequest(24, 'nightly'),
            mergeRequest(25, '15'),
        ],
    });

    const result = await run(gitlab, [...allPatterns, '--keep', 'stable-*', '--delete']);

    for (const [name, expected] of Object.entries(tags)) {
        assert.equal(result.row(`web:${name}`), expected, name);
    }

    assert.equal(result.code, 0);
    assert.deepEqual(
        gitlab.tagsLeft().toSorted(),
        Object.keys(tags)
            .filter((name) => !tags[name]?.startsWith('deleted'))
            .toSorted(),
    );
    assert.match(result.output, /Images: 1\. Tags: .*\b3 deleted\b.*, 1 without a matching pattern\./);
});

test('the default is a dry run: the same decisions, but nothing is deleted', async (context) => {
    const gitlab = await start(context, {
        images: [image('web', ['feature-done', 'main'])],
        mergeRequests: [mergeRequest(10, 'feature/done')],
    });

    const result = await run(gitlab, allPatterns);

    assert.equal(result.code, 0);
    assert.equal(result.row('web:feature-done'), 'delete: branch is gone, !10 is merged');
    assert.match(result.output, /Dry run: nothing was deleted\./);
    assert.deepEqual(gitlab.tagsLeft(), ['feature-done', 'main']);
    assert.equal(gitlab.countRequests('DELETE', /./), 0);
});

test('a slug that several branches share stays while one of them lives', async (context) => {
    const gitlab = await start(context, {
        images: [image('web', ['feature-1'])],
        branches: [branch('main', { default: true }), branch('feature_1')],
        mergeRequests: [mergeRequest(1, 'feature/1')],
    });

    const result = await run(gitlab, [...allPatterns, '--delete']);

    assert.equal(result.row('web:feature-1'), 'keep: live branch feature_1');
    assert.deepEqual(gitlab.tagsLeft(), ['feature-1']);
});

test('a cut slug that belongs to a live long branch stays', async (context) => {
    const slug = `feature-${'x'.repeat(55)}`;
    const gitlab = await start(context, {
        images: [image('web', [slug])],
        branches: [branch('main', { default: true }), branch(`feature/${'x'.repeat(80)}-two`)],
        mergeRequests: [mergeRequest(1, `feature/${'x'.repeat(80)}-one`)],
    });

    await run(gitlab, [...allPatterns, '--delete']);

    assert.deepEqual(gitlab.tagsLeft(), [slug]);
});

test('a tag with a suffix stays when any possible branch lives', async (context) => {
    const gitlab = await start(context, {
        images: [image('web', ['feature-1-abc', 'feature-1-fix-abc', 'feature-1-fix', 'topic-9-abc'])],
        branches: [branch('main', { default: true }), branch('feature-1-fix')],
        mergeRequests: [mergeRequest(1, 'feature-1'), mergeRequest(2, 'topic-9')],
    });

    const first = await run(gitlab, ['--tag', '{branch}-*', '--delete']);

    assert.equal(first.row('web:feature-1-abc'), 'deleted: branch is gone, !1 is merged');
    assert.equal(first.row('web:feature-1-fix-abc'), 'keep: live branch feature-1-fix');
    assert.equal(first.row('web:feature-1-fix'), 'keep: live branch feature-1-fix');
    assert.deepEqual(gitlab.tagsLeft(), ['feature-1-fix-abc', 'feature-1-fix']);

    gitlab.state.images[0].tags.push(imageTag('topic-9-def'));
    gitlab.state.branches.push(branch('topic'));

    const second = await run(gitlab, ['--tag', '{branch}-*', '--delete']);

    assert.equal(second.row('web:topic-9-def'), 'keep: live branch topic');
});

test('a branch protected by a pattern stays also when only its name fits, not its slug', async (context) => {
    const gitlab = await start(context, {
        images: [image('web', ['customer-a'])],
        protectedBranches: [{ name: 'Customer/?*' }, { name: '*/a' }],
        mergeRequests: [mergeRequest(1, 'customer/a')],
    });

    const result = await run(gitlab, [...allPatterns, '--delete']);

    assert.equal(result.row('web:customer-a'), 'keep: protected branch */a');
});

test('an old image of a branch with a new and an old merge request waits for the new one', async (context) => {
    const gitlab = await start(context, {
        images: [image('web', ['topic'])],
        mergeRequests: [
            mergeRequest(1, 'topic', { merged_at: '2026-01-31T00:00:00Z' }),
            mergeRequest(2, 'topic', { state: 'closed', merged_at: null, closed_at: '2026-01-01T00:00:00Z' }),
        ],
    });

    assert.match((await run(gitlab, allPatterns)).row('web:topic'), /^keep: !1 ended less than 7 days ago/);
    assert.match((await run(gitlab, [...allPatterns, '--min-age', '0'])).row('web:topic'), /^delete: /);
});

test('one image per branch: only images of dead branches lose their tags', async (context) => {
    const gitlab = await start(context, {
        images: [
            image('feature-dead', ['1a2b3c4d', '12345678', 'latest'], 1),
            image('feature-live', ['1a2b3c4d'], 2),
            image('never-seen', ['1a2b3c4d'], 3),
            image('web', ['1a2b3c4d', 'main'], 4),
            image('api', ['1a2b3c4d', '1.4.0'], 5),
            image('', ['1a2b3c4d'], 6),
        ],
        branches: [branch('main', { default: true }), branch('feature/live')],
        mergeRequests: [mergeRequest(1, 'feature/dead'), mergeRequest(2, 'web'), mergeRequest(3, 'api')],
    });

    const result = await run(gitlab, ['--tag', '{branch}:*', '--delete']);

    assert.equal(result.row('feature-dead:12345678'), 'deleted: branch is gone, !1 is merged');
    assert.equal(result.row('web:1a2b3c4d'), 'keep: image is not for one branch, it has the tag main');
    assert.equal(result.row('api:1a2b3c4d'), 'keep: image is not for one branch, it has the tag 1.4.0');
    assert.deepEqual(
        gitlab.state.images.map(({ tags }) => tags.length),
        [1, 1, 1, 2, 2, 1],
    );
    assert.deepEqual(gitlab.tagsLeft('feature-dead'), ['latest']);

    await run(gitlab, ['--tag', '{branch}:latest', '--delete']);

    assert.deepEqual(gitlab.tagsLeft('feature-dead'), []);
});

test('with {branch}:* a tag that starts with the name of a live branch keeps the whole image', async (context) => {
    const gitlab = await start(context, {
        images: [
            image('web', ['main-1a2b3c4d', '99999999'], 1),
            image('api', ['feature-new-menu-1a2b3c4d', '99999999'], 2),
            image('old', ['mainland-1a2b3c4d'], 3),
        ],
        branches: [branch('main', { default: true }), branch('feature/new-menu')],
        mergeRequests: [mergeRequest(1, 'web'), mergeRequest(2, 'api'), mergeRequest(3, 'old')],
    });

    const result = await run(gitlab, ['--tag', '{branch}:*', '--delete']);

    assert.equal(result.row('web:99999999'), 'keep: image is not for one branch, it has the tag main-1a2b3c4d');
    assert.equal(gitlab.tagsLeft('web').length, 2);
    assert.equal(gitlab.tagsLeft('api').length, 2);
    assert.deepEqual(gitlab.tagsLeft('old'), []);
});

test('the table works with more tags than a function can have arguments', async () => {
    const tagNames = Array.from({ length: 200_000 }, (_, index) => `unknown-${index}`);
    const lists = {
        images: [{ id: 1, name: 'web', tagNames }],
        branches: [],
        gitTags: [],
        protectedBranches: [],
        mergeRequests: [],
    };
    const options = { patterns: [parseTagPattern('{branch}')], keepPatterns: [], minAge: 7, max: 100 };
    let lines = 0;

    const code = await sweep({ gitlab: {}, lists, options, now: 0, print: () => lines++ });

    assert.equal(code, 0);
    assert.ok(lines > tagNames.length);
});

test('--keep can name an image', async (context) => {
    const gitlab = await start(context, {
        images: [image('web', ['done'], 1), image('api', ['done'], 2)],
        mergeRequests: [mergeRequest(1, 'done')],
    });

    await run(gitlab, [...allPatterns, '--keep', 'api:*', '--delete']);

    assert.deepEqual(gitlab.tagsLeft('web'), []);
    assert.deepEqual(gitlab.tagsLeft('api'), ['done']);
});
