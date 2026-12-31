# Pipeline Atlas Helm chart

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

## SSO configuration across Kubernetes platforms

Set `sso.enabled: true` and `sso.required: true`. Keep both providers on
OpenShift to show both buttons; on standard Kubernetes, EKS, Rancher, kind,
k3s, and Istio use only `oidc` because OpenShift OAuth is not present:

```yaml
sso:
  enabled: true
  required: true
  providers: [oidc]
  publicOrigin: https://pipeline-atlas.apps.example.com
  oidc:
    issuer: https://sso.example.com/realms/platform
    clientId: pipeline-atlas
secret:
  existingSecret: atlas-provider
```

Include the SSO_OIDC_CLIENT_SECRET key in atlas-provider for confidential clients. OIDC and OpenShift OAuth both use `/oauth/callback`. On OpenShift, the chart
registers the OAuth callback against the generated ServiceAccount and mounts
the projected service-account token only when OpenShift OAuth is enabled. The
dashboard greeting is generated from the signed-in username, including numeric
identities, and sessions use encrypted HttpOnly cookies. The chart generates and
retains the signing Secret automatically; set `sso.sessionSecret.existingSecret`
when the Secret is managed outside Helm.

## Provider configuration

GitLab uses `GITLAB_BASE_URL` and `GITLAB_TOKEN` or the compatible
`GITLAB_API_TOKEN`. GitHub Actions uses `DELIVERY_PROVIDERS=github`,
`GITHUB_TOKEN`, and `GITHUB_OWNER` or `GITHUB_ORG`. Jenkins uses
`JENKINS_BASE_URL`, `JENKINS_USER`, and `JENKINS_TOKEN`.

Other systems can send normalized events to `/api/ingest/<provider>` using
`DELIVERY_INGEST_SECRET` and an idempotency key.

## Signature verification

For releases signed with the [Cosign release key](https://raw.githubusercontent.com/krishnamanaiducloud/pipeline-atlas/main/cosign.pub), check the SHA-256 fingerprint of the DER public key against `artifacthub.io/signKey` and a trusted copy. Verify the immutable chart manifest digest using `cosign verify --key cosign.pub --new-bundle-format=false registry-1.docker.io/mohankrishna999/pipeline-atlas-helm@sha256:<digest>`. The Signed badge depends on registry evidence for each version.
