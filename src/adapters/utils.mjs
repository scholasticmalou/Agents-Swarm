import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Search process.env.PATH for any of the candidate command names (cross-platform).
 */
export function findOnPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

  for (const dir of dirs) {
    for (const name of names) {
      const hasExt = Boolean(path.extname(name));
      const tryNames = hasExt ? [name] : exts.map((e) => `${name}${e}`);
      for (const candidate of tryNames) {
        const full = path.join(dir, candidate);
        try {
          if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
        } catch {
          // ignore
        }
      }
    }
  }
  return "";
}

/**
 * Resolve a standalone Node.js binary (never returning electron.exe).
 */
export function resolveNodeExe() {
  if (!process.versions?.electron && process.execPath && fs.existsSync(process.execPath)) {
    return process.execPath;
  }
  const onPath = findOnPath(["node.exe", "node"]);
  if (onPath) return onPath;
  const fallbacks =
    process.platform === "win32"
      ? ["C:\\Program Files\\nodejs\\node.exe", "D:\\nodejs\\node.exe"]
      : ["/usr/local/bin/node", "/usr/bin/node"];
  for (const p of fallbacks) {
    if (fs.existsSync(p)) return p;
  }
  return "node";
}

/**
 * Candidate global npm `node_modules` directories (portable across users & OSes).
 */
export function getNpmGlobalNodeModulesDirs() {
  const dirs = new Set();
  if (process.env.NPM_CONFIG_PREFIX) {
    dirs.add(path.join(process.env.NPM_CONFIG_PREFIX, process.platform === "win32" ? "node_modules" : "lib/node_modules"));
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    dirs.add(path.join(appData, "npm", "node_modules"));
  } else {
    dirs.add("/usr/local/lib/node_modules");
    dirs.add(path.join(os.homedir(), ".npm-global", "lib", "node_modules"));
  }
  // Also infer from any `npm` entry on PATH
  const pathEnv = process.env.PATH || process.env.Path || "";
  for (const d of pathEnv.split(path.delimiter)) {
    if (!d) continue;
    const nm = path.join(d, "node_modules");
    if (fs.existsSync(nm)) dirs.add(nm);
    const parentNm = path.join(path.dirname(d), "lib", "node_modules");
    if (fs.existsSync(parentNm)) dirs.add(parentNm);
  }
  return Array.from(dirs);
}

export function runQuickCmd(cmd, args, { env = process.env, timeoutMs = 15_000, cwd } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
    const spawnCmd = isWinBatch ? "cmd.exe" : cmd;
    const spawnArgs = isWinBatch ? ["/c", cmd, ...args] : args;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      resolve({ ok: false, code: -1, stdout, stderr: "timeout" });
    }, timeoutMs);

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

export function summarizeToolParams(params) {
  if (!params || typeof params !== "object") return "";
  const pick =
    params.CommandLine ||
    params.command ||
    params.Path ||
    params.file_path ||
    params.path ||
    params.AbsolutePath ||
    params.TargetFile ||
    params.Query ||
    params.query ||
    params.pattern ||
    params.SearchPath ||
    params.ToolName ||
    params.prompt;
  if (typeof pick === "string" && pick.trim()) {
    return pick.trim().replace(/\s+/g, " ").slice(0, 110);
  }
  try {
    return JSON.stringify(params).slice(0, 100);
  } catch {
    return "";
  }
}
