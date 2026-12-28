import { GitLabError } from './errors.js';

/** Reads everything that the decisions need. Throws when one list is not complete. */
export async function collect(gitlab) {
    const images = [];

    for (const { id, name } of await gitlab.listImages()) {
        const tags = await gitlab.listImageTags(id);

        images.push({ id, name, tagNames: tags.map((tag) => tag.name) });
    }

    const protectedBranches = await gitlab.listProtectedBranches();
    const mergeRequests = await gitlab.listMergeRequests();
    const gitTags = await gitlab.listGitTags();
    // The branches come last, so that this most important list is the newest one.
    const branches = await gitlab.listBranches();

    if (!branches.some((branch) => branch.default === true)) {
        throw new GitLabError('The list of branches has no default branch, so it cannot be complete.');
    }

    return { images, protectedBranches, mergeRequests, gitTags, branches };
}
