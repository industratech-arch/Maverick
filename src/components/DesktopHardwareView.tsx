import { useEffect, useState } from "react";
import {
  Cpu,
  Download,
  FolderOpen,
  Lock,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
} from "lucide-react";
import type {
  DesktopAppInfo,
  DesktopStatus,
  DesktopUpdateStatus,
  HardwareDevice,
} from "../types";

interface DesktopHardwareViewProps {
  status: DesktopStatus | null;
  devices: HardwareDevice[];
  onAddDevice: (device: HardwareDevice) => void;
  onRemoveDevice: (id: string) => void;
  onLaunchApp: (appName: string) => Promise<void>;
  onWindowAction: (action: "lock" | "open_documents") => Promise<void>;
  onTriggerDevice: (device: HardwareDevice) => Promise<void>;
}

export function DesktopHardwareView({
  status,
  devices,
  onAddDevice,
  onRemoveDevice,
  onLaunchApp,
  onWindowAction,
  onTriggerDevice,
}: DesktopHardwareViewProps) {
  const bridge =
    typeof window !== "undefined" ? window.maverickDesktop : undefined;
  const isElectron = Boolean(bridge?.isDesktopApp);

  const [filter, setFilter] = useState("");
  const [appVersion, setAppVersion] = useState("1.1.0");
  const [updateState, setUpdateState] = useState<DesktopUpdateStatus>({
    status: "idle",
  });

  const [devName, setDevName] = useState("");
  const [devUrl, setDevUrl] = useState("http://192.168.1.50/led?state=on");
  const [devMethod, setDevMethod] = useState<"GET" | "POST">("GET");

  useEffect(() => {
    if (!bridge?.isDesktopApp) return;
    let active = true;
    bridge
      .getVersion()
      .then((v) => {
        if (active && v) setAppVersion(v);
      })
      .catch(() => {});
    const unsub = bridge.onUpdateStatus((payload) => {
      if (active && payload) {
        setUpdateState(payload);
        if (payload.version) setAppVersion(payload.version);
      }
    });
    return () => {
      active = false;
      unsub();
    };
  }, [bridge]);

  const apps: DesktopAppInfo[] = (status?.apps ?? []).filter((a) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    return (
      a.name.toLowerCase().includes(q) || a.category.toLowerCase().includes(q)
    );
  });

  const handleCheckUpdates = () => {
    if (!bridge) return;
    setUpdateState((prev) => ({ ...prev, status: "checking" }));
    void bridge
      .checkForUpdates()
      .then((res) => {
        if (res && "status" in res && res.status) setUpdateState(res);
      })
      .catch(() =>
        setUpdateState({
          status: "error",
          version: appVersion,
          message: "Unable to check for updates right now.",
        })
      );
  };

  return (
    <div className="h-full min-h-0 flex flex-col gap-5 px-5 lg:px-8 py-5 overflow-y-auto quiet-scroll">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1B283F] pb-4 shrink-0">
        <div>
          <h2 className="font-display text-xl font-semibold text-[#EAF2FB] tracking-tight">
            Desktop &amp; Hardware Control
          </h2>
          <p className="mt-0.5 text-sm text-[#8EA3BE]">
            {status?.desktopMode
              ? "Auto-scanned apps, quick PC controls, local Raspberry Pi / ESP32 devices, and auto-updates."
              : "Web preview mode · Install Maverick Desktop to launch apps and control LAN hardware directly."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void onWindowAction("open_documents")}
            className="min-h-[38px] px-3.5 rounded-lg bg-[#0A101B] border border-[#1B283F] text-xs font-medium text-[#EAF2FB] hover:border-[#3B9EFF] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5 text-[#60B8FF]" />
            Projects folder
          </button>
          <button
            type="button"
            onClick={() => void onWindowAction("lock")}
            className="min-h-[38px] px-3.5 rounded-lg bg-[#0A101B] border border-[#1B283F] text-xs font-medium text-[#EAF2FB] hover:border-[#3B9EFF] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Lock className="w-3.5 h-3.5 text-[#8EA3BE]" />
            Lock PC
          </button>
          {isElectron && bridge?.openConfigFile && (
            <button
              type="button"
              onClick={() => void bridge.openConfigFile?.()}
              className="min-h-[38px] px-3.5 rounded-lg bg-[#0A101B] border border-[#1B283F] text-xs font-medium text-[#EAF2FB] hover:border-[#3B9EFF] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Settings className="w-3.5 h-3.5 text-[#8EA3BE]" />
              Open .env
            </button>
          )}
        </div>
      </div>

      {/* Updates Banner */}
      <section className="rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] p-5 flex flex-wrap items-center justify-between gap-4 shrink-0">
        <div>
          <h3 className="font-display text-sm font-semibold text-[#EAF2FB]">
            Maverick Desktop · Version {appVersion}
          </h3>
          <p className="mt-1 text-xs text-[#8EA3BE]">
            {isElectron
              ? updateState.status === "downloaded"
                ? `Update ${updateState.nextVersion || ""} is ready to install.`
                : updateState.status === "checking"
                ? "Checking GitHub Releases for updates…"
                : updateState.status === "downloading"
                ? `Downloading update (${updateState.percent ?? 0}%)…`
                : updateState.status === "up-to-date"
                ? "You are on the latest version."
                : updateState.message ||
                  "Automatic updates check GitHub Releases on launch."
              : "In the packaged Windows app, updates download automatically from GitHub Releases."}
          </p>
        </div>

        {isElectron &&
          (updateState.status === "downloaded" ? (
            <button
              type="button"
              onClick={() => void bridge?.installUpdate()}
              className="min-h-[38px] px-4 rounded-xl bg-[#EAF2FB] text-[#060A12] hover:bg-[#60B8FF] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Restart &amp; install
            </button>
          ) : (
            <button
              type="button"
              disabled={
                updateState.status === "checking" ||
                updateState.status === "downloading"
              }
              onClick={handleCheckUpdates}
              className="min-h-[38px] px-4 rounded-xl bg-[#111A2B] border border-[#243552] text-xs font-medium text-[#EAF2FB] hover:border-[#3B9EFF] disabled:opacity-60 inline-flex items-center gap-1.5 cursor-pointer"
            >
              {updateState.status === "checking" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#60B8FF]" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5 text-[#8EA3BE]" />
              )}
              Check for updates
            </button>
          ))}
      </section>

      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px] gap-6 min-h-0 flex-1">
        {/* Installed Apps Grid */}
        <section className="rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] p-5 flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="font-display text-sm font-semibold text-[#EAF2FB]">
              Applications ({apps.length})
            </h3>
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-[#5D728F] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter installed apps…"
                className="w-full min-h-[36px] pl-8 pr-3 rounded-lg bg-[#060A12] border border-[#1B283F] text-xs text-[#EAF2FB] placeholder:text-[#5D728F] focus:outline-none focus:border-[#3B9EFF]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5 max-h-[420px] overflow-y-auto quiet-scroll pr-1">
            {apps.map((app) => (
              <button
                key={app.id}
                type="button"
                onClick={() => void onLaunchApp(app.name)}
                className="min-h-[54px] px-3.5 py-2.5 rounded-xl bg-[#060A12] border border-[#1B283F] hover:border-[#3B9EFF]/70 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer group"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-[#EAF2FB] truncate">
                    {app.name}
                  </p>
                  <p className="text-[11px] text-[#5D728F]">{app.category}</p>
                </div>
                <Play className="w-3.5 h-3.5 text-[#5D728F] group-hover:text-[#60B8FF] shrink-0" />
              </button>
            ))}
          </div>
        </section>

        {/* Local Hardware / Raspberry Pi / ESP32 */}
        <section className="rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] p-5 flex flex-col gap-4 h-fit">
          <div>
            <div className="flex items-center gap-2">
              <Cpu className="w-4 h-4 text-[#60B8FF]" />
              <h3 className="font-display text-sm font-semibold text-[#EAF2FB]">
                Local Hardware &amp; Pi Nodes
              </h3>
            </div>
            <p className="mt-1 text-xs text-[#5D728F] leading-relaxed">
              Add private LAN endpoints (192.168.x.x, 10.x.x.x, or .local) for relays, LEDs, Raspberry Pi, or ESP32 boards.
            </p>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!devName.trim() || !devUrl.trim()) return;
              onAddDevice({
                id: `hw-${Date.now()}`,
                name: devName.trim(),
                url: devUrl.trim(),
                method: devMethod,
              });
              setDevName("");
            }}
            className="space-y-2.5"
          >
            <input
              type="text"
              value={devName}
              onChange={(e) => setDevName(e.target.value)}
              placeholder="Device name (e.g. Bench Light On)"
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#060A12] border border-[#1B283F] text-xs text-[#EAF2FB] focus:outline-none focus:border-[#3B9EFF]"
            />
            <div className="flex gap-2">
              <input
                type="text"
                value={devUrl}
                onChange={(e) => setDevUrl(e.target.value)}
                placeholder="http://192.168.1.50/on"
                className="flex-1 min-h-[38px] px-3 rounded-lg bg-[#060A12] border border-[#1B283F] font-mono text-xs text-[#EAF2FB] focus:outline-none focus:border-[#3B9EFF]"
              />
              <select
                value={devMethod}
                onChange={(e) =>
                  setDevMethod(e.target.value === "POST" ? "POST" : "GET")
                }
                className="min-h-[38px] px-2 rounded-lg bg-[#060A12] border border-[#1B283F] font-mono text-xs text-[#EAF2FB]"
              >
                <option value="GET">GET</option>
                <option value="POST">POST</option>
              </select>
            </div>
            <button
              type="submit"
              className="w-full min-h-[38px] rounded-lg bg-[#111A2B] border border-[#243552] text-xs font-medium text-[#EAF2FB] hover:border-[#3B9EFF] inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Add LAN device
            </button>
          </form>

          {devices.length > 0 && (
            <div className="divide-y divide-[#1B283F]/75 border-t border-[#1B283F]/75 pt-2">
              {devices.map((dev) => (
                <div
                  key={dev.id}
                  className="py-2.5 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-[#EAF2FB] truncate">{dev.name}</p>
                    <p className="font-mono text-[10px] text-[#5D728F] truncate">
                      {dev.method} · {dev.url}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void onTriggerDevice(dev)}
                      className="min-h-[32px] px-2.5 rounded-lg bg-[#122238] border border-[#3B9EFF]/50 text-xs text-[#EAF2FB] hover:bg-[#193050] cursor-pointer"
                    >
                      Run
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemoveDevice(dev.id)}
                      aria-label={`Remove ${dev.name}`}
                      className="min-w-[32px] min-h-[32px] rounded-lg text-[#5D728F] hover:text-[#F0A097] hover:bg-[#24161A] inline-flex items-center justify-center cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
