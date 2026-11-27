import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  ADAPTERS,
  HARD_MAX_INSTANCES_PER_ENGINE,
  USER_ADAPTERS_DIR,
  getAdapter,
  getEngineOverride,
  listAdapterMeta,
  listAdapters,
  normalizeRoomRecord,
  normalizeRoster,
  readCodexCatalog,
  reloadAdapterRegistry,
  setEngineOverride,
} from "./adapters/index.mjs";
import {
  ACTIVE_ROOM_FILE,
  DATA_DIR,
  EVENTS_FILE,
  ROOMS_FILE,
  UI_HOST,
  UI_PORT,
  UI_URL,
  archiveAgentCommunication,
  clearSessionEvents,
  deleteBridgeEvent,
  deleteCommunicationFile,
  ensureDataDir,
  makeId,
  readBridgeEvents,
  setActiveRoomContext,
} from "./store.mjs";
import {
  ROLES_DIR,
  deleteRoleTemplate,
  ensureRolesDir,
  generateRoleTemplateWithEngine,
  listRoleTemplates,
  saveRoleTemplate,
} from "./roles.mjs";
import { SeminarRuntime } from "./seminar-runtime.mjs";
import { SwarmRuntime, killProcessTree } from "./swarm-runtime.mjs";

export { ACTIVE_ROOM_FILE, DATA_DIR, EVENTS_FILE, ROOMS_FILE, UI_HOST, UI_PORT, UI_URL };

function resolveDefaultCwd(roomsObj = {}) {
  if (process.env.AGENTS_SWARM_DEFAULT_CWD && fs.existsSync(process.env.AGENTS_SWARM_DEFAULT_CWD)) {
    return path.resolve(process.env.AGENTS_SWARM_DEFAULT_CWD);
  }
  const recent = Object.values(roomsObj)
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
    .find((r) => r?.cwd && fs.existsSync(r.cwd));
  if (recent) return recent.cwd;
  return os.homedir();
}

ensureDataDir();

function loadRooms() {
  try {
    if (!fs.existsSync(ROOMS_FILE)) return {};
    const raw = JSON.parse(fs.readFileSync(ROOMS_FILE, "utf8")) || {};
    const out = {};
    for (const [id, r] of Object.entries(raw)) {
      out[id] = normalizeRoomRecord(r);
    }
    return out;
  } catch {
    return {};
  }
}

function saveRooms(roomsObj) {
  try {
    ensureDataDir();
    ensureRolesDir();
    fs.writeFileSync(ROOMS_FILE, JSON.stringify(roomsObj, null, 2), "utf8");
  } catch {
    // ignore
  }
}

function computeUsageSummary(events) {
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const mkAgy = () => ({
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    lastInputTokens: 0,
    cacheHitPct: 0,
  });
  const mkCodex = () => ({
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    lastInputTokens: 0,
  });

  const today = { agy: mkAgy(), codex: mkCodex() };
  const allTime = { agy: { turns: 0, totalTokens: 0 }, codex: { turns: 0, totalTokens: 0 } };

  for (const ev of events) {
    const isAgyReply =
      (ev.kind === "lead_to_user" && ev.lead === "antigravity") ||
      (ev.kind === "worker_to_lead" && ev.worker === "antigravity");
    const isCodexReply =
      (ev.kind === "lead_to_user" && ev.lead === "codex") ||
      (ev.kind === "worker_to_lead" && ev.worker === "codex");

    const isToday = typeof ev.ts === "string" && ev.ts.startsWith(todayPrefix);
    const u = ev.meta?.usage || {};

    if (isAgyReply) {
      const inp = Number(u.input_tokens || 0);
      const out = Number(u.output_tokens || 0);
      const thk = Number(u.thinking_tokens || 0);
      const cache = Number(u.cache_read_tokens || 0);
      const tot = Number(u.total_tokens || inp + out);
      allTime.agy.turns += 1;
      allTime.agy.totalTokens += tot;
      if (isToday) {
        today.agy.turns += 1;
        today.agy.inputTokens += inp;
        today.agy.outputTokens += out;
        today.agy.thinkingTokens += thk;
        today.agy.cacheReadTokens += cache;
        today.agy.totalTokens += tot;
        if (inp > 0) today.agy.lastInputTokens = inp;
      }
    } else if (isCodexReply) {
      const inp = Number(u.input_tokens || 0);
      const out = Number(u.output_tokens || 0);
      const cache = Number(u.cached_input_tokens || 0);
      const reas = Number(u.reasoning_output_tokens || 0);
      const tot = Number(u.total_tokens || inp + out);
      allTime.codex.turns += 1;
      allTime.codex.totalTokens += tot;
      if (isToday) {
        today.codex.turns += 1;
        today.codex.inputTokens += inp;
        today.codex.outputTokens += out;
        today.codex.cachedInputTokens += cache;
        today.codex.reasoningTokens += reas;
        today.codex.totalTokens += tot;
        if (inp > 0) today.codex.lastInputTokens = inp;
      }
    }
  }

  if (today.agy.inputTokens > 0) {
    today.agy.cacheHitPct = Math.min(100, Math.round((today.agy.cacheReadTokens / today.agy.inputTokens) * 100));
  }

  return { today, allTime, updatedAt: new Date().toISOString() };
}

function locateNativeSession(engine, sessionId) {
  const eng = String(engine || "").trim();
  const sid = String(sessionId || "").trim();
  const home = os.homedir();

  const cmdMap = {
    antigravity: `agy --resume ${sid}`,
    codex: `codex resume ${sid}`,
    dsh: `dsh --profile headless --session-id ${sid}`,
    claude: `claude --resume ${sid}`,
    grok: `grok --resume ${sid}`,
  };
  const resumeCommand = cmdMap[eng] || `${eng} --resume ${sid}`;

  let filePath = "";
  try {
    if (eng === "antigravity") {
      const brainDir = path.join(home, ".gemini", "antigravity-cli", "brain", sid);
      const transcript = path.join(brainDir, ".system_generated", "logs", "transcript.jsonl");
      if (fs.existsSync(transcript)) filePath = transcript;
      else if (fs.existsSync(brainDir)) filePath = brainDir;
      else filePath = path.join(home, ".gemini", "antigravity-cli", "brain");
    } else if (eng === "codex") {
      const sessRoot = path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "sessions");
      const findCodexFile = (dir, depth = 0) => {
        if (depth > 4 || !fs.existsSync(dir)) return "";
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isFile() && ent.name.includes(sid) && ent.name.endsWith(".jsonl")) return full;
          if (ent.isDirectory()) {
            const found = findCodexFile(full, depth + 1);
            if (found) return found;
          }
        }
        return "";
      };
      filePath = (sid && findCodexFile(sessRoot)) || sessRoot;
    } else if (eng === "dsh") {
      const headlessDir = path.join(process.env.DSH_HOME || path.join(home, ".dsh"), "profiles", "headless");
      filePath = fs.existsSync(headlessDir) ? headlessDir : (process.env.DSH_HOME || path.join(home, ".dsh"));
    } else if (eng === "claude") {
      const projRoot = path.join(home, ".claude", "projects");
      let found = "";
      if (sid && fs.existsSync(projRoot)) {
        for (const ent of fs.readdirSync(projRoot, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const cand = path.join(projRoot, ent.name, `${sid}.jsonl`);
          if (fs.existsSync(cand)) { found = cand; break; }
        }
      }
      filePath = found || projRoot;
    } else if (eng === "grok") {
      filePath = path.join(home, ".grok");
    }
  } catch {
    // non-fatal
  }

  return { engine: eng, sessionId: sid, resumeCommand, filePath, exists: Boolean(filePath && fs.existsSync(filePath)) };
}

export class BridgeEngine {
  constructor({ rendererHtmlPath, iconAssetsDir }) {
    this.rendererHtmlPath = rendererHtmlPath;
    this.iconAssetsDir = iconAssetsDir || "";
    this.server = null;
    this.pollTimer = null;
    this.sseClients = new Set();
    this.seenEventIds = new Set();
    this.rooms = loadRooms();
    this.defaultCwd = resolveDefaultCwd(this.rooms);
    this.activeRuns = new Map(); // roomId -> { child, startedAt, lead, statusText, traces: [] }
    this.lastFileSize = 0;

    this.swarm = new SwarmRuntime({
      dataDir: DATA_DIR,
      broadcast: (type, data) => this.broadcast(type, data),
      emitEvent: (ev) => this.emitEvent(ev),
      getRoomCwd: (rid) => this.rooms[rid]?.cwd || this.defaultCwd,
      getRoom: (rid) => this.rooms[rid] || null,
      onRoomMutated: (room) => {
        saveRooms(this.rooms);
        this.broadcast("room_updated", room);
      },
    });

    this.seminar = new SeminarRuntime({
      dataDir: DATA_DIR,
      broadcast: (type, data) => this.broadcast(type, data),
      defaultCwd: this.defaultCwd,
    });

    this.engineStatus = {};
    for (const adapter of listAdapters()) {
      this.engineStatus[adapter.id] = {
        state: "waking",
        version: "",
        defaultModel: "",
        defaultEffort: "",
        mcpRegistered: false,
        modelCount: 0,
        models: [],
        error: "",
        checkedAt: null,
      };
    }

    ensureDataDir();
    ensureRolesDir();
    for (const ev of readBridgeEvents(2500)) {
      if (ev?.id) this.seenEventIds.add(ev.id);
    }
    try {
      if (fs.existsSync(EVENTS_FILE)) {
        this.lastFileSize = fs.statSync(EVENTS_FILE).size;
      }
    } catch {
      // ignore
    }
  }

  broadcast(type, data) {
    const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(frame);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  pushEventIfNew(ev) {
    if (!ev || !ev.id || this.seenEventIds.has(ev.id)) return;
    this.seenEventIds.add(ev.id);
    if (this.seenEventIds.size > 6000) {
      const first = this.seenEventIds.values().next().value;
      this.seenEventIds.delete(first);
    }
    this.broadcast("bridge_event", ev);
  }

  emitEvent(partial) {
    const ev = {
      id: partial.id || makeId("evt"),
      ts: partial.ts || new Date().toISOString(),
      ...partial,
    };
    try {
      ensureDataDir();
    ensureRolesDir();
      fs.appendFileSync(EVENTS_FILE, `${JSON.stringify(ev)}\n`, "utf8");
      this.lastFileSize = fs.statSync(EVENTS_FILE).size;
    } catch {
      // ignore
    }
    setImmediate(() => {
      try {
        archiveAgentCommunication(ev);
      } catch {
        // non-fatal
      }
    });
    this.pushEventIfNew(ev);
    return ev;
  }

  pollEventsFile() {
    try {
      if (!fs.existsSync(EVENTS_FILE)) {
        this.lastFileSize = 0;
        return;
      }
      const stat = fs.statSync(EVENTS_FILE);
      if (stat.size === this.lastFileSize) return;
      if (stat.size < this.lastFileSize) this.lastFileSize = 0;
      const fd = fs.openSync(EVENTS_FILE, "r");
      const len = stat.size - this.lastFileSize;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, this.lastFileSize);
      fs.closeSync(fd);
      this.lastFileSize = stat.size;
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          this.pushEventIfNew(JSON.parse(line));
        } catch {
          // skip
        }
      }
    } catch {
      // ignore
    }
  }

  buildModelsByEngine() {
    const modelsByEngine = {};
    for (const a of listAdapters()) {
      const stModels = this.engineStatus[a.id]?.models || [];
      if (stModels.length > 0) modelsByEngine[a.id] = stModels;
      else if (typeof a.readCatalog === "function") modelsByEngine[a.id] = a.readCatalog().models || [];
      else modelsByEngine[a.id] = [];
    }
    return modelsByEngine;
  }

  async wakeBothEngines({ rescanPlugins = true } = {}) {
    if (rescanPlugins) {
      await reloadAdapterRegistry({ cacheBustUserPlugins: true });
    }
    const adapters = listAdapters();
    for (const a of adapters) {
      this.engineStatus[a.id] = { ...(this.engineStatus[a.id] || {}), state: "waking", error: "" };
    }
    this.broadcast("engine_status", this.engineStatus);

    await Promise.all(
      adapters.map(async (a) => {
        const ov = getEngineOverride(a.id);
        try {
          const st = await a.probe(ov.binaryPath || "");
          this.engineStatus[a.id] = st;
        } catch (err) {
          this.engineStatus[a.id] = {
            installed: false,
            binaryPath: "",
            state: "error",
            version: "",
            modelCount: 0,
            models: [],
            error: err?.message || "引擎探测失败",
            checkedAt: new Date().toISOString(),
          };
        }
        this.broadcast("engine_status", this.engineStatus);
      })
    );
    this.broadcast("adapters_updated", {
      adapters: listAdapterMeta(this.engineStatus),
      modelsByEngine: this.buildModelsByEngine(),
    });
    return this.engineStatus;
  }

  buildLeadPrompt(room, userMessage, requireWorker) {
    const roster = Array.isArray(room.roster) ? room.roster : [];
    const nativeId =
      room.nativeSessions?.[room.lead] ||
      (room.lead === "antigravity" ? room.agyConversationId : room.codexThreadId);
    const isFirstTurn = !nativeId;
    const leadPersonaBlock = isFirstTurn && room.leadPrompt
      ? `[Lead Role Persona & Instructions]\n${room.leadPrompt}\n\n`
      : "";

    // Single-Engine Mode: zero swarm directives, pure native engine dialogue (+ optional first-turn role persona)!
    if (roster.length === 0) {
      return `${leadPersonaBlock}${userMessage}`;
    }

    const leadAdapter = getAdapter(room.lead);
    if (!isFirstTurn && !requireWorker) {
      return userMessage;
    }

    const scaleDesc = {
      lead_auto: "Lead dynamically decides 1..max workers",
      fixed: "User prefers spawning full team up to max",
      negotiated: "Start with 1 department lead or expand up to max after initial assessment",
    };

    const deptLines = roster.map((r) => {
      const a = getAdapter(r.engine);
      const perm = r.writeMode ? "WRITE ENABLED" : "READ-ONLY (strict ceiling)";
      const parts = [
        `- engine="${r.engine}" (${a?.engineName || r.engine}): maxInstances=${r.maxInstances}/${HARD_MAX_INSTANCES_PER_ENGINE}`,
        `scaling=${scaleDesc[r.scaleMode] || scaleDesc.lead_auto}`,
        `permission=${perm}`,
      ];
      if (r.roleName) parts.push(`assignedRole="${r.roleName}"`);
      if (r.model) parts.push(`defaultModel="${r.model}"`);
      if (r.effort) parts.push(`defaultEffort="${r.effort}"`);
      if (r.systemPrompt) parts.push(`rolePersona="${r.systemPrompt.slice(0, 120)}"`);
      else if (a?.capabilities) parts.push(`strengths="${a.capabilities}"`);
      return parts.join(" | ");
    });

    const directive = [
      `[Agents Swarm Organization Directive]`,
      `You are the Lead Orchestrator (${leadAdapter?.engineName || room.lead}) in workspace "${room.cwd}".`,
      `Shared Task Board & collaboration logs are archived under "${path.join(room.cwd, "communication")}" (BOARD.md & INDEX.md).`,
      ...(isFirstTurn && room.leadPrompt ? ["", `[Lead Role Persona & Instructions]`, room.leadPrompt] : []),
      ``,
      `Authorized Collaboration Departments (STRICT ROSTER):`,
      ...deptLines,
      ``,
      `STRICT RULES:`,
      `1. You may ONLY dispatch workers using \`swarm_orchestrator\` MCP tools (\`swarm_board_set\`, \`swarm_spawn_workers\`, \`swarm_reply_worker\`, \`swarm_board_get\`).`,
      `2. You MUST ONLY use engine IDs listed in the Authorized Collaboration Departments above. Unauthorized engines or worker counts beyond maxInstances are strictly rejected by the runtime.`,
      `3. Each engine department acts like a specialized team (up to its maxInstances concurrent workers, each with its own independent native session). Respect each department's permission ceiling.`,
      requireWorker
        ? `4. For this turn, actively delegate or fan out subtasks to your authorized department(s) and synthesize their verified reports for the User.`
        : `4. Delegate to authorized department(s) whenever parallel work, specialization, or cross-review improves quality.`,
    ].join("\n");

    return `${directive}\n\n${userMessage}`;
  }

  async runLeadTurn(room, userMessage, requireWorker) {
    const adapter = getAdapter(room.lead);
    if (!adapter) throw new Error(`Unsupported lead engine: ${room.lead}`);

    const roomId = room.id;
    const roster = Array.isArray(room.roster) ? room.roster : [];
    const primaryWorker = roster[0]?.engine || "";
    const callId = makeId("turn");
    const startedAt = Date.now();

    this.emitEvent({
      sessionId: roomId,
      source: "hub_room",
      lead: room.lead,
      worker: primaryWorker,
      kind: "user_to_lead",
      status: "done",
      callId,
      text: userMessage,
      meta: {
        cwd: room.cwd,
        leadModel: room.leadModel || "default",
        leadEffort: room.leadEffort || undefined,
        writeMode: Boolean(room.writeMode),
        rosterEngines: roster.map((r) => r.engine),
        requireWorker: roster.length > 0 && Boolean(requireWorker),
      },
    });

    const promptForLead = this.buildLeadPrompt(room, userMessage, requireWorker);
    setActiveRoomContext({ roomId, lead: room.lead, cwd: room.cwd });

    const existingSessionId =
      room.nativeSessions?.[room.lead] ||
      (room.lead === "antigravity" ? room.agyConversationId : room.codexThreadId) ||
      "";
    const leadCustomPath = getEngineOverride(room.lead).binaryPath || "";

    // Turnkey safeguard for fresh machines: if Lead needs registered MCP for 1vN dispatch and isn't registered yet, auto-register once
    if (roster.length > 0 && typeof adapter.ensureMcp === "function" && !this.engineStatus[room.lead]?.mcpRegistered) {
      try {
        const reg = await adapter.ensureMcp(leadCustomPath);
        if (reg?.ok) {
          this.engineStatus[room.lead] = await adapter.probe(leadCustomPath);
          this.broadcast("engine_status", this.engineStatus);
          this.broadcast("adapters_updated", {
            adapters: listAdapterMeta(this.engineStatus),
            modelsByEngine: this.buildModelsByEngine(),
          });
        }
      } catch {
        // non-fatal; proceed with turn
      }
    }

    const spawnCfg = adapter.buildLeadSpawn({
      prompt: promptForLead,
      cwd: room.cwd,
      sessionId: existingSessionId,
      model: room.leadModel || "",
      effort: room.leadEffort || "",
      writeMode: Boolean(room.writeMode),
      disableCollaboration: roster.length === 0,
      roomId,
      customPath: leadCustomPath,
    });

    const child = spawn(spawnCfg.command, spawnCfg.args, {
      cwd: spawnCfg.cwd,
      env: spawnCfg.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });

    const runState = { child, startedAt, lead: room.lead, statusText: "正在思考与规划…", traces: [] };
    this.activeRuns.set(roomId, runState);
    this.broadcast("run_state", {
      roomId,
      running: true,
      lead: room.lead,
      startedAt,
      statusText: runState.statusText,
    });

    let buf = "";
    let stderr = "";
    let lastAgentText = "";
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
        if (parsed.sessionId) {
          if (!room.nativeSessions) room.nativeSessions = {};
          const changed = room.nativeSessions[room.lead] !== parsed.sessionId;
          room.nativeSessions[room.lead] = parsed.sessionId;
          if (room.lead === "antigravity") room.agyConversationId = parsed.sessionId;
          if (room.lead === "codex") room.codexThreadId = parsed.sessionId;
          if (changed) {
            room.updatedAt = new Date().toISOString();
            saveRooms(this.rooms);
            this.broadcast("room_updated", room);
          }
        }
        if (parsed.agentText) lastAgentText = parsed.agentText;
        if (parsed.errorMessage) streamError = parsed.errorMessage;
        if (parsed.finalResult) {
          resultObj = parsed.finalResult;
          if (resultObj.usage) usage = resultObj.usage;
        }
        if (parsed.usage) usage = parsed.usage;
        if (parsed.turnCompleted) {
          turnCompleted = true;
          if (spawnCfg.needsTurnCompleteGraceKill && !postCompleteTimer) {
            postCompleteTimer = setTimeout(() => killProcessTree(child), 200);
          }
        }
        if (parsed.trace) {
          const nowIso = new Date().toISOString();
          let entry = { ts: nowIso, ...parsed.trace };
          let replaceItemId = "";
          if (entry.itemId) {
            const existIdx = runState.traces.findIndex((t) => t.itemId && t.itemId === entry.itemId);
            if (existIdx >= 0) {
              const prev = runState.traces[existIdx];
              entry = {
                ...prev,
                ...entry,
                ts: prev.ts,
                finishedTs: nowIso,
                durationMs: prev.ts ? Math.max(0, Date.now() - Date.parse(prev.ts)) : undefined,
                fullDetail: entry.fullDetail || prev.fullDetail || "",
              };
              runState.traces[existIdx] = entry;
              replaceItemId = entry.itemId;
            }
          }
          if (!replaceItemId) {
            runState.traces.push(entry);
            if (runState.traces.length > 60) runState.traces = runState.traces.slice(-60);
          }
          runState.statusText = entry.detail ? `${entry.label} · ${entry.detail.slice(0, 60)}` : entry.label;
          this.broadcast("lead_trace", { roomId, lead: room.lead, entry, replaceItemId });
          this.broadcast("run_state", { roomId, running: true, lead: room.lead, startedAt, statusText: runState.statusText });
        }
      }
    });

    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });

    child.on("close", (code, signal) => {
      if (postCompleteTimer) clearTimeout(postCompleteTimer);
      this.activeRuns.delete(roomId);
      setActiveRoomContext({ clearRoomId: roomId });
      this.broadcast("run_state", { roomId, running: false, lead: room.lead });

      const hasOutput = Boolean(lastAgentText || resultObj || streamError);
      const isAborted = !turnCompleted && (Boolean(signal) || (process.platform === "win32" && code === 1 && !hasOutput));
      if (isAborted) {
        this.emitEvent({
          sessionId: roomId,
          source: "hub_room",
          lead: room.lead,
          worker: primaryWorker,
          kind: "lead_to_user",
          status: "error",
          callId,
          text: "已中止本轮执行。",
          meta: { durationMs: Date.now() - startedAt },
        });
        return;
      }

      const isErr = Boolean(streamError && !lastAgentText) || (!turnCompleted && code !== 0 && !hasOutput);
      let text = "";
      if (isErr && streamError) {
        text = `${adapter.engineName} 执行失败:\n${streamError}`;
      } else if (resultObj) {
        text =
          typeof resultObj.response === "string" && resultObj.response.trim()
            ? resultObj.response.trim()
            : resultObj.denied_actions?.length
              ? `(只读模式下部分命令未授权，已跳过: ${resultObj.denied_actions.map((a) => a.display_name).join(", ")})`
              : stderr.trim() || "(empty response)";
      } else {
        text = isErr
          ? `${adapter.engineName} 执行失败 (exit ${code}):\n${stderr.trim()}`
          : (lastAgentText || "(empty response)").trim();
      }

      // Always measure THIS turn's wall-clock duration (agy --resume reports cumulative lifetime duration_seconds!)
      const durationMs = Math.max(0, Date.now() - startedAt);

      this.emitEvent({
        sessionId: roomId,
        source: "hub_room",
        lead: room.lead,
        worker: primaryWorker,
        kind: "lead_to_user",
        status: isErr ? "error" : "done",
        callId,
        text,
        meta: {
          conversationId: room.lead === "antigravity" ? room.nativeSessions?.antigravity || undefined : undefined,
          threadId: room.lead === "codex" ? room.nativeSessions?.codex || undefined : undefined,
          model: room.leadModel || `default (${room.lead})`,
          mode: spawnCfg.mode || undefined,
          sandbox: spawnCfg.sandbox || undefined,
          durationMs,
          usage: usage || undefined,
        },
      });
    });
  }

  parseBody(req) {
    return new Promise((resolve, reject) => {
      let data = "";
      req.on("data", (chunk) => {
        data += chunk.toString("utf8");
        if (data.length > 5 * 1024 * 1024) {
          reject(new Error("Body too large"));
          req.destroy();
        }
      });
      req.on("end", () => {
        if (!data.trim()) return resolve({});
        try {
          resolve(JSON.parse(data));
        } catch {
          reject(new Error("Invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  }

  sendJson(res, status, obj) {
    const buf = Buffer.from(JSON.stringify(obj), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": buf.length,
      "Cache-Control": "no-store",
    });
    res.end(buf);
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(async (req, res) => {
        const urlObj = new URL(req.url, UI_URL);
        const pathname = urlObj.pathname;

        try {
          if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
            const html = fs.readFileSync(this.rendererHtmlPath, "utf8");
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
            res.end(html);
            return;
          }

          if (req.method === "GET" && pathname.startsWith("/vendor/")) {
            const projectRoot = path.resolve(path.dirname(this.rendererHtmlPath), "..", "..");
            const vendorRoots = {
              katex: path.join(projectRoot, "node_modules", "katex", "dist"),
              marked: path.join(projectRoot, "node_modules", "marked", "lib"),
              hljs: path.join(projectRoot, "node_modules", "@highlightjs", "cdn-assets"),
            };
            const rest = decodeURIComponent(pathname.slice("/vendor/".length)).replace(/^\/+/, "");
            const slashIdx = rest.indexOf("/");
            const pkgKey = slashIdx > 0 ? rest.slice(0, slashIdx) : "";
            const subRel = slashIdx > 0 ? rest.slice(slashIdx + 1) : "";
            const baseDir = vendorRoots[pkgKey];
            if (!baseDir || !subRel) {
              this.sendJson(res, 404, { error: "Vendor asset not found" });
              return;
            }
            const fullPath = path.resolve(baseDir, subRel);
            if (!fullPath.startsWith(baseDir + path.sep) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
              this.sendJson(res, 404, { error: "Vendor asset not found" });
              return;
            }
            const ext = path.extname(fullPath).toLowerCase();
            const mimeMap = {
              ".css": "text/css; charset=utf-8",
              ".js": "application/javascript; charset=utf-8",
              ".woff2": "font/woff2",
              ".woff": "font/woff",
              ".ttf": "font/ttf",
              ".map": "application/json; charset=utf-8",
            };
            const data = fs.readFileSync(fullPath);
            res.writeHead(200, {
              "Content-Type": mimeMap[ext] || "application/octet-stream",
              "Content-Length": data.length,
              "Cache-Control": "public, max-age=86400",
            });
            res.end(data);
            return;
          }

          if (req.method === "GET" && pathname.startsWith("/renderer/")) {
            const rendererDir = path.resolve(path.dirname(this.rendererHtmlPath));
            const rel = decodeURIComponent(pathname.slice("/renderer/".length)).replace(/^\/+/, "");
            const fullPath = path.resolve(rendererDir, rel);
            if (!fullPath.startsWith(rendererDir + path.sep) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
              this.sendJson(res, 404, { error: "Renderer asset not found" });
              return;
            }
            const ext = path.extname(fullPath).toLowerCase();
            const mimeMap = {
              ".css": "text/css; charset=utf-8",
              ".js": "application/javascript; charset=utf-8",
              ".mjs": "application/javascript; charset=utf-8",
              ".json": "application/json; charset=utf-8",
              ".svg": "image/svg+xml",
              ".png": "image/png",
              ".webp": "image/webp",
            };
            const data = fs.readFileSync(fullPath);
            res.writeHead(200, {
              "Content-Type": mimeMap[ext] || "application/octet-stream",
              "Content-Length": data.length,
              "Cache-Control": "no-store",
            });
            res.end(data);
            return;
          }

          if (req.method === "GET" && pathname.startsWith("/icon_assets/") && this.iconAssetsDir) {
            const safeName = path.basename(decodeURIComponent(pathname.slice("/icon_assets/".length)));
            const fullPath = path.join(this.iconAssetsDir, safeName);
            if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
              this.sendJson(res, 404, { error: "Asset not found" });
              return;
            }
            const ext = path.extname(safeName).toLowerCase();
            const mimeMap = {
              ".svg": "image/svg+xml",
              ".png": "image/png",
              ".webp": "image/webp",
              ".jpg": "image/jpeg",
              ".jpeg": "image/jpeg",
              ".ico": "image/x-icon",
            };
            const data = fs.readFileSync(fullPath);
            res.writeHead(200, {
              "Content-Type": mimeMap[ext] || "application/octet-stream",
              "Content-Length": data.length,
              "Cache-Control": "public, max-age=3600",
            });
            res.end(data);
            return;
          }

          if (req.method === "GET" && pathname === "/api/health") {
            this.sendJson(res, 200, { ok: true, url: UI_URL, desktop: true, pid: process.pid });
            return;
          }

          if (req.method === "GET" && pathname === "/api/state") {
            const runs = {};
            for (const [rid, info] of this.activeRuns.entries()) {
              runs[rid] = {
                running: true,
                lead: info.lead,
                startedAt: info.startedAt,
                statusText: info.statusText,
                traces: info.traces || [],
              };
            }
            const codexCat = readCodexCatalog();
            const modelsByEngine = this.buildModelsByEngine();
            const events = readBridgeEvents(2500);
            this.sendJson(res, 200, {
              events,
              usageSummary: computeUsageSummary(events),
              swarm: this.swarm.getSnapshot(),
              seminars: this.seminar.getSnapshot(),
              rooms: Object.values(this.rooms).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "")),
              activeRuns: runs,
              engineStatus: this.engineStatus,
              adapters: listAdapterMeta(this.engineStatus),
              userAdaptersDir: USER_ADAPTERS_DIR,
              rolesDir: ROLES_DIR,
              roleTemplates: listRoleTemplates(),
              catalog: {
                agyModels: modelsByEngine.antigravity || [],
                codexModels: modelsByEngine.codex || codexCat.models,
                codexDefaultModel: codexCat.defaultModel,
                defaultCwd: this.defaultCwd,
                modelsByEngine,
              },
            });
            return;
          }

          if (req.method === "GET" && pathname === "/api/native-session/locate") {
            const eng = urlObj.searchParams.get("engine") || "";
            const sid = urlObj.searchParams.get("sessionId") || "";
            if (!eng || !sid) {
              this.sendJson(res, 400, { error: "缺少 engine 或 sessionId 参数" });
              return;
            }
            this.sendJson(res, 200, locateNativeSession(eng, sid));
            return;
          }

          if (req.method === "GET" && pathname === "/api/roles") {
            this.sendJson(res, 200, { templates: listRoleTemplates(), rolesDir: ROLES_DIR });
            return;
          }

          if (req.method === "POST" && pathname === "/api/roles") {
            const body = await this.parseBody(req);
            if (!body || typeof body !== "object") {
              this.sendJson(res, 400, { error: "无效的角色模板数据" });
              return;
            }
            const saved = saveRoleTemplate(body);
            const templates = listRoleTemplates();
            this.broadcast("roles_updated", { templates, rolesDir: ROLES_DIR });
            this.sendJson(res, 200, { template: saved, templates, rolesDir: ROLES_DIR });
            return;
          }

          if (req.method === "POST" && pathname === "/api/roles/generate") {
            const body = await this.parseBody(req);
            try {
              const result = await generateRoleTemplateWithEngine({
                mode: body.mode || "room",
                generatorEngine: body.generatorEngine || body.lead || listAdapters()[0]?.id || "antigravity",
                generatorModel: body.generatorModel || "",
                generatorEffort: body.generatorEffort || "",
                requirement: body.requirement || "",
                seminarStyle: body.seminarStyle || "roundtable",
                targets: Array.isArray(body.targets) ? body.targets : [],
                cwd: body.cwd || this.defaultCwd,
              });
              let saved = null;
              if (body.save) {
                saved = saveRoleTemplate(result.draft);
                this.broadcast("roles_updated", { templates: listRoleTemplates(), rolesDir: ROLES_DIR });
              }
              this.sendJson(res, 200, {
                draft: saved || result.draft,
                saved: Boolean(saved),
                durationMs: result.durationMs,
                templates: listRoleTemplates(),
              });
            } catch (err) {
              this.sendJson(res, 500, { error: err?.message || "生成角色模板失败" });
            }
            return;
          }

          const roleDelMatch = pathname.match(/^\/api\/roles\/([^/]+)$/);
          if (req.method === "DELETE" && roleDelMatch) {
            const id = decodeURIComponent(roleDelMatch[1]);
            const removed = deleteRoleTemplate(id);
            const templates = listRoleTemplates();
            if (removed) this.broadcast("roles_updated", { templates, rolesDir: ROLES_DIR });
            this.sendJson(res, removed ? 200 : 404, { ok: removed, templates });
            return;
          }

          if (req.method === "POST" && pathname === "/api/engines/scan") {
            const status = await this.wakeBothEngines({ rescanPlugins: true });
            this.sendJson(res, 200, {
              engineStatus: status,
              adapters: listAdapterMeta(status),
              modelsByEngine: this.buildModelsByEngine(),
              userAdaptersDir: USER_ADAPTERS_DIR,
            });
            return;
          }

          const engMcpMatch = pathname.match(/^\/api\/engines\/([^/]+)\/setup-mcp$/);
          if (req.method === "POST" && engMcpMatch) {
            const engId = decodeURIComponent(engMcpMatch[1]);
            const adapter = getAdapter(engId);
            if (!adapter) {
              this.sendJson(res, 404, { error: `Unknown engine: ${engId}` });
              return;
            }
            const ov = getEngineOverride(engId);
            let setupRes = { ok: true, message: "该引擎采用运行时零侵入动态注入，无需额外注册" };
            if (typeof adapter.ensureMcp === "function") {
              setupRes = await adapter.ensureMcp(ov.binaryPath || "");
            }
            try {
              this.engineStatus[engId] = await adapter.probe(ov.binaryPath || "");
            } catch {
              // keep existing status
            }
            this.broadcast("engine_status", this.engineStatus);
            const adaptersMeta = listAdapterMeta(this.engineStatus);
            const modelsByEngine = this.buildModelsByEngine();
            this.broadcast("adapters_updated", { adapters: adaptersMeta, modelsByEngine });
            this.sendJson(res, setupRes.ok ? 200 : 500, {
              ok: Boolean(setupRes.ok),
              message: setupRes.message || setupRes.error || "",
              error: setupRes.ok ? "" : (setupRes.error || setupRes.message || "MCP 注册失败"),
              engineStatus: this.engineStatus,
              adapters: adaptersMeta,
              modelsByEngine,
            });
            return;
          }

          const engPatchMatch = pathname.match(/^\/api\/engines\/([^/]+)$/);
          if (req.method === "PATCH" && engPatchMatch) {
            const engId = decodeURIComponent(engPatchMatch[1]);
            const adapter = getAdapter(engId);
            if (!adapter) {
              this.sendJson(res, 404, { error: `Unknown engine: ${engId}` });
              return;
            }
            const body = await this.parseBody(req);
            const patch = {};
            if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
            if (typeof body.binaryPath === "string") patch.binaryPath = body.binaryPath.trim();
            setEngineOverride(engId, patch);
            const ov = getEngineOverride(engId);
            try {
              this.engineStatus[engId] = await adapter.probe(ov.binaryPath || "");
            } catch (err) {
              this.engineStatus[engId] = {
                installed: false,
                binaryPath: "",
                state: "error",
                version: "",
                modelCount: 0,
                models: [],
                error: err?.message || "引擎探测失败",
                checkedAt: new Date().toISOString(),
              };
            }
            this.broadcast("engine_status", this.engineStatus);
            const adaptersMeta = listAdapterMeta(this.engineStatus);
            const modelsByEngine = this.buildModelsByEngine();
            this.broadcast("adapters_updated", { adapters: adaptersMeta, modelsByEngine });
            this.sendJson(res, 200, {
              engineStatus: this.engineStatus,
              adapters: adaptersMeta,
              modelsByEngine,
            });
            return;
          }

          // ===== Swarm Orchestration APIs (1vN Parallel Workers & Task Board) =====
          if (req.method === "GET" && pathname === "/api/swarm/board") {
            const rid = urlObj.searchParams.get("roomId") || "global";
            const rm = this.rooms[rid] || null;
            this.sendJson(res, 200, {
              board: this.swarm.getBoard(rid),
              roster: rm?.roster || [],
              activeByEngine: this.swarm.getActiveCountsByEngine(rid),
              workers: Object.values(this.swarm.workers).filter((w) => !rid || w.roomId === rid),
            });
            return;
          }

          if (req.method === "POST" && pathname === "/api/swarm/board") {
            const body = await this.parseBody(req);
            const board = this.swarm.setBoard({
              roomId: body.roomId || "global",
              cwd: body.cwd,
              goal: body.goal,
              tasks: body.tasks,
            });
            this.sendJson(res, 200, { board });
            return;
          }

          const wtDiffMatch = pathname.match(/^\/api\/swarm\/workers\/([^/]+)\/diff$/);
          if (req.method === "GET" && wtDiffMatch) {
            try {
              const data = this.swarm.getWorkerDiff(decodeURIComponent(wtDiffMatch[1]));
              this.sendJson(res, 200, data);
            } catch (err) {
              this.sendJson(res, err?.statusCode || 500, { error: err?.message || "读取 Diff 失败" });
            }
            return;
          }

          const wtVerifyMatch = pathname.match(/^\/api\/swarm\/workers\/([^/]+)\/verify$/);
          if (req.method === "POST" && wtVerifyMatch) {
            try {
              const body = await this.parseBody(req);
              const data = await this.swarm.runWorkerGate(decodeURIComponent(wtVerifyMatch[1]), body.command || "");
              this.sendJson(res, 200, data);
            } catch (err) {
              this.sendJson(res, err?.statusCode || 500, { error: err?.message || "运行验收门禁失败" });
            }
            return;
          }

          const wtMergeMatch = pathname.match(/^\/api\/swarm\/workers\/([^/]+)\/merge$/);
          if (req.method === "POST" && wtMergeMatch) {
            try {
              const data = this.swarm.mergeWorkerWorktree(decodeURIComponent(wtMergeMatch[1]));
              this.sendJson(res, 200, data);
            } catch (err) {
              this.sendJson(res, err?.statusCode || 409, { error: err?.message || "合并 Worktree 失败" });
            }
            return;
          }

          const wtDiscardMatch = pathname.match(/^\/api\/swarm\/workers\/([^/]+)\/discard$/);
          if (req.method === "POST" && wtDiscardMatch) {
            try {
              const data = this.swarm.discardWorkerWorktree(decodeURIComponent(wtDiscardMatch[1]));
              this.sendJson(res, 200, data);
            } catch (err) {
              this.sendJson(res, err?.statusCode || 500, { error: err?.message || "丢弃 Worktree 失败" });
            }
            return;
          }

          const wtDelMatch = pathname.match(/^\/api\/swarm\/workers\/([^/]+)$/);
          if (req.method === "DELETE" && wtDelMatch) {
            const removed = this.swarm.deleteWorker(decodeURIComponent(wtDelMatch[1]));
            this.sendJson(res, removed ? 200 : 404, { ok: removed });
            return;
          }

          if (req.method === "POST" && pathname === "/api/swarm/workers/spawn") {
            const body = await this.parseBody(req);
            const workers = await this.swarm.spawnWorkers({
              roomId: body.roomId || "global",
              leadEngine: body.leadEngine || "antigravity",
              workers: body.workers || [],
              wait: body.wait !== false,
              timeoutSeconds: body.timeoutSeconds || 480,
            });
            this.sendJson(res, 200, { workers });
            return;
          }

          if (req.method === "POST" && pathname === "/api/swarm/workers/wait") {
            const body = await this.parseBody(req);
            let ids = Array.isArray(body.workerIds) ? body.workerIds : [];
            if (ids.length === 0 && body.roomId) {
              ids = Object.values(this.swarm.workers)
                .filter((w) => w.roomId === body.roomId && w.status === "running")
                .map((w) => w.id);
            }
            const workers = await this.swarm.waitForWorkers(ids, (Number(body.timeoutSeconds) || 480) * 1000);
            this.sendJson(res, 200, { workers });
            return;
          }

          const wrkReplyMatch = pathname.match(/^\/api\/swarm\/workers\/([^/]+)\/reply$/);
          if (req.method === "POST" && wrkReplyMatch) {
            const body = await this.parseBody(req);
            const worker = await this.swarm.replyWorker({
              workerId: wrkReplyMatch[1],
              prompt: body.prompt || "",
              wait: body.wait !== false,
              timeoutSeconds: body.timeoutSeconds || 480,
            });
            this.sendJson(res, 200, { worker });
            return;
          }

          const wrkAbortMatch = pathname.match(/^\/api\/swarm\/workers\/([^/]+)\/abort$/);
          if (req.method === "POST" && wrkAbortMatch) {
            const ok = this.swarm.abortWorker(wrkAbortMatch[1]);
            this.sendJson(res, 200, { ok });
            return;
          }

          // ===== Seminar Mode APIs (Roundtable + Blind Debate + Promote to Task Board) =====
          if (req.method === "POST" && pathname === "/api/seminars") {
            const body = await this.parseBody(req);
            const seminar = this.seminar.createSeminar(body);
            this.sendJson(res, 201, { seminar });
            return;
          }

          const semMatch = pathname.match(/^\/api\/seminars\/([^/]+)$/);
          if (req.method === "PATCH" && semMatch) {
            const body = await this.parseBody(req);
            const seminar = this.seminar.updateSeminar(semMatch[1], body);
            this.sendJson(res, 200, { seminar });
            return;
          }
          if (req.method === "DELETE" && semMatch) {
            this.seminar.deleteSeminar(semMatch[1]);
            this.sendJson(res, 200, { ok: true });
            return;
          }

          const semRoundMatch = pathname.match(/^\/api\/seminars\/([^/]+)\/round$/);
          if (req.method === "POST" && semRoundMatch) {
            const body = await this.parseBody(req);
            const seminar = await this.seminar.advanceRound(semRoundMatch[1], {
              moderatorNote: body.moderatorNote || "",
              wait: Boolean(body.wait),
            });
            this.sendJson(res, body.wait ? 200 : 202, { seminar });
            return;
          }

          const semSpeakMatch = pathname.match(/^\/api\/seminars\/([^/]+)\/speak$/);
          if (req.method === "POST" && semSpeakMatch) {
            const body = await this.parseBody(req);
            const result = await this.seminar.postUserMessage(semSpeakMatch[1], {
              text: body.text || "",
              mentionIds: body.mentionIds || [],
              triggerSpeak: body.triggerSpeak !== false,
              wait: Boolean(body.wait),
            });
            this.sendJson(res, body.wait || body.triggerSpeak === false ? 200 : 202, result);
            return;
          }

          const semPauseMatch = pathname.match(/^\/api\/seminars\/([^/]+)\/pause$/);
          if (req.method === "POST" && semPauseMatch) {
            this.seminar.pauseSeminar(semPauseMatch[1]);
            this.sendJson(res, 200, { ok: true });
            return;
          }

          const semConcludeMatch = pathname.match(/^\/api\/seminars\/([^/]+)\/conclude$/);
          if (req.method === "POST" && semConcludeMatch) {
            const body = await this.parseBody(req);
            const seminar = await this.seminar.concludeSeminar(semConcludeMatch[1], {
              engineId: body.engineId || "",
              model: body.model || "",
            });
            this.sendJson(res, 200, { seminar });
            return;
          }

          const semPromoteMatch = pathname.match(/^\/api\/seminars\/([^/]+)\/promote$/);
          if (req.method === "POST" && semPromoteMatch) {
            const sem = this.seminar.getSeminar(semPromoteMatch[1]);
            if (!sem) {
              this.sendJson(res, 404, { error: "Seminar not found" });
              return;
            }
            const body = await this.parseBody(req);
            const lead = ADAPTERS[body.lead] ? body.lead : (sem.participants[0]?.engine || "antigravity");
            const uniqueEngines = [];
            for (const p of sem.participants) {
              if (!uniqueEngines.some((r) => r.engine === p.engine)) {
                uniqueEngines.push({
                  engine: p.engine,
                  model: p.model || "",
                  effort: p.effort || "",
                  writeMode: false,
                  maxInstances: 2,
                  scaleMode: "lead_auto",
                });
              }
            }
            const roomId = makeId("room");
            const now = new Date().toISOString();
            const room = normalizeRoomRecord({
              id: roomId,
              title: `落地执行 · ${sem.title}`.slice(0, 48),
              lead,
              cwd: sem.cwd,
              leadModel: sem.participants.find((p) => p.engine === lead)?.model || "",
              leadEffort: "",
              writeMode: false,
              roster: uniqueEngines,
              nativeSessions: {},
              createdAt: now,
              updatedAt: now,
            });
            this.rooms[roomId] = room;
            saveRooms(this.rooms);
            this.broadcast("room_updated", room);

            const tasks =
              Array.isArray(sem.actionItems) && sem.actionItems.length > 0
                ? sem.actionItems
                : [
                    {
                      id: "T1",
                      title: `落实研讨会共识：${sem.topic || sem.title}`.slice(0, 80),
                      owner_engine: uniqueEngines[0]?.engine || lead,
                      owner_role: "主执行小组",
                      acceptance: sem.archiveFile ? `参考 communication/${sem.archiveFile}` : "按研讨纪要验收",
                      status: "pending",
                    },
                  ];
            const board = this.swarm.setBoard({
              roomId,
              cwd: sem.cwd,
              goal: `来自研讨会「${sem.title}」的共识行动项${sem.archiveFile ? ` (详见 communication/${sem.archiveFile})` : ""}`,
              tasks,
            });
            this.sendJson(res, 201, { room, board });
            return;
          }

          if (req.method === "GET" && pathname === "/api/communication") {
            const rawCwd = (urlObj.searchParams.get("cwd") || this.defaultCwd).trim();
            const resolvedCwd = path.resolve(rawCwd);
            const commDir = path.join(resolvedCwd, "communication");
            if (!fs.existsSync(commDir) || !fs.statSync(commDir).isDirectory()) {
              this.sendJson(res, 200, { cwd: resolvedCwd, commDir, exists: false, files: [] });
              return;
            }
            const names = fs
              .readdirSync(commDir)
              .filter((n) => n.toLowerCase().endsWith(".md"));
            const files = names
              .map((name) => {
                const fp = path.join(commDir, name);
                const st = fs.statSync(fp);
                return {
                  name,
                  size: st.size,
                  mtime: st.mtime.toISOString(),
                  isIndex: name.toUpperCase() === "INDEX.MD",
                };
              })
              .sort((a, b) => {
                if (a.isIndex !== b.isIndex) return a.isIndex ? -1 : 1;
                return b.mtime.localeCompare(a.mtime);
              });
            this.sendJson(res, 200, { cwd: resolvedCwd, commDir, exists: true, files });
            return;
          }

          if (req.method === "GET" && pathname === "/api/communication/file") {
            const rawCwd = (urlObj.searchParams.get("cwd") || this.defaultCwd).trim();
            const rawName = urlObj.searchParams.get("name") || "";
            const safeName = path.basename(rawName);
            if (!safeName || !safeName.toLowerCase().endsWith(".md")) {
              this.sendJson(res, 400, { error: "仅支持查看 .md 协作记录文件" });
              return;
            }
            const commDir = path.join(path.resolve(rawCwd), "communication");
            const fullPath = path.join(commDir, safeName);
            if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
              this.sendJson(res, 404, { error: "文件不存在" });
              return;
            }
            const st = fs.statSync(fullPath);
            const content = fs.readFileSync(fullPath, "utf8");
            this.sendJson(res, 200, {
              name: safeName,
              path: fullPath,
              size: st.size,
              mtime: st.mtime.toISOString(),
              content,
            });
            return;
          }

          if (req.method === "DELETE" && pathname === "/api/communication/file") {
            const rawCwd = (urlObj.searchParams.get("cwd") || this.defaultCwd).trim();
            const rawName = urlObj.searchParams.get("name") || "";
            const result = deleteCommunicationFile(rawCwd, rawName);
            this.sendJson(res, result.ok ? 200 : 400, result);
            return;
          }

          const evDelMatch = pathname.match(/^\/api\/events\/([^/]+)$/);
          if (req.method === "DELETE" && evDelMatch) {
            const eid = decodeURIComponent(evDelMatch[1]);
            const removed = deleteBridgeEvent(eid);
            if (removed) {
              this.seenEventIds.delete(eid);
              try { this.lastFileSize = fs.existsSync(EVENTS_FILE) ? fs.statSync(EVENTS_FILE).size : 0; } catch { /* ignore */ }
              this.broadcast("event_deleted", { id: eid });
            }
            this.sendJson(res, removed ? 200 : 404, { ok: removed, id: eid });
            return;
          }

          const roomClearMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/clear$/);
          if (req.method === "POST" && roomClearMatch) {
            const rid = decodeURIComponent(roomClearMatch[1]);
            const room = this.rooms[rid] || null;
            const body = await this.parseBody(req);
            const clearSwarmFlag = Boolean(body.clearSwarm || body.clearWorkers);
            const resetSessionsFlag = Boolean(body.resetNativeSessions || body.resetSessions);
            const removedEvents = clearSessionEvents(rid);
            try { this.lastFileSize = fs.existsSync(EVENTS_FILE) ? fs.statSync(EVENTS_FILE).size : 0; } catch { /* ignore */ }
            let removedWorkers = 0;
            if (clearSwarmFlag) {
              removedWorkers = this.swarm.clearRoomSwarm(rid);
            }
            if (room && resetSessionsFlag) {
              room.nativeSessions = {};
              room.workerSlots = {};
              room.agyConversationId = "";
              room.codexThreadId = "";
              room.updatedAt = new Date().toISOString();
              saveRooms(this.rooms);
              this.broadcast("room_updated", room);
            }
            this.broadcast("room_cleared", { roomId: rid, removedEvents, removedWorkers, clearSwarm: clearSwarmFlag, room });
            this.sendJson(res, 200, { ok: true, roomId: rid, removedEvents, removedWorkers, clearSwarm: clearSwarmFlag, room });
            return;
          }

          if (req.method === "POST" && pathname === "/api/wake") {
            const status = await this.wakeBothEngines();
            this.sendJson(res, 200, { engineStatus: status });
            return;
          }

          if (req.method === "GET" && pathname === "/api/stream") {
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
            });
            res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
            this.sseClients.add(res);
            const ping = setInterval(() => {
              try {
                res.write(": ping\n\n");
              } catch {
                clearInterval(ping);
                this.sseClients.delete(res);
              }
            }, 15_000);
            req.on("close", () => {
              clearInterval(ping);
              this.sseClients.delete(res);
            });
            return;
          }

          if (req.method === "POST" && pathname === "/api/event") {
            const ev = await this.parseBody(req);
            this.pushEventIfNew(ev);
            this.sendJson(res, 200, { ok: true });
            return;
          }

          if (req.method === "POST" && pathname === "/api/trace") {
            const body = await this.parseBody(req);
            const rid = body.roomId;
            const entry = body.entry;
            if (rid && entry) {
              const runState = this.activeRuns.get(rid);
              if (runState) {
                runState.traces.push(entry);
                if (runState.traces.length > 50) runState.traces = runState.traces.slice(-50);
                runState.statusText = entry.detail ? `${entry.label} · ${entry.detail.slice(0, 60)}` : entry.label;
              }
              this.broadcast("lead_trace", { roomId: rid, lead: body.lead || "codex", entry });
            }
            this.sendJson(res, 200, { ok: true });
            return;
          }

          if (req.method === "POST" && pathname === "/api/rooms") {
            const body = await this.parseBody(req);
            const lead = ADAPTERS[body.lead] ? body.lead : (listAdapters()[0]?.id || "antigravity");
            const cwd = (body.cwd || this.defaultCwd).trim();
            if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
              this.sendJson(res, 400, { error: `工作目录不存在: ${cwd}` });
              return;
            }
            const roster = Array.isArray(body.roster) ? normalizeRoster(body.roster) : [];
            const id = makeId("room");
            const now = new Date().toISOString();
            const leadAdapter = getAdapter(lead);
            const defaultTitle =
              roster.length === 0
                ? `${leadAdapter.displayName} 单引擎会话`
                : `${leadAdapter.displayName} 主控 · ${roster.map((r) => `${getAdapter(r.engine)?.displayName || r.engine}×${r.maxInstances}`).join(" + ")}`;
            const room = normalizeRoomRecord({
              id,
              title: (body.title || defaultTitle).trim(),
              lead,
              cwd,
              leadModel: body.leadModel || "",
              leadEffort: body.leadEffort || body.workerEffort || "",
              leadPrompt: body.leadPrompt || "",
              roleTemplateId: body.roleTemplateId || "",
              worktreeIsolation: body.worktreeIsolation !== false,
              verifyCommand: body.verifyCommand || "",
              writeMode: Boolean(body.writeMode),
              roster,
              nativeSessions: {},
              createdAt: now,
              updatedAt: now,
            });
            this.rooms[id] = room;
            saveRooms(this.rooms);
            this.broadcast("room_updated", room);
            this.sendJson(res, 201, { room });
            return;
          }

          const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
          if (req.method === "PATCH" && roomMatch) {
            const room = this.rooms[roomMatch[1]];
            if (!room) {
              this.sendJson(res, 404, { error: "Room not found" });
              return;
            }
            const body = await this.parseBody(req);
            if (typeof body.cwd === "string" && body.cwd.trim()) {
              if (!fs.existsSync(body.cwd.trim())) {
                this.sendJson(res, 400, { error: `工作目录不存在: ${body.cwd}` });
                return;
              }
              room.cwd = body.cwd.trim();
            }
            if (typeof body.title === "string" && body.title.trim()) room.title = body.title.trim();
            if (typeof body.leadModel === "string") room.leadModel = body.leadModel;
            if (typeof body.leadEffort === "string") room.leadEffort = body.leadEffort;
            if (typeof body.leadPrompt === "string") room.leadPrompt = body.leadPrompt.trim();
            if (typeof body.roleTemplateId === "string") room.roleTemplateId = body.roleTemplateId.trim();
            if (typeof body.worktreeIsolation === "boolean") room.worktreeIsolation = body.worktreeIsolation;
            if (typeof body.verifyCommand === "string") room.verifyCommand = body.verifyCommand.trim();
            if (typeof body.writeMode === "boolean") room.writeMode = body.writeMode;
            if (Array.isArray(body.roster)) {
              room.roster = normalizeRoster(body.roster);
              room.worker = room.roster[0]?.engine || "";
            }
            room.updatedAt = new Date().toISOString();
            saveRooms(this.rooms);
            this.broadcast("room_updated", room);
            this.sendJson(res, 200, { room });
            return;
          }

          if (req.method === "DELETE" && roomMatch) {
            const id = roomMatch[1];
            const run = this.activeRuns.get(id);
            if (run?.child) killProcessTree(run.child);
            this.swarm.abortRoomWorkers(id);
            setActiveRoomContext({ clearRoomId: id });
            delete this.rooms[id];
            saveRooms(this.rooms);
            this.broadcast("room_deleted", { id });
            this.sendJson(res, 200, { ok: true });
            return;
          }

          const msgMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/message$/);
          if (req.method === "POST" && msgMatch) {
            const room = this.rooms[msgMatch[1]];
            if (!room) {
              this.sendJson(res, 404, { error: "Room not found" });
              return;
            }
            if (this.activeRuns.has(room.id)) {
              this.sendJson(res, 409, { error: "当前协作室正在执行中，请等待完成或先点击中止。" });
              return;
            }
            const body = await this.parseBody(req);
            const message = typeof body.message === "string" ? body.message.trim() : "";
            if (!message) {
              this.sendJson(res, 400, { error: "消息不能为空" });
              return;
            }
            room.updatedAt = new Date().toISOString();
            saveRooms(this.rooms);
            await this.runLeadTurn(room, message, Boolean(body.requireWorker));
            this.sendJson(res, 202, { ok: true, roomId: room.id });
            return;
          }

          const abortMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/abort$/);
          if (req.method === "POST" && abortMatch) {
            const rid = abortMatch[1];
            const run = this.activeRuns.get(rid);
            if (run?.child) killProcessTree(run.child);
            this.swarm.abortRoomWorkers(rid);
            this.sendJson(res, 200, { ok: true });
            return;
          }

          if (req.method === "POST" && pathname === "/api/clear") {
            ensureDataDir();
    ensureRolesDir();
            fs.writeFileSync(EVENTS_FILE, "", "utf8");
            this.seenEventIds.clear();
            this.lastFileSize = 0;
            this.broadcast("cleared", { ts: new Date().toISOString() });
            this.sendJson(res, 200, { ok: true });
            return;
          }

          this.sendJson(res, 404, { error: "Not found" });
        } catch (err) {
          this.sendJson(res, err?.statusCode || 500, { error: err?.message || "Internal server error" });
        }
      });

      this.server.requestTimeout = 0;
      this.server.timeout = 0;
      this.server.on("error", (err) => {
        if (err.code === "EADDRINUSE") {
          // Another hub is already listening on UI_PORT; still allow window to load UI_URL
          resolve({ url: UI_URL, reusedExisting: true });
          return;
        }
        reject(err);
      });

      this.server.listen(UI_PORT, UI_HOST, () => {
        this.pollTimer = setInterval(() => this.pollEventsFile(), 600);
        resolve({ url: UI_URL, reusedExisting: false });
      });
    });
  }

  stop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const run of this.activeRuns.values()) {
      killProcessTree(run.child);
    }
    this.activeRuns.clear();
    if (this.swarm) this.swarm.abortAll();
    if (this.seminar) this.seminar.abortAll();
    setActiveRoomContext(null);
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
  }
}
