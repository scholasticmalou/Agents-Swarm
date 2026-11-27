// Git Worktree Isolation, Unified Diff Inspector, Verification Gate & Safe Merge/Rollback
// Keeps parallel writable Swarm workers physically isolated from the main workspace and each other.

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WORKTREES_DIRNAME = ".swarm-worktrees";
const MAX_DIFF_BYTES = 260_000;
const MAX_GATE_LOG_CHARS = 16_000;

function gitSync(args, cwd, { allowFailure = false, maxBuffer = 12 * 1024 * 1024 } = {}) {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      maxBuffer,
    });
    return { ok: true, stdout: stdout || "", stderr: "" };
  } catch (err) {
    const out = {
      ok: false,
      stdout: typeof err?.stdout === "string" ? err.stdout : "",
      stderr: typeof err?.stderr === "string" ? err.stderr : (err?.message || "git error"),
      code: err?.status ?? 1,
    };
    if (!allowFailure) {
      const e = new Error(out.stderr.trim() || out.stdout.trim() || `git ${args.join(" ")} failed`);
      e.gitResult = out;
      throw e;
    }
    return out;
  }
}

function sanitizeBranchSlug(str) {
  return String(str || "task")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28) || "task";
}

function ensureWorktreesExcluded(repoRoot) {
  try {
    const commonDirRes = gitSync(["rev-parse", "--git-common-dir"], repoRoot, { allowFailure: true });
    if (!commonDirRes.ok) return;
    const commonDir = path.resolve(repoRoot, commonDirRes.stdout.trim());
    const infoDir = path.join(commonDir, "info");
    const excludeFile = path.join(infoDir, "exclude");
    fs.mkdirSync(infoDir, { recursive: true });
    const existing = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf8") : "";
    if (!existing.split(/\r?\n/).some((line) => line.trim() === `${WORKTREES_DIRNAME}/` || line.trim() === WORKTREES_DIRNAME)) {
      const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
      fs.appendFileSync(excludeFile, `${prefix}# Agents Swarm isolated worker worktrees\n${WORKTREES_DIRNAME}/\n`, "utf8");
    }
  } catch {
    // non-fatal
  }
}

/**
 * Inspect whether `cwd` is inside a Git repository with at least one commit.
 */
export function inspectGitRepo(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  if (!fs.existsSync(resolved)) {
    return { isGit: false, reason: "目录不存在" };
  }
  const top = gitSync(["rev-parse", "--show-toplevel"], resolved, { allowFailure: true });
  if (!top.ok || !top.stdout.trim()) {
    return { isGit: false, reason: "非 Git 仓库" };
  }
  const repoRoot = path.resolve(top.stdout.trim());
  const head = gitSync(["rev-parse", "--verify", "HEAD"], repoRoot, { allowFailure: true });
  if (!head.ok || !head.stdout.trim()) {
    return { isGit: true, hasCommits: false, repoRoot, reason: "Git 仓库尚无初始提交（无法创建 worktree）" };
  }
  const branchRes = gitSync(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot, { allowFailure: true });
  const relSubpath = path.relative(repoRoot, resolved);
  return {
    isGit: true,
    hasCommits: true,
    repoRoot,
    baseCommit: head.stdout.trim(),
    currentBranch: branchRes.ok ? branchRes.stdout.trim() : "HEAD",
    relSubpath: relSubpath && !relSubpath.startsWith("..") ? relSubpath : "",
  };
}

/**
 * Create an isolated git worktree + branch for a writable worker.
 */
export function createWorkerWorktree({ cwd, workerId, taskId = "" }) {
  const info = inspectGitRepo(cwd);
  if (!info.isGit || !info.hasCommits) {
    return { enabled: false, reason: info.reason || "无法启用 Git Worktree 隔离" };
  }

  ensureWorktreesExcluded(info.repoRoot);
  const rootDir = path.join(info.repoRoot, WORKTREES_DIRNAME);
  fs.mkdirSync(rootDir, { recursive: true });

  const safeWorker = sanitizeBranchSlug(workerId);
  const safeTask = taskId ? `${sanitizeBranchSlug(taskId)}-` : "";
  const branch = `swarm/${safeTask}${safeWorker}`;
  const worktreePath = path.join(rootDir, safeWorker);

  // Clean up stale directory if any
  if (fs.existsSync(worktreePath)) {
    gitSync(["worktree", "remove", "--force", worktreePath], info.repoRoot, { allowFailure: true });
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  gitSync(["branch", "-D", branch], info.repoRoot, { allowFailure: true });

  const addRes = gitSync(["worktree", "add", "-b", branch, worktreePath, info.baseCommit], info.repoRoot, {
    allowFailure: true,
  });
  if (!addRes.ok) {
    return { enabled: false, reason: `git worktree add 失败: ${addRes.stderr.trim()}` };
  }

  const effectiveCwd = info.relSubpath ? path.join(worktreePath, info.relSubpath) : worktreePath;
  return {
    enabled: true,
    status: "active", // "active" | "merged" | "discarded"
    repoRoot: info.repoRoot,
    worktreePath,
    effectiveCwd: fs.existsSync(effectiveCwd) ? effectiveCwd : worktreePath,
    branch,
    baseCommit: info.baseCommit,
    baseBranch: info.currentBranch,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Build a unified diff + structured file summary of ALL changes in a worktree
 * (committed on branch + staged + unstaged + newly created untracked files).
 */
export function getWorktreeDiff(wt) {
  if (!wt || !wt.enabled) {
    return { hasChanges: false, files: [], additions: 0, deletions: 0, unifiedDiff: "", truncated: false, status: wt?.status || "none" };
  }
  if (!wt.worktreePath || !fs.existsSync(wt.worktreePath)) {
    return {
      hasChanges: false,
      files: wt.lastFiles || [],
      additions: wt.lastAdditions || 0,
      deletions: wt.lastDeletions || 0,
      unifiedDiff: wt.status === "merged" ? "(变更已合并回主工作区并清理隔离目录)" : "(隔离工作区已清理)",
      truncated: false,
      status: wt.status || "cleaned",
    };
  }

  const cwd = wt.worktreePath;
  const base = wt.baseCommit || "HEAD";

  // 1. Tracked changes vs baseCommit (includes both committed & working-tree changes)
  const nameStatusRes = gitSync(["diff", "--name-status", base], cwd, { allowFailure: true });
  const numStatRes = gitSync(["diff", "--numstat", base], cwd, { allowFailure: true });
  const diffRes = gitSync(["diff", "--no-color", base], cwd, { allowFailure: true });

  const fileMap = new Map();
  if (nameStatusRes.ok) {
    for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const rawStatus = (parts[0] || "M").trim();
      const status = rawStatus.startsWith("R") ? "R" : rawStatus[0] || "M";
      const filePath = parts[parts.length - 1]?.trim();
      if (!filePath || filePath.startsWith(`${WORKTREES_DIRNAME}/`)) continue;
      fileMap.set(filePath, { path: filePath, status, additions: 0, deletions: 0 });
    }
  }
  if (numStatRes.ok) {
    for (const line of numStatRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [addStr, delStr, ...rest] = line.split("\t");
      const filePath = rest[rest.length - 1]?.trim();
      if (!filePath || filePath.startsWith(`${WORKTREES_DIRNAME}/`)) continue;
      const entry = fileMap.get(filePath) || { path: filePath, status: "M", additions: 0, deletions: 0 };
      entry.additions = addStr === "-" ? 0 : Number.parseInt(addStr, 10) || 0;
      entry.deletions = delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0;
      fileMap.set(filePath, entry);
    }
  }

  // 2. Untracked new files inside worktree
  const untrackedRes = gitSync(["ls-files", "--others", "--exclude-standard"], cwd, { allowFailure: true });
  const untrackedDiffBlocks = [];
  if (untrackedRes.ok) {
    for (const rel of untrackedRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      if (rel.startsWith(`${WORKTREES_DIRNAME}/`)) continue;
      const abs = path.join(cwd, rel);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      const stat = fs.statSync(abs);
      let addCount = 0;
      let block = "";
      if (stat.size <= 120_000) {
        const buf = fs.readFileSync(abs);
        const isBinary = buf.includes(0);
        if (isBinary) {
          block = `diff --git a/${rel} b/${rel}\nnew file mode 100644\nBinary file ${rel} (${stat.size} bytes)\n`;
        } else {
          const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
          if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
          addCount = lines.length;
          block = [
            `diff --git a/${rel} b/${rel}`,
            `new file mode 100644`,
            `--- /dev/null`,
            `+++ b/${rel}`,
            `@@ -0,0 +1,${Math.max(1, lines.length)} @@`,
            ...lines.map((l) => `+${l}`),
            "",
          ].join("\n");
        }
      } else {
        block = `diff --git a/${rel} b/${rel}\nnew file (${stat.size} bytes, preview omitted)\n`;
      }
      fileMap.set(rel, { path: rel, status: "A", additions: addCount, deletions: 0 });
      untrackedDiffBlocks.push(block);
    }
  }

  const files = Array.from(fileMap.values()).sort((a, b) => a.path.localeCompare(b.path));
  let additions = 0;
  let deletions = 0;
  for (const f of files) {
    additions += f.additions || 0;
    deletions += f.deletions || 0;
  }

  let unifiedDiff = [diffRes.ok ? diffRes.stdout : "", ...untrackedDiffBlocks].filter(Boolean).join("\n").trim();
  let truncated = false;
  if (unifiedDiff.length > MAX_DIFF_BYTES) {
    unifiedDiff = `${unifiedDiff.slice(0, MAX_DIFF_BYTES)}\n\n... (Diff 过长，已截断显示前 ${Math.round(MAX_DIFF_BYTES / 1024)} KB) ...`;
    truncated = true;
  }

  return {
    hasChanges: files.length > 0,
    files,
    fileCount: files.length,
    additions,
    deletions,
    unifiedDiff,
    truncated,
    status: wt.status || "active",
  };
}

/**
 * Run a verification gate command (e.g. `pytest`, `npm test`, `node --check ...`) inside the isolated worktree.
 */
export function runVerificationGate({ cwd, command, timeoutMs = 180_000 }) {
  const cleanCmd = String(command || "").trim();
  if (!cleanCmd) {
    return Promise.reject(new Error("验收门禁命令不能为空"));
  }
  const workDir = path.resolve(cwd || process.cwd());
  if (!fs.existsSync(workDir)) {
    return Promise.reject(new Error(`工作区目录不存在: ${workDir}`));
  }

  const startedAt = Date.now();
  const isWin = process.platform === "win32";
  const shellCmd = isWin ? "powershell.exe" : "sh";
  const shellArgs = isWin ? ["-NoProfile", "-Command", cleanCmd] : ["-lc", cleanCmd];

  return new Promise((resolve) => {
    const child = spawn(shellCmd, shellArgs, {
      cwd: workDir,
      env: { ...process.env, CI: "true", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (isWin && child.pid) {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
      if (stdout.length > MAX_GATE_LOG_CHARS * 2) stdout = stdout.slice(-MAX_GATE_LOG_CHARS);
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
      if (stderr.length > MAX_GATE_LOG_CHARS * 2) stderr = stderr.slice(-MAX_GATE_LOG_CHARS);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: -1,
        command: cleanCmd,
        stdout: stdout.slice(-MAX_GATE_LOG_CHARS),
        stderr: String(err?.message || err),
        durationMs: Date.now() - startedAt,
        ranAt: new Date().toISOString(),
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const exitCode = timedOut ? 124 : (code ?? 1);
      resolve({
        ok: !timedOut && exitCode === 0,
        exitCode,
        timedOut,
        command: cleanCmd,
        stdout: stdout.slice(-MAX_GATE_LOG_CHARS).trim(),
        stderr: (timedOut ? `验收命令超时 (>${Math.round(timeoutMs / 1000)}s)\n` : "") + stderr.slice(-MAX_GATE_LOG_CHARS).trim(),
        durationMs: Date.now() - startedAt,
        ranAt: new Date().toISOString(),
      });
    });
  });
}

/**
 * Cleanly remove a worktree directory and delete its temporary swarm branch.
 */
export function removeWorkerWorktree(wt) {
  if (!wt || !wt.repoRoot) return;
  if (wt.worktreePath) {
    gitSync(["worktree", "remove", "--force", wt.worktreePath], wt.repoRoot, { allowFailure: true });
    if (fs.existsSync(wt.worktreePath)) {
      try { fs.rmSync(wt.worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  gitSync(["worktree", "prune"], wt.repoRoot, { allowFailure: true });
  if (wt.branch) {
    gitSync(["branch", "-D", wt.branch], wt.repoRoot, { allowFailure: true });
  }
}

/**
 * Merge all changes from an isolated worktree cleanly back into the main workspace (`repoRoot`),
 * then remove the temporary worktree & branch.
 * Uses `git diff --binary <base>..HEAD` + `git apply --3way` so unrelated local edits in main workspace are never lost!
 */
export function mergeWorktreeToMain(wt, { commitMessage = "Agents Swarm worker changes" } = {}) {
  if (!wt || !wt.enabled) {
    throw new Error("该 Worker 未启用 Git Worktree 隔离。");
  }
  if (wt.status === "merged") {
    throw new Error("该 Worktree 的改动已经合并过。");
  }
  if (wt.status === "discarded" || !fs.existsSync(wt.worktreePath)) {
    throw new Error("该 Worktree 已被清理或不存在。");
  }

  const diffBefore = getWorktreeDiff(wt);
  if (!diffBefore.hasChanges) {
    removeWorkerWorktree(wt);
    return {
      ok: true,
      mergedFiles: [],
      additions: 0,
      deletions: 0,
      message: "隔离工作区无文件改动，已直接清理临时 Worktree。",
    };
  }

  // Stage & snapshot all changes inside the isolated worktree branch
  gitSync(["add", "-A"], wt.worktreePath);
  const statusCheck = gitSync(["status", "--porcelain"], wt.worktreePath, { allowFailure: true });
  if (statusCheck.ok && statusCheck.stdout.trim()) {
    gitSync(
      ["-c", "user.name=Agents Swarm", "-c", "user.email=swarm@agents.local", "commit", "-m", commitMessage, "--no-verify"],
      wt.worktreePath
    );
  }

  // Generate full binary-safe patch from baseCommit to worktree HEAD
  const patchRes = gitSync(["diff", "--binary", wt.baseCommit, "HEAD"], wt.worktreePath);
  const patch = patchRes.stdout;
  if (!patch.trim()) {
    removeWorkerWorktree(wt);
    return { ok: true, mergedFiles: [], additions: 0, deletions: 0, message: "无实质差异，已清理临时 Worktree。" };
  }

  // Apply cleanly onto main repoRoot using 3-way merge via temp patch file in os.tmpdir()
  const tmpPatch = path.join(os.tmpdir(), `swarm_merge_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.patch`);
  try {
    fs.writeFileSync(tmpPatch, patch, "utf8");
    const applyRes = gitSync(["apply", "--3way", "--whitespace=nowarn", tmpPatch], wt.repoRoot, { allowFailure: true });
    if (!applyRes.ok) {
      throw new Error(`合并冲突，已保留隔离 Worktree 防止改动丢失：\n${applyRes.stderr.trim() || applyRes.stdout.trim()}`);
    }
  } finally {
    try { if (fs.existsSync(tmpPatch)) fs.unlinkSync(tmpPatch); } catch { /* ignore */ }
  }

  // Clean up temporary worktree & branch after verified apply
  removeWorkerWorktree(wt);
  return {
    ok: true,
    mergedFiles: diffBefore.files,
    additions: diffBefore.additions,
    deletions: diffBefore.deletions,
    message: `已将 ${diffBefore.files.length} 个文件的改动 (+${diffBefore.additions} / -${diffBefore.deletions}) 合并至主工作区并清理临时 Worktree。`,
  };
}
