import { useCallback, useEffect, useRef, useState } from "react";
import {
  base64Pcm24kToFloat32,
  computeRms,
  float32ToPcm16k,
  int16ToBase64,
} from "../audio/pcmAudio";
import type {
  DesktopActionLog,
  EngineeringWorkspaceSnapshot,
  FreecadArtifact,
  GoogleTaskRecord,
  KicadArtifact,
  PendingDeleteRequest,
  SearchEntry,
  TranscriptEntry,
  TurnUsage,
  VoiceState,
  WeatherData,
  WorkspaceConfig,
} from "../types";
import { getAccessToken, notifyAuthRequired } from "../lib/auth";

const WORKLET_CODE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Float32Array(2048);
    this._offset = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];
    let idx = 0;
    while (idx < channel.length) {
      const space = this._buffer.length - this._offset;
      const toCopy = Math.min(space, channel.length - idx);
      this._buffer.set(channel.subarray(idx, idx + toCopy), this._offset);
      this._offset += toCopy;
      idx += toCopy;
      if (this._offset >= this._buffer.length) {
        this.port.postMessage(this._buffer.slice(0));
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
`;

interface ServerEvent {
  type:
    | "ready"
    | "audio"
    | "inputTranscript"
    | "outputTranscript"
    | "interrupted"
    | "turnComplete"
    | "thinking"
    | "command"
    | "desktopAction"
    | "usage"
    | "weatherUpdate"
    | "searchUpdate"
    | "googleTasksUpdate"
    | "workspaceUpdate"
    | "pendingDeleteUpdate"
    | "engineeringArtifact"
    | "engineeringState"
    | "authenticated"
    | "authRequired"
    | "closed"
    | "error";
  data?: string;
  text?: string;
  active?: boolean;
  task?: string;
  voiceName?: string;
  message?: string;
  name?: string;
  args?: Record<string, unknown>;
  action?: DesktopActionLog;
  usage?: TurnUsage;
  weather?: WeatherData;
  search?: SearchEntry;
  tasks?: GoogleTaskRecord[];
  workspace?: WorkspaceConfig;
  pendingDelete?: PendingDeleteRequest | null;
  kind?: "kicad" | "freecad";
  artifact?: KicadArtifact | FreecadArtifact;
  engineeringState?: EngineeringWorkspaceSnapshot;
}

interface UseLiveVoiceOptions {
  voiceName: string;
  onVoiceChange: (nextVoice: string) => void;
  onTranscriptPanelCommand: (open: boolean) => void;
  onHudModeCommand?: (mode: string) => void;
  onPreviewGlobeCommand?: (state: string) => void;
  onCheckUpdatesCommand?: () => void;
  onMoveScreenCommand?: (screenNumber: number) => void;
  onUsage?: (usage: TurnUsage) => void;
  onWeatherUpdate?: (weather: WeatherData) => void;
  onSearchUpdate?: (search: SearchEntry) => void;
  onGoogleTasksUpdate?: (tasks: GoogleTaskRecord[]) => void;
  onWorkspaceUpdate?: (workspace: WorkspaceConfig) => void;
  onPendingDeleteUpdate?: (pending: PendingDeleteRequest | null) => void;
  onEngineeringArtifact?: (
    kind: "kicad" | "freecad",
    artifact: KicadArtifact | FreecadArtifact
  ) => void;
  onEngineeringStateUpdate?: (snapshot: EngineeringWorkspaceSnapshot) => void;
}

export function useLiveVoice({
  voiceName,
  onVoiceChange,
  onTranscriptPanelCommand,
  onHudModeCommand,
  onPreviewGlobeCommand,
  onCheckUpdatesCommand,
  onMoveScreenCommand,
  onUsage,
  onWeatherUpdate,
  onSearchUpdate,
  onGoogleTasksUpdate,
  onWorkspaceUpdate,
  onPendingDeleteUpdate,
  onEngineeringArtifact,
  onEngineeringStateUpdate,
}: UseLiveVoiceOptions) {
  const [state, setState] = useState<VoiceState>("idle");
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [liveUserCaption, setLiveUserCaption] = useState("");
  const [liveAssistantCaption, setLiveAssistantCaption] = useState("");
  const [isConnected, setIsConnected] = useState(false);
  const [desktopActions, setDesktopActions] = useState<DesktopActionLog[]>([]);
  const [latestDesktopAction, setLatestDesktopAction] = useState<DesktopActionLog | null>(null);
  const [isThinking, setIsThinking] = useState(false);
  const [thinkingTask, setThinkingTask] = useState<string | null>(null);

  // Refs for low-latency audio callbacks and 60fps canvas rendering without re-renders.
  const inputLevelRef = useRef(0);
  const outputLevelRef = useRef(0);
  const mutedRef = useRef(false);
  const voiceRef = useRef(voiceName);
  const stateRef = useRef<VoiceState>("idle");
  const isThinkingRef = useRef(false);

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const outputGainRef = useRef<GainNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const scriptNodeRef = useRef<ScriptProcessorNode | null>(null);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextStartTimeRef = useRef(0);
  const speakingTimerRef = useRef<number | null>(null);
  const thinkingWatchdogRef = useRef<number | null>(null);
  const thinkingClearTimerRef = useRef<number | null>(null);
  const thinkingStartedAtRef = useRef<number>(0);
  const speechEndedAtRef = useRef<number>(0);
  const workletUrlRef = useRef<string | null>(null);
  const isUserEndingRef = useRef(false);
  const onUsageRef = useRef(onUsage);
  const onWeatherUpdateRef = useRef(onWeatherUpdate);
  const onSearchUpdateRef = useRef(onSearchUpdate);
  const onGoogleTasksUpdateRef = useRef(onGoogleTasksUpdate);
  const onWorkspaceUpdateRef = useRef(onWorkspaceUpdate);
  const onPendingDeleteUpdateRef = useRef(onPendingDeleteUpdate);
  const onEngineeringArtifactRef = useRef(onEngineeringArtifact);
  const onEngineeringStateUpdateRef = useRef(onEngineeringStateUpdate);
  const onHudModeCommandRef = useRef(onHudModeCommand);
  const onPreviewGlobeCommandRef = useRef(onPreviewGlobeCommand);
  const onCheckUpdatesCommandRef = useRef(onCheckUpdatesCommand);
  const onMoveScreenCommandRef = useRef(onMoveScreenCommand);

  useEffect(() => {
    onUsageRef.current = onUsage;
  }, [onUsage]);
  useEffect(() => {
    onWeatherUpdateRef.current = onWeatherUpdate;
  }, [onWeatherUpdate]);
  useEffect(() => {
    onSearchUpdateRef.current = onSearchUpdate;
  }, [onSearchUpdate]);
  useEffect(() => {
    onGoogleTasksUpdateRef.current = onGoogleTasksUpdate;
  }, [onGoogleTasksUpdate]);
  useEffect(() => {
    onWorkspaceUpdateRef.current = onWorkspaceUpdate;
  }, [onWorkspaceUpdate]);
  useEffect(() => {
    onPendingDeleteUpdateRef.current = onPendingDeleteUpdate;
  }, [onPendingDeleteUpdate]);
  useEffect(() => {
    onEngineeringArtifactRef.current = onEngineeringArtifact;
  }, [onEngineeringArtifact]);
  useEffect(() => {
    onEngineeringStateUpdateRef.current = onEngineeringStateUpdate;
  }, [onEngineeringStateUpdate]);
  useEffect(() => {
    onHudModeCommandRef.current = onHudModeCommand;
  }, [onHudModeCommand]);
  useEffect(() => {
    onPreviewGlobeCommandRef.current = onPreviewGlobeCommand;
  }, [onPreviewGlobeCommand]);
  useEffect(() => {
    onCheckUpdatesCommandRef.current = onCheckUpdatesCommand;
  }, [onCheckUpdatesCommand]);
  useEffect(() => {
    onMoveScreenCommandRef.current = onMoveScreenCommand;
  }, [onMoveScreenCommand]);

  useEffect(() => {
    voiceRef.current = voiceName;
  }, [voiceName]);

  useEffect(() => {
    mutedRef.current = muted;
    if (muted) {
      inputLevelRef.current = 0;
    }
  }, [muted]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const stopPlayback = useCallback(() => {
    for (const src of activeSourcesRef.current) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already-stopped nodes.
      }
    }
    activeSourcesRef.current.clear();
    nextStartTimeRef.current = 0;
    outputLevelRef.current = 0;
    if (speakingTimerRef.current !== null) {
      window.clearTimeout(speakingTimerRef.current);
      speakingTimerRef.current = null;
    }
  }, []);

  const teardownMedia = useCallback(() => {
    if (workletNodeRef.current) {
      try {
        workletNodeRef.current.port.onmessage = null;
        workletNodeRef.current.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      workletNodeRef.current = null;
    }

    if (scriptNodeRef.current) {
      try {
        scriptNodeRef.current.onaudioprocess = null;
        scriptNodeRef.current.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      scriptNodeRef.current = null;
    }

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }

    if (inputCtxRef.current) {
      void inputCtxRef.current.close().catch(() => {});
      inputCtxRef.current = null;
    }

    if (workletUrlRef.current) {
      URL.revokeObjectURL(workletUrlRef.current);
      workletUrlRef.current = null;
    }

    inputLevelRef.current = 0;
  }, []);

  const teardownOutput = useCallback(() => {
    stopPlayback();
    outputAnalyserRef.current = null;
    outputGainRef.current = null;
    if (outputCtxRef.current) {
      void outputCtxRef.current.close().catch(() => {});
      outputCtxRef.current = null;
    }
  }, [stopPlayback]);

  const clearThinkingState = useCallback(() => {
    isThinkingRef.current = false;
    setIsThinking(false);
    setThinkingTask(null);
    if (thinkingClearTimerRef.current !== null) {
      window.clearTimeout(thinkingClearTimerRef.current);
      thinkingClearTimerRef.current = null;
    }
    if (thinkingWatchdogRef.current !== null) {
      window.clearTimeout(thinkingWatchdogRef.current);
      thinkingWatchdogRef.current = null;
    }
  }, []);

  const closeAll = useCallback(
    (nextState: VoiceState = "idle") => {
      isUserEndingRef.current = true;
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "end" }));
          }
          ws.close();
        } catch {
          // Ignore close errors.
        }
      }
      teardownMedia();
      teardownOutput();
      clearThinkingState();
      setIsConnected(false);
      setState(nextState);
    },
    [clearThinkingState, teardownMedia, teardownOutput]
  );

  const scheduleAudioChunk = useCallback((base64Pcm: string) => {
    let ctx = outputCtxRef.current;
    if (!ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new AudioCtx({ sampleRate: 24000 });
      const gain = ctx.createGain();
      gain.gain.value = 1;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      gain.connect(analyser);
      analyser.connect(ctx.destination);
      outputCtxRef.current = ctx;
      outputGainRef.current = gain;
      outputAnalyserRef.current = analyser;
    }

    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }

    const float32 = base64Pcm24kToFloat32(base64Pcm);
    if (float32.length === 0) return;

    const buffer = ctx.createBuffer(1, float32.length, 24000);
    buffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(outputGainRef.current || ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.025, nextStartTimeRef.current);
    source.start(startAt);
    nextStartTimeRef.current = startAt + buffer.duration;

    activeSourcesRef.current.add(source);
    if (!isThinkingRef.current && stateRef.current !== "speaking") {
      setState("speaking");
    }

    if (speakingTimerRef.current !== null) {
      window.clearTimeout(speakingTimerRef.current);
    }

    source.onended = () => {
      activeSourcesRef.current.delete(source);
      if (activeSourcesRef.current.size === 0 && outputCtxRef.current) {
        speechEndedAtRef.current = Date.now();
        speakingTimerRef.current = window.setTimeout(() => {
          if (activeSourcesRef.current.size === 0 && wsRef.current?.readyState === WebSocket.OPEN) {
            setState(isThinkingRef.current ? "thinking" : "listening");
            outputLevelRef.current = 0;
          }
        }, 120);
      }
    };
  }, []);

  const appendTranscriptDelta = useCallback(
    (role: "user" | "assistant", delta: string) => {
      if (!delta) return;
      if (role === "user") {
        setLiveUserCaption((prev) => (prev + delta).slice(-220));
      } else {
        setLiveAssistantCaption((prev) => (prev + delta).slice(-320));
      }

      setTranscript((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.role === role && !last.final) {
          const updated = [...prev];
          updated[updated.length - 1] = {
            ...last,
            text: last.text + delta,
          };
          return updated;
        }
        return [
          ...prev,
          {
            id: `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            role,
            text: delta.trimStart(),
            timestamp: Date.now(),
            final: false,
          },
        ];
      });
    },
    []
  );

  const finalizeTurn = useCallback(() => {
    setTranscript((prev) =>
      prev.map((item) => (item.final ? item : { ...item, final: true }))
    );
  }, []);

  const sendAudioChunk = useCallback((samples: Float32Array, sourceRate: number) => {
    if (mutedRef.current) {
      inputLevelRef.current = 0;
      return;
    }

    const rms = computeRms(samples);
    inputLevelRef.current = inputLevelRef.current * 0.55 + rms * 0.45;

    // Do not stream room noise / KiCad window clicks while a tool is actively executing.
    if (isThinkingRef.current) {
      return;
    }

    // While Maverick is actively speaking, suppress desktop speaker echo so it never
    // triggers false barge-ins or repeats itself, while still allowing clear close-mic human barge-in.
    const isAssistantSpeaking =
      activeSourcesRef.current.size > 0 || stateRef.current === "speaking";
    if (isAssistantSpeaking && rms < 0.095) {
      return;
    }

    // 450ms post-speech acoustic reverb tail guard so room speaker decay is not transcribed as user speech.
    if (
      speechEndedAtRef.current > 0 &&
      Date.now() - speechEndedAtRef.current < 450 &&
      rms < 0.065
    ) {
      return;
    }

    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    const pcm16 = float32ToPcm16k(samples, sourceRate);
    const base64 = int16ToBase64(pcm16);
    ws.send(JSON.stringify({ type: "audio", data: base64 }));
  }, []);

  const startCapture = useCallback(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    streamRef.current = stream;

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const inputCtx = new AudioCtx({ sampleRate: 16000 });
    inputCtxRef.current = inputCtx;
    if (inputCtx.state === "suspended") {
      await inputCtx.resume();
    }

    const source = inputCtx.createMediaStreamSource(stream);
    const sampleRate = inputCtx.sampleRate;

    if (inputCtx.audioWorklet) {
      try {
        const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
        const url = URL.createObjectURL(blob);
        workletUrlRef.current = url;
        await inputCtx.audioWorklet.addModule(url);
        const node = new AudioWorkletNode(inputCtx, "pcm-capture-processor");
        node.port.onmessage = (event: MessageEvent<Float32Array>) => {
          sendAudioChunk(event.data, sampleRate);
        };
        const silentGain = inputCtx.createGain();
        silentGain.gain.value = 0;
        source.connect(node);
        node.connect(silentGain);
        silentGain.connect(inputCtx.destination);
        workletNodeRef.current = node;
        return;
      } catch {
        // Fallback below if AudioWorklet is blocked.
      }
    }

    const processor = inputCtx.createScriptProcessor(2048, 1, 1);
    processor.onaudioprocess = (e) => {
      const channel = e.inputBuffer.getChannelData(0);
      sendAudioChunk(channel, sampleRate);
    };
    const silentGain = inputCtx.createGain();
    silentGain.gain.value = 0;
    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(inputCtx.destination);
    scriptNodeRef.current = processor;
  }, [sendAudioChunk]);

  const start = useCallback(
    async (overrideVoice?: string, forceReconnect = false) => {
      if (!forceReconnect && stateRef.current === "connecting") return;
      // Always clear any lingering WebSocket, mic capture, or stuck thinking lock before reconnecting!
      const prevWs = wsRef.current;
      wsRef.current = null;
      if (prevWs) {
        try {
          prevWs.onopen = null;
          prevWs.onmessage = null;
          prevWs.onerror = null;
          prevWs.onclose = null;
          if (prevWs.readyState === WebSocket.OPEN || prevWs.readyState === WebSocket.CONNECTING) {
            prevWs.close();
          }
        } catch {
          // Ignore close errors on stale socket.
        }
      }
      teardownMedia();
      stopPlayback();
      clearThinkingState();

      isUserEndingRef.current = false;
      setError(null);
      if (!forceReconnect) {
        setLiveUserCaption("");
        setLiveAssistantCaption("");
      }
      stateRef.current = "connecting";
      setState("connecting");

      // Prepare output AudioContext inside user gesture for reliable autoplay.
      if (!outputCtxRef.current) {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const outCtx = new AudioCtx({ sampleRate: 24000 });
        const gain = outCtx.createGain();
        gain.gain.value = 1;
        const analyser = outCtx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.72;
        gain.connect(analyser);
        analyser.connect(outCtx.destination);
        outputCtxRef.current = outCtx;
        outputGainRef.current = gain;
        outputAnalyserRef.current = analyser;
      }
      if (outputCtxRef.current.state === "suspended") {
        await outputCtxRef.current.resume().catch(() => {});
      }

      try {
        await startCapture();
      } catch (err) {
        const msg =
          err instanceof Error && err.name === "NotAllowedError"
            ? "Microphone access was blocked. Allow microphone permission in your browser and try again."
            : err instanceof Error && err.name === "NotFoundError"
            ? "No microphone was detected. Connect a microphone and try again."
            : "Could not access your microphone. Please check your audio device.";
        setError(msg);
        setState("error");
        teardownMedia();
        return;
      }

      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${protocol}//${window.location.host}/api/live`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: "init",
            token: getAccessToken() || "",
            voiceName: overrideVoice || voiceRef.current,
          })
        );
      };

      ws.onmessage = (event) => {
        if (wsRef.current !== ws) return;
        let msg: ServerEvent;
        try {
          msg = JSON.parse(event.data as string) as ServerEvent;
        } catch {
          return;
        }

        if (msg.type === "authRequired") {
          setError(null);
          clearThinkingState();
          teardownMedia();
          stopPlayback();
          setIsConnected(false);
          setState("idle");
          notifyAuthRequired();
          return;
        }

        if (msg.type === "authenticated") {
          return;
        }

        if (msg.type === "ready") {
          // Always ensure mic audio is unblocked on fresh connection ready!
          clearThinkingState();
          setIsConnected(true);
          setState("listening");
          return;
        }

        if (msg.type === "audio" && msg.data) {
          scheduleAudioChunk(msg.data);
          return;
        }

        if (msg.type === "inputTranscript" && msg.text) {
          // Clear previous assistant live caption as user starts speaking a new command.
          setLiveAssistantCaption((prev) =>
            stateRef.current === "listening" && prev.length > 0 ? "" : prev
          );
          appendTranscriptDelta("user", msg.text);
          return;
        }

        if (msg.type === "outputTranscript" && msg.text) {
          appendTranscriptDelta("assistant", msg.text);
          return;
        }

        if (msg.type === "thinking") {
          const active = Boolean(msg.active);
          if (thinkingClearTimerRef.current !== null) {
            window.clearTimeout(thinkingClearTimerRef.current);
            thinkingClearTimerRef.current = null;
          }
          if (thinkingWatchdogRef.current !== null) {
            window.clearTimeout(thinkingWatchdogRef.current);
            thinkingWatchdogRef.current = null;
          }
          if (active) {
            isThinkingRef.current = true;
            thinkingStartedAtRef.current = Date.now();
            setIsThinking(true);
            setThinkingTask(msg.task || "working");
            // ALWAYS transition globe to emerald green immediately — even if trailing audio is still draining!
            setState("thinking");
            // Safety watchdog: never allow mic capture or green globe to stay deadlocked if a tool stalls.
            thinkingWatchdogRef.current = window.setTimeout(() => {
              thinkingWatchdogRef.current = null;
              if (isThinkingRef.current) {
                isThinkingRef.current = false;
                setIsThinking(false);
                setThinkingTask(null);
                if (wsRef.current?.readyState === WebSocket.OPEN) {
                  setState(activeSourcesRef.current.size > 0 ? "speaking" : "listening");
                }
              }
            }, 28000);
          } else {
            // Enforce a 650ms minimum visible emerald dwell so even ultra-fast surgical edits visibly flash green!
            const elapsed = Date.now() - thinkingStartedAtRef.current;
            const remaining = Math.max(0, 650 - elapsed);
            const finishThinking = () => {
              thinkingClearTimerRef.current = null;
              isThinkingRef.current = false;
              setIsThinking(false);
              setThinkingTask(null);
              if (wsRef.current?.readyState === WebSocket.OPEN) {
                setState(activeSourcesRef.current.size > 0 ? "speaking" : "listening");
              }
            };
            if (remaining > 20) {
              thinkingClearTimerRef.current = window.setTimeout(finishThinking, remaining);
            } else {
              finishThinking();
            }
          }
          return;
        }

        if (msg.type === "interrupted") {
          stopPlayback();
          finalizeTurn();
          setState(isThinkingRef.current ? "thinking" : "listening");
          return;
        }

        if (msg.type === "turnComplete") {
          finalizeTurn();
          return;
        }

        if (msg.type === "usage" && msg.usage) {
          onUsageRef.current?.(msg.usage);
          return;
        }

        if (msg.type === "weatherUpdate" && msg.weather) {
          onWeatherUpdateRef.current?.(msg.weather);
          return;
        }

        if (msg.type === "searchUpdate" && msg.search) {
          onSearchUpdateRef.current?.(msg.search);
          return;
        }

        if (msg.type === "googleTasksUpdate" && Array.isArray(msg.tasks)) {
          onGoogleTasksUpdateRef.current?.(msg.tasks);
          return;
        }

        if (msg.type === "workspaceUpdate" && msg.workspace) {
          onWorkspaceUpdateRef.current?.(msg.workspace);
          return;
        }

        if (msg.type === "pendingDeleteUpdate") {
          onPendingDeleteUpdateRef.current?.(msg.pendingDelete ?? null);
          return;
        }

        if (msg.type === "engineeringArtifact" && msg.kind && msg.artifact) {
          onEngineeringArtifactRef.current?.(msg.kind, msg.artifact);
          return;
        }

        if (msg.type === "engineeringState" && msg.engineeringState) {
          onEngineeringStateUpdateRef.current?.(msg.engineeringState);
          return;
        }

        if (msg.type === "command") {
          if (msg.name === "clear_transcript") {
            setTranscript([]);
            setLiveUserCaption("");
            setLiveAssistantCaption("");
          } else if (msg.name === "set_transcript_panel") {
            onTranscriptPanelCommand(Boolean(msg.args?.open));
          } else if (msg.name === "set_hud_mode" && typeof msg.args?.mode === "string") {
            onHudModeCommandRef.current?.(msg.args.mode);
          } else if (msg.name === "preview_globe_state" && typeof msg.args?.state === "string") {
            onPreviewGlobeCommandRef.current?.(msg.args.state);
          } else if (msg.name === "check_updates") {
            onCheckUpdatesCommandRef.current?.();
          } else if (msg.name === "move_to_screen") {
            const num = Number(msg.args?.screenNumber);
            if (Number.isFinite(num) && num >= 1) {
              onMoveScreenCommandRef.current?.(Math.trunc(num));
            }
          } else if (msg.name === "change_voice" && typeof msg.args?.voiceName === "string") {
            const next = msg.args.voiceName;
            onVoiceChange(next);
            // Smoothly reconnect after brief delay so the current confirmation can finish speaking.
            window.setTimeout(() => {
              if (wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
                closeAll("idle");
                window.setTimeout(() => {
                  void start(next, true);
                }, 150);
              }
            }, 900);
          }
          return;
        }

        if (msg.type === "desktopAction" && msg.action) {
          const entry = msg.action;
          setDesktopActions((prev) => [entry, ...prev].slice(0, 12));
          setLatestDesktopAction(entry);
          window.setTimeout(() => {
            setLatestDesktopAction((current) =>
              current?.id === entry.id ? null : current
            );
          }, 5200);
          return;
        }

        if (msg.type === "error") {
          setError(msg.message || "Connection error during live voice session.");
          clearThinkingState();
          teardownMedia();
          stopPlayback();
          setIsConnected(false);
          setState("error");
          return;
        }

        if (msg.type === "closed") {
          if (!isUserEndingRef.current) {
            clearThinkingState();
            teardownMedia();
            stopPlayback();
            setIsConnected(false);
            setState("idle");
          }
        }
      };

      ws.onerror = () => {
        if (wsRef.current !== ws || isUserEndingRef.current) return;
        setError("Lost connection to the live voice server. Please try again.");
        clearThinkingState();
        teardownMedia();
        stopPlayback();
        setIsConnected(false);
        setState("error");
      };

      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        if (!isUserEndingRef.current && stateRef.current !== "error") {
          clearThinkingState();
          teardownMedia();
          stopPlayback();
          setIsConnected(false);
          setState("idle");
        } else {
          clearThinkingState();
        }
      };
    },
    [
      appendTranscriptDelta,
      clearThinkingState,
      closeAll,
      finalizeTurn,
      onTranscriptPanelCommand,
      onVoiceChange,
      scheduleAudioChunk,
      startCapture,
      stopPlayback,
      teardownMedia,
    ]
  );

  const stop = useCallback(() => {
    setError(null);
    finalizeTurn();
    closeAll("idle");
  }, [closeAll, finalizeTurn]);

  const toggleMute = useCallback(() => {
    setMuted((prev) => !prev);
  }, []);

  const interrupt = useCallback(() => {
    stopPlayback();
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      setState("listening");
    }
  }, [stopPlayback]);

  const clearTranscript = useCallback(() => {
    setTranscript([]);
    setLiveUserCaption("");
    setLiveAssistantCaption("");
  }, []);

  const sendText = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      setLiveAssistantCaption("");
      setTranscript((prev) => [
        ...prev.map((item) => (item.final ? item : { ...item, final: true })),
        {
          id: `user-${Date.now()}`,
          role: "user",
          text: trimmed,
          timestamp: Date.now(),
          final: true,
        },
      ]);
      setLiveUserCaption(trimmed);
      ws.send(JSON.stringify({ type: "text", text: trimmed }));
    },
    []
  );

  const sendDashboardState = useCallback((snapshot: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "dashboardState", state: snapshot }));
      } catch {
        // Ignore transient WS send errors.
      }
    }
  }, []);

  const switchVoice = useCallback(
    (nextVoice: string) => {
      onVoiceChange(nextVoice);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        closeAll("idle");
        window.setTimeout(() => {
          void start(nextVoice, true);
        }, 140);
      }
    },
    [closeAll, onVoiceChange, start]
  );

  useEffect(() => {
    return () => {
      closeAll("idle");
    };
  }, [closeAll]);

  return {
    state,
    isConnected,
    muted,
    error,
    transcript,
    liveUserCaption,
    liveAssistantCaption,
    desktopActions,
    latestDesktopAction,
    isThinking,
    thinkingTask,
    inputLevelRef,
    outputLevelRef,
    outputAnalyserRef,
    start,
    stop,
    toggleMute,
    interrupt,
    clearTranscript,
    sendText,
    sendDashboardState,
    switchVoice,
  };
}
