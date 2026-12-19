# Application context in DeepScan

Select one or more analyses for a run or a repository’s schedule. All selections require the organization’s AI model and share one budget. A schedule requires a spend limit. Only **Code Security** reconciles code issues. **Supply Chain** shows dependency links, shared versions and a CycloneDX 1.5 download per source. **Infrastructure** inventories declared resources. **Cloud Environment** reads versioning on selected S3 buckets, Google Cloud Storage buckets and Azure Blob storage accounts. Combine it with Infrastructure to compare observations with declarations. Cloud alone checks repository access without cloning the repository.

Starts and schedule saves accept a nonempty, unique `analyses` array drawn from `code`, `supply`, `infrastructure` and `cloud`. A cloud selection requires one to three comma-separated connection IDs or one legacy AWS environment name in `contextProfile`. Each repository has one schedule with a shared cadence for the selected analyses. Legacy runs without `analyses` include code and retain the inventory implied by their profile. Open a report in Overview or the corresponding analysis view to see coverage and revisions.

## Business policies

A run or schedule can carry up to three business policies, one per line, with 400 characters per policy. The API accepts a `businessPolicies` array. Omit it to preserve a schedule or send an empty array to clear it. All policies share one extra AI request within the same budget. The policy estimate scales with the number of rules and is provisional.

Each policy gets its own sample of up to eight recorded observations. This can include selected inventory labels and finding titles. The model sees source aliases. The server resolves numeric citations against that policy’s sample and attaches the recorded locations. The report shows the sources, limitations and evidence for each rule. No citation means inconclusive. A citation alone never establishes compliance. Linked repository review does not analyze arbitrary calls across services or test access between authenticated sessions.

### Existing report notes

New runs and schedules in the dashboard offer only business policies. The API still accepts legacy report notes (up to 2,000 characters). Existing schedules preserve their notes unless the editor selects the removal checkbox. A saved note shares the policy request. API clients can omit `customInstructions` to keep the existing schedule text. Leave out secrets and customer data. Schedule readers can see the text, and report readers with issue access can see the saved text and summary when the evidence is visible.

With only a legacy note, the model receives the topic, up to eight recorded finding titles, severities and locations, and the selected inventory samples and counts. To select the sample, the report prioritizes labels, titles and paths that share distinct words of three or more characters with the topic, ignoring case and accents. Ties retain their original order, with advisory examples first for packages. Synonyms and translations can still miss the cutoff. The summary and its limitations appear in Overview and history. If the model fails or the budget runs out, the original results remain available. Instructions do not change what gets scanned, trace data across services or test signed-in sessions.

## Coverage

- npm package-lock v2/v3 and pnpm lockfiles with importers and snapshots. The graph includes development dependencies. Peer contexts and workspace importers are collapsed, and unresolved links can leave the inventory incomplete. The SBOM represents lockfile evidence, not installed or deployed packages.
- The worker accepts an optional local exact-version advisory index in `DEEP_SCAN_NPM_ADVISORIES`, e.g. `{"example-package@1.2.3":["EXAMPLE-001"]}`. Operators supply and refresh the index from published advisories. The worker shows up to eight IDs per package without calling an external advisory service. The selected AI provider receives sampled package identifiers. This catalog is fixed at scan time.
- **Dependency alerts** are off by default. In a completed Supply Chain report, a reader with permission to start scans can enable alerts for the team’s primary repository. The API sends pinned npm names and versions (including private names) from the latest completed Supply Chain inventory to [OSV](https://google.github.io/osv.dev/post-v1-querybatch/). No source files, linked repositories or registry credentials are sent. Each listed advisory is then read once by its ID (`/v1/vulns/{id}`, nothing from the repository) for its severity, CVE and fixed version. The report lists packages most urgent first (critical, high or malicious in shipped code), with the version to upgrade to and, for a transitive dependency, the package that pulls it in; low-severity and development-only ones are folded. Alerts go out only for new advisories that need action now or could not be rated yet. The copied prompt carries package names, versions, IDs and osv.dev links, never the advisory text. A verified merge that changes a supported lockfile refreshes the monitored inventory at the merge commit. Otherwise a fresh scan updates it. This does not inventory installed runtimes or hosts.
- The first successful check establishes a baseline. The API cron claims due subscriptions every minute and targets a 15-minute interval. A failed check keeps the previous results and retries after five minutes. New advisory IDs since the previous successful check trigger one grouped notification for the subscriber and configured roles (Owners by default), subject to repository permissions and channel settings. OSV IDs may include GHSA records. Disabling alerts deletes the stored snapshot and subscription. No AI calls or new scans are required.
- Terraform resource labels, Dockerfile base images, Kubernetes manifest identities and Helm Chart.yaml names. Templates are not rendered. Recognized unsupported lockfiles and Helm template paths mark coverage partial for the applicable analysis. No infrastructure tools or installation scripts run during collection.
- Each checkout allows 60 matching files, 4 MB of input, 1,500 dependency links and 300 declarations. Limits, unreadable inputs and ambiguous comparisons mark coverage partial. Collection reads the current checkout even in incremental mode. One structured AI request covers all selected inventory sections together. The model receives totals, coverage and bounded samples of package names and versions, advisory IDs, declared resources, provider and environment labels, storage names and versioning. Inventory stays available if the model fails or the budget runs out. A resumed slice reuses the saved assessment.

## Cost preview

The run dialog requests an estimate with the same repository permission and model pricing used to start a scan. It reads default-branch Git metadata only, without checking out source, calling a model or contacting cloud accounts. The browser receives aggregate counts and cost for both modes. An unavailable tree falls back to comparable recent runs when possible. Missing model rates yield a token estimate.

The preview counts one planner request per scan. For source files it uses four bytes per token, 4 KiB for missing sizes and a cap of 32,768 source tokens. Each turn includes context and half the estimated source. Above the plan limit it uses the mean across candidates. Incremental estimates discount matching Git blobs only when their recorded evidence also matches. The most recent recorded classes for each file inform the central estimate. New files use a model-specific assumption.

The range illustrates light and intensive workloads. The low scenario uses one class and two turns. The high scenario uses all classes, six turns each and two further calls for one independent verification per file. Actual usage can fall outside this range. The configured spend limit controls execution. Inventory sections share a single review with a central allowance of 400 input and 768 output tokens.

Only the `opencode_go/deepseek-v4.1-flash` route has a measured profile. Its initial assumptions are seven classes for unseen files, 4.5 turns per class, 230 output tokens per turn and a 60% cached input share. Other routes use four classes, three turns, 384 output tokens and no assumed cache hits. These remain heuristics. All routes use the selected model’s configured rates and context tiers.

### Cost calibration, December 16, 2026

The local production scan engine ran small synthetic TypeScript and Python arithmetic modules with DeepSeek V4.1 Flash through Kodus LiteLLM. The baseline is the one-call estimate from `505a902e9`. The comparison uses the worker’s spend meter, with USD per million tokens of 0.220935 input, 0.88374 output and 0.0044187 cached input. Values are metered estimates, not provider invoices. All eight recorded runs finished every unit, with seven classes per file and no findings or provider failures. Verification cost is an assumption in the intensive scenario. Large repositories, linked repositories and other models remain uncalibrated.

| Split       | Source bytes per file | Requests | Input  | Output | Previous USD | Estimated USD | Metered USD | Absolute error |
| ----------- | --------------------- | -------- | ------ | ------ | ------------ | ------------- | ----------- | -------------- |
| Calibration | 2186                  | 29       | 99972  | 7028   | 0.001026     | 0.016030      | 0.016714    | 4.1%           |
| Calibration | 911, 911              | 65       | 200038 | 14935  | 0.001911     | 0.030935      | 0.027518    | 12.4%          |
| Holdout     | 1407                  | 26       | 75371  | 5989   | 0.000983     | 0.015744      | 0.013658    | 15.3%          |
| Holdout     | 188                   | 31       | 87388  | 7274   | 0.000915     | 0.015313      | 0.011767    | 30.1%          |
| Holdout     | 3081                  | 29       | 100835 | 7314   | 0.001075     | 0.016346      | 0.014607    | 11.9%          |
| Holdout     | 423, 423              | 66       | 206170 | 14460  | 0.001857     | 0.030577      | 0.026541    | 15.2%          |
| Additional  | 120                   | 27       | 74486  | 4994   | 0.000912     | 0.015285      | 0.007318    | 108.9%         |
| Additional  | 618                   | 27       | 81003  | 7093   | 0.000939     | 0.015464      | 0.011278    | 37.1%          |

The four planned holdouts reduced median absolute percentage error from 92.7% to 15.2%. Two later runs originally reserved for calibration arrived after coefficients were fixed. Including both gives six unseen cases and a more conservative 92.4% to 22.7% result. The largest miss was a 120-byte file. The model predicted about twice its metered spend. Two initial pilots lacked completion counters and are excluded. Two separate planner-only runs informed the fixed planning allowance.

## Cloud plugins

In **Settings → Plugins → Cloud providers**, choose the repository, add an environment and finish setup before testing the connection. Managing connections requires plugin management and repository scan creation access. Select up to three connections per manual or scheduled scan, each with up to 20 named resources. The API resolves the current repository identity and the worker checks the binding again before collecting evidence. Disconnecting prevents future lookups. Update schedules that referenced the old connection.

Choose **Connect** and enter the environment name and the account details. Storage names are optional. Without them, a scan reads the storage the repository declares in Terraform, up to 20 literal, valid names, versioned declarations first. The grant then covers the account (AWS), project (Google Cloud) or resource group (Azure). It still allows only versioning or settings reads: no listing, no object or data reads. Listing names restricts the grant and the reads to exactly those resources. A Cloud-only run clones nothing, so without names it reads nothing. Download the generated template and review it in the provider console. An administrator with deployment and IAM permissions must approve the resources.

- **AWS** — enter account ID and region. [Upload the template to CloudFormation](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-create-stack.html), name the stack and acknowledge IAM creation. The role grants only `s3:GetBucketVersioning`, on the listed buckets or on `arn:aws:s3:::*` without a list, never `s3:ListAllMyBuckets`. Reads pass `ExpectedBucketOwner` and follow region redirects.
- **Google Cloud** — enter project ID and number. Upload the ZIP to a private Cloud Storage location accessible to your deployment service account. Use that source in [Infrastructure Manager](https://docs.cloud.google.com/infrastructure-manager/docs/deploy-resources). The deployment grants `storage.buckets.get` on the listed buckets, or on the project without a list. A project number mismatch leaves access unverified.
- **Microsoft Azure** — enter tenant ID, subscription ID and resource group. [Deploy the custom template](https://learn.microsoft.com/en-us/azure/azure-resource-manager/templates/deploy-portal) in that resource group. Copy the managed identity’s `clientId` from Outputs into Kodus. Its role allows Blob service metadata reads on the listed storage accounts, or on the resource group without a list.

Return to Kodus to verify access. If deployment or IAM propagation is still in progress, retry the test once ready. New connections remain pending until all listed resources respond. Without a list, the test passes once the provider accepts the connection's identity. Disconnecting removes the local identity. Also remove the resources and permissions created in the provider. Deleting Azure deployment history alone leaves the resources in place.

The API needs a stable public HTTPS `API_FRONTEND_URL` with anonymous access to discovery and public keys under `/api/proxy/api/cloud-identity/<connection-id>/`. The issuer is derived from that URL on every request, never stored. Changing the public URL requires reconnecting.

Each connection's signing key is a transit key in OpenBao (`deep-scan-transit/keys/cloud-<connection-id>`, RSA 2048, non-exportable). Kodus holds no key material: the API signs each five-minute assertion with `transit/sign`, and discovery publishes every key version still allowed to verify, read from OpenBao. Disconnecting deletes the entry first, so discovery answers 404 at once, then destroys the key. A key OpenBao could not destroy is logged as `deep_scan.cloud_key.not_destroyed`.

The API and the worker reach OpenBao with their own AppRole, `kodus-deep-scan` (`docker/openbao/policies/kodus-deep-scan.hcl`: create, read, configure, delete and sign `cloud-c_*` keys; no export, backup or KV path). Configure `API_DEEP_SCAN_OPENBAO_ADDR`, `_CA_FILE`, `_ROLE_ID_FILE`, `_SECRET_ID_FILE`, the optional `_CLIENT_CERT_FILE`/`_CLIENT_KEY_FILE` (an mTLS listener) and `_TRANSIT_MOUNT` (default `deep-scan-transit`) on both. Unset, Plugins refuses new connections and scans cannot use cloud evidence. A new store gets the mount, policy and AppRole from `docker/openbao/config/initialize.hcl`; an existing one from `scripts/runtime/openbao-apply-roles.sh`. In dev, `scripts/runtime/dev-openbao.sh` writes `.runtime-certs/openbao-deep-scan/deep-scan.env`, which the compose API and worker load. Failures log `deep_scan.cloud_signer.unavailable` with the operation and a fixed cause, and the API answers 503.

Rotate a connection's key with `POST deep-scan-transit/keys/cloud-<connection-id>/rotate`: discovery publishes both versions and new assertions use the newest (each API and worker instance reads the key again within five minutes).

For Terraform comparisons, use explicit literal names and versioning settings on `google_storage_bucket` or `azurerm_storage_account`. The report matches declarations by resource kind and name. Expressions, missing settings and conflicting states cannot establish a match. Each environment contributes to the bounded sample in turn.

## Legacy AWS environments

Configure the same JSON array in `DEEP_SCAN_AWS_PROFILES` on the API and worker. Replace every example value. Use a distinct external ID per organization. Keep the configuration out of repositories and frontend bundles.

```json
[
    {
        "name": "staging",
        "organizationId": "organization-uuid",
        "teamId": "team-uuid",
        "platform": "GITHUB",
        "host": "github.com",
        "repositoryId": "123",
        "region": "us-east-1",
        "roleArn": "arn:aws:iam::123456789012:role/DeepScanRead",
        "externalId": "replace-with-unique-tenant-id",
        "buckets": ["example-staging"]
    }
]
```

Use the exact platform, host and ID recorded on the scan. The worker identity needs permission to assume the configured role. Restrict the target role to that identity and external ID, with only `s3:GetBucketVersioning` for the listed buckets. Sessions last 15 minutes. The worker checks the expected owner against the role account. No bucket discovery, object reads or writes are needed.

A connection reads its listed names, or the declared names when it lists none (up to 20 either way). Versioning comparisons require a literal bucket name or a same-file reference to a named Terraform bucket and an explicit Enabled or Suspended status. Missing evidence, denied reads and conflicts yield unknown. Cloud runs require repository scan creation permission and organization-wide scan and issue read access when the worker checks the owner. Cloud reports require the same organization-wide read access. Repository-only reports require both permissions on every included source.

### Report calibration, December 16, 2026

Local synthetic evaluation against 4c66e69cb used DeepSeek V4.1 Flash through Kodus LiteLLM. Each round repeated eight cases twice. The inventory inputs were npm with a shared dependency, pnpm with a broken sibling lockfile, mixed declarations, and all three inventory sections with simulated cloud observations. The topics were storage status, absent retention evidence, a requested file location and a relevant observation at position nine.

| Metric                                        | Baseline | First iteration |
| --------------------------------------------- | -------: | --------------: |
| Exact collector scenarios                     |    19/21 |           21/21 |
| Position nine cited                           |      0/2 |             2/2 |
| Unrelated location cited                      |      2/2 |             0/2 |
| Model responses within estimated range        |    15/16 |           16/16 |
| Median absolute percentage error per response |   101.7% |           38.0% |
| Median latency                                |   4.27 s |          4.83 s |

These are report calls only. Costs use completed response counters and product rates. Repricing those same first-iteration responses by the number of inventory sections yielded 14.8% median absolute percentage error. This is an in-sample fit. The final language prompt and ranking of inventory examples have local input tests only. Cloud comparisons use simulated data. No result measures production detection rates.

## Linked repository coverage

With linked repositories enabled, the code auditors and the independent check can read the repository's configured linked repositories with the same tools as the scanned one, through the access the review agent uses. Only repositories the scan owner may read are offered, each matched to one connected repository with its clone URL verified; each is cloned into the scan's sandbox on first use, at its configured ref or default branch. Nothing assumes a framework, broker or language: the auditors read the other side of a boundary (a caller, a gateway, a consumer, a shared client) to confirm or refute a finding. A finding is always located in the scanned repository, with the linked file named as evidence.

With Code Security and linked repositories enabled, the worker also compares the selected revision with each authorized linked checkout. Backstage Component declarations match consumers to providers by normalized API or component reference, including namespace. Identical OpenAPI, AsyncAPI and gRPC service documents are shared artifacts only. The comparison uses the file contents, so formatting changes can prevent a match. The report records paths and revisions and checks access to both sides again when displayed.

These links describe declared architecture. They do not establish runtime HTTP traffic, compatibility or tenant isolation. Shared artifacts do not count as findings or feed policy conclusions. Each checkout has a shared budget of 200 files, 192 KiB per file and 8 MiB total. The report marks incomplete reads or truncation as partial.

## Pull request fixes

A saved PR queues a metadata-only job for the repository and team. The API checks due jobs every minute. The latest event supersedes earlier updates, with a two-week TTL for deduplication. A PR touching the reported lines appears as a possible fix in issue details. Closing without a merge removes the link.

For every merge received, Code Review looks up open issues by repository and file in one query and reads only matching files. Without a saved review, it obtains the changed paths from Git. A closed PR without a merge cannot resolve issues.

Deep Scan checks the scanned branch. If the tip has advanced, the Git provider must establish that it contains the merge and the file must still match the merge commit. A missing patch, inaccessible file or inconclusive ancestry leaves resolution to the next scan. Code checks use the original scan's BYOK route and current permissions. They are separate from the original scan budget, with up to five checks per batch, continuing from the last issue in the next batch, 16 KB per file revision and 1,200 output tokens per check. A verified fix requires a line present in the merged file and added in the PR. Multi-location findings and findings with external assumptions stay open. An exact revert reopens the issue. Other regressions can reopen it on a later scan.

For enabled dependency alerts, a lockfile merge schedules an OSV refresh. A partial or unreadable inventory keeps the prior results. The history records up to 20 merges where a previously affected package version disappeared and its advisory no longer applies. Reintroduced advisories use the normal notification flow.
