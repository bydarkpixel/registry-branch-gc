# registry-branch-gc

Delete Docker images from the GitLab container registry when their branch or merge request is gone.

The [cleanup policy](https://docs.gitlab.com/user/packages/container_registry/reduce_container_registry_storage/#cleanup-policy) of GitLab knows names and ages. It does not know if a branch still exists. This tool asks GitLab for the branches and merge requests, and deletes only tags for which it finds proof:

- **Dry run by default.** You get a table with every tag, the decision and the reason.
- **No proof, no deletion.** "There is no such branch" is not enough. A merged or closed merge request must show that the branch existed.
- **All or nothing when reading.** If one list from GitLab is not complete, nothing is deleted.

```
$ npx github:bydarkpixel/registry-branch-gc#v0.1.0 --tag "{branch}" --tag "mr-{mr}"

TAG               MATCH         DECISION  REASON
web:feature-cart  feature-cart  delete    branch is gone, !41 is merged
web:feature-menu  feature-menu  keep      live branch feature/menu
web:latest        latest        keep      latest
web:main          main          keep      default branch main
web:mr-41         !41           delete    !41 is merged
web:nightly       nightly       unknown   no live branch, and no merge request proves that there was one

Images: 1. Tags: 2 delete, 3 keep, 1 unknown, 0 without a matching pattern.
Dry run: nothing was deleted. Add --delete to delete the tags marked "delete".
```

## Install

There is nothing to install. You need Node 22 or newer and git:

```sh
export GITLAB_TOKEN=... # see "Token"

npx github:bydarkpixel/registry-branch-gc#v0.1.0 --url https://gitlab.example.com --project group/app --tag "{branch}"
```

npm 12 and newer do not run packages from GitHub without your permission. Add `--allow-git=root` directly after `npx`.

## Say how your tags are named

Tags that match none of your patterns are never touched. Every pattern has one placeholder:

- `{branch}` is the branch name as in `$CI_COMMIT_REF_SLUG`: small letters, digits and `-`, at most 63 characters.
- `{mr}` is the number of the merge request, `$CI_MERGE_REQUEST_IID`. It needs text before it, such as `mr-{mr}`.
- `*` stands for any text.

| You push | Pattern |
| --- | --- |
| `$CI_REGISTRY_IMAGE:$CI_COMMIT_REF_SLUG` | `--tag "{branch}"` |
| `$CI_REGISTRY_IMAGE/web:mr-$CI_MERGE_REQUEST_IID` | `--tag "web:mr-{mr}"`, or `--tag "mr-{mr}"` for all images |
| `$CI_REGISTRY_IMAGE:$CI_COMMIT_REF_SLUG-$CI_COMMIT_SHORT_SHA` | `--tag "{branch}-*"` |
| `$CI_REGISTRY_IMAGE/$CI_COMMIT_REF_SLUG:$CI_COMMIT_SHA` (Auto DevOps) | `--tag "{branch}:*"` |

The part before `:` is the name of the image inside the project. Without it, a pattern is for all images of the project.

Use a pattern like `{branch}:*` only when these images belong to one branch each. If an image also has a version, or a tag of a live branch such as `main` or `main-1a2b3c`, all its tags stay.

## What is deleted and what stays

A tag is deleted when all of this is true:

- `{branch}`: no live branch has this name, and a merged or closed merge request of this project came from such a branch. Forks do not count.
- `{mr}`: the merge request is merged or closed.
- The image, and the end of the merge request, are at least `--min-age` days old.
- Directly before the deletion, GitLab is asked again and the branch is still gone.

These always stay, also when a pattern matches:

- tags of live branches, open merge requests and git tags
- the default branch and protected branches, also protected patterns such as `release/*`
- `latest`, and tags that look like a version, such as `1.4`, `v2`, `15` or `release-1-2`
- everything in `--keep`
- tags that can stand for several branches while one of them lives. With `{branch}-*` the tag `shop-1-fix` can come from `shop` or `shop-1`.

Tags without proof are shown as `unknown` and stay. There is no option to delete them, because names like `nightly`, `base` or `production` look the same as a branch that was deleted without a merge request. If you are sure about a naming scheme, use a cleanup policy of GitLab with a name pattern for them.

## Options

| Option | Default | |
| --- | --- | --- |
| `--tag <pattern>` | required | How your tags are named. Repeat it for more patterns. |
| `--url <url>` | `$CI_SERVER_URL` | Address of GitLab, also with a path, such as `https://example.com/gitlab`. |
| `--project <id>` | `$CI_PROJECT_ID` | ID or path of the project. |
| `--keep <pattern>` | | Tags that always stay, such as `stable-*` or `web:demo`. Repeat it for more patterns. An empty pattern is an error. |
| `--min-age <days>` | `7` | Keep younger images, and images of merge requests that ended recently. |
| `--max <number>` | `100` | Delete at most this many tags in one run. |
| `--delete` | off | Really delete. |

| Exit code | |
| --- | --- |
| `0` | Done. |
| `1` | A list could not be read completely. Nothing was deleted. |
| `2` | Wrong option or missing token. Nothing was deleted. |
| `3` | Some tags could not be checked or deleted. The table shows which ones. |

## Token

Put a project access token or a personal access token into the environment variable `GITLAB_TOKEN`. It needs the scope `api` and at least the role Developer. For a dry run the scope `read_api` is enough.

The token is never printed, and it goes only to the address in `--url`. Redirects are not followed.

`CI_JOB_TOKEN` does not work here. It can delete images, but it cannot read the protected branches.

## Run it every night in GitLab CI

1. Add the token as the CI/CD variable `GITLAB_TOKEN`, masked. If you also mark it as protected, the schedule must run on a protected branch.
2. Add the job to your `.gitlab-ci.yml`. You need GitLab 17.0 or newer.

    ```yaml
    include:
      - remote: https://raw.githubusercontent.com/bydarkpixel/registry-branch-gc/v0.1.0/templates/registry-branch-gc.yml
        inputs:
          tags: '{branch} mr-{mr}'
    ```

3. Create a [pipeline schedule](https://docs.gitlab.com/ci/pipelines/schedules/) and look at the table in the first job.
4. When the table is right, add `delete: true` below `tags`.

The job runs only in scheduled pipelines, and in every one of them. The other inputs are `keep`, `min_age`, `max` and `stage` (default `test`). Put spaces between several patterns.

## Good to know

- **Disk space is not free at once.** The registry removes the tag, and garbage collection removes the data later. GitLab.com does this by itself. On a self-managed GitLab an administrator has to [run garbage collection](https://docs.gitlab.com/administration/packages/container_registry/#container-registry-garbage-collection).
- **The tool does not know what runs on your servers.** If a server still uses the image of a merged branch, protect it with `--keep`.
- **Shared images are safe.** When several tags point to the same image, only the one tag goes away. The others can still be pulled.
- **The age is the one that GitLab reports.** Without the metadata database of the registry this is the build date inside the image. Some build tools write 1970 there, so such an image counts as old. The age of the merge request still protects it. Without a date the tag stays.
- **Tags that are protected in GitLab** cannot be deleted by the token. They end as an error, so add them to `--keep`.
- **Empty images stay in the list of GitLab.** Only tags are deleted, never the image repository.
- **A small gap remains.** If somebody pushes a branch again in the same seconds in which its tag is deleted, the image can be lost. GitLab can also answer from a cache that is up to 30 seconds old. Run the pipeline of the branch again to get the image back.
- **A private certificate authority** needs the environment variable [`NODE_EXTRA_CA_CERTS`](https://nodejs.org/api/cli.html#node_extra_ca_certsfile).

## License

MIT. This is an independent tool, not made by GitLab.
