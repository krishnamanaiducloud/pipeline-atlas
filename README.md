# Pipeline Atlas

## Install Pipeline Atlas

Pipeline Atlas collects pipeline evidence with read-only access by default. GitLab CI, GitHub Actions and Jenkins have built-in clients. Other systems can send versioned canonical events or supply a compatible HTTPS feed. Simulation is opt-in and isolated from operational metrics. The [Artifact Hub listing](https://artifacthub.io/packages/helm/pipeline-atlas-helm/pipeline-atlas-helm) indexes an OCI chart hosted on Docker Hub.

This checkout targets **0.0.29**. Check that the version is published before using OCI. For an unpublished candidate, use the source chart and an image you built and loaded into your cluster. Do not mix the candidate chart with an older application.

### Prerequisites and quick start

Use Kubernetes 1.25 or later, kubectl with the intended context, Helm 3 with OCI support or Helm 4, and permission to manage namespaced workloads and Services. The default ClusterIP exposes nothing publicly. Supply a trusted Ingress, TLS and required SSO before sharing access. For a local evaluation use a dedicated namespace.

```bash
kubectl config current-context
export NS=atlas-demo RELEASE=atlas
export REF=oci://registry-1.docker.io/mohankrishna999/pipeline-atlas-helm
export VERSION=0.0.29
helm show chart "$REF" --version "$VERSION"
helm upgrade --install "$RELEASE" "$REF" --version "$VERSION" \
  -n "$NS" --create-namespace --wait --timeout 5m \
  --set demo.enabled=true,demo.simulate=true
kubectl -n "$NS" port-forward service/atlas-pipeline-atlas-helm 8080:8080
```

Open http://localhost:8080 in a browser. In a second terminal check `curl -fsS http://localhost:8080/api/ready` and `curl -fsS http://localhost:8080/api/summary`. The first simulation replaces the sample view. Reset restores the samples. Everyone with access to a simulation-enabled instance can create and reset synthetic history. Keep this mode private.

### Select a platform and replica profile

Extract the chart in a fresh directory. The installer takes one platform, one replica mode and optional overlays. Later site flags override profile defaults. Replace the first two commands with `cd deploy/helm/pipeline-atlas` from a source checkout.

```bash
helm pull "$REF" --version "$VERSION" --untar
cd pipeline-atlas-helm
bash profiles/install.sh --list
bash profiles/install.sh atlas atlas-demo --profile kind --profile single --profile demo --render
bash profiles/install.sh atlas atlas-demo --profile kind --profile single --profile demo
```

| Selection | Behavior and required site settings |
| --- | --- |
| `kind`, `minikube`, `k3s` | Internal Service. Use port-forward or your own Ingress. |
| `kubernetes`, `rancher`, `gke`, `aks`, `eks` | Portable ClusterIP. Add your controller, host and TLS values with `-f site.yaml`. No cloud resources are provisioned. |
| `openshift` | Leaves the UID and group to admission. Add `--set route.enabled=true,route.host=atlas.apps.example.org` on a cluster with Routes. No custom SCC required by the chart. |
| `istio` | Optional VirtualService for an existing gateway. Set hosts and gateways. Preserve `/pipeline-atlas` through the proxy and in the SSO callback. |
| `single` | One pod. In-memory history is temporary. Add `--profile external-postgres` to persist. |
| `multi` | Two pods with preferred node separation, a disruption budget and shared PostgreSQL. Set `--set replicaCount=3` for three pods. |
| `demo` | Synthetic sample workspace and simulation only. Use a separate database from operational history. |

Direct Helm equivalence for a single instance is `helm upgrade --install atlas . -n atlas --create-namespace -f profiles/deploy-kind.yaml -f profiles/deploy-single.yaml --wait`. Legacy overlays such as `profiles/kubernetes.yaml` and `profiles/eks.yaml` enable controller-specific ingress. Review their hosts before applying them. K9s is a cluster client.

### Persistent installation and high availability

Supply a dedicated external PostgreSQL database with an application role that can create tables and indexes in its own schema. Use an HA writer endpoint, backups and TLS with certificate verification. A replica count alone cannot protect the database. The chart creates no database server. Supply Secret files through your secret manager, outside Git, with no trailing newline. Never put credentials in Helm flags or values.

```bash
kubectl create namespace atlas --dry-run=client -o yaml | kubectl apply -f -
kubectl -n atlas create secret generic atlas-postgres --from-file=DATABASE_URL=/secure/atlas/database-url
kubectl -n atlas create secret generic atlas-provider --from-env-file=/secure/atlas/provider.env
bash profiles/install.sh atlas atlas --profile kubernetes --profile multi \
  --set secret.existingSecret=atlas-provider --set history.existingSecret=atlas-postgres
kubectl -n atlas rollout status deployment/atlas-pipeline-atlas-helm
kubectl -n atlas get pods,services,pdb
```

The database file contains a PostgreSQL connection URI. Require verified TLS in production. The provider file contains only approved environment variables, for example `DELIVERY_INGEST_SECRET` or the read-only GitLab configuration. A single replica can use the same database. To change the Secret name override `history.existingSecret`. All pods must share the same SSO session Secret. Restart the Deployment after rotating referenced environment Secrets. Favorites and saved filters are browser-local, scoped by base path and signed-in user. Anonymous users sharing a browser profile share those preferences.

The default installation has no providers and shows an empty workspace. Enable read-only provider access through `secret.existingSecret`. Keep `API_READ_ONLY=true`. To limit callers on a policy-enforcing CNI set `networkPolicy.enabled=true` and provide explicit Kubernetes peers under `networkPolicy.ingressFrom`. Allow only your gateway and monitoring callers. Configure egress separately for DNS, PostgreSQL, identity and approved provider endpoints.


### Inspect a run or related record

Click a row, use **Details**, or focus a row and press Enter or Space. Follow the links between projects, branches, schedules, runs, jobs, artifacts and risk evidence. Use the breadcrumb to return or Escape to close without changing the list. Links marked ↗ open a provider page in a separate tab. An absent URL, expired retention or missing permission is explained in the details. A schedule without a last-run ID shows related runs on its ref. They may have other triggers.

Risk clusters group failed and timed-out runs by exact failure signature. One observation is isolated, two to four are repeated and five or more are high. The panel compares the last 24 hours with the preceding 24 hours. Additional signals such as unsigned images require explicit evidence. Missing metadata alone does not establish a failure. Artifacts load 100 at a time. CSV and JSON export all filtered records.

### Optional operator actions

Reads are the default. Keep `API_READ_ONLY=true` for a viewer installation. Enable writes only on a dedicated, authenticated deployment with TLS, required SSO, PostgreSQL history and tightly scoped provider permissions. A browser never needs a provider token. Use an existing Kubernetes Secret, outside Git, for credentials. Supply the native reader settings described below and independent write credentials. Grant the operator group only to people who may perform **every** explicitly allowed action on those projects. Administrators also have operator access. Never put tokens or sensitive inputs in policy values.

| Provider | Credential in the existing Secret | Allowed operations |
| --- | --- | --- |
| GitLab | `GITLAB_WRITE_TOKEN` | `retry` for failed or canceled jobs, `cancel`, `retryJob`, `cancelJob`, `trigger` for a new pipeline at the current ref, `play` for a schedule |
| GitHub Actions | `GITHUB_WRITE_TOKEN` | `rerun`, `retry` for failed jobs, `retryJob` including dependents, `cancel`, `dispatch` for explicitly configured workflow IDs |
| Jenkins | `JENKINS_WRITE_USER` and `JENKINS_WRITE_TOKEN` | `trigger` queues a new build, `cancel` requests a stop. No script replay. |

The read and write credentials must differ. Scope them to the provider, project and permissions required. The provider makes the final permission decision. Imported events, simulations and providers without a verified action adapter remain view-only. For other systems including Tekton, Argo, Azure DevOps and ML platforms, follow a supplied provider link. Atlas does not execute arbitrary webhook commands.

For example, use this overlay **only after** configuring required SSO and the existing Secrets. Substitute your project IDs, validated workflow inputs, Secret names and group names. Use a GitLab numeric project ID, a GitHub owner/repository, or a Jenkins job path. Use an empty `inputs` object only for a known parameterless trigger. Options are non-secret strings.

```yaml
history:
  existingSecret: atlas-postgres
secret:
  existingSecret: atlas-provider
env:
  - name: API_READ_ONLY
    value: "false"
  - name: ATLAS_OPERATOR_GROUP
    value: delivery-operators
  - name: ATLAS_ARTIFACT_GROUP
    value: artifact-readers
  - name: ATLAS_WRITE_POLICY
    value: >-
      [{"provider":"gitlab","project":"52","actions":["retry","cancel","trigger"],"inputs":{"stage":["qa"]}},
       {"provider":"github","project":"team/api","actions":["rerun","retry","dispatch"],"workflows":[7],"inputs":{"stage":["qa"]}},
       {"provider":"jenkins","project":"folder/build","actions":["trigger","cancel"],"inputs":{}}]
```

Apply the overlay last with `-f operator.yaml` alongside the platform, replica and SSO values. Helm replaces the entire `env` list, so include any other required entries. Restart the deployment after rotating Secret values. Keep a separate read-only artifact group for authorized downloads through the configured provider account. External downloads use the user's own provider session.

Review the project, ref, original run and parameters in the confirmation dialog. Atlas reserves the request ID in PostgreSQL before sending a single provider request. **Action history** shows the last 50 entries with actor, timestamp, parameter hash, HTTP outcome and a run link when confirmed by ID. Preserve the `atlas_actions` table in backups. If the outcome is unknown or a provider acknowledges a queue request without an ID, check the provider before submitting again. Atlas never infers a new run ID from timing alone.

For integrations, read `GET /api/actions?kind=run&id=RECORD_ID` with a URL-encoded Atlas ID. Submit JSON to `POST /api/actions` with the same kind and ID, a returned `op`, validated `inputs`, `confirm: true` and a unique UUID in `key`. Reuse that key for the same request. Legacy pipeline and schedule POST clients must send explicit confirmation and an `Idempotency-Key` UUID and select a synchronized record. Ownership transfers are disabled. To disable writes again set `API_READ_ONLY=true`, remove the write credentials and restart the pods.

### Ingestion and operations

* `POST /api/ingest/{provider}` requires the configured ingestion Secret in the delivery header or as a bearer credential. `POST /api/webhooks/{provider}` requires an Atlas HMAC over the Unix timestamp in seconds, a dot and the exact JSON bytes. Send `x-atlas-time` and hex `x-atlas-signature`. The tolerance is five minutes. This interface expects an Atlas envelope, not a vendor signature.
* Use a unique run ID within each project and an explicit UTC offset for every timestamp. Reuse event IDs for retries only. History retains up to `history.limit` runs (default 5,000). Delivery keys expire after 24 hours. Rejected events retain up to 100 hashes and reasons. Correct and resend the source payload. Never forward credentials or raw logs.
* `/api/health` covers process liveness. `/api/ready` requires the history store. Check `/api/providers/status` and `/metrics/prometheus`. Provider connection administration requires an authorized SSO group via `ATLAS_ADMIN_GROUP` or an operator-injected `x-atlas-admin` header matching `ATLAS_ADMIN_TOKEN`. Strip untrusted inbound admin headers at your proxy.
* For production use a dedicated namespace and a private endpoint until SSO is required. The chart grants no cluster roles. Validate custom CA trust, CPU, memory and database connection capacity for your history size.
* Before upgrading, back up the database with `pg_dump -Fc -f atlas.dump` using a protected libpq service and password file. Test `pg_restore --exit-on-error --no-owner -d atlas_restore atlas.dump` on a fresh database and compare run counts and event IDs. Keep the dump encrypted. Cluster-local memory from older versions cannot be migrated automatically. Export and replay retained provider events before cutover.
* List revisions with `helm history atlas -n atlas`. Reapply the complete profile and site values on upgrade. Roll back with `helm rollback atlas REVISION -n atlas --wait` only after checking schema compatibility. Helm does not roll back PostgreSQL. Use the verified restore target if the schema changed. Keep backups and the old database until verification passes.
* For image pull errors verify the version and pull Secret. For unavailable pods examine `kubectl -n atlas describe pod POD`, readiness, database permissions and DNS. For a blank dashboard check the selected demo mode and provider status. A denied webhook requires the correct signature and clock. Use a new snapshot after a paging conflict.

[Add a provider](docs/adapter-guide.md) · [Chart reference](deploy/helm/pipeline-atlas/README.md)

## What is different

- Decision-first model: the product explains whether a change should proceed, not only whether a job is green.
- Explainable scoring: every risk score includes the contributing signals and recommended control.
- Failure clustering: repeated failure signatures are grouped so teams can fix systemic issues rather than retry individual pipelines.
- Security-aware controls: critical and high vulnerability signals participate in promotion risk.
- Event boundary: built-in adapters and canonical webhooks feed the same normalized workspace.

Compared with a conventional GitLab CI dashboard, this product is decision-first. A
pipeline list answers “what is running?”; Delivery Observatory also answers “should
this change proceed, why is it risky, and which failure pattern should we fix once?”
It is an independent implementation with a separate domain model, API, UI, and
security-control vocabulary.

## Run locally

Requires Node.js 24 or newer.

```sh
npm ci --ignore-scripts
npm test
npm run check
npm start
```

Open <http://localhost:8080>.

## Release prerequisites

For a release, use Docker Buildx, Helm 3, kubectl, Trivy, Grype, Syft, and
Cosign. A local Kubernetes context is required for the chart smoke test.
Publishing uses Docker Hub OCI, which is the registry endpoint configured for
the Pipeline Atlas repository in Artifact Hub; authenticate with a Docker Hub
account that can write to `mohankrishna999/pipeline-atlas` and
`mohankrishna999/pipeline-atlas-helm`.

## Deployment and image release

Build and scan the production and debug images, then deploy the local chart to
an isolated namespace and run the API/UI regression checks before publishing.
Check that chart `0.0.29` selects `0.0.29` in both its default values and Artifact Hub image annotation.

```sh
docker build --pull -t pipeline-atlas:0.0.29 -f Dockerfile .
docker build --pull -t pipeline-atlas:0.0.29-debug -f Dockerfile.debug .
trivy image --scanners vuln --severity UNKNOWN,CRITICAL,HIGH,MEDIUM,LOW --exit-code 1 pipeline-atlas:0.0.29
trivy image --scanners vuln --severity UNKNOWN,CRITICAL,HIGH,MEDIUM,LOW --exit-code 1 pipeline-atlas:0.0.29-debug
grype --fail-on negligible pipeline-atlas:0.0.29
grype --fail-on negligible pipeline-atlas:0.0.29-debug
helm upgrade --install pipeline-atlas-validation ./deploy/helm/pipeline-atlas \
  -n pipeline-atlas-validation --create-namespace \
  --set image.repository=pipeline-atlas --set image.tag=0.0.29
kubectl -n pipeline-atlas-validation rollout status deploy/pipeline-atlas-validation-pipeline-atlas-helm --timeout=180s
```

Published historical tags are immutable. Follow the local signing instructions below for new releases. The [earlier public key](docs/release-cosign.pub) remains available for historical signatures.

### Provider data troubleshooting

In provider mode, the browser loads compact resource APIs instead of repeatedly
downloading the legacy bulk workspace. The main endpoints are `/api/summary`,
`/api/providers/status`, `/api/latest-pipelines`, `/api/pipelines`,
`/api/projects`, `/api/groups`, `/api/schedules`, `/api/branches`, `/api/jobs`,
and `/api/artifacts`. List endpoints accept `page` and `limit` (maximum 100).
`/api/workspace` remains available for compatibility but is not used by the UI.

GitLab latest-pipeline discovery is independent of `GITLAB_PIPELINE_HISTORY_DAYS`:
an old latest pipeline remains visible while the historical list stays bounded.
`GITLAB_BASE_URL` may include or omit `/api/v4`; both forms are normalized.
HTML login pages, redirects, invalid JSON, authentication failures, rate limits,
and upstream failures are reported as sanitized provider errors rather than as a
successful empty dataset.

The container writes JSON logs to stdout. Check synchronization and partial
provider failures with:

```sh
oc logs deploy/pipeline-atlas -n pipeline-atlas
# Look for: server_started, workspace_refresh_start,
# gitlab_projects_discovered, gitlab_partial_failure, gitlab_sync_complete
```

Provider credentials are never included in these logs. A healthy application
process and a healthy provider connection are reported separately in the UI and
`/api/providers/status`.

## Connect providers

Use a Kubernetes Secret or secure server-side environment injection for the read-only credentials. Set the source selection with `DELIVERY_PROVIDERS=gitlab,github,jenkins` or a subset. For local Node use `node --env-file=/secure/atlas/provider.env server.js`.

* GitLab takes `GITLAB_BASE_URL` and `GITLAB_TOKEN`. Restrict discovery with `GITLAB_GROUP_ID` or `GITLAB_GROUP_IDS`.
* GitHub takes `GITHUB_TOKEN`, `GITHUB_OWNER` and optional comma-separated `GITHUB_REPOS`.
* Jenkins takes `JENKINS_BASE_URL`, `JENKINS_USER` and `JENKINS_TOKEN`.

GitHub can use `GITHUB_ORG` instead of `GITHUB_OWNER`; Jenkins discovers top-level jobs when `JENKINS_JOBS` is omitted. Tokens are used server-side only and are never returned by `/api/config` or the UI. The adapters normalize each provider's pipelines, schedules/workflows, projects, branches, jobs, artifacts, and supported actions into one workspace.

### Any other CI/CD system

Because CI/CD vendors do not share one API, Pipeline Atlas also exposes a canonical
ingestion endpoint for every other system: CircleCI, Azure DevOps, Bitbucket,
Buildkite, TeamCity, Drone, Tekton, Argo Workflows, or an internal pipeline engine
can publish the same event shape.

```sh
curl -X POST http://localhost:8080/api/ingest/circleci \
  -H 'content-type: application/json' \
  --config /secure/atlas/ingest.curl \
  -d '{
    "pipeline": {
      "id": "901",
      "project": "checkout",
      "branch": "main",
      "status": "success",
      "durationSec": 180,
      "commit": "abcdef123456"
    },
    "jobs": [{"id":"test-1","name":"test","status":"success"}],
    "artifacts": []
  }'
```

The protected curl config supplies the delivery header. Set `DELIVERY_INGEST_SECRET` on the server. Events are normalized into the
same pipeline, project, branch, job, and artifact model as the built-in adapters.
Use an `Idempotency-Key` header or `eventId` field for replay-safe delivery; keys
are retained for 24 hours and duplicate deliveries are acknowledged without
creating a second record. Send a new event ID when updating a run or its
deployment outcomes. Include `pipeline.updatedAt` in timestamped updates so
older events can be discarded. Send full run fields on update. Job and artifact identities are merged.
The default store is bounded and in memory. Durable event history across replicas
requires history.existingSecret.

### Dashboard metrics and filtering

The headline cards on Overview and Pipelines summarize matching runs, including records on
later pages and subject to each provider's history and collection limits. Click
a card to see its matching records. Search, filters, and sorting apply before the
server paginates the results. Each click on **Load 100 more** adds up to 100
matching rows. **Refresh** starts a new snapshot with the current filters.
The server retains up to three recent pipeline snapshots per replica. If a
snapshot is unavailable during paging, refresh to continue from the latest data.

- **CI success rate** is successful runs divided by successful plus failed runs.
  **CI failure rate** uses failed runs over the same denominator. The cards show
  both counts and display `N/A` when there are no pass/fail outcomes. Canceled,
  skipped, neutral, unstable, in-progress, and unknown outcomes are excluded.
- **Production change failure** is production deployments requiring immediate
  remediation divided by recorded production deployments. It displays `N/A`
  until the deployment outcomes are available. The drill-down shows the
  associated pipeline runs and individual deployment evidence in **Details**.
- **Policy blocks** counts runs that trigger Atlas policy. The decision trace
  shows which rules triggered. Enforcing those decisions in CI/CD requires wiring
  the Atlas policy decision into the deployment gate.

To report deployment outcomes from a release or incident system, include this
field in the canonical `pipeline` object. Reuse each deployment ID for updates.
Set `failed` to `true` for a rollout requiring immediate remediation or to
`false` for a confirmed healthy rollout. Omit it while the outcome is pending.

```json
{
  "productionDeployments": [
    { "id": "prod-release-901", "deployedAt": "2026-12-01T16:20:00Z", "failed": true }
  ]
}
```

## Run with Docker

```sh
docker build -t pipeline-atlas:dev .
docker run --rm -p 8080:8080 pipeline-atlas:dev
```

## Container flavors

Both Dockerfiles package a non-root, shell-free Node 26.15.1 runtime with Alpine libraries, package metadata and the locked PostgreSQL client. The debug variant sets development mode. It contains no shell. Keep it out of production. SQLite is disabled at startup. Scan the precise image you plan to run and check its SBOM.

### GitLab CI

Use `GITLAB_BASE_URL` and either `GITLAB_TOKEN` (preferred) or the compatible
legacy name `GITLAB_API_TOKEN`. `GITLAB_GROUP_ID` or `GITLAB_GROUP_IDS` can
restrict discovery to specific groups; when omitted, accessible top-level groups
are discovered. Optional filters include
`GITLAB_GROUP_INCLUDE_SUBGROUPS`, `GITLAB_GROUP_ONLY_TOP_LEVEL`,
`GITLAB_GROUP_ONLY_IDS`, `GITLAB_GROUP_SKIP_IDS`, `GITLAB_PROJECT_SKIP_IDS`,
and `GITLAB_PIPELINE_HISTORY_DAYS`. The dashboard initially loads the first 100
pipelines and loads additional pages on demand, so a 301-pipeline workspace does
not block the UI on a 301-row browser payload. To protect memory in large GitLab
installations, the adapter also supports `GITLAB_MAX_PROJECTS` (default 200),
`GITLAB_MAX_PIPELINES_PER_PROJECT` (500), `GITLAB_MAX_JOBS_PER_PROJECT` (500),
`GITLAB_MAX_BRANCHES_PER_PROJECT` (500), `GITLAB_MAX_SCHEDULES_PER_PROJECT` (100),
`GITLAB_REQUEST_CONCURRENCY` (12), and `GITLAB_REQUEST_TIMEOUT_MS` (30000).
Concurrency can be lowered when GitLab rate limits are tight. Expired provider
cache refreshes run in the background while the last good workspace remains
available to users.

The old GitLab dashboard's `GITLAB_API_TOKEN` and `GITLAB_BASE_URL` can therefore
be reused without renaming the Secret keys. `private-token` is the HTTP header
Pipeline Atlas sends internally; it is not a separate Kubernetes value name.

### GitHub Actions

Set `DELIVERY_PROVIDERS=github`, `GITHUB_TOKEN`, and one of `GITHUB_OWNER` or
`GITHUB_ORG`. Use `GITHUB_REPOS=owner/repository,owner/another-repository` to
limit discovery. GitHub Enterprise can set `GITHUB_BASE_URL`.

### Jenkins

Set `DELIVERY_PROVIDERS=jenkins`, `JENKINS_BASE_URL`, `JENKINS_USER`, and
`JENKINS_TOKEN`. Optionally set `JENKINS_JOBS=folder/api,web`; when omitted,
top-level Jenkins jobs are discovered.

### Multiple providers

Put all provider variables in the same Secret and set
`DELIVERY_PROVIDERS=gitlab,github,jenkins`. Pipeline Atlas aggregates the
configured workspaces into one dashboard. Keep `API_READ_ONLY=true` unless a
write-capable token and pipeline actions are explicitly required.

### SSO and the dynamic greeting

Set `sso.enabled: true` and `sso.required: true` to protect the dashboard and
API. The chart supports both authentication methods at the same time:

- OpenShift OAuth uses the chart ServiceAccount as the OAuth client and the
  Route annotation creates the callback registration.
- Generic OIDC works with Entra ID, Okta, Keycloak, or another OIDC broker.

OpenShift profiles use both methods. Standard Kubernetes, EKS, Rancher, kind,
k3s, and Istio profiles use generic OIDC because OpenShift OAuth is not
available on those platforms. The application and session model are otherwise
identical across all Kubernetes distributions.

The login page displays both choices. The chart automatically creates a random,
retained signing Secret for `SSO_SESSION_SECRET` on the first install and reuses
it on upgrades. To manage that Secret externally, set
`sso.sessionSecret.existingSecret`. The callback is
`https://YOUR_HOST/oauth/callback` (or the same path below the configured
`basePath`). Only the OIDC client secret must be supplied when generic OIDC is
enabled. A minimal configuration is:

```yaml
sso:
  enabled: true
  required: true
  providers: [openshift, oidc]
  publicOrigin: https://pipeline-atlas.apps.example.com
  oidc:
    issuer: https://sso.example.com/realms/platform
    clientId: pipeline-atlas
secret:
  existingSecret: atlas-provider
```

After sign-in, the heading is generated from the authenticated username (or
numeric identity), for example `Good morning, 10427`; anonymous access never
gets a hard-coded personal greeting. Sessions are encrypted, HttpOnly cookies,
and the server does not store provider tokens for generic OIDC sessions.

### Artifact Hub repository metadata

The repository metadata is stored in
`docs/metadata/artifacthub-repo.yml`. It contains the separate Pipeline Atlas
Artifact Hub repository ID. For an OCI Helm repository,
`artifacthub-repo.yml` is published as a separate artifact with the special tag
`artifacthub.io`; it is not added to the `.tgz` chart package.

After authenticating to Docker Hub, publish it with ORAS:

```sh
oras push registry-1.docker.io/mohankrishna999/pipeline-atlas-helm:artifacthub.io \
  --config /dev/null:application/vnd.cncf.artifacthub.config.v1+yaml \
  docs/metadata/artifacthub-repo.yml:application/vnd.cncf.artifacthub.repository-metadata.layer.v1.yaml
```

Artifact Hub will read the metadata on its next repository processing cycle.

## Production boundary

The PostgreSQL mode stores normalized event history, delivery hashes, synchronization checkpoints and sanitized rejection metadata. Native GitLab, GitHub and Jenkins reads still use per-process caches. Use a shared feed for durable ingestion. Replicas do not provide database failover. Configure tenant boundaries, TLS, access controls and audit log retention separately. Use the OpenShift overlay for arbitrary UID admission.

## Local release signing

Use [the release public key](https://raw.githubusercontent.com/krishnamanaiducloud/pipeline-atlas/main/cosign.pub) to verify signatures from this signing identity.
The fingerprint is the uppercase SHA-256 of the DER SubjectPublicKeyInfo.
It is `58B25BCD190E2D6905DCCA4B012EAB6F4B8903FFEE044FB5266FBDC5296379D1`. A chart annotation alone cannot establish a signature.

After the product tests, scans and local installation checks, review both
OCI manifest digests against the build evidence. Use Python 3.10+, PyYAML,
OpenSSL, ORAS and Cosign 3 in a trusted local terminal. Set `COSIGN_KEY`
to the path of the encrypted private key outside Git. Use the same version
for the chart, appVersion and production image. Preserve existing tags.
The following step is mandatory for a release to succeed.

```sh
python3 scripts/sign_release.py "$VERSION" "$IMAGE_DIGEST" "$CHART_DIGEST" || exit 1
python3 scripts/sign_release.py --verify-only "$VERSION" "$IMAGE_DIGEST" "$CHART_DIGEST" || exit 1
```

Before uploading, use `--preflight` with the same arguments to check the version, key and signing inputs. Publish only unused tags. Confirm the anonymous installation after signing.

The first command prompts locally and publishes legacy Cosign signatures by
digest. Both commands check the tag bindings, public key, Helm layer and
verified signatures. Stop on any failure. Never overwrite a release to retry
signing. For older releases with independent version numbers, verify the
exact manifest references from the release record directly.

```sh
cosign verify --new-bundle-format=false --key cosign.pub "docker.io/mohankrishna999/pipeline-atlas@$IMAGE_DIGEST"
cosign verify --new-bundle-format=false --key cosign.pub "registry-1.docker.io/mohankrishna999/pipeline-atlas-helm@$CHART_DIGEST"
```
