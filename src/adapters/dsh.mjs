import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UI_PORT } from "../store.mjs";
import { findOnPath, resolveNodeExe, runQuickCmd } from "./utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const SWARM_MCP_SCRIPT = path.join(PROJECT_ROOT, "src", "mcp", "swarm-mcp-server.mjs");

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const PATCH_DIR = path.join(os.tmpdir(), "agents-swarm-dsh-patches");

function resolveDshRuntime(customPath = "") {
  const candidates = [];
  if (customPath) candidates.push(customPath);
  if (process.env.DSH_APP_DIR) candidates.push(path.join(process.env.DSH_APP_DIR, "DeepSeek Harness.exe"));
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    candidates.push(path.join(localApp, "Programs", "DeepSeek Harness", "DeepSeek Harness.exe"));
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness");
  }
  for (const exe of candidates) {
    if (exe && fs.existsSync(exe)) {
      const appDir = path.dirname(exe);
      const cliJs = path.join(
        appDir,
        "resources",
        "app.asar",
        "dsh",
        "node_modules",
        "@deepseek-ai",
        "dsh-desktop-host",
        "lib",
        "cli.js"
      );
      return { found: true, mode: "electron_as_node", binaryPath: exe, cliJs };
    }
  }
  const onPath = findOnPath(process.platform === "win32" ? ["dsh.cmd", "dsh.exe", "dsh"] : ["dsh"]);
  if (onPath) return { found: true, mode: "cli", binaryPath: onPath, cliJs: "" };
  return { found: false, mode: "none", binaryPath: "", cliJs: "" };
}

/**
 * Lightweight zero-dep YAML reader for dsh `cordis.patch.yml` providers & default model.
 */
function parseDshPatchFile(filePath) {
  const providers = {};
  let defaultProvider = "";
  let defaultModel = "";
  let defaultEffort = "";

  try {
    if (!fs.existsSync(filePath)) return { providers, defaultProvider, defaultModel, defaultEffort };
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);

    let section = "";
    let inProviders = false;
    let currProv = "";
    let inModels = false;
    let currModel = null;

    for (const raw of lines) {
      if (/^\s*#/.test(raw) || !raw.trim()) continue;
      const topId = raw.match(/^- id:\s*(\S+)/);
      if (topId) {
        section = topId[1].trim();
        inProviders = false;
        currProv = "";
        inModels = false;
        currModel = null;
        continue;
      }

      if (section === "agent-default-model") {
        const pm = raw.match(/^\s+provider:\s*["']?([^"'\s#]+)["']?/);
        if (pm) defaultProvider = pm[1];
        const mm = raw.match(/^\s+model:\s*["']?([^"'\s#]+)["']?/);
        if (mm) defaultModel = mm[1];
        const em = raw.match(/^\s+reasoningEffort:\s*["']?([^"'\s#]+)["']?/);
        if (em) defaultEffort = em[1];
        continue;
      }

      if (section === "llm-pi-ai") {
        if (/^\s{4}providers:\s*$/.test(raw)) {
          inProviders = true;
          continue;
        }
        if (!inProviders) continue;

        const provMatch = raw.match(/^\s{6}([a-zA-Z0-9_-]+):\s*$/);
        if (provMatch) {
          currProv = provMatch[1];
          if (!providers[currProv]) providers[currProv] = [];
          inModels = false;
          currModel = null;
          continue;
        }
        if (!currProv) continue;

        if (/^\s{8}models:\s*$/.test(raw)) {
          inModels = true;
          continue;
        }
        if (inModels) {
          // Stop models block if indentation drops to <= 8 without leading '-'
          const indent = raw.match(/^(\s*)/)[1].length;
          if (indent <= 8 && !raw.trim().startsWith("-")) {
            inModels = false;
            currModel = null;
            continue;
          }
          const idMatch = raw.match(/^\s*-\s+id:\s*["']?([^"'\s#]+)["']?/);
          if (idMatch) {
            currModel = { id: idMatch[1], name: idMatch[1] };
            providers[currProv].push(currModel);
            continue;
          }
          const nameMatch = raw.match(/^\s+name:\s*["']?([^"'#]+?)["']?\s*$/);
          if (nameMatch && currModel) {
            currModel.name = nameMatch[1].trim();
          }
        }
      }
    }
  } catch {
    // non-fatal
  }

  return { providers, defaultProvider, defaultModel, defaultEffort };
}

export function readDshCatalog() {
  const headlessPatch = path.join(DSH_HOME, "profiles", "headless", "cordis.patch.yml");
  const desktopPatch = path.join(DSH_HOME, "profiles", "desktop", "cordis.patch.yml");

  const hData = parseDshPatchFile(headlessPatch);
  const dData = parseDshPatchFile(desktopPatch);

  // Merge providers (headless first, then desktop)
  const seen = new Set();
  const models = [];
  const mergeFrom = (provMap) => {
    for (const [prov, list] of Object.entries(provMap || {})) {
      for (const m of list) {
        const fullId = `${prov}/${m.id}`;
        if (seen.has(fullId)) continue;
        seen.add(fullId);
        models.push({
          id: fullId,
          provider: prov,
          modelId: m.id,
          label: `${m.name} [${prov}]`,
        });
      }
    }
  };
  mergeFrom(hData.providers);
  mergeFrom(dData.providers);

  // Pick a reliable default model (prefer geili/deepseek-v4.1-flash or sheapi/deepseek-v4.1-flash if present)
  let defaultModel = "";
  const preferredOrder = [
    "geili/deepseek-v4.1-flash",
    "sheapi/deepseek-v4.1-flash",
    "geili/deepseek-v4-pro-0813",
    "sheapi/deepseek-v4-pro",
  ];
  for (const cand of preferredOrder) {
    if (seen.has(cand)) {
      defaultModel = cand;
      break;
    }
  }
  if (!defaultModel && dData.defaultProvider && dData.defaultModel) {
    defaultModel = `${dData.defaultProvider}/${dData.defaultModel}`;
  }
  if (!defaultModel && models.length > 0) {
    defaultModel = models[0].id;
  }

  return {
    defaultModel,
    defaultEffort: "",
    models,
  };
}

function splitProviderAndModel(combined, fallbackDefault) {
  const raw = String(combined || fallbackDefault || "").trim();
  if (!raw) return { provider: "", model: "" };
  const slashIdx = raw.indexOf("/");
  if (slashIdx === -1) return { provider: "geili", model: raw };
  return {
    provider: raw.slice(0, slashIdx),
    model: raw.slice(slashIdx + 1),
  };
}

function yamlStr(val) {
  return JSON.stringify(String(val ?? ""));
}

function writeRunPatchFile({ provider, model, effort, attachSwarmMcp, roomId, cwd }) {
  fs.mkdirSync(PATCH_DIR, { recursive: true });
  // Prune old patch files (> 60 files) to keep temp dir tidy
  try {
    const existing = fs.readdirSync(PATCH_DIR).filter((f) => f.endsWith(".yml"));
    if (existing.length > 60) {
      const stats = existing
        .map((f) => ({ f, m: fs.statSync(path.join(PATCH_DIR, f)).mtimeMs }))
        .sort((a, b) => a.m - b.m);
      for (const old of stats.slice(0, existing.length - 40)) {
        try { fs.unlinkSync(path.join(PATCH_DIR, old.f)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }

  const lines = [];
  if (provider && model) {
    lines.push("- id: agent-default-model");
    lines.push("  config:");
    lines.push(`    provider: ${yamlStr(provider)}`);
    lines.push(`    model: ${yamlStr(model)}`);
    if (effort) lines.push(`    reasoningEffort: ${yamlStr(effort)}`);
  }
  lines.push("- id: approval");
  lines.push("  config:");
  lines.push("    policy: never");

  if (attachSwarmMcp && fs.existsSync(SWARM_MCP_SCRIPT)) {
    lines.push("- insert:");
    lines.push("    - id: mcp-swarm-orchestrator");
    lines.push('      name: "@deepseek-ai/dsh-mcp-client"');
    lines.push("      config:");
    lines.push("        transport: stdio");
    lines.push("        serverName: swarm_orchestrator");
    lines.push(`        command: ${yamlStr(resolveNodeExe())}`);
    lines.push("        args:");
    lines.push(`          - ${yamlStr(SWARM_MCP_SCRIPT)}`);
    lines.push("        env:");
    lines.push(`          BRIDGE_ROOM_ID: ${yamlStr(roomId || "global")}`);
    lines.push('          BRIDGE_ORIGIN: "dsh"');
    lines.push(`          AGENTS_SWARM_PORT: ${yamlStr(String(UI_PORT))}`);
    if (process.env.AGENTS_SWARM_DATA_DIR) {
      lines.push(`          AGENTS_SWARM_DATA_DIR: ${yamlStr(process.env.AGENTS_SWARM_DATA_DIR)}`);
    }
    if (cwd) lines.push(`        cwd: ${yamlStr(cwd)}`);
    lines.push("        toolCallTimeoutMs: 600000");
  }

  const fname = `dsh_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.yml`;
  const fullPath = path.join(PATCH_DIR, fname);
  fs.writeFileSync(fullPath, `${lines.join("\n")}\n`, "utf8");
  return fullPath;
}

export function formatDshStreamEvent(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.type === "session" && obj.sessionId) {
    return { phase: "init", state: "done", label: "DeepSeek 原生会话已建立", detail: obj.sessionId };
  }
  if (obj.type === "thinking" && obj.text) {
    return { phase: "think", state: "running", label: "深度思考", detail: String(obj.text).replace(/\s+/g, " ").slice(0, 100) };
  }
  if (obj.type === "tool_call" || obj.type === "tool_use" || obj.type === "tool_start") {
    const tname = obj.name || obj.toolName || obj.tool || "tool";
    const det = typeof obj.input === "string" ? obj.input : obj.input ? JSON.stringify(obj.input).slice(0, 95) : "";
    return { phase: "tool", state: "running", label: `DSH · ${tname}`, detail: det };
  }
  if (obj.type === "tool_result" || obj.type === "tool_end") {
    const tname = obj.name || obj.toolName || obj.tool || "tool";
    const st = obj.isError || obj.error ? "error" : "done";
    return { phase: "tool", state: st, label: `DSH · ${tname}`, detail: st === "error" ? String(obj.error || "failed").slice(0, 80) : "完成" };
  }
  if (obj.type === "status" && obj.phase === "turn_end" && obj.reason?.kind === "error") {
    const msg = obj.reason?.error?.message || "执行出错";
    return { phase: "error", state: "error", label: "DeepSeek 错误", detail: String(msg).slice(0, 110) };
  }
  if (obj.type === "final") {
    return { phase: "response", state: "done", label: "生成回复", detail: String(obj.text || "").slice(0, 90) };
  }
  return null;
}

export const dshAdapter = {
  id: "dsh",
  displayName: "大肥鱼",
  engineName: "DeepSeek (dsh)",
  order: 30,
  iconUrl: "/icon_assets/dsh-whale.svg",
  accentColor: "#06b6d4",
  supportsEffort: true,
  efforts: ["medium", "high"],
  mcpMode: "dynamic",
  capabilities: "DeepSeek / GLM / Kimi 多源模型路由、高性价比深度推理与代码分析",

  readCatalog: readDshCatalog,

  resolveBinary(customPath = "") {
    const rt = resolveDshRuntime(customPath);
    return { found: rt.found, binaryPath: rt.binaryPath };
  },

  async probe(customPath = "") {
    const cat = readDshCatalog();
    const rt = resolveDshRuntime(customPath);
    if (!rt.found) {
      return {
        installed: false,
        binaryPath: "",
        state: "not_installed",
        version: "",
        defaultModel: cat.defaultModel,
        defaultEffort: cat.defaultEffort,
        mcpRegistered: true,
        modelCount: cat.models.length,
        models: cat.models,
        error: "未检测到 DeepSeek Harness (dsh)",
        checkedAt: new Date().toISOString(),
      };
    }
    const verArgs = rt.mode === "electron_as_node" ? ["--expose-internals", rt.cliJs, "--version"] : ["--version"];
    const verEnv = rt.mode === "electron_as_node" ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env;
    const verRes = await runQuickCmd(rt.binaryPath, verArgs, { env: verEnv, timeoutMs: 12_000 });
    const version = (verRes.stdout || "").trim().split(/\r?\n/)[0] || "";
    return {
      installed: true,
      binaryPath: rt.binaryPath,
      state: verRes.ok ? "ready" : "error",
      version: version ? `dsh ${version}` : "",
      defaultModel: cat.defaultModel,
      defaultEffort: cat.defaultEffort,
      mcpRegistered: true,
      modelCount: cat.models.length,
      models: cat.models,
      error: verRes.ok ? "" : verRes.stderr || "dsh 启动检查失败",
      checkedAt: new Date().toISOString(),
    };
  },

  buildLeadSpawn({ prompt, cwd, sessionId, model, effort, writeMode, disableCollaboration = false, roomId, customPath = "" }) {
    const rt = resolveDshRuntime(customPath);
    const cat = readDshCatalog();
    const { provider, model: modelId } = splitProviderAndModel(model, cat.defaultModel);
    const patchPath = writeRunPatchFile({
      provider,
      model: modelId,
      effort,
      attachSwarmMcp: !disableCollaboration,
      roomId,
      cwd,
    });
    const dshArgs = ["--profile", "headless", "--patch", patchPath, "--json"];
    if (sessionId) dshArgs.push("--session-id", sessionId);
    dshArgs.push(prompt);

    const sandbox = writeMode ? "workspace-write" : "read-only";
    const isElectron = rt.mode === "electron_as_node";
    const isWinBatch = !isElectron && process.platform === "win32" && /\.(cmd|bat)$/i.test(rt.binaryPath);
    return {
      command: isWinBatch ? "cmd.exe" : rt.binaryPath,
      args: isElectron ? ["--expose-internals", rt.cliJs, ...dshArgs] : isWinBatch ? ["/c", rt.binaryPath, ...dshArgs] : dshArgs,
      cwd,
      env: {
        ...process.env,
        ...(isElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        DSH_PERMISSION_MODE: sandbox,
        BRIDGE_ROOM_ID: roomId,
        BRIDGE_HOP_DEPTH: "0",
      },
      sandbox,
    };
  },

  buildWorkerSpawn({ prompt, cwd, sessionId, model, effort, writeMode, roomId, customPath = "" }) {
    const rt = resolveDshRuntime(customPath);
    const cat = readDshCatalog();
    const { provider, model: modelId } = splitProviderAndModel(model, cat.defaultModel);
    const patchPath = writeRunPatchFile({
      provider,
      model: modelId,
      effort,
      attachSwarmMcp: false,
      roomId,
      cwd,
    });
    const dshArgs = ["--profile", "headless", "--patch", patchPath, "--json"];
    if (sessionId) dshArgs.push("--session-id", sessionId);
    dshArgs.push(prompt);

    const sandbox = writeMode ? "workspace-write" : "read-only";
    const isElectron = rt.mode === "electron_as_node";
    const isWinBatch = !isElectron && process.platform === "win32" && /\.(cmd|bat)$/i.test(rt.binaryPath);
    return {
      command: isWinBatch ? "cmd.exe" : rt.binaryPath,
      args: isElectron ? ["--expose-internals", rt.cliJs, ...dshArgs] : isWinBatch ? ["/c", rt.binaryPath, ...dshArgs] : dshArgs,
      cwd,
      env: {
        ...process.env,
        ...(isElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        DSH_PERMISSION_MODE: sandbox,
        BRIDGE_HOP_DEPTH: "2",
        BRIDGE_ROOM_ID: roomId,
      },
      sandbox,
    };
  },

  parseStreamLine(line) {
    try {
      const obj = JSON.parse(line);
      const out = { raw: obj };
      if (obj.type === "session" && obj.sessionId) out.sessionId = obj.sessionId;
      if (obj.type === "text" && obj.text) out.agentText = obj.text;
      if (obj.type === "final") {
        if (typeof obj.text === "string" && obj.text) out.agentText = obj.text;
        out.turnCompleted = true;
      }
      if (obj.type === "status" && obj.phase === "step_end" && obj.usage) {
        const u = obj.usage;
        out.usage = {
          input_tokens: Number(u.inputTokens || 0),
          output_tokens: Number(u.outputTokens || 0),
          cache_read_tokens: Number(u.cacheReadTokens || 0),
          total_tokens: Number(u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0)),
        };
      }
      if (obj.type === "status" && obj.phase === "turn_end" && obj.reason?.kind === "error") {
        const msg = obj.reason?.error?.message || "DeepSeek Harness 执行失败";
        out.errorMessage = msg;
      }
      const trace = formatDshStreamEvent(obj);
      if (trace) out.trace = trace;
      return out;
    } catch {
      return null;
    }
  },
};

export default dshAdapter;
