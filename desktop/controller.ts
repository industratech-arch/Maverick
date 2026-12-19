import { execFile } from "node:child_process";
import fs from "node:fs";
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
}

export interface DesktopActionResult {
  ok: boolean;
  message: string;
  executed: boolean;
  target?: string;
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
    return parsed.apps.filter(
      (item): item is DesktopAppEntry =>
        typeof item?.id === "string" &&
        typeof item?.name === "string" &&
        typeof item?.category === "string"
    );
  } catch {
    return [];
  }
}

export function isDesktopModeEnabled(): boolean {
  return process.env.MAVERICK_DESKTOP_MODE === "true";
}

export function getDesktopApps(): Array<{ id: string; name: string; category: string }> {
  const platform = process.platform;
  return loadAppCatalog()
    .filter((app) => {
      if (platform === "darwin") return Boolean(app.darwin);
      if (platform === "win32") return Boolean(app.win32);
      if (platform === "linux") return Boolean(app.linux);
      return true;
    })
    .map(({ id, name, category }) => ({ id, name, category }));
}

function findAllowlistedApp(query: string): DesktopAppEntry | undefined {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return undefined;
  const catalog = loadAppCatalog();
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

export async function openDesktopApp(requestedApp: string): Promise<DesktopActionResult> {
  const app = findAllowlistedApp(requestedApp);
  if (!app) {
    const names = loadAppCatalog()
      .map((a) => a.name)
      .join(", ");
    return {
      ok: false,
      executed: false,
      message: `"${requestedApp}" is not in your allowed apps list. Allowed apps: ${names}.`,
    };
  }

  if (!isDesktopModeEnabled()) {
    return {
      ok: false,
      executed: false,
      target: app.name,
      message: `Preview mode cannot control your computer directly. Run the included desktop app locally to open ${app.name}.`,
    };
  }

  try {
    if (process.platform === "darwin" && app.darwin) {
      await runExecFile("open", ["-a", app.darwin]);
    } else if (process.platform === "win32" && app.win32) {
      await runExecFile("explorer.exe", [app.win32]);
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

    return {
      ok: true,
      executed: true,
      target: app.name,
      message: `Opened ${app.name}.`,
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
      message: `Preview mode cannot launch your desktop browser directly. Run the local desktop app to open ${safeUrl}.`,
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
    return {
      ok: true,
      executed: true,
      target: safeUrl,
      message: `Opened ${new URL(safeUrl).hostname} in your browser.`,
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
      message: `Preview mode cannot control system media. Run the local desktop app to adjust playback or volume.`,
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
