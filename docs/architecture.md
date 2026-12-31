# Pipeline Atlas architecture

## Intent

Pipeline Atlas is an independent, provider-neutral delivery workspace. It combines practical CI visibility with delivery-risk explanations and promotion controls.

## First vertical slice

```text
GitLab CI / GitHub Actions / Jenkins adapters + canonical webhook ingestion
          |
          v
  normalized delivery events
          |
          v
  decision engine -----> failure cluster index
          |
          v
  explainable dashboard + policy controls
```

Demo mode uses an in-memory event source. Provider mode reads every configured source and normalizes projects, pipelines, schedules or workflows, branches, jobs, artifacts, and supported actions into one workspace. The HTTP boundary includes `/api/workspace`, `/api/dashboard`, `/api/projects`, `/api/schedules`, `/api/branches`, `/api/jobs`, `/api/artifacts`, and provider-aware action endpoints.

Any CI/CD vendor can use `POST /api/ingest/:provider` or
`POST /api/webhooks/:provider` with the canonical pipeline event shape. This is the
escape hatch for systems without a built-in adapter and preserves the same UI and
risk model. `Idempotency-Key` or `eventId` provides 24-hour replay protection. Single instances can use a bounded in-memory buffer. Multi-replica installations require external PostgreSQL. The five tables are atlas_meta (schema and read revision), atlas_runs (latest normalized run per identity), atlas_events (delivery keys), atlas_sync (feed configuration and checkpoints) and atlas_rejections (hashes and reasons). Transaction locks serialize ingestion, while a per-feed advisory lock protects the scheduled cursor. The application checks the revision before serving new snapshots. Native provider caches and the last three paged snapshots remain process-local. Clients must refresh when a selected snapshot expires.

Version 1 initializes a new schema under an advisory lock and accepts legacy unversioned event envelopes. A newer database version fails closed. No automatic conversion of the older volatile buffer is possible. See [the adapter contract](adapter-guide.md).

## Decision model

Risk is a bounded score from 0 to 100. It combines pipeline state, failing tests, flaky-test signals, vulnerability severity, duration, and change-surface size. Every score carries reasons and a recommendation. This makes the system auditable and gives future policy engines a stable contract.

## Enterprise deployment boundary

- Operate a highly available PostgreSQL service for shared history. Plan backups and restores separately.
- Configure required SSO, tenant isolation, administrator group membership and external audit log retention.

## Independence record

The repository is authored from a new product specification, with a new domain vocabulary, decision model, UI, API boundary, and test suite. Existing dashboards may inform user research, but their implementation is not used as a source dependency.
