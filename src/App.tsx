import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Info, Loader2, Maximize2, Mic, MicOff, Minimize2, PhoneOff, Square } from "lucide-react";
import { DesktopPanel } from "./components/DesktopPanel";
import { OfflineIndicator } from "./components/OfflineIndicator";
import { PWAInstallButton } from "./components/PWAInstallButton";
import { TranscriptDrawer } from "./components/TranscriptDrawer";
import { UsagePanel } from "./components/UsagePanel";
import { VoiceField } from "./components/VoiceField";
import { VoicePicker } from "./components/VoicePicker";
import { useLiveVoice } from "./hooks/useLiveVoice";
import { useUsageTracker } from "./hooks/useUsageTracker";
import type { DesktopStatus, VoiceOption } from "./types";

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

const BACKDROP_IMAGE_SRC = "/src/assets/images/blue_liquid_backdrop_1797685713304.jpg";

export default function App() {
  const [voices, setVoices] = useState<VoiceOption[]>(FALLBACK_VOICES);
  const [selectedVoice, setSelectedVoice] = useState("Zephyr");
  const [voicePickerOpen, setVoicePickerOpen] = useState(false);
  const [desktopOpen, setDesktopOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [desktopStatus, setDesktopStatus] = useState<DesktopStatus | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const usageTracker = useUsageTracker();

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      void document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/voices")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { voices?: VoiceOption[] } | null) => {
        if (active && data?.voices && data.voices.length > 0) {
          setVoices(data.voices);
        }
      })
      .catch(() => {
        // Keep curated preset list if request fails.
      });
    fetch("/api/desktop/status")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: DesktopStatus | null) => {
        if (active && data) {
          setDesktopStatus(data);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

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
  });

  // Keep latest voice callbacks/state accessible inside global hotkey handler.
  const voiceStateRef = useRef(voice.state);
  const voicePickerOpenRef = useRef(voicePickerOpen);
  const desktopOpenRef = useRef(desktopOpen);
  const usageOpenRef = useRef(usageOpen);
  const transcriptOpenRef = useRef(transcriptOpen);
  useEffect(() => {
    voiceStateRef.current = voice.state;
  }, [voice.state]);
  useEffect(() => {
    voicePickerOpenRef.current = voicePickerOpen;
  }, [voicePickerOpen]);
  useEffect(() => {
    desktopOpenRef.current = desktopOpen;
  }, [desktopOpen]);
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
          target.isContentEditable);

      if (e.key === "Escape") {
        if (usageOpenRef.current) {
          setUsageOpen(false);
          return;
        }
        if (desktopOpenRef.current) {
          setDesktopOpen(false);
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
        if (
          voicePickerOpenRef.current ||
          desktopOpenRef.current ||
          usageOpenRef.current
        ) {
          return;
        }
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

  const hotkeyHint =
    voice.state === "idle" || voice.state === "error"
      ? "Press Space to start talking"
      : voice.state === "connecting"
      ? "Press Space or Esc to cancel"
      : voice.state === "speaking"
      ? "Space to interrupt · Esc to end"
      : voice.muted
      ? "Space to unmute · Esc to end"
      : "Space to mute · Esc to end";

  return (
    <div className="relative h-dvh w-full flex flex-col bg-[#060A12] text-[#EAF2FB] overflow-hidden">
      {/* Dark-blue liquid acoustic chamber backdrop with soft dull-red speaking wash */}
      <div className="pointer-events-none absolute inset-0 z-0" aria-hidden="true">
        <img
          src={BACKDROP_IMAGE_SRC}
          alt=""
          referrerPolicy="no-referrer"
          className="w-full h-full object-cover object-center opacity-45"
        />
        <div
          className={`absolute inset-0 transition-opacity duration-700 bg-[radial-gradient(circle_at_50%_46%,rgba(142,62,62,0.22)_0%,rgba(54,22,26,0.42)_48%,rgba(6,8,12,0.92)_100%)] ${
            voice.state === "speaking" ? "opacity-100" : "opacity-0"
          }`}
        />
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_46%,rgba(6,10,18,0.42)_0%,rgba(6,10,18,0.78)_62%,rgba(6,10,18,0.95)_100%)]" />
        <div className="absolute inset-0 bg-gradient-to-b from-[#060A12]/72 via-transparent to-[#060A12]/88" />
      </div>

      {/* Top Bar — serene single row; quiets subtly in fullscreen until hovered */}
      <header
        className={`relative z-10 h-16 px-6 lg:px-10 flex items-center justify-between gap-8 border-b border-[#1B283F]/65 shrink-0 transition-opacity duration-300 ${
          isFullscreen ? "opacity-45 hover:opacity-100 focus-within:opacity-100" : "opacity-100"
        }`}
      >
        <a
          href="/"
          className="font-display text-lg font-semibold tracking-tight text-[#EAF2FB] whitespace-nowrap shrink-0"
        >
          Maverick
        </a>

        <nav className="flex items-center gap-5 sm:gap-6 shrink-0">
          <button
            type="button"
            onClick={() => setDesktopOpen(true)}
            className="min-h-[40px] text-sm font-medium text-[#8EA3BE] hover:text-[#EAF2FB] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Desktop
          </button>
          <button
            type="button"
            onClick={() => setUsageOpen(true)}
            className="min-h-[40px] text-sm font-medium text-[#8EA3BE] hover:text-[#EAF2FB] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Usage
          </button>
          <button
            type="button"
            onClick={() => setVoicePickerOpen(true)}
            className="min-h-[40px] text-sm font-medium text-[#8EA3BE] hover:text-[#EAF2FB] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {selectedVoice}
          </button>
          <button
            type="button"
            onClick={() => setTranscriptOpen((prev) => !prev)}
            className={`min-h-[40px] text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              transcriptOpen
                ? "text-[#EAF2FB] underline underline-offset-8 decoration-[#3B9EFF]"
                : "text-[#8EA3BE] hover:text-[#EAF2FB]"
            }`}
          >
            Transcript
          </button>
          <PWAInstallButton />
          <button
            type="button"
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            title={isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
            className="min-w-[40px] min-h-[40px] inline-flex items-center justify-center rounded-lg text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#111A2B]/70 transition-colors shrink-0 cursor-pointer"
          >
            {isFullscreen ? (
              <Minimize2 className="w-4 h-4" />
            ) : (
              <Maximize2 className="w-4 h-4" />
            )}
          </button>
        </nav>
      </header>

      {/* Main Split Stage (Transcript collapses cleanly when closed) */}
      <div className="relative z-10 flex-1 min-h-0 flex">
        <main className="flex-1 min-w-0 flex flex-col items-center justify-between px-6 py-5 sm:py-8 lg:py-9">
          <div className="h-1 shrink-0" aria-hidden="true" />

          {/* Dominant Blue Liquid-Water Globe + Live Spoken Captions */}
          <div className="w-full max-w-2xl flex flex-col items-center text-center">
            <VoiceField
              state={voice.state}
              muted={voice.muted}
              isFullscreen={isFullscreen}
              inputLevelRef={voice.inputLevelRef}
              outputLevelRef={voice.outputLevelRef}
              outputAnalyserRef={voice.outputAnalyserRef}
              onActivate={handlePrimaryAction}
            />

            <h1
              className="mt-1 font-display text-[clamp(1.65rem,2.6vw,2.15rem)] font-semibold tracking-tight text-[#EAF2FB]"
              style={{ textWrap: "balance" }}
            >
              {stateHeadline}
            </h1>

            <div className="mt-3 min-h-[4.75rem] w-full max-w-xl flex flex-col items-center justify-start gap-2">
              {voice.error ? (
                <p className="text-sm sm:text-[15px] text-[#F0A097] leading-relaxed max-w-md">
                  {voice.error}
                </p>
              ) : voice.isConnected ? (
                <>
                  {userLine && (
                    <p className="text-sm text-[#8EA3BE] leading-snug line-clamp-1">
                      “{userLine.trim()}”
                    </p>
                  )}
                  {activeCaption ? (
                    <p
                      className="text-base sm:text-[17px] text-[#EAF2FB] leading-relaxed line-clamp-3"
                      style={{ textWrap: "balance" }}
                    >
                      {activeCaption.trim()}
                    </p>
                  ) : !userLine ? (
                    <p className="text-sm sm:text-[15px] text-[#8EA3BE] leading-relaxed">
                      Speak naturally — ask anything or interrupt anytime.
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="text-sm sm:text-[15px] text-[#8EA3BE] leading-relaxed max-w-md">
                  Speak a command and hear a fluid, natural reply in real time.
                </p>
              )}
            </div>
          </div>

          {/* Bottom Control Dock + quiet Space hotkey hint */}
          <div className="w-full flex flex-col items-center gap-3 pt-3 shrink-0">
            <div className="flex items-center justify-center gap-3">
              {voice.state === "idle" || voice.state === "error" ? (
                <button
                  type="button"
                  onClick={() => void voice.start()}
                  className="min-h-[54px] px-8 rounded-full bg-[#EAF2FB] text-[#060A12] hover:bg-[#60B8FF] font-medium text-[15px] inline-flex items-center gap-2.5 transition-colors duration-200 cursor-pointer whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#60B8FF] focus-visible:ring-offset-4 focus-visible:ring-offset-[#060A12]"
                >
                  <Mic className="w-4 h-4" />
                  <span>{voice.state === "error" ? "Try again" : "Start talking"}</span>
                </button>
              ) : voice.state === "connecting" ? (
                <button
                  type="button"
                  onClick={voice.stop}
                  className="min-h-[54px] px-8 rounded-full bg-[#111A2B] border border-[#223452] text-[#EAF2FB] hover:border-[#34507C] font-medium text-[15px] inline-flex items-center gap-2.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Loader2 className="w-4 h-4 animate-spin text-[#60B8FF]" />
                  <span>Cancel</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={voice.toggleMute}
                    aria-label={voice.muted ? "Unmute microphone" : "Mute microphone"}
                    className={`min-w-[54px] min-h-[54px] rounded-full border inline-flex items-center justify-center transition-colors cursor-pointer shrink-0 ${
                      voice.muted
                        ? "bg-[#122238] border-[#3B9EFF]/65 text-[#7EC8FF]"
                        : "bg-[#0C121E] border-[#1B283F] text-[#EAF2FB] hover:bg-[#111A2B] hover:border-[#2C4266]"
                    }`}
                  >
                    {voice.muted ? (
                      <MicOff className="w-5 h-5" />
                    ) : (
                      <Mic className="w-5 h-5" />
                    )}
                  </button>

                  {voice.state === "speaking" && (
                    <button
                      type="button"
                      onClick={voice.interrupt}
                      className="min-h-[54px] px-6 rounded-full bg-[#0C121E] border border-[#1B283F] text-[#EAF2FB] hover:bg-[#111A2B] hover:border-[#2C4266] font-medium text-[15px] inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <Square className="w-3.5 h-3.5 fill-current text-[#C97A76]" />
                      <span>Stop speaking</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={voice.stop}
                    className="min-h-[54px] px-7 rounded-full bg-[#131D2E] border border-[#253654] text-[#EAF2FB] hover:bg-[#241A1D] hover:border-[#6B3A35] hover:text-[#F4C4BE] font-medium text-[15px] inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <PhoneOff className="w-4 h-4" />
                    <span>End</span>
                  </button>
                </>
              )}
            </div>

            <p className="text-xs text-[#5D728F] tracking-wide">
              {hotkeyHint}
            </p>
          </div>
        </main>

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

      <DesktopPanel
        open={desktopOpen}
        status={desktopStatus}
        actions={voice.desktopActions}
        onClose={() => setDesktopOpen(false)}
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

      {voice.latestDesktopAction && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-40 max-w-sm inline-flex items-start gap-2.5 rounded-xl bg-[#0F1727]/95 backdrop-blur-md border border-[#1B283F] px-4 py-3 text-sm text-[#EAF2FB]"
        >
          {voice.latestDesktopAction.executed ? (
            <CheckCircle2 className="w-4 h-4 text-[#60B8FF] shrink-0 mt-0.5" />
          ) : (
            <Info className="w-4 h-4 text-[#8EA3BE] shrink-0 mt-0.5" />
          )}
          <span className="leading-snug">
            {voice.latestDesktopAction.message}
          </span>
        </div>
      )}

      <OfflineIndicator />
    </div>
  );
}
