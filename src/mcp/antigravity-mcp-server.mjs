#!/usr/bin/env node
/**
 * Antigravity Bridge MCP Server (Stdio, JSON-RPC 2.0)
 *
 * Lets local Codex / ChatGPT CLI (or any MCP client) talk directly to the local
 * Antigravity CLI (`agy.exe`), including multi-turn conversations via `--resume`,
 * model selection, and execution mode control (`plan` / `accept-edits` / `auto`).
 *
 * Zero external npm dependencies; requires Node.js 18+.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { emitBridgeEvent, getActiveRoomForLead, makeId, postTraceToUi } from "../store.mjs";

const SERVER_NAME = "antigravity-bridge";
const SERVER_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

const AGY_BIN =
  process.env.ANTIGRAVITY_CLI_PATH ||
  path.join(os.homedir(), ".gemini", "bin", process.platform === "win32" ? "agy.exe" : "agy");

const CURRENT_HOP_DEPTH = Number.parseInt(process.env.BRIDGE_HOP_DEPTH || "0", 10) || 0;
const MAX_HOP_DEPTH = Number.parseInt(process.env.BRIDGE_MAX_HOPS || "1", 10);

const sessions = new Map();

function logErr(msg) {
  process.stderr.write(`[${SERVER_NAME}] ${msg}\n`);
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendJson({ jsonrpc: "2.0", id, error: err });
}

function parseAgyJsonOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fallback: scan lines from bottom to top for the final JSON payload.
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line.startsWith("{") || !line.endsWith("}")) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && (parsed.conversation_id || parsed.response !== undefined || parsed.status)) {
          return parsed;
        }
      } catch {
        // continue scanning
      }
    }
  }
  return null;
}

function formatAgyTrace(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.event === "init") {
    return { phase: "init", state: "done", label: `Antigravity 会话 (${obj.init?.model || "default"})`, detail: obj.init?.cwd || "" };
  }
  if (obj.event === "step_update" && obj.step_update) {
    const su = obj.step_update;
    if (su.step_type === "tool") {
      const tname = su.tool_name || su.tool_info?.name || "tool";
      const p = su.tool_info?.parameters || {};
      const pick = p.CommandLine || p.Path || p.AbsolutePath || p.TargetFile || p.Query || p.SearchPath || "";
      const st = su.state === "ERROR" ? "error" : su.state === "DONE" ? "done" : "running";
      return { phase: "tool", state: st, label: `AGY · ${tname}`, detail: String(pick).replace(/\s+/g, " ").slice(0, 100) };
    }
    if (su.step_type === "agent_response" && su.state === "DONE") {
      return { phase: "response", state: "done", label: "Antigravity 响应完成", detail: "" };
    }
  }
  return null;
}

function runProcess(command, args, options = {}) {
  const { cwd, env, timeoutMs = 300_000, onStdoutLine } = options;

  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let lineBuf = "";

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              if (process.platform === "win32" && child.pid) {
                spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
              } else {
                child.kill("SIGTERM");
              }
            } catch {
              // ignore
            }
            reject(new Error(`Antigravity CLI timed out after ${Math.round(timeoutMs / 1000)}s.`));
          }, timeoutMs)
        : null;

    child.stdout.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stdout += s;
      if (onStdoutLine) {
        lineBuf += s;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop();
        for (const l of lines) {
          if (l.trim()) onStdoutLine(l);
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (onStdoutLine && lineBuf.trim()) onStdoutLine(lineBuf);
      resolve({ code, stdout, stderr });
    });
  });
}

function validateCwd(cwdInput) {
  const resolved = cwdInput ? path.resolve(cwdInput) : process.cwd();
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${resolved}`);
  }
  return resolved;
}

function checkRecursionGuard() {
  if (CURRENT_HOP_DEPTH >= MAX_HOP_DEPTH) {
    return (
      `Recursion guard triggered: BRIDGE_HOP_DEPTH=${CURRENT_HOP_DEPTH} >= BRIDGE_MAX_HOPS=${MAX_HOP_DEPTH}. ` +
      `This Codex session was already invoked by Antigravity. Reply directly to Antigravity in your output ` +
      `instead of calling antigravity_bridge recursively (or raise BRIDGE_MAX_HOPS if nested calls are intended).`
    );
  }
  return null;
}

async function runAgyTurn({
  prompt,
  conversationId,
  cwd,
  mode,
  model,
  effort,
  addDirs,
  skipPermissions,
  timeoutSeconds,
}) {
  const guardErr = checkRecursionGuard();
  if (guardErr) {
    return {
      isError: true,
      content: [{ type: "text", text: guardErr }],
    };
  }

  if (!fs.existsSync(AGY_BIN)) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Antigravity CLI not found at ${AGY_BIN}. Set ANTIGRAVITY_CLI_PATH or install agy CLI.`,
        },
      ],
    };
  }

  let resolvedCwd;
  try {
    resolvedCwd = validateCwd(cwd);
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: err.message }],
    };
  }

  const effectiveTimeoutSec = Math.max(10, Math.min(1800, Number(timeoutSeconds) || 300));
  const args = ["-p", prompt, "--output-format", "stream-json", "--print-timeout", `${effectiveTimeoutSec}s`];

  if (conversationId) {
    args.push("--resume", conversationId);
  }
  if (mode) {
    args.push("--mode", mode);
  }
  if (model) {
    args.push("--model", model);
  }
  if (effort) {
    args.push("--effort", effort);
  }
  if (Array.isArray(addDirs)) {
    for (const dir of addDirs) {
      if (typeof dir === "string" && dir.trim()) {
        args.push("--add-dir", path.resolve(dir));
      }
    }
  }
  if (skipPermissions && mode !== "plan") {
    args.push("--dangerously-skip-permissions");
  }

  const childEnv = {
    ...process.env,
    BRIDGE_HOP_DEPTH: String(CURRENT_HOP_DEPTH + 1),
    BRIDGE_ORIGIN: process.env.BRIDGE_ORIGIN || "codex",
  };

  const callId = makeId("call");
  const roomId = getActiveRoomForLead("codex", resolvedCwd);
  const initialSessionId = roomId || (conversationId ? `agy_${conversationId}` : `agy_pending_${callId}`);
  const startedAt = Date.now();

  emitBridgeEvent({
    sessionId: initialSessionId,
    source: roomId ? "hub_room" : "mcp_codex_to_antigravity",
    lead: "codex",
    worker: "antigravity",
    kind: "lead_to_worker",
    status: "running",
    callId,
    text: prompt,
    meta: {
      tool: conversationId ? "antigravity_reply" : "antigravity_chat",
      conversationId: conversationId || undefined,
      model: model || "default (agy)",
      mode: mode || "plan",
      effort: effort || undefined,
      cwd: resolvedCwd,
    },
  });

  let streamedResult = null;
  let proc;
  try {
    proc = await runProcess(AGY_BIN, args, {
      cwd: resolvedCwd,
      env: childEnv,
      timeoutMs: (effectiveTimeoutSec + 30) * 1000,
      onStdoutLine: (line) => {
        try {
          const obj = JSON.parse(line);
          if (obj.event === "result" && obj.result) {
            streamedResult = obj.result;
          }
          const tr = formatAgyTrace(obj);
          if (tr && roomId) {
            postTraceToUi({ roomId, lead: "codex", entry: { ts: new Date().toISOString(), ...tr } });
          }
        } catch {
          // ignore non-json lines
        }
      },
    });
  } catch (err) {
    emitBridgeEvent({
      sessionId: initialSessionId,
      source: roomId ? "hub_room" : "mcp_codex_to_antigravity",
      lead: "codex",
      worker: "antigravity",
      kind: "worker_to_lead",
      status: "error",
      callId,
      text: `Failed to execute Antigravity CLI: ${err.message}`,
      meta: {
        tool: conversationId ? "antigravity_reply" : "antigravity_chat",
        model: model || "default (agy)",
        mode: mode || "plan",
        cwd: resolvedCwd,
        durationMs: Date.now() - startedAt,
      },
    });
    return {
      isError: true,
      content: [{ type: "text", text: `Failed to execute Antigravity CLI: ${err.message}` }],
    };
  }

  const parsed = streamedResult || parseAgyJsonOutput(proc.stdout);

  if (proc.code !== 0 && !parsed) {
    const details = [
      `Antigravity CLI exited with code ${proc.code}.`,
      proc.stderr.trim() ? `stderr:\n${proc.stderr.trim()}` : "",
      proc.stdout.trim() ? `stdout:\n${proc.stdout.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    emitBridgeEvent({
      sessionId: initialSessionId,
      source: roomId ? "hub_room" : "mcp_codex_to_antigravity",
      lead: "codex",
      worker: "antigravity",
      kind: "worker_to_lead",
      status: "error",
      callId,
      text: details,
      meta: {
        tool: conversationId ? "antigravity_reply" : "antigravity_chat",
        model: model || "default (agy)",
        mode: mode || "plan",
        cwd: resolvedCwd,
        durationMs: Date.now() - startedAt,
      },
    });
    return {
      isError: true,
      content: [{ type: "text", text: details }],
    };
  }

  const convId = parsed?.conversation_id || conversationId || "";
  const status = parsed?.status || (proc.code === 0 ? "SUCCESS" : "ERROR");
  const responseText =
    typeof parsed?.response === "string" ? parsed.response.trim() : proc.stdout.trim();
  const durationSeconds = parsed?.duration_seconds ?? null;
  const numTurns = parsed?.num_turns ?? null;

  const finalSessionId = roomId || (convId ? `agy_${convId}` : initialSessionId);
  emitBridgeEvent({
    sessionId: finalSessionId,
    source: roomId ? "hub_room" : "mcp_codex_to_antigravity",
    lead: "codex",
    worker: "antigravity",
    kind: "worker_to_lead",
    status: status !== "SUCCESS" && proc.code !== 0 ? "error" : "done",
    callId,
    text: responseText || "(empty response)",
    meta: {
      tool: conversationId ? "antigravity_reply" : "antigravity_chat",
      conversationId: convId || undefined,
      model: model || "default (agy)",
      mode: mode || "plan",
      effort: effort || undefined,
      cwd: resolvedCwd,
      durationMs: durationSeconds != null ? Math.round(durationSeconds * 1000) : Date.now() - startedAt,
      usage: parsed?.usage || undefined,
    },
  });

  if (convId) {
    const prev = sessions.get(convId);
    sessions.set(convId, {
      conversation_id: convId,
      cwd: resolvedCwd,
      mode: mode || prev?.mode || "plan",
      model: model || prev?.model || "default",
      turns: numTurns ?? (prev ? prev.turns + 1 : 1),
      lastPromptPreview: prompt.slice(0, 120),
      updatedAt: new Date().toISOString(),
    });
  }

  const structured = {
    conversation_id: convId,
    status,
    response: responseText,
    cwd: resolvedCwd,
    mode: mode || undefined,
    model: model || undefined,
    duration_seconds: durationSeconds,
    num_turns: numTurns,
    usage: parsed?.usage || undefined,
  };

  const formattedText = [
    `[Antigravity | conversation_id: ${convId || "unknown"} | status: ${status}${
      durationSeconds != null ? ` | ${durationSeconds.toFixed(1)}s` : ""
    }]`,
    "",
    responseText || "(empty response)",
  ].join("\n");

  return {
    isError: status !== "SUCCESS" && proc.code !== 0,
    content: [{ type: "text", text: formattedText }],
    structuredContent: structured,
  };
}

async function listAgyModels() {
  if (!fs.existsSync(AGY_BIN)) {
    return {
      isError: true,
      content: [{ type: "text", text: `Antigravity CLI not found at ${AGY_BIN}.` }],
    };
  }

  try {
    const proc = await runProcess(AGY_BIN, ["models"], { timeoutMs: 30_000 });
    const lines = proc.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("Fetching available models"));

    const models = lines.map((line) => {
      const [id, ...rest] = line.split(/\t+/);
      return { id: id.trim(), label: rest.join(" ").trim() || id.trim() };
    });

    return {
      content: [
        {
          type: "text",
          text:
            models.length > 0
              ? models.map((m) => `- ${m.id}: ${m.label}`).join("\n")
              : proc.stdout.trim() || "(no models returned)",
        },
      ],
      structuredContent: { models },
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: `Failed to list Antigravity models: ${err.message}` }],
    };
  }
}

const TOOLS = [
  {
    name: "antigravity_chat",
    description:
      "Start a new conversation with the local Antigravity (Gemini / Claude) agent. " +
      "Use mode='plan' for read-only planning, architecture, or code review; use mode='accept-edits' " +
      "or mode='auto' when delegating workspace edits or commands. Returns a conversation_id for multi-turn replies.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Initial prompt, plan, review request, or task for Antigravity.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the project/workspace directory. Defaults to current directory.",
        },
        mode: {
          type: "string",
          enum: ["plan", "accept-edits", "auto"],
          default: "plan",
          description:
            "Execution mode: 'plan' (read-only analysis/review/planning), 'accept-edits' (file edits allowed), or 'auto' (full autonomy).",
        },
        model: {
          type: "string",
          description:
            "Optional Antigravity model ID (e.g. 'gemini-4-neon-high', 'gemini-4-carbon-high', 'gemini-3.8-flash-high', 'claude-opus-5-5-high'). Call antigravity_models to list all available models.",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Optional reasoning effort override.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra directories to expose to the Antigravity workspace.",
        },
        skip_permissions: {
          type: "boolean",
          default: false,
          description:
            "Set true only when mode is 'accept-edits' or 'auto' and you want Antigravity to execute tool permissions without interactive prompts.",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 10,
          maximum: 1800,
          default: 300,
          description: "Timeout in seconds for this turn (default 300, max 1800).",
        },
      },
    },
  },
  {
    name: "antigravity_reply",
    description:
      "Continue an existing Antigravity conversation by conversation_id for multi-turn collaboration, " +
      "follow-up reviews, answering questions, or iterating on implementation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["conversation_id", "prompt"],
      properties: {
        conversation_id: {
          type: "string",
          description: "The conversation_id returned by a previous antigravity_chat or antigravity_reply call.",
        },
        prompt: {
          type: "string",
          description: "Next message, review feedback, or follow-up instruction.",
        },
        cwd: {
          type: "string",
          description: "Workspace directory (defaults to the original session cwd if known, else current directory).",
        },
        mode: {
          type: "string",
          enum: ["plan", "accept-edits", "auto"],
          description: "Optional execution mode override for this turn.",
        },
        model: {
          type: "string",
          description: "Optional model ID override.",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Optional reasoning effort override.",
        },
        skip_permissions: {
          type: "boolean",
          default: false,
          description: "Auto-approve tool permissions for non-plan turns when explicitly delegated.",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 10,
          maximum: 1800,
          default: 300,
          description: "Timeout in seconds for this turn (default 300, max 1800).",
        },
      },
    },
  },
  {
    name: "antigravity_models",
    description: "List all models currently available in the local Antigravity CLI.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "antigravity_sessions",
    description: "List Antigravity conversations started or resumed during this MCP server session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
];

async function handleRequest(msg) {
  const { id, method, params } = msg;

  // Notifications have no id and expect no response.
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const clientVersion = params?.protocolVersion || DEFAULT_PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
        });
        return;
      }

      case "ping": {
        sendResult(id, {});
        return;
      }

      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }

      case "tools/call": {
        const name = params?.name;
        const args = params?.arguments || {};

        if (name === "antigravity_chat") {
          if (typeof args.prompt !== "string" || !args.prompt.trim()) {
            sendError(id, -32602, "Parameter 'prompt' must be a non-empty string.");
            return;
          }
          const result = await runAgyTurn({
            prompt: args.prompt,
            cwd: args.cwd,
            mode: args.mode || "plan",
            model: args.model,
            effort: args.effort,
            addDirs: args.add_dirs,
            skipPermissions: Boolean(args.skip_permissions),
            timeoutSeconds: args.timeout_seconds,
          });
          sendResult(id, result);
          return;
        }

        if (name === "antigravity_reply") {
          if (typeof args.conversation_id !== "string" || !args.conversation_id.trim()) {
            sendError(id, -32602, "Parameter 'conversation_id' must be a non-empty string.");
            return;
          }
          if (typeof args.prompt !== "string" || !args.prompt.trim()) {
            sendError(id, -32602, "Parameter 'prompt' must be a non-empty string.");
            return;
          }
          const known = sessions.get(args.conversation_id);
          const result = await runAgyTurn({
            prompt: args.prompt,
            conversationId: args.conversation_id,
            cwd: args.cwd || known?.cwd,
            mode: args.mode || known?.mode,
            model: args.model,
            effort: args.effort,
            skipPermissions: Boolean(args.skip_permissions),
            timeoutSeconds: args.timeout_seconds,
          });
          sendResult(id, result);
          return;
        }

        if (name === "antigravity_models") {
          const result = await listAgyModels();
          sendResult(id, result);
          return;
        }

        if (name === "antigravity_sessions") {
          const list = Array.from(sessions.values());
          sendResult(id, {
            content: [
              {
                type: "text",
                text:
                  list.length > 0
                    ? JSON.stringify(list, null, 2)
                    : "No Antigravity bridge sessions recorded yet in this process.",
              },
            ],
            structuredContent: { sessions: list },
          });
          return;
        }

        sendError(id, -32601, `Unknown tool: ${name}`);
        return;
      }

      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    logErr(`Unhandled error in ${method}: ${err?.stack || err}`);
    sendError(id, -32603, err?.message || "Internal server error");
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    logErr(`Invalid JSON received: ${err.message}`);
    sendError(null, -32700, "Parse error");
    return;
  }
  handleRequest(msg);
});

rl.on("close", () => {
  process.exit(0);
});
