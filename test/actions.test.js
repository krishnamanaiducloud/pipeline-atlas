import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { capability, execute, requestFor, locate } from "../src/actions.js";
import { normalizeCanonicalEvent } from "../src/ingest.js";
import { mergeWorkspaces } from "../src/providers.js";
function setup(provider = "gitlab") {
  const env = {};
  const projectId = provider === "gitlab" ? "52" : "team/api";
  const prefix = provider.toUpperCase();
  env[prefix + "_TOKEN"] = randomUUID();
  env[prefix + "_WRITE_TOKEN"] = randomUUID();
  env.JENKINS_BASE_URL = "https://ci.example";
  env.JENKINS_WRITE_USER = "tester";
  env.ATLAS_WRITE_POLICY = JSON.stringify([
    {
      provider,
      project: projectId,
      inputs: { stage: ["qa"] },
      actions: [
        "trigger",
        "cancel",
        "retry",
        "cancelJob",
        "retryJob",
        "dispatch",
        "rerun",
        "play",
      ],
      workflows: ["10"],
    },
  ]);
  return [
    {
      provider,
      id: "fixture",
      projectId,
      pipelineId: 17,
      jobId: 44,
      status: "failed",
      branch: "test",
      ref: "main",
      native: true,
      scheduleId: 10,
    },
    { db: {}, operator: true, env, enabled: true, actor: "tester" },
  ];
}
test("only trusted, directly synchronized records with distinct credentials can be mutated", () => {
  const [r, c] = setup();
  for (const options of [
    { operator: false },
    { enabled: false },
    { demo: true },
    { db: null },
  ])
    assert.deepEqual(capability(r, "run", { ...c, ...options }).actions, []);
  for (const change of [
    { simulated: true },
    { native: false },
    { provider: "tekton" },
    { projectId: "42" },
  ])
    assert.equal(capability({ ...r, ...change }, "run", c).actions.length, 0);
  assert.equal(locate({ jobs: [r, r] }, "job", r.id), null);
  c.env.GITLAB_WRITE_TOKEN = c.env.GITLAB_TOKEN;
  assert.equal(capability(r, "run", c).actions.length, 0);
});
test("GitLab pipeline, job and schedule capabilities bind server-side IDs", () => {
  const [r, c] = setup();
  for (const [kind, status, op, path] of [
    ["run", "failed", "retry", "pipelines/17/retry"],
    ["job", "failed", "retryJob", "jobs/44/retry"],
    ["job", "running", "cancelJob", "jobs/44/cancel"],
    ["run", "running", "cancel", "pipelines/17/cancel"],
    ["schedule", "success", "play", "pipeline_schedules/10/play"],
    ["run", "success", "trigger", "pipeline"],
  ]) {
    assert.ok(
      capability({ ...r, status }, kind, c).actions.some((a) => a.op === op),
    );
    const [url, req] = requestFor(r, op, { stage: "qa" }, c.env);
    assert.equal(url, "https://gitlab.com/api/v4/projects/52/" + path);
    assert.equal(req.headers["private-token"], c.env.GITLAB_WRITE_TOKEN);
    assert.equal(req.redirect, "manual");
    if (op === "trigger")
      assert.deepEqual(JSON.parse(req.body), {
        ref: "test",
        variables: [{ key: "stage", value: "qa" }],
      });
  }
});
test("GitHub dispatch is restricted to configured workflows and has typed choices", () => {
  const [r, c] = setup("github");
  assert.equal(
    capability({ ...r, scheduleId: 99 }, "schedule", c).actions.length,
    0,
  );
  assert.deepEqual(capability(r, "schedule", c).actions[0].inputs, {
    stage: ["qa"],
  });
  assert.equal(
    requestFor(r, "retryJob", {}, c.env)[0],
    "https://api.github.com/repos/team/api/actions/jobs/44/rerun",
  );
  assert.equal(
    requestFor(r, "retry", {}, c.env)[0],
    "https://api.github.com/repos/team/api/actions/runs/17/rerun-failed-jobs",
  );
});
test("Jenkins builds and stops use separate write identity and never replay scripts", () => {
  const [r, c] = setup("jenkins");
  assert.deepEqual(
    capability(r, "run", c).actions.map((a) => a.op),
    ["trigger"],
  );
  const [url, req] = requestFor(r, "trigger", { stage: "qa" }, c.env);
  assert.equal(url, "https://ci.example/job/team/job/api/buildWithParameters");
  assert.equal(req.body, "stage=qa");
  assert.equal(
    requestFor(r, "cancel", {}, c.env)[0],
    "https://ci.example/job/team/job/api/17/stop",
  );
});
test("invalid parameters and unknown targets fail before any provider call", async () => {
  const [r, c] = setup();
  for (const inputs of [{ stage: "prod" }, { stage: "qa", other: 1 }, null])
    assert.equal(
      (
        await execute(c, r, {
          kind: "run",
          op: "trigger",
          inputs,
          key: randomUUID(),
        })
      )[0],
      400,
    );
  assert.equal((await execute(c, r, { kind: "run", op: "cancel" }))[0], 403);
});
test("same-name projects remain distinct and artifact links drop signed query strings", () => {
  const ws = ["one", "two"].map((id, i) =>
    normalizeCanonicalEvent("gitlab", {
      pipeline: {
        projectId: id,
        id: 17,
        project: "test",
        branch: "main",
        status: i ? "success" : "failed",
      },
      artifacts: [
        {
          filename: "x.zip",
          downloadUrl: "https://test.example/archive?signature=example",
        },
      ],
    }),
  );
  const out = mergeWorkspaces(ws, []);
  assert.equal(out.projects.length, 2);
  assert.deepEqual(out.projects.map((r) => r.health).sort(), [
    "failed",
    "success",
  ]);
  assert.deepEqual(out.branches.map((r) => r.failureStreak).sort(), [0, 1]);
  assert.ok(out.artifacts.every((r) => !r.downloadUrl && !r.jobId));
});
