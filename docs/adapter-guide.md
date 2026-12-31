# Add a pipeline provider in one adapter

Use a provider-specific decoder when the sender cannot emit the canonical JSON shape. The smallest working example is `src/adapters/build-feed.js`. Its conformance test is in `test/adapter-contract.test.js`. These are the only implementation and test files needed for that example. No UI, HTTP router or database switch is required. Restart the service after packaging a new module. Plugins run with server privileges. Review code before packaging and never load modules from request paths.

## Contract

Export a default object with a stable lower-case `id` and a pure `decode(raw)` function. The loader in `src/adapters.js` discovers modules at startup. It supplies Atlas webhook verification, HTTPS bearer authentication, discovery, health, polling, backfill and canonical normalization. Declare supported operations with `capabilities`. A plugin can replace relevant functions under `methods`. The common feed interface is read-only. The existing native GitLab, GitHub and Jenkins clients retain separate integration configuration.

```js
export default {
  id: "build-feed",
  decode({build, tasks, outputs}) {
    const states = {ok: "success", error: "failed", busy: "running", waiting: "queued"}
    return {
      pipeline: {id: build?.number, project: build?.repo, status: states[build?.result] ?? "unknown", updatedAt: build?.time},
      jobs: tasks, artifacts: outputs
    }
  }
}
```

Synthetic fixture for the example decoder

```json
{"build":{"number":42,"repo":"sample","result":"ok","time":"2026-12-31T12:00:00Z"},"tasks":[{"id":"check","name":"verify","status":"success"}],"outputs":[{"id":"report","filename":"results.xml"}]}
```

Post this object to `/api/ingest/build-feed` with the configured delivery header. Use TLS. For a signed Atlas webhook send the same bytes to `/api/webhooks/build-feed` with `x-atlas-time` in Unix seconds and `x-atlas-signature` equal to hex HMAC-SHA256 of the timestamp, a literal dot and those bytes. Signatures are specific to the Atlas delivery contract. Native vendor webhooks need a trusted translator or their own verifier.

## Feed and access setup

Supply a Secret containing a key named `ATLAS_FEED_SAMPLE` through `secret.existingSecret`. Limit its access to the chosen read-only feed. Bind the address and allowed reference in the deployment values. Configure a trusted identity provider and required SSO before assigning a privileged group.

```yaml
secret:
  existingSecret: atlas-provider
env:
  - name: ATLAS_ADMIN_GROUP
    value: atlas-operators
  - name: ATLAS_BINDINGS
    value: '{"sample-reader":{"url":"https://feed.example.org/events","secretRef":"ATLAS_FEED_SAMPLE"}}'
```

In **Providers**, enter `build-feed`, choose `sample-reader`, set a polling interval between 30 and 86400 seconds and save. Test access, then backfill. For rotation provision a second reference and Secret key, restart pods, edit the connection, test it, then retire the old key. Changing reference restarts the cursor. Never place the key value in the address. Operators must restrict outbound network access to trusted destinations.

The endpoint returns a JSON object with `items` (zero to 100 events), `next` (opaque cursor) and `more` (boolean). Atlas sends the cursor as a query parameter on the next request. Return the latest checkpoint even on the last page. Ten pages per cycle, a one-megabyte response limit, five-second request timeout and up to three attempts on 429 or 5xx bound the work. Atlas retains a cursor after a completed batch. Retried batches use deterministic event hashes. Use PostgreSQL to serialize scheduled work across replicas. Correct rejected data at the source before replaying a page. The rejection view stores hashes and reasons only.

## Schema and verification

Version 1 accepts an envelope with `schemaVersion: 1` or the legacy unversioned shape. Include `pipeline.id`, a project identifier, status and an ISO timestamp with timezone. Use stable account and attempt values. Supply complete run fields on each update, unique job and artifact IDs and explicit timestamps to order updates. Use `jobs`, `artifacts`, `schedules`, and `pipeline.ml` for child data. Unknown schema versions fail closed. An omitted timestamp cannot establish order and should be fixed at source. Do not send raw logs, access links containing tokens or arbitrary secret metadata. Event hashes are diagnostic identifiers. Hashes cannot reconstruct lost payloads.

Run `npm ci --ignore-scripts`, `npm run check` and `npm test`. Add cases for supported states, unknown fields, no identity, invalid timestamps, duplicates, older updates, retries, failed credentials, pagination, rate limits and malformed responses. Verify jobs, artifacts, transformed runs and filtered exports in the browser. Record real-account, mock and planned capabilities separately. Never enable provider writes during testing.
