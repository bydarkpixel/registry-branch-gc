import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse, parseAllDocuments } from 'yaml';
import { main } from '../src/cli.js';
import { image, mergeRequest, token } from './support/fake-gitlab.js';
import { start } from './support/run.js';

const root = new URL('../', import.meta.url);
const executable = fileURLToPath(new URL('bin/registry-branch-gc.js', root));
const { version } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
const goodEnv = { GITLAB_TOKEN: token, CI_SERVER_URL: 'http://127.0.0.1:1', CI_PROJECT_ID: '1' };

async function execute(file, args, env) {
    try {
        const { stdout } = await promisify(execFile)(file, args, { env: { PATH: process.env.PATH, ...env } });

        return { code: 0, stdout };
    } catch ({ code, stdout, stderr }) {
        return { code, stdout, stderr };
    }
}

test('wrong options end with code 2 before any request, without the token', async () => {
    const cases = [
        [[], goodEnv, /--tag "\{branch\}"/],
        [['--tag', ''], goodEnv, /--tag "\{branch\}"/],
        [['--tag', '{branch}', '--keep', ''], goodEnv, /--keep is empty/],
        [['--tag', '{branch}', '--keep', 'stable-*', '--keep', ' '], goodEnv, /--keep is empty/],
        [['--tag', '{branch}', '--dry'], goodEnv, /--dry/],
        [['--tag', '{branch}', 'extra'], goodEnv, /extra/],
        [['--tag', '{branch}', '--min-age', '-1'], goodEnv, /--min-age/],
        [['--tag', '{branch}', '--min-age', ''], goodEnv, /--min-age must be a whole number from 0/],
        [['--tag', '{branch}', '--max', '0'], goodEnv, /--max must be a whole number from 1/],
        [['--tag', '{branch}'], { ...goodEnv, GITLAB_TOKEN: '' }, /GITLAB_TOKEN/],
        [['--tag', '{branch}'], { ...goodEnv, GITLAB_TOKEN: `${token}\nx` }, /GITLAB_TOKEN contains/],
        [['--tag', '{branch}'], { ...goodEnv, CI_SERVER_URL: undefined }, /--url/],
        [['--tag', '{branch}'], { ...goodEnv, CI_SERVER_URL: 'gitlab.example.com' }, /--url/],
        [['--tag', '{branch}', '--url', `https://user:${token}@example.com`], goodEnv, /without user name/],
        [['--tag', '{branch}'], { ...goodEnv, CI_PROJECT_ID: '' }, /--project/],
    ];

    for (const [args, env, expected] of cases) {
        const errors = [];
        const code = await main(args, { env, printError: (line) => errors.push(line) });

        assert.equal(code, 2, args.join(' '));
        assert.match(errors.join('\n'), expected);
        assert.ok(!errors.join('\n').includes(token));
    }
});

test('--help and --version work without any setup', async () => {
    assert.match((await execute(executable, ['--help'], {})).stdout, /Exit codes:/);
    assert.equal((await execute(executable, ['--version'], {})).stdout.trim(), version);
});

/** Does what GitLab does with the template: puts in the inputs. Then runs the script in a shell. */
async function runTemplate(inputs, env) {
    const text = await readFile(new URL('templates/registry-branch-gc.yml', root), 'utf8');
    const [{ spec }] = parseAllDocuments(text).map((document) => document.toJS());
    const body = text.split('\n---\n')[1].replace(/\$\[\[ inputs\.(\w+) \]\]/g, (_, name) => {
        const value = inputs[name] ?? spec.inputs[name].default;
        assert.notEqual(value, undefined, name);

        return value;
    });
    const job = parse(body)['registry-branch-gc'];
    const script = job.script
        .join('\n')
        .replace(/npx --yes registry-branch-gc@[\d.]+/, `"${process.execPath}" "${executable}"`);

    return { job, ...(await execute('sh', ['-c', script], env)) };
}

test('the CI template is a dry run in schedules only, and deletes with delete: true', async (context) => {
    const gitlab = await start(context, {
        images: [image('web', ['done', 'done-too', 'mr-1', 'main'])],
        mergeRequests: [mergeRequest(1, 'done'), mergeRequest(2, 'done-too')],
    });
    const env = { GITLAB_TOKEN: token, CI_SERVER_URL: gitlab.url, CI_PROJECT_ID: 'shop/web-app' };
    const inputs = { tags: '{branch} mr-{mr}', keep: 'done-t*' };

    const dryRun = await runTemplate(inputs, env);

    assert.deepEqual(dryRun.job.rules, [{ if: '$CI_PIPELINE_SOURCE == "schedule"' }]);
    assert.ok(dryRun.job.script.at(-1).includes(` registry-branch-gc@${version} `));
    assert.equal(dryRun.code, 0);
    assert.match(dryRun.stdout, /2 delete, 2 keep.*\n.*Dry run/);
    assert.equal(gitlab.tagsLeft().length, 4);

    const real = await runTemplate({ ...inputs, delete: true }, env);

    assert.match(real.stdout, /2 deleted, 2 keep/);
    assert.deepEqual(gitlab.tagsLeft(), ['done-too', 'main']);

    assert.equal((await runTemplate(inputs, { ...env, GITLAB_TOKEN: 'wrong' })).code, 1);

    const withoutKeep = await runTemplate({ tags: inputs.tags }, env);

    assert.equal(withoutKeep.code, 0);
    assert.match(withoutKeep.stdout, /1 delete, 1 keep/);
});
