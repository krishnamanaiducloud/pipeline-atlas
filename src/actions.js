import { hash } from "./history.js";
import { same } from "./adapters.js";
const terminal = ["failed", "success", "timed_out", "canceled"];
const active = [
  "running",
  "queued",
  "pending",
  "in_progress",
  "created",
  "waiting",
];
const allowedProviders = ["gitlab", "github", "jenkins"];
const escape = encodeURIComponent;
const numeric = (v) => /^[1-9][0-9]*$/.test(String(v));
const fail = (reason) => ({ reason, actions: [] });
export function capability(row, kind, ctx) {
  const { env, operator, db, enabled } = ctx;
  const { provider: p, projectId: id, status } = row;
  if (row.simulated || ctx.demo)
    return fail(
      "Simulated data. Use Simulate event to create a test run. No provider will be called.",
    );
  if (!allowedProviders.includes(p))
    return fail(
      "This provider has no verified write adapter. Open its source to manage runs.",
    );
  if (!row.native)
    return fail(
      "Imported record. Only directly synchronized provider records support actions.",
    );
  if (!operator)
    return fail("Viewer access. An operator or administrator is required.");
  if (!enabled)
    return fail("Write actions are disabled for this installation.");
  if (!db) return fail("Shared PostgreSQL audit storage is required.");
  const key = p.toUpperCase();
  const policy = JSON.parse(env.ATLAS_WRITE_POLICY || "[]").find(
    (x) => x.provider === p && x.project === String(id),
  );
  if (!policy || !Array.isArray(policy.actions))
    return fail("This project has no write permission.");
  const token = env[key + "_WRITE_TOKEN"];
  if (
    !token ||
    same(token, env[key + "_TOKEN"]) ||
    same(token, env[key + "_API_TOKEN"])
  )
    return fail("A separate provider write credential is required.");
  if (p === "jenkins" && !env.JENKINS_WRITE_USER)
    return fail("A Jenkins service account is required.");
  const origin =
    env[key + "_BASE_URL"] ||
    { github: "https://api.github.com", gitlab: "https://gitlab.com" }[p];
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    String(id)
      .split("/")
      .some((x) => !x || x === "." || x === "..")
  )
    return fail("A trusted HTTPS connection is required.");
  const options = [];
  const add = (op, label, effect, fields) => {
    if (!policy.actions.includes(op)) return;
    if (
      fields &&
      (!Object.hasOwn(policy, "inputs") ||
        !policy.inputs ||
        Array.isArray(policy.inputs) ||
        typeof policy.inputs !== "object" ||
        !Object.entries(policy.inputs).every(
          ([k, v]) =>
            /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k) &&
            !/(token|pass|secret|credential|private|key)/i.test(k) &&
            Array.isArray(v) &&
            v.length &&
            v.every((x) => typeof x === "string" && x.length <= 128),
        ))
    )
      return;
    options.push({ op, label, effect, inputs: fields ? policy.inputs : {} });
  };
  const failed = ["failed", "timed_out", "canceled"].includes(status);
  if (kind === "run" && numeric(row.pipelineId)) {
    if (active.includes(status))
      add("cancel", "Cancel run", "Requests cancellation of this run.");
    if (p === "github" && terminal.includes(status))
      add(
        "rerun",
        "Rerun workflow",
        "Creates a new attempt on this workflow run.",
      );
    if (p !== "jenkins" && failed)
      add(
        "retry",
        p === "gitlab" ? "Retry failed or canceled jobs" : "Retry failed jobs",
        "Retries eligible jobs on this run.",
      );
    if (p === "gitlab" && row.branch && terminal.includes(status))
      add(
        "trigger",
        "Run branch again",
        "Creates a new pipeline at the current tip of the ref, which can differ from this commit.",
        true,
      );
    if (p === "jenkins" && terminal.includes(status))
      add(
        "trigger",
        "Build again",
        "Queues a new build using the configured job and current source.",
        true,
      );
  }
  if (kind === "job" && numeric(row.jobId)) {
    if (p === "gitlab" && active.includes(status))
      add("cancelJob", "Cancel job", "Stops this job.");
    if (["gitlab", "github"].includes(p) && terminal.includes(status))
      add(
        "retryJob",
        "Rerun job",
        p === "github"
          ? "Reruns this job and dependent jobs."
          : "Creates another job on this pipeline.",
      );
  }
  if (kind === "schedule" && row.active !== false) {
    if (p === "gitlab" && numeric(row.scheduleId))
      add(
        "play",
        "Run schedule",
        "Runs once with the schedule's configured variables.",
      );
    if (
      p === "github" &&
      row.ref &&
      numeric(row.scheduleId) &&
      policy.workflows?.some((v) => String(v) === String(row.scheduleId))
    )
      add(
        "dispatch",
        "Dispatch workflow",
        "Requests a new workflow run on the selected ref.",
        true,
      );
    if (p === "jenkins")
      add(
        "trigger",
        "Build now",
        "Queues a new build with the configured inputs.",
        true,
      );
  }
  return options.length
    ? { actions: options }
    : fail(
        "No permitted action for this record and status. Check the project allowlist, workflow and input schema.",
      );
}
export function requestFor(row, op, inputs, env) {
  const p = row.provider,
    key = p.toUpperCase(),
    token = env[key + "_WRITE_TOKEN"];
  const project = String(row.projectId).split("/").map(escape);
  const base = (
    env[key + "_BASE_URL"] ||
    { github: "https://api.github.com", gitlab: "https://gitlab.com" }[p]
  ).replace(/\/+$/, "");
  let url, body;
  const headers = {
    accept: "application/json",
    "content-type": "application/json",
  };
  if (p === "gitlab") {
    headers["private-token"] = token;
    const root =
      base.replace(/\/api\/v4$/, "") +
      "/api/v4/projects/" +
      escape(row.projectId);
    if (op === "trigger") {
      url = root + "/pipeline";
      body = JSON.stringify({
        ref: row.branch,
        variables: Object.entries(inputs).map(([key, value]) => ({
          key,
          value,
        })),
      });
    } else if (op === "play")
      url = root + "/pipeline_schedules/" + row.scheduleId + "/play";
    else if (op.endsWith("Job"))
      url = root + "/jobs/" + row.jobId + "/" + op.slice(0, -3);
    else url = root + "/pipelines/" + row.pipelineId + "/" + op;
  } else if (p === "github") {
    headers.authorization = "Bearer " + token;
    headers["X-GitHub-Api-Version"] = "2026-03-10";
    const root = base + "/repos/" + project.join("/") + "/actions/";
    if (op === "dispatch") {
      url = root + "workflows/" + row.scheduleId + "/dispatches";
      body = JSON.stringify({ ref: row.ref, inputs });
    } else if (op === "retryJob") url = root + "jobs/" + row.jobId + "/rerun";
    else
      url =
        root +
        "runs/" +
        row.pipelineId +
        "/" +
        (op === "retry" ? "rerun-failed-jobs" : op);
  } else {
    headers.authorization =
      "Basic " +
      Buffer.from(env.JENKINS_WRITE_USER + ":" + token).toString("base64");
    const root = base + "/job/" + project.join("/job/") + "/";
    url =
      root +
      (op === "cancel"
        ? row.pipelineId + "/stop"
        : Object.keys(inputs).length
          ? "buildWithParameters"
          : "build");
    if (op !== "cancel") {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(inputs).toString();
    }
  }
  return [
    url,
    {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(12000),
    },
  ];
}
export function locate(workspace, kind, id) {
  const records =
    kind === "run"
      ? workspace.dashboard.pipelines
      : kind === "schedule"
        ? workspace.schedules
        : kind === "job"
          ? workspace.jobs
          : [];
  const hits = records.filter((r) => r.id === id);
  return hits.length === 1 ? hits[0] : null;
}
export async function execute(ctx, row, body, transport = fetch) {
  const { kind, op, inputs = {}, key } = body;
  const rule = capability(row, kind, ctx).actions.find((r) => r.op === op);
  if (!rule)
    return [
      403,
      { error: "Permission or status changed. Refresh the record." },
    ];
  if (
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(key) ||
    !inputs ||
    typeof inputs !== "object" ||
    Array.isArray(inputs) ||
    Object.keys(inputs).length !== Object.keys(rule.inputs).length ||
    !Object.entries(rule.inputs).every(
      ([k, choices]) => Object.hasOwn(inputs, k) && choices.includes(inputs[k]),
    )
  )
    return [
      400,
      { error: "Confirm the displayed parameter choices and request ID." },
    ];
  const audit = {
    actor: ctx.actor,
    at: new Date().toISOString(),
    provider: row.provider,
    project: row.projectId,
    original: row.pipelineId ?? row.scheduleId,
    record: row.id,
    kind,
    op,
    inputHash: hash(inputs),
  };
  const fingerprint = hash({ ...audit, at: null });
  const q = (sql, args) => ctx.db.query(sql, args);
  const result = await q(
    "INSERT INTO atlas_actions (id, fingerprint, data) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id",
    [key, fingerprint, audit],
  );
  if (!result.rowCount) {
    const prior = (await q("SELECT * FROM atlas_actions WHERE id=$1", [key]))
      .rows[0];
    if (prior?.fingerprint !== fingerprint)
      return [409, { error: "Request ID conflict. Review the audit log." }];
    return prior.result
      ? [prior.code, { ...prior.result, replayed: true }]
      : [
          409,
          {
            error: "Already submitted. Check provider status before retrying.",
          },
        ];
  }
  let status = 502,
    output = {
      error: "Provider outcome unknown. Check the provider before retrying.",
    };
  try {
    const response = await transport(...requestFor(row, op, inputs, ctx.env));
    audit.http = response.status;
    if (
      response.ok &&
      !response.headers.get("content-type")?.includes("text/html")
    ) {
      const data = await response.json().catch(() => ({}));
      if (row.provider === "gitlab" && op !== "play" && !numeric(data?.id))
        throw Error("Unexpected GitLab response");
      if (
        row.provider === "github" &&
        op === "dispatch" &&
        response.status !== 204 &&
        !numeric(data?.workflow_run_id)
      )
        throw Error("Unexpected dispatch response");
      if (
        row.provider === "jenkins" &&
        op === "trigger" &&
        response.status !== 201
      )
        throw Error("No queue acknowledgement");
      const id =
        data?.workflow_run_id ??
        data?.pipeline?.id ??
        (row.provider === "gitlab" && op !== "retryJob" && op !== "cancelJob"
          ? data?.id
          : undefined);
      audit.runId = numeric(id)
        ? String(id)
        : ["trigger", "play", "dispatch"].includes(op)
          ? null
          : String(row.pipelineId);
      if (op === "retryJob" && row.provider === "gitlab" && numeric(data?.id))
        audit.jobId = String(data.id);
      status = 202;
      output = { accepted: true, runId: audit.runId, jobId: audit.jobId };
    } else {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) status = 403;
      if ([401, 403].includes(response.status))
        output.error =
          "Provider denied access. Check the write account and project permissions.";
      else if (response.status === 429)
        output.error = "Provider rate limit. Wait before retrying.";
      else if (response.status < 500)
        output.error =
          "Provider did not accept the action. Review its status, inputs and permissions before retrying.";
      output.http = response.status;
    }
  } catch {
    audit.outcome = "unknown";
  }
  await q("UPDATE atlas_actions SET data=$2, result=$3, code=$4 WHERE id=$1", [
    key,
    audit,
    output,
    status,
  ]);
  return [status, output];
}
