// Desktop Git Diff Review, Verification Gate & One-Click Merge / Rollback Modal

import { IC } from "./assets.js";
import { esc, fmtDur, fmtTime } from "./markdown.js";

function renderColorizedDiff(rawDiff, filterPath = "") {
  const text = String(rawDiff || "").trim();
  if (!text) {
    return `<div style="padding:28px;text-align:center;color:var(--text-2);font-size:12.5px;">当前隔离工作区暂无文件变更。</div>`;
  }

  // Split by `diff --git` sections so clicking a file filters cleanly
  const sections = text.split(/(?=^diff --git )/m).filter(Boolean);
  const matched = filterPath
    ? sections.filter((sec) => {
        const firstLine = sec.split(/\r?\n/, 1)[0] || "";
        return firstLine.includes(` b/${filterPath}`) || firstLine.includes(`a/${filterPath}`);
      })
    : sections;

  const target = matched.length > 0 ? matched : sections;
  return target
    .map((sec) => {
      const lines = sec.split(/\r?\n/);
      const rendered = lines
        .map((line) => {
          let cls = "diff-ctx";
          if (line.startsWith("diff --git ")) cls = "diff-file";
          else if (line.startsWith("@@")) cls = "diff-hunk";
          else if (line.startsWith("+++") || line.startsWith("---")) cls = "diff-meta";
          else if (line.startsWith("+")) cls = "diff-add";
          else if (line.startsWith("-")) cls = "diff-del";
          return `<div class="diff-line ${cls}">${esc(line || " ")}</div>`;
        })
        .join("");
      return `<div class="diff-block">${rendered}</div>`;
    })
    .join("");
}

export function initDiffReviewModal({ onWorkerUpdated }) {
  const modal = document.getElementById("diffModal");
  const titleEl = document.getElementById("diffModalTitle");
  const branchEl = document.getElementById("diffBranchLabel");
  const gateBarEl = document.getElementById("diffGateBar");
  const filesEl = document.getElementById("diffFileList");
  const viewerEl = document.getElementById("diffViewerContent");
  const activeFileEl = document.getElementById("diffActiveFile");
  const footHintEl = document.getElementById("diffFootHint");
  const btnRefresh = document.getElementById("btnDiffRefresh");
  const btnCopy = document.getElementById("btnDiffCopy");
  const btnDiscard = document.getElementById("btnDiffDiscard");
  const btnMerge = document.getElementById("btnDiffMerge");
  const btnClose = document.getElementById("btnDiffClose");

  btnRefresh.innerHTML = `${IC.refresh}<span>刷新 Diff</span>`;
  btnCopy.innerHTML = `${IC.copy}<span>复制 Patch</span>`;
  btnDiscard.innerHTML = `${IC.trash}<span>丢弃并清理 Worktree</span>`;
  btnMerge.innerHTML = `${IC.send}<span>合并回主工作区</span>`;
  btnClose.innerHTML = IC.close;

  let activeWorkerId = null;
  let payload = null;
  let selectedFile = "";
  let gateRunning = false;
  let gateLogOpen = false;
  let gateCmdDraft = "";
  let merging = false;

  async function load(workerId) {
    activeWorkerId = workerId;
    const resp = await fetch(`/api/swarm/workers/${encodeURIComponent(workerId)}/diff`);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      alert(data.error || "加载 Diff 失败");
      return;
    }
    payload = data;
    if (!gateCmdDraft && data.verifyCommand) gateCmdDraft = data.verifyCommand;
    if (data.gate && !data.gate.ok) gateLogOpen = true;
    render();
  }

  function render() {
    if (!payload) return;
    const wt = payload.worktree || {};
    const diff = payload.diff || { files: [], additions: 0, deletions: 0, unifiedDiff: "" };
    const gate = payload.gate || wt.gate || null;
    const isActive = wt.enabled && wt.status === "active";

    const stLabel = wt.status === "merged" ? "已合并" : wt.status === "discarded" ? "已丢弃" : wt.enabled ? "隔离活跃" : "未隔离";
    titleEl.innerHTML = `${IC.layers}<span>Diff 审查与验收门禁 · ${esc(payload.role || payload.workerId)}</span><span class="chip">${stLabel}</span>`;
    branchEl.textContent = wt.branch
      ? `${wt.branch} · ${diff.files?.length || 0} 文件 (+${diff.additions || 0} / -${diff.deletions || 0})`
      : (wt.reason || "未启用 Worktree");

    // Verification Gate Bar
    const gateBadge = gateRunning
      ? `<span class="st-pill st-running"><span class="spinner"></span>运行门禁中…</span>`
      : gate
        ? `<span class="st-pill ${gate.ok ? "st-done" : "st-error"}">${gate.ok ? "门禁通过" : `门禁失败 (exit ${gate.exitCode})`} · ${fmtDur(gate.durationMs || 0)}</span>`
        : `<span class="st-pill st-pending">未运行门禁</span>`;

    const gateLogHtml = gate && gateLogOpen
      ? `<pre class="diff-gate-log">${esc([gate.stdout, gate.stderr].filter(Boolean).join("\n") || "(无输出)")}</pre>`
      : "";

    gateBarEl.innerHTML = `
      <div class="diff-gate-row">
        <span style="font-size:11.5px;font-weight:700;color:var(--text-1);white-space:nowrap;">验收门禁</span>
        <input type="text" id="diffGateCmdInput" placeholder="输入验收命令，例如：npm test / pytest / node --check src/index.mjs" value="${esc(gateCmdDraft)}" ${gateRunning || !isActive ? "disabled" : ""} />
        <button class="btn btn-sm btn-agy" id="btnDiffRunGate" ${gateRunning || !isActive ? "disabled" : ""}>${gateRunning ? '<span class="spinner"></span><span>执行中</span>' : `${IC.terminal}<span>运行门禁</span>`}</button>
        ${gateBadge}
        ${gate ? `<button class="btn btn-sm btn-ghost" id="btnDiffToggleGateLog">${gateLogOpen ? "收起日志" : "查看日志"}</button>` : ""}
      </div>
      ${gateLogHtml}
    `;

    document.getElementById("diffGateCmdInput")?.addEventListener("input", (e) => { gateCmdDraft = e.target.value; });
    document.getElementById("btnDiffToggleGateLog")?.addEventListener("click", () => { gateLogOpen = !gateLogOpen; render(); });
    document.getElementById("btnDiffRunGate")?.addEventListener("click", async () => {
      const cmd = gateCmdDraft.trim();
      if (!cmd) { alert("请先输入验收命令（如 npm test / pytest）"); return; }
      gateRunning = true;
      gateLogOpen = true;
      render();
      try {
        const resp = await fetch(`/api/swarm/workers/${encodeURIComponent(activeWorkerId)}/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ command: cmd }),
        });
        const d = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          alert(d.error || "门禁执行失败");
        } else {
          payload.gate = d.gate;
          if (payload.worktree) payload.worktree.gate = d.gate;
          if (onWorkerUpdated && d.worker) onWorkerUpdated(d.worker);
        }
      } finally {
        gateRunning = false;
        render();
      }
    });

    // File List (Left)
    const files = diff.files || [];
    filesEl.innerHTML = [
      `<div class="comm-file-item ${selectedFile === "" ? "active" : ""}" data-dfile="">
        <div class="comm-file-name"><span>全部改动文件 (${files.length})</span></div>
        <div class="comm-file-meta"><span class="diff-stat-add">+${diff.additions || 0}</span><span class="diff-stat-del">-${diff.deletions || 0}</span></div>
      </div>`,
      ...files.map((f) => `
        <div class="comm-file-item ${selectedFile === f.path ? "active" : ""}" data-dfile="${esc(f.path)}">
          <div class="comm-file-name">
            <span class="diff-st-tag diff-st-${esc(f.status)}">${esc(f.status)}</span>
            <span style="overflow:hidden;text-overflow:ellipsis;">${esc(f.path)}</span>
          </div>
          <div class="comm-file-meta"><span class="diff-stat-add">+${f.additions || 0}</span><span class="diff-stat-del">-${f.deletions || 0}</span></div>
        </div>`),
    ].join("");

    filesEl.querySelectorAll("[data-dfile]").forEach((item) => {
      item.addEventListener("click", () => {
        selectedFile = item.dataset.dfile;
        render();
      });
    });

    // Diff Viewer (Right)
    activeFileEl.textContent = selectedFile
      ? `${selectedFile}${gate?.ranAt ? ` · 最近门禁 ${fmtTime(gate.ranAt)}` : ""}`
      : `Unified Diff (${files.length} 个文件${diff.truncated ? " · 已截断" : ""})`;
    viewerEl.innerHTML = renderColorizedDiff(diff.unifiedDiff, selectedFile);

    // Footer buttons state
    btnDiscard.disabled = !isActive || merging || gateRunning;
    btnMerge.disabled = !isActive || merging || gateRunning;
    if (wt.status === "merged") {
      footHintEl.textContent = "该隔离分支的变更已安全合并至主工作区，临时 Worktree 已清理。";
    } else if (wt.status === "discarded") {
      footHintEl.textContent = "该隔离分支的变更已丢弃回滚，主工作区保持纯净。";
    } else if (gate && !gate.ok) {
      footHintEl.textContent = "提示：验收门禁未通过。建议回到看板对 Worker 原上下文「追问/返工」，或确认后强制合并。";
    } else {
      footHintEl.textContent = "安全三方合并：变更将应用回主工作区并保留在 Git 工作树供复核，同时自动清理临时 Worktree。";
    }
  }

  async function open(workerId) {
    selectedFile = "";
    gateCmdDraft = "";
    gateLogOpen = false;
    payload = null;
    modal.classList.add("open");
    viewerEl.innerHTML = `<div style="padding:28px;text-align:center;color:var(--text-2);font-size:12.5px;"><span class="spinner"></span> 正在计算隔离 Worktree Diff…</div>`;
    await load(workerId);
  }

  function close() {
    modal.classList.remove("open");
    activeWorkerId = null;
  }

  btnRefresh.addEventListener("click", () => { if (activeWorkerId) load(activeWorkerId); });
  btnClose.addEventListener("click", close);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });

  btnCopy.addEventListener("click", async () => {
    if (!payload?.diff?.unifiedDiff) return;
    await navigator.clipboard.writeText(payload.diff.unifiedDiff);
    btnCopy.innerHTML = `${IC.copy}<span>已复制</span>`;
    setTimeout(() => { btnCopy.innerHTML = `${IC.copy}<span>复制 Patch</span>`; }, 1200);
  });

  btnMerge.addEventListener("click", async () => {
    if (!activeWorkerId || !payload) return;
    const gate = payload.gate || payload.worktree?.gate;
    if (gate && !gate.ok) {
      if (!confirm("当前验收门禁未通过！确定仍要将这些改动合并回主工作区吗？")) return;
    }
    merging = true;
    render();
    try {
      const resp = await fetch(`/api/swarm/workers/${encodeURIComponent(activeWorkerId)}/merge`, { method: "POST" });
      const d = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        alert(d.error || "合并失败");
      } else {
        if (onWorkerUpdated && d.worker) onWorkerUpdated(d.worker);
        await load(activeWorkerId);
        alert(d.message || "已合并回主工作区。");
      }
    } finally {
      merging = false;
      render();
    }
  });

  btnDiscard.addEventListener("click", async () => {
    if (!activeWorkerId) return;
    if (!confirm("确认丢弃该隔离 Worktree 的所有代码改动并删除临时分支？（不可恢复，主工作区不受影响）")) return;
    merging = true;
    render();
    try {
      const resp = await fetch(`/api/swarm/workers/${encodeURIComponent(activeWorkerId)}/discard`, { method: "POST" });
      const d = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        alert(d.error || "丢弃失败");
      } else {
        if (onWorkerUpdated && d.worker) onWorkerUpdated(d.worker);
        await load(activeWorkerId);
      }
    } finally {
      merging = false;
      render();
    }
  });

  return { open, close };
}
