import { UsageError } from './errors.js';

const slugExpression = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const iidExpression = /^[1-9]\d*$/;

const versionExpressions = [
    /^v?\d+\.\d/i, // 1.2.3, v1.2-alpine
    /^v\d+(?![a-z0-9])/i, // v2, v2-1-0
    /^\d+(?:[-_]\d+)*$/, // 15, 1-2-3, 2026-01-31
    /^\d+(?:-\d+)+-(?:alpha|beta|rc|pre|dev)[-\d]*$/i, // 1-2-0-rc1
    /^(?:release|rel|version)[-_.]?v?\d/i, // release-1-2
];

/** The same steps as `Gitlab::Utils.slugify`, which makes CI_COMMIT_REF_SLUG. */
export function slugify(name) {
    return name
        .toLowerCase()
        .replace(/[^a-z0-9]/gu, '-')
        .slice(0, 63)
        .replace(/^-+|-+$/g, '');
}

export function isVersion(name) {
    return versionExpressions.some((expression) => expression.test(name));
}

/** `*` stands for any text, also for no text. */
export function wildcardToRegExp(wildcard) {
    const parts = wildcard.split('*').map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));

    return new RegExp(`^${parts.join('.*')}$`, 's');
}

/** `web:pr-*` is for one image, `pr-*` is for the tags of all images. */
export function parseKeepPattern(text) {
    const { image = '*', tag } = splitImage(text, '--keep');

    return {
        text,
        matches: (imageName, tagName) => wildcardToRegExp(image).test(imageName) && wildcardToRegExp(tag).test(tagName),
    };
}

export function parseTagPattern(text) {
    const { image = '*', tag } = splitImage(text, '--tag');
    const placeholder = findPlaceholder(text);
    const inImage = image.includes(placeholder);
    const [own, other] = inImage ? [image, tag] : [tag, image];
    const [before, after] = own.split(placeholder);

    if (before.endsWith('*') || after.startsWith('*')) {
        throw new UsageError(`--tag "${text}" needs a separator between * and ${placeholder}, such as "-".`);
    }

    if (placeholder === '{mr}' && before === '') {
        throw new UsageError(`--tag "${text}" needs text before {mr}, such as "mr-". A number alone can be a version.`);
    }

    return {
        type: placeholder.slice(1, -1),
        inImage,
        before: wildcardToRegExp(before),
        after: wildcardToRegExp(after),
        other: wildcardToRegExp(other),
        namesLatest: inImage && tag === 'latest',
    };
}

function findPlaceholder(text) {
    const placeholders = text.match(/\{[^}]*\}/g) ?? [];

    if (placeholders.length !== 1 || !['{branch}', '{mr}'].includes(placeholders[0])) {
        throw new UsageError(`--tag "${text}" needs exactly one {branch} or {mr}.`);
    }

    return placeholders[0];
}

/** All branch slugs or merge request numbers that this tag can stand for. */
export function findCandidates(pattern, imageName, tagName) {
    const [text, otherText] = pattern.inImage ? [imageName, tagName] : [tagName, imageName];

    if (!pattern.other.test(otherText)) {
        return [];
    }

    const expression = pattern.type === 'mr' ? iidExpression : slugExpression;
    const positions = Array.from({ length: text.length + 1 }, (_, index) => index);
    const starts = positions.filter((index) => pattern.before.test(text.slice(0, index)));
    const ends = positions.filter((index) => pattern.after.test(text.slice(index)));

    return starts
        .flatMap((start) => ends.filter((end) => end > start).map((end) => text.slice(start, end)))
        .filter((value) => expression.test(value))
        .map((value) => (pattern.type === 'mr' ? { type: 'mr', iid: Number(value) } : { type: 'branch', slug: value }));
}

function splitImage(text, option) {
    const parts = text.split(':');

    if (parts.length > 2 || parts.includes('')) {
        throw new UsageError(`${option} "${text}" must look like "tag" or "image:tag".`);
    }

    return parts.length === 2 ? { image: parts[0], tag: parts[1] } : { tag: parts[0] };
}
