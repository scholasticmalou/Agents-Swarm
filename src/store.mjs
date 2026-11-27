import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const UI_HOST = "127.0.0.1";
export const UI_PORT =
  Number.parseInt(process.env.AGENTS_SWARM_PORT || process.env.CODEX_BRIDGE_UI_PORT || "47821", 10) || 47821;
export const UI_URL = `http://${UI_HOST}:${UI_PORT}`;

const DEFAULT_DATA_DIR = path.join(os.homedir(), ".agents-swarm");
const LEGACY_DATA_DIR = path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "codex-bridge");

export const DATA_DIR =
  process.env.AGENTS_SWARM_DATA_DIR ||
  process.env.CODEX_BRIDGE_DATA_DIR ||
  DEFAULT_DATA_DIR;

export const EVENTS_FILE = path.join(DATA_DIR, "events.jsonl");
export const ACTIVE_ROOM_FILE = path.join(DATA_DIR, "active-room.json");
export const ROOMS_FILE = path.join(DATA_DIR, "rooms.json");

// In-memory map to pair lead_to_worker & worker_to_lead for the same callId
const callToCommFile = new Map();
let legacyMigrationChecked = false;

function migrateLegacyDataIfNeeded() {
  if (legacyMigrationChecked) return;
  legacyMigrationChecked = true;
  if (DATA_DIR !== DEFAULT_DATA_DIR) return;
  try {
    if (!fs.existsSync(LEGACY_DATA_DIR)) return;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    for (const fname of ["rooms.json", "events.jsonl", "swarm-state.json"]) {
      const src = path.join(LEGACY_DATA_DIR, fname);
      const dst = path.join(DATA_DIR, fname);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        fs.copyFileSync(src, dst);
      }
    }
  } catch {
    // non-fatal
  }
}

export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  migrateLegacyDataIfNeeded();
}

export function makeId(prefix = "evt") {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

export function setActiveRoomContext(ctx) {
  try {
    ensureDataDir();
    let existing = { roomsByCwd: {} };
    if (fs.existsSync(ACTIVE_ROOM_FILE)) {
      try {
        existing = JSON.parse(fs.readFileSync(ACTIVE_ROOM_FILE, "utf8")) || { roomsByCwd: {} };
        if (!existing.roomsByCwd || typeof existing.roomsByCwd !== "object") existing.roomsByCwd = {};
      } catch {
        existing = { roomsByCwd: {} };
      }
    }
    if (!ctx) {
      if (fs.existsSync(ACTIVE_ROOM_FILE)) fs.unlinkSync(ACTIVE_ROOM_FILE);
      return;
    }
    if (ctx.clearRoomId) {
      for (const [k, v] of Object.entries(existing.roomsByCwd)) {
        if (v?.roomId === ctx.clearRoomId) delete existing.roomsByCwd[k];
      }
      if (existing.roomId === ctx.clearRoomId) {
        const remaining = Object.values(existing.roomsByCwd).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        if (remaining.length > 0) {
          existing = { ...remaining[0], roomsByCwd: existing.roomsByCwd };
        } else {
          if (fs.existsSync(ACTIVE_ROOM_FILE)) fs.unlinkSync(ACTIVE_ROOM_FILE);
          return;
        }
      }
      fs.writeFileSync(ACTIVE_ROOM_FILE, JSON.stringify(existing, null, 2), "utf8");
      return;
    }
    const entry = { ...ctx, updatedAt: Date.now() };
    const normCwd = ctx.cwd ? path.resolve(ctx.cwd).toLowerCase() : "";
    if (normCwd) existing.roomsByCwd[normCwd] = entry;
    fs.writeFileSync(
      ACTIVE_ROOM_FILE,
      JSON.stringify({ ...entry, roomsByCwd: existing.roomsByCwd }, null, 2),
      "utf8"
    );
  } catch {
    // non-fatal
  }
}

export function getActiveRoomForLead(lead, cwdHint = "") {
  if (process.env.BRIDGE_ROOM_ID) {
    return process.env.BRIDGE_ROOM_ID;
  }
  try {
    if (!fs.existsSync(ACTIVE_ROOM_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(ACTIVE_ROOM_FILE, "utf8"));
    const now = Date.now();
    if (cwdHint && raw?.roomsByCwd) {
      const hit = raw.roomsByCwd[path.resolve(cwdHint).toLowerCase()];
      if (hit && hit.roomId && (!lead || hit.lead === lead) && now - (hit.updatedAt || 0) < 30 * 60 * 1000) {
        return hit.roomId;
      }
    }
    if (raw && raw.roomId && raw.lead === lead && now - (raw.updatedAt || 0) < 30 * 60 * 1000) {
      return raw.roomId;
    }
  } catch {
    // ignore
  }
  return null;
}

function getActiveRoomCwd() {
  try {
    if (!fs.existsSync(ACTIVE_ROOM_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(ACTIVE_ROOM_FILE, "utf8"));
    if (raw?.cwd && fs.existsSync(raw.cwd)) return raw.cwd;
  } catch {
    // ignore
  }
  return null;
}

function sanitizeSlug(str) {
  return String(str || "session")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "session";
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

function rebuildCommunicationIndex(commDir, metaIndex) {
  try {
    const entries = Object.values(metaIndex.files || {}).sort((a, b) =>
      (b.updatedAt || "").localeCompare(a.updatedAt || "")
    );
    const lines = [
      "# Agents Communication Index",
      "",
      "> 本目录由 **Agents Swarm / Codex Bridge** 自动维护，专门保存 Agent 之间（Antigravity ↔ Codex）的派单与汇报记录，供各引擎在上下文压缩后回顾协作历史，也可在桌面客户端直接查阅。",
      "",
      "| 日期 | 文件 | 方向 | 记录条数 | 最近更新 | 摘要 |",
      "| :--- | :--- | :--- | ---: | :--- | :--- |",
    ];
    for (const item of entries) {
      const summary = String(item.summary || "").replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 72);
      lines.push(
        `| ${item.date || ""} | [${item.fileName}](./${item.fileName}) | ${item.direction || ""} | ${item.entries || 0} | ${item.updatedAt || ""} | ${summary} |`
      );
    }
    lines.push("");
    fs.writeFileSync(path.join(commDir, "INDEX.md"), lines.join("\n"), "utf8");
  } catch {
    // non-fatal
  }
}

/**
 * Persist agent-to-agent dialogue (lead_to_worker / worker_to_lead) into
 * `<project_cwd>/communication/<YYYY-MM-DD>_<session>.md` + `INDEX.md`.
 */
export function archiveAgentCommunication(event) {
  if (!event || (event.kind !== "lead_to_worker" && event.kind !== "worker_to_lead")) {
    return null;
  }

  const projectCwd =
    (event.meta?.cwd && fs.existsSync(event.meta.cwd) ? event.meta.cwd : null) ||
    getActiveRoomCwd();
  if (!projectCwd) return null;

  try {
    const commDir = path.join(path.resolve(projectCwd), "communication");
    fs.mkdirSync(commDir, { recursive: true });

    const indexJsonPath = path.join(commDir, ".index.json");
    let metaIndex = { sessions: {}, files: {} };
    if (fs.existsSync(indexJsonPath)) {
      try {
        metaIndex = JSON.parse(fs.readFileSync(indexJsonPath, "utf8")) || { sessions: {}, files: {} };
        if (!metaIndex.sessions) metaIndex.sessions = {};
        if (!metaIndex.files) metaIndex.files = {};
      } catch {
        metaIndex = { sessions: {}, files: {} };
      }
    }

    const sessionKeys = [
      event.sessionId && !String(event.sessionId).includes("_pending_") ? event.sessionId : null,
      event.meta?.threadId ? `codex_${event.meta.threadId}` : null,
      event.meta?.conversationId ? `agy_${event.meta.conversationId}` : null,
    ].filter(Boolean);

    let fileName =
      (event.callId && callToCommFile.get(event.callId)) ||
      sessionKeys.map((k) => metaIndex.sessions[k]).find(Boolean) ||
      null;

    const dateStr = formatLocalDate(event.ts);
    const timeStr = formatLocalDateTime(event.ts);
    const formatEngineName = (eng) => {
      if (eng === "codex") return "Codex";
      if (eng === "antigravity") return "Antigravity";
      if (eng === "dsh") return "DeepSeek (dsh)";
      if (eng === "claude") return "Claude Code";
      if (eng === "grok") return "Grok Build";
      return String(eng || "Agent");
    };
    const leadLabel = formatEngineName(event.lead);
    const roleTag = event.meta?.role ? ` (${event.meta.role})` : "";
    const workerLabel = `${formatEngineName(event.worker)}${roleTag}`;
    const isSwarm = event.meta?.tool === "swarm_spawn_workers" || event.meta?.tool === "swarm_reply_worker";
    const direction = isSwarm
      ? `${leadLabel} → Swarm 1vN`
      : `${leadLabel} → ${formatEngineName(event.worker)}`;

    if (!fileName) {
      const baseKey = sessionKeys[0] || event.sessionId || event.callId || makeId("comm");
      fileName = `${dateStr}_${sanitizeSlug(baseKey)}.md`;
    }

    const fullPath = path.join(commDir, fileName);
    if (event.callId) callToCommFile.set(event.callId, fileName);
    for (const k of sessionKeys) {
      metaIndex.sessions[k] = fileName;
    }

    if (!fs.existsSync(fullPath)) {
      const header = [
        `# Agent Collaboration Log · ${direction}`,
        "",
        `- **Project**: \`${path.resolve(projectCwd)}\``,
        `- **Session**: \`${sessionKeys[0] || event.sessionId || fileName}\``,
        `- **Direction**: ${direction}`,
        `- **Created**: ${timeStr}`,
        "",
        "---",
        "",
      ].join("\n");
      fs.writeFileSync(fullPath, header, "utf8");
    }

    const metaParts = [];
    if (event.meta?.taskId) metaParts.push(`task=\`${event.meta.taskId}\``);
    if (event.meta?.role) metaParts.push(`role=\`${event.meta.role}\``);
    if (event.meta?.model) metaParts.push(`model=\`${event.meta.model}\``);
    if (event.meta?.sandbox) metaParts.push(`sandbox=\`${event.meta.sandbox}\``);
    if (event.meta?.mode) metaParts.push(`mode=\`${event.meta.mode}\``);
    if (event.meta?.threadId) metaParts.push(`threadId=\`${event.meta.threadId}\``);
    if (event.meta?.conversationId) metaParts.push(`conversationId=\`${event.meta.conversationId}\``);
    if (event.meta?.durationMs != null) metaParts.push(`duration=\`${(event.meta.durationMs / 1000).toFixed(1)}s\``);
    if (event.meta?.usage?.total_tokens) metaParts.push(`tokens=\`${event.meta.usage.total_tokens}\``);
    if (event.status === "error") metaParts.push(`status=\`ERROR\``);

    const heading =
      event.kind === "lead_to_worker"
        ? `### [${timeStr}] [派单] ${leadLabel} → ${workerLabel}`
        : `### [${timeStr}] [汇报] ${workerLabel} → ${leadLabel}`;

    const block = [
      heading,
      metaParts.length > 0 ? `> ${metaParts.join(" · ")}` : "",
      "",
      String(event.text || "(empty)").trim(),
      "",
      "---",
      "",
    ]
      .filter((line, idx) => !(idx === 1 && line === ""))
      .join("\n");

    fs.appendFileSync(fullPath, block, "utf8");

    const prevMeta = metaIndex.files[fileName] || {
      fileName,
      date: dateStr,
      direction,
      entries: 0,
      summary: "",
    };
    prevMeta.entries += 1;
    prevMeta.updatedAt = timeStr;
    if (!prevMeta.summary && event.kind === "lead_to_worker" && event.text) {
      prevMeta.summary = String(event.text).replace(/\s+/g, " ").slice(0, 80);
    }
    metaIndex.files[fileName] = prevMeta;

    fs.writeFileSync(indexJsonPath, JSON.stringify(metaIndex, null, 2), "utf8");
    rebuildCommunicationIndex(commDir, metaIndex);
    return fullPath;
  } catch {
    return null;
  }
}

function postEventToUi(event) {
  try {
    const payload = Buffer.from(JSON.stringify(event), "utf8");
    const req = http.request(
      {
        hostname: UI_HOST,
        port: UI_PORT,
        path: "/api/event",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": payload.length,
        },
        timeout: 400,
      },
      (res) => {
        res.resume();
      }
    );
    req.on("error", () => {});
    req.on("timeout", () => req.destroy());
    req.end(payload);
  } catch {
    // UI server might not be running; JSONL log still persists everything.
  }
}

export function postTraceToUi(tracePayload) {
  try {
    const payload = Buffer.from(JSON.stringify(tracePayload), "utf8");
    const req = http.request(
      {
        hostname: UI_HOST,
        port: UI_PORT,
        path: "/api/trace",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": payload.length,
        },
        timeout: 400,
      },
      (res) => res.resume()
    );
    req.on("error", () => {});
    req.on("timeout", () => req.destroy());
    req.end(payload);
  } catch {
    // non-fatal
  }
}

export function emitBridgeEvent(partial) {
  const event = {
    id: partial.id || makeId("evt"),
    ts: partial.ts || new Date().toISOString(),
    ...partial,
  };
  try {
    ensureDataDir();
    fs.appendFileSync(EVENTS_FILE, `${JSON.stringify(event)}\n`, "utf8");
  } catch {
    // ignore disk errors so MCP calls never break
  }
  archiveAgentCommunication(event);
  postEventToUi(event);
  return event;
}

export function readBridgeEvents(maxLines = 2000) {
  try {
    if (!fs.existsSync(EVENTS_FILE)) return [];
    const text = fs.readFileSync(EVENTS_FILE, "utf8");
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const sliced = lines.length > maxLines ? lines.slice(lines.length - maxLines) : lines;
    const out = [];
    for (const line of sliced) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function clearBridgeEvents() {
  ensureDataDir();
  fs.writeFileSync(EVENTS_FILE, "", "utf8");
}

export function deleteBridgeEvent(eventId) {
  if (!eventId) return false;
  try {
    ensureDataDir();
    if (!fs.existsSync(EVENTS_FILE)) return false;
    const rawLines = fs.readFileSync(EVENTS_FILE, "utf8").split(/\r?\n/).filter((l) => l.trim());
    let removed = false;
    const kept = [];
    for (const line of rawLines) {
      try {
        const obj = JSON.parse(line);
        if (obj?.id === eventId) {
          removed = true;
          continue;
        }
      } catch {
        // preserve malformed lines untouched
      }
      kept.push(line);
    }
    if (removed) {
      fs.writeFileSync(EVENTS_FILE, kept.length ? `${kept.join("\n")}\n` : "", "utf8");
    }
    return removed;
  } catch {
    return false;
  }
}

export function clearSessionEvents(sessionId) {
  if (!sessionId) return 0;
  try {
    ensureDataDir();
    if (!fs.existsSync(EVENTS_FILE)) return 0;
    const rawLines = fs.readFileSync(EVENTS_FILE, "utf8").split(/\r?\n/).filter((l) => l.trim());
    const parsed = rawLines.map((line) => {
      try {
        return { line, obj: JSON.parse(line) };
      } catch {
        return { line, obj: null };
      }
    });
    const matchedCalls = new Set();
    for (const item of parsed) {
      if (item.obj?.sessionId === sessionId && item.obj?.callId) {
        matchedCalls.add(item.obj.callId);
      }
    }
    let removedCount = 0;
    const kept = [];
    for (const item of parsed) {
      const ev = item.obj;
      if (ev && (ev.sessionId === sessionId || (ev.callId && matchedCalls.has(ev.callId)))) {
        removedCount += 1;
        continue;
      }
      kept.push(item.line);
    }
    if (removedCount > 0) {
      fs.writeFileSync(EVENTS_FILE, kept.length ? `${kept.join("\n")}\n` : "", "utf8");
    }
    return removedCount;
  } catch {
    return 0;
  }
}

export function deleteCommunicationFile(projectCwd, fileName) {
  if (!projectCwd || !fileName) return { ok: false, error: "缺少目录或文件名" };
  const safeName = path.basename(String(fileName));
  if (!safeName || safeName !== fileName || safeName === ".index.json" || !safeName.endsWith(".md")) {
    return { ok: false, error: "无效的文件名" };
  }
  try {
    const commDir = path.join(path.resolve(projectCwd), "communication");
    const target = path.join(commDir, safeName);
    if (!fs.existsSync(target)) return { ok: false, error: "文件不存在" };
    fs.unlinkSync(target);

    const indexJsonPath = path.join(commDir, ".index.json");
    if (fs.existsSync(indexJsonPath)) {
      try {
        const metaIndex = JSON.parse(fs.readFileSync(indexJsonPath, "utf8")) || { sessions: {}, files: {} };
        if (metaIndex.files && metaIndex.files[safeName]) delete metaIndex.files[safeName];
        if (metaIndex.sessions) {
          for (const [k, v] of Object.entries(metaIndex.sessions)) {
            if (v === safeName) delete metaIndex.sessions[k];
          }
        }
        fs.writeFileSync(indexJsonPath, JSON.stringify(metaIndex, null, 2), "utf8");
        if (safeName !== "INDEX.md") rebuildCommunicationIndex(commDir, metaIndex);
      } catch {
        // non-fatal
      }
    }
    return { ok: true, deleted: safeName };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function loadRooms() {
  try {
    if (!fs.existsSync(ROOMS_FILE)) return {};
    return JSON.parse(fs.readFileSync(ROOMS_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

export function saveRooms(rooms) {
  try {
    ensureDataDir();
    fs.writeFileSync(ROOMS_FILE, JSON.stringify(rooms, null, 2), "utf8");
  } catch {
    // ignore
  }
}
