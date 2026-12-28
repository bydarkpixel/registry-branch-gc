import assert from 'node:assert/strict';
import { main } from '../../src/cli.js';
import { startFakeGitLab, token } from './fake-gitlab.js';

export const now = Date.parse('2026-02-01T00:00:00Z');

/** Starts a fake GitLab that stops at the end of the test. */
export async function start(context, state) {
    const gitlab = await startFakeGitLab(state);

    context.after(() => gitlab.close());

    return gitlab;
}

export async function run(gitlab, args, env = {}) {
    const lines = [];
    const errors = [];
    const waits = [];

    const code = await main(['--url', gitlab.url, '--project', 'shop/web-app', ...args], {
        env: { GITLAB_TOKEN: token, ...env },
        now,
        wait: async (milliseconds) => waits.push(milliseconds),
        print: (line) => lines.push(line),
        printError: (line) => errors.push(line),
    });
    const output = lines.join('\n');

    assert.ok(![output, ...errors].join('\n').includes(token), 'the token must never be printed');

    return { code, output, errors: errors.join('\n'), waits, row: (tag) => findRow(output, tag) };
}

/** Returns "decision: reason" of a tag. */
function findRow(output, tag) {
    const line = output.split('\n').find((text) => text.split(/\s+/)[0] === tag);
    const [, , decision, ...reason] = line?.split(/\s{2,}/) ?? [];

    return line && `${decision}: ${reason.join('  ')}`;
}
