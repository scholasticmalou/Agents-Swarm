import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UI_PORT } from "../store.mjs";
import { findOnPath, resolveNodeExe, runQuickCmd, summarizeToolParams } from "./utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const SWARM_MCP_SCRIPT = path.join(PROJECT_ROOT, "src", "mcp", "swarm-mcp-server.mjs");

function checkAgySwarmMcpRegistered() {
  const geminiCfgDir = path.join(os.homedir(), ".gemini", "config");
  const candidates = [
    path.join(geminiCfgDir, "mcp_config.json"),
    path.join(os.homedir(), ".gemini", "antigravity-ide", "mcp_config.json"),
  ];
  const pluginsDir = path.join(geminiCfgDir, "plugins");
  try {
    if (fs.existsSync(pluginsDir)) {
      for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          candidates.push(path.join(pluginsDir, ent.name, "mcp_config.json"));
        }
      }
    }
  } catch {
    // ignore
  }
  for (const fp of candidates) {
    try {
      if (!fs.existsSync(fp)) continue;
      const raw = fs.readFileSync(fp, "utf8");
      if (/swarm[-_]orchestrator|swarm-mcp-server\.mjs/i.test(raw)) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

function resolveAgyBinary(customPath = "") {
  if (customPath && fs.existsSync(customPath)) return customPath;
  if (process.env.ANTIGRAVITY_CLI_PATH && fs.existsSync(process.env.ANTIGRAVITY_CLI_PATH)) {
    return process.env.ANTIGRAVITY_CLI_PATH;
  }
  const homeBin = path.join(os.homedir(), ".gemini", "bin", process.platform === "win32" ? "agy.exe" : "agy");
  if (fs.existsSync(homeBin)) return homeBin;
  const agyAlt = path.join(os.homedir(), ".gemini", "antigravity", "bin", process.platform === "win32" ? "agy.exe" : "agy");
  if (fs.existsSync(agyAlt)) return agyAlt;
  const onPath = findOnPath(process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"]);
  return onPath || "";
}

export function formatAgyStreamEvent(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.event === "init") {
    return {
      phase: "init",
      state: "done",
      label: `初始化会话 (${obj.init?.model || "default"})`,
      detail: obj.init?.cwd || "",
    };
  }
  if (obj.event === "step_update" && obj.step_update) {
    const su = obj.step_update;
    if (su.step_type === "tool") {
      const tname = su.tool_name || su.tool_info?.name || "tool";
      const detail = summarizeToolParams(su.tool_info?.parameters);
      const st = su.state === "ERROR" ? "error" : su.state === "DONE" ? "done" : "running";
      const dur = su.duration_seconds != null ? ` (${su.duration_seconds.toFixed(1)}s)` : "";
      const errMsg = su.tool_info?.error?.message ? ` · ${su.tool_info.error.message.slice(0, 80)}` : "";
      const fullParts = [];
      if (su.tool_info?.parameters) {
        try { fullParts.push(JSON.stringify(su.tool_info.parameters, null, 2).slice(0, 3000)); } catch { /* ignore */ }
      }
      if (su.tool_info?.error?.message) fullParts.push(`ERROR: ${su.tool_info.error.message}`);
      return {
        itemId: su.step_id || su.id || `${tname}_${detail.slice(0, 24)}`,
        phase: "tool",
        state: st,
        label: `${tname}${dur}`,
        detail: `${detail}${errMsg}`.trim(),
        fullDetail: fullParts.join("\n\n") || detail,
      };
    }
    if (su.step_type === "agent_response" && su.state === "DONE") {
      const dur = su.duration_seconds != null ? `${su.duration_seconds.toFixed(1)}s` : "";
      const tok = su.usage?.total_tokens ? ` · ${su.usage.total_tokens} tok` : "";
      return {
        phase: "response",
        state: "done",
        label: `模型响应完成 (${dur}${tok})`,
        detail: "",
      };
    }
  }
  return null;
}

export const antigravityAdapter = {
  id: "antigravity",
  displayName: "Gemini",
  engineName: "Antigravity",
  order: 10,
  iconUrl: "/icon_assets/gemini-sparkle-official.svg",
  accentColor: "#67d5ff",
  supportsEffort: true,
  efforts: ["low", "medium", "high", "xhigh", "max"],
  mcpMode: "register",
  capabilities: "长上下文理解、多模态/架构设计与跨文件规划",

  resolveBinary(customPath = "") {
    const bin = resolveAgyBinary(customPath);
    return { found: Boolean(bin), binaryPath: bin };
  },

  async ensureMcp(customPath = "") {
    const bin = resolveAgyBinary(customPath);
    if (!bin) return { ok: false, error: "未检测到 agy 可执行文件" };
    if (!fs.existsSync(SWARM_MCP_SCRIPT)) return { ok: false, error: `缺少 MCP 脚本: ${SWARM_MCP_SCRIPT}` };
    const nodeExe = resolveNodeExe();
    const args = ["mcp", "add", "-e", `AGENTS_SWARM_PORT=${UI_PORT}`];
    if (process.env.AGENTS_SWARM_DATA_DIR) {
      args.push("-e", `AGENTS_SWARM_DATA_DIR=${process.env.AGENTS_SWARM_DATA_DIR}`);
    }
    args.push("swarm_orchestrator", nodeExe, SWARM_MCP_SCRIPT);
    const res = await runQuickCmd(bin, args, { timeoutMs: 15_000 });
    return {
      ok: res.ok,
      message: res.ok ? "已通过 agy mcp add 自动注册 swarm_orchestrator" : (res.stderr || res.stdout || "agy mcp add 失败"),
    };
  },

  async probe(customPath = "") {
    const bin = resolveAgyBinary(customPath);
    if (!bin) {
      return {
        installed: false,
        binaryPath: "",
        state: "not_installed",
        version: "",
        defaultModel: "",
        mcpRegistered: false,
        mcpMode: "register",
        modelCount: 0,
        models: [],
        error: "未在 PATH 或 ~/.gemini/bin 中检测到 agy CLI",
        checkedAt: new Date().toISOString(),
      };
    }
    const [verRes, modRes] = await Promise.all([
      runQuickCmd(bin, ["--version"], { timeoutMs: 10_000 }),
      runQuickCmd(bin, ["models"], { timeoutMs: 20_000 }),
    ]);
    const models = modRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("Fetching available models"))
      .map((line) => {
        const [id, ...rest] = line.split(/\t+/);
        return { id: id.trim(), label: rest.join(" ").trim() || id.trim() };
      });
    const version = (verRes.stdout || "").trim().split(/\r?\n/)[0] || "";
    const mcpRegistered = checkAgySwarmMcpRegistered();
    return {
      installed: true,
      binaryPath: bin,
      state: verRes.ok ? "ready" : "error",
      version,
      defaultModel: "",
      mcpRegistered,
      mcpMode: "register",
      modelCount: models.length,
      models,
      error: verRes.ok ? "" : verRes.stderr || "agy 启动检查失败",
      checkedAt: new Date().toISOString(),
    };
  },

  buildLeadSpawn({ prompt, cwd, sessionId, model, effort, writeMode, roomId, timeoutSec = 0, customPath = "" }) {
    const bin = resolveAgyBinary(customPath);
    const mode = writeMode ? "accept-edits" : "plan";
    // 0s = wait until turn completes (Lead may wait on deep 1vN workers + synthesis; user can abort anytime via UI)
    const args = ["-p", prompt, "--output-format", "stream-json", "--mode", mode, "--print-timeout", `${timeoutSec}s`];
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (writeMode) args.push("--dangerously-skip-permissions");
    return {
      command: bin,
      args,
      cwd,
      env: { ...process.env, BRIDGE_ROOM_ID: roomId },
      mode,
    };
  },

  buildWorkerSpawn({ prompt, cwd, sessionId, model, effort, writeMode, roomId, timeoutSec = 1800, customPath = "" }) {
    const bin = resolveAgyBinary(customPath);
    const mode = writeMode ? "accept-edits" : "plan";
    const args = ["-p", prompt, "--output-format", "stream-json", "--mode", mode, "--print-timeout", `${timeoutSec}s`];
    if (sessionId) args.push("--resume", sessionId);
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    if (writeMode) args.push("--dangerously-skip-permissions");
    return {
      command: bin,
      args,
      cwd,
      env: { ...process.env, BRIDGE_HOP_DEPTH: "2", BRIDGE_ROOM_ID: roomId },
      mode,
    };
  },

  parseStreamLine(line) {
    try {
      const obj = JSON.parse(line);
      const out = { raw: obj };
      if (obj.conversation_id) out.sessionId = obj.conversation_id;
      if (obj.event === "result" && obj.result) {
        out.finalResult = obj.result;
        if (obj.result.conversation_id) out.sessionId = obj.result.conversation_id;
      }
      const trace = formatAgyStreamEvent(obj);
      if (trace) out.trace = trace;
      return out;
    } catch {
      return null;
    }
  },
};

export default antigravityAdapter;
