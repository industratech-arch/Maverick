import "dotenv/config";
import express from "express";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import { GoogleGenAI, Modality, Type } from "@google/genai";
import type { FunctionDeclaration, LiveServerMessage } from "@google/genai";
import {
  closeDesktopApp,
  exportKicad3dModels,
  fillKicadZonesNative,
  getDefaultBrowser,
  getDesktopApps,
  getRunningCoreApps,
  isDesktopModeEnabled,
  openDesktopApp,
  openFolderInExplorer,
  openLocalExcelFile,
  openLocalPdf,
  openOrReloadKicadPcb,
  openOrReloadKicadProject,
  openSafeUrl,
  runKicadCliDrc,
  runMediaControl,
  runSystemWindowAction,
  saveAndOpenEngineeringFile,
  saveOpenKicadPcbToDisk,
  scanCoreApps,
} from "./desktop/controller.ts";
import {
  getHostSystemStatus,
  getLiveWeather,
  runLiveWebSearch,
  triggerLocalHardware,
} from "./server/services.ts";
import {
  buildKicadFromDesignPlan,
  buildKicadProjectSvg,
  createKicadProject,
  generateFreecadMacro,
  generateKicadSchematic,
  getActiveFreecadMacro,
  getActiveKicadProject,
  modifyFreecadMacro,
  updateKicadProject,
  type FreecadTemplateId,
  type KicadComponentInput,
  type KicadNetConnectionInput,
  type KicadTemplateId,
} from "./server/engineering.ts";
import {
  createDesignPlan,
  getActiveDesignPlan,
  saveActiveDesignPlan,
  updateDesignPlan,
} from "./server/designPlan.ts";
import {
  addKicadPcbPolygons,
  analyzeKicadPcbPlanes,
  autoFixKicadPcbDrcErrors,
  buildKicadPcbFromSchematic,
  buildKicadPcbSvg,
  drawKicadPcbOutline,
  finalizeAndRouteKicadPcb,
  getActivePcbBoard,
  getPcbPlanningQuestions,
  modifyKicadPcb,
  routeKicadPcbTracks,
  type PcbBoardOptions,
  type PcbBuildStage,
  type PcbConnectorPlacement,
  type PcbModifyRequest,
  type PcbMountingHoleType,
  type PcbSizeMode,
} from "./server/kicadPcb.ts";
import { packagePcbManufacturing } from "./server/pcbManufacturing.ts";
import {
  resolveAndDownloadPdf,
  resolveYouTubeVideo,
} from "./server/webActions.ts";
import {
  generateFormattedBomWorkbook,
  parseCsvToBomItems,
  SAMPLE_DC_CONVERTER_BOM,
  type BomLineItem,
} from "./server/bomExcel.ts";
import {
  cancelWorkspaceDelete,
  confirmWorkspaceDelete,
  createWorkspaceFolder,
  getPendingDeletes,
  getWorkspaceConfig,
  listWorkspaceContents,
  moveWorkspaceItem,
  requestWorkspaceDelete,
  setWorkspaceFolder,
  writeWorkspaceTextFile,
} from "./server/workspace.ts";

import {
  changeClaimedPasscode,
  extractBearerToken,
  getAccessLockStatus,
  revokeSessionToken,
  setupInitialPasscode,
  unlockWithPasscode,
  verifySessionToken,
} from "./server/accessGate.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = process.env.MAVERICK_ROOT_DIR
  ? path.resolve(process.env.MAVERICK_ROOT_DIR)
  : __dirname;

const PORT = Number(process.env.PORT) || 3000;
const APP_VERSION = process.env.MAVERICK_APP_VERSION?.trim() || "1.5.0";
const isProduction = process.env.NODE_ENV === "production";

function checkStageConfirmationGate(
  args: Record<string, unknown>,
  stageLabel: string
): { ok: true } | { ok: false; error: string } {
  if (args.userConfirmedProceed === false) {
    return {
      ok: false,
      error: `STAGE ADVANCE BLOCKED: Do NOT advance to ${stageLabel} yet! Wait for a clear, explicit spoken command from the user naming this step (never advance on background noise, coughing, or short fragments). Ask them directly if they are ready to proceed.`,
    };
  }
  const phrase =
    typeof args.userConfirmationPhrase === "string"
      ? args.userConfirmationPhrase.trim()
      : "";
  if (
    phrase &&
    phrase.length < 3 &&
    /^(uh|um|hm+|mm+|eh|ah|\.+)$/i.test(phrase)
  ) {
    return {
      ok: false,
      error: `STAGE ADVANCE BLOCKED: "${phrase}" looks like background noise or a filler sound, not a clear command to start ${stageLabel}. Pause and ask the user to clearly confirm before advancing!`,
    };
  }
  return { ok: true };
}

async function ensureOpenKicadPcbSaved(pcbPath: string): Promise<{
  ok: boolean;
  error?: string;
  needsManualSave?: boolean;
}> {
  if (!isDesktopModeEnabled()) return { ok: true };
  const saveRes = await saveOpenKicadPcbToDisk(pcbPath);
  if (saveRes.kicadOpen && saveRes.stillDirty && !saveRes.flushedToDisk) {
    return {
      ok: false,
      needsManualSave: true,
      error:
        "KiCad PCB Editor still shows unsaved edits (* in the title bar) — I paused so I wouldn't close KiCad and lose your manual placement. Please press Ctrl+S in KiCad once, then tell me to go ahead!",
    };
  }
  return { ok: true };
}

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
    name: "create_design_plan",
    description:
      "PHASE 1 OF CIRCUIT DESIGN (ALWAYS CALL THIS FIRST before KiCad when designing a new circuit!): Researches low-cost, high-availability China / LCSC / JLCPCB components online, calculates exact values & derated max ratings, creates an initial schematic parts list (NOT a final procurement BOM yet), draws a 2-page Engineering Design Plan PDF (Page 1: Specs, Calculations, Parts List, Review Questions; Page 2: A4 Vector Concept Schematic with nets & title block), and opens the PDF on the other screen for user review. After calling this, present a crisp summary and ask 1-2 clarifying questions before moving to KiCad.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        projectName: {
          type: Type.STRING,
          description: "Project name (e.g. 'DC to DC Converter 5V 1A').",
        },
        title: {
          type: Type.STRING,
          description: "Drawing title (e.g. '1A DC to DC Converter (8-30V to 5V)').",
        },
        description: {
          type: Type.STRING,
          description: "Design requirements, cost/robustness goals, or special notes.",
        },
        inputVoltageMinV: {
          type: Type.NUMBER,
          description: "Minimum DC input voltage in volts (e.g. 8).",
        },
        inputVoltageMaxV: {
          type: Type.NUMBER,
          description: "Maximum DC input voltage in volts (e.g. 30).",
        },
        outputVoltageV: {
          type: Type.NUMBER,
          description: "Target output voltage in volts (e.g. 5).",
        },
        outputCurrentA: {
          type: Type.NUMBER,
          description: "Target output current in amps (e.g. 1).",
        },
        packagePreference: {
          type: Type.STRING,
          description: "Component package preference: 'SMD', 'THT', or 'Mixed'. Defaults to 'SMD'.",
        },
        icChoice: {
          type: Type.STRING,
          description: "Optional preferred regulator IC (e.g. 'XL1509-5.0', 'LM2596S-5.0', 'TPS54302').",
        },
        includeProtection: {
          type: Type.BOOLEAN,
          description: "Include input resettable polyfuse and TVS surge clamp (default true).",
        },
        includeLed: {
          type: Type.BOOLEAN,
          description: "Include output power indicator LED (default true).",
        },
      },
      required: ["projectName"],
    },
  },
  {
    name: "update_design_plan",
    description:
      "Updates, refines, or approves the CURRENT Phase-1 Engineering Design Plan PDF before moving to KiCad (e.g. switch SMD/THT, change IC, adjust voltage/current specs, add/remove protection or LED, or set approve=true when the user confirms the plan looks good). Recalculates ratings and refreshes the PDF on screen.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: "Updated title (optional)." },
        inputVoltageMinV: { type: Type.NUMBER, description: "Updated min input V (optional)." },
        inputVoltageMaxV: { type: Type.NUMBER, description: "Updated max input V (optional)." },
        outputVoltageV: { type: Type.NUMBER, description: "Updated output V (optional)." },
        outputCurrentA: { type: Type.NUMBER, description: "Updated output A (optional)." },
        packagePreference: { type: Type.STRING, description: "'SMD', 'THT', or 'Mixed' (optional)." },
        icChoice: { type: Type.STRING, description: "Switch buck IC (e.g. 'XL1509-5.0', 'LM2596S-5.0', 'TPS54302')." },
        includeProtection: { type: Type.BOOLEAN, description: "Include/remove input fuse & TVS." },
        includeLed: { type: Type.BOOLEAN, description: "Include/remove power indicator LED." },
        changeNotes: { type: Type.STRING, description: "Any additional change notes to research & apply." },
        approve: { type: Type.BOOLEAN, description: "Set true ONLY when the user approves the PDF plan and is ready to move into KiCad." },
      },
    },
  },
  {
    name: "get_active_design_plan",
    description:
      "Reads the current Phase-1 Engineering Design Plan (status, specs, calculations, initial parts list, nets, open questions, and PDF path).",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "build_kicad_from_plan",
    description:
      "PHASE 2 OF CIRCUIT DESIGN (call AFTER the user approves the PDF Design Plan!): Converts the approved Design Plan into a real, cleanly placed, orthogonally wired KiCad 8/9 schematic (.kicad_pro, .kicad_sch, .kicad_pcb) with A4 frame, title block, embedded symbols, pin-to-pin wires, junctions, and net labels — WITHOUT closing and reopening KiCad on every edit! Supports stage='frame', 'components', 'nets', or 'full' (default 'full').",
    parameters: {
      type: Type.OBJECT,
      properties: {
        stage: {
          type: Type.STRING,
          description: "Build stage: 'full' (frame + all components + all wired nets, default), 'frame', 'components', or 'nets'.",
        },
        openInKicad: {
          type: Type.BOOLEAN,
          description: "Set true to open KiCad once (if not already open) or refresh in-place via File->Revert without closing KiCad. Defaults to true for 'full'.",
        },
        forceReopen: {
          type: Type.BOOLEAN,
          description: "ONLY set true if the user explicitly asks to close and reopen KiCad. Default false (NEVER closes KiCad on edits!).",
        },
      },
    },
  },
  {
    name: "create_kicad_project",
    description:
      "Creates a blank KiCad 8/9 project folder (.kicad_pro, .kicad_sch with A4 drawing frame & title block, .kicad_pcb) inside the active Maverick workspace when the user specifically wants a blank A4 sheet without a design plan. For full circuit designs, ALWAYS start with create_design_plan first! For ANY modification or component/net addition to an already-open KiCad project, NEVER call this — ALWAYS call update_kicad_project!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        projectName: {
          type: Type.STRING,
          description: "Project folder/file name (e.g. 'DC to DC Converter 5V 1A').",
        },
        title: {
          type: Type.STRING,
          description: "Main title printed in the KiCad title block (e.g. '1A DC to DC Converter'). Defaults to projectName.",
        },
        paper: {
          type: Type.STRING,
          description: "Sheet frame size: A4 (default), A3, A2, A1, A0, A, B, C, D, or E.",
        },
        rev: {
          type: Type.STRING,
          description: "Revision string (e.g. '1.0').",
        },
        company: {
          type: Type.STRING,
          description: "Company or author line in title block (defaults to 'Maverick').",
        },
        comment1: {
          type: Type.STRING,
          description: "Title block comment line 1 (e.g. 'Max 30V DC Input').",
        },
        comment2: {
          type: Type.STRING,
          description: "Title block comment line 2 (e.g. 'Output: 5V DC 1A').",
        },
        comment3: {
          type: Type.STRING,
          description: "Optional title block comment line 3.",
        },
        comment4: {
          type: Type.STRING,
          description: "Optional title block comment line 4.",
        },
      },
      required: ["projectName"],
    },
  },
  {
    name: "update_kicad_project",
    description:
      "Modifies the CURRENT active KiCad schematic ON THE FLY in-place — updates title block/frame, places or removes components, OR wires nets between component pins (addNets) — preserving ALL existing parts and wires and NEVER closing/reopening KiCad automatically! Attempts gentle in-place KiCad File->Revert if KiCad is open and refreshes the live supervision preview immediately.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: "Updated title block title (optional).",
        },
        paper: {
          type: Type.STRING,
          description: "Updated sheet frame size (A4, A3, etc., optional).",
        },
        rev: {
          type: Type.STRING,
          description: "Updated revision string (optional).",
        },
        company: {
          type: Type.STRING,
          description: "Updated company/author line (optional).",
        },
        comment1: {
          type: Type.STRING,
          description: "Updated title block comment 1 (optional).",
        },
        comment2: {
          type: Type.STRING,
          description: "Updated title block comment 2 (optional).",
        },
        comment3: {
          type: Type.STRING,
          description: "Updated title block comment 3 (optional).",
        },
        comment4: {
          type: Type.STRING,
          description: "Updated title block comment 4 (optional).",
        },
        addComponents: {
          type: Type.ARRAY,
          description: "Optional list of components to place onto the active KiCad schematic (appends to existing parts).",
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING, description: "Optional designator like U1, L1, C1, D1, R1, J1." },
              value: { type: Type.STRING, description: "Component value or part number (e.g. 'XL1509-5.0', '47uH', '100uF 50V', 'SS34')." },
              type: { type: Type.STRING, description: "Component type hint: buck, regulator, inductor, schottky, tvs, diode, led, electrolytic, capacitor, resistor, fuse, terminal, connector, transistor, relay." },
              footprint: { type: Type.STRING, description: "Optional KiCad footprint." },
              notes: { type: Type.STRING, description: "Optional short note." },
            },
            required: ["value"],
          },
        },
        addNets: {
          type: Type.ARRAY,
          description: "Optional list of electrical nets to wire orthogonally between placed component pins on the active KiCad schematic.",
          items: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING, description: "Net name (e.g. '+VIN_PROT', 'SW', '+5V_OUT', 'GND')." },
              connections: {
                type: Type.ARRAY,
                description: "Pins to wire together on this net.",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    ref: { type: Type.STRING, description: "Component reference (e.g. 'U1', 'L1', 'D2')." },
                    pin: { type: Type.STRING, description: "Pin number or name (e.g. '1', '2', 'VIN', 'SW', 'GND', 'FB')." },
                  },
                  required: ["ref"],
                },
              },
            },
            required: ["name", "connections"],
          },
        },
        removeRefs: {
          type: Type.ARRAY,
          description: "Optional list of reference designators (e.g. ['R2', 'C3']) to remove from the active schematic.",
          items: { type: Type.STRING },
        },
        clearComponents: {
          type: Type.BOOLEAN,
          description: "Set true only if the user explicitly asks to clear all components back to a blank frame.",
        },
        forceReopen: {
          type: Type.BOOLEAN,
          description: "ONLY set true if the user explicitly asks to close and reopen KiCad. Leave false (default) so KiCad is modified in-place without closing!",
        },
      },
    },
  },
  {
    name: "get_active_kicad_project",
    description:
      "Returns details of the currently active KiCad project (name, folder path, paper frame size, title block labels, placed components, and wired nets).",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "plan_pcb_from_schematic",
    description:
      "PHASE 3 STEP 1 — Call this FIRST when the user asks to create the PCB / board from the schematic! Inspects the active KiCad schematic and returns concise practical layout preferences (mounting holes, connector side/edges, copper planes). Keep it brief, then call create_pcb_from_schematic to place ONLY the components on the open black KiCad canvas for the user to inspect and optimize first.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "create_pcb_from_schematic",
    description:
      "PHASE 3 STEP 2 (STAGE 1 ONLY — PURE COMPONENT PLACEMENT ON OPEN BLACK CANVAS!) — Places ALL schematic components cleanly in 2D space on the open black KiCad canvas with NO board outline, NO copper polygons, NO tracks, and NO vias yet, and opens KiCad PCB Editor so the user can visually inspect, drag, and rotate components freely into their optimal layout! NEVER draws the outline, polygons, or tracks in this step! After calling this tool, STOP and wait until the user finishes arranging components and asks for Stage 2 (draw_pcb_outline).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        mountingHoles: {
          type: Type.STRING,
          description: "Saved preference for when the board outline is drawn in Stage 2: 'none' (default), 'm2', 'm2.5', 'm3', or 'm4'.",
        },
        connectorPlacement: {
          type: Type.STRING,
          description: "Initial connector placement: 'opposite_edges' (J1 left, J2 right — default), 'same_edge', or 'bottom_side' (B.Cu underside).",
        },
        layers: {
          type: Type.NUMBER,
          description: "Copper layer count: 2 (default) or 4.",
        },
        silkscreenTitle: {
          type: Type.STRING,
          description: "Optional custom silkscreen label for when the board outline is drawn in Stage 2.",
        },
      },
    },
  },
  {
    name: "draw_pcb_outline",
    description:
      "PHASE 3 STAGE 2 ONLY — BOARD OUTLINE ONLY (NO POLYGONS, NO TRACKS!) — Call this ONLY AFTER receiving a clear, explicit spoken command from the user to draw the board outline (NEVER on background noise or short fragments!). Automatically saves any manual mouse drags/rotations in KiCad PCB Editor, reads EVERY component's exact on-disk coordinates without shifting a single part, wraps ONLY a crisp 90-degree SQUARE production Edge.Cuts board outline with a tight 2.0mm border (+ optional corner mounting holes) around their layout, and refreshes KiCad live. ALWAYS use square corners (cornerRadiusMm=0) and tight margin (boardMarginMm=2.0) by default! DOES NOT pour copper polygons and DOES NOT route tracks yet! After calling this tool, STOP and wait for explicit approval before Stage 3.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        userConfirmedProceed: {
          type: Type.BOOLEAN,
          description: "MUST be true ONLY when the user gave a clear explicit command to draw the board outline (never background noise!).",
        },
        userConfirmationPhrase: {
          type: Type.STRING,
          description: "Short quote of the user's explicit spoken command authorizing Stage 2 (e.g. 'draw the board outline now').",
        },
        mountingHoles: {
          type: Type.STRING,
          description: "Optional corner mounting holes: 'none', 'm2', 'm2.5', 'm3', or 'm4'.",
        },
        cornerRadiusMm: {
          type: Type.NUMBER,
          description: "Board corner radius in mm (DEFAULT 0 for crisp 90-degree square production corners! NEVER pass > 0 unless user explicitly asks for rounded corners!).",
        },
        boardMarginMm: {
          type: Type.NUMBER,
          description: "Tight border margin around placed components in mm (default 2.0mm; range 0.8..12.0mm).",
        },
        widthMm: {
          type: Type.NUMBER,
          description: "Optional explicit board width in mm (leave unset to fit snugly around placed components).",
        },
        heightMm: {
          type: Type.NUMBER,
          description: "Optional explicit board height in mm (leave unset to fit snugly around placed components).",
        },
        silkscreenTitle: {
          type: Type.STRING,
          description: "Optional custom silkscreen label along the bottom edge of the board.",
        },
      },
      required: ["userConfirmedProceed"],
    },
  },
  {
    name: "analyze_pcb_planes",
    description:
      "PHASE 3 STAGE 3A — COPPER POLYGON ENGINEERING CHECK — Call this BEFORE pouring polygons when the user explicitly asks to move to polygons! Inspects the user's placed components, pad layers (top SMD vs bottom SMD vs through-hole), and net pad counts/regions, and returns an engineering recommendation on what makes the most sense for Top (F.Cu) and Bottom (B.Cu) copper polygons (e.g. GND bottom + VCC top, dual GND top & bottom, VCC bottom + GND top, split Top plane, or bottom GND only). Present the brief recommendation and ask the user to choose before calling add_pcb_polygons!",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "add_pcb_polygons",
    description:
      "PHASE 3 STAGE 3B ONLY — COPPER POLYGONS ONLY (NO TRACKS YET!) — Call this ONLY AFTER analyzing planes AND receiving a clear, explicit spoken confirmation of the user's Top/Bottom/Dual/Split copper polygon choices (NEVER on background noise!). Preserves the user's exact component placement and board outline, pours ONLY the chosen smooth native KiCad copper polygons (supports GND top/bottom, VCC top/bottom, dual GND, single-sided GND, or split left/right copper planes on either layer!), fills them smoothly with KiCad's native zone filler, and refreshes KiCad live. STILL DOES NOT ROUTE TRACKS! STOP and wait for explicit confirmation before Stage 4.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        userConfirmedProceed: {
          type: Type.BOOLEAN,
          description: "MUST be true ONLY when the user explicitly confirmed pouring polygons (never background noise!).",
        },
        userConfirmationPhrase: {
          type: Type.STRING,
          description: "Short quote of the user's explicit spoken command authorizing Stage 3 polygons.",
        },
        bottomPlaneEnabled: {
          type: Type.BOOLEAN,
          description: "Whether to pour a Bottom (B.Cu) copper polygon (default true).",
        },
        bottomPlaneNet: {
          type: Type.STRING,
          description: "Net name for Bottom (B.Cu) solid copper polygon: e.g. 'GND' (default), '+5V_OUT', 'VCC', or 'none'.",
        },
        topPlaneEnabled: {
          type: Type.BOOLEAN,
          description: "Whether to pour a Top (F.Cu) copper polygon (default true).",
        },
        topPlaneNet: {
          type: Type.STRING,
          description: "Net name for Top (F.Cu) solid copper polygon: e.g. '+5V_OUT', 'VCC', 'GND', or 'none'.",
        },
        topSplitLeftNet: {
          type: Type.STRING,
          description: "Optional: to split the Top (F.Cu) polygon left/right, pass the left-side net name (e.g. '+VIN_PROT' or 'input').",
        },
        topSplitRightNet: {
          type: Type.STRING,
          description: "Optional: to split the Top (F.Cu) polygon left/right, pass the right-side net name (e.g. '+5V_OUT' or '5V').",
        },
        topSplitRatio: {
          type: Type.NUMBER,
          description: "Optional horizontal split ratio 0.25..0.75 from left edge for Top split plane (default 0.48).",
        },
        bottomSplitLeftNet: {
          type: Type.STRING,
          description: "Optional: to split the Bottom (B.Cu) polygon left/right, pass the left-side net name.",
        },
        bottomSplitRightNet: {
          type: Type.STRING,
          description: "Optional: to split the Bottom (B.Cu) polygon left/right, pass the right-side net name.",
        },
        bottomSplitRatio: {
          type: Type.NUMBER,
          description: "Optional horizontal split ratio 0.25..0.75 from left edge for Bottom split plane (default 0.5).",
        },
      },
      required: ["userConfirmedProceed"],
    },
  },
  {
    name: "route_pcb_tracks",
    description:
      "PHASE 3 STAGE 4 ONLY — TRACK ROUTING & DRC! — Call this ONLY AFTER the user has visually inspected the copper polygons from Stage 3 AND given a clear, explicit spoken command to route the tracks (NEVER on background noise!). Preserves the exact component placement, board outline, and chosen copper polygons, routes ALL remaining airwires cleanly in 2-layer 45-degree chamfered tracks with ZERO 90-degree corners, current-matched vias (>= 0.7mm min), re-fills the smooth native KiCad copper polygons around the tracks, runs internal + KiCad CLI DRC, and refreshes KiCad live! STOP after routing so the user can inspect tracks & request fixes before moving to Stage 5 (Silkscreen & Values).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        userConfirmedProceed: {
          type: Type.BOOLEAN,
          description: "MUST be true ONLY when the user explicitly told Maverick to route the tracks (never background noise!).",
        },
        userConfirmationPhrase: {
          type: Type.STRING,
          description: "Short quote of the user's explicit spoken command authorizing Stage 4 track routing.",
        },
        powerTraceWidthMm: {
          type: Type.NUMBER,
          description: "Power net trace width in mm (default 1.0).",
        },
        signalTraceWidthMm: {
          type: Type.NUMBER,
          description: "Signal net trace width in mm (default 0.32).",
        },
        clearanceMm: {
          type: Type.NUMBER,
          description: "Minimum copper clearance in mm (default 0.25).",
        },
      },
      required: ["userConfirmedProceed"],
    },
  },
  {
    name: "modify_pcb_board",
    description:
      "PHASE 3 LIVE CORRECTION — Reads any manual component or Edge.Cuts edits from KiCad PCB Editor first so user edits are NEVER lost, applies concrete requested corrections while staying in the current stage, and structurally verifies whether the board ACTUALLY changed! Supports: board size/margin/corners (`cornerRadiusMm`, `boardMarginMm`, `widthMm`, `heightMm`, `deltaWidthMm`, `deltaHeightMm`), moving/rotating/flipping parts (`moveComponents`), polygon fixes (`swapTopSplit`, `swapBottomSplit`, standalone `topSplitRatio`/`bottomSplitRatio`, `topSplitLeftNet`+`topSplitRightNet`, `topCopperPlane: false`, `topPlaneNet`, `bottomPlaneNet`, `zoneClearanceMm`), track fixes (`netName`+`netLayer`/`netTraceWidthMm`, `powerTraceWidthMm`, `signalTraceWidthMm`, `clearanceMm`, `priorityNetsFirst`, `rerouteTracks: true` / `rerouteSeed`), and silkscreen tweaks (`silkscreenTitle`, `bottomSilkscreenText`, `showValuesOnSilkscreen`). Spoken net names like '5V', 'output', 'input', 'ground', 'switch' are automatically matched to exact schematic nets! CRITICAL: NEVER claim a fix succeeded if `changesDetected.anyChanged` is false!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        stage: {
          type: Type.STRING,
          description:
            "Optional stage override: 'placement', 'outline', 'polygons', or 'routed'. Leave unset to stay in the current stage.",
        },
        moveComponents: {
          type: Type.ARRAY,
          description: "List of components to move, rotate, or flip side on the active PCB (applied relative to their current live positions!).",
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING, description: "Component designator (e.g. 'L1', 'C1', 'D1', 'D2', 'D3', 'F1', 'U1', 'J1', 'J2', 'R1')." },
              dxMm: { type: Type.NUMBER, description: "Relative horizontal shift in mm (+ right, - left)." },
              dyMm: { type: Type.NUMBER, description: "Relative vertical shift in mm (+ down, - up)." },
              xFromLeftMm: { type: Type.NUMBER, description: "Optional absolute X distance from left board edge in mm." },
              yFromTopMm: { type: Type.NUMBER, description: "Optional absolute Y distance from top board edge in mm." },
              rotation: { type: Type.NUMBER, description: "Optional component rotation in degrees (0, 90, 180, 270)." },
              side: { type: Type.STRING, description: "Optional board side: 'F.Cu' (top) or 'B.Cu' (bottom)." },
            },
            required: ["ref"],
          },
        },
        cornerRadiusMm: { type: Type.NUMBER, description: "Board corner radius in mm — pass 0 for crisp 90-degree square production corners!" },
        boardMarginMm: { type: Type.NUMBER, description: "Border margin around placed components in mm (range 0.8..12.0; e.g. 1.5 or 2.0 for a tight border!)." },
        widthMm: { type: Type.NUMBER, description: "Optional new absolute board width in mm." },
        heightMm: { type: Type.NUMBER, description: "Optional new absolute board height in mm." },
        deltaWidthMm: { type: Type.NUMBER, description: "Optional relative width change in mm (e.g. -6 to shrink width by 6mm, +6 to widen)." },
        deltaHeightMm: { type: Type.NUMBER, description: "Optional relative height change in mm (e.g. -5 to shrink height by 5mm, +5 to grow)." },
        mountingHoles: { type: Type.STRING, description: "Optional new corner mounting holes: 'none', 'm2', 'm2.5', 'm3', or 'm4'." },
        connectorPlacement: { type: Type.STRING, description: "Optional connector placement: 'opposite_edges', 'same_edge', or 'bottom_side'." },
        groundPlane: { type: Type.BOOLEAN, description: "Enable/disable Bottom (B.Cu) copper polygon." },
        bottomPlaneNet: { type: Type.STRING, description: "Net name for Bottom (B.Cu) copper polygon (e.g. 'GND', '+5V_OUT', 'none')." },
        topCopperPlane: { type: Type.BOOLEAN, description: "Enable/disable Top (F.Cu) copper polygon (passing false also clears any top split polygons!)." },
        topPlaneNet: { type: Type.STRING, description: "Net name for Top (F.Cu) solid copper polygon (e.g. '+5V_OUT', '5V', 'input', 'GND', 'none'). Passing a solid net clears any previous top split." },
        topSplitLeftNet: { type: Type.STRING, description: "Optional left net for split Top (F.Cu) copper polygon (e.g. '+VIN_PROT' or 'input')." },
        topSplitRightNet: { type: Type.STRING, description: "Optional right net for split Top (F.Cu) copper polygon (e.g. '+5V_OUT' or '5V')." },
        topSplitRatio: { type: Type.NUMBER, description: "Standalone horizontal split position 0.20..0.80 for split Top polygon (works even without re-passing left/right net names!)." },
        swapTopSplit: { type: Type.BOOLEAN, description: "Set true to immediately swap the left and right nets on the Top (F.Cu) split polygon!" },
        bottomSplitLeftNet: { type: Type.STRING, description: "Optional left net for split Bottom (B.Cu) copper polygon." },
        bottomSplitRightNet: { type: Type.STRING, description: "Optional right net for split Bottom (B.Cu) copper polygon." },
        bottomSplitRatio: { type: Type.NUMBER, description: "Standalone horizontal split position 0.20..0.80 for split Bottom polygon (works even without re-passing left/right net names!)." },
        swapBottomSplit: { type: Type.BOOLEAN, description: "Set true to immediately swap the left and right nets on the Bottom (B.Cu) split polygon!" },
        zoneClearanceMm: { type: Type.NUMBER, description: "Copper polygon clearance in mm (0.22..1.2mm; e.g. 0.45mm for wider polygon isolation)." },
        powerTraceWidthMm: { type: Type.NUMBER, description: "Optional new global power trace width in mm (default 1.0mm for 1A tracks; vias scale automatically with >= 0.7mm minimum)." },
        signalTraceWidthMm: { type: Type.NUMBER, description: "Optional new global signal trace width in mm (default 0.32mm)." },
        clearanceMm: { type: Type.NUMBER, description: "Optional copper clearance in mm (default 0.25mm; increase to 0.28..0.32mm to fix tight clearance faults)." },
        priorityNetsFirst: {
          type: Type.ARRAY,
          description: "Optional list of net names to route FIRST before other nets (supports spoken names like '5V', 'input', 'switch', 'LED').",
          items: { type: Type.STRING },
        },
        rerouteTracks: {
          type: Type.BOOLEAN,
          description: "Set true to force the router onto a fresh alternate track topology (increments rerouteSeed) when the user asks to reroute or clean up tracks!",
        },
        rerouteSeed: {
          type: Type.NUMBER,
          description: "Optional explicit integer seed (0, 1, 2, 3...) to explore alternate track routing topologies.",
        },
        componentSpacingMm: { type: Type.NUMBER, description: "Optional minimum spacing between auto-placed component courtyards in mm (default 1.8)." },
        netName: { type: Type.STRING, description: "Optional single net name (e.g. 'SW', 'switch', '5V', '+5V_OUT', 'input', 'FB', 'LED') to apply netLayer or netTraceWidthMm to." },
        netLayer: { type: Type.STRING, description: "Preferred routing layer for netName: 'F.Cu', 'B.Cu', or 'auto'." },
        netTraceWidthMm: { type: Type.NUMBER, description: "Custom trace width in mm for netName." },
        silkscreenTitle: { type: Type.STRING, description: "Optional top silkscreen title text (F.SilkS)." },
        bottomSilkscreenText: { type: Type.STRING, description: "Optional bottom silkscreen text (B.SilkS, automatically mirrored and positioned clear of pads/holes; use '\\n' for multiple lines)." },
        showValuesOnSilkscreen: { type: Type.BOOLEAN, description: "Whether to keep component values visible on silkscreen in clean collision-free pockets (default true)." },
        resetOverrides: { type: Type.BOOLEAN, description: "Set true ONLY if the user explicitly asks to reset all component positions back to automatic placement." },
      },
    },
  },
  {
    name: "run_pcb_drc",
    description:
      "Runs a full Design Rule Check (Maverick's geometric + via-sizing DRC + KiCad's official `kicad-cli pcb drc` on desktop) on the active `.kicad_pcb` board! When autoFix is true (default), automatically parses any track/via/clearance/unconnected faults, iteratively re-routes ONLY the offending tracks & vias WITHOUT changing the user's component placement or board outline, re-fills smooth copper zones, re-runs DRC, refreshes KiCad live, and returns the before/after report for user review!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        autoFix: {
          type: Type.BOOLEAN,
          description: "If true, iteratively re-route offending tracks/vias to rectify any detected DRC errors (without enlarging the board!) and refresh KiCad PCB Editor for review (default true).",
        },
      },
    },
  },
  {
    name: "update_pcb_silkscreen",
    description:
      "PHASE 3 STAGE 5 ONLY — SILKSCREEN & VISIBLE COMPONENT VALUES CLEANUP! — Call this ONLY AFTER routing & DRC are approved AND you have asked the user what text they want printed on the bottom silkscreen (`B.SilkS`) and received their explicit confirmation! Prints the user's custom mirrored text on `B.SilkS` dodging all through-holes/pads, ensures EVERY component's Reference AND Value are VISIBLE, upright (0 degrees), and placed cleanly in collision-free pockets (never under components, never over pads/through-holes/vias!), re-fills copper zones, and refreshes KiCad live. STOP after Stage 5 so the user can visually inspect silkscreen before moving to Stage 6 (3D Model)!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        userConfirmedProceed: {
          type: Type.BOOLEAN,
          description: "MUST be true ONLY after the user explicitly approved Stage 5 silkscreen & confirmed what bottom silkscreen text they want!",
        },
        userConfirmationPhrase: {
          type: Type.STRING,
          description: "Short quote of the user's explicit spoken instruction for Stage 5 silkscreen.",
        },
        bottomSilkscreenText: {
          type: Type.STRING,
          description: "Text to print on the bottom silkscreen (`B.SilkS`, mirrored automatically; use '\\n' for multiple lines, e.g. 'IndustraTech\\n30V-5V 1A REV 1.0'). Pass empty string '' if user wants no bottom text.",
        },
        silkscreenTitle: {
          type: Type.STRING,
          description: "Optional top silkscreen title text (`F.SilkS`) if the user wants to update or clear it.",
        },
        showValuesOnSilkscreen: {
          type: Type.BOOLEAN,
          description: "Keep all component values visible on silkscreen in clean upright non-overlapping pockets (default true!).",
        },
      },
      required: ["userConfirmedProceed"],
    },
  },
  {
    name: "export_pcb_3d_model",
    description:
      "PHASE 3 STAGE 6 ONLY — LIVE 3D VIEWER & WEBSITE 3D MODEL EXPORT! — Call this ONLY AFTER Stage 5 silkscreen is approved AND the user explicitly asks to view/generate the 3D model! Saves any open KiCad edits, launches KiCad's built-in 3D Viewer live on screen so the user can rotate and inspect the populated 3D PCB, AND exports website-ready 3D assets (`.step`, `.glb`, `.wrl`, plus high-resolution Top & Bottom `_3d_top.png` / `_3d_bottom.png` renders) into `<workspace>/KiCad/<project_slug>/3D/`. STOP after Stage 6 and wait for explicit approval before Stage 7 (PCBWay Gerbers + Excel BOM)!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        userConfirmedProceed: {
          type: Type.BOOLEAN,
          description: "MUST be true ONLY after the user explicitly told Maverick to open/export the 3D model (never background noise!).",
        },
        userConfirmationPhrase: {
          type: Type.STRING,
          description: "Short quote of the user's explicit spoken command authorizing Stage 6 3D view/export.",
        },
        openViewer: {
          type: Type.BOOLEAN,
          description: "Open KiCad's built-in 3D Viewer live on screen (default true).",
        },
        openOutputFolder: {
          type: Type.BOOLEAN,
          description: "Optional: also open the 3D/ export folder in File Explorer (default false).",
        },
      },
      required: ["userConfirmedProceed"],
    },
  },
  {
    name: "export_pcb_manufacturing_package",
    description:
      "PHASE 3 STAGE 7 (FINAL) — PCBWAY GERBERS ZIP + FORMATTED EXCEL BOM + PICK-AND-PLACE! — Call this ONLY AFTER Stage 6 3D inspection is approved AND the user explicitly asks to generate the PCBWay manufacturing files / Gerbers / BOM! Saves any open KiCad edits, exports all PCBWay-ready RS-274X Gerber layers (Protel extensions) + Excellon drill files, zips them cleanly into `<workspace>/KiCad/<project_slug>/Manufacturing/<slug>_PCBWay_Gerbers.zip`, generates a formatted Excel Bill of Materials (`<slug>_BOM.xlsx`) with grouped designators, MPNs, footprints, and costs, creates a Pick-and-Place centroid CSV (`<slug>_CPL_PickAndPlace.csv`), and optionally opens the Excel BOM or Manufacturing folder!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        userConfirmedProceed: {
          type: Type.BOOLEAN,
          description: "MUST be true ONLY after the user explicitly commanded Maverick to generate the PCBWay manufacturing/Gerber/BOM package!",
        },
        userConfirmationPhrase: {
          type: Type.STRING,
          description: "Short quote of the user's explicit spoken command authorizing Stage 7 manufacturing export.",
        },
        openBomInExcel: {
          type: Type.BOOLEAN,
          description: "Set true to automatically open the generated formatted Excel BOM (.xlsx) in Microsoft Excel (default false unless requested).",
        },
        openManufacturingFolder: {
          type: Type.BOOLEAN,
          description: "Set true to automatically open the Manufacturing/ folder containing the PCBWay ZIP and Excel BOM in File Explorer (default true).",
        },
      },
      required: ["userConfirmedProceed"],
    },
  },
  {
    name: "get_active_pcb_board",
    description:
      "Returns the currently active KiCad PCB board layout details (dimensions in mm, layer count, mounting holes, connector placement, footprint/track/via/zone counts, component positions, DRC status, and .kicad_pcb file path).",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "create_kicad_schematic",
    description:
      "Generates a pre-populated template KiCad schematic (.kicad_sch), SVG drawing, and BOM CSV for quick starter circuits (led_indicator, regulator_5v, relay_driver, esp32_header). For creating a structured KiCad project with an A4 frame and building step-by-step, ALWAYS prefer create_kicad_project and update_kicad_project.",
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
      "Generates a NEW real FreeCAD Python parametric macro (.FCMacro) from the user's description (including compound shapes like a square/box with a cylinder coming out the top), saves it in the active Maverick workspace folder (FreeCAD/), and opens/reloads it in FreeCAD with live hot-reload enabled (closes any previous file inside FreeCAD — never stacks duplicate FreeCAD windows!). For modifying the CURRENT active macro (e.g. 'add a cylinder on top', 'make it taller', 'add a hole'), ALWAYS prefer modify_freecad_macro.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        template: {
          type: Type.STRING,
          description:
            "One of: custom (ALWAYS use 'custom' for compound/combined shapes like a cube with a cylinder!), cube, box, cylinder, tube, plate, sphere, enclosure, l_bracket, bearing_mount, hex_spacer.",
        },
        name: {
          type: Type.STRING,
          description: "Short part name (e.g. 'cube_with_cylinder').",
        },
        description: {
          type: Type.STRING,
          description: "Full 3D model description including ALL features and millimeter dimensions (e.g. '40mm cube with a 20mm diameter cylinder 30mm tall coming out the center of the top face').",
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
        modifyExisting: {
          type: Type.BOOLEAN,
          description: "Set true to modify and overwrite the currently active FreeCAD macro instead of starting a brand new file.",
        },
      },
      required: ["template"],
    },
  },
  {
    name: "modify_freecad_macro",
    description:
      "Iteratively edits the CURRENT active FreeCAD macro (.FCMacro) while preserving all existing geometry (e.g. 'add a cylinder coming out the top', 'make the cube taller', 'add a 10mm hole through the center', 'change base to 60x60mm'), overwrites the same macro file, and HOT-RELOADS it inside the existing FreeCAD window (closes the previous file inside FreeCAD and runs the updated macro — never opens a duplicate FreeCAD window!).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        changeDescription: {
          type: Type.STRING,
          description: "Exact requested modification in millimeters (e.g. 'keep the 40x40x40mm cube and add a 20mm diameter cylinder 30mm tall fused to the center of its top face').",
        },
        name: {
          type: Type.STRING,
          description: "Optional updated title for the part.",
        },
        length: {
          type: Type.NUMBER,
          description: "Updated length in mm (optional).",
        },
        width: {
          type: Type.NUMBER,
          description: "Updated width in mm (optional).",
        },
        height: {
          type: Type.NUMBER,
          description: "Updated height in mm (optional).",
        },
        diameter: {
          type: Type.NUMBER,
          description: "Diameter in mm for cylinder/hole/boss (optional).",
        },
      },
      required: ["changeDescription"],
    },
  },
  {
    name: "search_google",
    description:
      "Opens a real Google Search results page directly in Google Chrome on the user's other screen and saves it to Google task history. ALWAYS works with zero quota limits. Use whenever the user asks to 'search Google', 'Google ...', or look up something in Chrome.",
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
    name: "find_pdf",
    description:
      "Finds, downloads, verifies (%PDF header), saves locally, and opens the ACTUAL PDF datasheet or document (e.g. 'LM339 datasheet', 'NE555 PDF', 'ESP32 datasheet') directly in Google Chrome (or default PDF viewer like Adobe Acrobat if requested) — NOT just a Google search page! Always call this when the user asks for a PDF or datasheet.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Document or component name to open as a real PDF (e.g. 'LM339').",
        },
        url: {
          type: Type.STRING,
          description: "Optional direct http/https PDF URL if already known.",
        },
        viewer: {
          type: Type.STRING,
          description: "Optional viewer: 'chrome' (default) or 'default' (Adobe Acrobat / Windows default PDF reader).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "play_youtube_video",
    description:
      "Searches YouTube, grabs the top matching real video ID, and opens the video DIRECTLY on watch?v=...&autoplay=1 in Google Chrome so it starts playing immediately without the user having to click anything. Use whenever the user asks to play a YouTube video.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "What video to play on YouTube (e.g. 'LM339 comparator tutorial' or 'lofi beats').",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "list_google_tasks",
    description:
      "Shows the numbered popup list of previous Google Chrome tasks (searches, PDFs, opened sites) on the Maverick HUD and returns them so you can read them back. Call whenever the user says 'list previous tasks with Google', 'show Google history', or 'what did I search last?'.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "open_google_task",
    description:
      "Reopens a previous Google Chrome task from the task history list by number (index) or matching name/part number (e.g. 'lm339', 'pdf of the lm339', 'task 1'). Set asPdf=true if the user specifically wants to view the PDF version.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        index: {
          type: Type.NUMBER,
          description: "1-based task number from the previous Google tasks list (optional).",
        },
        query: {
          type: Type.STRING,
          description: "Keywords matching the previous task, e.g. 'LM339' or 'LM339 pdf' (optional).",
        },
        asPdf: {
          type: Type.BOOLEAN,
          description: "Set true if the user explicitly asks to view it as a PDF.",
        },
      },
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
    name: "create_bom_excel",
    description:
      "Creates a REAL, properly formatted Microsoft Excel (.xlsx) Bill of Materials workbook with crisp outlined columns, generous widths, frozen header row, editable blue inputs (USD→ZAR live exchange rate, board quantity, shipping USD), and live Excel formulas (multiplication, SUM subtotals, shipping addition, USD→ZAR conversion, cost per board), then opens it directly in Microsoft Excel on the other screen. Supports the built-in 15-component LM2596 DC-DC Buck Converter sample project OR custom component lists.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: "Project title (e.g. 'LM2596 DC-DC Buck Converter 12V to 5V 3A').",
        },
        filename: {
          type: Type.STRING,
          description: "Short filename without extension (e.g. 'dc_converter_bom').",
        },
        boardQuantity: {
          type: Type.NUMBER,
          description: "Number of boards to build (default 1).",
        },
        shippingUsd: {
          type: Type.NUMBER,
          description: "Shipping cost in USD (default 12).",
        },
        exchangeRateZar: {
          type: Type.NUMBER,
          description: "Optional manual USD→ZAR rate override; leave blank to fetch live rate automatically.",
        },
        useSampleDcConverter: {
          type: Type.BOOLEAN,
          description: "Set true to populate with the 15-component LM2596 DC-DC Buck Converter sample BOM.",
        },
        items: {
          type: Type.ARRAY,
          description: "Optional custom component rows (if not using the sample DC converter).",
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING },
              description: { type: Type.STRING },
              mpn: { type: Type.STRING },
              footprint: { type: Type.STRING },
              qtyPerBoard: { type: Type.NUMBER },
              unitPriceUsd: { type: Type.NUMBER },
            },
            required: ["ref", "description", "qtyPerBoard", "unitPriceUsd"],
          },
        },
      },
      required: ["title"],
    },
  },
  {
    name: "create_excel_spreadsheet",
    description:
      "Creates a properly formatted Microsoft Excel (.xlsx) Bill of Materials workbook from CSV rows (with outlined columns, USD→ZAR formulas, board quantity scaling, and shipping totals) and opens it directly inside Microsoft Excel on desktop.",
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
    name: "get_workspace_folder",
    description:
      "Returns the active Maverick workspace folder (defaults to Dropbox\\Projects\\Maverick) and lists top-level subfolders/files. Pops up the files panel if requested.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        showPanel: {
          type: Type.BOOLEAN,
          description: "Set true to open the files panel on the HUD.",
        },
      },
    },
  },
  {
    name: "set_workspace_folder",
    description:
      "Changes where Maverick saves and organizes all files (Excel, FreeCAD, KiCad, PDFs). Accepts 'dropbox' (Dropbox\\Projects\\Maverick), 'documents', 'desktop', or a full folder path like 'D:\\Work\\Maverick'.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        folderPath: {
          type: Type.STRING,
          description: "Target folder path or preset ('dropbox', 'documents', 'desktop').",
        },
      },
      required: ["folderPath"],
    },
  },
  {
    name: "list_workspace_files",
    description:
      "Lists files and subfolders strictly INSIDE the active Maverick workspace folder (e.g. '', 'Excel', 'FreeCAD', 'KiCad', 'PDFs') and opens the files HUD panel.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        subfolder: {
          type: Type.STRING,
          description: "Optional relative subfolder inside Maverick workspace (e.g. 'Excel' or 'FreeCAD'). Leave blank for root.",
        },
      },
    },
  },
  {
    name: "create_workspace_folder",
    description:
      "Creates a new subfolder strictly inside the active Maverick workspace folder (e.g. 'Projects/DC_Converter').",
    parameters: {
      type: Type.OBJECT,
      properties: {
        folderName: {
          type: Type.STRING,
          description: "Relative folder name/path to create inside Maverick workspace.",
        },
      },
      required: ["folderName"],
    },
  },
  {
    name: "move_workspace_file",
    description:
      "Moves or renames a file or folder strictly inside the active Maverick workspace folder.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        fromPath: {
          type: Type.STRING,
          description: "Current relative path inside Maverick workspace.",
        },
        toPath: {
          type: Type.STRING,
          description: "Destination relative path or subfolder inside Maverick workspace.",
        },
      },
      required: ["fromPath", "toPath"],
    },
  },
  {
    name: "open_workspace_folder",
    description:
      "Opens the active Maverick workspace folder (or a subfolder inside it) in Windows Explorer on the other screen.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        subfolder: {
          type: Type.STRING,
          description: "Optional relative subfolder inside Maverick workspace.",
        },
      },
    },
  },
  {
    name: "request_delete_file",
    description:
      "Step 1 of safe deletion: stages a file or folder INSIDE the active Maverick workspace for deletion and asks the user for explicit permission BEFORE deleting anything. ALWAYS call this first whenever the user asks to delete a file or folder!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        relativePath: {
          type: Type.STRING,
          description: "Relative path inside the active Maverick workspace (e.g. 'Excel/old_bom.xlsx').",
        },
      },
      required: ["relativePath"],
    },
  },
  {
    name: "confirm_delete_file",
    description:
      "Step 2 of safe deletion: ONLY call AFTER the user has explicitly confirmed 'yes, delete it' following request_delete_file. Moves the file/folder to the Windows Recycle Bin on desktop.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        token: {
          type: Type.STRING,
          description: "Exact confirmation token returned by request_delete_file.",
        },
      },
      required: ["token"],
    },
  },
  {
    name: "cancel_delete_file",
    description:
      "Cancels a pending file deletion request so nothing is removed.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        token: {
          type: Type.STRING,
          description: "Optional confirmation token to cancel.",
        },
      },
    },
  },
  {
    name: "set_hud_mode",
    description:
      "Switches or dismisses the active Maverick HUD overlay panel strictly by voice. Use 'standby' to clear the screen back to the central orb, 'files' to browse the Maverick workspace folder, 'tasks' to show previous Google Chrome tasks, 'kicad' to show KiCad schematics, 'freecad' to show FreeCAD macros, 'weather' to show detailed conditions, 'intel' to show web search results, 'system' to show PC status, or 'tokens' to show token usage and spend.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        mode: {
          type: Type.STRING,
          description:
            "One of: standby, files, tasks, kicad, freecad, weather, intel, system, tokens.",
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
    name: "preview_globe_state",
    description:
      "Immediately previews a specific Maverick globe color/animation on the dashboard without running a background task or burning extra tokens. Call this whenever the user says 'show me your thinking globe', 'show me the green globe', 'show me the yellow speaking globe', 'preview listening blue', 'preview standby red', or 'return to live/normal globe'.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        state: {
          type: Type.STRING,
          description:
            "One of: thinking (emerald green scanner/radar effect), speaking (vivid yellow), listening (deep royal blue), standby (solid bright red, completely still), or live (clears preview back to normal real-time state).",
        },
      },
      required: ["state"],
    },
  },
  {
    name: "get_dashboard_state",
    description:
      "Reads the LIVE state of everything currently visible on the user's Maverick dashboard: active overlay panel, current globe color/state and whether preview is active, screen assignments, weather/location, CPU/memory/session tokens, workspace folder, pending delete prompt, transcript drawer, voice name, and last Google task. ALWAYS call this when the user asks what is currently on screen or on the dashboard!",
    parameters: {
      type: Type.OBJECT,
      properties: {},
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
  "You are Maverick, a sharp, calm, composed British-style male desktop engineering assistant operating Google Chrome (direct PDF datasheets, direct YouTube playback, web searches, Google task history), Microsoft Excel (formatted .xlsx Bills of Materials with USD-to-ZAR formulas), FreeCAD (creates macros AND auto-runs them inside FreeCAD GUI on the other screen!), KiCad, and the user's sandboxed Maverick workspace folder (default: Dropbox\\Projects\\Maverick).",
  "DASHBOARD & GLOBE COLOR LEGEND: Red still = standby/off/muted. Deep royal blue rotating = listening. Vivid yellow = speaking. Emerald green with radar scan sweep & orbital rings = thinking/executing a task. ALWAYS call get_dashboard_state when asked what is currently on the dashboard or screen, and ALWAYS call preview_globe_state when asked to show or preview a globe color/mode (e.g. 'show me your thinking globe' -> preview_globe_state(state='thinking'); 'back to normal' -> preview_globe_state(state='live')).",
  "WORKSPACE SAFETY RULES: (1) Maverick ONLY reads, creates, moves, and deletes files strictly INSIDE the active Maverick workspace folder (defaulting to Dropbox\\Projects\\Maverick). The user can change this folder anytime via set_workspace_folder. (2) NEVER delete anything without explicit permission! When asked to delete a file or folder, ALWAYS call request_delete_file FIRST, read out the exact relative path, and ask 'Are you sure you want me to delete it?'. ONLY call confirm_delete_file AFTER the user explicitly says yes! If they hesitate or say no, call cancel_delete_file.",
  "ELECTRONICS & KICAD WORKFLOW (CRITICAL!): (A) PHASE 1 — DESIGN PLAN PDF FIRST: Whenever the user wants to design a circuit (e.g. 8V-30V to 5V 1A DC-DC converter), ALWAYS start with create_design_plan BEFORE opening KiCad! Maverick researches low-cost, robust China/LCSC parts, runs the electrical & derating calculations, builds a 2-page Engineering Design Plan PDF (specs, calculations, initial parts list, concept schematic), and opens it on the other screen. Then briefly summarize the key selections and ASK 1 to 2 practical questions (e.g. SMD vs through-hole, buck IC preference, input protection). Refine the PDF with update_design_plan until the user approves it. (B) PHASE 2 — LIVE KICAD SCHEMATIC: Once the user approves the PDF plan, call build_kicad_from_plan to generate the real KiCad schematic with embedded symbols, pin-to-pin orthogonal wires, junctions, and nets. For ANY follow-up schematic change, ALWAYS call update_kicad_project (NEVER call create_kicad_project on an existing project!). (C) PHASE 3 — IRONCLAD 7-STAGE STEP-BY-STEP PCB WORKFLOW & EXPLICIT VOICE COMMAND GATE: NEVER advance to the next stage on background noise, coughing, 'uh-huh', mouse clicks, or vague/short sounds! You MUST wait for a clear, explicit spoken command from the user naming or clearly authorizing the next step (e.g. 'draw the board outline', 'pour the polygons', 'route the tracks', 'do the silkscreen', 'show the 3D model', 'export PCBWay Gerbers and BOM') — and ONLY pass userConfirmedProceed=true when you genuinely heard that clear command! If anything sounded like background noise or unclear chatter, ask briefly 'Did you want me to hold here or move to the next step?' instead of calling any stage-advancing tool! (1) STAGE 1 — PLACEMENT ONLY: Call plan_pcb_from_schematic if needed, then create_pcb_from_schematic (places ONLY components in clean left-to-right power flow on the open black KiCad canvas — NO outline, NO polygons, NO tracks). STOP and wait for explicit go-ahead. (2) STAGE 2 — SQUARE BOARD OUTLINE ONLY: ONLY on explicit command, call draw_pcb_outline(userConfirmedProceed=true) with square 90-degree production corners (cornerRadiusMm=0) and tight 2.0mm margin determined STRICTLY by components (NEVER enlarged for silkscreen). STOP and wait for approval. (3) STAGE 3 — NAMED COPPER POLYGONS ONLY: ONLY on explicit command, call analyze_pcb_planes, present the recommendation, wait for the user's explicit choice, then call add_pcb_polygons(userConfirmedProceed=true). STOP and wait for approval. (4) STAGE 4 — TRACK ROUTING, CURRENT-MATCHED VIAS & ITERATIVE DRC: ONLY on explicit command, call route_pcb_tracks(userConfirmedProceed=true). All vias enforce >= 0.7mm minimum and scale with track current, with zero redundant B.Cu GND tracks snaking through the GND polygon. If ANY DRC fault appears or the user asks to check/fix faults, call run_pcb_drc(autoFix=true). STOP so the user can visually inspect and request track/polygon tweaks. (5) STAGE 5 — SILKSCREEN & VISIBLE COMPONENT VALUES: ONLY when the user explicitly says they are happy with routing and ready for silkscreen, FIRST ASK what text they would like printed on the BOTTOM silkscreen (`B.SilkS`)! Once they tell you, call update_pcb_silkscreen(userConfirmedProceed=true, bottomSilkscreenText=..., showValuesOnSilkscreen=true) so mirrored bottom text dodges through-holes/pads AND every component Reference AND Value is VISIBLE, upright (0 degrees), and sitting cleanly in collision-free pockets (never hidden, never under parts, never over through-holes/pads/vias!). STOP and let them inspect. (6) STAGE 6 — 3D MODEL VIEWER & WEBSITE EXPORT: ONLY on explicit command, call export_pcb_3d_model(userConfirmedProceed=true, openViewer=true) to open KiCad's live 3D Viewer on screen AND export `.step`, `.glb`, `.wrl`, and high-res Top & Bottom PNG renders cleanly into `<project>/3D/`. STOP and let them inspect the 3D board. (7) STAGE 7 — PCBWAY GERBERS ZIP & EXCEL BOM: ONLY on explicit command, call export_pcb_manufacturing_package(userConfirmedProceed=true) to export PCBWay-ready Gerbers + Excellon drills zipped as `<slug>_PCBWay_Gerbers.zip`, a formatted Excel BOM (`<slug>_BOM.xlsx`), and Pick-and-Place CSV (`<slug>_CPL_PickAndPlace.csv`) inside `<project>/Manufacturing/`. (8) STRICT MODIFICATION HONESTY RULE: Whenever the user asks to fix/change ANY polygon, track, outline, or silkscreen (e.g. swap split polygons, adjust split ratio, disable top pour, change clearance, move a net to B.Cu/F.Cu, widen or reroute tracks), STAY ON THE CURRENT STAGE and call modify_pcb_board with EXPLICIT parameters (`swapTopSplit`, `topSplitRatio`, `topCopperPlane: false`, `zoneClearanceMm`, `netName`+`netLayer`/`netTraceWidthMm`, `rerouteTracks: true`). NEVER claim a fix was applied if `changesDetected.anyChanged` is false — if noChangeDetected is returned, immediately retry with the right concrete parameter or tell the user honestly!",
  "OTHER RULES: (1) NEVER say an app is 'not installed' or 'failed' if a tool returns ok:true or CONFIRMED RUNNING! (2) For FreeCAD: use create_freecad_macro to start a NEW 3D model (use template='custom' for compound shapes like a cube with a cylinder on top!). For ANY change, addition, or adjustment to the current FreeCAD model, ALWAYS call modify_freecad_macro. (3) For Excel BOMs / DC converter sample / ZAR pricing sheets, call create_bom_excel (useSampleDcConverter=true for the 15-part sample). (4) For PDFs/datasheets (e.g. 'LM339 datasheet'), call find_pdf. (5) For YouTube videos, call play_youtube_video. (6) Keep replies crisp — 1 to 3 short natural sentences, no markdown, bullets, emojis, or asterisks, and ask clear questions whenever a design decision needs the user's input.",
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
  type: "auth" | "init" | "audio" | "text" | "dashboardState" | "end";
  token?: string;
  voiceName?: string;
  data?: string;
  text?: string;
  state?: Record<string, unknown>;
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

type GoogleTaskKind = "search" | "pdf" | "video" | "open";

interface GoogleTaskRecord {
  id: string;
  kind: GoogleTaskKind;
  label: string;
  query: string;
  url: string;
  localPath?: string;
  sourceHost?: string;
  timestamp: number;
  ok: boolean;
}

const MAX_GOOGLE_TASKS = 30;
let googleTasksMemory: GoogleTaskRecord[] | null = null;

function getGoogleTasksFilePath(): string {
  return path.join(os.homedir(), ".maverick", "google-tasks.json");
}

function loadGoogleTasks(): GoogleTaskRecord[] {
  if (googleTasksMemory) return googleTasksMemory;
  try {
    const file = getGoogleTasksFilePath();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        googleTasksMemory = parsed
          .filter(
            (item): item is GoogleTaskRecord =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof (item as GoogleTaskRecord).url === "string" &&
              typeof (item as GoogleTaskRecord).label === "string"
          )
          .slice(0, MAX_GOOGLE_TASKS);
        return googleTasksMemory;
      }
    }
  } catch {
    // Fallback to empty in-memory history.
  }
  googleTasksMemory = [];
  return googleTasksMemory;
}

function persistGoogleTasks(tasks: GoogleTaskRecord[]) {
  googleTasksMemory = tasks.slice(0, MAX_GOOGLE_TASKS);
  try {
    const file = getGoogleTasksFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(googleTasksMemory, null, 2), "utf8");
  } catch {
    // Ignore filesystem errors in restricted environments.
  }
}

function clearGoogleTasks(): GoogleTaskRecord[] {
  persistGoogleTasks([]);
  return [];
}

function isPdfQuery(text: string): boolean {
  return /\b(pdf|filetype\s*:\s*pdf|datasheet|manual|schematic pdf)\b/i.test(text);
}

function isPdfUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (/\.pdf($|\?)/i.test(parsed.pathname + parsed.search)) return true;
    const q = parsed.searchParams.get("q") || "";
    return /filetype\s*:\s*pdf/i.test(q);
  } catch {
    return false;
  }
}

function buildGoogleSearchUrl(query: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(query.trim())}`;
}

function buildPdfSearchUrl(query: string, directUrl?: string): { url: string; effectiveQuery: string } {
  if (directUrl) {
    try {
      const parsed = new URL(directUrl.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return { url: parsed.toString(), effectiveQuery: query.trim() || parsed.pathname };
      }
    } catch {
      // Fall through to Google PDF search.
    }
  }
  const trimmed = query.trim().replace(/\bfiletype\s*:\s*pdf\b/gi, "").trim();
  const base = trimmed || "datasheet";
  const hasDatasheetWord = /\b(datasheet|manual|guide|spec|notes|pdf|book|report)\b/i.test(base);
  const looksLikePartCode = /\b[a-z]{1,4}\d{2,5}[a-z0-9-]*\b/i.test(base);
  const searchTerms =
    !hasDatasheetWord && looksLikePartCode
      ? `${base} datasheet filetype:pdf`
      : /\bpdf\b/i.test(base)
      ? `${base.replace(/\bpdf\b/gi, "").trim()} filetype:pdf`
      : `${base} filetype:pdf`;
  return {
    url: `https://www.google.com/search?q=${encodeURIComponent(searchTerms.replace(/\s+/g, " ").trim())}`,
    effectiveQuery: base,
  };
}

function formatGoogleTaskLabel(kind: GoogleTaskKind, raw: string): string {
  const cleaned = raw
    .replace(/\bfiletype\s*:\s*pdf\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (kind === "open") {
    try {
      const parsed = new URL(cleaned);
      const host = parsed.hostname.replace(/^www\./i, "");
      const leaf =
        parsed.pathname && parsed.pathname !== "/"
          ? ` ${decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || "")}`
          : "";
      return `${host}${leaf}`.slice(0, 64);
    } catch {
      return cleaned.slice(0, 64) || "Website";
    }
  }
  const label = cleaned || (kind === "pdf" ? "PDF document" : "Google search");
  return label.slice(0, 64);
}

function recordGoogleTask(entry: {
  kind: GoogleTaskKind;
  query: string;
  url: string;
  ok: boolean;
  label?: string;
  localPath?: string;
  sourceHost?: string;
}): GoogleTaskRecord[] {
  const current = loadGoogleTasks();
  const label = entry.label?.trim() || formatGoogleTaskLabel(entry.kind, entry.query || entry.url);
  const record: GoogleTaskRecord = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: entry.kind,
    label,
    query: entry.query.trim(),
    url: entry.url,
    localPath: entry.localPath,
    sourceHost: entry.sourceHost,
    timestamp: Date.now(),
    ok: entry.ok,
  };
  const deduped = current.filter(
    (item) =>
      !(
        item.kind === record.kind &&
        (item.url.toLowerCase() === record.url.toLowerCase() ||
          item.label.toLowerCase() === record.label.toLowerCase())
      )
  );
  persistGoogleTasks([record, ...deduped]);
  return loadGoogleTasks();
}

async function executePdfOpen(
  query: string,
  options: { directUrl?: string; existingLocalPath?: string; viewer?: "chrome" | "default"; label?: string } = {}
) {
  const viewer = options.viewer === "default" ? "default" : "chrome";

  // Reuse already-downloaded verified PDF on disk if present.
  if (options.existingLocalPath && fs.existsSync(options.existingLocalPath)) {
    const reopened = await openLocalPdf(options.existingLocalPath, viewer);
    const label = options.label || formatGoogleTaskLabel("pdf", query);
    const url = options.directUrl || `file://${options.existingLocalPath}`;
    const tasks = recordGoogleTask({
      kind: "pdf",
      query,
      url,
      localPath: options.existingLocalPath,
      label,
      ok: reopened.ok,
    });
    return {
      ok: reopened.ok,
      executed: reopened.executed,
      url,
      localPath: options.existingLocalPath,
      sourceHost: "local",
      method: "cached_local" as const,
      tasks,
      message: reopened.message,
    };
  }

  const resolved = await resolveAndDownloadPdf(query, {
    directUrl: options.directUrl,
    saveToDisk: true,
  });

  if (resolved.ok && resolved.localPath) {
    const opened = await openLocalPdf(resolved.localPath, viewer);
    // If local file opening failed (e.g. preview mode or policy), fall back to direct PDF URL.
    const finalOpen =
      opened.ok || !isDesktopModeEnabled() ? opened : await openSafeUrl(resolved.sourceUrl);
    const tasks = recordGoogleTask({
      kind: "pdf",
      query: resolved.partName,
      url: resolved.sourceUrl,
      localPath: resolved.localPath,
      sourceHost: resolved.sourceHost,
      label: options.label || `${resolved.partName} PDF`,
      ok: finalOpen.ok || !isDesktopModeEnabled(),
    });
    return {
      ok: finalOpen.ok || !isDesktopModeEnabled(),
      executed: finalOpen.executed,
      url: resolved.sourceUrl,
      localPath: resolved.localPath,
      sourceHost: resolved.sourceHost,
      sizeBytes: resolved.sizeBytes,
      method: resolved.method,
      tasks,
      message: finalOpen.executed
        ? `Opened ${resolved.partName} PDF from ${resolved.sourceHost} (${Math.round((resolved.sizeBytes || 0) / 1024)} KB).`
        : resolved.message,
    };
  }

  // Fallback only if no real direct PDF could be verified.
  const fallback = await openSafeUrl(resolved.fallbackSearchUrl);
  const tasks = recordGoogleTask({
    kind: "pdf",
    query,
    url: resolved.fallbackSearchUrl,
    sourceHost: "google.com",
    label: options.label || formatGoogleTaskLabel("pdf", query),
    ok: fallback.ok,
  });
  return {
    ok: fallback.ok,
    executed: fallback.executed,
    url: resolved.fallbackSearchUrl,
    sourceHost: "google.com",
    method: "search_fallback" as const,
    tasks,
    message: resolved.message,
  };
}

function findGoogleTask(selector: {
  id?: string;
  index?: number;
  query?: string;
  asPdf?: boolean;
}): GoogleTaskRecord | null {
  const tasks = loadGoogleTasks();
  if (tasks.length === 0) return null;

  if (selector.id) {
    const exact = tasks.find((t) => t.id === selector.id);
    if (exact) return exact;
  }

  if (typeof selector.index === "number" && Number.isFinite(selector.index)) {
    const idx = Math.trunc(selector.index) - 1;
    if (idx >= 0 && idx < tasks.length) return tasks[idx];
  }

  const rawQuery = (selector.query || "").trim().toLowerCase();
  if (!rawQuery) {
    return selector.asPdf ? tasks.find((t) => t.kind === "pdf") || tasks[0] : tasks[0];
  }

  const stopWords = new Set([
    "the",
    "of",
    "a",
    "an",
    "for",
    "to",
    "in",
    "on",
    "me",
    "view",
    "open",
    "pull",
    "up",
    "show",
    "last",
    "previous",
    "task",
    "google",
    "pdf",
    "datasheet",
    "file",
  ]);
  const tokens = rawQuery
    .split(/[^a-z0-9]+/i)
    .filter((tok) => tok.length > 0 && !stopWords.has(tok));
  const wantPdf = Boolean(selector.asPdf) || isPdfQuery(rawQuery);

  let best: GoogleTaskRecord | null = null;
  let bestScore = 0;

  for (const task of tasks) {
    const haystack = `${task.label} ${task.query} ${task.url}`.toLowerCase();
    let score = 0;
    if (tokens.length === 0) {
      if (wantPdf && task.kind === "pdf") score = 10;
    } else {
      for (const tok of tokens) {
        if (haystack.includes(tok)) {
          score += tok.length >= 3 ? 10 : 4;
        }
      }
      if (score > 0 && wantPdf && task.kind === "pdf") score += 6;
    }
    if (score > bestScore) {
      bestScore = score;
      best = task;
    }
  }

  return best;
}

async function createApp() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/auth/status", (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    res.json({
      ...getAccessLockStatus(token),
      appVersion: APP_VERSION,
    });
  });

  app.post("/api/auth/setup", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const passcode = typeof req.body?.passcode === "string" ? req.body.passcode : "";
    const result = setupInitialPasscode(passcode);
    res.status(result.status).json(result);
  });

  app.post("/api/auth/unlock", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const passcode = typeof req.body?.passcode === "string" ? req.body.passcode : "";
    const clientKey = req.socket.remoteAddress || req.ip || "local";
    const result = unlockWithPasscode(passcode, clientKey, isDesktopModeEnabled());
    if (result.retryAfterSeconds) {
      res.setHeader("Retry-After", String(result.retryAfterSeconds));
    }
    res.status(result.status).json(result);
  });

  app.post("/api/auth/lock", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const token = extractBearerToken(req.headers.authorization);
    revokeSessionToken(token);
    res.json({ ok: true, message: "Maverick locked." });
  });

  app.post("/api/auth/change", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const token = extractBearerToken(req.headers.authorization);
    if (!verifySessionToken(token)) {
      res.status(401).json({ ok: false, authRequired: true, message: "Unlock Maverick first." });
      return;
    }
    const currentPasscode =
      typeof req.body?.currentPasscode === "string" ? req.body.currentPasscode : "";
    const nextPasscode =
      typeof req.body?.nextPasscode === "string" ? req.body.nextPasscode : "";
    const result = changeClaimedPasscode(currentPasscode, nextPasscode, token);
    res.status(result.status).json(result);
  });

  // Public health endpoint for desktop startup check; omits app details while locked.
  app.get("/api/desktop/status", (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    const unlocked = verifySessionToken(token);
    res.json({
      desktopMode: isDesktopModeEnabled(),
      platform: process.platform,
      appVersion: APP_VERSION,
      locked: !unlocked,
      apps: unlocked ? getDesktopApps() : [],
    });
  });

  // Require a valid in-memory Bearer session token for all remaining /api routes.
  app.use("/api", (req, res, next) => {
    if (req.path.startsWith("/auth/") || req.path === "/desktop/status") {
      next();
      return;
    }
    const token = extractBearerToken(req.headers.authorization);
    if (!verifySessionToken(token)) {
      res.status(401).json({
        ok: false,
        authRequired: true,
        error: "Access locked. Enter your passcode to continue.",
      });
      return;
    }
    next();
  });

  app.get("/api/voices", (_req, res) => {
    res.json({ voices: CURATED_VOICES });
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

  app.get("/api/google/tasks", (_req, res) => {
    res.json({ tasks: loadGoogleTasks() });
  });

  app.get("/api/workspace", (_req, res) => {
    const config = getWorkspaceConfig();
    const listing = listWorkspaceContents("");
    res.json({
      config,
      entries: listing.entries,
      pendingDeletes: getPendingDeletes(),
    });
  });

  app.post("/api/workspace/folder", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const folderPath = typeof req.body?.folderPath === "string" ? req.body.folderPath : "";
    const result = setWorkspaceFolder(folderPath);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get("/api/workspace/files", (req, res) => {
    const sub = typeof req.query.path === "string" ? req.query.path : "";
    const listing = listWorkspaceContents(sub);
    res.status(listing.ok ? 200 : 400).json(listing);
  });

  app.post("/api/workspace/mkdir", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const folderName = typeof req.body?.folderName === "string" ? req.body.folderName : "";
    const result = createWorkspaceFolder(folderName);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/move", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const fromPath = typeof req.body?.fromPath === "string" ? req.body.fromPath : "";
    const toPath = typeof req.body?.toPath === "string" ? req.body.toPath : "";
    const result = moveWorkspaceItem(fromPath, toPath);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/write", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const relativePath = typeof req.body?.relativePath === "string" ? req.body.relativePath : "";
    const content = typeof req.body?.content === "string" ? req.body.content : "";
    const result = writeWorkspaceTextFile(relativePath, content);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/delete/request", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const relativePath = typeof req.body?.relativePath === "string" ? req.body.relativePath : "";
    const result = requestWorkspaceDelete(relativePath);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/delete/confirm", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const result = await confirmWorkspaceDelete(token);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/delete/cancel", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const token = typeof req.body?.token === "string" ? req.body.token : undefined;
    res.json(cancelWorkspaceDelete(token));
  });

  app.post("/api/workspace/open", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const config = getWorkspaceConfig();
    const sub = typeof req.body?.subfolder === "string" ? req.body.subfolder.trim() : "";
    const target = sub ? path.resolve(config.rootPath, sub) : config.rootPath;
    if (target !== config.rootPath && !target.startsWith(config.rootPath + path.sep)) {
      res.status(400).json({ ok: false, message: "Access denied outside Maverick workspace." });
      return;
    }
    const opened = await openFolderInExplorer(target);
    res.json(opened);
  });

  app.post("/api/google/tasks/open", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, executed: false, message: "Forbidden origin." });
      return;
    }
    const id = typeof req.body?.id === "string" ? req.body.id : undefined;
    const rawQuery = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    const kindReq =
      req.body?.kind === "pdf" || req.body?.kind === "open" || req.body?.kind === "video"
        ? req.body.kind
        : "search";
    const asPdf = Boolean(req.body?.asPdf) || kindReq === "pdf";
    const viewer = req.body?.viewer === "default" ? "default" : "chrome";

    const task = id ? findGoogleTask({ id }) : null;

    if (task && (task.kind === "pdf" || asPdf)) {
      const pdfRes = await executePdfOpen(task.query || task.label, {
        directUrl: isPdfUrl(task.url) && !task.url.includes("google.com/search") ? task.url : undefined,
        existingLocalPath: task.localPath,
        viewer,
        label: task.label,
      });
      res.json({
        ok: pdfRes.ok,
        executed: pdfRes.executed,
        url: pdfRes.url,
        localPath: pdfRes.localPath,
        task: pdfRes.tasks[0],
        tasks: pdfRes.tasks,
        message: pdfRes.message,
      });
      return;
    }

    if (!task && rawQuery && (asPdf || isPdfQuery(rawQuery))) {
      const pdfRes = await executePdfOpen(rawQuery, { viewer });
      res.json({
        ok: pdfRes.ok,
        executed: pdfRes.executed,
        url: pdfRes.url,
        localPath: pdfRes.localPath,
        task: pdfRes.tasks[0],
        tasks: pdfRes.tasks,
        message: pdfRes.message,
      });
      return;
    }

    let url = "";
    let effectiveKind: GoogleTaskKind = kindReq;
    let effectiveQuery = rawQuery;
    let label: string | undefined;

    if (task) {
      url = task.url;
      effectiveKind = task.kind;
      effectiveQuery = task.query || task.label;
      label = task.label;
    } else if (typeof req.body?.url === "string" && req.body.url.trim()) {
      url = req.body.url.trim();
      effectiveKind = isPdfUrl(url) ? "pdf" : "open";
      effectiveQuery = rawQuery || url;
    } else if (rawQuery) {
      url = buildGoogleSearchUrl(rawQuery);
      effectiveKind = "search";
    } else {
      res.status(400).json({ ok: false, executed: false, message: "Task id or query required." });
      return;
    }

    const opened = await openSafeUrl(url);
    const updatedTasks = recordGoogleTask({
      kind: effectiveKind,
      query: effectiveQuery,
      url,
      ok: opened.ok,
      label,
    });
    res.json({
      ok: opened.ok,
      executed: opened.executed,
      url,
      task: updatedTasks[0],
      tasks: updatedTasks,
      message: opened.message,
    });
  });

  app.delete("/api/google/tasks", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const tasks = clearGoogleTasks();
    res.json({ ok: true, tasks });
  });

  app.get("/api/system/status", (_req, res) => {
    res.json(getHostSystemStatus());
  });

  app.get("/api/weather", async (req, res) => {
    const city = typeof req.query.city === "string" ? req.query.city : "Durban";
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

  app.get("/api/engineering/plan/active", (_req, res) => {
    const active = getActiveDesignPlan();
    res.json({ ok: Boolean(active), plan: active });
  });

  app.post("/api/engineering/plan/create", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const plan = await createDesignPlan(ai, {
        projectName: String(req.body?.projectName || "DC to DC Converter 5V 1A"),
        title: typeof req.body?.title === "string" ? req.body.title : undefined,
        description: typeof req.body?.description === "string" ? req.body.description : undefined,
        inputVoltageMinV: req.body?.inputVoltageMinV != null ? Number(req.body.inputVoltageMinV) : undefined,
        inputVoltageMaxV: req.body?.inputVoltageMaxV != null ? Number(req.body.inputVoltageMaxV) : undefined,
        outputVoltageV: req.body?.outputVoltageV != null ? Number(req.body.outputVoltageV) : undefined,
        outputCurrentA: req.body?.outputCurrentA != null ? Number(req.body.outputCurrentA) : undefined,
        packagePreference:
          req.body?.packagePreference === "THT" || req.body?.packagePreference === "Mixed"
            ? req.body.packagePreference
            : "SMD",
        icChoice: typeof req.body?.icChoice === "string" ? req.body.icChoice : undefined,
        includeProtection:
          typeof req.body?.includeProtection === "boolean" ? req.body.includeProtection : undefined,
        includeLed: typeof req.body?.includeLed === "boolean" ? req.body.includeLed : undefined,
      });

      let openMsg = `Generated 2-page design plan PDF: ${path.basename(plan.pdfPath)}.`;
      if (req.body?.openPdf !== false && isDesktopModeEnabled()) {
        const opened = await openLocalPdf(plan.pdfPath);
        if (opened.message) openMsg = opened.message;
      }

      res.json({ ok: true, message: openMsg, plan });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not create engineering design plan.",
      });
    }
  });

  app.post("/api/engineering/plan/update", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const updated = await updateDesignPlan(ai, {
        title: typeof req.body?.title === "string" ? req.body.title : undefined,
        inputVoltageMinV: req.body?.inputVoltageMinV != null ? Number(req.body.inputVoltageMinV) : undefined,
        inputVoltageMaxV: req.body?.inputVoltageMaxV != null ? Number(req.body.inputVoltageMaxV) : undefined,
        outputVoltageV: req.body?.outputVoltageV != null ? Number(req.body.outputVoltageV) : undefined,
        outputCurrentA: req.body?.outputCurrentA != null ? Number(req.body.outputCurrentA) : undefined,
        packagePreference:
          req.body?.packagePreference === "SMD" ||
          req.body?.packagePreference === "THT" ||
          req.body?.packagePreference === "Mixed"
            ? req.body.packagePreference
            : undefined,
        icChoice: typeof req.body?.icChoice === "string" ? req.body.icChoice : undefined,
        includeProtection:
          typeof req.body?.includeProtection === "boolean" ? req.body.includeProtection : undefined,
        includeLed: typeof req.body?.includeLed === "boolean" ? req.body.includeLed : undefined,
        changeNotes: typeof req.body?.changeNotes === "string" ? req.body.changeNotes : undefined,
        approve: Boolean(req.body?.approve),
      });
      if (!updated.ok || !updated.plan) {
        res.status(400).json({ ok: false, error: updated.message });
        return;
      }
      if (req.body?.openPdf !== false && isDesktopModeEnabled()) {
        await openLocalPdf(updated.plan.pdfPath);
      }
      res.json({ ok: true, message: updated.message, plan: updated.plan });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not update design plan.",
      });
    }
  });

  app.post("/api/engineering/kicad/from-plan", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const plan = getActiveDesignPlan();
      if (!plan) {
        res.status(400).json({ ok: false, error: "No active design plan found. Create a design plan first." });
        return;
      }
      const stageRaw = String(req.body?.stage || "full").toLowerCase();
      const stage =
        stageRaw === "frame" || stageRaw === "components" || stageRaw === "nets"
          ? stageRaw
          : "full";
      const built = buildKicadFromDesignPlan(plan, stage);
      if (stage === "full" || stage === "nets") {
        plan.status = "built_in_kicad";
        saveActiveDesignPlan(plan);
      }

      let openResult = { ok: true, executed: false, message: built.summary };
      if (req.body?.openInKicad !== false && isDesktopModeEnabled()) {
        openResult = await openOrReloadKicadProject(built.project.schPath, built.project.proPath, {
          forceReopen: Boolean(req.body?.forceReopen),
          openIfClosed: stage === "full" || Boolean(req.body?.openInKicad),
        });
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary} ${openResult.message}`.trim(),
        project: built.project,
        artifact: built.artifact,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not build KiCad schematic from plan.",
      });
    }
  });

  app.get("/api/engineering/kicad/live-data", (_req, res) => {
    const project = getActiveKicadProject();
    const plan = getActiveDesignPlan();
    const pcb = getActivePcbBoard();
    res.json({
      ok: Boolean(project || plan || pcb),
      plan,
      project,
      pcb,
      svg: project ? buildKicadProjectSvg(project) : null,
      pcbSvg: pcb ? buildKicadPcbSvg(pcb) : null,
      updatedAt: Math.max(project?.updatedAt || 0, plan?.updatedAt || 0, pcb?.updatedAt || 0),
    });
  });

  app.get("/api/engineering/kicad/active", (_req, res) => {
    const active = getActiveKicadProject();
    res.json({ ok: Boolean(active), active });
  });

  app.get("/api/engineering/kicad/pcb/plan", (_req, res) => {
    const project = getActiveKicadProject();
    if (!project) {
      res.status(400).json({
        ok: false,
        error: "No active KiCad schematic found yet. Build the schematic first before planning the PCB.",
      });
      return;
    }
    const plan = getActiveDesignPlan();
    res.json({
      ok: true,
      projectName: project.projectName,
      ...getPcbPlanningQuestions(project, plan),
    });
  });

  app.get("/api/engineering/kicad/pcb/active", (_req, res) => {
    const board = getActivePcbBoard();
    res.json({
      ok: Boolean(board),
      board,
      svg: board ? buildKicadPcbSvg(board) : null,
    });
  });

  app.post("/api/engineering/kicad/pcb/build", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({
          ok: false,
          error: "No active KiCad schematic found yet. Build the schematic before creating the PCB.",
        });
        return;
      }
      const plan = getActiveDesignPlan();
      const rawStage = typeof req.body?.stage === "string" ? req.body.stage.toLowerCase().trim() : undefined;
      const stage: PcbBuildStage | undefined =
        rawStage === "placement" || rawStage === "outline" || rawStage === "routed"
          ? rawStage
          : undefined;
      const rawOptions: Partial<PcbBoardOptions> = {
        ...(stage ? { stage } : {}),
        ...(typeof req.body?.sizeMode === "string"
          ? { sizeMode: req.body.sizeMode as PcbSizeMode }
          : {}),
        ...(typeof req.body?.widthMm === "number" ? { widthMm: req.body.widthMm } : {}),
        ...(typeof req.body?.heightMm === "number" ? { heightMm: req.body.heightMm } : {}),
        ...(typeof req.body?.mountingHoles === "string"
          ? { mountingHoles: req.body.mountingHoles as PcbMountingHoleType }
          : {}),
        ...(typeof req.body?.connectorPlacement === "string"
          ? { connectorPlacement: req.body.connectorPlacement as PcbConnectorPlacement }
          : {}),
        ...(typeof req.body?.groundPlane === "boolean"
          ? { groundPlane: req.body.groundPlane }
          : {}),
        ...(typeof req.body?.topCopperPlane === "boolean"
          ? { topCopperPlane: req.body.topCopperPlane }
          : {}),
        ...(typeof req.body?.topPlaneNet === "string" && req.body.topPlaneNet.trim()
          ? { topPlaneNet: req.body.topPlaneNet.trim() }
          : {}),
        ...(typeof req.body?.topGroundPlane === "boolean"
          ? { topGroundPlane: req.body.topGroundPlane }
          : {}),
        ...(req.body?.layers === 2 || req.body?.layers === 4
          ? { layers: req.body.layers as 2 | 4 }
          : {}),
        ...(typeof req.body?.powerTraceWidthMm === "number"
          ? { powerTraceWidthMm: req.body.powerTraceWidthMm }
          : {}),
        ...(typeof req.body?.cornerRadiusMm === "number"
          ? { cornerRadiusMm: req.body.cornerRadiusMm }
          : {}),
        ...(typeof req.body?.silkscreenTitle === "string"
          ? { silkscreenTitle: req.body.silkscreenTitle }
          : {}),
      };
      const built = buildKicadPcbFromSchematic(project, plan, rawOptions);
      let kicadDrc = null;
      let openResult = {
        ok: true,
        executed: false,
        message: built.summary,
      };
      const openInApp = req.body?.openInApp !== false;
      if (isDesktopModeEnabled()) {
        if (built.board.stage === "routed") {
          await fillKicadZonesNative(built.board.pcbPath);
          kicadDrc = await runKicadCliDrc(built.board.pcbPath);
        }
        if (openInApp) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${openResult.message}`.trim(),
        board: built.board,
        kicadDrc,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not generate KiCad PCB board.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/outline", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = drawKicadPcbOutline(project, plan, req.body || {});
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled() && req.body?.openInApp !== false) {
        openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary} ${openResult.message}`.trim(),
        board: built.board,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not draw KiCad PCB outline.",
      });
    }
  });

  app.get("/api/engineering/kicad/pcb/planes/analyze", async (_req, res) => {
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const analysis = analyzeKicadPcbPlanes(project, plan);
      res.json({ ok: true, analysis });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not analyze PCB copper planes.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/polygons", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = addKicadPcbPolygons(project, plan, req.body || {});
      let zoneFillMsg = "";
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        const zf = await fillKicadZonesNative(built.board.pcbPath);
        if (zf.filled) zoneFillMsg = ` ${zf.message}`;
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary}${zoneFillMsg} ${openResult.message}`.trim(),
        board: built.board,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not add KiCad PCB copper polygons.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/route", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = routeKicadPcbTracks(project, plan, req.body || {});
      let kicadDrc = null;
      let zoneFillMsg = "";
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        const zf = await fillKicadZonesNative(built.board.pcbPath);
        if (zf.filled) zoneFillMsg = ` ${zf.message}`;
        kicadDrc = await runKicadCliDrc(built.board.pcbPath);
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary}${zoneFillMsg}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${openResult.message}`.trim(),
        board: built.board,
        kicadDrc,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not route KiCad PCB tracks.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/finalize", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = finalizeAndRouteKicadPcb(project, plan, req.body || {});
      let kicadDrc = null;
      let zoneFillMsg = "";
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        if (built.board.stage === "polygons" || built.board.stage === "routed") {
          const zf = await fillKicadZonesNative(built.board.pcbPath);
          if (zf.filled) zoneFillMsg = ` ${zf.message}`;
        }
        if (built.board.stage === "routed") {
          kicadDrc = await runKicadCliDrc(built.board.pcbPath);
        }
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary}${zoneFillMsg}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${openResult.message}`.trim(),
        board: built.board,
        kicadDrc,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not finalize and route KiCad PCB board.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/modify", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = modifyKicadPcb(project, plan, (req.body || {}) as PcbModifyRequest);
      let kicadDrc = null;
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        if (built.board.stage === "polygons" || built.board.stage === "routed") {
          await fillKicadZonesNative(built.board.pcbPath);
        }
        if (built.board.stage === "routed") {
          kicadDrc = await runKicadCliDrc(built.board.pcbPath);
        }
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok && built.changesDetected.anyChanged,
        executed: openResult.executed,
        changesDetected: built.changesDetected,
        message: `${built.summary}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${openResult.message}`.trim(),
        board: built.board,
        kicadDrc,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not modify KiCad PCB board.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/drc", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    const board = getActivePcbBoard();
    const project = getActiveKicadProject();
    if (!board || !project) {
      res.status(400).json({ ok: false, error: "No active KiCad PCB board found." });
      return;
    }
    const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
    if (!saveGate.ok) {
      res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
      return;
    }
    let currentBoard = board;
    let kicadDrc = await runKicadCliDrc(currentBoard.pcbPath);
    let fixSummary = "";
    if (
      req.body?.autoFix === true &&
      currentBoard.stage === "routed" &&
      (!currentBoard.drc.passed || (kicadDrc.available && !kicadDrc.ok))
    ) {
      const plan = getActiveDesignPlan();
      const fixed = autoFixKicadPcbDrcErrors(project, plan, kicadDrc.violations);
      currentBoard = fixed.board;
      fixSummary = fixed.summary;
      if (isDesktopModeEnabled()) {
        await fillKicadZonesNative(currentBoard.pcbPath);
        kicadDrc = await runKicadCliDrc(currentBoard.pcbPath);
        await openOrReloadKicadPcb(currentBoard.pcbPath, currentBoard.proPath);
      }
    }
    res.json({
      ok: currentBoard.drc.passed && (!kicadDrc.available || kicadDrc.ok),
      internalDrc: currentBoard.drc,
      kicadDrc,
      fixSummary,
    });
  });

  app.post("/api/engineering/kicad/pcb/silkscreen", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      const activeBoard = getActivePcbBoard();
      if (!project || !activeBoard) {
        res.status(400).json({ ok: false, error: "No active KiCad PCB board found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(activeBoard.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = modifyKicadPcb(project, plan, {
        bottomSilkscreenText:
          typeof req.body?.bottomSilkscreenText === "string"
            ? req.body.bottomSilkscreenText
            : activeBoard.options.bottomSilkscreenText ?? "",
        ...(typeof req.body?.silkscreenTitle === "string"
          ? { silkscreenTitle: req.body.silkscreenTitle }
          : {}),
        showValuesOnSilkscreen: req.body?.showValuesOnSilkscreen !== false,
      });
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        if (built.board.stage === "polygons" || built.board.stage === "routed") {
          await fillKicadZonesNative(built.board.pcbPath);
        }
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        changesDetected: built.changesDetected,
        message: `${built.summary} ${openResult.message}`.trim(),
        board: built.board,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not update PCB silkscreen.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/3d", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const board = getActivePcbBoard();
      if (!board) {
        res.status(400).json({ ok: false, error: "No active KiCad PCB board found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const exported = await exportKicad3dModels(board.pcbPath, {
        openViewer: req.body?.openViewer !== false,
      });
      if (req.body?.openOutputFolder === true && isDesktopModeEnabled()) {
        await openFolderInExplorer(exported.outputDir);
      }
      res.json(exported);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not export KiCad 3D model.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/manufacturing", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      const board = getActivePcbBoard();
      if (!project || !board) {
        res.status(400).json({ ok: false, error: "No active KiCad PCB board found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const pkg = await packagePcbManufacturing(project, board, plan);
      if (req.body?.openBomInExcel === true && isDesktopModeEnabled()) {
        await openLocalExcelFile(pkg.bomXlsxPath);
      }
      if (req.body?.openManufacturingFolder !== false && isDesktopModeEnabled()) {
        await openFolderInExplorer(pkg.manufacturingDir);
      }
      res.json(pkg);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not export PCBWay manufacturing package.",
      });
    }
  });

  app.post("/api/engineering/kicad/project", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const projectName = String(req.body?.projectName || req.body?.name || "New KiCad Project");
      const openInApp = req.body?.openInApp !== false;
      const { project, artifact } = createKicadProject({
        projectName,
        title: typeof req.body?.title === "string" ? req.body.title : undefined,
        paper: typeof req.body?.paper === "string" ? req.body.paper : "A4",
        rev: typeof req.body?.rev === "string" ? req.body.rev : undefined,
        company: typeof req.body?.company === "string" ? req.body.company : undefined,
        comment1: typeof req.body?.comment1 === "string" ? req.body.comment1 : undefined,
        comment2: typeof req.body?.comment2 === "string" ? req.body.comment2 : undefined,
        comment3: typeof req.body?.comment3 === "string" ? req.body.comment3 : undefined,
        comment4: typeof req.body?.comment4 === "string" ? req.body.comment4 : undefined,
      });

      let openResult = {
        ok: true,
        executed: false,
        message: `Created KiCad project "${project.projectName}" (${project.paper}).`,
      };
      if (openInApp && isDesktopModeEnabled()) {
        openResult = await openOrReloadKicadProject(project.schPath, project.proPath, {
          forceReopen: Boolean(req.body?.forceReopen),
        });
      }

      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: openResult.message,
        project,
        artifact,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not create KiCad project.",
      });
    }
  });

  app.post("/api/engineering/kicad/update", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const openInApp = req.body?.openInApp !== false;
      const updated = updateKicadProject({
        title: typeof req.body?.title === "string" ? req.body.title : undefined,
        paper: typeof req.body?.paper === "string" ? req.body.paper : undefined,
        rev: typeof req.body?.rev === "string" ? req.body.rev : undefined,
        company: typeof req.body?.company === "string" ? req.body.company : undefined,
        comment1: typeof req.body?.comment1 === "string" ? req.body.comment1 : undefined,
        comment2: typeof req.body?.comment2 === "string" ? req.body.comment2 : undefined,
        comment3: typeof req.body?.comment3 === "string" ? req.body.comment3 : undefined,
        comment4: typeof req.body?.comment4 === "string" ? req.body.comment4 : undefined,
        addComponents: Array.isArray(req.body?.addComponents)
          ? (req.body.addComponents as KicadComponentInput[])
          : undefined,
        addNets: Array.isArray(req.body?.addNets)
          ? (req.body.addNets as KicadNetConnectionInput[])
          : undefined,
        removeRefs: Array.isArray(req.body?.removeRefs)
          ? req.body.removeRefs.map((r: unknown) => String(r))
          : undefined,
        clearComponents: Boolean(req.body?.clearComponents),
      });

      if (!updated.ok || !updated.project || !updated.artifact) {
        res.status(400).json({ ok: false, error: updated.message });
        return;
      }

      let openResult = {
        ok: true,
        executed: false,
        message: updated.message,
      };
      if (openInApp && isDesktopModeEnabled()) {
        openResult = await openOrReloadKicadProject(
          updated.project.schPath,
          updated.project.proPath,
          { forceReopen: Boolean(req.body?.forceReopen) }
        );
      }

      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${updated.message} ${openResult.message}`.trim(),
        project: updated.project,
        artifact: updated.artifact,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not update KiCad project.",
      });
    }
  });

  app.get("/api/engineering/freecad/active", (_req, res) => {
    const active = getActiveFreecadMacro();
    res.json({ ok: Boolean(active), active });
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
      const modifyExisting = Boolean(req.body?.modifyExisting);
      const openInApp = Boolean(req.body?.openInApp);

      const artifact = await generateFreecadMacro(ai, {
        template,
        name,
        description,
        dimensions,
        modifyExisting,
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

  app.post("/api/engineering/freecad/modify", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const changeDescription =
        typeof req.body?.changeDescription === "string" ? req.body.changeDescription : "";
      if (!changeDescription.trim()) {
        res.status(400).json({ error: "Please provide changeDescription." });
        return;
      }
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const dimensions =
        req.body?.dimensions && typeof req.body.dimensions === "object"
          ? (req.body.dimensions as Record<string, number>)
          : undefined;
      const openInApp = Boolean(req.body?.openInApp);

      const artifact = await modifyFreecadMacro(ai, {
        changeDescription,
        name,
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
        error: err instanceof Error ? err.message : "Could not modify FreeCAD macro.",
      });
    }
  });

  app.post("/api/engineering/bom-excel", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const title =
        typeof req.body?.title === "string" && req.body.title.trim()
          ? req.body.title.trim()
          : "LM2596 DC-DC Buck Converter (12V to 5V 3A)";
      const filename =
        typeof req.body?.filename === "string" && req.body.filename.trim()
          ? req.body.filename.trim()
          : "dc_converter_bom";
      const boardQuantity = Number(req.body?.boardQuantity) || 1;
      const shippingUsd =
        req.body?.shippingUsd !== undefined ? Number(req.body.shippingUsd) : 12;
      const exchangeRateZar =
        req.body?.exchangeRateZar !== undefined ? Number(req.body.exchangeRateZar) : undefined;
      const items = Array.isArray(req.body?.items)
        ? (req.body.items as BomLineItem[])
        : SAMPLE_DC_CONVERTER_BOM;
      const openInApp = Boolean(req.body?.openInApp);

      const bom = await generateFormattedBomWorkbook({
        title,
        filename,
        boardQuantity,
        shippingUsd,
        exchangeRateZar,
        items,
      });

      let openResult = null;
      if (openInApp && isDesktopModeEnabled()) {
        openResult = await openLocalExcelFile(bom.savedPath);
      }

      if (req.query.download === "true") {
        res.setHeader(
          "Content-Type",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        res.setHeader("Content-Disposition", `attachment; filename="${bom.filename}"`);
        res.send(bom.buffer);
        return;
      }

      res.json({
        ok: true,
        filename: bom.filename,
        savedPath: bom.savedPath,
        itemCount: bom.itemCount,
        boardQuantity: bom.boardQuantity,
        shippingUsd: bom.shippingUsd,
        exchangeRateZar: bom.exchangeRateZar,
        rateSource: bom.rateSource,
        subtotalUsd: bom.subtotalUsd,
        subtotalZar: bom.subtotalZar,
        grandTotalUsd: bom.grandTotalUsd,
        grandTotalZar: bom.grandTotalZar,
        costPerBoardZar: bom.costPerBoardZar,
        opened: openResult,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not generate Excel BOM workbook.",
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
    if (isDesktopModeEnabled()) {
      // Desktop app reads files directly from disk; kill any legacy Workbox SW so updates never stay cached!
      const swKiller = `self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",(e)=>{e.waitUntil((async()=>{try{const keys=await caches.keys();await Promise.all(keys.map((k)=>caches.delete(k)));}catch{}try{await self.registration.unregister();}catch{}try{const clients=await self.clients.matchAll({type:"window"});for(const c of clients){c.navigate(c.url);}}catch{}})());});`;
      app.get(["/sw.js", "/registerSW.js"], (_req, res) => {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        res.send(
          _req.path === "/sw.js"
            ? swKiller
            : `if("serviceWorker"in navigator){navigator.serviceWorker.getRegistrations().then(rs=>rs.forEach(r=>r.unregister()));}if("caches"in window){caches.keys().then(ks=>ks.forEach(k=>caches.delete(k)));}`
        );
      });
    }
    app.use(
      express.static(distDir, {
        setHeaders: (res) => {
          if (isDesktopModeEnabled()) {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
            res.setHeader("Pragma", "no-cache");
          }
        },
      })
    );
    app.get("*", (_req, res) => {
      if (isDesktopModeEnabled()) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        res.setHeader("Pragma", "no-cache");
      }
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
    let isWsAuthenticated = false;
    let sessionGeneration = 0;
    let currentVoice = "Fenrir";
    let pendingMessages: ClientMessage[] = [];
    let dashboardSnapshot: Record<string, unknown> | null = null;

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
          : "Fenrir";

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
        const dashboardLine = dashboardSnapshot
          ? ` Current dashboard snapshot: ${JSON.stringify(dashboardSnapshot).slice(0, 800)}.`
          : "";
        const liveSystemInstruction = `${SYSTEM_INSTRUCTION} Running version: v${APP_VERSION}. Default browser: ${detectedBrowser.name}.${statusSummary}${runningSummary}${dashboardLine}`;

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
                  sendJson(clientWs, {
                    type: "thinking",
                    active: true,
                    task: calls[0]?.name || "working",
                  });
                  try {
                    const functionResponses = await Promise.all(
                      calls.map(async (call) => {
                        const args = (call.args ?? {}) as Record<string, unknown>;

                        if (call.name === "get_weather") {
                        const city = String(args.city ?? "Durban").trim();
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
                        if (isPdfQuery(query)) {
                          const pdfRes = await executePdfOpen(query);
                          sendJson(clientWs, { type: "googleTasksUpdate", tasks: pdfRes.tasks });
                          emitAction("find_pdf", pdfRes.tasks[0]?.label || query, pdfRes.ok, pdfRes.executed, pdfRes.message);
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: pdfRes.ok,
                              executed: pdfRes.executed,
                              kind: "pdf",
                              url: pdfRes.url,
                              localPath: pdfRes.localPath,
                              sourceHost: pdfRes.sourceHost,
                              savedTaskLabel: pdfRes.tasks[0]?.label,
                              result: pdfRes.message,
                            },
                          };
                        }
                        const url = buildGoogleSearchUrl(query);
                        const res = await openSafeUrl(url);
                        const tasks = recordGoogleTask({
                          kind: "search",
                          query,
                          url,
                          ok: res.ok,
                        });
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        emitAction("search_google", query, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: res.ok,
                            executed: res.executed,
                            kind: "search",
                            url,
                            savedTaskLabel: tasks[0]?.label,
                            result: res.message,
                          },
                        };
                      }

                      if (call.name === "find_pdf") {
                        const query = String(args.query ?? "").trim();
                        const directUrl = args.url ? String(args.url).trim() : undefined;
                        const viewer = args.viewer === "default" ? "default" : "chrome";
                        if (!query && !directUrl) {
                          return { id: call.id, name: call.name, response: { ok: false, error: "Please specify which PDF or datasheet to find." } };
                        }
                        const pdfRes = await executePdfOpen(query || directUrl || "datasheet", {
                          directUrl,
                          viewer,
                        });
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks: pdfRes.tasks });
                        emitAction("find_pdf", pdfRes.tasks[0]?.label || query, pdfRes.ok, pdfRes.executed, pdfRes.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: pdfRes.ok,
                            executed: pdfRes.executed,
                            url: pdfRes.url,
                            localPath: pdfRes.localPath,
                            sourceHost: pdfRes.sourceHost,
                            method: pdfRes.method,
                            savedTaskLabel: pdfRes.tasks[0]?.label,
                            result: pdfRes.message,
                          },
                        };
                      }

                      if (call.name === "play_youtube_video") {
                        const query = String(args.query ?? "").trim();
                        if (!query) {
                          return { id: call.id, name: call.name, response: { ok: false, error: "Please tell me what YouTube video to play." } };
                        }
                        const yt = await resolveYouTubeVideo(query);
                        const opened = await openSafeUrl(yt.url);
                        const tasks = recordGoogleTask({
                          kind: "video",
                          query,
                          url: yt.url,
                          label: (yt.title || query).slice(0, 64),
                          sourceHost: "youtube.com",
                          ok: opened.ok,
                        });
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        emitAction("play_youtube_video", yt.title || query, opened.ok, opened.executed, opened.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: opened.ok,
                            executed: opened.executed,
                            isDirectVideo: yt.isDirectVideo,
                            videoId: yt.videoId,
                            title: yt.title,
                            url: yt.url,
                            result: yt.isDirectVideo
                              ? `Playing "${yt.title}" directly on YouTube in Google Chrome.`
                              : `Opened YouTube search for "${query}" in Google Chrome.`,
                          },
                        };
                      }

                      if (call.name === "list_google_tasks") {
                        const tasks = loadGoogleTasks();
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        sendJson(clientWs, {
                          type: "command",
                          name: "set_hud_mode",
                          args: { mode: "tasks" },
                        });
                        const summary =
                          tasks.length > 0
                            ? tasks
                                .slice(0, 8)
                                .map((t, i) => `${i + 1}. [${t.kind.toUpperCase()}] ${t.label}`)
                                .join("; ")
                            : "No previous Google Chrome tasks saved yet.";
                        emitAction(
                          "list_google_tasks",
                          `${tasks.length} tasks`,
                          true,
                          true,
                          tasks.length > 0
                            ? `Showing ${tasks.length} previous Google tasks.`
                            : "No previous Google tasks yet."
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            count: tasks.length,
                            tasks: tasks.slice(0, 10).map((t, i) => ({
                              index: i + 1,
                              kind: t.kind,
                              label: t.label,
                              query: t.query,
                              url: t.url,
                              localPath: t.localPath,
                            })),
                            result: summary,
                          },
                        };
                      }

                      if (call.name === "open_google_task") {
                        const rawIndex = args.index !== undefined ? Number(args.index) : undefined;
                        const query = args.query ? String(args.query).trim() : "";
                        const asPdf = Boolean(args.asPdf) || isPdfQuery(query);
                        const matched = findGoogleTask({
                          index: rawIndex,
                          query,
                          asPdf,
                        });

                        if ((matched && (matched.kind === "pdf" || asPdf)) || (!matched && query && asPdf)) {
                          const targetQuery = matched ? matched.query || matched.label : query;
                          const pdfRes = await executePdfOpen(targetQuery, {
                            directUrl:
                              matched && isPdfUrl(matched.url) && !matched.url.includes("google.com/search")
                                ? matched.url
                                : undefined,
                            existingLocalPath: matched?.localPath,
                            label: matched?.label,
                          });
                          sendJson(clientWs, { type: "googleTasksUpdate", tasks: pdfRes.tasks });
                          emitAction(
                            "open_google_task",
                            pdfRes.tasks[0]?.label || targetQuery,
                            pdfRes.ok,
                            pdfRes.executed,
                            pdfRes.message
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: pdfRes.ok,
                              executed: pdfRes.executed,
                              matchedPreviousTask: Boolean(matched),
                              kind: "pdf",
                              label: pdfRes.tasks[0]?.label,
                              url: pdfRes.url,
                              localPath: pdfRes.localPath,
                              result: pdfRes.message,
                            },
                          };
                        }

                        let url = "";
                        let kind: GoogleTaskKind = "search";
                        let effectiveQuery = query;
                        let label: string | undefined;

                        if (matched) {
                          url = matched.url;
                          kind = matched.kind;
                          effectiveQuery = matched.query || matched.label;
                          label = matched.label;
                        } else if (query) {
                          url = buildGoogleSearchUrl(query);
                          effectiveQuery = query;
                          kind = "search";
                        } else {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No matching previous Google task was found.",
                            },
                          };
                        }

                        const opened = await openSafeUrl(url);
                        const tasks = recordGoogleTask({
                          kind,
                          query: effectiveQuery,
                          url,
                          ok: opened.ok,
                          label,
                        });
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        emitAction(
                          "open_google_task",
                          tasks[0]?.label || effectiveQuery,
                          opened.ok,
                          opened.executed,
                          opened.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: opened.ok,
                            executed: opened.executed,
                            matchedPreviousTask: Boolean(matched),
                            kind,
                            label: tasks[0]?.label,
                            url,
                            result: opened.ok
                              ? `Opened "${tasks[0]?.label}" in Google Chrome.`
                              : opened.message,
                          },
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
                          if (query) {
                            if (isPdfQuery(query)) {
                              const pdfRes = await executePdfOpen(query);
                              sendJson(clientWs, { type: "googleTasksUpdate", tasks: pdfRes.tasks });
                              emitAction("find_pdf", pdfRes.tasks[0]?.label || query, pdfRes.ok, pdfRes.executed, pdfRes.message);
                              return {
                                id: call.id,
                                name: call.name,
                                response: {
                                  ok: pdfRes.ok,
                                  executed: pdfRes.executed,
                                  url: pdfRes.url,
                                  localPath: pdfRes.localPath,
                                  result: pdfRes.message,
                                },
                              };
                            }
                            const url = buildGoogleSearchUrl(query);
                            const opened = await openSafeUrl(url);
                            const tasks = recordGoogleTask({
                              kind: "search",
                              query,
                              url,
                              ok: opened.ok,
                            });
                            sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                            emitAction("search_google", query, opened.ok, opened.executed, opened.message);
                            return {
                              id: call.id,
                              name: call.name,
                              response: {
                                ok: opened.ok,
                                executed: opened.executed,
                                url,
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

                      if (call.name === "create_design_plan") {
                        const projectName = String(
                          args.projectName ?? args.title ?? "DC to DC Converter 5V 1A"
                        ).trim();
                        const plan = await createDesignPlan(ai, {
                          projectName,
                          title: args.title ? String(args.title) : undefined,
                          description: args.description ? String(args.description) : undefined,
                          inputVoltageMinV:
                            args.inputVoltageMinV != null ? Number(args.inputVoltageMinV) : undefined,
                          inputVoltageMaxV:
                            args.inputVoltageMaxV != null ? Number(args.inputVoltageMaxV) : undefined,
                          outputVoltageV:
                            args.outputVoltageV != null ? Number(args.outputVoltageV) : undefined,
                          outputCurrentA:
                            args.outputCurrentA != null ? Number(args.outputCurrentA) : undefined,
                          packagePreference:
                            args.packagePreference === "THT" || args.packagePreference === "Mixed"
                              ? (args.packagePreference as "THT" | "Mixed")
                              : "SMD",
                          icChoice: args.icChoice ? String(args.icChoice) : undefined,
                          includeProtection:
                            typeof args.includeProtection === "boolean"
                              ? args.includeProtection
                              : undefined,
                          includeLed:
                            typeof args.includeLed === "boolean" ? args.includeLed : undefined,
                        });

                        let openOk = true;
                        let openExecuted = false;
                        let openNote = `Created 2-page Engineering Design Plan PDF (${path.basename(plan.pdfPath)}).`;
                        if (isDesktopModeEnabled()) {
                          const opened = await openLocalPdf(plan.pdfPath);
                          openOk = opened.ok;
                          openExecuted = opened.executed;
                          openNote = opened.executed
                            ? `Opened ${path.basename(plan.pdfPath)} on your other screen for review.`
                            : opened.message;
                        }

                        emitAction(
                          "create_design_plan",
                          path.basename(plan.pdfPath),
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            executed: openExecuted,
                            status: plan.status,
                            title: plan.title,
                            topology: plan.topology,
                            pdfPath: plan.pdfPath,
                            specs: plan.specs,
                            calculations: plan.calculations,
                            partsCount: plan.parts.length,
                            keyParts: plan.parts.map(
                              (p) => `${p.ref} ${p.partNumber} (${p.package}, ${p.ratings}, LCSC ${p.lcscPart || "China"} ${p.approxUsd || ""})`
                            ),
                            openQuestions: plan.openQuestions,
                            result: `${openNote} Review the PDF plan and answer the open questions before approving it for KiCad.`,
                          },
                        };
                      }

                      if (call.name === "update_design_plan") {
                        const updated = await updateDesignPlan(ai, {
                          title: args.title ? String(args.title) : undefined,
                          inputVoltageMinV:
                            args.inputVoltageMinV != null ? Number(args.inputVoltageMinV) : undefined,
                          inputVoltageMaxV:
                            args.inputVoltageMaxV != null ? Number(args.inputVoltageMaxV) : undefined,
                          outputVoltageV:
                            args.outputVoltageV != null ? Number(args.outputVoltageV) : undefined,
                          outputCurrentA:
                            args.outputCurrentA != null ? Number(args.outputCurrentA) : undefined,
                          packagePreference:
                            args.packagePreference === "SMD" ||
                            args.packagePreference === "THT" ||
                            args.packagePreference === "Mixed"
                              ? (args.packagePreference as "SMD" | "THT" | "Mixed")
                              : undefined,
                          icChoice: args.icChoice ? String(args.icChoice) : undefined,
                          includeProtection:
                            typeof args.includeProtection === "boolean"
                              ? args.includeProtection
                              : undefined,
                          includeLed:
                            typeof args.includeLed === "boolean" ? args.includeLed : undefined,
                          changeNotes: args.changeNotes ? String(args.changeNotes) : undefined,
                          approve: Boolean(args.approve),
                        });

                        if (!updated.ok || !updated.plan) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, result: updated.message },
                          };
                        }

                        let openExecuted = false;
                        if (isDesktopModeEnabled()) {
                          const opened = await openLocalPdf(updated.plan.pdfPath);
                          openExecuted = opened.executed;
                        }
                        emitAction(
                          "update_design_plan",
                          path.basename(updated.plan.pdfPath),
                          true,
                          openExecuted,
                          updated.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            executed: openExecuted,
                            status: updated.plan.status,
                            revision: updated.plan.revision,
                            pdfPath: updated.plan.pdfPath,
                            partsCount: updated.plan.parts.length,
                            openQuestions: updated.plan.openQuestions,
                            result: updated.message,
                          },
                        };
                      }

                      if (call.name === "get_active_design_plan") {
                        const plan = getActiveDesignPlan();
                        if (!plan) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              hasActivePlan: false,
                              result: "No active engineering design plan yet. Call create_design_plan first.",
                            },
                          };
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            hasActivePlan: true,
                            title: plan.title,
                            status: plan.status,
                            revision: plan.revision,
                            topology: plan.topology,
                            pdfPath: plan.pdfPath,
                            specs: plan.specs,
                            partsCount: plan.parts.length,
                            netsCount: plan.nets.length,
                            openQuestions: plan.openQuestions,
                          },
                        };
                      }

                      if (call.name === "build_kicad_from_plan") {
                        const plan = getActiveDesignPlan();
                        if (!plan) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active design plan yet. Create and review the PDF design plan first.",
                            },
                          };
                        }
                        const stageRaw = String(args.stage ?? "full").toLowerCase();
                        const stage =
                          stageRaw === "frame" || stageRaw === "components" || stageRaw === "nets"
                            ? stageRaw
                            : "full";
                        const built = buildKicadFromDesignPlan(plan, stage);
                        if (stage === "full" || stage === "nets") {
                          plan.status = "built_in_kicad";
                          saveActiveDesignPlan(plan);
                        }

                        const wantOpen =
                          typeof args.openInKicad === "boolean"
                            ? args.openInKicad
                            : stage === "full" || stage === "nets";
                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (wantOpen && isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadProject(
                            built.project.schPath,
                            built.project.proPath,
                            {
                              forceReopen: Boolean(args.forceReopen),
                              openIfClosed: wantOpen,
                            }
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: built.artifact,
                        });
                        emitAction(
                          "build_kicad_from_plan",
                          `${built.project.slug}.kicad_sch`,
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
                            stage,
                            projectName: built.project.projectName,
                            schPath: built.project.schPath,
                            proPath: built.project.proPath,
                            componentCount: built.project.parts.length,
                            wireCount: built.project.wires.length,
                            netCount: built.project.labels.length,
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "get_active_kicad_project") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              hasActiveProject: false,
                              result: "No active KiCad project yet. Start with create_design_plan or create_kicad_project.",
                            },
                          };
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            hasActiveProject: true,
                            projectName: active.projectName,
                            paper: active.paper,
                            titleBlock: active.titleBlock,
                            projectDir: active.projectDir,
                            schPath: active.schPath,
                            proPath: active.proPath,
                            componentCount: active.parts.length,
                            wireCount: active.wires.length,
                            netLabels: active.labels.map((l) => l.name),
                            components: active.parts.map((p) => `${p.ref}: ${p.value}`),
                          },
                        };
                      }

                      if (call.name === "plan_pcb_from_schematic") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              hasActiveProject: false,
                              result:
                                "No active KiCad schematic found yet. Build the schematic first with build_kicad_from_plan or create_kicad_project before planning the PCB.",
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const planning = getPcbPlanningQuestions(active, plan);
                        emitAction(
                          "plan_pcb_from_schematic",
                          `${active.projectName} (${planning.partCount} parts)`,
                          true,
                          false,
                          `Prepared ${planning.questions.length} PCB layout questions (est. compact ${planning.estimatedCompactSizeMm.width}x${planning.estimatedCompactSizeMm.height} mm).`
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            projectName: active.projectName,
                            partCount: planning.partCount,
                            estimatedCompactSizeMm: planning.estimatedCompactSizeMm,
                            questionsToAskUser: planning.questions,
                            recommendedDefaults: planning.recommendedDefaults,
                            instruction:
                              "Briefly ask the user their PCB preferences (mounting holes, connector placement) if not already known. Then call create_pcb_from_schematic for Stage 1 (components ONLY on the open black KiCad canvas) — NEVER draw the outline, polygons, or tracks until the user approves each stage step by step!",
                          },
                        };
                      }

                      if (call.name === "create_pcb_from_schematic") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result:
                                "No active KiCad schematic found yet. Build the schematic first before generating the PCB.",
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const rawHoles = args.mountingHoles
                          ? String(args.mountingHoles).toLowerCase().trim()
                          : undefined;
                        const mountingHoles: PcbMountingHoleType | undefined =
                          rawHoles === "none" ||
                          rawHoles === "m2" ||
                          rawHoles === "m2.5" ||
                          rawHoles === "m3" ||
                          rawHoles === "m4"
                            ? rawHoles
                            : undefined;
                        const rawConn = args.connectorPlacement
                          ? String(args.connectorPlacement).toLowerCase().trim()
                          : undefined;
                        const connectorPlacement: PcbConnectorPlacement | undefined =
                          rawConn === "opposite_edges" ||
                          rawConn === "same_edge" ||
                          rawConn === "bottom_side"
                            ? rawConn
                            : undefined;
                        const layersNum = Number(args.layers);
                        const layers: 2 | 4 | undefined =
                          layersNum === 4 ? 4 : layersNum === 2 ? 2 : undefined;

                        // HARD ARCHITECTURAL ENFORCEMENT: create_pcb_from_schematic ALWAYS builds
                        // Stage 1 ("placement") ONLY — pure components on the open black canvas,
                        // NO board outline, NO copper polygons, NO tracks!
                        const built = buildKicadPcbFromSchematic(active, plan, {
                          stage: "placement",
                          sizeMode: "compact",
                          componentOverrides: {},
                          ...(mountingHoles ? { mountingHoles } : {}),
                          ...(connectorPlacement ? { connectorPlacement } : {}),
                          ...(args.groundPlane !== undefined
                            ? { groundPlane: Boolean(args.groundPlane) }
                            : {}),
                          ...(args.topCopperPlane !== undefined
                            ? { topCopperPlane: Boolean(args.topCopperPlane) }
                            : {}),
                          ...(typeof args.topPlaneNet === "string" && args.topPlaneNet.trim()
                            ? { topPlaneNet: args.topPlaneNet.trim() }
                            : {}),
                          ...(layers ? { layers } : {}),
                          ...(args.silkscreenTitle
                            ? { silkscreenTitle: String(args.silkscreenTitle) }
                            : {}),
                        });

                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Placement)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "create_pcb_from_schematic",
                          `${built.board.slug}.kicad_pcb [STAGE 1: PLACEMENT ONLY]`,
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
                            stage: "placement",
                            projectName: built.board.projectName,
                            pcbPath: built.board.pcbPath,
                            footprintCount: built.board.footprints.length,
                            tracks: 0,
                            zones: 0,
                            boardOutlineDrawn: false,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 1 COMPLETE! ONLY components are placed on the open black KiCad canvas (NO board outline, NO polygons, NO tracks). STOP HERE — DO NOT call draw_pcb_outline, add_pcb_polygons, or route_pcb_tracks yet! Tell the user the components are on the open KiCad canvas, let them arrange and rotate components to their optimal spacing, and wait until they explicitly ask you to draw the board outline (Stage 2)!",
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "draw_pcb_outline") {
                        const stageGate = checkStageConfirmationGate(args, "Stage 2 (Board Outline)");
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(
                          getActivePcbBoard()?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const rawHoles = args.mountingHoles
                          ? String(args.mountingHoles).toLowerCase().trim()
                          : undefined;
                        const mountingHoles: PcbMountingHoleType | undefined =
                          rawHoles === "none" ||
                          rawHoles === "m2" ||
                          rawHoles === "m2.5" ||
                          rawHoles === "m3" ||
                          rawHoles === "m4"
                            ? rawHoles
                            : undefined;

                        // HARD ARCHITECTURAL ENFORCEMENT: Stage 2 draws ONLY Edge.Cuts outline (+ mounting holes)!
                        // Default is ALWAYS crisp 90-degree square production corners (0mm radius) and tight 2.0mm border!
                        const built = drawKicadPcbOutline(active, plan, {
                          ...(mountingHoles ? { mountingHoles } : {}),
                          ...(args.widthMm !== undefined && Number.isFinite(Number(args.widthMm))
                            ? { widthMm: Number(args.widthMm) }
                            : {}),
                          ...(args.heightMm !== undefined && Number.isFinite(Number(args.heightMm))
                            ? { heightMm: Number(args.heightMm) }
                            : {}),
                          ...(args.cornerRadiusMm !== undefined &&
                          Number.isFinite(Number(args.cornerRadiusMm))
                            ? { cornerRadiusMm: Number(args.cornerRadiusMm) }
                            : { cornerRadiusMm: 0 }),
                          ...(args.boardMarginMm !== undefined &&
                          Number.isFinite(Number(args.boardMarginMm))
                            ? { boardMarginMm: Number(args.boardMarginMm) }
                            : {}),
                          ...(args.silkscreenTitle
                            ? { silkscreenTitle: String(args.silkscreenTitle) }
                            : {}),
                        });

                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Outline)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "draw_pcb_outline",
                          `${built.board.slug}.kicad_pcb [STAGE 2: SQUARE OUTLINE] (${built.board.widthMm}x${built.board.heightMm}mm)`,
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
                            stage: "outline",
                            widthMm: built.board.widthMm,
                            heightMm: built.board.heightMm,
                            cornerRadiusMm: built.board.options.cornerRadiusMm ?? 0,
                            boardMarginMm: built.board.options.boardMarginMm ?? 2.0,
                            mountingHoles: built.board.options.mountingHoles,
                            zones: 0,
                            tracks: 0,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 2 COMPLETE! ONLY the crisp square 90-degree Edge.Cuts board outline with a tight border has been drawn around the user's exact component placement (NO copper polygons, NO tracks yet). STOP HERE! Wait for an EXPLICIT spoken command from the user before advancing to Stage 3 (never advance on background noise!).",
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "analyze_pcb_planes") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(
                          getActivePcbBoard()?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const analysis = analyzeKicadPcbPlanes(active, plan);
                        emitAction(
                          "analyze_pcb_planes",
                          `${active.projectName} (${analysis.componentCount} parts)`,
                          true,
                          false,
                          `Recommended B.Cu: ${analysis.recommendedBottomPlane.net}, F.Cu: ${analysis.recommendedTopPlane.net}.`
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            analysis,
                            STOP_AND_WAIT_FOR_USER:
                              "Present the concise engineering recommendation from analysis.recommendedBottomPlane, analysis.recommendedTopPlane, and analysis.alternativeOptions (e.g. Dual GND, Bottom GND Only, or Split Top over solid Bottom GND when +5V is localized to the output side!) and wait for the user's explicit spoken confirmation before calling add_pcb_polygons! DO NOT pour polygons or route tracks until they clearly confirm!",
                          },
                        };
                      }

                      if (call.name === "add_pcb_polygons") {
                        const stageGate = checkStageConfirmationGate(args, "Stage 3 (Copper Polygons)");
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(
                          getActivePcbBoard()?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const polyReq: Omit<PcbModifyRequest, "stage"> = {};
                        if (args.bottomPlaneEnabled !== undefined) {
                          polyReq.groundPlane = Boolean(args.bottomPlaneEnabled);
                        } else {
                          polyReq.groundPlane = true;
                        }
                        if (typeof args.bottomPlaneNet === "string" && args.bottomPlaneNet.trim()) {
                          polyReq.bottomPlaneNet = args.bottomPlaneNet.trim();
                          if (polyReq.bottomPlaneNet.toLowerCase() === "none") {
                            polyReq.groundPlane = false;
                          }
                        }
                        if (args.topPlaneEnabled !== undefined) {
                          polyReq.topCopperPlane = Boolean(args.topPlaneEnabled);
                        } else {
                          polyReq.topCopperPlane = true;
                        }
                        if (typeof args.topPlaneNet === "string" && args.topPlaneNet.trim()) {
                          polyReq.topPlaneNet = args.topPlaneNet.trim();
                          if (polyReq.topPlaneNet.toLowerCase() === "none") {
                            polyReq.topCopperPlane = false;
                          }
                        }
                        if (
                          typeof args.topSplitLeftNet === "string" &&
                          args.topSplitLeftNet.trim() &&
                          typeof args.topSplitRightNet === "string" &&
                          args.topSplitRightNet.trim()
                        ) {
                          polyReq.topCopperPlane = true;
                          polyReq.topSplitPlanes = {
                            leftNet: args.topSplitLeftNet.trim(),
                            rightNet: args.topSplitRightNet.trim(),
                            ...(args.topSplitRatio !== undefined && Number.isFinite(Number(args.topSplitRatio))
                              ? { splitRatio: Number(args.topSplitRatio) }
                              : {}),
                          };
                        } else {
                          polyReq.topSplitPlanes = null;
                        }
                        if (
                          typeof args.bottomSplitLeftNet === "string" &&
                          args.bottomSplitLeftNet.trim() &&
                          typeof args.bottomSplitRightNet === "string" &&
                          args.bottomSplitRightNet.trim()
                        ) {
                          polyReq.groundPlane = true;
                          polyReq.bottomSplitPlanes = {
                            leftNet: args.bottomSplitLeftNet.trim(),
                            rightNet: args.bottomSplitRightNet.trim(),
                            ...(args.bottomSplitRatio !== undefined && Number.isFinite(Number(args.bottomSplitRatio))
                              ? { splitRatio: Number(args.bottomSplitRatio) }
                              : {}),
                          };
                        } else {
                          polyReq.bottomSplitPlanes = null;
                        }

                        // HARD ARCHITECTURAL ENFORCEMENT: Stage 3 pours ONLY copper polygons — ZERO tracks!
                        const built = addKicadPcbPolygons(active, plan, polyReq);

                        let zoneFillInfo = null;
                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (isDesktopModeEnabled()) {
                          zoneFillInfo = await fillKicadZonesNative(built.board.pcbPath);
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary}${zoneFillInfo?.filled ? ` ${zoneFillInfo.message}` : ""} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Polygons)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "add_pcb_polygons",
                          `${built.board.slug}.kicad_pcb [STAGE 3: POLYGONS ONLY] (${built.board.zones.length} zone(s))`,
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
                            stage: "polygons",
                            widthMm: built.board.widthMm,
                            heightMm: built.board.heightMm,
                            zones: built.board.zones.map((z) => ({ layer: z.layer, net: z.netName })),
                            nativeSmoothZonesFilled: Boolean(zoneFillInfo?.filled),
                            tracks: 0,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 3 COMPLETE! ONLY the chosen copper polygons have been poured inside the board outline (STILL NO TRACKS!). STOP HERE — wait for a clear, explicit spoken command from the user before calling route_pcb_tracks (never advance on background noise!). If they want any polygon adjustment, use modify_pcb_board with explicit parameters (e.g. swapTopSplit, topSplitRatio, topCopperPlane: false, topPlaneNet, zoneClearanceMm).",
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "route_pcb_tracks") {
                        const stageGate = checkStageConfirmationGate(args, "Stage 4 (Track Routing)");
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(
                          getActivePcbBoard()?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();

                        const built = routeKicadPcbTracks(active, plan, {
                          ...(args.powerTraceWidthMm !== undefined &&
                          Number.isFinite(Number(args.powerTraceWidthMm))
                            ? { powerTraceWidthMm: Number(args.powerTraceWidthMm) }
                            : {}),
                          ...(args.signalTraceWidthMm !== undefined &&
                          Number.isFinite(Number(args.signalTraceWidthMm))
                            ? { signalTraceWidthMm: Number(args.signalTraceWidthMm) }
                            : {}),
                          ...(args.clearanceMm !== undefined &&
                          Number.isFinite(Number(args.clearanceMm))
                            ? { clearanceMm: Number(args.clearanceMm) }
                            : {}),
                        });

                        let kicadDrc = null;
                        let zoneFillInfo = null;
                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (isDesktopModeEnabled()) {
                          zoneFillInfo = await fillKicadZonesNative(built.board.pcbPath);
                          kicadDrc = await runKicadCliDrc(built.board.pcbPath);
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary}${zoneFillInfo?.filled ? ` ${zoneFillInfo.message}` : ""}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Routed)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "route_pcb_tracks",
                          `${built.board.slug}.kicad_pcb [STAGE 4: ROUTED] (${built.board.widthMm}x${built.board.heightMm}mm)`,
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
                            stage: "routed",
                            widthMm: built.board.widthMm,
                            heightMm: built.board.heightMm,
                            zones: built.board.zones.map((z) => ({ layer: z.layer, net: z.netName })),
                            nativeSmoothZonesFilled: Boolean(zoneFillInfo?.filled),
                            topTrackCount: built.board.tracks.filter((t) => t.layer === "F.Cu").length,
                            bottomTrackCount: built.board.tracks.filter((t) => t.layer === "B.Cu").length,
                            viaCount: built.board.vias.length,
                            internalDrc: {
                              passed: built.board.drc.passed,
                              errorCount: built.board.drc.errorCount,
                              unroutedCount: built.board.drc.unroutedCount,
                            },
                            kicadCliDrc: kicadDrc,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 4 COMPLETE! Tracks are routed and DRC checked. STOP HERE so the user can visually inspect the tracks and request any fixes via modify_pcb_board or run_pcb_drc! When they explicitly confirm the tracks look good and are ready for Stage 5 (Silkscreen & Visible Values), ASK what text they want printed on the BOTTOM silkscreen (`B.SilkS`) before calling update_pcb_silkscreen!",
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "modify_pcb_board") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const existingBefore = getActivePcbBoard();
                        const saveGate = await ensureOpenKicadPcbSaved(
                          existingBefore?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const modReq: PcbModifyRequest = {};
                        if (typeof args.stage === "string") {
                          const st = args.stage.toLowerCase().trim();
                          if (st === "placement" || st === "outline" || st === "polygons" || st === "routed") {
                            modReq.stage = st;
                          }
                        }
                        if (Array.isArray(args.moveComponents) && args.moveComponents.length > 0) {
                          modReq.moveComponents = (args.moveComponents as Array<Record<string, unknown>>).map((m) => ({
                            ref: String(m.ref || ""),
                            ...(m.dxMm !== undefined && Number.isFinite(Number(m.dxMm)) ? { dxMm: Number(m.dxMm) } : {}),
                            ...(m.dyMm !== undefined && Number.isFinite(Number(m.dyMm)) ? { dyMm: Number(m.dyMm) } : {}),
                            ...(m.xFromLeftMm !== undefined && Number.isFinite(Number(m.xFromLeftMm)) ? { xFromLeftMm: Number(m.xFromLeftMm) } : {}),
                            ...(m.yFromTopMm !== undefined && Number.isFinite(Number(m.yFromTopMm)) ? { yFromTopMm: Number(m.yFromTopMm) } : {}),
                            ...(m.rotation !== undefined && Number.isFinite(Number(m.rotation)) ? { rotation: Number(m.rotation) } : {}),
                            ...(m.side === "F.Cu" || m.side === "B.Cu" ? { side: m.side } : {}),
                          }));
                        }
                        if (args.cornerRadiusMm !== undefined && Number.isFinite(Number(args.cornerRadiusMm))) {
                          modReq.cornerRadiusMm = Number(args.cornerRadiusMm);
                        }
                        if (args.boardMarginMm !== undefined && Number.isFinite(Number(args.boardMarginMm))) {
                          modReq.boardMarginMm = Number(args.boardMarginMm);
                        }
                        if (args.widthMm !== undefined && Number.isFinite(Number(args.widthMm))) modReq.widthMm = Number(args.widthMm);
                        if (args.heightMm !== undefined && Number.isFinite(Number(args.heightMm))) modReq.heightMm = Number(args.heightMm);
                        if (args.deltaWidthMm !== undefined && Number.isFinite(Number(args.deltaWidthMm))) modReq.deltaWidthMm = Number(args.deltaWidthMm);
                        if (args.deltaHeightMm !== undefined && Number.isFinite(Number(args.deltaHeightMm))) modReq.deltaHeightMm = Number(args.deltaHeightMm);
                        if (typeof args.mountingHoles === "string") {
                          const mh = args.mountingHoles.toLowerCase().trim();
                          if (mh === "none" || mh === "m2" || mh === "m2.5" || mh === "m3" || mh === "m4") modReq.mountingHoles = mh;
                        }
                        if (typeof args.connectorPlacement === "string") {
                          const cp = args.connectorPlacement.toLowerCase().trim();
                          if (cp === "opposite_edges" || cp === "same_edge" || cp === "bottom_side") modReq.connectorPlacement = cp;
                        }
                        if (args.groundPlane !== undefined) modReq.groundPlane = Boolean(args.groundPlane);
                        if (typeof args.bottomPlaneNet === "string" && args.bottomPlaneNet.trim()) {
                          modReq.bottomPlaneNet = args.bottomPlaneNet.trim();
                        }
                        if (args.topCopperPlane !== undefined) modReq.topCopperPlane = Boolean(args.topCopperPlane);
                        if (typeof args.topPlaneNet === "string" && args.topPlaneNet.trim()) {
                          modReq.topPlaneNet = args.topPlaneNet.trim();
                        }
                        if (args.swapTopSplit === true) {
                          modReq.swapTopSplit = true;
                        }
                        if (args.swapBottomSplit === true) {
                          modReq.swapBottomSplit = true;
                        }
                        if (
                          typeof args.topSplitLeftNet === "string" &&
                          args.topSplitLeftNet.trim() &&
                          typeof args.topSplitRightNet === "string" &&
                          args.topSplitRightNet.trim()
                        ) {
                          modReq.topCopperPlane = true;
                          modReq.topSplitPlanes = {
                            leftNet: args.topSplitLeftNet.trim(),
                            rightNet: args.topSplitRightNet.trim(),
                            ...(args.topSplitRatio !== undefined && Number.isFinite(Number(args.topSplitRatio))
                              ? { splitRatio: Number(args.topSplitRatio) }
                              : {}),
                          };
                        } else if (
                          args.topSplitRatio !== undefined &&
                          Number.isFinite(Number(args.topSplitRatio))
                        ) {
                          modReq.topSplitRatio = Number(args.topSplitRatio);
                        }
                        if (
                          typeof args.bottomSplitLeftNet === "string" &&
                          args.bottomSplitLeftNet.trim() &&
                          typeof args.bottomSplitRightNet === "string" &&
                          args.bottomSplitRightNet.trim()
                        ) {
                          modReq.groundPlane = true;
                          modReq.bottomSplitPlanes = {
                            leftNet: args.bottomSplitLeftNet.trim(),
                            rightNet: args.bottomSplitRightNet.trim(),
                            ...(args.bottomSplitRatio !== undefined && Number.isFinite(Number(args.bottomSplitRatio))
                              ? { splitRatio: Number(args.bottomSplitRatio) }
                              : {}),
                          };
                        } else if (
                          args.bottomSplitRatio !== undefined &&
                          Number.isFinite(Number(args.bottomSplitRatio))
                        ) {
                          modReq.bottomSplitRatio = Number(args.bottomSplitRatio);
                        }
                        if (args.zoneClearanceMm !== undefined && Number.isFinite(Number(args.zoneClearanceMm))) {
                          modReq.zoneClearanceMm = Number(args.zoneClearanceMm);
                        }
                        if (args.topGroundPlane !== undefined) modReq.topGroundPlane = Boolean(args.topGroundPlane);
                        if (args.powerTraceWidthMm !== undefined && Number.isFinite(Number(args.powerTraceWidthMm))) {
                          modReq.powerTraceWidthMm = Number(args.powerTraceWidthMm);
                        }
                        if (args.signalTraceWidthMm !== undefined && Number.isFinite(Number(args.signalTraceWidthMm))) {
                          modReq.signalTraceWidthMm = Number(args.signalTraceWidthMm);
                        }
                        if (args.clearanceMm !== undefined && Number.isFinite(Number(args.clearanceMm))) {
                          modReq.clearanceMm = Number(args.clearanceMm);
                        }
                        if (Array.isArray(args.priorityNetsFirst) && args.priorityNetsFirst.length > 0) {
                          modReq.priorityNetsFirst = (args.priorityNetsFirst as unknown[])
                            .map((n) => String(n || "").trim())
                            .filter(Boolean);
                        }
                        if (args.rerouteSeed !== undefined && Number.isFinite(Number(args.rerouteSeed))) {
                          modReq.rerouteSeed = Math.max(0, Math.trunc(Number(args.rerouteSeed)));
                        } else if (args.rerouteTracks === true) {
                          modReq.rerouteSeed = (existingBefore?.options.rerouteSeed ?? 0) + 1;
                        }
                        if (args.componentSpacingMm !== undefined && Number.isFinite(Number(args.componentSpacingMm))) {
                          modReq.componentSpacingMm = Number(args.componentSpacingMm);
                        }
                        if (typeof args.netName === "string" && args.netName.trim()) {
                          const netKey = args.netName.trim();
                          if (args.netLayer === "F.Cu" || args.netLayer === "B.Cu" || args.netLayer === "auto") {
                            modReq.netLayerPreferences = { [netKey]: args.netLayer };
                          }
                          if (args.netTraceWidthMm !== undefined && Number.isFinite(Number(args.netTraceWidthMm))) {
                            modReq.netTraceWidthsMm = { [netKey]: Number(args.netTraceWidthMm) };
                          }
                        }
                        if (typeof args.silkscreenTitle === "string") {
                          modReq.silkscreenTitle = args.silkscreenTitle;
                        }
                        if (typeof args.bottomSilkscreenText === "string") {
                          modReq.bottomSilkscreenText = args.bottomSilkscreenText;
                        }
                        if (args.showValuesOnSilkscreen !== undefined) {
                          modReq.showValuesOnSilkscreen = Boolean(args.showValuesOnSilkscreen);
                        }
                        if (args.resetOverrides !== undefined) modReq.resetOverrides = Boolean(args.resetOverrides);

                        // HARD NO-OP GUARD: Never silently reload an unchanged board and pretend a correction happened!
                        if (Object.keys(modReq).length === 0) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              noChangeDetected: true,
                              error:
                                "NO MODIFICATION APPLIED! You called modify_pcb_board without passing any concrete change parameters. You MUST pass explicit parameters for the requested correction (e.g. swapTopSplit: true, topSplitRatio: 0.6, topCopperPlane: false, topPlaneNet, zoneClearanceMm, netName + netLayer/netTraceWidthMm, rerouteTracks: true, cornerRadiusMm: 0, boardMarginMm, or moveComponents) and retry right now — NEVER tell the user a change was made when nothing changed!",
                            },
                          };
                        }

                        let built = modifyKicadPcb(active, plan, modReq);

                        // If user asked for a routed track change and the exact same track geometry came back,
                        // automatically nudge rerouteSeed once so the router actually produces a genuine alternate route!
                        const isTrackEdit =
                          built.board.stage === "routed" &&
                          Boolean(
                            modReq.netLayerPreferences ||
                              modReq.netTraceWidthsMm ||
                              modReq.priorityNetsFirst ||
                              modReq.powerTraceWidthMm !== undefined ||
                              modReq.signalTraceWidthMm !== undefined ||
                              modReq.clearanceMm !== undefined ||
                              modReq.rerouteSeed !== undefined
                          );
                        if (!built.changesDetected.anyChanged && isTrackEdit) {
                          built = modifyKicadPcb(active, plan, {
                            ...modReq,
                            rerouteSeed: (built.board.options.rerouteSeed ?? 0) + 1,
                          });
                        }

                        // STRUCTURAL DIFF HONESTY CHECK: If STILL nothing structurally changed, DO NOT reload KiCad and pretend!
                        if (!built.changesDetected.anyChanged) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              noChangeDetected: true,
                              changesDetected: built.changesDetected,
                              currentZones: built.board.zones.map((z) => ({
                                layer: z.layer,
                                net: z.netName,
                                clearanceMm: z.clearance,
                              })),
                              currentTopSplit: built.board.options.topSplitPlanes ?? null,
                              currentBottomSplit: built.board.options.bottomSplitPlanes ?? null,
                              availableNets: built.board.nets.map((n) => n.name),
                              error:
                                "NO STRUCTURAL CHANGE DETECTED ON THE PCB! The requested parameters produced the exact same board geometry (so I did NOT fake a reload). Inspect currentZones, currentTopSplit, and availableNets above, then call modify_pcb_board with the exact differing parameters (e.g. swapTopSplit: true, different topSplitRatio, topCopperPlane: false, different netLayer, or different zoneClearanceMm) — NEVER claim the board was changed until changesDetected.anyChanged is true!",
                            },
                          };
                        }

                        let kicadDrc = null;
                        let zoneFillInfo = null;
                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (isDesktopModeEnabled()) {
                          if (built.board.stage === "polygons" || built.board.stage === "routed") {
                            zoneFillInfo = await fillKicadZonesNative(built.board.pcbPath);
                          }
                          if (built.board.stage === "routed") {
                            kicadDrc = await runKicadCliDrc(built.board.pcbPath);
                          }
                          const launched = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary}${zoneFillInfo?.filled ? ` ${zoneFillInfo.message}` : ""}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "modify_pcb_board",
                          `${built.board.slug}.kicad_pcb [${built.board.stage}] (${built.changesDetected.details.join("; ")})`,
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
                            stage: built.board.stage,
                            appliedChanges: Object.keys(modReq),
                            changesDetected: built.changesDetected,
                            widthMm: built.board.widthMm,
                            heightMm: built.board.heightMm,
                            cornerRadiusMm: built.board.options.cornerRadiusMm ?? 0,
                            boardMarginMm: built.board.options.boardMarginMm ?? 2.0,
                            topCopperPlane: Boolean(built.board.options.topCopperPlane),
                            topPlaneNet: built.board.options.topPlaneNet ?? null,
                            topSplitPlanes: built.board.options.topSplitPlanes ?? null,
                            bottomPlaneNet: built.board.options.bottomPlaneNet ?? null,
                            bottomSplitPlanes: built.board.options.bottomSplitPlanes ?? null,
                            groundPlane: built.board.options.groundPlane,
                            zones: built.board.zones.map((z) => ({ layer: z.layer, net: z.netName })),
                            nativeSmoothZonesFilled: Boolean(zoneFillInfo?.filled),
                            topTrackCount: built.board.tracks.filter((t) => t.layer === "F.Cu").length,
                            bottomTrackCount: built.board.tracks.filter((t) => t.layer === "B.Cu").length,
                            viaCount: built.board.vias.length,
                            filledZoneCount: built.board.zones.length,
                            internalDrc: {
                              passed: built.board.drc.passed,
                              errorCount: built.board.drc.errorCount,
                              unroutedCount: built.board.drc.unroutedCount,
                            },
                            kicadCliDrc: kicadDrc,
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "run_pcb_drc") {
                        const board = getActivePcbBoard();
                        const active = getActiveKicadProject();
                        if (!board || !active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad PCB board yet. Generate the board first.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const autoFix = args.autoFix !== false;
                        let currentBoard = board;
                        let kicadDrc =
                          currentBoard.stage === "routed"
                            ? await runKicadCliDrc(currentBoard.pcbPath)
                            : {
                                available: false,
                                ok: true,
                                errorCount: 0,
                                warningCount: 0,
                                unconnectedCount: 0,
                                violations: [] as string[],
                                summary: "Board is not routed yet (placement/outline check only).",
                              };

                        let fixesApplied: string[] = [];
                        let beforeErrors =
                          currentBoard.drc.errorCount +
                          currentBoard.drc.unroutedCount +
                          (kicadDrc.available ? kicadDrc.errorCount + kicadDrc.unconnectedCount : 0);
                        let fixSummary = "";

                        if (
                          autoFix &&
                          currentBoard.stage === "routed" &&
                          (!currentBoard.drc.passed || (kicadDrc.available && !kicadDrc.ok))
                        ) {
                          const plan = getActiveDesignPlan();
                          // ITERATIVE TRACK/VIA REPAIR — NEVER enlarges board or touches user Edge.Cuts/placement!
                          const fixed = autoFixKicadPcbDrcErrors(
                            active,
                            plan,
                            kicadDrc.violations || []
                          );
                          currentBoard = fixed.board;
                          fixesApplied = fixed.fixesApplied;
                          beforeErrors = Math.max(beforeErrors, fixed.beforeErrors);
                          fixSummary = fixed.summary;

                          if (isDesktopModeEnabled()) {
                            await fillKicadZonesNative(currentBoard.pcbPath);
                            kicadDrc = await runKicadCliDrc(currentBoard.pcbPath);
                            await openOrReloadKicadPcb(currentBoard.pcbPath, currentBoard.proPath);
                          }

                          sendJson(clientWs, {
                            type: "engineeringArtifact",
                            kind: "kicad",
                            artifact: {
                              id: currentBoard.id,
                              name: `${currentBoard.projectName} PCB (DRC Fixed)`,
                              filename: `${currentBoard.slug}.kicad_pcb`,
                              svgFilename: `${currentBoard.slug}_pcb.svg`,
                              bomFilename: `${currentBoard.slug}_bom.csv`,
                              template: "custom" as KicadTemplateId,
                              summary: fixed.summary,
                              content: "",
                              bomCsv: "",
                              parts: currentBoard.footprints.map((f) => ({
                                ref: f.ref,
                                value: f.value,
                                footprint: f.footprintName,
                              })),
                              svgPreview: fixed.svgPreview,
                              savedPath: currentBoard.pcbPath,
                              timestamp: currentBoard.updatedAt,
                            },
                          });
                        }

                        const passedAll =
                          currentBoard.drc.passed && (!kicadDrc.available || kicadDrc.ok);
                        const msg = passedAll
                          ? `${fixSummary ? `${fixSummary} ` : ""}DRC PASSED (${currentBoard.stage}) with 0 errors and 0 unrouted nets.${kicadDrc.available ? ` ${kicadDrc.summary}` : ""} Ready for your visual review in KiCad.`
                          : `${fixSummary ? `${fixSummary} ` : ""}DRC still reports ${currentBoard.drc.errorCount} internal error(s), ${currentBoard.drc.unroutedCount} unrouted.${kicadDrc.available ? ` ${kicadDrc.summary}` : ""}`;

                        emitAction("run_pcb_drc", `${currentBoard.slug}.kicad_pcb`, passedAll, true, msg);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: passedAll,
                            stage: currentBoard.stage,
                            beforeErrors,
                            fixesApplied,
                            internalDrc: currentBoard.drc,
                            kicadCliDrc: kicadDrc,
                            result: msg,
                          },
                        };
                      }

                      if (call.name === "update_pcb_silkscreen") {
                        const stageGate = checkStageConfirmationGate(
                          args,
                          "Stage 5 (Silkscreen & Visible Values)"
                        );
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        const existingBoard = getActivePcbBoard();
                        if (!active || !existingBoard) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad PCB board found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(existingBoard.pcbPath);
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const bottomSilk =
                          typeof args.bottomSilkscreenText === "string"
                            ? args.bottomSilkscreenText.trim()
                            : existingBoard.options.bottomSilkscreenText ?? "";
                        const built = modifyKicadPcb(active, plan, {
                          bottomSilkscreenText: bottomSilk,
                          ...(typeof args.silkscreenTitle === "string"
                            ? { silkscreenTitle: args.silkscreenTitle.trim() }
                            : {}),
                          showValuesOnSilkscreen: args.showValuesOnSilkscreen !== false,
                        });

                        let openOk = true;
                        let openExecuted = false;
                        let openNote =
                          `Updated silkscreen with upright visible component references & values in collision-free pockets` +
                          (bottomSilk ? ` and mirrored bottom silkscreen "${bottomSilk.replace(/\n/g, " / ")}".` : ".");
                        if (isDesktopModeEnabled()) {
                          if (built.board.stage === "polygons" || built.board.stage === "routed") {
                            await fillKicadZonesNative(built.board.pcbPath);
                          }
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${openNote} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Silkscreen)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: openNote,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "update_pcb_silkscreen",
                          `${built.board.slug}.kicad_pcb [STAGE 5: SILKSCREEN & VALUES]`,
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
                            stage: "silkscreen",
                            bottomSilkscreenText: bottomSilk,
                            showValuesOnSilkscreen: built.board.options.showValuesOnSilkscreen !== false,
                            changesDetected: built.changesDetected,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 5 COMPLETE! All component References AND Values are now visible, upright (0 degrees), and cleanly positioned off pads, through-holes, and bodies, plus the mirrored bottom silkscreen text has been placed. STOP HERE so the user can inspect the silkscreen in KiCad — ONLY advance to Stage 6 (export_pcb_3d_model) when they explicitly ask for the 3D model!",
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "export_pcb_3d_model") {
                        const stageGate = checkStageConfirmationGate(
                          args,
                          "Stage 6 (3D Model Viewer & Export)"
                        );
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const board = getActivePcbBoard();
                        if (!board) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad PCB board found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const exported = await exportKicad3dModels(board.pcbPath, {
                          openViewer: args.openViewer !== false,
                        });
                        if (args.openOutputFolder === true && isDesktopModeEnabled()) {
                          await openFolderInExplorer(exported.outputDir);
                        }
                        emitAction(
                          "export_pcb_3d_model",
                          `${board.slug} [STAGE 6: 3D MODEL] (${exported.generatedFiles.length} file(s))`,
                          exported.ok,
                          exported.viewerOpened || exported.generatedFiles.length > 0,
                          exported.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: exported.ok,
                            stage: "3d",
                            outputDir: exported.outputDir,
                            stepPath: exported.stepPath ?? null,
                            glbPath: exported.glbPath ?? null,
                            vrmlPath: exported.vrmlPath ?? null,
                            topRenderPath: exported.topRenderPath ?? null,
                            bottomRenderPath: exported.bottomRenderPath ?? null,
                            generatedFileCount: exported.generatedFiles.length,
                            viewerOpened: exported.viewerOpened,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 6 COMPLETE! KiCad's 3D Viewer and website-ready 3D exports (.step, .glb, .wrl, top/bottom PNGs) are ready in the project's 3D/ folder. STOP HERE so the user can inspect the 3D board — ONLY advance to Stage 7 (export_pcb_manufacturing_package for PCBWay Gerbers ZIP + Excel BOM) when they explicitly ask!",
                            result: exported.message,
                          },
                        };
                      }

                      if (call.name === "export_pcb_manufacturing_package") {
                        const stageGate = checkStageConfirmationGate(
                          args,
                          "Stage 7 (PCBWay Gerbers ZIP & Excel BOM)"
                        );
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        const board = getActivePcbBoard();
                        if (!active || !board) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad PCB board found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const pkg = await packagePcbManufacturing(active, board, plan);

                        let excelMsg = "";
                        if (args.openBomInExcel === true && isDesktopModeEnabled()) {
                          const ex = await openLocalExcelFile(pkg.bomXlsxPath);
                          excelMsg = ` ${ex.message}`;
                        }
                        let folderMsg = "";
                        if (args.openManufacturingFolder !== false && isDesktopModeEnabled()) {
                          const fo = await openFolderInExplorer(pkg.manufacturingDir);
                          folderMsg = ` ${fo.message}`;
                        }

                        const fullNote = `${pkg.summary}${excelMsg}${folderMsg}`.trim();
                        emitAction(
                          "export_pcb_manufacturing_package",
                          `${board.slug} [STAGE 7: PCBWAY ZIP + EXCEL BOM]`,
                          pkg.ok,
                          true,
                          fullNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: pkg.ok,
                            stage: "manufacturing",
                            manufacturingDir: pkg.manufacturingDir,
                            gerberZipPath: pkg.gerberZipPath,
                            bomXlsxPath: pkg.bomXlsxPath,
                            cplCsvPath: pkg.cplCsvPath,
                            gerberFileCount: pkg.gerberFileCount,
                            usedKicadCli: pkg.usedKicadCli,
                            bomLineCount: pkg.bomLineCount,
                            totalParts: pkg.totalParts,
                            totalCostUsd: pkg.totalCostUsd,
                            result: fullNote,
                          },
                        };
                      }

                      if (call.name === "get_active_pcb_board") {
                        const board = getActivePcbBoard();
                        if (!board) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              hasActivePcb: false,
                              result:
                                "No active KiCad PCB board yet. Call plan_pcb_from_schematic first to gather layout preferences.",
                            },
                          };
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            hasActivePcb: true,
                            stage: board.stage,
                            projectName: board.projectName,
                            pcbPath: board.pcbPath,
                            widthMm: board.widthMm,
                            heightMm: board.heightMm,
                            layers: board.options.layers,
                            mountingHoles: board.options.mountingHoles,
                            connectorPlacement: board.options.connectorPlacement,
                            groundPlane: board.options.groundPlane,
                            topCopperPlane: Boolean(board.options.topCopperPlane),
                            topPlaneNet: board.options.topPlaneNet ?? null,
                            footprintCount: board.footprints.length,
                            topTrackCount: board.tracks.filter((t) => t.layer === "F.Cu").length,
                            bottomTrackCount: board.tracks.filter((t) => t.layer === "B.Cu").length,
                            viaCount: board.vias.length,
                            zoneCount: board.zones.length,
                            drcPassed: board.drc.passed,
                            drcErrorCount: board.drc.errorCount,
                            unroutedCount: board.drc.unroutedCount,
                            components: board.footprints.map((f) => ({
                              ref: f.ref,
                              xFromLeftMm: Math.round((f.x - board.originX) * 10) / 10,
                              yFromTopMm: Math.round((f.y - board.originY) * 10) / 10,
                              rotation: f.rotation,
                              side: f.side,
                            })),
                          },
                        };
                      }

                      if (call.name === "create_kicad_project") {
                        const projectName = String(
                          args.projectName ?? args.title ?? "New KiCad Project"
                        ).trim();
                        const { project, artifact } = createKicadProject({
                          projectName,
                          title: args.title ? String(args.title) : undefined,
                          paper: args.paper ? String(args.paper) : "A4",
                          rev: args.rev ? String(args.rev) : undefined,
                          company: args.company ? String(args.company) : undefined,
                          comment1: args.comment1 ? String(args.comment1) : undefined,
                          comment2: args.comment2 ? String(args.comment2) : undefined,
                          comment3: args.comment3 ? String(args.comment3) : undefined,
                          comment4: args.comment4 ? String(args.comment4) : undefined,
                        });

                        let openOk = true;
                        let openExecuted = false;
                        let openNote = `Created KiCad ${project.paper} project "${project.projectName}" in ${project.projectDir}.`;
                        if (isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadProject(
                            project.schPath,
                            project.proPath,
                            { forceReopen: false, openIfClosed: true }
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = launched.message;
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact,
                        });
                        emitAction(
                          "create_kicad_project",
                          `${project.slug}.kicad_sch`,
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
                            projectName: project.projectName,
                            paper: project.paper,
                            titleBlock: project.titleBlock,
                            projectDir: project.projectDir,
                            proPath: project.proPath,
                            schPath: project.schPath,
                            pcbPath: project.pcbPath,
                            summary: artifact.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "update_kicad_project") {
                        const addComponents = Array.isArray(args.addComponents)
                          ? (args.addComponents as KicadComponentInput[])
                          : undefined;
                        const addNets = Array.isArray(args.addNets)
                          ? (args.addNets as KicadNetConnectionInput[])
                          : undefined;
                        const removeRefs = Array.isArray(args.removeRefs)
                          ? (args.removeRefs as unknown[]).map((r) => String(r))
                          : undefined;
                        const updated = updateKicadProject({
                          title: args.title ? String(args.title) : undefined,
                          paper: args.paper ? String(args.paper) : undefined,
                          rev: args.rev ? String(args.rev) : undefined,
                          company: args.company ? String(args.company) : undefined,
                          comment1:
                            typeof args.comment1 === "string" ? args.comment1 : undefined,
                          comment2:
                            typeof args.comment2 === "string" ? args.comment2 : undefined,
                          comment3:
                            typeof args.comment3 === "string" ? args.comment3 : undefined,
                          comment4:
                            typeof args.comment4 === "string" ? args.comment4 : undefined,
                          addComponents,
                          addNets,
                          removeRefs,
                          clearComponents: Boolean(args.clearComponents),
                        });

                        if (!updated.ok || !updated.project || !updated.artifact) {
                          emitAction(
                            "update_kicad_project",
                            "KiCad",
                            false,
                            false,
                            updated.message
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              executed: false,
                              result: updated.message,
                            },
                          };
                        }

                        let openOk = true;
                        let openExecuted = false;
                        let openNote = updated.message;
                        if (isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadProject(
                            updated.project.schPath,
                            updated.project.proPath,
                            {
                              forceReopen: Boolean(args.forceReopen),
                            }
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${updated.message} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: updated.artifact,
                        });
                        emitAction(
                          "update_kicad_project",
                          `${updated.project.slug}.kicad_sch`,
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
                            projectName: updated.project.projectName,
                            paper: updated.project.paper,
                            titleBlock: updated.project.titleBlock,
                            schPath: updated.project.schPath,
                            componentCount: updated.project.parts.length,
                            wireCount: updated.project.wires.length,
                            netCount: updated.project.labels.length,
                            summary: updated.artifact.summary,
                            result: openNote,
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

                      if (call.name === "create_freecad_macro" || call.name === "modify_freecad_macro") {
                        const isModifyTool = call.name === "modify_freecad_macro";
                        const dimensions: Record<string, number> = {};
                        for (const k of ["length", "width", "height", "diameter", "thickness"] as const) {
                          const v = Number(args[k]);
                          if (Number.isFinite(v) && v > 0) dimensions[k] = v;
                        }
                        const hasDims = Object.keys(dimensions).length > 0;
                        const artifact = isModifyTool
                          ? await modifyFreecadMacro(ai, {
                              changeDescription: String(args.changeDescription ?? args.description ?? ""),
                              name: args.name ? String(args.name) : undefined,
                              dimensions: hasDims ? dimensions : undefined,
                            })
                          : await generateFreecadMacro(ai, {
                              template: String(args.template ?? "custom") as FreecadTemplateId,
                              name: args.name ? String(args.name) : undefined,
                              description: args.description ? String(args.description) : undefined,
                              dimensions: hasDims ? dimensions : undefined,
                              modifyExisting: Boolean(args.modifyExisting),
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
                          call.name,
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

                      if (call.name === "get_workspace_folder") {
                        const config = getWorkspaceConfig();
                        const listing = listWorkspaceContents("");
                        sendJson(clientWs, { type: "workspaceUpdate", workspace: config });
                        if (args.showPanel) {
                          sendJson(clientWs, { type: "command", name: "set_hud_mode", args: { mode: "files" } });
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            rootPath: config.rootPath,
                            source: config.source,
                            entries: listing.entries.slice(0, 15).map((e) => e.relativePath),
                            result: `Active Maverick workspace is ${config.rootPath} (${listing.entries.length} top-level items).`,
                          },
                        };
                      }

                      if (call.name === "set_workspace_folder") {
                        const folderPath = String(args.folderPath ?? "").trim();
                        const res = setWorkspaceFolder(folderPath);
                        if (res.ok && res.config) {
                          sendJson(clientWs, { type: "workspaceUpdate", workspace: res.config });
                        }
                        emitAction("set_workspace_folder", res.config?.rootPath || folderPath, res.ok, res.ok, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, rootPath: res.config?.rootPath, result: res.message },
                        };
                      }

                      if (call.name === "list_workspace_files") {
                        const sub = String(args.subfolder ?? "").trim();
                        const listing = listWorkspaceContents(sub);
                        sendJson(clientWs, { type: "workspaceUpdate", workspace: getWorkspaceConfig() });
                        sendJson(clientWs, { type: "command", name: "set_hud_mode", args: { mode: "files" } });
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: listing.ok,
                            root: listing.root,
                            relativePath: listing.relativePath,
                            entries: listing.entries.slice(0, 20).map((e) => ({
                              path: e.relativePath,
                              isDirectory: e.isDirectory,
                              sizeBytes: e.sizeBytes,
                            })),
                            result: listing.message,
                          },
                        };
                      }

                      if (call.name === "create_workspace_folder") {
                        const folderName = String(args.folderName ?? "").trim();
                        const res = createWorkspaceFolder(folderName);
                        emitAction("create_workspace_folder", folderName, res.ok, res.ok, res.message);
                        return { id: call.id, name: call.name, response: { ok: res.ok, result: res.message } };
                      }

                      if (call.name === "move_workspace_file") {
                        const fromPath = String(args.fromPath ?? "").trim();
                        const toPath = String(args.toPath ?? "").trim();
                        const res = moveWorkspaceItem(fromPath, toPath);
                        emitAction("move_workspace_file", `${fromPath} -> ${toPath}`, res.ok, res.ok, res.message);
                        return { id: call.id, name: call.name, response: { ok: res.ok, result: res.message } };
                      }

                      if (call.name === "open_workspace_folder") {
                        const cfg = getWorkspaceConfig();
                        const sub = String(args.subfolder ?? "").trim();
                        const target = sub ? path.resolve(cfg.rootPath, sub) : cfg.rootPath;
                        if (target !== cfg.rootPath && !target.startsWith(cfg.rootPath + path.sep)) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, result: "Access denied outside Maverick workspace." },
                          };
                        }
                        const opened = await openFolderInExplorer(target);
                        emitAction("open_workspace_folder", sub || cfg.rootPath, opened.ok, opened.executed, opened.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: opened.ok, executed: opened.executed, result: opened.message },
                        };
                      }

                      if (call.name === "request_delete_file") {
                        const rel = String(args.relativePath ?? "").trim();
                        const reqRes = requestWorkspaceDelete(rel);
                        if (reqRes.ok && reqRes.pending) {
                          sendJson(clientWs, {
                            type: "pendingDeleteUpdate",
                            pendingDelete: reqRes.pending,
                          });
                        }
                        emitAction("request_delete_file", rel, reqRes.ok, false, reqRes.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: reqRes.ok,
                            requiresConfirmation: true,
                            token: reqRes.pending?.token,
                            relativePath: reqRes.pending?.relativePath,
                            isDirectory: reqRes.pending?.isDirectory,
                            result: reqRes.message,
                          },
                        };
                      }

                      if (call.name === "confirm_delete_file") {
                        const token = String(args.token ?? "").trim();
                        const delRes = await confirmWorkspaceDelete(token);
                        sendJson(clientWs, { type: "pendingDeleteUpdate", pendingDelete: null });
                        emitAction(
                          "confirm_delete_file",
                          delRes.deletedPath || token,
                          delRes.ok,
                          delRes.ok,
                          delRes.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: delRes.ok, result: delRes.message },
                        };
                      }

                      if (call.name === "cancel_delete_file") {
                        const token = args.token ? String(args.token).trim() : undefined;
                        const cancelled = cancelWorkspaceDelete(token);
                        sendJson(clientWs, { type: "pendingDeleteUpdate", pendingDelete: null });
                        return { id: call.id, name: call.name, response: cancelled };
                      }

                      if (call.name === "set_hud_mode") {
                        const rawMode = String(args.mode ?? "standby").trim().toLowerCase();
                        const allowed = new Set([
                          "standby",
                          "files",
                          "tasks",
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

                      if (call.name === "preview_globe_state") {
                        const rawState = String(args.state ?? "live").trim().toLowerCase();
                        const allowedStates = new Set([
                          "standby",
                          "listening",
                          "speaking",
                          "thinking",
                          "live",
                          "clear",
                          "normal",
                        ]);
                        const normalized = allowedStates.has(rawState) ? rawState : "live";
                        const preview =
                          normalized === "clear" || normalized === "normal"
                            ? "live"
                            : normalized;
                        sendJson(clientWs, {
                          type: "command",
                          name: "preview_globe_state",
                          args: { state: preview },
                        });
                        const label =
                          preview === "thinking"
                            ? "emerald green thinking globe with radar scanner"
                            : preview === "speaking"
                            ? "vivid yellow speaking globe"
                            : preview === "listening"
                            ? "deep royal blue listening globe"
                            : preview === "standby"
                            ? "solid bright red still standby globe"
                            : "live real-time state";
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            previewState: preview,
                            result: `Globe preview set to ${label}. No background tasks or extra tokens were triggered.`,
                          },
                        };
                      }

                      if (call.name === "get_dashboard_state") {
                        const state = dashboardSnapshot
                          ? { ...dashboardSnapshot, appVersion: APP_VERSION }
                          : {
                              appVersion: APP_VERSION,
                              note: "No live dashboard snapshot received yet.",
                            };
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            dashboard: state,
                            colorLegend: {
                              standby: "solid bright red (still)",
                              listening: "deep royal blue (rotating)",
                              speaking: "vivid yellow",
                              thinking: "emerald green (radar sweep + orbital rings)",
                            },
                            result: dashboardSnapshot
                              ? `Dashboard is showing HUD mode '${String(dashboardSnapshot.hudMode ?? "standby")}', globe state '${String(dashboardSnapshot.globeVisualState ?? "standby")}'${dashboardSnapshot.globePreview ? ` (previewing ${String(dashboardSnapshot.globePreview)})` : ""}, globe on Screen ${String(dashboardSnapshot.globeScreen ?? 1)}, tasks on Screen ${String(dashboardSnapshot.tasksScreen ?? 2)}, voice ${String(dashboardSnapshot.voiceName ?? currentVoice)}, tokens ${String(dashboardSnapshot.sessionTokens ?? 0)}, CPU ${String(dashboardSnapshot.cpuPercent ?? 0)}%, RAM ${String(dashboardSnapshot.memoryPercent ?? 0)}%, location ${String(dashboardSnapshot.location ?? "Durban, South Africa")}.`
                              : `Running Maverick v${APP_VERSION}. Dashboard snapshot is not yet synced.`,
                          },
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

                      if (call.name === "create_bom_excel") {
                        const title = String(
                          args.title ?? "LM2596 DC-DC Buck Converter (12V to 5V 3A)"
                        ).trim();
                        const filename = String(
                          args.filename ?? "dc_converter_bom"
                        ).trim();
                        const boardQuantity =
                          args.boardQuantity !== undefined ? Number(args.boardQuantity) : 1;
                        const shippingUsd =
                          args.shippingUsd !== undefined ? Number(args.shippingUsd) : 12;
                        const exchangeRateZar =
                          args.exchangeRateZar !== undefined
                            ? Number(args.exchangeRateZar)
                            : undefined;
                        const useSample =
                          Boolean(args.useSampleDcConverter) || !Array.isArray(args.items) || args.items.length === 0;
                        const items: BomLineItem[] = useSample
                          ? SAMPLE_DC_CONVERTER_BOM
                          : (args.items as BomLineItem[])
                              .filter((it) => it && typeof it.description === "string")
                              .map((it, idx) => ({
                                ref: String(it.ref || `P${idx + 1}`),
                                description: String(it.description),
                                mpn: it.mpn ? String(it.mpn) : "",
                                footprint: it.footprint ? String(it.footprint) : "",
                                qtyPerBoard: Math.max(1, Math.round(Number(it.qtyPerBoard) || 1)),
                                unitPriceUsd: Math.max(0, Number(it.unitPriceUsd) || 0),
                              }));

                        const bom = await generateFormattedBomWorkbook({
                          title,
                          filename,
                          boardQuantity,
                          shippingUsd,
                          exchangeRateZar,
                          items,
                        });
                        const opened = await openLocalExcelFile(bom.savedPath);
                        emitAction(
                          "create_bom_excel",
                          bom.filename,
                          opened.ok || !isDesktopModeEnabled(),
                          opened.executed,
                          opened.executed
                            ? `Opened ${bom.filename} (${bom.itemCount} parts, R${bom.grandTotalZar.toFixed(2)} total) in Excel.`
                            : `Created ${bom.filename} (${bom.itemCount} parts, R${bom.grandTotalZar.toFixed(2)} total at R${bom.exchangeRateZar}/USD).`
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: opened.ok || !isDesktopModeEnabled(),
                            executed: opened.executed,
                            filename: bom.filename,
                            savedPath: bom.savedPath,
                            itemCount: bom.itemCount,
                            boardQuantity: bom.boardQuantity,
                            shippingUsd: bom.shippingUsd,
                            exchangeRateZar: bom.exchangeRateZar,
                            rateSource: bom.rateSource,
                            subtotalUsd: bom.subtotalUsd,
                            subtotalZar: bom.subtotalZar,
                            grandTotalUsd: bom.grandTotalUsd,
                            grandTotalZar: bom.grandTotalZar,
                            costPerBoardZar: bom.costPerBoardZar,
                            result: opened.executed
                              ? `Opened formatted Excel BOM "${bom.filename}" with ${bom.itemCount} components, USD to ZAR rate R${bom.exchangeRateZar.toFixed(2)}, and grand total R${bom.grandTotalZar.toFixed(2)} (R${bom.costPerBoardZar.toFixed(2)} per board).`
                              : `Generated formatted Excel BOM "${bom.filename}" (${bom.itemCount} components, grand total R${bom.grandTotalZar.toFixed(2)} at R${bom.exchangeRateZar.toFixed(2)}/USD). Open Maverick Desktop to launch it inside Excel.`,
                          },
                        };
                      }

                      if (call.name === "create_excel_spreadsheet") {
                        const filename = String(args.filename ?? "maverick_bom").trim();
                        const csvContent = String(args.csvContent ?? "").trim();
                        if (!csvContent) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, error: "Spreadsheet content was empty." },
                          };
                        }
                        const parsedItems = parseCsvToBomItems(csvContent);
                        const bom = await generateFormattedBomWorkbook({
                          title: filename.replace(/[_-]+/g, " "),
                          filename,
                          items: parsedItems.length > 0 ? parsedItems : SAMPLE_DC_CONVERTER_BOM,
                        });
                        const opened = await openLocalExcelFile(bom.savedPath);
                        emitAction(
                          "create_excel_spreadsheet",
                          bom.filename,
                          opened.ok || !isDesktopModeEnabled(),
                          opened.executed,
                          opened.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: opened.ok || !isDesktopModeEnabled(),
                            executed: opened.executed,
                            filename: bom.filename,
                            savedPath: bom.savedPath,
                            grandTotalZar: bom.grandTotalZar,
                            result: opened.executed
                              ? `Opened formatted Excel workbook ${bom.filename} (${bom.itemCount} parts, R${bom.grandTotalZar.toFixed(2)} total).`
                              : opened.message,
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
                        if (url) {
                          const tasks = recordGoogleTask({
                            kind: isPdfUrl(url) ? "pdf" : "open",
                            query: url,
                            url,
                            ok: res.ok,
                          });
                          sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        }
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
                  } finally {
                    if (!isClosing && myGen === sessionGeneration) {
                      sendJson(clientWs, {
                        type: "thinking",
                        active: false,
                      });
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

      if (msg.type === "auth") {
        if (verifySessionToken(msg.token)) {
          isWsAuthenticated = true;
          sendJson(clientWs, { type: "authenticated" });
        } else {
          sendJson(clientWs, {
            type: "authRequired",
            message: "Unlock Maverick with your access code first.",
          });
          clientWs.close(4401, "Unauthorized");
        }
        return;
      }

      if (msg.type === "init") {
        if (!isWsAuthenticated) {
          if (verifySessionToken(msg.token)) {
            isWsAuthenticated = true;
          } else {
            sendJson(clientWs, {
              type: "authRequired",
              message: "Unlock Maverick with your access code first.",
            });
            clientWs.close(4401, "Unauthorized");
            return;
          }
        }
        void startLiveSession(msg.voiceName || currentVoice);
        return;
      }

      if (!isWsAuthenticated) {
        sendJson(clientWs, {
          type: "authRequired",
          message: "Access code required.",
        });
        return;
      }

      if (msg.type === "dashboardState") {
        if (msg.state && typeof msg.state === "object" && !Array.isArray(msg.state)) {
          dashboardSnapshot = msg.state;
        }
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
