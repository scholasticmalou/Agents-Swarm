import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UI_PORT } from "../store.mjs";
import { findOnPath, getNpmGlobalNodeModulesDirs, resolveNodeExe, runQuickCmd, summarizeToolParams } from "./utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const SWARM_MCP_SCRIPT = path.join(PROJECT_ROOT, "src", "mcp", "swarm-mcp-server.mjs");

function checkGrokSwarmMcpRegistered() {
  try {
    const cfgPath = path.join(os.homedir(), ".grok", "config.toml");
    if (!fs.existsSync(cfgPath)) return false;
    const raw = fs.readFileSync(cfgPath, "utf8");
    return /swarm[-_]orchestrator|swarm-mcp-server\.mjs/i.test(raw);
  } catch {
    return false;
  }
}

function resolveGrokEntry(customPath = "") {
  if (customPath && fs.existsSync(customPath)) {
    return { found: true, binaryPath: customPath, useNode: /\.(js|mjs|cjs)$/i.test(customPath) || !path.extname(customPath) };
  }
  if (process.env.GROK_CLI_PATH && fs.existsSync(process.env.GROK_CLI_PATH)) {
    const p = process.env.GROK_CLI_PATH;
    return { found: true, binaryPath: p, useNode: /\.(js|mjs|cjs)$/i.test(p) || !path.extname(p) };
  }
  for (const nm of getNpmGlobalNodeModulesDirs()) {
    const entry = path.join(nm, "@xai-official", "grok", "bin", "grok");
    if (fs.existsSync(entry)) return { found: true, binaryPath: entry, useNode: true };
  }
  const onPath = findOnPath(process.platform === "win32" ? ["grok.exe", "grok.cmd", "grok"] : ["grok"]);
  if (onPath) return { found: true, binaryPath: onPath, useNode: false };
  return { found: false, binaryPath: "", useNode: false };
}

function parseGrokModelsOutput(stdout) {
  const models = [];
  let defaultModel = "";
  const seen = new Set();
  for (const raw of String(stdout || "").split(/\r?\n/)) {
    const line = raw.trim();
    const defMatch = line.match(/^Default model:\s*(\S+)/i);
    if (defMatch) {
      defaultModel = defMatch[1].trim();
      continue;
    }
    const itemMatch = line.match(/^[-*]\s+([a-zA-Z0-9._:/-]+)(?:\s+\(([^)]+)\))?/);
    if (itemMatch) {
      const id = itemMatch[1].trim();
      const note = itemMatch[2] ? ` (${itemMatch[2]})` : "";
      if (!seen.has(id)) {
        seen.add(id);
        models.push({ id, label: `${id}${note}` });
      }
      if (line.startsWith("*") && !defaultModel) defaultModel = id;
    }
  }
  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({ id: defaultModel, label: `${defaultModel} (default)` });
  }
  return { defaultModel, models };
}

export function formatGrokStreamEvent(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.type === "session" || obj.type === "init") {
    return { phase: "init", state: "done", label: "Grok 原生会话已建立", detail: obj.session_id || obj.sessionId || "" };
  }
  if (obj.type === "tool_use" || obj.type === "tool_call") {
    return { phase: "tool", state: "running", label: `Grok · ${obj.name || obj.tool || "tool"}`, detail: summarizeToolParams(obj.input || obj.arguments) };
  }
  if (obj.type === "tool_result") {
    return { phase: "tool", state: obj.is_error ? "error" : "done", label: `Grok · ${obj.name || "tool"}`, detail: obj.is_error ? "error" : "完成" };
  }
  if (obj.type === "thinking" && obj.text) {
    return { phase: "think", state: "running", label: "深度推理", detail: String(obj.text).slice(0, 90) };
  }
  if (obj.type === "result" || obj.type === "final") {
    return { phase: "response", state: "done", label: "生成回复", detail: String(obj.result || obj.text || obj.content || "").slice(0, 90) };
  }
  return null;
}

export const grokAdapter = {
  id: "grok",
  displayName: "Grok",
  engineName: "Grok Build",
  order: 50,
  iconUrl: "/icon_assets/grok-orbit.svg",
  accentColor: "#ec4899",
  supportsEffort: true,
  efforts: ["low", "medium", "high"],
  mcpMode: "register",
  capabilities: "高速推理、多视角辩论与代码审查（xAI Grok CLI）",

  resolveBinary(customPath = "") {
    const res = resolveGrokEntry(customPath);
    return { found: res.found, binaryPath: res.binaryPath };
  },

  async ensureMcp(customPath = "") {
    const res = resolveGrokEntry(customPath);
    if (!res.found) return { ok: false, error: "未检测到 grok CLI" };
    if (!fs.existsSync(SWARM_MCP_SCRIPT)) return { ok: false, error: `缺少 MCP 脚本: ${SWARM_MCP_SCRIPT}` };
    const cmd = res.useNode ? resolveNodeExe() : res.binaryPath;
    const prefix = res.useNode ? [res.binaryPath] : [];
    const nodeExe = resolveNodeExe();
    const args = [...prefix, "mcp", "add", "-s", "user", "-e", `AGENTS_SWARM_PORT=${UI_PORT}`];
    if (process.env.AGENTS_SWARM_DATA_DIR) {
      args.push("-e", `AGENTS_SWARM_DATA_DIR=${process.env.AGENTS_SWARM_DATA_DIR}`);
    }
    args.push("swarm_orchestrator", "--", nodeExe, SWARM_MCP_SCRIPT);
    const r = await runQuickCmd(cmd, args, { timeoutMs: 15_000 });
    return {
      ok: r.ok,
      message: r.ok ? "已通过 grok mcp add 自动注册 swarm_orchestrator" : (r.stderr || r.stdout || "grok mcp add 失败"),
    };
  },

  async probe(customPath = "") {
    const res = resolveGrokEntry(customPath);
    if (!res.found) {
      return {
        installed: false,
        binaryPath: "",
        state: "not_installed",
        version: "",
        defaultModel: "",
        defaultEffort: "",
        mcpRegistered: false,
        mcpMode: "register",
        modelCount: 0,
        models: [],
        error: "未在 PATH 或全局 npm 中检测到 grok CLI",
        checkedAt: new Date().toISOString(),
      };
    }
    const cmd = res.useNode ? resolveNodeExe() : res.binaryPath;
    const prefix = res.useNode ? [res.binaryPath] : [];
    const [verRes, modRes] = await Promise.all([
      runQuickCmd(cmd, [...prefix, "--version"], { timeoutMs: 10_000 }),
      runQuickCmd(cmd, [...prefix, "models"], { timeoutMs: 15_000 }),
    ]);
    const version = (verRes.stdout || "").trim().split(/\r?\n/)[0] || "";
    const parsed = parseGrokModelsOutput(modRes.stdout);
    return {
      installed: true,
      binaryPath: res.binaryPath,
      state: verRes.ok ? "ready" : "error",
      version,
      defaultModel: parsed.defaultModel,
      defaultEffort: "",
      mcpRegistered: checkGrokSwarmMcpRegistered(),
      mcpMode: "register",
      modelCount: parsed.models.length,
      models: parsed.models,
      error: verRes.ok ? "" : verRes.stderr || "grok 启动检查失败",
      checkedAt: new Date().toISOString(),
    };
  },

  buildLeadSpawn({ prompt, cwd, sessionId, model, effort, writeMode, roomId, customPath = "" }) {
    const res = resolveGrokEntry(customPath);
    const permMode = writeMode ? "acceptEdits" : "plan";
    const args = [];
    if (res.useNode) args.push(res.binaryPath);
    args.push("-p", prompt, "--output-format", "streaming-json", "--cwd", cwd, "--permission-mode", permMode);
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("-m", model);
    if (effort) args.push("--effort", effort);
    if (writeMode) args.push("--always-approve");

    const cmd = res.useNode ? resolveNodeExe() : res.binaryPath;
    const isWinBatch = !res.useNode && process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    return {
      command: isWinBatch ? "cmd.exe" : cmd,
      args: isWinBatch ? ["/c", cmd, ...args] : args,
      cwd,
      env: { ...process.env, BRIDGE_ROOM_ID: roomId, BRIDGE_HOP_DEPTH: "0" },
      mode: permMode,
    };
  },

  buildWorkerSpawn({ prompt, cwd, sessionId, model, effort, writeMode, roomId, customPath = "" }) {
    const res = resolveGrokEntry(customPath);
    const permMode = writeMode ? "acceptEdits" : "plan";
    const args = [];
    if (res.useNode) args.push(res.binaryPath);
    args.push("-p", prompt, "--output-format", "streaming-json", "--cwd", cwd, "--permission-mode", permMode, "--no-subagents");
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("-m", model);
    if (effort) args.push("--effort", effort);
    if (writeMode) args.push("--always-approve");

    const cmd = res.useNode ? resolveNodeExe() : res.binaryPath;
    const isWinBatch = !res.useNode && process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    return {
      command: isWinBatch ? "cmd.exe" : cmd,
      args: isWinBatch ? ["/c", cmd, ...args] : args,
      cwd,
      env: { ...process.env, BRIDGE_HOP_DEPTH: "2", BRIDGE_ROOM_ID: roomId },
      mode: permMode,
    };
  },

  parseStreamLine(line) {
    try {
      const obj = JSON.parse(line);
      const out = { raw: obj };
      if (obj.session_id || obj.sessionId) out.sessionId = obj.session_id || obj.sessionId;
      if (obj.type === "assistant" && typeof obj.content === "string") out.agentText = obj.content;
      if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
        const txt = obj.message.content.filter((b) => b?.type === "text" && b.text).map((b) => b.text).join("\n");
        if (txt) out.agentText = txt;
      }
      if (obj.type === "text" && obj.text) out.agentText = obj.text;
      if (obj.type === "result" || obj.type === "final") {
        const txt = obj.result || obj.text || obj.content || obj.response;
        if (typeof txt === "string" && txt) out.agentText = txt;
        if (obj.is_error || obj.error) out.errorMessage = String(obj.error || obj.result || "Grok 执行失败");
        out.turnCompleted = true;
        if (obj.usage) {
          out.usage = {
            input_tokens: Number(obj.usage.input_tokens || obj.usage.prompt_tokens || 0),
            output_tokens: Number(obj.usage.output_tokens || obj.usage.completion_tokens || 0),
            total_tokens: Number(obj.usage.total_tokens || 0),
          };
        }
      }
      const trace = formatGrokStreamEvent(obj);
      if (trace) out.trace = trace;
      return out;
    } catch {
      return null;
    }
  },
};

export default grokAdapter;
