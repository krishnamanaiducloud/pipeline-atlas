import { buildDashboard, normalizePipelineStatus } from "./domain.js";

const asArray = (value) => (Array.isArray(value) ? value : []);
const safeProvider = (value) =>
  String(value ?? "generic")
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .slice(0, 64) || "generic";
const link = (value) => {
  try {
    const u = new URL(value);
    if (u.protocol === "https:" && !u.username && !u.password)
      return u.origin + u.pathname;
  } catch {}
};
const utc = (value) => (value ? new Date(value).toISOString() : undefined);
const text = (value) =>
  typeof value === "string" ? value.slice(0, 256) : undefined;
const pick = (obj, fields) =>
  Object.fromEntries(
    fields
      .split(" ")
      .filter((k) => ["string", "number", "boolean"].includes(typeof obj?.[k]))
      .map((k) => [k, text(obj[k]) ?? obj[k]]),
  );
const shortSha = (value) => String(value ?? "").slice(0, 7);

export function normalizeCanonicalEvent(providerName, payload = {}) {
  const provider = safeProvider(providerName);
  const source = payload.pipeline ?? payload;
  const pipelineId = String(
    source.id ?? source.pipelineId ?? source.runId ?? `${Date.now()}`,
  );
  const projectId = String(
    source.projectId ??
      source.repositoryId ??
      source.project ??
      source.repository ??
      "unknown-project",
  );
  const projectName = String(
    source.projectName ??
      source.repositoryName ??
      source.project ??
      source.repository ??
      projectId,
  );
  const normalized = normalizePipelineStatus(
    source.conclusion ?? source.status,
  );
  const status = [
    "success",
    "failed",
    "canceled",
    "timed_out",
    "running",
    "queued",
    "pending",
    "skipped",
    "manual",
    "in_progress",
    "unstable",
    "neutral",
    "created",
    "preparing",
    "waiting",
    "scheduled",
    "waiting_for_resource",
    "requested",
  ].includes(normalized)
    ? normalized
    : "unknown";
  const pipeline = {
    id: [
      provider,
      projectId,
      pipelineId,
      source.account != null ? "account:" + source.account : "",
      source.attempt != null ? "attempt:" + source.attempt : "",
    ]
      .filter((v) => v != null && v !== "")
      .map((v) => encodeURIComponent(v).replaceAll("-", "%2D"))
      .join("-"),
    schemaVersion: 1,
    ...pick(
      source,
      "account attempt trigger actor tag pullRequest environment deploymentTarget approval coverage quality scanStatus artifactsMissing scheduleStale correlationId queueWaitSec",
    ),
    sha: text(source.sha ?? source.commit),
    createdAt: utc(source.createdAt),
    queuedAt: utc(source.queuedAt),
    finishedAt: utc(source.finishedAt),
    ml: pick(
      source.ml,
      "dataset datasetVersion featureView materialization trainingRun model modelVersion experiment registryStage drift",
    ),
    metrics: pick(source.ml?.metrics, "accuracy precision recall loss f1"),
    parameters: pick(source.ml?.parameters, "epochs learningRate batchSize"),
    endpoint: link(source.ml?.endpoint),
    provider,
    providerLabel: payload.providerLabel ?? provider,
    projectId,
    pipelineId,
    project: projectName,
    group: source.group ?? source.namespace ?? provider,
    topics: asArray(source.topics),
    branch: source.branch ?? source.ref ?? "",
    source: source.source ?? source.trigger,
    status,
    durationSec: Number(source.durationSec ?? source.duration ?? 0),
    leadTimeSec: Number(source.leadTimeSec ?? source.lead_time_sec ?? 0),
    recoveryTimeSec: Number(
      source.recoveryTimeSec ?? source.recovery_time_sec ?? 0,
    ),
    startedAt:
      utc(
        source.startedAt ??
          source.started_at ??
          source.createdAt ??
          source.updatedAt ??
          source.updated_at,
      ) ?? new Date().toISOString(),
    updatedAt: utc(source.updatedAt ?? source.updated_at ?? source.finishedAt),
    changedFiles: Number(source.changedFiles ?? 0),
    failedTests: Number(source.failedTests ?? 0),
    flakyTests: Number(source.flakyTests ?? 0),
    vulnerabilities: {
      critical: Number(source.vulnerabilities?.critical ?? 0),
      high: Number(source.vulnerabilities?.high ?? 0),
    },
    securityEvidence: link(
      source.securityEvidence ?? source.sbom ?? source.vulnerabilityReportUrl,
    ),
    deploys: Number(source.deploys ?? 0),
    productionDeployments: asArray(source.productionDeployments).map(
      ({ id, deployedAt, failed }) => ({ id, deployedAt, failed }),
    ),
    owner: source.owner ?? provider,
    commit: shortSha(source.commit ?? source.sha),
    failureSignature: source.failureSignature ?? null,
    webUrl: link(source.webUrl ?? source.url), actorUrl:link(source.actorUrl), commitUrl:link(source.commitUrl),
    workflow: source.workflow ?? source.name,
  };
  const project = {
    id: `${provider}-${projectId}`,
    provider,
    providerLabel: payload.providerLabel ?? provider,
    providerProjectId: projectId,
    name: projectName,
    path: source.projectPath ?? projectName,
    namespace: source.namespace ?? provider,
    group: source.group ?? source.namespace ?? provider,
    topics: source.topics ?? [],
    defaultBranch: source.defaultBranch,
    visibility: source.visibility ?? "unknown",
    owner: source.owner ?? provider,
    lastActivityAt: pipeline.startedAt,
    webUrl: link(source.projectUrl),
  };
  const jobs = asArray(payload.jobs).map((job, index) => ({
    id: `${pipeline.id}-job-${job.id ?? index}`,
    provider,
    providerLabel: payload.providerLabel ?? provider,
    jobId: job.id ?? index,
    pipelineId,
    projectId,
    project: projectName,
    name: job.name ?? `job-${index + 1}`,
    branch:pipeline.branch,actor:pipeline.actor,group:pipeline.group,
    stage: job.stage ?? "pipeline",
    status: normalizePipelineStatus(job.status),
    durationSec: Number(job.durationSec ?? job.duration ?? 0),
    runner: job.runner ?? "external runner",
    artifacts: asArray(job.artifacts).length,
    startedAt: job.startedAt ?? pipeline.startedAt,
    webUrl: link(job.webUrl), logUrl:link(job.logUrl),
    runKey: pipeline.id,
    dependencies: asArray(job.dependencies).map(text),
    ...pick(job, "attempt failureReason matrix"),
    steps: asArray(job.steps).map((s) => pick(s, "id name status durationSec")),
  }));
  pipeline.failedJobs = jobs
    .filter((job) => normalizePipelineStatus(job.status) === "failed")
    .map(({ name, status }) => ({ name, status }));
  const artifacts = asArray(payload.artifacts).map((artifact, index) => ({
    id: `${pipeline.id}-artifact-${artifact.id ?? index}`,
    provider,
    providerLabel: payload.providerLabel ?? provider,
    artifactId: artifact.id ?? index,
    projectId,
    project: projectName,
    job: artifact.job ?? "pipeline",
    jobId: artifact.jobId,
    filename: artifact.filename ?? artifact.name ?? `artifact-${index + 1}`,
    sizeBytes: Number(artifact.sizeBytes ?? artifact.size ?? 0),
    expireAt: artifact.expireAt ?? artifact.expiresAt,
    downloadUrl: /[?#]/.test(artifact.downloadUrl) ? undefined : link(artifact.downloadUrl),
    createdAt:utc(artifact.createdAt),branch:pipeline.branch,actor:pipeline.actor,group:pipeline.group,
    pipelineId,
    runKey: pipeline.id,
    ...pick(artifact, "digest kind signed registry repository tag retention model dataset feature expired signatureStatus"),
    provenance: link(artifact.provenance),
    sbom: link(artifact.sbom),
  }));
  const branches = source.branch
    ? [
        {
          id: `${provider}-${projectId}-branch-${source.branch}`,
          provider,
          providerLabel: payload.providerLabel ?? provider,
          projectId,
          project: projectName,
          name: source.branch,
          commit: shortSha(source.commit ?? source.sha), sha:text(source.sha??source.commit),commitUrl:link(source.commitUrl),
          pipelineStatus: status,
          updatedAt: pipeline.startedAt,
          webUrl: link(source.branchUrl),
        },
      ]
    : [];
  return {
    dashboard: buildDashboard([pipeline]),
    projects: [project],
    schedules: asArray(payload.schedules).map((s, i) => ({
      ...pick(s, "description ref cron timezone active lastPipelineStatus"),
      lastRunAt: utc(s.lastRunAt), scheduleId:s.id, webUrl:link(s.webUrl),lastPipelineId:s.lastPipelineId,
      nextRunAt: utc(s.nextRunAt),
      provider,
      projectId,
      project: projectName,
      id: JSON.stringify([provider, projectId, s.id ?? i]),
    })),
    branches,
    jobs,
    artifacts,
  };
}

export function validateCanonicalEvent(payload) {
  const source = payload?.pipeline ?? payload;
  if (!source || (!source.id && !source.pipelineId && !source.runId))
    return "pipeline id is required";
  if (
    !source.project &&
    !source.projectId &&
    !source.repository &&
    !source.repositoryId
  )
    return "project or repository is required";
  if (payload.schemaVersion !== undefined && payload.schemaVersion !== 1)
    return "unsupported schema version";
  for (const key of [
    "startedAt",
    "started_at",
    "createdAt",
    "updatedAt",
    "updated_at",
    "finishedAt",
    "queuedAt",
  ]) {
    if (
      source[key] != null &&
      (!/(Z|[+-]\d\d:\d\d)$/.test(source[key]) ||
        !Number.isFinite(Date.parse(source[key])))
    )
      return "timestamps require a UTC offset";
  }
  for (const key of ["jobs", "artifacts", "schedules"]) {
    const rows = payload[key] ?? [];
    if (
      !Array.isArray(rows) ||
      rows.some((v) => !v || typeof v !== "object" || Array.isArray(v)) ||
      new Set(rows.map((v, i) => String(v.id ?? i))).size !== rows.length
    )
      return "invalid or duplicate child record";
  }
  if (
    source.topics &&
    (!Array.isArray(source.topics) ||
      source.topics.some((t) => typeof t !== "string"))
  )
    return "invalid topics";
  for (const key of [
    "id",
    "pipelineId",
    "project",
    "projectId",
    "status",
    "branch",
    "repository",
    "repositoryId",
    "runId",
    "providerLabel",
    "name",
    "group",
    "failureSignature",
    "account",
    "attempt",
  ]) {
    if (
      source[key] != null &&
      (!["string", "number"].includes(typeof source[key]) ||
        String(source[key]).length > 256)
    )
      return "invalid pipeline field";
  }
  const fields = [
    "account",
    "attempt",
    "actor",
    "id",
    "name",
    "label",
    "job",
    "jobId",
    "projectName",
    "projectPath",
    "repositoryName",
    "namespace",
    "group",
    "trigger",
    "source",
    "owner",
    "workflow",
    "providerLabel",
    "failureSignature",
    "ref",
    "commit",
    "sha",
    "status",
    "conclusion",
    "runner",
    "stage",
    "filename",
    "description",
    "timezone",
    "cron",
    "active",
    "lastPipelineStatus",
    "defaultBranch",
    "visibility",
    "startedAt",
    "expireAt",
    "expiresAt",
    "durationSec",
    "duration",
    "sizeBytes",
    "size",
  ];
  for (const item of [
    source,
    payload,
    ...(payload.jobs ?? []),
    ...(payload.artifacts ?? []),
    ...(payload.schedules ?? []),
  ]) {
    if (
      fields.some(
        (k) =>
          item[k] != null &&
          !["string", "number", "boolean"].includes(typeof item[k]),
      )
    )
      return "non-scalar field";
  }
  for (const k of [
    "durationSec",
    "duration",
    "queueWaitSec",
    "leadTimeSec",
    "failedTests",
    "flakyTests",
    "changedFiles",
    "deploys",
  ])
    if (
      source[k] != null &&
      (!Number.isFinite(Number(source[k])) || Number(source[k]) < 0)
    )
      return "invalid measurement";
  const deployments = source.productionDeployments;
  if (
    deployments !== undefined &&
    (!Array.isArray(deployments) ||
      deployments.some(
        (deployment) =>
          typeof deployment?.id !== "string" ||
          !deployment.id.trim() ||
          typeof deployment.deployedAt !== "string" ||
          !Number.isFinite(Date.parse(deployment.deployedAt)) ||
          (deployment.failed !== undefined &&
            typeof deployment.failed !== "boolean"),
      ))
  )
    return "productionDeployments must contain an id, deployedAt timestamp, and optional boolean failed outcome";
  if (
    deployments &&
    new Set(deployments.map(({ id }) => id)).size !== deployments.length
  )
    return "production deployment ids must be unique within a pipeline";
  return null;
}
