import "dotenv/config";
import express from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import { GoogleGenAI, Modality, Type } from "@google/genai";
import type { FunctionDeclaration, LiveServerMessage } from "@google/genai";
import {
  getDesktopApps,
  isDesktopModeEnabled,
  openDesktopApp,
  openSafeUrl,
  runMediaControl,
} from "./desktop/controller.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = process.env.MAVERICK_ROOT_DIR
  ? path.resolve(process.env.MAVERICK_ROOT_DIR)
  : __dirname;

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === "production";

// Dedicated module-scope Live API client on v1beta (required for BidiGenerateContent & /voices).
const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

const CURATED_VOICES = [
  { id: "Zephyr", name: "Zephyr", tone: "Warm, clear, natural" },
  { id: "Charon", name: "Charon", tone: "Calm, composed, low" },
  { id: "Aoede", name: "Aoede", tone: "Smooth, expressive, bright" },
  { id: "Puck", name: "Puck", tone: "Lively, crisp, conversational" },
  { id: "Kore", name: "Kore", tone: "Balanced, steady, articulate" },
  { id: "Fenrir", name: "Fenrir", tone: "Rich, grounded, reassuring" },
  { id: "Leda", name: "Leda", tone: "Soft, gentle, unhurried" },
  { id: "Orus", name: "Orus", tone: "Focused, resonant, direct" },
];

const ALLOWED_VOICE_IDS = new Set(CURATED_VOICES.map((v) => v.id));

const VOICE_COMMANDS: FunctionDeclaration[] = [
  {
    name: "clear_transcript",
    description:
      "Clears the conversation transcript displayed on the user's screen when the user asks to clear or reset the transcript or chat history.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "set_transcript_panel",
    description:
      "Opens or closes the conversation transcript panel on the user's screen when they ask to show, open, hide, or close the transcript.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        open: {
          type: Type.BOOLEAN,
          description: "True to show the transcript panel, false to hide it.",
        },
      },
      required: ["open"],
    },
  },
  {
    name: "change_voice",
    description:
      "Switches the assistant speaking voice when the user explicitly asks to change or switch to a different voice.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        voiceName: {
          type: Type.STRING,
          description:
            "One of: Zephyr, Charon, Aoede, Puck, Kore, Fenrir, Leda, Orus.",
        },
      },
      required: ["voiceName"],
    },
  },
  {
    name: "open_desktop_app",
    description:
      "Launches an allowlisted 3rd-party desktop application (such as Spotify, VS Code, Chrome, Slack, Discord, Terminal, Notes, Calculator, Calendar, Files, Notion, or Zoom) when the user asks to open or launch an app.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        appName: {
          type: Type.STRING,
          description: "The name or id of the desktop application to open.",
        },
      },
      required: ["appName"],
    },
  },
  {
    name: "open_website",
    description:
      "Opens a safe http or https website URL in the user's default desktop browser when asked to open a specific site.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        url: {
          type: Type.STRING,
          description: "Full https:// or http:// URL to open.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "media_control",
    description:
      "Controls desktop music playback or system volume when the user asks to play, pause, skip, go back, raise or lower volume, or mute.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          description:
            "One of: play_pause, next, previous, volume_up, volume_down, mute.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "list_desktop_apps",
    description:
      "Lists which 3rd-party desktop applications are allowed for voice launch on this computer.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
];

const SYSTEM_INSTRUCTION = [
  "You are Maverick, a calm, articulate, deeply natural voice assistant.",
  "Speak smoothly and fluidly, as if having an effortless face-to-face conversation.",
  "Keep spoken answers concise, direct, and easy to follow by ear — usually 1 to 3 short sentences unless the user asks for depth.",
  "Never use markdown, bullet symbols, emojis, asterisks, or code formatting in your spoken replies.",
  "If the user interrupts you, stop gracefully and respond to their new thought.",
  "When the user gives a voice command to clear the transcript, show or hide the transcript, switch voices, open an app, open a website, or control media/volume, call the matching tool and confirm the actual tool result briefly and honestly in speech.",
].join(" ");

interface LiveSession {
  sendRealtimeInput: (input: { audio?: { data: string; mimeType: string }; text?: string }) => void;
  sendToolResponse: (response: {
    functionResponses: Array<{
      id?: string;
      name?: string;
      response: Record<string, unknown>;
    }>;
  }) => void;
  close: () => void;
}

interface ClientMessage {
  type: "init" | "audio" | "text" | "end";
  voiceName?: string;
  data?: string;
  text?: string;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function formatErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/API_KEY_INVALID|API key not valid/i.test(raw)) {
    return "The Gemini API key appears invalid. Please verify it in Settings > Secrets.";
  }
  if (/PERMISSION_DENIED|403/i.test(raw)) {
    return "Permission denied by the Gemini API. Please check your key in Settings > Secrets.";
  }
  if (/RESOURCE_EXHAUSTED|429|quota/i.test(raw)) {
    return "Rate limit or quota reached for the Gemini API. Please wait a moment and try again.";
  }
  return raw || "Unable to connect to the live voice session.";
}

async function createApp() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/voices", (_req, res) => {
    res.json({ voices: CURATED_VOICES });
  });

  app.get("/api/desktop/status", (_req, res) => {
    res.json({
      desktopMode: isDesktopModeEnabled(),
      platform: process.platform,
      apps: getDesktopApps(),
    });
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: "/api/live",
    verifyClient: ({ origin }: { origin?: string }) => {
      // In local desktop mode, reject cross-origin browser pages from driving OS tools.
      if (!isDesktopModeEnabled() || !origin) return true;
      try {
        const parsed = new URL(origin);
        return (
          (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
          (parsed.port === String(PORT) || !parsed.port)
        );
      } catch {
        return false;
      }
    },
  });

  wss.on("connection", (clientWs) => {
    let session: LiveSession | null = null;
    let isClosing = false;
    let isConnecting = false;
    let isReady = false;
    let sessionGeneration = 0;
    let currentVoice = "Zephyr";
    let pendingMessages: ClientMessage[] = [];

    const cleanupSession = () => {
      sessionGeneration += 1;
      isReady = false;
      pendingMessages = [];
      if (session) {
        const old = session;
        session = null;
        try {
          old.close();
        } catch {
          // Ignore close errors on already-closed sessions.
        }
      }
    };

    const forwardMessageToSession = (activeSession: LiveSession, msg: ClientMessage) => {
      if (msg.type === "audio" && typeof msg.data === "string" && msg.data.length > 0) {
        try {
          activeSession.sendRealtimeInput({
            audio: { data: msg.data, mimeType: "audio/pcm;rate=16000" },
          });
        } catch {
          // Ignore send failures during teardown.
        }
        return;
      }

      if (msg.type === "text" && typeof msg.text === "string" && msg.text.trim().length > 0) {
        try {
          activeSession.sendRealtimeInput({ text: msg.text.trim() });
        } catch {
          // Ignore send failures during teardown.
        }
      }
    };

    const flushPending = () => {
      if (!session || !isReady || pendingMessages.length === 0) return;
      const toSend = pendingMessages;
      pendingMessages = [];
      for (const msg of toSend) {
        forwardMessageToSession(session, msg);
      }
    };

    const startLiveSession = async (requestedVoice?: string) => {
      if (isConnecting || isClosing) return;

      if (!process.env.GEMINI_API_KEY) {
        sendJson(clientWs, {
          type: "error",
          message:
            "GEMINI_API_KEY is not configured. Please add it in Settings > Secrets to enable live voice.",
        });
        return;
      }

      const voiceName =
        requestedVoice && ALLOWED_VOICE_IDS.has(requestedVoice)
          ? requestedVoice
          : "Zephyr";

      cleanupSession();
      const myGen = sessionGeneration;
      currentVoice = voiceName;
      isConnecting = true;
      let readySent = false;

      const emitReady = () => {
        if (readySent || myGen !== sessionGeneration || isClosing || !session) return;
        readySent = true;
        isReady = true;
        sendJson(clientWs, { type: "ready", voiceName });
        flushPending();
      };

      try {
        const connected = (await liveAi.live.connect({
          model: "gemini-4-live",
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            tools: [{ functionDeclarations: VOICE_COMMANDS }],
            systemInstruction: SYSTEM_INSTRUCTION,
          },
          callbacks: {
            onopen: () => {
              // Wait for setupComplete + session assignment before emitting ready.
            },
            onmessage: (message: LiveServerMessage) => {
              if (isClosing || myGen !== sessionGeneration) return;

              if (message.setupComplete) {
                emitReady();
              }

              const content = message.serverContent;

              if (content?.inputTranscription?.text) {
                sendJson(clientWs, {
                  type: "inputTranscript",
                  text: content.inputTranscription.text,
                });
              }

              if (content?.outputTranscription?.text) {
                sendJson(clientWs, {
                  type: "outputTranscript",
                  text: content.outputTranscription.text,
                });
              }

              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  sendJson(clientWs, {
                    type: "audio",
                    data: part.inlineData.data,
                  });
                }
              }

              if (content?.interrupted) {
                sendJson(clientWs, { type: "interrupted" });
              }

              if (content?.turnComplete) {
                sendJson(clientWs, { type: "turnComplete" });
              }

              if (message.usageMetadata) {
                const u = message.usageMetadata;
                const sumModality = (
                  details: Array<{ modality?: string; tokenCount?: number }> | undefined,
                  target: string
                ) =>
                  (details ?? []).reduce(
                    (acc, item) =>
                      String(item.modality ?? "").toUpperCase() === target
                        ? acc + (item.tokenCount ?? 0)
                        : acc,
                    0
                  );

                const promptTokens = u.promptTokenCount ?? 0;
                const responseTokens = u.responseTokenCount ?? 0;
                const thoughtsTokens = u.thoughtsTokenCount ?? 0;
                const totalTokens =
                  u.totalTokenCount ?? promptTokens + responseTokens + thoughtsTokens;

                sendJson(clientWs, {
                  type: "usage",
                  usage: {
                    promptTokens,
                    responseTokens,
                    thoughtsTokens,
                    totalTokens,
                    audioInputTokens: sumModality(u.promptTokensDetails, "AUDIO"),
                    audioOutputTokens: sumModality(u.responseTokensDetails, "AUDIO"),
                    textInputTokens: sumModality(u.promptTokensDetails, "TEXT"),
                    textOutputTokens: sumModality(u.responseTokensDetails, "TEXT"),
                    timestamp: Date.now(),
                  },
                });
              }

              const calls = message.toolCall?.functionCalls;
              if (calls && calls.length > 0 && session) {
                const activeSession = session;
                const handleCalls = async () => {
                  const functionResponses = await Promise.all(
                    calls.map(async (call) => {
                      const args = (call.args ?? {}) as Record<string, unknown>;
                      if (call.name === "clear_transcript") {
                        sendJson(clientWs, { type: "command", name: "clear_transcript", args: {} });
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, result: "Transcript cleared." },
                        };
                      }
                      if (call.name === "set_transcript_panel") {
                        const open = Boolean(args.open);
                        sendJson(clientWs, {
                          type: "command",
                          name: "set_transcript_panel",
                          args: { open },
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, result: open ? "Transcript opened." : "Transcript hidden." },
                        };
                      }
                      if (call.name === "change_voice") {
                        const nextRaw = String(args.voiceName ?? "").trim();
                        const matched = CURATED_VOICES.find(
                          (v) => v.id.toLowerCase() === nextRaw.toLowerCase()
                        );
                        if (matched) {
                          sendJson(clientWs, {
                            type: "command",
                            name: "change_voice",
                            args: { voiceName: matched.id },
                          });
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: true,
                              result: `Switching voice to ${matched.name}.`,
                            },
                          };
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: false,
                            result: `Available voices are: ${CURATED_VOICES.map((v) => v.name).join(", ")}.`,
                          },
                        };
                      }
                      if (call.name === "open_desktop_app") {
                        const appName = String(args.appName ?? "").trim();
                        const res = await openDesktopApp(appName);
                        sendJson(clientWs, {
                          type: "desktopAction",
                          action: {
                            id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                            name: "open_desktop_app",
                            target: res.target || appName,
                            ok: res.ok,
                            executed: res.executed,
                            message: res.message,
                            timestamp: Date.now(),
                          },
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, result: res.message },
                        };
                      }
                      if (call.name === "open_website") {
                        const url = String(args.url ?? "").trim();
                        const res = await openSafeUrl(url);
                        sendJson(clientWs, {
                          type: "desktopAction",
                          action: {
                            id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                            name: "open_website",
                            target: res.target || url,
                            ok: res.ok,
                            executed: res.executed,
                            message: res.message,
                            timestamp: Date.now(),
                          },
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, result: res.message },
                        };
                      }
                      if (call.name === "media_control") {
                        const action = String(args.action ?? "").trim();
                        const res = await runMediaControl(action);
                        sendJson(clientWs, {
                          type: "desktopAction",
                          action: {
                            id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                            name: "media_control",
                            target: res.target || action,
                            ok: res.ok,
                            executed: res.executed,
                            message: res.message,
                            timestamp: Date.now(),
                          },
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, result: res.message },
                        };
                      }
                      if (call.name === "list_desktop_apps") {
                        const apps = getDesktopApps();
                        const names = apps.map((a) => a.name).join(", ");
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            desktopMode: isDesktopModeEnabled(),
                            result: isDesktopModeEnabled()
                              ? `You can launch: ${names}.`
                              : `In the local desktop app, you can launch: ${names}.`,
                          },
                        };
                      }
                      return {
                        id: call.id,
                        name: call.name,
                        response: { ok: false, result: "Unknown command." },
                      };
                    })
                  );

                  if (!isClosing && myGen === sessionGeneration) {
                    try {
                      activeSession.sendToolResponse({ functionResponses });
                    } catch {
                      // Ignore if session closed concurrently.
                    }
                  }
                };
                void handleCalls();
              }
            },
            onerror: (err: unknown) => {
              if (isClosing || myGen !== sessionGeneration) return;
              sendJson(clientWs, {
                type: "error",
                message: formatErrorMessage(err),
              });
            },
            onclose: (event: { code?: number; reason?: string }) => {
              if (isClosing || myGen !== sessionGeneration) return;
              session = null;
              isReady = false;
              const code = event?.code;
              if (code && code !== 1000 && code !== 1001) {
                sendJson(clientWs, {
                  type: "error",
                  message:
                    event?.reason ||
                    `Voice session closed unexpectedly (code ${code}).`,
                });
              } else {
                sendJson(clientWs, { type: "closed" });
              }
            },
          },
        })) as unknown as LiveSession;

        if (isClosing || myGen !== sessionGeneration) {
          try {
            connected.close();
          } catch {
            // Ignore close errors.
          }
          return;
        }
        session = connected;
        // Now that session is assigned, emit ready immediately so no messages get dropped.
        emitReady();
      } catch (err) {
        if (myGen === sessionGeneration) {
          sendJson(clientWs, {
            type: "error",
            message: formatErrorMessage(err),
          });
        }
      } finally {
        if (myGen === sessionGeneration) {
          isConnecting = false;
        }
      }
    };

    clientWs.on("message", (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        return;
      }

      if (msg.type === "init") {
        void startLiveSession(msg.voiceName || currentVoice);
        return;
      }

      if (msg.type === "end") {
        cleanupSession();
        sendJson(clientWs, { type: "closed" });
        return;
      }

      if (!session || !isReady) {
        if (isConnecting && (msg.type === "text" || (msg.type === "audio" && pendingMessages.length < 25))) {
          pendingMessages.push(msg);
        }
        return;
      }

      forwardMessageToSession(session, msg);
    });

    clientWs.on("close", () => {
      isClosing = true;
      cleanupSession();
    });

    clientWs.on("error", () => {
      isClosing = true;
      cleanupSession();
    });
  });

  const host = isDesktopModeEnabled() ? "127.0.0.1" : "0.0.0.0";
  server.listen(PORT, host, () => {
    console.log(
      `Maverick live server listening on http://${host}:${PORT} (desktopMode=${isDesktopModeEnabled()})`
    );
  });
}

createApp().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
