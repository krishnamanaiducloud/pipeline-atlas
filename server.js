import {capability,execute,locate} from "./src/actions.js";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import packageJson from "./package.json" with { type: "json" };
import { buildDemoWorkspace, buildDashboard, createSimulatedPipeline, demoPipelines } from "./src/domain.js";
import { createConfiguredProviders, mergeWorkspaces } from "./src/providers.js";
import { History, hash } from "./src/history.js";
import { Synchronizer } from "./src/sync.js";
import { adapter, adapters, same } from "./src/adapters.js";
import { queryPipelines } from "./src/pipeline-query.js";
import { AuthManager } from "./src/auth.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const publicRoot = path.join(root, "public");
const port = Number(process.env.PORT ?? 8080);
const basePath = String(process.env.BASE_PATH ?? "").trim().replace(/^\/+|\/+$/g, "");
const routeBasePath = basePath ? `/${basePath}` : "";
const version = process.env.APP_VERSION ?? packageJson.version;
const providers = createConfiguredProviders();
const providerMap = new Map(providers.map((provider) => [provider.provider, provider]));
const remoteEnabled = providers.length > 0;
const cacheTtlSeconds = Number(process.env.DELIVERY_CACHE_TTL_SECONDS ?? process.env.GITLAB_CACHE_TTL_SECONDS ?? 60);
const apiReadOnly = String(process.env.API_READ_ONLY ?? "true") !== "false";
const hideWriteActions = String(process.env.UI_HIDE_WRITE_ACTIONS ?? "false") === "true";
const promotionPolicy = (() => { try { return JSON.parse(process.env.DELIVERY_POLICY_JSON ?? "{}"); } catch { return {}; } })();
const ownershipMap = (() => { try { return JSON.parse(process.env.DELIVERY_OWNERSHIP_JSON ?? "{}"); } catch { return {}; } })();
let workspaceCache = null;
let workspaceRefresh = null;
let pipelines = [...demoPipelines];
const history = new History();
try { await history.init(); } catch { console.error("History unavailable. Check database access and schema."); process.exit(1); }
const sync = new Synchronizer(history,JSON.parse(process.env.ATLAS_BINDINGS ?? "{}"));
setInterval(()=>sync.tick().catch(()=>log("warn","sync_unavailable")),15000).unref();
let rev, ingestedWorkspaces = [], reading;
const demo = !remoteEnabled && (process.env.ATLAS_DEMO ?? (process.env.DELIVERY_INGEST_SECRET || history.pool ? "false":"true"))==="true";
const canSimulate = demo && process.env.ATLAS_SIMULATE==="true";
const admin = req => same(process.env.ATLAS_ADMIN_TOKEN,req.headers["x-atlas-admin"]) || Boolean(process.env.ATLAS_ADMIN_GROUP && req.auth?.groups?.includes(process.env.ATLAS_ADMIN_GROUP));
const stats={requests:0,ms:0,failures:0};
async function refreshHistory(){
  if(!reading)reading=loadHistory().finally(()=>{reading=null;});
  return reading;
}
async function loadHistory() {
  const next = await history.rev();
  if (rev!==next) {
    const entries=await history.list();
    ingestedWorkspaces=entries.filter(w=>Boolean(w.dashboard.pipelines[0].simulated)===demo);
    rev=next; workspaceCache=null;
  }
}
const pipelineSnapshots = new Map();
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const auth = new AuthManager({ routeBasePath, log });

const contentTypes = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml" };

function writeJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(payload));
}

function writeText(response, status, text) {
  response.writeHead(status, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
  response.end(text);
}

function log(level, event, fields = {}) {
  const entry = { timestamp: new Date().toISOString(), level, event, ...fields };
  const write = level === "error" ? console.error : level === "warn" ? console.warn : console.info;
  write(JSON.stringify(entry));
}

async function readBody(request) {
  const chunks=[]; let size=0;
  for await (const chunk of request) {
    size+=chunk.length;
    if(size>1000000) throw Object.assign(Error("Too large"),{status:413});
    chunks.push(chunk);
  }
  request.raw=Buffer.concat(chunks);
  return JSON.parse(request.raw.toString() || "{}");
}

function pageOf(items, url, defaultLimit = 100) {
  const positiveInteger = (key, fallback) => {
    const value = Number(url.searchParams.get(key));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  };
  const limit = Math.min(100, positiveInteger("limit", defaultLimit));
  const page = positiveInteger("page", 1);
  const start = (page - 1) * limit;
  return { items: items.slice(start, start + limit), total: items.length, page, limit, hasNext: start + limit < items.length };
}

function rememberPipelineSnapshot(workspace) {
  const rows = workspace.dashboard.pipelines;
  const id = workspace.pipelineSnapshot;
  pipelineSnapshots.delete(id);
  pipelineSnapshots.set(id, rows);
  if (pipelineSnapshots.size > 3) pipelineSnapshots.delete(pipelineSnapshots.keys().next().value);
}

function pipelinePage(rows, url, snapshot) {
  const matches = queryPipelines(rows, url.searchParams);
  return matches && { ...pageOf(matches, url), snapshot, filtered: buildDashboard(matches,promotionPolicy).metrics };
}

function applyGovernance(workspace) {
  workspace.dashboard = buildDashboard(workspace.dashboard.pipelines, promotionPolicy);
  const ownerFor = (item) => ownershipMap[item.project] ?? ownershipMap[item.path] ?? ownershipMap[item.name] ?? item.owner;
  workspace.projects = (workspace.projects ?? []).map((project) => ({ ...project, owner: ownerFor(project) }));
  workspace.dashboard.pipelines = workspace.dashboard.pipelines.map((pipeline) => ({ ...pipeline, owner: ownerFor(pipeline) }));
  workspace.pipelineSnapshot = digest([...workspace.dashboard.pipelines].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  rememberPipelineSnapshot(workspace);
  return workspace;
}

function deliverySummary(workspace) {
  const allPipelines = workspace.dashboard?.pipelines ?? [];
  const riskAlerts = allPipelines
    .filter((pipeline) => pipeline.risk?.level === "high")
    .sort((left, right) => Number(right.risk?.score ?? 0) - Number(left.risk?.score ?? 0))
    .slice(0, 12);
  const policyBlocks = allPipelines
    .filter((pipeline) => pipeline.policy?.allowed === false)
    .sort((left, right) => Number(right.risk?.score ?? 0) - Number(left.risk?.score ?? 0))
    .slice(0, 12);
  const controls = [
    { key: "critical-cve", label: "Critical CVE gate", detail: "Stops promotion when critical evidence is present", enabled: promotionPolicy.blockCritical !== false, count: allPipelines.filter((pipeline) => Number(pipeline.vulnerabilities?.critical ?? 0) > 0).length },
    { key: "risk-review", label: "Change-risk review", detail: `Requires review at risk score ${Number(promotionPolicy.maxRisk ?? 70)} or higher`, enabled: true, count: allPipelines.filter((pipeline) => Number(pipeline.risk?.score ?? 0) >= Number(promotionPolicy.maxRisk ?? 70)).length },
    { key: "failed-tests", label: "Failed-test gate", detail: `Blocks more than ${Number(promotionPolicy.maxFailedTests ?? 0)} failing tests`, enabled: Number(promotionPolicy.maxFailedTests ?? 0) >= 0, count: allPipelines.filter((pipeline) => Number(pipeline.failedTests ?? 0) > Number(promotionPolicy.maxFailedTests ?? 0)).length },
    { key: "flaky-signal", label: "Flaky-test signal", detail: "Highlights repeat offenders for review", enabled: true, count: allPipelines.filter((pipeline) => Number(pipeline.flakyTests ?? 0) > 0).length }
  ];
  return { riskAlerts, policyBlocks, controls, policy: { maxRisk: Number(promotionPolicy.maxRisk ?? 70), blockCritical: promotionPolicy.blockCritical !== false, maxFailedTests: Number(promotionPolicy.maxFailedTests ?? 0) } };
}

function startWorkspaceRefresh() {
  if (workspaceRefresh) return workspaceRefresh;
  const currentRev=rev;
  const refresh = (async () => {
        log("info", "workspace_refresh_start", { providers: providers.map((provider) => provider.provider), cacheTtlSeconds });
        const results = await Promise.allSettled(providers.map((provider) => provider.loadWorkspace()));
        const workspaces = results.filter((result) => result.status === "fulfilled").map((result) => result.value);
        if (remoteEnabled && !workspaces.length && !ingestedWorkspaces.length) throw new Error(results.map((result) => "provider failed").join("; "));
        for(const w of workspaces)for(const r of [...w.dashboard.pipelines,...w.jobs,...w.artifacts,...w.schedules])r.native=true;
        const value = applyGovernance(mergeWorkspaces([...workspaces, ...ingestedWorkspaces], providers, ingestedWorkspaces.map((workspace) => workspace.dashboard?.pipelines?.[0]?.provider).filter(Boolean)));
        value.providerErrors = [
          ...value.providerErrors,
          ...results.map((result, index) => result.status === "rejected" ? { provider: providers[index].provider, classification: result.reason?.classification ?? "provider_error", status: result.reason?.status ?? null, error: "provider failed" } : null).filter(Boolean)
        ];
        if(currentRev===rev) workspaceCache = { value, expiresAt: Date.now() + Math.max(5, cacheTtlSeconds) * 1000 };
        log("info", "workspace_refresh_complete", { pipelines: value.dashboard.pipelines.length, projects: value.projects.length, providerErrors: value.providerErrors.length });
        return value;
  })();
  workspaceRefresh = refresh.finally(() => { workspaceRefresh = null; });
  return workspaceRefresh;
}

async function getWorkspace() {
  await refreshHistory();
  if (!demo || ingestedWorkspaces.length) {
    if (workspaceCache && workspaceCache.expiresAt > Date.now()) return workspaceCache.value;
    if (workspaceRefresh && !workspaceCache) {
      const value=await workspaceRefresh;
      return workspaceCache?.value ?? startWorkspaceRefresh();
    }
    if (workspaceCache) {
      startWorkspaceRefresh().catch((error) => log("error", "workspace_background_refresh_failed", { message: "Refresh failed" }));
      return workspaceCache.value;
    }
    return startWorkspaceRefresh();
  }
  return applyGovernance(buildDemoWorkspace(pipelines));
}

async function serveStatic(response, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.resolve(publicRoot, `.${requested}`);
  if (!filePath.startsWith(publicRoot+path.sep)) return writeJson(response, 403, { error: "Forbidden" });
  try {
    let content = await fs.readFile(filePath);
    if (path.extname(filePath) === ".html") content = Buffer.from(content.toString().replaceAll("__BASE_PATH__", routeBasePath));
    response.writeHead(200, { "content-type": contentTypes[path.extname(filePath)] ?? "application/octet-stream", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
    response.end(content);
  } catch {
    writeJson(response, 404, { error: "Not found" });
  }
}

async function handleApi(request, response, url) {
  if(url.pathname==="/api/ready") {
    try {await history.rev();return writeJson(response,200,{status:"ready"});}
    catch{return writeJson(response,503,{error:"History unavailable"});}
  }
  if(url.pathname==="/api/admin/providers") {
    if(!admin(request))return writeJson(response,403,{error:"Administrator required"});
    if(request.method==="GET") return writeJson(response,200,await sync.list());
    if(request.method!=="POST" || !request.headers["content-type"]?.startsWith("application/json"))return writeJson(response,400,{error:"JSON required"});
    const body=await readBody(request);
    const result=await sync.run(body.id,body.action,body);
    log("info","provider_admin",{actor:hash(request.auth?.user??"operator"),action:body.action,provider:body.id,requestId:response.getHeader("x-request-id")});
    return writeJson(response,result?200:409,result??{error:"Disabled or busy"});
  }
  if(request.method==="GET" && url.pathname==="/api/config")await refreshHistory();
  if (request.method === "GET" && (url.pathname === "/api/health" || url.pathname === "/health")) return writeJson(response, 200, { status: "ok", service: "pipeline-atlas", version, mode: demo ? "demo" : "providers", providers: [...new Set([...providers.map((provider) => provider.provider), ...ingestedWorkspaces.map((workspace) => workspace.dashboard?.pipelines?.[0]?.provider).filter(Boolean)])], auth: auth.describe() });
  if (request.method === "GET" && url.pathname === "/api/config") {
    return writeJson(response, 200, { version, mode: demo ? "demo" : "providers", basePath: routeBasePath || "/", providers: [...new Set([...providers.map((provider) => provider.provider), ...ingestedWorkspaces.map((workspace) => workspace.dashboard?.pipelines?.[0]?.provider).filter(Boolean)])], cacheTtlSeconds, pipelineHistoryDays: Number(process.env.PIPELINE_HISTORY_DAYS ?? process.env.GITLAB_PIPELINE_HISTORY_DAYS ?? 5), readOnly: apiReadOnly, hideWriteActions: hideWriteActions || apiReadOnly || !admin(request), auth: auth.describe(), capabilities: { canAudit:Boolean(history.pool&&(admin(request)||process.env.ATLAS_OPERATOR_GROUP&&request.auth?.groups?.includes(process.env.ATLAS_OPERATOR_GROUP))), canDownload:Boolean(admin(request)||process.env.ATLAS_ARTIFACT_GROUP&&request.auth?.groups?.includes(process.env.ATLAS_ARTIFACT_GROUP)), canSimulate, admin:admin(request), adapters, canStartPipeline: !apiReadOnly && admin(request), canMutatePipelines: !apiReadOnly && admin(request), canMutateSchedules: !apiReadOnly && admin(request) }, policy: { maxRisk: Number(promotionPolicy.maxRisk ?? 70), blockCritical: promotionPolicy.blockCritical !== false, maxFailedTests: Number(promotionPolicy.maxFailedTests ?? 0) }, features: ["groups", "latest-pipelines", "pipelines", "schedules", "projects", "branches", "jobs", "artifacts", "sorting", "filtering", "topic-filters", "failed-job-filters", "csv-export", "favorites", "pinned-pipelines", "pipeline-actions", "schedule-actions", "start-pipeline", "artifact-downloads", "prometheus-metrics", "dora-metrics", "deployment-timeline", "security-evidence", "policy-gates", "multi-provider-aggregation", "universal-canonical-ingestion", "sso", "oidc", "openshift-oauth", "encrypted-http-only-session"] });
  }
  if (request.method === "GET" && url.pathname === "/metrics/prometheus") {
    const workspace = await getWorkspace();
    const metrics = workspace.dashboard.metrics;
    const sources=await sync.list();
    return writeText(response, 200, [
      "pipeline_atlas_api_requests_total "+stats.requests,
      "pipeline_atlas_api_duration_ms_sum "+stats.ms,
      "pipeline_atlas_database_up 1",
      "pipeline_atlas_webhook_failures_total "+stats.failures,
      "pipeline_atlas_quarantine_depth "+sources.rejected.length,
      "pipeline_atlas_sync_errors "+sources.sources.filter(r=>r.error).length,
      "pipeline_atlas_sync_due "+sources.sources.filter(r=>r.enabled && r.next<=Date.now()).length,
      "pipeline_atlas_ingestion_lag_seconds "+Math.max(0,...sources.sources.filter(r=>r.enabled && r.lastSync).map(r=>(Date.now()-Date.parse(r.lastSync))/1000)),
      "# HELP pipeline_atlas_pipelines_total Number of pipelines in the current workspace.",
      "# TYPE pipeline_atlas_pipelines_total gauge",
      `pipeline_atlas_pipelines_total ${workspace.dashboard.pipelines.length}`,
      "# HELP pipeline_atlas_pipelines_active Number of active pipelines.",
      "# TYPE pipeline_atlas_pipelines_active gauge",
      `pipeline_atlas_pipelines_active ${metrics.active}`,
      "# HELP pipeline_atlas_pipeline_success_rate_percent Completed pipeline success rate.",
      "# TYPE pipeline_atlas_pipeline_success_rate_percent gauge",
      `pipeline_atlas_pipeline_success_rate_percent ${metrics.successRate ?? "NaN"}`,
      "# HELP pipeline_atlas_risk_alerts Number of high-risk pipelines.",
      "# TYPE pipeline_atlas_risk_alerts gauge",
      `pipeline_atlas_risk_alerts ${metrics.riskAlerts}`,
      ""
    ].join("\n"));
  }
  const ingestMatch = url.pathname.match(/^\/api\/(?:ingest|webhooks)\/([^/]+)$/);
  if (request.method === "POST" && ingestMatch) {
    const id=ingestMatch[1];
    const secret=process.env.DELIVERY_INGEST_SECRET;
    if (!secret || demo || !/^[a-z0-9._-]{1,64}$/.test(id)) return writeJson(response,403,{error:"Ingestion disabled or invalid provider"});
    const webhook=url.pathname.includes("/webhooks/");
    const plugin=adapter(id);
    const body=await readBody(request);
    if (!(webhook ? plugin.verify(secret,request.headers["x-atlas-time"],request.raw,request.headers["x-atlas-signature"]) : same(secret,request.headers["x-delivery-secret"] ?? String(request.headers.authorization??"").replace(/^Bearer\s+/i,"")))) {
      stats.failures++;return writeJson(response,401,{error:"Invalid ingestion credentials"});
    }
    let workspace;
    try {workspace=plugin.normalize(body);} catch {
      stats.failures++;await sync.reject(id,body);
      return writeJson(response,400,{error:"Invalid event. Check the schema and timestamps."});
    }
    const outcome=await history.accept(workspace,webhook?hash(body):request.headers["idempotency-key"]??body.eventId??body.idempotencyKey??hash(body));
    return writeJson(response,outcome==="accepted"?202:200,{accepted:outcome==="accepted",duplicate:outcome==="duplicate",stale:outcome==="stale",provider:id,pipelineId:workspace.dashboard.pipelines[0].id});
  }
  if (request.method === "GET" && url.pathname.match(/^\/api\/artifacts\/[^/]+\/download$/)) {
    const provider = providerMap.get(url.searchParams.get("provider") ?? "gitlab");
    if (!provider || typeof provider.downloadArtifact !== "function") return writeJson(response, 409, { error: "This provider does not support artifact downloads" });
    const allowed=(admin(request)||process.env.ATLAS_ARTIFACT_GROUP&&request.auth?.groups?.includes(process.env.ATLAS_ARTIFACT_GROUP)) && (await getWorkspace()).artifacts.some(a=>a.native&&!a.expired&&(!a.expireAt||Date.parse(a.expireAt)>Date.now())&&a.downloadUrl===url.pathname+url.search);
    if(!allowed)return writeJson(response,403,{error:"Artifact outside provider inventory"});
    const item = { provider: provider.provider, projectId: url.searchParams.get("projectId"), jobId: url.searchParams.get("jobId"), artifactId: url.searchParams.get("artifactId"), buildNumber: url.searchParams.get("buildNumber"), artifactPath: url.searchParams.get("artifactPath") };
    if (!item.projectId || (!item.jobId && !item.artifactId)) return writeJson(response, 400, { error: "projectId and artifact identifier are required" });
    try {
      const artifact = await provider.downloadArtifact(item);
      response.writeHead(200, { "content-type": artifact.contentType, "content-disposition": "attachment; filename=artifact.zip", "cache-control": "no-store" });
      return response.end(artifact.bytes);
    } catch (error) {
      return writeJson(response, 502, { error: "Provider request failed" });
    }
  }
  if (request.method === "GET" && ["/api/workspace", "/api/dashboard", "/api/summary", "/api/providers/status", "/api/failure-clusters", "/api/groups", "/api/latest-pipelines", "/api/pipelines", "/api/projects", "/api/schedules", "/api/branches", "/api/jobs", "/api/artifacts"].includes(url.pathname)) {
    try {
      const pagedPipelines = url.pathname === "/api/pipelines" && ["provider","actor","project","from","to","snapshot", "page", "limit", "metric", "search", "sort", "status", "group", "branch", "trigger", "topic", "failedJob"].some((key) => url.searchParams.has(key));
      const requestedSnapshot = pagedPipelines ? url.searchParams.get("snapshot") : null;
      const retained = requestedSnapshot && pipelineSnapshots.get(requestedSnapshot);
      if (retained) {
        const page = pipelinePage(retained, url, requestedSnapshot);
        return page ? writeJson(response, 200, page) : writeJson(response, 400, { error: "Unknown pipeline metric filter" });
      }
      const workspace = await getWorkspace();
      if (url.pathname === "/api/workspace") return writeJson(response, 200, workspace);
      if (url.pathname === "/api/dashboard") return writeJson(response, 200, workspace.dashboard);
      if (url.pathname === "/api/summary") {
        const pipelineSnapshot = workspace.pipelineSnapshot;
        const firstPage = url.searchParams.has("includePipelines") ? pipelinePage(workspace.dashboard.pipelines, url, pipelineSnapshot) : undefined;
        if (firstPage === null) return writeJson(response, 400, { error: "Unknown pipeline metric filter" });
        return writeJson(response, 200, { metrics: workspace.dashboard.metrics, deploymentTimeline: workspace.dashboard.deploymentTimeline, failureClusters: workspace.dashboard.failureClusters, generatedAt: workspace.dashboard.generatedAt, providerErrors: workspace.providerErrors ?? [], pipelineSnapshot, firstPage, ...deliverySummary(workspace) });
      }
      if (pagedPipelines) {
        if (requestedSnapshot && requestedSnapshot !== workspace.pipelineSnapshot) return writeJson(response, 409, { error: "Pipeline data changed. Use Refresh to start from the latest snapshot." });
        const page = pipelinePage(workspace.dashboard.pipelines, url, workspace.pipelineSnapshot);
        return page ? writeJson(response, 200, page) : writeJson(response, 400, { error: "Unknown pipeline metric filter" });
      }
      if (url.pathname === "/api/providers/status") return writeJson(response, 200, { providers: workspace.providers ?? [], providerErrors: workspace.providerErrors ?? [], projects: workspace.projects.length, pipelines: workspace.dashboard.pipelines.length, generatedAt: workspace.dashboard.generatedAt });
      if (url.pathname === "/api/failure-clusters") return writeJson(response, 200, workspace.dashboard.failureClusters);
      const key = url.pathname.slice("/api/".length) === "latest-pipelines" ? "latestPipelines" : url.pathname.slice("/api/".length);
      let values = key === "pipelines" ? workspace.dashboard.pipelines : workspace[key];
      if (key === "jobs" && url.searchParams.has("pipelineId")) {
        const pipelineId = String(url.searchParams.get("pipelineId"));
        const projectId = url.searchParams.get("projectId");
        values = (values ?? []).filter((job) => {
          const jobPipelineId = job.pipelineId ?? job.pipeline_id ?? job.runId ?? job.run_id ?? job.buildNumber;
          return (!url.searchParams.has("provider")||job.provider===url.searchParams.get("provider")) && (!job.runKey || !url.searchParams.has("runKey") || job.runKey===url.searchParams.get("runKey")) && jobPipelineId !== undefined && String(jobPipelineId) === pipelineId && (!projectId || String(job.projectId ?? "") === String(projectId));
        });
      }
      return writeJson(response, 200, url.searchParams.has("page") || url.searchParams.has("limit") ? pageOf(values ?? [], url) : (values ?? []));
    } catch (error) {
      log("error", "workspace_request_failed", { path: url.pathname, classification: error.classification ?? "workspace_error", status: error.status ?? null, message: "Refresh failed" });
      return writeJson(response, 502, { error: "Unable to read provider workspace", detail: "Check provider and database connectivity", classification: error.classification ?? "workspace_error", status: error.status ?? null });
    }
  }
  if (request.method === "POST" && url.pathname === "/api/simulate") {
    if(!canSimulate || !request.headers["content-type"]?.startsWith("application/json"))return writeJson(response,403,{error:"Enable simulation in a dedicated demo instance"});
    const body=await readBody(request);
    if(body.reset===true){await history.resetDemo();return writeJson(response,200,{reset:true});}
    if(!/^[a-z0-9._-]{1,64}$/.test(body.provider))return writeJson(response,400,{error:"Invalid provider"});
    const raw={...body,pipeline:{...body.pipeline,id:body.pipeline?.id||randomUUID()}};
    const workspace=adapter(body.provider).normalize(raw,true);
    await history.accept(workspace,randomUUID());
    return writeJson(response,201,{pipeline:workspace.dashboard.pipelines[0],dashboard:(await getWorkspace()).dashboard});
  }
  if(url.pathname==="/api/actions" || /^\/api\/(pipelines\/(start|[^/]+\/(retry|cancel))|schedules\/[^/]+\/(play|take-ownership))$/.test(url.pathname)){
    const operator=admin(request)||Boolean(process.env.ATLAS_OPERATOR_GROUP&&request.auth?.groups?.includes(process.env.ATLAS_OPERATOR_GROUP));
    const ctx={env:process.env,operator,db:history.pool,enabled:!apiReadOnly&&!hideWriteActions,demo,actor:request.auth?.user||"admin-token-"+hash(request.headers["x-atlas-admin"]||"").slice(0,12)};
    if(request.method==="GET"&&url.searchParams.has("audit")){
      if(!operator||!history.pool)return writeJson(response,403,{error:"Operator access and PostgreSQL required"});
      const rows=(await history.pool.query("SELECT data,code FROM atlas_actions ORDER BY data->>'at' DESC LIMIT 50")).rows;
      return writeJson(response,200,{rows});
    }
    if(request.method==="GET"){
      const kind=url.searchParams.get("kind");
      const row=locate(await getWorkspace(),kind,url.searchParams.get("id"));
      return writeJson(response,200,row?capability(row,kind,ctx):{actions:[],reason:"Record is missing or ambiguous. Refresh the inventory."});
    }
    if(!operator||!ctx.enabled||demo||!history.pool)return writeJson(response,403,{error:"Provider writes require an authorized operator, an enabled connection and PostgreSQL."});
    if(request.method!=="POST"||!/^application\/json(?:;|$)/i.test(request.headers["content-type"]||"")||request.headers["sec-fetch-site"]==="cross-site")return writeJson(response,400,{error:"Same-origin JSON required"});
    const body=await readBody(request);
    if(url.pathname!=="/api/actions"){
      const [,,type,id,action]=url.pathname.split("/");
      const kind=type==="schedules"?"schedule":"run";
      const ws=await getWorkspace();
      const rows=(kind==="schedule"?ws.schedules:ws.dashboard.pipelines).filter(r=>r.provider===(body.provider||"gitlab")&&String(r.projectId)===String(body.projectId)&&
       (id==="start"?r.branch===body.branch:String(kind==="schedule"?r.scheduleId:r.pipelineId)===decodeURIComponent(id)));
      if(!rows.length||action==="take-ownership")return writeJson(response,409,{error:"Unsupported action or missing synchronized record."});
      Object.assign(body,{kind,id:rows[0].id,op:id==="start"?"trigger":action==="play"&&rows[0].provider==="github"?"dispatch":action,inputs:body.variables??{},key:request.headers["idempotency-key"]});
    }
    if(body.confirm!==true)return writeJson(response,400,{error:"Explicit confirmation required."});
    const row=locate(await getWorkspace(),body.kind,body.id);
    if(!row)return writeJson(response,409,{error:"Refresh to select a unique synchronized record."});
    const [code,result]=await execute(ctx,row,body);
    if(code===202&&!result.replayed){workspaceCache=null;await history.pool.query("UPDATE atlas_meta SET revision=revision+1 WHERE id=1");}
    return writeJson(response,code,result);
  }
  return null;
}

const server = http.createServer(async (request, response) => {
  const started=performance.now();
  response.on("finish",()=>{stats.requests++;stats.ms+=performance.now()-started;});
  response.setHeader("x-request-id",randomUUID());
  let url;
  try {url=new URL(request.url??"/","http://localhost");} catch{return writeJson(response,400,{error:"Invalid URL"});}
  const routePath = routeBasePath && (url.pathname === routeBasePath || url.pathname.startsWith(`${routeBasePath}/`)) ? (url.pathname.slice(routeBasePath.length) || "/") : url.pathname;
  const routeUrl = new URL(url);
  routeUrl.pathname = routePath;
  response.setHeader("x-frame-options", "DENY");
  if(routePath==="/" || routePath==="/index.html")response.setHeader("Content-Security-Policy","default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; style-src 'self' 'unsafe-inline'");
  response.setHeader("referrer-policy", "no-referrer");
  try {
    const authHandled = await auth.handle(request, response, routeUrl);
    if (authHandled !== false) return authHandled;
    const principal = await auth.resolve(request, response);
    request.auth = principal;
    if (auth.required && !principal && !auth.isPublicPath(routePath) && routePath!=="/api/ready" && !/^\/api\/(ingest|webhooks)\//.test(routePath)) return auth.requireLogin(request, response, routePath);
    if (routePath.startsWith("/api/") || routePath === "/metrics/prometheus" || routePath === "/health") {
      const handled = await handleApi(request, response, routeUrl);
      if (handled !== null) return handled;
    }
    if (request.method === "GET") return serveStatic(response, routePath);
    return writeJson(response, 405, { error: "Method not allowed" });
  } catch (error) {
    return writeJson(response,error.status===413?413:400,{error:error.status===413?"Payload too large":"Request failed. Check input and service health."});
  }
});

server.listen(port, "0.0.0.0", () => log("info", "server_started", { port: server.address().port, version, mode: remoteEnabled ? "providers" : "demo", providers: providers.map((provider) => provider.provider), basePath: routeBasePath || "/" }));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
