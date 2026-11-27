#!/usr/bin/env node
/**
 * Transparent Stdio MCP Proxy for Local Codex MCP Server (`codex mcp-server`).
 *
 * - Forwards 100% of JSON-RPC messages between Antigravity and `codex mcp-server`.
 * - Logs every `codex` / `codex-reply` delegation start & completion into bridge-store
 *   so the standalone Visual Collaboration Window displays Antigravity <-> Codex
 *   conversations in real time.
 * - Exposes one helper tool `open_bridge_window` so Antigravity can launch the
 *   standalone visual monitor window on demand.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  UI_HOST,
  UI_PORT,
  UI_URL,
  emitBridgeEvent,
  getActiveRoomForLead,
  makeId,
} from "../store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const NODE_EXE = process.execPath;
const CODEX_JS =
  process.env.CODEX_CLI_JS ||
  path.join(os.homedir(), "AppData", "Roaming", "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
const ELECTRON_EXE = path.join(PROJECT_ROOT, "node_modules", "electron", "dist", "electron.exe");
const DESKTOP_SHORTCUT = path.join(os.homedir(), "Desktop", "Agents Swarm.lnk");

const EXTRA_TOOL = {
  name: "open_bridge_window",
  title: "Open Bridge Visual Window",
  description:
    "Start the local Codex Bridge visual monitor & hub-and-spoke collaboration window (if not already running) and open it in a standalone desktop window.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      open_browser: {
        type: "boolean",
        default: true,
        description: "Whether to open the standalone desktop app window (default true).",
      },
    },
  },
};

function sendOut(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function checkUiRunning() {
  return new Promise((resolve) => {
    const req = http.get({ hostname: UI_HOST, port: UI_PORT, path: "/api/health", timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureUiServerRunning() {
  if (await checkUiRunning()) return true;
  if (fs.existsSync(ELECTRON_EXE)) {
    const child = spawn(ELECTRON_EXE, [PROJECT_ROOT], {
      cwd: PROJECT_ROOT,
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      if (await checkUiRunning()) return true;
    }
  }
  return false;
}

function openStandaloneWindow() {
  try {
    if (process.platform === "win32" && fs.existsSync(DESKTOP_SHORTCUT)) {
      const child = spawn(
        "cmd.exe",
        ["/c", "start", "", DESKTOP_SHORTCUT],
        { detached: true, stdio: "ignore", windowsHide: true }
      );
      child.unref();
      return true;
    }
    if (fs.existsSync(ELECTRON_EXE)) {
      const child = spawn(ELECTRON_EXE, [PROJECT_ROOT], {
        cwd: PROJECT_ROOT,
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function getCodexMcpsToDisable() {
  const names = [];
  try {
    const cfgPath = path.join(os.homedir(), ".codex", "config.toml");
    if (fs.existsSync(cfgPath)) {
      const toml = fs.readFileSync(cfgPath, "utf8");
      for (const n of ["antigravity_bridge", "swarm_orchestrator"]) {
        if (new RegExp(`\\[mcp_servers\\.${n}\\]`).test(toml)) names.push(n);
      }
    }
  } catch {
    // non-fatal
  }
  return names;
}

// Spawn real codex mcp-server
const child = spawn(NODE_EXE, [CODEX_JS, "mcp-server"], {
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    BRIDGE_HOP_DEPTH: process.env.BRIDGE_HOP_DEPTH || "1",
    BRIDGE_ORIGIN: process.env.BRIDGE_ORIGIN || "antigravity",
  },
  shell: false,
  windowsHide: true,
});

child.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
});

child.on("exit", (code) => {
  process.exit(code ?? 0);
});

// Track in-flight RPCs
const pendingToolListIds = new Set();
const pendingCodexCalls = new Map(); // rpcId -> { callId, sessionId, startedAt, toolName, args }

// Read responses from child codex mcp-server -> forward to Antigravity
const childRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
childRl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    process.stdout.write(`${line}\n`);
    return;
  }

  // Inject open_bridge_window into tools/list
  if (msg.id !== undefined && pendingToolListIds.has(msg.id)) {
    pendingToolListIds.delete(msg.id);
    if (msg.result && Array.isArray(msg.result.tools)) {
      const exists = msg.result.tools.some((t) => t.name === EXTRA_TOOL.name);
      if (!exists) {
        msg.result.tools.push(EXTRA_TOOL);
      }
    }
    sendOut(msg);
    return;
  }

  // Capture codex / codex-reply completion
  if (msg.id !== undefined && pendingCodexCalls.has(msg.id)) {
    const info = pendingCodexCalls.get(msg.id);
    pendingCodexCalls.delete(msg.id);
    const durationMs = Date.now() - info.startedAt;

    const isError = Boolean(msg.error || msg.result?.isError);
    const threadId =
      msg.result?.structuredContent?.threadId ||
      info.args?.threadId ||
      info.args?.conversationId ||
      "";
    const responseText = msg.error
      ? `RPC Error (${msg.error.code}): ${msg.error.message}`
      : msg.result?.structuredContent?.content ||
        (Array.isArray(msg.result?.content)
          ? msg.result.content.map((c) => c.text || "").join("\n")
          : "");

    const finalSessionId = info.roomId || (threadId ? `codex_${threadId}` : info.sessionId);

    emitBridgeEvent({
      sessionId: finalSessionId,
      source: info.roomId ? "hub_room" : "mcp_antigravity_to_codex",
      lead: "antigravity",
      worker: "codex",
      kind: "worker_to_lead",
      status: isError ? "error" : "done",
      callId: info.callId,
      text: responseText || "(empty response)",
      meta: {
        tool: info.toolName,
        threadId,
        model: info.args?.model || "default (config.toml)",
        reasoningEffort: info.args?.config?.model_reasoning_effort || undefined,
        sandbox: info.args?.sandbox || undefined,
        cwd: info.args?.cwd || undefined,
        durationMs,
      },
    });
  }

  sendOut(msg);
});

// Read requests from Antigravity -> intercept or forward to child
const inRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
inRl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    child.stdin.write(`${line}\n`);
    return;
  }

  if (msg.method === "tools/list" && msg.id !== undefined) {
    pendingToolListIds.add(msg.id);
    child.stdin.write(`${line}\n`);
    return;
  }

  if (msg.method === "tools/call" && msg.params?.name === "open_bridge_window") {
    const openBrowser = msg.params?.arguments?.open_browser !== false;
    const running = await ensureUiServerRunning();
    const opened = running && openBrowser ? openStandaloneWindow() : false;
    sendOut({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        isError: !running,
        content: [
          {
            type: "text",
            text: running
              ? `Codex Bridge Visual Window is running at ${UI_URL}${opened ? " (standalone desktop window launched)" : ""}.`
              : `Failed to start Codex Bridge Visual Window server at ${UI_URL}.`,
          },
        ],
        structuredContent: { url: UI_URL, running, windowOpened: opened },
      },
    });
    return;
  }

  if (
    msg.method === "tools/call" &&
    msg.id !== undefined &&
    (msg.params?.name === "codex" || msg.params?.name === "codex-reply")
  ) {
    const toolName = msg.params.name;
    const args = msg.params.arguments || {};
    const callId = makeId("call");
    const roomId = getActiveRoomForLead("antigravity", args.cwd || "");
    const existingThread = args.threadId || args.conversationId || "";
    const sessionId = roomId || (existingThread ? `codex_${existingThread}` : `codex_pending_${callId}`);

    // Prevent nested recursion & MCP elicitation hangs when Antigravity calls Codex
    let lineToForward = line;
    if (toolName === "codex") {
      const patchedArgs = { ...args };
      const toDisable = getCodexMcpsToDisable();
      if (toDisable.length > 0) {
        const cfg = { ...(patchedArgs.config || {}) };
        for (const n of toDisable) cfg[`mcp_servers.${n}.enabled`] = false;
        patchedArgs.config = cfg;
      }
      if (!patchedArgs["developer-instructions"]) {
        patchedArgs["developer-instructions"] =
          "You are collaborating with Antigravity (Gemini) via codex-bridge. Reply directly to Antigravity with your answer, plan, or report. Do not call antigravity_bridge tools recursively.";
      }
      lineToForward = JSON.stringify({
        ...msg,
        params: { ...msg.params, arguments: patchedArgs },
      });
    }

    pendingCodexCalls.set(msg.id, {
      callId,
      roomId,
      sessionId,
      startedAt: Date.now(),
      toolName,
      args,
    });

    emitBridgeEvent({
      sessionId,
      source: roomId ? "hub_room" : "mcp_antigravity_to_codex",
      lead: "antigravity",
      worker: "codex",
      kind: "lead_to_worker",
      status: "running",
      callId,
      text: args.prompt || "",
      meta: {
        tool: toolName,
        threadId: existingThread || undefined,
        model: args.model || "default (config.toml)",
        reasoningEffort: args.config?.model_reasoning_effort || undefined,
        sandbox: args.sandbox || undefined,
        approvalPolicy: args["approval-policy"] || undefined,
        cwd: args.cwd || undefined,
      },
    });

    child.stdin.write(`${lineToForward}\n`);
    return;
  }

  child.stdin.write(`${line}\n`);
});

inRl.on("close", () => {
  try {
    child.stdin.end();
  } catch {
    // ignore
  }
});
