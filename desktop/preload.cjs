const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("maverickDesktop", {
  isDesktopApp: true,
  getVersion: () => ipcRenderer.invoke("maverick:get-version"),
  checkForUpdates: () => ipcRenderer.invoke("maverick:check-updates"),
  installUpdate: () => ipcRenderer.invoke("maverick:install-update"),
  minimizeWindow: () => ipcRenderer.invoke("maverick:minimize-window"),
  closeApp: () => ipcRenderer.invoke("maverick:close-app"),
  openConfigFile: () => ipcRenderer.invoke("maverick:open-config"),
  getDisplays: () => ipcRenderer.invoke("maverick:get-displays"),
  moveToDisplay: (displayNumber) =>
    ipcRenderer.invoke("maverick:move-to-display", Number(displayNumber)),
  onDisplayChange: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("maverick:display-change", listener);
    return () => ipcRenderer.removeListener("maverick:display-change", listener);
  },
  onUpdateStatus: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("maverick:update-status", listener);
    return () => ipcRenderer.removeListener("maverick:update-status", listener);
  },
  onForceLock: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = () => callback();
    ipcRenderer.on("maverick:force-lock", listener);
    return () => ipcRenderer.removeListener("maverick:force-lock", listener);
  },
});
