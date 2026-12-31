const state = { workspace: null, config: null, auth: null, view: "overview", search: "", status: "all", metricFilter: "", group: "", branch: "", trigger: "", topic: "", failedJob: "", sortKey: "updatedAt", sortDirection: "desc", selected: null, selectedRow: null, detailJobs: [], detailJobsKey: null, detailJobsLoading: false, notice: "", pagination: {}, riskAlerts: [], policyBlocks: [], deliveryControls: [], favorites: new Set(JSON.parse(sessionStorage.getItem("pipeline-atlas-favorites") ?? "[]")), pinned: new Set(JSON.parse(sessionStorage.getItem("pipeline-atlas-pinned-pipelines") ?? "[]")) };
const $ = (id) => document.getElementById(id);
const basePath = document.querySelector('meta[name="base-path"]')?.content ?? "";
const apiUrl = (path) => `${basePath}${path}`;
const isPipelineView = () => ["overview", "pipelines"].includes(state.view);
const pipelineFilters = ["provider","project","actor","from","to","search", "status", "group", "branch", "trigger", "topic", "failedJob"];
const filterFields = { provider:"provider-filter",project:"project-filter",actor:"actor-filter",from:"from-filter",to:"to-filter", search: "search", status: "status-filter", group: "group-filter", branch: "branch-filter", trigger: "trigger-filter", topic: "topic-filter", failedJob: "failed-job-filter" };
const metricLabels = { success: "successful CI runs", running: "active CI runs", failed: "failed CI runs", risk: "high-risk pipelines", blocked: "policy-blocked pipelines", deployments: "deployment runs", "change-failed": "pipelines with failed production deployments" };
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
    const statusMatch = state.status === "all" || row.status === state.status || row.pipelineStatus === state.status || String(row.active) === state.status;
    const groupMatch = !state.group || String(row.group ?? row.namespace ?? "").toLowerCase().includes(state.group.toLowerCase());
    const branchMatch = !state.branch || String(row.branch ?? row.ref ?? "").toLowerCase().includes(state.branch.toLowerCase());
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
  $("deployment-timeline").innerHTML = timeline.length ? timeline.map((item) => `<div class="timeline-item"><span class="timeline-dot ${escapeHtml(item.status)}"></span><span><b>${escapeHtml(item.project)}</b><small>${escapeHtml(item.provider ?? "")} · ${formatDate(item.deployedAt)} · ${escapeHtml(item.commit ?? "")}</small></span><span class="timeline-owner">${escapeHtml(item.owner ?? "")}</span></div>`).join("") : `<p class="metric-note">No deployment events available.</p>`;
}

function renderCell(row, key) {
  if(key==="cron" && typeof row.cron==="string"){
    const m=/^(\d+) (\d+) [*] [*] ([*]|1-5)$/.exec(row.cron);
    if(m)return escapeHtml((m[3]==="*"?"Daily":"Weekdays")+" at "+m[2].padStart(2,"0")+":"+m[1].padStart(2,"0")+" ("+row.cron+")");
  }
  if (key==="lastRunAt")return formatDate(row[key]);
  if (key === "provider") return `<span class="provider-badge ${escapeHtml(row.provider ?? "demo")}">${escapeHtml(row.providerLabel ?? row.provider ?? "Demo")}</span>`;
  if (key === "project") return safeLink(row.webUrl) ? `<a class="text-link" target="_blank" rel="noreferrer" href="${escapeHtml(row.webUrl)}"><strong>${escapeHtml(row.project ?? row.name)}</strong></a>` : `<strong>${escapeHtml(row.project ?? row.name)}</strong>`;
  if (key === "name" && safeLink(row.webUrl)) return `<a class="text-link" target="_blank" rel="noreferrer" href="${escapeHtml(row.webUrl)}">${escapeHtml(row[key])}</a>`;
  if (key === "topics") return escapeHtml((row[key] ?? []).join(", "));
  if (key === "status" || key === "pipelineStatus" || key === "lastPipelineStatus") return statusBadge(row[key]);
  if (key === "risk") return riskBadge(row.risk);
  if (key === "durationSec") return formatDuration(row[key]);
  if (["startedAt", "updatedAt", "lastActivityAt", "nextRunAt", "expireAt"].includes(key)) return formatDate(row[key]);
  if (key === "active") return row.active==null?"Unknown":row.active ? `<span class="status success">active</span>` : `<span class="status canceled">paused</span>`;
  if (key === "sizeBytes") return formatBytes(row[key]);
  if (key === "filename" && safeLink(row.downloadUrl)) return `<a class="text-link" href="${escapeHtml(row.downloadUrl.startsWith("/") ? apiUrl(row.downloadUrl) : row.downloadUrl)}">${escapeHtml(row[key])}</a>`;
  return escapeHtml(row[key] ?? "-");
}

function renderTable() {
  const definition = viewDefinitions[state.view] ?? viewDefinitions.pipelines;
  const rows = currentRows();
  const allRows = collectionForView(state.workspace, definition.key);
  const totalRows = isPipelineView()?(state.pagination[definition.key]?.total ?? allRows.length):rows.length;
  $("table-title").textContent = definition.label;
  $("clear-metric").hidden = !state.metricFilter;
  const loading = isPipelineView() && Boolean(pipelineRequest || filterTimer);
  $("table-subtitle").textContent = state.metricFilter ? `Showing ${metricLabels[state.metricFilter]}` : isPipelineView() ? "Synchronized pipeline runs" : definition.label;
  $("table-rows").setAttribute("aria-busy", String(loading));
  $("table-head").innerHTML = definition.columns.map((key) => `<th><button class="sort-button" data-sort="${key}">${columnLabels[key]} ${state.sortKey === key ? (state.sortDirection === "asc" ? "↑" : "↓") : "↕"}</button></th>`).join("") + "<th>Actions</th>";
  $("table-rows").innerHTML = rows.length ? rows.map((row) => {
    const writeVisible = !state.config?.hideWriteActions;
    const action = state.view === "projects" || state.view === "favorites" ? `<button class="row-action" data-action="favorite">${state.favorites.has(String(row.id)) ? "Unfavorite" : "Favorite"}</button>` : state.view === "pipelines" || state.view === "latest" ? `${writeVisible ? `<button class="row-action" data-action="retry">Retry</button><button class="row-action muted" data-action="cancel">Cancel</button>` : ""}<button class="row-action muted" data-action="pin">${state.pinned.has(String(row.pipelineId ?? row.id)) ? "Unpin" : "Pin"}</button>` : state.view === "schedules" ? (writeVisible ? `<button class="row-action" data-action="play">Run now</button>` : "") : "";
    return `<tr data-row-id="${escapeHtml(row.id)}" class="${state.selected === row.id ? "selected" : ""}">${definition.columns.map((key) => `<td>${renderCell(row, key)}</td>`).join("")}<td class="actions">${action}${'<button class="row-action muted" data-action="inspect">Details</button>'}</td></tr>`;
  }).join("") : `<tr><td colspan="${definition.columns.length + 1}">${loading ? "Loading pipelines…" : "No records match this view."}</td></tr>`;
  $("table-count").textContent = loading && !rows.length ? "Loading…" : `Showing ${rows.length} of ${totalRows}${isPipelineView() ? " matching pipelines" : ""}`;
  const loadMore = $("load-more-pipelines");
  if (loadMore) {
    const page = state.pagination.pipelines;
    loadMore.hidden = !page?.hasNext || !isPipelineView() || pipelineQueryDirty;
    loadMore.disabled = loading || Boolean(workspaceRequest);
    loadMore.textContent = loading ? "Loading…" : `Load ${Math.min(page?.limit ?? 0, Math.max(0, totalRows - rows.length))} more`;
  }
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
      ? `<div class="detail-jobs" role="list">${jobs.map((job) => `<div class="detail-job" role="listitem"><div><b>${escapeHtml(job.name ?? job.job ?? "Job")}</b><small>${escapeHtml(job.stage ?? "pipeline")} · ${escapeHtml(job.runner ?? "runner")}</small></div><span>${statusBadge(job.status ?? "unknown")}</span><span>${formatDuration(job.durationSec)}</span></div>`).join("")}</div>`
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
  $("failure-clusters").innerHTML = clusters.length ? clusters.map((cluster) => `<div class="cluster"><span class="cluster-icon">!</span><span><b>${escapeHtml(cluster.signature)}</b><small>${escapeHtml(cluster.projects.join(", "))}</small></span><span class="cluster-count">${cluster.count}x</span></div>`).join("") : `<p class="metric-note">No repeated failures detected.</p>`;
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
  $("start-pipeline").hidden = Boolean(!state.config?.capabilities?.canStartPipeline || state.config?.hideWriteActions || state.config?.readOnly);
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
  resetFilters();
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
    const key = String(row.pipelineId ?? row.id);
    state.pinned.has(key) ? state.pinned.delete(key) : state.pinned.add(key);
    sessionStorage.setItem("pipeline-atlas-pinned-pipelines", JSON.stringify([...state.pinned]));
    renderTable();
    return;
  }
  const isSchedule = state.view === "schedules";
  const endpoint = isSchedule ? `/api/schedules/${encodeURIComponent(row.scheduleId ?? row.id)}/${action === "play" ? "play" : "take-ownership"}` : `/api/pipelines/${encodeURIComponent(row.pipelineId ?? row.id)}/${action}`;
  const response = await fetch(apiUrl(endpoint), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: row.provider, projectId: row.projectId, pipelineId: row.pipelineId, scheduleId: row.scheduleId, ref: row.ref }) });
  let result = {};
  try { result = await response.json(); } catch { /* structured server errors are preferred, but never throw from the UI */ }
  state.notice = response.ok ? "Action submitted to the provider." : result.error ?? "Action unavailable in the current mode.";
  render();
  if (response.ok) await loadWorkspace();
}

async function startPipeline() {
  const project = (state.workspace?.projects ?? []).find((item) => item.provider === "gitlab");
  if (!project) { state.notice = "Start pipeline requires a configured GitLab project."; render(); return; }
  const branch = window.prompt("Branch or tag", project.defaultBranch ?? "main");
  if (!branch) return;
  const variableText = window.prompt("Pipeline variables as JSON", "{}");
  let variables = {};
  if (variableText) { try { variables = JSON.parse(variableText); } catch { state.notice = "Variables must be valid JSON."; render(); return; } }
  const response = await fetch(apiUrl("/api/pipelines/start"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "gitlab", projectId: project.providerProjectId ?? project.id, branch, variables }) });
  const result = await response.json();
  state.notice = response.ok ? "Pipeline created." : result.error ?? "Unable to create pipeline.";
  render();
  if (response.ok) await loadWorkspace();
}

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
  const row = event.target.closest("[data-row-id]");
  if (!row) return;
  const item = collectionForView(state.workspace, viewDefinitions[state.view]?.key ?? "pipelines").find((entry) => String(entry.id) === row.dataset.rowId);
  if (!item) return;
  const action = event.target.closest("[data-action]");
  if (action && action.dataset.action !== "inspect") {
    event.stopPropagation();
    try { await performAction(item, action.dataset.action); } catch (error) { state.notice = error.message; render(); }
    return;
  }
  if(!isPipelineView() && state.view!=="latest") {
    $("record-title").textContent=viewDefinitions[state.view].label+" · "+(item.name??item.project??item.signature??"Details");
    $("record-body").textContent=JSON.stringify(item,null,2);$("record").showModal();return;
  }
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
    if (action) $("controls").scrollIntoView({ block: "start" });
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

$("start-pipeline").addEventListener("click", () => startPipeline().catch((error) => { state.notice = error.message; render(); }));

function safeLink(value) {
  if (typeof value!=="string")return false;
  if(value.startsWith("/api/artifacts/")&&!value.includes("\\"))return true;
  try {const u=new URL(value);return u.protocol==="https:"&&!u.username&&!u.password;} catch{return false;}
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
  try{await jsonRequest("/api/simulate",body);$("simulation").close();resetFilters();state.metricFilter="";state.view="pipelines";await loadWorkspace();}
  catch(e){$("simulation").querySelector('[role=status]').textContent=e.message;}
}
$("sim-form").onsubmit=e=>{
  e.preventDefault();const {provider,job,artifact,model,...pipeline}=Object.fromEntries(new FormData(e.target));
  simulate({provider,pipeline:{...pipeline,updatedAt:new Date().toISOString(),ml:{model},failureSignature:pipeline.status==="failed"?job:null},jobs:job?[{name:job,status:pipeline.status}]:[],artifacts:artifact?[{name:artifact}]:[]});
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
        const b=document.createElement("button");b.className="ghost-button";b.textContent=action;b.disabled=!r.enabled&&action!=="edit";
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
  if(paused||document.visibilityState!=="visible"||pipelineRequest||pipelineQueryDirty||state.pagination.pipelines?.page>1)return;
  loadWorkspace().catch(showError);
},30000);
setInterval(()=>{
  const age=(Date.now()-Date.parse(state.workspace?.dashboard.generatedAt))/1000;
  $("freshness").textContent=paused?"Refresh paused":age>90?"Snapshot is "+Math.floor(age)+" seconds old · Refresh to update.":"";
},1000);
restoreView();
loadWorkspace().catch(showError);
