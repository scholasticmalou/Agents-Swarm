// Project communication/ Archive Viewer Modal

import { IC } from "./assets.js";
import { codeBlockStore, esc, fmtTime, renderMarkdown } from "./markdown.js";

function fileUrlToLocalPath(href) {
  try {
    const raw = String(href || "").trim();
    if (!raw.startsWith("file://")) return "";
    let p = decodeURIComponent(raw.replace(/^file:\/+/i, ""));
    if (/^[a-zA-Z]:/.test(p)) {
      return p.replace(/\//g, "\\");
    }
    return `/${p}`;
  } catch {
    return "";
  }
}

export function initCommViewer({ bridge, getCurrentProjectCwd, settingsModal }) {
  const commState = { cwd: "", commDir: "", files: [], selectedName: "", rawContent: "", showRaw: false };

  function renderCommViewerContent() {
    const box = document.getElementById("commViewerContent");
    if (!commState.selectedName) {
      box.innerHTML = `<div style="color:var(--text-2);padding:28px;text-align:center;">该项目的 <code>communication/</code> 目录下暂无 Agent 协作记录。<br/>当多引擎产生派单与汇报后，会自动归档至此并更新 <code>INDEX.md</code>。</div>`;
      return;
    }
    if (commState.showRaw) {
      box.innerHTML = `<pre class="comm-raw">${esc(commState.rawContent)}</pre>`;
    } else {
      box.innerHTML = renderMarkdown(commState.rawContent);
      box.querySelectorAll(".code-copy").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const code = codeBlockStore.get(btn.dataset.cid);
          if (code != null) {
            await navigator.clipboard.writeText(code);
            btn.textContent = "已复制";
            setTimeout(() => (btn.textContent = "复制代码"), 1200);
          }
        });
      });
      box.querySelectorAll(".md-file-link").forEach((a) => {
        a.addEventListener("click", (e) => {
          e.preventDefault();
          const localPath = fileUrlToLocalPath(a.dataset.fileUri || a.dataset.fileHref || a.getAttribute("href"));
          if (localPath && bridge) bridge.openPath(localPath);
        });
      });
    }
  }

  async function openCommFile(name) {
    commState.selectedName = name;
    document.getElementById("commActiveFile").textContent = name;
    renderCommFileList();
    const resp = await fetch(`/api/communication/file?cwd=${encodeURIComponent(commState.cwd)}&name=${encodeURIComponent(name)}`);
    commState.rawContent = resp.ok ? ((await resp.json()).content || "") : "读取文件失败。";
    renderCommViewerContent();
  }

  function renderCommFileList() {
    const listEl = document.getElementById("commFileList");
    if (!commState.files.length) {
      listEl.innerHTML = `<div style="color:var(--text-2);font-size:12px;padding:14px;text-align:center;">暂无记录</div>`;
      return;
    }
    listEl.innerHTML = commState.files
      .map((f) => {
        const kb = f.size >= 1024 ? `${(f.size / 1024).toFixed(1)} KB` : `${f.size} B`;
        return `<div class="comm-file-item ${f.name === commState.selectedName ? "active" : ""}" data-fname="${esc(f.name)}"><div class="comm-file-row"><div class="comm-file-name">${IC.fileText}<span>${esc(f.name)}</span></div><button class="btn btn-icon-sm comm-file-del" data-del-fname="${esc(f.name)}" title="删除此归档文件">${IC.trash}</button></div><div class="comm-file-meta"><span>${kb}</span><span>${fmtTime(f.mtime)}</span></div></div>`;
      })
      .join("");
    listEl.querySelectorAll(".comm-file-item").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.closest(".comm-file-del")) return;
        openCommFile(el.dataset.fname);
      });
    });
    listEl.querySelectorAll(".comm-file-del").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const fname = btn.dataset.delFname;
        if (!fname) return;
        if (!confirm(`确认永久删除归档文件 "${fname}"？（删除后将自动重建 INDEX.md）`)) return;
        const resp = await fetch(`/api/communication/file?cwd=${encodeURIComponent(commState.cwd)}&name=${encodeURIComponent(fname)}`, {
          method: "DELETE",
        });
        if (!resp.ok) {
          const err = await resp.json().catch(() => ({}));
          alert(err.error || "删除失败");
          return;
        }
        if (commState.selectedName === fname) commState.selectedName = "";
        await loadCommDir(commState.cwd);
      });
    });
  }

  async function loadCommDir(cwd) {
    commState.cwd = cwd || getCurrentProjectCwd();
    const resp = await fetch(`/api/communication?cwd=${encodeURIComponent(commState.cwd)}`);
    const data = await resp.json();
    commState.commDir = data.commDir || `${commState.cwd}\\communication`;
    commState.files = data.files || [];
    document.getElementById("commDirLabel").textContent = commState.commDir;
    document.getElementById("commDirLabel").title = commState.commDir;
    if (commState.files.length > 0) {
      const keep = commState.files.some((f) => f.name === commState.selectedName) ? commState.selectedName : commState.files[0].name;
      await openCommFile(keep);
    } else {
      commState.selectedName = "";
      commState.rawContent = "";
      document.getElementById("commActiveFile").textContent = "暂无记录";
      renderCommFileList();
      renderCommViewerContent();
    }
  }

  document.getElementById("btnCommLog").addEventListener("click", async () => {
    settingsModal.classList.remove("open");
    document.getElementById("commModal").classList.add("open");
    await loadCommDir(getCurrentProjectCwd());
  });
  document.getElementById("btnCommClose").addEventListener("click", () => document.getElementById("commModal").classList.remove("open"));
  document.getElementById("commModal").addEventListener("click", (e) => {
    if (e.target.id === "commModal") document.getElementById("commModal").classList.remove("open");
  });
  document.getElementById("btnCommRefresh").addEventListener("click", () => loadCommDir(commState.cwd));
  document.getElementById("btnCommPickDir").addEventListener("click", async () => {
    if (!bridge) return;
    const p = await bridge.pickDirectory(commState.cwd);
    if (p) await loadCommDir(p);
  });
  document.getElementById("btnCommOpenFolder").addEventListener("click", () => {
    if (bridge && commState.commDir) bridge.openPath(commState.commDir);
  });
  document.getElementById("btnCommToggleRaw").addEventListener("click", () => {
    commState.showRaw = !commState.showRaw;
    document.getElementById("btnCommToggleRaw").textContent = commState.showRaw ? "渲染视图" : "源码视图";
    renderCommViewerContent();
  });
  document.getElementById("btnCommCopy").addEventListener("click", async () => {
    if (!commState.rawContent) return;
    await navigator.clipboard.writeText(commState.rawContent);
    const btn = document.getElementById("btnCommCopy");
    btn.innerHTML = `${IC.copy}<span>已复制</span>`;
    setTimeout(() => (btn.innerHTML = `${IC.copy}<span>复制全文</span>`), 1200);
  });
}
