import { readdir } from "node:fs/promises";
import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { hash } from "./history.js";
import { normalizeCanonicalEvent, validateCanonicalEvent } from "./ingest.js";
export function same(a, b) {
  return (
    Boolean(a && b) &&
    timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)))
  );
}
export function verify(secret, time, raw, signature) {
  if (
    !secret ||
    !/^\d{10}$/.test(time) ||
    Math.abs(Date.now() / 1000 - Number(time)) > 300
  )
    return false;
  const mac = createHmac("sha256", secret)
    .update(time + ".")
    .update(raw)
    .digest("hex");
  return same(mac, signature);
}
export async function poll(endpoint, token, cursor = "", transport = fetch) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || !token)
    throw Error("configuration");
  if (cursor) url.searchParams.set("cursor", cursor);
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await transport(url, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + token, accept: "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403)
        throw Error("authentication");
      if (response.status !== 429 && response.status < 500)
        throw Error("provider");
      const wait = Number(response.headers.get("retry-after") ?? 0);
      if (attempt === 2 || wait > 5)
        throw Error(response.status === 429 ? "rate limit" : "outage");
      await sleep(Math.max(100 * 2 ** attempt, wait * 1000));
      continue;
    }
    const parts = [];
    let length = 0;
    for await (const chunk of response.body) {
      if ((length += chunk.length) > 1000000) throw Error("response too large");
      parts.push(chunk);
    }
    const page = JSON.parse(Buffer.concat(parts).toString());
    if (
      !Array.isArray(page.items) ||
      page.items.length > 100 ||
      (page.next != null &&
        (typeof page.next !== "string" || page.next.length > 1024))
    )
      throw Error("invalid page");
    return page;
  }
}
const plugins = new Map();
for (const file of await readdir(new URL("./adapters/", import.meta.url))) {
  if (!file.endsWith(".js")) continue;
  const plugin = (await import("./adapters/" + file)).default;
  plugins.set(plugin.id, plugin);
}
export const adapters = [...plugins.keys()];
export function adapter(id) {
  const plugin = plugins.get(id) ?? {};
  return {
    id,
    capabilities: {
      webhooks: true,
      polling: true,
      backfill: true,
      jobs: true,
      artifacts: true,
      schedules: true,
      deployments: true,
      ml: true,
      logs: "links",
      mutations: false,
      ...plugin.capabilities,
    },
    verify,
    poll,
    backfill: poll,
    health: async (...args) => (await poll(...args)).items.length,
    discover: async (...args) => (await poll(...args)).items,
    normalize(raw, simulated = false) {
      const body = plugin.decode && !simulated ? plugin.decode(raw) : raw;
      const issue = validateCanonicalEvent(body);
      if (issue) throw new TypeError(issue);
      const workspace = normalizeCanonicalEvent(id, body);
      const row = workspace.dashboard.pipelines[0];
      row.payloadHash = hash(raw);
      row.simulated = simulated;
      if (simulated) {
        for (const set of [
          workspace.projects,
          workspace.branches,
          workspace.jobs,
          workspace.artifacts,
          workspace.schedules,
          [row],
        ])
          for (const child of set) {
            child.providerLabel = "Simulation · " + id;
            child.simulated = true;
          }
      }
      return workspace;
    },
    ...plugin.methods,
  };
}
