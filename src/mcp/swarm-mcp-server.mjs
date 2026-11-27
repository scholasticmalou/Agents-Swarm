#!/usr/bin/env node
/**
 * Agents Swarm Orchestrator MCP Server (Stdio, JSON-RPC 2.0)
 *
 * Gives BOTH Antigravity (Gemini) and Codex (GPT) Lead orchestrators native 1vN
 * parallel swarm tools backed by the local Agents Swarm Runtime (http://127.0.0.1:47821):
 *   - swarm_board_set
 *   - swarm_board_get
 *   - swarm_spawn_workers (parallel fan-out / optional fan-in wait)
 *   - swarm_wait_workers
 *   - swarm_reply_worker (resume a specific worker's native context)
 *   - swarm_worker_status
 */

import fs from "node:fs";
import http from "node:http";
import readline from "node:readline";
import { ACTIVE_ROOM_FILE, UI_HOST, UI_PORT, UI_URL } from "../store.mjs";

const SERVER_NAME = "swarm-orchestrator";
const SERVER_VERSION = "1.0.0";
const CURRENT_HOP_DEPTH = Number.parseInt(process.env.BRIDGE_HOP_DEPTH || "0", 10) || 0;
const MAX_SWARM_DEPTH = Number.parseInt(process.env.SWARM_MAX_DEPTH || "1", 10);

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}
function sendError(id, code, message) {
  sendJson({ jsonrpc: "2.0", id, error: { code, message } });
}

function resolveRoomContext() {
  if (process.env.BRIDGE_ROOM_ID) {
    return { roomId: process.env.BRIDGE_ROOM_ID, lead: process.env.BRIDGE_ORIGIN || "antigravity" };
  }
  try {
    if (fs.existsSync(ACTIVE_ROOM_FILE)) {
      const raw = JSON.parse(fs.readFileSync(ACTIVE_ROOM_FILE, "utf8"));
      if (raw?.roomId && Date.now() - (raw.updatedAt || 0) < 30 * 60 * 1000) {
        return { roomId: raw.roomId, lead: raw.lead || "antigravity", cwd: raw.cwd };
      }
    }
  } catch {
    // ignore
  }
  return { roomId: "global", lead: process.env.BRIDGE_ORIGIN || "antigravity" };
}

const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 30_000 });

function hubRequest(method, reqPath, body, timeoutMs = 3_900_000) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const req = http.request(
      {
        hostname: UI_HOST,
        port: UI_PORT,
        path: reqPath,
        method,
        agent: keepAliveAgent,
        headers: payload
          ? { "Content-Type": "application/json", "Content-Length": payload.length, Connection: "keep-alive" }
          : { Connection: "keep-alive" },
        timeout: timeoutMs,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk.toString("utf8");
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data || "{}");
            if (res.statusCode >= 400) {
              reject(new Error(parsed.error || `Hub HTTP ${res.statusCode}`));
            } else {
              resolve(parsed);
            }
          } catch {
            reject(new Error(`Invalid JSON from Agents Swarm Hub (${res.statusCode})`));
          }
        });
      }
    );
    req.on("error", (err) => {
      reject(
        new Error(
          `Cannot reach Agents Swarm Desktop Hub at ${UI_URL} (${err.code || err.message}). Please open the Agents Swarm desktop app first.`
        )
      );
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Swarm hub request timed out after ${Math.round(timeoutMs / 1000)}s.`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function formatWorkerSummary(w) {
  const dur = w.durationMs != null ? `${(w.durationMs / 1000).toFixed(1)}s` : "running";
  const tok = w.usage?.total_tokens ? ` · ${w.usage.total_tokens} tok` : "";
  const wt = w.worktree?.enabled
    ? `- Isolated Worktree: \`${w.worktree.branch}\` (${w.worktree.status}${w.worktree.diffSummary ? `, ${w.worktree.diffSummary.fileCount} files +${w.worktree.diffSummary.additions}/-${w.worktree.diffSummary.deletions}` : ""})`
    : "";
  const gate = w.worktree?.gate
    ? `- Verification Gate (\`${w.worktree.gate.command}\`): ${w.worktree.gate.ok ? "PASSED" : `FAILED (exit ${w.worktree.gate.exitCode})`}`
    : "";
  return [
    `### Worker \`${w.id}\` | ${w.role} (${w.engine}${w.model ? `/${w.model}` : ""}) | status=${w.status} | ${dur}${tok}`,
    w.taskId ? `- Task: \`${w.taskId}\`` : "",
    w.nativeSessionId ? `- Native Session: \`${w.nativeSessionId}\`` : "",
    wt,
    gate,
    "",
    w.lastResponse || "(running / no output yet)",
  ]
    .filter(Boolean)
    .join("\n");
}

const TOOLS = [
  {
    name: "swarm_board_set",
    description:
      "Create or update the shared Swarm Task Board (persisted to <cwd>/communication/BOARD.md & tasks.json and shown live in Agents Swarm Desktop).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["tasks"],
      properties: {
        goal: { type: "string", description: "Overall swarm objective." },
        cwd: { type: "string", description: "Project workspace directory." },
        tasks: {
          type: "array",
          description: "Ordered list of subtasks in the swarm plan.",
          items: {
            type: "object",
            required: ["id", "title"],
            properties: {
              id: { type: "string", description: "Short ID such as T1, T2, T3." },
              title: { type: "string", description: "Concise subtask title." },
              owner_engine: { type: "string", description: "Assigned engine ID from the room roster (e.g. codex, antigravity, dsh, claude, grok)." },
              owner_role: { type: "string", description: "Role name, e.g. Backend Coder, Reviewer." },
              depends_on: { type: "array", items: { type: "string" }, description: "Prerequisite task IDs." },
              acceptance: { type: "string", description: "Clear acceptance criteria or test command." },
              verify_command: { type: "string", description: "Optional shell command run automatically as a Verification Gate inside the worker's isolated git worktree." },
              status: {
                type: "string",
                enum: ["pending", "running", "review", "done", "blocked", "error"],
                default: "pending",
              },
              summary: { type: "string", description: "Short progress or completion summary." },
            },
          },
        },
      },
    },
  },
  {
    name: "swarm_board_get",
    description: "Read the current Swarm Task Board and worker roster for this room (useful for progress checks or post-compaction recovery).",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "swarm_spawn_workers",
    description:
      "Fan out 1 to N workers IN PARALLEL strictly within the room's user-authorized collaboration roster (respecting each engine department's 1..3 maxInstances quota and write permission ceiling). Each worker keeps its own independent native engine context and live streaming trace.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workers"],
      properties: {
        wait: {
          type: "boolean",
          default: true,
          description: "If true, waits until all spawned parallel workers complete and returns their combined reports.",
        },
        cwd: { type: "string", description: "Default working directory for workers that do not specify their own cwd." },
        timeout_seconds: { type: "integer", minimum: 30, maximum: 3600, default: 900 },
        workers: {
          type: "array",
          minItems: 1,
          maxItems: 9,
          items: {
            type: "object",
            required: ["role", "engine", "prompt"],
            properties: {
              task_id: { type: "string", description: "Optional Task Board ID (e.g. T1) to auto-link status." },
              role: { type: "string", description: "Worker role label, e.g. Physics Auditor, Unit Test Writer." },
              engine: { type: "string", description: "Authorized engine ID from the room roster (e.g. codex, antigravity)." },
              model: { type: "string", description: "Optional model ID override." },
              effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max", "ultra"] },
              writeMode: {
                type: "boolean",
                description: "False = read-only; True = allow workspace edits in an isolated git worktree (capped by the engine's roster permission).",
              },
              verify_command: {
                type: "string",
                description: "Optional verification gate command (e.g. 'npm test', 'pytest') run automatically in the worker's isolated worktree upon completion.",
              },
              fresh_session: {
                type: "boolean",
                default: false,
                description: "False (default) = reuse an idle persistent collaborator slot's native conversation in this room (faster, preserves context & cache). True = start a brand-new isolated native conversation (e.g. for blind/independent audit).",
              },
              cwd: { type: "string", description: "Working directory for this worker." },
              prompt: { type: "string", description: "Self-contained assignment, constraints, and acceptance checks." },
            },
          },
        },
      },
    },
  },
  {
    name: "swarm_wait_workers",
    description: "Wait for asynchronous parallel workers to complete and retrieve their reports.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        worker_ids: {
          type: "array",
          items: { type: "string" },
          description: "Specific worker IDs to wait for; omit to wait for all currently running workers in this room.",
        },
        timeout_seconds: { type: "integer", minimum: 30, maximum: 3600, default: 900 },
      },
    },
  },
  {
    name: "swarm_reply_worker",
    description:
      "Continue a specific worker's OWN native engine conversation (--resume / exec resume) to give review feedback, answer questions, or request rework.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["worker_id", "prompt"],
      properties: {
        worker_id: { type: "string", description: "Worker ID returned by swarm_spawn_workers." },
        prompt: { type: "string", description: "Follow-up instruction or review feedback." },
        wait: { type: "boolean", default: true },
        timeout_seconds: { type: "integer", minimum: 30, maximum: 3600, default: 900 },
      },
    },
  },
  {
    name: "swarm_worker_status",
    description: "Inspect live status and recent streaming tool traces of all workers in this Swarm room.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
];

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    }
    if (method === "ping") {
      sendResult(id, {});
      return;
    }
    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }
    if (method !== "tools/call") {
      sendError(id, -32601, `Method not found: ${method}`);
      return;
    }

    if (CURRENT_HOP_DEPTH > MAX_SWARM_DEPTH) {
      sendResult(id, {
        isError: true,
        content: [
          {
            type: "text",
            text: `Swarm recursion guard: BRIDGE_HOP_DEPTH=${CURRENT_HOP_DEPTH} > ${MAX_SWARM_DEPTH}. Workers cannot spawn nested swarms; reply directly to the Lead.`,
          },
        ],
      });
      return;
    }

    const name = params?.name;
    const args = params?.arguments || {};
    const ctx = resolveRoomContext();

    if (name === "swarm_board_set") {
      const data = await hubRequest("POST", "/api/swarm/board", {
        roomId: ctx.roomId,
        cwd: args.cwd || ctx.cwd,
        goal: args.goal,
        tasks: args.tasks,
      });
      sendResult(id, {
        content: [
          {
            type: "text",
            text: `Task Board updated (${data.board.tasks.length} tasks) and saved to communication/BOARD.md.`,
          },
        ],
        structuredContent: data,
      });
      return;
    }

    if (name === "swarm_board_get") {
      const data = await hubRequest("GET", `/api/swarm/board?roomId=${encodeURIComponent(ctx.roomId)}`);
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify({ board: data.board, roster: data.roster || [], activeByEngine: data.activeByEngine || {} }, null, 2) }],
        structuredContent: data,
      });
      return;
    }

    if (name === "swarm_spawn_workers") {
      const wait = args.wait !== false;
      const timeoutSeconds = Number(args.timeout_seconds) || 900;
      const defaultCwd = args.cwd || ctx.cwd;
      const normalizedWorkers = Array.isArray(args.workers)
        ? args.workers.map((w) => ({ ...w, cwd: w.cwd || defaultCwd }))
        : [];
      const data = await hubRequest(
        "POST",
        "/api/swarm/workers/spawn",
        {
          roomId: ctx.roomId,
          leadEngine: ctx.lead,
          workers: normalizedWorkers,
          wait,
          timeoutSeconds,
        },
        (timeoutSeconds + 60) * 1000
      );
      const workers = data.workers || [];
      const text = wait
        ? workers.map(formatWorkerSummary).join("\n\n---\n\n")
        : `Spawned ${workers.length} parallel worker(s):\n` +
          workers.map((w) => `- ${w.id}: ${w.role} (${w.engine}, task=${w.taskId || "-"})`).join("\n");
      sendResult(id, {
        content: [{ type: "text", text }],
        structuredContent: { workers },
      });
      return;
    }

    if (name === "swarm_wait_workers") {
      const timeoutSeconds = Number(args.timeout_seconds) || 900;
      const data = await hubRequest(
        "POST",
        "/api/swarm/workers/wait",
        {
          roomId: ctx.roomId,
          workerIds: args.worker_ids || [],
          timeoutSeconds,
        },
        (timeoutSeconds + 60) * 1000
      );
      const workers = data.workers || [];
      sendResult(id, {
        content: [{ type: "text", text: workers.map(formatWorkerSummary).join("\n\n---\n\n") || "No workers found." }],
        structuredContent: { workers },
      });
      return;
    }

    if (name === "swarm_reply_worker") {
      const wait = args.wait !== false;
      const timeoutSeconds = Number(args.timeout_seconds) || 900;
      const data = await hubRequest(
        "POST",
        `/api/swarm/workers/${encodeURIComponent(args.worker_id)}/reply`,
        {
          prompt: args.prompt,
          wait,
          timeoutSeconds,
        },
        (timeoutSeconds + 60) * 1000
      );
      sendResult(id, {
        content: [{ type: "text", text: formatWorkerSummary(data.worker) }],
        structuredContent: data,
      });
      return;
    }

    if (name === "swarm_worker_status") {
      const data = await hubRequest("GET", `/api/swarm/board?roomId=${encodeURIComponent(ctx.roomId)}`);
      const summary = (data.workers || [])
        .map((w) => {
          const lastTrace = w.traces?.[w.traces.length - 1];
          return `- ${w.id} [${w.role} | ${w.engine}] status=${w.status}${lastTrace ? ` | last: ${lastTrace.label}` : ""}`;
        })
        .join("\n");
      sendResult(id, {
        content: [{ type: "text", text: summary || "No workers in this room yet." }],
        structuredContent: { workers: data.workers || [] },
      });
      return;
    }

    sendError(id, -32601, `Unknown tool: ${name}`);
  } catch (err) {
    sendResult(id, {
      isError: true,
      content: [{ type: "text", text: err?.message || "Swarm MCP error" }],
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleRequest(JSON.parse(trimmed));
  } catch {
    sendError(null, -32700, "Parse error");
  }
});
rl.on("close", () => process.exit(0));
