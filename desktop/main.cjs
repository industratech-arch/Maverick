const {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  screen,
  session,
  shell,
  Tray,
  Menu,
  nativeImage,
} = require("electron");
const { autoUpdater } = require("electron-updater");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const ROOT_DIR = app.isPackaged
  ? path.join(process.resourcesPath, "app")
  : path.resolve(__dirname, "..");
const BUNDLED_SERVER = path.join(
  ROOT_DIR,
  "desktop",
  "bundled-server",
  "server.cjs"
);
const APPS_CONFIG_PATH = path.join(ROOT_DIR, "desktop", "apps.config.json");
const PORT = 3456;
const APP_URL = `http://127.0.0.1:${PORT}`;

let mainWindow = null;
let serverProcess = null;
let tray = null;

function getSettingsPath() {
  return path.join(app.getPath("userData"), "settings.json");
}

function getDisplayTargetPath() {
  return path.join(app.getPath("userData"), "display-target.json");
}

function loadSettings() {
  try {
    const raw = fs.readFileSync(getSettingsPath(), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveSettings(patch) {
  try {
    const next = { ...loadSettings(), ...patch };
    fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true });
    fs.writeFileSync(getSettingsPath(), JSON.stringify(next, null, 2), "utf8");
  } catch {
    // Ignore non-fatal settings write errors.
  }
}

function getOrderedDisplays() {
  const primaryId = screen.getPrimaryDisplay().id;
  const all = screen.getAllDisplays().slice();
  // Sort left-to-right (top-to-bottom on tie) so Screen 1 / Screen 2 match physical desk order.
  all.sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
  return all.map((d, i) => ({
    index: i + 1,
    id: d.id,
    width: d.bounds.width,
    height: d.bounds.height,
    isPrimary: d.id === primaryId,
    bounds: d.bounds,
    workArea: d.workArea,
  }));
}

function resolveActiveDisplay(ordered) {
  if (!ordered.length) return null;
  const settings = loadSettings();
  if (typeof settings.displayId === "number") {
    const byId = ordered.find((d) => d.id === settings.displayId);
    if (byId) return byId;
  }
  if (
    typeof settings.displayIndex === "number" &&
    settings.displayIndex >= 1 &&
    settings.displayIndex <= ordered.length
  ) {
    return ordered[settings.displayIndex - 1];
  }
  return ordered.find((d) => d.isPrimary) || ordered[0];
}

function getDisplaysState() {
  const ordered = getOrderedDisplays();
  const active = resolveActiveDisplay(ordered);
  const work =
    ordered.find((d) => active && d.id !== active.id) || active || null;
  return {
    displays: ordered.map(({ index, id, width, height, isPrimary }) => ({
      index,
      id,
      width,
      height,
      isPrimary,
    })),
    activeDisplayIndex: active ? active.index : 1,
    workDisplayIndex: work ? work.index : 1,
    activeDisplay: active,
    workDisplay: work,
  };
}

function writeDisplayTargetFile(state) {
  try {
    const targetPath = getDisplayTargetPath();
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(
      targetPath,
      JSON.stringify(
        {
          maverickPid: process.pid,
          activeDisplayIndex: state.activeDisplayIndex,
          workDisplayIndex: state.workDisplayIndex,
          hasSeparateWorkDisplay: Boolean(
            state.activeDisplay &&
              state.workDisplay &&
              state.activeDisplay.id !== state.workDisplay.id
          ),
          activeBounds: state.activeDisplay ? state.activeDisplay.bounds : null,
          workBounds: state.workDisplay ? state.workDisplay.workArea : null,
        },
        null,
        2
      ),
      "utf8"
    );
  } catch {
    // Ignore non-fatal write errors.
  }
}

function broadcastDisplayState() {
  const state = getDisplaysState();
  writeDisplayTargetFile(state);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("maverick:display-change", {
      displays: state.displays,
      activeDisplayIndex: state.activeDisplayIndex,
      workDisplayIndex: state.workDisplayIndex,
    });
  }
  refreshTrayMenu();
  return state;
}

function moveWindowToDisplay(displayNumber) {
  const ordered = getOrderedDisplays();
  if (!ordered.length) {
    return {
      ok: false,
      displays: [],
      activeDisplayIndex: 1,
      workDisplayIndex: 1,
      message: "No displays detected.",
    };
  }
  const idx = Math.trunc(Number(displayNumber));
  if (!Number.isFinite(idx) || idx < 1 || idx > ordered.length) {
    const cur = getDisplaysState();
    return {
      ok: false,
      displays: cur.displays,
      activeDisplayIndex: cur.activeDisplayIndex,
      workDisplayIndex: cur.workDisplayIndex,
      message: `Screen ${displayNumber} not found. Connected screens: 1 to ${ordered.length}.`,
    };
  }
  const target = ordered[idx - 1];
  saveSettings({ displayId: target.id, displayIndex: target.index });

  if (mainWindow && !mainWindow.isDestroyed()) {
    const wasFull = mainWindow.isFullScreen();
    if (wasFull) mainWindow.setFullScreen(false);
    mainWindow.setBounds({
      x: target.bounds.x,
      y: target.bounds.y,
      width: target.bounds.width,
      height: target.bounds.height,
    });
    mainWindow.show();
    mainWindow.setFullScreen(true);
    mainWindow.focus();
  }

  const next = broadcastDisplayState();
  const extra =
    next.displays.length > 1
      ? ` Apps open on Screen ${next.workDisplayIndex}.`
      : "";
  return {
    ok: true,
    displays: next.displays,
    activeDisplayIndex: next.activeDisplayIndex,
    workDisplayIndex: next.workDisplayIndex,
    message: `Moved to Screen ${next.activeDisplayIndex}.${extra}`,
  };
}

function parseEnvFile(filePath) {
  const result = {};
  try {
    if (!fs.existsSync(filePath)) return result;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const cleaned = trimmed.startsWith("export ")
        ? trimmed.slice(7).trim()
        : trimmed;
      const eqIndex = cleaned.indexOf("=");
      if (eqIndex <= 0) continue;
      const key = cleaned.slice(0, eqIndex).trim();
      let value = cleaned.slice(eqIndex + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (key) {
        result[key] = value;
      }
    }
  } catch {
    // Ignore unreadable .env files and fall through to other sources.
  }
  return result;
}

function getUserEnvPath() {
  return path.join(app.getPath("userData"), ".env");
}

function ensureUserEnvTemplate() {
  const envPath = getUserEnvPath();
  if (!fs.existsSync(envPath)) {
    fs.mkdirSync(path.dirname(envPath), { recursive: true });
    fs.writeFileSync(
      envPath,
      [
        "# Maverick Desktop Configuration",
        "# Paste your Gemini API key below and restart Maverick.",
        "# This file stays untouched when Maverick installs automatic updates.",
        "GEMINI_API_KEY=",
        "",
        "# Optional: if your GitHub repo is Private, add a read-only token",
        "# (Contents: Read-only on industratech-arch/Maverick) for auto-updates:",
        "# GH_TOKEN=",
        "",
      ].join("\n"),
      "utf8"
    );
  }
  return envPath;
}

function resolveEnvVar(name) {
  if (process.env[name] && process.env[name].trim()) {
    return process.env[name].trim();
  }

  const candidateFiles = [
    getUserEnvPath(),
    path.join(path.dirname(app.getPath("exe")), ".env"),
  ];
  if (!app.isPackaged) {
    candidateFiles.push(path.join(ROOT_DIR, ".env"));
  }

  for (const filePath of candidateFiles) {
    const vars = parseEnvFile(filePath);
    if (vars[name] && vars[name].trim()) {
      return vars[name].trim();
    }
  }
  return "";
}

function resolveGeminiApiKey() {
  return resolveEnvVar("GEMINI_API_KEY");
}

function openConfigFile() {
  const envPath = ensureUserEnvTemplate();
  shell.showItemInFolder(envPath);
  void shell.openPath(envPath);
}

function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("maverick:update-status", payload);
  }
}

function logMain(message) {
  try {
    const file = path.join(app.getPath("userData"), "desktop.log");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `[${new Date().toISOString()}] [main] ${message}\n`, "utf8");
  } catch {
    // Non-fatal.
  }
}

function configureAutoUpdater() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;

  const ghToken = resolveEnvVar("GH_TOKEN");
  if (ghToken) {
    autoUpdater.setFeedURL({
      provider: "github",
      owner: "industratech-arch",
      repo: "Maverick",
      private: true,
      token: ghToken,
    });
    logMain(`Auto-updater initialized v${app.getVersion()} (private repo via GH_TOKEN).`);
  } else {
    logMain(`Auto-updater initialized v${app.getVersion()} (public repo feed).`);
  }

  autoUpdater.on("checking-for-update", () => {
    logMain(`Checking for updates (current v${app.getVersion()})...`);
    sendUpdateStatus({ status: "checking", version: app.getVersion() });
  });

  autoUpdater.on("update-available", (info) => {
    logMain(`Update available: v${info?.version || "?"} (current v${app.getVersion()}).`);
    sendUpdateStatus({
      status: "available",
      version: app.getVersion(),
      nextVersion: info?.version,
    });
  });

  autoUpdater.on("update-not-available", (info) => {
    logMain(
      `No update available (current v${app.getVersion()}, remote latest v${info?.version || "?"}).`
    );
    sendUpdateStatus({
      status: "up-to-date",
      version: app.getVersion(),
      nextVersion: info?.version,
    });
  });

  autoUpdater.on("download-progress", (progress) => {
    sendUpdateStatus({
      status: "downloading",
      version: app.getVersion(),
      percent: Math.round(progress?.percent || 0),
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    const nextVersion = info?.version || "";
    logMain(`Update downloaded: v${nextVersion}. Prompting to restart & install.`);
    sendUpdateStatus({
      status: "downloaded",
      version: app.getVersion(),
      nextVersion,
    });
    if (app.isPackaged) {
      void dialog
        .showMessageBox(mainWindow || undefined, {
          type: "info",
          title: "Maverick Update Ready",
          message: `Maverick v${nextVersion} has been downloaded.`,
          detail:
            "Restart now to install the update automatically, or choose Later to install when you close Maverick.",
          buttons: ["Restart & Install", "Later"],
          defaultId: 0,
          cancelId: 1,
        })
        .then(({ response }) => {
          if (response === 0) {
            logMain(`User accepted Restart & Install for v${nextVersion}.`);
            autoUpdater.quitAndInstall(false, true);
          }
        })
        .catch(() => {});
    }
  });

  autoUpdater.on("error", (err) => {
    const raw = err?.message || "Unable to check for updates right now.";
    logMain(`Auto-updater error: ${raw.split("\n")[0]}`);
    const friendly = /404|releases\.atom|authentication token/i.test(raw)
      ? "Could not reach GitHub Releases. Set repo to Public or add a read-only GH_TOKEN in your local .env file."
      : raw.split("\n")[0].slice(0, 180);
    sendUpdateStatus({
      status: "error",
      version: app.getVersion(),
      message: friendly,
    });
  });

  ipcMain.handle("maverick:get-version", () => app.getVersion());

  ipcMain.handle("maverick:check-updates", async () => {
    if (!app.isPackaged) {
      const payload = {
        status: "dev",
        version: app.getVersion(),
        message: "Automatic updates run in the packaged desktop installer.",
      };
      sendUpdateStatus(payload);
      return payload;
    }
    try {
      await autoUpdater.checkForUpdates();
      return { ok: true };
    } catch (err) {
      const payload = {
        status: "error",
        version: app.getVersion(),
        message: err?.message || "Could not check for updates.",
      };
      sendUpdateStatus(payload);
      return payload;
    }
  });

  ipcMain.handle("maverick:install-update", () => {
    if (app.isPackaged) {
      autoUpdater.quitAndInstall(false, true);
    }
  });

  ipcMain.handle("maverick:minimize-window", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.minimize();
    }
  });

  ipcMain.handle("maverick:close-app", () => {
    app.quit();
  });

  ipcMain.handle("maverick:open-config", () => {
    openConfigFile();
  });

  ipcMain.handle("maverick:get-displays", () => {
    const state = getDisplaysState();
    writeDisplayTargetFile(state);
    return {
      displays: state.displays,
      activeDisplayIndex: state.activeDisplayIndex,
      workDisplayIndex: state.workDisplayIndex,
    };
  });

  ipcMain.handle("maverick:move-to-display", (_event, displayNumber) => {
    return moveWindowToDisplay(displayNumber);
  });
}

function waitForServer(retries = 60) {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      if (serverProcess && serverProcess.exitCode !== null) {
        reject(
          new Error(
            `Local Maverick server exited early (code ${serverProcess.exitCode}).`
          )
        );
        return;
      }
      const req = http.get(`${APP_URL}/api/desktop/status`, (res) => {
        res.resume();
        resolve();
      });
      req.on("error", () => {
        if (left <= 0) {
          reject(new Error("Local Maverick server did not start in time."));
          return;
        }
        setTimeout(() => attempt(left - 1), 250);
      });
      req.setTimeout(500, () => req.destroy());
    };
    attempt(retries);
  });
}

function startLocalServer(geminiApiKey) {
  const baseEnv = {
    ...process.env,
    PORT: String(PORT),
    NODE_ENV: "production",
    MAVERICK_DESKTOP_MODE: "true",
    MAVERICK_ROOT_DIR: ROOT_DIR,
    MAVERICK_APPS_CONFIG: APPS_CONFIG_PATH,
    MAVERICK_DISPLAY_TARGET_FILE: getDisplayTargetPath(),
    MAVERICK_APP_VERSION: app.getVersion(),
    MAVERICK_APP_PATHS_FILE: path.join(app.getPath("userData"), "app-paths.json"),
    MAVERICK_ACCESS_LOCK_FILE: path.join(app.getPath("userData"), "access-lock.json"),
    ...(geminiApiKey ? { GEMINI_API_KEY: geminiApiKey } : {}),
  };

  let stderrTail = "";
  const attachErrorBuffer = (proc) => {
    if (proc.stderr) {
      proc.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-1200);
        process.stderr.write(chunk);
      });
    }
    proc.on("error", (err) => {
      stderrTail = (stderrTail + "\n" + (err?.message || String(err))).slice(-1200);
    });
  };

  // Prefer the self-contained bundled server using Electron's embedded Node runtime.
  if (fs.existsSync(BUNDLED_SERVER)) {
    serverProcess = spawn(process.execPath, [BUNDLED_SERVER], {
      cwd: ROOT_DIR,
      env: {
        ...baseEnv,
        ELECTRON_RUN_AS_NODE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    attachErrorBuffer(serverProcess);
    return () => stderrTail;
  }

  if (app.isPackaged) {
    throw new Error("Bundled Maverick server file is missing from this installer.");
  }

  // Fallback for unpackaged local development before running build:desktop-server.
  const npmBin = process.platform === "win32" ? "npx.cmd" : "npx";
  serverProcess = spawn(npmBin, ["tsx", "server.ts"], {
    cwd: ROOT_DIR,
    env: baseEnv,
    stdio: ["ignore", "inherit", "pipe"],
    shell: false,
  });
  attachErrorBuffer(serverProcess);
  return () => stderrTail;
}

function createWindow() {
  const state = getDisplaysState();
  writeDisplayTargetFile(state);
  const target = state.activeDisplay;
  const bounds = target ? target.bounds : { x: undefined, y: undefined, width: 1440, height: 900 };

  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    fullscreen: true,
    backgroundColor: "#020508",
    autoHideMenuBar: true,
    title: "Maverick",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Grant microphone permission only for our local 127.0.0.1 app origin.
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback) => {
      const url = webContents.getURL();
      if (permission === "media" && url.startsWith(APP_URL)) {
        callback(true);
      } else {
        callback(false);
      }
    }
  );

  const loadFresh = async () => {
    try {
      await session.defaultSession.clearStorageData({
        origin: APP_URL,
        storages: ["serviceworkers", "cachestorage"],
      });
    } catch {
      // Ignore storage cleanup errors.
    }
    try {
      await session.defaultSession.clearCache();
    } catch {
      // Ignore cache cleanup errors.
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(APP_URL, {
        extraHeaders: "pragma: no-cache\nCache-Control: no-cache\n",
      });
    }
  };
  void loadFresh();

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function toggleWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
}

function refreshTrayMenu() {
  if (!tray) return;
  const state = getDisplaysState();
  const screenItems = state.displays.map((d) => ({
    label: `Screen ${d.index} (${d.width}×${d.height}${d.isPrimary ? " · Primary" : ""})`,
    type: "radio",
    checked: d.index === state.activeDisplayIndex,
    click: () => {
      moveWindowToDisplay(d.index);
    },
  }));

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Show / Hide Maverick", click: toggleWindow },
      {
        label: "Display Screen",
        submenu: screenItems,
      },
      {
        label: "Toggle Fullscreen",
        click: () => {
          if (mainWindow) mainWindow.setFullScreen(!mainWindow.isFullScreen());
        },
      },
      { label: "Open Config (.env)", click: openConfigFile },
      {
        label: "Lock Maverick",
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("maverick:force-lock");
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: "Check for Updates",
        click: () => {
          if (app.isPackaged) {
            void autoUpdater.checkForUpdates();
          } else {
            sendUpdateStatus({
              status: "dev",
              version: app.getVersion(),
              message:
                "Automatic updates run in the packaged desktop installer.",
            });
          }
        },
      },
      { type: "separator" },
      { label: "Quit", click: () => app.quit() },
    ])
  );
}

function setupTray() {
  const iconPath = path.resolve(ROOT_DIR, "public", "pwa-192x192.png");
  const icon = nativeImage
    .createFromPath(iconPath)
    .resize({ width: 18, height: 18 });
  tray = new Tray(icon);
  tray.setToolTip("Maverick");
  refreshTrayMenu();
  tray.on("click", toggleWindow);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    configureAutoUpdater();

    const geminiApiKey = resolveGeminiApiKey();
    if (!geminiApiKey && app.isPackaged) {
      const envPath = ensureUserEnvTemplate();
      const { response } = await dialog.showMessageBox({
        type: "info",
        title: "Maverick — Add Your Gemini API Key",
        message: "Maverick needs your Gemini API key before live voice can connect.",
        detail: `Paste your key after GEMINI_API_KEY= in:\n${envPath}\n\nThen restart Maverick. This file stays saved across automatic updates.`,
        buttons: ["Open Config File", "Continue Anyway"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) {
        openConfigFile();
      }
    }

    let getStderr = () => "";
    try {
      getStderr = startLocalServer(geminiApiKey);
      await waitForServer();
    } catch (err) {
      const details = getStderr().trim();
      dialog.showErrorBox(
        "Maverick Could Not Start",
        `${err instanceof Error ? err.message : String(err)}${
          details ? `\n\n${details}` : ""
        }`
      );
      app.quit();
      return;
    }

    createWindow();
    setupTray();

    screen.on("display-added", () => {
      broadcastDisplayState();
    });
    screen.on("display-removed", () => {
      const next = broadcastDisplayState();
      if (mainWindow && !mainWindow.isDestroyed() && next.activeDisplay) {
        mainWindow.setFullScreen(false);
        mainWindow.setBounds(next.activeDisplay.bounds);
        mainWindow.setFullScreen(true);
      }
    });

    // Global shortcut to summon Maverick over any 3rd-party desktop app.
    globalShortcut.register("CommandOrControl+Shift+M", toggleWindow);

    // Silently check for published updates shortly after launch in packaged builds.
    if (app.isPackaged) {
      setTimeout(() => {
        void autoUpdater.checkForUpdates().catch(() => {});
      }, 6000);
    }
  });
}

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill("SIGTERM");
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
