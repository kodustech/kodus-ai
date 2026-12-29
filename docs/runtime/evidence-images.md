# Screenshots in the PR comment: public image links

> Status (checked against code 2026-12-08): implemented, not yet proven on a Run through the product. Covered by unit specs; the table migration and the API route have not run against a real GitHub camo fetch.

The Runtime PR comment shows the screenshots of a browser finding next to each other, main on the left and the PR on the right. GitHub loads images in a comment through its camo proxy, and camo does not log in. So each image gets a public URL that is hard to guess: a link with a long random token. Anyone who has the link sees that one image until the evidence's retention ends. The product owner chose this on 2026-12-08.

## What gets a link

- Only screenshots of browser probes (`screenshot-0` to `screenshot-9`, stored as PNG). Never logs, HAR, traces, video, app output, inputs, pixel diffs or any other evidence type. `EVIDENCE_IMAGE_TYPES` and `isImageKeyOf` (`libs/runtime-publish/domain/evidence-image-link.ts`) enforce this, both when a link is minted and when it is served.
- Only for the paths the comment shows with a table: a browser regression or a visual change (`browserEvidenceProbeIds`), and at most 5 probes per comment (`MAX_BROWSER_EVIDENCE_TABLES`).
- One step per probe, picked from the verdict's replay lanes (`screenshotPairOf`): the step whose screenshot changed the most (its pixel diff), else the last screenshot at or before the first step where the sides differ, else the last screenshot. Main and the PR show the same step. A side without that screenshot reads "No screenshot".
- No GIF or video poster exists: the browser runner records `video/webm`, which a comment cannot embed. The content type allowlist already accepts `image/gif` for when one does.

## Flow

```mermaid
sequenceDiagram
    participant W as product worker (CommentPublisher)
    participant P as runtime_runs (Runtime PG, read only)
    participant L as runtime_evidence_links (product PG)
    participant G as GitHub
    participant C as camo
    participant A as API GET /runtime/public/evidence/:token
    participant S as evidence store (S3 / evidence server)
    W->>P: findings + probes of the Run, for the Run target's org
    W->>W: screenshotPairOf per browser finding
    W->>L: insert sha256(token), org, run, exact key, image/png, expires_at
    W->>G: comment with <img src="API_URL/runtime/public/evidence/<token>">
    C->>A: GET (no login)
    A->>L: find by sha256(token), expires_at > now
    A->>S: read the exact key, server side, at most 2 MiB
    A-->>C: bytes, Content-Type from the row
```

1. **Mint.** `CommentPublisher` asks `EvidenceImageMinter` (`libs/runtime-publish/application/evidence-images.ts`) for the images of the report's browser findings, with the org of the product's Run target, never from the message. The minter reads the verdicts through the Run projection (`ProjectionBrowserScreenshotReader`, the Run page's own source). It draws 32 bytes from `crypto.randomBytes` per image (256 bits, base64url, 43 characters), and stores the SHA-256 of each token, never the token, with the exact evidence key. A failure leaves the images out, and the report is still posted. Progress comments and the fallback notice have no images.
2. **Render.** `browserEvidenceTable` (`render-runtime-comment.ts`) puts `| main | this PR |` and one row of `<img src=… width="400" alt=…>` under the finding line. The alt text is fixed and the URL is the product's own (checked against a strict pattern). No text from the PR or the Runtime reaches the HTML.
3. **Serve.** `RuntimePublicEvidenceController` (`apps/api/src/controllers/runtime/runtime-public-evidence.controller.ts`) is `@Public` and has no release guard: the token is its only credential. `GetPublicEvidenceImageUseCase` refuses a malformed token before any read, finds the row by the token's hash, refuses an expired row, a type that is not an image, a key outside the row's own org and Run, and bytes that are not an image of the stored type (PNG or GIF signature). Every refusal is the same 404 with `Cache-Control: no-store`.

## Decisions

- **Stored where.** In the product Postgres (`runtime_evidence_links`, migration `AddRuntimeEvidenceImageLinks2026120800000000`), next to `runtime_publications`. The product worker writes it and the API reads it. The Runtime database is read-only for both, and the Runtime never sees the table.
- **Stream, not redirect.** The API reads the object itself (`HttpEvidenceObjectReader`: a 60-second presigned GET on the server endpoint `API_RUNTIME_EVIDENCE_S3_ENDPOINT`, or the evidence server's signed URL, with redirects refused and the body cut off past 2 MiB) and sends the bytes. A 302 to a presigned URL would send the bucket's host and a signed URL to camo, and the response headers would be S3's (`attachment`, `private, no-store`). A stream keeps the bucket private and the headers ours.
- **Headers.** `Content-Type` from the stored row, `Cache-Control: public, max-age=N` with N at most a day and never past the expiry, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: cross-origin` (helmet's default `same-origin` would block the embed), `Referrer-Policy: no-referrer`, `Content-Disposition: inline`.
- **URL base.** `API_URL`, the public API address (the same address the SSO callbacks use). The route avoids the word "webhook", which the load balancer routes elsewhere. With `API_URL` empty in the product worker, the comment has no images and the module logs a warning at boot.
- **Expiry.** The Run's `requestedAt` plus `EVIDENCE_RETENTION_DAYS` (30, `libs/runtime/contracts/evidence.ts`). Every object of the Run was written after the request, so the link never outlives the object. The Runtime product retention cron deletes expired rows, and the org purge deletes an org's rows.
- **No reuse.** A redelivery of the report mints new tokens, because a token cannot be recovered from its hash. The old ones keep working until they expire.

## Not covered

- No per-org switch to turn the images off. Every org with a browser finding gets them.
- No rate limit on the route beyond what the API already has.
- The check run summary has no images. Only the comment does.

## Tests

`npx jest libs/runtime-publish/domain/evidence-image-link.spec.ts libs/runtime-publish/domain/browser-evidence-table.spec.ts libs/runtime-publish/application/evidence-images.spec.ts libs/runtime-publish/application/publish-runtime-images.spec.ts libs/runtime-publish/infrastructure/projection-browser-screenshot.reader.spec.ts libs/runtime/api/__tests__/public-evidence-image.spec.ts apps/api/src/controllers/runtime/__tests__/runtime-public-evidence.controller.spec.ts`
