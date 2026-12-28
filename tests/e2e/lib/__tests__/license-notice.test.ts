import { strict as assert } from "node:assert";
import { afterEach, beforeEach, test } from "node:test";
import { makeProvider } from "../../providers/index.js";
import { classifyKodyComment } from "../../providers/github.js";

// Since #2594 Kody answers an unlicensed PR author with a comment instead of
// (Azure Repos, Bitbucket) or next to (GitHub, GitLab) the old 👎. These are
// the bodies validate-prerequisites.stage.ts builds, per platform.
const NOTICE =
    "## Kodus license not found\n\n" +
    "Kody skipped this review because the PR author has no Kodus license assigned. " +
    "Ask your Kodus admin to assign you a license.";
const BITBUCKET_NOTICE = `\`kody|code-review\`\n\n${NOTICE}`;
const DEFAULT_NOTICE = `${NOTICE}\n\n<!-- kody-codereview -->`;

const SINCE = "2026-11-30T19:00:00.000Z";
const AFTER = "2026-11-30T19:01:00.000Z";

const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };

function serve(route: (url: string) => unknown): void {
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        return new Response(JSON.stringify(route(url)), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    }) as typeof fetch;
}

beforeEach(() => {
    Object.assign(process.env, {
        BB_TEST_USER: "bot",
        BB_TEST_APP_PASSWORD: "pw",
        BB_TEST_REPO: "ws/repo",
        AZ_TEST_TOKEN: "pat",
        AZ_TEST_ORG: "org",
        AZ_TEST_PROJECT: "proj",
        AZ_TEST_REPO: "repo",
        // A poll that must come back empty should not sit out a 10s interval.
        E2E_POLL_INTERVAL_OVERRIDE_SEC: "0.01",
    });
});

afterEach(() => {
    globalThis.fetch = realFetch;
    process.env = { ...savedEnv };
});

function bitbucketComments(raw: string) {
    serve(() => ({
        values: [{ id: 7, created_on: AFTER, content: { raw } }],
    }));
}

function azureThreads(content: string) {
    serve((url) =>
        url.includes("/pullRequests/")
            ? {
                  value: [
                      {
                          id: 1,
                          comments: [
                              {
                                  id: 1,
                                  publishedDate: AFTER,
                                  commentType: "text",
                                  content,
                              },
                          ],
                      },
                  ],
              }
            : { id: "repo-id" },
    );
}

test("bitbucket: the license notice is not counted as a review", async () => {
    bitbucketComments(BITBUCKET_NOTICE);
    const review = await makeProvider("bitbucket").pollForReview(
        { number: 1 },
        { sinceIso: SINCE, timeoutSec: 0.05 },
    );
    assert.equal(review.reviewComments + review.issueComments + review.reviews, 0);
});

test("bitbucket: the license notice is the block signal", async () => {
    bitbucketComments(BITBUCKET_NOTICE);
    const blocked = await makeProvider("bitbucket").pollForLicenseBlock!(
        { number: 1 },
        { sinceIso: SINCE, timeoutSec: 1 },
    );
    assert.equal(blocked, true);
});

test("bitbucket: a real review still counts as a review", async () => {
    bitbucketComments(
        "`kody|code-review` `Security` `severity-level|high`\n\nThe token is logged in plain text. " +
            "x".repeat(200),
    );
    const review = await makeProvider("bitbucket").pollForReview(
        { number: 1 },
        { sinceIso: SINCE, timeoutSec: 1 },
    );
    assert.equal(review.reviewComments, 1);
});

test("azure: the license notice is the block signal", async () => {
    azureThreads(DEFAULT_NOTICE);
    const blocked = await makeProvider("azure-devops").pollForLicenseBlock!(
        { number: 1 },
        { sinceIso: SINCE, timeoutSec: 1 },
    );
    assert.equal(blocked, true);
});

test("azure: the license notice is not counted as a review", async () => {
    azureThreads(DEFAULT_NOTICE);
    const review = await makeProvider("azure-devops").pollForReview(
        { number: 1 },
        { sinceIso: SINCE, timeoutSec: 0.05 },
    );
    assert.equal(review.reviewComments, 0);
});

test("azure: silence is still not a block signal", async () => {
    azureThreads("LGTM from a human");
    const blocked = await makeProvider("azure-devops").pollForLicenseBlock!(
        { number: 1 },
        { sinceIso: SINCE, timeoutSec: 0.05 },
    );
    assert.equal(blocked, false);
});

test("github: the license notice is surfaced as a license block", () => {
    assert.equal(classifyKodyComment(DEFAULT_NOTICE), "license-block");
});
