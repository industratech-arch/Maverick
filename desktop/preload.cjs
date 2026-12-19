const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("maverickDesktop", {
  isDesktopApp: true,
  getVersion: () => ipcRenderer.invoke("maverick:get-version"),
  checkForUpdates: () => ipcRenderer.invoke("maverick:check-updates"),
  installUpdate: () => ipcRenderer.invoke("maverick:install-update"),
  onUpdateStatus: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("maverick:update-status", listener);
    return () => ipcRenderer.removeListener("maverick:update-status", listener);
  },
});
