import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAdapter, getEngineOverride } from "./adapters/index.mjs";
import { killProcessTree } from "./swarm-runtime.mjs";

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
}

function sanitizeSlug(str) {
  return (
    String(str || "seminar")
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36) || "seminar"
  );
}

function formatLocalDate(iso) {
  const d = iso ? new Date(iso) : new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatLocalDateTime(iso) {
  const d = iso ? new Date(iso) : new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function extractActionItems(minutesText, participants) {
  const items = [];
  const text = String(minutesText || "");
  // Try JSON block first if the summarizer produced ```json ... ```
  const jsonMatch = text.match(/```json\s*([\s\S]*?)```/i);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[1].trim());
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tasks) ? parsed.tasks : [];
      for (let i = 0; i < arr.length; i += 1) {
        const it = arr[i];
        if (!it || !it.title) continue;
        const eng = getAdapter(it.owner_engine || it.engine) ? (it.owner_engine || it.engine) : (participants[i % Math.max(1, participants.length)]?.engine || "codex");
        items.push({
          id: String(it.id || `T${items.length + 1}`),
          title: String(it.title).slice(0, 100),
          owner_engine: eng,
          owner_role: String(it.owner_role || it.role || ""),
          acceptance: String(it.acceptance || ""),
          status: "pending",
        });
      }
    } catch {
      // fallback to markdown bullet extraction
    }
  }
  if (items.length > 0) return items;

  // Fallback: extract bullet lines after 行动项 / Action Items heading
  const lines = text.split(/\r?\n/);
  let inActions = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^#{1,3}\s+.*(行动|Action|落地|待办|Task)/i.test(trimmed)) {
      inActions = true;
      continue;
    }
    if (inActions && /^#{1,3}\s+/.test(trimmed)) break;
    if (inActions && /^([-*]|\d+\.)\s+/.test(trimmed)) {
      const clean = trimmed.replace(/^([-*]|\d+\.)\s+/, "").replace(/\*\*/g, "").trim();
      if (clean.length >= 4) {
        const eng = participants[items.length % Math.max(1, participants.length)]?.engine || "codex";
        items.push({
          id: `T${items.length + 1}`,
          title: clean.slice(0, 100),
          owner_engine: eng,
          owner_role: participants[items.length % Math.max(1, participants.length)]?.name || "",
          status: "pending",
        });
      }
      if (items.length >= 8) break;
    }
  }
  return items;
}

function writeSeminarArchive(seminar) {
  if (!seminar?.cwd || !fs.existsSync(seminar.cwd)) return null;
  try {
    const commDir = path.join(path.resolve(seminar.cwd), "communication");
    fs.mkdirSync(commDir, { recursive: true });

    const dateStr = formatLocalDate(seminar.createdAt);
    const fileName = `SEMINAR_${dateStr}_${sanitizeSlug(seminar.title || seminar.id)}.md`;
    const fullPath = path.join(commDir, fileName);

    const modeLabel = seminar.mode === "blind_debate" ? "红蓝盲辩 (Blind Debate)" : "圆桌研讨 (Roundtable)";
    const lines = [
      `# 研讨会纪要 · ${seminar.title}`,
      "",
      `- **议题 (Topic)**: ${seminar.topic || "(未填写)"}`,
      `- **模式**: ${modeLabel}`,
      `- **工作目录**: \`${path.resolve(seminar.cwd)}\``,
      `- **参会成员**: ${seminar.participants.map((p) => `${p.name} (${p.engine}${p.model ? `/${p.model}` : ""})`).join(" · ")}`,
      `- **轮次**: ${seminar.round} 轮`,
      `- **更新时间**: ${formatLocalDateTime(seminar.updatedAt)}`,
      "",
    ];

    if (seminar.minutes) {
      lines.push("## 共识与行动纪要", "", seminar.minutes.trim(), "", "---", "");
    }

    lines.push("## 完整研讨记录", "");
    for (const m of seminar.messages || []) {
      const who =
        m.senderType === "user"
          ? "主持人 / 用户"
          : m.senderType === "system"
            ? "系统"
            : `${m.name} (${m.engine || ""})`;
      const tag = m.blindRound ? ` · 第 ${m.round} 轮盲辩` : m.round ? ` · 第 ${m.round} 轮` : "";
      lines.push(`### [#${m.seq} | ${formatLocalDateTime(m.ts)}] ${who}${tag}`, "", String(m.text || "").trim(), "", "---", "");
    }

    fs.writeFileSync(fullPath, lines.join("\n"), "utf8");

    // Register in communication/.index.json and INDEX.md if present
    const indexJsonPath = path.join(commDir, ".index.json");
    let metaIndex = { sessions: {}, files: {} };
    if (fs.existsSync(indexJsonPath)) {
      try {
        metaIndex = JSON.parse(fs.readFileSync(indexJsonPath, "utf8")) || { sessions: {}, files: {} };
        if (!metaIndex.files) metaIndex.files = {};
        if (!metaIndex.sessions) metaIndex.sessions = {};
      } catch {
        metaIndex = { sessions: {}, files: {} };
      }
    }
    metaIndex.files[fileName] = {
      fileName,
      date: dateStr,
      direction: `研讨会 (${seminar.participants.length}方)`,
      entries: (seminar.messages || []).length,
      updatedAt: formatLocalDateTime(seminar.updatedAt),
      summary: String(seminar.topic || seminar.title || "").replace(/\s+/g, " ").slice(0, 80),
    };
    fs.writeFileSync(indexJsonPath, JSON.stringify(metaIndex, null, 2), "utf8");

    const entries = Object.values(metaIndex.files).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    const idxLines = [
      "# Agents Communication Index",
      "",
      "> 本目录由 **Agents Swarm** 自动维护，保存跨引擎派单、Task Board 与多智能体研讨会纪要。",
      "",
      "| 日期 | 文件 | 方向 | 记录条数 | 最近更新 | 摘要 |",
      "| :--- | :--- | :--- | ---: | :--- | :--- |",
    ];
    for (const item of entries) {
      const summary = String(item.summary || "").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 72);
      idxLines.push(
        `| ${item.date || ""} | [${item.fileName}](./${item.fileName}) | ${item.direction || ""} | ${item.entries || 0} | ${item.updatedAt || ""} | ${summary} |`
      );
    }
    idxLines.push("");
    fs.writeFileSync(path.join(commDir, "INDEX.md"), idxLines.join("\n"), "utf8");

    return { fileName, fullPath };
  } catch {
    return null;
  }
}

export class SeminarRuntime {
  constructor({ dataDir, broadcast, defaultCwd }) {
    this.dataDir = dataDir;
    this.broadcast = broadcast;
    this.defaultCwd = defaultCwd || process.cwd();
    this.stateFile = path.join(dataDir, "seminars.json");

    this.seminars = {}; // seminarId -> seminar record
    this.activeProcs = new Map(); // seminarId -> Set<ChildProcess>
    this.pauseFlags = new Set(); // seminarId -> pause requested

    this.loadState();
  }

  loadState() {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) || {};
      for (const [id, sem] of Object.entries(raw)) {
        if (!sem || typeof sem !== "object") continue;
        this.seminars[id] = {
          ...sem,
          status: sem.status === "running" ? "paused" : sem.status || "idle",
          participants: (sem.participants || []).map((p) => ({
            ...p,
            status: p.status === "speaking" ? "idle" : p.status || "idle",
          })),
        };
      }
    } catch {
      // ignore
    }
  }

  saveState() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(this.seminars, null, 2), "utf8");
    } catch {
      // ignore
    }
  }

  getSnapshot() {
    return Object.values(this.seminars).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }

  getSeminar(id) {
    return this.seminars[id] || null;
  }

  createSeminar({ title, topic, cwd, mode, maxRounds, participants, roleTemplateId }) {
    const resolvedCwd = path.resolve((cwd || this.defaultCwd).trim());
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      const err = new Error(`工作目录不存在: ${resolvedCwd}`);
      err.statusCode = 400;
      throw err;
    }

    const rawList = Array.isArray(participants) ? participants : [];
    const normalizedParticipants = [];
    for (let i = 0; i < rawList.length && normalizedParticipants.length < 6; i += 1) {
      const item = rawList[i];
      const eng = typeof item === "string" ? item : item?.engine;
      const adapter = getAdapter(eng);
      if (!adapter) continue;
      normalizedParticipants.push({
        id: item.id || `p_${i + 1}_${crypto.randomBytes(2).toString("hex")}`,
        name: String(item.name || `${adapter.displayName} 专家 ${i + 1}`).trim(),
        engine: adapter.id,
        model: typeof item.model === "string" ? item.model : "",
        effort: typeof item.effort === "string" ? item.effort : "",
        stance: String(item.stance || adapter.capabilities || "").trim(),
        systemPrompt: String(item.systemPrompt || "").trim(),
        nativeSessionId: "",
        lastSeenSeq: 0,
        status: "idle",
        traces: [],
        turns: 0,
        usage: null,
      });
    }

    if (normalizedParticipants.length < 2) {
      const err = new Error("研讨会至少需要 2 位参会智能体。");
      err.statusCode = 400;
      throw err;
    }

    const id = makeId("sem");
    const now = new Date().toISOString();
    const cleanTopic = String(topic || "").trim();
    const semMode = mode === "blind_debate" ? "blind_debate" : "roundtable";
    const sem = {
      id,
      title: String(title || (cleanTopic ? cleanTopic.slice(0, 32) : `${semMode === "blind_debate" ? "红蓝盲辩" : "圆桌研讨"} · ${normalizedParticipants.length}方`)).trim(),
      topic: cleanTopic,
      cwd: resolvedCwd,
      mode: semMode,
      status: "idle",
      round: 0,
      maxRounds: Math.max(1, Math.min(12, Number(maxRounds) || 4)),
      roleTemplateId: String(roleTemplateId || "").trim(),
      participants: normalizedParticipants,
      messages: [],
      minutes: "",
      archiveFile: "",
      actionItems: [],
      createdAt: now,
      updatedAt: now,
    };

    this.seminars[id] = sem;
    this.saveState();
    this.broadcast("seminar_updated", sem);
    return sem;
  }

  updateSeminar(id, patch = {}) {
    const sem = this.seminars[id];
    if (!sem) {
      const err = new Error("Seminar not found");
      err.statusCode = 404;
      throw err;
    }
    if (typeof patch.title === "string" && patch.title.trim()) sem.title = patch.title.trim();
    if (typeof patch.topic === "string") sem.topic = patch.topic.trim();
    if (patch.mode === "roundtable" || patch.mode === "blind_debate") sem.mode = patch.mode;
    if (patch.maxRounds != null) sem.maxRounds = Math.max(1, Math.min(12, Number(patch.maxRounds) || sem.maxRounds));
    if (typeof patch.cwd === "string" && patch.cwd.trim() && fs.existsSync(patch.cwd.trim())) {
      sem.cwd = path.resolve(patch.cwd.trim());
    }
    sem.updatedAt = new Date().toISOString();
    this.saveState();
    this.broadcast("seminar_updated", sem);
    return sem;
  }

  deleteSeminar(id) {
    this.pauseSeminar(id);
    delete this.seminars[id];
    this.saveState();
    this.broadcast("seminar_deleted", { id });
  }

  pauseSeminar(id) {
    this.pauseFlags.add(id);
    const procs = this.activeProcs.get(id);
    if (procs) {
      for (const child of procs) killProcessTree(child);
      procs.clear();
    }
    const sem = this.seminars[id];
    if (sem) {
      if (sem.status === "running") sem.status = "paused";
      for (const p of sem.participants) {
        if (p.status === "speaking") p.status = "idle";
      }
      sem.updatedAt = new Date().toISOString();
      this.saveState();
      this.broadcast("seminar_updated", sem);
    }
  }

  abortAll() {
    for (const id of Object.keys(this.seminars)) {
      const procs = this.activeProcs.get(id);
      if (procs) {
        for (const child of procs) killProcessTree(child);
        procs.clear();
      }
    }
  }

  appendMessage(sem, msg) {
    const seq = (sem.messages.length > 0 ? sem.messages[sem.messages.length - 1].seq : 0) + 1;
    const item = {
      id: makeId("smsg"),
      seq,
      round: sem.round,
      ts: new Date().toISOString(),
      ...msg,
    };
    sem.messages.push(item);
    sem.updatedAt = item.ts;
    this.saveState();
    this.broadcast("seminar_message", { seminarId: sem.id, message: item });
    return item;
  }

  pushParticipantTrace(sem, participant, entry) {
    const item = { ts: new Date().toISOString(), ...entry };
    if (!Array.isArray(participant.traces)) participant.traces = [];
    participant.traces.push(item);
    if (participant.traces.length > 40) participant.traces = participant.traces.slice(-40);
    this.broadcast("seminar_trace", { seminarId: sem.id, participantId: participant.id, entry: item });
  }

  /**
   * Build the incremental Delta prompt for a participant WITHOUT stitching full history.
   * Each engine natively retains everything it already saw via its own sessionId.
   */
  buildParticipantPrompt(sem, participant, { isBlindRound1 = false, moderatorDirective = "" } = {}) {
    const isFirstTurn = !participant.nativeSessionId;
    const peers = sem.participants
      .filter((p) => p.id !== participant.id)
      .map((p) => `- ${p.name} (${p.engine}${p.stance ? ` · ${p.stance}` : ""})`)
      .join("\n");

    // Incremental Delta: only messages newer than participant.lastSeenSeq (and not authored by self)
    // During Blind Round 1, hide peer agent messages so there is zero anchoring bias!
    const deltaMsgs = sem.messages.filter((m) => {
      if (m.seq <= (participant.lastSeenSeq || 0)) return false;
      if (m.participantId === participant.id) return false;
      if (isBlindRound1 && m.senderType === "agent") return false;
      return true;
    });

    const parts = [];
    if (isFirstTurn) {
      parts.push(
        `[Agents Swarm Seminar Briefing]`,
        `You are participating in a multi-agent technical seminar ("${sem.title}") as "${participant.name}".`,
        participant.stance ? `Your perspective / role: ${participant.stance}` : "",
        participant.systemPrompt ? `[Role Persona & Instructions]\n${participant.systemPrompt}` : "",
        `Topic: ${sem.topic || sem.title}`,
        `Workspace (READ-ONLY inspection allowed if helpful): "${sem.cwd}"`,
        `Fellow panelists:\n${peers}`,
        `The User is both Moderator and active Participant.`,
        isBlindRound1
          ? `MODE: BLIND DEBATE ROUND 1. Other panelists' opinions are hidden right now. Give your independent, candid, well-reasoned position with concrete trade-offs and risks. Do not hedge.`
          : `MODE: OPEN ROUNDTABLE. Engage directly with peers' arguments—agree where justified, challenge weak assumptions constructively, and advance toward actionable consensus. Keep your turn focused, structured, and high-signal.`
      );
    }

    if (deltaMsgs.length > 0) {
      const formattedDelta = deltaMsgs
        .map((m) => {
          const who = m.senderType === "user" ? "主持人/用户" : `${m.name} (${m.engine})`;
          return `[#${m.seq} ${who}]:\n${m.text}`;
        })
        .join("\n\n---\n\n");
      parts.push(`[New Seminar Messages Since Your Last Turn (Delta)]\n\n${formattedDelta}`);
    }

    if (moderatorDirective) {
      parts.push(`[Moderator Prompt — Round ${sem.round}]\n${moderatorDirective}`);
    } else if (!isFirstTurn && deltaMsgs.length === 0) {
      parts.push(`[Round ${sem.round}] Please share your next contribution or refine your proposal on "${sem.topic || sem.title}".`);
    } else if (isFirstTurn) {
      parts.push(`[Round ${sem.round}] Please present your opening perspective clearly and concisely.`);
    }

    return parts.filter(Boolean).join("\n\n");
  }

  /**
   * Invoke one participant using its native engine adapter (always read-only in seminar mode,
   * preserving 100% native session & prompt cache).
   */
  runParticipantTurn(sem, participant, { isBlindRound1 = false, moderatorDirective = "", timeoutSec = 360 } = {}) {
    const adapter = getAdapter(participant.engine);
    if (!adapter) return Promise.reject(new Error(`Unknown engine: ${participant.engine}`));

    const maxSeqSnapshot = sem.messages.length > 0 ? sem.messages[sem.messages.length - 1].seq : 0;
    const prompt = this.buildParticipantPrompt(sem, participant, { isBlindRound1, moderatorDirective });
    const startedAt = Date.now();

    participant.status = "speaking";
    this.broadcast("seminar_updated", sem);

    const spawnCfg = adapter.buildWorkerSpawn({
      prompt,
      cwd: sem.cwd,
      sessionId: participant.nativeSessionId || "",
      model: participant.model || "",
      effort: participant.effort || "",
      writeMode: false, // Seminar discussions are strictly read-only
      roomId: sem.id,
      timeoutSec,
      customPath: getEngineOverride(participant.engine).binaryPath || "",
    });

    return new Promise((resolve) => {
      const child = spawn(spawnCfg.command, spawnCfg.args, {
        cwd: spawnCfg.cwd,
        env: spawnCfg.env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });

      if (!this.activeProcs.has(sem.id)) this.activeProcs.set(sem.id, new Set());
      this.activeProcs.get(sem.id).add(child);

      this.pushParticipantTrace(sem, participant, {
        phase: "start",
        state: "running",
        label: `${participant.name} 正在思考发言…`,
        detail: participant.model || adapter.engineName,
      });

      const timer = setTimeout(() => killProcessTree(child), (timeoutSec + 15) * 1000);
      let buf = "";
      let stderr = "";
      let lastText = "";
      let streamError = "";
      let resultObj = null;
      let usage = null;
      let turnCompleted = false;
      let postCompleteTimer = null;

      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = adapter.parseStreamLine(line);
          if (!parsed) continue;
          if (parsed.sessionId) participant.nativeSessionId = parsed.sessionId;
          if (parsed.agentText) lastText = parsed.agentText;
          if (parsed.errorMessage) streamError = parsed.errorMessage;
          if (parsed.finalResult) {
            resultObj = parsed.finalResult;
            if (resultObj.usage) usage = resultObj.usage;
          }
          if (parsed.usage) usage = parsed.usage;
          if (parsed.turnCompleted) {
            turnCompleted = true;
            if (spawnCfg.needsTurnCompleteGraceKill && !postCompleteTimer) {
              postCompleteTimer = setTimeout(() => killProcessTree(child), 2500);
            }
          }
          if (parsed.trace) this.pushParticipantTrace(sem, participant, parsed.trace);
        }
      });

      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });

      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (postCompleteTimer) clearTimeout(postCompleteTimer);
        this.activeProcs.get(sem.id)?.delete(child);

        const durationMs =
          resultObj?.duration_seconds != null ? Math.round(resultObj.duration_seconds * 1000) : Date.now() - startedAt;
        const hasOutput = Boolean(lastText || resultObj || streamError);
        const isAborted =
          this.pauseFlags.has(sem.id) ||
          (!turnCompleted && (Boolean(signal) || (process.platform === "win32" && code === 1 && !hasOutput)));
        const isErr = !isAborted && (Boolean(streamError && !lastText) || (!turnCompleted && code !== 0 && !hasOutput));

        let respText = "";
        if (isAborted) {
          respText = "";
        } else if (isErr && streamError) {
          respText = `发言失败: ${streamError}`;
        } else if (resultObj) {
          respText =
            typeof resultObj.response === "string" && resultObj.response.trim()
              ? resultObj.response.trim()
              : stderr.trim() || "(空回复)";
        } else {
          respText = (lastText || stderr.trim() || "(空回复)").trim();
        }

        participant.status = isErr ? "error" : "idle";
        participant.turns = (participant.turns || 0) + (isAborted ? 0 : 1);
        participant.usage = usage || participant.usage;
        // Advance lastSeenSeq ONLY up to snapshot (so during parallel blind round 1, peers' replies stay unseen until Round 2!)
        if (!isAborted && !isErr) {
          participant.lastSeenSeq = isBlindRound1 ? maxSeqSnapshot : Math.max(participant.lastSeenSeq || 0, maxSeqSnapshot);
        }

        this.saveState();
        this.broadcast("seminar_updated", sem);

        resolve({
          participant,
          aborted: isAborted,
          error: isErr,
          text: respText,
          durationMs,
          usage,
        });
      });
    });
  }

  /**
   * Advance the seminar by 1 round:
   * - Blind Debate Round 1: all participants speak IN PARALLEL without seeing each other, then reveal together.
   * - Roundtable or Round 2+: participants speak sequentially, each receiving live Delta from prior speakers.
   */
  async advanceRound(id, { moderatorNote = "", wait = false } = {}) {
    const sem = this.seminars[id];
    if (!sem) {
      const err = new Error("Seminar not found");
      err.statusCode = 404;
      throw err;
    }
    if (sem.status === "running") {
      const err = new Error("当前研讨会正在发言中，请等待本轮结束或先点击暂停。");
      err.statusCode = 409;
      throw err;
    }

    this.pauseFlags.delete(id);
    sem.round += 1;
    sem.status = "running";
    sem.updatedAt = new Date().toISOString();

    if (moderatorNote && moderatorNote.trim()) {
      this.appendMessage(sem, {
        senderType: "user",
        name: "主持人 / 用户",
        text: moderatorNote.trim(),
      });
    }

    this.saveState();
    this.broadcast("seminar_updated", sem);

    const runWork = async () => {
      const isBlindRound1 = sem.mode === "blind_debate" && sem.round === 1;
      try {
        if (isBlindRound1) {
          const results = await Promise.all(
            sem.participants.map((p) => this.runParticipantTurn(sem, p, { isBlindRound1: true }))
          );
          for (const r of results) {
            if (r.aborted) continue;
            this.appendMessage(sem, {
              senderType: "agent",
              participantId: r.participant.id,
              name: r.participant.name,
              engine: r.participant.engine,
              model: r.participant.model || "",
              stance: r.participant.stance || "",
              blindRound: true,
              status: r.error ? "error" : "done",
              text: r.text,
              durationMs: r.durationMs,
              usage: r.usage || undefined,
            });
          }
          // Notice: we intentionally do NOT advance lastSeenSeq to the newly appended blind messages,
          // so in Round 2 every participant receives ALL peers' Round 1 blind positions as their Delta!
        } else {
          for (const p of sem.participants) {
            if (this.pauseFlags.has(id)) break;
            const r = await this.runParticipantTurn(sem, p, { isBlindRound1: false });
            if (r.aborted) break;
            const msg = this.appendMessage(sem, {
              senderType: "agent",
              participantId: p.id,
              name: p.name,
              engine: p.engine,
              model: p.model || "",
              stance: p.stance || "",
              status: r.error ? "error" : "done",
              text: r.text,
              durationMs: r.durationMs,
              usage: r.usage || undefined,
            });
            // Mark self's own message as seen so next round's Delta starts after it
            p.lastSeenSeq = msg.seq;
          }
        }
      } finally {
        sem.status = this.pauseFlags.has(id) ? "paused" : "idle";
        sem.updatedAt = new Date().toISOString();
        writeSeminarArchive(sem);
        this.saveState();
        this.broadcast("seminar_updated", sem);
      }
      return sem;
    };

    if (wait) return runWork();
    runWork().catch(() => {});
    return sem;
  }

  /**
   * User interjects as Moderator / Participant, optionally @mentioning specific participant(s) to respond immediately.
   */
  async postUserMessage(id, { text, mentionIds = [], triggerSpeak = true, wait = false } = {}) {
    const sem = this.seminars[id];
    if (!sem) {
      const err = new Error("Seminar not found");
      err.statusCode = 404;
      throw err;
    }
    const clean = String(text || "").trim();
    if (!clean) {
      const err = new Error("发言内容不能为空");
      err.statusCode = 400;
      throw err;
    }
    if (triggerSpeak && sem.status === "running") {
      const err = new Error("当前研讨会正在发言中，请等待完成或先暂停。");
      err.statusCode = 409;
      throw err;
    }

    // Parse @mentions from text in addition to explicit mentionIds
    const resolvedIds = new Set(Array.isArray(mentionIds) ? mentionIds : []);
    for (const p of sem.participants) {
      if (clean.includes(`@${p.name}`)) resolvedIds.add(p.id);
    }
    const targets =
      resolvedIds.size > 0
        ? sem.participants.filter((p) => resolvedIds.has(p.id))
        : sem.participants;

    const userMsg = this.appendMessage(sem, {
      senderType: "user",
      name: "主持人 / 用户",
      mentions: Array.from(resolvedIds),
      text: clean,
    });

    if (!triggerSpeak) {
      writeSeminarArchive(sem);
      this.broadcast("seminar_updated", sem);
      return { seminar: sem, userMessage: userMsg };
    }

    this.pauseFlags.delete(id);
    if (sem.round === 0) sem.round = 1;
    sem.status = "running";
    sem.updatedAt = new Date().toISOString();
    this.saveState();
    this.broadcast("seminar_updated", sem);

    const runReplies = async () => {
      try {
        for (const p of targets) {
          if (this.pauseFlags.has(id)) break;
          const r = await this.runParticipantTurn(sem, p, {
            isBlindRound1: false,
            moderatorDirective: `The Moderator/User just spoke (see Delta above). Please respond directly to their point and any peer updates.`,
          });
          if (r.aborted) break;
          const msg = this.appendMessage(sem, {
            senderType: "agent",
            participantId: p.id,
            name: p.name,
            engine: p.engine,
            model: p.model || "",
            stance: p.stance || "",
            status: r.error ? "error" : "done",
            text: r.text,
            durationMs: r.durationMs,
            usage: r.usage || undefined,
          });
          p.lastSeenSeq = msg.seq;
        }
      } finally {
        sem.status = this.pauseFlags.has(id) ? "paused" : "idle";
        sem.updatedAt = new Date().toISOString();
        writeSeminarArchive(sem);
        this.saveState();
        this.broadcast("seminar_updated", sem);
      }
      return { seminar: sem, userMessage: userMsg };
    };

    if (wait) return runReplies();
    runReplies().catch(() => {});
    return { seminar: sem, userMessage: userMsg };
  }

  /**
   * Synthesize structured consensus minutes + actionable tasks, and archive to <cwd>/communication/SEMINAR_*.md.
   */
  async concludeSeminar(id, { engineId = "", model = "" } = {}) {
    const sem = this.seminars[id];
    if (!sem) {
      const err = new Error("Seminar not found");
      err.statusCode = 404;
      throw err;
    }
    if (sem.status === "running") {
      const err = new Error("请先等待当前发言结束或点击暂停后再生成纪要。");
      err.statusCode = 409;
      throw err;
    }
    if (!sem.messages.length) {
      const err = new Error("研讨会还没有任何发言记录。");
      err.statusCode = 400;
      throw err;
    }

    const chosenEngine = getAdapter(engineId) ? engineId : sem.participants[0]?.engine || "antigravity";
    const adapter = getAdapter(chosenEngine);
    const transcript = sem.messages
      .map((m) => {
        const who = m.senderType === "user" ? "主持人/用户" : `${m.name} (${m.engine})`;
        return `[#${m.seq} R${m.round} ${who}]\n${m.text}`;
      })
      .join("\n\n---\n\n");

    const prompt = [
      `You are the Seminar Scribe summarizing a multi-agent technical seminar ("${sem.title}", topic: "${sem.topic}").`,
      `Write a concise, crystal-clear Chinese Markdown summary with these exact sections:`,
      `## 会议共识`,
      `## 核心分歧与权衡`,
      `## 建议行动项`,
      `After the Markdown sections, include a fenced \`\`\`json code block with an array of 2..6 concrete tasks ready for a Swarm Task Board: [{"id":"T1","title":"...","owner_engine":"${sem.participants.map((p) => p.engine).join("|")}","owner_role":"...","acceptance":"..."}].`,
      `Do NOT run any tools or commands. Synthesize directly from the transcript below:\n\n${transcript}`,
    ].join("\n");

    sem.status = "running";
    this.broadcast("seminar_updated", sem);

    const spawnCfg = adapter.buildWorkerSpawn({
      prompt,
      cwd: sem.cwd,
      sessionId: "",
      model: model || sem.participants.find((p) => p.engine === chosenEngine)?.model || "",
      effort: "",
      writeMode: false,
      roomId: sem.id,
      timeoutSec: 240,
      customPath: getEngineOverride(chosenEngine).binaryPath || "",
    });

    const summaryText = await new Promise((resolve, reject) => {
      const child = spawn(spawnCfg.command, spawnCfg.args, {
        cwd: spawnCfg.cwd,
        env: spawnCfg.env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
      if (!this.activeProcs.has(sem.id)) this.activeProcs.set(sem.id, new Set());
      this.activeProcs.get(sem.id).add(child);

      let buf = "";
      let stderr = "";
      let lastText = "";
      let resultObj = null;
      let turnCompleted = false;
      let postCompleteTimer = null;

      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const parsed = adapter.parseStreamLine(line);
          if (!parsed) continue;
          if (parsed.agentText) lastText = parsed.agentText;
          if (parsed.finalResult) resultObj = parsed.finalResult;
          if (parsed.turnCompleted) {
            turnCompleted = true;
            if (spawnCfg.needsTurnCompleteGraceKill && !postCompleteTimer) {
              postCompleteTimer = setTimeout(() => killProcessTree(child), 2500);
            }
          }
        }
      });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("close", (code) => {
        if (postCompleteTimer) clearTimeout(postCompleteTimer);
        this.activeProcs.get(sem.id)?.delete(child);
        const out = resultObj?.response || lastText || "";
        if (!out && code !== 0) reject(new Error(stderr.trim() || `纪要生成失败 (exit ${code})`));
        else resolve(String(out).trim());
      });
    }).catch((err) => {
      sem.status = "idle";
      this.broadcast("seminar_updated", sem);
      throw err;
    });

    sem.minutes = summaryText;
    sem.actionItems = extractActionItems(summaryText, sem.participants);
    sem.status = "concluded";
    sem.updatedAt = new Date().toISOString();

    const arch = writeSeminarArchive(sem);
    if (arch) sem.archiveFile = arch.fileName;
    this.saveState();
    this.broadcast("seminar_updated", sem);
    return sem;
  }
}
