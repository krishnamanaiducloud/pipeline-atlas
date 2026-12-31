import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, randomBytes } from "node:crypto";
import { adapter, poll, verify } from "../src/adapters.js";
import { History } from "../src/history.js";
import { mergeWorkspaces } from "../src/providers.js";
import { queryPipelines } from "../src/pipeline-query.js";
const at = "2026-12-31T12:30:00+00:00";
const sample = {
  pipeline: {
    id: 7,
    project: "fixture",
    status: "success",
    updatedAt: at,
    actor: "machine",
    attempt: 2,
  },
  jobs: [{ id: 1, name: "build" }],
  artifacts: [{ id: "a", filename: "archive" }],
};
test("build-feed conformance with opaque fields", () => {
  const plugin = adapter("build-feed");
  for (const [result, status] of Object.entries({
    ok: "success",
    busy: "running",
    error: "failed",
    waiting: "queued",
    unmapped: "unknown",
  })) {
    const w = plugin.normalize({
      build: { repo: "example", number: 42, result, time: at },
      tasks: sample.jobs,
      outputs: sample.artifacts,
      other: "ignored",
    });
    assert.equal(w.dashboard.pipelines[0].status, status);
    assert.equal(w.artifacts.length, 1);
    assert.equal(w.jobs.length, 1);
  }
});
test("UTC offsets, status mapping and unsupported versions", () => {
  const a = adapter("test");
  for (const [input, status] of Object.entries({
    queued: "queued",
    pending: "pending",
    running: "running",
    succeeded: "success",
    cancelled: "canceled",
    failed: "failed",
    skipped: "skipped",
    timed_out: "timed_out",
    unknown: "unknown",
  })) {
    const row = a.normalize({ pipeline: { ...sample.pipeline, status: input } })
      .dashboard.pipelines[0];
    assert.equal(row.status, status);
    assert.equal(row.updatedAt, "2026-12-31T12:30:00.000Z");
  }
  assert.throws(() => a.normalize({ ...sample, schemaVersion: 2 }));
  assert.throws(() =>
    a.normalize({
      pipeline: { ...sample.pipeline, updatedAt: "2026-12-31T12:00:00" },
    }),
  );
});
test("duplicate, late, partial and independent retry runs", async () => {
  const h = new History("");
  const a = adapter("example");
  assert.equal(await h.accept(a.normalize(sample), "1"), "accepted");
  assert.equal(await h.accept(a.normalize(sample), "1"), "duplicate");
  assert.equal(
    await h.accept(
      a.normalize({
        pipeline: { ...sample.pipeline, updatedAt: "2026-12-30T12:00:00Z" },
      }),
      "2",
    ),
    "stale",
  );
  assert.equal(
    await h.accept(
      a.normalize({ pipeline: { ...sample.pipeline, status: "running" } }),
      "3",
    ),
    "stale",
  );
  await h.accept(a.normalize({ pipeline: sample.pipeline }), "4");
  await h.accept(
    a.normalize({ pipeline: { ...sample.pipeline, attempt: 3 } }),
    "5",
  );
  const w = mergeWorkspaces(await h.list(), []);
  assert.deepEqual(
    [
      w.dashboard.pipelines.length,
      w.jobs.length,
      w.artifacts.length,
      w.projects.length,
      w.latestPipelines.length,
    ],
    [2, 1, 1, 1, 1],
  );
  assert.equal(
    queryPipelines(
      w.dashboard.pipelines,
      new URLSearchParams(
        "actor=machine&provider=example&from=2026-12-31&to=2026-12-31",
      ),
    ).length,
    2,
  );
});
test("HMAC event integrity, signed timestamp and expiration", () => {
  const secret = randomBytes(32),
    time = String(Math.floor(Date.now() / 1000)),
    raw = JSON.stringify(sample);
  const sig = createHmac("sha256", secret)
    .update(time + "." + raw)
    .digest("hex");
  assert.ok(verify(secret, time, raw, sig));
  assert.ok(!verify(secret, time, raw + " ", sig));
  assert.ok(!verify(secret, "1000000000", raw, sig));
});
test("paged feed retries, refused auth and invalid envelopes", async () => {
  let count = 0;
  const args = [
    "https://fixture.invalid/",
    randomBytes(8).toString("hex"),
    "page 2",
  ];
  const page = await poll(...args, async (url, options) => {
    assert.equal(url.searchParams.get("cursor"), "page 2");
    assert.equal(options.redirect, "error");
    if (count++ === 0) return new Response(null, { status: 429 });
    return Response.json({ items: [sample], next: "page 3" });
  });
  assert.equal(page.next, "page 3");
  assert.equal(count, 2);
  await assert.rejects(
    poll(...args, async () => new Response(null, { status: 401 })),
    /authentication/,
  );
  await assert.rejects(
    poll(...args, async () => Response.json({})),
    /invalid page/,
  );
  await assert.rejects(
    poll(...args, async () => new Response("x".repeat(1000001))),
    /too large/,
  );
  await assert.rejects(
    poll(...args, async () => new Response(null, { status: 503 })),
    /outage/,
  );
});
