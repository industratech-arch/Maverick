import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Box,
  CheckCircle2,
  Cloud,
  CloudRain,
  CloudSnow,
  Cpu,
  ExternalLink,
  Globe,
  Info,
  Loader2,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  Minus,
  Monitor,
  Pencil,
  PhoneOff,
  RefreshCw,
  Send,
  Square,
  Sun,
  Wind,
  X,
} from "lucide-react";
import { DesktopHardwareView } from "./components/DesktopHardwareView";
import { EngineeringStudio } from "./components/EngineeringStudio";
import { OfflineIndicator } from "./components/OfflineIndicator";
import { SearchIntelView } from "./components/SearchIntelView";
import { TranscriptDrawer } from "./components/TranscriptDrawer";
import { UsagePanel } from "./components/UsagePanel";
import { VoiceField } from "./components/VoiceField";
import { VoicePicker } from "./components/VoicePicker";
import { useLiveVoice } from "./hooks/useLiveVoice";
import { useUsageTracker } from "./hooks/useUsageTracker";
import type {
  DesktopStatus,
  FreecadArtifact,
  HardwareDevice,
  KicadArtifact,
  SearchEntry,
  SystemMetrics,
  VoiceOption,
  WeatherData,
  WorkspaceTab,
} from "./types";

const FALLBACK_VOICES: VoiceOption[] = [
  { id: "Zephyr", name: "Zephyr", tone: "Warm, clear, natural" },
  { id: "Charon", name: "Charon", tone: "Calm, composed, low" },
  { id: "Aoede", name: "Aoede", tone: "Smooth, expressive, bright" },
  { id: "Puck", name: "Puck", tone: "Lively, crisp, conversational" },
  { id: "Kore", name: "Kore", tone: "Balanced, steady, articulate" },
  { id: "Fenrir", name: "Fenrir", tone: "Rich, grounded, reassuring" },
  { id: "Leda", name: "Leda", tone: "Soft, gentle, unhurried" },
  { id: "Orus", name: "Orus", tone: "Focused, resonant, direct" },
];

const QUICK_LAUNCH_APPS = [
  { id: "kicad", label: "KiCad" },
  { id: "freecad", label: "FreeCAD" },
  { id: "vscode", label: "VS Code" },
  { id: "chrome", label: "Chrome" },
  { id: "calculator", label: "Calculator" },
  { id: "terminal", label: "Terminal" },
];

const BACKDROP_IMAGE_SRC =
  "/src/assets/images/blue_liquid_backdrop_1797685713304.jpg";
const CITY_STORAGE_KEY = "maverick_weather_city_v1";
const DEVICES_STORAGE_KEY = "maverick_hardware_devices_v1";

function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h >= 24) {
    const d = Math.floor(h / 24);
    return `${d}d ${h % 24}h`;
  }
  return `${h}h ${m}m`;
}

function WeatherIcon({ condition }: { condition: string }) {
  const c = condition.toLowerCase();
  if (c.includes("rain") || c.includes("drizzle") || c.includes("thunder")) {
    return <CloudRain className="w-5 h-5 text-[#60B8FF]" />;
  }
  if (c.includes("snow")) {
    return <CloudSnow className="w-5 h-5 text-[#B4D8FF]" />;
  }
  if (c.includes("clear")) {
    return <Sun className="w-5 h-5 text-[#7EC8FF]" />;
  }
  return <Cloud className="w-5 h-5 text-[#8EA3BE]" />;
}

export default function App() {
  const bridge =
    typeof window !== "undefined" ? window.maverickDesktop : undefined;
  const isElectron = Boolean(bridge?.isDesktopApp);

  const [activeTab, setActiveTab] = useState<WorkspaceTab>("command");
  const [voices, setVoices] = useState<VoiceOption[]>(FALLBACK_VOICES);
  const [selectedVoice, setSelectedVoice] = useState("Zephyr");
  const [voicePickerOpen, setVoicePickerOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [desktopStatus, setDesktopStatus] = useState<DesktopStatus | null>(null);

  const [now, setNow] = useState(() => new Date());
  const [city, setCity] = useState(() => {
    try {
      return window.localStorage.getItem(CITY_STORAGE_KEY) || "London";
    } catch {
      return "London";
    }
  });
  const [editingCity, setEditingCity] = useState(false);
  const [cityDraft, setCityDraft] = useState(city);
  const [weather, setWeather] = useState<WeatherData | null>(null);
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [weatherLoading, setWeatherLoading] = useState(false);

  const [systemMetrics, setSystemMetrics] = useState<SystemMetrics | null>(null);
  const [searches, setSearches] = useState<SearchEntry[]>([]);
  const [kicadArtifacts, setKicadArtifacts] = useState<KicadArtifact[]>([]);
  const [freecadArtifacts, setFreecadArtifacts] = useState<FreecadArtifact[]>([]);
  const [quickPrompt, setQuickPrompt] = useState("");
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const [devices, setDevices] = useState<HardwareDevice[]>(() => {
    try {
      const raw = window.localStorage.getItem(DEVICES_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as HardwareDevice[]) : [];
    } catch {
      return [];
    }
  });

  const usageTracker = useUsageTracker();

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    window.setTimeout(() => {
      setToastMessage((cur) => (cur === message ? null : cur));
    }, 4500);
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(DEVICES_STORAGE_KEY, JSON.stringify(devices));
    } catch {
      // Ignore storage errors.
    }
  }, [devices]);

  // Live clock tick
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const fetchWeather = useCallback(async (targetCity: string) => {
    setWeatherLoading(true);
    setWeatherError(null);
    try {
      const res = await fetch(
        `/api/weather?city=${encodeURIComponent(targetCity.trim())}`
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Weather unavailable");
      setWeather(data as WeatherData);
    } catch (err) {
      setWeatherError(
        err instanceof Error ? err.message : "Could not load weather"
      );
    } finally {
      setWeatherLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchWeather(city);
    const interval = window.setInterval(() => void fetchWeather(city), 15 * 60_000);
    return () => window.clearInterval(interval);
  }, [city, fetchWeather]);

  // Real host telemetry
  useEffect(() => {
    let active = true;
    const loadSystem = () => {
      fetch("/api/system/status")
        .then((res) => (res.ok ? res.json() : null))
        .then((data: SystemMetrics | null) => {
          if (active && data) setSystemMetrics(data);
        })
        .catch(() => {});
    };
    loadSystem();
    const id = window.setInterval(loadSystem, 10_000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, []);

  // Load voices & desktop status
  useEffect(() => {
    let active = true;
    fetch("/api/voices")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { voices?: VoiceOption[] } | null) => {
        if (active && data?.voices && data.voices.length > 0) {
          setVoices(data.voices);
        }
      })
      .catch(() => {});
    fetch("/api/desktop/status")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: DesktopStatus | null) => {
        if (active && data) setDesktopStatus(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      void document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  const handleWeatherUpdate = useCallback((next: WeatherData) => {
    setWeather(next);
    setWeatherError(null);
  }, []);

  const handleSearchUpdate = useCallback((entry: SearchEntry) => {
    setSearches((prev) => [entry, ...prev].slice(0, 20));
  }, []);

  const handleEngineeringArtifact = useCallback(
    (kind: "kicad" | "freecad", artifact: KicadArtifact | FreecadArtifact) => {
      if (kind === "kicad") {
        setKicadArtifacts((prev) => [artifact as KicadArtifact, ...prev].slice(0, 10));
      } else {
        setFreecadArtifacts((prev) => [artifact as FreecadArtifact, ...prev].slice(0, 10));
      }
      setActiveTab("engineering");
    },
    []
  );

  const handleVoiceChange = useCallback((nextVoice: string) => {
    setSelectedVoice(nextVoice);
  }, []);

  const handleTranscriptPanelCommand = useCallback((open: boolean) => {
    setTranscriptOpen(open);
  }, []);

  const voice = useLiveVoice({
    voiceName: selectedVoice,
    onVoiceChange: handleVoiceChange,
    onTranscriptPanelCommand: handleTranscriptPanelCommand,
    onUsage: usageTracker.recordUsage,
    onWeatherUpdate: handleWeatherUpdate,
    onSearchUpdate: handleSearchUpdate,
    onEngineeringArtifact: handleEngineeringArtifact,
  });

  const handleLaunchApp = useCallback(
    async (appName: string) => {
      try {
        const res = await fetch("/api/desktop/launch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ appName }),
        });
        const data = (await res.json()) as { message?: string };
        showToast(data.message || `Launch requested for ${appName}.`);
      } catch {
        showToast(`Could not send launch request for ${appName}.`);
      }
    },
    [showToast]
  );

  const handleWindowAction = useCallback(
    async (action: "lock" | "open_documents") => {
      try {
        const res = await fetch("/api/desktop/window", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
        });
        const data = (await res.json()) as { message?: string };
        showToast(data.message || "Action complete.");
      } catch {
        showToast("Could not run system action.");
      }
    },
    [showToast]
  );

  const handleTriggerDevice = useCallback(
    async (device: HardwareDevice) => {
      try {
        const res = await fetch("/api/hardware/trigger", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: device.url,
            method: device.method,
            body: device.body,
          }),
        });
        const data = (await res.json()) as { message?: string };
        showToast(data.message || `Triggered ${device.name}.`);
      } catch {
        showToast(`Failed to reach ${device.name}.`);
      }
    },
    [showToast]
  );

  const handleCloseButton = useCallback(() => {
    voice.stop();
    if (isElectron && bridge?.closeApp) {
      void bridge.closeApp();
      return;
    }
    setUsageOpen(false);
    setVoicePickerOpen(false);
    setTranscriptOpen(false);
    showToast("Session stopped. In Maverick Desktop, × closes the app completely.");
  }, [bridge, isElectron, showToast, voice]);

  // Global hotkey refs
  const voiceStateRef = useRef(voice.state);
  const voicePickerOpenRef = useRef(voicePickerOpen);
  const usageOpenRef = useRef(usageOpen);
  const transcriptOpenRef = useRef(transcriptOpen);
  useEffect(() => {
    voiceStateRef.current = voice.state;
  }, [voice.state]);
  useEffect(() => {
    voicePickerOpenRef.current = voicePickerOpen;
  }, [voicePickerOpen]);
  useEffect(() => {
    usageOpenRef.current = usageOpen;
  }, [usageOpen]);
  useEffect(() => {
    transcriptOpenRef.current = transcriptOpen;
  }, [transcriptOpen]);

  const handlePrimaryAction = useCallback(() => {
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

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (e.key === "Escape") {
        if (usageOpenRef.current) {
          setUsageOpen(false);
          return;
        }
        if (voicePickerOpenRef.current) {
          setVoicePickerOpen(false);
          return;
        }
        if (transcriptOpenRef.current) {
          setTranscriptOpen(false);
          return;
        }
        if (voiceStateRef.current !== "idle") {
          voice.stop();
        }
        return;
      }

      if (isTyping || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;

      if (e.code === "Space") {
        if (voicePickerOpenRef.current || usageOpenRef.current) return;
        e.preventDefault();
        handlePrimaryAction();
        return;
      }

      if (e.key.toLowerCase() === "f") {
        toggleFullscreen();
      }
    };

    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [handlePrimaryAction, toggleFullscreen, voice]);

  const handleQuickPromptSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = quickPrompt.trim();
    if (!text) return;
    setQuickPrompt("");

    if (voice.isConnected) {
      voice.sendText(text);
      return;
    }

    if (/kicad|schematic|circuit|pcb/i.test(text)) {
      setActiveTab("engineering");
      showToast("Open Engineering Studio to generate and launch your KiCad schematic.");
      return;
    }

    if (/freecad|macro|enclosure|bracket|3d/i.test(text)) {
      setActiveTab("engineering");
      showToast("Open Engineering Studio to generate your FreeCAD macro.");
      return;
    }

    if (/weather/i.test(text)) {
      const m = text.match(/in\s+([a-zA-Z\s,]+)$/i);
      const targetCity = m ? m[1].trim() : city;
      setCity(targetCity);
      await fetchWeather(targetCity);
      showToast(`Updated weather for ${targetCity}.`);
      return;
    }

    // Default quick command when voice isn't connected: real Google web search!
    showToast("Searching the live web…");
    try {
      const res = await fetch("/api/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: text }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Search failed.");
      handleSearchUpdate(data as SearchEntry);
      setActiveTab("search");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not search the web.");
    }
  };

  const stateHeadline =
    voice.state === "connecting"
      ? "Connecting"
      : voice.state === "speaking"
      ? "Speaking"
      : voice.state === "listening" && voice.muted
      ? "Muted"
      : voice.state === "listening"
      ? "Listening"
      : voice.state === "error"
      ? "Connection interrupted"
      : "Ready when you are";

  const activeCaption =
    voice.state === "speaking" && voice.liveAssistantCaption
      ? voice.liveAssistantCaption
      : voice.liveAssistantCaption && voice.state === "listening"
      ? voice.liveAssistantCaption
      : "";

  const userLine =
    voice.state === "listening" || voice.state === "speaking"
      ? voice.liveUserCaption
      : "";

  const NAV_ITEMS: Array<{ id: WorkspaceTab; label: string }> = [
    { id: "command", label: "Command" },
    { id: "engineering", label: "Engineering" },
    { id: "search", label: "Search" },
    { id: "desktop", label: "Desktop" },
  ];

  const activeNotice = toastMessage || voice.latestDesktopAction?.message || null;

  return (
    <div className="relative h-dvh w-full flex flex-col bg-[#060A12] text-[#EAF2FB] overflow-hidden">
      {/* Dark-blue acoustic backdrop with soft dull-red wash when Maverick speaks */}
      <div className="pointer-events-none absolute inset-0 z-0" aria-hidden="true">
        <img
          src={BACKDROP_IMAGE_SRC}
          alt=""
          referrerPolicy="no-referrer"
          className="w-full h-full object-cover object-center opacity-35"
        />
        <div
          className={`absolute inset-0 transition-opacity duration-700 bg-[radial-gradient(circle_at_50%_46%,rgba(142,62,62,0.22)_0%,rgba(54,22,26,0.42)_48%,rgba(6,8,12,0.92)_100%)] ${
            voice.state === "speaking" ? "opacity-100" : "opacity-0"
          }`}
        />
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_45%,rgba(6,10,18,0.42)_0%,rgba(6,10,18,0.82)_65%,rgba(6,10,18,0.96)_100%)]" />
      </div>

      {/* Sleek Single-Row Window Header with REAL Close (×) & Minimize (−) */}
      <header className="relative z-20 h-14 px-4 lg:px-6 flex items-center justify-between gap-4 border-b border-[#1B283F]/80 bg-[#060A12]/80 backdrop-blur-md shrink-0">
        {/* Left: Brand + Live Clock */}
        <div className="flex items-center gap-4 min-w-0 shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab("command")}
            className="font-display text-base font-semibold tracking-tight text-[#EAF2FB] cursor-pointer whitespace-nowrap"
          >
            Maverick
          </button>
          <span
            className="hidden sm:inline-block h-4 w-px bg-[#1B283F]"
            aria-hidden="true"
          />
          <div className="hidden sm:flex items-baseline gap-2 font-mono tabular-nums text-xs text-[#8EA3BE] whitespace-nowrap">
            <span className="text-[#EAF2FB]">
              {now.toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
            </span>
            <span className="text-[#5D728F]">
              {now.toLocaleDateString([], {
                weekday: "short",
                month: "short",
                day: "numeric",
              })}
            </span>
          </div>
        </div>

        {/* Center: Clean Workspace Switcher */}
        <nav
          aria-label="Maverick workspaces"
          className="flex items-center gap-1 sm:gap-2 overflow-x-auto no-scrollbar"
        >
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`min-h-[36px] px-3 sm:px-3.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer relative ${
                activeTab === item.id
                  ? "text-[#EAF2FB]"
                  : "text-[#8EA3BE] hover:text-[#EAF2FB]"
              }`}
            >
              {item.label}
              {activeTab === item.id && (
                <span
                  aria-hidden="true"
                  className={`absolute left-3 right-3 -bottom-[9px] h-[2px] rounded-full transition-colors ${
                    voice.state === "speaking" ? "bg-[#C97A76]" : "bg-[#3B9EFF]"
                  }`}
                />
              )}
            </button>
          ))}
        </nav>

        {/* Right: Quiet Utilities + Real Close (×) */}
        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setUsageOpen(true)}
            title="Usage & Spend"
            className="min-h-[36px] px-2.5 rounded-lg text-xs font-mono tabular-nums text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#111A2B] transition-colors cursor-pointer hidden md:inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Activity className="w-3.5 h-3.5 text-[#60B8FF]" />
            <span>{usageTracker.sessionTotals.totalTokens.toLocaleString()}</span>
          </button>

          <button
            type="button"
            onClick={() => setVoicePickerOpen(true)}
            title="Change Voice"
            className="min-h-[36px] px-2.5 rounded-lg text-xs font-medium text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#111A2B] transition-colors cursor-pointer hidden md:inline-flex items-center whitespace-nowrap"
          >
            {selectedVoice}
          </button>

          <button
            type="button"
            onClick={() => setTranscriptOpen((prev) => !prev)}
            aria-label="Toggle transcript"
            title="Transcript"
            className={`min-w-[36px] min-h-[36px] inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer ${
              transcriptOpen
                ? "text-[#EAF2FB] bg-[#14233B]"
                : "text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#111A2B]"
            }`}
          >
            <MessageSquare className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            title="Fullscreen (F)"
            className="min-w-[36px] min-h-[36px] hidden sm:inline-flex items-center justify-center rounded-lg text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#111A2B] transition-colors cursor-pointer"
          >
            {isFullscreen ? (
              <Minimize2 className="w-4 h-4" />
            ) : (
              <Maximize2 className="w-4 h-4" />
            )}
          </button>

          {isElectron && bridge?.minimizeWindow && (
            <button
              type="button"
              onClick={() => void bridge.minimizeWindow?.()}
              aria-label="Minimize Maverick"
              title="Minimize"
              className="min-w-[36px] min-h-[36px] inline-flex items-center justify-center rounded-lg text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#111A2B] transition-colors cursor-pointer"
            >
              <Minus className="w-4 h-4" />
            </button>
          )}

          <button
            type="button"
            onClick={handleCloseButton}
            aria-label={isElectron ? "Close Maverick" : "Stop session"}
            title={isElectron ? "Close Maverick" : "Stop session"}
            className="min-w-[36px] min-h-[36px] inline-flex items-center justify-center rounded-lg text-[#8EA3BE] hover:text-[#F4C4BE] hover:bg-[#3A1E21] transition-colors cursor-pointer ml-0.5"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Content Stage + Collapsible Transcript Drawer */}
      <div className="relative z-10 flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 min-h-0 flex flex-col">
          {activeTab === "command" && (
            <main className="h-full min-h-0 grid grid-cols-1 lg:grid-cols-[260px_minmax(0,1fr)_272px] gap-4 p-4 lg:p-5 overflow-y-auto lg:overflow-hidden">
              {/* LEFT RAIL: Live Weather + Host PC Status */}
              <aside className="flex flex-col gap-4 min-h-0 order-2 lg:order-1">
                {/* Live Weather Panel */}
                <section className="rounded-2xl bg-[#0A101B]/85 border border-[#1B283F] p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[#8EA3BE]">
                      Weather
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setCityDraft(city);
                          setEditingCity((v) => !v);
                        }}
                        aria-label="Change city"
                        title="Change city"
                        className="w-7 h-7 rounded-md inline-flex items-center justify-center text-[#5D728F] hover:text-[#EAF2FB] hover:bg-[#142035] cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void fetchWeather(city)}
                        aria-label="Refresh weather"
                        title="Refresh weather"
                        className="w-7 h-7 rounded-md inline-flex items-center justify-center text-[#5D728F] hover:text-[#EAF2FB] hover:bg-[#142035] cursor-pointer"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${
                            weatherLoading ? "animate-spin text-[#60B8FF]" : ""
                          }`}
                        />
                      </button>
                    </div>
                  </div>

                  {editingCity && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const next = cityDraft.trim();
                        if (!next) return;
                        setCity(next);
                        try {
                          window.localStorage.setItem(CITY_STORAGE_KEY, next);
                        } catch {}
                        setEditingCity(false);
                      }}
                      className="flex gap-1.5"
                    >
                      <input
                        type="text"
                        value={cityDraft}
                        onChange={(e) => setCityDraft(e.target.value)}
                        placeholder="City name"
                        autoFocus
                        className="flex-1 min-w-0 min-h-[32px] px-2.5 rounded-lg bg-[#060A12] border border-[#1B283F] text-xs text-[#EAF2FB] focus:outline-none focus:border-[#3B9EFF]"
                      />
                      <button
                        type="submit"
                        className="min-h-[32px] px-2.5 rounded-lg bg-[#15243B] text-xs text-[#EAF2FB] hover:bg-[#1D3252] cursor-pointer"
                      >
                        Set
                      </button>
                    </form>
                  )}

                  {weather ? (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="font-mono tabular-nums text-3xl font-medium text-[#EAF2FB] leading-none">
                            {Math.round(weather.temperatureC)}°C
                          </p>
                          <p className="mt-1 text-xs text-[#EAF2FB]">
                            {weather.location}
                          </p>
                          <p className="text-[11px] text-[#8EA3BE]">
                            {weather.condition} · H:{Math.round(weather.highC)}° L:
                            {Math.round(weather.lowC)}°
                          </p>
                        </div>
                        <WeatherIcon condition={weather.condition} />
                      </div>

                      <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-[#8EA3BE] border-t border-[#1B283F]/75 pt-2.5">
                        <span className="inline-flex items-center gap-1">
                          <Wind className="w-3 h-3 text-[#60B8FF]" />
                          {weather.windKmh} km/h
                        </span>
                        <span>RH {weather.humidity}%</span>
                        <span>Feels {Math.round(weather.feelsLikeC)}°</span>
                      </div>

                      {weather.hourly.length > 0 && (
                        <div className="grid grid-cols-5 gap-1 pt-1">
                          {weather.hourly.map((h) => (
                            <div
                              key={h.time}
                              className="text-center font-mono tabular-nums"
                            >
                              <p className="text-[10px] text-[#5D728F]">
                                {h.time.slice(0, 2)}h
                              </p>
                              <p className="text-[11px] text-[#EAF2FB]">
                                {Math.round(h.tempC)}°
                              </p>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  ) : weatherError ? (
                    <p className="text-xs text-[#F0A097]">{weatherError}</p>
                  ) : (
                    <p className="text-xs text-[#5D728F]">Loading live weather…</p>
                  )}
                </section>

                {/* Live Host System Status Panel */}
                <section className="rounded-2xl bg-[#0A101B]/85 border border-[#1B283F] p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[#8EA3BE]">
                      System
                    </span>
                    <Monitor className="w-3.5 h-3.5 text-[#60B8FF]" />
                  </div>

                  {systemMetrics ? (
                    <div className="space-y-3">
                      <div>
                        <p className="text-sm font-medium text-[#EAF2FB] truncate">
                          {systemMetrics.hostname}
                        </p>
                        <p className="text-[11px] text-[#5D728F] font-mono">
                          {systemMetrics.platform} · {systemMetrics.cpuCores} cores · up{" "}
                          {formatUptime(systemMetrics.uptimeSeconds)}
                        </p>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
                          <span className="text-[#8EA3BE]">Memory</span>
                          <span className="text-[#EAF2FB]">
                            {systemMetrics.memoryUsedGb} / {systemMetrics.memoryTotalGb} GB (
                            {systemMetrics.memoryPercent}%)
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-[#131F33] overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all duration-500 ${
                              voice.state === "speaking"
                                ? "bg-[#C97A76]"
                                : "bg-[#3B9EFF]"
                            }`}
                            style={{ width: `${systemMetrics.memoryPercent}%` }}
                          />
                        </div>
                      </div>

                      <div className="flex items-center justify-between text-[11px] font-mono tabular-nums border-t border-[#1B283F]/75 pt-2.5 text-[#8EA3BE]">
                        <span>Load (1m)</span>
                        <span className="text-[#EAF2FB]">
                          {systemMetrics.loadAvg1m.toFixed(2)}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs text-[#5D728F]">Reading host status…</p>
                  )}
                </section>
              </aside>

              {/* CENTER STAGE: Geodesic Orb + Always-Visible Start/Stop Dock */}
              <section className="min-h-0 flex flex-col items-center justify-between py-2 order-1 lg:order-2">
                <div className="flex-1 min-h-0 flex flex-col items-center justify-center text-center">
                  <VoiceField
                    state={voice.state}
                    muted={voice.muted}
                    isFullscreen={isFullscreen}
                    inputLevelRef={voice.inputLevelRef}
                    outputLevelRef={voice.outputLevelRef}
                    outputAnalyserRef={voice.outputAnalyserRef}
                    onActivate={handlePrimaryAction}
                  />

                  <h1 className="mt-1 font-display text-[clamp(1.35rem,2.1vw,1.8rem)] font-semibold tracking-tight text-[#EAF2FB]">
                    {stateHeadline}
                  </h1>

                  <div className="mt-1.5 min-h-[2.75rem] max-w-lg px-2 flex flex-col items-center justify-start gap-1">
                    {voice.error ? (
                      <p className="text-xs sm:text-sm text-[#F0A097] line-clamp-2">
                        {voice.error}
                      </p>
                    ) : voice.isConnected ? (
                      <>
                        {userLine && (
                          <p className="text-xs text-[#8EA3BE] line-clamp-1">
                            “{userLine.trim()}”
                          </p>
                        )}
                        {activeCaption ? (
                          <p className="text-sm text-[#EAF2FB] line-clamp-2 leading-snug">
                            {activeCaption.trim()}
                          </p>
                        ) : !userLine ? (
                          <p className="text-xs sm:text-sm text-[#8EA3BE]">
                            Ask for the weather, search the web, launch apps, or generate KiCad / FreeCAD files.
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <p className="text-xs sm:text-sm text-[#8EA3BE]">
                        Voice command ready · Weather, live web search, PC control, KiCad &amp; FreeCAD
                      </p>
                    )}
                  </div>
                </div>

                {/* ALWAYS-VISIBLE Primary Dock + Compact Command Bar */}
                <div className="w-full max-w-lg flex flex-col items-center gap-2.5 pt-2 shrink-0">
                  <div className="flex items-center justify-center gap-2.5">
                    {voice.state === "idle" || voice.state === "error" ? (
                      <button
                        type="button"
                        onClick={() => void voice.start()}
                        className="min-h-[48px] px-7 rounded-full bg-[#EAF2FB] text-[#060A12] hover:bg-[#60B8FF] font-medium text-sm inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#60B8FF] focus-visible:ring-offset-2 focus-visible:ring-offset-[#060A12]"
                      >
                        <Mic className="w-4 h-4" />
                        <span>
                          {voice.state === "error" ? "Try again" : "Start talking"}
                        </span>
                      </button>
                    ) : voice.state === "connecting" ? (
                      <button
                        type="button"
                        onClick={voice.stop}
                        className="min-h-[48px] px-7 rounded-full bg-[#111A2B] border border-[#223452] text-[#EAF2FB] hover:border-[#34507C] font-medium text-sm inline-flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Loader2 className="w-4 h-4 animate-spin text-[#60B8FF]" />
                        <span>Cancel</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={voice.toggleMute}
                          aria-label={
                            voice.muted ? "Unmute microphone" : "Mute microphone"
                          }
                          className={`min-w-[48px] min-h-[48px] rounded-full border inline-flex items-center justify-center transition-colors cursor-pointer shrink-0 ${
                            voice.muted
                              ? "bg-[#122238] border-[#3B9EFF]/65 text-[#7EC8FF]"
                              : "bg-[#0C121E] border-[#1B283F] text-[#EAF2FB] hover:border-[#3B9EFF]"
                          }`}
                        >
                          {voice.muted ? (
                            <MicOff className="w-4 h-4" />
                          ) : (
                            <Mic className="w-4 h-4" />
                          )}
                        </button>

                        {voice.state === "speaking" && (
                          <button
                            type="button"
                            onClick={voice.interrupt}
                            className="min-h-[48px] px-5 rounded-full bg-[#0C121E] border border-[#1B283F] text-[#EAF2FB] hover:border-[#3B9EFF] font-medium text-sm inline-flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                          >
                            <Square className="w-3.5 h-3.5 fill-current text-[#C97A76]" />
                            <span>Interrupt</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={voice.stop}
                          className="min-h-[48px] px-6 rounded-full bg-[#2A171A] border border-[#7E423F] text-[#F4C4BE] hover:bg-[#3A1E21] font-medium text-sm inline-flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                        >
                          <PhoneOff className="w-4 h-4" />
                          <span>Stop</span>
                        </button>
                      </>
                    )}
                  </div>

                  <form
                    onSubmit={(e) => void handleQuickPromptSubmit(e)}
                    className="w-full flex items-center gap-2"
                  >
                    <input
                      type="text"
                      value={quickPrompt}
                      onChange={(e) => setQuickPrompt(e.target.value)}
                      placeholder={
                        voice.isConnected
                          ? "Send a typed command to Maverick…"
                          : "Ask anything (runs live web search) or press Space to talk…"
                      }
                      className="flex-1 min-w-0 min-h-[40px] px-3.5 rounded-xl bg-[#0A101B]/90 border border-[#1B283F] text-xs sm:text-sm text-[#EAF2FB] placeholder:text-[#5D728F] focus:outline-none focus:border-[#3B9EFF]"
                    />
                    <button
                      type="submit"
                      aria-label="Send command"
                      className="min-w-[40px] min-h-[40px] rounded-xl bg-[#111A2B] border border-[#243552] text-[#EAF2FB] hover:border-[#3B9EFF] inline-flex items-center justify-center cursor-pointer shrink-0"
                    >
                      <Send className="w-4 h-4 text-[#60B8FF]" />
                    </button>
                  </form>

                  <p className="text-[11px] text-[#5D728F] tracking-wide">
                    Space to talk / mute · Esc to stop · Ctrl+Shift+M to summon
                  </p>
                </div>
              </section>

              {/* RIGHT RAIL: Quick Engineering Launch + Live Actions Feed */}
              <aside className="flex flex-col gap-4 min-h-0 order-3">
                {/* Quick Launch */}
                <section className="rounded-2xl bg-[#0A101B]/85 border border-[#1B283F] p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-[#8EA3BE]">
                      Quick Launch
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveTab("desktop")}
                      className="text-[11px] text-[#60B8FF] hover:underline cursor-pointer"
                    >
                      All apps
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    {QUICK_LAUNCH_APPS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => void handleLaunchApp(item.label)}
                        className="min-h-[38px] px-3 rounded-lg bg-[#060A12] border border-[#1B283F] hover:border-[#3B9EFF]/70 text-xs font-medium text-[#EAF2FB] text-left transition-colors cursor-pointer truncate"
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>

                  <div className="grid grid-cols-2 gap-2 pt-1 border-t border-[#1B283F]/75">
                    <button
                      type="button"
                      onClick={() => setActiveTab("engineering")}
                      className="min-h-[34px] px-2.5 rounded-lg bg-[#101C2F] text-[11px] font-medium text-[#7EC8FF] hover:bg-[#172842] inline-flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Cpu className="w-3.5 h-3.5" />
                      KiCad Studio
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab("engineering")}
                      className="min-h-[34px] px-2.5 rounded-lg bg-[#101C2F] text-[11px] font-medium text-[#7EC8FF] hover:bg-[#172842] inline-flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <Box className="w-3.5 h-3.5" />
                      FreeCAD
                    </button>
                  </div>
                </section>

                {/* Live Activity & Latest Intel */}
                <section className="flex-1 min-h-0 rounded-2xl bg-[#0A101B]/85 border border-[#1B283F] p-4 flex flex-col gap-3">
                  <div className="flex items-center justify-between shrink-0">
                    <span className="text-xs font-medium text-[#8EA3BE]">
                      Activity &amp; Intel
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveTab("search")}
                      className="text-[11px] text-[#60B8FF] hover:underline cursor-pointer inline-flex items-center gap-1"
                    >
                      <Globe className="w-3 h-3" />
                      Web
                    </button>
                  </div>

                  <div className="flex-1 min-h-0 overflow-y-auto quiet-scroll space-y-2.5 pr-1">
                    {searches[0] && (
                      <button
                        type="button"
                        onClick={() => setActiveTab("search")}
                        className="w-full text-left rounded-xl bg-[#060A12] border border-[#1B283F] hover:border-[#3B9EFF]/60 p-3 space-y-1 cursor-pointer"
                      >
                        <p className="text-[11px] font-medium text-[#7EC8FF] flex items-center gap-1">
                          <ExternalLink className="w-3 h-3" />
                          Latest search
                        </p>
                        <p className="text-xs text-[#EAF2FB] line-clamp-1 font-medium">
                          {searches[0].query}
                        </p>
                        <p className="text-[11px] text-[#8EA3BE] line-clamp-3 leading-relaxed">
                          {searches[0].answer}
                        </p>
                      </button>
                    )}

                    {voice.desktopActions.length > 0 ? (
                      voice.desktopActions.slice(0, 6).map((item) => (
                        <div
                          key={item.id}
                          className="flex items-start gap-2 text-xs"
                        >
                          {item.executed ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-[#60B8FF] shrink-0 mt-0.5" />
                          ) : (
                            <Info className="w-3.5 h-3.5 text-[#8EA3BE] shrink-0 mt-0.5" />
                          )}
                          <div className="min-w-0">
                            <p className="text-[#D4E2F2] leading-snug">
                              {item.message}
                            </p>
                            <p className="font-mono tabular-nums text-[10px] text-[#5D728F]">
                              {new Date(item.timestamp).toLocaleTimeString([], {
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </p>
                          </div>
                        </div>
                      ))
                    ) : !searches[0] ? (
                      <div className="text-xs text-[#5D728F] leading-relaxed space-y-2">
                        <p>Try asking Maverick:</p>
                        <p className="text-[#8EA3BE]">
                          “What&apos;s the weather in Cape Town?”
                        </p>
                        <p className="text-[#8EA3BE]">
                          “Search the web for ESP32-S3 pinout.”
                        </p>
                        <p className="text-[#8EA3BE]">
                          “Create a 5V regulator schematic in KiCad.”
                        </p>
                        <p className="text-[#8EA3BE]">
                          “Make an enclosure macro in FreeCAD.”
                        </p>
                      </div>
                    ) : null}
                  </div>
                </section>
              </aside>
            </main>
          )}

          {activeTab === "engineering" && (
            <EngineeringStudio
              desktopMode={Boolean(desktopStatus?.desktopMode)}
              kicadArtifacts={kicadArtifacts}
              freecadArtifacts={freecadArtifacts}
              onKicadCreated={(a) => setKicadArtifacts((prev) => [a, ...prev].slice(0, 10))}
              onFreecadCreated={(a) => setFreecadArtifacts((prev) => [a, ...prev].slice(0, 10))}
              onNotify={showToast}
            />
          )}

          {activeTab === "search" && (
            <SearchIntelView
              entries={searches}
              onNewSearch={handleSearchUpdate}
            />
          )}

          {activeTab === "desktop" && (
            <DesktopHardwareView
              status={desktopStatus}
              devices={devices}
              onAddDevice={(d) => setDevices((prev) => [d, ...prev])}
              onRemoveDevice={(id) =>
                setDevices((prev) => prev.filter((d) => d.id !== id))
              }
              onLaunchApp={handleLaunchApp}
              onWindowAction={handleWindowAction}
              onTriggerDevice={handleTriggerDevice}
            />
          )}
        </div>

        <TranscriptDrawer
          open={transcriptOpen}
          entries={voice.transcript}
          isConnected={voice.isConnected}
          onClose={() => setTranscriptOpen(false)}
          onClear={voice.clearTranscript}
          onSendText={voice.sendText}
        />
      </div>

      <VoicePicker
        open={voicePickerOpen}
        voices={voices}
        selectedVoice={selectedVoice}
        isConnected={voice.isConnected}
        onSelect={voice.switchVoice}
        onClose={() => setVoicePickerOpen(false)}
      />

      <UsagePanel
        open={usageOpen}
        sessionTotals={usageTracker.sessionTotals}
        todayTotals={usageTracker.todayTotals}
        allTimeTotals={usageTracker.allTimeTotals}
        rates={usageTracker.rates}
        estimateCost={usageTracker.estimateCost}
        onUpdateRates={usageTracker.updateRates}
        onReset={usageTracker.resetUsage}
        onClose={() => setUsageOpen(false)}
      />

      {activeNotice && (
        <div
          role="status"
          className="fixed bottom-4 right-4 z-40 max-w-sm inline-flex items-start gap-2.5 rounded-xl bg-[#0F1727]/95 backdrop-blur-md border border-[#1B283F] px-4 py-3 text-sm text-[#EAF2FB]"
        >
          <Info className="w-4 h-4 text-[#60B8FF] shrink-0 mt-0.5" />
          <span className="leading-snug">{activeNotice}</span>
        </div>
      )}

      <OfflineIndicator />
    </div>
  );
}
