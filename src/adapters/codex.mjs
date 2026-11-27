import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UI_PORT } from "../store.mjs";
import { findOnPath, getNpmGlobalNodeModulesDirs, resolveNodeExe, runQuickCmd, summarizeToolParams } from "./utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const SWARM_MCP_SCRIPT = path.join(PROJECT_ROOT, "src", "mcp", "swarm-mcp-server.mjs");

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const CODEX_MODELS_CACHE_PATH = path.join(CODEX_HOME, "models_cache.json");
const CODEX_LEGACY_CATALOG_PATH = path.join(CODEX_HOME, "cc-switch-model-catalog.json");
const CODEX_CONFIG_PATH = path.join(CODEX_HOME, "config.toml");

function buildCodexSwarmMcpOverrideArgs(roomId) {
  if (!fs.existsSync(SWARM_MCP_SCRIPT)) return [];
  const nodeExe = resolveNodeExe();
  const args = [
    "-c", `mcp_servers.swarm_orchestrator.command=${JSON.stringify(nodeExe)}`,
    "-c", `mcp_servers.swarm_orchestrator.args=${JSON.stringify([SWARM_MCP_SCRIPT])}`,
    "-c", "mcp_servers.swarm_orchestrator.enabled=true",
    "-c", `mcp_servers.swarm_orchestrator.env.BRIDGE_ROOM_ID=${JSON.stringify(roomId || "global")}`,
    "-c", `mcp_servers.swarm_orchestrator.env.AGENTS_SWARM_PORT=${JSON.stringify(String(UI_PORT))}`,
  ];
  if (process.env.AGENTS_SWARM_DATA_DIR) {
    args.push("-c", `mcp_servers.swarm_orchestrator.env.AGENTS_SWARM_DATA_DIR=${JSON.stringify(process.env.AGENTS_SWARM_DATA_DIR)}`);
  }
  return args;
}

function findNativeCodexExe(codexPkgDir) {
  const exeName = process.platform === "win32" ? "codex.exe" : "codex";
  const archMap = {
    "win32-x64": ["codex-win32-x64", "x86_64-pc-windows-msvc"],
    "win32-arm64": ["codex-win32-arm64", "aarch64-pc-windows-msvc"],
    "darwin-arm64": ["codex-darwin-arm64", "aarch64-apple-darwin"],
    "darwin-x64": ["codex-darwin-x64", "x86_64-apple-darwin"],
    "linux-x64": ["codex-linux-x64", "x86_64-unknown-linux-musl"],
    "linux-arm64": ["codex-linux-arm64", "aarch64-unknown-linux-musl"],
  };
  const pair = archMap[`${process.platform}-${process.arch}`];
  if (pair) {
    const subdirs = ["codex", "bin"];
    for (const sub of subdirs) {
      const direct = path.join(codexPkgDir, "node_modules", "@openai", pair[0], "vendor", pair[1], sub, exeName);
      if (fs.existsSync(direct)) return direct;
      const flat = path.join(codexPkgDir, "..", pair[0], "vendor", pair[1], sub, exeName);
      if (fs.existsSync(flat)) return flat;
    }
  }
  return "";
}

function resolveCodexEntry(customPath = "") {
  if (customPath && fs.existsSync(customPath)) {
    return { found: true, binaryPath: customPath, useNode: /\.(js|mjs|cjs)$/i.test(customPath) };
  }
  if (process.env.CODEX_CLI_JS && fs.existsSync(process.env.CODEX_CLI_JS)) {
    return { found: true, binaryPath: process.env.CODEX_CLI_JS, useNode: true };
  }
  for (const nm of getNpmGlobalNodeModulesDirs()) {
    const pkgDir = path.join(nm, "@openai", "codex");
    // Prefer native Rust binary directly (skips node.exe + codex.js wrapper cold-start overhead!)
    const nativeExe = findNativeCodexExe(pkgDir);
    if (nativeExe) return { found: true, binaryPath: nativeExe, useNode: false };
    const jsPath = path.join(pkgDir, "bin", "codex.js");
    if (fs.existsSync(jsPath)) return { found: true, binaryPath: jsPath, useNode: true };
  }
  const onPath = findOnPath(process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"]);
  if (onPath) return { found: true, binaryPath: onPath, useNode: false };
  return { found: false, binaryPath: "", useNode: false };
}

export function getRegisteredCodexMcpsToDisable(names = ["antigravity_bridge", "swarm_orchestrator"]) {
  const args = [];
  try {
    if (fs.existsSync(CODEX_CONFIG_PATH)) {
      const toml = fs.readFileSync(CODEX_CONFIG_PATH, "utf8");
      for (const name of names) {
        if (new RegExp(`\\[mcp_servers\\.${name}\\]`).test(toml)) {
          args.push("-c", `mcp_servers.${name}.enabled=false`);
        }
      }
    }
  } catch {
    // non-fatal
  }
  return args;
}

export function readCodexCatalog() {
  let defaultModel = "";
  let defaultEffort = "";
  let mcpRegistered = false;
  try {
    if (fs.existsSync(CODEX_CONFIG_PATH)) {
      const toml = fs.readFileSync(CODEX_CONFIG_PATH, "utf8");
      const m = toml.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
      if (m) defaultModel = m[1];
      const e = toml.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
      if (e) defaultEffort = e[1];
      mcpRegistered = /\[mcp_servers\.swarm_orchestrator\]/.test(toml) || /\[mcp_servers\.antigravity_bridge\]/.test(toml);
    }
  } catch {
    // ignore
  }

  const models = [];
  const seen = new Set();
  let catalogSource = "none";

  const ingestModelList = (rawList, { filterHidden = false } = {}) => {
    if (!Array.isArray(rawList)) return;
    const sorted = [...rawList].sort((a, b) => (a?.priority ?? 999) - (b?.priority ?? 999));
    for (const item of sorted) {
      if (!item?.slug || seen.has(item.slug)) continue;
      if (filterHidden && item.visibility === "hide") continue;
      seen.add(item.slug);
      models.push({
        id: item.slug,
        label: item.display_name || item.slug,
        efforts: Array.isArray(item.supported_reasoning_levels)
          ? item.supported_reasoning_levels.map((r) => r.effort).filter(Boolean)
          : [],
      });
    }
  };

  // Priority 1: Official Codex live cache (~/.codex/models_cache.json)
  try {
    if (fs.existsSync(CODEX_MODELS_CACHE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CODEX_MODELS_CACHE_PATH, "utf8"));
      ingestModelList(raw?.models, { filterHidden: true });
      if (models.length > 0) catalogSource = "models_cache.json";
    }
  } catch {
    // ignore
  }

  // Priority 2: Fallback to third-party cc-switch catalog only if official cache is absent/empty
  if (models.length === 0) {
    try {
      if (fs.existsSync(CODEX_LEGACY_CATALOG_PATH)) {
        const raw = JSON.parse(fs.readFileSync(CODEX_LEGACY_CATALOG_PATH, "utf8"));
        ingestModelList(raw?.models, { filterHidden: true });
        if (models.length > 0) catalogSource = "cc-switch-model-catalog.json";
      }
    } catch {
      // ignore
    }
  }

  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({ id: defaultModel, label: `${defaultModel} (default)`, efforts: ["low", "medium", "high", "xhigh", "max"] });
  }
  return { defaultModel, defaultEffort, mcpRegistered, catalogSource, models };
}

export function unwrapShellCommand(rawCmd) {
  let s = String(rawCmd || "").trim();
  // Strip Windows PowerShell / pwsh / cmd.exe / bash -lc wrappers
  s = s.replace(/^"?(?:[A-Za-z]:\\[^"]*\\)?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-[A-Za-z]+\s+)*-Command\s+/i, "");
  s = s.replace(/^"?(?:[A-Za-z]:\\[^"]*\\)?cmd(?:\.exe)?"?\s+\/c\s+/i, "");
  s = s.replace(/^(?:\/bin\/)?(?:bash|sh)\s+-[a-z]*c\s+/i, "");
  // Strip outer matching quotes
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim();
  }
  // Unescape POSIX/PowerShell embedded quotes like '"'"' or ''
  s = s.replace(/'"'"'/g, "'").replace(/''/g, "'");
  // Strip noisy env assignment prefixes injected by Codex on Windows (e.g. $env:GIT_OPTIONAL_LOCKS='0';)
  s = s.replace(/^(?:\$env:[A-Z0-9_]+\s*=\s*(?:'[^']*'|"[^"]*"|\S+)\s*;\s*)+/i, "");
  return s.replace(/\s+/g, " ").trim();
}

function classifyCommandLabel(cleanCmd) {
  if (/^git\b/i.test(cleanCmd)) return "Git 操作";
  if (/^(rg|grep|findstr|Select-String)\b/i.test(cleanCmd)) return "代码搜索";
  if (/^(Get-Content|cat|type|head|tail|sed|nl)\b/i.test(cleanCmd)) return "读取文件";
  if (/^(pytest|python\s+-m\s+pytest|npm\s+test|vitest|jest)\b/i.test(cleanCmd)) return "运行测试";
  if (/^(python|python3|conda|uv|node)\b/i.test(cleanCmd)) return "运行脚本";
  if (/^(Get-ChildItem|ls|dir|tree|Get-Location|pwd)\b/i.test(cleanCmd)) return "查看目录";
  return "执行命令";
}

export function formatCodexJsonEvent(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.type === "thread.started") {
    return { itemId: "codex_init", phase: "init", state: "done", label: "Codex 原生线程已建立", detail: obj.thread_id || "" };
  }
  if ((obj.type === "item.started" || obj.type === "item.completed") && obj.item) {
    const it = obj.item;
    const isDone = obj.type === "item.completed";
    const st = isDone ? "done" : "running";
    const itemId = it.id || "";
    if (it.type === "command_execution") {
      const cleanCmd = unwrapShellCommand(it.command || "");
      const baseLabel = classifyCommandLabel(cleanCmd);
      const exitSuffix = isDone && it.exit_code != null ? ` (exit ${it.exit_code})` : "";
      const outSnippet = isDone && it.aggregated_output ? String(it.aggregated_output).trim().slice(0, 4000) : "";
      const fullParts = [`$ ${cleanCmd || it.command || ""}`];
      if (isDone && it.exit_code != null) fullParts.push(`[exit_code: ${it.exit_code}]`);
      if (outSnippet) fullParts.push(`\n${outSnippet}`);
      return {
        itemId,
        phase: "command",
        state: it.exit_code && it.exit_code !== 0 ? "error" : st,
        label: `${baseLabel}${exitSuffix}`,
        detail: cleanCmd.slice(0, 140),
        fullDetail: fullParts.join("\n"),
        exitCode: it.exit_code ?? null,
      };
    }
    if (it.type === "file_change") {
      const changes = Array.isArray(it.changes) ? it.changes : [];
      const files = changes.map((c) => `${c.kind ? `[${c.kind}] ` : ""}${c.path}`).join(", ");
      const fullFiles = changes.map((c) => `${c.kind ? `[${c.kind}] ` : ""}${c.path}`).join("\n");
      return {
        itemId,
        phase: "edit",
        state: st,
        label: `修改文件 (${changes.length})`,
        detail: files.slice(0, 140),
        fullDetail: fullFiles || files,
      };
    }
    if (it.type === "mcp_tool_call") {
      const argsStr = it.arguments ? JSON.stringify(it.arguments, null, 2).slice(0, 3000) : "";
      return {
        itemId,
        phase: "tool",
        state: it.status === "failed" ? "error" : st,
        label: `MCP · ${it.tool || it.server || "tool"}`,
        detail: summarizeToolParams(it.arguments),
        fullDetail: argsStr,
      };
    }
    if (it.type === "reasoning") {
      const rText = String(it.text || it.summary || "").trim();
      return {
        itemId,
        phase: "think",
        state: st,
        label: st === "done" ? "深度推理完成" : "深度推理中…",
        detail: rText.replace(/\s+/g, " ").slice(0, 130),
        fullDetail: rText.slice(0, 4000),
      };
    }
    if (it.type === "agent_message" && st === "done") {
      const txt = String(it.text || "").trim();
      return {
        itemId,
        phase: "response",
        state: "done",
        label: "阶段回复",
        detail: txt.replace(/\s+/g, " ").slice(0, 120),
        fullDetail: txt.slice(0, 4000),
      };
    }
  }
  return null;
}

export const codexAdapter = {
  id: "codex",
  displayName: "GPT",
  engineName: "Codex",
  order: 20,
  iconUrl: "/icon_assets/codex-openai.svg",
  accentColor: "#10b981",
  supportsEffort: true,
  efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  mcpMode: "dynamic",
  capabilities: "精准代码实现、边界审计、深度推理与工程测试",

  readCatalog: readCodexCatalog,

  resolveBinary(customPath = "") {
    const res = resolveCodexEntry(customPath);
    return { found: res.found, binaryPath: res.binaryPath };
  },

  async probe(customPath = "") {
    const cat = readCodexCatalog();
    const res = resolveCodexEntry(customPath);
    if (!res.found) {
      return {
        installed: false,
        binaryPath: "",
        state: "not_installed",
        version: "",
        defaultModel: cat.defaultModel,
        defaultEffort: cat.defaultEffort,
        mcpRegistered: cat.mcpRegistered,
        modelCount: cat.models.length,
        models: cat.models,
        error: "未在 PATH 或全局 npm 中检测到 codex CLI",
        checkedAt: new Date().toISOString(),
      };
    }
    const cmd = res.useNode ? resolveNodeExe() : res.binaryPath;
    const prefix = res.useNode ? [res.binaryPath] : [];
    const verRes = await runQuickCmd(cmd, [...prefix, "--version"], { timeoutMs: 10_000 });
    const version = (verRes.stdout || "").trim().split(/\r?\n/)[0] || "";
    return {
      installed: true,
      binaryPath: res.binaryPath,
      state: verRes.ok ? "ready" : "error",
      version,
      defaultModel: cat.defaultModel,
      defaultEffort: cat.defaultEffort,
      mcpRegistered: true,
      mcpMode: "dynamic",
      modelCount: cat.models.length,
      models: cat.models,
      error: verRes.ok ? "" : verRes.stderr || "codex 启动检查失败",
      checkedAt: new Date().toISOString(),
    };
  },

  buildLeadSpawn({ prompt, cwd, sessionId, model, effort, writeMode, disableCollaboration = false, roomId, customPath = "" }) {
    const res = resolveCodexEntry(customPath);
    const sandbox = writeMode ? "workspace-write" : "read-only";
    const mcpArgs = disableCollaboration
      ? getRegisteredCodexMcpsToDisable(["antigravity_bridge", "swarm_orchestrator"])
      : [...getRegisteredCodexMcpsToDisable(["antigravity_bridge"]), ...buildCodexSwarmMcpOverrideArgs(roomId)];

    const args = [];
    if (res.useNode) args.push(res.binaryPath);
    args.push("exec");
    if (sessionId) {
      args.push("resume", sessionId, "--json", "--skip-git-repo-check", "-c", "notify=[]", ...mcpArgs);
      if (model) args.push("-m", model);
      args.push("-c", `sandbox_mode="${sandbox}"`);
      args.push("-c", 'approval_policy="never"');
      if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
      args.push(prompt);
    } else {
      args.push("--json", "--skip-git-repo-check", "-C", cwd, "-s", sandbox, "-c", 'approval_policy="never"', "-c", "notify=[]", ...mcpArgs);
      if (model) args.push("-m", model);
      if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
      args.push(prompt);
    }
    const cmd = res.useNode ? resolveNodeExe() : res.binaryPath;
    const isWinBatch = !res.useNode && process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    return {
      command: isWinBatch ? "cmd.exe" : cmd,
      args: isWinBatch ? ["/c", cmd, ...args] : args,
      cwd,
      env: { ...process.env, BRIDGE_ROOM_ID: roomId, BRIDGE_HOP_DEPTH: "0" },
      sandbox,
      needsTurnCompleteGraceKill: true,
    };
  },

  buildWorkerSpawn({ prompt, cwd, sessionId, model, effort, writeMode, roomId, customPath = "" }) {
    const res = resolveCodexEntry(customPath);
    const sandbox = writeMode ? "workspace-write" : "read-only";
    const disableArgs = getRegisteredCodexMcpsToDisable(["antigravity_bridge", "swarm_orchestrator"]);

    const args = [];
    if (res.useNode) args.push(res.binaryPath);
    args.push("exec");
    if (sessionId) {
      args.push("resume", sessionId, "--json", "--skip-git-repo-check", "-c", "notify=[]", ...disableArgs);
      if (model) args.push("-m", model);
      args.push("-c", `sandbox_mode="${sandbox}"`);
      args.push("-c", 'approval_policy="never"');
      if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
      args.push(prompt);
    } else {
      args.push("--json", "--skip-git-repo-check", "-C", cwd, "-s", sandbox, "-c", 'approval_policy="never"', "-c", "notify=[]", ...disableArgs);
      if (model) args.push("-m", model);
      if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
      args.push(prompt);
    }
    const cmd = res.useNode ? resolveNodeExe() : res.binaryPath;
    const isWinBatch = !res.useNode && process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    return {
      command: isWinBatch ? "cmd.exe" : cmd,
      args: isWinBatch ? ["/c", cmd, ...args] : args,
      cwd,
      env: { ...process.env, BRIDGE_HOP_DEPTH: "2", BRIDGE_ROOM_ID: roomId },
      sandbox,
      needsTurnCompleteGraceKill: true,
    };
  },

  parseStreamLine(line) {
    try {
      const obj = JSON.parse(line);
      const out = { raw: obj };
      if (obj.type === "thread.started" && obj.thread_id) out.sessionId = obj.thread_id;
      if (obj.type === "item.completed" && obj.item?.type === "agent_message" && obj.item?.text) {
        out.agentText = obj.item.text;
      }
      if (obj.type === "turn.completed") {
        out.turnCompleted = true;
        if (obj.usage) out.usage = obj.usage;
      }
      const trace = formatCodexJsonEvent(obj);
      if (trace) out.trace = trace;
      return out;
    } catch {
      return null;
    }
  },
};

export default codexAdapter;
