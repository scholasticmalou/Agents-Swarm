import { BrowserWindow, Menu, app, dialog, ipcMain, shell } from "electron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeEngine, DATA_DIR, UI_URL } from "./engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const ICON_PATH = path.join(PROJECT_ROOT, "assets", "swarm-icon-v2.ico");
const RENDERER_HTML = path.join(__dirname, "renderer", "index.html");
const DESKTOP_LOG = path.join(DATA_DIR, "desktop.log");

function logDesktop(msg) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(DESKTOP_LOG, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch {
    // ignore
  }
}

process.on("uncaughtException", (err) => {
  logDesktop(`uncaughtException: ${err?.stack || err}`);
});
process.on("unhandledRejection", (err) => {
  logDesktop(`unhandledRejection: ${err?.stack || err}`);
});

app.setAppUserModelId("com.agentsswarm.desktop");
logDesktop(`Process starting (pid=${process.pid})`);

function bringToFront(win) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.moveTop();
  win.focus();
  // Bypass Windows foreground lock so double-clicking shortcut always brings window to top
  const wasPinned = win.isAlwaysOnTop();
  if (!wasPinned) {
    win.setAlwaysOnTop(true, "floating");
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.setAlwaysOnTop(false);
    }, 500);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  logDesktop(`Another instance holds the lock; signaling second-instance and quitting (pid=${process.pid})`);
  app.quit();
}

let mainWindow = null;
let engine = null;

function createWindow(url) {
  logDesktop(`Creating BrowserWindow -> ${url}`);
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 620,
    center: true,
    title: "Agents Swarm · 多智能体协作指挥台",
    backgroundColor: "#090d16",
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    autoHideMenuBar: true,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  Menu.setApplicationMenu(null);

  mainWindow.once("ready-to-show", () => {
    logDesktop("Window ready-to-show");
    bringToFront(mainWindow);
  });

  mainWindow.webContents.on("did-fail-load", (_e, code, desc, validatedURL) => {
    logDesktop(`did-fail-load (${code}) ${desc} url=${validatedURL}`);
  });

  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    logDesktop(`render-process-gone: ${JSON.stringify(details)}`);
  });

  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.control && input.shift && input.key.toLowerCase() === "i") {
      mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
    if (input.key === "F5" || (input.control && input.key.toLowerCase() === "r")) {
      mainWindow.webContents.reload();
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url: extUrl }) => {
    if (extUrl.startsWith("http://") || extUrl.startsWith("https://")) {
      shell.openExternal(extUrl);
    }
    return { action: "deny" };
  });

  // Native right-click context menu (Copy / Cut / Paste / Select All / Open Link / DevTools)
  mainWindow.webContents.on("context-menu", (_event, params) => {
    const template = [];
    if (params.isEditable) {
      template.push(
        { label: "撤销", role: "undo", enabled: params.editFlags.canUndo },
        { label: "重做", role: "redo", enabled: params.editFlags.canRedo },
        { type: "separator" },
        { label: "剪切", role: "cut", enabled: params.editFlags.canCut },
        { label: "复制", role: "copy", enabled: params.editFlags.canCopy },
        { label: "粘贴", role: "paste", enabled: params.editFlags.canPaste },
        { label: "删除", role: "delete", enabled: params.editFlags.canDelete },
        { type: "separator" },
        { label: "全选", role: "selectAll" }
      );
    } else {
      if (params.selectionText && params.selectionText.trim()) {
        template.push({ label: "复制选中文本", role: "copy" });
      }
      if (params.linkURL && (params.linkURL.startsWith("http://") || params.linkURL.startsWith("https://"))) {
        template.push(
          { label: "在浏览器中打开链接", click: () => shell.openExternal(params.linkURL) },
          {
            label: "复制链接地址",
            click: () => {
              import("electron").then(({ clipboard }) => clipboard.writeText(params.linkURL)).catch(() => {});
            },
          }
        );
      }
      if (template.length > 0) template.push({ type: "separator" });
      template.push(
        { label: "全选", role: "selectAll" },
        { type: "separator" },
        { label: "刷新界面 (F5)", click: () => mainWindow?.webContents.reload() },
        { label: "开发者工具", click: () => mainWindow?.webContents.toggleDevTools() }
      );
    }
    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window: mainWindow });
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.loadURL(url);
}

function registerIpc() {
  ipcMain.handle("pick-directory", async (_ev, defaultPath) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "选择项目工作目录",
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
      properties: ["openDirectory"],
    });
    if (res.canceled || !res.filePaths?.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle("toggle-always-on-top", () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isAlwaysOnTop();
    mainWindow.setAlwaysOnTop(next, "floating");
    return next;
  });

  ipcMain.handle("get-always-on-top", () => {
    return mainWindow ? mainWindow.isAlwaysOnTop() : false;
  });

  ipcMain.handle("wake-engines", async () => {
    if (!engine) return null;
    return engine.wakeBothEngines({ rescanPlugins: true });
  });

  ipcMain.handle("export-markdown", async (_ev, suggestedName, content) => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: "导出 Agents Swarm 协作记录",
      defaultPath: suggestedName || "agents-swarm-transcript.md",
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (res.canceled || !res.filePath) return { saved: false };
    fs.writeFileSync(res.filePath, String(content || ""), "utf8");
    return { saved: true, filePath: res.filePath };
  });

  ipcMain.handle("open-path", async (_ev, targetPath) => {
    if (targetPath && fs.existsSync(targetPath)) {
      await shell.openPath(targetPath);
      return true;
    }
    return false;
  });

  ipcMain.handle("get-app-info", () => ({
    version: app.getVersion(),
    url: UI_URL,
    platform: process.platform,
  }));
}

app.on("second-instance", () => {
  logDesktop("second-instance triggered");
  if (mainWindow && !mainWindow.isDestroyed()) {
    bringToFront(mainWindow);
  } else {
    createWindow(UI_URL);
  }
});

if (gotLock) {
  app.whenReady().then(async () => {
    registerIpc();
    engine = new BridgeEngine({
      rendererHtmlPath: RENDERER_HTML,
      iconAssetsDir: path.join(PROJECT_ROOT, "icon_assets"),
    });
    const { url } = await engine.start();
    createWindow(url);
    // Wake both Antigravity & Codex simultaneously as soon as the desktop app starts
    engine.wakeBothEngines().catch(() => {});
  });
}

app.on("before-quit", () => {
  if (engine) {
    engine.stop();
  }
});

app.on("window-all-closed", () => {
  app.quit();
});
