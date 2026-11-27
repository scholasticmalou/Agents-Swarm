const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktopBridge", {
  isDesktop: true,
  pickDirectory: (defaultPath) => ipcRenderer.invoke("pick-directory", defaultPath),
  toggleAlwaysOnTop: () => ipcRenderer.invoke("toggle-always-on-top"),
  getAlwaysOnTop: () => ipcRenderer.invoke("get-always-on-top"),
  wakeEngines: () => ipcRenderer.invoke("wake-engines"),
  exportMarkdown: (suggestedName, content) => ipcRenderer.invoke("export-markdown", suggestedName, content),
  openPath: (targetPath) => ipcRenderer.invoke("open-path", targetPath),
  getAppInfo: () => ipcRenderer.invoke("get-app-info"),
});
