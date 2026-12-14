# Application context in DeepScan

Select one or more analyses for a run or a repository’s schedule. All selections require the organization’s AI model and share one budget. A schedule requires a spend limit. Only **Code Security** reconciles code issues. **Supply Chain** shows dependency links, shared versions and a CycloneDX 1.5 download per source. **Infrastructure** inventories declared resources. **Cloud Environment** reads S3 versioning in a configured AWS environment. Combine it with Infrastructure to compare observations with declarations. Cloud alone checks repository access without cloning the repository.

Starts and schedule saves accept a nonempty, unique `analyses` array drawn from `code`, `supply`, `infrastructure` and `cloud`. A cloud selection requires a configured environment name in `contextProfile`. Each repository has one schedule with a shared cadence for the selected analyses. Legacy runs without `analyses` include code and retain the inventory implied by their profile. Open a report in Overview or the corresponding analysis view to see coverage and revisions.

## Coverage

- npm package-lock v2/v3 and pnpm lockfiles with importers and snapshots. The graph includes development dependencies. Peer contexts and workspace importers are collapsed, and unresolved links can leave the inventory incomplete. The SBOM represents lockfile evidence, not installed or deployed packages.
- The worker accepts an optional local exact-version advisory index in `DEEP_SCAN_NPM_ADVISORIES`, e.g. `{"example-package@1.2.3":["EXAMPLE-001"]}`. Operators supply and refresh the index from published advisories. The worker shows up to eight IDs per package without calling an external advisory service. The selected AI provider receives sampled package identifiers. Without this index the report explicitly shows that advisory checking is unavailable.
- Terraform resource labels, Dockerfile base images, Kubernetes manifest identities and Helm Chart.yaml names. Templates are not rendered. Recognized unsupported lockfiles and Helm template paths mark coverage partial for the applicable analysis. No infrastructure tools or installation scripts run during collection.
- Each checkout allows 60 matching files, 4 MB of input, 1,500 dependency links and 300 declarations. Limits, unreadable inputs and ambiguous comparisons mark coverage partial. Collection reads the current checkout even in incremental mode. One structured AI request covers all selected inventory sections together. The model receives totals, coverage and bounded samples of package names and versions, advisory IDs, declared resources and S3 versioning. Inventory stays available if the model fails or the budget runs out. A resumed slice reuses the saved assessment.

## Optional AWS environments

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
