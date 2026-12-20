const {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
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

function configureAutoUpdater() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  const ghToken = resolveEnvVar("GH_TOKEN");
  if (ghToken) {
    autoUpdater.setFeedURL({
      provider: "github",
      owner: "industratech-arch",
      repo: "Maverick",
      private: true,
      token: ghToken,
    });
  }

  autoUpdater.on("checking-for-update", () => {
    sendUpdateStatus({ status: "checking", version: app.getVersion() });
  });

  autoUpdater.on("update-available", (info) => {
    sendUpdateStatus({
      status: "available",
      version: app.getVersion(),
      nextVersion: info?.version,
    });
  });

  autoUpdater.on("update-not-available", () => {
    sendUpdateStatus({ status: "up-to-date", version: app.getVersion() });
  });

  autoUpdater.on("download-progress", (progress) => {
    sendUpdateStatus({
      status: "downloading",
      version: app.getVersion(),
      percent: Math.round(progress?.percent || 0),
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    sendUpdateStatus({
      status: "downloaded",
      version: app.getVersion(),
      nextVersion: info?.version,
    });
  });

  autoUpdater.on("error", (err) => {
    const raw = err?.message || "Unable to check for updates right now.";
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
      autoUpdater.quitAndInstall();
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
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    fullscreen: true,
    backgroundColor: "#060A12",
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

  mainWindow.loadURL(APP_URL);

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

function setupTray() {
  const iconPath = path.resolve(ROOT_DIR, "public", "pwa-192x192.png");
  const icon = nativeImage
    .createFromPath(iconPath)
    .resize({ width: 18, height: 18 });
  tray = new Tray(icon);
  tray.setToolTip("Maverick");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Show / Hide Maverick", click: toggleWindow },
      {
        label: "Toggle Fullscreen",
        click: () => {
          if (mainWindow) mainWindow.setFullScreen(!mainWindow.isFullScreen());
        },
      },
      { label: "Open Config (.env)", click: openConfigFile },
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

    // Global shortcut to summon Maverick over any 3rd-party desktop app.
    globalShortcut.register("CommandOrControl+Shift+M", toggleWindow);

    // Silently check for published updates shortly after launch in packaged builds.
    if (app.isPackaged) {
      setTimeout(() => {
        void autoUpdater.checkForUpdatesAndNotify().catch(() => {});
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
