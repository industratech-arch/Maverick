import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getWorkspaceRoot } from "./workspace.ts";

export interface HacCommandResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  command: string;
  durationMs: number;
  error?: string;
}

export interface HacEnvironmentReport {
  ok: boolean;
  platform: NodeJS.Platform;
  hacRoot: string;
  projectsRoot: string;
  venvDir: string;
  pythonExe: string | null;
  pythonVersion: string | null;
  atoExe: string | null;
  atoVersion: string | null;
  kicadCliExe: string | null;
  kicadCliVersion: string | null;
  gitExe: string | null;
  gitVersion: string | null;
  packages: Record<string, boolean>;
  missingCritical: string[];
}

const DEFAULT_WIN_HAC_ROOT = "C:\\Users\\User\\voice_pcb_builder";
const MAX_STEP_BYTES = 25 * 1024 * 1024;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Returns the Hardware-as-Code root directory.
 * On Windows desktop, defaults to C:\Users\User\voice_pcb_builder (overrideable via MAVERICK_HAC_ROOT).
 * On non-Windows hosts (e.g. cloud preview / Linux CI), uses <workspace>/voice_pcb_builder.
 */
export function getHacRootDir(): string {
  const envRoot = process.env.MAVERICK_HAC_ROOT?.trim();
  if (envRoot) return path.resolve(envRoot);
  if (process.platform === "win32") {
    return path.resolve(DEFAULT_WIN_HAC_ROOT);
  }
  return path.resolve(path.join(getWorkspaceRoot(), "voice_pcb_builder"));
}

export function getHacProjectsRoot(): string {
  const dir = path.resolve(path.join(getHacRootDir(), "projects"));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getHacVenvDir(): string {
  return path.resolve(path.join(getHacRootDir(), ".venv"));
}

/** Strict slug sanitizer — blocks traversal, quotes, shell metacharacters. */
export function sanitizeHacProjectSlug(raw: string, fallback = "hardware_project"): string {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .replace(/_+/g, "_")
    .slice(0, 48);
  return cleaned.length >= 2 ? cleaned : fallback;
}

/** Resolves a project directory strictly inside <hacRoot>/projects. */
export function resolveHacProjectDir(slug: string): string {
  const safeSlug = sanitizeHacProjectSlug(slug);
  const base = getHacProjectsRoot();
  const target = path.resolve(base, safeSlug);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error(`Project path escapes Hardware-as-Code projects root: ${slug}`);
  }
  return target;
}

/** Resolves any file path strictly inside a given project directory. */
export function resolveInsideHacProject(projectDir: string, ...relParts: string[]): string {
  const base = path.resolve(projectDir);
  const target = path.resolve(base, ...relParts);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error(`Path traversal blocked outside project directory: ${relParts.join("/")}`);
  }
  return target;
}

function safeExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export function locateVenvPython(): string | null {
  const venv = getHacVenvDir();
  const candidates =
    process.platform === "win32"
      ? [
          path.join(venv, "Scripts", "python.exe"),
          path.join(venv, "python.exe"),
          "python.exe",
        ]
      : [
          path.join(venv, "bin", "python"),
          path.join(venv, "bin", "python3"),
          "/usr/bin/python3",
          "python3",
        ];

  for (const c of candidates) {
    if (path.isAbsolute(c)) {
      if (safeExists(c)) return c;
    } else {
      return c;
    }
  }
  return null;
}

export function locateVenvAto(): string | null {
  const venv = getHacVenvDir();
  const candidates =
    process.platform === "win32"
      ? [path.join(venv, "Scripts", "ato.exe"), "ato.exe"]
      : [path.join(venv, "bin", "ato"), "ato"];

  for (const c of candidates) {
    if (path.isAbsolute(c)) {
      if (safeExists(c)) return c;
    } else {
      return c;
    }
  }
  return null;
}

export function locateKicadCliExe(): string | null {
  const envCli = process.env.MAVERICK_KICAD_CLI?.trim();
  if (envCli && safeExists(envCli)) return path.resolve(envCli);

  if (process.platform === "win32") {
    const winCandidates = [
      "C:\\Program Files\\KiCad\\10.0\\bin\\kicad-cli.exe",
      "C:\\Program Files\\KiCad\\9.0\\bin\\kicad-cli.exe",
      "C:\\Program Files\\KiCad\\8.0\\bin\\kicad-cli.exe",
      path.join(process.env.LOCALAPPDATA || "", "Programs", "KiCad", "10.0", "bin", "kicad-cli.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Programs", "KiCad", "9.0", "bin", "kicad-cli.exe"),
    ];
    for (const c of winCandidates) {
      if (c && safeExists(c)) return c;
    }
    return "kicad-cli.exe";
  }

  const unixCandidates = ["/usr/bin/kicad-cli", "/usr/local/bin/kicad-cli", "kicad-cli"];
  for (const c of unixCandidates) {
    if (path.isAbsolute(c)) {
      if (safeExists(c)) return c;
    } else {
      return c;
    }
  }
  return null;
}

/**
 * Builds a clean environment equivalent to activating `.venv\Scripts\activate.bat`
 * without invoking a shell (`shell: false`).
 */
export function buildVenvExecEnv(): NodeJS.ProcessEnv {
  const venv = getHacVenvDir();
  const scriptsDir =
    process.platform === "win32" ? path.join(venv, "Scripts") : path.join(venv, "bin");
  const kicadBinDir =
    process.platform === "win32" ? "C:\\Program Files\\KiCad\\10.0\\bin" : "";

  const pathSep = process.platform === "win32" ? ";" : ":";
  const prepend = [scriptsDir, kicadBinDir].filter((p) => p && safeExists(p));
  const currentPath = process.env.PATH || process.env.Path || "";
  const nextPath = [...prepend, currentPath].filter(Boolean).join(pathSep);

  return {
    ...process.env,
    VIRTUAL_ENV: venv,
    PATH: nextPath,
    ...(process.platform === "win32" ? { Path: nextPath } : {}),
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    ATO_NON_INTERACTIVE: "1",
    CI: "1",
  };
}

/**
 * Safe process execution using execFile (`shell: false` always).
 */
export function execToolSafe(
  executable: string,
  args: string[],
  options: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }
): Promise<HacCommandResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const cmdLabel = `${path.basename(executable)} ${args.join(" ")}`.trim();

  return new Promise((resolve) => {
    execFile(
      executable,
      args,
      {
        cwd: options.cwd,
        env: options.env ?? buildVenvExecEnv(),
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 12 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - started;
        const outStr = String(stdout || "");
        const errStr = String(stderr || "");
        if (error) {
          const exitCode =
            typeof (error as NodeJS.ErrnoException & { code?: number | string }).code === "number"
              ? ((error as unknown as { code: number }).code)
              : 1;
          resolve({
            ok: false,
            exitCode,
            stdout: outStr,
            stderr: errStr,
            command: cmdLabel,
            durationMs,
            error: error.message,
          });
          return;
        }
        resolve({
          ok: true,
          exitCode: 0,
          stdout: outStr,
          stderr: errStr,
          command: cmdLabel,
          durationMs,
        });
      }
    );
  });
}

export async function runVenvPythonScript(
  projectDir: string,
  scriptRelPath: string,
  args: string[] = [],
  timeoutMs = 45_000
): Promise<HacCommandResult> {
  const pythonExe = locateVenvPython();
  if (!pythonExe) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      command: `python ${scriptRelPath}`,
      durationMs: 0,
      error: `Python interpreter not found inside ${getHacVenvDir()}.`,
    };
  }
  const scriptAbs = resolveInsideHacProject(projectDir, scriptRelPath);
  if (!safeExists(scriptAbs)) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      command: `python ${scriptRelPath}`,
      durationMs: 0,
      error: `Python script not found: ${scriptAbs}`,
    };
  }
  return execToolSafe(pythonExe, [scriptAbs, ...args], { cwd: projectDir, timeoutMs });
}

export async function runAtoCli(
  projectDir: string,
  args: string[],
  timeoutMs = 90_000
): Promise<HacCommandResult> {
  const atoExe = locateVenvAto();
  if (!atoExe) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      command: `ato ${args.join(" ")}`,
      durationMs: 0,
      error: `atopile (ato) CLI not found inside ${getHacVenvDir()}.`,
    };
  }
  return execToolSafe(atoExe, args, { cwd: projectDir, timeoutMs });
}

export async function runKicadCliCommand(
  projectDir: string,
  args: string[],
  timeoutMs = 90_000
): Promise<HacCommandResult> {
  const kicadExe = locateKicadCliExe();
  if (!kicadExe) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      command: `kicad-cli ${args.join(" ")}`,
      durationMs: 0,
      error: "kicad-cli executable not found (expected C:\\Program Files\\KiCad\\10.0\\bin\\kicad-cli.exe).",
    };
  }
  return execToolSafe(kicadExe, args, { cwd: projectDir, timeoutMs });
}

/**
 * Inspects the installed Hardware-as-Code toolchain (.venv Python, atopile, kicad-cli, git, and Python packages).
 */
export async function checkHacEnvironment(): Promise<HacEnvironmentReport> {
  const hacRoot = getHacRootDir();
  const projectsRoot = getHacProjectsRoot();
  const venvDir = getHacVenvDir();
  const cwd = safeExists(hacRoot) ? hacRoot : projectsRoot;

  const pythonExe = locateVenvPython();
  const atoExe = locateVenvAto();
  const kicadCliExe = locateKicadCliExe();
  const gitExe = process.platform === "win32" ? "git.exe" : "git";

  const [pyVerRes, atoVerRes, kcVerRes, gitVerRes] = await Promise.all([
    pythonExe
      ? execToolSafe(pythonExe, ["--version"], { cwd, timeoutMs: 6000 })
      : Promise.resolve(null),
    atoExe
      ? execToolSafe(atoExe, ["--version"], { cwd, timeoutMs: 8000 })
      : Promise.resolve(null),
    kicadCliExe
      ? execToolSafe(kicadCliExe, ["--version"], { cwd, timeoutMs: 8000 })
      : Promise.resolve(null),
    execToolSafe(gitExe, ["--version"], { cwd, timeoutMs: 6000 }),
  ]);

  const packages: Record<string, boolean> = {
    reportlab: false,
    schemdraw: false,
    matplotlib: false,
    pandas: false,
    openpyxl: false,
  };

  if (pythonExe && pyVerRes?.ok) {
    const probeCode = [
      "import importlib.util, json",
      "pkgs = ['reportlab', 'schemdraw', 'matplotlib', 'pandas', 'openpyxl']",
      "print(json.dumps({p: importlib.util.find_spec(p) is not None for p in pkgs}))",
    ].join("; ");
    const pkgRes = await execToolSafe(pythonExe, ["-c", probeCode], { cwd, timeoutMs: 8000 });
    if (pkgRes.ok) {
      try {
        const parsed = JSON.parse(pkgRes.stdout.trim()) as Record<string, boolean>;
        for (const k of Object.keys(packages)) {
          packages[k] = Boolean(parsed[k]);
        }
      } catch {
        // Ignore parse issues.
      }
    }
  }

  const missingCritical: string[] = [];
  if (!pyVerRes?.ok) missingCritical.push("Python (.venv)");
  if (!atoVerRes?.ok) missingCritical.push("atopile (ato)");
  if (!kcVerRes?.ok) missingCritical.push("kicad-cli");
  for (const [pkg, present] of Object.entries(packages)) {
    if (!present) missingCritical.push(`python:${pkg}`);
  }

  return {
    ok: missingCritical.length === 0,
    platform: process.platform,
    hacRoot,
    projectsRoot,
    venvDir,
    pythonExe: pyVerRes?.ok ? pythonExe : null,
    pythonVersion: pyVerRes?.ok ? (pyVerRes.stdout || pyVerRes.stderr).trim() : null,
    atoExe: atoVerRes?.ok ? atoExe : null,
    atoVersion: atoVerRes?.ok ? (atoVerRes.stdout || atoVerRes.stderr).trim() : null,
    kicadCliExe: kcVerRes?.ok ? kicadCliExe : null,
    kicadCliVersion: kcVerRes?.ok ? (kcVerRes.stdout || kcVerRes.stderr).trim() : null,
    gitExe: gitVerRes?.ok ? gitExe : null,
    gitVersion: gitVerRes?.ok ? (gitVerRes.stdout || gitVerRes.stderr).trim() : null,
    packages,
    missingCritical,
  };
}

/** SSRF-safe public URL sanitizer for downloading manufacturer .step 3D models. */
function sanitizePublicStepUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "::" ||
      host.startsWith("127.") ||
      host.startsWith("0.") ||
      host === "169.254.169.254" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80:") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Downloads and verifies an ISO-10303-21 `.step` / `.stp` 3D model strictly inside the project folder.
 */
export async function downloadVerifiedStepModel(
  url: string,
  projectDir: string,
  filename: string
): Promise<{ ok: boolean; localPath?: string; sizeBytes?: number; message: string }> {
  const initialSafeUrl = sanitizePublicStepUrl(url);
  if (!initialSafeUrl) {
    return { ok: false, message: "Blocked unsafe or non-public 3D model URL." };
  }

  const safeFile =
    filename
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .replace(/\.(step|stp)$/i, "") + ".step";

  const modelsDir = resolveInsideHacProject(projectDir, "3dmodels");
  fs.mkdirSync(modelsDir, { recursive: true });
  const destPath = resolveInsideHacProject(projectDir, "3dmodels", safeFile);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    let currentUrl = initialSafeUrl;
    let res: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "*/*",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) {
          return { ok: false, message: `STEP redirect missing Location header (HTTP ${res.status}).` };
        }
        const resolvedNext = new URL(loc, currentUrl).toString();
        const safeNext = sanitizePublicStepUrl(resolvedNext);
        if (!safeNext) {
          return { ok: false, message: "Blocked redirect to unsafe or non-public 3D model host." };
        }
        currentUrl = safeNext;
        continue;
      }
      break;
    }
    if (!res || !res.ok) {
      return { ok: false, message: `STEP download returned HTTP ${res?.status ?? "unknown"}.` };
    }
    const contentLen = Number(res.headers.get("content-length") || "0");
    if (contentLen > MAX_STEP_BYTES) {
      return { ok: false, message: `Remote STEP file exceeds ${Math.round(MAX_STEP_BYTES / 1024 / 1024)}MB limit.` };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 128 || buf.length > MAX_STEP_BYTES) {
      return { ok: false, message: `Downloaded STEP file size invalid (${buf.length} bytes).` };
    }
    const head = buf.subarray(0, 256).toString("ascii");
    if (!head.includes("ISO-10303-21")) {
      return { ok: false, message: "Downloaded file is not a valid ISO-10303-21 STEP model." };
    }
    fs.writeFileSync(destPath, buf);
    return {
      ok: true,
      localPath: destPath,
      sizeBytes: buf.length,
      message: `Verified and saved 3D STEP model (${Math.round(buf.length / 1024)} KB) at ${safeFile}.`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `STEP download failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
