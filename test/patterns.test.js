import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UsageError } from '../src/errors.js';
import { findCandidates, isVersion, parseTagPattern, slugify } from '../src/patterns.js';

function find(pattern, imageName, tagName) {
    return findCandidates(parseTagPattern(pattern), imageName, tagName).map(({ slug, iid }) => slug ?? iid);
}

test('slugs are the same as CI_COMMIT_REF_SLUG', () => {
    const slugs = {
        'feature/Shop_Cart': 'feature-shop-cart',
        '-_fix.me_-': 'fix-me',
        größe: 'gr--e',
        'emoji-😀-x': 'emoji---x',
        ['a'.repeat(62) + '/bcd']: 'a'.repeat(62),
        ['/' + 'a'.repeat(70)]: 'a'.repeat(62),
    };

    for (const [name, slug] of Object.entries(slugs)) {
        assert.equal(slugify(name), slug);
    }
});

test('version-like names are recognized, issue branches are not', () => {
    for (const name of [
        '1.2.3',
        'v1.2',
        'V2',
        'v2-1-0',
        '15',
        '1-2-3',
        '2026-01-31',
        '1-2-0-rc1',
        'release-1-2',
        'rel1',
        '3.20-alpine',
    ]) {
        assert.ok(isVersion(name), name);
    }

    for (const name of ['12-fix-login', 'feature-1', 'v2ray', 'release-notes', 'mr-12', '1a2b3c4d']) {
        assert.ok(!isVersion(name), name);
    }
});

test('{branch} matches only complete slugs', () => {
    assert.deepEqual(find('{branch}', 'web', 'feature-1'), ['feature-1']);
    assert.deepEqual(find('{branch}', 'web', 'Feature-1'), []);
    assert.deepEqual(find('{branch}', 'web', 'feature-'), []);
    assert.deepEqual(find('{branch}', 'web', 'a'.repeat(64)), []);
    assert.deepEqual(find('app-{branch}', 'web', 'feature-1'), []);
});

test('a pattern with * finds every branch that the tag can stand for', () => {
    assert.deepEqual(find('{branch}-*', 'web', 'feature-1-fix'), ['feature', 'feature-1']);
    assert.deepEqual(find('build-*-{branch}', 'web', 'build-7-a-b'), ['a-b', 'b']);
});

test('{mr} matches only whole numbers', () => {
    assert.deepEqual(find('mr-{mr}', 'web', 'mr-12'), [12]);
    assert.deepEqual(find('mr-{mr}', 'web', 'mr-012'), []);
    assert.deepEqual(find('mr-{mr}', 'web', 'mr-12a'), []);
    assert.deepEqual(find('mr-{mr}-*', 'web', 'mr-12-abc'), [12]);
});

test('special characters in a pattern are plain text', () => {
    assert.deepEqual(find('a.b-{branch}', 'web', 'axb-x'), []);
    assert.deepEqual(find('a.b-{branch}', 'web', 'a.b-x'), ['x']);
});

test('the image part of a pattern selects images', () => {
    assert.deepEqual(find('web:{branch}', 'web', 'x'), ['x']);
    assert.deepEqual(find('web:{branch}', 'api', 'x'), []);
    assert.deepEqual(find('{branch}:*', 'feature-1', 'abc'), ['feature-1']);
    assert.deepEqual(find('{branch}/api:*', 'feature-1/api', 'abc'), ['feature-1']);
    assert.deepEqual(find('{branch}:*', 'feature-1/api', 'abc'), []);
});

test('unclear patterns are refused', () => {
    for (const pattern of [
        'app',
        '{branch}-{mr}',
        '{branch}-{branch}',
        '{sha}',
        '*{branch}',
        '{branch}*',
        'mr-{mr}*',
        '{mr}',
        'web:{mr}',
        'a:b:{branch}',
        ':{branch}',
        '{branch}:',
        '*{mr}',
    ]) {
        assert.throws(() => parseTagPattern(pattern), UsageError, pattern);
    }
});
