import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { collect } from './collect.js';
import { UsageError, GitLabError } from './errors.js';
import { createGitLab } from './gitlab.js';
import { help, parseOptions } from './options.js';
import { sweep } from './sweep.js';

const defaults = {
    env: process.env,
    now: Date.now(),
    wait: sleep,
    print: (line) => console.log(line),
    printError: (line) => console.error(line),
};

/** Runs the command and returns its exit code. */
export async function main(args, surroundings = {}) {
    const { env, now, wait, print, printError } = { ...defaults, ...surroundings };

    try {
        const options = parseOptions(args, env);

        if (options.help || options.version) {
            print(options.help ? help.trimEnd() : readVersion());

            return 0;
        }

        const gitlab = createGitLab({ ...options, wait });
        const lists = await collect(gitlab);

        return await sweep({ gitlab, lists, options, now, print });
    } catch (error) {
        if (error instanceof UsageError) {
            printError(`${error.message} See --help.`);

            return 2;
        }

        if (error instanceof GitLabError) {
            printError(`${error.message}\nNothing was deleted, because a list is not complete.`);

            return 1;
        }

        throw error;
    }
}

function readVersion() {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
}
