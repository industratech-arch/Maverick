import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

export type LockSource = "env_plain" | "env_hash" | "build_hash" | "claimed" | "none";

interface StoredScryptRecord {
  version: 1;
  saltHex: string;
  hashHex: string;
  createdAt: number;
}

interface SessionEntry {
  createdAt: number;
  expiresAt: number;
}

interface FailureRecord {
  attempts: number;
  lockedUntil: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const MAX_FREE_ATTEMPTS = 5;
const BASE_LOCKOUT_MS = 30_000;
const MAX_LOCKOUT_MS = 5 * 60 * 1000;
const MIN_PASSCODE_LEN = 6;
const MAX_PASSCODE_LEN = 128;

const sessions = new Map<string, SessionEntry>();
const failureByClient = new Map<string, FailureRecord>();

function getRootDir(): string {
  return process.env.MAVERICK_ROOT_DIR
    ? path.resolve(process.env.MAVERICK_ROOT_DIR)
    : process.cwd();
}

function getBuildHashFilePath(): string {
  return path.join(getRootDir(), "desktop", "access-lock.hash.json");
}

function getClaimedLockFilePath(): string {
  if (process.env.MAVERICK_ACCESS_LOCK_FILE?.trim()) {
    return path.resolve(process.env.MAVERICK_ACCESS_LOCK_FILE.trim());
  }
  return path.join(os.homedir(), ".maverick", "access-lock.json");
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function sha256Hex(value: string): string {
  return sha256Buffer(value).toString("hex");
}

function isValidHex(value: unknown, minBytes: number): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length < minBytes * 2 || trimmed.length % 2 !== 0) return false;
  return /^[0-9a-fA-F]+$/.test(trimmed);
}

export function createScryptRecord(passcode: string): StoredScryptRecord {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(passcode, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return {
    version: 1,
    saltHex: salt.toString("hex"),
    hashHex: hash.toString("hex"),
    createdAt: Date.now(),
  };
}

function verifyAgainstScrypt(
  passcode: string,
  saltHex: string,
  hashHex: string
): boolean {
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    if (salt.length < 8 || expected.length !== SCRYPT_KEYLEN) return false;
    const actual = crypto.scryptSync(passcode, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function parseScryptFile(filePath: string): StoredScryptRecord | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredScryptRecord>;
    if (
      parsed &&
      parsed.version === 1 &&
      isValidHex(parsed.saltHex, 16) &&
      isValidHex(parsed.hashHex, SCRYPT_KEYLEN)
    ) {
      return {
        version: 1,
        saltHex: parsed.saltHex,
        hashHex: parsed.hashHex,
        createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function parseEnvScryptHash(): { saltHex: string; hashHex: string } | null {
  const raw = process.env.MAVERICK_ACCESS_CODE_HASH?.trim() || "";
  if (!raw) return null;
  const parts = raw.split(":");
  if (parts.length !== 2) return null;
  const [saltHex, hashHex] = parts;
  if (!isValidHex(saltHex, 16) || !isValidHex(hashHex, SCRYPT_KEYLEN)) return null;
  return { saltHex, hashHex };
}

function resolveLockState(): {
  source: LockSource;
  plainEnv?: string;
  record?: { saltHex: string; hashHex: string };
} {
  const plainEnv = process.env.MAVERICK_ACCESS_CODE?.trim();
  if (plainEnv) {
    return { source: "env_plain", plainEnv };
  }

  const envHash = parseEnvScryptHash();
  if (envHash) {
    return { source: "env_hash", record: envHash };
  }

  const buildHash = parseScryptFile(getBuildHashFilePath());
  if (buildHash) {
    return { source: "build_hash", record: buildHash };
  }

  const claimed = parseScryptFile(getClaimedLockFilePath());
  if (claimed) {
    return { source: "claimed", record: claimed };
  }

  return { source: "none" };
}

function pruneExpiredSessions() {
  const now = Date.now();
  for (const [digest, entry] of sessions.entries()) {
    if (entry.expiresAt <= now) {
      sessions.delete(digest);
    }
  }
}

export function getAccessLockStatus(clientToken?: string | null): {
  configured: boolean;
  source: LockSource;
  authenticated: boolean;
  canChangePasscode: boolean;
  minLength: number;
} {
  const lock = resolveLockState();
  const authenticated = Boolean(clientToken && verifySessionToken(clientToken));
  return {
    configured: lock.source !== "none",
    source: lock.source,
    authenticated,
    canChangePasscode: lock.source === "claimed",
    minLength: MIN_PASSCODE_LEN,
  };
}

export function createSession(): { token: string; expiresAt: number } {
  pruneExpiredSessions();
  const token = crypto.randomBytes(32).toString("base64url");
  const digest = sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  sessions.set(digest, { createdAt: now, expiresAt });
  return { token, expiresAt };
}

export function verifySessionToken(token: string | undefined | null): boolean {
  if (!token || typeof token !== "string") return false;
  const clean = token.trim();
  if (clean.length < 16 || clean.length > 256) return false;
  pruneExpiredSessions();
  const digest = sha256Hex(clean);
  const entry = sessions.get(digest);
  if (!entry) return false;
  if (entry.expiresAt <= Date.now()) {
    sessions.delete(digest);
    return false;
  }
  return true;
}

export function revokeSessionToken(token: string | undefined | null): void {
  if (!token || typeof token !== "string") return;
  const digest = sha256Hex(token.trim());
  sessions.delete(digest);
}

export function revokeAllSessionsExcept(keepToken?: string | null): void {
  const keepDigest = keepToken ? sha256Hex(keepToken.trim()) : null;
  for (const digest of sessions.keys()) {
    if (!keepDigest || digest !== keepDigest) {
      sessions.delete(digest);
    }
  }
}

export function extractBearerToken(headerValue?: string | null): string | null {
  if (!headerValue || typeof headerValue !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  return match ? match[1].trim() : null;
}

function getLockoutRetrySeconds(clientKey: string): number {
  const now = Date.now();
  let maxUntil = 0;
  for (const key of [clientKey, "__global__"]) {
    const rec = failureByClient.get(key);
    if (rec && rec.lockedUntil > now && rec.lockedUntil > maxUntil) {
      maxUntil = rec.lockedUntil;
    }
  }
  return maxUntil > now ? Math.ceil((maxUntil - now) / 1000) : 0;
}

function recordFailure(clientKey: string, desktopMode: boolean): number {
  const now = Date.now();
  const keys = desktopMode ? [clientKey, "__global__"] : [clientKey];
  let retrySeconds = 0;
  for (const key of keys) {
    const prev = failureByClient.get(key) || { attempts: 0, lockedUntil: 0 };
    const attempts = prev.attempts + 1;
    let lockedUntil = 0;
    if (attempts >= MAX_FREE_ATTEMPTS) {
      const exponent = Math.min(attempts - MAX_FREE_ATTEMPTS, 4);
      const duration = Math.min(BASE_LOCKOUT_MS * Math.pow(2, exponent), MAX_LOCKOUT_MS);
      lockedUntil = now + duration;
      retrySeconds = Math.max(retrySeconds, Math.ceil(duration / 1000));
    }
    failureByClient.set(key, { attempts, lockedUntil });
  }
  return retrySeconds;
}

function clearFailures(clientKey: string, desktopMode: boolean): void {
  failureByClient.delete(clientKey);
  if (desktopMode) {
    failureByClient.delete("__global__");
  }
}

function verifyAgainstCurrentLock(passcode: string): boolean {
  const lock = resolveLockState();
  if (lock.source === "env_plain" && lock.plainEnv) {
    const expected = sha256Buffer(lock.plainEnv);
    const actual = sha256Buffer(passcode);
    return crypto.timingSafeEqual(expected, actual);
  }
  if (
    (lock.source === "env_hash" ||
      lock.source === "build_hash" ||
      lock.source === "claimed") &&
    lock.record
  ) {
    return verifyAgainstScrypt(passcode, lock.record.saltHex, lock.record.hashHex);
  }
  return false;
}

export function validateNewPasscode(passcode: unknown): string | null {
  if (typeof passcode !== "string") return "Enter a valid passcode.";
  const trimmed = passcode.trim();
  if (trimmed.length < MIN_PASSCODE_LEN) {
    return `Access code must be at least ${MIN_PASSCODE_LEN} characters.`;
  }
  if (trimmed.length > MAX_PASSCODE_LEN) {
    return `Access code must be ${MAX_PASSCODE_LEN} characters or fewer.`;
  }
  return null;
}

export function setupInitialPasscode(passcode: string): {
  ok: boolean;
  status: number;
  message: string;
  token?: string;
  expiresAt?: number;
} {
  const current = resolveLockState();
  if (current.source !== "none") {
    return {
      ok: false,
      status: 403,
      message: "Access code is already configured for this unit.",
    };
  }
  const validationError = validateNewPasscode(passcode);
  if (validationError) {
    return { ok: false, status: 400, message: validationError };
  }

  const clean = passcode.trim();
  const record = createScryptRecord(clean);
  const filePath = getClaimedLockFilePath();

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // Exclusive atomic create prevents concurrent overwrite of first-run claim.
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      return {
        ok: false,
        status: 403,
        message: "Access code is already configured for this unit.",
      };
    }
    return {
      ok: false,
      status: 500,
      message: "Could not save access code configuration.",
    };
  }

  const session = createSession();
  return {
    ok: true,
    status: 200,
    message: "Access code activated.",
    token: session.token,
    expiresAt: session.expiresAt,
  };
}

export function unlockWithPasscode(
  passcode: string,
  clientKey: string,
  desktopMode: boolean
): {
  ok: boolean;
  status: number;
  lockedOut?: boolean;
  retryAfterSeconds?: number;
  remainingAttempts?: number;
  message: string;
  token?: string;
  expiresAt?: number;
} {
  const lock = resolveLockState();
  if (lock.source === "none") {
    return {
      ok: false,
      status: 409,
      message: "No access code has been configured yet. Complete initial setup.",
    };
  }

  const retrySeconds = getLockoutRetrySeconds(clientKey);
  if (retrySeconds > 0) {
    return {
      ok: false,
      status: 429,
      lockedOut: true,
      retryAfterSeconds: retrySeconds,
      message: `Too many invalid attempts. Locked for ${retrySeconds}s.`,
    };
  }

  const candidate = typeof passcode === "string" ? passcode.trim() : "";
  if (!candidate || !verifyAgainstCurrentLock(candidate)) {
    const newRetry = recordFailure(clientKey, desktopMode);
    if (newRetry > 0) {
      return {
        ok: false,
        status: 429,
        lockedOut: true,
        retryAfterSeconds: newRetry,
        message: `Access denied. Unit temporarily locked for ${newRetry}s.`,
      };
    }
    const prevAttempts = failureByClient.get(clientKey)?.attempts ?? 1;
    const remaining = Math.max(0, MAX_FREE_ATTEMPTS - prevAttempts);
    return {
      ok: false,
      status: 401,
      remainingAttempts: remaining,
      message:
        remaining > 0
          ? `Access denied. Invalid passcode (${remaining} attempt${remaining === 1 ? "" : "s"} remaining).`
          : "Access denied. Invalid passcode.",
    };
  }

  clearFailures(clientKey, desktopMode);
  const session = createSession();
  return {
    ok: true,
    status: 200,
    message: "Access granted.",
    token: session.token,
    expiresAt: session.expiresAt,
  };
}

export function changeClaimedPasscode(
  currentPasscode: string,
  nextPasscode: string,
  activeToken?: string | null
): {
  ok: boolean;
  status: number;
  message: string;
} {
  const lock = resolveLockState();
  if (lock.source !== "claimed") {
    return {
      ok: false,
      status: 403,
      message:
        lock.source === "none"
          ? "Set an initial access code first."
          : "Access code is managed by build/environment configuration.",
    };
  }

  if (!verifyAgainstCurrentLock(currentPasscode.trim())) {
    return { ok: false, status: 401, message: "Current access code is incorrect." };
  }

  const validationError = validateNewPasscode(nextPasscode);
  if (validationError) {
    return { ok: false, status: 400, message: validationError };
  }

  const filePath = getClaimedLockFilePath();
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const record = createScryptRecord(nextPasscode.trim());
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    return { ok: false, status: 500, message: "Could not update access code." };
  }

  revokeAllSessionsExcept(activeToken);
  return { ok: true, status: 200, message: "Access code updated." };
}
