import { collectEvidence, decide, isEnded, isOldEnough } from './decide.js';
import { GitLabError } from './errors.js';
import { slugify } from './patterns.js';

const errorsInARowBeforeStop = 5;

/** Decides about every tag, prints the table and deletes when asked. Returns the exit code. */
export async function sweep({ gitlab, lists, options, now, print }) {
    const evidence = collectEvidence(lists);
    const allTags = lists.images.flatMap((image) => image.tagNames.map((name) => ({ image, name })));
    const rows = allTags
        .map((tag) => ({ ...tag, ...decide(tag, { ...options, evidence, now }) }))
        .filter((row) => row.decision);
    const printRow = createTable(rows, print);
    const counts = {};
    let used = 0;
    let errorsInARow = 0;

    for (const row of rows) {
        const result = row.decision === 'delete' ? await finish(row, { gitlab, options, now, used }) : row;

        printRow({ ...row, ...result });
        counts[result.decision] = (counts[result.decision] ?? 0) + 1;
        used += ['delete', 'deleted', 'error'].includes(result.decision) ? 1 : 0;
        errorsInARow = result.decision === 'error' && result.status !== 403 ? errorsInARow + 1 : 0;

        if (errorsInARow === errorsInARowBeforeStop) {
            print(`\nStopped after ${errorsInARow} errors in a row. The tags below the last line were not checked.`);
            break;
        }
    }

    printSummary({ counts, lists, options, print, unmatched: allTags.length - rows.length });

    return counts.error ? 3 : 0;
}

async function finish(row, { gitlab, options, now, used }) {
    if (used >= options.max) {
        return { decision: 'keep', reason: `over the limit of ${options.max} in one run, maybe next time` };
    }

    try {
        return (await findLateKeepReason(row, { gitlab, options, now })) ?? (await remove(row, { gitlab, options }));
    } catch (error) {
        if (!(error instanceof GitLabError)) {
            throw error;
        }

        return { decision: 'error', reason: error.message, status: error.status };
    }
}

async function findLateKeepReason({ image, name, candidates }, { gitlab, options, now }) {
    const details = await gitlab.getImageTag(image.id, name);

    if (details === null) {
        return { decision: 'gone', reason: 'was already deleted' };
    }

    if (Number.isNaN(Date.parse(details.created_at ?? ''))) {
        return { decision: 'keep', reason: 'GitLab does not know its age' };
    }

    if (!isOldEnough(details.created_at, options.minAge, now)) {
        return { decision: 'keep', reason: `younger than ${options.minAge} days` };
    }

    if (!options.delete) {
        return undefined;
    }

    const reason = (await findReopened(candidates, gitlab)) ?? (await findNewRef(name, candidates, gitlab));

    return reason && { decision: 'keep', reason };
}

async function remove({ image, name, reason }, { gitlab, options }) {
    if (!options.delete) {
        return { decision: 'delete', reason };
    }

    return (await gitlab.deleteImageTag(image.id, name))
        ? { decision: 'deleted', reason }
        : { decision: 'gone', reason: 'was already deleted' };
}

async function findReopened(candidates, gitlab) {
    for (const { iid } of candidates.filter(({ type }) => type === 'mr')) {
        const mergeRequest = await gitlab.getMergeRequest(iid);

        if (mergeRequest === null || !isEnded(mergeRequest)) {
            return `!${iid} is not merged or closed anymore`;
        }
    }

    return undefined;
}

/** The API finds names, not slugs. Every name with this slug contains the longest word of the slug. */
async function findNewRef(tagName, candidates, gitlab) {
    const slugs = candidates.filter(({ type }) => type === 'branch').map(({ slug }) => slug);
    const words = new Set(slugs.map(findLongestWord));

    for (const word of words) {
        const refs = [...(await gitlab.listBranches(word)), ...(await gitlab.listGitTags(word))];
        const ref = refs.find(({ name }) => name === tagName || [tagName, ...slugs].includes(slugify(name)));

        if (ref) {
            return `${ref.name} was created during this run`;
        }
    }

    return undefined;
}

function findLongestWord(slug) {
    return slug.split('-').reduce((longest, word) => (word.length > longest.length ? word : longest));
}

function createTable(rows, print) {
    const tagWidth = findWidth('TAG', rows.map(describeTag));
    const matchWidth = findWidth(
        'MATCH',
        rows.map((row) => row.match),
    );

    function printCells(tag, match, decision, reason) {
        print(`${tag.padEnd(tagWidth)}  ${match.padEnd(matchWidth)}  ${decision.padEnd(8)}  ${reason}`);
    }

    if (rows.length > 0) {
        printCells('TAG', 'MATCH', 'DECISION', 'REASON');
    }

    return (row) => printCells(describeTag(row), row.match, row.decision, row.reason);
}

/** `Math.max(...texts)` would fail with more than about 100,000 tags. */
function findWidth(title, texts) {
    return texts.reduce((width, text) => Math.max(width, text.length), title.length);
}

function describeTag({ image, name }) {
    return image.name ? `${image.name}:${name}` : name;
}

function printSummary({ counts, lists, options, print, unmatched }) {
    const parts = Object.entries(counts).map(([decision, count]) => `${count} ${decision}`);
    const text = [...parts, `${unmatched} without a matching pattern`].join(', ');

    print(`\nImages: ${lists.images.length}. Tags: ${text}.`);

    if (!options.delete) {
        print('Dry run: nothing was deleted. Add --delete to delete the tags marked "delete".');
    }
}
