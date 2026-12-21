import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, Lock, ShieldCheck, X } from "lucide-react";

interface AccessLockScreenProps {
  mode: "loading" | "setup" | "locked";
  appVersion: string | null;
  minLength: number;
  isElectron: boolean;
  onUnlocked: (token: string) => void;
  onCloseApp?: () => void;
}

export function AccessLockScreen({
  mode,
  appVersion,
  minLength,
  isElectron,
  onUnlocked,
  onCloseApp,
}: AccessLockScreenProps) {
  const [passcode, setPasscode] = useState("");
  const [confirmPasscode, setConfirmPasscode] = useState("");
  const [showCode, setShowCode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (mode !== "loading") {
      inputRef.current?.focus();
    }
  }, [mode]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || cooldown > 0) return;
    setError(null);

    const clean = passcode.trim();
    if (!clean) {
      setError("Enter your access code.");
      return;
    }

    if (mode === "setup") {
      if (clean.length < minLength) {
        setError(`Access code must be at least ${minLength} characters.`);
        return;
      }
      if (clean !== confirmPasscode.trim()) {
        setError("Access codes do not match.");
        return;
      }
    }

    setSubmitting(true);
    try {
      const endpoint = mode === "setup" ? "/api/auth/setup" : "/api/auth/unlock";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: clean }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        token?: string;
        retryAfterSeconds?: number;
        message?: string;
      };

      if (!res.ok || !data.ok || !data.token) {
        if (typeof data.retryAfterSeconds === "number" && data.retryAfterSeconds > 0) {
          setCooldown(data.retryAfterSeconds);
        }
        setError(data.message || "Access denied.");
        setPasscode("");
        if (mode === "setup") setConfirmPasscode("");
        inputRef.current?.focus();
        return;
      }

      setPasscode("");
      setConfirmPasscode("");
      onUnlocked(data.token);
    } catch {
      setError("Could not reach Maverick security service.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative h-dvh w-screen overflow-hidden bg-[#020508] text-[#E4F3FC] flex items-center justify-center p-6 select-none">
      {/* Still bright-red standby ambience */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            "radial-gradient(ellipse 68% 58% at 50% 50%, rgba(255,59,48,0.14) 0%, rgba(255,59,48,0.03) 48%, rgba(2,5,8,1) 82%)",
        }}
      />

      {isElectron && onCloseApp && (
        <button
          type="button"
          onClick={onCloseApp}
          aria-label="Close Maverick"
          title="Close Maverick"
          className="absolute top-5 right-5 z-20 w-8 h-8 inline-flex items-center justify-center text-[#A86B68] hover:text-[#FFE4E1] transition-colors cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      )}

      <section
        aria-label={mode === "setup" ? "Set Maverick access code" : "Maverick access lock"}
        className="relative z-10 w-[min(420px,92vw)] px-7 py-7 hud-frame hud-frame-standby"
      >
        <div className="flex items-center justify-between pb-4 mb-5 border-b border-[#FF3B30]/35">
          <div>
            <p className="font-mono text-[10px] tracking-[0.26em] text-[#FF857D] uppercase">
              MAVERICK SECURITY
            </p>
            <h1 className="mt-1 font-display text-xl font-semibold tracking-tight text-[#EAF5FC]">
              {mode === "loading"
                ? "Checking Access..."
                : mode === "setup"
                ? "Set Access Code"
                : "Access Locked"}
            </h1>
          </div>
          <div className="w-10 h-10 border border-[#FF3B30]/55 bg-[#2A0E0D] flex items-center justify-center text-[#FF6B61]">
            {mode === "setup" ? (
              <ShieldCheck className="w-5 h-5" />
            ) : (
              <Lock className="w-5 h-5" />
            )}
          </div>
        </div>

        {mode === "loading" ? (
          <p className="font-mono text-[11px] tracking-[0.18em] text-[#FF9F99] uppercase py-4">
            VERIFYING UNIT STATUS
          </p>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <p className="text-sm text-[#B7CFD9] leading-relaxed">
              {mode === "setup"
                ? `Create a private access code (at least ${minLength} characters) to lock this Maverick unit before use.`
                : "Enter your private access code to unlock Maverick."}
            </p>

            <div className="space-y-1.5">
              <label
                htmlFor="maverick-passcode"
                className="block font-mono text-[10px] tracking-[0.2em] text-[#FF857D] uppercase"
              >
                {mode === "setup" ? "NEW ACCESS CODE" : "ACCESS CODE"}
              </label>
              <div className="relative flex items-center">
                <input
                  ref={inputRef}
                  id="maverick-passcode"
                  type={showCode ? "text" : "password"}
                  autoComplete={mode === "setup" ? "new-password" : "current-password"}
                  value={passcode}
                  onChange={(e) => setPasscode(e.target.value)}
                  disabled={submitting || cooldown > 0}
                  placeholder={mode === "setup" ? `Minimum ${minLength} characters` : "Enter code"}
                  className="w-full bg-[#070E16] border border-[#FF3B30]/45 focus:border-[#FF5B52] focus:outline-none px-3.5 py-2.5 pr-10 font-mono text-sm tracking-[0.16em] text-[#EAF5FC] placeholder:text-[#5F7B8A] disabled:opacity-50"
                />
                <button
                  type="button"
                  onClick={() => setShowCode((s) => !s)}
                  aria-label={showCode ? "Hide access code" : "Show access code"}
                  className="absolute right-2.5 text-[#9B7E7C] hover:text-[#FFE4E1] transition-colors cursor-pointer"
                >
                  {showCode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {mode === "setup" && (
              <div className="space-y-1.5">
                <label
                  htmlFor="maverick-passcode-confirm"
                  className="block font-mono text-[10px] tracking-[0.2em] text-[#FF857D] uppercase"
                >
                  CONFIRM ACCESS CODE
                </label>
                <input
                  id="maverick-passcode-confirm"
                  type={showCode ? "text" : "password"}
                  autoComplete="new-password"
                  value={confirmPasscode}
                  onChange={(e) => setConfirmPasscode(e.target.value)}
                  disabled={submitting}
                  placeholder="Re-enter code"
                  className="w-full bg-[#070E16] border border-[#FF3B30]/45 focus:border-[#FF5B52] focus:outline-none px-3.5 py-2.5 font-mono text-sm tracking-[0.16em] text-[#EAF5FC] placeholder:text-[#5F7B8A] disabled:opacity-50"
                />
              </div>
            )}

            {error && (
              <p
                role="alert"
                className="font-mono text-[10px] tracking-[0.14em] uppercase text-[#FF857D] bg-[#2D0F0F]/80 border border-[#FF3B30]/45 px-3 py-2"
              >
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting || cooldown > 0}
              className="w-full py-2.5 font-mono text-[11px] tracking-[0.22em] uppercase border border-[#FF3B30]/80 bg-[#3A1110] text-[#FFE8E6] hover:bg-[#4F1716] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors"
            >
              {cooldown > 0
                ? `LOCKED · WAIT ${cooldown}S`
                : submitting
                ? "VERIFYING..."
                : mode === "setup"
                ? "ACTIVATE ACCESS LOCK"
                : "UNLOCK MAVERICK"}
            </button>
          </form>
        )}

        <div className="mt-5 pt-3 border-t border-[#FF3B30]/20 flex items-center justify-between font-mono text-[9px] tracking-[0.18em] text-[#7A98A8] uppercase">
          <span>PROTECTED UNIT</span>
          <span>{appVersion ? `V${appVersion}` : "STANDBY"}</span>
        </div>
      </section>
    </div>
  );
}
