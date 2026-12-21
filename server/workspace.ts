import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";

export type WorkspaceSubfolder = "Excel" | "FreeCAD" | "KiCad" | "PDFs";

export interface WorkspaceEntry {
  name: string;
  relativePath: string;
  isDirectory: boolean;
  sizeBytes: number;
  modifiedAt: number;
}

export interface PendingDeleteRequest {
  token: string;
  relativePath: string;
  name: string;
  isDirectory: boolean;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
}

export interface WorkspaceConfig {
  rootPath: string;
  source: "custom" | "dropbox" | "documents";
  updatedAt: number;
}

const DELETE_TOKEN_TTL_MS = 2 * 60 * 1000;
const pendingDeletes = new Map<string, PendingDeleteRequest>();

function getWorkspaceConfigFile(): string {
  return path.join(os.homedir(), ".maverick", "workspace.json");
}

function getDropboxRootsFromInfoJson(): string[] {
  const candidates: string[] = [];
  const infoPaths = [
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Dropbox", "info.json")
      : "",
    process.env.APPDATA
      ? path.join(process.env.APPDATA, "Dropbox", "info.json")
      : "",
    path.join(os.homedir(), ".dropbox", "info.json"),
  ].filter(Boolean);

  for (const infoFile of infoPaths) {
    try {
      if (!fs.existsSync(infoFile)) continue;
      const raw = JSON.parse(fs.readFileSync(infoFile, "utf8")) as {
        personal?: { path?: string };
        business?: { path?: string };
      };
      if (raw.personal?.path) candidates.push(raw.personal.path);
      if (raw.business?.path) candidates.push(raw.business.path);
    } catch {
      // Ignore malformed Dropbox metadata.
    }
  }
  return candidates;
}

function detectDropboxMaverickFolder(): string | null {
  const home = os.homedir();
  const baseCandidates = [
    ...getDropboxRootsFromInfoJson(),
    path.join(home, "Dropbox"),
    path.join(home, "Dropbox (Personal)"),
    path.join(home, "OneDrive", "Dropbox"),
  ];

  const seen = new Set<string>();
  for (const base of baseCandidates) {
    const resolvedBase = path.resolve(base);
    if (seen.has(resolvedBase.toLowerCase())) continue;
    seen.add(resolvedBase.toLowerCase());
    if (!fs.existsSync(resolvedBase)) continue;

    // Prefer exact Projects/Maverick inside Dropbox if Dropbox exists!
    const exact = path.join(resolvedBase, "Projects", "Maverick");
    try {
      fs.mkdirSync(exact, { recursive: true });
      return exact;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export function getWorkspaceConfig(): WorkspaceConfig {
  try {
    const file = getWorkspaceConfigFile();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<WorkspaceConfig>;
      if (parsed && typeof parsed.rootPath === "string" && parsed.rootPath.trim()) {
        const rootPath = path.resolve(parsed.rootPath.trim());
        fs.mkdirSync(rootPath, { recursive: true });
        return {
          rootPath,
          source:
            parsed.source === "dropbox" || parsed.source === "documents"
              ? parsed.source
              : "custom",
          updatedAt: Number(parsed.updatedAt) || Date.now(),
        };
      }
    }
  } catch {
    // Fall through to auto-detection.
  }

  const dropboxPath = detectDropboxMaverickFolder();
  if (dropboxPath) {
    return {
      rootPath: path.resolve(dropboxPath),
      source: "dropbox",
      updatedAt: Date.now(),
    };
  }

  const fallback = path.resolve(os.homedir(), "Documents", "Maverick");
  try {
    fs.mkdirSync(fallback, { recursive: true });
  } catch {
    // Ignore restricted fs.
  }
  return {
    rootPath: fallback,
    source: "documents",
    updatedAt: Date.now(),
  };
}

export function getWorkspaceRoot(): string {
  return getWorkspaceConfig().rootPath;
}

export function getWorkspaceSubdir(subfolder: WorkspaceSubfolder): string {
  const root = getWorkspaceRoot();
  const dir = path.join(root, subfolder);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function setWorkspaceFolder(target: string): {
  ok: boolean;
  config?: WorkspaceConfig;
  message: string;
} {
  const raw = target.trim();
  if (!raw) {
    return { ok: false, message: "Please provide a folder path or preset (dropbox, documents, desktop)." };
  }

  let nextPath: string;
  let source: WorkspaceConfig["source"] = "custom";
  const lower = raw.toLowerCase();

  if (lower === "dropbox" || lower === "dropbox projects maverick") {
    const detected = detectDropboxMaverickFolder();
    if (detected) {
      nextPath = path.resolve(detected);
      source = "dropbox";
    } else {
      nextPath = path.resolve(os.homedir(), "Dropbox", "Projects", "Maverick");
      source = "dropbox";
    }
  } else if (lower === "documents" || lower === "default") {
    nextPath = path.resolve(os.homedir(), "Documents", "Maverick");
    source = "documents";
  } else if (lower === "desktop") {
    nextPath = path.resolve(os.homedir(), "Desktop", "Maverick");
    source = "custom";
  } else {
    nextPath = path.resolve(raw);
    if (/dropbox/i.test(nextPath)) source = "dropbox";
  }

  try {
    fs.mkdirSync(nextPath, { recursive: true });
    // Ensure standard organized subfolders exist.
    for (const sub of ["Excel", "FreeCAD", "KiCad", "PDFs"] as WorkspaceSubfolder[]) {
      fs.mkdirSync(path.join(nextPath, sub), { recursive: true });
    }
    const config: WorkspaceConfig = {
      rootPath: nextPath,
      source,
      updatedAt: Date.now(),
    };
    const cfgFile = getWorkspaceConfigFile();
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, JSON.stringify(config, null, 2), "utf8");
    return {
      ok: true,
      config,
      message: `Workspace folder set to ${nextPath}. All Maverick files will save and organize inside this folder.`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `Could not use folder "${nextPath}": ${err instanceof Error ? err.message : "permission denied"}.`,
    };
  }
}

function normalizeRelative(rel?: string): string {
  const cleaned = (rel || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .trim();
  return cleaned;
}

export function resolveInsideWorkspace(relativePath = ""): {
  ok: boolean;
  root: string;
  absolutePath: string;
  relativePath: string;
  error?: string;
} {
  const root = path.resolve(getWorkspaceRoot());
  const cleaned = normalizeRelative(relativePath);
  const abs = path.resolve(root, cleaned || ".");

  const rootLower = process.platform === "win32" ? root.toLowerCase() : root;
  const absLower = process.platform === "win32" ? abs.toLowerCase() : abs;
  const sep = path.sep;

  if (absLower !== rootLower && !absLower.startsWith(rootLower + sep)) {
    return {
      ok: false,
      root,
      absolutePath: abs,
      relativePath: cleaned,
      error: "Access denied: Maverick can only work inside its active Maverick workspace folder.",
    };
  }

  // Symlink escape guard when target already exists.
  if (fs.existsSync(abs) && fs.existsSync(root)) {
    try {
      const realRoot = fs.realpathSync(root);
      const realTarget = fs.realpathSync(abs);
      const rr = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
      const rt = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
      if (rt !== rr && !rt.startsWith(rr + sep)) {
        return {
          ok: false,
          root,
          absolutePath: abs,
          relativePath: cleaned,
          error: "Access denied: symlink points outside the Maverick workspace folder.",
        };
      }
    } catch {
      // Ignore realpath failure on transient files.
    }
  }

  const normalizedRel = path.relative(root, abs).replace(/\\/g, "/");
  return { ok: true, root, absolutePath: abs, relativePath: normalizedRel };
}

export function listWorkspaceContents(relativeSubpath = ""): {
  ok: boolean;
  root: string;
  relativePath: string;
  entries: WorkspaceEntry[];
  message: string;
} {
  const check = resolveInsideWorkspace(relativeSubpath);
  if (!check.ok) {
    return {
      ok: false,
      root: check.root,
      relativePath: check.relativePath,
      entries: [],
      message: check.error || "Invalid folder.",
    };
  }

  if (!fs.existsSync(check.absolutePath)) {
    return {
      ok: false,
      root: check.root,
      relativePath: check.relativePath,
      entries: [],
      message: `Folder "${check.relativePath || "/"}" does not exist yet.`,
    };
  }

  try {
    const dirents = fs.readdirSync(check.absolutePath, { withFileTypes: true });
    const entries: WorkspaceEntry[] = dirents
      .filter((d) => !d.name.startsWith("_autorun_") && !d.name.startsWith(".maverick_"))
      .map((d) => {
        const full = path.join(check.absolutePath, d.name);
        let sizeBytes = 0;
        let modifiedAt = 0;
        try {
          const st = fs.statSync(full);
          sizeBytes = st.isDirectory() ? 0 : st.size;
          modifiedAt = st.mtimeMs;
        } catch {
          // Ignore stat failures.
        }
        return {
          name: d.name,
          relativePath: path.relative(check.root, full).replace(/\\/g, "/"),
          isDirectory: d.isDirectory(),
          sizeBytes,
          modifiedAt,
        };
      })
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return b.modifiedAt - a.modifiedAt;
      })
      .slice(0, 80);

    return {
      ok: true,
      root: check.root,
      relativePath: check.relativePath,
      entries,
      message:
        entries.length > 0
          ? `Found ${entries.length} item${entries.length === 1 ? "" : "s"} in ${check.relativePath || "Maverick workspace"}.`
          : `Folder ${check.relativePath || "Maverick workspace"} is currently empty.`,
    };
  } catch (err) {
    return {
      ok: false,
      root: check.root,
      relativePath: check.relativePath,
      entries: [],
      message: `Could not read folder: ${err instanceof Error ? err.message : "unknown error"}.`,
    };
  }
}

export function createWorkspaceFolder(relativePath: string): {
  ok: boolean;
  relativePath: string;
  message: string;
} {
  const check = resolveInsideWorkspace(relativePath);
  if (!check.ok || !check.relativePath) {
    return {
      ok: false,
      relativePath: check.relativePath,
      message: check.error || "Please provide a valid folder name inside the Maverick workspace.",
    };
  }
  try {
    fs.mkdirSync(check.absolutePath, { recursive: true });
    return {
      ok: true,
      relativePath: check.relativePath,
      message: `Created folder "${check.relativePath}" inside your Maverick workspace.`,
    };
  } catch (err) {
    return {
      ok: false,
      relativePath: check.relativePath,
      message: `Could not create folder: ${err instanceof Error ? err.message : "error"}.`,
    };
  }
}

export function moveWorkspaceItem(
  fromRelative: string,
  toRelative: string
): { ok: boolean; from: string; to: string; message: string } {
  const src = resolveInsideWorkspace(fromRelative);
  const dst = resolveInsideWorkspace(toRelative);
  if (!src.ok || !src.relativePath) {
    return { ok: false, from: fromRelative, to: toRelative, message: src.error || "Invalid source path." };
  }
  if (!dst.ok || !dst.relativePath) {
    return { ok: false, from: fromRelative, to: toRelative, message: dst.error || "Invalid destination path." };
  }
  if (!fs.existsSync(src.absolutePath)) {
    return { ok: false, from: src.relativePath, to: dst.relativePath, message: `"${src.relativePath}" does not exist.` };
  }
  try {
    let finalDest = dst.absolutePath;
    if (fs.existsSync(finalDest) && fs.statSync(finalDest).isDirectory()) {
      finalDest = path.join(finalDest, path.basename(src.absolutePath));
    } else {
      fs.mkdirSync(path.dirname(finalDest), { recursive: true });
    }
    fs.renameSync(src.absolutePath, finalDest);
    const finalRel = path.relative(src.root, finalDest).replace(/\\/g, "/");
    return {
      ok: true,
      from: src.relativePath,
      to: finalRel,
      message: `Moved "${src.relativePath}" to "${finalRel}".`,
    };
  } catch (err) {
    return {
      ok: false,
      from: src.relativePath,
      to: dst.relativePath,
      message: `Could not move file: ${err instanceof Error ? err.message : "error"}.`,
    };
  }
}

export function writeWorkspaceTextFile(
  relativePath: string,
  content: string
): { ok: boolean; relativePath: string; absolutePath?: string; message: string } {
  const check = resolveInsideWorkspace(relativePath);
  if (!check.ok || !check.relativePath) {
    return {
      ok: false,
      relativePath: check.relativePath,
      message: check.error || "Please provide a valid file name inside the Maverick workspace.",
    };
  }
  try {
    fs.mkdirSync(path.dirname(check.absolutePath), { recursive: true });
    fs.writeFileSync(check.absolutePath, content, "utf8");
    return {
      ok: true,
      relativePath: check.relativePath,
      absolutePath: check.absolutePath,
      message: `Saved "${check.relativePath}" inside your Maverick workspace.`,
    };
  } catch (err) {
    return {
      ok: false,
      relativePath: check.relativePath,
      message: `Could not save file: ${err instanceof Error ? err.message : "error"}.`,
    };
  }
}

function purgeExpiredDeleteTokens() {
  const now = Date.now();
  for (const [token, req] of pendingDeletes.entries()) {
    if (req.expiresAt <= now) pendingDeletes.delete(token);
  }
}

export function requestWorkspaceDelete(relativePath: string): {
  ok: boolean;
  pending?: PendingDeleteRequest;
  message: string;
} {
  purgeExpiredDeleteTokens();
  const check = resolveInsideWorkspace(relativePath);
  if (!check.ok) {
    return { ok: false, message: check.error || "Invalid path." };
  }
  if (!check.relativePath) {
    return { ok: false, message: "For safety, the root Maverick workspace folder cannot be deleted." };
  }
  if (!fs.existsSync(check.absolutePath)) {
    return { ok: false, message: `"${check.relativePath}" was not found inside your Maverick workspace.` };
  }

  const stat = fs.statSync(check.absolutePath);
  const now = Date.now();
  const token = `del-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const pending: PendingDeleteRequest = {
    token,
    relativePath: check.relativePath,
    name: path.basename(check.absolutePath),
    isDirectory: stat.isDirectory(),
    sizeBytes: stat.isDirectory() ? 0 : stat.size,
    createdAt: now,
    expiresAt: now + DELETE_TOKEN_TTL_MS,
  };
  pendingDeletes.set(token, pending);

  return {
    ok: true,
    pending,
    message: `Permission required: confirm deleting ${pending.isDirectory ? "folder" : "file"} "${pending.relativePath}" before I remove it.`,
  };
}

export function cancelWorkspaceDelete(token?: string): { ok: boolean; message: string } {
  purgeExpiredDeleteTokens();
  if (token) {
    pendingDeletes.delete(token);
  } else {
    pendingDeletes.clear();
  }
  return { ok: true, message: "Deletion cancelled. Nothing was removed." };
}

function sendToWindowsRecycleBin(targetPath: string, isDirectory: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const escaped = targetPath.replace(/'/g, "''");
    const cmd = isDirectory
      ? `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('${escaped}','OnlyErrorDialogs','SendToRecycleBin')`
      : `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${escaped}','OnlyErrorDialogs','SendToRecycleBin')`;
    const ps = path.join(
      process.env.SystemRoot || process.env.WINDIR || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe"
    );
    try {
      const child = spawn(ps, ["-NoProfile", "-NonInteractive", "-Command", cmd], {
        stdio: "ignore",
        windowsHide: true,
      });
      child.on("close", (code) => resolve(code === 0));
      child.on("error", () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

export async function confirmWorkspaceDelete(token: string): Promise<{
  ok: boolean;
  deletedPath?: string;
  sentToRecycleBin?: boolean;
  message: string;
}> {
  purgeExpiredDeleteTokens();
  const pending = pendingDeletes.get(token);
  if (!pending) {
    return {
      ok: false,
      message: "Delete confirmation expired or was not requested. Nothing was deleted.",
    };
  }
  pendingDeletes.delete(token);

  const check = resolveInsideWorkspace(pending.relativePath);
  if (!check.ok || !check.relativePath) {
    return { ok: false, message: "Safety check blocked deletion outside the Maverick workspace." };
  }
  if (!fs.existsSync(check.absolutePath)) {
    return { ok: false, message: `"${pending.relativePath}" no longer exists.` };
  }

  if (process.platform === "win32") {
    const recycled = await sendToWindowsRecycleBin(check.absolutePath, pending.isDirectory);
    if (recycled) {
      return {
        ok: true,
        deletedPath: pending.relativePath,
        sentToRecycleBin: true,
        message: `Moved "${pending.relativePath}" to the Windows Recycle Bin.`,
      };
    }
  }

  try {
    if (pending.isDirectory) {
      fs.rmSync(check.absolutePath, { recursive: true, force: true });
    } else {
      fs.unlinkSync(check.absolutePath);
    }
    return {
      ok: true,
      deletedPath: pending.relativePath,
      sentToRecycleBin: false,
      message: `Deleted "${pending.relativePath}" from your Maverick workspace.`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `Could not delete "${pending.relativePath}": ${err instanceof Error ? err.message : "error"}.`,
    };
  }
}

export function getPendingDeletes(): PendingDeleteRequest[] {
  purgeExpiredDeleteTokens();
  return [...pendingDeletes.values()];
}
