/** Wrong options or environment: exit code 2. */
export class UsageError extends Error {}

/** GitLab gave no usable answer. The message never contains the token or the response body. */
export class GitLabError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}
