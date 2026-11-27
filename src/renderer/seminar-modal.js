// Seminar Mode Creator Modal (Roundtable Open Discussion + Blind Debate)

import { IC } from "./assets.js";
import { esc, shortDirName } from "./markdown.js";

export function initSeminarCreatorModal({
  state,
  bridge,
  getActiveAdapters,
  getEngineLabel,
  getEngineIconHtml,
  getModelsForEngine,
  onCreated,
}) {
  const modal = document.getElementById("seminarCreatorModal");
  const bodyEl = document.getElementById("semModalBody");
  const saveBtn = document.getElementById("btnSemSave");
  document.getElementById("btnSemClose").innerHTML = IC.close;

  let draft = null;
  let genOpen = false;
  let genBusy = false;
  let genEngine = "";
  let genModel = "";
  let genReq = "";
  let genTplName = "";
  let genTplDesc = "";
  let expandedSeats = new Set();

  function getAdapters() {
    const active = getActiveAdapters ? getActiveAdapters() : (state.adapters || []);
    if (active.length > 0) return active;
    return [
      { id: "antigravity", displayName: "Gemini", engineName: "Antigravity" },
      { id: "codex", displayName: "GPT", engineName: "Codex" },
    ];
  }

  function getSeminarTemplates() {
    return (state.roleTemplates || []).filter((t) => t.kind === "seminar" || t.kind === "any");
  }

  function makeSeat(engId, name, stance, systemPrompt = "") {
    return {
      engine: engId,
      name,
      stance,
      systemPrompt,
      model: "",
      effort: "",
    };
  }

  function applyRoleTemplate(tpl) {
    if (!tpl || !draft) return;
    const adapters = getAdapters();
    draft.roleTemplateId = tpl.id || "";
    genTplName = tpl.name || "";
    genTplDesc = tpl.description || "";
    const tplRoles = Array.isArray(tpl.roles) ? tpl.roles : [];
    if (tplRoles.length >= 2) {
      draft.participants = tplRoles.slice(0, 6).map((r, idx) => {
        const existing = draft.participants[idx];
        const eng = existing?.engine
          || adapters.find((a) => a.id === r.engineHint)?.id
          || adapters[idx % adapters.length]?.id
          || "antigravity";
        return makeSeat(eng, r.role || `专家 ${idx + 1}`, r.stance || "", r.systemPrompt || "");
      });
    } else {
      draft.participants.forEach((p, idx) => {
        const r = tplRoles[idx];
        if (r) {
          p.name = r.role || p.name;
          p.stance = r.stance || p.stance;
          p.systemPrompt = r.systemPrompt || "";
        }
      });
    }
    expandedSeats = new Set();
    draft.participants.forEach((p, idx) => { if (p.systemPrompt) expandedSeats.add(idx); });
    render();
  }

  const DEFAULT_ROLES = [
    { role: "架构师", stance: "关注系统架构、可扩展性与长期演进" },
    { role: "工程审计", stance: "关注实现复杂度、边界风险与测试可验证性" },
    { role: "性能与成本专家", stance: "关注算法效率、吞吐瓶颈与高性价比落地方案" },
    { role: "安全与可靠性专家", stance: "关注容错边界、安全隐患与异常恢复机制" },
    { role: "产品与体验顾问", stance: "关注用户视角、交互直觉与落地价值" },
  ];

  function buildPreset(kind) {
    const adapters = getAdapters();
    if (kind === "tri_roundtable") {
      const picked = adapters.slice(0, 4);
      const seats = picked.map((a, idx) => {
        const meta = DEFAULT_ROLES[idx % DEFAULT_ROLES.length];
        return makeSeat(a.id, `${getEngineLabel(a.id)} · ${meta.role}`, a.capabilities || meta.stance);
      });
      if (seats.length < 2) {
        const base = adapters[0]?.id || "antigravity";
        return {
          mode: "roundtable",
          participants: [
            makeSeat(base, `${getEngineLabel(base)} · 架构视角`, DEFAULT_ROLES[0].stance),
            makeSeat(base, `${getEngineLabel(base)} · 审计视角`, DEFAULT_ROLES[1].stance),
          ],
        };
      }
      return { mode: "roundtable", participants: seats };
    }
    if (kind === "blind_debate") {
      const picked = adapters.slice(0, 3);
      const labels = [
        { role: "蓝方 · 架构激进派", stance: "追求最优技术方案与彻底解耦，首轮独立盲写" },
        { role: "红方 · 工程稳健派", stance: "严控风险、最小改动与可回滚性，首轮独立盲写" },
        { role: "裁判观察 · 综合派", stance: "独立评估双方方案的性能、复杂度与落地性价比" },
      ];
      const seats = picked.length >= 2
        ? picked.map((a, idx) => makeSeat(a.id, labels[idx].role, labels[idx].stance))
        : [
            makeSeat(adapters[0]?.id || "antigravity", labels[0].role, labels[0].stance),
            makeSeat(adapters[0]?.id || "antigravity", labels[1].role, labels[1].stance),
          ];
      return { mode: "blind_debate", participants: seats };
    }
    const base = adapters[0]?.id || "antigravity";
    return {
      mode: "roundtable",
      participants: [
        makeSeat(base, "正方 · 方案设计", "提出清晰可行的主方案"),
        makeSeat(base, "反方 · 魔鬼代言人", "专门挑战假设、寻找隐患与反例"),
        makeSeat(base, "落地 · 工程实践", "从实现成本与测试角度提出折中建议"),
      ],
    };
  }

  function open() {
    const adapters = getAdapters();
    const preset = buildPreset("tri_roundtable");
    genOpen = false;
    genBusy = false;
    genEngine = adapters[0]?.id || "antigravity";
    genModel = "";
    genReq = "";
    genTplName = "";
    genTplDesc = "";
    expandedSeats = new Set();
    draft = {
      title: "",
      topic: "",
      cwd: state.catalog.defaultCwd || "",
      mode: preset.mode,
      maxRounds: 4,
      roleTemplateId: "",
      participants: preset.participants,
    };
    render();
    modal.classList.add("open");
  }

  function close() {
    modal.classList.remove("open");
  }

  function render() {
    const adapters = getAdapters();
    const semTemplates = getSeminarTemplates();
    if (!adapters.some((a) => a.id === genEngine)) genEngine = adapters[0]?.id || "antigravity";
    const genModels = getModelsForEngine(genEngine);
    const genModelOpts = [`<option value="">默认模型</option>`]
      .concat(genModels.map((m) => `<option value="${esc(m.id)}" ${genModel === m.id ? "selected" : ""}>${esc(m.label)}</option>`))
      .join("");

    bodyEl.innerHTML = `
      <div>
        <div class="rc-section-label"><span>快捷研讨会模板</span></div>
        <div class="rc-presets">
          <button class="btn btn-sm" data-sem-preset="tri_roundtable">多方圆桌会诊 (${adapters.slice(0, 4).map((a) => getEngineLabel(a.id)).join(" + ")})</button>
          <button class="btn btn-sm" data-sem-preset="blind_debate">红蓝盲辩（首轮独立盲写 → 公开互评）</button>
          <button class="btn btn-sm" data-sem-preset="same_multi">同引擎多视角圆桌</button>
        </div>
      </div>

      <div class="role-bar">
        <div class="role-bar-row">
          <span style="font-size:11.5px;font-weight:700;color:var(--text-1);white-space:nowrap;">研讨角色模板</span>
          <select id="semRoleTplSel">
            <option value="">选择预设 / 已保存模板（role/）…</option>
            ${semTemplates.map((t) => `<option value="${esc(t.id)}" ${draft.roleTemplateId === t.id ? "selected" : ""}>${t.builtin ? "[内置] " : ""}${esc(t.name)}</option>`).join("")}
          </select>
          <button class="btn btn-sm btn-agy" id="btnSemToggleGen" title="指定任意引擎与模型为参会席位定制整套研讨角色提示词">${IC.cpu}<span>指定引擎 AI 生成</span></button>
          <button class="btn btn-sm" id="btnSemSaveTpl" title="将当前研讨会角色与提示词常驻保存到 role/ 目录">${IC.archive}<span>存为模板</span></button>
        </div>
        ${genOpen ? `
          <div class="role-gen-box">
            <div class="role-gen-row">
              <span style="font-size:11px;color:var(--text-2);">角色生成引擎：</span>
              <select id="semGenEngSel" ${genBusy ? "disabled" : ""}>
                ${adapters.map((a) => `<option value="${esc(a.id)}" ${genEngine === a.id ? "selected" : ""}>${esc(getEngineLabel(a.id))} (${esc(a.engineName)})</option>`).join("")}
              </select>
              <select id="semGenModelSel" ${genBusy ? "disabled" : ""}>${genModelOpts}</select>
            </div>
            <textarea id="semGenReqInput" placeholder="输入研讨背景或侧重点（留空将自动使用下方「研讨议题」）…" ${genBusy ? "disabled" : ""}>${esc(genReq)}</textarea>
            <div style="display:flex;justify-content:flex-end;gap:6px;">
              <button class="btn btn-sm btn-ghost" id="btnSemGenClose" ${genBusy ? "disabled" : ""}>收起</button>
              <button class="btn btn-sm btn-primary-agy" id="btnSemRunGen" ${genBusy ? "disabled" : ""}>${genBusy ? '<span class="spinner"></span><span>生成角色中…</span>' : '<span>为当前席位生成角色草稿</span>'}</button>
            </div>
          </div>` : ""}
      </div>

      <div class="rc-field">
        <label>研讨议题（必填 · 所有参会 Agent 围绕此议题展开讨论）</label>
        <input type="text" id="semTopicInput" placeholder="例如：评审 BIOAI 下一步数据管线的并发架构与缓存策略…" value="${esc(draft.topic)}" />
      </div>

      <div class="rc-row-2">
        <div class="rc-field">
          <label>研讨会标题（留空按议题自动生成）</label>
          <input type="text" id="semTitleInput" placeholder="例如：并发架构圆桌研讨" value="${esc(draft.title)}" />
        </div>
        <div class="rc-field">
          <label>参考项目目录（研讨期间严格只读）</label>
          <button class="btn btn-sm" id="semPickCwd" style="justify-content:flex-start;height:34px;" title="${esc(draft.cwd)}">
            ${IC.folder}<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(shortDirName(draft.cwd))}</span>
          </button>
        </div>
      </div>

      <div class="rc-row-2">
        <div class="rc-field">
          <label>研讨推进模式</label>
          <select id="semModeSel">
            <option value="roundtable" ${draft.mode === "roundtable" ? "selected" : ""}>开放圆桌（按序发言 · 实时互相引用反驳）</option>
            <option value="blind_debate" ${draft.mode === "blind_debate" ? "selected" : ""}>红蓝盲辩（第1轮并行盲写防锚定 · 第2轮起公开互评）</option>
          </select>
        </div>
        <div class="rc-field">
          <label>计划轮次参考（随时可暂停或继续加轮）</label>
          <select id="semRoundsSel">
            ${[2, 3, 4, 5, 6].map((n) => `<option value="${n}" ${Number(draft.maxRounds) === n ? "selected" : ""}>${n} 轮</option>`).join("")}
          </select>
        </div>
      </div>

      <div>
        <div class="rc-section-label">
          <span>参会成员席位（${draft.participants.length} / 6 · 每位持有独立原生上下文）</span>
          <button class="btn btn-sm" id="btnSemAddSeat" ${draft.participants.length >= 6 ? "disabled" : ""}>${IC.plus}<span>添加席位</span></button>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${draft.participants.map((p, idx) => {
            const models = getModelsForEngine(p.engine);
            const mOpts = [`<option value="">默认模型</option>`]
              .concat(models.map((m) => `<option value="${esc(m.id)}" ${p.model === m.id ? "selected" : ""}>${esc(m.label)}</option>`))
              .join("");
            return `
              <div class="sem-seat-wrap" data-sidx="${idx}">
                <div class="sem-seat-row">
                  <select class="sem-seat-eng">
                    ${adapters.map((a) => `<option value="${esc(a.id)}" ${p.engine === a.id ? "selected" : ""}>${esc(getEngineLabel(a.id))} (${esc(a.engineName)})</option>`).join("")}
                  </select>
                  <input type="text" class="sem-seat-name" placeholder="角色名" value="${esc(p.name)}" />
                  <select class="sem-seat-model">${mOpts}</select>
                  <input type="text" class="sem-seat-stance" placeholder="立场 / 专注视角…" value="${esc(p.stance)}" />
                  <button class="btn btn-sm ${p.systemPrompt ? "btn-prompt-has" : ""} sem-seat-prompt-btn" title="编辑该席位首轮注入的详细角色提示词">${expandedSeats.has(idx) ? "收起" : p.systemPrompt ? "提示词 ✓" : "提示词"}</button>
                  <button class="btn btn-icon-sm sem-seat-del" title="移除席位" ${draft.participants.length <= 2 ? "disabled" : ""}>${IC.close}</button>
                </div>
                ${expandedSeats.has(idx) ? `<textarea class="rc-prompt-area sem-seat-prompt" placeholder="给该参会者首轮注入的详细角色提示词（职责边界、评判标准、发言风格）…">${esc(p.systemPrompt || "")}</textarea>` : ""}
              </div>`;
          }).join("")}
        </div>
      </div>
    `;

    // Role template & AI generator bindings
    document.getElementById("semRoleTplSel")?.addEventListener("change", (e) => {
      const tpl = getSeminarTemplates().find((t) => t.id === e.target.value);
      if (tpl) applyRoleTemplate(tpl);
    });
    document.getElementById("btnSemToggleGen")?.addEventListener("click", () => { genOpen = !genOpen; render(); });
    document.getElementById("btnSemGenClose")?.addEventListener("click", () => { genOpen = false; render(); });
    document.getElementById("semGenEngSel")?.addEventListener("change", (e) => { genEngine = e.target.value; genModel = ""; render(); });
    document.getElementById("semGenModelSel")?.addEventListener("change", (e) => { genModel = e.target.value; });
    document.getElementById("semGenReqInput")?.addEventListener("input", (e) => { genReq = e.target.value; });
    document.getElementById("btnSemRunGen")?.addEventListener("click", async () => {
      const reqText = (genReq || draft.topic || "").trim();
      if (!reqText) { alert("请先填写研讨议题或在上方输入生成需求。"); return; }
      genBusy = true;
      render();
      try {
        const resp = await fetch("/api/roles/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: "seminar",
            seminarStyle: draft.mode,
            generatorEngine: genEngine,
            generatorModel: genModel,
            requirement: reqText,
            targets: draft.participants.map((p) => ({ engine: p.engine, label: getEngineLabel(p.engine), role: p.name })),
            cwd: draft.cwd || state.catalog.defaultCwd || "",
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) { alert(data.error || "生成研讨角色模板失败"); return; }
        if (data.draft) {
          applyRoleTemplate(data.draft);
          genOpen = false;
        }
      } finally {
        genBusy = false;
        render();
      }
    });
    document.getElementById("btnSemSaveTpl")?.addEventListener("click", async () => {
      const name = prompt("为这套研讨角色模板命名（将常驻保存到 role/ 目录）：", genTplName || draft.title || draft.topic.slice(0, 20) || "我的研讨角色模板");
      if (!name || !name.trim()) return;
      const resp = await fetch("/api/roles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          kind: "seminar",
          description: genTplDesc || `${draft.mode === "blind_debate" ? "盲辩" : "圆桌"} ${draft.participants.length} 方角色模板`,
          leadPrompt: "",
          roles: draft.participants.map((p) => ({
            role: p.name,
            engineHint: p.engine,
            stance: p.stance || "",
            systemPrompt: p.systemPrompt || "",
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

    bodyEl.querySelectorAll("[data-sem-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = buildPreset(btn.dataset.semPreset);
        draft.mode = p.mode;
        draft.participants = p.participants;
        render();
      });
    });
    document.getElementById("semTopicInput")?.addEventListener("input", (e) => { draft.topic = e.target.value; });
    document.getElementById("semTitleInput")?.addEventListener("input", (e) => { draft.title = e.target.value; });
    document.getElementById("semModeSel")?.addEventListener("change", (e) => { draft.mode = e.target.value; });
    document.getElementById("semRoundsSel")?.addEventListener("change", (e) => { draft.maxRounds = Number(e.target.value); });
    document.getElementById("semPickCwd")?.addEventListener("click", async () => {
      if (bridge) {
        const p = await bridge.pickDirectory(draft.cwd);
        if (p) { draft.cwd = p; render(); }
      } else {
        const manual = prompt("输入项目工作目录路径：", draft.cwd);
        if (manual && manual.trim()) { draft.cwd = manual.trim(); render(); }
      }
    });
    document.getElementById("btnSemAddSeat")?.addEventListener("click", () => {
      if (draft.participants.length >= 6) return;
      const nextA = adapters[draft.participants.length % adapters.length];
      draft.participants.push(makeSeat(nextA.id, `${getEngineLabel(nextA.id)} · 席位 ${draft.participants.length + 1}`, nextA.capabilities || ""));
      render();
    });
    bodyEl.querySelectorAll(".sem-seat-wrap").forEach((row) => {
      const idx = Number(row.dataset.sidx);
      row.querySelector(".sem-seat-eng").addEventListener("change", (e) => {
        draft.participants[idx].engine = e.target.value;
        draft.participants[idx].model = "";
        render();
      });
      row.querySelector(".sem-seat-name").addEventListener("input", (e) => { draft.participants[idx].name = e.target.value; });
      row.querySelector(".sem-seat-model").addEventListener("change", (e) => { draft.participants[idx].model = e.target.value; });
      row.querySelector(".sem-seat-stance").addEventListener("input", (e) => { draft.participants[idx].stance = e.target.value; });
      row.querySelector(".sem-seat-prompt-btn").addEventListener("click", () => {
        if (expandedSeats.has(idx)) expandedSeats.delete(idx);
        else expandedSeats.add(idx);
        render();
      });
      row.querySelector(".sem-seat-prompt")?.addEventListener("input", (e) => { draft.participants[idx].systemPrompt = e.target.value; });
      row.querySelector(".sem-seat-del").addEventListener("click", () => {
        if (draft.participants.length <= 2) return;
        draft.participants.splice(idx, 1);
        expandedSeats = new Set();
        render();
      });
    });
  }

  saveBtn.addEventListener("click", async () => {
    if (!draft) return;
    if (!draft.topic.trim()) {
      alert("请先填写本次研讨会的核心议题。");
      document.getElementById("semTopicInput")?.focus();
      return;
    }
    const resp = await fetch("/api/seminars", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(draft),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      alert(data.error || "创建研讨会失败");
      return;
    }
    close();
    if (onCreated && data.seminar) onCreated(data.seminar);
  });

  document.getElementById("btnSemClose").addEventListener("click", close);
  document.getElementById("btnSemCancel").addEventListener("click", close);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });

  return { open, close };
}
