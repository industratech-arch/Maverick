import { useCallback, useEffect, useRef, useState } from "react";
import { Download, ExternalLink, FileText, Folder, Lock, Trash2, X } from "lucide-react";
import { AccessLockScreen } from "./components/AccessLockScreen";
import { EngineeringInspectorDrawer } from "./components/EngineeringInspectorDrawer";
import { OfflineIndicator } from "./components/OfflineIndicator";
import { TranscriptDrawer } from "./components/TranscriptDrawer";
import { VoiceField } from "./components/VoiceField";
import { useLiveVoice } from "./hooks/useLiveVoice";
import { useUsageTracker } from "./hooks/useUsageTracker";
import {
  authFetch,
  clearAccessToken,
  getAccessToken,
  onAuthRequired,
  setAccessToken,
} from "./lib/auth";
import type {
  DashboardSnapshot,
  DesktopStatus,
  EngineeringChecklistItem,
  EngineeringWorkspaceSnapshot,
  FreecadArtifact,
  GoogleTaskRecord,
  KicadArtifact,
  PendingDeleteRequest,
  SearchEntry,
  SystemMetrics,
  WeatherData,
  WorkspaceConfig,
  WorkspaceEntry,
} from "./types";
import type { DesktopDisplaysState } from "./global";

type HudMode =
  | "standby"
  | "tasks"
  | "files"
  | "kicad"
  | "freecad"
  | "weather"
  | "intel"
  | "system"
  | "tokens";

const VALID_HUD_MODES = new Set<HudMode>([
  "standby",
  "tasks",
  "files",
  "kicad",
  "freecad",
  "weather",
  "intel",
  "system",
  "tokens",
]);

const CITY_STORAGE_KEY = "maverick_weather_city_v4";
const GOOGLE_TASKS_STORAGE_KEY = "maverick_google_tasks_v1";
const DEFAULT_CITY = "Durban";
const DEFAULT_TIMEZONE = "Africa/Johannesburg";

function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function safeHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h >= 24) {
    const d = Math.floor(h / 24);
    return `${d}D ${h % 24}H`;
  }
  return `${h}H ${m}M`;
}

function formatClock(
  date: Date,
  timeZone: string
): { time: string; period: string } {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).formatToParts(date);
    const hour = parts.find((p) => p.type === "hour")?.value ?? "12";
    const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
    const period = (parts.find((p) => p.type === "dayPeriod")?.value ?? "AM").toUpperCase();
    return { time: `${hour}:${minute}`, period };
  } catch {
    const hours24 = date.getHours();
    const period = hours24 >= 12 ? "PM" : "AM";
    const hours12 = hours24 % 12 || 12;
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return { time: `${hours12}:${minutes}`, period };
  }
}

function formatDateUpper(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
    })
      .format(date)
      .toUpperCase();
  } catch {
    return date
      .toLocaleDateString([], {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
      })
      .toUpperCase();
  }
}

function formatShortTime(timestamp: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(timestamp));
  } catch {
    const d = new Date(timestamp);
    return `${String(d.getHours()).padStart(2, "0")}:${String(
      d.getMinutes()
    ).padStart(2, "0")}`;
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function triggerDownload(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

type VisualTone = "standby" | "listening" | "speaking" | "thinking";

interface SegmentedBarProps {
  label: string;
  valuePct: number;
  tone: VisualTone;
}

function SegmentedBar({ label, valuePct, tone }: SegmentedBarProps) {
  const segments = 20;
  const clamped = Math.max(0, Math.min(100, Math.round(valuePct)));
  const activeCount = Math.round((clamped / 100) * segments);
  const activeClass =
    tone === "thinking"
      ? "bg-[#10B981]"
      : tone === "speaking"
      ? "bg-[#FACC15]"
      : tone === "standby"
      ? "bg-[#FF3B30]"
      : "bg-[#3B82F6]";
  const dimClass =
    tone === "thinking"
      ? "bg-[#09281E]"
      : tone === "speaking"
      ? "bg-[#2E2405]"
      : tone === "standby"
      ? "bg-[#2E0F0F]"
      : "bg-[#0D1E3D]";
  const labelClass =
    tone === "thinking"
      ? "text-[#6EE7B7]"
      : tone === "speaking"
      ? "text-[#FDE047]"
      : tone === "standby"
      ? "text-[#FF857D]"
      : "text-[#93C5FD]";

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between font-mono text-[10px] tracking-[0.14em] tabular-nums">
        <span className={labelClass}>{label}</span>
        <span className="text-[#D8EEFA]">{clamped}%</span>
      </div>
      <div
        className="grid gap-[2px]"
        style={{ gridTemplateColumns: `repeat(${segments}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: segments }).map((_, i) => (
          <span
            key={i}
            className={`h-[7px] transition-colors duration-200 ${
              i < activeCount ? activeClass : dimClass
            }`}
          />
        ))}
      </div>
    </div>
  );
}

export default function App() {
  const bridge =
    typeof window !== "undefined" ? window.maverickDesktop : undefined;
  const isElectron = Boolean(bridge?.isDesktopApp);

  const [hudMode, setHudMode] = useState<HudMode>("standby");
  const [globePreview, setGlobePreview] = useState<VisualTone | null>(null);
  const [selectedVoice, setSelectedVoice] = useState("Fenrir");
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [engineeringOpen, setEngineeringOpen] = useState(false);
  const [engineeringState, setEngineeringState] = useState<EngineeringWorkspaceSnapshot | null>(null);
  const [engineeringBusy, setEngineeringBusy] = useState<string | null>(null);
  const [engineeringFeedback, setEngineeringFeedback] = useState<{
    tone: "ok" | "warn" | "error";
    text: string;
  } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [desktopStatus, setDesktopStatus] = useState<DesktopStatus | null>(null);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [updateLabel, setUpdateLabel] = useState<string | null>(null);
  const [authPhase, setAuthPhase] = useState<"loading" | "setup" | "locked" | "unlocked">("loading");
  const [authMinLength, setAuthMinLength] = useState(6);

  const [now, setNow] = useState(() => new Date());
  const [city] = useState(() => {
    try {
      return window.localStorage.getItem(CITY_STORAGE_KEY) || DEFAULT_CITY;
    } catch {
      return DEFAULT_CITY;
    }
  });
  const [weather, setWeather] = useState<WeatherData | null>(null);
  const [systemMetrics, setSystemMetrics] = useState<SystemMetrics | null>(null);
  const [searches, setSearches] = useState<SearchEntry[]>([]);
  const [googleTasks, setGoogleTasks] = useState<GoogleTaskRecord[]>(() => {
    try {
      const raw = window.localStorage.getItem(GOOGLE_TASKS_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as GoogleTaskRecord[]).slice(0, 30) : [];
    } catch {
      return [];
    }
  });
  const [kicadArtifacts, setKicadArtifacts] = useState<KicadArtifact[]>([]);
  const [freecadArtifacts, setFreecadArtifacts] = useState<FreecadArtifact[]>([]);
  const [workspace, setWorkspace] = useState<WorkspaceConfig | null>(null);
  const [workspacePath, setWorkspacePath] = useState("");
  const [workspaceEntries, setWorkspaceEntries] = useState<WorkspaceEntry[]>([]);
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteRequest | null>(null);
  const [customFolderInput, setCustomFolderInput] = useState("");
  const [newFolderInput, setNewFolderInput] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [audioMeters, setAudioMeters] = useState({ mic: 0, out: 0 });
  const [displayState, setDisplayState] = useState<DesktopDisplaysState | null>(
    null
  );

  const usageTracker = useUsageTracker();

  const noticeTimerRef = useRef<number | null>(null);
  const showNotice = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice((cur) => (cur === message ? null : cur));
    }, 4500);
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const refreshAuthStatus = useCallback(async () => {
    try {
      const token = getAccessToken();
      const res = await fetch("/api/auth/status", {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
      if (!res.ok) {
        setAuthPhase("locked");
        return;
      }
      const data = (await res.json()) as {
        configured?: boolean;
        authenticated?: boolean;
        minLength?: number;
        appVersion?: string;
      };
      if (data.appVersion) {
        setAppVersion((prev) => prev || data.appVersion || null);
      }
      if (typeof data.minLength === "number" && data.minLength > 0) {
        setAuthMinLength(data.minLength);
      }
      if (!data.configured) {
        clearAccessToken();
        setAuthPhase("setup");
      } else if (data.authenticated) {
        setAuthPhase("unlocked");
      } else {
        clearAccessToken();
        setAuthPhase("locked");
      }
    } catch {
      setAuthPhase("locked");
    }
  }, []);

  useEffect(() => {
    void refreshAuthStatus();
  }, [refreshAuthStatus]);

  useEffect(() => {
    const offAuth = onAuthRequired(() => {
      setAuthPhase((prev) => (prev === "setup" ? "setup" : "locked"));
    });
    const offForceLock = bridge?.onForceLock
      ? bridge.onForceLock(() => {
          const token = getAccessToken();
          clearAccessToken();
          if (token) {
            void fetch("/api/auth/lock", {
              method: "POST",
              headers: { Authorization: `Bearer ${token}` },
            }).catch(() => {});
          }
          setAuthPhase("locked");
        })
      : undefined;
    return () => {
      offAuth();
      offForceLock?.();
    };
  }, [bridge]);

  const fetchWeather = useCallback(async (targetCity: string) => {
    try {
      const res = await authFetch(
        `/api/weather?city=${encodeURIComponent(targetCity.trim())}`
      );
      if (!res.ok) return;
      const data = (await res.json()) as WeatherData;
      setWeather(data);
    } catch {
      // Quietly retry on next interval.
    }
  }, []);

  useEffect(() => {
    if (authPhase !== "unlocked") return;
    void fetchWeather(city);
    const id = window.setInterval(() => void fetchWeather(city), 15 * 60_000);
    return () => window.clearInterval(id);
  }, [authPhase, city, fetchWeather]);

  useEffect(() => {
    if (authPhase !== "unlocked") return;
    let active = true;
    const loadSystem = () => {
      authFetch("/api/system/status")
        .then((res) => (res.ok ? res.json() : null))
        .then((data: SystemMetrics | null) => {
          if (active && data) setSystemMetrics(data);
        })
        .catch(() => {});
    };
    loadSystem();
    const id = window.setInterval(loadSystem, 8_000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [authPhase]);

  useEffect(() => {
    if (authPhase !== "unlocked") return;
    let active = true;
    authFetch("/api/desktop/status")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: DesktopStatus | null) => {
        if (active && data) {
          setDesktopStatus(data);
          if (data.appVersion) {
            setAppVersion((prev) => prev || data.appVersion || null);
          }
        }
      })
      .catch(() => {});

    authFetch("/api/google/tasks")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { tasks?: GoogleTaskRecord[] } | null) => {
        if (active && Array.isArray(data?.tasks)) {
          setGoogleTasks(data.tasks);
          try {
            window.localStorage.setItem(
              GOOGLE_TASKS_STORAGE_KEY,
              JSON.stringify(data.tasks)
            );
          } catch {
            // Ignore storage errors.
          }
        }
      })
      .catch(() => {});

    authFetch("/api/workspace")
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            config?: WorkspaceConfig;
            entries?: WorkspaceEntry[];
            pendingDeletes?: PendingDeleteRequest[];
          } | null
        ) => {
          if (!active || !data) return;
          if (data.config) {
            setWorkspace(data.config);
            setCustomFolderInput(data.config.rootPath);
          }
          if (Array.isArray(data.entries)) {
            setWorkspaceEntries(data.entries);
          }
          if (Array.isArray(data.pendingDeletes) && data.pendingDeletes.length > 0) {
            setPendingDelete(data.pendingDeletes[0]);
          }
        }
      )
      .catch(() => {});

    if (bridge?.getVersion) {
      void bridge
        .getVersion()
        .then((v) => {
          if (active && v) setAppVersion(v);
        })
        .catch(() => {});
    }

    const unsubscribe = bridge?.onUpdateStatus?.((payload) => {
      if (payload.version) {
        setAppVersion(payload.version);
      }
      if (payload.status === "checking") {
        setUpdateLabel("CHK...");
        showNotice(`CHECKING FOR UPDATES (v${payload.version ?? ""})...`);
      } else if (payload.status === "available") {
        setUpdateLabel(`→ ${payload.nextVersion ?? "NEW"}`);
        showNotice(`UPDATE v${payload.nextVersion ?? ""} FOUND`);
      } else if (payload.status === "downloading") {
        const pct = Math.round(payload.percent ?? 0);
        setUpdateLabel(`DL ${pct}%`);
        showNotice(`DOWNLOADING UPDATE ${pct}%`);
      } else if (payload.status === "downloaded") {
        setUpdateLabel("RESTART");
        showNotice(`UPDATE v${payload.nextVersion ?? ""} READY — RESTART TO APPLY`);
      } else if (payload.status === "up-to-date") {
        setUpdateLabel(null);
        showNotice(
          `MAVERICK v${payload.version ?? ""} IS UP TO DATE${
            payload.nextVersion ? ` (LATEST v${payload.nextVersion})` : ""
          }`
        );
      } else if (payload.status === "error") {
        setUpdateLabel("ERR");
        showNotice(payload.message || "UPDATE CHECK UNAVAILABLE");
      }
    });

    if (bridge?.getDisplays) {
      void bridge
        .getDisplays()
        .then((ds) => {
          if (active && ds) setDisplayState(ds);
        })
        .catch(() => {});
    }

    const unsubscribeDisplay = bridge?.onDisplayChange?.((payload) => {
      if (active) setDisplayState(payload);
    });

    return () => {
      active = false;
      unsubscribe?.();
      unsubscribeDisplay?.();
    };
  }, [bridge, showNotice]);

  const handleWeatherUpdate = useCallback((next: WeatherData) => {
    setWeather(next);
    try {
      window.localStorage.setItem(CITY_STORAGE_KEY, next.location);
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const handleSearchUpdate = useCallback(
    (entry: SearchEntry) => {
      setSearches((prev) => [entry, ...prev].slice(0, 12));
      showNotice(`INTEL · ${entry.query.slice(0, 48)}`);
    },
    [showNotice]
  );

  const handleGoogleTasksUpdate = useCallback((tasks: GoogleTaskRecord[]) => {
    setGoogleTasks(tasks);
    try {
      window.localStorage.setItem(GOOGLE_TASKS_STORAGE_KEY, JSON.stringify(tasks));
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const handleOpenGoogleTask = useCallback(
    async (task: GoogleTaskRecord, asPdf = false) => {
      try {
        const res = await authFetch("/api/google/tasks/open", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: task.id, asPdf }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          tasks?: GoogleTaskRecord[];
          message?: string;
        };
        if (Array.isArray(data.tasks)) {
          handleGoogleTasksUpdate(data.tasks);
        }
        showNotice(
          (
            data.message ||
            `${asPdf ? "PDF" : task.kind.toUpperCase()} · ${task.label}`
          ).toUpperCase()
        );
      } catch {
        showNotice("COULD NOT REOPEN GOOGLE TASK");
      }
    },
    [handleGoogleTasksUpdate, showNotice]
  );

  const handleClearGoogleTasks = useCallback(async () => {
    try {
      const res = await authFetch("/api/google/tasks", { method: "DELETE" });
      if (res.ok) {
        handleGoogleTasksUpdate([]);
        showNotice("GOOGLE TASK HISTORY CLEARED");
      }
    } catch {
      showNotice("COULD NOT CLEAR TASK HISTORY");
    }
  }, [handleGoogleTasksUpdate, showNotice]);

  const handleEngineeringArtifact = useCallback(
    (kind: "kicad" | "freecad", artifact: KicadArtifact | FreecadArtifact) => {
      if (kind === "kicad") {
        setKicadArtifacts((prev) =>
          [artifact as KicadArtifact, ...prev].slice(0, 8)
        );
        showNotice(`KICAD · ${artifact.filename}`);
      } else {
        setFreecadArtifacts((prev) =>
          [artifact as FreecadArtifact, ...prev].slice(0, 8)
        );
        showNotice(`FREECAD · ${artifact.filename}`);
      }
    },
    [showNotice]
  );

  const handleHudModeCommand = useCallback(
    (mode: string) => {
      const normalized = mode.trim().toLowerCase() as HudMode;
      if (!VALID_HUD_MODES.has(normalized)) return;
      if (normalized === "intel" && searches.length === 0) {
        showNotice("NO SEARCH DATA IN HUD · OPENED IN CHROME");
        return;
      }
      setHudMode(normalized);
    },
    [searches.length, showNotice]
  );

  const handlePreviewGlobeCommand = useCallback(
    (state: string) => {
      const normalized = state.trim().toLowerCase();
      if (
        normalized === "live" ||
        normalized === "clear" ||
        normalized === "normal" ||
        normalized === "off"
      ) {
        setGlobePreview(null);
        showNotice("GLOBE · LIVE MODE");
        return;
      }
      if (
        normalized === "standby" ||
        normalized === "listening" ||
        normalized === "speaking" ||
        normalized === "thinking"
      ) {
        setGlobePreview(normalized);
        showNotice(`PREVIEW · ${normalized.toUpperCase()} GLOBE`);
      }
    },
    [showNotice]
  );

  const handleCheckUpdatesCommand = useCallback(() => {
    if (isElectron && bridge?.checkForUpdates) {
      showNotice("CHECKING FOR UPDATES...");
      void bridge
        .checkForUpdates()
        .then((res) => {
          if (res && "message" in res && res.message) {
            showNotice(res.message);
          }
        })
        .catch(() => {
          showNotice("UPDATE CHECK FAILED");
        });
      return;
    }
    showNotice("AUTO-UPDATES RUN IN MAVERICK DESKTOP");
  }, [bridge, isElectron, showNotice]);

  const handleMoveScreenCommand = useCallback(
    (screenNumber: number) => {
      if (isElectron && bridge?.moveToDisplay) {
        void bridge
          .moveToDisplay(screenNumber)
          .then((res) => {
            if (res) {
              setDisplayState({
                displays: res.displays,
                activeDisplayIndex: res.activeDisplayIndex,
                workDisplayIndex: res.workDisplayIndex,
              });
              if (res.message) showNotice(res.message.toUpperCase());
            }
          })
          .catch(() => {
            showNotice("COULD NOT SWITCH DISPLAY");
          });
        return;
      }
      showNotice("MULTI-SCREEN SWITCHING RUNS IN MAVERICK DESKTOP");
    },
    [bridge, isElectron, showNotice]
  );

  const handleVoiceChange = useCallback(
    (nextVoice: string) => {
      setSelectedVoice(nextVoice);
      showNotice(`VOICE · ${nextVoice.toUpperCase()}`);
    },
    [showNotice]
  );

  const handleTranscriptPanelCommand = useCallback((open: boolean) => {
    setTranscriptOpen(open);
  }, []);

  const fetchWorkspaceFiles = useCallback(
    async (subPath: string) => {
      setWorkspaceLoading(true);
      try {
        const res = await authFetch(
          `/api/workspace/files?path=${encodeURIComponent(subPath)}`
        );
        const data = (await res.json()) as {
          ok?: boolean;
          relativePath?: string;
          entries?: WorkspaceEntry[];
          message?: string;
        };
        if (data.ok && Array.isArray(data.entries)) {
          setWorkspacePath(data.relativePath ?? subPath);
          setWorkspaceEntries(data.entries);
        } else if (data.message) {
          showNotice(data.message.toUpperCase());
        }
      } catch {
        showNotice("COULD NOT READ MAVERICK WORKSPACE");
      } finally {
        setWorkspaceLoading(false);
      }
    },
    [showNotice]
  );

  useEffect(() => {
    if (authPhase === "unlocked" && hudMode === "files") {
      void fetchWorkspaceFiles(workspacePath);
    }
  }, [authPhase, hudMode, workspacePath, fetchWorkspaceFiles]);

  const handleSetWorkspaceFolder = useCallback(
    async (folderPath: string) => {
      const target = folderPath.trim();
      if (!target) return;
      try {
        const res = await authFetch("/api/workspace/folder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ folderPath: target }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          config?: WorkspaceConfig;
          message?: string;
        };
        if (data.ok && data.config) {
          setWorkspace(data.config);
          setCustomFolderInput(data.config.rootPath);
          setWorkspacePath("");
          void fetchWorkspaceFiles("");
          showNotice(`WORKSPACE · ${data.config.source.toUpperCase()}`);
        } else {
          showNotice((data.message || "COULD NOT CHANGE WORKSPACE").toUpperCase());
        }
      } catch {
        showNotice("COULD NOT CHANGE WORKSPACE");
      }
    },
    [fetchWorkspaceFiles, showNotice]
  );

  const handleOpenWorkspaceExplorer = useCallback(
    async (subfolder = "") => {
      try {
        const res = await authFetch("/api/workspace/open", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ subfolder }),
        });
        const data = (await res.json()) as { ok?: boolean; message?: string };
        showNotice(
          (
            data.message ||
            (data.ok ? "OPENED WORKSPACE FOLDER" : "COULD NOT OPEN FOLDER")
          ).toUpperCase()
        );
      } catch {
        showNotice("COULD NOT OPEN WORKSPACE FOLDER");
      }
    },
    [showNotice]
  );

  const handleCreateWorkspaceFolder = useCallback(async () => {
    const raw = newFolderInput.trim();
    if (!raw) return;
    const target = workspacePath ? `${workspacePath}/${raw}` : raw;
    try {
      const res = await authFetch("/api/workspace/mkdir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderName: target }),
      });
      const data = (await res.json()) as { ok?: boolean; message?: string };
      if (data.ok) {
        setNewFolderInput("");
        void fetchWorkspaceFiles(workspacePath);
      }
      showNotice(
        (data.message || (data.ok ? "FOLDER CREATED" : "CREATE FAILED")).toUpperCase()
      );
    } catch {
      showNotice("COULD NOT CREATE FOLDER");
    }
  }, [fetchWorkspaceFiles, newFolderInput, showNotice, workspacePath]);

  const handleRequestDelete = useCallback(
    async (relativePath: string) => {
      try {
        const res = await authFetch("/api/workspace/delete/request", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ relativePath }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          pending?: PendingDeleteRequest;
          message?: string;
        };
        if (data.ok && data.pending) {
          setPendingDelete(data.pending);
        } else {
          showNotice((data.message || "DELETE REQUEST BLOCKED").toUpperCase());
        }
      } catch {
        showNotice("COULD NOT REQUEST DELETE");
      }
    },
    [showNotice]
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!pendingDelete) return;
    const token = pendingDelete.token;
    try {
      const res = await authFetch("/api/workspace/delete/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = (await res.json()) as { ok?: boolean; message?: string };
      setPendingDelete(null);
      if (data.ok) {
        void fetchWorkspaceFiles(workspacePath);
      }
      showNotice(
        (data.message || (data.ok ? "DELETED" : "DELETE FAILED")).toUpperCase()
      );
    } catch {
      setPendingDelete(null);
      showNotice("COULD NOT CONFIRM DELETE");
    }
  }, [fetchWorkspaceFiles, pendingDelete, showNotice, workspacePath]);

  const handleCancelDelete = useCallback(async () => {
    const token = pendingDelete?.token;
    setPendingDelete(null);
    try {
      await authFetch("/api/workspace/delete/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      showNotice("DELETION CANCELLED");
    } catch {
      // Quietly clear local modal.
    }
  }, [pendingDelete, showNotice]);

  const handleWorkspaceUpdate = useCallback(
    (next: WorkspaceConfig) => {
      setWorkspace(next);
      setCustomFolderInput(next.rootPath);
      setWorkspacePath("");
      void fetchWorkspaceFiles("");
      showNotice(`WORKSPACE · ${next.source.toUpperCase()}`);
    },
    [fetchWorkspaceFiles, showNotice]
  );

  const handlePendingDeleteUpdate = useCallback(
    (next: PendingDeleteRequest | null) => {
      setPendingDelete(next);
      if (!next && hudMode === "files") {
        void fetchWorkspaceFiles(workspacePath);
      }
    },
    [fetchWorkspaceFiles, hudMode, workspacePath]
  );

  const fetchEngineeringState = useCallback(async (silent = false) => {
    if (!silent) setEngineeringBusy("refresh");
    try {
      const res = await authFetch("/api/engineering/state");
      if (res.ok) {
        const data = (await res.json()) as { state?: EngineeringWorkspaceSnapshot };
        if (data.state) {
          setEngineeringState(data.state);
        }
      }
    } catch {
      // Ignore transient fetch errors while reconnecting.
    } finally {
      if (!silent) setEngineeringBusy(null);
    }
  }, []);

  useEffect(() => {
    if (authPhase === "unlocked") {
      void fetchEngineeringState(true);
    }
  }, [authPhase, fetchEngineeringState]);

  const handleEngineeringStateUpdate = useCallback(
    (snapshot: EngineeringWorkspaceSnapshot) => {
      setEngineeringState(snapshot);
    },
    []
  );

  const handleOpenLatestPdf = useCallback(async () => {
    setEngineeringBusy("pdf");
    setEngineeringFeedback(null);
    try {
      const res = await authFetch("/api/engineering/open-latest-pdf", { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; message?: string };
      setEngineeringFeedback({
        tone: data.ok ? "ok" : "warn",
        text: data.message || (data.ok ? "Opened latest Design Plan PDF." : "Could not open PDF."),
      });
    } catch {
      setEngineeringFeedback({ tone: "error", text: "Failed to open latest PDF." });
    } finally {
      setEngineeringBusy(null);
    }
  }, []);

  const handleReloadKicad = useCallback(async () => {
    setEngineeringBusy("kicad");
    setEngineeringFeedback(null);
    try {
      const res = await authFetch("/api/engineering/reload-kicad", { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; message?: string };
      setEngineeringFeedback({
        tone: data.ok ? "ok" : "warn",
        text: data.message || (data.ok ? "Reloaded active KiCad file." : "Could not reload KiCad."),
      });
    } catch {
      setEngineeringFeedback({ tone: "error", text: "Failed to reload KiCad." });
    } finally {
      setEngineeringBusy(null);
    }
  }, []);

  const handleRevertStage = useCallback(
    async (targetStage: string) => {
      setEngineeringBusy("revert");
      setEngineeringFeedback(null);
      try {
        const res = await authFetch("/api/engineering/revert-stage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetStage }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          message?: string;
          state?: EngineeringWorkspaceSnapshot;
        };
        if (data.state) setEngineeringState(data.state);
        setEngineeringFeedback({
          tone: data.ok ? "ok" : "warn",
          text: data.message || "Reverted stage.",
        });
      } catch {
        setEngineeringFeedback({ tone: "error", text: "Failed to revert workflow stage." });
      } finally {
        setEngineeringBusy(null);
      }
    },
    []
  );

  const handleAnswerRequirement = useCallback(
    async (item: EngineeringChecklistItem, value: string) => {
      setEngineeringBusy("answer");
      setEngineeringFeedback(null);
      try {
        const payload: Record<string, unknown> =
          item.group === "core"
            ? { [item.key]: value }
            : { confirmCircuitParams: { [item.key]: value } };
        const res = await authFetch("/api/design-plan/update", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          noChangeDetected?: boolean;
          message?: string;
          changesApplied?: string[];
          state?: EngineeringWorkspaceSnapshot;
        };
        if (data.state) setEngineeringState(data.state);
        if (data.noChangeDetected) {
          setEngineeringFeedback({
            tone: "warn",
            text: data.message || "No structural change detected.",
          });
        } else if (data.ok) {
          setEngineeringFeedback({
            tone: "ok",
            text:
              data.changesApplied && data.changesApplied.length > 0
                ? `Applied: ${data.changesApplied.slice(0, 2).join("; ")}`
                : data.message || `Updated ${item.label}.`,
          });
        } else {
          setEngineeringFeedback({
            tone: "error",
            text: data.message || "Could not update requirement.",
          });
        }
      } catch {
        setEngineeringFeedback({ tone: "error", text: "Failed to save requirement." });
      } finally {
        setEngineeringBusy(null);
      }
    },
    []
  );

  const handleSubmitCorrection = useCallback(async (instruction: string) => {
    setEngineeringBusy("correct");
    setEngineeringFeedback(null);
    try {
      const res = await authFetch("/api/design-plan/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changeNotes: instruction }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        noChangeDetected?: boolean;
        message?: string;
        changesApplied?: string[];
        state?: EngineeringWorkspaceSnapshot;
      };
      if (data.state) setEngineeringState(data.state);
      if (data.noChangeDetected) {
        setEngineeringFeedback({
          tone: "warn",
          text: data.message || "No structural change detected — nothing was overwritten.",
        });
      } else if (data.ok) {
        setEngineeringFeedback({
          tone: "ok",
          text:
            data.changesApplied && data.changesApplied.length > 0
              ? `Verified: ${data.changesApplied.slice(0, 3).join("; ")}`
              : data.message || "Correction applied and verified.",
        });
      } else {
        setEngineeringFeedback({
          tone: "error",
          text: data.message || "Could not apply correction.",
        });
      }
    } catch {
      setEngineeringFeedback({ tone: "error", text: "Failed to apply correction." });
    } finally {
      setEngineeringBusy(null);
    }
  }, []);

  const voice = useLiveVoice({
    voiceName: selectedVoice,
    onVoiceChange: handleVoiceChange,
    onTranscriptPanelCommand: handleTranscriptPanelCommand,
    onHudModeCommand: handleHudModeCommand,
    onPreviewGlobeCommand: handlePreviewGlobeCommand,
    onCheckUpdatesCommand: handleCheckUpdatesCommand,
    onMoveScreenCommand: handleMoveScreenCommand,
    onUsage: usageTracker.recordUsage,
    onWeatherUpdate: handleWeatherUpdate,
    onSearchUpdate: handleSearchUpdate,
    onGoogleTasksUpdate: handleGoogleTasksUpdate,
    onWorkspaceUpdate: handleWorkspaceUpdate,
    onPendingDeleteUpdate: handlePendingDeleteUpdate,
    onEngineeringArtifact: handleEngineeringArtifact,
    onEngineeringStateUpdate: handleEngineeringStateUpdate,
  });

  useEffect(() => {
    const id = window.setInterval(() => {
      const mic = Math.min(100, Math.round(voice.inputLevelRef.current * 145));
      const out = Math.min(100, Math.round(voice.outputLevelRef.current * 135));
      setAudioMeters((prev) =>
        prev.mic === mic && prev.out === out ? prev : { mic, out }
      );
    }, 125);
    return () => window.clearInterval(id);
  }, [voice.inputLevelRef, voice.outputLevelRef]);

  useEffect(() => {
    if (voice.latestDesktopAction?.message) {
      showNotice(voice.latestDesktopAction.message);
    }
  }, [voice.latestDesktopAction, showNotice]);

  const handleCloseButton = useCallback(() => {
    voice.stop();
    if (isElectron && bridge?.closeApp) {
      void bridge.closeApp();
      return;
    }
    setHudMode("standby");
    setTranscriptOpen(false);
  }, [bridge, isElectron, voice]);

  const voiceStateRef = useRef(voice.state);
  const hudModeRef = useRef(hudMode);
  const transcriptOpenRef = useRef(transcriptOpen);
  useEffect(() => {
    voiceStateRef.current = voice.state;
  }, [voice.state]);
  useEffect(() => {
    hudModeRef.current = hudMode;
  }, [hudMode]);
  useEffect(() => {
    transcriptOpenRef.current = transcriptOpen;
  }, [transcriptOpen]);

  const handleOrbActivate = useCallback(() => {
    const s = voiceStateRef.current;
    if (s === "idle" || s === "error") {
      void voice.start();
    } else if (s === "connecting") {
      voice.stop();
    } else if (s === "speaking") {
      voice.interrupt();
    } else if (s === "listening") {
      voice.toggleMute();
    }
  }, [voice]);

  const stopVoice = voice.stop;
  useEffect(() => {
    if (authPhase !== "unlocked") {
      stopVoice();
      setHudMode("standby");
      setGlobePreview(null);
      setTranscriptOpen(false);
      setPendingDelete(null);
    }
  }, [authPhase, stopVoice]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (authPhase !== "unlocked") return;

      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (e.key === "Escape") {
        if (transcriptOpenRef.current) {
          setTranscriptOpen(false);
          return;
        }
        if (hudModeRef.current !== "standby") {
          setHudMode("standby");
          return;
        }
        if (voiceStateRef.current !== "idle") {
          voice.stop();
        }
        return;
      }

      if (isTyping || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;

      if (e.code === "Space") {
        e.preventDefault();
        handleOrbActivate();
        return;
      }

      if (e.key.toLowerCase() === "f") {
        if (!document.fullscreenElement) {
          void document.documentElement.requestFullscreen?.().catch(() => {});
        } else {
          void document.exitFullscreen?.().catch(() => {});
        }
      }
    };

    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [authPhase, handleOrbActivate, voice]);

  const isSpeaking = voice.state === "speaking";
  const isThinking =
    voice.isThinking || voice.state === "thinking" || voice.state === "connecting";
  const isStandby =
    voice.state === "idle" ||
    voice.state === "error" ||
    (voice.state === "listening" && voice.muted);
  const liveTone: VisualTone = isThinking
    ? "thinking"
    : isSpeaking
    ? "speaking"
    : isStandby
    ? "standby"
    : "listening";
  const visualTone: VisualTone = globePreview ?? liveTone;
  const effectiveVoiceState = globePreview
    ? globePreview === "standby"
      ? "idle"
      : globePreview
    : isThinking
    ? "thinking"
    : voice.state;
  const effectiveMuted = globePreview ? globePreview === "standby" : voice.muted;

  const activeTimeZone = weather?.timezone || DEFAULT_TIMEZONE;
  const clock = formatClock(now, activeTimeZone);
  const accentText =
    visualTone === "thinking"
      ? "text-[#34D399]"
      : visualTone === "speaking"
      ? "text-[#FACC15]"
      : visualTone === "standby"
      ? "text-[#FF5B50]"
      : "text-[#60A5FA]";
  const dimText =
    visualTone === "thinking"
      ? "text-[#4D9E81]"
      : visualTone === "speaking"
      ? "text-[#B5921E]"
      : visualTone === "standby"
      ? "text-[#A64F4A]"
      : "text-[#4E7BB5]";
  const headerTone =
    visualTone === "thinking"
      ? "text-[#6EE7B7] border-[#10B981]/30"
      : visualTone === "speaking"
      ? "text-[#FDE047] border-[#FACC15]/32"
      : visualTone === "standby"
      ? "text-[#FF857D] border-[#FF3B30]/32"
      : "text-[#93C5FD] border-[#3B82F6]/28";
  const dividerTone =
    visualTone === "thinking"
      ? "border-[#10B981]/25"
      : visualTone === "speaking"
      ? "border-[#FACC15]/28"
      : visualTone === "standby"
      ? "border-[#FF3B30]/25"
      : "border-[#3B82F6]/25";
  const frameToneClass =
    visualTone === "thinking"
      ? "hud-frame-thinking"
      : visualTone === "speaking"
      ? "hud-frame-speaking"
      : visualTone === "standby"
      ? "hud-frame-standby"
      : "";
  const bracketColor =
    visualTone === "thinking"
      ? "border-[#10B981]/65"
      : visualTone === "speaking"
      ? "border-[#FACC15]/65"
      : visualTone === "standby"
      ? "border-[#FF3B30]/65"
      : "border-[#3B82F6]/55";

  const statusCode =
    globePreview
      ? `${globePreview.toUpperCase()}*`
      : voice.state === "connecting"
      ? "CONNECTING"
      : voice.isThinking || voice.state === "thinking"
      ? "THINKING"
      : isSpeaking
      ? "SPEAKING"
      : voice.state === "listening" && voice.muted
      ? "MUTED"
      : voice.state === "listening"
      ? "LISTENING"
      : voice.state === "error"
      ? "ERROR"
      : "STANDBY";

  const audioInStatus = !voice.isConnected
    ? "OFFLINE"
    : voice.muted
    ? "MUTED"
    : "ARMED";

  const cpuLoadPct = systemMetrics
    ? Math.min(
        100,
        Math.round(
          (systemMetrics.loadAvg1m / Math.max(1, systemMetrics.cpuCores)) * 100
        )
      )
    : 0;
  const memPct = systemMetrics?.memoryPercent ?? 0;

  const latestKicad = kicadArtifacts[0] ?? null;
  const latestFreecad = freecadArtifacts[0] ?? null;
  const latestSearch = searches[0] ?? null;
  const latestGoogleTask = googleTasks[0] ?? null;

  const locationLabel = weather
    ? `${weather.location.split(",")[0].trim()}${
        weather.country ? `, ${weather.country}` : ""
      }`
    : `${DEFAULT_CITY}, SOUTH AFRICA`;

  const sendDashboardState = voice.sendDashboardState;
  const sessionTokenCount = usageTracker.sessionTotals.totalTokens;
  useEffect(() => {
    if (authPhase !== "unlocked" || !voice.isConnected) return;
    const snapshot: DashboardSnapshot = {
      appVersion: appVersion || "1.7.0",
      hudMode,
      globeVisualState: visualTone,
      globePreview,
      voiceState: voice.state,
      voiceName: selectedVoice,
      muted: voice.muted,
      transcriptOpen,
      globeScreen: displayState?.activeDisplayIndex ?? 1,
      tasksScreen: displayState?.workDisplayIndex ?? 2,
      connectedScreens: displayState?.displays.length ?? 1,
      location: locationLabel,
      weatherSummary: weather
        ? `${Math.round(weather.temperatureC)}C, ${weather.condition}`
        : null,
      cpuPercent: cpuLoadPct,
      memoryPercent: memPct,
      sessionTokens: sessionTokenCount,
      workspaceFolder: workspace?.rootPath ?? null,
      workspaceSource: workspace?.source ?? null,
      deletePromptOpen: Boolean(pendingDelete),
      googleTaskCount: googleTasks.length,
      lastGoogleTask: latestGoogleTask
        ? `${latestGoogleTask.kind}: ${latestGoogleTask.label}`
        : null,
      updatedAt: Date.now(),
    };
    sendDashboardState(snapshot as unknown as Record<string, unknown>);
  }, [
    authPhase,
    voice.isConnected,
    voice.state,
    voice.muted,
    appVersion,
    hudMode,
    visualTone,
    globePreview,
    selectedVoice,
    transcriptOpen,
    displayState,
    locationLabel,
    weather,
    cpuLoadPct,
    memPct,
    sessionTokenCount,
    workspace,
    pendingDelete,
    googleTasks.length,
    latestGoogleTask,
    sendDashboardState,
  ]);

  const handleUnlocked = (token: string) => {
    setAccessToken(token);
    setAuthPhase("unlocked");
  };

  const handleLockMaverick = () => {
    const token = getAccessToken();
    voice.stop();
    setHudMode("standby");
    setGlobePreview(null);
    setTranscriptOpen(false);
    setPendingDelete(null);
    clearAccessToken();
    if (token) {
      void fetch("/api/auth/lock", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
    setAuthPhase("locked");
  };

  if (authPhase !== "unlocked") {
    return (
      <AccessLockScreen
        mode={authPhase}
        appVersion={appVersion}
        minLength={authMinLength}
        isElectron={isElectron}
        onUnlocked={handleUnlocked}
        onCloseApp={isElectron ? () => void bridge?.closeApp?.() : undefined}
      />
    );
  }

  return (
    <div className="relative h-dvh w-full overflow-hidden bg-[#020508] text-[#E4F3FC] select-none">
      {/* Optical ambient backdrop */}
      <div
        className="pointer-events-none absolute inset-0 z-0"
        aria-hidden="true"
      >
        <div
          className="absolute inset-0 opacity-18"
          style={{
            backgroundImage:
              "linear-gradient(rgba(78,198,234,0.06) 1px, transparent 1px), linear-gradient(90deg, rgba(78,198,234,0.06) 1px, transparent 1px)",
            backgroundSize: "64px 64px",
          }}
        />
        <div
          className={`absolute inset-0 transition-opacity duration-500 bg-[radial-gradient(circle_at_50%_54%,rgba(255,59,48,0.18)_0%,rgba(44,10,10,0.46)_44%,rgba(2,5,8,0.96)_100%)] ${
            visualTone === "standby" ? "opacity-100" : "opacity-0"
          }`}
        />
        <div
          className={`absolute inset-0 transition-opacity duration-500 bg-[radial-gradient(circle_at_50%_54%,rgba(37,99,235,0.22)_0%,rgba(8,18,44,0.46)_44%,rgba(2,5,8,0.96)_100%)] ${
            visualTone === "listening" ? "opacity-100" : "opacity-0"
          }`}
        />
        <div
          className={`absolute inset-0 transition-opacity duration-500 bg-[radial-gradient(circle_at_50%_54%,rgba(250,204,21,0.2)_0%,rgba(54,40,6,0.44)_44%,rgba(2,5,8,0.96)_100%)] ${
            visualTone === "speaking" ? "opacity-100" : "opacity-0"
          }`}
        />
        <div
          className={`absolute inset-0 transition-opacity duration-500 bg-[radial-gradient(circle_at_50%_54%,rgba(16,185,129,0.22)_0%,rgba(6,34,24,0.46)_44%,rgba(2,5,8,0.96)_100%)] ${
            visualTone === "thinking" ? "opacity-100" : "opacity-0"
          }`}
        />
      </div>

      {/* Four subtle viewport corner L-brackets */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute top-3 left-3 z-20 w-7 h-7 border-t border-l transition-colors duration-500 ${bracketColor}`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute top-3 right-3 z-20 w-7 h-7 border-t border-r transition-colors duration-500 ${bracketColor}`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute bottom-3 left-3 z-20 w-7 h-7 border-b border-l transition-colors duration-500 ${bracketColor}`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute bottom-3 right-3 z-20 w-7 h-7 border-b border-r transition-colors duration-500 ${bracketColor}`}
      />

      {/* Top-Center: Wide-tracked brand wordmark */}
      <header className="pointer-events-none absolute top-5 inset-x-0 z-20 flex flex-col items-center text-center">
        <h1 className="font-display text-base sm:text-xl font-medium tracking-[0.44em] text-[#EAF5FC] pl-[0.44em] whitespace-nowrap">
          M.A.V.E.R.I.C.K.
        </h1>
      </header>

      {/* Top-Left: Compact MAVERICK SYSTEM readout */}
      <aside
        className={`hidden md:block absolute top-6 left-6 z-20 w-[206px] xl:w-[228px] px-4 py-3 hud-frame ${frameToneClass}`}
      >
        <p
          className={`font-mono text-[10px] tracking-[0.22em] pb-2 mb-2 border-b ${headerTone}`}
        >
          MAVERICK SYSTEM
        </p>
        <dl className="space-y-1 font-mono text-[10px] tracking-[0.12em] tabular-nums">
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>VERSION</dt>
            <dd className="text-[#D8EEFA]">
              {appVersion ? `v${appVersion}` : "—"}
              {updateLabel ? (
                <span className="ml-1.5 text-[9px] text-[#70D9F5]">
                  {updateLabel}
                </span>
              ) : null}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>MODE</dt>
            <dd className={accentText}>{statusCode}</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>AUDIO IN</dt>
            <dd className="text-[#D8EEFA]">{audioInStatus}</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>TOKENS</dt>
            <dd className="text-[#D8EEFA]">
              {usageTracker.sessionTotals.totalTokens.toLocaleString()}
            </dd>
          </div>
          {(() => {
            const screens =
              displayState && displayState.displays.length > 1
                ? displayState.displays
                : [
                    { index: 1, id: 1, width: 1920, height: 1080, isPrimary: true },
                    { index: 2, id: 2, width: 1920, height: 1080, isPrimary: false },
                  ];
            const activeIdx =
              displayState && displayState.displays.length > 1
                ? displayState.activeDisplayIndex
                : 1;
            const workIdx =
              displayState && displayState.displays.length > 1
                ? displayState.workDisplayIndex
                : 2;
            return (
              <>
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#4EC6EA]/15">
                  <dt className={dimText}>GLOBE</dt>
                  <dd className="flex items-center gap-1.5">
                    {screens.map((d) => {
                      const active = d.index === activeIdx;
                      return (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => handleMoveScreenCommand(d.index)}
                          title={`Keep Maverick globe on Screen ${d.index} (${d.width}×${d.height})`}
                          className={`px-1.5 py-0.5 text-[10px] leading-none border cursor-pointer transition-colors ${
                            active
                              ? visualTone === "thinking"
                                ? "border-[#10B981] text-[#D1FAE5] bg-[#0B2E22]"
                                : visualTone === "speaking"
                                ? "border-[#FACC15] text-[#FEF9C3] bg-[#362808]"
                                : visualTone === "standby"
                                ? "border-[#FF3B30] text-[#FFE4E1] bg-[#36100F]"
                                : "border-[#3B82F6] text-[#DBEAFE] bg-[#0F2347]"
                              : "border-[#214056] text-[#5F8BA3] hover:text-[#D8EEFA]"
                          }`}
                        >
                          S{d.index}
                        </button>
                      );
                    })}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className={dimText}>TASKS</dt>
                  <dd className="text-[#D8EEFA]">SCREEN {workIdx}</dd>
                </div>
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#4EC6EA]/15">
                  <dt className={dimText}>INSPECTOR</dt>
                  <dd>
                    <button
                      type="button"
                      onClick={() => {
                        setEngineeringOpen(true);
                        void fetchEngineeringState(true);
                      }}
                      className="text-[#70D9F5] hover:text-[#EAF5FC] transition-colors cursor-pointer uppercase"
                      title="Open Industratech Engineering Inspector"
                    >
                      {engineeringState?.projectTitle
                        ? engineeringState.totalCount > engineeringState.confirmedCount
                          ? `${engineeringState.totalCount - engineeringState.confirmedCount} OPEN`
                          : `REV ${engineeringState.revision || "1.0"}`
                        : "OPEN"}
                    </button>
                  </dd>
                </div>
              </>
            );
          })()}
        </dl>
      </aside>

      {/* Bottom-Left: Compact TELEMETRY segmented LED bars */}
      <aside
        className={`hidden md:block absolute bottom-6 left-6 z-20 w-[206px] xl:w-[228px] px-4 py-3 hud-frame ${frameToneClass}`}
      >
        <p
          className={`font-mono text-[10px] tracking-[0.22em] pb-2 mb-2.5 border-b ${headerTone}`}
        >
          TELEMETRY
        </p>
        <div className="space-y-2.5">
          <SegmentedBar
            label="PROCESSOR"
            valuePct={cpuLoadPct}
            tone={visualTone}
          />
          <SegmentedBar
            label="MEMORY"
            valuePct={memPct}
            tone={visualTone}
          />
          <SegmentedBar
            label="MIC GAIN"
            valuePct={audioMeters.mic}
            tone={visualTone}
          />
          <SegmentedBar
            label="VOICE OUT"
            valuePct={audioMeters.out}
            tone={visualTone}
          />
        </div>
      </aside>

      {/* Bottom-Right: EXECUTABLE FUNCTIONS (starting with Google Chrome) */}
      <aside
        className={`hidden md:block absolute bottom-6 right-6 z-20 w-[206px] xl:w-[228px] px-4 py-3 hud-frame ${frameToneClass}`}
      >
        <p
          className={`font-mono text-[10px] tracking-[0.2em] pb-2 mb-2 border-b ${headerTone}`}
        >
          EXECUTABLE FUNCTIONS
        </p>
        <dl className="space-y-1 font-mono text-[10px] tracking-[0.12em] tabular-nums">
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>CHROME</dt>
            <dd className={accentText}>ACTIVE</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>SEARCH</dt>
            <dd className="text-[#D8EEFA]">READY</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>PDF DOCS</dt>
            <dd className="text-[#D8EEFA]">DIRECT</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>YOUTUBE</dt>
            <dd className="text-[#D8EEFA]">PLAY</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>EXCEL BOM</dt>
            <dd className="text-[#D8EEFA]">XLSX</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>FREECAD</dt>
            <dd className="text-[#D8EEFA]">AUTO-RUN</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>WORKSPACE</dt>
            <dd>
              <button
                type="button"
                onClick={() => setHudMode("files")}
                className="text-[#70D9F5] hover:text-[#EAF5FC] transition-colors cursor-pointer uppercase"
                title={workspace?.rootPath || "Open Maverick workspace folder"}
              >
                {workspace?.source === "dropbox"
                  ? "DROPBOX"
                  : workspace?.source === "documents"
                  ? "DOCS"
                  : workspace?.source === "custom"
                  ? "CUSTOM"
                  : "FILES"}
              </button>
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className={dimText}>HISTORY</dt>
            <dd>
              <button
                type="button"
                onClick={() => setHudMode("tasks")}
                className="text-[#70D9F5] hover:text-[#EAF5FC] transition-colors cursor-pointer"
                title="View previous Google Chrome tasks"
              >
                {googleTasks.length} {googleTasks.length === 1 ? "TASK" : "TASKS"}
              </button>
            </dd>
          </div>
        </dl>
        <div className={`mt-2.5 pt-2 border-t ${dividerTone}`}>
          <div className="flex items-center justify-between gap-2 font-mono text-[9px] tracking-[0.16em]">
            <span className={dimText}>LAST TASK</span>
            {latestGoogleTask ? (
              <span className={accentText}>
                {latestGoogleTask.kind.toUpperCase()} ·{" "}
                {formatShortTime(latestGoogleTask.timestamp, activeTimeZone)}
              </span>
            ) : null}
          </div>
          {latestGoogleTask ? (
            <button
              type="button"
              onClick={() => void handleOpenGoogleTask(latestGoogleTask)}
              title={`Reopen ${latestGoogleTask.label} in Google Chrome`}
              className="mt-1 w-full text-left font-mono text-[10px] tracking-[0.06em] text-[#D8EEFA] hover:text-[#70D9F5] truncate cursor-pointer transition-colors uppercase"
            >
              {latestGoogleTask.label}
            </button>
          ) : (
            <p className="mt-1 font-mono text-[10px] tracking-[0.1em] text-[#4E8099]">
              NONE YET
            </p>
          )}
        </div>
      </aside>

      {/* Top-Right: Clock + Date + South Africa location */}
      <div className="hidden md:flex flex-col items-end text-right absolute top-6 right-14 z-20 max-w-[230px]">
        <div className="flex items-baseline gap-1.5 leading-none font-mono tabular-nums">
          <span className="text-[clamp(1.9rem,3vw,2.75rem)] font-light tracking-tight text-[#EAF5FC]">
            {clock.time}
          </span>
          <span className={`text-xs tracking-[0.18em] ${dimText}`}>
            {clock.period}
          </span>
        </div>
        <p className={`mt-1.5 font-mono text-[9px] tracking-[0.15em] ${dimText}`}>
          {formatDateUpper(now, activeTimeZone)}
        </p>
        <p className="mt-0.5 font-mono text-[10px] tracking-[0.16em] uppercase text-[#9DC5D9]">
          {locationLabel}
        </p>
      </div>

      {/* Quiet lock & close controls */}
      <div className="absolute top-5 right-5 z-40 flex items-center gap-1">
        <button
          type="button"
          onClick={handleLockMaverick}
          aria-label="Lock Maverick"
          title="Lock Maverick"
          className="w-8 h-8 inline-flex items-center justify-center text-[#5A8AA1] hover:text-[#FF857D] transition-colors cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-[#FF5B52]/60"
        >
          <Lock className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={handleCloseButton}
          aria-label={isElectron ? "Close Maverick" : "Stop voice session"}
          title={isElectron ? "Close Maverick" : "Stop session"}
          className="w-8 h-8 inline-flex items-center justify-center text-[#5A8AA1] hover:text-[#F0B4AE] transition-colors cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-[#70D9F5]/60"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* HERO CENTER: Huge Calibrated Geodesic Talking Globe (color indicates state — zero speech echo, zero instructions) */}
      <main className="relative z-10 h-full w-full flex items-center justify-center pt-12 pb-4 px-4">
        <VoiceField
          state={effectiveVoiceState}
          muted={effectiveMuted}
          isFullscreen={isFullscreen}
          inputLevelRef={voice.inputLevelRef}
          outputLevelRef={voice.outputLevelRef}
          outputAnalyserRef={voice.outputAnalyserRef}
          onActivate={() => {
            if (globePreview) {
              setGlobePreview(null);
            }
            handleOrbActivate();
          }}
        />
      </main>

      {/* Voice-triggered chamfered overlay panel */}
      {hudMode !== "standby" && (
        <div className="absolute inset-0 z-30 flex items-center justify-center p-4 pointer-events-none">
          <section
            aria-label={`${hudMode} HUD panel`}
            className={`pointer-events-auto w-[min(680px,92vw)] max-h-[82dvh] overflow-y-auto quiet-scroll p-5 sm:p-6 hud-frame ${frameToneClass}`}
          >
            <div
              className={`flex items-center justify-between gap-4 pb-3 mb-4 border-b ${dividerTone}`}
            >
              <p
                className={`font-mono text-[11px] tracking-[0.28em] uppercase ${accentText}`}
              >
                [ •{" "}
                {hudMode === "tasks"
                  ? "GOOGLE TASKS"
                  : hudMode === "files"
                  ? "MAVERICK FILES"
                  : hudMode}{" "}
                ]
              </p>
              <button
                type="button"
                onClick={() => setHudMode("standby")}
                aria-label="Close panel"
                className="text-[#5A8AA1] hover:text-[#E4F3FC] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {hudMode === "tasks" && (
              <div className="space-y-3">
                {googleTasks.length > 0 ? (
                  <>
                    <div className="flex items-center justify-between gap-2 font-mono text-[10px] tracking-[0.14em]">
                      <span className={dimText}>
                        PREVIOUS GOOGLE CHROME TASKS ({googleTasks.length})
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleClearGoogleTasks()}
                        className="text-[#6EA8C2] hover:text-[#E6A29C] cursor-pointer transition-colors"
                      >
                        CLEAR
                      </button>
                    </div>
                    <ul className="divide-y divide-[#1A3446]/80 border border-[#214056]/80 bg-[#030A11]">
                      {googleTasks.slice(0, 12).map((task, idx) => {
                        const safeHref = safeHttpUrl(task.url);
                        return (
                          <li
                            key={task.id}
                            className="flex items-center justify-between gap-3 px-3 py-2.5 hover:bg-[#081A27]/80 transition-colors"
                          >
                            <button
                              type="button"
                              onClick={() => void handleOpenGoogleTask(task)}
                              className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                            >
                              <span className="font-mono text-[10px] text-[#5F95AF] tabular-nums shrink-0 w-5">
                                #{idx + 1}
                              </span>
                              <span className="font-mono text-[9px] tracking-[0.14em] uppercase px-1.5 py-0.5 border border-[#4EC6EA]/35 text-[#8EE6FF] shrink-0">
                                {task.kind}
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="block font-mono text-[11px] text-[#EAF5FC] truncate uppercase">
                                  {task.label}
                                </span>
                                <span className="block font-mono text-[9px] text-[#5F8BA3] truncate">
                                  {task.localPath && task.sourceHost
                                    ? `${task.sourceHost} · SAVED PDF`
                                    : task.sourceHost
                                    ? `${task.sourceHost} · ${task.query || task.url}`
                                    : task.query || task.url}
                                </span>
                              </span>
                            </button>
                            <div className="flex items-center gap-2.5 shrink-0 font-mono text-[9px] text-[#6EA8C2] tabular-nums">
                              <span>
                                {formatShortTime(task.timestamp, activeTimeZone)}
                              </span>
                              {!isElectron && safeHref ? (
                                <a
                                  href={safeHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title="Open in new tab"
                                  className="text-[#70D9F5] hover:text-[#EAF5FC]"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                </a>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                ) : (
                  <p className="py-8 text-center font-mono text-xs tracking-[0.18em] text-[#6EA8C2]">
                    NO PREVIOUS GOOGLE TASKS YET
                  </p>
                )}
              </div>
            )}

            {hudMode === "files" && (
              <div className="space-y-4">
                <div className="space-y-2 border border-[#214056]/80 bg-[#030A11] p-3">
                  <div className="flex items-center justify-between gap-2 font-mono text-[9px] tracking-[0.16em]">
                    <span className={dimText}>
                      ACTIVE WORKSPACE ({workspace?.source.toUpperCase() || "LOADING"})
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleOpenWorkspaceExplorer(workspacePath)}
                      className="text-[#70D9F5] hover:text-[#EAF5FC] cursor-pointer transition-colors"
                    >
                      OPEN FOLDER
                    </button>
                  </div>
                  <p className="font-mono text-[10px] text-[#EAF5FC] break-all">
                    {workspace?.rootPath || "Detecting Dropbox\\Projects\\Maverick..."}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void handleSetWorkspaceFolder("dropbox")}
                      className={`px-2 py-1 font-mono text-[9px] tracking-[0.14em] border cursor-pointer transition-colors ${
                        workspace?.source === "dropbox"
                          ? "border-[#70D9F5] text-[#EAF5FC] bg-[#0D2434]"
                          : "border-[#214056] text-[#7FB0C7] hover:text-[#EAF5FC]"
                      }`}
                    >
                      DROPBOX
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSetWorkspaceFolder("documents")}
                      className={`px-2 py-1 font-mono text-[9px] tracking-[0.14em] border cursor-pointer transition-colors ${
                        workspace?.source === "documents"
                          ? "border-[#70D9F5] text-[#EAF5FC] bg-[#0D2434]"
                          : "border-[#214056] text-[#7FB0C7] hover:text-[#EAF5FC]"
                      }`}
                    >
                      DOCUMENTS
                    </button>
                    <div className="flex items-center gap-1.5 flex-1 min-w-[200px]">
                      <input
                        type="text"
                        value={customFolderInput}
                        onChange={(e) => setCustomFolderInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            void handleSetWorkspaceFolder(customFolderInput);
                          }
                        }}
                        placeholder="Custom folder path..."
                        className="flex-1 bg-[#02070C] border border-[#214056] px-2 py-1 font-mono text-[10px] text-[#EAF5FC] placeholder-[#4E8099] focus:outline-none focus:border-[#70D9F5]"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSetWorkspaceFolder(customFolderInput)}
                        className="px-2.5 py-1 font-mono text-[9px] tracking-[0.14em] border border-[#4EC6EA]/40 text-[#8EE6FF] hover:bg-[#0D2130] cursor-pointer"
                      >
                        SET
                      </button>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-mono text-[10px] tracking-[0.12em]">
                    <button
                      type="button"
                      onClick={() => setWorkspacePath("")}
                      className="text-[#70D9F5] hover:text-[#EAF5FC] cursor-pointer"
                    >
                      ROOT
                    </button>
                    {workspacePath ? (
                      <>
                        <span className={dimText}>/</span>
                        <span className="text-[#D8EEFA]">{workspacePath}</span>
                        <button
                          type="button"
                          onClick={() => {
                            const parts = workspacePath.split("/").filter(Boolean);
                            parts.pop();
                            setWorkspacePath(parts.join("/"));
                          }}
                          className="ml-2 px-1.5 py-0.5 text-[9px] border border-[#214056] text-[#7FB0C7] hover:text-[#EAF5FC] cursor-pointer"
                        >
                          .. UP
                        </button>
                      </>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={newFolderInput}
                      onChange={(e) => setNewFolderInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          void handleCreateWorkspaceFolder();
                        }
                      }}
                      placeholder="New folder..."
                      className="w-[140px] bg-[#02070C] border border-[#214056] px-2 py-1 font-mono text-[10px] text-[#EAF5FC] placeholder-[#4E8099] focus:outline-none focus:border-[#70D9F5]"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCreateWorkspaceFolder()}
                      className="px-2 py-1 font-mono text-[9px] tracking-[0.14em] border border-[#4EC6EA]/40 text-[#8EE6FF] hover:bg-[#0D2130] cursor-pointer"
                    >
                      + DIR
                    </button>
                  </div>
                </div>

                {workspaceLoading ? (
                  <p className="py-8 text-center font-mono text-xs tracking-[0.18em] text-[#6EA8C2]">
                    SCANNING WORKSPACE...
                  </p>
                ) : workspaceEntries.length > 0 ? (
                  <ul className="divide-y divide-[#1A3446]/80 border border-[#214056]/80 bg-[#030A11]">
                    {workspaceEntries.map((entry) => (
                      <li
                        key={entry.relativePath}
                        className="flex items-center justify-between gap-3 px-3 py-2 hover:bg-[#081A27]/80 transition-colors"
                      >
                        {entry.isDirectory ? (
                          <button
                            type="button"
                            onClick={() => setWorkspacePath(entry.relativePath)}
                            className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                          >
                            <Folder className="w-3.5 h-3.5 text-[#70D9F5] shrink-0" />
                            <span className="font-mono text-[11px] text-[#EAF5FC] truncate">
                              {entry.name}
                            </span>
                          </button>
                        ) : (
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <FileText className="w-3.5 h-3.5 text-[#6EA8C2] shrink-0" />
                            <span className="font-mono text-[11px] text-[#D8EEFA] truncate">
                              {entry.name}
                            </span>
                          </div>
                        )}
                        <div className="flex items-center gap-3 shrink-0 font-mono text-[9px] text-[#6EA8C2] tabular-nums">
                          <span>
                            {entry.isDirectory ? "DIR" : formatBytes(entry.sizeBytes)}
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleRequestDelete(entry.relativePath)}
                            title={`Request delete permission for ${entry.name}`}
                            aria-label={`Delete ${entry.name}`}
                            className="text-[#5A8AA1] hover:text-[#E6A29C] transition-colors cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="py-8 text-center font-mono text-xs tracking-[0.18em] text-[#6EA8C2]">
                    FOLDER IS EMPTY
                  </p>
                )}

                <p className="font-mono text-[9px] tracking-[0.12em] text-[#4E8099]">
                  SANDBOXED TO MAVERICK WORKSPACE · DELETE ALWAYS REQUIRES CONFIRMATION
                </p>
              </div>
            )}

            {hudMode === "kicad" && (
              <div className="space-y-4">
                {latestKicad ? (
                  <>
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h2 className="font-display text-base font-medium text-[#EAF5FC]">
                          {latestKicad.name}
                        </h2>
                        <p className="font-mono text-[10px] text-[#6EA8C2] mt-0.5">
                          {latestKicad.filename}
                          {latestKicad.savedPath
                            ? ` · ${latestKicad.savedPath}`
                            : ""}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          triggerDownload(
                            latestKicad.filename,
                            latestKicad.content,
                            "text/plain;charset=utf-8"
                          )
                        }
                        className="inline-flex items-center gap-1.5 font-mono text-[10px] tracking-[0.14em] px-2.5 py-1.5 border border-[#4EC6EA]/40 text-[#8EE6FF] hover:bg-[#0D2130] cursor-pointer shrink-0"
                      >
                        <Download className="w-3 h-3" />
                        .KICAD_SCH
                      </button>
                    </div>

                    <div className="bg-[#030A11] border border-[#214056]/80 p-3 flex items-center justify-center">
                      <img
                        src={svgToDataUri(latestKicad.svgPreview)}
                        alt={`KiCad schematic preview for ${latestKicad.name}`}
                        className="w-full max-h-[260px] object-contain"
                      />
                    </div>

                    <p className="text-xs text-[#BBD7E6] leading-relaxed">
                      {latestKicad.summary}
                    </p>

                    {latestKicad.parts.length > 0 && (
                      <div className="border-t border-[#214056]/70 pt-3">
                        <p className="font-mono text-[9px] tracking-[0.22em] text-[#5F95AF] mb-2">
                          BILL OF MATERIALS ({latestKicad.parts.length})
                        </p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 font-mono text-[10px]">
                          {latestKicad.parts.slice(0, 12).map((part) => (
                            <div
                              key={`${part.ref}-${part.value}`}
                              className="flex items-center justify-between gap-2 text-[#B8D7E8] border-b border-[#162C3C]/60 pb-1"
                            >
                              <span className="text-[#70D9F5]">{part.ref}</span>
                              <span className="truncate">{part.value}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="py-8 text-center font-mono text-xs tracking-[0.18em] text-[#6EA8C2]">
                    NO KICAD SCHEMATIC LOADED
                  </p>
                )}
              </div>
            )}

            {hudMode === "freecad" && (
              <div className="space-y-4">
                {latestFreecad ? (
                  <>
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h2 className="font-display text-base font-medium text-[#EAF5FC]">
                          {latestFreecad.name}
                        </h2>
                        <p className="font-mono text-[10px] text-[#6EA8C2] mt-0.5">
                          {latestFreecad.filename}
                          {latestFreecad.savedPath
                            ? ` · ${latestFreecad.savedPath}`
                            : ""}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          triggerDownload(
                            latestFreecad.filename,
                            latestFreecad.content,
                            "text/x-python;charset=utf-8"
                          )
                        }
                        className="inline-flex items-center gap-1.5 font-mono text-[10px] tracking-[0.14em] px-2.5 py-1.5 border border-[#4EC6EA]/40 text-[#8EE6FF] hover:bg-[#0D2130] cursor-pointer shrink-0"
                      >
                        <Download className="w-3 h-3" />
                        .FCMACRO
                      </button>
                    </div>

                    <div className="bg-[#030A11] border border-[#214056]/80 p-3 flex items-center justify-center">
                      <img
                        src={svgToDataUri(latestFreecad.svgPreview)}
                        alt={`FreeCAD blueprint preview for ${latestFreecad.name}`}
                        className="w-full max-h-[260px] object-contain"
                      />
                    </div>

                    <p className="text-xs text-[#BBD7E6] leading-relaxed">
                      {latestFreecad.summary}
                    </p>

                    <pre className="bg-[#03080E] border border-[#1E3B4E] p-3 font-mono text-[10px] text-[#9DD3EB] overflow-x-auto max-h-[160px] leading-relaxed">
                      {latestFreecad.content.slice(0, 1200)}
                    </pre>
                  </>
                ) : (
                  <p className="py-8 text-center font-mono text-xs tracking-[0.18em] text-[#6EA8C2]">
                    NO FREECAD MACRO LOADED
                  </p>
                )}
              </div>
            )}

            {hudMode === "weather" && (
              <div className="space-y-4">
                {weather ? (
                  <>
                    <div className="flex items-end justify-between gap-4">
                      <div>
                        <p className="font-mono text-4xl font-light text-[#EAF5FC] tabular-nums">
                          {Math.round(weather.temperatureC)}°C
                        </p>
                        <p className="font-mono text-xs tracking-[0.16em] uppercase text-[#8EC6DE] mt-1">
                          {weather.location}
                          {weather.country ? `, ${weather.country}` : ""}
                        </p>
                      </div>
                      <div className="text-right font-mono text-[10px] tracking-[0.14em] text-[#7FB0C7] space-y-1">
                        <p className="text-[#D8EEFA] uppercase">
                          {weather.condition}
                        </p>
                        <p>
                          H {Math.round(weather.highC)}° · L{" "}
                          {Math.round(weather.lowC)}°
                        </p>
                        <p>
                          WIND {weather.windKmh} KM/H · RH {weather.humidity}%
                        </p>
                      </div>
                    </div>
                    {weather.hourly.length > 0 && (
                      <div className="grid grid-cols-5 gap-2 border-t border-[#214056]/70 pt-3 font-mono tabular-nums text-center">
                        {weather.hourly.map((h) => (
                          <div key={h.time} className="space-y-0.5">
                            <p className="text-[10px] text-[#5F95AF]">
                              {h.time}
                            </p>
                            <p className="text-sm text-[#EAF5FC]">
                              {Math.round(h.tempC)}°
                            </p>
                            <p className="text-[9px] text-[#78A6BD] truncate">
                              {h.condition}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <p className="font-mono text-xs text-[#6EA8C2] py-6 text-center">
                    SYNCING WEATHER...
                  </p>
                )}
              </div>
            )}

            {hudMode === "intel" && (
              <div className="space-y-4">
                {latestSearch ? (
                  <>
                    <div>
                      <p className="font-mono text-[10px] tracking-[0.18em] text-[#6EA8C2] uppercase">
                        {latestSearch.query}
                      </p>
                      <p className="mt-2 text-xs sm:text-sm text-[#E4F3FC] leading-relaxed">
                        {latestSearch.answer}
                      </p>
                    </div>
                    {latestSearch.sources.length > 0 && (
                      <div className="border-t border-[#214056]/70 pt-3 space-y-1.5">
                        {latestSearch.sources.slice(0, 6).map((src) => {
                          const href = safeHttpUrl(src.url);
                          if (!href) return null;
                          return (
                            <a
                              key={href}
                              href={href}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="flex items-center gap-2 font-mono text-[10px] text-[#84D8F5] hover:text-[#D8F5FF] truncate"
                            >
                              <ExternalLink className="w-3 h-3 shrink-0" />
                              <span className="truncate">
                                {src.title || href}
                              </span>
                            </a>
                          );
                        })}
                      </div>
                    )}
                  </>
                ) : (
                  <p className="py-8 text-center font-mono text-xs tracking-[0.18em] text-[#6EA8C2]">
                    NO SEARCH BRIEFING YET
                  </p>
                )}
              </div>
            )}

            {hudMode === "system" && (
              <div className="space-y-4 font-mono text-[11px]">
                {systemMetrics ? (
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 tabular-nums">
                    <div className="flex justify-between border-b border-[#1A3446] pb-1">
                      <dt className={dimText}>HOST</dt>
                      <dd className="text-[#E4F3FC] truncate">
                        {systemMetrics.hostname}
                      </dd>
                    </div>
                    <div className="flex justify-between border-b border-[#1A3446] pb-1">
                      <dt className={dimText}>OS</dt>
                      <dd className="text-[#E4F3FC]">
                        {systemMetrics.platform} ({systemMetrics.arch})
                      </dd>
                    </div>
                    <div className="flex justify-between border-b border-[#1A3446] pb-1">
                      <dt className={dimText}>CORES</dt>
                      <dd className="text-[#E4F3FC]">
                        {systemMetrics.cpuCores}
                      </dd>
                    </div>
                    <div className="flex justify-between border-b border-[#1A3446] pb-1">
                      <dt className={dimText}>LOAD (1M)</dt>
                      <dd className="text-[#E4F3FC]">
                        {systemMetrics.loadAvg1m.toFixed(2)}
                      </dd>
                    </div>
                    <div className="flex justify-between border-b border-[#1A3446] pb-1">
                      <dt className={dimText}>MEMORY</dt>
                      <dd className="text-[#E4F3FC]">
                        {systemMetrics.memoryUsedGb} /{" "}
                        {systemMetrics.memoryTotalGb} GB
                      </dd>
                    </div>
                    <div className="flex justify-between border-b border-[#1A3446] pb-1">
                      <dt className={dimText}>UPTIME</dt>
                      <dd className="text-[#E4F3FC]">
                        {formatUptime(systemMetrics.uptimeSeconds)}
                      </dd>
                    </div>
                    <div className="flex justify-between border-b border-[#1A3446] pb-1">
                      <dt className={dimText}>APPS INDEXED</dt>
                      <dd className="text-[#E4F3FC]">
                        {desktopStatus?.apps.length ?? 0}
                      </dd>
                    </div>
                    <div className="flex justify-between border-b border-[#1A3446] pb-1">
                      <dt className={dimText}>BUILD</dt>
                      <dd className="text-[#E4F3FC]">
                        {appVersion ? `v${appVersion}` : "WEB PREVIEW"}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="text-[#6EA8C2] py-6 text-center">
                    READING HOST TELEMETRY...
                  </p>
                )}
              </div>
            )}

            {hudMode === "tokens" && (
              <div className="grid grid-cols-3 gap-3 text-center font-mono tabular-nums">
                <div className="border border-[#214056]/80 p-3 bg-[#030A11]">
                  <p className={`text-[9px] tracking-[0.2em] ${dimText}`}>
                    SESSION
                  </p>
                  <p className="text-lg text-[#EAF5FC] mt-1">
                    {usageTracker.sessionTotals.totalTokens.toLocaleString()}
                  </p>
                  <p className="text-[10px] text-[#70D9F5] mt-0.5">
                    $
                    {usageTracker
                      .estimateCost(usageTracker.sessionTotals)
                      .toFixed(4)}
                  </p>
                </div>
                <div className="border border-[#214056]/80 p-3 bg-[#030A11]">
                  <p className={`text-[9px] tracking-[0.2em] ${dimText}`}>
                    TODAY
                  </p>
                  <p className="text-lg text-[#EAF5FC] mt-1">
                    {usageTracker.todayTotals.totalTokens.toLocaleString()}
                  </p>
                  <p className="text-[10px] text-[#70D9F5] mt-0.5">
                    $
                    {usageTracker
                      .estimateCost(usageTracker.todayTotals)
                      .toFixed(4)}
                  </p>
                </div>
                <div className="border border-[#214056]/80 p-3 bg-[#030A11]">
                  <p className={`text-[9px] tracking-[0.2em] ${dimText}`}>
                    ALL TIME
                  </p>
                  <p className="text-lg text-[#EAF5FC] mt-1">
                    {usageTracker.allTimeTotals.totalTokens.toLocaleString()}
                  </p>
                  <p className="text-[10px] text-[#70D9F5] mt-0.5">
                    $
                    {usageTracker
                      .estimateCost(usageTracker.allTimeTotals)
                      .toFixed(4)}
                  </p>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* Mandatory permission-gated delete confirmation overlay */}
      {pendingDelete && (
        <div className="absolute inset-0 z-50 flex items-center justify-center p-4 bg-[#020508]/70 backdrop-blur-[2px]">
          <section
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="maverick-delete-title"
            className="w-[min(460px,92vw)] p-5 sm:p-6 hud-frame hud-frame-speaking"
          >
            <p
              id="maverick-delete-title"
              className="font-mono text-[11px] tracking-[0.26em] text-[#E6A29C] pb-3 mb-4 border-b border-[#C97A76]/30 uppercase"
            >
              [ • CONFIRM DELETION ]
            </p>
            <p className="text-xs sm:text-sm text-[#EAF5FC] leading-relaxed">
              Delete this {pendingDelete.isDirectory ? "folder" : "file"} from your Maverick workspace?
            </p>
            <div className="mt-3 p-3 bg-[#170B0C] border border-[#C97A76]/35 font-mono text-[11px] space-y-1">
              <p className="text-[#F5D3D0] break-all">{pendingDelete.relativePath}</p>
              <p className="text-[9px] tracking-[0.14em] text-[#B88985] uppercase">
                {pendingDelete.isDirectory
                  ? "FOLDER (INCLUDING CONTENTS)"
                  : `FILE · ${formatBytes(pendingDelete.sizeBytes)}`}
                {" · "}
                {isElectron ? "MOVES TO RECYCLE BIN" : "REMOVED FROM WORKSPACE"}
              </p>
            </div>
            <div className="mt-5 flex items-center justify-end gap-3 font-mono text-[10px] tracking-[0.18em]">
              <button
                type="button"
                onClick={() => void handleCancelDelete()}
                className="px-4 py-2 border border-[#4EC6EA]/40 text-[#9DD3EB] hover:bg-[#0D2130] cursor-pointer transition-colors"
              >
                CANCEL
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDelete()}
                className="px-4 py-2 border border-[#C97A76] bg-[#3B181A] text-[#FBE6E4] hover:bg-[#4F2124] cursor-pointer transition-colors"
              >
                CONFIRM DELETE
              </button>
            </div>
          </section>
        </div>
      )}

      {/* Brief system notice, active thinking task, preview label, or error */}
      {(voice.error || voice.thinkingTask || globePreview || notice) && (
        <div className="pointer-events-none absolute bottom-5 inset-x-0 z-20 flex justify-center px-6">
          <p
            className={`font-mono text-[10px] tracking-[0.2em] uppercase truncate max-w-[82vw] md:max-w-[calc(100vw-490px)] ${
              voice.error
                ? "text-[#FF6B61]"
                : voice.thinkingTask
                ? "text-[#34D399]"
                : accentText
            }`}
          >
            {voice.error ||
              (voice.thinkingTask
                ? `THINKING · ${voice.thinkingTask.replace(/_/g, " ")}`
                : globePreview
                ? `PREVIEW · ${globePreview.toUpperCase()} GLOBE (ZERO TOKENS)`
                : notice)}
          </p>
        </div>
      )}

      {/* Voice-only Transcript Drawer */}
      <TranscriptDrawer
        open={transcriptOpen}
        entries={voice.transcript}
        isConnected={voice.isConnected}
        onClose={() => setTranscriptOpen(false)}
        onClear={voice.clearTranscript}
        onSendText={voice.sendText}
      />

      {/* Industratech Engineering Inspector Drawer */}
      <EngineeringInspectorDrawer
        open={engineeringOpen}
        onClose={() => setEngineeringOpen(false)}
        snapshot={engineeringState}
        busyAction={engineeringBusy}
        feedback={engineeringFeedback}
        onRefresh={() => void fetchEngineeringState(false)}
        onOpenLatestPdf={() => void handleOpenLatestPdf()}
        onReloadKicad={() => void handleReloadKicad()}
        onRevertStage={(stage) => void handleRevertStage(stage)}
        onAnswerRequirement={handleAnswerRequirement}
        onSubmitCorrection={handleSubmitCorrection}
      />

      <OfflineIndicator />
    </div>
  );
}
