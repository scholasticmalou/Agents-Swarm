// Agents Swarm Renderer Entry (Modular ESM + Focus-Safe Incremental Trace Updates)

import { IC, MASCOT_POSES, preloadMascotPoses } from "./assets.js";
import { initCommViewer } from "./comm-viewer.js";
import { initDiffReviewModal } from "./diff-modal.js";
import {
  codeBlockStore,
  computeClientUsage,
  esc,
  fmtDur,
  fmtTime,
  fmtTok,
  renderMarkdown,
  shortDirName,
} from "./markdown.js";
import { initRoomCreatorModal } from "./room-modal.js";
import { initSeminarCreatorModal } from "./seminar-modal.js";
import { renderSeminarStage } from "./seminar-view.js";
import {
  patchTraceDom,
  renderLiveTraceCardHtml,
  renderSwarmDashboard,
  tickElapsedTimers,
} from "./swarm-view.js";

const bridge = window.desktopBridge || null;

// Mount static button labels with clean monochrome SVG icons
document.getElementById("btnWake").innerHTML = IC.refresh;
document.getElementById("btnSettings").innerHTML = `${IC.settings}<span>设置</span>`;
document.getElementById("btnSettingsClose").innerHTML = IC.close;
document.getElementById("snavGeneral").innerHTML = `${IC.sliders}<span>常规与外观</span>`;
document.getElementById("snavCollab").innerHTML = `${IC.archive}<span>协作与存档</span>`;
document.getElementById("snavEngines").innerHTML = `${IC.cpu}<span>引擎与集群</span>`;
document.getElementById("snavExtensions").innerHTML = `${IC.puzzle}<span>扩展功能</span>`;
document.getElementById("btnCommLog").innerHTML = `${IC.archive}<span>打开记录</span>`;
document.getElementById("btnExport").innerHTML = `${IC.download}<span>导出 MD</span>`;
document.getElementById("btnClear").innerHTML = `${IC.trash}<span>清空日志</span>`;
document.getElementById("btnWakeSettings").innerHTML = `${IC.refresh}<span>重新扫描引擎与模型</span>`;
document.getElementById("btnOpenAdaptersDir").innerHTML = `${IC.external}<span>打开插件目录</span>`;
document.getElementById("btnNewRoleTpl").innerHTML = `${IC.plus}<span>新建模板</span>`;
document.getElementById("btnOpenRolesDir").innerHTML = `${IC.external}<span>打开 role/</span>`;
document.getElementById("btnNewRoom").innerHTML = `${IC.plus}<span>指挥室</span>`;
document.getElementById("btnNewSeminar").innerHTML = `${IC.plus}<span>研讨会</span>`;
document.getElementById("searchIconSlot").innerHTML = IC.search;
document.getElementById("btnJimiPat").innerHTML = `${IC.heart}<span>摸摸</span>`;
document.getElementById("btnJimiDetail").innerHTML = `${IC.chart}<span>用量</span>`;
document.getElementById("btnJimiReport").innerHTML = `${IC.activity}<span>播报</span>`;
document.getElementById("commModalTitle").innerHTML = `${IC.archive}<span>Agent 协作记录 (communication/)</span>`;
document.getElementById("btnCommPickDir").innerHTML = `${IC.folder}<span>切换项目</span>`;
document.getElementById("btnCommRefresh").innerHTML = `${IC.refresh}<span>刷新</span>`;
document.getElementById("btnCommOpenFolder").innerHTML = `${IC.external}<span>打开目录</span>`;
document.getElementById("btnCommClose").innerHTML = IC.close;
document.getElementById("btnCommCopy").innerHTML = `${IC.copy}<span>复制全文</span>`;

const state = {
  events: [],
  rooms: new Map(),
  seminars: new Map(),
  semMentions: {},
  activeRuns: {},
  engineStatus: null,
  adapters: [],
  userAdaptersDir: "",
  rolesDir: "",
  roleTemplates: [],
  editingRoleId: null,
  editingRoleDraft: null,
  catalog: { agyModels: [], codexModels: [], codexDefaultModel: "", defaultCwd: "", modelsByEngine: {} },
  selectedSessionId: null,
  activeView: "chat", // "chat" | "swarm"
  swarmBoards: {}, // roomId -> board
  swarmWorkers: [], // array of workers
  filter: "all",
  engineFilter: "all",
  search: "",
  collapsedCards: new Set(),
  expandedStepCards: new Set(),
  expandedWorkerIds: new Set(),
  collapsedWorkerIds: new Set(),
  openReplyWorkerId: null,
  workerReplyDrafts: {}, // workerId -> draft text
  composerDrafts: {}, // roomId -> draft text
  fanoutOpen: false,
  fanoutDraft: [
    { engine: "codex", role: "架构与边界审查", prompt: "" },
    { engine: "antigravity", role: "方案与实现建议", prompt: "" },
  ],
  configExpanded: localStorage.getItem("as_cfg_open") !== "0",
  theme: localStorage.getItem("as_theme") || localStorage.getItem("cb_theme") || "dark",
  surfaceStyle: localStorage.getItem("as_surface") || "workstation",
  jimiStyle: localStorage.getItem("as_jimi_style") || "jimi",
  gptStyle: localStorage.getItem("as_gpt_style") || "bailong",
  dshStyle: localStorage.getItem("as_dsh_style") || "dafeiyu",
  mascotOn: localStorage.getItem("as_mascot") !== "off",
  currentLead: "neutral",
  jimiPoseOverride: null,
  jimiPoseUntil: 0,
  jimiCustomLine: "",
  jimiCustomUntil: 0,
  jimiBubbleTimer: null,
  jimiAffection: Number.parseInt(localStorage.getItem("as_jimi_affection") || "0", 10) || 0,
  bailongAffection: Number.parseInt(localStorage.getItem("as_bailong_affection") || "0", 10) || 0,
  dafeiyuAffection: Number.parseInt(localStorage.getItem("as_dafeiyu_affection") || "0", 10) || 0,
};

preloadMascotPoses();

function isJimiFanartActive() { return state.jimiStyle === "jimi"; }
function isBailongActive() { return state.gptStyle === "bailong"; }
function isDafeiyuActive() { return state.dshStyle === "dafeiyu"; }
function getAgyShortName() { return isJimiFanartActive() ? "基米" : "Gemini"; }
function getGptShortName() { return isBailongActive() ? "白龙" : "GPT"; }
function getDshShortName() { return isDafeiyuActive() ? "大肥鱼" : "DeepSeek"; }
function getActiveAdapters() {
  const all = Array.isArray(state.adapters) ? state.adapters : [];
  const installedEnabled = all.filter((a) => a.enabled !== false && a.installed);
  if (installedEnabled.length > 0) return installedEnabled;
  const enabled = all.filter((a) => a.enabled !== false);
  return enabled.length > 0 ? enabled : all;
}
function getEngineLabel(eng) {
  if (eng === "antigravity") return getAgyShortName();
  if (eng === "codex") return getGptShortName();
  if (eng === "dsh") return getDshShortName();
  const a = (state.adapters || []).find((x) => x.id === eng);
  return a?.displayName || eng;
}
function getEngineIconHtml(eng) {
  if (eng === "antigravity") {
    return isJimiFanartActive()
      ? `<img class="avatar-xs" src="/icon_assets/jimi-avatar.png" alt=""/>`
      : `<img class="sparkle-ic" src="/icon_assets/gemini-sparkle-official.svg" alt=""/>`;
  }
  if (eng === "codex") {
    return isBailongActive()
      ? `<img class="avatar-xs" src="/icon_assets/bailong-avatar.png" alt=""/>`
      : `<img class="codex-ic" src="/icon_assets/codex-openai.svg" alt=""/>`;
  }
  if (eng === "dsh") {
    return isDafeiyuActive()
      ? `<img class="avatar-xs" src="/icon_assets/dafeiyu-avatar.png" alt=""/>`
      : `<img class="whale-ic" src="/icon_assets/dsh-whale.svg" alt=""/>`;
  }
  const a = (state.adapters || []).find((x) => x.id === eng);
  if (a?.iconUrl) {
    return `<img class="eng-icon-svg" src="${esc(a.iconUrl)}" alt=""/>`;
  }
  return IC.cpu;
}
function getNativeResumeCmd(eng, sid) {
  if (!sid) return "";
  if (eng === "antigravity") return `agy --resume ${sid}`;
  if (eng === "codex") return `codex resume ${sid}`;
  if (eng === "dsh") return `dsh --profile headless --session-id ${sid}`;
  if (eng === "claude") return `claude --resume ${sid}`;
  if (eng === "grok") return `grok --resume ${sid}`;
  return `${eng} --resume ${sid}`;
}
function renderNativeSessionChip(eng, sid) {
  if (!sid) return "";
  const shortId = String(sid).slice(0, 8);
  const cmd = getNativeResumeCmd(eng, sid);
  return `<button type="button" class="session-id-chip" data-ns-eng="${esc(eng)}" data-ns-id="${esc(sid)}" title="原生会话 ${esc(sid)}\n左键：复制续聊命令 (${esc(cmd)})\n右键 / Shift+点击：打开原生会话日志">${IC.terminal}<span>${esc(shortId)}</span></button>`;
}
function bindNativeSessionChips(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll(".session-id-chip").forEach((btn) => {
    const openNativeLog = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const eng = btn.dataset.nsEng;
      const sid = btn.dataset.nsId;
      const resp = await fetch(`/api/native-session/locate?engine=${encodeURIComponent(eng)}&sessionId=${encodeURIComponent(sid)}`);
      const d = await resp.json().catch(() => ({}));
      if (d.filePath && bridge) {
        const ok = await bridge.openPath(d.filePath);
        if (!ok) alert(`原生路径：${d.filePath}\n续聊命令：${d.resumeCommand}`);
      } else if (d.filePath) {
        alert(`原生路径：${d.filePath}\n续聊命令：${d.resumeCommand}`);
      }
    };
    btn.addEventListener("click", async (e) => {
      if (e.shiftKey) { await openNativeLog(e); return; }
      e.stopPropagation();
      const cmd = getNativeResumeCmd(btn.dataset.nsEng, btn.dataset.nsId);
      await navigator.clipboard.writeText(cmd);
      const span = btn.querySelector("span");
      const prev = span?.textContent || "";
      if (span) span.textContent = "已复制 ✓";
      setTimeout(() => { if (span) span.textContent = prev; }, 1300);
    });
    btn.addEventListener("contextmenu", openNativeLog);
  });
}

function getEngineThemeClasses(eng) {
  if (eng === "antigravity") return { badge: "badge-agy", lead: "lead-agy", from: "from-agy", btnPrimary: "btn-primary-agy", selectedCard: "selected" };
  if (eng === "codex") return { badge: "badge-codex", lead: "lead-codex", from: "from-codex", btnPrimary: "btn-primary-codex", selectedCard: "selected-codex" };
  if (eng === "dsh") return { badge: "badge-dsh", lead: "lead-dsh", from: "from-dsh", btnPrimary: "btn-primary-dsh", selectedCard: "selected-dsh" };
  if (eng === "claude") return { badge: "badge-claude", lead: "lead-claude", from: "from-claude", btnPrimary: "btn-primary-claude", selectedCard: "selected-claude" };
  if (eng === "grok") return { badge: "badge-grok", lead: "lead-grok", from: "from-grok", btnPrimary: "btn-primary-grok", selectedCard: "selected-grok" };
  return { badge: "badge-custom", lead: "lead-custom", from: "from-custom", btnPrimary: "btn-primary-custom", selectedCard: "selected-custom" };
}
function getModelsForEngine(eng) {
  if (state.catalog.modelsByEngine?.[eng]?.length) return state.catalog.modelsByEngine[eng];
  if (eng === "antigravity") return state.catalog.agyModels || [];
  if (eng === "codex") return state.catalog.codexModels || [];
  return state.engineStatus?.[eng]?.models || [];
}
function activeMascotKey() {
  const t = document.documentElement.getAttribute("data-lead-theme");
  if (t === "bailong") return "bailong";
  if (t === "dafeiyu") return "dafeiyu";
  return "jimi";
}

function syncAppearanceAttrs(leadOrContext) {
  state.currentLead = leadOrContext || "neutral";
  if (state.theme === "light") document.documentElement.setAttribute("data-theme", "light");
  else document.documentElement.removeAttribute("data-theme");

  document.documentElement.setAttribute("data-surface", state.surfaceStyle === "glass" ? "glass" : "workstation");

  if (state.mascotOn) document.documentElement.removeAttribute("data-mascot");
  else document.documentElement.setAttribute("data-mascot", "off");

  let mode = "neutral";
  if (state.currentLead === "seminar") {
    mode = "seminar";
  } else if (state.currentLead === "codex") {
    mode = isBailongActive() ? "bailong" : "codex";
  } else if (state.currentLead === "antigravity") {
    mode = isJimiFanartActive() ? "jimi" : "gemini";
  } else if (state.currentLead === "dsh") {
    mode = isDafeiyuActive() ? "dafeiyu" : "deepseek";
  }
  document.documentElement.setAttribute("data-lead-theme", mode);

  const stageImg = document.getElementById("mascotStageImg");
  if (stageImg && (mode === "jimi" || mode === "bailong" || mode === "dafeiyu")) {
    const nextStage = MASCOT_POSES[mode].stage;
    if (!stageImg.getAttribute("src")?.endsWith(nextStage)) stageImg.setAttribute("src", nextStage);
  }

  document.querySelectorAll("[data-style]").forEach((b) => b.classList.toggle("active", b.dataset.style === state.jimiStyle));
  document.querySelectorAll("[data-gpt-style]").forEach((b) => b.classList.toggle("active", b.dataset.gptStyle === state.gptStyle));
  document.querySelectorAll("[data-dsh-style]").forEach((b) => b.classList.toggle("active", b.dataset.dshStyle === state.dshStyle));
  document.querySelectorAll("[data-theme-val]").forEach((b) => b.classList.toggle("active", b.dataset.themeVal === state.theme));
  document.querySelectorAll("[data-surface-val]").forEach((b) => b.classList.toggle("active", b.dataset.surfaceVal === state.surfaceStyle));
  document.getElementById("chkMascot").checked = state.mascotOn;
  document.getElementById("setMascotCard").style.opacity = (isJimiFanartActive() || isBailongActive() || isDafeiyuActive()) ? "1" : "0.5";
  const qt = document.getElementById("btnQuickTheme");
  if (qt) {
    qt.innerHTML = state.theme === "light" ? IC.moon : IC.sun;
    qt.title = state.theme === "light" ? "切换到深色主题" : "切换到浅色主题";
  }
}
syncAppearanceAttrs("neutral");

// ===== Mascot Companion Helpers =====
function spawnJimiParticles(symbols = ["✦", "★", "✧"]) {
  const host = document.getElementById("jimiChibiBtn");
  if (!host) return;
  const colors = ["#67d5ff", "#a78bfa", "#f472b6", "#f6c96b", "#e879f9"];
  for (let i = 0; i < 6; i += 1) {
    const el = document.createElement("span");
    el.className = "spark-particle";
    el.textContent = symbols[i % symbols.length];
    el.style.color = colors[i % colors.length];
    el.style.left = `${20 + Math.random() * 32}px`;
    el.style.top = `${14 + Math.random() * 24}px`;
    el.style.setProperty("--dx", `${(Math.random() - 0.5) * 80}px`);
    el.style.setProperty("--dy", `${-30 - Math.random() * 44}px`);
    host.appendChild(el);
    setTimeout(() => el.remove(), 900);
  }
}

function playJimiAnim(animClass = "squish") {
  const btn = document.getElementById("jimiChibiBtn");
  if (!btn) return;
  btn.classList.remove("squish", "anim-spin", "anim-tilt");
  void btn.offsetWidth;
  btn.classList.add(animClass);
  setTimeout(() => btn.classList.remove(animClass), 640);
}

function applyJimiPose(poseKey) {
  const btn = document.getElementById("jimiChibiBtn");
  const img = btn?.querySelector("img");
  if (!btn || !img) return;
  const set = MASCOT_POSES[activeMascotKey()] || MASCOT_POSES.jimi;
  const targetSrc = set[poseKey] || set.idle;
  if (!img.getAttribute("src")?.endsWith(targetSrc)) img.setAttribute("src", targetSrc);
  btn.classList.remove("pose-idle", "pose-thinking", "pose-happy");
  btn.classList.add(`pose-${poseKey}`);
}

function setJimiBubbleTemp(text, durationMs = 5000, celebrate = false, poseOverride = null) {
  state.jimiCustomLine = text;
  state.jimiCustomUntil = Date.now() + durationMs;
  if (state.jimiBubbleTimer) clearTimeout(state.jimiBubbleTimer);
  state.jimiBubbleTimer = setTimeout(() => {
    if (Date.now() >= state.jimiCustomUntil) {
      state.jimiCustomLine = "";
      document.getElementById("jimiBubble")?.classList.remove("visible");
    }
  }, durationMs + 50);

  if (poseOverride && (poseOverride === "idle" || poseOverride === "thinking" || poseOverride === "happy")) {
    state.jimiPoseOverride = poseOverride;
    state.jimiPoseUntil = Date.now() + durationMs;
    setTimeout(() => {
      if (Date.now() >= state.jimiPoseUntil) {
        state.jimiPoseOverride = null;
        renderJimiCompanion();
      }
    }, durationMs + 60);
  }
  const comp = document.getElementById("jimiCompanion");
  if (comp && celebrate) {
    comp.classList.add("celebrate");
    setTimeout(() => comp.classList.remove("celebrate"), Math.min(durationMs, 5000));
  }
  renderJimiCompanion();
}

function renderJimiCompanion(sessionsCache) {
  const comp = document.getElementById("jimiCompanion");
  if (!comp) return;
  const mKey = activeMascotKey();
  const isDragon = mKey === "bailong";
  const isWhale = mKey === "dafeiyu";
  const usage = computeClientUsage(state.events);
  const agy = usage.today.agy;
  const codex = usage.today.codex;
  const activeStats = isDragon ? codex : agy;
  const affection = isDragon ? state.bailongAffection : isWhale ? state.dafeiyuAffection : state.jimiAffection;

  document.getElementById("jimiAffection").innerHTML = `${IC.heart}<span>${affection}</span>`;
  document.getElementById("jimiTodayTok").textContent = `今日 ${fmtTok(activeStats.totalTokens)}`;
  const cachePct = isDragon
    ? (codex.inputTokens > 0 ? Math.min(100, Math.round((codex.cachedInputTokens / codex.inputTokens) * 100)) : 0)
    : agy.cacheHitPct;
  document.getElementById("jimiCachePct").textContent = `缓存 ${cachePct}%`;
  const lastIn = isDragon ? codex.inputTokens : agy.lastInputTokens;
  const pct = lastIn > 0 ? Math.max(8, Math.min(100, Math.round((lastIn / 200_000) * 100))) : 10;
  document.getElementById("jimiMeterFill").style.width = `${pct}%`;

  const sessions = sessionsCache || buildSessions();
  const anyLeadWorking = Object.keys(state.activeRuns).length > 0;
  const anyWorkerWorking = sessions.some((s) => s.workerRunning) || state.swarmWorkers.some((w) => w.status === "running");
  const working = anyLeadWorking || anyWorkerWorking;

  comp.classList.toggle("working", working);
  const effectivePose = (Date.now() < state.jimiPoseUntil && state.jimiPoseOverride)
    ? state.jimiPoseOverride
    : (working ? "thinking" : "idle");
  applyJimiPose(effectivePose);

  const labelEl = document.getElementById("jimiStateLabel");
  if (isDragon) {
    if (anyWorkerWorking) labelEl.textContent = "监工蜂群中…";
    else if (anyLeadWorking) labelEl.textContent = "白龙推演中…";
    else labelEl.textContent = `白龙 · 今日 ${codex.turns} 轮`;
  } else if (isWhale) {
    if (anyWorkerWorking) labelEl.textContent = "碧波调度中…";
    else if (anyLeadWorking) labelEl.textContent = "大肥鱼潜思中…";
    else labelEl.textContent = `大肥鱼 · ${state.engineStatus?.dsh?.modelCount || 0} 模型`;
  } else {
    if (anyWorkerWorking) labelEl.textContent = "监工蜂群中…";
    else if (anyLeadWorking) labelEl.textContent = "思考规划中…";
    else labelEl.textContent = `基米 · 今日 ${agy.turns} 轮`;
  }

  const bubbleEl = document.getElementById("jimiBubble");
  if (Date.now() < state.jimiCustomUntil && state.jimiCustomLine) {
    bubbleEl.textContent = state.jimiCustomLine;
    bubbleEl.classList.add("visible");
  } else {
    bubbleEl.classList.remove("visible");
  }

  document.getElementById("jimiDetailPop").innerHTML = isDragon
    ? `
      <div class="jimi-detail-row"><span>白龙今日轮次</span><span>${codex.turns} 轮</span></div>
      <div class="jimi-detail-row"><span>输入 / 输出</span><span>${fmtTok(codex.inputTokens)} / ${fmtTok(codex.outputTokens)}</span></div>
      <div class="jimi-detail-row"><span>推理 / 缓存命中</span><span>${fmtTok(codex.reasoningTokens)} / ${fmtTok(codex.cachedInputTokens)} (${cachePct}%)</span></div>
      <div class="jimi-detail-row"><span>基米今日</span><span>${agy.turns} 轮 · ${fmtTok(agy.totalTokens)}</span></div>
    `
    : `
      <div class="jimi-detail-row"><span>基米今日轮次</span><span>${agy.turns} 轮</span></div>
      <div class="jimi-detail-row"><span>输入 / 输出</span><span>${fmtTok(agy.inputTokens)} / ${fmtTok(agy.outputTokens)}</span></div>
      <div class="jimi-detail-row"><span>思考 / 缓存命中</span><span>${fmtTok(agy.thinkingTokens)} / ${fmtTok(agy.cacheReadTokens)} (${agy.cacheHitPct}%)</span></div>
      <div class="jimi-detail-row"><span>最近上下文</span><span>${fmtTok(agy.lastInputTokens)} tok</span></div>
      <div class="jimi-detail-row"><span>白龙今日</span><span>${codex.turns} 轮 · ${fmtTok(codex.totalTokens)}</span></div>
    `;
}

function renderFilterTabs() {
  const tabsEl = document.getElementById("filterTabs");
  if (tabsEl) {
    if (!["all", "hub_room", "seminar"].includes(state.filter)) state.filter = "all";
    tabsEl.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.filter === state.filter));
  }
  const sel = document.getElementById("engineFilterSelect");
  if (sel) {
    const activeAdapters = getActiveAdapters();
    const validIds = new Set(["all", ...activeAdapters.map((a) => a.id)]);
    if (!validIds.has(state.engineFilter)) state.engineFilter = "all";
    sel.innerHTML = [`<option value="all">全引擎</option>`]
      .concat(activeAdapters.map((a) => `<option value="${esc(a.id)}" ${state.engineFilter === a.id ? "selected" : ""}>${esc(getEngineLabel(a.id))}</option>`))
      .join("");
  }
}

async function updateEngineConfig(engineId, patch) {
  const resp = await fetch(`/api/engines/${encodeURIComponent(engineId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    alert(data.error || "更新引擎配置失败");
    return;
  }
  if (data.engineStatus) state.engineStatus = data.engineStatus;
  if (data.adapters) state.adapters = data.adapters;
  if (data.modelsByEngine) state.catalog.modelsByEngine = data.modelsByEngine;
  renderAll();
}

function renderEngineBar() {
  const st = state.engineStatus || {};
  const allAdapters = Array.isArray(state.adapters) ? state.adapters : [];

  // Sync discovered models into catalog for every adapter
  for (const a of allAdapters) {
    const info = st[a.id] || {};
    if (Array.isArray(info.models) && info.models.length > 0) {
      if (!state.catalog.modelsByEngine) state.catalog.modelsByEngine = {};
      state.catalog.modelsByEngine[a.id] = info.models;
      if (a.id === "antigravity") state.catalog.agyModels = info.models;
      if (a.id === "codex") state.catalog.codexModels = info.models;
    }
  }

  const activeAdapters = getActiveAdapters();
  const slot = document.getElementById("enginePillsSlot");
  if (slot) {
    if (activeAdapters.length === 0) {
      slot.innerHTML = `<div class="epill"><span class="dot waking"></span><span>扫描本地引擎中…</span></div>`;
    } else {
      slot.innerHTML = activeAdapters
        .map((a, idx) => {
          const info = st[a.id] || {};
          const label = getEngineLabel(a.id);
          const title = info.error || `${label} · ${a.engineName} ${info.version || ""} (${info.modelCount || 0} 个模型可用)${info.binaryPath ? `\n${info.binaryPath}` : ""}`;
          return `${idx > 0 ? '<div class="epill-sep"></div>' : ""}<div class="epill" title="${esc(title)}">${getEngineIconHtml(a.id)}<span class="dot ${esc(info.state || "waking")}"></span><span>${esc(label)}</span></div>`;
        })
        .join("");
    }
  }

  renderFilterTabs();

  const pathEl = document.getElementById("setUserAdaptersPath");
  if (pathEl && state.userAdaptersDir) pathEl.textContent = state.userAdaptersDir;

  const detected = allAdapters.filter((a) => a.installed || (st[a.id]?.state === "waking"));
  const uninstalled = allAdapters.filter((a) => !a.installed && (st[a.id]?.state !== "waking"));

  const renderSettingsCard = (a, isDetected) => {
    const info = st[a.id] || {};
    const isEnabled = a.enabled !== false;
    const tagHtml = !isDetected
      ? `<span class="tag-off">未检测到</span>`
      : !isEnabled
        ? `<span class="tag-off">已禁用</span>`
        : info.state === "ready"
          ? `<span class="tag-ready">在线</span>`
          : info.state === "waking"
            ? `<span class="tag-warn">扫描中</span>`
            : `<span class="tag-warn">异常</span>`;
    const pluginTag = a.source === "user-plugin" ? `<span class="tag-soon">自定义插件</span>` : "";
    const mcpTag = !isDetected
      ? ""
      : a.mcpMode === "dynamic"
        ? `<span class="tag-ready" title="当主控时运行时零侵入动态注入 MCP，无需修改本机配置">动态 MCP</span>`
        : a.mcpRegistered
          ? `<span class="tag-ready" title="已检测到 swarm_orchestrator 主控 MCP 注册">主控 MCP</span>`
          : a.canSetupMcp
            ? `<span class="tag-warn" title="尚未注册主控 MCP（可点右侧一键配置，或首次 1vN 派单时自动补齐）">未配 MCP</span>`
            : "";
    const desc = isDetected && info.state === "ready"
      ? `${info.version || a.engineName} · 动态发现 ${info.modelCount || 0} 个模型${info.defaultModel ? ` · 默认 ${info.defaultModel}` : ""} · ${a.capabilities || "原生上下文"}`
      : (info.error || (isDetected ? `正在探测 ${a.engineName} 与可用模型…` : `未在 PATH 或默认安装位置发现 ${a.engineName}，可手动指定可执行文件路径。`));
    const binPath = a.customPath || info.binaryPath || a.binaryPath || "";
    return `
      <div class="s-card ${isDetected ? "" : "placeholder"}">
        <div class="s-card-info">
          <span class="s-card-title" style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;">
            ${getEngineIconHtml(a.id)}${esc(a.engineName)} (${esc(getEngineLabel(a.id))}) ${tagHtml}${mcpTag}${pluginTag}
          </span>
          <span class="s-card-desc">${esc(desc)}</span>
          ${binPath ? `<span class="s-engine-path" title="${esc(binPath)}">${esc(binPath)}</span>` : ""}
        </div>
        <div class="s-engine-actions">
          ${isDetected && !a.mcpRegistered && a.canSetupMcp ? `<button class="btn btn-sm btn-agy btn-setup-eng-mcp" data-eng-id="${esc(a.id)}" title="一键注册 swarm_orchestrator MCP 使该引擎可作为 1vN 主控派单">配置 MCP</button>` : ""}
          <button class="btn btn-sm btn-set-eng-path" data-eng-id="${esc(a.id)}" data-cur-path="${esc(a.customPath || binPath)}" title="手动指定或清除可执行文件路径">指定路径</button>
          ${isDetected ? `<label class="switch" title="${isEnabled ? "停用此引擎" : "启用此引擎"}"><input type="checkbox" class="chk-eng-enable" data-eng-id="${esc(a.id)}" ${isEnabled ? "checked" : ""} /><span class="slider"></span></label>` : ""}
        </div>
      </div>`;
  };

  const listEl = document.getElementById("setEnginesList");
  if (listEl) {
    listEl.innerHTML = detected.length > 0
      ? detected.map((a) => renderSettingsCard(a, true)).join("")
      : `<div class="s-card placeholder"><div class="s-card-info"><span class="s-card-title">暂未检测到本地 AI CLI 引擎</span><span class="s-card-desc">请安装任意受支持引擎或点击下方「指定路径」手动配置，然后重新扫描。</span></div></div>`;
  }

  const unSection = document.getElementById("setUninstalledSection");
  const unList = document.getElementById("setUninstalledEnginesList");
  if (unSection && unList) {
    unSection.style.display = uninstalled.length > 0 ? "" : "none";
    unList.innerHTML = uninstalled.map((a) => renderSettingsCard(a, false)).join("");
  }

  document.querySelectorAll(".chk-eng-enable").forEach((chk) => {
    chk.addEventListener("change", () => {
      updateEngineConfig(chk.dataset.engId, { enabled: chk.checked });
    });
  });
  document.querySelectorAll(".btn-set-eng-path").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.engId;
      const cur = btn.dataset.curPath || "";
      const next = prompt(`输入 ${id} 可执行文件完整路径（留空恢复自动检测）：`, cur);
      if (next === null) return;
      updateEngineConfig(id, { binaryPath: next.trim() });
    });
  });
  document.querySelectorAll(".btn-setup-eng-mcp").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.engId;
      btn.disabled = true;
      btn.textContent = "配置中…";
      try {
        const resp = await fetch(`/api/engines/${encodeURIComponent(id)}/setup-mcp`, { method: "POST" });
        const d = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          alert(d.error || "自动配置 MCP 失败");
        } else {
          if (d.engineStatus) state.engineStatus = d.engineStatus;
          if (d.adapters) state.adapters = d.adapters;
          if (d.modelsByEngine) state.catalog.modelsByEngine = d.modelsByEngine;
        }
        renderAll();
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function formatRoomDisplayTitle(rawTitle) {
  const t = String(rawTitle || "").trim();
  const agy = getAgyShortName();
  const gpt = getGptShortName();
  if (!t || /^(基米|Gemini)\s*主控\s*→\s*(Codex|GPT|白龙)\s*协作室$/.test(t)) {
    return `${agy}主控 → ${gpt} 协作室`;
  }
  if (/^(Codex|GPT|白龙)\s*主控\s*→\s*(基米|Gemini)\s*协作室$/.test(t)) {
    return `${gpt}主控 → ${agy} 协作室`;
  }
  return t;
}

function buildSessions() {
  const agyShort = getAgyShortName();
  const gptShort = getGptShortName();
  const callToResolvedSession = new Map();
  for (const ev of state.events) {
    if (ev.kind === "worker_to_lead" && ev.callId && ev.sessionId && !ev.sessionId.includes("_pending_")) {
      callToResolvedSession.set(ev.callId, ev.sessionId);
    }
  }
  const map = new Map();
  for (const room of state.rooms.values()) {
    map.set(room.id, {
      id: room.id, isRoom: true, isSeminar: false, room, lead: room.lead, worker: room.worker,
      source: "hub_room", title: formatRoomDisplayTitle(room.title), events: [], updatedAt: room.updatedAt || room.createdAt,
    });
  }
  for (const sem of state.seminars.values()) {
    map.set(sem.id, {
      id: sem.id,
      isRoom: false,
      isSeminar: true,
      seminar: sem,
      lead: sem.participants?.[0]?.engine || "antigravity",
      worker: "",
      source: "seminar",
      title: sem.title || "研讨会",
      events: sem.messages || [],
      running: sem.status === "running",
      leadRunning: sem.status === "running",
      workerRunning: false,
      updatedAt: sem.updatedAt || sem.createdAt,
    });
  }
  for (const ev of state.events) {
    let sid = ev.sessionId || "default";
    if (ev.callId && callToResolvedSession.has(ev.callId)) sid = callToResolvedSession.get(ev.callId);
    if (!map.has(sid)) {
      const lead = ev.lead || "antigravity";
      const worker = ev.worker || (lead === "antigravity" ? "codex" : "antigravity");
      const shortId = sid.replace(/^(codex|agy)_/, "").slice(0, 8);
      map.set(sid, {
        id: sid, isRoom: false, room: null, lead, worker,
        source: ev.source || (lead === "antigravity" ? "mcp_antigravity_to_codex" : "mcp_codex_to_antigravity"),
        title: lead === "antigravity" ? `${agyShort} → ${gptShort} (${shortId})` : `${gptShort} → ${agyShort} (${shortId})`,
        events: [], updatedAt: ev.ts,
      });
    }
    const sess = map.get(sid);
    sess.events.push(ev);
    if (ev.ts && (!sess.updatedAt || ev.ts > sess.updatedAt)) sess.updatedAt = ev.ts;
  }
  for (const sess of map.values()) {
    if (sess.isSeminar) continue;
    const doneCalls = new Set(sess.events.filter((e) => e.kind === "worker_to_lead").map((e) => e.callId));
    sess.workerRunning = sess.events.some((e) => e.kind === "lead_to_worker" && e.status === "running" && !doneCalls.has(e.callId));
    const runInfo = state.activeRuns[sess.id];
    sess.leadRunning = Boolean(runInfo?.running);
    sess.runInfo = runInfo || null;
    sess.running = sess.workerRunning || sess.leadRunning;
  }
  return Array.from(map.values()).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

// Focus preservation snapshot across full renderAll() calls
function captureFocusSnapshot() {
  const el = document.activeElement;
  if (!el || (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA")) return null;
  const selStart = typeof el.selectionStart === "number" ? el.selectionStart : null;
  const selEnd = typeof el.selectionEnd === "number" ? el.selectionEnd : null;
  if (el.id) return { byId: el.id, selStart, selEnd };
  if (el.dataset?.rinput) return { rinput: el.dataset.rinput, selStart, selEnd };
  const fRow = el.closest?.(".fanout-row");
  if (fRow) {
    const cls = el.classList.contains("fo-prompt") ? ".fo-prompt" : el.classList.contains("fo-role") ? ".fo-role" : null;
    if (cls) return { fanoutIdx: fRow.dataset.fidx, cls, selStart, selEnd };
  }
  return null;
}

function restoreFocusSnapshot(snap) {
  if (!snap) return;
  let target = null;
  if (snap.byId) target = document.getElementById(snap.byId);
  else if (snap.rinput) target = document.querySelector(`[data-rinput="${CSS.escape(snap.rinput)}"]`);
  else if (snap.fanoutIdx != null && snap.cls) {
    target = document.querySelector(`#fanoutForm .fanout-row[data-fidx="${CSS.escape(snap.fanoutIdx)}"] ${snap.cls}`);
  }
  if (target && !target.disabled) {
    target.focus({ preventScroll: true });
    if (snap.selStart != null && typeof target.setSelectionRange === "function") {
      try { target.setSelectionRange(snap.selStart, snap.selEnd ?? snap.selStart); } catch { /* ignore */ }
    }
  }
}

function renderRoleLibrary() {
  const pathEl = document.getElementById("setRolesDirPath");
  if (pathEl && state.rolesDir) pathEl.textContent = state.rolesDir;
  const listEl = document.getElementById("setRolesList");
  if (!listEl) return;

  const templates = Array.isArray(state.roleTemplates) ? state.roleTemplates : [];
  const editingId = state.editingRoleId;
  const ed = state.editingRoleDraft;

  const renderEditor = (tpl) => `
    <div class="role-lib-editor">
      <div class="rc-row-2">
        <div class="rc-field"><label>模板名称</label><input type="text" id="rlEdName" value="${esc(tpl.name || "")}" /></div>
        <div class="rc-field"><label>适用场景</label>
          <select id="rlEdKind">
            <option value="room" ${tpl.kind === "room" ? "selected" : ""}>指挥室（1v1 / 1vN）</option>
            <option value="seminar" ${tpl.kind === "seminar" ? "selected" : ""}>研讨会（圆桌 / 盲辩）</option>
            <option value="any" ${tpl.kind === "any" ? "selected" : ""}>通用（全部模式）</option>
          </select>
        </div>
      </div>
      <div class="rc-field"><label>简介</label><input type="text" id="rlEdDesc" value="${esc(tpl.description || "")}" /></div>
      ${tpl.kind !== "seminar" ? `
        <div class="rc-field"><label>主控提示词（Lead System Prompt）</label>
          <textarea class="rc-prompt-area" id="rlEdLeadPrompt">${esc(tpl.leadPrompt || "")}</textarea>
        </div>` : ""}
      <div style="display:flex;align-items:center;justify-content:space-between;">
        <span style="font-size:11.5px;font-weight:700;color:var(--text-1);">角色清单 (${(tpl.roles || []).length})</span>
        <button class="btn btn-sm" id="btnRlAddRole">${IC.plus}<span>添加角色</span></button>
      </div>
      ${(tpl.roles || []).map((r, idx) => `
        <div style="background:var(--bg-1);border:1px solid var(--border);border-radius:8px;padding:7px 9px;display:flex;flex-direction:column;gap:5px;" data-rl-ridx="${idx}">
          <div style="display:flex;gap:6px;align-items:center;">
            <input type="text" class="rl-r-name" placeholder="角色名" value="${esc(r.role || "")}" style="width:150px;height:26px;background:var(--bg-2);border:1px solid var(--border);border-radius:6px;color:var(--text-0);padding:0 7px;font-size:11.5px;" />
            <input type="text" class="rl-r-stance" placeholder="立场 / 专注方向" value="${esc(r.stance || "")}" style="flex:1;height:26px;background:var(--bg-2);border:1px solid var(--border);border-radius:6px;color:var(--text-0);padding:0 7px;font-size:11.5px;" />
            <button class="btn btn-icon-sm rl-r-del" title="移除角色">${IC.close}</button>
          </div>
          <textarea class="rc-prompt-area rl-r-prompt" placeholder="详细角色系统提示词…">${esc(r.systemPrompt || "")}</textarea>
        </div>`).join("")}
      <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:2px;">
        <button class="btn btn-sm btn-ghost" id="btnRlCancel">取消</button>
        <button class="btn btn-sm btn-primary-agy" id="btnRlSave">保存到 role/</button>
      </div>
    </div>`;

  const cards = [];
  if (editingId === "__new__" && ed) {
    cards.push(`<div class="role-lib-card"><div class="role-lib-head"><strong style="font-size:12.5px;">新建角色提示词模板</strong></div>${renderEditor(ed)}</div>`);
  }

  for (const t of templates) {
    const isEd = editingId === t.id && ed;
    const kindLabel = t.kind === "seminar" ? "研讨会" : t.kind === "any" ? "通用" : "指挥室";
    cards.push(`
      <div class="role-lib-card">
        <div class="role-lib-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <strong style="font-size:12.5px;color:var(--text-0);">${esc(t.name)}</strong>
            <span class="${t.kind === "seminar" ? "badge badge-dsh" : "badge badge-agy"}">${kindLabel}</span>
            <span class="${t.builtin ? "tag-soon" : "tag-ready"}">${t.builtin ? "内置" : "自定义"}</span>
            ${t.generatedBy ? `<span class="chip">AI: ${esc(t.generatedBy)}</span>` : ""}
            <span style="font-size:11px;color:var(--text-2);">${(t.roles || []).length} 个角色</span>
          </div>
          <div style="display:flex;gap:5px;">
            <button class="btn btn-sm btn-rl-edit" data-rid="${esc(t.id)}">${isEd ? "收起" : "编辑"}</button>
            <button class="btn btn-sm btn-danger btn-rl-del" data-rid="${esc(t.id)}">删除</button>
          </div>
        </div>
        ${!isEd && t.description ? `<div class="s-card-desc">${esc(t.description)}</div>` : ""}
        ${isEd ? renderEditor(ed) : ""}
      </div>`);
  }

  listEl.innerHTML = cards.join("") || `<div class="s-card placeholder"><div class="s-card-info"><span class="s-card-title">暂无角色模板</span><span class="s-card-desc">点击右上角「新建模板」或在指挥室/研讨会弹窗中让 AI 生成并保存。</span></div></div>`;

  listEl.querySelectorAll(".btn-rl-edit").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.rid;
      if (state.editingRoleId === id) {
        state.editingRoleId = null;
        state.editingRoleDraft = null;
      } else {
        const src = templates.find((x) => x.id === id);
        if (src) {
          state.editingRoleId = id;
          state.editingRoleDraft = JSON.parse(JSON.stringify(src));
        }
      }
      renderRoleLibrary();
    });
  });

  listEl.querySelectorAll(".btn-rl-del").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.rid;
      if (!confirm(`确认从 role/ 目录删除模板 "${id}"？`)) return;
      const resp = await fetch(`/api/roles/${encodeURIComponent(id)}`, { method: "DELETE" });
      const d = await resp.json().catch(() => ({}));
      if (d.templates) state.roleTemplates = d.templates;
      if (state.editingRoleId === id) { state.editingRoleId = null; state.editingRoleDraft = null; }
      renderRoleLibrary();
    });
  });

  if (ed) {
    document.getElementById("rlEdName")?.addEventListener("input", (e) => { ed.name = e.target.value; });
    document.getElementById("rlEdKind")?.addEventListener("change", (e) => { ed.kind = e.target.value; renderRoleLibrary(); });
    document.getElementById("rlEdDesc")?.addEventListener("input", (e) => { ed.description = e.target.value; });
    document.getElementById("rlEdLeadPrompt")?.addEventListener("input", (e) => { ed.leadPrompt = e.target.value; });
    document.getElementById("btnRlAddRole")?.addEventListener("click", () => {
      if (!Array.isArray(ed.roles)) ed.roles = [];
      ed.roles.push({ role: `角色 ${ed.roles.length + 1}`, engineHint: "", stance: "", systemPrompt: "" });
      renderRoleLibrary();
    });
    listEl.querySelectorAll("[data-rl-ridx]").forEach((box) => {
      const idx = Number(box.dataset.rlRidx);
      box.querySelector(".rl-r-name")?.addEventListener("input", (e) => { ed.roles[idx].role = e.target.value; });
      box.querySelector(".rl-r-stance")?.addEventListener("input", (e) => { ed.roles[idx].stance = e.target.value; });
      box.querySelector(".rl-r-prompt")?.addEventListener("input", (e) => { ed.roles[idx].systemPrompt = e.target.value; });
      box.querySelector(".rl-r-del")?.addEventListener("click", () => { ed.roles.splice(idx, 1); renderRoleLibrary(); });
    });
    document.getElementById("btnRlCancel")?.addEventListener("click", () => {
      state.editingRoleId = null;
      state.editingRoleDraft = null;
      renderRoleLibrary();
    });
    document.getElementById("btnRlSave")?.addEventListener("click", async () => {
      if (!String(ed.name || "").trim()) { alert("请填写模板名称"); return; }
      const resp = await fetch("/api/roles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ed),
      });
      const d = await resp.json().catch(() => ({}));
      if (!resp.ok) { alert(d.error || "保存失败"); return; }
      if (d.templates) state.roleTemplates = d.templates;
      state.editingRoleId = null;
      state.editingRoleDraft = null;
      renderRoleLibrary();
    });
  }
}

function renderAll() {
  const focusSnap = captureFocusSnapshot();
  renderEngineBar();
  renderRoleLibrary();
  const sessions = buildSessions();
  document.getElementById("eventCount").textContent = `${state.events.length} 条记录`;

  if (!state.selectedSessionId && sessions.length > 0) state.selectedSessionId = sessions[0].id;
  else if (state.selectedSessionId && !sessions.some((s) => s.id === state.selectedSessionId)) {
    state.selectedSessionId = sessions[0]?.id || null;
  }

  const q = state.search.trim().toLowerCase();
  const filtered = sessions.filter((s) => {
    if (state.filter === "hub_room" && !s.isRoom) return false;
    if (state.filter === "seminar" && !s.isSeminar) return false;
    if (state.engineFilter && state.engineFilter !== "all") {
      const targetEng = state.engineFilter;
      const matchesRoster = s.isRoom && (s.room?.roster || []).some((r) => r.engine === targetEng);
      const matchesSeminar = s.isSeminar && (s.seminar?.participants || []).some((p) => p.engine === targetEng);
      if (s.lead !== targetEng && !matchesRoster && !matchesSeminar) return false;
    }
    if (q) {
      const hay = (s.title + " " + (s.seminar?.topic || "") + " " + s.events.map((e) => e.text).join(" ")).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const listEl = document.getElementById("sessionList");
  if (filtered.length === 0) {
    listEl.innerHTML = `<div style="padding:24px 12px;text-align:center;color:var(--text-2);font-size:12px;">暂无匹配的协作会话</div>`;
  } else {
    listEl.innerHTML = filtered
      .map((s) => {
        const lastEv = s.events[s.events.length - 1];
        const preview = lastEv
          ? lastEv.text.replace(/\s+/g, " ").slice(0, 48)
          : s.isSeminar
            ? (s.seminar?.topic || "等待开启首轮研讨").slice(0, 48)
            : (s.isRoom ? "等待下发任务" : "");
        const iconHtml = s.isSeminar
          ? `<span style="color:${s.seminar?.mode === "blind_debate" ? "var(--codex)" : "#38bdf8"};display:inline-flex;">${IC.layers}</span>`
          : getEngineIconHtml(s.lead);
        const delBtn = s.isRoom || s.isSeminar
          ? `<button class="session-del" data-del="${esc(s.id)}" data-del-kind="${s.isSeminar ? "seminar" : "room"}" title="删除">${IC.close}</button>`
          : "";
        const rosterLen = s.isRoom ? (s.room?.roster?.length || 0) : 1;
        const modeTag = s.isSeminar
          ? `${s.seminar?.mode === "blind_debate" ? "盲辩" : "圆桌"} · R${s.seminar?.round || 0}`
          : s.isRoom
            ? (rosterLen === 0 ? "单引擎" : rosterLen === 1 && (s.room?.roster?.[0]?.maxInstances || 1) === 1 ? "1v1" : `1vN · ${rosterLen}部`)
            : "旁观";
        const tagCls = s.isSeminar ? (s.seminar?.mode === "blind_debate" ? "is-blind" : "is-seminar") : "";
        return `
          <div class="session-item ${s.id === state.selectedSessionId ? "active" : ""}" data-sid="${esc(s.id)}">
            <div class="session-top">
              <div class="session-head-left">
                ${iconHtml}
                <div class="session-title" title="${esc(s.title)}">${esc(s.title)}</div>
              </div>
              <div class="session-head-right">
                ${s.running ? '<span class="spinner" title="运行中"></span>' : `<span class="session-time">${fmtTime(s.updatedAt)}</span>`}
                ${delBtn}
              </div>
            </div>
            <div class="session-sub">
              <span class="session-tag ${tagCls}">${modeTag}</span>
              ${preview ? `<span class="session-sub-sep">·</span><span class="session-sub-txt">${esc(preview)}</span>` : ""}
            </div>
          </div>`;
      })
      .join("");

    listEl.querySelectorAll(".session-item").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.closest(".session-del")) return;
        state.selectedSessionId = el.dataset.sid;
        renderAll();
      });
    });
    listEl.querySelectorAll(".session-del").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = btn.dataset.del;
        const kind = btn.dataset.delKind;
        if (kind === "seminar") {
          if (!confirm("确认删除此研讨会？（已归档至 communication/ 的纪要文件保留不受影响）")) return;
          await fetch(`/api/seminars/${encodeURIComponent(id)}`, { method: "DELETE" });
          state.seminars.delete(id);
          renderAll();
          return;
        }
        if (!confirm("确认删除此协作室？（正在运行的任务与 Worker 也将一并中止）")) return;
        await fetch(`/api/rooms/${encodeURIComponent(id)}`, { method: "DELETE" });
        state.rooms.delete(id);
        renderAll();
      });
    });
  }

  const current = sessions.find((s) => s.id === state.selectedSessionId) || null;
  renderMain(current);
  renderJimiCompanion(sessions);
  restoreFocusSnapshot(focusSnap);
}

function renderMain(sess) {
  const titleWrap = document.getElementById("roomTitleWrap");
  const topoEl = document.getElementById("topology");
  const viewSwitch = document.getElementById("viewSwitch");
  const roomActionsWrap = document.getElementById("roomActionsWrap");
  const liveBanner = document.getElementById("liveBanner");
  const timelineEl = document.getElementById("timeline");
  const composerEl = document.getElementById("composer");

  if (!sess) {
    syncAppearanceAttrs("neutral");
    titleWrap.innerHTML = "";
    viewSwitch.style.display = "none";
    if (roomActionsWrap) roomActionsWrap.innerHTML = "";
    topoEl.innerHTML = `<span class="node">${IC.cpu}<span>Agents Swarm · 多引擎中立指挥台</span></span>`;
    liveBanner.style.display = "none";
    const emptyHero = `
      <div class="hero-swarm-emblem" aria-hidden="true">
        <svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M32 10 L51 21 L51 43 L32 54 L13 43 L13 21 Z" stroke="#93C5FD" stroke-opacity="0.65" stroke-width="2.2"/>
          <path d="M32 10 V54 M13 21 L51 43 M51 21 L13 43" stroke="#A78BFA" stroke-opacity="0.45" stroke-width="1.6"/>
          <circle cx="32" cy="10" r="4" fill="#60A5FA"/>
          <circle cx="51" cy="21" r="4" fill="#34D399"/>
          <circle cx="51" cy="43" r="4" fill="#38BDF8"/>
          <circle cx="32" cy="54" r="4" fill="#FBBF24"/>
          <circle cx="13" cy="43" r="4" fill="#F472B6"/>
          <circle cx="13" cy="21" r="4" fill="#A78BFA"/>
          <circle cx="32" cy="32" r="7" fill="#FFFFFF"/>
        </svg>
      </div>`;
    const activeAdapters = getActiveAdapters();
    const detectedPills = activeAdapters
      .map((a) => `<span class="node ${getEngineThemeClasses(a.id).lead}">${getEngineIconHtml(a.id)}<span>${esc(getEngineLabel(a.id))}</span></span>`)
      .join("");
    timelineEl.innerHTML = `
      <div class="timeline-inner">
        <div class="empty-state">
          ${emptyHero}
          <h2>Agents Swarm 多智能体指挥台</h2>
          <p>各引擎独立维护原生上下文与压缩。<br/>已自动检测到 <strong>${activeAdapters.length}</strong> 家本机引擎，支持开箱即用的 1vN 指挥室与多方研讨会。</p>
          ${detectedPills ? `<div style="display:flex;justify-content:center;flex-wrap:wrap;gap:6px;margin:12px 0 18px;">${detectedPills}</div>` : ""}
          <div style="display:flex;justify-content:center;gap:10px;flex-wrap:wrap;">
            <button class="btn btn-primary-agy" id="btnQuickCreateRoom">${IC.plus}<span>一键创建推荐指挥室</span></button>
            <button class="btn btn-codex" id="btnQuickCreateSeminar">${IC.plus}<span>一键开启圆桌研讨会</span></button>
          </div>
        </div>
      </div>`;
    document.getElementById("btnQuickCreateRoom")?.addEventListener("click", async () => {
      const list = getActiveAdapters();
      const lead = list[0]?.id || "antigravity";
      const second = list.find((a) => a.id !== lead);
      const roster = second ? [{ engine: second.id, maxInstances: 2, writeMode: false, scaleMode: "lead_auto" }] : [];
      const resp = await fetch("/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: state.catalog.defaultCwd || "", lead, roster }),
      });
      const d = await resp.json().catch(() => ({}));
      if (resp.ok && d.room) {
        state.rooms.set(d.room.id, d.room);
        state.selectedSessionId = d.room.id;
        renderAll();
      } else {
        roomModal.open(null);
      }
    });
    document.getElementById("btnQuickCreateSeminar")?.addEventListener("click", () => seminarModal.open());
    composerEl.innerHTML = `<div class="passive-bar"><span>点击上方「一键创建推荐指挥室」或左侧「+ 指挥室 / + 研讨会」立即开始。</span></div>`;
    return;
  }

  if (sess.isSeminar && sess.seminar) {
    if (roomActionsWrap) roomActionsWrap.innerHTML = "";
    syncAppearanceAttrs("seminar");
    renderSeminarStage({
      sem: sess.seminar,
      state,
      titleWrap,
      topoEl,
      viewSwitch,
      liveBanner,
      timelineEl,
      composerEl,
      getEngineLabel,
      getEngineIconHtml,
      getEngineThemeClasses,
      renderNativeSessionChip,
      bindNativeSessionChips,
      onPromotedToRoom: (room, board) => {
        state.rooms.set(room.id, room);
        if (board) state.swarmBoards[room.id] = board;
        state.selectedSessionId = room.id;
        state.activeView = "swarm";
        renderAll();
      },
      renderAll,
    });
    return;
  }

  syncAppearanceAttrs(sess.lead);
  const agyDisplayName = getAgyShortName();
  const leadName = getEngineLabel(sess.lead);
  const workerName = sess.worker ? getEngineLabel(sess.worker) : "";
  const leadTheme = getEngineThemeClasses(sess.lead);
  const leadClass = leadTheme.lead;
  const leadIcon = getEngineIconHtml(sess.lead);

  if (sess.isRoom && sess.room) {
    titleWrap.innerHTML = `<input class="room-title-input" id="roomTitleInput" value="${esc(sess.title)}" title="点击修改协作室名称" />`;
    document.getElementById("roomTitleInput").addEventListener("change", async (e) => {
      const nextTitle = e.target.value.trim();
      if (!nextTitle) return;
      const resp = await fetch(`/api/rooms/${encodeURIComponent(sess.room.id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: nextTitle }),
      });
      if (resp.ok) { const d = await resp.json(); state.rooms.set(d.room.id, d.room); }
    });
  } else {
    titleWrap.innerHTML = `<strong style="font-size:13.5px;">${esc(sess.title)}</strong>`;
  }

  const roomWorkers = state.swarmWorkers.filter((w) => w.roomId === sess.id);
  const activeWorkers = roomWorkers.filter((w) => w.status === "running" || w.status === "queued");
  const roomBoard = state.swarmBoards[sess.id] || { roomId: sess.id, goal: "", tasks: [] };
  const roster = sess.isRoom ? (sess.room?.roster || []) : (sess.worker ? [{ engine: sess.worker, maxInstances: 1 }] : []);
  const isSolo = sess.isRoom && roster.length === 0;

  viewSwitch.style.display = isSolo && roomWorkers.length === 0 && roomBoard.tasks.length === 0 ? "none" : "inline-flex";
  if (isSolo && state.activeView === "swarm" && roomWorkers.length === 0 && roomBoard.tasks.length === 0) {
    state.activeView = "chat";
  }
  const swCnt = roomBoard.tasks.length || roomWorkers.length;
  document.getElementById("btnSwarmView").innerHTML = `${activeWorkers.length ? '<span class="spinner"></span>' : ""}<span>蜂群看板</span>${swCnt ? `<span class="view-pill-cnt">${swCnt}</span>` : ""}`;
  viewSwitch.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.view === state.activeView));

  const activeByEng = {};
  for (const w of activeWorkers) activeByEng[w.engine] = (activeByEng[w.engine] || 0) + 1;

  const rosterTopoHtml = isSolo
    ? `<span class="node solo-badge"><span>单引擎模式</span></span>`
    : `<span class="arrow-sep">${IC.arrowLR}</span>` +
      roster.map((dept) => {
        const cls = getEngineThemeClasses(dept.engine).lead;
        const busyCnt = activeByEng[dept.engine] || 0;
        const pulsing = busyCnt > 0 || (sess.workerRunning && sess.worker === dept.engine);
        const capTxt = busyCnt > 0 ? ` ${busyCnt}/${dept.maxInstances}` : ` ×${dept.maxInstances}`;
        return `<span class="node ${cls} ${pulsing ? "pulsing" : ""}">${pulsing ? '<span class="spinner"></span>' : getEngineIconHtml(dept.engine)}<span>${esc(getEngineLabel(dept.engine))}${capTxt}</span></span>`;
      }).join("");

  const leadNativeSid = sess.isRoom
    ? (sess.room?.nativeSessions?.[sess.lead] || (sess.lead === "antigravity" ? sess.room?.agyConversationId : sess.lead === "codex" ? sess.room?.codexThreadId : ""))
    : "";

  topoEl.innerHTML = `
    <span class="node user-node">${IC.user}<span>你</span></span>
    <span class="arrow-sep">${IC.arrowLR}</span>
    <span class="node ${leadClass} ${sess.leadRunning && !sess.workerRunning && !activeWorkers.length ? "pulsing" : ""}">
      ${sess.leadRunning && !sess.workerRunning && !activeWorkers.length ? '<span class="spinner"></span>' : leadIcon}
      <span>${isSolo ? leadName : `主控 · ${leadName}`}</span>
    </span>
    ${renderNativeSessionChip(sess.lead, leadNativeSid)}
    ${rosterTopoHtml}
  `;
  bindNativeSessionChips(topoEl);

  if (roomActionsWrap) {
    const canClean = sess.events.length > 0 || roomWorkers.length > 0 || (roomBoard.tasks && roomBoard.tasks.length > 0) || Boolean(leadNativeSid);
    roomActionsWrap.innerHTML = canClean
      ? `<div class="room-clean-wrap">
          <button class="btn btn-sm btn-ghost" id="btnRoomClean" title="清理当前协作室记录或重置原生会话">${IC.trash}<span>清理</span></button>
          <div class="room-clean-menu" id="roomCleanMenu">
            <button class="room-clean-item" id="btnRoomCleanRecords">
              <strong>仅清空本室记录与看板</strong>
              <span>清除本室消息卡片与蜂群执行轨，保留各引擎原生会话上下文</span>
            </button>
            ${sess.isRoom ? `<button class="room-clean-item danger" id="btnRoomCleanAll">
              <strong>清空记录并重置全部原生会话</strong>
              <span>同时清除主控会话 ID 与所有常驻协作者槽位，彻底重新开始</span>
            </button>` : ""}
          </div>
        </div>`
      : "";
    const cleanBtn = document.getElementById("btnRoomClean");
    const cleanMenu = document.getElementById("roomCleanMenu");
    cleanBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      cleanMenu?.classList.toggle("open");
    });
    document.getElementById("btnRoomCleanRecords")?.addEventListener("click", async () => {
      cleanMenu?.classList.remove("open");
      if (!confirm("确认清空当前协作室的所有消息与蜂群执行轨？（保留引擎原生上下文与 communication/ 归档文件）")) return;
      await fetch(`/api/rooms/${encodeURIComponent(sess.id)}/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearSwarm: true, resetNativeSessions: false }),
      });
    });
    document.getElementById("btnRoomCleanAll")?.addEventListener("click", async () => {
      cleanMenu?.classList.remove("open");
      if (!confirm("确认清空当前协作室记录并重置主控及全部常驻协作者槽位的原生会话？（不影响 communication/ 归档文件）")) return;
      await fetch(`/api/rooms/${encodeURIComponent(sess.id)}/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearSwarm: true, resetNativeSessions: true }),
      });
    });
  }

  if (sess.running || activeWorkers.length > 0) {
    const statusText = activeWorkers.length > 0
      ? `${activeWorkers.length} 个并行 Worker 活跃中 · ${activeWorkers.map((w) => `${w.role}(${w.traces?.[w.traces.length - 1]?.label || w.status})`).join(" | ")}`
      : sess.workerRunning
        ? `${leadName} 已派单给 ${workerName}，等待汇报…`
        : `${leadName} ${sess.runInfo?.statusText || "正在处理中…"}`;
    const startRef = sess.runInfo?.startedAt || activeWorkers[0]?.startedAt || Date.now();
    const elapsedSec = Math.max(0, Math.floor((Date.now() - startRef) / 1000));
    liveBanner.style.display = "flex";
    liveBanner.innerHTML = `<span style="display:inline-flex;align-items:center;gap:7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><span class="spinner"></span><span class="live-banner-text">${esc(statusText)}</span></span><span style="font-family:var(--mono);font-size:11.5px;flex-shrink:0;" data-elapsed-start="${startRef}">${elapsedSec}s</span>`;
  } else {
    liveBanner.style.display = "none";
  }

  // ===== View Branch: 蜂群看板 =====
  if (state.activeView === "swarm") {
    renderSwarmDashboard({
      sess,
      board: roomBoard,
      roomWorkers,
      timelineEl,
      state,
      getEngineLabel,
      getEngineIconHtml,
      getEngineThemeClasses,
      renderNativeSessionChip,
      bindNativeSessionChips,
      openRosterEditor: (room) => roomModal.open(room),
      openDiffReview: (wid) => diffModal.open(wid),
      renderAll,
    });
    renderComposer(sess, leadName, workerName, agyDisplayName, composerEl);
    return;
  }

  // ===== View Branch: 对话流 =====
  codeBlockStore.clear();
  const doneCalls = new Set(sess.events.filter((e) => e.kind === "worker_to_lead").map((e) => e.callId));
  if (sess.events.length === 0) {
    const rosterSummary = roster.map((r) => `${getEngineLabel(r.engine)}(最多${r.maxInstances})`).join(" + ");
    const starters = isSolo
      ? [
          { icon: IC.layers, title: "代码架构速览", desc: `由 ${leadName} 独立阅读当前项目结构，梳理核心模块与数据流。`, prompt: `请先梳理当前项目的目录结构、核心模块职责与关键数据流，给我一份精简清晰的架构说明。` },
          { icon: IC.bug, title: "问题定位与修复建议", desc: `直接在当前项目目录中排查异常根因，独立上下文无干扰。`, prompt: `请帮我排查当前项目中的潜在 Bug 或代码异味，按严重程度列出问题位置与修复建议。` },
          { icon: IC.terminal, title: "编写方案与测试思路", desc: `只读规划或切换可写后直接实现，完整保留原生上下文。`, prompt: `请针对当前项目提出下一步最值得落地的工程改进方案，并给出具体实施步骤与验证方法。` },
        ]
      : [
          { icon: IC.layers, title: "方案设计与交叉评审", desc: `由 ${leadName} 拟定架构方案，派发给授权部门（${rosterSummary}）交叉评审。`, prompt: `请先阅读当前项目的相关代码给出详细设计方案，然后通过 swarm_spawn_workers 派发给当前协作阵容做只读交叉评审并指出潜在风险，最后综合汇报给我。` },
          { icon: IC.terminal, title: "拆解任务与部门并行派单", desc: `${leadName} 建立任务看板并按部门专长并行扇出多个 Worker 执行。`, prompt: `请先制定任务看板（swarm_board_set）拆解为独立子任务，再使用 swarm_spawn_workers 按授权阵容并行派发给不同角色的 Worker 执行，最后综合验收汇报给我。` },
          { icon: IC.bug, title: "复杂问题多视角会诊", desc: `并行拉起多个小组从不同维度排查根因并收敛修复方案。`, prompt: `请通过 swarm_spawn_workers 并行派发不同视角的 Worker 排查当前项目的核心隐患与根因，汇总后给我一份清晰结论与修复建议。` },
        ];
    const heroHtml = sess.lead === "antigravity"
      ? (isJimiFanartActive()
        ? `<div class="hero-jimi">
            <img class="hero-avatar" src="/icon_assets/jimi-avatar.png" alt="基米"/>
            <img class="hero-star-1" src="/icon_assets/jimi-sparkle-iridescent.svg" alt=""/>
            <img class="hero-star-2" src="/icon_assets/gemini-sparkle-official.svg" alt=""/>
          </div>`
        : `<div style="margin-bottom:10px;"><img src="/icon_assets/gemini-sparkle-official.svg" alt="Gemini" style="width:40px;height:40px;"/></div>`)
      : sess.lead === "codex"
        ? (isBailongActive()
          ? `<div class="hero-jimi">
              <img class="hero-avatar" src="/icon_assets/bailong-avatar.png" alt="白龙"/>
              <img class="hero-star-1" src="/icon_assets/bailong-crystal.svg" alt=""/>
            </div>`
          : `<div style="margin-bottom:10px;"><img class="codex-ic" src="/icon_assets/codex-openai.svg" alt="GPT" style="width:38px;height:38px;"/></div>`)
        : (() => {
            const leadAd = (state.adapters || []).find((a) => a.id === sess.lead);
            if (sess.lead === "dsh") {
              return isDafeiyuActive()
                ? `<div class="hero-jimi">
                    <img class="hero-avatar" src="/icon_assets/dafeiyu-avatar.png" alt="大肥鱼"/>
                    <img class="hero-star-1" src="/icon_assets/dafeiyu-bubble.svg" alt=""/>
                  </div>`
                : `<div style="margin-bottom:10px;"><img class="whale-ic" src="/icon_assets/dsh-whale.svg" alt="DeepSeek" style="width:42px;height:42px;"/></div>`;
            }
            if (leadAd?.iconUrl) return `<div style="margin-bottom:10px;"><img src="${esc(leadAd.iconUrl)}" alt="${esc(leadName)}" style="width:42px;height:42px;"/></div>`;
            return `<div style="margin-bottom:10px;opacity:0.85;">${IC.cpu}</div>`;
          })();

    const emptyDesc = isSolo
      ? `单引擎纯净模式已就绪：直接与 <b>${leadName}</b> 对话（原生上下文与轨迹透视），随时可点击下方「+ 协作阵容」升级为 1vN 蜂群。`
      : `严格阵容模式已就绪：主控 <b>${leadName}</b> 仅可向授权部门 <b>${esc(rosterSummary)}</b> 派单并受各部门上限约束。`;

    timelineEl.innerHTML = `
      <div class="timeline-inner">
        <div class="empty-state">
          ${heroHtml}
          <h2>${esc(sess.title)}</h2>
          <p>${emptyDesc}</p>
          ${sess.isRoom ? `<div class="starter-grid">${starters.map((st, idx) => `<div class="starter-card" data-sidx="${idx}"><div class="starter-head">${st.icon}<span>${st.title}</span></div><span>${st.desc}</span></div>`).join("")}</div>` : ""}
        </div>
      </div>`;
    timelineEl.querySelectorAll(".starter-card").forEach((card) => {
      card.addEventListener("click", () => {
        const inp = document.getElementById("msgInput");
        if (inp) {
          inp.value = starters[Number(card.dataset.sidx)].prompt;
          if (sess.room) state.composerDrafts[sess.room.id] = inp.value;
          inp.focus();
        }
      });
    });
  } else {
    const cardsHtml = sess.events
      .map((ev) => {
        const m = ev.meta || {};
        const lt = getEngineThemeClasses(ev.lead);
        const wt = getEngineThemeClasses(ev.worker);
        const leadBadgeIcon = getEngineIconHtml(ev.lead);
        const workerBadgeIcon = getEngineIconHtml(ev.worker);
        const evLeadName = getEngineLabel(ev.lead);
        const evWorkerName = getEngineLabel(ev.worker);
        const roleSuffix = m.role ? ` · ${esc(m.role)}` : "";

        // Tier 1: User message -> right-aligned light refined bubble (zero loud header bar)
        if (ev.kind === "user_to_lead") {
          return `
            <div class="msg-user-wrap" data-ev-id="${esc(ev.id)}">
              <div class="msg-user-bubble">
                <div class="msg-user-body md">${renderMarkdown(ev.text)}</div>
              </div>
              <div class="msg-hover-bar msg-user-actions">
                <span class="msg-meta-time">${fmtTime(ev.ts)}</span>
                <button class="btn btn-icon-sm btn-copy" data-eid="${esc(ev.id)}" title="复制内容">${IC.copy}</button>
                <button class="btn btn-icon-sm btn-del-ev" data-eid="${esc(ev.id)}" title="删除此条记录">${IC.trash}</button>
              </div>
            </div>`;
        }

        // Tier 2: Internal Agent-to-Agent Dispatch / Report -> sleek collapsible process strip
        if (ev.kind === "lead_to_worker" || ev.kind === "worker_to_lead") {
          const isDispatch = ev.kind === "lead_to_worker";
          const stillRunning = isDispatch && ev.status === "running" && !doneCalls.has(ev.callId);
          const isErr = ev.status === "error";
          const expanded = isErr || state.expandedStepCards.has(ev.id);
          const metaItems = [];
          if (m.taskId) metaItems.push(`<span class="step-tag">${esc(m.taskId)}</span>`);
          if (m.durationMs != null) metaItems.push(`<span>${fmtDur(m.durationMs)}</span>`);
          if (m.usage?.total_tokens) metaItems.push(`<span>${fmtTok(m.usage.total_tokens)} tok</span>`);
          const previewText = String(ev.text || "").replace(/[#>*`[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 90);
          const dirLabel = isDispatch ? "派单" : "汇报";
          const routeText = isDispatch
            ? `<span class="step-actor">${leadBadgeIcon}<span>${esc(evLeadName)}</span></span><span class="step-arrow">→</span><span class="step-actor">${workerBadgeIcon}<span>${esc(evWorkerName)}${roleSuffix}</span></span>`
            : `<span class="step-actor">${workerBadgeIcon}<span>${esc(evWorkerName)}${roleSuffix}</span></span><span class="step-arrow">→</span><span class="step-actor">${leadBadgeIcon}<span>${esc(evLeadName)}</span></span>`;

          return `
            <div class="step-strip ${isDispatch ? "is-dispatch" : "is-report"} ${isErr ? "is-error" : ""} ${expanded ? "expanded" : ""}" data-step-id="${esc(ev.id)}">
              <div class="step-strip-head" data-toggle-step="${esc(ev.id)}">
                <span class="step-chev">${expanded ? "▾" : "▸"}</span>
                <span class="step-kind-pill ${isDispatch ? "dispatch" : "report"}">${stillRunning ? '<span class="spinner"></span>' : ""}${dirLabel}</span>
                <div class="step-route">${routeText}</div>
                ${metaItems.length ? `<div class="step-meta-inline">${metaItems.join('<span class="step-dot-sep">·</span>')}</div>` : ""}
                ${!expanded && previewText ? `<span class="step-preview">${esc(previewText)}</span>` : ""}
                <div class="step-actions">
                  <span class="msg-meta-time">${fmtTime(ev.ts)}</span>
                  <button class="btn btn-icon-sm btn-copy" data-eid="${esc(ev.id)}" title="复制内容">${IC.copy}</button>
                  <button class="btn btn-icon-sm btn-del-ev" data-eid="${esc(ev.id)}" title="删除此条记录">${IC.trash}</button>
                </div>
              </div>
              ${expanded ? `<div class="step-strip-body md">${renderMarkdown(ev.text)}</div>` : ""}
            </div>`;
        }

        // Tier 3: Lead Final Reply -> clean, wide, editorial reading card
        const metaParts = [];
        if (m.model) metaParts.push(esc(m.model));
        if (m.durationMs != null) metaParts.push(fmtDur(m.durationMs));
        if (m.usage?.total_tokens) metaParts.push(`${fmtTok(m.usage.total_tokens)} tok`);
        if (m.mode) metaParts.push(esc(m.mode));
        metaParts.push(fmtTime(ev.ts));

        const isLong = (ev.text || "").length > 2600;
        const isCollapsed = state.collapsedCards.has(ev.id);

        return `
          <article class="msg-lead-card ${lt.from} ${ev.status === "error" ? "is-error" : ""}" data-ev-id="${esc(ev.id)}">
            <div class="msg-lead-head">
              <div class="msg-lead-author">
                <span class="msg-lead-avatar ${lt.badge}">${leadBadgeIcon}</span>
                <strong class="msg-lead-name">${esc(evLeadName)}</strong>
                <span class="msg-lead-sub">${metaParts.join(" · ")}</span>
              </div>
              <div class="msg-hover-bar">
                ${isLong ? `<button class="btn btn-sm btn-ghost btn-toggle" data-eid="${esc(ev.id)}">${isCollapsed ? "展开" : "折叠"}</button>` : ""}
                <button class="btn btn-icon-sm btn-copy" data-eid="${esc(ev.id)}" title="复制内容">${IC.copy}</button>
                <button class="btn btn-icon-sm btn-del-ev" data-eid="${esc(ev.id)}" title="删除此条记录">${IC.trash}</button>
              </div>
            </div>
            <div class="msg-lead-body md ${isCollapsed ? "collapsed" : ""}">${renderMarkdown(ev.text)}</div>
          </article>`;
      })
      .join("");

    const liveTraceHtml = renderLiveTraceCardHtml({
      sess,
      roomWorkers,
      activeWorkers,
      getEngineLabel,
    });

    timelineEl.innerHTML = `<div class="timeline-inner">${cardsHtml}${liveTraceHtml}</div>`;
    document.getElementById("btnJumpSwarm")?.addEventListener("click", () => { state.activeView = "swarm"; renderAll(); });
    timelineEl.querySelectorAll("[data-jump-swarm]").forEach((el) => el.addEventListener("click", () => { state.activeView = "swarm"; renderAll(); }));
    timelineEl.querySelectorAll("[data-toggle-step]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.closest("button, a")) return;
        const id = el.dataset.toggleStep;
        if (!id) return;
        if (state.expandedStepCards.has(id)) state.expandedStepCards.delete(id);
        else state.expandedStepCards.add(id);
        renderAll();
      });
    });
    timelineEl.querySelectorAll(".btn-toggle").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.eid;
        if (state.collapsedCards.has(id)) state.collapsedCards.delete(id);
        else state.collapsedCards.add(id);
        renderAll();
      });
    });
    timelineEl.querySelectorAll(".btn-copy").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const ev = state.events.find((x) => x.id === btn.dataset.eid);
        if (ev) {
          await navigator.clipboard.writeText(ev.text || "");
          btn.style.color = "var(--codex)";
          setTimeout(() => (btn.style.color = ""), 1200);
        }
      });
    });
    timelineEl.querySelectorAll(".btn-del-ev").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = btn.dataset.eid;
        if (!id) return;
        const resp = await fetch(`/api/events/${encodeURIComponent(id)}`, { method: "DELETE" });
        if (resp.ok) {
          state.events = state.events.filter((x) => x.id !== id);
          state.expandedStepCards.delete(id);
          renderAll();
        }
      });
    });
  }

  if (document.getElementById("chkAutoScroll").checked) timelineEl.scrollTop = timelineEl.scrollHeight;
  renderComposer(sess, leadName, workerName, agyDisplayName, composerEl);
}

function renderComposer(sess, leadName, workerName, agyDisplayName, composerEl) {
  if (sess.isRoom && sess.room) {
    const r = sess.room;
    const busy = sess.leadRunning;
    const roster = Array.isArray(r.roster) ? r.roster : [];
    const isSolo = roster.length === 0;
    const leadAdapter = (state.adapters || []).find((a) => a.id === r.lead) || { supportsEffort: r.lead === "codex", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] };
    const leadModels = getModelsForEngine(r.lead);

    const leadOpts = [`<option value="">默认</option>`]
      .concat(leadModels.map((m) => `<option value="${esc(m.id)}" ${r.leadModel === m.id ? "selected" : ""}>${esc(m.label)}</option>`)).join("");
    const effortOpts = ["", ...(leadAdapter.efforts || [])]
      .map((e) => `<option value="${esc(e)}" ${(r.leadEffort || "") === e ? "selected" : ""}>${e || "默认"}</option>`).join("");

    const savedDraft = state.composerDrafts[r.id] ?? "";
    const prevReqWorker = document.getElementById("chkRequireWorker") ? document.getElementById("chkRequireWorker").checked : true;

    const deptPillsHtml = roster.map((dept) => `
      <button class="dept-pill ${dept.writeMode ? "writable" : ""}" data-edit-roster="1" title="点击编辑协作阵容：${esc(getEngineLabel(dept.engine))} 部门 · 上限 ${dept.maxInstances} · ${dept.writeMode ? "可写" : "只读"}">
        ${getEngineIconHtml(dept.engine)}
        <span>${esc(getEngineLabel(dept.engine))}</span>
        <span class="dept-pill-cnt">×${dept.maxInstances}</span>
        ${dept.writeMode ? IC.edit : IC.lock}
      </button>`).join("");

    composerEl.innerHTML = `
      <div class="composer-card">
        <textarea id="msgInput" placeholder="${isSolo ? `直接与 ${leadName} 对话…（单引擎原生上下文）` : `向主控 ${leadName} 下达任务…（严格在已授权 ${roster.length} 个协作部门内派单）`}" ${busy ? "disabled" : ""}>${esc(savedDraft)}</textarea>
        <div class="composer-controls">
          <button class="cmp-btn cwd-btn" id="btnPickDir" title="工作目录：${esc(r.cwd)}（点击切换）">
            ${IC.folder}<span>${esc(shortDirName(r.cwd))}</span>
          </button>
          <div class="cmp-pill" title="主控模型">
            <span class="cmp-pill-label">${leadName}</span>
            <select id="cfgLeadModel">${leadOpts}</select>
          </div>
          ${leadAdapter.supportsEffort ? `
            <div class="cmp-pill" title="主控思考深度">
              <span class="cmp-pill-label">思考</span>
              <select id="cfgLeadEffort">${effortOpts}</select>
            </div>` : ""}
          <button class="cmp-btn ${r.writeMode ? "writable" : ""}" id="btnTogglePerm" title="主控自身权限：点击切换只读 / 可写">
            ${r.writeMode ? IC.edit : IC.lock}<span>${r.writeMode ? "主控可写" : "主控只读"}</span>
          </button>
          ${deptPillsHtml}
          <button class="cmp-btn" id="btnEditRoster" title="配置或增减本协作室的协作引擎与部门人数上限 (0..N)">
            ${IC.plus}<span>${isSolo ? "添加协作阵容" : "调整阵容"}</span>
          </button>
        </div>
        <div class="composer-actions">
          ${isSolo
            ? `<span style="font-size:11.5px;color:var(--text-2);">单引擎模式 · 不会触发跨引擎派单</span>`
            : `<label class="chk">
                <input type="checkbox" id="chkRequireWorker" ${prevReqWorker ? "checked" : ""} />
                <span>本轮协同阵容（${roster.length} 部门）</span>
              </label>`}
          <div style="display:flex;gap:8px;align-items:center;">
            <span class="kbd-hint">Ctrl + Enter</span>
            ${busy ? `<button class="btn btn-sm btn-danger" id="btnAbort">${IC.stop}<span>中止</span></button>` : ""}
            <button class="btn btn-sm ${getEngineThemeClasses(sess.lead).btnPrimary}" id="btnSend" ${busy ? "disabled" : ""}>
              ${busy ? '<span class="spinner"></span><span>处理中…</span>' : `${IC.send}<span>发送给 ${leadName}</span>`}
            </button>
          </div>
        </div>
      </div>`;

    document.getElementById("msgInput")?.addEventListener("input", (e) => {
      state.composerDrafts[r.id] = e.target.value;
    });

    const patchRoom = async (override = {}) => {
      const payload = {
        cwd: override.cwd !== undefined ? override.cwd : r.cwd,
        leadModel: document.getElementById("cfgLeadModel").value,
        leadEffort: document.getElementById("cfgLeadEffort")?.value ?? (r.leadEffort || ""),
        writeMode: override.writeMode !== undefined ? override.writeMode : r.writeMode,
      };
      const resp = await fetch(`/api/rooms/${encodeURIComponent(r.id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (resp.ok) { const data = await resp.json(); state.rooms.set(data.room.id, data.room); renderAll(); }
    };
    document.getElementById("cfgLeadModel")?.addEventListener("change", () => patchRoom());
    document.getElementById("cfgLeadEffort")?.addEventListener("change", () => patchRoom());
    document.getElementById("btnTogglePerm").addEventListener("click", () => patchRoom({ writeMode: !r.writeMode }));
    document.getElementById("btnEditRoster")?.addEventListener("click", () => roomModal.open(r));
    composerEl.querySelectorAll("[data-edit-roster]").forEach((b) => b.addEventListener("click", () => roomModal.open(r)));
    document.getElementById("btnPickDir").addEventListener("click", async () => {
      if (bridge) {
        const picked = await bridge.pickDirectory(r.cwd);
        if (picked) await patchRoom({ cwd: picked });
      } else {
        const manual = prompt("输入项目工作目录路径：", r.cwd);
        if (manual && manual.trim()) await patchRoom({ cwd: manual.trim() });
      }
    });

    const sendFn = async () => {
      const inp = document.getElementById("msgInput");
      const text = inp.value.trim();
      if (!text) return;
      const requireWorker = !isSolo && Boolean(document.getElementById("chkRequireWorker")?.checked);
      inp.value = "";
      state.composerDrafts[r.id] = "";
      const resp = await fetch(`/api/rooms/${encodeURIComponent(sess.id)}/message`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, requireWorker }),
      });
      if (!resp.ok) { const err = await resp.json().catch(() => ({})); alert(err.error || "发送失败"); }
    };
    document.getElementById("btnSend")?.addEventListener("click", sendFn);
    document.getElementById("msgInput")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendFn(); }
    });
    document.getElementById("btnAbort")?.addEventListener("click", async () => {
      await fetch(`/api/rooms/${encodeURIComponent(sess.id)}/abort`, { method: "POST" });
    });
  } else {
    composerEl.innerHTML = `
      <div class="passive-bar">
        <span>实时旁观模式：正在同步来自 ${esc(getEngineLabel(sess.lead))} 的跨引擎协作记录。</span>
        <button class="btn btn-sm btn-agy" id="btnSpawnFromMonitor">${IC.plus}<span>新建协作室</span></button>
      </div>`;
    document.getElementById("btnSpawnFromMonitor")?.addEventListener("click", () => roomModal.open(null));
  }
}

const diffModal = initDiffReviewModal({
  onWorkerUpdated: (w) => {
    const idx = state.swarmWorkers.findIndex((x) => x.id === w.id);
    if (idx >= 0) state.swarmWorkers[idx] = w;
    else state.swarmWorkers.unshift(w);
    renderAll();
  },
});

const roomModal = initRoomCreatorModal({
  state,
  bridge,
  getActiveAdapters,
  getEngineLabel,
  getEngineIconHtml,
  getEngineThemeClasses,
  getModelsForEngine,
  onSaved: (room, isNew) => {
    state.rooms.set(room.id, room);
    if (isNew) state.selectedSessionId = room.id;
    renderAll();
  },
});

const seminarModal = initSeminarCreatorModal({
  state,
  bridge,
  getActiveAdapters,
  getEngineLabel,
  getEngineIconHtml,
  getModelsForEngine,
  onCreated: (sem) => {
    state.seminars.set(sem.id, sem);
    state.selectedSessionId = sem.id;
    renderAll();
  },
});

// ===== Global Event Bindings =====
document.addEventListener("click", (e) => {
  const menu = document.getElementById("roomCleanMenu");
  if (menu && menu.classList.contains("open") && !e.target.closest(".room-clean-wrap")) {
    menu.classList.remove("open");
  }
});

// Single delegated click handler on #timeline for clickable file:// links, expandable trace steps, and code-copy buttons
document.getElementById("timeline").addEventListener("click", async (e) => {
  const fileLink = e.target.closest(".md-file-link");
  if (fileLink) {
    e.preventDefault();
    const raw = String(fileLink.dataset.fileUri || fileLink.dataset.fileHref || fileLink.getAttribute("href") || "").trim();
    if (raw.startsWith("file://")) {
      try {
        let p = decodeURIComponent(raw.replace(/^file:\/+/i, ""));
        if (/^[a-zA-Z]:/.test(p)) p = p.replace(/\//g, "\\");
        else p = `/${p}`;
        if (bridge) await bridge.openPath(p);
      } catch { /* ignore */ }
    }
    return;
  }
  const traceMain = e.target.closest(".trace-row.has-detail > .trace-row-main");
  if (traceMain) {
    e.stopPropagation();
    traceMain.parentElement?.classList.toggle("expanded");
    return;
  }
  const copyBtn = e.target.closest(".code-copy");
  if (copyBtn) {
    const code = codeBlockStore.get(copyBtn.dataset.cid);
    if (code != null) {
      await navigator.clipboard.writeText(code);
      copyBtn.textContent = "已复制";
      setTimeout(() => (copyBtn.textContent = "复制代码"), 1200);
    }
  }
});

document.getElementById("btnNewRoom").addEventListener("click", () => roomModal.open(null));
document.getElementById("btnNewSeminar").addEventListener("click", () => seminarModal.open());
document.getElementById("viewSwitch").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-view]");
  if (!btn) return;
  state.activeView = btn.dataset.view;
  renderAll();
});
document.getElementById("searchInput").addEventListener("input", (e) => { state.search = e.target.value; renderAll(); });
document.getElementById("engineFilterSelect").addEventListener("change", (e) => { state.engineFilter = e.target.value; renderAll(); });
document.getElementById("filterTabs").addEventListener("click", (e) => {
  const btn = e.target.closest(".tab");
  if (!btn) return;
  state.filter = btn.dataset.filter;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === btn));
  renderAll();
});
document.getElementById("btnClear").addEventListener("click", async () => {
  if (!confirm("确认清空历史事件日志？（协作室与 communication/ 存档不受影响）")) return;
  await fetch("/api/clear", { method: "POST" });
});

document.getElementById("btnQuickTheme").addEventListener("click", () => {
  state.theme = state.theme === "light" ? "dark" : "light";
  localStorage.setItem("as_theme", state.theme);
  renderAll();
});

// Multi-Tab Settings Modal
const settingsModal = document.getElementById("settingsModal");
const PANE_TITLES = {
  general: "常规与外观",
  collab: "协作与存档",
  engines: "引擎与集群",
  extensions: "扩展功能（规划中）",
};
function openSettingsModal(pane = "general") {
  settingsModal.classList.add("open");
  switchSettingsPane(pane);
  if (bridge) {
    bridge.getAlwaysOnTop().then((pinned) => {
      document.getElementById("chkPin").checked = Boolean(pinned);
    });
  }
}
function switchSettingsPane(pane) {
  document.getElementById("settingsPaneTitle").textContent = PANE_TITLES[pane] || "设置";
  document.querySelectorAll(".snav-btn").forEach((b) => b.classList.toggle("active", b.dataset.pane === pane));
  document.querySelectorAll(".settings-pane").forEach((p) => p.classList.toggle("active", p.dataset.paneBody === pane));
}
document.getElementById("btnSettings").addEventListener("click", () => openSettingsModal("general"));
document.getElementById("btnSettingsClose").addEventListener("click", () => settingsModal.classList.remove("open"));
settingsModal.addEventListener("click", (e) => { if (e.target === settingsModal) settingsModal.classList.remove("open"); });
document.getElementById("settingsNav").addEventListener("click", (e) => {
  const btn = e.target.closest(".snav-btn");
  if (btn) switchSettingsPane(btn.dataset.pane);
});

document.querySelectorAll("[data-style]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.jimiStyle = btn.dataset.style;
    localStorage.setItem("as_jimi_style", state.jimiStyle);
    renderAll();
    if (isJimiFanartActive() && state.currentLead === "antigravity") {
      setJimiBubbleTemp("已切换到二创星辉主题~", 3500, false, "happy");
    }
  });
});
document.querySelectorAll("[data-gpt-style]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.gptStyle = btn.dataset.gptStyle;
    localStorage.setItem("as_gpt_style", state.gptStyle);
    renderAll();
    if (isBailongActive() && state.currentLead === "codex") {
      setJimiBubbleTemp("哼，白龙霜华主题已就位，有事直说吧。", 3800, false, "idle");
    }
  });
});
document.querySelectorAll("[data-dsh-style]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.dshStyle = btn.dataset.dshStyle;
    localStorage.setItem("as_dsh_style", state.dshStyle);
    renderAll();
    if (isDafeiyuActive() && state.currentLead === "dsh") {
      setJimiBubbleTemp("咕噜咕噜~ 大肥鱼深海碧澜主题已就绪，随时出发！", 3800, false, "happy");
    }
  });
});
document.querySelectorAll("[data-theme-val]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.theme = btn.dataset.themeVal;
    localStorage.setItem("as_theme", state.theme);
    renderAll();
  });
});
document.querySelectorAll("[data-surface-val]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.surfaceStyle = btn.dataset.surfaceVal;
    localStorage.setItem("as_surface", state.surfaceStyle);
    renderAll();
  });
});
document.getElementById("chkMascot").addEventListener("change", (e) => {
  state.mascotOn = e.target.checked;
  localStorage.setItem("as_mascot", state.mascotOn ? "on" : "off");
  renderAll();
});
document.getElementById("chkPin").addEventListener("change", async () => {
  if (!bridge) return;
  const pinned = await bridge.toggleAlwaysOnTop();
  document.getElementById("chkPin").checked = Boolean(pinned);
});

async function triggerWake() {
  const btns = [document.getElementById("btnWake"), document.getElementById("btnWakeSettings")].filter(Boolean);
  btns.forEach((b) => (b.disabled = true));
  try {
    const r = await fetch("/api/engines/scan", { method: "POST" });
    if (r.ok) {
      const d = await r.json();
      if (d.engineStatus) state.engineStatus = d.engineStatus;
      if (d.adapters) state.adapters = d.adapters;
      if (d.modelsByEngine) state.catalog.modelsByEngine = d.modelsByEngine;
    } else if (bridge) {
      state.engineStatus = await bridge.wakeEngines();
    }
    renderAll();
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}
document.getElementById("btnWake").addEventListener("click", triggerWake);
document.getElementById("btnWakeSettings").addEventListener("click", triggerWake);
document.getElementById("btnOpenAdaptersDir").addEventListener("click", async () => {
  const dir = state.userAdaptersDir;
  if (bridge && dir) {
    await bridge.openPath(dir);
  } else if (dir) {
    alert(`用户插件目录：${dir}\n将自定义 *.mjs 适配器放入此目录后点击「重新扫描引擎与模型」即可动态加载。`);
  }
});
document.getElementById("btnOpenRolesDir").addEventListener("click", async () => {
  const dir = state.rolesDir;
  if (bridge && dir) await bridge.openPath(dir);
  else if (dir) alert(`角色模板目录：${dir}`);
});
document.getElementById("btnNewRoleTpl").addEventListener("click", () => {
  state.editingRoleId = "__new__";
  state.editingRoleDraft = {
    id: "",
    name: "",
    kind: "room",
    description: "",
    builtin: false,
    leadPrompt: "",
    roles: [{ role: "协作者 1", engineHint: "", stance: "", systemPrompt: "" }],
  };
  renderRoleLibrary();
});
document.getElementById("btnJumpRolesPane")?.addEventListener("click", () => switchSettingsPane("collab"));

document.getElementById("btnExport").addEventListener("click", async () => {
  const sess = buildSessions().find((s) => s.id === state.selectedSessionId);
  if (!sess || sess.events.length === 0) { alert("当前会话暂无可导出的消息。"); return; }
  const md = [`# ${sess.title}`, "", ...sess.events.map((e) => `## [${fmtTime(e.ts)}] ${e.kind} (${e.meta?.model || ""})\n\n${e.text}\n`)].join("\n");
  if (bridge) await bridge.exportMarkdown(`${sess.id}.md`, md);
});

// Chibi Mascot Interactions (Multi-Engine Agents Swarm Aware)
const JIMI_POKE_ACTIONS = [
  { pose: "happy", anim: "squish", particles: ["✦", "★", "♥"], line: "别戳星芒发卡啦，会闪到你的~" },
  { pose: "thinking", anim: "anim-tilt", particles: ["✦", "✧"], line: "复杂需求可以先开「圆桌研讨会」碰完方案，再一键转 Task Board 落地哦。" },
  { pose: "idle", anim: "anim-spin", particles: ["★", "✦"], line: "原地转一圈~ 只要在阵容里勾好部门，我就能帮你并行派单！" },
  { pose: "happy", anim: "squish", particles: ["✦", "♥"], line: "每个引擎都各自维护原生上下文与缓存，角色模板也只在首轮注入~" },
  { pose: "thinking", anim: "anim-tilt", particles: ["✦", "✧"], line: "多 Worker 并行改代码会自动进独立 Git Worktree，验收过门禁再合并最稳妥。" },
];
const BAILONG_POKE_ACTIONS = [
  { pose: "happy", anim: "anim-tilt", particles: ["✧", "✦"], line: "盯……别随便戳龙角，本龙正在校验各部门的边界风险呢。" },
  { pose: "thinking", anim: "squish", particles: ["✦", "✧"], line: "星象仪推演完毕——可写任务记得挂上验收门禁，测试没过一律打回返工。" },
  { pose: "idle", anim: "anim-spin", particles: ["✦", "✧"], line: "哼，算力很贵的；拿不准方向就先开一轮红蓝盲辩，别让锚定效应带偏了。" },
  { pose: "happy", anim: "squish", particles: ["✦", "★"], line: "原生上下文与压缩都是本龙自己管好的，各部门各司其职才够利落。" },
];
const DAFEIYU_POKE_ACTIONS = [
  { pose: "happy", anim: "squish", particles: ["✦", "○", "♥"], line: "咕噜咕噜~ 别捏鲸鱼发卡啦，会冒泡泡的！" },
  { pose: "thinking", anim: "anim-tilt", particles: ["○", "✧"], line: "深海算力已蓄满！多源模型随叫随到，高性价比深度推理交给我吧~" },
  { pose: "idle", anim: "anim-spin", particles: ["✦", "○"], line: "摆尾转一圈~ 不管当主控、协作部门还是圆桌专家，我都能稳稳接住！" },
  { pose: "happy", anim: "squish", particles: ["○", "✦"], line: "改代码都在独立 Worktree 里畅游，完全不会弄乱主工作区哦~" },
];
let pokeIdx = 0;

document.getElementById("jimiChibiBtn").addEventListener("click", () => {
  const mKey = activeMascotKey();
  const pool = mKey === "bailong" ? BAILONG_POKE_ACTIONS : mKey === "dafeiyu" ? DAFEIYU_POKE_ACTIONS : JIMI_POKE_ACTIONS;
  const act = pool[pokeIdx % pool.length];
  pokeIdx += 1;
  playJimiAnim(act.anim);
  spawnJimiParticles(act.particles);
  setJimiBubbleTemp(act.line, 4800, mKey !== "bailong" && act.pose === "happy", act.pose);
});
document.getElementById("btnJimiPat").addEventListener("click", () => {
  const mKey = activeMascotKey();
  if (mKey === "bailong") {
    state.bailongAffection += 1;
    localStorage.setItem("as_bailong_affection", String(state.bailongAffection));
    playJimiAnim("squish");
    spawnJimiParticles(["♥", "✧", "✦"]);
    const dLines = [
      `……别碰龙角！好吧，只准摸一下。(亲密度 ${state.bailongAffection})`,
      `哼，看在你这么乖的份上，下轮 Diff 验收本龙亲自替你把关。(亲密度 ${state.bailongAffection})`,
      `稍微有点舒服……咳，我是说继续推进任务看板吧！(亲密度 ${state.bailongAffection})`,
    ];
    setJimiBubbleTemp(dLines[state.bailongAffection % dLines.length], 5000, true, "idle");
  } else if (mKey === "dafeiyu") {
    state.dafeiyuAffection += 1;
    localStorage.setItem("as_dafeiyu_affection", String(state.dafeiyuAffection));
    playJimiAnim("squish");
    spawnJimiParticles(["♥", "○", "✦"]);
    const wLines = [
      `被摸头啦~ 深海动力 +100%，吐个好运泡泡给你！(亲密度 ${state.dafeiyuAffection})`,
      `呜哇好舒服… 下一轮推理一定帮你又快又省地搞定！(亲密度 ${state.dafeiyuAffection})`,
      `贴贴！只要阵容里叫到我，大肥鱼随时全速游过去支援~(亲密度 ${state.dafeiyuAffection})`,
    ];
    setJimiBubbleTemp(wLines[state.dafeiyuAffection % wLines.length], 5000, true, "happy");
  } else {
    state.jimiAffection += 1;
    localStorage.setItem("as_jimi_affection", String(state.jimiAffection));
    playJimiAnim("squish");
    spawnJimiParticles(["♥", "✦", "♥"]);
    const lines = [
      `被摸头啦，星辉能量满格！(亲密度 ${state.jimiAffection})`,
      `呼噜呼噜… 多智能体统筹动力 +100%！(亲密度 ${state.jimiAffection})`,
      `好耶！下一轮一定帮你把蜂群任务安排得明明白白！(亲密度 ${state.jimiAffection})`,
    ];
    setJimiBubbleTemp(lines[state.jimiAffection % lines.length], 5000, true, "happy");
  }
});
document.getElementById("btnJimiDetail").addEventListener("click", () => {
  document.getElementById("jimiDetailPop").classList.toggle("open");
});
document.getElementById("btnJimiReport").addEventListener("click", () => {
  playJimiAnim("anim-tilt");
  spawnJimiParticles(["✦", "✧"]);
  const activeList = getActiveAdapters();
  const statusStr = activeList
    .map((a) => `${getEngineLabel(a.id)}(${state.engineStatus?.[a.id]?.state === "ready" ? "在线" : "待检"})`)
    .join(" · ");
  const u = computeClientUsage(state.events).today;
  const mKey = activeMascotKey();
  const prefix = mKey === "bailong" ? "白龙简报" : mKey === "dafeiyu" ? "深海播报" : "星群播报";
  setJimiBubbleTemp(`${prefix}：${statusStr || "引擎扫描中"}｜今日已协作 ${u.agy.turns + u.codex.turns} 轮 (${fmtTok(u.agy.totalTokens + u.codex.totalTokens)} tok)。`, 6500, false, "thinking");
});

// Initialize Project communication/ Viewer Modal
function getCurrentProjectCwd() {
  const curr = buildSessions().find((s) => s.id === state.selectedSessionId);
  if (curr?.room?.cwd) return curr.room.cwd;
  if (curr?.seminar?.cwd) return curr.seminar.cwd;
  const lastWithCwd = [...(curr?.events || [])].reverse().find((e) => e.meta?.cwd);
  return lastWithCwd?.meta?.cwd || state.catalog.defaultCwd || "";
}
initCommViewer({ bridge, getCurrentProjectCwd, settingsModal });

// Focus-safe 1-second timer tick (NEVER calls renderAll!)
setInterval(tickElapsedTimers, 1000);

async function bootstrap() {
  const resp = await fetch("/api/state");
  const data = await resp.json();
  state.events = data.events || [];
  state.rooms = new Map((data.rooms || []).map((r) => [r.id, r]));
  state.seminars = new Map((data.seminars || []).map((s) => [s.id, s]));
  state.activeRuns = data.activeRuns || {};
  state.engineStatus = data.engineStatus || null;
  state.adapters = data.adapters || [];
  state.userAdaptersDir = data.userAdaptersDir || "";
  state.rolesDir = data.rolesDir || "";
  state.roleTemplates = data.roleTemplates || [];
  state.catalog = data.catalog || state.catalog;
  if (data.swarm) {
    state.swarmBoards = data.swarm.boards || {};
    state.swarmWorkers = data.swarm.workers || [];
  }
  renderAll();
  const activeLeadTheme = document.documentElement.getAttribute("data-lead-theme");
  if (activeLeadTheme === "jimi" || activeLeadTheme === "bailong" || activeLeadTheme === "dafeiyu") {
    const u = computeClientUsage(state.events).today;
    const totalTurns = u.agy.turns + u.codex.turns;
    const greet = activeLeadTheme === "bailong"
      ? (totalTurns > 0 ? `回来得正好，今日已推演 ${totalTurns} 轮，继续推进吧。` : "白龙已就位，随时可以排兵布阵。")
      : activeLeadTheme === "dafeiyu"
        ? (totalTurns > 0 ? `咕噜~ 欢迎回来！今日已协作 ${totalTurns} 轮，大肥鱼随时待命~` : "深海碧澜充能完毕，有任务随时交给我~")
        : (totalTurns > 0 ? `欢迎回来！今日已协作 ${totalTurns} 轮，点我随时互动~` : "星辉充能完毕，有任务随时发令给蜂群阵容~");
    setJimiBubbleTemp(greet, 4800, false, "idle");
  }

  const es = new EventSource("/api/stream");
  es.addEventListener("bridge_event", (e) => {
    const ev = JSON.parse(e.data);
    if (!state.events.some((x) => x.id === ev.id)) {
      state.events.push(ev);
      if (!state.selectedSessionId) state.selectedSessionId = ev.sessionId;
      if (ev.kind === "lead_to_user" || ev.kind === "worker_to_lead") {
        const dur = ev.meta?.durationMs != null ? ` ${fmtDur(ev.meta.durationMs)}` : "";
        const tok = ev.meta?.usage?.total_tokens ? ` · ${fmtTok(ev.meta.usage.total_tokens)} tok` : "";
        if (ev.status === "error") {
          setJimiBubbleTemp("这一步遇到点状况，点开卡片看看详情吧。", 8000, false, "thinking");
        } else if (ev.kind === "worker_to_lead") {
          playJimiAnim("squish"); spawnJimiParticles(["✦", "★"]);
          setJimiBubbleTemp(`收到协作者汇报啦（${dur.trim() || "完成"}${tok}），正在整理给你。`, 7000, true, "happy");
        } else {
          playJimiAnim("squish"); spawnJimiParticles(["★", "♥", "✦"]);
          setJimiBubbleTemp(`任务已完成！（${dur.trim() || "完成"}${tok}）快来验收吧~`, 8000, true, "happy");
        }
      }
      renderAll();
    }
  });
  es.addEventListener("room_updated", (e) => { const r = JSON.parse(e.data); state.rooms.set(r.id, r); renderAll(); });
  es.addEventListener("room_deleted", (e) => { const d = JSON.parse(e.data); state.rooms.delete(d.id); renderAll(); });
  es.addEventListener("run_state", (e) => {
    const rs = JSON.parse(e.data);
    const wasRunning = Boolean(state.activeRuns[rs.roomId]?.running);
    if (rs.running) {
      const prevTraces = state.activeRuns[rs.roomId]?.traces || [];
      state.activeRuns[rs.roomId] = { ...rs, traces: prevTraces };
      // If already running for the selected room, only update status banner text in-place (no full re-render!)
      if (wasRunning && rs.roomId === state.selectedSessionId) {
        const leadLabel = getEngineLabel(rs.lead);
        const bannerTxt = document.querySelector("#liveBanner .live-banner-text");
        if (bannerTxt && rs.statusText) {
          bannerTxt.textContent = `${leadLabel} ${rs.statusText}`;
          return;
        }
      }
    } else {
      delete state.activeRuns[rs.roomId];
    }
    renderAll();
  });
  es.addEventListener("lead_trace", (e) => {
    const lt = JSON.parse(e.data);
    if (!state.activeRuns[lt.roomId]) {
      state.activeRuns[lt.roomId] = { running: true, lead: lt.lead, startedAt: Date.now(), traces: [] };
    }
    const arr = state.activeRuns[lt.roomId].traces || [];
    if (lt.replaceItemId) {
      const idx = arr.findIndex((x) => x.itemId && x.itemId === lt.replaceItemId);
      if (idx >= 0) arr[idx] = lt.entry;
      else arr.push(lt.entry);
    } else {
      arr.push(lt.entry);
    }
    state.activeRuns[lt.roomId].traces = arr.slice(-40);
    if (lt.roomId !== state.selectedSessionId) return;
    const leadLabel = getEngineLabel(lt.lead);
    const bannerTxt = lt.entry?.detail ? `${leadLabel} ${lt.entry.label} · ${lt.entry.detail.slice(0, 60)}` : `${leadLabel} ${lt.entry?.label || ""}`;
    const patched = patchTraceDom({ targetKey: "lead", entry: lt.entry, replaceItemId: lt.replaceItemId || null, liveBannerText: bannerTxt });
    if (!patched && state.activeView === "chat") renderAll();
  });
  es.addEventListener("swarm_board_updated", (e) => {
    const b = JSON.parse(e.data);
    if (b?.roomId) state.swarmBoards[b.roomId] = b;
    renderAll();
  });
  es.addEventListener("swarm_worker_updated", (e) => {
    const w = JSON.parse(e.data);
    const idx = state.swarmWorkers.findIndex((x) => x.id === w.id);
    if (idx >= 0) state.swarmWorkers[idx] = w;
    else state.swarmWorkers.unshift(w);
    renderAll();
  });
  es.addEventListener("swarm_worker_deleted", (e) => {
    const d = JSON.parse(e.data);
    if (d?.id) {
      state.swarmWorkers = state.swarmWorkers.filter((x) => x.id !== d.id);
      state.expandedWorkerIds.delete(d.id);
      state.collapsedWorkerIds.delete(d.id);
      renderAll();
    }
  });
  es.addEventListener("swarm_worker_trace", (e) => {
    const wt = JSON.parse(e.data);
    const w = state.swarmWorkers.find((x) => x.id === wt.workerId);
    if (!w) return;
    if (!Array.isArray(w.traces)) w.traces = [];
    if (wt.replaceItemId) {
      const idx = w.traces.findIndex((x) => x.itemId && x.itemId === wt.replaceItemId);
      if (idx >= 0) w.traces[idx] = wt.entry;
      else w.traces.push(wt.entry);
    } else {
      w.traces.push(wt.entry);
    }
    if (w.traces.length > 60) w.traces = w.traces.slice(-60);
    if (wt.roomId !== state.selectedSessionId) return;
    // Patch trace row in-place in Swarm Dashboard OR mini-worker chip in Chat View — zero full re-render!
    const patched = patchTraceDom({ targetKey: wt.workerId, entry: wt.entry, replaceItemId: wt.replaceItemId || null, miniWorkerId: wt.workerId });
    if (!patched && state.activeView === "chat") {
      const chipLast = document.querySelector(`[data-mini-worker="${CSS.escape(wt.workerId)}"] .mini-worker-last`);
      if (chipLast && wt.entry?.label) chipLast.textContent = wt.entry.label;
    }
  });
  es.addEventListener("event_deleted", (e) => {
    const d = JSON.parse(e.data);
    if (d?.id) {
      state.events = state.events.filter((x) => x.id !== d.id);
      renderAll();
    }
  });
  es.addEventListener("room_cleared", (e) => {
    const d = JSON.parse(e.data);
    const rid = d?.roomId;
    if (!rid) return;
    const matchedCalls = new Set(state.events.filter((ev) => ev.sessionId === rid && ev.callId).map((ev) => ev.callId));
    state.events = state.events.filter((ev) => ev.sessionId !== rid && !(ev.callId && matchedCalls.has(ev.callId)));
    if (d.clearSwarm) {
      state.swarmWorkers = state.swarmWorkers.filter((w) => w.roomId !== rid);
      delete state.swarmBoards[rid];
    }
    if (d.room) state.rooms.set(d.room.id, d.room);
    renderAll();
  });
  es.addEventListener("seminar_updated", (e) => {
    const sem = JSON.parse(e.data);
    if (sem?.id) state.seminars.set(sem.id, sem);
    renderAll();
  });
  es.addEventListener("seminar_deleted", (e) => {
    const d = JSON.parse(e.data);
    state.seminars.delete(d.id);
    renderAll();
  });
  es.addEventListener("seminar_message", (e) => {
    const { seminarId, message } = JSON.parse(e.data);
    const sem = state.seminars.get(seminarId);
    if (sem && message && !sem.messages.some((m) => m.id === message.id)) {
      sem.messages.push(message);
      sem.updatedAt = message.ts;
      renderAll();
    }
  });
  es.addEventListener("seminar_trace", (e) => {
    const st = JSON.parse(e.data);
    const sem = state.seminars.get(st.seminarId);
    const p = sem?.participants?.find((x) => x.id === st.participantId);
    if (p) {
      if (!Array.isArray(p.traces)) p.traces = [];
      p.traces.push(st.entry);
      if (p.traces.length > 40) p.traces = p.traces.slice(-40);
      if (st.seminarId === state.selectedSessionId) {
        patchTraceDom({ targetKey: `sem:${st.participantId}`, entry: st.entry });
      }
    }
  });
  es.addEventListener("engine_status", (e) => { state.engineStatus = JSON.parse(e.data); renderAll(); });
  es.addEventListener("adapters_updated", (e) => {
    const d = JSON.parse(e.data);
    if (Array.isArray(d.adapters)) state.adapters = d.adapters;
    if (d.modelsByEngine) state.catalog.modelsByEngine = d.modelsByEngine;
    renderAll();
  });
  es.addEventListener("roles_updated", (e) => {
    const d = JSON.parse(e.data);
    if (Array.isArray(d.templates)) state.roleTemplates = d.templates;
    if (d.rolesDir) state.rolesDir = d.rolesDir;
    renderRoleLibrary();
  });
  es.addEventListener("cleared", () => { state.events = []; renderAll(); });
}

bootstrap();
