const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("maverickDesktop", {
  isDesktopApp: true,
  getVersion: () => ipcRenderer.invoke("maverick:get-version"),
  checkForUpdates: () => ipcRenderer.invoke("maverick:check-updates"),
  installUpdate: () => ipcRenderer.invoke("maverick:install-update"),
  minimizeWindow: () => ipcRenderer.invoke("maverick:minimize-window"),
  closeApp: () => ipcRenderer.invoke("maverick:close-app"),
  openConfigFile: () => ipcRenderer.invoke("maverick:open-config"),
  onUpdateStatus: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("maverick:update-status", listener);
    return () => ipcRenderer.removeListener("maverick:update-status", listener);
  },
});
