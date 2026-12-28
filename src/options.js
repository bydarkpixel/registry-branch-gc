import { parseArgs } from 'node:util';
import { UsageError } from './errors.js';
import { parseKeepPattern, parseTagPattern } from './patterns.js';

export const help = `registry-branch-gc deletes tags from the GitLab container registry when their branch or
merge request is gone. Without --delete it only shows what it would do.

Usage:
  GITLAB_TOKEN=... registry-branch-gc --url https://gitlab.example.com --project group/app --tag "{branch}"

Options:
  --tag <pattern>    How your tags are named, with {branch} or {mr}. Repeat it for more patterns.
  --url <url>        Address of GitLab. Default: $CI_SERVER_URL
  --project <id>     ID or path of the project. Default: $CI_PROJECT_ID
  --keep <pattern>   Tags that always stay, such as "stable-*". Repeat it for more patterns.
  --min-age <days>   Keep younger images and images of recently ended merge requests. Default: 7
  --max <number>     Delete at most this many tags in one run. Default: 100
  --delete           Really delete.
  --help             Show this text.
  --version          Show the version.

Environment:
  GITLAB_TOKEN       Access token with the scope api and at least the role Developer.
                     The scope read_api is enough without --delete.

Exit codes:
  0  Done.
  1  A list could not be read completely. Nothing was deleted.
  2  Wrong option or missing token. Nothing was deleted.
  3  Some tags could not be checked or deleted.
`;

const definitions = {
    tag: { type: 'string', multiple: true, default: [] },
    url: { type: 'string' },
    project: { type: 'string' },
    keep: { type: 'string', multiple: true, default: [] },
    'min-age': { type: 'string', default: '7' },
    max: { type: 'string', default: '100' },
    delete: { type: 'boolean', default: false },
    help: { type: 'boolean' },
    version: { type: 'boolean' },
};

export function parseOptions(args, env) {
    const values = readValues(args);

    if (values.help || values.version) {
        return { help: values.help, version: values.version };
    }

    const patterns = splitWords(values.tag).map(parseTagPattern);

    if (patterns.length === 0) {
        throw new UsageError('Say how your tags are named, for example --tag "{branch}".');
    }

    const project = values.project ?? env.CI_PROJECT_ID;

    if (!project) {
        throw new UsageError('Give the project with --project, for example --project group/app.');
    }

    return {
        patterns,
        project,
        keepPatterns: parseKeep(values.keep),
        url: parseUrl(values.url ?? env.CI_SERVER_URL),
        minAge: parseNumber('--min-age', values['min-age'], 0),
        max: parseNumber('--max', values.max, 1),
        delete: values.delete,
        token: parseToken(env.GITLAB_TOKEN),
    };
}

function readValues(args) {
    try {
        return parseArgs({ args, options: definitions }).values;
    } catch (error) {
        throw new UsageError(error.message);
    }
}

/** An empty text is often a CI variable that is not set. Without this error its tags would be deleted. */
function parseKeep(texts) {
    if (texts.some((text) => text.trim() === '')) {
        throw new UsageError('--keep is empty. Give it a pattern, for example --keep "stable-*", or leave it out.');
    }

    return splitWords(texts).map(parseKeepPattern);
}

/** One CI variable can carry several patterns. Tags cannot contain spaces. */
function splitWords(texts) {
    return texts.flatMap((text) => text.split(/\s+/)).filter((word) => word !== '');
}

function parseNumber(option, text, minimum) {
    const number = Number(text);

    if (!/^\d+$/.test(text) || !Number.isSafeInteger(number) || number < minimum) {
        throw new UsageError(`${option} must be a whole number from ${minimum}.`);
    }

    return number;
}

function parseUrl(text) {
    if (!text) {
        throw new UsageError('Give the address of GitLab with --url, for example --url https://gitlab.com.');
    }

    const url = URL.canParse(text) ? new URL(text) : undefined;

    if (!['https:', 'http:'].includes(url?.protocol) || url.username || url.password || url.search || url.hash) {
        throw new UsageError('--url must look like https://gitlab.example.com, without user name, "?" and "#".');
    }

    return url.origin + url.pathname.replace(/\/+$/, '');
}

function parseToken(text) {
    const token = text?.trim();

    if (!token) {
        throw new UsageError('Put an access token into the environment variable GITLAB_TOKEN.');
    }

    // The error of fetch for a wrong header would show the token.
    if (!/^[\x21-\x7e]+$/.test(token)) {
        throw new UsageError('GITLAB_TOKEN contains characters that no token has.');
    }

    return token;
}
