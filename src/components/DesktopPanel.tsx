import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Download,
  Info,
  Loader2,
  Monitor,
  RefreshCw,
  X,
} from "lucide-react";
import type {
  DesktopActionLog,
  DesktopStatus,
  DesktopUpdateStatus,
} from "../types";

interface DesktopPanelProps {
  open: boolean;
  status: DesktopStatus | null;
  actions: DesktopActionLog[];
  onClose: () => void;
}

const EXAMPLE_COMMANDS = [
  "Open Spotify",
  "Launch VS Code",
  "Pause the music",
  "Turn the volume up",
  "Open Chrome",
  "Open github.com",
];

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function platformLabel(platform?: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return "Desktop";
}

function describeUpdateStatus(update: DesktopUpdateStatus): string {
  switch (update.status) {
    case "checking":
      return "Checking for updates…";
    case "available":
      return update.nextVersion
        ? `Version ${update.nextVersion} is available. Downloading…`
        : "An update is available. Downloading…";
    case "downloading":
      return typeof update.percent === "number"
        ? `Downloading update (${update.percent}%)…`
        : "Downloading update…";
    case "downloaded":
      return update.nextVersion
        ? `Version ${update.nextVersion} is ready to install.`
        : "Update downloaded and ready to install.";
    case "up-to-date":
      return "You are on the latest version.";
    case "dev":
      return (
        update.message ||
        "Automatic updates run in the packaged desktop installer."
      );
    case "error":
      return update.message || "Unable to check for updates right now.";
    default:
      return "Updates install automatically in the desktop app via GitHub Releases.";
  }
}

export function DesktopPanel({
  open,
  status,
  actions,
  onClose,
}: DesktopPanelProps) {
  const bridge =
    typeof window !== "undefined" ? window.maverickDesktop : undefined;
  const isElectron = Boolean(bridge?.isDesktopApp);

  const [appVersion, setAppVersion] = useState("1.0.0");
  const [updateState, setUpdateState] = useState<DesktopUpdateStatus>({
    status: "idle",
  });

  useEffect(() => {
    if (!bridge?.isDesktopApp) return;
    let active = true;
    bridge
      .getVersion()
      .then((version) => {
        if (active && version) setAppVersion(version);
      })
      .catch(() => {});
    const unsubscribe = bridge.onUpdateStatus((payload) => {
      if (active && payload) {
        setUpdateState(payload);
        if (payload.version) setAppVersion(payload.version);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  if (!open) return null;

  const isLocal = Boolean(status?.desktopMode);
  const isBusy =
    updateState.status === "checking" || updateState.status === "downloading";

  const handleCheckUpdates = () => {
    if (!bridge) return;
    setUpdateState((prev) => ({ ...prev, status: "checking" }));
    void bridge
      .checkForUpdates()
      .then((res) => {
        if (res && "status" in res && res.status) {
          setUpdateState(res);
        }
      })
      .catch(() => {
        setUpdateState({
          status: "error",
          version: appVersion,
          message: "Unable to check for updates right now.",
        });
      });
  };

  const handleInstallUpdate = () => {
    if (!bridge) return;
    void bridge.installUpdate();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="desktop-panel-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl max-h-[85dvh] flex flex-col rounded-2xl bg-[#0C121E] border border-[#1B283F] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 px-6 py-5 border-b border-[#1B283F] shrink-0">
          <div>
            <div className="flex items-center gap-2.5">
              <Monitor className="w-4 h-4 text-[#60B8FF]" />
              <h2
                id="desktop-panel-title"
                className="font-display text-lg font-semibold text-[#EAF2FB] tracking-tight"
              >
                Desktop Control
              </h2>
            </div>
            <p className="mt-1 text-sm text-[#8EA3BE]">
              {isLocal
                ? `Connected to ${platformLabel(status?.platform)} · Voice commands control your allowed apps.`
                : "Running in web preview · Install the packaged desktop app to launch apps on your computer."}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close desktop control panel"
            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#142035] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto quiet-scroll px-6 py-5 space-y-6">
          {/* App version & automatic updater */}
          <section className="space-y-3 pb-5 border-b border-[#1B283F]/75">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h3 className="font-display text-sm font-semibold text-[#EAF2FB]">
                  Automatic updates
                </h3>
                <p className="mt-0.5 font-mono tabular-nums text-xs text-[#5D728F]">
                  Version {appVersion}
                </p>
              </div>

              {isElectron ? (
                updateState.status === "downloaded" ? (
                  <button
                    type="button"
                    onClick={handleInstallUpdate}
                    className="min-h-[38px] px-4 rounded-full bg-[#EAF2FB] text-[#060A12] hover:bg-[#60B8FF] text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Restart &amp; install
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleCheckUpdates}
                    disabled={isBusy}
                    className="min-h-[38px] px-4 rounded-full bg-[#111A2B] border border-[#253654] text-xs font-medium text-[#EAF2FB] hover:border-[#34507C] disabled:opacity-60 inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    {isBusy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#60B8FF]" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5 text-[#8EA3BE]" />
                    )}
                    {updateState.status === "checking"
                      ? "Checking…"
                      : "Check for updates"}
                  </button>
                )
              ) : (
                <span className="text-xs text-[#5D728F] whitespace-nowrap">
                  Desktop app only
                </span>
              )}
            </div>

            <p className="text-sm text-[#8EA3BE] leading-relaxed">
              {isElectron
                ? describeUpdateStatus(updateState)
                : "In web preview, updates happen automatically when you reload. In the packaged desktop installer, Maverick checks GitHub Releases on launch and downloads updates in the background."}
            </p>
          </section>

          {/* Local installation instructions when running in web preview */}
          {!isLocal && (
            <section className="space-y-2.5">
              <h3 className="font-display text-sm font-semibold text-[#EAF2FB]">
                Install as a fullscreen desktop app
              </h3>
              <ol className="space-y-2 text-sm text-[#B4C4DA] leading-relaxed">
                <li>
                  1. Sync or push this project to your GitHub repository.
                </li>
                <li>
                  2. Push a version tag like{" "}
                  <span className="font-mono text-xs text-[#7EC8FF]">v1.0.0</span>{" "}
                  (or run the desktop workflow manually) to build the Windows, macOS, and Linux installers automatically.
                </li>
                <li>
                  3. Or build locally: run{" "}
                  <span className="font-mono text-xs text-[#7EC8FF]">npm install &amp;&amp; npm run build</span>, then in{" "}
                  <span className="font-mono text-xs text-[#7EC8FF]">desktop/</span> run{" "}
                  <span className="font-mono text-xs text-[#7EC8FF]">npm install &amp;&amp; npm run dist:win</span>{" "}
                  (or <span className="font-mono text-xs text-[#7EC8FF]">dist:mac</span> /{" "}
                  <span className="font-mono text-xs text-[#7EC8FF]">dist:linux</span>).
                </li>
              </ol>
              <p className="text-xs text-[#5D728F] leading-relaxed">
                Summon Maverick anytime over other apps with{" "}
                <span className="text-[#EAF2FB]">Cmd/Ctrl + Shift + M</span>.
                App control stays strictly limited to{" "}
                <span className="font-mono">desktop/apps.config.json</span>.
              </p>
            </section>
          )}

          {/* Voice command examples */}
          <section className="space-y-2.5">
            <h3 className="font-display text-sm font-semibold text-[#EAF2FB]">
              Voice commands
            </h3>
            <p className="text-sm text-[#8EA3BE] leading-relaxed">
              {EXAMPLE_COMMANDS.join(" · ")}
            </p>
          </section>

          {/* Allowlisted applications */}
          {status?.apps && status.apps.length > 0 && (
            <section className="space-y-2.5">
              <h3 className="font-display text-sm font-semibold text-[#EAF2FB]">
                Allowed applications
              </h3>
              <div className="divide-y divide-[#1B283F]/75 border-t border-b border-[#1B283F]/75">
                {status.apps.map((app) => (
                  <div
                    key={app.id}
                    className="flex items-center justify-between gap-4 py-2.5 text-sm"
                  >
                    <span className="text-[#EAF2FB]">{app.name}</span>
                    <span className="text-xs text-[#5D728F]">{app.category}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Recent session command log */}
          {actions.length > 0 && (
            <section className="space-y-2.5">
              <h3 className="font-display text-sm font-semibold text-[#EAF2FB]">
                Recent commands
              </h3>
              <div className="space-y-2.5">
                {actions.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-start gap-2.5 text-sm"
                  >
                    {item.executed ? (
                      <CheckCircle2 className="w-4 h-4 text-[#60B8FF] shrink-0 mt-0.5" />
                    ) : (
                      <Info className="w-4 h-4 text-[#8EA3BE] shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="text-[#EAF2FB] leading-snug">
                        {item.message}
                      </p>
                      <p className="mt-0.5 font-mono tabular-nums text-[11px] text-[#5D728F]">
                        {formatTime(item.timestamp)}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        <div className="px-6 py-4 border-t border-[#1B283F] flex justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] px-5 rounded-full bg-[#111A2B] border border-[#253654] text-sm font-medium text-[#EAF2FB] hover:border-[#34507C] transition-colors cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
