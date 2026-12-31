import { adapter } from "./adapters.js";
import { hash } from "./history.js";
const safeError = (e) =>
  [
    "authentication",
    "configuration",
    "outage",
    "rate limit",
    "response too large",
    "invalid page",
  ].includes(e.message)
    ? e.message
    : "provider unavailable or malformed response";
export class Synchronizer {
  constructor(history, bindings) {
    this.history = history;
    this.bindings = bindings;
    this.memory = new Map();
    this.rejections = new Map();
    this.busy = new Set();
  }
  async reject(provider, raw) {
    const entry = {
      id: hash([provider, raw]),
      provider,
      reason: "Invalid event. Correct the source and submit again.",
      at: new Date().toISOString(),
    };
    if (!this.history.pool) {
      this.rejections.set(entry.id, entry);
      if (this.rejections.size > 100)
        this.rejections.delete(this.rejections.keys().next().value);
    } else
      await this.history.transaction(async (db) => {
        await db.query(
          "INSERT INTO atlas_rejections VALUES($1,$2) ON CONFLICT DO NOTHING",
          [entry.id, entry],
        );
        await db.query(
          "DELETE FROM atlas_rejections WHERE id IN (SELECT id FROM atlas_rejections ORDER BY received DESC OFFSET 100)",
        );
      });
  }
  async list() {
    const db = this.history.pool;
    const rows = db
      ? (await db.query("SELECT body FROM atlas_sync")).rows.map((r) => r.body)
      : [...this.memory.values()];
    const rejected = db
      ? (
          await db.query(
            "SELECT body FROM atlas_rejections ORDER BY received DESC",
          )
        ).rows.map((r) => r.body)
      : [...this.rejections.values()];
    return {
      references: Object.keys(this.bindings),
      rejected,
      sources: rows.map(({ cursor, ...row }) => ({
        ...row,
        checkpoint: Boolean(cursor),
      })),
    };
  }
  async run(id, action, settings = {}) {
    if (
      !/^[a-z][a-z0-9-]{0,48}$/.test(id) ||
      !["save", "disable", "test", "sync", "tick", "backfill"].includes(action)
    )
      throw Error("Invalid provider action");
    const db = await this.history.pool?.connect();
    let held = false,
      discarded = false;
    try {
      if (this.busy.has(id)) return null;
      if (
        db &&
        !(
          await db.query(
            "SELECT pg_try_advisory_lock(710313,hashtext($1)) AS held",
            [id],
          )
        ).rows[0].held
      )
        return null;
      this.busy.add(id);
      held = true;
      let row = db
        ? (await db.query("SELECT body FROM atlas_sync WHERE id=$1", [id]))
            .rows[0]?.body
        : this.memory.get(id);
      if (action === "save") {
        const { reference, interval } = settings;
        if (
          !Object.hasOwn(this.bindings, reference) ||
          !Number.isInteger(interval) ||
          interval < 30 ||
          interval > 86400
        )
          throw Error("Invalid binding");
        row = {
          ...(row?.reference === reference ? row : {}),
          id,
          reference,
          interval,
          enabled: true,
          next: Date.now() + interval * 1000,
        };
      } else if (!row) throw Error("Missing provider");
      else if (action === "disable") row.enabled = false;
      else {
        if (!row.enabled || (action === "tick" && Date.now() < row.next))
          return null;
        const binding = this.bindings[row.reference];
        const plugin = adapter(id);
        try {
          if (!binding || !/^ATLAS_FEED_[A-Z0-9_]+$/.test(binding.secretRef))
            throw Error("configuration");
          const args = [binding.url, process.env[binding.secretRef]];
          if (action === "test") await plugin.health(...args);
          else {
            if (action === "backfill") row.cursor = "";
            for (let i = 0; i < 10; i++) {
              const page = await plugin.poll(...args, row.cursor);
              for (const raw of page.items) {
                let w;
                try {
                  w = plugin.normalize(raw);
                } catch {
                  await this.reject(id, raw);
                  throw Error("invalid page");
                }
                if ((await this.history.accept(w, hash(raw))) === "accepted")
                  row.events = (row.events ?? 0) + 1;
              }
              if (page.next && page.next === row.cursor && page.more)
                throw Error("invalid page");
              row.cursor = page.next ?? row.cursor;
              if (!page.more || !page.next) break;
            }
            row.lastSync = new Date().toISOString();
          }
          row.error = null;
        } catch (e) {
          row.error = safeError(e);
        }
        row.next = Date.now() + row.interval * 1000;
      }
      if (db)
        await db.query(
          "INSERT INTO atlas_sync VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
          [id, row],
        );
      else this.memory.set(id, row);
      return { ok: !row.error, error: row.error };
    } finally {
      if (held) {
        this.busy.delete(id);
        if (db)
          await db
            .query("SELECT pg_advisory_unlock(710313,hashtext($1))", [id])
            .catch(() => {
              db.release(true);
              discarded = true;
            });
      }
      if (db && !discarded) db.release();
    }
  }
  async tick() {
    for (const row of (await this.list()).sources)
      if (row.enabled && row.next <= Date.now()) await this.run(row.id, "tick");
  }
}
