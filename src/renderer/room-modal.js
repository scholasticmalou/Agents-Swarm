// Unified Room Creator & Organization Roster Editor Modal

import { IC } from "./assets.js";
import { esc, shortDirName } from "./markdown.js";

const SCALE_OPTIONS = [
  { id: "lead_auto", label: "主控动态决定 (1..上限)" },
  { id: "fixed", label: "固定开满人数" },
  { id: "negotiated", label: "主控与部门协商扩编" },
];

export function initRoomCreatorModal({
  state,
  bridge,
  getActiveAdapters,
  getEngineLabel,
  getEngineIconHtml,
  getEngineThemeClasses,
  getModelsForEngine,
  onSaved,
}) {
  const modal = document.getElementById("roomCreatorModal");
  const bodyEl = document.getElementById("rcBody");
  const titleEl = document.getElementById("rcModalTitle");
  const saveBtn = document.getElementById("btnRcSave");

  document.getElementById("btnRcClose").innerHTML = IC.close;

  let editingRoomId = null;
  let draft = null;
  let genOpen = false;
  let genBusy = false;
  let genReq = "";
  let genTplName = "";
  let genTplDesc = "";
  let expandedPrompts = new Set();

  function getAdapters() {
    const active = getActiveAdapters ? getActiveAdapters() : (state.adapters || []);
    if (active.length > 0) return active;
    return [
      { id: "antigravity", displayName: "Gemini", engineName: "Antigravity", supportsEffort: false, efforts: [], capabilities: "长上下文与架构规划", hardMaxInstances: 3 },
      { id: "codex", displayName: "GPT", engineName: "Codex", supportsEffort: true, efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], capabilities: "精准编码、边界审计与测试", hardMaxInstances: 3 },
    ];
  }

  function getRoomTemplates() {
    return (state.roleTemplates || []).filter((t) => t.kind === "room" || t.kind === "any");
  }

  function makeDeptEntry(engId, overrides = {}) {
    return {
      engine: engId,
      model: "",
      effort: "",
      roleName: "",
      systemPrompt: "",
      writeMode: false,
      maxInstances: 3,
      scaleMode: "lead_auto",
      ...overrides,
    };
  }

  function applyRoleTemplate(tpl) {
    if (!tpl || !draft) return;
    const adapters = getAdapters();
    draft.roleTemplateId = tpl.id || "";
    draft.leadPrompt = tpl.leadPrompt || "";
    genTplName = tpl.name || "";
    genTplDesc = tpl.description || "";
    const tplRoles = Array.isArray(tpl.roles) ? tpl.roles : [];
    if (tplRoles.length > 0) {
      if (draft.roster.length > 0) {
        // Map roles onto existing selected departments first
        draft.roster.forEach((dept, idx) => {
          const r = tplRoles[idx];
          if (r) {
            dept.roleName = r.role || dept.roleName || "";
            dept.systemPrompt = r.systemPrompt || "";
          }
        });
      } else {
        // Populate departments using engineHint when installed, falling back to available adapters
        const used = new Set();
        const nextRoster = [];
        for (let i = 0; i < tplRoles.length; i += 1) {
          const r = tplRoles[i];
          let eng = adapters.find((a) => a.id === r.engineHint && !used.has(a.id))?.id;
          if (!eng) eng = adapters.find((a) => a.id !== draft.lead && !used.has(a.id))?.id;
          if (!eng) eng = adapters.find((a) => !used.has(a.id))?.id;
          if (!eng) break;
          used.add(eng);
          nextRoster.push(makeDeptEntry(eng, {
            maxInstances: tplRoles.length === 1 ? 1 : 2,
            roleName: r.role || "",
            systemPrompt: r.systemPrompt || "",
          }));
        }
        draft.roster = nextRoster;
      }
    }
    if (draft.leadPrompt) expandedPrompts.add("__lead__");
    for (const d of draft.roster) {
      if (d.systemPrompt) expandedPrompts.add(d.engine);
    }
    render();
  }

  function open(existingRoom = null) {
    editingRoomId = existingRoom ? existingRoom.id : null;
    genOpen = false;
    genBusy = false;
    genReq = "";
    genTplName = "";
    genTplDesc = "";
    expandedPrompts = new Set();
    const adapters = getAdapters();
    if (existingRoom) {
      titleEl.textContent = "编辑协作室 · 主控与协作阵容";
      saveBtn.textContent = "保存阵容";
      draft = {
        title: existingRoom.title || "",
        cwd: existingRoom.cwd || state.catalog.defaultCwd || "",
        lead: existingRoom.lead || adapters[0]?.id || "antigravity",
        leadModel: existingRoom.leadModel || "",
        leadEffort: existingRoom.leadEffort || "",
        leadPrompt: existingRoom.leadPrompt || "",
        roleTemplateId: existingRoom.roleTemplateId || "",
        worktreeIsolation: existingRoom.worktreeIsolation !== false,
        verifyCommand: existingRoom.verifyCommand || "",
        writeMode: Boolean(existingRoom.writeMode),
        roster: (existingRoom.roster || []).map((r) => ({ roleName: "", systemPrompt: "", ...r })),
      };
      if (draft.leadPrompt) expandedPrompts.add("__lead__");
    } else {
      titleEl.textContent = "新建协作室 · 组织架构配置";
      saveBtn.textContent = "创建协作室";
      const defaultLead = adapters[0]?.id || "antigravity";
      const defaultSecond = adapters.find((a) => a.id !== defaultLead)?.id || null;
      draft = {
        title: "",
        cwd: state.catalog.defaultCwd || "",
        lead: defaultLead,
        leadModel: "",
        leadEffort: "",
        leadPrompt: "",
        roleTemplateId: "",
        worktreeIsolation: true,
        verifyCommand: "",
        writeMode: false,
        roster: defaultSecond ? [makeDeptEntry(defaultSecond, { maxInstances: 2 })] : [],
      };
    }
    render();
    modal.classList.add("open");
  }

  function close() {
    modal.classList.remove("open");
    editingRoomId = null;
  }

  function applyPreset(kind) {
    const adapters = getAdapters();
    const other = adapters.find((a) => a.id !== draft.lead)?.id || draft.lead;
    if (kind === "solo") {
      draft.roster = [];
    } else if (kind === "1v1") {
      draft.roster = [makeDeptEntry(other, { maxInstances: 1, scaleMode: "fixed" })];
    } else if (kind === "1vn") {
      draft.roster = adapters.map((a) => makeDeptEntry(a.id, { maxInstances: a.id === other ? 3 : 2, scaleMode: "lead_auto" }));
    } else if (kind === "same_team") {
      draft.roster = [makeDeptEntry(draft.lead, { maxInstances: 3, scaleMode: "lead_auto" })];
    }
    render();
  }

  function render() {
    const adapters = getAdapters();
    const leadAdapter = adapters.find((a) => a.id === draft.lead) || adapters[0];
    const leadModels = getModelsForEngine(draft.lead);
    const leadModelOpts = [`<option value="">默认模型</option>`]
      .concat(leadModels.map((m) => `<option value="${esc(m.id)}" ${draft.leadModel === m.id ? "selected" : ""}>${esc(m.label)}</option>`))
      .join("");
    const leadEffortOpts = ["", ...(leadAdapter.efforts || [])]
      .map((e) => `<option value="${esc(e)}" ${draft.leadEffort === e ? "selected" : ""}>${e || "默认"}</option>`)
      .join("");

    const rosterMap = new Map(draft.roster.map((r) => [r.engine, r]));
    const roomTemplates = getRoomTemplates();
    const leadPromptOpen = expandedPrompts.has("__lead__") || Boolean(draft.leadPrompt);

    bodyEl.innerHTML = `
      ${!editingRoomId ? `
        <div>
          <div class="rc-section-label"><span>快捷编组预设</span></div>
          <div class="rc-presets">
            <button class="btn btn-sm" data-rc-preset="solo">纯单引擎（无协作）</button>
            <button class="btn btn-sm" data-rc-preset="1v1">1v1 双引擎</button>
            <button class="btn btn-sm" data-rc-preset="1vn">1vN 全引擎多部门</button>
            <button class="btn btn-sm" data-rc-preset="same_team">同引擎并行小组 (×3)</button>
          </div>
        </div>` : ""}

      <div class="role-bar">
        <div class="role-bar-row">
          <span style="font-size:11.5px;font-weight:700;color:var(--text-1);white-space:nowrap;">角色提示词模板</span>
          <select id="rcRoleTplSel">
            <option value="">选择预设 / 已保存模板（role/）…</option>
            ${roomTemplates.map((t) => `<option value="${esc(t.id)}" ${draft.roleTemplateId === t.id ? "selected" : ""}>${t.builtin ? "[内置] " : ""}${esc(t.name)}</option>`).join("")}
          </select>
          <button class="btn btn-sm btn-agy" id="btnRcToggleGen" title="由当前主控模型按你的需求为主控和协作者生成一套角色提示词">${IC.cpu}<span>主控 AI 生成</span></button>
          <button class="btn btn-sm" id="btnRcSaveTpl" title="将当前主控与部门角色提示词常驻保存到 role/ 目录">${IC.archive}<span>存为模板</span></button>
        </div>
        ${genOpen ? `
          <div class="role-gen-box">
            <div style="font-size:11px;color:var(--text-2);">将由当前主控引擎 <strong>${esc(getEngineLabel(draft.lead))}</strong>${draft.leadModel ? ` (${esc(draft.leadModel)})` : ""} 根据下方需求，为主控和已选 ${draft.roster.length} 个协作部门定制角色提示词草稿（生成后可自由修改并常驻保存）。</div>
            <textarea id="rcGenReqInput" placeholder="描述你的任务场景与协作要求，例如：我要重构 Python 生信单细胞管线，重点关注内存控制、数值精度、单元测试与文档清晰度…" ${genBusy ? "disabled" : ""}>${esc(genReq)}</textarea>
            <div style="display:flex;justify-content:flex-end;gap:6px;">
              <button class="btn btn-sm btn-ghost" id="btnRcGenClose" ${genBusy ? "disabled" : ""}>收起</button>
              <button class="btn btn-sm btn-primary-agy" id="btnRcRunGen" ${genBusy ? "disabled" : ""}>${genBusy ? '<span class="spinner"></span><span>主控生成中…</span>' : '<span>生成角色草稿</span>'}</button>
            </div>
          </div>` : ""}
      </div>

      <div class="rc-row-2">
        <div class="rc-field">
          <label>协作室名称（留空自动生成）</label>
          <input type="text" id="rcTitleInput" placeholder="例如：BIOAI 核心架构攻关" value="${esc(draft.title)}" />
        </div>
        <div class="rc-field">
          <label>项目工作目录</label>
          <button class="btn btn-sm" id="rcPickCwd" style="justify-content:flex-start;height:34px;" title="${esc(draft.cwd)}">
            ${IC.folder}<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(shortDirName(draft.cwd))}</span>
          </button>
        </div>
      </div>

      <div class="rc-row-2">
        <div class="rc-field">
          <label style="display:inline-flex;align-items:center;gap:7px;cursor:pointer;">
            <input type="checkbox" id="rcWorktreeChk" ${draft.worktreeIsolation ? "checked" : ""} />
            <span style="color:var(--text-1);font-weight:600;">可写 Worker 自动启用 Git Worktree 写隔离</span>
          </label>
          <span style="font-size:10.5px;color:var(--text-2);">每个可写 Worker 在独立分支改代码，支持 Diff 审查、一键合并或回滚。</span>
        </div>
        <div class="rc-field">
          <label>默认验收门禁命令（可选 · 完成后自动在 Worktree 内执行）</label>
          <input type="text" id="rcVerifyCmdInput" placeholder="例如：npm test / pytest / node --check src/index.mjs" value="${esc(draft.verifyCommand || "")}" style="font-family:var(--mono);font-size:11.5px;" />
        </div>
      </div>

      <div>
        <div class="rc-section-label">
          <span>1. 主控引擎（单选 1 家 · 统筹与直接对话）</span>
          ${editingRoomId ? '<span style="font-size:11px;color:var(--text-2);font-weight:400;">已创建房间的主控引擎保持固定以保护原生上下文</span>' : ""}
        </div>
        <div class="rc-engine-grid">
          ${adapters.map((a) => {
            const sel = draft.lead === a.id;
            const cls = sel ? (getEngineThemeClasses ? getEngineThemeClasses(a.id).selectedCard : "selected") : "";
            return `
              <div class="rc-engine-card ${cls}" data-rc-lead="${esc(a.id)}" ${editingRoomId ? 'style="opacity:0.85;cursor:default;"' : ""}>
                <div class="rc-engine-head">
                  <span style="display:inline-flex;align-items:center;gap:6px;">${getEngineIconHtml(a.id)}${esc(getEngineLabel(a.id))} <span style="font-weight:500;color:var(--text-2);font-size:11px;">(${esc(a.engineName)})</span></span>
                  ${sel ? '<span class="tag-ready">主控</span>' : ""}
                </div>
                <div class="rc-engine-desc">${esc(a.capabilities)}</div>
              </div>`;
          }).join("")}
        </div>
        <div class="rc-row-2" style="margin-top:8px;">
          <div class="rc-field">
            <label>主控默认模型</label>
            <select id="rcLeadModel">${leadModelOpts}</select>
          </div>
          <div class="rc-field" style="display:flex;flex-direction:row;gap:8px;align-items:end;">
            ${leadAdapter.supportsEffort ? `
              <div style="flex:1;display:flex;flex-direction:column;gap:5px;">
                <label>主控思考深度</label>
                <select id="rcLeadEffort">${leadEffortOpts}</select>
              </div>` : ""}
            <button class="cmp-btn ${draft.writeMode ? "writable" : ""}" id="rcLeadPerm" style="height:34px;">
              ${draft.writeMode ? IC.edit : IC.lock}<span>主控${draft.writeMode ? "可写" : "只读"}</span>
            </button>
            <button class="btn btn-sm ${draft.leadPrompt ? "btn-prompt-has" : ""}" id="btnRcLeadPromptToggle" style="height:34px;">主控提示词</button>
          </div>
        </div>
        ${leadPromptOpen ? `
          <div class="rc-field" style="margin-top:8px;">
            <label>主控角色提示词（仅首轮注入原生会话，后续由原生上下文延续）</label>
            <textarea class="rc-prompt-area" id="rcLeadPromptInput" placeholder="例如：你是技术架构总控，负责拆解任务、严格按授权阵容派单与验收…">${esc(draft.leadPrompt || "")}</textarea>
          </div>` : ""}
      </div>

      <div>
        <div class="rc-section-label">
          <span>2. 协作阵容 / 部门小组（多选 0..N 家 · 留空即为纯单引擎模式）</span>
          <span style="font-size:11px;color:var(--text-2);font-weight:500;">已选 ${draft.roster.length} 个部门</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${adapters.map((a) => {
            const dept = rosterMap.get(a.id);
            const enabled = Boolean(dept);
            const models = getModelsForEngine(a.id);
            const mOpts = [`<option value="">默认模型</option>`]
              .concat(models.map((m) => `<option value="${esc(m.id)}" ${dept?.model === m.id ? "selected" : ""}>${esc(m.label)}</option>`))
              .join("");
            const eOpts = ["", ...(a.efforts || [])]
              .map((e) => `<option value="${esc(e)}" ${dept?.effort === e ? "selected" : ""}>${e || "默认"}</option>`)
              .join("");
            return `
              <div class="rc-dept-card ${enabled ? "enabled" : ""}" data-rc-dept="${esc(a.id)}">
                <div class="rc-dept-top">
                  <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px;font-weight:700;color:var(--text-0);">
                    <input type="checkbox" class="rc-dept-chk" data-eng="${esc(a.id)}" ${enabled ? "checked" : ""} />
                    ${getEngineIconHtml(a.id)}
                    <span>${esc(getEngineLabel(a.id))} 部门</span>
                    <span style="font-weight:400;font-size:11px;color:var(--text-2);">(${esc(a.engineName)}${a.id === draft.lead ? " · 同引擎小组" : ""})</span>
                  </label>
                  ${enabled ? `<span class="chip">上限 ${dept.maxInstances} / ${a.hardMaxInstances || 3} 实例</span>` : `<span style="font-size:11px;color:var(--text-2);">未编入阵容</span>`}
                </div>
                ${enabled ? `
                  <div class="rc-dept-controls">
                    <div class="rc-field">
                      <label>小组上限（最多 ${a.hardMaxInstances || 3}）</label>
                      <select class="rc-dept-max" data-eng="${esc(a.id)}">
                        ${[1, 2, 3].map((n) => `<option value="${n}" ${Number(dept.maxInstances) === n ? "selected" : ""}>最多 ${n} 个实例</option>`).join("")}
                      </select>
                    </div>
                    <div class="rc-field">
                      <label>扩编决策方式</label>
                      <select class="rc-dept-scale" data-eng="${esc(a.id)}">
                        ${SCALE_OPTIONS.map((o) => `<option value="${o.id}" ${dept.scaleMode === o.id ? "selected" : ""}>${o.label}</option>`).join("")}
                      </select>
                    </div>
                    <div class="rc-field">
                      <label>部门默认模型${a.supportsEffort ? " / 思考" : ""}</label>
                      <div style="display:flex;gap:4px;">
                        <select class="rc-dept-model" data-eng="${esc(a.id)}" style="flex:1;min-width:0;">${mOpts}</select>
                        ${a.supportsEffort ? `<select class="rc-dept-effort" data-eng="${esc(a.id)}" style="width:68px;">${eOpts}</select>` : ""}
                      </div>
                    </div>
                    <button class="cmp-btn ${dept.writeMode ? "writable" : ""} rc-dept-perm" data-eng="${esc(a.id)}" style="height:28px;" title="权限上限：只读部门主控无法提权写入">
                      ${dept.writeMode ? IC.edit : IC.lock}<span>${dept.writeMode ? "可写" : "只读"}</span>
                    </button>
                  </div>
                  <div style="display:flex;gap:6px;align-items:center;margin-top:2px;">
                    <input type="text" class="rc-dept-role" data-eng="${esc(a.id)}" placeholder="部门角色名（可选，如：工程审计官）" value="${esc(dept.roleName || "")}" style="flex:1;height:28px;background:var(--bg-1);border:1px solid var(--border);border-radius:6px;color:var(--text-0);padding:0 8px;font-size:11.5px;outline:none;" />
                    <button class="btn btn-sm ${dept.systemPrompt ? "btn-prompt-has" : ""} rc-dept-prompt-toggle" data-eng="${esc(a.id)}">${expandedPrompts.has(a.id) ? "收起提示词" : dept.systemPrompt ? "编辑提示词 ✓" : "角色提示词"}</button>
                  </div>
                  ${expandedPrompts.has(a.id) ? `<textarea class="rc-prompt-area rc-dept-prompt" data-eng="${esc(a.id)}" placeholder="给该协作部门 Worker 首轮注入的角色提示词（职责边界、关注重点、汇报规范）…">${esc(dept.systemPrompt || "")}</textarea>` : ""}` : ""}
              </div>`;
          }).join("")}
        </div>
      </div>
    `;

    // Role template & AI generator bindings
    document.getElementById("rcRoleTplSel")?.addEventListener("change", (e) => {
      const tpl = getRoomTemplates().find((t) => t.id === e.target.value);
      if (tpl) applyRoleTemplate(tpl);
    });
    document.getElementById("btnRcToggleGen")?.addEventListener("click", () => { genOpen = !genOpen; render(); });
    document.getElementById("btnRcGenClose")?.addEventListener("click", () => { genOpen = false; render(); });
    document.getElementById("rcGenReqInput")?.addEventListener("input", (e) => { genReq = e.target.value; });
    document.getElementById("btnRcRunGen")?.addEventListener("click", async () => {
      if (!genReq.trim()) { alert("请先填写你的任务场景或协作要求。"); return; }
      genBusy = true;
      render();
      try {
        const targets = draft.roster.length > 0
          ? draft.roster.map((d) => ({ engine: d.engine, label: getEngineLabel(d.engine), role: d.roleName || "" }))
          : [{ engine: draft.lead, label: getEngineLabel(draft.lead), role: "主控独立执行" }];
        const resp = await fetch("/api/roles/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: "room",
            generatorEngine: draft.lead,
            generatorModel: draft.leadModel || "",
            generatorEffort: draft.leadEffort || "",
            requirement: genReq.trim(),
            targets,
            cwd: draft.cwd || state.catalog.defaultCwd || "",
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) { alert(data.error || "主控生成角色模板失败"); return; }
        if (data.draft) {
          applyRoleTemplate(data.draft);
          genOpen = false;
        }
      } finally {
        genBusy = false;
        render();
      }
    });
    document.getElementById("btnRcSaveTpl")?.addEventListener("click", async () => {
      if (!draft.leadPrompt && !draft.roster.some((r) => r.systemPrompt)) {
        alert("当前主控与协作部门均未填写提示词，请先套用、编辑或让主控 AI 生成后再保存。");
        return;
      }
      const name = prompt("为这套角色提示词模板命名（将常驻保存到 role/ 目录）：", genTplName || draft.title || "我的协作角色模板");
      if (!name || !name.trim()) return;
      const resp = await fetch("/api/roles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          kind: "room",
          description: genTplDesc || `主控 ${getEngineLabel(draft.lead)} 协作角色模板`,
          leadPrompt: draft.leadPrompt || "",
          roles: draft.roster.map((d) => ({
            role: d.roleName || `${getEngineLabel(d.engine)} 协作者`,
            engineHint: d.engine,
            stance: "",
            systemPrompt: d.systemPrompt || "",
          })),
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) { alert(data.error || "保存模板失败"); return; }
      if (data.templates) state.roleTemplates = data.templates;
      if (data.template?.id) draft.roleTemplateId = data.template.id;
      genTplName = name.trim();
      render();
      alert(`已常驻保存至 role/${data.template.id}.json`);
    });
    document.getElementById("btnRcLeadPromptToggle")?.addEventListener("click", () => {
      if (expandedPrompts.has("__lead__")) expandedPrompts.delete("__lead__");
      else expandedPrompts.add("__lead__");
      render();
    });
    document.getElementById("rcLeadPromptInput")?.addEventListener("input", (e) => { draft.leadPrompt = e.target.value; });
    bodyEl.querySelectorAll(".rc-dept-role").forEach((inp) => {
      inp.addEventListener("input", () => {
        const d = draft.roster.find((r) => r.engine === inp.dataset.eng);
        if (d) d.roleName = inp.value;
      });
    });
    bodyEl.querySelectorAll(".rc-dept-prompt-toggle").forEach((btn) => {
      btn.addEventListener("click", () => {
        const eng = btn.dataset.eng;
        if (expandedPrompts.has(eng)) expandedPrompts.delete(eng);
        else expandedPrompts.add(eng);
        render();
      });
    });
    bodyEl.querySelectorAll(".rc-dept-prompt").forEach((ta) => {
      ta.addEventListener("input", () => {
        const d = draft.roster.find((r) => r.engine === ta.dataset.eng);
        if (d) d.systemPrompt = ta.value;
      });
    });

    // Bindings
    bodyEl.querySelectorAll("[data-rc-preset]").forEach((btn) => {
      btn.addEventListener("click", () => applyPreset(btn.dataset.rcPreset));
    });
    document.getElementById("rcTitleInput")?.addEventListener("input", (e) => { draft.title = e.target.value; });
    document.getElementById("rcWorktreeChk")?.addEventListener("change", (e) => { draft.worktreeIsolation = e.target.checked; });
    document.getElementById("rcVerifyCmdInput")?.addEventListener("input", (e) => { draft.verifyCommand = e.target.value; });
    document.getElementById("rcPickCwd")?.addEventListener("click", async () => {
      if (bridge) {
        const p = await bridge.pickDirectory(draft.cwd);
        if (p) { draft.cwd = p; render(); }
      } else {
        const manual = prompt("输入项目工作目录路径：", draft.cwd);
        if (manual && manual.trim()) { draft.cwd = manual.trim(); render(); }
      }
    });
    if (!editingRoomId) {
      bodyEl.querySelectorAll("[data-rc-lead]").forEach((card) => {
        card.addEventListener("click", () => {
          const nextLead = card.dataset.rcLead;
          if (draft.lead === nextLead) return;
          draft.lead = nextLead;
          draft.leadModel = nextLead === "codex" ? (state.catalog.codexDefaultModel || "") : "";
          draft.leadEffort = "";
          render();
        });
      });
    }
    document.getElementById("rcLeadModel")?.addEventListener("change", (e) => { draft.leadModel = e.target.value; });
    document.getElementById("rcLeadEffort")?.addEventListener("change", (e) => { draft.leadEffort = e.target.value; });
    document.getElementById("rcLeadPerm")?.addEventListener("click", () => { draft.writeMode = !draft.writeMode; render(); });

    bodyEl.querySelectorAll(".rc-dept-chk").forEach((chk) => {
      chk.addEventListener("change", () => {
        const eng = chk.dataset.eng;
        if (chk.checked) {
          if (!draft.roster.some((r) => r.engine === eng)) draft.roster.push(makeDeptEntry(eng));
        } else {
          draft.roster = draft.roster.filter((r) => r.engine !== eng);
        }
        render();
      });
    });
    bodyEl.querySelectorAll(".rc-dept-max").forEach((sel) => {
      sel.addEventListener("change", () => {
        const d = draft.roster.find((r) => r.engine === sel.dataset.eng);
        if (d) { d.maxInstances = Number(sel.value); render(); }
      });
    });
    bodyEl.querySelectorAll(".rc-dept-scale").forEach((sel) => {
      sel.addEventListener("change", () => {
        const d = draft.roster.find((r) => r.engine === sel.dataset.eng);
        if (d) d.scaleMode = sel.value;
      });
    });
    bodyEl.querySelectorAll(".rc-dept-model").forEach((sel) => {
      sel.addEventListener("change", () => {
        const d = draft.roster.find((r) => r.engine === sel.dataset.eng);
        if (d) d.model = sel.value;
      });
    });
    bodyEl.querySelectorAll(".rc-dept-effort").forEach((sel) => {
      sel.addEventListener("change", () => {
        const d = draft.roster.find((r) => r.engine === sel.dataset.eng);
        if (d) d.effort = sel.value;
      });
    });
    bodyEl.querySelectorAll(".rc-dept-perm").forEach((btn) => {
      btn.addEventListener("click", () => {
        const d = draft.roster.find((r) => r.engine === btn.dataset.eng);
        if (d) { d.writeMode = !d.writeMode; render(); }
      });
    });
  }

  saveBtn.addEventListener("click", async () => {
    if (!draft) return;
    const payload = {
      title: draft.title.trim() || undefined,
      cwd: draft.cwd,
      lead: draft.lead,
      leadModel: draft.leadModel,
      leadEffort: draft.leadEffort,
      leadPrompt: draft.leadPrompt || "",
      roleTemplateId: draft.roleTemplateId || "",
      worktreeIsolation: Boolean(draft.worktreeIsolation),
      verifyCommand: (draft.verifyCommand || "").trim(),
      writeMode: draft.writeMode,
      roster: draft.roster,
    };
    const url = editingRoomId ? `/api/rooms/${encodeURIComponent(editingRoomId)}` : "/api/rooms";
    const method = editingRoomId ? "PATCH" : "POST";
    const resp = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      alert(data.error || "保存协作室失败");
      return;
    }
    close();
    if (onSaved && data.room) onSaved(data.room, !editingRoomId);
  });

  document.getElementById("btnRcClose").addEventListener("click", close);
  document.getElementById("btnRcCancel").addEventListener("click", close);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });

  return { open, close };
}
