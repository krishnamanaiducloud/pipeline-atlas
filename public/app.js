const state = { workspace: null, config: null, auth: null, view: "overview", search: "", status: "all", metricFilter: "", group: "", branch: "", trigger: "", topic: "", failedJob: "", sortKey: "updatedAt", sortDirection: "desc", selected: null, selectedRow: null, detailJobs: [], detailJobsKey: null, detailJobsLoading: false, notice: "", pagination: {}, riskAlerts: [], policyBlocks: [], deliveryControls: [], favorites: new Set(JSON.parse(sessionStorage.getItem("pipeline-atlas-favorites") ?? "[]")), pinned: new Set(JSON.parse(sessionStorage.getItem("pipeline-atlas-pinned-pipelines") ?? "[]")) };
const $ = (id) => document.getElementById(id);
const basePath = document.querySelector('meta[name="base-path"]')?.content ?? "";
const apiUrl = (path) => `${basePath}${path}`;
const isPipelineView = () => ["overview", "pipelines"].includes(state.view);
const pipelineFilters = ["provider","project","actor","from","to","search", "status", "group", "branch", "trigger", "topic", "failedJob"];
const filterFields = { provider:"provider-filter",project:"project-filter",actor:"actor-filter",from:"from-filter",to:"to-filter", search: "search", status: "status-filter", group: "group-filter", branch: "branch-filter", trigger: "trigger-filter", topic: "topic-filter", failedJob: "failed-job-filter" };
const metricLabels = {duration:"completed runs with positive duration", success: "successful CI runs", running: "active CI runs", failed: "failed CI runs", risk: "high-risk pipelines", blocked: "policy-blocked pipelines", deployments: "deployment runs", "change-failed": "pipelines with failed production deployments" };
let pipelineRequest = null;
let workspaceRequest = null;
let filterTimer;
let pipelineQueryDirty = false;
let browseRevision = 0;

function pipelineParams(page = 1) {
  const params = new URLSearchParams({ page, limit: 100, metric: state.metricFilter, sort: state.sortKey, direction: state.sortDirection });
  for (const filter of pipelineFilters) if (state[filter] && state[filter] !== "all") params.set(filter, state[filter]);
  return params;
}

function resetFilters() {
  for (const filter of pipelineFilters) {
    state[filter] = filter === "status" ? "all" : "";
    $(filterFields[filter]).value = state[filter];
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[character]));
}

function formatDuration(seconds) {
  const value = Math.round(Number(seconds ?? 0));
  return value < 60 ? `${value}s` : `${Math.floor(value / 60)}m ${value % 60}s`;
}

function formatBytes(bytes) {
  const value = Number(bytes ?? 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(value) {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function timeAgo(value) {
  if (!value) return "-";
  const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

function statusBadge(status) { return `<span class="status ${escapeHtml(status)}">${escapeHtml(status)}</span>`; }
function riskBadge(risk) { return `<span class="risk ${escapeHtml(risk?.level ?? "low")}">${escapeHtml(risk?.score ?? 0)} · ${escapeHtml(risk?.level ?? "low")}</span>`; }

function collectionForView(workspace, key) {
  if (key === "pipelines") return workspace?.dashboard?.pipelines ?? [];
  return Array.isArray(workspace?.[key]) ? workspace[key] : [];
}

function pipelineIdentity(row) {
  if(row?.id)return String(row.id);
  return `${row?.provider ?? ""}:${row?.projectId ?? ""}:${row?.pipelineId ?? row?.id ?? ""}`;
}

function jobBelongsToPipeline(job, pipeline) {
  if(job.provider&&pipeline.provider&&job.provider!==pipeline.provider)return false;
  if (job.runKey && job.runKey!==pipeline.id) return false;
  const jobPipelineId = job?.pipelineId ?? job?.pipeline_id ?? job?.runId ?? job?.run_id ?? job?.buildNumber;
  const pipelineId = pipeline?.pipelineId ?? pipeline?.id;
  if (jobPipelineId === undefined || pipelineId === undefined || String(jobPipelineId) !== String(pipelineId)) return false;
  return !job?.projectId || !pipeline?.projectId || String(job.projectId) === String(pipeline.projectId);
}

function renderAuth() {
  const greeting = $("greeting");
  const hour = new Date().getHours();
  const salutation = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const username = state.auth?.principal?.user;
  if (greeting) greeting.textContent = username === undefined || username === null || String(username).trim() === "" ? `${salutation}, welcome` : `${salutation}, ${username}`;
  const target = $("auth-actions");
  if (!target) return;
  if (state.auth?.authenticated) {
    target.innerHTML = `<span class="user-pill" title="Signed-in identity">${escapeHtml(state.auth.principal.user)}</span><button class="ghost-button" data-auth-action="logout">Sign out</button>`;
    return;
  }
  if (!state.config?.auth?.enabled) { target.textContent = ""; return; }
  const loginUrls = state.auth?.loginUrls ?? {};
  const labels = { openshift: "OpenShift", oidc: "SSO" };
  target.innerHTML = (state.auth?.providers ?? Object.keys(loginUrls)).map((provider) => `<a class="ghost-button" href="${escapeHtml(loginUrls[provider] ?? apiUrl(`/oauth/start?provider=${provider}`))}">Sign in with ${labels[provider] ?? escapeHtml(provider)}</a>`).join("");
}

const viewDefinitions = {
  failures:{label:"Risk clusters",key:"clusters",columns:["signature","count","projects","guidance"]},
  latest: { label: "Latest pipelines", key: "latestPipelines", columns: ["provider", "project", "group", "branch", "source","actor","commit","durationSec", "status", "risk", "startedAt"] },
  pipelines: { label: "Pipelines", key: "pipelines", columns: ["provider", "project", "group", "branch", "source","actor","commit", "status", "risk", "durationSec", "startedAt"] },
  schedules: { label: "Schedules", key: "schedules", columns: ["provider", "project", "description", "ref", "cron","timezone","lastRunAt", "active", "nextRunAt", "lastPipelineStatus"] },
  projects: { label: "Projects", key: "projects", columns: ["provider", "name", "namespace", "topics", "defaultBranch","owner","health","successRate", "visibility", "lastActivityAt"] },
  favorites: { label: "Favorites", key: "projects", columns: ["provider", "name", "namespace", "topics", "defaultBranch","owner","health","successRate", "visibility", "lastActivityAt"] },
  branches: { label: "Branches", key: "branches", columns: ["provider", "project", "name", "commit", "pipelineStatus","failureStreak", "updatedAt"] },
  jobs: { label: "Jobs", key: "jobs", columns: ["provider", "project", "name", "stage", "status", "durationSec", "runner","attempt","dependencies","failureReason", "startedAt"] },
  artifacts: { label: "Artifacts", key: "artifacts", columns: ["provider", "project", "job", "filename", "sizeBytes","digest","pipelineId", "expireAt"] }
};

const columnLabels = {signature:"Failure",count:"Runs",projects:"Projects",guidance:"Next check",actor:"Actor",timezone:"Time zone",lastRunAt:"Last run",owner:"Owner",health:"Latest",successRate:"Pass rate",failureStreak:"Failure streak",attempt:"Attempt",dependencies:"Depends on",failureReason:"Reason",digest:"Digest",pipelineId:"Run", provider: "Provider", project: "Project", group: "Group", branch: "Branch", source: "Trigger", status: "Status", risk: "Risk", durationSec: "Duration", startedAt: "Started", description: "Description", ref: "Ref", cron: "Cron", active: "Active", nextRunAt: "Next run", lastPipelineStatus: "Last pipeline", name: "Name", namespace: "Namespace", topics: "Topics", defaultBranch: "Default branch", visibility: "Visibility", commit: "Commit", pipelineStatus: "Pipeline", updatedAt: "Updated", stage: "Stage", runner: "Runner", job: "Job", filename: "File", sizeBytes: "Size", expireAt: "Expires" };

function currentRows() {
  if (!state.workspace) return [];
  const definition = viewDefinitions[state.view];
  const rows = definition ? collectionForView(state.workspace, definition.key) : collectionForView(state.workspace, "pipelines");
  if (isPipelineView()) return rows;
  const query = state.search.trim().toLowerCase();
  return [...rows].filter((row) => {
    const text = Object.values(row).join(" ").toLowerCase();
    const date=String(row.startedAt||row.createdAt||row.updatedAt||row.lastRunAt||row.lastActivityAt||"").slice(0,10);
    if((state.from||state.to)&&(!date||state.from&&date<state.from||state.to&&date>state.to))return false;
    const statusMatch = state.status === "all" || row.status === state.status || row.pipelineStatus === state.status || String(row.active) === state.status;
    const groupMatch = !state.group || String(row.group ?? row.namespace ?? state.workspace.projects.find(p=>sameProject(row,p))?.group ?? "").toLowerCase().includes(state.group.toLowerCase());
    const branchMatch = !state.branch || String(row.branch ?? row.ref ?? (state.view==="branches"?row.name:"")).toLowerCase().includes(state.branch.toLowerCase());
    const triggerMatch = !state.trigger || String(row.source ?? row.cron ?? "").toLowerCase().includes(state.trigger.toLowerCase());
    const topicMatch = !state.topic || (Array.isArray(row.topics) && row.topics.join(" ").toLowerCase().includes(state.topic.toLowerCase()));
    const failedJobMatch = !state.failedJob || (row.failedJobs ?? []).some((job) => `${job.name} ${job.status}`.toLowerCase().includes(state.failedJob.toLowerCase()));
    const favoriteMatch = state.view !== "favorites" || state.favorites.has(String(row.id));
    return ["provider","project","actor"].every(k=>!state[k]||String(row[k]??(k==="project"?row.name:"")).toLowerCase().includes(state[k].toLowerCase())) && statusMatch && groupMatch && branchMatch && triggerMatch && topicMatch && failedJobMatch && favoriteMatch && (!query || text.includes(query));
  }).sort((a, b) => {
    const left = a[state.sortKey] ?? "";
    const right = b[state.sortKey] ?? "";
    const comparison = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
    return state.sortDirection === "asc" ? comparison : -comparison;
  });
}

function renderMetrics(metrics) {
  const percent = (value) => Number.isFinite(value) ? `${value}%` : "N/A";
  const active = Number(metrics.active ?? 0);
  const riskAlerts = Number(metrics.riskAlerts ?? 0);
  const medianDuration = Number(metrics.medianDurationSec ?? 0);
  $("success-rate").textContent = percent(metrics.successRate);
  $("success-rate-note").textContent = `${metrics.successful} of ${metrics.decisive} pass/fail CI runs`;
  $("pipeline-failure-rate").textContent = percent(metrics.pipelineFailureRate);
  $("pipeline-failure-note").textContent = `${metrics.failed} of ${metrics.decisive} pass/fail CI runs`;
  $("active-count").textContent = String(active);
  $("risk-count").textContent = String(riskAlerts);
  $("median-cycle").textContent = medianDuration > 0 ? formatDuration(medianDuration) : "N/A";
  $("nav-alert-count").textContent = String(riskAlerts);
  const dora = metrics.dora ?? {};
  $("dora-deployments").textContent = metrics.deployedPipelines;
  $("dora-failure-rate").textContent = percent(dora.changeFailureRate);
  $("dora-failure-note").textContent = dora.deploymentFrequency === 0
    ? "No production deployment evidence"
    : `${dora.changeFailures} required intervention · ${dora.knownOutcomes}/${dora.deploymentFrequency} outcomes known`;
  if ($("policy-blocked")) $("policy-blocked").textContent = metrics.policyBlocked ?? 0;
  if ($("sync-summary")) $("sync-summary").textContent = `${metrics.total} pipeline${metrics.total === 1 ? "" : "s"} synchronized`;
}

function renderRiskAlerts() {
  const target = $("risk-alerts-strip");
  if (!target) return;
  target.innerHTML = state.riskAlerts.length
    ? state.riskAlerts.slice(0, 3).map((pipeline) => `<button class="risk-alert-card" data-risk-id="${escapeHtml(pipeline.id)}"><span class="risk-alert-score">${escapeHtml(pipeline.risk?.score ?? 0)}</span><span><b>${escapeHtml(pipeline.project)}</b><small>${escapeHtml(pipeline.risk?.reasons?.[0] ?? "High delivery risk")}</small></span><span class="risk-alert-arrow">→</span></button>`).join("")
    : `<div class="risk-clear"><span>✓</span><b>No high-risk pipelines in this snapshot</b></div>`;
}

function renderDeliveryControls() {
  const target = $("delivery-controls");
  if (!target) return;
  target.innerHTML = state.deliveryControls.length
    ? state.deliveryControls.map((control) => `<div class="control-row"><span><b>${escapeHtml(control.label)}</b><small>${escapeHtml(control.detail)}</small></span><span class="control-count ${control.count ? "attention" : "clear"}">${escapeHtml(control.count)} <em>${control.enabled ? "active" : "off"}</em></span></div>`).join("")
    : `<div class="control-empty">No policy controls were returned by the server.</div>`;
  if ($("controls-subtitle")) {
    const blocked = state.workspace?.dashboard?.metrics?.policyBlocked ?? 0;
    $("controls-subtitle").textContent = blocked ? `${blocked} promotion decision${blocked === 1 ? "" : "s"} need attention.` : "All promotion gates are clear.";
  }
}

function renderTimeline() {
  const timeline = state.workspace?.dashboard?.deploymentTimeline ?? [];
  if (!$("deployment-timeline")) return;
  $("deployment-timeline").innerHTML = timeline.length ? timeline.map((item) => `<button class="timeline-item entity" data-timeline="${escapeHtml(item.runKey)}"><span class="timeline-dot ${escapeHtml(item.status)}"></span><span><b>${escapeHtml(item.project)}</b><small>${escapeHtml(item.provider ?? "")} · ${formatDate(item.deployedAt)} · ${escapeHtml(item.commit ?? "")}</small></span><span class="timeline-owner">${escapeHtml(item.owner ?? "")}</span></button>`).join("") : `<p class="metric-note">No deployment events available.</p>`;
}

function renderCell(row, key) {
  if(key==="cron" && typeof row.cron==="string"){
    const m=/^(\d+) (\d+) [*] [*] ([*]|1-5)$/.exec(row.cron);
    if(m)return escapeHtml((m[3]==="*"?"Daily":"Weekdays")+" at "+m[2].padStart(2,"0")+":"+m[1].padStart(2,"0")+" ("+row.cron+")");
  }
  if (key==="lastRunAt")return formatDate(row[key]);
  if (key === "provider") return `<span class="provider-badge ${escapeHtml(row.provider ?? "demo")}">${escapeHtml(row.providerLabel ?? row.provider ?? "Demo")}</span>`;
  if (key === "topics") return escapeHtml((row[key] ?? []).join(", "));
  if (key === "status" || key === "pipelineStatus" || key === "lastPipelineStatus") return statusBadge(row[key]);
  if (key === "risk") return riskBadge(row.risk);
  if (key === "durationSec") return formatDuration(row[key]);
  if (["startedAt", "updatedAt", "lastActivityAt", "nextRunAt", "expireAt"].includes(key)) return formatDate(row[key]);
  if (key === "active") return row.active==null?"Unknown":row.active ? `<span class="status success">active</span>` : `<span class="status canceled">paused</span>`;
  if (key === "sizeBytes") return formatBytes(row[key]);
  return escapeHtml(row[key] ?? "-");
}

function renderTable() {
  const definition = viewDefinitions[state.view] ?? viewDefinitions.pipelines;
  const matching = currentRows();
  const rows=state.view==="artifacts"?matching.slice(0,state.artifactLimit||100):matching;
  const allRows = collectionForView(state.workspace, definition.key);
  const totalRows = isPipelineView()?(state.pagination[definition.key]?.total ?? allRows.length):matching.length;
  $("table-title").textContent = definition.label;
  $("clear-metric").hidden = !state.metricFilter;
  const loading = isPipelineView() && Boolean(pipelineRequest || filterTimer);
  $("table-subtitle").textContent = state.metricFilter ? `Showing ${metricLabels[state.metricFilter]}` : isPipelineView() ? "Synchronized pipeline runs" : definition.label;
  $("table-rows").setAttribute("aria-busy", String(loading));
  $("table-head").innerHTML = definition.columns.map((key) => `<th><button class="sort-button" data-sort="${key}">${columnLabels[key]} ${state.sortKey === key ? (state.sortDirection === "asc" ? "↑" : "↓") : "↕"}</button></th>`).join("") + "<th>Actions</th>";
  $("table-rows").innerHTML = rows.length ? rows.map((row) => {
    const action = ["projects","favorites"].includes(state.view) ? `<button class="row-action" data-action="favorite">${state.favorites.has(String(row.id)) ? "Unfavorite" : "Favorite"}</button>` : ["latest","pipelines"].includes(state.view)?`<button class="row-action" data-action="pin">${state.pinned.has(pipelineIdentity(row))?"Unpin":"Pin"}</button>`:"";
    return `<tr tabindex="0" aria-label="Open ${escapeHtml(titleOf(entityTypes[state.view],row))}" data-row-id="${escapeHtml(row.id)}" class="${state.selected === row.id ? "selected" : ""}">${definition.columns.map((key) => `<td>${entityCell(row,key)}</td>`).join("")}<td class="actions">${action}${'<button class="row-action" data-action="inspect">Details</button>'}</td></tr>`;
  }).join("") : `<tr><td colspan="${definition.columns.length + 1}">${loading ? "Loading pipelines…" : "No records match this view."}</td></tr>`;
  $("table-count").textContent = loading && !rows.length ? "Loading…" : `Showing ${rows.length} of ${totalRows}${isPipelineView() ? " matching pipelines" : ""}`;
  const loadMore = $("load-more-pipelines");
  if (loadMore) {
    const page = state.pagination.pipelines;
    loadMore.hidden = !page?.hasNext || !isPipelineView() || pipelineQueryDirty;
    loadMore.disabled = loading || Boolean(workspaceRequest);
    loadMore.textContent = loading ? "Loading…" : `Load ${Math.min(page?.limit ?? 0, Math.max(0, totalRows - rows.length))} more`;
  }
  $("more-artifacts").hidden=state.view!=="artifacts"||rows.length>=matching.length;
  $("audit").hidden=!state.config?.capabilities?.canAudit;
  const statuses = isPipelineView() ? Object.keys(state.workspace.dashboard.metrics.statusCounts) : [...new Set(allRows.flatMap((row) => [row.status, row.pipelineStatus].filter(Boolean)))];
  $("status-filter").innerHTML = `<option value="all">All statuses</option>${statuses.map((status) => `<option value="${escapeHtml(status)}">${escapeHtml(status)}</option>`).join("")}`;
  $("status-filter").value = state.status;
  const countBadges = isPipelineView() && !state.metricFilter && pipelineFilters.filter((key) => key !== "status").every((key) => !state[key]);
  const counts = state.workspace.dashboard.metrics.statusCounts;
  $("status-tabs").innerHTML = `<button class="status-tab ${state.status === "all" ? "active" : ""}" data-status-tab="all">All${countBadges ? ` <b>${state.workspace.dashboard.metrics.total}</b>` : ""}</button>${statuses.sort().map((status) => `<button class="status-tab ${state.status === status ? "active" : ""}" data-status-tab="${escapeHtml(status)}">${escapeHtml(status)}${countBadges ? ` <b>${counts[status]}</b>` : ""}</button>`).join("")}`;
  $("group-tabs").innerHTML = `<button class="status-tab ${!state.group ? "active" : ""}" data-group-tab="">All groups</button>${(state.workspace.groups ?? []).map((group) => `<button class="status-tab ${state.group === group.name ? "active" : ""}" data-group-tab="${escapeHtml(group.name)}">${escapeHtml(group.name)}</button>`).join("")}`;
}

function renderDetails() {
  const allPipelines = [...(state.workspace?.dashboard?.pipelines ?? []), ...(state.workspace?.latestPipelines ?? []), ...(state.riskAlerts ?? [])];
  const row = state.selectedRow && String(state.selectedRow.id) === String(state.selected)
    ? state.selectedRow
    : allPipelines.find((item) => String(item.id) === String(state.selected)) ?? allPipelines[0];
  if (!row) {
    $("detail-subtitle").textContent = "Select a pipeline to see its risk signals and policy decision.";
    $("detail-content").textContent = "";
    return;
  }
  $("detail-subtitle").textContent = `${row.project} · ${row.branch}`;
  const policyReasons = row.policy?.reasons ?? [];
  const reasons = [...(row.risk?.reasons ?? []), ...policyReasons.map((reason) => `Policy gate: ${reason}`)];
  const identity = pipelineIdentity(row);
  const jobs = state.detailJobsKey === identity ? state.detailJobs : (row.jobs ?? state.workspace?.jobs ?? []).filter((job) => jobBelongsToPipeline(job, row));
  const jobsMarkup = state.detailJobsLoading && state.detailJobsKey === identity
    ? `<p class="metric-note">Loading jobs for this pipeline...</p>`
    : jobs.length
      ? `<div class="detail-jobs" role="list">${jobs.map((job) => `<div class="detail-job" role="listitem"><div><button class="entity" data-related-job="${escapeHtml(job.id)}">${escapeHtml(job.name ?? job.job ?? "Job")}</button><small>${escapeHtml(job.stage ?? "pipeline")} · ${escapeHtml(job.runner ?? "runner")}</small></div><span>${statusBadge(job.status ?? "unknown")}</span><span>${formatDuration(job.durationSec)}</span></div>`).join("")}</div>`
      : `<p class="metric-note">No jobs were returned for this pipeline.</p>`;
  const deployments = (row.productionDeployments ?? []).map((deployment) => `<div class="trace-line"><div><b>${escapeHtml(deployment.id)}</b><small>${escapeHtml(formatDate(deployment.deployedAt))} · ${deployment.failed === true ? "Required intervention" : deployment.failed === false ? "No intervention required" : "Outcome pending"}</small></div></div>`).join("");
  const outcome = row.policy ? (row.policy.allowed ? "Passes Atlas policy" : "Blocked by Atlas policy") : "Policy decision unavailable";
  $("detail-content").innerHTML = `<div class="trace-detail"><div class="trace-score"><span>${escapeHtml(row.risk?.score ?? "—")} / 100</span><strong>${escapeHtml(row.risk?.level ?? "unrated")} risk</strong><small>${outcome}</small></div>${reasons.map((reason) => `<div class="trace-line"><span class="trace-bullet"></span><b>${escapeHtml(reason)}</b></div>`).join("")}<p class="recommendation">${escapeHtml(row.risk?.recommendation)}</p></div>`;
  $("detail-content").insertAdjacentHTML("beforeend", `<h4>Pipeline jobs <span class="detail-count">${jobs.length}</span></h4>${jobsMarkup}`);
  const formula=document.createElement("details");
  const summary=document.createElement("summary");summary.textContent="Scoring formula and run metadata";formula.append(summary);
  const explanation=document.createElement("p");
  explanation.textContent="Up to 100 points. Failure or timeout +30. Failed tests +5 each (max 25), flaky tests +5 each (max 15), critical findings +15 each, high findings +8 each (max 20), duration above 600 seconds +10, more than 25 files +5.";
  const meta=document.createElement("pre");meta.style.whiteSpace="pre-wrap";meta.style.overflowWrap="anywhere";meta.textContent=JSON.stringify({id:row.id,workflow:row.workflow,actor:row.actor,commit:row.sha??row.commit,attempt:row.attempt,ml:row.ml,metrics:row.metrics,parameters:row.parameters,environment:row.environment,correlationId:row.correlationId},null,2);
  formula.append(explanation,meta);$("detail-content").append(formula);
  if (deployments) $("detail-content").insertAdjacentHTML("beforeend", `<h4>Production deployments</h4>${deployments}`);
}

async function loadDetailJobs(row) {
  const identity = pipelineIdentity(row);
  const pipelineId = row.pipelineId ?? row.id;
  if (pipelineId === undefined || (state.detailJobsKey === identity && !state.detailJobsLoading)) return;
  state.detailJobsKey = identity;
  state.detailJobs = [];
  state.detailJobsLoading = true;
  renderDetails();
  try {
    const params = new URLSearchParams({ pipelineId: String(pipelineId), page: "1", limit: "100" });
    if(row.provider)params.set("provider",row.provider);params.set("runKey",row.id);
    if (row.projectId !== undefined) params.set("projectId", String(row.projectId));
    const response = await fetch(apiUrl(`/api/jobs?${params}`));
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "Unable to load pipeline jobs");
    const items=pageItems(payload);
    let next=payload;
    while(next.hasNext){
      params.set("page",Number(next.page)+1);
      next=await jsonRequest("/api/jobs?"+params);
      items.push(...next.items);
    }
    if (state.selectedRow && pipelineIdentity(state.selectedRow) === identity) state.detailJobs = items;
  } catch (error) {
    if (state.selectedRow && pipelineIdentity(state.selectedRow) === identity) state.notice = `Pipeline jobs unavailable: ${error.message}`;
  } finally {
    if (state.detailJobsKey === identity) {
      state.detailJobsLoading = false;
      renderDetails();
    }
  }
}

function renderClusters() {
  const clusters = state.workspace.dashboard.failureClusters;
  $("failure-clusters").innerHTML = clusters.length ? clusters.map((cluster) => `<button type="button" class="cluster" data-cluster="${escapeHtml(cluster.signature)}"><span class="cluster-icon">!</span><span><b>${escapeHtml(cluster.signature)}</b><small>${escapeHtml(cluster.projects.join(", "))}</small></span><span class="cluster-count">${cluster.count}x</span></button>`).join("") : `<p class="metric-note">No repeated failures detected.</p>`;
}

function render() {
  if (!state.workspace) return;
  renderAuth();
  const metrics=isPipelineView() && state.filtered ? state.filtered : state.workspace.dashboard.metrics;
  renderMetrics(metrics);
  $("extra-metrics").textContent=(isPipelineView()?"Matching runs":"Workspace runs")+" "+metrics.total+" · Failed projects "+(metrics.failedProjects??0)+" · Completed run p95 "+(metrics.p95DurationSec?formatDuration(metrics.p95DurationSec):"N/A")+" · Median queue "+(metrics.medianQueueSec!=null?formatDuration(metrics.medianQueueSec):"N/A");
  $("manage").hidden=!state.config?.capabilities?.admin;
  updateControls();
  renderRiskAlerts();
  renderDeliveryControls();
  renderTable();
  renderDetails();
  renderClusters();
  renderTimeline();
  document.querySelectorAll(".nav-link[data-view]").forEach((item) => {
    const active = item.dataset.view === state.view;
    item.classList.toggle("active", active);
    if (active) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
  document.querySelectorAll("[data-metric-filter]").forEach((item) => item.setAttribute("aria-pressed", String(item.dataset.metricFilter === state.metricFilter)));
  const syncedAt = state.workspace.dashboard.generatedAt;
  $("sync-time").dateTime = syncedAt;
  $("sync-time").textContent = `Last synced ${formatDate(syncedAt)}`;
  $("notice").textContent = state.notice;
  const health = $("provider-health");
  if (health) {
    const errors = state.workspace.providerErrors?.length ?? 0;
    health.innerHTML = `<span class="pulse"></span>${errors ? `Provider partial failure (${errors})` : state.config.mode==="demo"?"Synthetic demo":state.workspace.providers?.length?"Provider data":"No data sources"}`;
    health.classList.toggle("warning", Boolean(errors));
  }
  const syncState = $("sync-state");
  if (syncState) {
    const errors = state.workspace.providerErrors?.length ?? 0;
    syncState.innerHTML = `<span class="pulse"></span>${errors ? "Partial provider sync" : state.config.mode==="demo"?"Synthetic demo": "Provider snapshot"}`;
    syncState.classList.toggle("warning", Boolean(errors));
  }

  $("simulate-event").hidden = Boolean(state.config?.capabilities && !state.config.capabilities.canSimulate);
}

const pageItems = (payload) => Array.isArray(payload) ? payload : payload.items ?? [];
const pageInfo = (payload) => ({ page: payload.page ?? 1, limit: payload.limit ?? payload.length, total: payload.total ?? payload.length, hasNext: Boolean(payload.hasNext) });

function loadWorkspace() {
  if (workspaceRequest) return workspaceRequest;
  workspaceRequest = refreshWorkspace(browseRevision).finally(() => {
    workspaceRequest = null;
    render();
  });
  return workspaceRequest;
}

async function refreshWorkspace(revision) {
  const resourceNames = ["summary", "providers/status", "groups", "latest-pipelines", "projects", "schedules", "branches", "jobs", "artifacts"];
  const resourceLimit = (name) => name === "latest-pipelines" || name === "projects" ? 50 : 25;
  const summaryParams = isPipelineView() ? pipelineParams() : new URLSearchParams({ limit: 100 });
  summaryParams.set("includePipelines", "1");
  const responses = await Promise.all([fetch(apiUrl("/api/config")), fetch(apiUrl("/api/auth/session")), ...resourceNames.map((name) => fetch(apiUrl(name === "summary" ? `/api/summary?${summaryParams}` : `/api/${name}?page=1&limit=${resourceLimit(name)}`))) ]);
  const configResponse = responses[0];
  const authResponse = responses[1];
  const resourceResponses = responses.slice(2);
  for (const response of [configResponse, authResponse, ...resourceResponses]) {
    if (response.ok) continue;
    let payload = {};
    try { payload = await response.json(); } catch { /* keep the useful fallback */ }
    throw new Error(payload.error ?? "Unable to load provider data");
  }
  const config = await configResponse.json();
  const auth = await authResponse.json();
  const resourceValues = await Promise.all(resourceResponses.map((response) => response.json()));
  if (revision !== browseRevision) return;
  const [summary, providerStatus, groups, latestPipelines, projects, schedules, branches, jobs, artifacts] = resourceValues;
  const providerErrors = [...(summary.providerErrors ?? []), ...(providerStatus.providerErrors ?? [])];
  const uniqueProviderErrors = [...new Map(providerErrors.map((error) => [`${error.provider}:${error.projectId ?? ""}:${error.endpoint ?? ""}:${error.message ?? ""}`, error])).values()];
  for(const [index,resource] of resourceValues.entries()) {
    let page=resource;
    while(page.hasNext) {
      const response=await fetch(apiUrl("/api/"+resourceNames[index]+"?page="+(page.page+1)+"&limit="+page.limit));
      if(!response.ok)throw Error("Page unavailable. Refresh to retry.");
      page=await response.json();resource.items.push(...page.items);
    }
  }
  if (revision!==browseRevision)return;
  state.filtered=summary.firstPage.filtered;
  const workspace = {
    clusters:summary.failureClusters.map(c=>({...c,id:c.signature,guidance:"Count of failed runs with this signature. Inspect the affected job and commit."})),
    dashboard: {
      metrics: summary.metrics,
      deploymentTimeline: summary.deploymentTimeline ?? [],
      failureClusters: summary.failureClusters ?? [],
      generatedAt: summary.generatedAt,
      pipelines: pageItems(summary.firstPage)
    },
    groups: pageItems(groups),
    latestPipelines: pageItems(latestPipelines),
    projects: pageItems(projects),
    schedules: pageItems(schedules),
    branches: pageItems(branches),
    jobs: pageItems(jobs),
    artifacts: pageItems(artifacts),
    providers: providerStatus.providers ?? config.providers ?? [],
    providerErrors: uniqueProviderErrors
  };
  state.workspace = workspace;
  state.pipelineSnapshot = summary.pipelineSnapshot;
  state.pagination = Object.fromEntries(resourceNames.map((name, index) => [name.replace("latest-pipelines", "latestPipelines"), pageInfo(resourceValues[index])]));
  state.pagination.pipelines = pageInfo(summary.firstPage);
  pipelineQueryDirty = false;
  state.riskAlerts = summary.riskAlerts ?? [];
  state.policyBlocks = summary.policyBlocks ?? [];
  state.deliveryControls = summary.controls ?? [];
  if (!state.selected) state.selected = state.riskAlerts[0]?.id ?? state.workspace.dashboard.pipelines[0]?.id ?? null;
  state.selectedRow = state.workspace.dashboard.pipelines.find((item) => String(item.id) === String(state.selected)) ?? state.riskAlerts.find((item) => String(item.id) === String(state.selected)) ?? state.workspace.dashboard.pipelines[0] ?? state.riskAlerts[0] ?? null;
  state.config = config;
  state.auth = auth;
  state.favorites=new Set(JSON.parse(window.localStorage.getItem(storageKey("favorites"))??"[]"));
  state.notice = state.workspace.providerErrors.length ? `${state.workspace.providerErrors.length} provider request${state.workspace.providerErrors.length === 1 ? "" : "s"} failed; showing available data.` : "";
  const version = state.config.version ?? state.workspace.version;
  if (version) document.querySelector(".version").textContent = `v${version} · Pipeline Atlas`;
}

async function loadPipelinePage({ append = false } = {}) {
  if (!state.workspace || !isPipelineView()) return;
  const current = state.pagination.pipelines;
  if (append && (!current?.hasNext || pipelineRequest || workspaceRequest || pipelineQueryDirty)) return;
  pipelineRequest?.abort();
  const request = new AbortController();
  pipelineRequest = request;
  const params = pipelineParams(append ? current.page + 1 : 1);
  params.set("snapshot", state.pipelineSnapshot);
  const revision = ++browseRevision;
  renderTable();
  try {
    const response = await fetch(apiUrl(`/api/pipelines?${params}`), { signal: request.signal });
    const payload = await response.json();
    if (request.signal.aborted || revision !== browseRevision) return;
    if (!response.ok) throw new Error(payload.error ?? "Unable to load pipelines");
    const rows = state.workspace.dashboard.pipelines;
    const next = append ? [...rows, ...payload.items] : payload.items;
    if (new Set(next.map(({ id }) => id)).size !== next.length) throw new Error("Pipeline pages overlap. Use Refresh to start from the latest snapshot.");
    state.workspace.dashboard.pipelines = next;
    state.pagination.pipelines = pageInfo(payload); state.filtered=payload.filtered;
    pipelineQueryDirty = false;
    if (!append) {
      state.selected = payload.items[0]?.id;
      state.selectedRow = null;
    }
    state.notice = "";
  } catch (error) {
    if (!request.signal.aborted) state.notice = error.message;
  } finally {
    if (pipelineRequest === request) {
      pipelineRequest = null;
      render();
    }
  }
}

function clearPendingQuery() {
  clearTimeout(filterTimer);
  filterTimer = null;
  pipelineRequest?.abort();
  pipelineRequest = null;
  browseRevision++;
}

function queryChanged(debounce = false) {
  if (!state.workspace) return;
  state.artifactLimit=100;
  updateControls(); if (!isPipelineView()) return renderTable();
  clearPendingQuery();
  pipelineQueryDirty = true;
  state.workspace.dashboard.pipelines = [];
  state.pagination.pipelines = null;
  if (!debounce) return loadPipelinePage();
  filterTimer = setTimeout(() => {
    filterTimer = null;
    loadPipelinePage();
  }, 180);
  renderTable();
}

function selectMetricFilter(filter) {
  if (!state.workspace) return;
  if(!isPipelineView())resetFilters();
  state.metricFilter = filter;
  state.view = "pipelines";
  render();
  queryChanged();
  document.querySelector("#pipelines")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function performAction(row, action) {
  if (action === "favorite") {
    const key = String(row.id);
    state.favorites.has(key) ? state.favorites.delete(key) : state.favorites.add(key);
    window.localStorage.setItem(storageKey("favorites"), JSON.stringify([...state.favorites]));
    renderTable();
    return;
  }
  if (action === "pin") {
    const key = pipelineIdentity(row);
    state.pinned.has(key) ? state.pinned.delete(key) : state.pinned.add(key);
    sessionStorage.setItem("pipeline-atlas-pinned-pipelines", JSON.stringify([...state.pinned]));
    renderTable();
    return;
  }
}
document.addEventListener("keydown",e=>{
 if(e.target.matches?.("tr[data-row-id]")&&["Enter"," "].includes(e.key)){e.preventDefault();e.target.click();}
});
$("more-artifacts").onclick=()=>{state.artifactLimit=(state.artifactLimit||100)+100;renderTable();};
document.addEventListener("click", async (event) => {
  const authAction = event.target.closest("[data-auth-action]");
  if (authAction?.dataset.authAction === "logout") {
    event.preventDefault();
    const response = await fetch(apiUrl("/api/auth/logout"), { method: "POST" });
    const result = await response.json().catch(() => ({}));
    window.location.href = result.logoutUrl || apiUrl("/login");
    return;
  }
  const view = event.target.closest("[data-view]");
  if (view && state.workspace) {
    clearPendingQuery();
    resetFilters();
    event.preventDefault();
    state.view = view.dataset.view;
    window.history.replaceState(null,"",window.location.pathname+"#"+state.view);
    if(state.view!=="overview")$("pipelines").scrollIntoView({block:"start"});
    state.metricFilter = "";
    state.sortKey = "updatedAt";
    state.sortDirection = "desc";
    render();
    if (isPipelineView()) queryChanged();
    return;
  }
  const sort = event.target.closest("[data-sort]");
  if (sort) { state.sortDirection = state.sortKey === sort.dataset.sort && state.sortDirection === "asc" ? "desc" : "asc"; state.sortKey = sort.dataset.sort; queryChanged(); return; }
  const statusTab = event.target.closest("[data-status-tab]");
  if (statusTab) { state.status = statusTab.dataset.statusTab; queryChanged(); return; }
  const groupTab = event.target.closest("[data-group-tab]");
  if (groupTab) { state.group = groupTab.dataset.groupTab; $("group-filter").value = state.group; queryChanged(); return; }
  const metricCard = event.target.closest("[data-metric-filter]");
  if (metricCard) { selectMetricFilter(metricCard.dataset.metricFilter); return; }
  const riskCard = event.target.closest("[data-risk-id]");
  if (riskCard) {
    const item = state.riskAlerts.find((entry) => String(entry.id) === String(riskCard.dataset.riskId));
    if (item) {
      state.selected = item.id;
      state.selectedRow = item;
      state.detailJobsKey = null;
      state.detailJobs = [];
      loadDetailJobs(item);
      renderDetails();
    }
    $("controls")?.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  const timeline=event.target.closest("[data-timeline]");
  if(timeline)return inspect({runKey:timeline.dataset.timeline},"run","deployment");
  const cluster=event.target.closest("[data-cluster]");
  if(cluster)return inspect(state.workspace.clusters.find(c=>c.signature===cluster.dataset.cluster),"cluster");
  const related=event.target.closest("[data-related-job]");
  if(related){
    const job=[...state.detailJobs,...state.workspace.jobs].find(j=>j.id===related.dataset.relatedJob);
    if(job)return inspect(job,"job");
  }
  if(event.target.closest("a"))return;
  const row = event.target.closest("[data-row-id]");
  if (!row) return;
  const item = currentRows()[Array.from(row.parentElement.rows||row.parentElement.children).indexOf(row)];
  if(String(item?.id)!==row.dataset.rowId)return;
  if (!item) return;
  const action = event.target.closest("[data-action]");
  if (action && action.dataset.action !== "inspect") {
    event.stopPropagation();
    try { await performAction(item, action.dataset.action); } catch (error) { state.notice = error.message; render(); }
    return;
  }
  const type=entityTypes[state.view];
  const target=event.target.closest("[data-open]")?.dataset.open??type;
  if(type!=="run"||target!=="run")return inspect(item,target,type);
  if (isPipelineView() || state.view === "latest") {
    state.selected = item.id;
    state.selectedRow = item;
    state.detailJobsKey = null;
    state.detailJobs = [];
    state.detailJobsLoading = false;
    document.querySelector("tr.selected")?.classList.remove("selected");
    row.classList.add("selected");
    renderDetails();
    loadDetailJobs(item);
    inspect(item,"run");
  }
});

for (const [filter, id] of Object.entries(filterFields)) {
  $(id).addEventListener(filter === "status" ? "change" : "input", (event) => {
    state[filter] = event.target.value;
    queryChanged(filter !== "status");
  });
}
$("refresh").addEventListener("click", async () => {
  clearPendingQuery();
  try {
    if (workspaceRequest) await workspaceRequest.catch(() => {});
    await loadWorkspace();
  } catch (error) {
    state.notice = error.message;
    render();
  }
});
$("load-more-pipelines").addEventListener("click", () => loadPipelinePage({ append: true }));
$("clear-metric").addEventListener("click", () => {
  state.metricFilter = "";
  render();
  queryChanged();
});

function safeLink(value) {
  if (typeof value!=="string")return false;
  if(/^\/api\/artifacts\/[^/?#\\]+\/download\?/.test(value))return [...new URL(value,window.location.origin).searchParams.keys()].every(k=>["provider","projectId","jobId","buildNumber","artifactId","artifactPath"].includes(k));
  try {const u=new URL(value);return u.protocol==="https:"&&!u.username&&!u.password&&!u.search&&!u.hash&&!/\s|\\/.test(value);} catch{return false;}
}
const storageKey = key=>JSON.stringify([basePath,state.auth?.principal?.provider,state.auth?.principal?.user,key]);
const saved=()=>JSON.parse(window.localStorage.getItem(storageKey("views"))??"[]");
function updateControls() {
  const params=pipelineParams();
  params.delete("limit");params.delete("page");
  window.history.replaceState(null,"",window.location.pathname+"?"+params+"#"+state.view);
  $("chips").innerHTML=pipelineFilters.filter(k=>state[k]&&state[k]!=="all").map(k=>'<button class="ghost-button" data-remove="'+k+'">'+k+' · '+escapeHtml(state[k])+' ×</button>').join("");
  const views=saved();
  $("saved").innerHTML='<option value="">Open saved view…</option>'+views.map((v,i)=>'<option value="'+i+'">'+escapeHtml(v.name)+'</option>').join("");
  $("remove-view").disabled=!views.some(v=>v.href===window.location.href);
  $("remove-view").title=$("remove-view").disabled?"Save this view before removing it.":"Remove saved view";
}
$("chips").onclick=e=>{const k=e.target.dataset.remove;if(k){state[k]=k==="status"?"all":"";$(filterFields[k]).value=state[k];queryChanged();}};
$("save-view").onclick=()=>{
  const views=saved().filter(v=>v.href!==window.location.href);
  views.push({href:window.location.href,name:state.view+" · "+(pipelineFilters.map(k=>state[k]).filter(v=>v&&v!=="all").join(" / ")||state.metricFilter||"All runs")});
  window.localStorage.setItem(storageKey("views"),JSON.stringify(views));updateControls();
};
$("remove-view").onclick=()=>{window.localStorage.setItem(storageKey("views"),JSON.stringify(saved().filter(v=>v.href!==window.location.href)));updateControls();};
$("saved").onchange=e=>{const v=saved()[e.target.value];if(v && new URL(v.href).origin===window.location.origin){window.history.replaceState(null,'',v.href);window.location.reload();}};
function restoreView(){
  const url=new URL(window.location.href);
  const view=url.hash.slice(1);state.view=Object.hasOwn(viewDefinitions,view)?view:"overview";
  resetFilters();
  for(const k of pipelineFilters)if(url.searchParams.has(k))$(filterFields[k]).value=state[k]=url.searchParams.get(k);
  state.sortKey=url.searchParams.get("sort")||"updatedAt";state.sortDirection=url.searchParams.get("direction")==="asc"?"asc":"desc";
  state.metricFilter=url.searchParams.get("metric")||"";
}
function showError(error){state.notice=error.message+" · Refresh to retry."; $("notice").textContent=state.notice;$("freshness").textContent="Refresh failed. Results may be stale.";}
async function exportRows(format){
  if(pipelineQueryDirty||pipelineRequest||workspaceRequest)throw Error("Wait for the current filter");
  const view=state.view;
  let rows=currentRows();
  if(isPipelineView()){
    const params=pipelineParams(); params.set("snapshot",state.pipelineSnapshot);
    rows=[];let page=1;
    for(;;){
      params.set("page",page++);
      const r=await fetch(apiUrl("/api/pipelines?"+params));
      if(!r.ok)throw Error("Snapshot expired");
      const result=await r.json();rows.push(...result.items);
      if(!result.hasNext){if(rows.length!==result.total)throw Error("Record count changed");break;}
    }
  }
  const cols=(viewDefinitions[view]??viewDefinitions.pipelines).columns;
  const quote=v=>{
    const value=typeof v==="object"?JSON.stringify(v):String(v??"");
    return '"'+(/^[\s]*[=+\-@]/.test(value)?"'":"")+value.replaceAll('"','""')+'"';
  };
  const data=format==="json"?JSON.stringify(rows):[cols.map(k=>columnLabels[k]),...rows.map(r=>cols.map(k=>r[k]))].map(line=>line.map(quote).join(",")).join("\r\n");
  const link=document.createElement("a");link.href=URL.createObjectURL(new Blob([data],{type:format==="json"?"application/json":"text/csv"}));
  link.download=view+"."+format;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}
for(const format of ["csv","json"])$("export-"+format).onclick=()=>exportRows(format).catch(showError);
let paused=false;
$("pause").onclick=()=>{paused=!paused;$("pause").textContent=paused?"Resume refresh":"Pause refresh";if(!paused)loadWorkspace().catch(showError);};
function theme(dark){document.documentElement.dataset.theme=dark?"dark":"light";$("theme").textContent=dark?"Light theme":"Dark theme";window.localStorage.setItem("atlas-theme",dark?"dark":"light");}
theme(window.localStorage.getItem("atlas-theme")==="dark");
$("theme").onclick=()=>theme(document.documentElement.dataset.theme!=="dark");
for(const el of document.querySelectorAll("[data-close]"))el.onclick=()=>el.closest("dialog").close();
async function jsonRequest(path,body) {
  const r=await fetch(apiUrl(path),body?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}:{});
  const result=await r.json();
  if(!r.ok)throw Error(result.error??"Unable to complete request");
  return result;
}
$("simulate-event").onclick=()=>$("simulation").showModal();
async function simulate(body){
  try{const created=await jsonRequest("/api/simulate",body);$("simulation").close();resetFilters();state.metricFilter="";state.view="pipelines";await loadWorkspace();if(created.pipeline)await inspect(created.pipeline,"run");}
  catch(e){$("simulation").querySelector('[role=status]').textContent=e.message;}
}
$("sim-form").onsubmit=e=>{
  e.preventDefault();const {provider,job,artifact,model,...pipeline}=Object.fromEntries(new FormData(e.target));
  simulate({provider,pipeline:{...pipeline,updatedAt:new Date().toISOString(),ml:{model},failureSignature:pipeline.status==="failed"?job:null},jobs:job?[{name:job,status:pipeline.status}]:[],artifacts:artifact?[{name:artifact,...(job?{job,jobId:0}:{})}]:[]});
};
$("reset-demo").onclick=()=>{if(window.confirm("Remove all simulation events from this demo?"))simulate({reset:true});};
async function manage(body){
  const status=$("providers").querySelector("[role=status]");
  try {
    if(body){
      const result=await jsonRequest("/api/admin/providers",body);
      status.textContent=result.error||"Completed · "+body.action;
    }
    const data=await jsonRequest("/api/admin/providers");
    $("references").innerHTML=data.references.map(r=>"<option>"+escapeHtml(r)+"</option>").join("");
    $("connection").querySelector("button").disabled=!data.references.length;
    $("connections").replaceChildren();
    if(!data.references.length)$("connections").textContent="No operator bindings configured. Configure ATLAS_BINDINGS first.";
    for(const r of data.sources){
      const div=document.createElement("div");
      div.textContent=[r.id,r.reference,r.enabled?"Enabled":"Disabled",r.lastSync||"No sync yet",r.error||"",String(r.events??0)+" events",r.checkpoint?"Cursor saved":""].join(" · ");
      for(const action of ["edit","test","sync","backfill","disable"]){
        const b=document.createElement("button");b.className="ghost-button";b.textContent=action;b.disabled=!r.enabled&&action!=="edit";if(b.disabled)b.title="Edit and enable the connection first.";
        b.onclick=()=>{if(action==="edit"){for(const k of ["id","reference","interval"])$("connection").elements.namedItem(k).value=r[k];}else manage({id:r.id,action});};div.append(b);
      }
      $("connections").append(div);
    }
    $("rejected").textContent=data.rejected.map(r=>[r.at,r.provider,r.id.slice(0,12),r.reason].join(" · ")).join("\n")||"No rejected events";
  }catch(e){status.textContent=e.message;}
}
$("manage").onclick=()=>{$("providers").showModal();manage();};
$("connection").onsubmit=e=>{e.preventDefault();const body=Object.fromEntries(new FormData(e.target));manage({...body,interval:Number(body.interval),action:"save"});};
setInterval(()=>{
  if($("record").open||paused||document.visibilityState!=="visible"||pipelineRequest||pipelineQueryDirty||state.pagination.pipelines?.page>1)return;
  loadWorkspace().catch(showError);
},30000);
setInterval(()=>{
  const age=(Date.now()-Date.parse(state.workspace?.dashboard.generatedAt))/1000;
  $("freshness").textContent=paused?"Refresh paused":age>90?"Snapshot is "+Math.floor(age)+" seconds old · Refresh to update.":"";
},1000);



// Drill into one consistent inventory, independent of the visible page and filters.
const esc=escapeHtml;
const entityTypes={overview:"run",pipelines:"run",latest:"run",projects:"project",favorites:"project",schedules:"schedule",jobs:"job",artifacts:"artifact",branches:"branch",failures:"cluster"};
const sameProject=(a,b)=>a.provider===b.provider&&String(a.providerProjectId??a.projectId??a.project??a.name)===String(b.providerProjectId??b.projectId??b.project??b.name);
const belongs=(child,run)=>sameProject(child,run)&&(child.runKey?child.runKey===run.id:String(child.pipelineId??child.buildNumber)===String(run.pipelineId??run.id));
const titleOf=(type,r)=>({run:(r.project||"Run")+" #"+(r.pipelineId??r.id)+" · "+r.status,job:r.name,branch:r.name,project:r.path||r.name,artifact:r.filename,schedule:r.description,cluster:r.signature})[type]||r.id;
function external(url,text){
 if(!safeLink(url)||url.startsWith("/"))return "";
 return '<a class="entity" rel="noopener noreferrer" target="_blank" href="'+esc(url)+'">'+esc(text)+' ↗</a>';
}
function entityCell(row,key){
 const type=entityTypes[state.view];
 const open=(label,target=type)=>'<button class="entity" data-open="'+target+'">'+esc(label)+'</button>';
 if(key==="provider"&&row.webUrl&&!row.simulated)return external(row.webUrl,row.providerLabel||row.provider)||renderCell(row,key);
 if(key==="project")return open(row.project,"project");
 if(key==="branch"&&row.branch)return open(row.branch,"branch");
 if(key==="name"||key==="filename"||key==="signature"||key==="description"||key==="pipelineId")return row[key]!=null?open(row[key],key==="pipelineId"?"run":type):"—";
 if(["actor","commit"].includes(key)&&row[key])return (!row.simulated&&external(row[key+"Url"],row[key]))||open(row[key],type==="branch"?"branch":"run");
 if(key==="job"&&row.job)return row.jobId==null?esc(row.job):open(row.job,"job");
 return renderCell(row,key);
}
let trail=[], inventory, generation=0;
const dialog=$("record");
const content=$("record-body");
function button(label,fn,cls="entity"){
 const el=document.createElement("button");el.type="button";el.className=cls;el.textContent=label;el.onclick=fn;return el;
}
function textBlock(el,tag,text,cls=""){
 const node=document.createElement(tag);node.className=cls;node.textContent=text;el.append(node);return node;
}
function recordScreen(title){
 $("record-title").textContent=title;
 content.replaceChildren();
 if(!dialog.open)dialog.showModal();
 dialog.scrollTop=0;
 $("record-title").focus({preventScroll:true});
}
dialog.addEventListener("close",()=>{generation++;trail=[];});
function findTarget(row,type,source,w){
 if(source===type)return row;
 if(type==="project")return w.projects.find(p=>sameProject(row,p));
 if(type==="branch")return w.branches.find(b=>sameProject(row,b)&&b.name===row.branch);
 if(type==="run")return w.dashboard.pipelines.find(r=>row.runKey?r.id===row.runKey:belongs(row,r));
 if(type==="job")return w.jobs.find(j=>sameProject(j,row)&&String(row.jobId)===String(j.jobId)&&(!row.runKey||row.runKey===j.runKey));
}
async function inspect(row,type,source=type){
 const ticket=++generation;
 trail=[];recordScreen("Loading details…");
 try{
  const ws=await jsonRequest("/api/workspace");
  if(ticket!==generation||!dialog.open)return;
  inventory=ws;
  const selected=findTarget(row,type,source,ws);
  if(!selected){recordScreen("Record unavailable");textBlock(content,"p","No linked "+type+" was synchronized for this record. Refresh or inspect the provider source.");return;}
  drill(type,selected);
 }catch(e){if(ticket===generation){recordScreen("Could not load details");textBlock(content,"p",e.message+" · Refresh and try again.");}}
}
function drill(type,r,back=false){
 if(!back){if(trail.length)trail.at(-1).scroll=dialog.scrollTop;trail.push({type,r});}
 const w=inventory;
 const all=w.dashboard.pipelines;
 const isCluster=type==="cluster";
 const runs=all.filter(x=>isCluster?x.failureSignature===r.signature&&["failed","timed_out"].includes(x.status):
 type==="run"?x.id===r.id&&x.provider===r.provider:
 ["job","artifact"].includes(type)?belongs(r,x):
 sameProject(r,x)&&(type!=="branch"||x.branch===r.name)&&(type!=="schedule"||(r.lastPipelineId!=null?String(x.pipelineId)===String(r.lastPipelineId):x.branch===r.ref)))
 .sort((a,b)=>Date.parse(b.updatedAt||b.startedAt)-Date.parse(a.updatedAt||a.startedAt));
 const run=runs[0];
 const linked=x=>runs.some(y=>belongs(x,y));
 const jobs=w.jobs.filter(j=>linked(j)&&(type!=="artifact"||(r.jobId!=null?String(r.jobId)===String(j.jobId??j.id):r.job===j.name)));
 const artifacts=w.artifacts.filter(a=>linked(a)&&(type!=="job"||(a.jobId!=null?String(a.jobId)===String(r.jobId??r.id):a.job===r.name)));
 const projects=w.projects.filter(x=>sameProject(x,r)||runs.some(y=>sameProject(x,y)));
 const branches=w.branches.filter(x=>type==="project"?sameProject(x,r):runs.some(y=>sameProject(x,y)&&x.name===y.branch));
 const title=titleOf(type,r);
 recordScreen(title);
 dialog.dataset.entity=type;dialog.dataset.id=r.id??r.signature;
 const header=textBlock(content,"div","","breadcrumbs");
 header.append(button(viewDefinitions[state.view]?.label||"Overview",()=>dialog.close()));
 trail.slice(0,-1).forEach(({type:t,r:item},i)=>{header.append(" › ",button(titleOf(t,item),()=>{trail.length=i+1;drill(t,item,true);}));});
 const simulated=state.config.mode==="demo"||r.simulated;
 textBlock(content,"p",[simulated?"Simulated data":"Synchronized data",type,r.provider,r.project,r.status||r.pipelineStatus].filter(Boolean).join(" · "),"eyebrow");
 const facts=textBlock(content,"dl","","facts");
 const fact=(label,value)=>{
  if(typeof value==="string"&&/^\d{4}-\d\d-\d\dT/.test(value)&&Number.isFinite(Date.parse(value)))value=new Date(value).toISOString().slice(0,19).replace("T"," ")+" UTC";
  textBlock(facts,"dt",label);textBlock(facts,"dd",value==null||value===""?"Not reported":typeof value==="object"?JSON.stringify(value):String(value));};
 const links=(title,kind,items)=>{
  if(!items.length)return;
  const box=textBlock(content,"section","","relations");textBlock(box,"h3",title+" · "+items.length);
  const list=textBlock(box,"div","","link-list");
  for(const item of items){
   const context=["branch","job","artifact","schedule"].includes(kind)?[item.project,item.pipelineId!=null?"#"+item.pipelineId:null,item.attempt!=null?"attempt "+item.attempt:null].filter(Boolean).join(" · "):"";
   list.append(button([context,titleOf(kind,item)].filter(Boolean).join(" · "),()=>drill(kind,item)));
  }
 };
 const source=(url,label)=>{const html=!simulated&&external(url,label);if(html)content.insertAdjacentHTML("beforeend",html+" ");return Boolean(html);};
 if(!isCluster&&!source(r.webUrl,"Open provider "+type))textBlock(content,"p",simulated?"Simulation has no external provider page.":"Provider page unavailable. No safe source URL was synchronized.","hint");
 if(type==="run"){
  fact("Run",r.pipelineId??r.id);fact("Workflow",r.workflow);fact("Ref",r.branch);fact("Commit",r.sha||r.commit);fact("Actor",r.actor);fact("Attempt",r.attempt);fact("Duration",formatDuration(r.durationSec));fact("Risk",r.risk?.reasons?.join(" · ")||"No recorded risk signals");
  source(r.commitUrl,"Commit");source(r.actorUrl,"Actor");source(r.securityEvidence,"Security evidence");
 }
 if(type==="branch"){
  fact("Failure streak",r.failureStreak);fact("Commit",r.sha||r.commit);fact("Last update",r.updatedAt);
  source(r.commitUrl,"Commit");
  const matches=runs.filter(x=>r.sha?x.sha===r.sha:r.commit&&x.commit===r.commit);
  if(matches.length)links(r.sha?"Runs at this commit":"Matching commit prefixes","run",matches);
  else textBlock(content,"p","No run was synchronized for the displayed commit. Other branch runs are listed below.");
 }
 if(type==="project"){fact("Path",r.path);fact("Owner",r.owner);fact("Latest result",r.health);fact("Pass rate",r.successRate);}
 if(type==="schedule"){
  fact("Ref",r.ref);fact("Schedule",r.cron);fact("Time zone",r.timezone);fact("Last run",r.lastRunAt);fact("Next run",r.active===false?"Paused":r.nextRunAt||"Provider has not supplied a next run time.");
  if(r.lastPipelineId&&!run)textBlock(content,"p","The last run is outside synchronized history.");
  if(!r.lastPipelineId)textBlock(content,"p","Last run ID unavailable. Runs below share this ref and may have other triggers.");
 }
 if(type==="job"){
  fact("Stage",r.stage);fact("Duration",formatDuration(r.durationSec));fact("Runner",r.runner);fact("Attempt",r.attempt);fact("Failure reason",r.failureReason);fact("Dependencies",r.dependencies?.join(", "));
  source(r.logUrl,"Job log");if(!r.logUrl&&!r.webUrl)textBlock(content,"p","Provider log URL unavailable.","hint");
  textBlock(content,"h3","Steps");
  if(!r.steps?.length)textBlock(content,"p","Step details were not provided.");
  for(const s of r.steps||[])textBlock(content,"p",[s.name,s.status,s.durationSec!=null?formatDuration(s.durationSec):null].filter(Boolean).join(" · "));
  const retries=jobs.filter(j=>j.name===r.name&&j.id!==r.id);
  if(!retries.length)textBlock(content,"p","No other attempts were synchronized for this job.");
  links("Other attempts","job",retries);
 }
 if(type==="artifact"){
  for(const k of ["kind","sizeBytes","digest","createdAt","expireAt","retention","job","registry","repository","tag","signed","signatureStatus","model","dataset","feature"])if(k in r||["kind","sizeBytes","digest","createdAt","expireAt","retention","job"].includes(k))fact(({kind:"Type",sizeBytes:"Bytes",createdAt:"Created",expireAt:"Expires",signatureStatus:"Signature status"})[k]||k,r[k]);
  fact("Branch",run?.branch||r.branch);
  if(run?.ml&&Object.keys(run.ml).length){fact("ML inputs",run.ml);fact("Metrics",run.metrics);}
  source(r.sbom,"SBOM");source(r.provenance,"Provenance");
  const reason=simulated?"Simulated artifact. No file was uploaded.":r.expired||r.expireAt&&Date.parse(r.expireAt)<=Date.now()?"Retention expired.":!safeLink(r.downloadUrl)?"No authorized file link was provided.":r.downloadUrl.startsWith("/")&&!state.config.capabilities.canDownload?"Download permission required.":"";
  if(reason)textBlock(content,"p","Download unavailable · "+reason,"hint");
  else if(r.downloadUrl.startsWith("/")){const a=textBlock(content,"a","Download artifact","entity");a.href=apiUrl(r.downloadUrl);}
  else source(r.downloadUrl,"Download with provider authorization");
 }
 if(isCluster){
  const times=runs.map(x=>Date.parse(x.updatedAt||x.startedAt)).filter(Number.isFinite);
  const recent=times.filter(t=>Date.now()-t<86400000).length,previous=times.filter(t=>Date.now()-t>=86400000&&Date.now()-t<172800000).length;
  fact("Severity",runs.length>=5?"High":runs.length>=2?"Repeated":"Isolated");
  fact("Evidence",runs.length+" failed or timed-out runs with this exact signature");
  fact("First seen",times.length?new Date(Math.min(...times)).toISOString():null);
  fact("Last seen",times.length?new Date(Math.max(...times)).toISOString():null);
  fact("Last 24 h / prior 24 h",recent+" / "+previous);
  fact("Providers",[...new Set(runs.map(x=>x.provider))].join(", "));
  const signals=[
    ["Flaky tests",x=>x.flakyTests>0],
    ["Queue waits above 60 s",x=>x.queueWaitSec>60],
    ["Failed scans",x=>x.scanStatus==="failed"],
    ["Reported ML drift",x=>x.ml?.drift===true||x.ml?.drift==="detected"],
    ["Explicitly unsigned images",x=>artifacts.some(a=>belongs(a,x)&&a.kind==="image"&&a.signed===false)],
    ["Reported missing artifacts",x=>x.artifactsMissing===true],
    ["Stale schedule reported",x=>x.scheduleStale===true]
  ];
  for(const [label,match]of signals){const n=runs.filter(match).length;if(n)fact(label,n+" affected runs");}
  textBlock(content,"p","One failure is isolated, two to four are repeated, five or more are high. Compare the failed job logs, commits and runners across the affected runs.");
 }
 if(["run","job","schedule"].includes(type))actionPanel(type,r,run);
 if(type!=="project")links("Projects","project",projects);
 if(type!=="branch")links("Branches","branch",branches);
 if(type!=="run")links(type==="schedule"&&r.lastPipelineId?"Last run":"Runs","run",runs);
 if(type!=="job")links("Jobs","job",jobs);
 if(type!=="artifact")links("Artifacts","artifact",artifacts);
 if(type==="project"||type==="branch")links("Schedules","schedule",w.schedules.filter(s=>sameProject(r,s)&&(type==="project"||r.name===s.ref)));
 if(!isCluster)links("Risk clusters","cluster",w.dashboard.failureClusters.filter(c=>runs.some(y=>y.failureSignature===c.signature)));
 if(back)dialog.scrollTop=trail.at(-1).scroll||0;
}
async function actionPanel(kind,row,run){
 const panel=textBlock(content,"section","","commands");
 textBlock(panel,"h3","Provider actions");
 const status=textBlock(panel,"p","Checking access…","hint");
 try{
  const rules=await jsonRequest("/api/actions?"+new URLSearchParams({kind,id:row.id}));
  if(!rules.actions.length){
   status.textContent=rules.reason;
   const disabled=button(kind==="schedule"?"Trigger":"Rerun / cancel",null,"ghost-button");disabled.disabled=true;disabled.title=rules.reason;panel.append(disabled);return;
  }
  status.textContent="Review a request before sending it.";
  for(const rule of rules.actions){
   panel.append(button(rule.label,()=>{
    const form=textBlock(panel,"form","","confirm");
    panel.querySelectorAll("button").forEach(b=>b.hidden=true);
    textBlock(form,"h4","Confirm · "+rule.label);
    textBlock(form,"p",[row.provider,row.projectId,"Run "+(row.pipelineId??"new"),row.ref||run?.branch,run?.sha||run?.commit,row.name||row.description].filter(Boolean).join(" · "));
    textBlock(form,"p",rule.effect+" This can deploy changes, interrupt work or incur compute charges.");
    for(const [key,choices] of Object.entries(rule.inputs)){
     const label=textBlock(form,"label",key);
     const select=textBlock(label,"select","");select.name=key;
     for(const choice of choices)textBlock(select,"option",choice).value=choice;
    }
    if(!Object.keys(rule.inputs).length)textBlock(form,"p","No additional parameters.");
    const key=crypto.randomUUID();
    const send=button("Confirm "+rule.label,async()=>{
     if(send.disabled)return;
     send.disabled=true;back.disabled=true;send.textContent="Submitting…";
     try{
      const result=await jsonRequest("/api/actions",{key,confirm:true,kind,id:row.id,op:rule.op,inputs:Object.fromEntries(new FormData(form))});
      form.remove();status.textContent="Provider accepted the request. Waiting for synchronization…";
      for(let i=0;i<6;i++){
       if(i)await new Promise(done=>setTimeout(done,2500));
       await loadWorkspace();
       if(!panel.isConnected||!dialog.open)return;
       const ws=await jsonRequest("/api/workspace");
       const next=ws.dashboard.pipelines.find(x=>x.native&&sameProject(row,x)&&result.runId&&String(x.pipelineId)===result.runId);
       if(next&&(String(result.runId)!==String(row.pipelineId)||next.attempt!==run?.attempt||next.status!==run?.status||next.updatedAt!==run?.updatedAt)){
         inventory=ws;status.textContent="Synchronized · ";status.append(button(titleOf("run",next),()=>drill("run",next)));return;
       }
      }
      status.textContent="Request accepted. Updated run not confirmed yet. Check the provider before retrying. ";
      status.append(button("Latest pipelines",()=>{dialog.close();document.querySelector('nav [data-view="latest"]').click();}));
     }catch(e){status.textContent=e.message+" Review the audit log before submitting another request.";form.remove();}
    },"primary-button");
    const back=button("Go back",()=>{form.remove();panel.querySelectorAll("button").forEach(b=>b.hidden=false);},"ghost-button");
    form.onsubmit=e=>e.preventDefault();form.append(send,back);back.focus();
   },"ghost-button"));
  }
 }catch(e){status.textContent="Actions unavailable. "+e.message;}
}
$("audit").onclick=async()=>{
 recordScreen("Provider action history");
 try{
  const {rows}=await jsonRequest("/api/actions?audit=1");
  if(!rows.length)textBlock(content,"p","No actions recorded.");
  for(const {data,code} of rows){
   const box=textBlock(content,"section","","relations");
   textBlock(box,"h3",[data.provider,data.project,data.op].join(" · "));
   textBlock(box,"p",[data.at,data.actor,"Original "+data.original,"HTTP "+(data.http??"unknown"),code===202?"Accepted":code?"Check provider":"Pending or interrupted",data.runId?"Run "+data.runId:""].filter(Boolean).join(" · "));
   textBlock(box,"small","Input hash "+data.inputHash);
   if(data.runId)box.append(button("Inspect run #"+data.runId,()=>inspect({provider:data.provider,projectId:data.project,pipelineId:data.runId},"run","audit")));
  }
 }catch(e){textBlock(content,"p",e.message);}
};

restoreView();
loadWorkspace().catch(showError);
