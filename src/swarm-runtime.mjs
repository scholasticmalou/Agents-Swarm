import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  HARD_MAX_INSTANCES_PER_ENGINE,
  formatAgyStreamEvent,
  formatCodexJsonEvent,
  getAdapter,
  getEngineOverride,
} from "./adapters/index.mjs";
import {
  createWorkerWorktree,
  getWorktreeDiff,
  mergeWorktreeToMain,
  removeWorkerWorktree,
  runVerificationGate,
} from "./worktree.mjs";

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
}

export function killProcessTree(child) {
  if (!child) return;
  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

export { formatAgyStreamEvent, formatCodexJsonEvent };

function writeBoardArtifacts(cwd, board) {
  if (!cwd || !fs.existsSync(cwd)) return;
  try {
    const commDir = path.join(path.resolve(cwd), "communication");
    fs.mkdirSync(commDir, { recursive: true });
    fs.writeFileSync(path.join(commDir, "tasks.json"), JSON.stringify(board, null, 2), "utf8");

    const statusLabels = {
      pending: "PENDING",
      running: "RUNNING",
      review: "REVIEW",
      done: "DONE",
      blocked: "BLOCKED",
      error: "ERROR",
    };

    const lines = [
      `# Agents Swarm Task Board`,
      "",
      `- **Goal**: ${board.goal || "(未指定)"}`,
      `- **Room**: \`${board.roomId}\``,
      `- **Updated**: ${board.updatedAt}`,
      "",
      "| ID | 任务 | 负责引擎 / 角色 | 依赖 | 状态 | 验收标准 / 进展摘要 |",
      "| :--- | :--- | :--- | :--- | :--- | :--- |",
    ];
    for (const t of board.tasks || []) {
      const deps = Array.isArray(t.dependsOn) && t.dependsOn.length ? t.dependsOn.join(", ") : "-";
      const owner = `${t.ownerEngine || "codex"}${t.ownerRole ? ` (${t.ownerRole})` : ""}`;
      const note = [t.acceptance, t.summary].filter(Boolean).join(" / ").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 100);
      lines.push(
        `| ${t.id} | ${String(t.title || "").replace(/\|/g, "\\|")} | ${owner} | ${deps} | **${statusLabels[t.status] || t.status}** | ${note || "-"} |`
      );
    }
    lines.push("");
    fs.writeFileSync(path.join(commDir, "BOARD.md"), lines.join("\n"), "utf8");
  } catch {
    // non-fatal
  }
}

export class SwarmRuntime {
  constructor({ dataDir, broadcast, emitEvent, getRoomCwd, getRoom, onRoomMutated }) {
    this.dataDir = dataDir;
    this.broadcast = broadcast;
    this.emitEvent = emitEvent;
    this.getRoomCwd = getRoomCwd;
    this.getRoom = getRoom || (() => null);
    this.onRoomMutated = onRoomMutated || (() => {});
    this.stateFile = path.join(dataDir, "swarm-state.json");

    this.boards = {}; // roomId -> { roomId, cwd, goal, updatedAt, tasks: [] }
    this.workers = {}; // workerId -> worker record (serializable)
    this.workerProcs = new Map(); // workerId -> ChildProcess
    this.workerWaiters = new Map(); // workerId -> Array<resolve>
    this.maxConcurrency = Math.max(1, Number.parseInt(process.env.SWARM_MAX_CONCURRENCY || "6", 10) || 6);
    this.pendingQueue = []; // Array<{ workerId, launch: () => void }>

    this.loadState();
  }

  loadState() {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (raw?.boards && typeof raw.boards === "object") this.boards = raw.boards;
      if (raw?.workers && typeof raw.workers === "object") {
        for (const [id, w] of Object.entries(raw.workers)) {
          this.workers[id] = {
            ...w,
            status: w.status === "running" || w.status === "queued" ? "aborted" : w.status,
          };
        }
      }
    } catch {
      // ignore
    }
  }

  saveState() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const workerEntries = Object.values(this.workers)
        .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
        .slice(0, 80);
      const compactWorkers = {};
      for (const w of workerEntries) compactWorkers[w.id] = w;
      fs.writeFileSync(
        this.stateFile,
        JSON.stringify({ boards: this.boards, workers: compactWorkers }, null, 2),
        "utf8"
      );
    } catch {
      // ignore
    }
  }

  getSnapshot() {
    return {
      boards: this.boards,
      workers: Object.values(this.workers).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)),
    };
  }

  getActiveCountsByEngine(roomId) {
    const counts = {};
    for (const w of Object.values(this.workers)) {
      if (w.roomId === roomId && (w.status === "running" || w.status === "queued")) {
        counts[w.engine] = (counts[w.engine] || 0) + 1;
      }
    }
    return counts;
  }

  getBoard(roomId) {
    const key = roomId || "global";
    return (
      this.boards[key] || {
        roomId: key,
        cwd: this.getRoomCwd(key) || "",
        goal: "",
        updatedAt: new Date().toISOString(),
        tasks: [],
      }
    );
  }

  setBoard({ roomId, cwd, goal, tasks }) {
    const key = roomId || "global";
    const resolvedCwd = cwd || this.boards[key]?.cwd || this.getRoomCwd(key) || "";
    const prev = this.boards[key] || { tasks: [] };
    const prevById = new Map((prev.tasks || []).map((t) => [t.id, t]));

    const normalized = Array.isArray(tasks)
      ? tasks.map((t, idx) => {
          const id = String(t.id || `T${idx + 1}`).trim();
          const old = prevById.get(id) || {};
          return {
            id,
            title: String(t.title || old.title || `Subtask ${id}`).trim(),
            ownerEngine: t.owner_engine || t.ownerEngine || old.ownerEngine || "codex",
            ownerRole: String(t.owner_role || t.ownerRole || old.ownerRole || "").trim(),
            status: t.status || old.status || "pending",
            dependsOn: Array.isArray(t.depends_on || t.dependsOn) ? (t.depends_on || t.dependsOn) : (old.dependsOn || []),
            acceptance: String(t.acceptance || old.acceptance || "").trim(),
            verifyCommand: String(t.verify_command || t.verifyCommand || old.verifyCommand || "").trim(),
            workerId: t.worker_id || t.workerId || old.workerId || "",
            summary: String(t.summary !== undefined ? t.summary : old.summary || "").trim(),
            updatedAt: new Date().toISOString(),
          };
        })
      : prev.tasks || [];

    const board = {
      roomId: key,
      cwd: resolvedCwd,
      goal: goal !== undefined ? String(goal) : prev.goal || "",
      updatedAt: new Date().toISOString(),
      tasks: normalized,
    };

    this.boards[key] = board;
    this.saveState();
    setImmediate(() => writeBoardArtifacts(resolvedCwd, board));
    this.broadcast("swarm_board_updated", board);
    return board;
  }

  updateTaskStatus(roomId, taskId, patch) {
    if (!taskId) return;
    const key = roomId || "global";
    const board = this.boards[key];
    if (!board || !Array.isArray(board.tasks)) return;
    const target = board.tasks.find((t) => t.id === taskId);
    if (!target) return;
    Object.assign(target, patch, { updatedAt: new Date().toISOString() });
    board.updatedAt = new Date().toISOString();
    this.saveState();
    setImmediate(() => writeBoardArtifacts(board.cwd, board));
    this.broadcast("swarm_board_updated", board);
  }

  pushTrace(workerId, entry) {
    const w = this.workers[workerId];
    if (!w || !entry) return;
    const nowIso = new Date().toISOString();
    if (!Array.isArray(w.traces)) w.traces = [];

    // Deduplicate / merge in-place by itemId (e.g. command started -> completed on 1 single row!)
    let replaceItemId = "";
    if (entry.itemId) {
      const existIdx = w.traces.findIndex((t) => t.itemId && t.itemId === entry.itemId);
      if (existIdx >= 0) {
        const prev = w.traces[existIdx];
        const elapsedMs = prev.ts ? Math.max(0, Date.now() - Date.parse(prev.ts)) : undefined;
        const merged = {
          ...prev,
          ...entry,
          ts: prev.ts,
          finishedTs: nowIso,
          durationMs: elapsedMs,
          fullDetail: entry.fullDetail || prev.fullDetail || "",
        };
        w.traces[existIdx] = merged;
        replaceItemId = entry.itemId;
        this.broadcast("swarm_worker_trace", { workerId, roomId: w.roomId, entry: merged, replaceItemId });
        return;
      }
    }

    const item = { ts: nowIso, ...entry };
    w.traces.push(item);
    if (w.traces.length > 80) w.traces = w.traces.slice(w.traces.length - 80);
    this.broadcast("swarm_worker_trace", { workerId, roomId: w.roomId, entry: item, replaceItemId });
  }

  resolveWaiters(workerId) {
    const list = this.workerWaiters.get(workerId);
    if (!list) return;
    this.workerWaiters.delete(workerId);
    const w = this.workers[workerId];
    for (const fn of list) fn(w);
  }

  waitForWorkers(workerIds, timeoutMs = 900_000) {
    const ids = Array.isArray(workerIds) ? workerIds : [];
    const promises = ids.map(
      (id) =>
        new Promise((resolve) => {
          const w = this.workers[id];
          if (!w || (w.status !== "running" && w.status !== "queued")) {
            resolve(w || { id, status: "not_found" });
            return;
          }
          if (!this.workerWaiters.has(id)) this.workerWaiters.set(id, []);
          const arr = this.workerWaiters.get(id);
          const timer = setTimeout(() => {
            resolve(this.workers[id]);
          }, timeoutMs);
          arr.push((doneWorker) => {
            clearTimeout(timer);
            resolve(doneWorker);
          });
        })
    );
    return Promise.all(promises);
  }

  drainQueue() {
    while (this.workerProcs.size < this.maxConcurrency && this.pendingQueue.length > 0) {
      const next = this.pendingQueue.shift();
      const w = this.workers[next.workerId];
      if (!w || w.status !== "queued") continue;
      next.launch();
    }
  }

  abortWorker(workerId) {
    const qIdx = this.pendingQueue.findIndex((item) => item.workerId === workerId);
    if (qIdx !== -1) {
      this.pendingQueue.splice(qIdx, 1);
      const w = this.workers[workerId];
      if (w) {
        w.status = "aborted";
        w.finishedAt = Date.now();
        w.lastResponse = "Worker 在排队中被中止。";
        this.saveState();
        this.broadcast("swarm_worker_updated", w);
        if (w.taskId) this.updateTaskStatus(w.roomId, w.taskId, { status: "error", summary: w.lastResponse });
        this.resolveWaiters(workerId);
      }
      return true;
    }
    const proc = this.workerProcs.get(workerId);
    if (proc) {
      killProcessTree(proc);
      return true;
    }
    return false;
  }

  abortRoomWorkers(roomId) {
    if (!roomId) return 0;
    let count = 0;
    for (const w of Object.values(this.workers)) {
      if (w.roomId === roomId && (w.status === "running" || w.status === "queued")) {
        if (this.abortWorker(w.id)) count += 1;
      }
    }
    return count;
  }

  abortAll() {
    for (const item of [...this.pendingQueue]) {
      this.abortWorker(item.workerId);
    }
    this.pendingQueue = [];
    for (const proc of this.workerProcs.values()) {
      killProcessTree(proc);
    }
    this.workerProcs.clear();
  }

  /**
   * Strictly validate a batch of worker spawn requests against the room's user-configured roster,
   * per-engine instance cap (<= 3), and per-engine write permission ceiling.
   */
  validateAndNormalizeBatch(roomId, specs, { isResume = false } = {}) {
    const list = Array.isArray(specs) ? specs : [];
    if (list.length === 0) {
      throw new Error("至少需要指定 1 个 Worker。");
    }

    const room = this.getRoom(roomId);
    const activeByEngine = this.getActiveCountsByEngine(roomId);
    const batchCount = {};

    if (room) {
      const roster = Array.isArray(room.roster) ? room.roster : [];
      if (roster.length === 0) {
        const err = new Error(
          "严格阵容拦截：当前协作室为「单引擎模式」（协作阵容为空），禁止派单给其他 Worker。如需协作，请先在协作阵容中添加引擎。"
        );
        err.statusCode = 403;
        throw err;
      }
      const rosterMap = new Map(roster.map((r) => [r.engine, r]));
      const allowedNames = roster.map((r) => `${r.engine}(上限${r.maxInstances})`).join(", ");

      return list.map((spec) => {
        const eng = spec.engine;
        const adapter = getAdapter(eng);
        if (!adapter) {
          const err = new Error(`不支持的引擎: "${eng}"。当前房间授权阵容: ${allowedNames}`);
          err.statusCode = 400;
          throw err;
        }
        const entry = rosterMap.get(eng);
        if (!entry) {
          const err = new Error(
            `严格阵容拦截：引擎 "${eng}" 不在当前协作室的用户授权阵容中。允许派单的引擎: ${allowedNames}`
          );
          err.statusCode = 403;
          throw err;
        }

        const cap = Math.min(HARD_MAX_INSTANCES_PER_ENGINE, Math.max(1, Number(entry.maxInstances) || 1));
        batchCount[eng] = (batchCount[eng] || 0) + 1;
        const projected = (activeByEngine[eng] || 0) + batchCount[eng];
        if (!isResume && projected > cap) {
          const err = new Error(
            `部门并发超限：引擎 "${eng}" 当前活跃 ${activeByEngine[eng] || 0} 个 + 本次请求 ${batchCount[eng]} 个，超过上限 ${cap}（硬顶 ${HARD_MAX_INSTANCES_PER_ENGINE}）。请等待已有实例完成或调整人数上限。`
          );
          err.statusCode = 429;
          throw err;
        }

        // Strict write ceiling: Lead can NEVER escalate a read-only department to writable
        const reqWrite =
          spec.writeMode === true ||
          spec.sandbox === "workspace-write" ||
          spec.sandbox === "danger-full-access" ||
          spec.mode === "accept-edits" ||
          spec.mode === "auto";
        const effectiveWrite = entry.writeMode ? (spec.writeMode !== undefined ? reqWrite : true) : false;

        return {
          ...spec,
          engine: eng,
          role: spec.role || entry.roleName || "",
          systemPrompt: spec.systemPrompt || entry.systemPrompt || "",
          model: spec.model || entry.model || "",
          effort: spec.effort || entry.effort || "",
          writeMode: effectiveWrite,
        };
      });
    }

    // Fallback for non-room / global invocations: still enforce adapter existence & hard cap <= 3 per engine
    return list.map((spec) => {
      const eng = spec.engine || "codex";
      if (!getAdapter(eng)) {
        const err = new Error(`不支持的引擎: "${eng}"`);
        err.statusCode = 400;
        throw err;
      }
      batchCount[eng] = (batchCount[eng] || 0) + 1;
      const projected = (activeByEngine[eng] || 0) + batchCount[eng];
      if (!isResume && projected > HARD_MAX_INSTANCES_PER_ENGINE) {
        const err = new Error(`引擎 "${eng}" 超过单次最大并发上限 (${HARD_MAX_INSTANCES_PER_ENGINE})。`);
        err.statusCode = 429;
        throw err;
      }
      return { ...spec, engine: eng };
    });
  }

  allocateDepartmentSlot(roomId, engine, { freshSession = false } = {}) {
    const room = this.getRoom(roomId);
    if (!room) return { slotIndex: 0, reuseSessionId: "" };
    if (!room.workerSlots || typeof room.workerSlots !== "object") room.workerSlots = {};
    if (!Array.isArray(room.workerSlots[engine])) room.workerSlots[engine] = [];

    const dept = (room.roster || []).find((r) => r.engine === engine);
    const cap = Math.min(HARD_MAX_INSTANCES_PER_ENGINE, Math.max(1, Number(dept?.maxInstances) || 1));

    // Find slot indices currently occupied by active/running/queued workers in this room
    const busySlots = new Set();
    for (const w of Object.values(this.workers)) {
      if (w.roomId === roomId && w.engine === engine && (w.status === "running" || w.status === "queued") && w.slotIndex) {
        busySlots.add(w.slotIndex);
      }
    }

    const slots = room.workerSlots[engine];
    // 1. Prefer an idle existing slot that already holds a nativeSessionId (unless freshSession is requested)
    if (!freshSession) {
      const idleWithSession = slots.find((s) => s.slotIndex <= cap && !busySlots.has(s.slotIndex) && s.nativeSessionId);
      if (idleWithSession) {
        return { slotIndex: idleWithSession.slotIndex, reuseSessionId: idleWithSession.nativeSessionId };
      }
    }

    // 2. Pick the lowest free slotIndex in 1..cap
    for (let idx = 1; idx <= cap; idx += 1) {
      if (!busySlots.has(idx)) {
        let entry = slots.find((s) => s.slotIndex === idx);
        if (!entry) {
          entry = { slotIndex: idx, nativeSessionId: "", lastRole: "", updatedAt: new Date().toISOString() };
          slots.push(entry);
        } else if (freshSession) {
          entry.nativeSessionId = "";
        }
        return { slotIndex: idx, reuseSessionId: freshSession ? "" : (entry.nativeSessionId || "") };
      }
    }
    return { slotIndex: 1, reuseSessionId: "" };
  }

  recordSlotSession(roomId, engine, slotIndex, sessionId, role) {
    if (!roomId || !engine || !slotIndex || !sessionId) return;
    const room = this.getRoom(roomId);
    if (!room) return;
    if (!room.workerSlots || typeof room.workerSlots !== "object") room.workerSlots = {};
    if (!Array.isArray(room.workerSlots[engine])) room.workerSlots[engine] = [];
    let entry = room.workerSlots[engine].find((s) => s.slotIndex === slotIndex);
    if (!entry) {
      entry = { slotIndex, nativeSessionId: sessionId, lastRole: role || "", updatedAt: new Date().toISOString() };
      room.workerSlots[engine].push(entry);
    } else {
      if (entry.nativeSessionId === sessionId && entry.lastRole === (role || "")) return;
      entry.nativeSessionId = sessionId;
      if (role) entry.lastRole = role;
      entry.updatedAt = new Date().toISOString();
    }
    this.onRoomMutated(room);
  }

  spawnSingleWorker(spec, { roomId, leadEngine }) {
    const adapter = getAdapter(spec.engine);
    if (!adapter) throw new Error(`Unknown engine adapter: ${spec.engine}`);

    const engine = adapter.id;
    const room = this.getRoom(roomId);
    const requestedCwd = path.resolve(spec.cwd || this.getRoomCwd(roomId) || process.cwd());
    const id = spec.existingWorkerId || makeId("wrk");
    const existing = spec.existingWorkerId ? this.workers[spec.existingWorkerId] : null;
    const isDirectReply = Boolean(existing?.nativeSessionId);
    const startedAt = Date.now();
    const callId = makeId("swcall");
    const writeMode = Boolean(spec.writeMode);
    const taskId = spec.taskId || spec.task_id || existing?.taskId || "";

    // Persistent collaborator slot allocation (reuse idle department slot's native conversation by default!)
    let slotIndex = existing?.slotIndex || 0;
    let effectiveSessionId = isDirectReply ? existing.nativeSessionId : "";
    let reusedSlotSession = false;
    if (!isDirectReply && room) {
      const alloc = this.allocateDepartmentSlot(roomId, engine, {
        freshSession: Boolean(spec.fresh_session || spec.freshSession),
      });
      slotIndex = alloc.slotIndex;
      if (alloc.reuseSessionId) {
        effectiveSessionId = alloc.reuseSessionId;
        reusedSlotSession = true;
      }
    }
    const isResume = Boolean(effectiveSessionId);

    // Resolve Verification Gate command (worker spec -> linked Task Board task -> room default)
    const linkedTask = taskId ? (this.boards[roomId || "global"]?.tasks || []).find((t) => t.id === taskId) : null;
    const verifyCommand = String(
      spec.verifyCommand || spec.verify_command || existing?.verifyCommand || linkedTask?.verifyCommand || room?.verifyCommand || ""
    ).trim();

    // Create isolated Git Worktree for fresh writable workers when project is a Git repo
    let worktree = existing?.worktree || null;
    let cwd = existing?.worktree?.enabled && existing.worktree.status === "active" && fs.existsSync(existing.worktree.effectiveCwd)
      ? existing.worktree.effectiveCwd
      : requestedCwd;
    if (!isDirectReply && writeMode && spec.worktree !== false && room?.worktreeIsolation !== false) {
      const wt = createWorkerWorktree({ cwd: requestedCwd, workerId: id, taskId });
      if (wt.enabled) {
        worktree = {
          ...wt,
          diffSummary: null,
          gate: null,
        };
        cwd = wt.effectiveCwd;
      } else {
        worktree = { enabled: false, reason: wt.reason || "" };
      }
    }

    const worker = {
      id,
      roomId: roomId || "global",
      taskId,
      role: spec.role || existing?.role || `${adapter.displayName} Worker`,
      engine,
      slotIndex,
      reusedSession: reusedSlotSession,
      model: spec.model || existing?.model || "",
      effort: spec.effort || existing?.effort || "",
      writeMode,
      cwd,
      repoCwd: existing?.repoCwd || requestedCwd,
      verifyCommand,
      worktree,
      leadEngine: leadEngine || existing?.leadEngine || "antigravity",
      nativeSessionId: effectiveSessionId,
      status: "running",
      turns: (existing?.turns || 0) + 1,
      startedAt,
      finishedAt: null,
      durationMs: null,
      usage: existing?.usage || null,
      lastPrompt: spec.prompt || "",
      lastResponse: existing?.lastResponse || "",
      traces: existing?.traces ? [...existing.traces.slice(-20)] : [],
    };

    this.workers[id] = worker;
    this.saveState();
    this.broadcast("swarm_worker_updated", worker);

    if (worker.taskId) {
      this.updateTaskStatus(worker.roomId, worker.taskId, {
        status: "running",
        workerId: worker.id,
        ownerEngine: worker.engine,
        ownerRole: worker.role,
      });
    }

    this.emitEvent({
      sessionId: worker.roomId,
      source: "hub_room",
      lead: worker.leadEngine,
      worker: worker.engine,
      kind: "lead_to_worker",
      status: "running",
      callId,
      text: `[Worker: ${worker.role}${worker.taskId ? ` · ${worker.taskId}` : ""}]\n\n${worker.lastPrompt}`,
      meta: {
        tool: isResume ? "swarm_reply_worker" : "swarm_spawn_workers",
        workerId: worker.id,
        taskId: worker.taskId || undefined,
        role: worker.role,
        model: worker.model || `default (${engine})`,
        sandbox: engine === "codex" ? (writeMode ? "workspace-write" : "read-only") : undefined,
        mode: engine === "antigravity" ? (writeMode ? "accept-edits" : "plan") : undefined,
        cwd: worker.repoCwd || worker.cwd,
        worktreePath: worker.worktree?.enabled ? worker.worktree.worktreePath : undefined,
      },
    });

    const wtNote = worker.worktree?.enabled
      ? ` You are working in an ISOLATED Git worktree (branch "${worker.worktree.branch}") at "${worker.cwd}"; edit and test freely without affecting the main workspace or other workers.`
      : "";
    const roleBlock = spec.systemPrompt ? `[Role Persona & Instructions]\n${spec.systemPrompt}\n\n` : "";
    const guardPrefix = reusedSlotSession
      ? `[New Task on Persistent Slot #${slotIndex}] Role: "${worker.role}"${worker.taskId ? ` · Task ${worker.taskId}` : ""} in "${worker.cwd}".${wtNote}\n\n`
      : `[Swarm Worker Context] You are "${worker.role}" (${adapter.engineName} department${slotIndex ? ` #${slotIndex}` : ""})` +
        (worker.taskId ? ` assigned to task ${worker.taskId}` : "") +
        `. Execute your assignment directly in "${worker.cwd}" and report concrete findings, diffs, and checks clearly.${wtNote} Do not invoke swarm or bridge MCP tools recursively.\n\n`;
    const effectivePrompt = isDirectReply
      ? worker.lastPrompt
      : reusedSlotSession
        ? `${guardPrefix}${roleBlock}${worker.lastPrompt}`
        : `${guardPrefix}${roleBlock}${worker.lastPrompt}`;
    const timeoutSec = Math.max(30, Math.min(3600, Number(spec.timeoutSeconds || spec.timeout_seconds) || 900));

    const startProcess = () => {
      if (worker.status === "aborted") return;
      worker.status = "running";
      worker.startedAt = Date.now();
      this.broadcast("swarm_worker_updated", worker);

      const spawnCfg = adapter.buildWorkerSpawn({
        prompt: effectivePrompt,
        cwd: worker.cwd,
        sessionId: isResume ? worker.nativeSessionId : "",
        model: worker.model,
        effort: worker.effort,
        writeMode,
        roomId: worker.roomId,
        timeoutSec,
        customPath: getEngineOverride(engine).binaryPath || "",
      });

      const child = spawn(spawnCfg.command, spawnCfg.args, {
        cwd: spawnCfg.cwd,
        env: spawnCfg.env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
      this.workerProcs.set(id, child);
      this.pushTrace(id, {
        phase: "start",
        state: "running",
        label: `启动 ${adapter.engineName} Worker (${worker.role})`,
        detail: worker.model || "default",
      });

      const timer = setTimeout(() => killProcessTree(child), (timeoutSec + 20) * 1000);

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
          if (parsed.sessionId) {
            worker.nativeSessionId = parsed.sessionId;
            if (worker.slotIndex) {
              this.recordSlotSession(worker.roomId, engine, worker.slotIndex, parsed.sessionId, worker.role);
            }
          }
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
              postCompleteTimer = setTimeout(() => killProcessTree(child), 200);
            }
          }
          if (parsed.trace) this.pushTrace(id, parsed.trace);
        }
      });

      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });

      child.on("close", async (code, signal) => {
        clearTimeout(timer);
        if (postCompleteTimer) clearTimeout(postCompleteTimer);
        this.workerProcs.delete(id);

        const durationMs =
          resultObj?.duration_seconds != null ? Math.round(resultObj.duration_seconds * 1000) : Date.now() - worker.startedAt;
        const hasOutput = Boolean(lastText || resultObj || streamError);
        const isAborted = !turnCompleted && (Boolean(signal) || (process.platform === "win32" && code === 1 && !hasOutput));
        const isErr = Boolean(streamError && !lastText) || (!isAborted && !turnCompleted && code !== 0 && !hasOutput);

        let respText = "";
        if (isErr && streamError) {
          respText = `${adapter.engineName} Worker 失败:\n${streamError}`;
        } else if (resultObj) {
          respText =
            typeof resultObj.response === "string" && resultObj.response.trim()
              ? resultObj.response.trim()
              : resultObj.denied_actions?.length
                ? `(只读模式下部分命令未授权，已跳过: ${resultObj.denied_actions.map((a) => a.display_name).join(", ")})`
                : stderr.trim() || "(empty response)";
        } else {
          respText = (lastText || stderr.trim() || "(empty response)").trim();
        }

        const finalStatus = isAborted ? "aborted" : isErr ? "error" : "done";
        worker.durationMs = durationMs;
        worker.usage = usage;
        worker.lastResponse = isAborted
          ? "Worker 已被中止。"
          : isErr && !streamError
            ? `${adapter.engineName} Worker 失败 (exit ${code}):\n${stderr.trim()}`
            : respText;

        // Post-turn Worktree Diff snapshot + automatic Verification Gate (keep status="running" until gate completes!)
        let gateFailed = false;
        if (worker.worktree?.enabled && worker.worktree.status === "active" && !isAborted) {
          try {
            const diff = getWorktreeDiff(worker.worktree);
            worker.worktree.diffSummary = {
              hasChanges: diff.hasChanges,
              fileCount: diff.fileCount || 0,
              additions: diff.additions || 0,
              deletions: diff.deletions || 0,
              files: diff.files.slice(0, 30),
            };
          } catch {
            // non-fatal
          }
          if (finalStatus === "done" && worker.verifyCommand) {
            this.pushTrace(id, { phase: "gate", state: "running", label: "运行验收门禁", detail: worker.verifyCommand });
            try {
              const gateRes = await runVerificationGate({ cwd: worker.cwd, command: worker.verifyCommand });
              worker.worktree.gate = gateRes;
              gateFailed = !gateRes.ok;
              this.pushTrace(id, {
                phase: "gate",
                state: gateRes.ok ? "done" : "error",
                label: gateRes.ok ? `验收门禁通过 (${(gateRes.durationMs / 1000).toFixed(1)}s)` : `验收门禁失败 (exit ${gateRes.exitCode})`,
                detail: (gateRes.stderr || gateRes.stdout || "").replace(/\s+/g, " ").slice(0, 100),
              });
            } catch (gateErr) {
              gateFailed = true;
              worker.worktree.gate = {
                ok: false,
                exitCode: -1,
                command: worker.verifyCommand,
                stdout: "",
                stderr: gateErr?.message || "门禁执行失败",
                durationMs: 0,
                ranAt: new Date().toISOString(),
              };
            }
          }
        }

        worker.status = finalStatus;
        worker.finishedAt = Date.now();
        this.saveState();
        this.broadcast("swarm_worker_updated", worker);

        if (worker.taskId) {
          const nextTaskStatus = worker.status !== "done" ? "error" : gateFailed ? "blocked" : "review";
          const gateNote = gateFailed ? `[门禁失败: ${worker.verifyCommand}] ` : worker.worktree?.gate?.ok ? `[门禁通过] ` : "";
          this.updateTaskStatus(worker.roomId, worker.taskId, {
            status: nextTaskStatus,
            summary: `${gateNote}${worker.lastResponse.replace(/\s+/g, " ")}`.slice(0, 160),
          });
        }

        this.emitEvent({
          sessionId: worker.roomId,
          source: "hub_room",
          lead: worker.leadEngine,
          worker: engine,
          kind: "worker_to_lead",
          status: worker.status === "done" && !gateFailed ? "done" : "error",
          callId,
          text: `[Worker 汇报: ${worker.role}${worker.taskId ? ` · ${worker.taskId}` : ""}]\n\n${worker.lastResponse}`,
          meta: {
            tool: isResume ? "swarm_reply_worker" : "swarm_spawn_workers",
            workerId: worker.id,
            taskId: worker.taskId || undefined,
            role: worker.role,
            threadId: engine === "codex" ? worker.nativeSessionId || undefined : undefined,
            conversationId: engine === "antigravity" ? worker.nativeSessionId || undefined : undefined,
            model: worker.model || `default (${engine})`,
            mode: spawnCfg.mode || undefined,
            sandbox: spawnCfg.sandbox || undefined,
            cwd: worker.repoCwd || worker.cwd,
            worktreeBranch: worker.worktree?.enabled ? worker.worktree.branch : undefined,
            gateOk: worker.worktree?.gate ? worker.worktree.gate.ok : undefined,
            durationMs,
            usage: usage || undefined,
          },
        });
        this.resolveWaiters(id);
        this.drainQueue();
      });
    };

    if (this.workerProcs.size >= this.maxConcurrency) {
      worker.status = "queued";
      this.pushTrace(id, {
        phase: "queue",
        state: "running",
        label: `排队等待空闲槽位 (全局并发上限 ${this.maxConcurrency})`,
        detail: worker.role,
      });
      this.saveState();
      this.broadcast("swarm_worker_updated", worker);
      this.pendingQueue.push({ workerId: id, launch: startProcess });
    } else {
      startProcess();
    }

    return worker;
  }

  async spawnWorkers({ roomId, leadEngine, workers, wait = true, timeoutSeconds = 900 }) {
    const validated = this.validateAndNormalizeBatch(roomId, workers);
    const spawned = validated.map((spec) =>
      this.spawnSingleWorker({ ...spec, timeoutSeconds: spec.timeout_seconds || timeoutSeconds }, { roomId, leadEngine })
    );
    if (!wait) return spawned;
    return this.waitForWorkers(
      spawned.map((w) => w.id),
      (timeoutSeconds + 60) * 1000
    );
  }

  async replyWorker({ workerId, prompt, wait = true, timeoutSeconds = 900 }) {
    const existing = this.workers[workerId];
    if (!existing) throw new Error(`Worker not found: ${workerId}`);
    if (existing.status === "running" || existing.status === "queued") {
      throw new Error(`Worker ${workerId} is currently active (${existing.status}).`);
    }
    // Re-validate against current room roster in case user removed the engine or changed write permissions
    const [validated] = this.validateAndNormalizeBatch(
      existing.roomId,
      [
        {
          engine: existing.engine,
          model: existing.model,
          effort: existing.effort,
          writeMode: existing.writeMode,
          role: existing.role,
          taskId: existing.taskId,
          cwd: existing.cwd,
          prompt,
        },
      ],
      { isResume: true }
    );
    const updated = this.spawnSingleWorker(
      {
        ...validated,
        existingWorkerId: workerId,
        timeoutSeconds,
      },
      { roomId: existing.roomId, leadEngine: existing.leadEngine }
    );
    if (!wait) return updated;
    const [done] = await this.waitForWorkers([updated.id], (timeoutSeconds + 30) * 1000);
    return done;
  }

  getWorkerDiff(workerId) {
    const w = this.workers[workerId];
    if (!w) {
      const err = new Error(`Worker not found: ${workerId}`);
      err.statusCode = 404;
      throw err;
    }
    if (!w.worktree?.enabled) {
      return {
        workerId: w.id,
        role: w.role,
        engine: w.engine,
        taskId: w.taskId || "",
        worktree: w.worktree || { enabled: false, reason: "该 Worker 未启用 Git Worktree 隔离（可能为只读模式或非 Git 项目）" },
        diff: { hasChanges: false, files: [], fileCount: 0, additions: 0, deletions: 0, unifiedDiff: "" },
        verifyCommand: w.verifyCommand || "",
        gate: null,
      };
    }
    const diff = getWorktreeDiff(w.worktree);
    if (w.worktree.status === "active") {
      w.worktree.diffSummary = {
        hasChanges: diff.hasChanges,
        fileCount: diff.fileCount || 0,
        additions: diff.additions || 0,
        deletions: diff.deletions || 0,
        files: diff.files.slice(0, 30),
      };
      this.saveState();
    }
    return {
      workerId: w.id,
      role: w.role,
      engine: w.engine,
      taskId: w.taskId || "",
      worktree: w.worktree,
      diff,
      verifyCommand: w.verifyCommand || "",
      gate: w.worktree.gate || null,
    };
  }

  async runWorkerGate(workerId, commandOverride = "") {
    const w = this.workers[workerId];
    if (!w) {
      const err = new Error(`Worker not found: ${workerId}`);
      err.statusCode = 404;
      throw err;
    }
    const cmd = String(commandOverride || w.verifyCommand || "").trim();
    if (!cmd) {
      const err = new Error("请先填写验收门禁命令（例如 npm test / pytest / node --check …）。");
      err.statusCode = 400;
      throw err;
    }
    const targetCwd = w.worktree?.enabled && w.worktree.status === "active" && fs.existsSync(w.worktree.effectiveCwd)
      ? w.worktree.effectiveCwd
      : w.cwd;
    w.verifyCommand = cmd;
    this.pushTrace(workerId, { phase: "gate", state: "running", label: "手动运行验收门禁", detail: cmd });
    const gateRes = await runVerificationGate({ cwd: targetCwd, command: cmd });
    if (w.worktree) w.worktree.gate = gateRes;
    else w.worktree = { enabled: false, gate: gateRes };
    this.pushTrace(workerId, {
      phase: "gate",
      state: gateRes.ok ? "done" : "error",
      label: gateRes.ok ? `验收门禁通过 (${(gateRes.durationMs / 1000).toFixed(1)}s)` : `验收门禁失败 (exit ${gateRes.exitCode})`,
      detail: (gateRes.stderr || gateRes.stdout || "").replace(/\s+/g, " ").slice(0, 100),
    });
    if (w.taskId && w.worktree?.status !== "merged") {
      this.updateTaskStatus(w.roomId, w.taskId, {
        status: gateRes.ok ? "review" : "blocked",
        summary: `${gateRes.ok ? "[门禁通过]" : `[门禁失败 exit ${gateRes.exitCode}]`} ${cmd}`,
      });
    }
    this.saveState();
    this.broadcast("swarm_worker_updated", w);
    return { worker: w, gate: gateRes };
  }

  mergeWorkerWorktree(workerId) {
    const w = this.workers[workerId];
    if (!w) {
      const err = new Error(`Worker not found: ${workerId}`);
      err.statusCode = 404;
      throw err;
    }
    if (!w.worktree?.enabled) {
      const err = new Error("该 Worker 未启用 Git Worktree 隔离。");
      err.statusCode = 400;
      throw err;
    }
    const res = mergeWorktreeToMain(w.worktree, {
      commitMessage: `swarm(${w.taskId || w.id}): ${w.role}`,
    });
    w.worktree.status = "merged";
    w.worktree.mergedAt = new Date().toISOString();
    w.worktree.lastFiles = res.mergedFiles || [];
    w.worktree.lastAdditions = res.additions || 0;
    w.worktree.lastDeletions = res.deletions || 0;
    w.worktree.diffSummary = {
      hasChanges: (res.mergedFiles || []).length > 0,
      fileCount: (res.mergedFiles || []).length,
      additions: res.additions || 0,
      deletions: res.deletions || 0,
      files: (res.mergedFiles || []).slice(0, 30),
    };
    this.pushTrace(workerId, { phase: "merge", state: "done", label: "已合并回主工作区", detail: res.message });
    if (w.taskId) {
      this.updateTaskStatus(w.roomId, w.taskId, {
        status: "done",
        summary: res.message,
      });
    }
    this.saveState();
    this.broadcast("swarm_worker_updated", w);
    return { worker: w, ...res };
  }

  discardWorkerWorktree(workerId) {
    const w = this.workers[workerId];
    if (!w) {
      const err = new Error(`Worker not found: ${workerId}`);
      err.statusCode = 404;
      throw err;
    }
    if (!w.worktree?.enabled) {
      const err = new Error("该 Worker 未启用 Git Worktree 隔离。");
      err.statusCode = 400;
      throw err;
    }
    if (w.status === "running" || w.status === "queued") {
      this.abortWorker(workerId);
    }
    removeWorkerWorktree(w.worktree);
    w.worktree.status = "discarded";
    w.worktree.discardedAt = new Date().toISOString();
    this.pushTrace(workerId, { phase: "discard", state: "done", label: "已丢弃隔离改动并清理 Worktree", detail: w.worktree.branch || "" });
    if (w.taskId) {
      this.updateTaskStatus(w.roomId, w.taskId, {
        status: "aborted",
        summary: "已丢弃隔离 Worktree 改动并回滚。",
      });
    }
    this.saveState();
    this.broadcast("swarm_worker_updated", w);
    return { worker: w, ok: true, message: "已丢弃隔离分支改动并清理临时 Worktree。" };
  }

  deleteWorker(workerId) {
    const w = this.workers[workerId];
    if (!w) return false;
    if (w.status === "running" || w.status === "queued") {
      this.abortWorker(workerId);
    }
    if (w.worktree?.enabled && w.worktree.status === "active") {
      try { removeWorkerWorktree(w.worktree); } catch { /* ignore */ }
    }
    delete this.workers[workerId];
    this.saveState();
    this.broadcast("swarm_worker_deleted", { id: workerId, roomId: w.roomId });
    return true;
  }

  clearRoomSwarm(roomId) {
    if (!roomId) return 0;
    let count = 0;
    for (const w of Object.values(this.workers)) {
      if (w.roomId === roomId) {
        if (this.deleteWorker(w.id)) count += 1;
      }
    }
    if (this.boards[roomId]) {
      delete this.boards[roomId];
      this.saveState();
      this.broadcast("swarm_board_updated", { roomId, goal: "", tasks: [] });
    }
    return count;
  }
}
