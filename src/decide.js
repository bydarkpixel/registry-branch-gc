import { findCandidates, isVersion, slugify, wildcardToRegExp } from './patterns.js';

const dayInMilliseconds = 86_400_000;

export function isEnded(mergeRequest) {
    return mergeRequest.state === 'merged' || mergeRequest.state === 'closed';
}

export function collectEvidence({ branches, gitTags, protectedBranches, mergeRequests }) {
    const live = new Map();
    const endedBySlug = new Map();

    function addLive(name, description) {
        live.set(name, description);
        live.set(slugify(name), description);
    }

    for (const mergeRequest of mergeRequests) {
        if (!isEnded(mergeRequest)) {
            addLive(mergeRequest.source_branch, `open merge request !${mergeRequest.iid}`);
        } else if (mergeRequest.source_project_id === mergeRequest.target_project_id) {
            // A branch of a fork says nothing about the branches of this project.
            const slug = slugify(mergeRequest.source_branch);
            endedBySlug.set(slug, [...(endedBySlug.get(slug) ?? []), mergeRequest]);
        }
    }

    gitTags.forEach(({ name }) => addLive(name, `git tag ${name}`));
    branches.forEach((branch) => addLive(branch.name, describeBranch(branch)));

    return {
        live,
        endedBySlug,
        mergeRequestsByIid: new Map(mergeRequests.map((mergeRequest) => [mergeRequest.iid, mergeRequest])),
        protectedBranches: protectedBranches.map(({ name }) => ({
            name,
            nameExpression: wildcardToRegExp(name),
            slugExpression: wildcardToRegExp(name.split('*').map(slugifyPart).join('*')),
        })),
    };
}

/**
 * Decides from the lists alone. Returns undefined when no pattern matches, and `delete` when only the age of the
 * image and the state of the branch right before the deletion are left to check.
 */
export function decide({ image, name }, { patterns, keepPatterns, evidence, minAge, now }) {
    const matched = patterns
        .map((pattern) => ({ pattern, candidates: findCandidates(pattern, image.name, name) }))
        .filter(({ candidates }) => candidates.length > 0);

    if (matched.length === 0) {
        return undefined;
    }

    const candidates = matched.flatMap((match) => match.candidates);
    const keepReason =
        findTagKeepReason({ image, name }, { matched, keepPatterns, evidence }) ??
        findCandidateKeepReason(candidates, evidence);

    if (keepReason) {
        return { decision: 'keep', match: describeCandidates(candidates), ...keepReason };
    }

    const proven = candidates.map((candidate) => ({ candidate, ended: findEnded(candidate, evidence) }));
    const proof = proven.filter(({ ended }) => ended.length > 0);

    if (proof.length === 0) {
        return { decision: 'unknown', match: describeCandidates(candidates), reason: describeUnknown(candidates) };
    }

    return decideByProof(proof, { candidates, minAge, now });
}

/** An unreadable date counts as too young. */
export function isOldEnough(date, minAge, now) {
    return now - Date.parse(date ?? '') >= minAge * dayInMilliseconds;
}

function findTagKeepReason({ image, name }, { matched, keepPatterns, evidence }) {
    const keepPattern = keepPatterns.find((pattern) => pattern.matches(image.name, name));

    if (keepPattern) {
        return { reason: `--keep ${keepPattern.text}` };
    }

    if (name === 'latest' && !matched.some(({ pattern }) => pattern.namesLatest)) {
        return { reason: 'latest' };
    }

    // With "{branch}:*" the name of the image stands for the branch. A tag there is often a commit hash, which can
    // consist of digits only, so the tag alone says nothing. All tags of the image together do.
    if (matched.some(({ pattern }) => pattern.inImage)) {
        const otherTag = image.tagNames.find(
            (tagName) => startsWithLiveName(tagName, evidence) || isReleaseTag(tagName),
        );

        return otherTag && { reason: `image is not for one branch, it has the tag ${otherTag}` };
    }

    if (evidence.live.has(name)) {
        return { reason: evidence.live.get(name) };
    }

    return isVersion(name) ? { reason: 'looks like a version' } : undefined;
}

function findCandidateKeepReason(candidates, evidence) {
    for (const candidate of candidates) {
        const reason = candidate.type === 'mr' ? findOpen(candidate, evidence) : findBranchReason(candidate, evidence);

        if (reason) {
            return { match: describeCandidates([candidate]), reason };
        }
    }

    return undefined;
}

function findOpen({ iid }, { mergeRequestsByIid }) {
    const mergeRequest = mergeRequestsByIid.get(iid);

    return mergeRequest && !isEnded(mergeRequest) ? `open merge request !${iid}` : undefined;
}

function findBranchReason(candidate, evidence) {
    const { slug } = candidate;

    if (evidence.live.has(slug)) {
        return evidence.live.get(slug);
    }

    const ended = findEnded(candidate, evidence);
    const rule = evidence.protectedBranches.find(
        ({ nameExpression, slugExpression }) =>
            slugExpression.test(slug) || ended.some((mergeRequest) => nameExpression.test(mergeRequest.source_branch)),
    );

    if (rule) {
        return `protected branch ${rule.name}`;
    }

    return ended.length > 0 && isVersion(slug) ? 'branch looks like a version' : undefined;
}

function findEnded(candidate, { mergeRequestsByIid, endedBySlug }) {
    if (candidate.type === 'branch') {
        return endedBySlug.get(candidate.slug) ?? [];
    }

    const mergeRequest = mergeRequestsByIid.get(candidate.iid);

    return mergeRequest ? [mergeRequest] : [];
}

function decideByProof(proof, { candidates, minAge, now }) {
    const ended = proof.flatMap((item) => item.ended);
    const match = describeCandidates(proof.map((item) => item.candidate));
    const young = ended.find((mergeRequest) => !isOldEnough(findEndDate(mergeRequest), minAge, now));

    if (young) {
        return { decision: 'keep', match, reason: `!${young.iid} ended less than ${minAge} days ago` };
    }

    const { candidate, ended: requests } = proof.at(-1);
    const { iid, state } = requests.at(-1);

    return {
        decision: 'delete',
        match,
        reason: candidate.type === 'mr' ? `!${iid} is ${state}` : `branch is gone, !${iid} is ${state}`,
        candidates,
    };
}

function findEndDate(mergeRequest) {
    return mergeRequest.merged_at ?? mergeRequest.closed_at ?? mergeRequest.updated_at;
}

/** True for `main`, and also for `main-1a2b3c`. */
function startsWithLiveName(tagName, { live }) {
    const parts = tagName.split('-');

    return live.has(tagName) || parts.some((_, index) => live.has(parts.slice(0, index + 1).join('-')));
}

function isReleaseTag(tagName) {
    return isVersion(tagName) && !/^\d+$/.test(tagName);
}

function slugifyPart(part) {
    return part.toLowerCase().replace(/[^a-z0-9]/gu, '-');
}

function describeBranch({ name, default: isDefault, protected: isProtected }) {
    if (isDefault) {
        return `default branch ${name}`;
    }

    return `${isProtected ? 'protected' : 'live'} branch ${name}`;
}

function describeCandidates(candidates) {
    const names = candidates.map(({ type, iid, slug }) => (type === 'mr' ? `!${iid}` : slug));

    return [...new Set(names)].join(' or ');
}

function describeUnknown(candidates) {
    return candidates.every(({ type }) => type === 'mr')
        ? 'no such merge request'
        : 'no live branch, and no merge request proves that there was one';
}
