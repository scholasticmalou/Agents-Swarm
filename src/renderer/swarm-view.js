// 1vN Parallel Swarm Dashboard (Collapsible Per-Task Execution Tracks), Clickable Trace Inspector & Focus-Safe Incremental DOM Patching

import { IC } from "./assets.js";
import { esc, fmtDur, fmtTime, renderMarkdown } from "./markdown.js";

export const SWARM_STATUS_LABELS = {
  queued: "排队中",
  pending: "待执行",
  running: "运行中",
  review: "待验收",
  done: "已完成",
  blocked: "阻塞",
  error: "异常",
  aborted: "已中止",
};

export function renderTraceRowHtml(tr) {
  const hasDetail = Boolean(tr?.fullDetail && String(tr.fullDetail).trim());
  const itemAttr = tr?.itemId ? ` data-trace-item-id="${esc(tr.itemId)}"` : "";
  const titleHint = hasDetail ? "点击展开 / 收起完整命令与输出" : (tr?.detail || "");
  return `<div class="trace-row${hasDetail ? " has-detail" : ""}"${itemAttr}>
    <div class="trace-row-main" title="${esc(titleHint)}">
      ${hasDetail ? `<span class="trace-chev">▸</span>` : `<span class="trace-chev-pad"></span>`}
      <span class="trace-ts">${fmtTime(tr?.ts)}</span>
      <span class="trace-dot ${esc(tr?.state || "running")}"></span>
      <span class="trace-lbl">${esc(tr?.label || "")}</span>
      <span class="trace-det">${esc(tr?.detail || "")}</span>
    </div>
    ${hasDetail ? `<pre class="trace-full-detail">${esc(tr.fullDetail)}</pre>` : ""}
  </div>`;
}

export function renderLiveTraceCardHtml({ sess, roomWorkers, activeWorkers, getEngineLabel }) {
  if (!sess.leadRunning && activeWorkers.length === 0) return "";
  const liveTraces = sess.runInfo?.traces || [];
  return `<div class="live-trace-card" data-live-trace-card="1">
    <div class="live-trace-head">
      <span style="display:inline-flex;align-items:center;gap:7px;"><span class="spinner"></span>实时执行轨迹（点击命令可展开详情）</span>
      ${roomWorkers.length ? `<button class="btn btn-sm btn-ghost" id="btnJumpSwarm">打开蜂群看板 (${roomWorkers.length})</button>` : ""}
    </div>
    <div class="trace-list" data-trace-list="lead" ${liveTraces.length ? "" : 'style="display:none;"'}>
      ${liveTraces.slice(-18).map(renderTraceRowHtml).join("")}
    </div>
    ${roomWorkers.length ? `<div class="mini-workers-bar">${roomWorkers.slice(0, 6).map((w) => {
      const last = w.traces?.[w.traces.length - 1];
      const active = w.status === "running" || w.status === "queued";
      const engLabel = getEngineLabel ? getEngineLabel(w.engine) : w.engine;
      const slotTag = w.slotIndex ? ` #${w.slotIndex}` : "";
      return `<div class="mini-worker-chip" data-jump-swarm="1" data-mini-worker="${esc(w.id)}">${active ? '<span class="spinner"></span>' : `<span class="trace-dot ${esc(w.status)}"></span>`}${w.taskId ? `<span class="chip">${esc(w.taskId)}</span>` : ""}<strong>${esc(w.role)}</strong><span style="color:var(--text-2);">${esc(engLabel)}${slotTag}</span><span class="mini-worker-last" style="color:var(--text-2);font-family:var(--mono);font-size:10.5px;">${esc(last?.label || SWARM_STATUS_LABELS[w.status] || w.status)}</span></div>`;
    }).join("")}</div>` : ""}
  </div>`;
}

/**
 * Incrementally append or in-place replace a trace row without triggering a full renderAll().
 * Preserves user input focus, expanded trace details, cursor position, and scroll state.
 */
export function patchTraceDom({ targetKey, entry, replaceItemId, liveBannerText, miniWorkerId }) {
  const listEl = document.querySelector(`[data-trace-list="${CSS.escape(targetKey)}"]`);
  let patched = false;

  if (listEl) {
    listEl.style.display = "";
    const tmp = document.createElement("div");
    tmp.innerHTML = renderTraceRowHtml(entry);
    const nextRow = tmp.firstElementChild;

    if (nextRow) {
      const existing = replaceItemId
        ? listEl.querySelector(`[data-trace-item-id="${CSS.escape(replaceItemId)}"]`)
        : null;
      if (existing) {
        if (existing.classList.contains("expanded")) nextRow.classList.add("expanded");
        existing.replaceWith(nextRow);
      } else {
        listEl.appendChild(nextRow);
        const maxRows = Number(listEl.dataset.maxRows || 24);
        while (listEl.children.length > maxRows) {
          listEl.removeChild(listEl.firstElementChild);
        }
        listEl.scrollTop = listEl.scrollHeight;
      }
      patched = true;
    }
  }

  // Update step counter pill on collapsed/expanded execution track header
  if (targetKey && targetKey !== "lead") {
    const stepBadge = document.querySelector(`[data-track-steps="${CSS.escape(targetKey)}"]`);
    if (stepBadge && !replaceItemId) {
      const cur = Number.parseInt(stepBadge.dataset.stepCount || "0", 10) || 0;
      const next = cur + 1;
      stepBadge.dataset.stepCount = String(next);
      stepBadge.textContent = `${next} 步`;
    }
    const lastLbl = document.querySelector(`[data-track-last="${CSS.escape(targetKey)}"]`);
    if (lastLbl && entry?.label) {
      lastLbl.textContent = entry.detail ? `${entry.label} · ${entry.detail}` : entry.label;
    }
  }

  if (miniWorkerId) {
    const chipLast = document.querySelector(`[data-mini-worker="${CSS.escape(miniWorkerId)}"] .mini-worker-last`);
    if (chipLast && entry?.label) chipLast.textContent = entry.label;
  }

  if (liveBannerText) {
    const bannerTxt = document.querySelector("#liveBanner .live-banner-text");
    if (bannerTxt) bannerTxt.textContent = liveBannerText;
  }
  return patched;
}

/**
 * Tick all elapsed-seconds counters in-place (zero full DOM rebuilds).
 */
export function tickElapsedTimers() {
  const now = Date.now();
  document.querySelectorAll("[data-elapsed-start]").forEach((el) => {
    const start = Number(el.dataset.elapsedStart);
    if (!Number.isFinite(start) || start <= 0) return;
    const prefix = el.dataset.elapsedPrefix || "";
    el.textContent = `${prefix}${Math.max(0, Math.floor((now - start) / 1000))}s`;
  });
}

export function syncFanoutDraft(state) {
  document.querySelectorAll("#fanoutForm .fanout-row").forEach((row) => {
    const idx = Number(row.dataset.fidx);
    if (!state.fanoutDraft[idx]) return;
    state.fanoutDraft[idx].engine = row.querySelector(".fo-eng").value;
    state.fanoutDraft[idx].role = row.querySelector(".fo-role").value;
    state.fanoutDraft[idx].prompt = row.querySelector(".fo-prompt").value;
  });
}

function isTrackExpanded(w, state) {
  const isActive = w.status === "running" || w.status === "queued";
  if (isActive) {
    return !state.collapsedWorkerIds.has(w.id);
  }
  return state.expandedWorkerIds.has(w.id);
}

function setTrackExpanded(w, expanded, state) {
  const isActive = w.status === "running" || w.status === "queued";
  if (isActive) {
    if (expanded) state.collapsedWorkerIds.delete(w.id);
    else state.collapsedWorkerIds.add(w.id);
  } else {
    if (expanded) state.expandedWorkerIds.add(w.id);
    else state.expandedWorkerIds.delete(w.id);
  }
}

export function renderSwarmDashboard({
  sess,
  board,
  roomWorkers,
  timelineEl,
  state,
  getEngineLabel,
  getEngineIconHtml,
  getEngineThemeClasses,
  renderNativeSessionChip,
  bindNativeSessionChips,
  openRosterEditor,
  openDiffReview,
  renderAll,
}) {
  const roster = Array.isArray(sess.room?.roster) ? sess.room.roster : [];
  const activeCounts = {};
  for (const w of roomWorkers) {
    if (w.status === "running" || w.status === "queued") {
      activeCounts[w.engine] = (activeCounts[w.engine] || 0) + 1;
    }
  }
  const getEngName = (eng) => (getEngineLabel ? getEngineLabel(eng) : eng);
  const getEngBadgeClass = (eng) => (getEngineThemeClasses ? getEngineThemeClasses(eng).badge : "badge-custom");

  if (roster.length > 0) {
    const allowedSet = new Set(roster.map((r) => r.engine));
    for (const row of state.fanoutDraft) {
      if (!allowedSet.has(row.engine)) row.engine = roster[0].engine;
    }
  }

  // Map taskId -> latest worker for click-to-jump
  const taskToWorkerId = new Map();
  for (const w of roomWorkers) {
    if (w.taskId && !taskToWorkerId.has(w.taskId)) {
      taskToWorkerId.set(w.taskId, w.id);
    }
  }

  const tasksHtml = board.tasks && board.tasks.length > 0
    ? `<table class="board-table">
        <thead><tr><th style="width:54px;">ID</th><th>任务</th><th style="width:168px;">执行角色</th><th style="width:68px;">依赖</th><th style="width:92px;">状态</th><th>验收标准 / 进展</th></tr></thead>
        <tbody>${board.tasks.map((t) => {
          const engLabel = getEngName(t.ownerEngine);
          const deps = Array.isArray(t.dependsOn) && t.dependsOn.length ? t.dependsOn.join(", ") : "-";
          const linkedWid = taskToWorkerId.get(t.id) || "";
          return `<tr class="${linkedWid ? "clickable" : ""}" ${linkedWid ? `data-jump-wid="${esc(linkedWid)}" title="点击展开对应执行轨"` : ""}>
            <td style="font-family:var(--mono);font-weight:700;">${esc(t.id)}</td>
            <td style="font-weight:600;color:var(--text-0);">${esc(t.title)}</td>
            <td><span class="badge ${getEngBadgeClass(t.ownerEngine)}">${esc(engLabel)}${t.ownerRole ? ` · ${esc(t.ownerRole)}` : ""}</span></td>
            <td style="font-family:var(--mono);color:var(--text-2);">${esc(deps)}</td>
            <td><span class="st-pill st-${esc(t.status || "pending")}">${t.status === "running" ? '<span class="spinner"></span>' : ""}${SWARM_STATUS_LABELS[t.status] || t.status}</span></td>
            <td style="color:var(--text-2);">${esc(t.summary || t.acceptance || "-")}</td>
          </tr>`;
        }).join("")}</tbody>
      </table>`
    : roster.length === 0
      ? `<div style="padding:22px;text-align:center;color:var(--text-2);font-size:12px;">当前协作室处于<strong>单引擎模式</strong>（协作阵容为空）。点击右上角「配置协作阵容」添加部门后，即可开启 1vN 并行任务看板。</div>`
      : `<div style="padding:18px;text-align:center;color:var(--text-2);font-size:12px;">暂无拆解任务。向主控发送复杂需求后，任务看板会自动生成并持久化至 <code>communication/BOARD.md</code>；也可点击右上角「并行派单」手动向授权部门派出 Worker。</div>`;

  const quotaSummary = roster.length > 0
    ? roster.map((r) => `${getEngName(r.engine)} (${activeCounts[r.engine] || 0}/${r.maxInstances}${r.writeMode ? " · 可写" : " · 只读"})`).join("  |  ")
    : "单引擎模式 · 无协作部门";

  const fanoutHtml = roster.length > 0 ? `
    <div class="fanout-form ${state.fanoutOpen ? "open" : ""}" id="fanoutForm">
      <div style="font-size:11.5px;color:var(--text-1);font-weight:600;">手动向授权部门并行派单（严格校验部门上限：${esc(quotaSummary)}）</div>
      ${state.fanoutDraft.map((row, idx) => `
        <div class="fanout-row" data-fidx="${idx}">
          <select class="fo-eng">
            ${roster.map((r) => `<option value="${esc(r.engine)}" ${row.engine === r.engine ? "selected" : ""}>${esc(getEngName(r.engine))} (上限 ${r.maxInstances})</option>`).join("")}
          </select>
          <input type="text" class="fo-role" placeholder="小组角色名" value="${esc(row.role)}" />
          <input type="text" class="fo-prompt" placeholder="给这个 Worker 的独立子任务指令…" value="${esc(row.prompt)}" />
          <button class="btn btn-icon-sm fo-del" title="移除">${IC.close}</button>
        </div>`).join("")}
      <div style="display:flex;align-items:center;gap:6px;margin-top:2px;">
        <span style="font-size:11px;color:var(--text-2);white-space:nowrap;">验收门禁命令（可选）：</span>
        <input type="text" id="foVerifyCmd" placeholder="可写 Worker 完成后自动在隔离 Worktree 内执行，例如 npm test / pytest" value="${esc(state.fanoutVerifyCmd || sess.room?.verifyCommand || "")}" style="flex:1;height:28px;background:var(--bg-1);border:1px solid var(--border-strong);border-radius:7px;color:var(--text-0);padding:0 8px;font-family:var(--mono);font-size:11.5px;outline:none;" />
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:2px;">
        <button class="btn btn-sm" id="btnFoAdd">${IC.plus}<span>增加一个 Worker</span></button>
        <div style="display:flex;gap:6px;">
          <button class="btn btn-sm btn-ghost" id="btnFoCancel">取消</button>
          <button class="btn btn-sm btn-primary-agy" id="btnFoLaunch">${IC.send}<span>立即并行派出</span></button>
        </div>
      </div>
    </div>` : "";

  const tracksHtml = roomWorkers.length > 0
    ? `<div class="track-list">${roomWorkers.map((w) => {
        const engName = getEngName(w.engine);
        const iconHtml = getEngineIconHtml ? getEngineIconHtml(w.engine) : IC.cpu;
        const isActive = w.status === "running" || w.status === "queued";
        const expanded = isTrackExpanded(w, state);
        const elapsedHtml = w.status === "running" && w.startedAt
          ? `<span data-elapsed-start="${w.startedAt}" data-elapsed-prefix="">${Math.max(0, Math.floor((Date.now() - w.startedAt) / 1000))}s</span>`
          : w.durationMs != null
            ? fmtDur(w.durationMs)
            : "";
        const traces = w.traces || [];
        const stepCount = traces.length;
        const lastTrace = traces[traces.length - 1];
        const replyOpen = state.openReplyWorkerId === w.id;
        const savedReplyDraft = state.workerReplyDrafts[w.id] || "";
        const wt = w.worktree?.enabled ? w.worktree : null;
        const ds = wt?.diffSummary || null;
        const gate = wt?.gate || null;
        const slotPill = w.slotIndex
          ? `<span class="track-slot-pill" title="${w.reusedSlot ? "复用了该协作者槽位的原生上下文" : "常驻协作者槽位"}">${esc(engName)} #${w.slotIndex}${w.model ? ` · ${esc(w.model)}` : ""}${w.reusedSlot ? " ↺" : ""}</span>`
          : `<span class="chip">${esc(engName)}${w.model ? `/${esc(w.model)}` : ""}</span>`;

        const wtMiniHtml = wt
          ? `<span class="st-pill ${wt.status === "merged" ? "st-done" : wt.status === "discarded" ? "st-aborted" : "st-review"}">${wt.status === "merged" ? "已合并" : wt.status === "discarded" ? "已丢弃" : (ds ? `Δ${ds.fileCount}文件` : "Worktree")}</span>`
          : "";
        const gateMiniHtml = gate
          ? `<span class="st-pill ${gate.ok ? "st-done" : "st-error"}">${gate.ok ? "门禁✓" : "门禁✗"}</span>`
          : "";

        const wtStripHtml = wt
          ? `<div class="wt-strip">
              <div class="wt-strip-left">
                <span class="chip" title="独立 Git Worktree 分支">${esc(wt.branch || "worktree")}</span>
                <span class="st-pill ${wt.status === "merged" ? "st-done" : wt.status === "discarded" ? "st-aborted" : "st-review"}">${wt.status === "merged" ? "已合并" : wt.status === "discarded" ? "已丢弃" : "Worktree 隔离"}</span>
                ${ds ? `<span style="color:var(--text-1);">${ds.fileCount} 文件 <span class="diff-stat-add">+${ds.additions}</span> <span class="diff-stat-del">-${ds.deletions}</span></span>` : ""}
                ${gate ? `<span class="st-pill ${gate.ok ? "st-done" : "st-error"}">${gate.ok ? "门禁通过" : `门禁失败 (${gate.exitCode})`}</span>` : ""}
              </div>
              <button class="btn btn-sm btn-agy btn-wrk-diff" data-wid="${esc(w.id)}">${IC.layers}<span>${wt.status === "active" ? "Diff 审查 & 合并" : "查看变更"}</span></button>
            </div>`
          : "";

        const summaryPreview = lastTrace
          ? `${lastTrace.label}${lastTrace.detail ? ` · ${lastTrace.detail}` : ""}`
          : (w.lastResponse ? w.lastResponse.replace(/\s+/g, " ").slice(0, 72) : "");

        return `
          <div class="track-item ${isActive ? "running" : ""} ${expanded ? "expanded" : "collapsed"}" data-worker-lane="${esc(w.id)}">
            <div class="track-head" data-toggle-track="${esc(w.id)}">
              <div class="track-head-left">
                <span class="track-chevron">${expanded ? "▾" : "▸"}</span>
                <span class="st-pill st-${esc(w.status)}">${isActive ? '<span class="spinner"></span>' : ""}${SWARM_STATUS_LABELS[w.status] || w.status}</span>
                ${w.taskId ? `<span class="track-task-id">${esc(w.taskId)}</span>` : ""}
                <span class="track-role">${iconHtml}<span>${esc(w.role)}</span></span>
                ${slotPill}
                ${renderNativeSessionChip ? renderNativeSessionChip(w.engine, w.nativeSessionId) : ""}
                ${wtMiniHtml}${gateMiniHtml}
              </div>
              <div class="track-head-right">
                <span class="chip" data-track-steps="${esc(w.id)}" data-step-count="${stepCount}">${stepCount} 步</span>
                ${elapsedHtml ? `<span class="chip">${elapsedHtml}</span>` : ""}
                ${wt ? `<button class="btn btn-sm btn-agy btn-wrk-diff" data-wid="${esc(w.id)}" title="审查 Diff 并合并">Diff</button>` : ""}
                ${isActive
                  ? `<button class="btn btn-sm btn-danger btn-wrk-abort" data-wid="${esc(w.id)}">${IC.stop}<span>中止</span></button>`
                  : `<button class="btn btn-sm btn-wrk-reply-toggle" data-wid="${esc(w.id)}">追问</button>
                     <button class="btn btn-icon-sm btn-wrk-del" data-wid="${esc(w.id)}" title="删除此条执行轨记录">${IC.trash}</button>`}
              </div>
            </div>
            ${!expanded && summaryPreview ? `<div class="track-collapsed-sub" data-toggle-track="${esc(w.id)}" data-track-last="${esc(w.id)}">${esc(summaryPreview)}</div>` : ""}
            ${expanded ? `
              <div class="track-body">
                ${wtStripHtml}
                ${w.prompt ? `<div class="track-prompt-line"><span class="track-prompt-tag">派单指令</span><span class="track-prompt-text" title="${esc(w.prompt)}">${esc(w.prompt.replace(/\s+/g, " ").slice(0, 180))}${w.prompt.length > 180 ? "…" : ""}</span></div>` : ""}
                <div class="track-sec-hdr">
                  <span>执行轨迹（点击命令可展开完整参数与输出）</span>
                  <span style="font-family:var(--mono);font-size:10.5px;">共 ${stepCount} 步</span>
                </div>
                <div class="trace-list track-trace-list" data-trace-list="${esc(w.id)}" data-max-rows="60" ${traces.length ? "" : 'style="display:none;"'}>${traces.slice(-60).map(renderTraceRowHtml).join("")}</div>
                <div class="track-report-wrap">
                  <div class="track-sec-hdr"><span>汇报结果</span></div>
                  <div class="worker-lane-body md">${w.lastResponse ? renderMarkdown(w.lastResponse) : `<span style="color:var(--text-2);font-size:12px;">${w.status === "queued" ? "排队等待空闲并发槽位…" : "等待 Worker 汇报输出…"}</span>`}</div>
                </div>
                <div class="worker-reply-bar ${replyOpen ? "open" : ""}" data-rbar="${esc(w.id)}">
                  <input type="text" placeholder="基于该 Worker 原生上下文继续追问或返工…" data-rinput="${esc(w.id)}" value="${esc(savedReplyDraft)}" />
                  <button class="btn btn-sm btn-primary-agy btn-wrk-send-reply" data-wid="${esc(w.id)}">发送</button>
                </div>
              </div>` : ""}
          </div>`;
      }).join("")}</div>`
    : `<div style="padding:22px;text-align:center;color:var(--text-2);font-size:12px;">当前协作室还没有并行 Worker 执行轨。</div>`;

  timelineEl.innerHTML = `
    <div class="swarm-view">
      <section class="swarm-section">
        <div class="swarm-sec-head">
          <div class="swarm-sec-title">${IC.layers}<span>任务看板（Task Board）</span>${board.goal ? `<span style="font-weight:500;color:var(--text-2);font-size:12px;">· ${esc(board.goal)}</span>` : ""}</div>
          <div style="display:flex;gap:6px;">
            ${sess.isRoom ? `<button class="btn btn-sm" id="btnSwarmEditRoster">${IC.sliders}<span>配置协作阵容</span></button>` : ""}
            ${roster.length > 0 ? `<button class="btn btn-sm btn-agy" id="btnToggleFanout">${IC.plus}<span>并行派单</span></button>` : ""}
          </div>
        </div>
        ${fanoutHtml}
        ${tasksHtml}
      </section>
      <section class="swarm-section">
        <div class="swarm-sec-head">
          <div class="swarm-sec-title">${IC.cpu}<span>任务执行轨 (${roomWorkers.length})</span><span style="font-weight:400;color:var(--text-2);font-size:11px;">· 运行中自动展开，已完成按任务收拢</span></div>
          ${roomWorkers.length > 0 ? `<div style="display:flex;gap:6px;">
            <button class="btn btn-sm btn-ghost" id="btnExpandAllTracks">全部展开</button>
            <button class="btn btn-sm btn-ghost" id="btnCollapseAllTracks">全部收起</button>
          </div>` : ""}
        </div>
        ${tracksHtml}
      </section>
    </div>`;

  if (bindNativeSessionChips) bindNativeSessionChips(timelineEl);
  document.getElementById("btnSwarmEditRoster")?.addEventListener("click", () => { if (openRosterEditor && sess.room) openRosterEditor(sess.room); });
  document.getElementById("btnToggleFanout")?.addEventListener("click", () => { state.fanoutOpen = !state.fanoutOpen; renderAll(); });
  document.getElementById("btnFoCancel")?.addEventListener("click", () => { state.fanoutOpen = false; renderAll(); });
  document.getElementById("btnExpandAllTracks")?.addEventListener("click", () => {
    for (const w of roomWorkers) setTrackExpanded(w, true, state);
    renderAll();
  });
  document.getElementById("btnCollapseAllTracks")?.addEventListener("click", () => {
    for (const w of roomWorkers) setTrackExpanded(w, false, state);
    renderAll();
  });

  // Jump from Task Board row -> expand and scroll to execution track
  timelineEl.querySelectorAll("tr[data-jump-wid]").forEach((tr) => {
    tr.addEventListener("click", () => {
      const wid = tr.dataset.jumpWid;
      const w = roomWorkers.find((x) => x.id === wid);
      if (!w) return;
      setTrackExpanded(w, true, state);
      renderAll();
      setTimeout(() => {
        const el = timelineEl.querySelector(`[data-worker-lane="${CSS.escape(wid)}"]`);
        el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }, 30);
    });
  });

  // Toggle collapse/expand on track header click
  timelineEl.querySelectorAll("[data-toggle-track]").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target.closest("button, a, input, select")) return;
      const wid = el.dataset.toggleTrack;
      const w = roomWorkers.find((x) => x.id === wid);
      if (!w) return;
      setTrackExpanded(w, !isTrackExpanded(w, state), state);
      renderAll();
    });
  });

  document.getElementById("btnFoAdd")?.addEventListener("click", () => {
    syncFanoutDraft(state);
    const nextEng = roster[state.fanoutDraft.length % roster.length]?.engine || "codex";
    state.fanoutDraft.push({ engine: nextEng, role: `Worker ${state.fanoutDraft.length + 1}`, prompt: "" });
    renderAll();
  });
  timelineEl.querySelectorAll(".fo-del").forEach((b) => b.addEventListener("click", () => {
    syncFanoutDraft(state);
    const idx = Number(b.closest(".fanout-row").dataset.fidx);
    if (state.fanoutDraft.length > 1) { state.fanoutDraft.splice(idx, 1); renderAll(); }
  }));
  timelineEl.querySelectorAll("#fanoutForm input, #fanoutForm select").forEach((el) => {
    el.addEventListener("input", () => syncFanoutDraft(state));
    el.addEventListener("change", () => syncFanoutDraft(state));
  });
  document.getElementById("foVerifyCmd")?.addEventListener("input", (e) => {
    state.fanoutVerifyCmd = e.target.value;
  });
  document.getElementById("btnFoLaunch")?.addEventListener("click", async () => {
    syncFanoutDraft(state);
    const valid = state.fanoutDraft.filter((r) => r.prompt.trim());
    if (!valid.length) { alert("请至少为一个 Worker 填写任务指令。"); return; }
    const cwd = sess.room?.cwd || state.catalog.defaultCwd;
    const verifyCommand = (document.getElementById("foVerifyCmd")?.value || "").trim();
    const rosterMap = new Map(roster.map((r) => [r.engine, r]));
    const existingTasks = board.tasks || [];
    const baseNum = existingTasks.length;
    const newTasks = valid.map((v, i) => ({
      id: `T${baseNum + i + 1}`,
      title: v.prompt.slice(0, 48),
      owner_engine: v.engine,
      owner_role: v.role,
      verify_command: verifyCommand,
      status: "running",
    }));
    const workersPayload = valid.map((v, i) => {
      const dept = rosterMap.get(v.engine) || {};
      return {
        task_id: newTasks[i].id,
        engine: v.engine,
        role: v.role || `Worker ${i + 1}`,
        prompt: v.prompt.trim(),
        cwd,
        writeMode: Boolean(dept.writeMode),
        verifyCommand,
        model: dept.model || "",
        effort: dept.effort || "",
      };
    });
    const spawnResp = await fetch("/api/swarm/workers/spawn", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: sess.id, leadEngine: sess.lead, workers: workersPayload, wait: false }),
    });
    if (!spawnResp.ok) {
      const err = await spawnResp.json().catch(() => ({}));
      alert(err.error || "派单被严格阵容校验拒绝。");
      return;
    }
    await fetch("/api/swarm/board", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: sess.id, cwd, goal: board.goal || "并行蜂群任务", tasks: [...existingTasks, ...newTasks] }),
    });
    state.fanoutOpen = false;
    state.fanoutDraft.forEach((d) => (d.prompt = ""));
    renderAll();
  });

  timelineEl.querySelectorAll(".btn-wrk-diff").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (openDiffReview) openDiffReview(btn.dataset.wid);
    });
  });
  timelineEl.querySelectorAll(".btn-wrk-abort").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await fetch(`/api/swarm/workers/${encodeURIComponent(btn.dataset.wid)}/abort`, { method: "POST" });
    });
  });
  timelineEl.querySelectorAll(".btn-wrk-del").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const wid = btn.dataset.wid;
      if (!confirm("确认删除此条 Worker 执行轨记录？（不影响已归档的 communication/ 文件）")) return;
      const resp = await fetch(`/api/swarm/workers/${encodeURIComponent(wid)}`, { method: "DELETE" });
      if (resp.ok) {
        state.swarmWorkers = state.swarmWorkers.filter((x) => x.id !== wid);
        state.expandedWorkerIds.delete(wid);
        state.collapsedWorkerIds.delete(wid);
        renderAll();
      }
    });
  });
  timelineEl.querySelectorAll(".btn-wrk-reply-toggle").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const wid = btn.dataset.wid;
      const w = roomWorkers.find((x) => x.id === wid);
      if (w) setTrackExpanded(w, true, state);
      state.openReplyWorkerId = state.openReplyWorkerId === wid ? null : wid;
      renderAll();
      if (state.openReplyWorkerId) {
        timelineEl.querySelector(`[data-rinput="${CSS.escape(state.openReplyWorkerId)}"]`)?.focus();
      }
    });
  });
  timelineEl.querySelectorAll("[data-rinput]").forEach((inp) => {
    inp.addEventListener("input", () => {
      state.workerReplyDrafts[inp.dataset.rinput] = inp.value;
    });
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        timelineEl.querySelector(`.btn-wrk-send-reply[data-wid="${CSS.escape(inp.dataset.rinput)}"]`)?.click();
      }
    });
  });
  timelineEl.querySelectorAll(".btn-wrk-send-reply").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const wid = btn.dataset.wid;
      const inp = timelineEl.querySelector(`[data-rinput="${CSS.escape(wid)}"]`);
      const text = inp?.value.trim();
      if (!text) return;
      delete state.workerReplyDrafts[wid];
      state.openReplyWorkerId = null;
      renderAll();
      await fetch(`/api/swarm/workers/${encodeURIComponent(wid)}/reply`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: text, wait: false }),
      });
    });
  });
}
