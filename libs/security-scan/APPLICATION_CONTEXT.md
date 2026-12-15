# Application context in DeepScan

Select one or more analyses for a run or a repository’s schedule. All selections require the organization’s AI model and share one budget. A schedule requires a spend limit. Only **Code Security** reconciles code issues. **Supply Chain** shows dependency links, shared versions and a CycloneDX 1.5 download per source. **Infrastructure** inventories declared resources. **Cloud Environment** reads versioning on selected S3 buckets, Google Cloud Storage buckets and Azure Blob storage accounts. Combine it with Infrastructure to compare observations with declarations. Cloud alone checks repository access without cloning the repository.

Starts and schedule saves accept a nonempty, unique `analyses` array drawn from `code`, `supply`, `infrastructure` and `cloud`. A cloud selection requires one to three comma-separated connection IDs or one legacy AWS environment name in `contextProfile`. Each repository has one schedule with a shared cadence for the selected analyses. Legacy runs without `analyses` include code and retain the inventory implied by their profile. Open a report in Overview or the corresponding analysis view to see coverage and revisions.

## Coverage

- npm package-lock v2/v3 and pnpm lockfiles with importers and snapshots. The graph includes development dependencies. Peer contexts and workspace importers are collapsed, and unresolved links can leave the inventory incomplete. The SBOM represents lockfile evidence, not installed or deployed packages.
- The worker accepts an optional local exact-version advisory index in `DEEP_SCAN_NPM_ADVISORIES`, e.g. `{"example-package@1.2.3":["EXAMPLE-001"]}`. Operators supply and refresh the index from published advisories. The worker shows up to eight IDs per package without calling an external advisory service. The selected AI provider receives sampled package identifiers. Without this index the report explicitly shows that advisory checking is unavailable.
- Terraform resource labels, Dockerfile base images, Kubernetes manifest identities and Helm Chart.yaml names. Templates are not rendered. Recognized unsupported lockfiles and Helm template paths mark coverage partial for the applicable analysis. No infrastructure tools or installation scripts run during collection.
- Each checkout allows 60 matching files, 4 MB of input, 1,500 dependency links and 300 declarations. Limits, unreadable inputs and ambiguous comparisons mark coverage partial. Collection reads the current checkout even in incremental mode. One structured AI request covers all selected inventory sections together. The model receives totals, coverage and bounded samples of package names and versions, advisory IDs, declared resources, provider and environment labels, storage names and versioning. Inventory stays available if the model fails or the budget runs out. A resumed slice reuses the saved assessment.

## Cloud plugins

In **Settings → Plugins → Cloud providers**, choose the repository, add an environment and finish setup before testing the connection. Managing connections requires plugin management and repository scan creation access. Select up to three connections per manual or scheduled scan, each with up to 20 named resources. The API resolves the current repository identity and the worker checks the binding again before collecting evidence. Disconnecting prevents future lookups. Update schedules that referenced the old connection.

- **AWS** — supply the role ARN, region and S3 bucket names. Use **Setup** to retrieve the generated external ID. Require it in the role trust policy, with the API and worker identities authorized to assume that role. Grant only versioning reads for those buckets.
- **Google Cloud** — supply the numeric storage project number, the full workload identity provider audience starting with `//iam.googleapis.com/projects/`, and bucket names. The [federated identity](https://cloud.google.com/iam/docs/reference/sts/rest/v1/TopLevel/token) needs [bucket metadata access](https://cloud.google.com/storage/docs/json_api/v1/buckets/get). A mismatched project number yields unknown.
- **Microsoft Azure** — supply tenant, application client and subscription IDs, resource group and storage account names. Configure [workload identity federation](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow) and allow the application to read [Blob service properties](https://learn.microsoft.com/en-us/rest/api/storagerp/blob-services/get-service-properties?view=rest-storagerp-2024-01-01) for these accounts.

For Google Cloud and Azure, an operator must project a dedicated rotating OIDC assertion at `/var/run/kodus/cloud/<connection-id>.jwt` on both API and worker. **Setup** shows the exact path. Configure a distinct trusted subject for each binding. The API tests access, while the worker reads the file afresh for every run. The dashboard accepts no keys or tokens. Remove the identity binding and mount when disconnecting. A missing assertion, failed exchange or unsuccessful read leaves the relevant state unknown.

For Terraform comparisons, use explicit literal names and versioning settings on `google_storage_bucket` or `azurerm_storage_account`. The report matches declarations by resource kind and name. Expressions, missing settings and conflicting states cannot establish a match. Each environment contributes to the bounded sample in turn.

## Legacy AWS environments

Configure the same JSON array in `DEEP_SCAN_AWS_PROFILES` on the API and worker. Replace every example value. Use a distinct external ID per organization. Keep the configuration out of repositories and frontend bundles.

```json
[{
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
}]
```

Use the exact platform, host and ID recorded on the scan. The worker identity needs permission to assume the configured role. Restrict the target role to that identity and external ID, with only `s3:GetBucketVersioning` for the listed buckets. Sessions last 15 minutes. The worker checks the expected owner against the role account. No bucket discovery, object reads or writes are needed.

Only configured buckets (up to 20 per profile) are read. Versioning comparisons require a literal bucket name or a same-file reference to a named Terraform bucket and an explicit Enabled or Suspended status. Missing evidence, denied reads and conflicts yield unknown. Cloud runs require repository scan creation permission and organization-wide scan and issue read access when the worker checks the owner. Cloud reports require the same organization-wide read access. Repository-only reports require both permissions on every included source.
