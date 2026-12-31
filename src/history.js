import pg from "pg";
import { createHash } from "node:crypto";
export const hash = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const identity = (w) => w.dashboard.pipelines[0];
const stamp = (row) =>
  Date.parse(row.updatedAt ?? row.finishedAt ?? row.startedAt);
const terminal = (row) =>
  ["success", "failed", "canceled", "skipped", "timed_out"].includes(
    row.status,
  );
function merge(previous, next) {
  if (!previous) return next;
  const a = identity(previous),
    b = identity(next);
  if (a.payloadHash && a.payloadHash === b.payloadHash) return previous;
  if (
    stamp(a) > stamp(b) ||
    (stamp(a) === stamp(b) && terminal(a) && !terminal(b))
  )
    return null;
  for (const field of ["jobs", "artifacts", "schedules"]) {
    next[field] = [
      ...new Map(
        [...previous[field], ...next[field]].map((row) => [row.id, row]),
      ).values(),
    ];
  }
  b.failedJobs = next.jobs
    .filter((j) => j.status === "failed")
    .map(({ name, status }) => ({ name, status }));
  return next;
}

export class History {
  constructor(url = process.env.DATABASE_URL) {
    this.pool = url
      ? new pg.Pool({
          connectionString: url,
          max: 6,
          connectionTimeoutMillis: 3000,
          statement_timeout: 10000,
        })
      : null;
    this.pool?.on("error", () => console.warn("Database connection lost"));
    this.rows = new Map();
    this.keys = new Map();
    this.limit = Number(process.env.ATLAS_HISTORY_LIMIT ?? 5000);
    if (!Number.isInteger(this.limit) || this.limit < 1 || this.limit > 50000)
      throw Error("Invalid history limit");
    this.revision = 0;
  }
  async transaction(fn) {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(710312)");
      const value = await fn(db);
      await db.query("COMMIT");
      return value;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      db.release();
    }
  }
  async init() {
    if (this.pool)
      await this.transaction(async (db) => {
        await db.query(`
        CREATE TABLE IF NOT EXISTS atlas_actions (id uuid primary key, fingerprint text not null, data jsonb not null, result jsonb, code int);
        CREATE TABLE IF NOT EXISTS atlas_meta (id int primary key, version int, revision bigint);
        INSERT INTO atlas_meta VALUES (1,1,0) ON CONFLICT DO NOTHING;
        CREATE TABLE IF NOT EXISTS atlas_runs (id text primary key, updated timestamptz, body jsonb);
        CREATE INDEX IF NOT EXISTS atlas_updated ON atlas_runs(updated DESC,id);
        CREATE TABLE IF NOT EXISTS atlas_events (id text primary key, received timestamptz default now());
        CREATE INDEX IF NOT EXISTS atlas_received ON atlas_events(received);
        CREATE TABLE IF NOT EXISTS atlas_sync (id text primary key, body jsonb);
        CREATE TABLE IF NOT EXISTS atlas_rejections (id text primary key, body jsonb, received timestamptz default now());
      `);
        if (
          (await db.query("SELECT version FROM atlas_meta WHERE id=1")).rows[0]
            .version !== 1
        )
          throw Error("Unsupported database version");
      });
  }
  async rev() {
    return this.pool
      ? (await this.pool.query("SELECT revision FROM atlas_meta WHERE id=1"))
          .rows[0].revision
      : this.revision;
  }
  async list() {
    return this.pool
      ? (
          await this.pool.query(
            "SELECT body FROM atlas_runs ORDER BY updated DESC,id LIMIT $1",
            [this.limit],
          )
        ).rows.map((r) => r.body)
      : [...this.rows.values()];
  }
  async accept(workspace, key) {
    const row = identity(workspace);
    const id = row.id;
    const eventKey = hash([row.provider, row.projectId, row.account, key]);
    if (!this.pool) {
      const now = Date.now();
      for (const [k, t] of this.keys) {
        if (now - t < 86400000 && this.keys.size < 50000) break;
        this.keys.delete(k);
      }
      if (this.keys.has(eventKey)) return "duplicate";
      this.keys.set(eventKey, now);
      const value = merge(this.rows.get(id), workspace);
      if (!value) return "stale";
      this.rows.delete(id);
      this.rows.set(id, value);
      if (this.rows.size > this.limit)
        this.rows.delete(this.rows.keys().next().value);
      this.revision++;
      return "accepted";
    }
    return this.transaction(async (db) => {
      await db.query(
        "DELETE FROM atlas_events WHERE received < now() - interval '24 hours'",
      );
      if (
        !(
          await db.query(
            "INSERT INTO atlas_events(id) VALUES($1) ON CONFLICT DO NOTHING",
            [eventKey],
          )
        ).rowCount
      )
        return "duplicate";
      const previous = (
        await db.query("SELECT body FROM atlas_runs WHERE id=$1", [id])
      ).rows[0]?.body;
      const value = merge(previous, workspace);
      if (!value) return "stale";
      if (previous && value === previous) return "duplicate";
      await db.query(
        "INSERT INTO atlas_runs VALUES ($1,$2,$3) ON CONFLICT(id) DO UPDATE SET body=excluded.body,updated=excluded.updated",
        [id, new Date(stamp(row)), value],
      );
      await db.query(
        "DELETE FROM atlas_runs WHERE id IN (SELECT id FROM atlas_runs ORDER BY updated DESC,id OFFSET $1)",
        [this.limit],
      );
      await db.query("UPDATE atlas_meta SET revision=revision+1 WHERE id=1");
      return "accepted";
    });
  }
  async resetDemo() {
    if (this.pool)
      await this.transaction(async (db) => {
        await db.query(
          "DELETE FROM atlas_runs WHERE body #>> '{dashboard,pipelines,0,simulated}' = 'true'",
        );
        await db.query("UPDATE atlas_meta SET revision=revision+1 WHERE id=1");
      });
    else {
      for (const [id, w] of this.rows)
        if (identity(w).simulated) this.rows.delete(id);
      this.revision++;
    }
  }
}
