import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export type CoreAppId = "chrome" | "kicad" | "freecad" | "excel";

export interface ScannedAppInfo {
  id: CoreAppId;
  name: string;
  installed: boolean;
  exePath: string | null;
  secondaryExePath?: string | null; // e.g. eeschema.exe for KiCad schematics
  shortcutPath?: string | null;
  version?: string | null;
  source?: string;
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

interface CoreAppSpec {
  id: CoreAppId;
  name: string;
  aliases: string[];
  winExes: string[];
  winSecondaryExes?: string[];
  winFolderHints: string[];
  winRelDirs: string[];
  winRegistryKeys: string[];
  winProcessNames: string[];
  darwinApp: string;
  linuxBins: string[];
}

const CORE_APPS: CoreAppSpec[] = [
  {
    id: "chrome",
    name: "Google Chrome",
    aliases: ["chrome", "google chrome", "google", "browser", "default browser", "web browser", "internet"],
    winExes: ["chrome.exe"],
    winFolderHints: ["google", "chrome"],
    winRelDirs: ["Chrome\\Application", "Application", ""],
    winRegistryKeys: [
      "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
      "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
      "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
    ],
    winProcessNames: ["chrome.exe"],
    darwinApp: "Google Chrome",
    linuxBins: ["google-chrome", "chromium", "chromium-browser"],
  },
  {
    id: "kicad",
    name: "KiCad",
    aliases: ["kicad", "ki cad", "kicked", "keycad", "key cad", "kicad schematic", "eeschema", "pcbnew"],
    winExes: ["kicad.exe"],
    winSecondaryExes: ["eeschema.exe"],
    winFolderHints: ["kicad"],
    winRelDirs: ["bin", ""],
    winRegistryKeys: [
      "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\kicad.exe",
      "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\kicad.exe",
    ],
    winProcessNames: ["kicad.exe", "eeschema.exe", "pcbnew.exe"],
    darwinApp: "KiCad",
    linuxBins: ["kicad"],
  },
  {
    id: "freecad",
    name: "FreeCAD",
    aliases: ["freecad", "free cad", "freecat", "free cat", "free kid", "freekit", "free kit", "cad"],
    winExes: ["FreeCAD.exe", "freecad.exe"],
    winFolderHints: ["freecad"],
    winRelDirs: ["bin", ""],
    winRegistryKeys: [
      "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\FreeCAD.exe",
      "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\FreeCAD.exe",
      "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\freecad.exe",
    ],
    winProcessNames: ["FreeCAD.exe", "freecad.exe"],
    darwinApp: "FreeCAD",
    linuxBins: ["freecad", "FreeCAD"],
  },
  {
    id: "excel",
    name: "Microsoft Excel",
    aliases: ["excel", "microsoft excel", "ms excel", "spreadsheet", "exhale", "xls", "xlsx"],
    winExes: ["EXCEL.EXE", "excel.exe"],
    winFolderHints: ["microsoft office", "office"],
    winRelDirs: [
      "root\\Office16",
      "root\\Office15",
      "Office16",
      "Office15",
      "Office14",
      "",
    ],
    winRegistryKeys: [
      "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\excel.exe",
      "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\excel.exe",
      "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\excel.exe",
    ],
    winProcessNames: ["EXCEL.EXE", "excel.exe"],
    darwinApp: "Microsoft Excel",
    linuxBins: ["libreoffice", "localc"],
  },
];

export function isDesktopModeEnabled(): boolean {
  return process.env.MAVERICK_DESKTOP_MODE === "true";
}

function getAppPathsCacheFile(): string {
  if (process.env.MAVERICK_APP_PATHS_FILE) {
    return path.resolve(process.env.MAVERICK_APP_PATHS_FILE);
  }
  return path.join(os.homedir(), ".maverick", "app-paths.json");
}

function execFileStdout(
  cmd: string,
  args: string[],
  timeout = 5000
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { shell: false, timeout, windowsHide: true },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ""));
      }
    );
  });
}

function runExecFile(cmd: string, args: string[], timeout = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { shell: false, timeout, windowsHide: true }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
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
      let settled = false;
      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      // Give the OS a brief moment to report ENOENT / spawn errors cleanly.
      setTimeout(() => {
        if (!settled) {
          settled = true;
          child.unref();
          resolve();
        }
      }, 180);
    } catch (err) {
      reject(err);
    }
  });
}

function extractVersionFromPath(filePath: string | null): string | null {
  if (!filePath) return null;
  const match = filePath.match(/(?:^|[\\/_\s-])(\d+\.\d+(?:\.\d+)?)(?:[\\/_\s-]|$)/);
  return match ? match[1] : null;
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

async function queryWindowsRegistryAppPath(regKey: string): Promise<string | null> {
  if (process.platform !== "win32") return null;
  try {
    const out = await execFileStdout("reg.exe", ["query", regKey, "/ve"], 3500);
    const match = out.match(/REG_(?:SZ|EXPAND_SZ)\s+(.+)/i);
    if (!match?.[1]) return null;
    const candidate = stripQuotes(match[1]);
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  } catch {
    // Key not present.
  }
  return null;
}

function getWindowsSearchRoots(): string[] {
  const roots = new Set<string>();
  const envRoots = [
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.ProgramW6432,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : "",
    process.env.LOCALAPPDATA,
  ];
  for (const r of envRoots) {
    if (r && fs.existsSync(r)) roots.add(r);
  }

  // Also scan additional mounted drive letters (D:\, E:\, etc.) quickly.
  for (let code = 67; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    if (!fs.existsSync(drive)) continue;
    for (const sub of ["Program Files", "Program Files (x86)", ""]) {
      const candidate = sub ? path.join(drive, sub) : drive;
      if (fs.existsSync(candidate)) roots.add(candidate);
    }
  }
  return Array.from(roots);
}

function findExeInDir(dir: string, targetExesLower: string[]): string | null {
  try {
    const files = fs.readdirSync(dir);
    for (const f of files) {
      if (targetExesLower.includes(f.toLowerCase())) {
        return path.join(dir, f);
      }
    }
  } catch {
    // Unreadable directory.
  }
  return null;
}

function scanWindowsExecutable(
  folderHints: string[],
  exeNames: string[],
  relDirs: string[]
): string | null {
  if (process.platform !== "win32") return null;
  const roots = getWindowsSearchRoots();
  const hintsLower = folderHints.map((h) => h.toLowerCase());
  const exesLower = exeNames.map((e) => e.toLowerCase());
  const matches: string[] = [];

  for (const root of roots) {
    let topEntries: fs.Dirent[];
    try {
      topEntries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of topEntries) {
      if (!entry.isDirectory()) continue;
      const lowerName = entry.name.toLowerCase();
      if (!hintsLower.some((h) => lowerName.includes(h))) continue;

      const baseDir = path.join(root, entry.name);
      // Depth 0 + relDirs (e.g. C:\Program Files\FreeCAD 1.0\bin\FreeCAD.exe)
      for (const rel of relDirs) {
        const dir = rel ? path.join(baseDir, rel) : baseDir;
        const found = findExeInDir(dir, exesLower);
        if (found) matches.push(found);
      }

      // Depth 1 for versioned parent folders (e.g. C:\Program Files\KiCad\8.0\bin\kicad.exe)
      let subEntries: fs.Dirent[];
      try {
        subEntries = fs.readdirSync(baseDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sub of subEntries) {
        if (!sub.isDirectory()) continue;
        for (const rel of relDirs) {
          const dir = rel
            ? path.join(baseDir, sub.name, rel)
            : path.join(baseDir, sub.name);
          const found = findExeInDir(dir, exesLower);
          if (found) matches.push(found);
        }
      }
    }
  }

  if (!matches.length) return null;
  // Prefer highest version number (e.g. KiCad 9.0 over 7.0, FreeCAD 1.0 over 0.21)
  matches.sort((a, b) => {
    const va = extractVersionFromPath(a) || "0";
    const vb = extractVersionFromPath(b) || "0";
    return vb.localeCompare(va, undefined, { numeric: true });
  });
  return matches[0];
}

function findWindowsShortcut(appName: string, hints: string[]): string | null {
  if (process.platform !== "win32") return null;
  const dirs = [
    path.join(
      process.env.ProgramData || "C:\\ProgramData",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs"
    ),
    path.join(
      process.env.APPDATA || "",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs"
    ),
    path.join(os.homedir(), "Desktop"),
  ].filter((d) => Boolean(d) && fs.existsSync(d));

  const hintsLower = [appName.toLowerCase(), ...hints.map((h) => h.toLowerCase())];
  const matches: string[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.name.toLowerCase().endsWith(".lnk")) {
        const base = entry.name.slice(0, -4).toLowerCase();
        if (/uninstall|readme|help|manual|website|updater|command/i.test(base)) {
          continue;
        }
        if (hintsLower.some((h) => base.includes(h))) {
          matches.push(full);
        }
      }
    }
  };

  for (const d of dirs) walk(d, 0);
  if (!matches.length) return null;
  matches.sort((a, b) => a.length - b.length);
  return matches[0];
}

async function resolveLinuxBinary(bins: string[]): Promise<string | null> {
  for (const bin of bins) {
    try {
      const out = await execFileStdout("which", [bin], 2000);
      const found = out.trim().split(/\r?\n/)[0];
      if (found && fs.existsSync(found)) return found;
    } catch {
      // Try next.
    }
  }
  return null;
}

function checkDarwinApp(appName: string): string | null {
  const candidates = [
    `/Applications/${appName}.app`,
    path.join(os.homedir(), "Applications", `${appName}.app`),
    `/Applications/${appName}/${appName}.app`,
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

let cachedScan: { at: number; apps: Record<CoreAppId, ScannedAppInfo> } | null = null;

function readScanCacheFromDisk(): Record<CoreAppId, ScannedAppInfo> | null {
  try {
    const file = getAppPathsCacheFile();
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as {
      apps?: Record<CoreAppId, ScannedAppInfo>;
    };
    if (!raw?.apps) return null;
    // Validate that cached exe paths still exist.
    for (const id of ["chrome", "kicad", "freecad", "excel"] as CoreAppId[]) {
      const item = raw.apps[id];
      if (item?.exePath && !fs.existsSync(item.exePath)) {
        return null;
      }
    }
    return raw.apps;
  } catch {
    return null;
  }
}

function writeScanCacheToDisk(apps: Record<CoreAppId, ScannedAppInfo>) {
  try {
    const file = getAppPathsCacheFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ updatedAt: new Date().toISOString(), apps }, null, 2),
      "utf8"
    );
  } catch {
    // Non-fatal.
  }
}

export async function scanCoreApps(
  forceRefresh = false
): Promise<Record<CoreAppId, ScannedAppInfo>> {
  const now = Date.now();
  if (!forceRefresh && cachedScan && now - cachedScan.at < 300_000) {
    return cachedScan.apps;
  }
  if (!forceRefresh) {
    const disk = readScanCacheFromDisk();
    if (disk) {
      cachedScan = { at: now, apps: disk };
      return disk;
    }
  }

  const result = {} as Record<CoreAppId, ScannedAppInfo>;

  for (const spec of CORE_APPS) {
    let exePath: string | null = null;
    let secondaryExePath: string | null = null;
    let shortcutPath: string | null = null;
    let source = "none";

    if (process.platform === "win32") {
      // 1. Windows Registry App Paths (fastest & handles custom install locations)
      for (const regKey of spec.winRegistryKeys) {
        const regPath = await queryWindowsRegistryAppPath(regKey);
        if (regPath) {
          exePath = regPath;
          source = "registry";
          break;
        }
      }

      // 2. Multi-drive Program Files / LocalAppData scan (finds FreeCAD 1.0, KiCad 8/9, Office16, etc.)
      if (!exePath) {
        exePath = scanWindowsExecutable(
          spec.winFolderHints,
          spec.winExes,
          spec.winRelDirs
        );
        if (exePath) source = "folder-scan";
      }

      // 3. Secondary exe (eeschema.exe right next to kicad.exe)
      if (spec.winSecondaryExes?.length) {
        if (exePath) {
          const sibling = findExeInDir(
            path.dirname(exePath),
            spec.winSecondaryExes.map((e) => e.toLowerCase())
          );
          if (sibling) secondaryExePath = sibling;
        }
        if (!secondaryExePath) {
          secondaryExePath = scanWindowsExecutable(
            spec.winFolderHints,
            spec.winSecondaryExes,
            spec.winRelDirs
          );
        }
      }

      // 4. Start Menu / Desktop shortcut fallback
      shortcutPath = findWindowsShortcut(spec.name, [spec.id]);
      if (!exePath && shortcutPath) source = "shortcut";
    } else if (process.platform === "darwin") {
      exePath = checkDarwinApp(spec.darwinApp);
      if (exePath) source = "applications";
    } else {
      exePath = await resolveLinuxBinary(spec.linuxBins);
      if (exePath) source = "path";
    }

    result[spec.id] = {
      id: spec.id,
      name: spec.name,
      installed: Boolean(exePath || shortcutPath),
      exePath,
      secondaryExePath,
      shortcutPath,
      version: extractVersionFromPath(exePath) || extractVersionFromPath(shortcutPath),
      source,
    };
  }

  cachedScan = { at: now, apps: result };
  writeScanCacheToDisk(result);
  return result;
}

export function getDesktopApps(): Array<{
  id: string;
  name: string;
  category: string;
  source?: "curated" | "discovered";
}> {
  return CORE_APPS.map((spec) => ({
    id: spec.id,
    name: spec.name,
    category:
      spec.id === "chrome"
        ? "Browser"
        : spec.id === "excel"
        ? "Spreadsheet"
        : "Engineering",
    source: "curated" as const,
  }));
}

function matchCoreApp(query: string): CoreAppSpec | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  return (
    CORE_APPS.find((s) => s.id === q) ||
    CORE_APPS.find((s) => s.name.toLowerCase() === q) ||
    CORE_APPS.find((s) => s.aliases.some((a) => q === a)) ||
    CORE_APPS.find((s) => s.aliases.some((a) => q.includes(a)))
  );
}

interface DisplayTargetConfig {
  maverickPid?: number;
  hasSeparateWorkDisplay?: boolean;
  activeBounds?: { x: number; y: number; width: number; height: number } | null;
  workBounds?: { x: number; y: number; width: number; height: number } | null;
}

function readDisplayTarget(): DisplayTargetConfig | null {
  const filePath = process.env.MAVERICK_DISPLAY_TARGET_FILE;
  if (!filePath) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as DisplayTargetConfig;
    if (!parsed?.workBounds) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * On Windows:
 *  - Dual monitor: moves the newly opened app window MAXIMIZED onto the opposite monitor
 *    so Maverick's moving talking globe stays 100% visible on its own monitor.
 *  - Single monitor: tiles the newly opened app onto the RIGHT half of the screen
 *    so the Maverick globe isn't completely buried.
 * Uses strictly validated integer coordinates and shell: false.
 */
function scheduleMoveForegroundToWorkMonitor() {
  if (process.platform !== "win32" || !isDesktopModeEnabled()) return;
  const target = readDisplayTarget();
  if (!target?.workBounds) return;

  const isDual = Boolean(target.hasSeparateWorkDisplay);
  const wx = Math.trunc(target.workBounds.x);
  const wy = Math.trunc(target.workBounds.y);
  const ww = Math.trunc(target.workBounds.width);
  const wh = Math.trunc(target.workBounds.height);
  if (![wx, wy, ww, wh].every(Number.isFinite) || ww < 300 || wh < 200) return;

  // Dual screen: full work monitor maximized. Single screen: right half of screen.
  const x = isDual ? wx : wx + Math.trunc(ww / 2);
  const y = wy;
  const w = isDual ? ww : Math.trunc(ww / 2);
  const h = wh;
  const maximizeAfter = isDual ? 3 : 1; // 3 = SW_SHOWMAXIMIZED, 1 = SW_SHOWNORMAL
  const mavPid = Math.trunc(Number(target.maverickPid) || 0);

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
    "for ($i = 0; $i -lt 22; $i++) {",
    "  Start-Sleep -Milliseconds 450",
    "  $hwnd = [MavWin]::GetForegroundWindow()",
    "  if ($hwnd -eq [IntPtr]::Zero) { continue }",
    "  [uint32]$winPid = 0",
    "  [MavWin]::GetWindowThreadProcessId($hwnd, [ref]$winPid) | Out-Null",
    `  if ($winPid -eq ${mavPid} -or $winPid -eq 0) { continue }`,
    "  [MavWin]::ShowWindow($hwnd, 9) | Out-Null",
    `  [MavWin]::MoveWindow($hwnd, ${x}, ${y}, ${w}, ${h}, $true) | Out-Null`,
    `  [MavWin]::ShowWindow($hwnd, ${maximizeAfter}) | Out-Null`,
    "  break",
    "}",
  ].join("\n");

  try {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { timeout: 15_000, windowsHide: true },
      () => {}
    );
  } catch {
    // Non-fatal.
  }
}

export async function getDefaultBrowser(): Promise<{ name: string; exe: string }> {
  const scanned = await scanCoreApps().catch(() => null);
  if (scanned?.chrome?.installed) {
    return { name: "Google Chrome", exe: "chrome.exe" };
  }
  return { name: "Google Chrome", exe: "chrome.exe" };
}

function validateSafeWebUrl(rawUrl: string): string | null {
  try {
    const trimmed = rawUrl.trim();
    const withProto = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const parsed = new URL(withProto);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Launches a Windows shortcut (.lnk) or URL via explorer.exe WITHOUT falsely
 * throwing on explorer.exe's normal exit code 1 handoff behavior.
 */
function launchViaExplorerSafe(target: string): Promise<void> {
  return new Promise((resolve) => {
    execFile("explorer.exe", [target], { shell: false, timeout: 5000 }, () => {
      // Windows explorer.exe frequently exits with code 1 even on complete success.
      resolve();
    });
  });
}

async function launchCoreAppInternal(
  spec: CoreAppSpec,
  fileArg?: string,
  preferSecondary = false
): Promise<{ ok: boolean; message: string; version?: string | null }> {
  const scanned = await scanCoreApps();
  let info = scanned[spec.id];

  // If cached missing, do one fresh scan before giving up.
  if (!info?.installed) {
    const refreshed = await scanCoreApps(true);
    info = refreshed[spec.id];
  }

  const targetDisplay = readDisplayTarget();
  const whereNote = targetDisplay?.hasSeparateWorkDisplay
    ? " on your other screen"
    : "";

  try {
    if (process.platform === "win32") {
      const exe =
        preferSecondary && info?.secondaryExePath
          ? info.secondaryExePath
          : info?.exePath;

      if (exe && fs.existsSync(exe)) {
        await spawnDetachedExe(exe, fileArg ? [fileArg] : []);
        scheduleMoveForegroundToWorkMonitor();
        const ver = info?.version ? ` (v${info.version})` : "";
        return {
          ok: true,
          version: info?.version,
          message: fileArg
            ? `Opened ${path.basename(fileArg)} inside ${spec.name}${ver}${whereNote}.`
            : `Opened ${spec.name}${ver}${whereNote}.`,
        };
      }

      if (info?.shortcutPath && fs.existsSync(info.shortcutPath) && !fileArg) {
        await launchViaExplorerSafe(info.shortcutPath);
        scheduleMoveForegroundToWorkMonitor();
        return {
          ok: true,
          version: info.version,
          message: `Opened ${spec.name}${whereNote}.`,
        };
      }

      if (fileArg) {
        await launchViaExplorerSafe(fileArg);
        scheduleMoveForegroundToWorkMonitor();
        return {
          ok: false,
          message: `Saved ${path.basename(fileArg)}, but could not locate ${spec.name} executable on this PC.`,
        };
      }

      return {
        ok: false,
        message: `Could not locate ${spec.name} on this PC. Make sure it is installed.`,
      };
    }

    if (process.platform === "darwin") {
      const args = fileArg
        ? ["-a", spec.darwinApp, fileArg]
        : ["-a", spec.darwinApp];
      await runExecFile("open", args);
      return {
        ok: true,
        message: fileArg
          ? `Opened ${path.basename(fileArg)} inside ${spec.name}.`
          : `Opened ${spec.name}.`,
      };
    }

    // Linux
    const bin = info?.exePath || spec.linuxBins[0];
    await spawnDetachedExe(bin, fileArg ? [fileArg] : []);
    return {
      ok: true,
      message: fileArg
        ? `Opened ${path.basename(fileArg)} inside ${spec.name}.`
        : `Opened ${spec.name}.`,
    };
  } catch {
    return {
      ok: false,
      message: `Failed to launch ${spec.name}.`,
    };
  }
}

export async function openDesktopApp(
  requestedApp: string
): Promise<DesktopActionResult> {
  const spec = matchCoreApp(requestedApp);
  if (!spec) {
    return {
      ok: false,
      executed: false,
      message:
        "Right now I control Google Chrome, KiCad, FreeCAD, and Microsoft Excel. Ask me to open or close any of those four.",
    };
  }

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: spec.name,
      message: `Preview mode cannot control your desktop directly. Open Maverick Desktop to launch ${spec.name}.`,
    };
  }

  const launched = await launchCoreAppInternal(spec);
  return {
    ok: launched.ok,
    executed: launched.ok,
    target: spec.name,
    message: launched.message,
  };
}

export async function closeDesktopApp(
  requestedApp: string
): Promise<DesktopActionResult> {
  const spec = matchCoreApp(requestedApp);
  if (!spec) {
    return {
      ok: false,
      executed: false,
      message:
        "Right now I can close Google Chrome, KiCad, FreeCAD, or Microsoft Excel.",
    };
  }

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: spec.name,
      message: `Preview mode cannot close ${spec.name}.`,
    };
  }

  try {
    if (process.platform === "win32") {
      let sentClose = false;
      for (const proc of spec.winProcessNames) {
        try {
          // Graceful WM_CLOSE tree close (no /F) so unsaved KiCad/FreeCAD/Excel work prompts to save.
          await runExecFile("taskkill.exe", ["/IM", proc, "/T"], 5000);
          sentClose = true;
        } catch {
          // Try next process name variant.
        }
      }

      if (!sentClose) {
        // Fallback: ask Windows main window to close gracefully via PowerShell Process API.
        const uniqueProcNames = Array.from(
          new Set(spec.winProcessNames.map((p) => p.replace(/\.exe$/i, "").toLowerCase()))
        );
        const namesLiteral = uniqueProcNames.map((p) => `'${p}'`).join(",");
        const ps = `$p = Get-Process -Name ${namesLiteral} -ErrorAction SilentlyContinue; if ($p) { $p | ForEach-Object { if ($_.MainWindowHandle -ne 0) { $_.CloseMainWindow() | Out-Null } }; 'CLOSED' } else { 'NONE' }`;
        const out = await execFileStdout(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps],
          6000
        ).catch(() => "NONE");
        if (out.includes("CLOSED")) {
          sentClose = true;
        }
      }

      if (!sentClose) {
        return {
          ok: false,
          executed: false,
          target: spec.name,
          message: `${spec.name} does not appear to be open right now.`,
        };
      }
    } else if (process.platform === "darwin") {
      await runExecFile("osascript", [
        "-e",
        `tell application "${spec.darwinApp}" to quit`,
      ]);
    } else {
      await runExecFile("pkill", ["-f", spec.linuxBins[0]]);
    }

    return {
      ok: true,
      executed: true,
      target: spec.name,
      message: `Closed ${spec.name}.`,
    };
  } catch {
    return {
      ok: false,
      executed: false,
      target: spec.name,
      message: `Could not close ${spec.name}. It may already be closed.`,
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
      message: `Preview mode cannot open Google Chrome directly. Use Maverick Desktop to open ${safeUrl}.`,
    };
  }

  const chromeSpec = CORE_APPS.find((s) => s.id === "chrome")!;
  const launched = await launchCoreAppInternal(chromeSpec, safeUrl);
  if (launched.ok) {
    return {
      ok: true,
      executed: true,
      target: safeUrl,
      message: `Opened ${new URL(safeUrl).hostname} in Google Chrome.`,
    };
  }

  // Fallback to default OS handler if Chrome binary wasn't located.
  if (process.platform === "win32") {
    await launchViaExplorerSafe(safeUrl);
    scheduleMoveForegroundToWorkMonitor();
    return {
      ok: true,
      executed: true,
      target: safeUrl,
      message: `Opened ${new URL(safeUrl).hostname} in your browser.`,
    };
  }

  return {
    ok: false,
    executed: false,
    target: safeUrl,
    message: "Could not launch Google Chrome.",
  };
}

export async function runMediaControl(
  command: string
): Promise<DesktopActionResult> {
  const normalized = command.trim().toLowerCase() as MediaCommand;
  if (!ALLOWED_MEDIA_COMMANDS.has(normalized)) {
    return {
      ok: false,
      executed: false,
      message:
        "Supported media actions: play_pause, next, previous, volume_up, volume_down, mute.",
    };
  }

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: normalized,
      message: "Preview mode cannot control system volume or playback.",
    };
  }

  try {
    if (process.platform === "win32") {
      const keys: Record<MediaCommand, string> = {
        play_pause: "[char]179",
        next: "[char]176",
        previous: "[char]177",
        volume_up: "[char]175",
        volume_down: "[char]174",
        mute: "[char]173",
      };
      await runExecFile("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        `(New-Object -ComObject WScript.Shell).SendKeys(${keys[normalized]})`,
      ]);
    } else if (process.platform === "darwin") {
      await runExecFile("osascript", ["-e", "set volume output muted true"]);
    }
    return {
      ok: true,
      executed: true,
      target: normalized,
      message: `Media action: ${normalized.replace("_", " ")}.`,
    };
  } catch {
    return {
      ok: false,
      executed: false,
      target: normalized,
      message: `Could not execute ${normalized.replace("_", " ")}.`,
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
      message: "Preview mode cannot run desktop window actions.",
    };
  }

  if (normalized === "lock") {
    try {
      if (process.platform === "win32") {
        await runExecFile("rundll32.exe", ["user32.dll,LockWorkStation"]);
      } else if (process.platform === "darwin") {
        await runExecFile("pmset", ["displaysleepnow"]);
      } else {
        await runExecFile("loginctl", ["lock-session"]);
      }
      return {
        ok: true,
        executed: true,
        target: "lock",
        message: "Locked computer.",
      };
    } catch {
      return { ok: false, executed: false, message: "Could not lock computer." };
    }
  }

  if (normalized === "open_documents") {
    const docsDir = path.join(os.homedir(), "Documents", "Maverick");
    fs.mkdirSync(docsDir, { recursive: true });
    if (process.platform === "win32") {
      await launchViaExplorerSafe(docsDir);
      scheduleMoveForegroundToWorkMonitor();
    } else if (process.platform === "darwin") {
      await runExecFile("open", [docsDir]);
    } else {
      await runExecFile("xdg-open", [docsDir]);
    }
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
}

export async function saveAndOpenEngineeringFile(
  kind: "kicad" | "freecad" | "excel",
  rawFilename: string,
  content: string,
  openInApp: boolean
): Promise<DesktopActionResult> {
  const extMap = {
    kicad: ".kicad_sch",
    freecad: ".FCMacro",
    excel: ".csv",
  } as const;
  const folderMap = {
    kicad: "KiCad",
    freecad: "FreeCAD",
    excel: "Excel",
  } as const;
  const specIdMap: Record<"kicad" | "freecad" | "excel", CoreAppId> = {
    kicad: "kicad",
    freecad: "freecad",
    excel: "excel",
  };

  const ext = extMap[kind];
  const baseName =
    path
      .basename(rawFilename, ext)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || `maverick_${kind}`;

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      message: `Saved preview ready. Open Maverick Desktop to launch ${baseName}${ext} inside ${folderMap[kind]}.`,
    };
  }

  const baseDir = path.resolve(
    os.homedir(),
    "Documents",
    "Maverick",
    folderMap[kind]
  );
  fs.mkdirSync(baseDir, { recursive: true });

  const targetPath = path.resolve(baseDir, `${baseName}${ext}`);
  if (!targetPath.startsWith(baseDir + path.sep)) {
    return {
      ok: false,
      executed: false,
      message: "Invalid file path.",
    };
  }

  // Add UTF-8 BOM for Excel CSVs so columns & special chars open cleanly.
  const payload = kind === "excel" && !content.startsWith("\uFEFF")
    ? `\uFEFF${content}`
    : content;
  fs.writeFileSync(targetPath, payload, "utf8");

  if (!openInApp) {
    return {
      ok: true,
      executed: true,
      target: baseName + ext,
      savedPath: targetPath,
      message: `Saved ${baseName}${ext} to Documents/Maverick/${folderMap[kind]}.`,
    };
  }

  const spec = CORE_APPS.find((s) => s.id === specIdMap[kind])!;
  // For KiCad schematics, prefer launching directly in eeschema.exe so it opens straight into the drawing!
  const launched = await launchCoreAppInternal(spec, targetPath, kind === "kicad");
  return {
    ok: launched.ok,
    executed: launched.ok,
    target: baseName + ext,
    savedPath: targetPath,
    message: launched.message,
  };
}
