// Seminar Mode Stage (Roundtable / Blind Debate Transcript + Moderator & Participant Composer)

import { IC } from "./assets.js";
import { codeBlockStore, esc, fmtDur, fmtTime, fmtTok, renderMarkdown } from "./markdown.js";
import { renderTraceRowHtml } from "./swarm-view.js";

export function renderSeminarStage({
  sem,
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
  onPromotedToRoom,
  renderAll,
}) {
  const isRunning = sem.status === "running";
  const isBlind = sem.mode === "blind_debate";
  const speakingList = (sem.participants || []).filter((p) => p.status === "speaking");

  // Topbar: editable title + seat topology
  titleWrap.innerHTML = `<input class="room-title-input" id="semTitleInline" value="${esc(sem.title)}" title="点击修改研讨会标题" />`;
  document.getElementById("semTitleInline")?.addEventListener("change", async (e) => {
    const t = e.target.value.trim();
    if (!t) return;
    const resp = await fetch(`/api/seminars/${encodeURIComponent(sem.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: t }),
    });
    if (resp.ok) {
      const d = await resp.json();
      state.seminars.set(d.seminar.id, d.seminar);
    }
  });

  viewSwitch.style.display = "none";

  const modeChip = `<span class="node ${isBlind ? "lead-codex" : "lead-dsh"}"><span>${isBlind ? "红蓝盲辩" : "圆桌研讨"} · R${sem.round}/${sem.maxRounds}</span></span>`;
  const seatsHtml = (sem.participants || [])
    .map((p) => {
      const cls = getEngineThemeClasses(p.engine).lead;
      const speaking = p.status === "speaking";
      const sidChip = renderNativeSessionChip ? renderNativeSessionChip(p.engine, p.nativeSessionId) : "";
      return `<span class="node ${cls} ${speaking ? "pulsing" : ""}" title="${esc(p.stance || p.engine)}">${speaking ? '<span class="spinner"></span>' : getEngineIconHtml(p.engine)}<span>${esc(p.name)}</span></span>${sidChip}`;
    })
    .join("");

  topoEl.innerHTML = `${modeChip}<span class="arrow-sep">${IC.arrowLR}</span><span class="node user-node">${IC.user}<span>主持人/你</span></span>${seatsHtml}`;
  if (bindNativeSessionChips) bindNativeSessionChips(topoEl);

  if (isRunning) {
    const who = speakingList.length > 0 ? speakingList.map((p) => p.name).join("、") : "参会成员";
    const modeNote = isBlind && sem.round === 1 ? "（第1轮并行盲写中，彼此不可见）" : "（基于原生上下文增量 Delta 发言中）";
    liveBanner.style.display = "flex";
    liveBanner.innerHTML = `<span style="display:inline-flex;align-items:center;gap:7px;"><span class="spinner"></span><span class="live-banner-text">${esc(who)} 正在发言 ${modeNote}</span></span><span style="font-family:var(--mono);font-size:11.5px;">R${sem.round}</span>`;
  } else {
    liveBanner.style.display = "none";
  }

  // Timeline
  codeBlockStore.clear();
  const topicBannerHtml = `
    <div class="sem-topic-banner">
      <div class="sem-topic-head">
        <span class="badge ${isBlind ? "badge-codex" : "badge-dsh"}">${isBlind ? "红蓝盲辩" : "开放圆桌"}</span>
        <strong>议题：${esc(sem.topic || sem.title)}</strong>
      </div>
      <div class="sem-topic-meta">
        <span>目录：<code>${esc(sem.cwd)}</code>（严格只读）</span>
        <span>·</span>
        <span>增量 Delta 协议（各引擎原生上下文与缓存独立保留）</span>
        ${sem.archiveFile ? `<span>·</span><span>已归档：<code>communication/${esc(sem.archiveFile)}</code></span>` : ""}
      </div>
    </div>`;

  const msgs = sem.messages || [];
  const cardsHtml = msgs.length === 0
    ? `<div class="empty-state" style="padding:36px 20px;">
        <h2>研讨会已就座（${sem.participants.length} 方）</h2>
        <p>${isBlind
          ? "当前为<strong>红蓝盲辩模式</strong>：点击下方「推进第 1 轮」后，所有参会引擎将并行独立作答（互不可见以消除锚定效应），随后统一揭晓并进入公开互评。"
          : "当前为<strong>圆桌开放研讨模式</strong>：点击下方「推进第 1 轮」开启首轮阐述，你也可以随时作为主持人或参与者直接发声、@点名指定成员回应。"
        }</p>
      </div>`
    : msgs
        .map((m) => {
          const isUser = m.senderType === "user";
          const tc = isUser ? { badge: "badge-user", from: "" } : getEngineThemeClasses(m.engine);
          const iconHtml = isUser ? IC.user : getEngineIconHtml(m.engine);
          const routeHtml = isUser
            ? `<span class="badge badge-user">${iconHtml}主持人 / 你</span>${m.mentions?.length ? `<span style="color:var(--text-2);font-size:11px;">→ 点名 ${m.mentions.map((id) => esc(sem.participants.find((p) => p.id === id)?.name || id)).join("、")}</span>` : ""}`
            : `<span class="badge ${tc.badge}">${iconHtml}${esc(m.name)}</span><span class="chip">${esc(getEngineLabel(m.engine))}</span>${m.stance ? `<span style="color:var(--text-2);font-size:11px;">${esc(m.stance.slice(0, 36))}</span>` : ""}`;

          const chips = [];
          if (m.round) chips.push(`<span class="chip">R${m.round}${m.blindRound ? " · 盲辩揭晓" : ""}</span>`);
          if (m.durationMs != null) chips.push(`<span class="chip">${fmtDur(m.durationMs)}</span>`);
          if (m.usage?.cache_read_tokens) chips.push(`<span class="chip">缓存 ${fmtTok(m.usage.cache_read_tokens)}</span>`);
          else if (m.usage?.total_tokens) chips.push(`<span class="chip">${fmtTok(m.usage.total_tokens)} tok</span>`);

          return `
            <article class="card ${isUser ? "user_to_lead" : "lead_to_user"} ${tc.from} ${m.status === "error" ? "is-error" : ""}">
              <div class="card-head">
                <div class="card-route">${routeHtml}</div>
                <div class="card-meta">
                  ${chips.join("")}
                  <span>#${m.seq} · ${fmtTime(m.ts)}</span>
                  <button class="btn btn-icon-sm sem-btn-copy" data-mid="${esc(m.id)}" title="复制发言">${IC.copy}</button>
                </div>
              </div>
              <div class="card-body md">${renderMarkdown(m.text)}</div>
            </article>`;
        })
        .join("");

  // Live trace cards for currently speaking participant(s)
  const liveSpeakingHtml = speakingList.length > 0
    ? speakingList
        .map((p) => {
          const traces = (p.traces || []).slice(-8);
          return `
            <div class="live-trace-card">
              <div class="live-trace-head">
                <span style="display:inline-flex;align-items:center;gap:7px;"><span class="spinner"></span>${getEngineIconHtml(p.engine)}<strong>${esc(p.name)}</strong> 实时思考与查阅轨迹</span>
                <span class="chip">${esc(getEngineLabel(p.engine))}</span>
              </div>
              <div class="trace-list" data-trace-list="sem:${esc(p.id)}" ${traces.length ? "" : 'style="display:none;"'}>
                ${traces.map(renderTraceRowHtml).join("")}
              </div>
            </div>`;
        })
        .join("")
    : "";

  // Consensus minutes card if concluded
  const minutesHtml = sem.minutes
    ? `<section class="sem-minutes-card">
        <div class="sem-minutes-head">
          <div style="display:inline-flex;align-items:center;gap:7px;font-weight:700;font-size:13.5px;">${IC.layers}<span>研讨会共识纪要与行动项</span>${sem.archiveFile ? `<span class="chip">communication/${esc(sem.archiveFile)}</span>` : ""}</div>
          <button class="btn btn-sm btn-primary-agy" id="btnSemPromoteFromMinutes">${IC.send}<span>一键转入 Task Board 落地</span></button>
        </div>
        <div class="card-body md" style="padding:12px 16px;">${renderMarkdown(sem.minutes)}</div>
      </section>`
    : "";

  timelineEl.innerHTML = `<div class="timeline-inner">${topicBannerHtml}${cardsHtml}${liveSpeakingHtml}${minutesHtml}</div>`;

  timelineEl.querySelectorAll(".sem-btn-copy").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const m = msgs.find((x) => x.id === btn.dataset.mid);
      if (m) {
        await navigator.clipboard.writeText(m.text || "");
        btn.style.color = "var(--codex)";
        setTimeout(() => (btn.style.color = ""), 1200);
      }
    });
  });
  timelineEl.querySelectorAll(".code-copy").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const code = codeBlockStore.get(btn.dataset.cid);
      if (code != null) {
        await navigator.clipboard.writeText(code);
        btn.textContent = "已复制";
        setTimeout(() => (btn.textContent = "复制代码"), 1200);
      }
    });
  });

  const promoteAction = async () => {
    const resp = await fetch(`/api/seminars/${encodeURIComponent(sem.id)}/promote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const d = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      alert(d.error || "转入 Task Board 失败");
      return;
    }
    if (onPromotedToRoom) onPromotedToRoom(d.room, d.board);
  };
  document.getElementById("btnSemPromoteFromMinutes")?.addEventListener("click", promoteAction);

  if (document.getElementById("chkAutoScroll").checked) timelineEl.scrollTop = timelineEl.scrollHeight;

  // Moderator & Participant Composer
  if (!state.semMentions[sem.id]) state.semMentions[sem.id] = new Set();
  const selMentions = state.semMentions[sem.id];
  const savedDraft = state.composerDrafts[sem.id] || "";

  composerEl.innerHTML = `
    <div class="composer-card">
      <div class="composer-controls" style="padding-bottom:6px;border-bottom:1px solid var(--border);">
        ${isRunning
          ? `<button class="btn btn-sm btn-danger" id="btnSemPause">${IC.stop}<span>暂停讨论</span></button>`
          : `<button class="btn btn-sm btn-primary-dsh" id="btnSemNextRound">${IC.send}<span>推进第 ${sem.round + 1} 轮${isBlind && sem.round === 0 ? "（盲辩并行）" : ""}</span></button>`}
        <button class="btn btn-sm" id="btnSemConclude" ${isRunning || msgs.length === 0 ? "disabled" : ""}>${IC.archive}<span>收敛生成纪要</span></button>
        <button class="btn btn-sm" id="btnSemPromote" ${isRunning ? "disabled" : ""}>${IC.layers}<span>转 Task Board</span></button>
        <div class="divider-v" style="height:16px;"></div>
        <span style="font-size:11px;color:var(--text-2);">@点名：</span>
        ${(sem.participants || []).map((p) => {
          const active = selMentions.has(p.id);
          return `<button class="dept-pill ${active ? "writable" : ""}" data-sem-mention="${esc(p.id)}" title="点击选中/取消点名 ${esc(p.name)}">${getEngineIconHtml(p.engine)}<span>${esc(p.name)}</span></button>`;
        }).join("")}
      </div>
      <textarea id="semMsgInput" placeholder="作为主持人引导讨论，或作为参与者发表你的看法…（点选上方 @点名 可指定特定成员回应，不选则全体依次回应）" ${isRunning ? "disabled" : ""}>${esc(savedDraft)}</textarea>
      <div class="composer-actions">
        <span style="font-size:11.5px;color:var(--text-2);">${selMentions.size > 0 ? `已点名 ${selMentions.size} 位成员回应` : "未指定点名时，点击「发言并请回应」将由全体依次回应"}</span>
        <div style="display:flex;gap:8px;align-items:center;">
          <span class="kbd-hint">Ctrl + Enter</span>
          <button class="btn btn-sm btn-ghost" id="btnSemNoteOnly" ${isRunning ? "disabled" : ""}>仅插话记录</button>
          <button class="btn btn-sm btn-primary-agy" id="btnSemSpeak" ${isRunning ? "disabled" : ""}>${IC.send}<span>发言并请回应</span></button>
        </div>
      </div>
    </div>`;

  document.getElementById("semMsgInput")?.addEventListener("input", (e) => {
    state.composerDrafts[sem.id] = e.target.value;
  });
  composerEl.querySelectorAll("[data-sem-mention]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.dataset.semMention;
      if (selMentions.has(pid)) selMentions.delete(pid);
      else selMentions.add(pid);
      renderAll();
    });
  });

  document.getElementById("btnSemNextRound")?.addEventListener("click", async () => {
    const inp = document.getElementById("semMsgInput");
    const note = inp?.value.trim() || "";
    if (note) { inp.value = ""; state.composerDrafts[sem.id] = ""; }
    const resp = await fetch(`/api/seminars/${encodeURIComponent(sem.id)}/round`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ moderatorNote: note, wait: false }),
    });
    if (!resp.ok) { const e = await resp.json().catch(() => ({})); alert(e.error || "推进轮次失败"); }
  });

  document.getElementById("btnSemPause")?.addEventListener("click", async () => {
    await fetch(`/api/seminars/${encodeURIComponent(sem.id)}/pause`, { method: "POST" });
  });

  document.getElementById("btnSemConclude")?.addEventListener("click", async () => {
    const btn = document.getElementById("btnSemConclude");
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span><span>收敛纪要中…</span>'; }
    const resp = await fetch(`/api/seminars/${encodeURIComponent(sem.id)}/conclude`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (!resp.ok) {
      const e = await resp.json().catch(() => ({}));
      alert(e.error || "生成纪要失败");
      renderAll();
    }
  });

  document.getElementById("btnSemPromote")?.addEventListener("click", promoteAction);

  const sendUserSpeak = async (triggerSpeak) => {
    const inp = document.getElementById("semMsgInput");
    const text = inp?.value.trim();
    if (!text) return;
    inp.value = "";
    state.composerDrafts[sem.id] = "";
    const mentionIds = Array.from(selMentions);
    const resp = await fetch(`/api/seminars/${encodeURIComponent(sem.id)}/speak`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, mentionIds, triggerSpeak, wait: false }),
    });
    if (!resp.ok) { const e = await resp.json().catch(() => ({})); alert(e.error || "发言失败"); }
  };

  document.getElementById("btnSemNoteOnly")?.addEventListener("click", () => sendUserSpeak(false));
  document.getElementById("btnSemSpeak")?.addEventListener("click", () => sendUserSpeak(true));
  document.getElementById("semMsgInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendUserSpeak(true); }
  });
}
