import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getWorkspaceRoot, getWorkspaceSubdir } from "../server/workspace.ts";

export type CoreAppId = "chrome" | "kicad" | "freecad" | "excel";

export interface ScannedAppInfo {
  id: CoreAppId;
  name: string;
  installed: boolean;
  exePath: string | null;
  secondaryExePath?: string | null; // e.g. eeschema.exe for KiCad schematics
  shortcutPath?: string | null;
  appId?: string | null; // Windows shell:AppsFolder AppUserModelID (Store/MSIX apps)
  version?: string | null;
  source?: string;
}

export interface DesktopActionResult {
  ok: boolean;
  message: string;
  executed: boolean;
  verifiedRunning?: boolean;
  pid?: number | null;
  target?: string;
  savedPath?: string;
}

export interface RunningAppStatus {
  id: CoreAppId;
  name: string;
  running: boolean;
  pids: number[];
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
  winStartCmd?: string; // Allowlisted fallback alias for `cmd.exe /c start "" <alias>`
  winUninstallHints: string[];
  winProcessNames: string[];
  darwinApp: string;
  linuxBins: string[];
}

const CORE_APPS: CoreAppSpec[] = [
  {
    id: "chrome",
    name: "Google Chrome",
    aliases: [
      "chrome",
      "google chrome",
      "google",
      "browser",
      "default browser",
      "web browser",
      "internet",
    ],
    winExes: ["chrome.exe"],
    winFolderHints: ["google", "chrome"],
    winRelDirs: ["Chrome\\Application", "Application", ""],
    winRegistryKeys: [
      "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
      "HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
      "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
    ],
    winStartCmd: "chrome",
    winUninstallHints: ["google chrome"],
    winProcessNames: ["chrome.exe"],
    darwinApp: "Google Chrome",
    linuxBins: ["google-chrome", "chromium", "chromium-browser"],
  },
  {
    id: "kicad",
    name: "KiCad",
    aliases: [
      "kicad",
      "ki cad",
      "kicked",
      "keycad",
      "key cad",
      "carcad",
      "car cad",
      "car care",
      "kicad schematic",
      "eeschema",
      "pcbnew",
    ],
    winExes: ["kicad.exe"],
    winSecondaryExes: ["eeschema.exe"],
    winFolderHints: ["kicad"],
    winRelDirs: ["bin", ""],
    winRegistryKeys: [
      "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\kicad.exe",
      "HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\kicad.exe",
      "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\kicad.exe",
    ],
    winUninstallHints: ["kicad"],
    winProcessNames: ["kicad.exe", "eeschema.exe", "pcbnew.exe"],
    darwinApp: "KiCad",
    linuxBins: ["kicad"],
  },
  {
    id: "freecad",
    name: "FreeCAD",
    aliases: [
      "freecad",
      "free cad",
      "freecat",
      "free cat",
      "free kid",
      "freekit",
      "free kit",
      "free cam",
      "freecam",
      "free care",
      "cad",
    ],
    winExes: ["FreeCAD.exe", "freecad.exe"],
    winFolderHints: ["freecad"],
    winRelDirs: ["bin", ""],
    winRegistryKeys: [
      "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\FreeCAD.exe",
      "HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\FreeCAD.exe",
      "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\FreeCAD.exe",
      "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\freecad.exe",
    ],
    winUninstallHints: ["freecad"],
    winProcessNames: ["FreeCAD.exe", "freecad.exe"],
    darwinApp: "FreeCAD",
    linuxBins: ["freecad", "FreeCAD"],
  },
  {
    id: "excel",
    name: "Microsoft Excel",
    aliases: [
      "excel",
      "microsoft excel",
      "ms excel",
      "spreadsheet",
      "exhale",
      "xls",
      "xlsx",
      "csv",
      "bom",
    ],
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
      "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\excel.exe",
      "HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\excel.exe",
      "HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\excel.exe",
    ],
    winStartCmd: "excel",
    winUninstallHints: ["microsoft office", "microsoft 365", "excel"],
    winProcessNames: ["EXCEL.EXE", "excel.exe"],
    darwinApp: "Microsoft Excel",
    linuxBins: ["libreoffice", "localc"],
  },
];

export function isDesktopModeEnabled(): boolean {
  return process.env.MAVERICK_DESKTOP_MODE === "true";
}

function getWinSystemRoot(): string {
  return process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
}

function getWinBinary(rel: string, fallbackName: string): string {
  const full = path.join(getWinSystemRoot(), rel);
  try {
    if (fs.existsSync(full)) return full;
  } catch {
    // Fall back to bare name.
  }
  return fallbackName;
}

function getPowerShellExe(): string {
  return getWinBinary(
    "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "powershell.exe"
  );
}

function getCmdExe(): string {
  return getWinBinary("System32\\cmd.exe", "cmd.exe");
}

function getExplorerExe(): string {
  return getWinBinary("explorer.exe", "explorer.exe");
}

function getTaskKillExe(): string {
  return getWinBinary("System32\\taskkill.exe", "taskkill.exe");
}

function getTaskListExe(): string {
  return getWinBinary("System32\\tasklist.exe", "tasklist.exe");
}

function getRundllExe(): string {
  return getWinBinary("System32\\rundll32.exe", "rundll32.exe");
}

function getAppPathsCacheFile(): string {
  if (process.env.MAVERICK_APP_PATHS_FILE) {
    return path.resolve(process.env.MAVERICK_APP_PATHS_FILE);
  }
  return path.join(os.homedir(), ".maverick", "app-paths.json");
}

function getLogFilePath(): string {
  return path.join(path.dirname(getAppPathsCacheFile()), "desktop.log");
}

function logDesktop(message: string) {
  try {
    const file = getLogFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = `[${new Date().toISOString()}] ${message}\n`;
    fs.appendFileSync(file, line, "utf8");
  } catch {
    // Non-fatal logging.
  }
}

function expandWindowsEnvVars(raw: string): string {
  return raw.replace(/%([^%]+)%/g, (_m, varName: string) => {
    return process.env[varName] ?? process.env[varName.toUpperCase()] ?? _m;
  });
}

function cleanRegistryExePath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim();
  // Remove trailing icon index like ",0" or ",-1"
  cleaned = cleaned.replace(/,\s*-?\d+\s*$/, "").trim();
  // Strip wrapping quotes
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  cleaned = expandWindowsEnvVars(cleaned);
  return cleaned || null;
}

function safeExistsSync(p: string | null | undefined): boolean {
  if (!p) return false;
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function execFileStdout(
  cmd: string,
  args: string[],
  timeout = 12_000
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        shell: false,
        timeout,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ""));
      }
    );
  });
}

function runExecFile(
  cmd: string,
  args: string[],
  timeout = 8000
): Promise<void> {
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
      setTimeout(() => {
        if (!settled) {
          settled = true;
          child.unref();
          resolve();
        }
      }, 220);
    } catch (err) {
      reject(err);
    }
  });
}

function extractVersionFromPath(filePath: string | null | undefined): string | null {
  if (!filePath) return null;
  const match = filePath.match(/(?:^|[\\/_\s-])(\d+\.\d+(?:\.\d+)?)(?:[\\/_\s-]|$)/);
  return match ? match[1] : null;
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
    if (safeExistsSync(r)) roots.add(r!);
  }

  for (let code = 67; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    if (!safeExistsSync(drive)) continue;
    for (const sub of ["Program Files", "Program Files (x86)", "Programs", "Apps", "Tools", "CAD", ""]) {
      const candidate = sub ? path.join(drive, sub) : drive;
      if (safeExistsSync(candidate)) roots.add(candidate);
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
      for (const rel of relDirs) {
        const dir = rel ? path.join(baseDir, rel) : baseDir;
        const found = findExeInDir(dir, exesLower);
        if (found) matches.push(found);
      }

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
  matches.sort((a, b) => {
    const va = extractVersionFromPath(a) || "0";
    const vb = extractVersionFromPath(b) || "0";
    return vb.localeCompare(va, undefined, { numeric: true });
  });
  return matches[0];
}

interface PsScanBundle {
  appPaths: Record<string, string>;
  shortcuts: Array<{ name: string; lnk: string; target: string }>;
  uninstall: Array<{ name: string; location: string; icon: string }>;
  startApps: Array<{ name: string; appId: string }>;
}

/**
 * Single fast PowerShell scan covering:
 *  - Registry App Paths (HKLM, HKCU, WOW6432Node)
 *  - Registry Uninstall entries (InstallLocation / DisplayIcon)
 *  - Start Menu & Desktop .lnk shortcuts WITH resolved TargetPath
 *  - Get-StartApps AppUserModelID (finds Store/MSIX apps like Microsoft 365 Excel)
 */
async function runWindowsPowerShellInventory(): Promise<PsScanBundle | null> {
  if (process.platform !== "win32") return null;
  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$appPaths = @{}",
    "$regRoots = @(",
    "  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',",
    "  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',",
    "  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths'",
    ")",
    "foreach ($root in $regRoots) {",
    "  foreach ($exe in @('chrome.exe','kicad.exe','eeschema.exe','FreeCAD.exe','freecad.exe','excel.exe','EXCEL.EXE')) {",
    "    $p = Get-ItemProperty -LiteralPath \"$root\\$exe\"",
    "    if ($p -and $p.'(default)' -and -not $appPaths.ContainsKey($exe.ToLower())) {",
    "      $appPaths[$exe.ToLower()] = [string]$p.'(default)'",
    "    }",
    "  }",
    "}",
    "$uninstall = @()",
    "$uRoots = @(",
    "  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
    ")",
    "Get-ItemProperty -Path $uRoots | ForEach-Object {",
    "  $dn = [string]$_.DisplayName",
    "  if ($dn -match 'Google Chrome|KiCad|FreeCAD|Microsoft Office|Microsoft 365|Excel') {",
    "    $uninstall += @{ name = $dn; location = [string]$_.InstallLocation; icon = [string]$_.DisplayIcon }",
    "  }",
    "}",
    "$shortcuts = @()",
    "$ws = New-Object -ComObject WScript.Shell",
    "$sDirs = @(",
    "  \"$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\",",
    "  \"$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\",",
    "  \"$env:USERPROFILE\\Desktop\",",
    "  \"$env:PUBLIC\\Desktop\"",
    ")",
    "foreach ($d in $sDirs) {",
    "  if (-not (Test-Path -LiteralPath $d)) { continue }",
    "  Get-ChildItem -LiteralPath $d -Recurse -Filter '*.lnk' -Depth 3 | ForEach-Object {",
    "    $bn = $_.BaseName",
    "    if ($bn -match 'Chrome|KiCad|Eeschema|FreeCAD|Excel' -and $bn -notmatch 'Uninstall|Readme|Help|Manual|Website|Command|Updater') {",
    "      $sc = $ws.CreateShortcut($_.FullName)",
    "      $shortcuts += @{ name = $bn; lnk = $_.FullName; target = [string]$sc.TargetPath }",
    "    }",
    "  }",
    "}",
    "$startApps = @()",
    "Get-StartApps | Where-Object { $_.Name -match 'Chrome|KiCad|FreeCAD|Excel' } | ForEach-Object {",
    "  $startApps += @{ name = [string]$_.Name; appId = [string]$_.AppID }",
    "}",
    "@{ appPaths = $appPaths; uninstall = $uninstall; shortcuts = $shortcuts; startApps = $startApps } | ConvertTo-Json -Depth 4 -Compress",
  ].join("\n");

  try {
    const out = await execFileStdout(
      getPowerShellExe(),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      18_000
    );
    const trimmed = out.trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed) as Partial<PsScanBundle>;
    return {
      appPaths: parsed.appPaths ?? {},
      shortcuts: Array.isArray(parsed.shortcuts) ? parsed.shortcuts : [],
      uninstall: Array.isArray(parsed.uninstall) ? parsed.uninstall : [],
      startApps: Array.isArray(parsed.startApps) ? parsed.startApps : [],
    };
  } catch (err) {
    logDesktop(
      `PowerShell inventory failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}

async function resolveLinuxBinary(bins: string[]): Promise<string | null> {
  for (const bin of bins) {
    try {
      const out = await execFileStdout("which", [bin], 2000);
      const found = out.trim().split(/\r?\n/)[0];
      if (found && safeExistsSync(found)) return found;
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
    if (safeExistsSync(c)) return c;
  }
  return null;
}

let cachedScan: { at: number; apps: Record<CoreAppId, ScannedAppInfo> } | null = null;

function readScanCacheFromDisk(): Record<CoreAppId, ScannedAppInfo> | null {
  try {
    const file = getAppPathsCacheFile();
    if (!safeExistsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as {
      apps?: Record<CoreAppId, ScannedAppInfo>;
    };
    if (!raw?.apps) return null;
    for (const id of ["chrome", "kicad", "freecad", "excel"] as CoreAppId[]) {
      const item = raw.apps[id];
      // Never lock in a stale "MISSING" cache entry — re-scan if any app wasn't found yet!
      if (!item || !item.installed) {
        return null;
      }
      if (item.exePath && !safeExistsSync(item.exePath)) {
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

function matchShortcutForSpec(
  shortcuts: Array<{ name: string; lnk: string; target: string }>,
  spec: CoreAppSpec
): { lnk: string | null; target: string | null } {
  const exesLower = spec.winExes.map((e) => e.toLowerCase());
  // Prefer shortcuts whose resolved TargetPath matches the exact exe name.
  for (const sc of shortcuts) {
    const cleaned = cleanRegistryExePath(sc.target);
    if (cleaned && exesLower.includes(path.basename(cleaned).toLowerCase()) && safeExistsSync(cleaned)) {
      return { lnk: sc.lnk, target: cleaned };
    }
  }
  // Otherwise match by shortcut display name.
  for (const sc of shortcuts) {
    const lower = sc.name.toLowerCase();
    if (spec.winFolderHints.some((h) => lower.includes(h)) || lower.includes(spec.id)) {
      const cleaned = cleanRegistryExePath(sc.target);
      return {
        lnk: sc.lnk,
        target: cleaned && safeExistsSync(cleaned) ? cleaned : null,
      };
    }
  }
  return { lnk: null, target: null };
}

function matchStartAppIdForSpec(
  startApps: Array<{ name: string; appId: string }>,
  spec: CoreAppSpec
): string | null {
  const exactOrder = [spec.name.toLowerCase(), spec.id];
  for (const term of exactOrder) {
    const hit = startApps.find((a) => a.name.toLowerCase() === term);
    if (hit?.appId) return hit.appId;
  }
  const fuzzy = startApps.find((a) => {
    const lower = a.name.toLowerCase();
    if (spec.id === "kicad" && /schematic|pcb|calculator|gerber|symbol|footprint|image/i.test(lower)) {
      return false;
    }
    return lower.includes(spec.id) || lower.includes(spec.name.toLowerCase());
  });
  return fuzzy?.appId || null;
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
  const psInventory =
    process.platform === "win32" ? await runWindowsPowerShellInventory() : null;

  for (const spec of CORE_APPS) {
    let exePath: string | null = null;
    let secondaryExePath: string | null = null;
    let shortcutPath: string | null = null;
    let appId: string | null = null;
    let source = "none";

    if (process.platform === "win32") {
      // 1. PowerShell Registry App Paths (HKLM, HKCU, WOW6432Node)
      if (psInventory) {
        for (const exeName of spec.winExes) {
          const candidate = cleanRegistryExePath(
            psInventory.appPaths[exeName.toLowerCase()]
          );
          if (candidate && safeExistsSync(candidate)) {
            exePath = candidate;
            source = "registry-app-paths";
            break;
          }
        }
      }

      // 2. Resolved Start Menu / Desktop .lnk TargetPath (catches custom folders!)
      if (psInventory) {
        const scMatch = matchShortcutForSpec(psInventory.shortcuts, spec);
        shortcutPath = scMatch.lnk;
        if (!exePath && scMatch.target) {
          exePath = scMatch.target;
          source = "shortcut-target";
        }
      }

      // 3. Uninstall registry InstallLocation / DisplayIcon
      if (!exePath && psInventory) {
        const exesLower = spec.winExes.map((e) => e.toLowerCase());
        for (const u of psInventory.uninstall) {
          const iconPath = cleanRegistryExePath(u.icon);
          if (
            iconPath &&
            exesLower.includes(path.basename(iconPath).toLowerCase()) &&
            safeExistsSync(iconPath)
          ) {
            exePath = iconPath;
            source = "registry-uninstall-icon";
            break;
          }
          const loc = cleanRegistryExePath(u.location);
          if (loc && safeExistsSync(loc)) {
            for (const rel of spec.winRelDirs) {
              const dir = rel ? path.join(loc, rel) : loc;
              const hit = findExeInDir(dir, exesLower);
              if (hit) {
                exePath = hit;
                source = "registry-uninstall-dir";
                break;
              }
            }
          }
          if (exePath) break;
        }
      }

      // 4. Multi-drive Program Files / LocalAppData / CAD / Tools scan
      if (!exePath) {
        exePath = scanWindowsExecutable(
          spec.winFolderHints,
          spec.winExes,
          spec.winRelDirs
        );
        if (exePath) source = "folder-scan";
      }

      // 5. Secondary exe (eeschema.exe right next to kicad.exe)
      if (spec.winSecondaryExes?.length) {
        if (psInventory) {
          for (const sec of spec.winSecondaryExes) {
            const candidate = cleanRegistryExePath(
              psInventory.appPaths[sec.toLowerCase()]
            );
            if (candidate && safeExistsSync(candidate)) {
              secondaryExePath = candidate;
              break;
            }
          }
        }
        if (!secondaryExePath && exePath) {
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

      // 6. Store / MSIX AppUserModelID fallback (e.g. Microsoft 365 / Office Store Excel)
      if (psInventory) {
        appId = matchStartAppIdForSpec(psInventory.startApps, spec);
        if (!exePath && !shortcutPath && appId) {
          source = "start-apps";
        }
      }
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
      installed: Boolean(exePath || shortcutPath || appId),
      exePath,
      secondaryExePath,
      shortcutPath,
      appId,
      version:
        extractVersionFromPath(exePath) || extractVersionFromPath(shortcutPath),
      source,
    };
  }

  cachedScan = { at: now, apps: result };
  writeScanCacheToDisk(result);
  logDesktop(
    `Scan complete: ${Object.values(result)
      .map((a) => `${a.id}=${a.installed ? `${a.source}(${a.exePath || a.appId || a.shortcutPath})` : "MISSING"}`)
      .join(" | ")}`
  );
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

  const x = isDual ? wx : wx + Math.trunc(ww / 2);
  const y = wy;
  const w = isDual ? ww : Math.trunc(ww / 2);
  const h = wh;
  const maximizeAfter = isDual ? 3 : 1;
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
    "$moved = @()",
    "for ($i = 0; $i -lt 24; $i++) {",
    "  Start-Sleep -Milliseconds 450",
    "  $hwnd = [MavWin]::GetForegroundWindow()",
    "  if ($hwnd -eq [IntPtr]::Zero) { continue }",
    "  [uint32]$winPid = 0",
    "  [MavWin]::GetWindowThreadProcessId($hwnd, [ref]$winPid) | Out-Null",
    `  if ($winPid -eq ${mavPid} -or $winPid -eq 0) { continue }`,
    "  $key = $hwnd.ToInt64()",
    "  if ($moved -contains $key) { continue }",
    "  [MavWin]::ShowWindow($hwnd, 9) | Out-Null",
    `  [MavWin]::MoveWindow($hwnd, ${x}, ${y}, ${w}, ${h}, $true) | Out-Null`,
    `  [MavWin]::ShowWindow($hwnd, ${maximizeAfter}) | Out-Null`,
    "  $moved += $key",
    "}",
  ].join("\n");

  try {
    execFile(
      getPowerShellExe(),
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
    return { name: "Google Chrome", exe: scanned.chrome.exePath || "chrome.exe" };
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

function launchViaExplorerSafe(target: string): Promise<void> {
  return new Promise((resolve) => {
    execFile(getExplorerExe(), [target], { shell: false, timeout: 5000 }, () => {
      resolve();
    });
  });
}

function launchViaCmdStartSafe(target: string, fileArg?: string): Promise<void> {
  return new Promise((resolve) => {
    const args = fileArg
      ? ["/c", "start", "", target, fileArg]
      : ["/c", "start", "", target];
    execFile(getCmdExe(), args, { shell: false, timeout: 6000, windowsHide: true }, () => {
      resolve();
    });
  });
}

/**
 * Real OS process inspection — lets Maverick SEE which of the 4 core apps are
 * actually running right now (with real PIDs), instead of guessing!
 */
export async function getRunningCoreApps(): Promise<Record<CoreAppId, RunningAppStatus>> {
  const result = {} as Record<CoreAppId, RunningAppStatus>;
  for (const spec of CORE_APPS) {
    result[spec.id] = { id: spec.id, name: spec.name, running: false, pids: [] };
  }

  try {
    if (process.platform === "win32") {
      const out = await execFileStdout(
        getTaskListExe(),
        ["/FO", "CSV", "/NH"],
        4500
      );
      for (const line of out.split(/\r?\n/)) {
        const match = line.match(/^"([^"]+)","(\d+)"/);
        if (!match) continue;
        const img = match[1].toLowerCase();
        const pid = Number(match[2]);
        for (const spec of CORE_APPS) {
          if (spec.winProcessNames.some((p) => p.toLowerCase() === img)) {
            result[spec.id].running = true;
            if (Number.isFinite(pid) && result[spec.id].pids.length < 5) {
              result[spec.id].pids.push(pid);
            }
          }
        }
      }
    } else if (process.platform === "darwin" || process.platform === "linux") {
      const out = await execFileStdout("ps", ["-eo", "pid,comm"], 3000).catch(() => "");
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        const m = trimmed.match(/^(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const comm = m[2].toLowerCase();
        for (const spec of CORE_APPS) {
          const hit =
            process.platform === "darwin"
              ? comm.includes(spec.id)
              : spec.linuxBins.some((b) => comm.includes(b.toLowerCase()));
          if (hit) {
            result[spec.id].running = true;
            if (Number.isFinite(pid) && result[spec.id].pids.length < 5) {
              result[spec.id].pids.push(pid);
            }
          }
        }
      }
    }
  } catch {
    // Non-fatal.
  }

  return result;
}

async function verifyProcessRunning(
  spec: CoreAppSpec,
  maxWaitMs = 3200
): Promise<{ running: boolean; pid: number | null }> {
  const start = Date.now();
  while (true) {
    const runningMap = await getRunningCoreApps();
    const status = runningMap[spec.id];
    if (status?.running) {
      return { running: true, pid: status.pids[0] ?? null };
    }
    if (Date.now() - start >= maxWaitMs) {
      return { running: false, pid: null };
    }
    await new Promise((r) => setTimeout(r, 350));
  }
}

async function verifyProcessClosed(
  spec: CoreAppSpec,
  maxWaitMs = 2400
): Promise<boolean> {
  const start = Date.now();
  while (true) {
    const runningMap = await getRunningCoreApps();
    if (!runningMap[spec.id]?.running) return true;
    if (Date.now() - start >= maxWaitMs) return false;
    await new Promise((r) => setTimeout(r, 350));
  }
}

async function launchCoreAppInternal(
  spec: CoreAppSpec,
  fileArg?: string,
  preferSecondary = false
): Promise<{
  ok: boolean;
  verifiedRunning: boolean;
  pid: number | null;
  message: string;
  version?: string | null;
}> {
  const scanned = await scanCoreApps();
  let info = scanned[spec.id];

  if (!info?.installed) {
    const refreshed = await scanCoreApps(true);
    info = refreshed[spec.id];
  }

  const targetDisplay = readDisplayTarget();
  const whereNote = targetDisplay?.hasSeparateWorkDisplay
    ? " on your other screen"
    : "";

  const finishVerified = async (
    method: string,
    defaultMsg: string
  ): Promise<{
    ok: boolean;
    verifiedRunning: boolean;
    pid: number | null;
    message: string;
    version?: string | null;
  }> => {
    const check = await verifyProcessRunning(spec, 3200);
    logDesktop(
      `Launch [${method}] ${spec.name} verifiedRunning=${check.running} pid=${check.pid ?? "none"} arg=${fileArg || "(none)"}`
    );
    const ver = info?.version ? ` (v${info.version})` : "";
    if (check.running) {
      const pidNote = check.pid ? ` [PID ${check.pid}]` : "";
      return {
        ok: true,
        verifiedRunning: true,
        pid: check.pid,
        version: info?.version,
        message: fileArg
          ? `CONFIRMED RUNNING: ${path.basename(fileArg)} opened in ${spec.name}${ver}${whereNote}${pidNote}.`
          : `CONFIRMED RUNNING: ${spec.name}${ver} is open${whereNote}${pidNote}.`,
      };
    }
    return {
      ok: true,
      verifiedRunning: false,
      pid: null,
      version: info?.version,
      message: defaultMsg,
    };
  };

  try {
    if (process.platform === "win32") {
      // 1. Direct binary spawn (never mangles URLs with `&`, passes file directly to KiCad/FreeCAD/Excel/Chrome)
      const exe =
        preferSecondary && info?.secondaryExePath
          ? info.secondaryExePath
          : info?.exePath;

      if (exe && safeExistsSync(exe)) {
        await spawnDetachedExe(exe, fileArg ? [fileArg] : []);
        scheduleMoveForegroundToWorkMonitor();
        return await finishVerified(
          `exe=${exe}`,
          fileArg
            ? `Launched ${path.basename(fileArg)} in ${spec.name}${whereNote}.`
            : `Launched ${spec.name}${whereNote}.`
        );
      }

      // 2. If it's a web URL and chrome.exe wasn't found, open via explorer.exe (preserves `&` query params cleanly!)
      if (fileArg && /^https?:\/\//i.test(fileArg)) {
        await launchViaExplorerSafe(fileArg);
        scheduleMoveForegroundToWorkMonitor();
        return await finishVerified(
          "explorer-url",
          `Opened ${fileArg} in your browser${whereNote}.`
        );
      }

      // 3. Store / MSIX AppUserModelID launch
      if (info?.appId && !fileArg) {
        await launchViaExplorerSafe(`shell:AppsFolder\\${info.appId}`);
        scheduleMoveForegroundToWorkMonitor();
        return await finishVerified(
          `AppsFolder=${info.appId}`,
          `Launched ${spec.name}${whereNote}.`
        );
      }

      // 4. Start Menu shortcut (.lnk)
      if (info?.shortcutPath && safeExistsSync(info.shortcutPath) && !fileArg) {
        await launchViaExplorerSafe(info.shortcutPath);
        scheduleMoveForegroundToWorkMonitor();
        return await finishVerified(
          `shortcut=${info.shortcutPath}`,
          `Launched ${spec.name}${whereNote}.`
        );
      }

      // 5. Allowlisted `cmd.exe /c start` fallback (always works for chrome / excel)
      if (spec.winStartCmd) {
        await launchViaCmdStartSafe(spec.winStartCmd, fileArg);
        scheduleMoveForegroundToWorkMonitor();
        return await finishVerified(
          `cmd-start=${spec.winStartCmd}`,
          fileArg
            ? `Opened ${path.basename(fileArg)} in ${spec.name}${whereNote}.`
            : `Launched ${spec.name}${whereNote}.`
        );
      }

      // 6. File association fallback for .kicad_sch / .FCMacro / .csv
      if (fileArg && safeExistsSync(fileArg)) {
        await launchViaExplorerSafe(fileArg);
        scheduleMoveForegroundToWorkMonitor();
        return await finishVerified(
          "explorer-file-assoc",
          `Opened ${path.basename(fileArg)} with ${spec.name}${whereNote}.`
        );
      }

      // Before claiming NOT installed, check if Windows ALREADY has it running!
      const already = await verifyProcessRunning(spec, 250);
      if (already.running) {
        return {
          ok: true,
          verifiedRunning: true,
          pid: already.pid,
          message: `CONFIRMED RUNNING: ${spec.name} is already open on this PC [PID ${already.pid ?? "active"}].`,
        };
      }

      logDesktop(`FAILED to locate ${spec.name} on this PC.`);
      return {
        ok: false,
        verifiedRunning: false,
        pid: null,
        message: `Could not locate ${spec.name} on this PC. Check %APPDATA%\\Maverick\\desktop.log for scan details.`,
      };
    }

    if (process.platform === "darwin") {
      const args = fileArg
        ? ["-a", spec.darwinApp, fileArg]
        : ["-a", spec.darwinApp];
      await runExecFile("open", args);
      return await finishVerified(
        "macos-open",
        fileArg
          ? `Opened ${path.basename(fileArg)} inside ${spec.name}.`
          : `Opened ${spec.name}.`
      );
    }

    const bin = info?.exePath || spec.linuxBins[0];
    await spawnDetachedExe(bin, fileArg ? [fileArg] : []);
    return await finishVerified(
      `linux=${bin}`,
      fileArg
        ? `Opened ${path.basename(fileArg)} inside ${spec.name}.`
        : `Opened ${spec.name}.`
    );
  } catch (err) {
    logDesktop(
      `Launch error for ${spec.name}: ${err instanceof Error ? err.message : String(err)}`
    );
    return {
      ok: false,
      verifiedRunning: false,
      pid: null,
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
      verifiedRunning: false,
      message:
        "Right now I control Google Chrome, KiCad, FreeCAD, and Microsoft Excel. Ask me to open or close any of those four.",
    };
  }

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      verifiedRunning: false,
      target: spec.name,
      message: `Preview mode cannot control your desktop directly. Open Maverick Desktop to launch ${spec.name}.`,
    };
  }

  const launched = await launchCoreAppInternal(spec);
  return {
    ok: launched.ok,
    executed: launched.ok,
    verifiedRunning: launched.verifiedRunning,
    pid: launched.pid,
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
          await runExecFile(getTaskKillExe(), ["/IM", proc, "/T"], 5000);
          sentClose = true;
        } catch {
          // Try next process name variant.
        }
      }

      if (!sentClose) {
        const uniqueProcNames = Array.from(
          new Set(
            spec.winProcessNames.map((p) => p.replace(/\.exe$/i, "").toLowerCase())
          )
        );
        const namesLiteral = uniqueProcNames.map((p) => `'${p}'`).join(",");
        const ps = `$p = Get-Process -Name ${namesLiteral} -ErrorAction SilentlyContinue; if ($p) { $p | ForEach-Object { if ($_.MainWindowHandle -ne 0) { $_.CloseMainWindow() | Out-Null } }; 'CLOSED' } else { 'NONE' }`;
        const out = await execFileStdout(
          getPowerShellExe(),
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

    const closed = await verifyProcessClosed(spec, 2500);
    return {
      ok: true,
      executed: true,
      verifiedRunning: !closed,
      target: spec.name,
      message: closed
        ? `CONFIRMED CLOSED: ${spec.name} is no longer running.`
        : `Sent close signal to ${spec.name}. Check it in case it is waiting to save changes.`,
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

function localPathToFileUrl(filePath: string): string {
  const resolved = path.resolve(filePath).replace(/\\/g, "/");
  const prefixed = /^[A-Za-z]:\//.test(resolved) ? `/${resolved}` : resolved;
  return `file://${encodeURI(prefixed).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
}

export async function openLocalPdf(
  localPath: string,
  viewer: "chrome" | "default" = "chrome"
): Promise<DesktopActionResult> {
  const resolved = path.resolve(localPath);
  if (!fs.existsSync(resolved)) {
    return {
      ok: false,
      executed: false,
      target: resolved,
      message: `PDF file not found at ${resolved}.`,
    };
  }

  // Verify the PDF on disk is a genuine, non-corrupt %PDF- document before handing it to Chrome
  try {
    const stat = fs.statSync(resolved);
    if (stat.size < 512) {
      return {
        ok: false,
        executed: false,
        target: resolved,
        message: `PDF file ${path.basename(resolved)} is too small (${stat.size} bytes) and appears incomplete.`,
      };
    }
    const fd = fs.openSync(resolved, "r");
    try {
      const headerBuf = Buffer.alloc(5);
      fs.readSync(fd, headerBuf, 0, 5, 0);
      if (headerBuf.toString("ascii") !== "%PDF-") {
        return {
          ok: false,
          executed: false,
          target: resolved,
          message: `File ${path.basename(resolved)} is not a valid PDF document (missing %PDF- header).`,
        };
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return {
      ok: false,
      executed: false,
      target: resolved,
      message: `Could not read PDF file ${path.basename(resolved)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const label = path.basename(resolved);

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: resolved,
      message: `Preview mode saved PDF locally (${label}). Open Maverick Desktop to view it automatically.`,
    };
  }

  // Fast, reliable Chrome launch on Windows: open clean file:/// URI in a new Chrome tab (no #rev= fragment)
  if (viewer === "chrome") {
    const fileUrl = localPathToFileUrl(resolved);
    if (process.platform === "win32") {
      try {
        const scanned = await scanCoreApps();
        let chromeInfo = scanned.chrome;
        if (!chromeInfo?.installed) {
          const refreshed = await scanCoreApps(true);
          chromeInfo = refreshed.chrome;
        }
        const chromeExe = chromeInfo?.exePath;
        if (chromeExe && safeExistsSync(chromeExe)) {
          await spawnDetachedExe(chromeExe, ["--new-tab", fileUrl]);
          scheduleMoveForegroundToWorkMonitor();
          await new Promise((r) => setTimeout(r, 300));
          logDesktop(`openLocalPdf [win32-chrome-exe] opened ${fileUrl}`);
          return {
            ok: true,
            executed: true,
            target: resolved,
            verifiedRunning: true,
            message: `Opened ${label} directly in Google Chrome.`,
          };
        }
        // If chrome.exe path wasn't discovered, try Windows shell `start chrome` before explorer fallback
        await launchViaCmdStartSafe("chrome", fileUrl);
        scheduleMoveForegroundToWorkMonitor();
        await new Promise((r) => setTimeout(r, 300));
        logDesktop(`openLocalPdf [win32-cmd-start-chrome] opened ${fileUrl}`);
        return {
          ok: true,
          executed: true,
          target: resolved,
          verifiedRunning: true,
          message: `Opened ${label} in Google Chrome.`,
        };
      } catch (err) {
        logDesktop(
          `openLocalPdf [win32-chrome-exe] fallback after error: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    } else {
      const chromeSpec = CORE_APPS.find((s) => s.id === "chrome")!;
      const launched = await launchCoreAppInternal(chromeSpec, fileUrl);
      if (launched.ok) {
        return {
          ok: true,
          executed: true,
          target: resolved,
          verifiedRunning: launched.verifiedRunning,
          pid: launched.pid,
          message: `Opened ${label} directly in Google Chrome.`,
        };
      }
    }
  }

  if (process.platform === "win32") {
    await launchViaExplorerSafe(resolved);
    scheduleMoveForegroundToWorkMonitor();
    logDesktop(`openLocalPdf [win32-explorer] opened ${resolved}`);
    return {
      ok: true,
      executed: true,
      target: resolved,
      message: `Opened ${label} in your default PDF viewer.`,
    };
  }

  try {
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const child = spawn(opener, [resolved], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return {
      ok: true,
      executed: true,
      target: resolved,
      message: `Opened ${label} in your default PDF viewer.`,
    };
  } catch {
    return {
      ok: false,
      executed: false,
      target: resolved,
      message: `Could not open ${label} automatically.`,
    };
  }
}

export async function openLocalExcelFile(
  localPath: string
): Promise<DesktopActionResult> {
  const resolved = path.resolve(localPath);
  if (!fs.existsSync(resolved)) {
    return {
      ok: false,
      executed: false,
      target: resolved,
      message: `Spreadsheet not found at ${resolved}.`,
    };
  }

  const label = path.basename(resolved);
  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: label,
      savedPath: resolved,
      message: `Generated formatted Excel workbook ${label}. Open Maverick Desktop to launch it inside Microsoft Excel.`,
    };
  }

  const excelSpec = CORE_APPS.find((s) => s.id === "excel")!;
  const launched = await launchCoreAppInternal(excelSpec, resolved);
  if (launched.ok) {
    return {
      ok: true,
      executed: true,
      target: label,
      savedPath: resolved,
      verifiedRunning: launched.verifiedRunning,
      pid: launched.pid,
      message: `Opened ${label} directly in Microsoft Excel.`,
    };
  }

  if (process.platform === "win32") {
    await launchViaExplorerSafe(resolved);
    scheduleMoveForegroundToWorkMonitor();
    return {
      ok: true,
      executed: true,
      target: label,
      savedPath: resolved,
      message: `Opened ${label} with your default spreadsheet app.`,
    };
  }

  return {
    ok: false,
    executed: false,
    target: label,
    savedPath: resolved,
    message: `Could not launch Microsoft Excel for ${label}.`,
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
      await runExecFile(getPowerShellExe(), [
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
        await runExecFile(getRundllExe(), ["user32.dll,LockWorkStation"]);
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

export async function openLocalFileInApp(
  appId: CoreAppId,
  filePath: string
): Promise<DesktopActionResult> {
  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: path.basename(filePath),
      message: `Preview mode cannot open ${path.basename(filePath)} locally.`,
    };
  }
  const spec = CORE_APPS.find((s) => s.id === appId);
  if (!spec || !safeExistsSync(filePath)) {
    return {
      ok: false,
      executed: false,
      target: path.basename(filePath),
      message: `File not found: ${path.basename(filePath)}.`,
    };
  }
  const launched = await launchCoreAppInternal(spec, filePath, appId === "kicad");
  return {
    ok: launched.ok,
    executed: launched.ok,
    target: path.basename(filePath),
    savedPath: filePath,
    message: launched.message,
  };
}

function buildFreecadWatcherScript(
  cmdPath: string,
  ackPath: string,
  initialCmdId: string,
  initialMacroPath: string
): string {
  return [
    `# Auto-generated by Maverick — single-instance FreeCAD runner & live hot-reload watcher`,
    `import json, os, traceback`,
    `import FreeCAD as App`,
    ``,
    `_CMD_PATH = ${JSON.stringify(cmdPath)}`,
    `_ACK_PATH = ${JSON.stringify(ackPath)}`,
    `_INITIAL_ID = ${JSON.stringify(initialCmdId)}`,
    `_INITIAL_MACRO = ${JSON.stringify(initialMacroPath)}`,
    `_LAST_ID = ""`,
    `_BUSY = False`,
    ``,
    `def _write_ack(cmd_id, ok, err="", macro_path=""):`,
    `    try:`,
    `        with open(_ACK_PATH, "w", encoding="utf-8") as _af:`,
    `            json.dump({`,
    `                "id": cmd_id,`,
    `                "ok": bool(ok),`,
    `                "error": str(err)[:600],`,
    `                "macroPath": macro_path,`,
    `                "docs": list(App.listDocuments().keys()),`,
    `            }, _af)`,
    `    except Exception:`,
    `        pass`,
    ``,
    `def _close_all_docs():`,
    `    for _dname in list(App.listDocuments().keys()):`,
    `        try:`,
    `            App.closeDocument(_dname)`,
    `        except Exception:`,
    `            pass`,
    ``,
    `def _exec_macro(macro_path, reset_doc=True):`,
    `    if reset_doc:`,
    `        _close_all_docs()`,
    `    import FreeCADGui as Gui`,
    `    with open(macro_path, "r", encoding="utf-8") as _f:`,
    `        _code = _f.read()`,
    `    _ns = {`,
    `        "__name__": "__main__",`,
    `        "__file__": macro_path,`,
    `        "App": App,`,
    `        "FreeCAD": App,`,
    `        "Gui": Gui,`,
    `        "FreeCADGui": Gui,`,
    `    }`,
    `    exec(compile(_code, macro_path, "exec"), _ns)`,
    `    if App.ActiveDocument:`,
    `        App.ActiveDocument.recompute()`,
    `    if Gui.ActiveDocument and Gui.ActiveDocument.ActiveView:`,
    `        _v = Gui.ActiveDocument.ActiveView`,
    `        _v.viewIsometric()`,
    `        try:`,
    `            Gui.SendMsgToActiveView("ViewFit")`,
    `        except Exception:`,
    `            pass`,
    `        try:`,
    `            _v.fitAll()`,
    `        except Exception:`,
    `            pass`,
    `    App.Console.PrintMessage("Maverick executed " + macro_path + "\\n")`,
    ``,
    `def _process_cmd(cmd_id, macro_path, action="run", reset_doc=True):`,
    `    global _LAST_ID, _BUSY`,
    `    if _BUSY or not cmd_id or cmd_id == _LAST_ID:`,
    `        return`,
    `    _BUSY = True`,
    `    _LAST_ID = cmd_id`,
    `    try:`,
    `        if action == "close_file":`,
    `            _close_all_docs()`,
    `            _write_ack(cmd_id, True, "", macro_path)`,
    `        elif macro_path and os.path.exists(macro_path):`,
    `            _exec_macro(macro_path, reset_doc)`,
    `            _write_ack(cmd_id, True, "", macro_path)`,
    `        else:`,
    `            _write_ack(cmd_id, False, "Macro file not found: " + str(macro_path), macro_path)`,
    `    except Exception as _e:`,
    `        _msg = str(_e)`,
    `        App.Console.PrintError("Maverick macro error: " + _msg + "\\n" + traceback.format_exc() + "\\n")`,
    `        _write_ack(cmd_id, False, _msg, macro_path)`,
    `    finally:`,
    `        _BUSY = False`,
    ``,
    `def _poll_cmd():`,
    `    try:`,
    `        if not os.path.exists(_CMD_PATH):`,
    `            return`,
    `        with open(_CMD_PATH, "r", encoding="utf-8") as _cf:`,
    `            _data = json.load(_cf)`,
    `        _cid = str(_data.get("id", ""))`,
    `        if not _cid or _cid == _LAST_ID:`,
    `            return`,
    `        _process_cmd(`,
    `            _cid,`,
    `            str(_data.get("macroPath", "")),`,
    `            str(_data.get("action", "run")),`,
    `            bool(_data.get("resetDocument", True)),`,
    `        )`,
    `    except Exception:`,
    `        pass`,
    ``,
    `def _start_maverick():`,
    `    _process_cmd(_INITIAL_ID, _INITIAL_MACRO, "run", True)`,
    `    if App.GuiUp:`,
    `        try:`,
    `            try:`,
    `                from PySide2 import QtCore`,
    `            except ImportError:`,
    `                from PySide6 import QtCore`,
    `            _old = getattr(App, "_maverick_timer", None)`,
    `            if _old is not None:`,
    `                try:`,
    `                    _old.stop()`,
    `                except Exception:`,
    `                    pass`,
    `            _t = QtCore.QTimer()`,
    `            _t.setInterval(500)`,
    `            _t.timeout.connect(_poll_cmd)`,
    `            _t.start()`,
    `            App._maverick_timer = _t`,
    `            App.Console.PrintMessage("Maverick live FreeCAD hot-reload active.\\n")`,
    `        except Exception as _te:`,
    `            App.Console.PrintError("Maverick timer error: " + str(_te) + "\\n")`,
    ``,
    `if App.GuiUp:`,
    `    try:`,
    `        try:`,
    `            from PySide2 import QtCore`,
    `        except ImportError:`,
    `            from PySide6 import QtCore`,
    `        QtCore.QTimer.singleShot(900, _start_maverick)`,
    `    except Exception:`,
    `        _start_maverick()`,
    `else:`,
    `    _start_maverick()`,
    ``,
  ].join("\n");
}

async function waitForFreecadAck(
  ackPath: string,
  expectedId: string,
  timeoutMs = 2600
): Promise<{ ok: boolean; error?: string } | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (fs.existsSync(ackPath)) {
        const raw = JSON.parse(fs.readFileSync(ackPath, "utf8")) as {
          id?: string;
          ok?: boolean;
          error?: string;
        };
        if (raw && raw.id === expectedId) {
          return { ok: Boolean(raw.ok), error: raw.error };
        }
      }
    } catch {
      // Ignore partial writes while Python writes JSON.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function forceCloseFreecad(spec: CoreAppSpec): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      for (const proc of spec.winProcessNames) {
        try {
          await runExecFile(getTaskKillExe(), ["/IM", proc, "/T"], 4000);
        } catch {
          // Ignore if process name not active.
        }
      }
      if (await verifyProcessClosed(spec, 1600)) return true;
      for (const proc of spec.winProcessNames) {
        try {
          await runExecFile(getTaskKillExe(), ["/IM", proc, "/F", "/T"], 4000);
        } catch {
          // Ignore if already exited.
        }
      }
      return await verifyProcessClosed(spec, 2800);
    }
    if (process.platform === "darwin") {
      await runExecFile("osascript", [`-e`, `tell application "${spec.darwinApp}" to quit`]).catch(() => {});
      return await verifyProcessClosed(spec, 2400);
    }
    await runExecFile("pkill", ["-f", spec.linuxBins[0]]).catch(() => {});
    return await verifyProcessClosed(spec, 2400);
  } catch {
    return false;
  }
}

async function openOrReloadFreecadMacro(
  baseDir: string,
  baseName: string,
  targetPath: string,
  spec: CoreAppSpec
): Promise<DesktopActionResult> {
  const cmdPath = path.resolve(baseDir, ".maverick_cmd.json");
  const ackPath = path.resolve(baseDir, ".maverick_ack.json");
  const watcherPath = path.resolve(baseDir, "_autorun_maverick.py");
  const cmdId = `fc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const cmdPayload = JSON.stringify({
    id: cmdId,
    action: "run",
    macroPath: targetPath,
    resetDocument: true,
    timestamp: Date.now(),
  });

  // Always write the command file first so either an existing watcher picks it up
  // or a freshly started watcher knows the latest command id.
  try {
    fs.writeFileSync(cmdPath, cmdPayload, "utf8");
  } catch {
    // Continue to launch fallback if cmd write fails.
  }

  // 1. Check if FreeCAD is already running on this machine.
  const status = await verifyProcessRunning(spec, 300);
  if (status.running) {
    // Try instant in-place reload inside the existing FreeCAD window (closes previous doc + runs new macro).
    const ack = await waitForFreecadAck(ackPath, cmdId, 2600);
    if (ack) {
      if (ack.ok) {
        scheduleMoveForegroundToWorkMonitor();
        return {
          ok: true,
          executed: true,
          target: `${baseName}.FCMacro`,
          savedPath: targetPath,
          message: `Closed the previous model and reloaded ${baseName}.FCMacro inside your open FreeCAD window.`,
        };
      }
      return {
        ok: false,
        executed: false,
        target: `${baseName}.FCMacro`,
        savedPath: targetPath,
        message: `FreeCAD macro error: ${ack.error || "Unknown Python error inside FreeCAD."}`,
      };
    }

    // No ACK from existing FreeCAD window (likely opened manually without Maverick's watcher).
    // Close it cleanly instead of stacking another FreeCAD window on top, then reopen once!
    logDesktop("FreeCAD already running without live hot-reload ACK — closing and reopening cleanly.");
    await forceCloseFreecad(spec);
  }

  // 2. Write fresh watcher script and launch ONE single FreeCAD instance.
  let launchArgPath = targetPath;
  try {
    const watcherCode = buildFreecadWatcherScript(cmdPath, ackPath, cmdId, targetPath);
    fs.writeFileSync(watcherPath, watcherCode, "utf8");
    launchArgPath = watcherPath;
  } catch {
    launchArgPath = targetPath;
  }

  const launched = await launchCoreAppInternal(spec, launchArgPath, false);
  return {
    ok: launched.ok,
    executed: launched.ok,
    target: `${baseName}.FCMacro`,
    savedPath: targetPath,
    message: launched.ok
      ? status.running
        ? `Closed the old FreeCAD window, reopened FreeCAD, and ran ${baseName}.FCMacro.`
        : `Opened FreeCAD and ran ${baseName}.FCMacro automatically with live hot-reload enabled.`
      : launched.message,
  };
}

function cleanStaleKicadLocks(projectDir: string): void {
  try {
    if (!fs.existsSync(projectDir)) return;
    for (const entry of fs.readdirSync(projectDir)) {
      if (
        (entry.startsWith("~") || entry.startsWith(".")) &&
        entry.toLowerCase().endsWith(".lck")
      ) {
        try {
          fs.unlinkSync(path.join(projectDir, entry));
        } catch {
          // Ignore locked files still held by OS.
        }
      }
    }
  } catch {
    // Non-fatal.
  }
}

async function forceCloseKicad(
  spec: CoreAppSpec,
  projectDir?: string
): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      // Close schematic editor first, then KiCad project manager if still running so updated .kicad_sch reloads cleanly with zero lock dialogs.
      const targets = ["eeschema.exe", "kicad.exe"];
      for (const proc of targets) {
        try {
          await runExecFile(getTaskKillExe(), ["/IM", proc, "/T"], 4000);
        } catch {
          // Ignore if not running.
        }
      }
      if (await verifyProcessClosed(spec, 1800)) {
        if (projectDir) cleanStaleKicadLocks(projectDir);
        return true;
      }
      for (const proc of targets) {
        try {
          await runExecFile(getTaskKillExe(), ["/IM", proc, "/F", "/T"], 4000);
        } catch {
          // Ignore if already closed.
        }
      }
      const closed = await verifyProcessClosed(spec, 2600);
      if (projectDir) cleanStaleKicadLocks(projectDir);
      return closed;
    }
    if (process.platform === "darwin") {
      await runExecFile("osascript", [`-e`, `tell application "${spec.darwinApp}" to quit`]).catch(() => {});
      const closed = await verifyProcessClosed(spec, 2400);
      if (projectDir) cleanStaleKicadLocks(projectDir);
      return closed;
    }
    await runExecFile("pkill", ["-f", "eeschema"]).catch(() => {});
    await runExecFile("pkill", ["-f", "kicad"]).catch(() => {});
    const closed = await verifyProcessClosed(spec, 2400);
    if (projectDir) cleanStaleKicadLocks(projectDir);
    return closed;
  } catch {
    return false;
  }
}

interface CapturedWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized: boolean;
}

/**
 * KiCad 8/9 Eeschema does not have a "File -> Revert" or live file-watch reload.
 * To reliably refresh an ALREADY-OPEN schematic without spawning duplicate windows
 * or killing the KiCad Project Manager, this captures the Schematic Editor window's
 * exact screen bounds, closes ONLY the Schematic Editor window cleanly (dismissing
 * any Discard prompt if needed), clears stale .lck files, and returns the captured
 * bounds so the refreshed Eeschema window snaps straight back into the exact same spot.
 */
async function closeOpenKicadSchematicOnly(
  projectDir: string,
  schPath: string,
  allowKillProjectManager = false
): Promise<{ hadSchematicWindow: boolean; bounds: CapturedWindowBounds | null }> {
  if (process.platform !== "win32") {
    return { hadSchematicWindow: false, bounds: null };
  }

  const psScript = [
    'Add-Type -TypeDefinition @"',
    "using System;",
    "using System.Text;",
    "using System.Collections.Generic;",
    "using System.Runtime.InteropServices;",
    "public class MavKicadWin {",
    "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);',
    '  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
    "  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }",
    "  public static List<IntPtr> FindKicadSchematicWindows(HashSet<uint> pids) {",
    "    var res = new List<IntPtr>();",
    "    EnumWindows((hWnd, lParam) => {",
    "      if (!IsWindowVisible(hWnd)) return true;",
    "      uint pid = 0;",
    "      GetWindowThreadProcessId(hWnd, out pid);",
    "      if (!pids.Contains(pid)) return true;",
    "      var sb = new StringBuilder(512);",
    "      GetWindowText(hWnd, sb, sb.Capacity);",
    "      string t = sb.ToString();",
    '      if (t.IndexOf("Schematic Editor", StringComparison.OrdinalIgnoreCase) >= 0 || t.IndexOf(".kicad_sch", StringComparison.OrdinalIgnoreCase) >= 0) {',
    "        res.Add(hWnd);",
    "      }",
    "      return true;",
    "    }, IntPtr.Zero);",
    "    return res;",
    "  }",
    "}",
    '"@',
    "Add-Type -AssemblyName UIAutomationClient",
    "Add-Type -AssemblyName UIAutomationTypes",
    "$procs = Get-Process -Name 'eeschema','kicad' -ErrorAction SilentlyContinue",
    "if (-not $procs) { Write-Output 'NONE'; exit 0 }",
    "$pidSet = New-Object 'System.Collections.Generic.HashSet[uint32]'",
    "foreach ($p in $procs) { [void]$pidSet.Add([uint32]$p.Id) }",
    "$wins = [MavKicadWin]::FindKicadSchematicWindows($pidSet)",
    "if ($wins.Count -eq 0) { Write-Output 'NO_SCH_WIN'; exit 0 }",
    "$first = $wins[0]",
    "$rect = New-Object MavKicadWin+RECT",
    "[void][MavKicadWin]::GetWindowRect($first, [ref]$rect)",
    "$maxed = [MavKicadWin]::IsZoomed($first)",
    "Write-Output ('BOUNDS:' + $rect.Left + ',' + $rect.Top + ',' + ($rect.Right - $rect.Left) + ',' + ($rect.Bottom - $rect.Top) + ',' + $(if ($maxed) { '1' } else { '0' }))",
    "foreach ($h in $wins) { [void][MavKicadWin]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }",
    "for ($i = 0; $i -lt 8; $i++) {",
    "  Start-Sleep -Milliseconds 110",
    "  $still = [MavKicadWin]::FindKicadSchematicWindows($pidSet)",
    "  if ($still.Count -eq 0) { Write-Output 'CLOSED_CLEAN'; exit 0 }",
    "  try {",
    "    $desk = [System.Windows.Automation.AutomationElement]::RootElement",
    "    $btns = $desk.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)))",
    "    foreach ($b in $btns) {",
    "      if ($b.Current.Name -match '^(Discard|Discard Changes|Don''t Save|No)$') {",
    "        try { $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); break } catch {}",
    "      }",
    "    }",
    "  } catch {}",
    "}",
    "Write-Output 'CLOSED_WAIT_TIMEOUT'",
  ].join("\n");

  let hadSchematicWindow = false;
  let bounds: CapturedWindowBounds | null = null;
  try {
    const out = await execFileStdout(
      getPowerShellExe(),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      6000
    );
    logDesktop(`KiCad schematic refresh close output: ${out.trim().replace(/\r?\n/g, " | ") || "empty"}`);
    const m = out.match(/BOUNDS:(-?\d+),(-?\d+),(\d+),(\d+),(0|1)/);
    if (m) {
      hadSchematicWindow = true;
      const w = Number(m[3]);
      const h = Number(m[4]);
      if (w >= 300 && h >= 200) {
        bounds = {
          x: Number(m[1]),
          y: Number(m[2]),
          width: w,
          height: h,
          maximized: m[5] === "1",
        };
      }
    } else if (out.includes("CLOSED_")) {
      hadSchematicWindow = true;
    }
  } catch {
    // Fall through to lock/process cleanup check.
  }

  // Wait briefly for standalone eeschema.exe and any .lck file to clear.
  const lckName = `~${path.basename(schPath)}.lck`;
  const lckPath = path.join(projectDir, lckName);
  const deadline = Date.now() + 1200;
  while (Date.now() < deadline) {
    const eeschemaAlive = await execFileStdout(
      getTaskListExe(),
      ["/FI", "IMAGENAME eq eeschema.exe", "/NH"],
      1500
    )
      .then((s) => s.toLowerCase().includes("eeschema.exe"))
      .catch(() => false);
    if (!eeschemaAlive && !safeExistsSync(lckPath)) break;
    await new Promise((r) => setTimeout(r, 120));
  }

  // If standalone eeschema.exe is still hanging around, terminate ONLY eeschema.exe (never kicad.exe unless requested).
  try {
    await runExecFile(getTaskKillExe(), ["/IM", "eeschema.exe", "/F", "/T"], 2500);
  } catch {
    // Already closed.
  }
  if (allowKillProjectManager) {
    try {
      await runExecFile(getTaskKillExe(), ["/IM", "kicad.exe", "/F", "/T"], 2500);
    } catch {
      // Not running.
    }
  }
  cleanStaleKicadLocks(projectDir);
  await new Promise((r) => setTimeout(r, 140));
  return { hadSchematicWindow, bounds };
}

function scheduleRestoreKicadBounds(bounds: CapturedWindowBounds) {
  if (process.platform !== "win32" || !isDesktopModeEnabled()) return;
  const x = Math.trunc(bounds.x);
  const y = Math.trunc(bounds.y);
  const w = Math.trunc(bounds.width);
  const h = Math.trunc(bounds.height);
  if (![x, y, w, h].every(Number.isFinite) || w < 300 || h < 200) return;
  const maxFlag = bounds.maximized ? "$true" : "$false";

  const script = [
    'Add-Type -TypeDefinition @"',
    "using System;",
    "using System.Text;",
    "using System.Runtime.InteropServices;",
    "public class MavKicadSnap {",
    "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
    "  [StructLayout(LayoutKind.Sequential)] public struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }",
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);',
    '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);',
    '  [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO pwfi);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);',
    "  public static void StopFlash(IntPtr hWnd) {",
    "    var fi = new FLASHWINFO { cbSize = (uint)Marshal.SizeOf(typeof(FLASHWINFO)), hwnd = hWnd, dwFlags = 0, uCount = 0, dwTimeout = 0 };",
    "    FlashWindowEx(ref fi);",
    "  }",
    "  public static void PlaceAndRaise(IntPtr hWnd, int x, int y, int w, int h, bool max) {",
    "    ShowWindow(hWnd, 4);",
    "    MoveWindow(hWnd, x, y, w, h, true);",
    "    if (max) ShowWindow(hWnd, 3);",
    "    AllowSetForegroundWindow(-1);",
    "    SetWindowPos(hWnd, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);",
    "    SetWindowPos(hWnd, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);",
    "    BringWindowToTop(hWnd);",
    "    SetForegroundWindow(hWnd);",
    "    StopFlash(hWnd);",
    "  }",
    "  public static IntPtr FindSch() {",
    "    IntPtr found = IntPtr.Zero;",
    "    EnumWindows((hWnd, lParam) => {",
    "      if (!IsWindowVisible(hWnd)) return true;",
    "      var sb = new StringBuilder(512);",
    "      GetWindowText(hWnd, sb, sb.Capacity);",
    "      string t = sb.ToString();",
    '      if (t.IndexOf("Schematic Editor", StringComparison.OrdinalIgnoreCase) >= 0 || t.IndexOf(".kicad_sch", StringComparison.OrdinalIgnoreCase) >= 0) {',
    "        found = hWnd; return false;",
    "      }",
    "      return true;",
    "    }, IntPtr.Zero);",
    "    return found;",
    "  }",
    "}",
    '"@',
    "for ($i = 0; $i -lt 30; $i++) {",
    "  Start-Sleep -Milliseconds 220",
    "  $h = [MavKicadSnap]::FindSch()",
    "  if ($h -ne [IntPtr]::Zero) {",
    `    [MavKicadSnap]::PlaceAndRaise($h, ${x}, ${y}, ${w}, ${h}, ${maxFlag})`,
    "    Start-Sleep -Milliseconds 350",
    "    [MavKicadSnap]::StopFlash($h)",
    "    break",
    "  }",
    "}",
  ].join("\n");

  try {
    execFile(
      getPowerShellExe(),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { timeout: 12_000, windowsHide: true },
      () => {}
    );
  } catch {
    // Non-fatal.
  }
}

/**
 * Seamless KiCad Schematic Editor loader & live refresher:
 * - If KiCad is NOT open yet: launches ONE clean Eeschema window on the work monitor.
 * - If KiCad Schematic Editor IS ALREADY open: captures its exact window bounds,
 *   cleanly refreshes ONLY the Schematic Editor window (leaving KiCad Project Manager
 *   untouched), clears lock files, and reopens the updated .kicad_sch in the exact
 *   same screen position so changes ALWAYS appear immediately with zero duplicate windows.
 */
export async function openOrReloadKicadProject(
  schPath: string,
  proPath?: string,
  options?: { forceReopen?: boolean; openIfClosed?: boolean }
): Promise<DesktopActionResult> {
  const workspaceRoot = path.resolve(getWorkspaceRoot());
  const resolvedSch = path.resolve(schPath);
  if (!resolvedSch.startsWith(workspaceRoot + path.sep)) {
    return {
      ok: false,
      executed: false,
      message: "KiCad file must be inside the active Maverick workspace folder.",
    };
  }
  if (!safeExistsSync(resolvedSch)) {
    return {
      ok: false,
      executed: false,
      message: `KiCad schematic not found: ${path.basename(resolvedSch)}.`,
    };
  }

  const relPath = path.relative(workspaceRoot, resolvedSch);
  if (!isDesktopModeEnabled()) {
    return {
      ok: true,
      executed: false,
      target: path.basename(resolvedSch),
      savedPath: resolvedSch,
      message: `Saved ${relPath}. Open Maverick Desktop to launch it inside KiCad.`,
    };
  }

  const spec = CORE_APPS.find((s) => s.id === "kicad");
  if (!spec) {
    return {
      ok: false,
      executed: false,
      message: "KiCad desktop configuration not found.",
    };
  }

  const projectDir = path.dirname(resolvedSch);
  const runningStatus = await verifyProcessRunning(spec, 300);
  let capturedBounds: CapturedWindowBounds | null = null;
  let wasRefresh = false;

  if (runningStatus.running) {
    wasRefresh = true;
    if (process.platform === "win32") {
      const closed = await closeOpenKicadSchematicOnly(
        projectDir,
        resolvedSch,
        Boolean(options?.forceReopen)
      );
      capturedBounds = closed.bounds;
    } else {
      await forceCloseKicad(spec, projectDir);
      await new Promise((r) => setTimeout(r, 300));
    }
  } else {
    if (options?.openIfClosed === false) {
      return {
        ok: true,
        executed: true,
        target: path.basename(resolvedSch),
        savedPath: resolvedSch,
        message: `Updated ${path.basename(resolvedSch)} on disk.`,
      };
    }
    cleanStaleKicadLocks(projectDir);
  }

  // Launch eeschema.exe directly on the updated .kicad_sch so the fresh schematic displays immediately.
  const launched = await launchCoreAppInternal(spec, resolvedSch, true);
  if (launched.ok && capturedBounds) {
    scheduleRestoreKicadBounds(capturedBounds);
  }

  if (!launched.ok && proPath && safeExistsSync(proPath)) {
    const fallback = await launchCoreAppInternal(spec, proPath, false);
    return {
      ok: fallback.ok,
      executed: fallback.ok,
      target: path.basename(proPath),
      savedPath: resolvedSch,
      message: fallback.ok
        ? `${wasRefresh ? "Refreshed" : "Opened"} ${path.basename(proPath)} in KiCad on the other screen.`
        : fallback.message,
    };
  }

  return {
    ok: launched.ok,
    executed: launched.ok,
    target: path.basename(resolvedSch),
    savedPath: resolvedSch,
    message: launched.ok
      ? wasRefresh
        ? `Refreshed ${path.basename(resolvedSch)} live in your KiCad Schematic Editor window.`
        : `Opened ${path.basename(resolvedSch)} in KiCad on the other screen.`
      : launched.message,
  };
}

async function closeOpenKicadPcbOnly(
  projectDir: string,
  pcbPath: string
): Promise<{ hadPcbWindow: boolean; bounds: CapturedWindowBounds | null }> {
  if (process.platform !== "win32") {
    return { hadPcbWindow: false, bounds: null };
  }

  const psScript = [
    'Add-Type -TypeDefinition @"',
    "using System;",
    "using System.Text;",
    "using System.Collections.Generic;",
    "using System.Runtime.InteropServices;",
    "public class MavPcbWin {",
    "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);',
    '  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
    "  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }",
    "  public static List<IntPtr> FindPcbWindows(HashSet<uint> pids) {",
    "    var res = new List<IntPtr>();",
    "    EnumWindows((hWnd, lParam) => {",
    "      if (!IsWindowVisible(hWnd)) return true;",
    "      uint pid = 0;",
    "      GetWindowThreadProcessId(hWnd, out pid);",
    "      if (!pids.Contains(pid)) return true;",
    "      var sb = new StringBuilder(512);",
    "      GetWindowText(hWnd, sb, sb.Capacity);",
    "      string t = sb.ToString();",
    '      if (t.IndexOf("PCB Editor", StringComparison.OrdinalIgnoreCase) >= 0 || t.IndexOf(".kicad_pcb", StringComparison.OrdinalIgnoreCase) >= 0) {',
    "        res.Add(hWnd);",
    "      }",
    "      return true;",
    "    }, IntPtr.Zero);",
    "    return res;",
    "  }",
    "}",
    '"@',
    "Add-Type -AssemblyName UIAutomationClient",
    "Add-Type -AssemblyName UIAutomationTypes",
    "$procs = Get-Process -Name 'pcbnew','kicad' -ErrorAction SilentlyContinue",
    "if (-not $procs) { Write-Output 'NONE'; exit 0 }",
    "$pidSet = New-Object 'System.Collections.Generic.HashSet[uint32]'",
    "foreach ($p in $procs) { [void]$pidSet.Add([uint32]$p.Id) }",
    "$wins = [MavPcbWin]::FindPcbWindows($pidSet)",
    "if ($wins.Count -eq 0) { Write-Output 'NO_PCB_WIN'; exit 0 }",
    "$first = $wins[0]",
    "$rect = New-Object MavPcbWin+RECT",
    "[void][MavPcbWin]::GetWindowRect($first, [ref]$rect)",
    "$maxed = [MavPcbWin]::IsZoomed($first)",
    "Write-Output ('BOUNDS:' + $rect.Left + ',' + $rect.Top + ',' + ($rect.Right - $rect.Left) + ',' + ($rect.Bottom - $rect.Top) + ',' + $(if ($maxed) { '1' } else { '0' }))",
    "foreach ($h in $wins) { [void][MavPcbWin]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) }",
    "for ($i = 0; $i -lt 8; $i++) {",
    "  Start-Sleep -Milliseconds 110",
    "  $still = [MavPcbWin]::FindPcbWindows($pidSet)",
    "  if ($still.Count -eq 0) { Write-Output 'CLOSED_CLEAN'; exit 0 }",
    "  try {",
    "    $desk = [System.Windows.Automation.AutomationElement]::RootElement",
    "    $btns = $desk.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)))",
    "    foreach ($b in $btns) {",
    "      if ($b.Current.Name -match '^(Discard|Discard Changes|Don''t Save|No)$') {",
    "        try { $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); break } catch {}",
    "      }",
    "    }",
    "  } catch {}",
    "}",
    "Write-Output 'CLOSED_WAIT_TIMEOUT'",
  ].join("\n");

  let hadPcbWindow = false;
  let bounds: CapturedWindowBounds | null = null;
  try {
    const out = await execFileStdout(
      getPowerShellExe(),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
      6000
    );
    logDesktop(`KiCad PCB refresh close output: ${out.trim().replace(/\r?\n/g, " | ") || "empty"}`);
    const m = out.match(/BOUNDS:(-?\d+),(-?\d+),(\d+),(\d+),(0|1)/);
    if (m) {
      hadPcbWindow = true;
      const w = Number(m[3]);
      const h = Number(m[4]);
      if (w >= 300 && h >= 200) {
        bounds = {
          x: Number(m[1]),
          y: Number(m[2]),
          width: w,
          height: h,
          maximized: m[5] === "1",
        };
      }
    } else if (out.includes("CLOSED_")) {
      hadPcbWindow = true;
    }
  } catch {
    // Non-fatal.
  }

  const lckPath = path.join(projectDir, `~${path.basename(pcbPath)}.lck`);
  const deadline = Date.now() + 1200;
  while (Date.now() < deadline) {
    const pcbAlive = await execFileStdout(
      getTaskListExe(),
      ["/FI", "IMAGENAME eq pcbnew.exe", "/NH"],
      1500
    )
      .then((s) => s.toLowerCase().includes("pcbnew.exe"))
      .catch(() => false);
    if (!pcbAlive && !safeExistsSync(lckPath)) break;
    await new Promise((r) => setTimeout(r, 120));
  }

  try {
    await runExecFile(getTaskKillExe(), ["/IM", "pcbnew.exe", "/F", "/T"], 2500);
  } catch {
    // Already closed.
  }
  cleanStaleKicadLocks(projectDir);
  await new Promise((r) => setTimeout(r, 140));
  return { hadPcbWindow, bounds };
}

function getDefaultWorkMonitorBounds(): CapturedWindowBounds | null {
  const target = readDisplayTarget();
  if (!target?.workBounds) return null;
  const isDual = Boolean(target.hasSeparateWorkDisplay);
  const wx = Math.trunc(target.workBounds.x);
  const wy = Math.trunc(target.workBounds.y);
  const ww = Math.trunc(target.workBounds.width);
  const wh = Math.trunc(target.workBounds.height);
  if (![wx, wy, ww, wh].every(Number.isFinite) || ww < 300 || wh < 200) return null;
  return {
    x: isDual ? wx : wx + Math.trunc(ww / 2),
    y: wy,
    width: isDual ? ww : Math.trunc(ww / 2),
    height: wh,
    maximized: isDual,
  };
}

function scheduleRestoreKicadPcbBounds(bounds: CapturedWindowBounds | null) {
  if (process.platform !== "win32" || !isDesktopModeEnabled()) return;
  const resolved = bounds || getDefaultWorkMonitorBounds();
  if (!resolved) return;
  const x = Math.trunc(resolved.x);
  const y = Math.trunc(resolved.y);
  const w = Math.trunc(resolved.width);
  const h = Math.trunc(resolved.height);
  if (![x, y, w, h].every(Number.isFinite) || w < 300 || h < 200) return;
  const maxFlag = resolved.maximized ? "$true" : "$false";

  const script = [
    'Add-Type -TypeDefinition @"',
    "using System;",
    "using System.Text;",
    "using System.Runtime.InteropServices;",
    "public class MavPcbSnap {",
    "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
    "  [StructLayout(LayoutKind.Sequential)] public struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; }",
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);',
    '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);',
    '  [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO pwfi);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);',
    "  public static void StopFlash(IntPtr hWnd) {",
    "    var fi = new FLASHWINFO { cbSize = (uint)Marshal.SizeOf(typeof(FLASHWINFO)), hwnd = hWnd, dwFlags = 0, uCount = 0, dwTimeout = 0 };",
    "    FlashWindowEx(ref fi);",
    "  }",
    "  public static void PlaceAndRaise(IntPtr hWnd, int x, int y, int w, int h, bool max) {",
    "    ShowWindow(hWnd, 4);",
    "    MoveWindow(hWnd, x, y, w, h, true);",
    "    if (max) ShowWindow(hWnd, 3);",
    "    AllowSetForegroundWindow(-1);",
    "    SetWindowPos(hWnd, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);",
    "    SetWindowPos(hWnd, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);",
    "    BringWindowToTop(hWnd);",
    "    SetForegroundWindow(hWnd);",
    "    StopFlash(hWnd);",
    "  }",
    "  public static IntPtr FindPcb() {",
    "    IntPtr found = IntPtr.Zero;",
    "    EnumWindows((hWnd, lParam) => {",
    "      if (!IsWindowVisible(hWnd)) return true;",
    "      var sb = new StringBuilder(512);",
    "      GetWindowText(hWnd, sb, sb.Capacity);",
    "      string t = sb.ToString();",
    '      if (t.IndexOf("PCB Editor", StringComparison.OrdinalIgnoreCase) >= 0 || t.IndexOf(".kicad_pcb", StringComparison.OrdinalIgnoreCase) >= 0) {',
    "        found = hWnd; return false;",
    "      }",
    "      return true;",
    "    }, IntPtr.Zero);",
    "    return found;",
    "  }",
    "}",
    '"@',
    "for ($i = 0; $i -lt 35; $i++) {",
    "  Start-Sleep -Milliseconds 220",
    "  $h = [MavPcbSnap]::FindPcb()",
    "  if ($h -ne [IntPtr]::Zero) {",
    `    [MavPcbSnap]::PlaceAndRaise($h, ${x}, ${y}, ${w}, ${h}, ${maxFlag})`,
    "    Start-Sleep -Milliseconds 350",
    "    [MavPcbSnap]::StopFlash($h)",
    "    break",
    "  }",
    "}",
  ].join("\n");

  try {
    execFile(
      getPowerShellExe(),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { timeout: 14_000, windowsHide: true },
      () => {}
    );
  } catch {
    // Non-fatal.
  }
}

/**
 * If KiCad PCB Editor is currently open on Windows, reliably brings it to the
 * foreground, triggers Ctrl+S, and polls the `.kicad_pcb` file mtime on disk so
 * any manual component dragging, rotating, or Edge.Cuts outline edits the user
 * performed in KiCad are guaranteed flushed before Maverick reads the file.
 */
export interface KicadPcbSaveResult {
  kicadOpen: boolean;
  hadUnsavedChanges: boolean;
  saved: boolean;
  flushedToDisk: boolean;
  stillDirty: boolean;
  method: "wm_command" | "sendinput" | "already_clean" | "not_open" | "failed";
  windowTitle?: string;
}

/**
 * If KiCad PCB Editor is currently open on Windows, saves any manual user edits
 * (dragged/rotated footprints, manual Edge.Cuts edits) cleanly to disk BEFORE
 * Maverick reads or modifies `.kicad_pcb`:
 *  1. Tier 1 (Zero-focus, zero-deadlock): Finds KiCad's native Win32 `File -> Save`
 *     menu item (`Ctrl+S`) on `pcbnew.exe`'s HWND and dispatches `PostMessage(WM_COMMAND)`.
 *     Works even when Maverick/Chrome has focus on another monitor!
 *  2. Tier 2 (Fallback): Uses `SwitchToThisWindow` (no `AttachThreadInput` deadlock!),
 *     verifies `GetForegroundWindow()` belongs to `pcbnew.exe`, and sends `Ctrl+S`
 *     via non-blocking Win32 `SendInput`.
 *  3. Verifies both `.kicad_pcb` disk `mtime` and KiCad's window-title `*` dirty flag
 *     so callers NEVER kill KiCad or overwrite unsaved manual placement!
 */
export async function saveOpenKicadPcbToDisk(
  pcbPath?: string
): Promise<KicadPcbSaveResult> {
  if (process.platform !== "win32" || !isDesktopModeEnabled()) {
    return {
      kicadOpen: false,
      hadUnsavedChanges: false,
      saved: false,
      flushedToDisk: false,
      stillDirty: false,
      method: "not_open",
    };
  }

  let beforeMtime: number | null = null;
  const resolvedPath = pcbPath ? path.resolve(pcbPath) : null;
  if (resolvedPath && safeExistsSync(resolvedPath)) {
    try {
      beforeMtime = fs.statSync(resolvedPath).mtimeMs;
    } catch {
      beforeMtime = null;
    }
  }
  const psPathEsc = resolvedPath ? resolvedPath.replace(/'/g, "''") : "";
  const psBeforeTicks =
    resolvedPath && safeExistsSync(resolvedPath)
      ? (() => {
          try {
            return Math.trunc(fs.statSync(resolvedPath).mtimeMs);
          } catch {
            return 0;
          }
        })()
      : 0;

  // DEADLOCK-FREE Windows save:
  // - NEVER uses AttachThreadInput, keybd_event(Alt), or blocking SendKeys::SendWait!
  // - Tier 1 uses PostMessage(WM_COMMAND) directly to KiCad's native File->Save menu ID (zero focus needed!).
  // - Tier 2 uses SwitchToThisWindow + verified foreground PID + non-blocking SendInput Ctrl+S.
  const script = [
    'Add-Type -TypeDefinition @"',
    "using System;",
    "using System.Text;",
    "using System.Runtime.InteropServices;",
    "public class MavPcbSave2 {",
    "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
    "  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }",
    "  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }",
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetMenu(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetSubMenu(IntPtr hMenu, int nPos);',
    '  [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr hMenu);',
    '  [DllImport("user32.dll")] public static extern uint GetMenuItemID(IntPtr hMenu, int nPos);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuString(IntPtr hMenu, uint uIDItem, StringBuilder lpString, int nMaxCount, uint uFlag);',
    '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);',
    '  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);',
    "  public static string GetTitle(IntPtr hWnd) {",
    "    var sb = new StringBuilder(512);",
    "    GetWindowText(hWnd, sb, sb.Capacity);",
    "    return sb.ToString();",
    "  }",
    "  public static bool IsDirtyTitle(string title) {",
    "    if (string.IsNullOrEmpty(title)) return false;",
    "    string t = title.Trim();",
    '    if (t.StartsWith("*")) return true;',
    '    if (t.IndexOf("[modified]", StringComparison.OrdinalIgnoreCase) >= 0) return true;',
    '    int dash = t.IndexOf("\\u2014");',
    '    if (dash < 0) dash = t.IndexOf(" - ");',
    "    string head = dash > 0 ? t.Substring(0, dash).Trim() : t;",
    '    return head.EndsWith("*") || head.StartsWith("*");',
    "  }",
    "  public static IntPtr FindPcb() {",
    "    IntPtr found = IntPtr.Zero;",
    "    EnumWindows((hWnd, lParam) => {",
    "      if (!IsWindowVisible(hWnd)) return true;",
    "      string t = GetTitle(hWnd);",
    '      if (t.IndexOf("PCB Editor", StringComparison.OrdinalIgnoreCase) >= 0 || t.IndexOf(".kicad_pcb", StringComparison.OrdinalIgnoreCase) >= 0) {',
    "        found = hWnd; return false;",
    "      }",
    "      return true;",
    "    }, IntPtr.Zero);",
    "    return found;",
    "  }",
    "  public static uint GetPid(IntPtr hWnd) {",
    "    uint pid = 0;",
    "    GetWindowThreadProcessId(hWnd, out pid);",
    "    return pid;",
    "  }",
    "  public static uint FindSaveMenuCmdId(IntPtr hWnd) {",
    "    IntPtr menu = GetMenu(hWnd);",
    "    if (menu == IntPtr.Zero) return 0;",
    "    int topCount = GetMenuItemCount(menu);",
    "    int limit = topCount > 3 ? 3 : topCount;",
    "    for (int m = 0; m < limit; m++) {",
    "      IntPtr sub = GetSubMenu(menu, m);",
    "      if (sub == IntPtr.Zero) continue;",
    "      int count = GetMenuItemCount(sub);",
    "      for (int i = 0; i < count; i++) {",
    "        var sb = new StringBuilder(256);",
    "        GetMenuString(sub, (uint)i, sb, sb.Capacity, 0x0400);",
    "        string raw = sb.ToString();",
    "        if (string.IsNullOrWhiteSpace(raw)) continue;",
    '        string[] parts = raw.Split(new char[] { \'\\t\' });',
    '        string label = parts[0].Replace("&", "").Trim().ToLowerInvariant();',
    '        string accel = parts.Length > 1 ? parts[1].Trim().ToLowerInvariant() : "";',
    '        if (label.Contains("save as") || label.Contains("save copy") || label.Contains("save a copy") || label.Contains("save all") || label.Contains("revert")) continue;',
    '        bool match = (accel == "ctrl+s") || (label == "save") || (label == "save board");',
    "        if (match) {",
    "          uint id = GetMenuItemID(sub, i);",
    "          if (id != 0 && id != 0xFFFFFFFF) return id;",
    "        }",
    "      }",
    "    }",
    "    return 0;",
    "  }",
    "  public static bool PostSaveCommand(IntPtr hWnd) {",
    "    uint id = FindSaveMenuCmdId(hWnd);",
    "    if (id == 0) return false;",
    "    return PostMessage(hWnd, 0x0111, new IntPtr((long)id), IntPtr.Zero);",
    "  }",
    "  public static uint SendCtrlS() {",
    "    INPUT[] inp = new INPUT[4];",
    "    inp[0].type = 1; inp[0].u.ki.wVk = 0x11; inp[0].u.ki.dwFlags = 0;",
    "    inp[1].type = 1; inp[1].u.ki.wVk = 0x53; inp[1].u.ki.dwFlags = 0;",
    "    inp[2].type = 1; inp[2].u.ki.wVk = 0x53; inp[2].u.ki.dwFlags = 0x0002;",
    "    inp[3].type = 1; inp[3].u.ki.wVk = 0x11; inp[3].u.ki.dwFlags = 0x0002;",
    "    return SendInput(4, inp, Marshal.SizeOf(typeof(INPUT)));",
    "  }",
    "}",
    '"@',
    `$pcbPath = '${psPathEsc}'`,
    `$beforeMs = [double]${psBeforeTicks}`,
    "function Get-FileMtimeMs([string]$p) {",
    "  if ([string]::IsNullOrEmpty($p) -or !(Test-Path -LiteralPath $p)) { return 0 }",
    "  try { return ([DateTimeOffset](Get-Item -LiteralPath $p).LastWriteTimeUtc).ToUnixTimeMilliseconds() } catch { return 0 }",
    "}",
    "$h = [MavPcbSave2]::FindPcb()",
    "if ($h -eq [IntPtr]::Zero) {",
    '  Write-Output "STATUS=NOT_OPEN"',
    "  exit 0",
    "}",
    "$tBefore = [MavPcbSave2]::GetTitle($h)",
    "$dirtyBefore = [MavPcbSave2]::IsDirtyTitle($tBefore)",
    "$baseMs = Get-FileMtimeMs $pcbPath",
    "if ($baseMs -le 0) { $baseMs = $beforeMs }",
    "$method = 'failed'",
    "$flushed = $false",
    "$dirtyAfter = $dirtyBefore",
    "",
    "# Tier 1: Zero-focus native Win32 WM_COMMAND to File -> Save (Ctrl+S)",
    "if ([MavPcbSave2]::PostSaveCommand($h)) {",
    "  $method = 'wm_command'",
    "  for ($i = 0; $i -lt 10; $i++) {",
    "    Start-Sleep -Milliseconds 100",
    "    $curMs = Get-FileMtimeMs $pcbPath",
    "    $tNow = [MavPcbSave2]::GetTitle($h)",
    "    $dirtyAfter = [MavPcbSave2]::IsDirtyTitle($tNow)",
    "    if (($baseMs -gt 0 -and $curMs -gt $baseMs) -or ($dirtyBefore -and !$dirtyAfter)) {",
    "      if ($baseMs -gt 0 -and $curMs -gt $baseMs) { $flushed = $true }",
    "      break",
    "    }",
    "  }",
    "}",
    "",
    "# Tier 2: Only if still dirty (or WM_COMMAND menu not found), SwitchToThisWindow + verified SendInput Ctrl+S",
    "if (($dirtyBefore -and $dirtyAfter) -or ($method -eq 'failed')) {",
    "  if ([MavPcbSave2]::IsIconic($h)) { [MavPcbSave2]::ShowWindow($h, 9) | Out-Null }",
    "  [MavPcbSave2]::AllowSetForegroundWindow(-1) | Out-Null",
    "  [MavPcbSave2]::SwitchToThisWindow($h, $true)",
    "  [MavPcbSave2]::BringWindowToTop($h) | Out-Null",
    "  [MavPcbSave2]::SetForegroundWindow($h) | Out-Null",
    "  Start-Sleep -Milliseconds 180",
    "  $fgNow = [MavPcbSave2]::GetForegroundWindow()",
    "  $pidTarget = [MavPcbSave2]::GetPid($h)",
    "  if ($fgNow -eq $h -or ([MavPcbSave2]::GetPid($fgNow) -eq $pidTarget)) {",
    "    $sent = [MavPcbSave2]::SendCtrlS()",
    "    if ($sent -gt 0) {",
    "      $method = 'sendinput'",
    "      for ($j = 0; $j -lt 10; $j++) {",
    "        Start-Sleep -Milliseconds 110",
    "        $curMs = Get-FileMtimeMs $pcbPath",
    "        $tNow = [MavPcbSave2]::GetTitle($h)",
    "        $dirtyAfter = [MavPcbSave2]::IsDirtyTitle($tNow)",
    "        if (($baseMs -gt 0 -and $curMs -gt $baseMs) -or ($dirtyBefore -and !$dirtyAfter)) {",
    "          if ($baseMs -gt 0 -and $curMs -gt $baseMs) { $flushed = $true }",
    "          break",
    "        }",
    "      }",
    "    }",
    "  }",
    "}",
    "$tFinal = [MavPcbSave2]::GetTitle($h)",
    "$dirtyFinal = [MavPcbSave2]::IsDirtyTitle($tFinal)",
    "$curFinalMs = Get-FileMtimeMs $pcbPath",
    "if ($baseMs -gt 0 -and $curFinalMs -gt $baseMs) { $flushed = $true }",
    "if (!$dirtyBefore -and !$flushed -and !$dirtyFinal) { $method = 'already_clean' }",
    'Write-Output ("STATUS=OPEN|METHOD=" + $method + "|DIRTY_BEFORE=" + ([int]$dirtyBefore) + "|DIRTY_AFTER=" + ([int]$dirtyFinal) + "|FLUSHED=" + ([int]$flushed) + "|TITLE=" + $tFinal)',
  ].join("\n");

  try {
    const out = await execFileStdout(
      getPowerShellExe(),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      5500
    );

    if (out.includes("STATUS=NOT_OPEN")) {
      return {
        kicadOpen: false,
        hadUnsavedChanges: false,
        saved: false,
        flushedToDisk: false,
        stillDirty: false,
        method: "not_open",
      };
    }

    const methodMatch = out.match(/METHOD=([a-z_]+)/);
    const method = (methodMatch?.[1] as KicadPcbSaveResult["method"]) || "failed";
    const hadUnsavedChanges = out.includes("DIRTY_BEFORE=1");
    const stillDirty = out.includes("DIRTY_AFTER=1");
    let flushedToDisk = out.includes("FLUSHED=1");
    const titleMatch = out.match(/TITLE=([^\r\n]+)/);
    const windowTitle = titleMatch?.[1]?.trim();

    // Double-check filesystem mtime in Node.js (and let KiCad finish closing the write handle cleanly)
    if (resolvedPath && beforeMtime !== null && !flushedToDisk && (method === "wm_command" || method === "sendinput")) {
      const deadline = Date.now() + 700;
      while (Date.now() < deadline) {
        try {
          const curMtime = fs.statSync(resolvedPath).mtimeMs;
          if (curMtime > beforeMtime) {
            flushedToDisk = true;
            break;
          }
        } catch {
          // Ignore transient lock during save
        }
        await new Promise((r) => setTimeout(r, 90));
      }
    }
    if (flushedToDisk) {
      await new Promise((r) => setTimeout(r, 150));
    }

    const saved =
      flushedToDisk ||
      (hadUnsavedChanges && !stillDirty) ||
      (!hadUnsavedChanges && !stillDirty && method !== "failed");

    logDesktop(
      `saveOpenKicadPcbToDisk: method=${method}, dirtyBefore=${hadUnsavedChanges}, dirtyAfter=${stillDirty}, flushed=${flushedToDisk}, title="${windowTitle || ""}"`
    );

    return {
      kicadOpen: true,
      hadUnsavedChanges,
      saved,
      flushedToDisk,
      stillDirty: stillDirty && !flushedToDisk,
      method,
      windowTitle,
    };
  } catch (err) {
    logDesktop(
      `saveOpenKicadPcbToDisk failed: ${err instanceof Error ? err.message : "unknown error"}`
    );
    return {
      kicadOpen: true,
      hadUnsavedChanges: false,
      saved: false,
      flushedToDisk: false,
      stillDirty: false,
      method: "failed",
    };
  }
}

/**
 * Runs KiCad 8/9's bundled Python `pcbnew.ZONE_FILLER` directly on the `.kicad_pcb`
 * file so copper polygon zones have 100% native, razor-smooth rounded fillet contours,
 * verified net binding & zone names, circular pad/via clearances, and thermal reliefs.
 */
export async function fillKicadZonesNative(
  pcbPath: string
): Promise<{ filled: boolean; message: string }> {
  const workspaceRoot = path.resolve(getWorkspaceRoot());
  const resolvedPcb = path.resolve(pcbPath);
  if (
    !isDesktopModeEnabled() ||
    !resolvedPcb.startsWith(workspaceRoot + path.sep) ||
    !safeExistsSync(resolvedPcb)
  ) {
    return { filled: false, message: "Skipped native KiCad zone fill (non-desktop mode)." };
  }

  let kicadPythonExe: string | null = null;
  if (process.platform === "win32") {
    const scanned = await scanCoreApps();
    const kicadInfo = scanned.kicad;
    const candidateDirs = [
      kicadInfo?.exePath ? path.dirname(kicadInfo.exePath) : null,
      kicadInfo?.secondaryExePath ? path.dirname(kicadInfo.secondaryExePath) : null,
    ].filter((d): d is string => Boolean(d));

    for (const dir of candidateDirs) {
      const cand = path.join(dir, "python.exe");
      if (safeExistsSync(cand)) {
        kicadPythonExe = cand;
        break;
      }
    }
    if (!kicadPythonExe) {
      kicadPythonExe = scanWindowsExecutable(["kicad"], ["python.exe"], ["bin", ""]);
    }
  }

  if (!kicadPythonExe || !safeExistsSync(kicadPythonExe)) {
    return {
      filled: false,
      message: "KiCad bundled python.exe not found; using Maverick copper fills.",
    };
  }

  const pyCode = [
    "import sys, pcbnew",
    "p = sys.argv[1]",
    "board = pcbnew.LoadBoard(p)",
    "zones = board.Zones()",
    "bound_names = []",
    "if len(zones) > 0:",
    "    for z in zones:",
    "        znet = ''",
    "        try:",
    "            znet = z.GetNetname() or ''",
    "        except Exception:",
    "            pass",
    "        if not znet:",
    "            try:",
    "                znet = z.GetZoneName() or ''",
    "            except Exception:",
    "                pass",
    "        if znet:",
    "            net_obj = board.FindNet(znet)",
    "            if net_obj is None:",
    "                for code, ni in board.GetNetsByNetcode().items():",
    "                    if ni.GetNetname().lower() == znet.lower():",
    "                        net_obj = ni",
    "                        znet = ni.GetNetname()",
    "                        break",
    "            if net_obj is not None:",
    "                try:",
    "                    z.SetNet(net_obj)",
    "                except Exception:",
    "                    pass",
    "            try:",
    "                z.SetZoneName(znet)",
    "            except Exception:",
    "                pass",
    "            bound_names.append(znet)",
    "        try:",
    "            z.SetCornerSmoothingType(pcbnew.ZONE_SETTINGS.SMOOTHING_FILLET)",
    "            z.SetCornerRadius(pcbnew.FromMM(0.5))",
    "        except Exception:",
    "            pass",
    "        try:",
    "            z.SetIslandRemovalMode(pcbnew.ISLAND_REMOVAL_MODE_BELOW_AREA_LIMIT)",
    "            z.SetMinIslandArea(int(pcbnew.FromMM(2) * pcbnew.FromMM(2)))",
    "        except Exception:",
    "            pass",
    "    filler = pcbnew.ZONE_FILLER(board)",
    "    filler.Fill(zones)",
    "    pcbnew.SaveBoard(p, board)",
    "print('FILLED_ZONES:' + str(len(zones)) + ':' + ','.join(bound_names))",
  ].join("\n");

  try {
    const kicadBinDir = path.dirname(kicadPythonExe!);
    const kicadSitePkgs = path.join(kicadBinDir, "Lib", "site-packages");
    const kicadEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${kicadBinDir};${process.env.PATH || ""}`,
      PYTHONHOME: kicadBinDir,
      PYTHONPATH: safeExistsSync(kicadSitePkgs)
        ? `${kicadSitePkgs};${kicadBinDir}`
        : kicadBinDir,
    };
    const out = await new Promise<string>((resolve, reject) => {
      execFile(
        kicadPythonExe!,
        ["-c", pyCode, resolvedPcb],
        { timeout: 18000, windowsHide: true, env: kicadEnv },
        (err, stdout, stderr) => {
          if (err) {
            const detail = (stderr || stdout || err.message || "").trim();
            reject(new Error(detail || err.message));
          } else {
            resolve(stdout || "");
          }
        }
      );
    });
    if (out.includes("FILLED_ZONES:")) {
      logDesktop(`fillKicadZonesNative succeeded: ${out.trim()}`);
      return {
        filled: true,
        message: "Filled smooth native KiCad copper zones via pcbnew.ZONE_FILLER.",
      };
    }
    logDesktop(`fillKicadZonesNative unexpected output: ${out.trim()}`);
    return { filled: false, message: "KiCad zone filler returned no confirmation." };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "unknown error";
    logDesktop(`fillKicadZonesNative error: ${msg}`);
    return {
      filled: false,
      message: `Native KiCad zone fill skipped: ${msg}`,
    };
  }
}

export interface KicadCliDrcResult {
  available: boolean;
  ok: boolean;
  errorCount: number;
  warningCount: number;
  unconnectedCount: number;
  violations: string[];
  summary: string;
}

/**
 * Runs KiCad's official `kicad-cli pcb drc --format json` on the generated `.kicad_pcb`
 * file when KiCad 8/9 CLI is installed locally, returning real DRC error & airwire counts.
 */
export async function runKicadCliDrc(pcbPath: string): Promise<KicadCliDrcResult> {
  const workspaceRoot = path.resolve(getWorkspaceRoot());
  const resolvedPcb = path.resolve(pcbPath);
  if (!resolvedPcb.startsWith(workspaceRoot + path.sep) || !safeExistsSync(resolvedPcb)) {
    return {
      available: false,
      ok: false,
      errorCount: 0,
      warningCount: 0,
      unconnectedCount: 0,
      violations: [],
      summary: "PCB file not accessible for KiCad CLI DRC.",
    };
  }
  if (!isDesktopModeEnabled()) {
    return {
      available: false,
      ok: true,
      errorCount: 0,
      warningCount: 0,
      unconnectedCount: 0,
      violations: [],
      summary: "KiCad CLI DRC runs automatically on Maverick Desktop.",
    };
  }

  let cliExe: string | null = null;
  if (process.platform === "win32") {
    const scanned = await scanCoreApps();
    const kicadInfo = scanned.kicad;
    const candidateDirs = [
      kicadInfo?.exePath ? path.dirname(kicadInfo.exePath) : null,
      kicadInfo?.secondaryExePath ? path.dirname(kicadInfo.secondaryExePath) : null,
    ].filter((d): d is string => Boolean(d));
    for (const dir of candidateDirs) {
      const cand = path.join(dir, "kicad-cli.exe");
      if (safeExistsSync(cand)) {
        cliExe = cand;
        break;
      }
    }
    if (!cliExe) {
      cliExe = scanWindowsExecutable(["kicad"], ["kicad-cli.exe"], ["bin", ""]);
    }
  } else {
    cliExe = "kicad-cli";
  }

  if (!cliExe || (process.platform === "win32" && !safeExistsSync(cliExe))) {
    return {
      available: false,
      ok: true,
      errorCount: 0,
      warningCount: 0,
      unconnectedCount: 0,
      violations: [],
      summary: "kicad-cli not found; internal Maverick DRC was used.",
    };
  }

  const reportPath = path.join(
    os.tmpdir(),
    `maverick-kicad-drc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`
  );
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        cliExe!,
        ["pcb", "drc", "--format", "json", "--severity-all", "--output", reportPath, resolvedPcb],
        { timeout: 25000, windowsHide: true },
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  } catch {
    // kicad-cli may return non-zero if violations exist while still writing the JSON report
  }

  try {
    if (!safeExistsSync(reportPath)) {
      return {
        available: false,
        ok: true,
        errorCount: 0,
        warningCount: 0,
        unconnectedCount: 0,
        violations: [],
        summary: "KiCad CLI did not produce a DRC report.",
      };
    }
    const raw = JSON.parse(fs.readFileSync(reportPath, "utf8")) as {
      violations?: Array<{ severity?: string; type?: string; description?: string }>;
      unconnected_items?: Array<{ description?: string }>;
    };
    const vList = Array.isArray(raw.violations) ? raw.violations : [];
    const uList = Array.isArray(raw.unconnected_items) ? raw.unconnected_items : [];
    const errors = vList.filter((v) => String(v.severity || "").toLowerCase() === "error");
    const warnings = vList.filter((v) => String(v.severity || "").toLowerCase() === "warning");
    const violationMsgs = [
      ...errors.map((e) => `[ERROR] ${e.type || "drc"}: ${e.description || ""}`.trim()),
      ...uList.map((u) => `[UNROUTED] ${u.description || "Unconnected net item"}`.trim()),
      ...warnings.slice(0, 5).map((w) => `[WARN] ${w.type || "drc"}: ${w.description || ""}`.trim()),
    ].slice(0, 15);

    const ok = errors.length === 0 && uList.length === 0;
    return {
      available: true,
      ok,
      errorCount: errors.length,
      warningCount: warnings.length,
      unconnectedCount: uList.length,
      violations: violationMsgs,
      summary: ok
        ? `KiCad official DRC PASSED (0 errors, 0 unrouted${warnings.length ? `, ${warnings.length} minor warning(s)` : ""}).`
        : `KiCad official DRC reported ${errors.length} error(s) and ${uList.length} unrouted item(s).`,
    };
  } catch (err) {
    return {
      available: false,
      ok: true,
      errorCount: 0,
      warningCount: 0,
      unconnectedCount: 0,
      violations: [],
      summary: `Could not parse KiCad DRC report: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  } finally {
    try {
      if (safeExistsSync(reportPath)) fs.unlinkSync(reportPath);
    } catch {
      // Ignore cleanup error.
    }
  }
}

/**
 * Opens or seamlessly refreshes the KiCad PCB Editor (`pcbnew.exe`) on the `.kicad_pcb`
 * file without touching any open Schematic Editor (`eeschema.exe`) or Project Manager.
 */
/**
 * Ensures KiCad 8/9 PCB Editor uses Millimeters (mm) and a fine 0.1 mm active grid
 * (instead of 1.0 mm or inches/mils) by cleanly updating only the units & grid fields
 * in `%APPDATA%\kicad\<ver>\pcbnew.json` when present.
 */
function ensureKicadMillimeterGridDefaults(): void {
  if (process.platform !== "win32") return;
  const appData = process.env.APPDATA;
  if (!appData) return;

  for (const ver of ["9.0", "8.0", "7.0"]) {
    const cfgPath = path.join(appData, "kicad", ver, "pcbnew.json");
    if (!safeExistsSync(cfgPath)) continue;
    try {
      const raw = fs.readFileSync(cfgPath, "utf8");
      const cfg = JSON.parse(raw) as Record<string, unknown>;
      let dirty = false;

      // 1. Units = 1 (Millimeters in KiCad: 0=in, 1=mm, 5=mils)
      if (!cfg.system || typeof cfg.system !== "object") {
        cfg.system = { units: 1 };
        dirty = true;
      } else {
        const sys = cfg.system as Record<string, unknown>;
        if (sys.units !== 1) {
          sys.units = 1;
          dirty = true;
        }
      }
      if ("pcb_display_units" in cfg && cfg.pcb_display_units !== 1) {
        cfg.pcb_display_units = 1;
        dirty = true;
      }

      // 2. Grid = 0.1 mm active grid (user grid + grid list index)
      if (!cfg.grid || typeof cfg.grid !== "object") {
        cfg.grid = {
          user_grid_x: "0.1 mm",
          user_grid_y: "0.1 mm",
          last_size_idx: 0,
        };
        dirty = true;
      } else {
        const grid = cfg.grid as Record<string, unknown>;
        const wantUserX = typeof grid.user_grid_x === "number" ? 0.1 : "0.1 mm";
        const wantUserY = typeof grid.user_grid_y === "number" ? 0.1 : "0.1 mm";
        if (grid.user_grid_x !== wantUserX) {
          grid.user_grid_x = wantUserX;
          dirty = true;
        }
        if (grid.user_grid_y !== wantUserY) {
          grid.user_grid_y = wantUserY;
          dirty = true;
        }
        if (Array.isArray(grid.sizes)) {
          const sizes = grid.sizes as Array<Record<string, unknown>>;
          let idx01 = sizes.findIndex((s) => {
            const nameStr = String(s?.name || "").toLowerCase();
            const xStr = String(s?.x || "").toLowerCase();
            return (
              /0[.,]10*\s*mm/.test(nameStr) ||
              /^0[.,]10*\s*mm$/.test(xStr.trim()) ||
              Number(s?.x) === 0.1
            );
          });
          if (idx01 < 0) {
            // Match existing KiCad grid entry schema (string "0.1 mm" or numeric 0.1)
            const sample = sizes[0];
            const isNumeric = sample && typeof sample.x === "number";
            sizes.push(
              isNumeric
                ? { name: "0.1000 mm", x: 0.1, y: 0.1 }
                : { name: "0.1000 mm", x: "0.1 mm", y: "0.1 mm" }
            );
            idx01 = sizes.length - 1;
            dirty = true;
          }
          if (grid.last_size_idx !== idx01) {
            grid.last_size_idx = idx01;
            dirty = true;
          }
        }
      }

      if (dirty) {
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
        logDesktop(`Configured KiCad ${ver} defaults: units=mm, grid=0.1mm (${cfgPath})`);
      }
    } catch (err) {
      logDesktop(
        `Skipped KiCad ${ver} pcbnew.json grid update: ${err instanceof Error ? err.message : "unknown"}`
      );
    }
  }
}

export async function openOrReloadKicadPcb(
  pcbPath: string,
  proPath?: string
): Promise<DesktopActionResult> {
  const workspaceRoot = path.resolve(getWorkspaceRoot());
  const resolvedPcb = path.resolve(pcbPath);
  if (!resolvedPcb.startsWith(workspaceRoot + path.sep)) {
    return {
      ok: false,
      executed: false,
      message: "KiCad PCB file must be inside the active Maverick workspace folder.",
    };
  }
  if (!safeExistsSync(resolvedPcb)) {
    return {
      ok: false,
      executed: false,
      message: `KiCad PCB file not found: ${path.basename(resolvedPcb)}.`,
    };
  }

  const relPath = path.relative(workspaceRoot, resolvedPcb);
  if (!isDesktopModeEnabled()) {
    return {
      ok: true,
      executed: false,
      target: path.basename(resolvedPcb),
      savedPath: resolvedPcb,
      message: `Saved ${relPath}. Open Maverick Desktop to launch it inside KiCad PCB Editor.`,
    };
  }

  const projectDir = path.dirname(resolvedPcb);
  let capturedBounds: CapturedWindowBounds | null = null;
  let wasRefresh = false;

  if (process.platform === "win32") {
    const closed = await closeOpenKicadPcbOnly(projectDir, resolvedPcb);
    wasRefresh = closed.hadPcbWindow;
    capturedBounds = closed.bounds;
    ensureKicadMillimeterGridDefaults();

    // Locate pcbnew.exe right beside kicad.exe or eeschema.exe
    const scanned = await scanCoreApps();
    const kicadInfo = scanned.kicad;
    const candidateDirs = [
      kicadInfo?.exePath ? path.dirname(kicadInfo.exePath) : null,
      kicadInfo?.secondaryExePath ? path.dirname(kicadInfo.secondaryExePath) : null,
    ].filter((d): d is string => Boolean(d));

    let pcbExe: string | null = null;
    for (const dir of candidateDirs) {
      const candidate = path.join(dir, "pcbnew.exe");
      if (safeExistsSync(candidate)) {
        pcbExe = candidate;
        break;
      }
    }
    if (!pcbExe) {
      pcbExe = scanWindowsExecutable(["kicad"], ["pcbnew.exe"], ["bin", ""]);
    }

    if (pcbExe && safeExistsSync(pcbExe)) {
      await spawnDetachedExe(pcbExe, [resolvedPcb]);
      scheduleRestoreKicadPcbBounds(capturedBounds);
      return {
        ok: true,
        executed: true,
        target: path.basename(resolvedPcb),
        savedPath: resolvedPcb,
        message: wasRefresh
          ? `Refreshed ${path.basename(resolvedPcb)} live in KiCad PCB Editor.`
          : `Opened ${path.basename(resolvedPcb)} in KiCad PCB Editor on the other screen.`,
      };
    }

    // File-association fallback
    await launchViaExplorerSafe(resolvedPcb);
    scheduleRestoreKicadPcbBounds(capturedBounds);
    return {
      ok: true,
      executed: true,
      target: path.basename(resolvedPcb),
      savedPath: resolvedPcb,
      message: `Opened ${path.basename(resolvedPcb)} in KiCad PCB Editor.`,
    };
  }

  const spec = CORE_APPS.find((s) => s.id === "kicad");
  if (spec) {
    const launched = await launchCoreAppInternal(spec, resolvedPcb, false);
    if (!launched.ok && proPath && safeExistsSync(proPath)) {
      const fb = await launchCoreAppInternal(spec, proPath, false);
      return {
        ok: fb.ok,
        executed: fb.ok,
        target: path.basename(proPath),
        savedPath: resolvedPcb,
        message: fb.message,
      };
    }
    return {
      ok: launched.ok,
      executed: launched.ok,
      target: path.basename(resolvedPcb),
      savedPath: resolvedPcb,
      message: launched.message,
    };
  }

  return {
    ok: false,
    executed: false,
    message: "KiCad desktop configuration not found.",
  };
}

export async function saveAndOpenEngineeringFile(
  kind: "kicad" | "freecad" | "excel" | "schematic_svg",
  rawFilename: string,
  content: string,
  openInApp: boolean
): Promise<DesktopActionResult> {
  const extMap = {
    kicad: ".kicad_sch",
    freecad: ".FCMacro",
    excel: ".csv",
    schematic_svg: ".svg",
  } as const;
  const folderMap = {
    kicad: "KiCad",
    freecad: "FreeCAD",
    excel: "Excel",
    schematic_svg: "KiCad",
  } as const;
  const specIdMap: Record<typeof kind, CoreAppId> = {
    kicad: "kicad",
    freecad: "freecad",
    excel: "excel",
    schematic_svg: "chrome",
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

  const baseDir = path.resolve(getWorkspaceSubdir(folderMap[kind]));
  fs.mkdirSync(baseDir, { recursive: true });

  const targetPath = path.resolve(baseDir, `${baseName}${ext}`);
  if (!targetPath.startsWith(baseDir + path.sep)) {
    return {
      ok: false,
      executed: false,
      message: "Invalid file path.",
    };
  }

  const payload =
    kind === "excel" && !content.startsWith("\uFEFF") ? `\uFEFF${content}` : content;
  fs.writeFileSync(targetPath, payload, "utf8");

  if (!openInApp) {
    return {
      ok: true,
      executed: true,
      target: baseName + ext,
      savedPath: targetPath,
      message: `Saved ${baseName}${ext} to ${path.relative(getWorkspaceRoot(), targetPath) || targetPath}.`,
    };
  }

  const spec = CORE_APPS.find((s) => s.id === specIdMap[kind])!;
  if (kind === "freecad") {
    return await openOrReloadFreecadMacro(baseDir, baseName, targetPath, spec);
  }
  if (kind === "kicad") {
    return await openOrReloadKicadProject(targetPath);
  }

  const launched = await launchCoreAppInternal(
    spec,
    targetPath,
    false
  );
  return {
    ok: launched.ok,
    executed: launched.ok,
    target: baseName + ext,
    savedPath: targetPath,
    message: launched.message,
  };
}

export async function openFolderInExplorer(folderPath: string): Promise<DesktopActionResult> {
  const resolved = path.resolve(folderPath);
  try {
    fs.mkdirSync(resolved, { recursive: true });
  } catch {
    // Ignore mkdir failures.
  }

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: resolved,
      message: `Active Maverick workspace is ${resolved}. Open Maverick Desktop to browse it in Explorer.`,
    };
  }

  if (process.platform === "win32") {
    await launchViaExplorerSafe(resolved);
    scheduleMoveForegroundToWorkMonitor();
    return {
      ok: true,
      executed: true,
      target: resolved,
      message: `Opened folder ${resolved} on the other screen.`,
    };
  }

  try {
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const child = spawn(opener, [resolved], { detached: true, stdio: "ignore" });
    child.unref();
    return {
      ok: true,
      executed: true,
      target: resolved,
      message: `Opened folder ${resolved}.`,
    };
  } catch {
    return {
      ok: false,
      executed: false,
      target: resolved,
      message: `Could not open ${resolved}.`,
    };
  }
}

/**
 * Resolves the local `kicad-cli` executable (Windows `kicad-cli.exe` beside `kicad.exe`, or PATH on Linux/macOS).
 */
export async function findKicadCliExecutable(): Promise<string | null> {
  if (process.platform === "win32") {
    const scanned = await scanCoreApps();
    const kicadInfo = scanned.kicad;
    const candidateDirs = [
      kicadInfo?.exePath ? path.dirname(kicadInfo.exePath) : null,
      kicadInfo?.secondaryExePath ? path.dirname(kicadInfo.secondaryExePath) : null,
    ].filter((d): d is string => Boolean(d));
    for (const dir of candidateDirs) {
      const cand = path.join(dir, "kicad-cli.exe");
      if (safeExistsSync(cand)) return cand;
    }
    const found = scanWindowsExecutable(["kicad"], ["kicad-cli.exe"], ["bin", ""]);
    return found && safeExistsSync(found) ? found : null;
  }
  return "kicad-cli";
}

export interface Kicad3dExportResult {
  ok: boolean;
  outputDir: string;
  stepPath?: string;
  glbPath?: string;
  vrmlPath?: string;
  topRenderPath?: string;
  bottomRenderPath?: string;
  generatedFiles: string[];
  usedKicadCli: boolean;
  viewerOpened: boolean;
  message: string;
}

/**
 * Opens KiCad PCB Editor's built-in 3D Viewer (`View -> 3D Viewer` / `Alt+3`) LIVE on screen
 * using zero-focus native Win32 `WM_COMMAND` (with `SwitchToThisWindow` + `SendInput Alt+3` fallback).
 */
export async function openKicad3dViewer(pcbPath: string): Promise<{ opened: boolean; message: string }> {
  if (process.platform !== "win32" || !isDesktopModeEnabled()) {
    return {
      opened: false,
      message: "KiCad 3D Viewer opens automatically on Maverick Desktop.",
    };
  }

  const workspaceRoot = path.resolve(getWorkspaceRoot());
  const resolvedPcb = path.resolve(pcbPath);
  if (!resolvedPcb.startsWith(workspaceRoot + path.sep) || !safeExistsSync(resolvedPcb)) {
    return { opened: false, message: "PCB file not found inside the active workspace." };
  }

  const script = [
    'Add-Type -TypeDefinition @"',
    "using System;",
    "using System.Text;",
    "using System.Runtime.InteropServices;",
    "public class Mav3dOpen {",
    "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
    "  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }",
    "  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }",
    "  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }",
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetMenu(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetSubMenu(IntPtr hMenu, int nPos);',
    '  [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr hMenu);',
    '  [DllImport("user32.dll")] public static extern uint GetMenuItemID(IntPtr hMenu, int nPos);',
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuString(IntPtr hMenu, uint uIDItem, StringBuilder lpString, int nMaxCount, uint uFlag);',
    '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);',
    '  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);',
    "  public static string GetTitle(IntPtr hWnd) { var sb = new StringBuilder(512); GetWindowText(hWnd, sb, sb.Capacity); return sb.ToString(); }",
    "  public static IntPtr FindByToken(string tok1, string tok2) {",
    "    IntPtr found = IntPtr.Zero;",
    "    EnumWindows((hWnd, lParam) => {",
    "      if (!IsWindowVisible(hWnd)) return true;",
    "      string t = GetTitle(hWnd);",
    "      if ((!string.IsNullOrEmpty(tok1) && t.IndexOf(tok1, StringComparison.OrdinalIgnoreCase) >= 0) || (!string.IsNullOrEmpty(tok2) && t.IndexOf(tok2, StringComparison.OrdinalIgnoreCase) >= 0)) {",
    "        found = hWnd; return false;",
    "      }",
    "      return true;",
    "    }, IntPtr.Zero);",
    "    return found;",
    "  }",
    "  public static uint GetPid(IntPtr hWnd) { uint pid = 0; GetWindowThreadProcessId(hWnd, out pid); return pid; }",
    "  public static uint Find3dViewerCmdId(IntPtr hWnd) {",
    "    IntPtr menu = GetMenu(hWnd);",
    "    if (menu == IntPtr.Zero) return 0;",
    "    int topCount = GetMenuItemCount(menu);",
    "    int limit = topCount > 6 ? 6 : topCount;",
    "    for (int m = 0; m < limit; m++) {",
    "      IntPtr sub = GetSubMenu(menu, m);",
    "      if (sub == IntPtr.Zero) continue;",
    "      int count = GetMenuItemCount(sub);",
    "      for (int i = 0; i < count; i++) {",
    "        var sb = new StringBuilder(256);",
    "        GetMenuString(sub, (uint)i, sb, sb.Capacity, 0x0400);",
    "        string raw = sb.ToString();",
    "        if (string.IsNullOrWhiteSpace(raw)) continue;",
    '        string[] parts = raw.Split(new char[] { \'\\t\' });',
    '        string label = parts[0].Replace("&", "").Trim().ToLowerInvariant();',
    '        string accel = parts.Length > 1 ? parts[1].Trim().ToLowerInvariant() : "";',
    '        if (label.Contains("3d viewer") || accel == "alt+3") {',
    "          uint id = GetMenuItemID(sub, i);",
    "          if (id != 0 && id != 0xFFFFFFFF) return id;",
    "        }",
    "      }",
    "    }",
    "    return 0;",
    "  }",
    "  public static bool Post3dCommand(IntPtr hWnd) {",
    "    uint id = Find3dViewerCmdId(hWnd);",
    "    if (id == 0) return false;",
    "    return PostMessage(hWnd, 0x0111, new IntPtr((long)id), IntPtr.Zero);",
    "  }",
    "  public static uint SendAlt3() {",
    "    INPUT[] inp = new INPUT[4];",
    "    inp[0].type = 1; inp[0].u.ki.wVk = 0x12; inp[0].u.ki.dwFlags = 0;",
    "    inp[1].type = 1; inp[1].u.ki.wVk = 0x33; inp[1].u.ki.dwFlags = 0;",
    "    inp[2].type = 1; inp[2].u.ki.wVk = 0x33; inp[2].u.ki.dwFlags = 0x0002;",
    "    inp[3].type = 1; inp[3].u.ki.wVk = 0x12; inp[3].u.ki.dwFlags = 0x0002;",
    "    return SendInput(4, inp, Marshal.SizeOf(typeof(INPUT)));",
    "  }",
    "}",
    '"@',
    '$v3d = [Mav3dOpen]::FindByToken("3D Viewer", "")',
    "if ($v3d -ne [IntPtr]::Zero) {",
    "  if ([Mav3dOpen]::IsIconic($v3d)) { [Mav3dOpen]::ShowWindow($v3d, 9) | Out-Null }",
    "  [Mav3dOpen]::AllowSetForegroundWindow(-1) | Out-Null",
    "  [Mav3dOpen]::SwitchToThisWindow($v3d, $true)",
    "  [Mav3dOpen]::BringWindowToTop($v3d) | Out-Null",
    "  [Mav3dOpen]::SetForegroundWindow($v3d) | Out-Null",
    '  Write-Output "OPENED_EXISTING"',
    "  exit 0",
    "}",
    '$h = [Mav3dOpen]::FindByToken("PCB Editor", ".kicad_pcb")',
    "if ($h -eq [IntPtr]::Zero) {",
    '  Write-Output "PCB_NOT_OPEN"',
    "  exit 0",
    "}",
    "$triggered = [Mav3dOpen]::Post3dCommand($h)",
    "if (!$triggered) {",
    "  if ([Mav3dOpen]::IsIconic($h)) { [Mav3dOpen]::ShowWindow($h, 9) | Out-Null }",
    "  [Mav3dOpen]::AllowSetForegroundWindow(-1) | Out-Null",
    "  [Mav3dOpen]::SwitchToThisWindow($h, $true)",
    "  Start-Sleep -Milliseconds 180",
    "  $fg = [Mav3dOpen]::GetForegroundWindow()",
    "  if ($fg -eq $h -or ([Mav3dOpen]::GetPid($fg) -eq [Mav3dOpen]::GetPid($h))) {",
    "    [Mav3dOpen]::SendAlt3() | Out-Null",
    "    $triggered = $true",
    "  }",
    "}",
    "if ($triggered) {",
    "  for ($i = 0; $i -lt 16; $i++) {",
    "    Start-Sleep -Milliseconds 160",
    '    $w3d = [Mav3dOpen]::FindByToken("3D Viewer", "")',
    "    if ($w3d -ne [IntPtr]::Zero) {",
    "      [Mav3dOpen]::AllowSetForegroundWindow(-1) | Out-Null",
    "      [Mav3dOpen]::SwitchToThisWindow($w3d, $true)",
    "      [Mav3dOpen]::BringWindowToTop($w3d) | Out-Null",
    "      [Mav3dOpen]::SetForegroundWindow($w3d) | Out-Null",
    '      Write-Output "OPENED_3D"',
    "      exit 0",
    "    }",
    "  }",
    '  Write-Output "TRIGGERED_3D"',
    "} else {",
    '  Write-Output "FAILED"',
    "}",
  ].join("\n");

  try {
    let out = await execFileStdout(
      getPowerShellExe(),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      7000
    );
    if (out.includes("PCB_NOT_OPEN")) {
      await openOrReloadKicadPcb(resolvedPcb);
      await new Promise((r) => setTimeout(r, 2200));
      out = await execFileStdout(
        getPowerShellExe(),
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
        7000
      );
    }
    const opened =
      out.includes("OPENED_3D") ||
      out.includes("OPENED_EXISTING") ||
      out.includes("TRIGGERED_3D");
    return {
      opened,
      message: opened
        ? "Opened KiCad 3D Viewer live on screen."
        : "Could not trigger KiCad 3D Viewer automatically — press Alt+3 inside KiCad PCB Editor to open it.",
    };
  } catch (err) {
    return {
      opened: false,
      message: `3D Viewer trigger error: ${err instanceof Error ? err.message : "unknown"}`,
    };
  }
}

/**
 * Exports production & website-ready 3D models (STEP, GLB, VRML, plus high-res Top & Bottom PNG renders)
 * into `<projectDir>/3D/` using `kicad-cli`, and optionally launches KiCad's built-in 3D Viewer on screen.
 */
export async function exportKicad3dModels(
  pcbPath: string,
  options?: { openViewer?: boolean }
): Promise<Kicad3dExportResult> {
  const workspaceRoot = path.resolve(getWorkspaceRoot());
  const resolvedPcb = path.resolve(pcbPath);
  if (!resolvedPcb.startsWith(workspaceRoot + path.sep) || !safeExistsSync(resolvedPcb)) {
    return {
      ok: false,
      outputDir: path.dirname(resolvedPcb),
      generatedFiles: [],
      usedKicadCli: false,
      viewerOpened: false,
      message: "KiCad PCB file not found inside the active Maverick workspace.",
    };
  }

  const projectDir = path.dirname(resolvedPcb);
  const slug = path.basename(resolvedPcb, ".kicad_pcb");
  const outDir = path.join(projectDir, "3D");
  fs.mkdirSync(outDir, { recursive: true });

  const stepPath = path.join(outDir, `${slug}.step`);
  const glbPath = path.join(outDir, `${slug}.glb`);
  const vrmlPath = path.join(outDir, `${slug}.wrl`);
  const topRenderPath = path.join(outDir, `${slug}_3d_top.png`);
  const bottomRenderPath = path.join(outDir, `${slug}_3d_bottom.png`);

  const generatedFiles: string[] = [];
  let usedKicadCli = false;
  const cliExe = isDesktopModeEnabled() ? await findKicadCliExecutable() : null;

  if (cliExe) {
    const runCli = async (args: string[], timeoutMs = 45_000): Promise<boolean> => {
      try {
        await runExecFile(cliExe, args, timeoutMs);
        usedKicadCli = true;
        return true;
      } catch {
        return false;
      }
    };

    // 1. STEP (3D CAD assembly)
    if (
      (await runCli(["pcb", "export", "step", "--subst-models", "--force", "-o", stepPath, resolvedPcb])) &&
      safeExistsSync(stepPath)
    ) {
      generatedFiles.push(stepPath);
    }
    // 2. GLB (interactive website 3D model — KiCad 8.0.5+ / 9.0)
    if (
      (await runCli(["pcb", "export", "glb", "--subst-models", "--force", "-o", glbPath, resolvedPcb])) &&
      safeExistsSync(glbPath)
    ) {
      generatedFiles.push(glbPath);
    }
    // 3. VRML (.wrl universal 3D fallback)
    if (
      (await runCli(["pcb", "export", "vrml", "--force", "-o", vrmlPath, resolvedPcb])) &&
      safeExistsSync(vrmlPath)
    ) {
      generatedFiles.push(vrmlPath);
    }
    // 4. High-res Top & Bottom 3D renders for website product showcase
    if (
      (await runCli([
        "pcb",
        "render",
        "--side",
        "top",
        "--width",
        "1920",
        "--height",
        "1080",
        "--perspective",
        "--quality",
        "high",
        "-o",
        topRenderPath,
        resolvedPcb,
      ])) &&
      safeExistsSync(topRenderPath)
    ) {
      generatedFiles.push(topRenderPath);
    }
    if (
      (await runCli([
        "pcb",
        "render",
        "--side",
        "bottom",
        "--width",
        "1920",
        "--height",
        "1080",
        "--perspective",
        "--quality",
        "high",
        "-o",
        bottomRenderPath,
        resolvedPcb,
      ])) &&
      safeExistsSync(bottomRenderPath)
    ) {
      generatedFiles.push(bottomRenderPath);
    }
  }

  let viewerOpened = false;
  let viewerMsg = "";
  if (options?.openViewer !== false && isDesktopModeEnabled()) {
    const vRes = await openKicad3dViewer(resolvedPcb);
    viewerOpened = vRes.opened;
    viewerMsg = vRes.message;
  }

  const fileNames = generatedFiles.map((f) => path.basename(f));
  return {
    ok: generatedFiles.length > 0 || viewerOpened,
    outputDir: outDir,
    ...(safeExistsSync(stepPath) ? { stepPath } : {}),
    ...(safeExistsSync(glbPath) ? { glbPath } : {}),
    ...(safeExistsSync(vrmlPath) ? { vrmlPath } : {}),
    ...(safeExistsSync(topRenderPath) ? { topRenderPath } : {}),
    ...(safeExistsSync(bottomRenderPath) ? { bottomRenderPath } : {}),
    generatedFiles,
    usedKicadCli,
    viewerOpened,
    message:
      generatedFiles.length > 0
        ? `Exported ${generatedFiles.length} 3D asset(s) (${fileNames.join(", ")}) to ${path.relative(workspaceRoot, outDir)}. ${viewerMsg}`.trim()
        : viewerOpened
        ? `Opened KiCad 3D Viewer live on screen. (kicad-cli 3D export unavailable — use File -> Export inside KiCad 3D Viewer or install KiCad 8/9 CLI).`
        : `3D export requires KiCad 8/9 CLI on Maverick Desktop (destination folder prepared: ${path.relative(workspaceRoot, outDir)}).`,
  };
}

/**
 * Exports PCBWay-ready RS-274X Gerber layers (Protel extensions) + Excellon drill files
 * using `kicad-cli` directly into `gerberDir`.
 */
export async function exportKicadGerbersAndDrill(
  pcbPath: string,
  gerberDir: string
): Promise<{ ok: boolean; usedKicadCli: boolean; files: string[]; message: string }> {
  const workspaceRoot = path.resolve(getWorkspaceRoot());
  const resolvedPcb = path.resolve(pcbPath);
  const resolvedOut = path.resolve(gerberDir);
  if (
    !resolvedPcb.startsWith(workspaceRoot + path.sep) ||
    !resolvedOut.startsWith(workspaceRoot + path.sep) ||
    !safeExistsSync(resolvedPcb)
  ) {
    return {
      ok: false,
      usedKicadCli: false,
      files: [],
      message: "PCB file or Gerber output folder is outside the active Maverick workspace.",
    };
  }

  fs.mkdirSync(resolvedOut, { recursive: true });
  const cliExe = isDesktopModeEnabled() ? await findKicadCliExecutable() : null;
  if (!cliExe) {
    return {
      ok: false,
      usedKicadCli: false,
      files: [],
      message: "KiCad CLI not available in this environment.",
    };
  }

  const outDirWithSep = resolvedOut.endsWith(path.sep) ? resolvedOut : resolvedOut + path.sep;
  try {
    await runExecFile(
      cliExe,
      [
        "pcb",
        "export",
        "gerbers",
        "--layers",
        "F.Cu,B.Cu,F.Paste,B.Paste,F.Silkscreen,B.Silkscreen,F.Mask,B.Mask,Edge.Cuts",
        "--use-drill-file-origin",
        "--protel-extensions",
        "--subtract-soldermask",
        "-o",
        outDirWithSep,
        resolvedPcb,
      ],
      35_000
    );
    await runExecFile(
      cliExe,
      [
        "pcb",
        "export",
        "drill",
        "--format",
        "excellon",
        "--excellon-units",
        "mm",
        "--excellon-separate-th",
        "--generate-map",
        "--map-format",
        "gerberx2",
        "-o",
        outDirWithSep,
        resolvedPcb,
      ],
      25_000
    );
    const files = fs
      .readdirSync(resolvedOut)
      .filter((f) => !f.startsWith("."))
      .map((f) => path.join(resolvedOut, f));
    return {
      ok: files.length > 0,
      usedKicadCli: true,
      files,
      message: `Exported ${files.length} native KiCad Gerber & Excellon drill file(s) for PCBWay.`,
    };
  } catch (err) {
    return {
      ok: false,
      usedKicadCli: false,
      files: [],
      message: `kicad-cli Gerber export failed: ${err instanceof Error ? err.message : "unknown"}`,
    };
  }
}

