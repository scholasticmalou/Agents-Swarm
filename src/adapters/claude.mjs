import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UI_PORT } from "../store.mjs";
import { findOnPath, getNpmGlobalNodeModulesDirs, resolveNodeExe, runQuickCmd, summarizeToolParams } from "./utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const SWARM_MCP_SCRIPT = path.join(PROJECT_ROOT, "src", "mcp", "swarm-mcp-server.mjs");
const MCP_TMP_DIR = path.join(os.tmpdir(), "agents-swarm-claude-mcp");

function resolveClaudeBinary(customPath = "") {
  if (customPath && fs.existsSync(customPath)) return customPath;
  if (process.env.CLAUDE_CLI_PATH && fs.existsSync(process.env.CLAUDE_CLI_PATH)) return process.env.CLAUDE_CLI_PATH;

  // Prefer native claude.exe / bin inside global npm @anthropic-ai/claude-code
  for (const nm of getNpmGlobalNodeModulesDirs()) {
    const exe = path.join(nm, "@anthropic-ai", "claude-code", "bin", process.platform === "win32" ? "claude.exe" : "claude");
    if (fs.existsSync(exe)) return exe;
  }
  const onPath = findOnPath(process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"]);
  if (onPath) return onPath;
  const localBin = path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");
  if (fs.existsSync(localBin)) return localBin;
  return "";
}

function readClaudeCatalog() {
  const models = [];
  const seen = new Set();
  const add = (id, label) => {
    const clean = String(id || "").trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    models.push({ id: clean, label: label || clean });
  };

  let defaultModel = "";
  try {
    const settingsPath = path.join(os.homedir(), ".claude", "settings.json");
    if (fs.existsSync(settingsPath)) {
      const cfg = JSON.parse(fs.readFileSync(settingsPath, "utf8")) || {};
      if (cfg.model) {
        defaultModel = cfg.model;
        add(cfg.model, `${cfg.model} (default)`);
      }
      if (Array.isArray(cfg.availableModels)) {
        for (const m of cfg.availableModels) add(typeof m === "string" ? m : m?.id, m?.label);
      }
      const env = cfg.env || {};
      if (env.ANTHROPIC_MODEL) {
        if (!defaultModel) defaultModel = env.ANTHROPIC_MODEL;
        add(env.ANTHROPIC_MODEL, `${env.ANTHROPIC_MODEL} (default)`);
      }
      if (env.ANTHROPIC_DEFAULT_OPUS_MODEL) add(env.ANTHROPIC_DEFAULT_OPUS_MODEL, `${env.ANTHROPIC_DEFAULT_OPUS_MODEL} (Opus)`);
      if (env.ANTHROPIC_DEFAULT_SONNET_MODEL) add(env.ANTHROPIC_DEFAULT_SONNET_MODEL, `${env.ANTHROPIC_DEFAULT_SONNET_MODEL} (Sonnet)`);
      if (env.ANTHROPIC_DEFAULT_HAIKU_MODEL) add(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, `${env.ANTHROPIC_DEFAULT_HAIKU_MODEL} (Haiku)`);
    }
  } catch {
    // ignore
  }

  // Always offer standard Claude CLI aliases as fallback options
  add("sonnet", "Claude Sonnet (alias)");
  add("opus", "Claude Opus (alias)");
  add("haiku", "Claude Haiku (alias)");
  return { defaultModel: defaultModel || "sonnet", models };
}

function writeClaudeMcpConfig({ roomId, cwd }) {
  fs.mkdirSync(MCP_TMP_DIR, { recursive: true });
  const nodeExe = resolveNodeExe();
  const cfg = {
    mcpServers: {
      swarm_orchestrator: {
        command: nodeExe,
        args: [SWARM_MCP_SCRIPT],
        env: {
          BRIDGE_ROOM_ID: roomId || "global",
          BRIDGE_ORIGIN: "claude",
          AGENTS_SWARM_PORT: String(UI_PORT),
          ...(process.env.AGENTS_SWARM_DATA_DIR ? { AGENTS_SWARM_DATA_DIR: process.env.AGENTS_SWARM_DATA_DIR } : {}),
        },
        cwd,
      },
    },
  };
  const fp = path.join(MCP_TMP_DIR, `mcp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.json`);
  fs.writeFileSync(fp, JSON.stringify(cfg, null, 2), "utf8");
  return fp;
}

export function formatClaudeStreamEvent(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.type === "system" && obj.subtype === "init") {
    return { phase: "init", state: "done", label: `Claude 原生会话 (${obj.model || "default"})`, detail: obj.session_id || "" };
  }
  if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
    for (const blk of obj.message.content) {
      if (blk?.type === "tool_use") {
        return { phase: "tool", state: "running", label: `Claude · ${blk.name || "tool"}`, detail: summarizeToolParams(blk.input) };
      }
      if (blk?.type === "thinking" && blk.thinking) {
        return { phase: "think", state: "running", label: "深度思考", detail: String(blk.thinking).slice(0, 90) };
      }
    }
  }
  if (obj.type === "result") {
    const dur = obj.duration_ms != null ? `${(obj.duration_ms / 1000).toFixed(1)}s` : "";
    return {
      phase: "response",
      state: obj.is_error ? "error" : "done",
      label: obj.is_error ? "Claude 执行出错" : `响应完成 (${dur})`,
      detail: String(obj.result || "").slice(0, 90),
    };
  }
  return null;
}

export const claudeAdapter = {
  id: "claude",
  displayName: "Claude",
  engineName: "Claude Code",
  order: 40,
  iconUrl: "/icon_assets/claude-spark.svg",
  accentColor: "#f59e0b",
  supportsEffort: true,
  efforts: ["low", "medium", "high"],
  mcpMode: "dynamic",
  capabilities: "长程代码工程、深度重构、架构审阅与复杂工具编排",

  readCatalog: readClaudeCatalog,

  resolveBinary(customPath = "") {
    const bin = resolveClaudeBinary(customPath);
    return { found: Boolean(bin), binaryPath: bin };
  },

  async probe(customPath = "") {
    const bin = resolveClaudeBinary(customPath);
    const cat = readClaudeCatalog();
    if (!bin) {
      return {
        installed: false,
        binaryPath: "",
        state: "not_installed",
        version: "",
        defaultModel: cat.defaultModel,
        defaultEffort: "",
        modelCount: cat.models.length,
        models: cat.models,
        error: "未在 PATH 或全局 npm 中检测到 claude CLI",
        checkedAt: new Date().toISOString(),
      };
    }
    const verRes = await runQuickCmd(bin, ["--version"], { timeoutMs: 10_000 });
    const version = (verRes.stdout || "").trim().split(/\r?\n/)[0] || "";
    return {
      installed: true,
      binaryPath: bin,
      state: verRes.ok ? "ready" : "error",
      version,
      defaultModel: cat.defaultModel,
      defaultEffort: "",
      mcpRegistered: true,
      modelCount: cat.models.length,
      models: cat.models,
      error: verRes.ok ? "" : verRes.stderr || "claude 启动检查失败",
      checkedAt: new Date().toISOString(),
    };
  },

  buildLeadSpawn({ prompt, cwd, sessionId, model, effort, writeMode, disableCollaboration = false, roomId, customPath = "" }) {
    const bin = resolveClaudeBinary(customPath);
    const permMode = writeMode ? "acceptEdits" : "plan";
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", permMode];
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (writeMode) args.push("--dangerously-skip-permissions");
    if (!disableCollaboration && fs.existsSync(SWARM_MCP_SCRIPT)) {
      const mcpCfgPath = writeClaudeMcpConfig({ roomId, cwd });
      args.push("--mcp-config", mcpCfgPath);
    }

    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    return {
      command: isWinBatch ? "cmd.exe" : bin,
      args: isWinBatch ? ["/c", bin, ...args] : args,
      cwd,
      env: { ...process.env, BRIDGE_ROOM_ID: roomId, BRIDGE_HOP_DEPTH: "0" },
      mode: permMode,
    };
  },

  buildWorkerSpawn({ prompt, cwd, sessionId, model, effort, writeMode, roomId, customPath = "" }) {
    const bin = resolveClaudeBinary(customPath);
    const permMode = writeMode ? "acceptEdits" : "plan";
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", permMode, "--strict-mcp-config"];
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (writeMode) args.push("--dangerously-skip-permissions");

    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    return {
      command: isWinBatch ? "cmd.exe" : bin,
      args: isWinBatch ? ["/c", bin, ...args] : args,
      cwd,
      env: { ...process.env, BRIDGE_HOP_DEPTH: "2", BRIDGE_ROOM_ID: roomId },
      mode: permMode,
    };
  },

  parseStreamLine(line) {
    try {
      const obj = JSON.parse(line);
      const out = { raw: obj };
      if (obj.session_id) out.sessionId = obj.session_id;
      if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
        const textParts = obj.message.content.filter((b) => b?.type === "text" && b.text).map((b) => b.text);
        if (textParts.length) out.agentText = textParts.join("\n");
      }
      if (obj.type === "result") {
        if (typeof obj.result === "string" && obj.result) out.agentText = obj.result;
        if (obj.is_error) out.errorMessage = obj.result || "Claude 执行失败";
        out.turnCompleted = true;
        if (obj.usage) {
          out.usage = {
            input_tokens: Number(obj.usage.input_tokens || 0),
            output_tokens: Number(obj.usage.output_tokens || 0),
            cache_read_tokens: Number(obj.usage.cache_read_input_tokens || 0),
            total_tokens:
              Number(obj.usage.input_tokens || 0) +
              Number(obj.usage.output_tokens || 0) +
              Number(obj.usage.cache_read_input_tokens || 0),
          };
        }
      }
      const trace = formatClaudeStreamEvent(obj);
      if (trace) out.trace = trace;
      return out;
    } catch {
      return null;
    }
  },
};

export default claudeAdapter;
