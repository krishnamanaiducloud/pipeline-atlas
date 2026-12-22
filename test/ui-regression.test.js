import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import test from "node:test";
import { Window } from "happy-dom";

async function waitFor(predicate, timeoutMs = 5_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Timed out waiting for UI state (inspect=${globalThis.document?.querySelectorAll('button[data-action="inspect"]').length ?? "n/a"}, table=${globalThis.document?.querySelector("#table-rows")?.textContent ?? "n/a"}, notice=${globalThis.document?.querySelector("#notice")?.textContent ?? "n/a"})`);
}

test("browser Details action requests and renders jobs from overview and latest views", { timeout: 30_000 }, async (t) => {
  const app = spawn(process.execPath, ["server.js"], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: "0" }
  });
  t.after(async () => { if (app.exitCode === null && app.signalCode === null) { app.kill(); await once(app, "exit"); } });
  const logs = createInterface({ input: app.stdout });
  const [line] = await once(logs, "line");
  const base = `http://127.0.0.1:${JSON.parse(line).port}`;
  const shell = await (await fetch(base)).text();
  const window = new Window({ url: `${base}/` });
  window.document.documentElement.innerHTML = shell.replace(/<script[^>]+app\.js[^>]*><\/script>/, "");
  const nativeFetch = globalThis.fetch;
  const nativeSetInterval = globalThis.setInterval;
  const nativeClearInterval = globalThis.clearInterval;
  const requests = [];
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.sessionStorage = window.sessionStorage;
  globalThis.setInterval = () => 0;
  globalThis.clearInterval = () => {};
  globalThis.fetch = (input, options) => {
    const url = new URL(typeof input === "string" ? input : input.url, base);
    requests.push(url);
    return nativeFetch(url, options);
  };
  try {
    await import(`${pathToFileURL(resolve("public/app.js")).href}?ui-regression=${Date.now()}`);
    await waitFor(() => window.document.querySelectorAll('button[data-action="inspect"]').length > 0);
    window.document.querySelector('tr[data-row-id="pipe-1842"] button[data-action="inspect"]').click();
    await waitFor(() => window.document.querySelector("#detail-content")?.textContent.includes("deploy-production"));
    assert.match(window.document.querySelector("#detail-content").textContent, /Pipeline jobs/);
    assert.match(window.document.querySelector("#detail-content").textContent, /deploy-production/);
    assert.ok(requests.some((url) => url.pathname === "/api/jobs" && url.searchParams.get("pipelineId") === "pipe-1842"));

    window.document.querySelector('[data-view="latest"]').click();
    await waitFor(() => window.document.querySelectorAll('button[data-action="inspect"]').length > 0 && window.document.querySelector("#table-title")?.textContent === "Latest pipelines");
    window.document.querySelector('tr[data-row-id="pipe-1841"] button[data-action="inspect"]').click();
    await waitFor(() => window.document.querySelector("#detail-content")?.textContent.includes("browser-contract"));
    assert.match(window.document.querySelector("#detail-content").textContent, /unit-tests/);
    assert.ok(requests.some((url) => url.pathname === "/api/jobs" && url.searchParams.get("pipelineId") === "pipe-1841"));
  } finally {
    globalThis.fetch = nativeFetch;
    globalThis.setInterval = nativeSetInterval;
    globalThis.clearInterval = nativeClearInterval;
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.sessionStorage;
  }
});
