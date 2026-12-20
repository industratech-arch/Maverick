import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface DesktopAppEntry {
  id: string;
  name: string;
  category: string;
  darwin: string;
  win32: string;
  linux: string;
  source?: "curated" | "discovered";
  shortcutPath?: string;
}

export interface DesktopActionResult {
  ok: boolean;
  message: string;
  executed: boolean;
  target?: string;
  savedPath?: string;
}

export type MediaCommand =
  | "play_pause"
  | "next"
  | "previous"
  | "volume_up"
  | "volume_down"
  | "mute";

const ALLOWED_MEDIA_COMMANDS = new Set<MediaCommand>([
  "play_pause",
  "next",
  "previous",
  "volume_up",
  "volume_down",
  "mute",
]);

function resolveAppsConfigPath(): string {
  if (process.env.MAVERICK_APPS_CONFIG) {
    return path.resolve(process.env.MAVERICK_APPS_CONFIG);
  }
  if (process.env.MAVERICK_ROOT_DIR) {
    return path.resolve(
      process.env.MAVERICK_ROOT_DIR,
      "desktop",
      "apps.config.json"
    );
  }
  return path.resolve(__dirname, "apps.config.json");
}

function loadAppCatalog(): DesktopAppEntry[] {
  const configPath = resolveAppsConfigPath();
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as { apps?: DesktopAppEntry[] };
    if (!Array.isArray(parsed.apps)) return [];
    return parsed.apps
      .filter(
        (item): item is DesktopAppEntry =>
          typeof item?.id === "string" &&
          typeof item?.name === "string" &&
          typeof item?.category === "string"
      )
      .map((item) => ({ ...item, source: "curated" as const }));
  } catch {
    return [];
  }
}

let cachedDiscovered: { at: number; apps: DesktopAppEntry[] } | null = null;

function walkShortcuts(dir: string, ext: string, out: DesktopAppEntry[], maxDepth = 3, depth = 0) {
  if (depth > maxDepth || out.length >= 160) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (out.length >= 160) break;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkShortcuts(full, ext, out, maxDepth, depth + 1);
    } else if (entry.name.toLowerCase().endsWith(ext)) {
      const base = entry.name.slice(0, -ext.length).trim();
      if (!base || /uninstall|readme|help|manual|website|updater/i.test(base)) continue;
      const id = base.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      if (!id) continue;
      out.push({
        id,
        name: base,
        category: "Installed",
        darwin: ext === ".app" ? base : "",
        win32: ext === ".lnk" ? full : "",
        linux: ext === ".desktop" ? base : "",
        source: "discovered",
        shortcutPath: full,
      });
    }
  }
}

function scanInstalledApps(): DesktopAppEntry[] {
  if (!isDesktopModeEnabled()) return [];
  const now = Date.now();
  if (cachedDiscovered && now - cachedDiscovered.at < 60_000) {
    return cachedDiscovered.apps;
  }

  const found: DesktopAppEntry[] = [];
  if (process.platform === "win32") {
    const dirs = [
      path.join(process.env.ProgramData || "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs"),
      path.join(process.env.APPDATA || "", "Microsoft", "Windows", "Start Menu", "Programs"),
      path.join(os.homedir(), "Desktop"),
    ].filter(Boolean);
    for (const d of dirs) walkShortcuts(d, ".lnk", found, 3);
  } else if (process.platform === "darwin") {
    walkShortcuts("/Applications", ".app", found, 1);
    walkShortcuts(path.join(os.homedir(), "Applications"), ".app", found, 1);
  } else {
    walkShortcuts("/usr/share/applications", ".desktop", found, 1);
  }

  const deduped = new Map<string, DesktopAppEntry>();
  for (const app of found) {
    if (!deduped.has(app.id)) deduped.set(app.id, app);
  }
  const list = Array.from(deduped.values()).sort((a, b) => a.name.localeCompare(b.name));
  cachedDiscovered = { at: now, apps: list };
  return list;
}

export function isDesktopModeEnabled(): boolean {
  return process.env.MAVERICK_DESKTOP_MODE === "true";
}

function getAllAvailableApps(): DesktopAppEntry[] {
  const curated = loadAppCatalog();
  const discovered = scanInstalledApps();
  const seen = new Set(curated.map((a) => a.id.toLowerCase()));
  const merged = [...curated];
  for (const item of discovered) {
    if (!seen.has(item.id.toLowerCase())) {
      seen.add(item.id.toLowerCase());
      merged.push(item);
    }
  }
  return merged;
}

interface DisplayTargetConfig {
  maverickPid?: number;
  hasSeparateWorkDisplay?: boolean;
  workBounds?: { x: number; y: number; width: number; height: number } | null;
}

function readWorkDisplayTarget(): DisplayTargetConfig | null {
  const filePath = process.env.MAVERICK_DISPLAY_TARGET_FILE;
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as DisplayTargetConfig;
    if (
      !parsed?.hasSeparateWorkDisplay ||
      !parsed.workBounds ||
      typeof parsed.workBounds.x !== "number" ||
      typeof parsed.workBounds.y !== "number" ||
      typeof parsed.workBounds.width !== "number" ||
      typeof parsed.workBounds.height !== "number"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * On Windows multi-monitor setups, gently repositions the newly opened
 * application window onto the opposite monitor so Maverick stays visible.
 * Uses strictly validated integer coordinates and shell: false.
 */
function scheduleMoveForegroundToWorkMonitor() {
  if (process.platform !== "win32" || !isDesktopModeEnabled()) return;
  const target = readWorkDisplayTarget();
  if (!target?.workBounds) return;

  const x = Math.trunc(target.workBounds.x);
  const y = Math.trunc(target.workBounds.y);
  const w = Math.trunc(target.workBounds.width);
  const h = Math.trunc(target.workBounds.height);
  const mavPid = Math.trunc(Number(target.maverickPid) || 0);
  if (![x, y, w, h].every(Number.isFinite) || w < 300 || h < 200) return;

  const script = [
    'Add-Type -TypeDefinition @"',
    "using System;",
    "using System.Runtime.InteropServices;",
    "public class MavWin {",
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);',
    "}",
    '"@',
    `for ($i = 0; $i -lt 10; $i++) {`,
    `  Start-Sleep -Milliseconds 450`,
    `  $hwnd = [MavWin]::GetForegroundWindow()`,
    `  if ($hwnd -eq [IntPtr]::Zero) { continue }`,
    `  [uint32]$winPid = 0`,
    `  [MavWin]::GetWindowThreadProcessId($hwnd, [ref]$winPid) | Out-Null`,
    `  if ($winPid -eq ${mavPid} -or $winPid -eq 0) { continue }`,
    `  [MavWin]::ShowWindow($hwnd, 9) | Out-Null`,
    `  [MavWin]::MoveWindow($hwnd, ${x}, ${y}, ${w}, ${h}, $true) | Out-Null`,
    `  [MavWin]::ShowWindow($hwnd, 3) | Out-Null`,
    `  break`,
    `}`,
  ].join("\n");

  try {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { timeout: 8000, windowsHide: true },
      () => {}
    );
  } catch {
    // Non-fatal: app already opened normally.
  }
}

export function getDesktopApps(): Array<{
  id: string;
  name: string;
  category: string;
  source?: "curated" | "discovered";
}> {
  const platform = process.platform;
  return getAllAvailableApps()
    .filter((app) => {
      if (platform === "darwin") return Boolean(app.darwin);
      if (platform === "win32") return Boolean(app.win32);
      if (platform === "linux") return Boolean(app.linux);
      return true;
    })
    .map(({ id, name, category, source }) => ({ id, name, category, source }));
}

function findAvailableApp(query: string): DesktopAppEntry | undefined {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return undefined;
  const catalog = getAllAvailableApps();
  return (
    catalog.find((app) => app.id.toLowerCase() === normalized) ||
    catalog.find((app) => app.name.toLowerCase() === normalized) ||
    catalog.find((app) => app.name.toLowerCase().includes(normalized)) ||
    catalog.find((app) => normalized.includes(app.id.toLowerCase()))
  );
}

function runExecFile(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { shell: false, timeout: 8000 }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function validateSafeWebUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function findExecutableInProgramDirs(
  folderHints: string[],
  exeNames: string[],
  extraRelativeDirs: string[] = ["", "bin"]
): string | null {
  if (process.platform !== "win32") return null;
  const roots = [
    process.env.ProgramFiles || "C:\\Program Files",
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    path.join(process.env.LOCALAPPDATA || "", "Programs"),
    process.env.LOCALAPPDATA || "",
  ].filter(Boolean);

  const lowerHints = folderHints.map((h) => h.toLowerCase());
  const lowerExes = exeNames.map((e) => e.toLowerCase());

  for (const root of roots) {
    let topEntries: fs.Dirent[];
    try {
      topEntries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of topEntries) {
      if (!entry.isDirectory()) continue;
      const entryLower = entry.name.toLowerCase();
      if (!lowerHints.some((hint) => entryLower.includes(hint))) continue;

      const baseDir = path.join(root, entry.name);
      // Direct or bin\ match (e.g. FreeCAD 1.0\bin\FreeCAD.exe)
      for (const rel of extraRelativeDirs) {
        const candidateDir = rel ? path.join(baseDir, rel) : baseDir;
        for (const exe of exeNames) {
          const full = path.join(candidateDir, exe);
          if (fs.existsSync(full)) return full;
        }
      }

      // One level deeper for versioned installs (e.g. KiCad\8.0\bin\kicad.exe, KiCad\9.0\bin\kicad.exe)
      let subEntries: fs.Dirent[];
      try {
        subEntries = fs.readdirSync(baseDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sub of subEntries) {
        if (!sub.isDirectory()) continue;
        for (const rel of extraRelativeDirs) {
          const candidateDir = rel
            ? path.join(baseDir, sub.name, rel)
            : path.join(baseDir, sub.name);
          try {
            const files = fs.readdirSync(candidateDir);
            for (const f of files) {
              if (lowerExes.includes(f.toLowerCase())) {
                return path.join(candidateDir, f);
              }
            }
          } catch {
            continue;
          }
        }
      }
    }
  }
  return null;
}

const WINDOWS_INSTALL_HINTS: Record<string, { folders: string[]; exes: string[]; rel?: string[] }> = {
  freecad: { folders: ["freecad"], exes: ["FreeCAD.exe", "freecad.exe"], rel: ["bin", ""] },
  kicad: { folders: ["kicad"], exes: ["kicad.exe"], rel: ["bin", ""] },
  arduino: { folders: ["arduino"], exes: ["Arduino IDE.exe", "arduino.exe"], rel: ["", "bin"] },
  blender: { folders: ["blender"], exes: ["blender.exe"], rel: [""] },
  vscode: { folders: ["microsoft vs code", "vs code"], exes: ["Code.exe"], rel: [""] },
  chrome: { folders: ["google"], exes: ["chrome.exe"], rel: ["Chrome\\Application", "Application", ""] },
  edge: { folders: ["microsoft"], exes: ["msedge.exe"], rel: ["Edge\\Application", "Application", ""] },
  firefox: { folders: ["mozilla firefox", "firefox"], exes: ["firefox.exe"], rel: [""] },
  brave: { folders: ["bravesoftware", "brave"], exes: ["brave.exe"], rel: ["Brave-Browser\\Application", "Application", ""] },
  spotify: { folders: ["spotify"], exes: ["Spotify.exe"], rel: [""] },
};

const CLOSE_PROCESS_ALLOWLIST: Array<{
  aliases: string[];
  win32: string[];
  darwin: string[];
  linux: string[];
  label: string;
}> = [
  { aliases: ["chrome", "google chrome", "google"], win32: ["chrome.exe"], darwin: ["Google Chrome"], linux: ["chrome"], label: "Google Chrome" },
  { aliases: ["edge", "microsoft edge", "msedge"], win32: ["msedge.exe"], darwin: ["Microsoft Edge"], linux: ["msedge"], label: "Microsoft Edge" },
  { aliases: ["firefox", "mozilla firefox"], win32: ["firefox.exe"], darwin: ["Firefox"], linux: ["firefox"], label: "Mozilla Firefox" },
  { aliases: ["brave"], win32: ["brave.exe"], darwin: ["Brave Browser"], linux: ["brave"], label: "Brave" },
  { aliases: ["freecad", "free cad", "freecat", "free cat"], win32: ["freecad.exe", "FreeCAD.exe"], darwin: ["FreeCAD"], linux: ["freecad"], label: "FreeCAD" },
  { aliases: ["kicad", "ki cad", "kicked"], win32: ["kicad.exe", "pcbnew.exe", "eeschema.exe"], darwin: ["KiCad"], linux: ["kicad"], label: "KiCad" },
  { aliases: ["vscode", "vs code", "visual studio code", "code"], win32: ["Code.exe"], darwin: ["Visual Studio Code"], linux: ["code"], label: "VS Code" },
  { aliases: ["arduino", "arduino ide"], win32: ["Arduino IDE.exe", "arduino.exe"], darwin: ["Arduino IDE"], linux: ["arduino"], label: "Arduino IDE" },
  { aliases: ["blender"], win32: ["blender.exe"], darwin: ["Blender"], linux: ["blender"], label: "Blender" },
  { aliases: ["spotify"], win32: ["Spotify.exe"], darwin: ["Spotify"], linux: ["spotify"], label: "Spotify" },
  { aliases: ["notepad", "notes"], win32: ["notepad.exe"], darwin: ["Notes"], linux: ["gedit"], label: "Notes" },
  { aliases: ["calculator", "calc"], win32: ["CalculatorApp.exe", "calc.exe"], darwin: ["Calculator"], linux: ["gnome-calculator"], label: "Calculator" },
  { aliases: ["discord"], win32: ["Discord.exe"], darwin: ["Discord"], linux: ["discord"], label: "Discord" },
  { aliases: ["slack"], win32: ["slack.exe"], darwin: ["Slack"], linux: ["slack"], label: "Slack" },
  { aliases: ["zoom"], win32: ["Zoom.exe"], darwin: ["zoom.us"], linux: ["zoom"], label: "Zoom" },
  { aliases: ["notion"], win32: ["Notion.exe"], darwin: ["Notion"], linux: ["notion"], label: "Notion" },
];

function execFileStdout(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { shell: false, timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout || ""));
    });
  });
}

let cachedBrowser: { at: number; name: string; exe: string } | null = null;

export async function getDefaultBrowser(): Promise<{ name: string; exe: string }> {
  const now = Date.now();
  if (cachedBrowser && now - cachedBrowser.at < 120_000) {
    return { name: cachedBrowser.name, exe: cachedBrowser.exe };
  }

  let result = { name: "System Default Browser", exe: "" };

  if (process.platform === "win32") {
    try {
      const out = await execFileStdout("reg.exe", [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
        "/v",
        "ProgId",
      ]);
      const match = out.match(/ProgId\s+REG_SZ\s+(.+)/i);
      const progId = (match?.[1] || "").trim().toLowerCase();
      if (progId.includes("chrome")) result = { name: "Google Chrome", exe: "chrome.exe" };
      else if (progId.includes("msedge") || progId.includes("edge")) result = { name: "Microsoft Edge", exe: "msedge.exe" };
      else if (progId.includes("firefox")) result = { name: "Mozilla Firefox", exe: "firefox.exe" };
      else if (progId.includes("brave")) result = { name: "Brave", exe: "brave.exe" };
      else if (progId.includes("opera")) result = { name: "Opera", exe: "opera.exe" };
      else if (progId.includes("vivaldi")) result = { name: "Vivaldi", exe: "vivaldi.exe" };
    } catch {
      // Leave generic fallback.
    }
  } else if (process.platform === "darwin") {
    result = { name: "Default macOS Browser", exe: "" };
  } else {
    result = { name: "Default Linux Browser", exe: "" };
  }

  cachedBrowser = { at: now, ...result };
  return result;
}

function findMatchingShortcut(appId: string, appName: string): string | null {
  const discovered = scanInstalledApps();
  const idLower = appId.toLowerCase();
  const nameLower = appName.toLowerCase();
  const match =
    discovered.find((d) => d.shortcutPath && d.id.toLowerCase() === idLower) ||
    discovered.find((d) => d.shortcutPath && d.name.toLowerCase().includes(idLower)) ||
    discovered.find((d) => d.shortcutPath && d.name.toLowerCase().includes(nameLower));
  return match?.shortcutPath || null;
}

function resolveWindowsLaunchTarget(app: DesktopAppEntry): { kind: "exe" | "shortcut" | "cmd"; target: string } | null {
  // 1. Direct discovered shortcut (.lnk)
  if (app.shortcutPath && fs.existsSync(app.shortcutPath)) {
    return { kind: "shortcut", target: app.shortcutPath };
  }

  // 2. Match a discovered Start Menu / Desktop shortcut for curated apps (e.g. FreeCAD 1.0.lnk, KiCad 8.0.lnk)
  const shortcut = findMatchingShortcut(app.id, app.name);
  if (shortcut && fs.existsSync(shortcut)) {
    return { kind: "shortcut", target: shortcut };
  }

  // 3. Direct search in Program Files / LocalAppData for known engineering apps & browsers
  const hint = WINDOWS_INSTALL_HINTS[app.id.toLowerCase()];
  if (hint) {
    const exe = findExecutableInProgramDirs(hint.folders, hint.exes, hint.rel);
    if (exe) {
      return { kind: "exe", target: exe };
    }
  }

  // 4. Fallback to configured win32 command
  if (app.win32) {
    return { kind: "cmd", target: app.win32 };
  }

  return null;
}

function spawnDetachedExe(exePath: string, args: string[] = []): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(exePath, args, {
        detached: true,
        stdio: "ignore",
        shell: false,
        windowsHide: false,
      });
      child.once("error", reject);
      child.unref();
      resolve();
    } catch (err) {
      reject(err);
    }
  });
}

export async function openDesktopApp(requestedApp: string): Promise<DesktopActionResult> {
  // Support natural aliases like "default browser" / "browser" / "free cad"
  const rawLower = requestedApp.trim().toLowerCase();
  if (rawLower === "browser" || rawLower === "default browser" || rawLower === "web browser") {
    const browser = await getDefaultBrowser();
    return openSafeUrl("https://www.google.com").then((res) => ({
      ...res,
      message: res.ok ? `Opened ${browser.name}.` : res.message,
    }));
  }

  const normalizedAlias =
    rawLower.includes("free cad") || rawLower.includes("freecat") || rawLower.includes("free cat")
      ? "freecad"
      : rawLower.includes("ki cad") || rawLower.includes("kicked")
      ? "kicad"
      : requestedApp;

  const app = findAvailableApp(normalizedAlias);
  if (!app) {
    const names = loadAppCatalog()
      .slice(0, 12)
      .map((a) => a.name)
      .join(", ");
    return {
      ok: false,
      executed: false,
      message: `"${requestedApp}" was not found in your installed apps list. Try: ${names}.`,
    };
  }

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: app.name,
      message: `Preview mode cannot control your computer directly. Open Maverick Desktop to launch ${app.name}.`,
    };
  }

  try {
    if (process.platform === "darwin" && app.darwin) {
      await runExecFile("open", ["-a", app.darwin]);
    } else if (process.platform === "win32") {
      const resolved = resolveWindowsLaunchTarget(app);
      if (!resolved) {
        return {
          ok: false,
          executed: false,
          target: app.name,
          message: `Could not locate ${app.name} on this PC. Check that it is installed.`,
        };
      }
      if (resolved.kind === "exe") {
        await spawnDetachedExe(resolved.target);
      } else {
        await runExecFile("explorer.exe", [resolved.target]);
      }
    } else if (process.platform === "linux" && app.linux) {
      const args = app.id === "files" ? [process.env.HOME || "."] : [];
      await runExecFile(app.linux, args);
    } else {
      return {
        ok: false,
        executed: false,
        target: app.name,
        message: `${app.name} is not configured for ${process.platform}.`,
      };
    }

    scheduleMoveForegroundToWorkMonitor();
    const targetInfo = readWorkDisplayTarget();
    const screenNote = targetInfo?.hasSeparateWorkDisplay ? " on your other screen" : "";
    return {
      ok: true,
      executed: true,
      target: app.name,
      message: `Opened ${app.name}${screenNote}.`,
    };
  } catch {
    return {
      ok: false,
      executed: false,
      target: app.name,
      message: `Could not open ${app.name}. Make sure it is installed on this computer.`,
    };
  }
}

export async function closeDesktopApp(requestedApp: string): Promise<DesktopActionResult> {
  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      message: "Preview mode cannot close desktop applications.",
    };
  }

  const query = requestedApp.trim().toLowerCase();
  if (!query) {
    return { ok: false, executed: false, message: "No application name specified." };
  }

  let entry = CLOSE_PROCESS_ALLOWLIST.find((item) =>
    item.aliases.some((alias) => query === alias || query.includes(alias))
  );

  // If user asked to close "browser" or "default browser", match detected default browser.
  if (!entry && (query.includes("browser") || query.includes("internet"))) {
    const browser = await getDefaultBrowser();
    if (browser.exe) {
      entry = CLOSE_PROCESS_ALLOWLIST.find((item) =>
        item.win32.some((p) => p.toLowerCase() === browser.exe.toLowerCase())
      );
    }
  }

  if (!entry) {
    return {
      ok: false,
      executed: false,
      message: `I can safely close: Chrome, Edge, Firefox, Brave, FreeCAD, KiCad, VS Code, Arduino IDE, Blender, Spotify, Notes, Calculator, Discord, Slack, Zoom, or Notion.`,
    };
  }

  try {
    if (process.platform === "win32") {
      let closedAny = false;
      for (const proc of entry.win32) {
        try {
          // Graceful WM_CLOSE first (no /F) so unsaved KiCad/FreeCAD work prompts safely.
          await runExecFile("taskkill.exe", ["/IM", proc]);
          closedAny = true;
        } catch {
          // Process might not be running under this exact executable name.
        }
      }
      if (!closedAny) {
        return {
          ok: false,
          executed: false,
          target: entry.label,
          message: `${entry.label} does not appear to be open right now.`,
        };
      }
    } else if (process.platform === "darwin") {
      await runExecFile("osascript", ["-e", `tell application "${entry.darwin[0]}" to quit`]);
    } else {
      await runExecFile("pkill", ["-f", entry.linux[0]]);
    }

    return {
      ok: true,
      executed: true,
      target: entry.label,
      message: `Closed ${entry.label}.`,
    };
  } catch {
    return {
      ok: false,
      executed: false,
      target: entry.label,
      message: `Could not close ${entry.label}. It may already be closed.`,
    };
  }
}

export async function openSafeUrl(rawUrl: string): Promise<DesktopActionResult> {
  const safeUrl = validateSafeWebUrl(rawUrl);
  if (!safeUrl) {
    return {
      ok: false,
      executed: false,
      message: "Only valid http or https web addresses can be opened.",
    };
  }

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: safeUrl,
      message: `Preview mode cannot launch your desktop browser directly. Open Maverick Desktop to open ${safeUrl}.`,
    };
  }

  try {
    if (process.platform === "darwin") {
      await runExecFile("open", [safeUrl]);
    } else if (process.platform === "win32") {
      await runExecFile("explorer.exe", [safeUrl]);
    } else {
      await runExecFile("xdg-open", [safeUrl]);
    }
    scheduleMoveForegroundToWorkMonitor();
    const browser = await getDefaultBrowser();
    return {
      ok: true,
      executed: true,
      target: safeUrl,
      message: `Opened ${new URL(safeUrl).hostname} in ${browser.name}.`,
    };
  } catch {
    return {
      ok: false,
      executed: false,
      target: safeUrl,
      message: "Could not launch your default browser.",
    };
  }
}

export async function runMediaControl(command: string): Promise<DesktopActionResult> {
  const normalized = command.trim().toLowerCase() as MediaCommand;
  if (!ALLOWED_MEDIA_COMMANDS.has(normalized)) {
    return {
      ok: false,
      executed: false,
      message:
        "Unsupported media action. Supported: play_pause, next, previous, volume_up, volume_down, mute.",
    };
  }

  const labelMap: Record<MediaCommand, string> = {
    play_pause: "Toggled playback",
    next: "Skipped to next track",
    previous: "Returned to previous track",
    volume_up: "Turned volume up",
    volume_down: "Turned volume down",
    mute: "Toggled mute",
  };

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: normalized,
      message:
        "Preview mode cannot control system media. Open Maverick Desktop to adjust playback or volume.",
    };
  }

  try {
    if (process.platform === "darwin") {
      const scripts: Record<MediaCommand, string> = {
        play_pause: 'tell application "Spotify" to playpause',
        next: 'tell application "Spotify" to next track',
        previous: 'tell application "Spotify" to previous track',
        volume_up: "set volume output volume ((output volume of (get volume settings)) + 10)",
        volume_down: "set volume output volume ((output volume of (get volume settings)) - 10)",
        mute: "set volume output muted (not (output muted of (get volume settings)))",
      };
      await runExecFile("osascript", ["-e", scripts[normalized]]);
    } else if (process.platform === "win32") {
      const keys: Record<MediaCommand, string> = {
        play_pause: "[char]179",
        next: "[char]176",
        previous: "[char]177",
        volume_up: "[char]175",
        volume_down: "[char]174",
        mute: "[char]173",
      };
      await runExecFile("powershell", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(New-Object -ComObject WScript.Shell).SendKeys(${keys[normalized]})`,
      ]);
    } else {
      const linuxCmds: Record<MediaCommand, [string, string[]]> = {
        play_pause: ["playerctl", ["play-pause"]],
        next: ["playerctl", ["next"]],
        previous: ["playerctl", ["previous"]],
        volume_up: ["pactl", ["set-sink-volume", "@DEFAULT_SINK@", "+5%"]],
        volume_down: ["pactl", ["set-sink-volume", "@DEFAULT_SINK@", "-5%"]],
        mute: ["pactl", ["set-sink-mute", "@DEFAULT_SINK@", "toggle"]],
      };
      const [bin, args] = linuxCmds[normalized];
      await runExecFile(bin, args);
    }

    return {
      ok: true,
      executed: true,
      target: normalized,
      message: `${labelMap[normalized]}.`,
    };
  } catch {
    return {
      ok: false,
      executed: false,
      target: normalized,
      message: `Could not execute ${normalized.replace("_", " ")} on this system.`,
    };
  }
}

export async function runSystemWindowAction(
  action: string
): Promise<DesktopActionResult> {
  const normalized = action.trim().toLowerCase();
  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: normalized,
      message: "Preview mode cannot lock or manage your desktop windows.",
    };
  }

  try {
    if (normalized === "lock") {
      if (process.platform === "win32") {
        await runExecFile("rundll32.exe", ["user32.dll,LockWorkStation"]);
      } else if (process.platform === "darwin") {
        await runExecFile("pmset", ["displaysleepnow"]);
      } else {
        await runExecFile("loginctl", ["lock-session"]);
      }
      return { ok: true, executed: true, target: "lock", message: "Locked computer." };
    }

    if (normalized === "open_documents") {
      const docsDir = path.join(os.homedir(), "Documents", "Maverick");
      fs.mkdirSync(docsDir, { recursive: true });
      if (process.platform === "win32") {
        await runExecFile("explorer.exe", [docsDir]);
      } else if (process.platform === "darwin") {
        await runExecFile("open", [docsDir]);
      } else {
        await runExecFile("xdg-open", [docsDir]);
      }
      scheduleMoveForegroundToWorkMonitor();
      return {
        ok: true,
        executed: true,
        target: docsDir,
        message: "Opened Maverick project folder.",
      };
    }

    return {
      ok: false,
      executed: false,
      message: "Supported actions: lock, open_documents.",
    };
  } catch {
    return {
      ok: false,
      executed: false,
      message: `Could not run window action "${normalized}".`,
    };
  }
}

export async function saveAndOpenEngineeringFile(
  kind: "kicad" | "freecad",
  rawFilename: string,
  content: string,
  openInApp: boolean
): Promise<DesktopActionResult> {
  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      message: `Download the ${kind === "kicad" ? ".kicad_sch" : ".FCMacro"} file here, or open Maverick Desktop to save & launch directly inside ${kind === "kicad" ? "KiCad" : "FreeCAD"}.`,
    };
  }

  const ext = kind === "kicad" ? ".kicad_sch" : ".FCMacro";
  const baseName = path
    .basename(rawFilename, ext)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || `maverick_${kind}`;

  const baseDir = path.resolve(
    os.homedir(),
    "Documents",
    "Maverick",
    kind === "kicad" ? "KiCad" : "FreeCAD"
  );
  fs.mkdirSync(baseDir, { recursive: true });

  const targetPath = path.resolve(baseDir, `${baseName}${ext}`);
  if (!targetPath.startsWith(baseDir + path.sep)) {
    return {
      ok: false,
      executed: false,
      message: "Invalid engineering file path.",
    };
  }

  fs.writeFileSync(targetPath, content, "utf8");

  if (!openInApp) {
    return {
      ok: true,
      executed: true,
      target: baseName + ext,
      savedPath: targetPath,
      message: `Saved ${baseName}${ext} to Documents/Maverick/${kind === "kicad" ? "KiCad" : "FreeCAD"}.`,
    };
  }

  try {
    if (process.platform === "win32") {
      await runExecFile("explorer.exe", [targetPath]);
    } else if (process.platform === "darwin") {
      const appName = kind === "kicad" ? "KiCad" : "FreeCAD";
      await runExecFile("open", ["-a", appName, targetPath]);
    } else {
      await runExecFile(kind === "kicad" ? "kicad" : "freecad", [targetPath]);
    }
    scheduleMoveForegroundToWorkMonitor();
    return {
      ok: true,
      executed: true,
      target: baseName + ext,
      savedPath: targetPath,
      message: `Saved and opened ${baseName}${ext} in ${kind === "kicad" ? "KiCad" : "FreeCAD"}.`,
    };
  } catch {
    return {
      ok: true,
      executed: true,
      target: baseName + ext,
      savedPath: targetPath,
      message: `Saved ${baseName}${ext}, but could not launch ${kind === "kicad" ? "KiCad" : "FreeCAD"} automatically.`,
    };
  }
}
