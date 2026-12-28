// Kody marks everything it posts with `<!-- kody-codereview -->`. Its
// conversation answers carry `<!-- kody-conversation -->` as well (#1946), so
// a poll looking for an answer can skip review output (findings, status
// comments) without also skipping the answer.
export function isKodyReviewOutput(body: string): boolean {
    return (
        body.includes('<!-- kody-codereview') &&
        !body.includes('<!-- kody-conversation')
    );
}

export function isKodyConversationAnswer(body: string): boolean {
    return body.includes('<!-- kody-conversation');
}

// A review finding, not the status/summary comment Kody also marks.
export function isKodyFinding(body: string): boolean {
    return (
        isKodyReviewOutput(body) && !body.includes('kody-codereview-completed')
    );
}

// The notice Kody posts when it skips a PR whose author has no seat (#2594,
// libs/code-review/pipeline/stages/validate-prerequisites.stage.ts). On Azure
// Repos and Bitbucket it replaced the 👎 comment that used to be the only
// block signal, and on Bitbucket it carries the `kody|code-review` chip rather
// than the HTML marker, so there it reads like review output.
export function isKodyLicenseNotice(body: string): boolean {
    return body.includes('Kodus license not found');
}
