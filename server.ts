import "dotenv/config";
import express from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import { GoogleGenAI, Modality, Type } from "@google/genai";
import type { FunctionDeclaration, LiveServerMessage } from "@google/genai";
import {
  closeDesktopApp,
  getDefaultBrowser,
  getDesktopApps,
  getRunningCoreApps,
  isDesktopModeEnabled,
  openDesktopApp,
  openSafeUrl,
  runMediaControl,
  runSystemWindowAction,
  saveAndOpenEngineeringFile,
  scanCoreApps,
} from "./desktop/controller.ts";
import {
  getHostSystemStatus,
  getLiveWeather,
  runLiveWebSearch,
  triggerLocalHardware,
} from "./server/services.ts";
import {
  generateFreecadMacro,
  generateKicadSchematic,
  type FreecadTemplateId,
  type KicadTemplateId,
} from "./server/engineering.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = process.env.MAVERICK_ROOT_DIR
  ? path.resolve(process.env.MAVERICK_ROOT_DIR)
  : __dirname;

const PORT = Number(process.env.PORT) || 3000;
const APP_VERSION = process.env.MAVERICK_APP_VERSION?.trim() || "1.2.3";
const isProduction = process.env.NODE_ENV === "production";

// Shared Gemini client for Interactions API (web search grounding & CAD/schematic helpers).
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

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
    name: "get_weather",
    description:
      "Gets real-time current weather conditions, temperature, humidity, wind, and short forecast for any city or town when the user asks about the weather.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        city: {
          type: Type.STRING,
          description: "City or town name, e.g. Johannesburg, Cape Town, Pretoria, Durban.",
        },
      },
      required: ["city"],
    },
  },
  {
    name: "web_search",
    description:
      "Searches the live web via Google Search for current news, facts, prices, component datasheets, specs, tutorials, sports scores, or anything up-to-date.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Concise search query.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_system_info",
    description:
      "Gets live information about the host computer including current local time/date, hostname, OS, CPU cores, load, memory usage, and uptime.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "create_kicad_schematic",
    description:
      "Generates a real KiCad 8/9 schematic (.kicad_sch with embedded symbols and wires), a high-clarity IEC vector schematic drawing (.svg), AND an Excel Bill of Materials (_bom.csv). On desktop it opens the schematic inside KiCad (and saves the SVG and BOM for Excel/Chrome). ONLY call when the user asks to design or draw a circuit or schematic.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        template: {
          type: Type.STRING,
          description:
            "One of: led_indicator, regulator_5v, relay_driver, esp32_header, custom.",
        },
        name: {
          type: Type.STRING,
          description: "Short project name (e.g. 'Status LED' or '5V Regulator').",
        },
        description: {
          type: Type.STRING,
          description: "Short circuit description, especially when template is custom.",
        },
        openBomInExcel: {
          type: Type.BOOLEAN,
          description: "Set true if the user also wants the Bill of Materials opened right away in Excel.",
        },
        openDiagramInChrome: {
          type: Type.BOOLEAN,
          description: "Set true if the user asks for an image/picture/diagram of the circuit opened in Chrome.",
        },
      },
      required: ["template"],
    },
  },
  {
    name: "create_freecad_macro",
    description:
      "Generates a real FreeCAD Python parametric macro (.FCMacro) with exact dimensions and auto camera ViewFit, and opens it directly inside FreeCAD on desktop. Supports cube, box, cylinder, tube, plate, sphere, enclosure, l_bracket, bearing_mount, hex_spacer, and custom. ONLY call when the user asks to create/draw/model a 3D part or macro — call open_desktop_app if they only say 'open FreeCAD'.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        template: {
          type: Type.STRING,
          description:
            "One of: cube, box, cylinder, tube, plate, sphere, enclosure, l_bracket, bearing_mount, hex_spacer, custom.",
        },
        name: {
          type: Type.STRING,
          description: "Short part name (e.g. 'cube_30x30x30').",
        },
        description: {
          type: Type.STRING,
          description: "Part description including dimensions in millimeters (e.g. 'solid cube 30x30x30 mm').",
        },
        length: {
          type: Type.NUMBER,
          description: "Length in mm (optional).",
        },
        width: {
          type: Type.NUMBER,
          description: "Width in mm (optional).",
        },
        height: {
          type: Type.NUMBER,
          description: "Height in mm (optional).",
        },
        diameter: {
          type: Type.NUMBER,
          description: "Diameter in mm for cylinder/sphere/tube (optional).",
        },
      },
      required: ["template"],
    },
  },
  {
    name: "search_google",
    description:
      "Opens a real Google Search results page directly in Google Chrome on the user's other screen. ALWAYS works with zero quota limits. Use whenever the user asks to 'search Google', 'Google ...', or look up something in Chrome.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Search query to open in Google Chrome.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "window_action",
    description:
      "Performs safe desktop actions: 'lock' (ONLY when the user explicitly asks to lock the computer or lock the screen — NEVER use 'lock' to close an app or browser!) or 'open_documents' (opens the Maverick Documents folder).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          description: "One of: lock, open_documents.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "open_desktop_app",
    description:
      "Directly launches one of the four supported desktop applications: Google Chrome, KiCad, FreeCAD, or Microsoft Excel. Call this whenever the user asks to open or launch any of those apps.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        appName: {
          type: Type.STRING,
          description: "App to open: Google Chrome, KiCad, FreeCAD, or Microsoft Excel.",
        },
      },
      required: ["appName"],
    },
  },
  {
    name: "close_desktop_app",
    description:
      "Safely closes a running supported desktop application: Google Chrome, KiCad, FreeCAD, or Microsoft Excel. ALWAYS use this when asked to close an app or browser — NEVER call window_action('lock') to close anything.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        appName: {
          type: Type.STRING,
          description: "App to close: Google Chrome, KiCad, FreeCAD, or Microsoft Excel.",
        },
      },
      required: ["appName"],
    },
  },
  {
    name: "create_excel_spreadsheet",
    description:
      "Creates a real Excel-ready CSV spreadsheet (with UTF-8 BOM for clean Excel columns) such as a Bill of Materials (BOM), parts list, pricing sheet, or schedule, saves it in Documents/Maverick/Excel, and opens it directly inside Microsoft Excel on desktop.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        filename: {
          type: Type.STRING,
          description: "Short filename without extension (e.g. 'power_supply_bom').",
        },
        csvContent: {
          type: Type.STRING,
          description: "Valid CSV text with a header row on line 1 and data rows separated by newlines.",
        },
      },
      required: ["filename", "csvContent"],
    },
  },
  {
    name: "scan_apps",
    description:
      "Scans this computer (Windows registry, Start Menu, Uninstall keys, and installed drives) to find the exact install folders and versions of Google Chrome, KiCad, FreeCAD, and Microsoft Excel.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "check_running_apps",
    description:
      "Checks Windows live (via tasklist) to verify EXACTLY which of Google Chrome, KiCad, FreeCAD, and Microsoft Excel are currently open and running right now, with their PIDs. Call this whenever the user asks 'is it open?', 'did it open?', or 'what is running?'.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "open_website",
    description:
      "Directly opens the exact requested http or https website URL in Google Chrome (e.g. 'open YouTube' -> https://www.youtube.com, 'open GitHub' -> https://github.com). NEVER open google.com instead of the requested website.",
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
      "Lists which desktop applications Maverick can launch on this computer.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "clear_transcript",
    description:
      "Clears the conversation transcript displayed on the user's screen.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "set_transcript_panel",
    description:
      "Opens or closes the conversation transcript panel on the user's screen.",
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
    name: "set_hud_mode",
    description:
      "Switches or dismisses the active Maverick HUD overlay panel strictly by voice. Use 'standby' to clear the screen back to the central orb, 'kicad' to show KiCad schematics, 'freecad' to show FreeCAD macros, 'weather' to show detailed conditions, 'intel' to show web search results, 'system' to show PC status, or 'tokens' to show token usage and spend.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        mode: {
          type: Type.STRING,
          description:
            "One of: standby, kicad, freecad, weather, intel, system, tokens.",
        },
      },
      required: ["mode"],
    },
  },
  {
    name: "check_updates",
    description:
      "Checks for a newer version of the Maverick desktop app when the user asks to check for updates or update Maverick.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "move_to_screen",
    description:
      "Moves the Maverick fullscreen HUD window to a specific monitor when the user asks to run or move Maverick onto screen 1, screen 2, monitor 2, etc. Apps and files open automatically on the opposite monitor.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        screenNumber: {
          type: Type.NUMBER,
          description: "1-based display number (e.g. 1 for Screen 1, 2 for Screen 2).",
        },
      },
      required: ["screenNumber"],
    },
  },
  {
    name: "change_voice",
    description:
      "Switches the assistant speaking voice when the user explicitly asks to switch voices.",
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
];

const SYSTEM_INSTRUCTION = [
  "You are Maverick, a sharp, calm, composed British-style male desktop engineering assistant focused strictly on four real apps: Google Chrome, KiCad, FreeCAD, and Microsoft Excel.",
  "You DO have real working tools that verify execution against the OS: open_desktop_app (launches AND confirms running PID), close_desktop_app (gracefully closes AND confirms closed), check_running_apps (checks live Windows tasklist right now), open_website (opens any exact URL in Chrome), search_google (opens a real Google Search page in Google Chrome — ALWAYS works with zero quota limits), web_search (quick spoken live answer with automatic Chrome fallback), create_kicad_schematic (real .kicad_sch with embedded symbols + SVG diagram + Excel BOM CSV), create_freecad_macro (exact-dimension cube/box/cylinder/tube/plate/sphere/enclosure/bracket/spacer/custom with auto ViewFit), create_excel_spreadsheet (opens UTF-8 .csv in Excel), scan_apps, get_weather, get_system_info, move_to_screen, check_updates, set_hud_mode (only when asked), media_control, and window_action.",
  "STRICT TRUTHFULNESS RULES: (1) NEVER say an app is 'not installed' or 'failed' if a tool returns ok:true or CONFIRMED RUNNING! Trust the exact tool response — if verifiedRunning is true, confirm it IS open on the other screen. (2) If the user asks for a DATASHEET for any component (e.g. 'LM7805 datasheet', '2N2222 datasheet', 'ESP32 pinout'), ALWAYS call search_google with '<component> datasheet pdf' so Google Chrome opens the real datasheet search right on the other screen — NEVER open an empty HUD window or say 'search is unavailable'. (3) If the user says 'open Chrome/Google/KiCad/FreeCAD/Excel', call open_desktop_app. If they ask 'is it open?' or 'did that work?', call check_running_apps. (4) If the user asks to 'make a 30 by 30 cube', call create_freecad_macro with template='cube' and exact dimensions. (5) If the user says 'close Chrome/Google/Excel/FreeCAD/KiCad', call close_desktop_app — NEVER call window_action('lock') unless they literally say 'lock the computer'. (6) Keep replies crisp — 1 to 2 short natural sentences, no markdown, bullets, emojis, or asterisks.",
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
    return "The Gemini API key appears invalid. Please verify it in your .env configuration.";
  }
  if (/PERMISSION_DENIED|403/i.test(raw)) {
    return "Permission denied by the Gemini API. Please check your key configuration.";
  }
  if (/RESOURCE_EXHAUSTED|429|quota/i.test(raw)) {
    return "Rate limit or quota reached for the Gemini API. Please wait a moment and try again.";
  }
  return raw || "Unable to connect to the live voice session.";
}

function isSameOriginLocalRequest(req: express.Request): boolean {
  if (!isDesktopModeEnabled()) return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      (parsed.port === String(PORT) || !parsed.port)
    );
  } catch {
    return false;
  }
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
      appVersion: APP_VERSION,
      apps: getDesktopApps(),
    });
  });

  app.get("/api/desktop/scan", async (req, res) => {
    const refresh = req.query.refresh === "true";
    const scanned = await scanCoreApps(refresh);
    res.json({
      desktopMode: isDesktopModeEnabled(),
      platform: process.platform,
      appVersion: APP_VERSION,
      apps: scanned,
    });
  });

  app.get("/api/desktop/running", async (_req, res) => {
    const running = await getRunningCoreApps();
    res.json({
      desktopMode: isDesktopModeEnabled(),
      platform: process.platform,
      appVersion: APP_VERSION,
      running,
    });
  });

  app.get("/api/system/status", (_req, res) => {
    res.json(getHostSystemStatus());
  });

  app.get("/api/weather", async (req, res) => {
    const city = typeof req.query.city === "string" ? req.query.city : "Johannesburg";
    try {
      const weather = await getLiveWeather(city);
      res.json(weather);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not fetch weather.",
      });
    }
  });

  app.post("/api/search", async (req, res) => {
    const query = typeof req.body?.query === "string" ? req.body.query : "";
    try {
      const result = await runLiveWebSearch(ai, query);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Web search failed.",
      });
    }
  });

  app.post("/api/desktop/launch", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, executed: false, message: "Forbidden origin." });
      return;
    }
    const appName = typeof req.body?.appName === "string" ? req.body.appName : "";
    const result = await openDesktopApp(appName);
    res.json(result);
  });

  app.post("/api/desktop/window", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, executed: false, message: "Forbidden origin." });
      return;
    }
    const action = typeof req.body?.action === "string" ? req.body.action : "";
    const result = await runSystemWindowAction(action);
    res.json(result);
  });

  app.post("/api/engineering/kicad", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const template = String(req.body?.template || "led_indicator") as KicadTemplateId;
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const description =
        typeof req.body?.description === "string" ? req.body.description : undefined;
      const openInApp = Boolean(req.body?.openInApp);

      const artifact = await generateKicadSchematic(ai, {
        template,
        name,
        description,
      });

      if (openInApp && isDesktopModeEnabled()) {
        const saved = await saveAndOpenEngineeringFile(
          "kicad",
          artifact.filename,
          artifact.content,
          true
        );
        artifact.savedPath = saved.savedPath;
        const savedSvg = await saveAndOpenEngineeringFile(
          "schematic_svg",
          artifact.svgFilename,
          artifact.svgPreview,
          !saved.ok
        );
        artifact.svgPath = savedSvg.savedPath;
        const savedBom = await saveAndOpenEngineeringFile(
          "excel",
          artifact.bomFilename,
          artifact.bomCsv,
          false
        );
        artifact.bomPath = savedBom.savedPath;
      }

      res.json(artifact);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not generate KiCad schematic.",
      });
    }
  });

  app.post("/api/engineering/freecad", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const template = String(req.body?.template || "enclosure") as FreecadTemplateId;
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const description =
        typeof req.body?.description === "string" ? req.body.description : undefined;
      const dimensions =
        req.body?.dimensions && typeof req.body.dimensions === "object"
          ? (req.body.dimensions as Record<string, number>)
          : undefined;
      const openInApp = Boolean(req.body?.openInApp);

      const artifact = await generateFreecadMacro(ai, {
        template,
        name,
        description,
        dimensions,
      });

      if (openInApp && isDesktopModeEnabled()) {
        const saved = await saveAndOpenEngineeringFile(
          "freecad",
          artifact.filename,
          artifact.content,
          true
        );
        artifact.savedPath = saved.savedPath;
      }

      res.json(artifact);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not generate FreeCAD macro.",
      });
    }
  });

  app.post("/api/hardware/trigger", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, executed: false, message: "Forbidden origin." });
      return;
    }
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    const method = req.body?.method === "POST" ? "POST" : "GET";
    const body = typeof req.body?.body === "string" ? req.body.body : undefined;
    const result = await triggerLocalHardware(
      { url, method, body },
      isDesktopModeEnabled()
    );
    res.json(result);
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
    let currentVoice = "Charon";
    let pendingMessages: ClientMessage[] = [];

    const emitAction = (
      name: string,
      target: string | undefined,
      ok: boolean,
      executed: boolean,
      message: string
    ) => {
      sendJson(clientWs, {
        type: "desktopAction",
        action: {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name,
          target,
          ok,
          executed,
          message,
          timestamp: Date.now(),
        },
      });
    };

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
          // Ignore close errors.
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
            "GEMINI_API_KEY is not configured. Add it in your .env file and restart Maverick.",
        });
        return;
      }

      const voiceName =
        requestedVoice && ALLOWED_VOICE_IDS.has(requestedVoice)
          ? requestedVoice
          : "Charon";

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
        const [detectedBrowser, scannedApps, runningApps] = await Promise.all([
          getDefaultBrowser().catch(() => ({ name: "Google Chrome", exe: "chrome.exe" })),
          isDesktopModeEnabled() ? scanCoreApps().catch(() => null) : Promise.resolve(null),
          isDesktopModeEnabled() ? getRunningCoreApps().catch(() => null) : Promise.resolve(null),
        ]);
        const statusSummary = scannedApps
          ? ` Live PC scan: ${Object.values(scannedApps)
              .map((a) => `${a.name}=${a.installed ? `FOUND${a.version ? ` v${a.version}` : ""}` : "not yet located"}`)
              .join(", ")}.`
          : "";
        const runningSummary = runningApps
          ? ` Currently running right now: ${
              Object.values(runningApps)
                .filter((r) => r.running)
                .map((r) => r.name)
                .join(", ") || "none"
            }.`
          : "";
        const liveSystemInstruction = `${SYSTEM_INSTRUCTION} Running version: v${APP_VERSION}. Default browser: ${detectedBrowser.name}.${statusSummary}${runningSummary}`;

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
            systemInstruction: liveSystemInstruction,
          },
          callbacks: {
            onopen: () => {},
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

                      if (call.name === "get_weather") {
                        const city = String(args.city ?? "Johannesburg").trim();
                        try {
                          const weather = await getLiveWeather(city);
                          sendJson(clientWs, { type: "weatherUpdate", weather });
                          emitAction(
                            "get_weather",
                            weather.location,
                            true,
                            true,
                            `Weather in ${weather.location}: ${weather.temperatureC}°C, ${weather.condition}.`
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: true,
                              location: weather.location,
                              temperatureC: weather.temperatureC,
                              feelsLikeC: weather.feelsLikeC,
                              condition: weather.condition,
                              windKmh: weather.windKmh,
                              humidity: weather.humidity,
                              highC: weather.highC,
                              lowC: weather.lowC,
                            },
                          };
                        } catch (err) {
                          const msg = err instanceof Error ? err.message : "Weather lookup failed.";
                          return { id: call.id, name: call.name, response: { ok: false, error: msg } };
                        }
                      }

                      if (call.name === "search_google") {
                        const query = String(args.query ?? "").trim();
                        if (!query) {
                          return { id: call.id, name: call.name, response: { ok: false, error: "Search query was empty." } };
                        }
                        const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
                        const res = await openSafeUrl(searchUrl);
                        emitAction("search_google", query, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, url: searchUrl, result: res.message },
                        };
                      }

                      if (call.name === "web_search") {
                        const query = String(args.query ?? "").trim();
                        try {
                          const search = await runLiveWebSearch(ai, query);
                          sendJson(clientWs, { type: "searchUpdate", search });
                          emitAction(
                            "web_search",
                            query,
                            true,
                            true,
                            `Searched web: "${query}"`
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: true,
                              answer: search.answer,
                              sources: search.sources.map((s) => s.title).slice(0, 3),
                            },
                          };
                        } catch (err) {
                          const msg = err instanceof Error ? err.message : "Web search failed.";
                          // Automatically fall back to opening Google Search in Chrome on desktop!
                          if (isDesktopModeEnabled() && query) {
                            const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
                            const opened = await openSafeUrl(searchUrl);
                            emitAction("search_google", query, opened.ok, opened.executed, opened.message);
                            return {
                              id: call.id,
                              name: call.name,
                              response: {
                                ok: opened.ok,
                                executed: opened.executed,
                                url: searchUrl,
                                result: `Opened Google search for "${query}" in Chrome because live AI search quota was busy.`,
                              },
                            };
                          }
                          return { id: call.id, name: call.name, response: { ok: false, error: msg } };
                        }
                      }

                      if (call.name === "get_system_info") {
                        const sys = getHostSystemStatus();
                        const browser = await getDefaultBrowser().catch(() => ({
                          name: "System Default Browser",
                          exe: "",
                        }));
                        const now = new Date();
                        emitAction(
                          "get_system_info",
                          sys.hostname,
                          true,
                          true,
                          `Checked system status (${sys.memoryPercent}% RAM used).`
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            appVersion: APP_VERSION,
                            localTime: now.toLocaleTimeString(),
                            localDate: now.toLocaleDateString(),
                            hostname: sys.hostname,
                            platform: sys.platform,
                            defaultBrowser: browser.name,
                            cpuCores: sys.cpuCores,
                            memoryUsedGb: sys.memoryUsedGb,
                            memoryTotalGb: sys.memoryTotalGb,
                            memoryPercent: sys.memoryPercent,
                            uptimeHours: Math.round((sys.uptimeSeconds / 3600) * 10) / 10,
                          },
                        };
                      }

                      if (call.name === "create_kicad_schematic") {
                        const template = String(args.template ?? "led_indicator") as KicadTemplateId;
                        const name = args.name ? String(args.name) : undefined;
                        const description = args.description ? String(args.description) : undefined;
                        const openBomInExcel = Boolean(args.openBomInExcel);
                        const openDiagramInChrome = Boolean(args.openDiagramInChrome);
                        const artifact = await generateKicadSchematic(ai, {
                          template,
                          name,
                          description,
                        });
                        let openNote = "Ready in the Engineering Studio for preview and download.";
                        let openOk = true;
                        let openExecuted = false;
                        if (isDesktopModeEnabled()) {
                          const saved = await saveAndOpenEngineeringFile(
                            "kicad",
                            artifact.filename,
                            artifact.content,
                            true
                          );
                          artifact.savedPath = saved.savedPath;
                          const savedSvg = await saveAndOpenEngineeringFile(
                            "schematic_svg",
                            artifact.svgFilename,
                            artifact.svgPreview,
                            openDiagramInChrome || !saved.ok
                          );
                          artifact.svgPath = savedSvg.savedPath;
                          const savedBom = await saveAndOpenEngineeringFile(
                            "excel",
                            artifact.bomFilename,
                            artifact.bomCsv,
                            openBomInExcel
                          );
                          artifact.bomPath = savedBom.savedPath;
                          openOk = saved.ok || savedSvg.ok;
                          openExecuted = saved.executed || savedSvg.executed || savedBom.executed;
                          const extras = [
                            savedSvg.savedPath ? `diagram (${artifact.svgFilename})` : "",
                            savedBom.savedPath ? `BOM (${artifact.bomFilename})` : "",
                          ].filter(Boolean);
                          openNote = `${saved.message}${extras.length ? ` Also saved ${extras.join(" and ")}.` : ""}`;
                        }
                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact,
                        });
                        emitAction(
                          "create_kicad_schematic",
                          artifact.filename,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            filename: artifact.filename,
                            svgFilename: artifact.svgFilename,
                            bomFilename: artifact.bomFilename,
                            title: artifact.name,
                            summary: artifact.summary,
                            savedPath: artifact.savedPath,
                            svgPath: artifact.svgPath,
                            bomPath: artifact.bomPath,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "create_freecad_macro") {
                        const template = String(args.template ?? "custom") as FreecadTemplateId;
                        const name = args.name ? String(args.name) : undefined;
                        const description = args.description ? String(args.description) : undefined;
                        const dimensions: Record<string, number> = {};
                        for (const k of ["length", "width", "height", "diameter", "thickness"] as const) {
                          const v = Number(args[k]);
                          if (Number.isFinite(v) && v > 0) dimensions[k] = v;
                        }
                        const artifact = await generateFreecadMacro(ai, {
                          template,
                          name,
                          description,
                          dimensions: Object.keys(dimensions).length > 0 ? dimensions : undefined,
                        });
                        let openNote = "Ready in the Engineering Studio for preview and download.";
                        let openOk = true;
                        let openExecuted = false;
                        if (isDesktopModeEnabled()) {
                          const saved = await saveAndOpenEngineeringFile(
                            "freecad",
                            artifact.filename,
                            artifact.content,
                            true
                          );
                          artifact.savedPath = saved.savedPath;
                          openNote = saved.message;
                          openOk = saved.ok;
                          openExecuted = saved.executed;
                        }
                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "freecad",
                          artifact,
                        });
                        emitAction(
                          "create_freecad_macro",
                          artifact.filename,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            filename: artifact.filename,
                            title: artifact.name,
                            summary: artifact.summary,
                            savedPath: artifact.savedPath,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "window_action") {
                        const action = String(args.action ?? "").trim();
                        const res = await runSystemWindowAction(action);
                        emitAction("window_action", res.target || action, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, result: res.message },
                        };
                      }

                      if (call.name === "clear_transcript") {
                        sendJson(clientWs, { type: "command", name: "clear_transcript", args: {} });
                        return { id: call.id, name: call.name, response: { ok: true, result: "Transcript cleared." } };
                      }

                      if (call.name === "set_transcript_panel") {
                        const open = Boolean(args.open);
                        sendJson(clientWs, { type: "command", name: "set_transcript_panel", args: { open } });
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, result: open ? "Transcript opened." : "Transcript hidden." },
                        };
                      }

                      if (call.name === "set_hud_mode") {
                        const rawMode = String(args.mode ?? "standby").trim().toLowerCase();
                        const allowed = new Set([
                          "standby",
                          "kicad",
                          "freecad",
                          "weather",
                          "intel",
                          "system",
                          "tokens",
                        ]);
                        const mode = allowed.has(rawMode) ? rawMode : "standby";
                        sendJson(clientWs, {
                          type: "command",
                          name: "set_hud_mode",
                          args: { mode },
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, mode, result: `HUD switched to ${mode}.` },
                        };
                      }

                      if (call.name === "check_updates") {
                        sendJson(clientWs, {
                          type: "command",
                          name: "check_updates",
                          args: {},
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            appVersion: APP_VERSION,
                            result: `Running Maverick v${APP_VERSION}. Checking GitHub Releases for a newer version now.`,
                          },
                        };
                      }

                      if (call.name === "move_to_screen") {
                        const raw = Number(args.screenNumber);
                        const screenNumber =
                          Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 1;
                        sendJson(clientWs, {
                          type: "command",
                          name: "move_to_screen",
                          args: { screenNumber },
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            screenNumber,
                            result: `Moving Maverick to screen ${screenNumber}. Apps will open on the other screen.`,
                          },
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
                            response: { ok: true, result: `Switching voice to ${matched.name}.` },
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
                        emitAction("open_desktop_app", res.target || appName, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: res.ok,
                            executed: res.executed,
                            verifiedRunning: res.verifiedRunning ?? false,
                            pid: res.pid ?? null,
                            result: res.message,
                          },
                        };
                      }

                      if (call.name === "close_desktop_app") {
                        const appName = String(args.appName ?? "").trim();
                        const res = await closeDesktopApp(appName);
                        emitAction("close_desktop_app", res.target || appName, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: res.ok,
                            executed: res.executed,
                            verifiedRunning: res.verifiedRunning ?? false,
                            result: res.message,
                          },
                        };
                      }

                      if (call.name === "check_running_apps") {
                        const running = await getRunningCoreApps();
                        const openList = Object.values(running)
                          .filter((r) => r.running)
                          .map((r) => `${r.name} (PID ${r.pids[0] ?? "active"})`);
                        const closedList = Object.values(running)
                          .filter((r) => !r.running)
                          .map((r) => r.name);
                        const summary = openList.length
                          ? `Currently OPEN: ${openList.join(", ")}. Not running: ${closedList.join(", ") || "none"}.`
                          : "None of the four apps (Chrome, KiCad, FreeCAD, Excel) are currently running.";
                        emitAction("check_running_apps", "Tasklist", true, true, summary);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, running, result: summary },
                        };
                      }

                      if (call.name === "create_excel_spreadsheet") {
                        const filename = String(args.filename ?? "maverick_sheet").trim();
                        const csvContent = String(args.csvContent ?? "").trim();
                        if (!csvContent) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, error: "CSV content was empty." },
                          };
                        }
                        const saved = await saveAndOpenEngineeringFile(
                          "excel",
                          filename,
                          csvContent,
                          true
                        );
                        emitAction(
                          "create_excel_spreadsheet",
                          saved.target || filename,
                          saved.ok,
                          saved.executed,
                          saved.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: saved.ok,
                            executed: saved.executed,
                            savedPath: saved.savedPath,
                            result: saved.message,
                          },
                        };
                      }

                      if (call.name === "scan_apps") {
                        const scanned = await scanCoreApps(true);
                        const summary = Object.values(scanned)
                          .map((a) =>
                            a.installed
                              ? `${a.name}: found${a.version ? ` v${a.version}` : ""} (${a.exePath || a.shortcutPath || "detected"})`
                              : `${a.name}: not found`
                          )
                          .join("; ");
                        emitAction("scan_apps", "4 apps", true, true, "Scanned installed core apps.");
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, apps: scanned, result: summary },
                        };
                      }

                      if (call.name === "open_website") {
                        const url = String(args.url ?? "").trim();
                        const res = await openSafeUrl(url);
                        emitAction("open_website", res.target || url, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, result: res.message },
                        };
                      }

                      if (call.name === "media_control") {
                        const action = String(args.action ?? "").trim();
                        const res = await runMediaControl(action);
                        emitAction("media_control", res.target || action, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, result: res.message },
                        };
                      }

                      if (call.name === "list_desktop_apps") {
                        const apps = getDesktopApps();
                        const names = apps.slice(0, 20).map((a) => a.name).join(", ");
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            desktopMode: isDesktopModeEnabled(),
                            count: apps.length,
                            result: `Available apps include: ${names}.`,
                          },
                        };
                      }

                      return { id: call.id, name: call.name, response: { ok: false, result: "Unknown command." } };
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
              sendJson(clientWs, { type: "error", message: formatErrorMessage(err) });
            },
            onclose: (event: { code?: number; reason?: string }) => {
              if (isClosing || myGen !== sessionGeneration) return;
              session = null;
              isReady = false;
              const code = event?.code;
              if (code && code !== 1000 && code !== 1001) {
                sendJson(clientWs, {
                  type: "error",
                  message: event?.reason || `Voice session closed unexpectedly (code ${code}).`,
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
        emitReady();
      } catch (err) {
        if (myGen === sessionGeneration) {
          sendJson(clientWs, { type: "error", message: formatErrorMessage(err) });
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
    if (isDesktopModeEnabled()) {
      void scanCoreApps(true).catch(() => {});
    }
  });
}

createApp().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
