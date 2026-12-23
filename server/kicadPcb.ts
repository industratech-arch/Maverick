import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EngineeringDesignPlan, PlanPartRole } from "./designPlan.ts";
import type { KicadPlacedPart, KicadProjectState } from "./engineering.ts";
import { getWorkspaceSubdir } from "./workspace.ts";
import { computeFileSha256, recordMutationReceipt } from "./engineeringAudit.ts";
import {
  ensureBoard3dModelsInstalled,
  getCachedInstalled3dModel,
  type Board3dInstallReport,
  type Footprint3dInput,
} from "./kicad3dLibrary.ts";

export type PcbBuildStage = "placement" | "outline" | "polygons" | "routed";
export type PcbSizeMode = "compact" | "standard" | "custom";
export type PcbMountingHoleType = "none" | "m2" | "m2.5" | "m3" | "m4";
export type PcbConnectorPlacement = "opposite_edges" | "same_edge" | "bottom_side";

export interface PcbSplitPlaneConfig {
  leftNet: string;
  rightNet: string;
  /** Split position from left board edge as ratio 0.22..0.78 (auto-computed from real component pad positions if unset!) */
  splitRatio?: number;
}

export interface PcbCustomOutline {
  originX: number;
  originY: number;
  widthMm: number;
  heightMm: number;
  /** Exact raw KiCad Edge.Cuts S-expression lines read from disk so manual user outline edits in KiCad are 100% preserved! */
  rawEdgeCutsSexpr?: string[];
}

export interface PcbComponentOverride {
  ref: string;
  /** Exact world X coordinate on KiCad canvas (mm) — preserves user drags directly in KiCad! */
  absX?: number;
  /** Exact world Y coordinate on KiCad canvas (mm) — preserves user drags directly in KiCad! */
  absY?: number;
  /** Absolute X offset from board left edge (mm), if specified */
  xFromLeftMm?: number;
  /** Absolute Y offset from board top edge (mm), if specified */
  yFromTopMm?: number;
  /** Cumulative relative shift from auto-placed X (mm) */
  dxMm?: number;
  /** Cumulative relative shift from auto-placed Y (mm) */
  dyMm?: number;
  rotation?: number;
  side?: "F.Cu" | "B.Cu";
}

export interface PcbBoardOptions {
  stage: PcbBuildStage;
  sizeMode: PcbSizeMode;
  widthMm?: number;
  heightMm?: number;
  mountingHoles: PcbMountingHoleType;
  connectorPlacement: PcbConnectorPlacement;
  /** Bottom B.Cu copper polygon plane enabled (default true) */
  groundPlane: boolean;
  /** Net name for bottom B.Cu copper polygon plane (default 'GND'; can be VCC e.g. '+5V_OUT', or 'none') */
  bottomPlaneNet?: string;
  /** Top F.Cu copper polygon plane enabled (default true) */
  topCopperPlane: boolean;
  /** Net name for top F.Cu copper polygon plane (defaults to regulated output rail e.g. '+5V_OUT', or 'GND') */
  topPlaneNet?: string;
  /** Optional left/right split copper polygon on F.Cu (e.g. +VIN_PROT left / +5V_OUT right) */
  topSplitPlanes?: PcbSplitPlaneConfig | null;
  /** Optional left/right split copper polygon on B.Cu */
  bottomSplitPlanes?: PcbSplitPlaneConfig | null;
  /** Legacy alias kept compatible with topCopperPlane when net is GND */
  topGroundPlane?: boolean;
  layers: 2 | 4;
  powerTraceWidthMm: number;
  signalTraceWidthMm: number;
  /** Board corner radius in mm (default 0 = crisp 90-deg square production corners!) */
  cornerRadiusMm: number;
  /** Edge border margin around outer component bounds in mm (default 2.0mm snug production border!) */
  boardMarginMm?: number;
  /** Preserved exact user-edited Edge.Cuts outline read from KiCad on disk */
  customOutline?: PcbCustomOutline | null;
  silkscreenTitle?: string;
  /** Custom bottom silkscreen text (B.SilkS, mirrored automatically, multi-line supported with \n or |) */
  bottomSilkscreenText?: string;
  /** Show visible, collision-free component Values on F.SilkS/B.SilkS alongside References (default true!) */
  showValuesOnSilkscreen?: boolean;
  /** Optional copper polygon clearance override in mm */
  zoneClearanceMm?: number;
  /** Optional routing seed offset so user-requested track revisions produce a genuinely alternate route */
  rerouteSeed?: number;
  clearanceMm?: number;
  componentSpacingMm?: number;
  netLayerPreferences?: Record<string, "F.Cu" | "B.Cu" | "auto">;
  netTraceWidthsMm?: Record<string, number>;
  /** Optional list of net names to route FIRST (used by DRC auto-fix & iterative track revision!) */
  priorityNetsFirst?: string[];
  componentOverrides?: Record<string, PcbComponentOverride>;
}

export interface PcbFootprintPad {
  num: string;
  type: "smd" | "thru_hole" | "np_thru_hole";
  shape: "rect" | "roundrect" | "circle" | "oval";
  x: number; // local mm relative to footprint center
  y: number;
  w: number;
  h: number;
  drill?: number;
  netName?: string;
}

export interface PcbPlacedFootprint {
  ref: string;
  value: string;
  mpn?: string;
  footprintName: string;
  role: PlanPartRole | "mounting_hole";
  x: number; // absolute mm on KiCad PCB canvas
  y: number;
  rotation: number;
  side: "F.Cu" | "B.Cu";
  bodyW: number;
  bodyH: number;
  pads: PcbFootprintPad[];
}

export interface PcbTrackSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
  layer: "F.Cu" | "B.Cu";
  netName: string;
}

export interface PcbViaItem {
  x: number;
  y: number;
  size: number;
  drill: number;
  netName: string;
}

export interface PcbCopperZone {
  netName: string;
  layer: "F.Cu" | "B.Cu";
  clearance: number;
  minThickness: number;
  outline: Array<{ x: number; y: number }>;
  filledPolygons: Array<Array<{ x: number; y: number }>>;
}

export interface PcbDrcViolation {
  code:
    | "courtyard_overlap"
    | "edge_clearance"
    | "track_pad_clearance"
    | "track_track_clearance"
    | "via_clearance"
    | "via_too_small"
    | "via_under_rated"
    | "unrouted_net";
  severity: "error" | "warning";
  message: string;
  layer?: string;
  netName?: string;
  refs?: string[];
  x?: number;
  y?: number;
}

export interface PcbDrcReport {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  unroutedCount: number;
  passesRun: number;
  violations: PcbDrcViolation[];
}

export interface PcbBoardState {
  id: string;
  slug: string;
  projectName: string;
  title: string;
  rev: string;
  projectDir: string;
  pcbPath: string;
  proPath: string;
  schPath: string;
  stage: PcbBuildStage;
  originX: number;
  originY: number;
  widthMm: number;
  heightMm: number;
  options: PcbBoardOptions;
  nets: Array<{ id: number; name: string }>;
  footprints: PcbPlacedFootprint[];
  tracks: PcbTrackSegment[];
  vias: PcbViaItem[];
  zones: PcbCopperZone[];
  drc: PcbDrcReport;
  createdAt: number;
  updatedAt: number;
}

export interface PcbModifyRequest {
  stage?: PcbBuildStage;
  sizeMode?: PcbSizeMode;
  widthMm?: number;
  heightMm?: number;
  deltaWidthMm?: number;
  deltaHeightMm?: number;
  mountingHoles?: PcbMountingHoleType;
  connectorPlacement?: PcbConnectorPlacement;
  groundPlane?: boolean;
  bottomPlaneNet?: string;
  topCopperPlane?: boolean;
  topPlaneNet?: string;
  topSplitPlanes?: PcbSplitPlaneConfig | null;
  bottomSplitPlanes?: PcbSplitPlaneConfig | null;
  topGroundPlane?: boolean;
  layers?: 2 | 4;
  powerTraceWidthMm?: number;
  signalTraceWidthMm?: number;
  cornerRadiusMm?: number;
  boardMarginMm?: number;
  customOutline?: PcbCustomOutline | null;
  clearanceMm?: number;
  zoneClearanceMm?: number;
  componentSpacingMm?: number;
  silkscreenTitle?: string;
  bottomSilkscreenText?: string;
  showValuesOnSilkscreen?: boolean;
  swapTopSplit?: boolean;
  swapBottomSplit?: boolean;
  topSplitRatio?: number;
  bottomSplitRatio?: number;
  rerouteSeed?: number;
  moveComponents?: Array<{
    ref: string;
    xFromLeftMm?: number;
    yFromTopMm?: number;
    dxMm?: number;
    dyMm?: number;
    rotation?: number;
    side?: "F.Cu" | "B.Cu";
  }>;
  netLayerPreferences?: Record<string, "F.Cu" | "B.Cu" | "auto">;
  netTraceWidthsMm?: Record<string, number>;
  priorityNetsFirst?: string[];
  resetOverrides?: boolean;
}

export interface PcbModifyDiff {
  anyChanged: boolean;
  outlineChanged: boolean;
  zonesChanged: boolean;
  tracksChanged: boolean;
  footprintsChanged: boolean;
  silkscreenChanged: boolean;
  details: string[];
}

/** Hard production rule: NO via (through-hole) pad may ever be smaller than 0.7mm! */
export const MIN_PRODUCTION_VIA_SIZE_MM = 0.7;

/**
 * Current- and track-matched via sizing rule:
 * - Hard manufacturing minimum: outer via pad >= 0.7mm, drill >= 0.35mm.
 * - Control / small signal tracks (<= 0.45mm): compact 0.7mm–0.8mm via pad, 0.35mm–0.4mm drill.
 * - Power / 1A+ tracks & power GND return vias: big track = big through-hole!
 *   Scales with traceWidthMm (e.g. 1.0mm 1A track -> 1.3mm via pad / 0.65mm drill;
 *   0.9mm track -> 1.2mm pad / 0.6mm drill; 1.4mm heavy track -> 1.75mm pad / 0.85mm drill).
 */
export function getTrackMatchedViaSpec(
  traceWidthMm: number,
  isPowerNet: boolean
): { size: number; drill: number } {
  const w = Math.max(0.2, traceWidthMm);
  if (!isPowerNet && w <= 0.45) {
    const size = Math.max(MIN_PRODUCTION_VIA_SIZE_MM, rMm(w + 0.38));
    const drill = Math.max(0.35, Math.min(rMm(size - 0.32), rMm(size * 0.5)));
    return { size: rMm(size), drill: rMm(drill) };
  }
  const size = Math.max(1.1, rMm(w + 0.3));
  const drill = Math.max(0.6, Math.min(rMm(size - 0.38), rMm(w * 0.65)));
  return {
    size: rMm(Math.max(MIN_PRODUCTION_VIA_SIZE_MM, size)),
    drill: rMm(Math.max(0.35, drill)),
  };
}

const DEFAULT_PCB_OPTIONS: PcbBoardOptions = {
  stage: "placement",
  sizeMode: "compact",
  mountingHoles: "none",
  connectorPlacement: "opposite_edges",
  groundPlane: true,
  bottomPlaneNet: "GND",
  topCopperPlane: true,
  topPlaneNet: "GND", // safe default dual-GND; Stage 3 always confirms user choice!
  topSplitPlanes: null,
  bottomSplitPlanes: null,
  layers: 2,
  powerTraceWidthMm: 1.0, // Full 1A-rated copper track width (never shrunk to 0.5mm!)
  signalTraceWidthMm: 0.32,
  cornerRadiusMm: 0, // ALWAYS square corners for production unless explicitly requested!
  boardMarginMm: 2.0, // Snug 2.0mm production border determined strictly by components (ZERO silkscreen padding!)
  customOutline: null,
  clearanceMm: 0.25,
  componentSpacingMm: 1.8,
};

function rMm(v: number): number {
  return Math.round(v * 100) / 100;
}

function escapeSexpr(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getActivePcbStatePath(): string {
  const dir = getWorkspaceSubdir("KiCad");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, ".maverick_active_pcb.json");
}

export function saveActivePcbBoard(state: PcbBoardState): void {
  try {
    fs.writeFileSync(getActivePcbStatePath(), JSON.stringify(state, null, 2), "utf8");
  } catch {
    // Non-fatal.
  }
}

export function getActivePcbBoard(): PcbBoardState | null {
  try {
    const p = getActivePcbStatePath();
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as PcbBoardState;
    if (!parsed || !parsed.pcbPath || !fs.existsSync(parsed.pcbPath)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Generates practical, engineer-grade PCB planning questions for Maverick to ask
 * BEFORE starting Stage 1 (Open-Plane Component Placement).
 */
export function getPcbPlanningQuestions(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null
): {
  partCount: number;
  estimatedCompactSizeMm: { width: number; height: number };
  questions: string[];
  recommendedDefaults: PcbBoardOptions;
} {
  const realParts = project.parts.filter((p) => !p.lib.startsWith("power:"));
  const isTht =
    plan?.specs.packagePreference === "THT" ||
    realParts.some((p) => /_THT:/i.test(p.footprint) && !/TerminalBlock/i.test(p.footprint));
  const estW = isTht ? 66 : 56;
  const estH = isTht ? 46 : 38;

  const questions = [
    `Workflow & size: I will place all components first on an open plane (~${estW} x ${estH} mm tight 2D cluster) so you can inspect and tweak placement before I wrap the board outline around them — or do you have fixed enclosure dimensions in mm?`,
    "Mounting holes: Do you want 4 corner mounting holes (e.g. M3 3.2 mm, M2.5) or none?",
    "Connector placement: Do you want J1 (input) and J2 (output) on opposite edges (left & right), both on the same edge, or mounted on the underside (bottom)?",
    "Copper planes for routing: Once placement is approved, are you happy with a solid VCC (+5V) copper plane on the top layer and a solid GND copper plane on the bottom layer with 45-degree two-layer routing?",
  ];

  return {
    partCount: realParts.length,
    estimatedCompactSizeMm: { width: estW, height: estH },
    questions,
    recommendedDefaults: { ...DEFAULT_PCB_OPTIONS },
  };
}

function inferRoleForPart(
  part: KicadPlacedPart,
  plan: EngineeringDesignPlan | null
): PlanPartRole {
  const fromPlan = plan?.parts.find(
    (pp) => pp.ref.toUpperCase() === part.ref.toUpperCase()
  );
  if (fromPlan) return fromPlan.role;

  const ref = part.ref.toUpperCase();
  const hint = `${part.lib} ${part.value} ${part.footprint} ${part.notes || ""}`.toLowerCase();
  if (ref === "J1" || (ref.startsWith("J") && /vin|in/.test(hint))) return "input_conn";
  if (ref === "J2" || (ref.startsWith("J") && /vout|out/.test(hint))) return "output_conn";
  if (ref.startsWith("F") || /fuse|pptc/.test(hint)) return "fuse";
  if (ref.startsWith("U") || /regulator|buck|lm2596|xl1509|tps|7805/.test(hint)) return "buck_ic";
  if (ref.startsWith("L") || /inductor|uh|mh/.test(hint)) return "inductor";
  if (/tvs|smbj/.test(hint)) return "tvs";
  if (/schottky|ss34|ss36|1n58/.test(hint)) return "diode_catch";
  if (/led/.test(hint)) return "status_led";
  if (ref === "C1") return "input_cap_bulk";
  if (ref === "C2") return "input_cap_ceramic";
  if (ref === "C3") return "output_cap_bulk";
  if (ref === "C4") return "output_cap_ceramic";
  if (ref === "R1" && /led|1k|330|470/.test(hint)) return "led_resistor";
  if (ref === "R1") return "feedback_r_top";
  if (ref === "R2") return "feedback_r_bot";
  if (ref === "R3") return "led_resistor";
  return "generic";
}

function buildFootprintGeometry(
  part: KicadPlacedPart,
  role: PlanPartRole
): {
  footprintName: string;
  bodyW: number;
  bodyH: number;
  pads: PcbFootprintPad[];
} {
  const fp = (part.footprint || "").trim();
  const fpLower = fp.toLowerCase();
  const isTht =
    fpLower.includes("_tht:") ||
    fpLower.includes("terminalblock") ||
    fpLower.includes("pinheader") ||
    fpLower.includes("axial") ||
    fpLower.includes("radial") ||
    fpLower.includes("to-220") ||
    fpLower.includes("do-201");

  // 0. Heatsinks (built-in finned or TO-220 clip-on)
  if (fpLower.includes("heatsink") || /^hs\d+/i.test(part.ref) || part.lib.startsWith("Mechanical:Heatsink")) {
    const isTo220Hs = /to-?220|sk104|35x13/i.test(`${fp} ${part.value}`);
    return {
      footprintName:
        fp ||
        (isTo220Hs
          ? "Heatsink:Heatsink_Fischer_SK104-STC-STIC_35x13mm_2xDrill2.5mm"
          : "Heatsink:Heatsink_14x14mm_ThermalPad"),
      bodyW: isTo220Hs ? 15.0 : 14.0,
      bodyH: isTo220Hs ? 10.5 : 14.0,
      pads: isTo220Hs
        ? [
            { num: "1", type: "thru_hole", shape: "circle", x: -5.0, y: 0, w: 3.2, h: 3.2, drill: 2.2 },
            { num: "2", type: "thru_hole", shape: "circle", x: 5.0, y: 0, w: 3.2, h: 3.2, drill: 2.2 },
          ]
        : [{ num: "1", type: "smd", shape: "rect", x: 0, y: 0, w: 11.0, h: 11.0 }],
    };
  }

  if (
    role === "input_conn" ||
    role === "output_conn" ||
    fpLower.includes("terminalblock") ||
    fpLower.includes("pinheader") ||
    fpLower.includes("jst") ||
    fpLower.includes("barreljack") ||
    part.lib.startsWith("Connector:")
  ) {
    // CRITICAL BUG FIX: Trust EXPLICIT footprint string FIRST!
    // Never let stale `part.notes` (e.g. "5.08mm screw terminal" from before replacement)
    // override an explicit `PinHeader_1x02_P2.54mm` footprint!
    const primaryText = `${fp} ${part.value || ""} ${part.lib || ""}`.toLowerCase();
    const fallbackText = `${primaryText} ${part.notes || ""}`.toLowerCase();
    const pinMatch =
      primaryText.match(/1x0?(\d+)|\b(\d+)\s*[-]?\s*(?:pin|way|pos)\b|bornier-(\d+)/) ||
      fallbackText.match(/1x0?(\d+)|\b(\d+)\s*[-]?\s*(?:pin|way|pos)\b|bornier-(\d+)/);
    const pinCount = Math.max(
      2,
      Math.min(16, Number(pinMatch?.[1] || pinMatch?.[2] || pinMatch?.[3] || 2) || 2)
    );
    const pinPad = String(pinCount).padStart(2, "0");

    const explicitPinHeader =
      fpLower.includes("pinheader") ||
      fpLower.includes("pinsocket") ||
      fpLower.includes("p2.54mm");
    const explicitJst = fpLower.includes("jst");
    const explicitBarrel = fpLower.includes("barreljack") || fpLower.includes("barrel");
    const explicitTerminal = fpLower.includes("terminalblock") || fpLower.includes("bornier");

    // 1. Single-inline 2.54mm Pin Header (e.g. PinHeader_1x02_P2.54mm_Vertical)
    if (
      explicitPinHeader ||
      (!explicitTerminal &&
        !explicitJst &&
        !explicitBarrel &&
        /\b(pin\s*header|pinheader|single\s*inline|inline\s*header|sil|header|2\.54)\b/.test(primaryText))
    ) {
      const orient = /\b(horizontal|right\s*angle|angled)\b/.test(primaryText) ? "Horizontal" : "Vertical";
      const pitch = 2.54;
      const pads: PcbFootprintPad[] = [];
      for (let i = 0; i < pinCount; i++) {
        pads.push({
          num: String(i + 1),
          type: "thru_hole",
          shape: i === 0 ? "rect" : "circle",
          x: 0,
          y: rMm((i - (pinCount - 1) / 2) * pitch),
          w: 1.7,
          h: 1.7,
          drill: 1.0,
        });
      }
      return {
        footprintName: fpLower.includes("pinheader")
          ? fp
          : `Connector_PinHeader_2.54mm:PinHeader_1x${pinPad}_P2.54mm_${orient}`,
        bodyW: 2.54,
        bodyH: rMm(pinCount * pitch),
        pads,
      };
    }

    // 2. JST XH (2.50mm) or JST PH (2.00mm)
    if (explicitJst || (!explicitTerminal && !explicitBarrel && /\bjst\b|\bxh\b|\bph\b/.test(primaryText))) {
      const isPh = /\bph\b|2\.00?mm/.test(primaryText);
      const pitch = isPh ? 2.0 : 2.5;
      const pads: PcbFootprintPad[] = [];
      for (let i = 0; i < pinCount; i++) {
        pads.push({
          num: String(i + 1),
          type: "thru_hole",
          shape: i === 0 ? "rect" : "circle",
          x: 0,
          y: rMm((i - (pinCount - 1) / 2) * pitch),
          w: isPh ? 1.45 : 1.7,
          h: isPh ? 1.45 : 1.7,
          drill: isPh ? 0.75 : 0.9,
        });
      }
      return {
        footprintName:
          fpLower.includes("jst")
            ? fp
            : isPh
            ? `Connector_JST:JST_PH_B${pinCount}B-PH-K_1x${pinPad}_P2.00mm_Vertical`
            : `Connector_JST:JST_XH_B${pinCount}B-XH-A_1x${pinPad}_P2.50mm_Vertical`,
        bodyW: isPh ? 4.5 : 5.75,
        bodyH: rMm(pinCount * pitch + 2.4),
        pads,
      };
    }

    // 3. Barrel Jack
    if (explicitBarrel || (!explicitTerminal && /\bbarrel\b/.test(primaryText))) {
      return {
        footprintName: fp || "Connector_BarrelJack:BarrelJack_Horizontal",
        bodyW: 9.0,
        bodyH: 14.4,
        pads: [
          { num: "1", type: "thru_hole", shape: "rect", x: 0, y: -4.5, w: 2.6, h: 2.6, drill: 1.4 },
          { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 1.5, w: 2.6, h: 2.6, drill: 1.4 },
        ],
      };
    }

    // 4. Compact 3.50mm / 3.81mm Terminal Block
    if (/\b3\.5\b|\b3\.81\b|p3\.50mm|p3\.81mm/.test(primaryText)) {
      const pitch = /\b3\.81\b/.test(primaryText) ? 3.81 : 3.5;
      const pads: PcbFootprintPad[] = [];
      for (let i = 0; i < pinCount; i++) {
        pads.push({
          num: String(i + 1),
          type: "thru_hole",
          shape: i === 0 ? "rect" : "circle",
          x: 0,
          y: rMm((i - (pinCount - 1) / 2) * pitch),
          w: 2.2,
          h: 2.2,
          drill: 1.1,
        });
      }
      return {
        footprintName:
          fp || `TerminalBlock_Phoenix:TerminalBlock_Phoenix_MC-1,5-${pinCount}-G-3.5_1x${pinPad}_P3.50mm_Horizontal`,
        bodyW: 6.5,
        bodyH: rMm(pinCount * pitch),
        pads,
      };
    }

    // 5. Standard 5.08mm Screw Terminal Block
    const pitch = 5.08;
    const pads: PcbFootprintPad[] = [];
    for (let i = 0; i < pinCount; i++) {
      pads.push({
        num: String(i + 1),
        type: "thru_hole",
        shape: i === 0 ? "rect" : "circle",
        x: 0,
        y: rMm((i - (pinCount - 1) / 2) * pitch),
        w: 2.5,
        h: 2.5,
        drill: 1.3,
      });
    }
    return {
      footprintName: fp || `TerminalBlock:TerminalBlock_bornier-${pinCount}_P5.08mm`,
      bodyW: 7.6,
      bodyH: rMm(pinCount * pitch),
      pads,
    };
  }

  // Complex multi-pin IC packages (LQFP/QFP/QFN/DIP) for larger multi-component boards
  if (fpLower.includes("lqfp") || fpLower.includes("tqfp") || fpLower.includes("qfn")) {
    const pinM = fpLower.match(/(?:lqfp|tqfp|qfn)-(\d+)/);
    const totalPins = Math.max(16, Math.min(64, Number(pinM?.[1] || 32) || 32));
    const perSide = Math.max(4, Math.floor(totalPins / 4));
    const pitch = totalPins >= 48 ? 0.5 : 0.8;
    const sideLen = rMm(Math.max(5.0, perSide * pitch + 2.0));
    const padEdge = rMm(sideLen / 2 + 0.6);
    const pads: PcbFootprintPad[] = [];
    let pNum = 1;
    // Left side (top to bottom)
    for (let i = 0; i < perSide; i++) {
      pads.push({ num: String(pNum++), type: "smd", shape: "roundrect", x: -padEdge, y: rMm((i - (perSide - 1) / 2) * pitch), w: 1.2, h: Math.max(0.28, pitch * 0.55) });
    }
    // Bottom side (left to right)
    for (let i = 0; i < perSide; i++) {
      pads.push({ num: String(pNum++), type: "smd", shape: "roundrect", x: rMm((i - (perSide - 1) / 2) * pitch), y: padEdge, w: Math.max(0.28, pitch * 0.55), h: 1.2 });
    }
    // Right side (bottom to top)
    for (let i = 0; i < perSide; i++) {
      pads.push({ num: String(pNum++), type: "smd", shape: "roundrect", x: padEdge, y: rMm(((perSide - 1) / 2 - i) * pitch), w: 1.2, h: Math.max(0.28, pitch * 0.55) });
    }
    // Top side (right to left)
    for (let i = 0; i < perSide; i++) {
      pads.push({ num: String(pNum++), type: "smd", shape: "roundrect", x: rMm(((perSide - 1) / 2 - i) * pitch), y: -padEdge, w: Math.max(0.28, pitch * 0.55), h: 1.2 });
    }
    return {
      footprintName: fp,
      bodyW: rMm(sideLen + 2.2),
      bodyH: rMm(sideLen + 2.2),
      pads,
    };
  }

  if (fpLower.includes("dip-")) {
    const pinM = fpLower.match(/dip-(\d+)/);
    const totalPins = Math.max(4, Math.min(40, Number(pinM?.[1] || 8) || 8));
    const perSide = Math.ceil(totalPins / 2);
    const rowSpan = totalPins >= 24 ? 15.24 : 7.62;
    const pads: PcbFootprintPad[] = [];
    for (let i = 0; i < perSide; i++) {
      pads.push({
        num: String(i + 1),
        type: "thru_hole",
        shape: i === 0 ? "rect" : "circle",
        x: rMm(-rowSpan / 2),
        y: rMm((i - (perSide - 1) / 2) * 2.54),
        w: 1.6,
        h: 1.6,
        drill: 0.85,
      });
    }
    for (let i = 0; i < perSide; i++) {
      pads.push({
        num: String(totalPins - i),
        type: "thru_hole",
        shape: "circle",
        x: rMm(rowSpan / 2),
        y: rMm((i - (perSide - 1) / 2) * 2.54),
        w: 1.6,
        h: 1.6,
        drill: 0.85,
      });
    }
    return {
      footprintName: fp,
      bodyW: rMm(rowSpan + 2.2),
      bodyH: rMm(perSide * 2.54 + 1.0),
      pads,
    };
  }

  // RF / MCU Modules (ESP32-WROOM-32, ESP-12, LoRa, etc.)
  if (fpLower.includes("esp32") || fpLower.includes("rf_module") || part.lib.startsWith("RF_Module:")) {
    const customPinNums =
      part.pins && part.pins.length > 0
        ? part.pins.map((p) => p.num)
        : ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"];
    const perSide = Math.max(3, Math.ceil(customPinNums.length / 2));
    const pitch = 1.27;
    const pads: PcbFootprintPad[] = [];
    customPinNums.forEach((pNum, idx) => {
      const isLeft = idx < perSide;
      const row = isLeft ? idx : idx - perSide;
      const py = rMm((row - (perSide - 1) / 2) * pitch + 2.5);
      pads.push({
        num: String(pNum),
        type: "smd",
        shape: "roundrect",
        x: isLeft ? -8.9 : 8.9,
        y: py,
        w: 1.6,
        h: 0.85,
      });
    });
    return {
      footprintName: fp || "RF_Module:ESP32-WROOM-32",
      bodyW: 19.6,
      bodyH: 25.8,
      pads,
    };
  }

  // SPDT Power Relay (Songle SRD / Sanyou Form-C 5-pin THT)
  if (fpLower.includes("relay") || part.lib.startsWith("Relay:") || part.ref.toUpperCase().startsWith("K")) {
    return {
      footprintName: fp || "Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C",
      bodyW: 19.2,
      bodyH: 15.6,
      pads: [
        { num: "1", type: "thru_hole", shape: "rect", x: -6.1, y: -6.0, w: 2.2, h: 2.2, drill: 1.2 }, // Coil A1
        { num: "2", type: "thru_hole", shape: "circle", x: -6.1, y: 6.0, w: 2.2, h: 2.2, drill: 1.2 }, // Coil A2
        { num: "4", type: "thru_hole", shape: "circle", x: -8.1, y: 0, w: 2.4, h: 2.4, drill: 1.3 }, // COM
        { num: "3", type: "thru_hole", shape: "circle", x: 6.1, y: -6.0, w: 2.4, h: 2.4, drill: 1.3 }, // NO
        { num: "5", type: "thru_hole", shape: "circle", x: 6.1, y: 6.0, w: 2.4, h: 2.4, drill: 1.3 }, // NC
      ],
    };
  }

  // USB-C / Micro-USB Receptacle
  if (fpLower.includes("usb")) {
    const pinNums =
      part.pins && part.pins.length > 0
        ? part.pins.map((p) => p.num)
        : ["1", "2", "3", "4", "5", "6"];
    const pitch = 0.8;
    const pads: PcbFootprintPad[] = pinNums.map((num, idx) => ({
      num: String(num),
      type: "smd",
      shape: "roundrect",
      x: rMm((idx - (pinNums.length - 1) / 2) * pitch),
      y: -3.2,
      w: 0.45,
      h: 1.4,
    }));
    return {
      footprintName: fp || "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12",
      bodyW: 9.4,
      bodyH: 7.6,
      pads,
    };
  }

  // Crystal Oscillator (SMD 3225 or THT HC-49)
  if (fpLower.includes("crystal") || part.lib === "Device:Crystal" || part.ref.toUpperCase().startsWith("Y")) {
    if (isTht || fpLower.includes("hc49")) {
      return {
        footprintName: fp || "Crystal:Crystal_HC49-4H_Vertical",
        bodyW: 11.4,
        bodyH: 4.8,
        pads: [
          { num: "1", type: "thru_hole", shape: "circle", x: -2.44, y: 0, w: 1.6, h: 1.6, drill: 0.8 },
          { num: "2", type: "thru_hole", shape: "circle", x: 2.44, y: 0, w: 1.6, h: 1.6, drill: 0.8 },
        ],
      };
    }
    return {
      footprintName: fp || "Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm",
      bodyW: 3.6,
      bodyH: 3.0,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -1.1, y: 0.8, w: 1.0, h: 0.9 },
        { num: "2", type: "smd", shape: "roundrect", x: 1.1, y: 0.8, w: 1.0, h: 0.9 },
        { num: "3", type: "smd", shape: "roundrect", x: 1.1, y: -0.8, w: 1.0, h: 0.9 },
        { num: "4", type: "smd", shape: "roundrect", x: -1.1, y: -0.8, w: 1.0, h: 0.9 },
      ],
    };
  }

  // Tactile Pushbutton Switch
  if (fpLower.includes("sw_") || fpLower.includes("button_switch") || part.lib.startsWith("Switch:")) {
    return {
      footprintName: fp || "Button_Switch_SMD:SW_SPST_CK_RS282G05A3",
      bodyW: 6.4,
      bodyH: 6.4,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -3.2, y: -2.25, w: 1.4, h: 1.1 },
        { num: "2", type: "smd", shape: "roundrect", x: 3.2, y: -2.25, w: 1.4, h: 1.1 },
        { num: "1", type: "smd", shape: "roundrect", x: -3.2, y: 2.25, w: 1.4, h: 1.1 },
        { num: "2", type: "smd", shape: "roundrect", x: 3.2, y: 2.25, w: 1.4, h: 1.1 },
      ],
    };
  }

  // SOT-223 (AMS1117 / LDOs / Medium-power MOSFETs)
  if (fpLower.includes("sot-223")) {
    return {
      footprintName: fp || "Package_TO_SOT_SMD:SOT-223-3_TabPin2",
      bodyW: 7.2,
      bodyH: 7.4,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -2.3, y: 3.1, w: 1.05, h: 1.6 },
        { num: "2", type: "smd", shape: "roundrect", x: 0, y: 3.1, w: 1.05, h: 1.6 },
        { num: "3", type: "smd", shape: "roundrect", x: 2.3, y: 3.1, w: 1.05, h: 1.6 },
        { num: "2", type: "smd", shape: "rect", x: 0, y: -3.1, w: 3.3, h: 1.8 },
      ],
    };
  }

  // TO-252 / DPAK Power SMD Transistor / Regulator
  if (fpLower.includes("to-252") || fpLower.includes("dpak")) {
    return {
      footprintName: fp || "Package_TO_SOT_SMD:TO-252-2",
      bodyW: 7.2,
      bodyH: 10.6,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -2.28, y: 4.5, w: 1.2, h: 2.2 },
        { num: "3", type: "smd", shape: "roundrect", x: 2.28, y: 4.5, w: 1.2, h: 2.2 },
        { num: "2", type: "smd", shape: "rect", x: 0, y: -1.8, w: 5.8, h: 5.8 },
      ],
    };
  }

  // SOT-23 (3-pin SMD BJT / MOSFET) — check AFTER SOT-23-6!
  if (fpLower.includes("sot-23") && !fpLower.includes("sot-23-5") && !fpLower.includes("sot-23-6")) {
    return {
      footprintName: fp || "Package_TO_SOT_SMD:SOT-23",
      bodyW: 3.2,
      bodyH: 3.0,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -0.95, y: 1.1, w: 0.8, h: 1.0 },
        { num: "2", type: "smd", shape: "roundrect", x: 0.95, y: 1.1, w: 0.8, h: 1.0 },
        { num: "3", type: "smd", shape: "roundrect", x: 0, y: -1.1, w: 0.8, h: 1.0 },
      ],
    };
  }

  // TO-92 (3-pin THT BJT / small-signal transistor)
  if (fpLower.includes("to-92") || (part.lib.startsWith("Transistor_") && isTht && !fpLower.includes("to-220"))) {
    return {
      footprintName: fp || "Package_TO_SOT_THT:TO-92_Inline",
      bodyW: 5.2,
      bodyH: 4.2,
      pads: [
        { num: "1", type: "thru_hole", shape: "rect", x: -1.27, y: 0, w: 1.2, h: 1.2, drill: 0.7 },
        { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 0, w: 1.2, h: 1.2, drill: 0.7 },
        { num: "3", type: "thru_hole", shape: "circle", x: 1.27, y: 0, w: 1.2, h: 1.2, drill: 0.7 },
      ],
    };
  }

  // Generic TO-220 3-pin THT (MOSFETs, BJTs, Triacs, Linear Regulators)
  if (fpLower.includes("to-220") && role !== "buck_ic") {
    return {
      footprintName: fp || "Package_TO_SOT_THT:TO-220-3_Vertical",
      bodyW: 10.4,
      bodyH: 4.8,
      pads: [
        { num: "1", type: "thru_hole", shape: "rect", x: -2.54, y: 0, w: 1.9, h: 1.9, drill: 1.0 },
        { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 0, w: 1.9, h: 1.9, drill: 1.0 },
        { num: "3", type: "thru_hole", shape: "circle", x: 2.54, y: 0, w: 1.9, h: 1.9, drill: 1.0 },
      ],
    };
  }

  // Generic SOIC / TSSOP / SSOP / MSOP ICs (8..28 pins with standard sequential pinout 1..N)
  if (
    role !== "buck_ic" &&
    (fpLower.includes("soic-") ||
      fpLower.includes("sop-") ||
      fpLower.includes("tssop-") ||
      fpLower.includes("ssop-") ||
      fpLower.includes("msop-"))
  ) {
    const pinM = fpLower.match(/(?:soic|tssop|ssop|msop|sop)-(\d+)/);
    const totalPins = Math.max(8, Math.min(28, Number(pinM?.[1] || 8) || 8));
    const perSide = Math.ceil(totalPins / 2);
    const isFine = fpLower.includes("tssop") || fpLower.includes("ssop") || fpLower.includes("msop");
    const pitch = isFine ? 0.65 : 1.27;
    const xPad = isFine ? 2.8 : 2.7;
    const padW = isFine ? 1.4 : 1.75;
    const padH = isFine ? 0.42 : 0.6;
    const pads: PcbFootprintPad[] = [];
    for (let i = 0; i < perSide; i++) {
      pads.push({
        num: String(i + 1),
        type: "smd",
        shape: "roundrect",
        x: -xPad,
        y: rMm((i - (perSide - 1) / 2) * pitch),
        w: padW,
        h: padH,
      });
    }
    for (let i = 0; i < perSide; i++) {
      pads.push({
        num: String(totalPins - i),
        type: "smd",
        shape: "roundrect",
        x: xPad,
        y: rMm((i - (perSide - 1) / 2) * pitch),
        w: padW,
        h: padH,
      });
    }
    return {
      footprintName: fp,
      bodyW: rMm(xPad * 2 + padW + 0.6),
      bodyH: rMm(perSide * pitch + 1.2),
      pads,
    };
  }

  if (role === "buck_ic" || part.lib.startsWith("Regulator_")) {
    if (fpLower.includes("to-263") || /lm2596/i.test(`${part.value} ${part.mpn || ""}`)) {
      return {
        footprintName: fp || "Package_TO_SOT_SMD:TO-263-5_TabPin3",
        bodyW: 10.6,
        bodyH: 14.5,
        pads: [
          { num: "1", type: "smd", shape: "roundrect", x: -3.4, y: 6.2, w: 1.0, h: 2.4 },
          { num: "2", type: "smd", shape: "roundrect", x: -1.7, y: 6.2, w: 1.0, h: 2.4 },
          { num: "3", type: "smd", shape: "roundrect", x: 0, y: 6.2, w: 1.0, h: 2.4 },
          { num: "4", type: "smd", shape: "roundrect", x: 1.7, y: 6.2, w: 1.0, h: 2.4 },
          { num: "5", type: "smd", shape: "roundrect", x: 3.4, y: 6.2, w: 1.0, h: 2.4 },
          { num: "3", type: "smd", shape: "rect", x: 0, y: -2.6, w: 10.2, h: 8.0 },
        ],
      };
    }
    if (fpLower.includes("to-220") || /7805/i.test(`${part.value} ${part.mpn || ""}`)) {
      return {
        footprintName: fp || "Package_TO_SOT_THT:TO-220-3_Vertical",
        bodyW: 10.2,
        bodyH: 4.8,
        pads: [
          { num: "1", type: "thru_hole", shape: "rect", x: -2.54, y: 0, w: 1.9, h: 1.9, drill: 1.0 },
          { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 0, w: 1.9, h: 1.9, drill: 1.0 },
          { num: "3", type: "thru_hole", shape: "circle", x: 2.54, y: 0, w: 1.9, h: 1.9, drill: 1.0 },
        ],
      };
    }
    if (fpLower.includes("sot-23-6") || /tps54302/i.test(`${part.value} ${part.mpn || ""}`)) {
      return {
        footprintName: fp || "Package_TO_SOT_SMD:SOT-23-6",
        bodyW: 3.8,
        bodyH: 3.2,
        pads: [
          { num: "3", type: "smd", shape: "roundrect", x: -1.35, y: -0.95, w: 1.0, h: 0.55 },
          { num: "2", type: "smd", shape: "roundrect", x: -1.35, y: 0, w: 1.0, h: 0.55 },
          { num: "1", type: "smd", shape: "roundrect", x: -1.35, y: 0.95, w: 1.0, h: 0.55 },
          { num: "4", type: "smd", shape: "roundrect", x: 1.35, y: 0.95, w: 1.0, h: 0.55 },
          { num: "5", type: "smd", shape: "roundrect", x: 1.35, y: 0, w: 1.0, h: 0.55 },
          { num: "6", type: "smd", shape: "roundrect", x: 1.35, y: -0.95, w: 1.0, h: 0.55 },
        ],
      };
    }
    // SOIC-8 (XL1509-5.0E1)
    return {
      footprintName: fp || "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
      bodyW: 6.8,
      bodyH: 5.4,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -2.5, y: -1.905, w: 1.75, h: 0.58 },
        { num: "2", type: "smd", shape: "roundrect", x: -2.5, y: -0.635, w: 1.75, h: 0.58 },
        { num: "4", type: "smd", shape: "roundrect", x: -2.5, y: 0.635, w: 1.75, h: 0.58 },
        { num: "5", type: "smd", shape: "roundrect", x: -2.5, y: 1.905, w: 1.75, h: 0.58 },
        { num: "3", type: "smd", shape: "roundrect", x: 2.5, y: 1.905, w: 1.75, h: 0.58 },
        { num: "3", type: "smd", shape: "roundrect", x: 2.5, y: 0.635, w: 1.75, h: 0.58 },
        { num: "3", type: "smd", shape: "roundrect", x: 2.5, y: -0.635, w: 1.75, h: 0.58 },
        { num: "3", type: "smd", shape: "roundrect", x: 2.5, y: -1.905, w: 1.75, h: 0.58 },
      ],
    };
  }

  if (role === "inductor" || part.lib === "Device:L" || part.lib === "Device:L_H") {
    if (isTht) {
      return {
        footprintName: fp || "Inductor_THT:L_Radial_D10.0mm_P5.00mm",
        bodyW: 10.4,
        bodyH: 10.4,
        pads: [
          { num: "1", type: "thru_hole", shape: "circle", x: -2.5, y: 0, w: 2.2, h: 2.2, drill: 1.1 },
          { num: "2", type: "thru_hole", shape: "circle", x: 2.5, y: 0, w: 2.2, h: 2.2, drill: 1.1 },
        ],
      };
    }
    return {
      footprintName: fp || "Inductor_SMD:L_12x12mm_H6mm",
      bodyW: 12.4,
      bodyH: 12.4,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -4.5, y: 0, w: 3.0, h: 5.0 },
        { num: "2", type: "smd", shape: "roundrect", x: 4.5, y: 0, w: 3.0, h: 5.0 },
      ],
    };
  }

  if (
    role === "tvs" ||
    role === "diode_catch" ||
    part.lib.includes("D_Schottky") ||
    part.lib.includes("D_TVS") ||
    part.lib === "Device:D"
  ) {
    if (isTht) {
      return {
        footprintName: fp || "Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal",
        bodyW: 5.4,
        bodyH: 11.4,
        pads: [
          { num: "1", type: "thru_hole", shape: "rect", x: 0, y: -4.5, w: 2.0, h: 2.0, drill: 1.0 },
          { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 4.5, w: 2.0, h: 2.0, drill: 1.0 },
        ],
      };
    }
    if (fpLower.includes("sod-123") || fpLower.includes("sod-323")) {
      return {
        footprintName: fp || "Diode_SMD:D_SOD-123",
        bodyW: 2.2,
        bodyH: 4.2,
        pads: [
          { num: "1", type: "smd", shape: "roundrect", x: 0, y: -1.65, w: 1.2, h: 1.0 },
          { num: "2", type: "smd", shape: "roundrect", x: 0, y: 1.65, w: 1.2, h: 1.0 },
        ],
      };
    }
    return {
      footprintName: fp || "Diode_SMD:D_SMC",
      bodyW: 6.2,
      bodyH: 8.6,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: 0, y: -3.2, w: 3.2, h: 2.2 }, // K
        { num: "2", type: "smd", shape: "roundrect", x: 0, y: 3.2, w: 3.2, h: 2.2 },  // A
      ],
    };
  }

  if (role === "input_cap_bulk" || role === "output_cap_bulk" || part.lib === "Device:C_Polarized") {
    const isLarge = role === "input_cap_bulk" || /50v|63v|10x10|d10/i.test(`${part.value} ${fp}`);
    const d = isLarge ? 8.6 : 6.8;
    if (isTht) {
      const pitch = isLarge ? 3.5 : 2.5;
      return {
        footprintName:
          fp ||
          (isLarge
            ? "Capacitor_THT:CP_Radial_D8.0mm_P3.50mm"
            : "Capacitor_THT:CP_Radial_D6.3mm_P2.50mm"),
        bodyW: d,
        bodyH: d,
        pads: [
          { num: "1", type: "thru_hole", shape: "rect", x: 0, y: -pitch / 2, w: 1.9, h: 1.9, drill: 0.9 },
          { num: "2", type: "thru_hole", shape: "circle", x: 0, y: pitch / 2, w: 1.9, h: 1.9, drill: 0.9 },
        ],
      };
    }
    const padOff = isLarge ? 3.1 : 2.5;
    return {
      footprintName:
        fp || (isLarge ? "Capacitor_SMD:CP_Elec_8x10" : "Capacitor_SMD:CP_Elec_6.3x7.7"),
      bodyW: d,
      bodyH: rMm(Math.max(d, padOff * 2 + 2.6)),
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: 0, y: -padOff, w: 2.2, h: 2.4 },
        { num: "2", type: "smd", shape: "roundrect", x: 0, y: padOff, w: 2.2, h: 2.4 },
      ],
    };
  }

  if (role === "fuse" || part.lib === "Device:Fuse" || part.lib === "Device:Fuse_H") {
    if (isTht) {
      return {
        footprintName: fp || "Fuse:Fuse_Radial_P5.0mm",
        bodyW: 7.4,
        bodyH: 4.0,
        pads: [
          { num: "1", type: "thru_hole", shape: "circle", x: -2.5, y: 0, w: 1.8, h: 1.8, drill: 0.9 },
          { num: "2", type: "thru_hole", shape: "circle", x: 2.5, y: 0, w: 1.8, h: 1.8, drill: 0.9 },
        ],
      };
    }
    return {
      footprintName: fp || "Fuse:Fuse_1812_4532Metric",
      bodyW: 5.8,
      bodyH: 3.6,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -2.0, y: 0, w: 1.6, h: 3.0 },
        { num: "2", type: "smd", shape: "roundrect", x: 2.0, y: 0, w: 1.6, h: 3.0 },
      ],
    };
  }

  if (role === "status_led" || part.lib === "Device:LED") {
    if (isTht) {
      return {
        footprintName: fp || "LED_THT:LED_D3.0mm",
        bodyW: 3.6,
        bodyH: 4.2,
        pads: [
          { num: "2", type: "thru_hole", shape: "circle", x: 0, y: -1.27, w: 1.6, h: 1.6, drill: 0.85 },
          { num: "1", type: "thru_hole", shape: "rect", x: 0, y: 1.27, w: 1.6, h: 1.6, drill: 0.85 },
        ],
      };
    }
    return {
      footprintName: fp || "LED_SMD:LED_0805_2012Metric",
      bodyW: 2.2,
      bodyH: 3.4,
      pads: [
        { num: "2", type: "smd", shape: "roundrect", x: 0, y: -1.0, w: 1.3, h: 1.1 },
        { num: "1", type: "smd", shape: "roundrect", x: 0, y: 1.0, w: 1.3, h: 1.1 },
      ],
    };
  }

  // Fallback for ANY custom multi-pin IC/module not explicitly matched above
  if (part.pins && part.pins.length >= 3) {
    const pinNums = part.pins.map((p) => p.num);
    const perSide = Math.ceil(pinNums.length / 2);
    const pitch = isTht ? 2.54 : 1.27;
    const xPad = isTht ? 3.81 : 2.7;
    const pads: PcbFootprintPad[] = [];
    pinNums.forEach((pNum, idx) => {
      const isLeft = idx < perSide;
      const row = isLeft ? idx : idx - perSide;
      pads.push(
        isTht
          ? {
              num: String(pNum),
              type: "thru_hole",
              shape: idx === 0 ? "rect" : "circle",
              x: isLeft ? -xPad : xPad,
              y: rMm((row - (perSide - 1) / 2) * pitch),
              w: 1.6,
              h: 1.6,
              drill: 0.85,
            }
          : {
              num: String(pNum),
              type: "smd",
              shape: "roundrect",
              x: isLeft ? -xPad : xPad,
              y: rMm((row - (perSide - 1) / 2) * pitch),
              w: 1.7,
              h: 0.6,
            }
      );
    });
    return {
      footprintName: fp || (isTht ? `Package_DIP:DIP-${pinNums.length}_W7.62mm` : `Package_SO:SOIC-${pinNums.length}_3.9x4.9mm_P1.27mm`),
      bodyW: rMm(xPad * 2 + 2.4),
      bodyH: rMm(perSide * pitch + 1.4),
      pads,
    };
  }

  if (isTht) {
    return {
      footprintName: fp || "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P7.62mm_Vertical",
      bodyW: 3.2,
      bodyH: 8.6,
      pads: [
        { num: "1", type: "thru_hole", shape: "circle", x: 0, y: -2.54, w: 1.6, h: 1.6, drill: 0.8 },
        { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 2.54, w: 1.6, h: 1.6, drill: 0.8 },
      ],
    };
  }
  return {
    footprintName:
      fp ||
      (part.lib === "Device:C"
        ? "Capacitor_SMD:C_0805_2012Metric"
        : "Resistor_SMD:R_0805_2012Metric"),
    bodyW: 2.2,
    bodyH: 3.4,
    pads: [
      { num: "1", type: "smd", shape: "roundrect", x: 0, y: -1.0, w: 1.3, h: 1.1 },
      { num: "2", type: "smd", shape: "roundrect", x: 0, y: 1.0, w: 1.3, h: 1.1 },
    ],
  };
}

function getWorldPadPos(
  fp: PcbPlacedFootprint,
  pad: PcbFootprintPad
): { x: number; y: number } {
  const rad = (-fp.rotation * Math.PI) / 180;
  const px = fp.side === "B.Cu" ? -pad.x : pad.x;
  const py = pad.y;
  const rx = px * Math.cos(rad) - py * Math.sin(rad);
  const ry = px * Math.sin(rad) + py * Math.cos(rad);
  return { x: rMm(fp.x + rx), y: rMm(fp.y + ry) };
}

function getWorldPadDims(
  fp: PcbPlacedFootprint,
  pad: PcbFootprintPad
): { w: number; h: number } {
  const rotNorm = ((fp.rotation % 180) + 180) % 180;
  if (rotNorm === 90) return { w: pad.h, h: pad.w };
  return { w: pad.w, h: pad.h };
}

function getWorldCourtyardBox(
  fp: PcbPlacedFootprint,
  padMargin = 0.45
): { x1: number; y1: number; x2: number; y2: number; w: number; h: number } {
  const rotNorm = ((fp.rotation % 180) + 180) % 180;
  const bw = rotNorm === 90 ? fp.bodyH : fp.bodyW;
  const bh = rotNorm === 90 ? fp.bodyW : fp.bodyH;
  const hw = bw / 2 + padMargin;
  const hh = bh / 2 + padMargin;
  return {
    x1: rMm(fp.x - hw),
    y1: rMm(fp.y - hh),
    x2: rMm(fp.x + hw),
    y2: rMm(fp.y + hh),
    w: rMm(hw * 2),
    h: rMm(hh * 2),
  };
}

function resolvePinNetMap(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null
): Map<string, string> {
  const pinNet = new Map<string, string>();
  const setPin = (ref: string, pin: string, net: string) => {
    pinNet.set(`${ref.toUpperCase()}:${pin}`, net);
  };

  if (plan && Array.isArray(plan.nets) && plan.nets.length > 0) {
    for (const net of plan.nets) {
      for (const conn of net.connections) {
        const ref = conn.ref.toUpperCase();
        const pin = String(conn.pin || "1");
        setPin(ref, pin, net.name);
      }
    }
    return pinNet;
  }

  const voutLabel =
    project.labels.find((l) => /v_out|5v|3v3|12v/i.test(l.name))?.name || "+5V_OUT";
  const vinLabel =
    project.labels.find((l) => /vin_prot|vin/i.test(l.name))?.name || "+VIN";
  const hasFuse = project.parts.some((p) => p.ref.toUpperCase().startsWith("F"));

  for (const part of project.parts) {
    if (part.lib.startsWith("power:")) continue;
    const role = inferRoleForPart(part, null);
    const ref = part.ref.toUpperCase();
    if (role === "input_conn") {
      setPin(ref, "1", hasFuse ? "+VIN_RAW" : vinLabel);
      setPin(ref, "2", "GND");
    } else if (role === "fuse") {
      setPin(ref, "1", "+VIN_RAW");
      setPin(ref, "2", vinLabel);
    } else if (role === "tvs" || role === "input_cap_bulk" || role === "input_cap_ceramic") {
      setPin(ref, "1", vinLabel);
      setPin(ref, "2", "GND");
    } else if (role === "buck_ic") {
      setPin(ref, "1", vinLabel);
      setPin(ref, "2", "SW");
      setPin(ref, "3", "GND");
      setPin(ref, "4", voutLabel);
      setPin(ref, "5", "GND");
    } else if (role === "diode_catch") {
      setPin(ref, "1", "SW");
      setPin(ref, "2", "GND");
    } else if (role === "inductor") {
      setPin(ref, "1", "SW");
      setPin(ref, "2", voutLabel);
    } else if (role === "output_cap_bulk" || role === "output_cap_ceramic") {
      setPin(ref, "1", voutLabel);
      setPin(ref, "2", "GND");
    } else if (role === "led_resistor") {
      setPin(ref, "1", voutLabel);
      setPin(ref, "2", "LED_A");
    } else if (role === "status_led") {
      setPin(ref, "2", "LED_A");
      setPin(ref, "1", "GND");
    } else if (role === "output_conn") {
      setPin(ref, "1", voutLabel);
      setPin(ref, "2", "GND");
    }
  }
  return pinNet;
}

function detectTopVccNet(nets: Array<{ id: number; name: string }>): string {
  const preferred = nets.find((n) =>
    /^\+?5v|^\+?3v3|^\+?12v|v_out|vout|vcc/i.test(n.name)
  );
  return preferred ? preferred.name : "GND";
}

function getMountingHoleSpec(kind: PcbMountingHoleType): {
  drill: number;
  courtyardR: number;
  inset: number;
  fpName: string;
} | null {
  if (kind === "none") return null;
  if (kind === "m2") {
    return { drill: 2.2, courtyardR: 2.4, inset: 3.5, fpName: "MountingHole:MountingHole_2.2mm_M2" };
  }
  if (kind === "m2.5") {
    return { drill: 2.7, courtyardR: 2.7, inset: 3.8, fpName: "MountingHole:MountingHole_2.7mm_M2.5" };
  }
  if (kind === "m4") {
    return { drill: 4.3, courtyardR: 4.0, inset: 5.0, fpName: "MountingHole:MountingHole_4.3mm_M4" };
  }
  return { drill: 3.2, courtyardR: 3.2, inset: 4.2, fpName: "MountingHole:MountingHole_3.2mm_M3" };
}

// ---------------------------------------------------------------------------
// GEOMETRY HELPERS
// ---------------------------------------------------------------------------

function pointToSegmentDist(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function segmentsIntersect(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number
): boolean {
  const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qy - py) * (rx - qx) - (qx - px) * (ry - qy);
  const onSeg = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    qx <= Math.max(px, rx) + 1e-6 &&
    qx >= Math.min(px, rx) - 1e-6 &&
    qy <= Math.max(py, ry) + 1e-6 &&
    qy >= Math.min(py, ry) - 1e-6;

  const o1 = orient(ax1, ay1, ax2, ay2, bx1, by1);
  const o2 = orient(ax1, ay1, ax2, ay2, bx2, by2);
  const o3 = orient(bx1, by1, bx2, by2, ax1, ay1);
  const o4 = orient(bx1, by1, bx2, by2, ax2, ay2);

  if (
    ((o1 > 1e-6 && o2 < -1e-6) || (o1 < -1e-6 && o2 > 1e-6)) &&
    ((o3 > 1e-6 && o4 < -1e-6) || (o3 < -1e-6 && o4 > 1e-6))
  ) {
    return true;
  }
  if (Math.abs(o1) <= 1e-6 && onSeg(ax1, ay1, bx1, by1, ax2, ay2)) return true;
  if (Math.abs(o2) <= 1e-6 && onSeg(ax1, ay1, bx2, by2, ax2, ay2)) return true;
  if (Math.abs(o3) <= 1e-6 && onSeg(bx1, by1, ax1, ay1, bx2, by2)) return true;
  if (Math.abs(o4) <= 1e-6 && onSeg(bx1, by1, ax2, ay2, bx2, by2)) return true;
  return false;
}

function segmentToSegmentDist(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number
): number {
  if (segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2)) return 0;
  return Math.min(
    pointToSegmentDist(ax1, ay1, bx1, by1, bx2, by2),
    pointToSegmentDist(ax2, ay2, bx1, by1, bx2, by2),
    pointToSegmentDist(bx1, by1, ax1, ay1, ax2, ay2),
    pointToSegmentDist(bx2, by2, ax1, ay1, ax2, ay2)
  );
}

function segmentToRectDist(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rx1: number,
  ry1: number,
  rx2: number,
  ry2: number
): number {
  if (
    (x1 >= rx1 && x1 <= rx2 && y1 >= ry1 && y1 <= ry2) ||
    (x2 >= rx1 && x2 <= rx2 && y2 >= ry1 && y2 <= ry2)
  ) {
    return 0;
  }
  return Math.min(
    segmentToSegmentDist(x1, y1, x2, y2, rx1, ry1, rx2, ry1),
    segmentToSegmentDist(x1, y1, x2, y2, rx1, ry2, rx2, ry2),
    segmentToSegmentDist(x1, y1, x2, y2, rx1, ry1, rx1, ry2),
    segmentToSegmentDist(x1, y1, x2, y2, rx2, ry1, rx2, ry2)
  );
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// LIVE .KICAD_PCB FOOTPRINT READER (PRESERVES USER DRAGS & ROTATIONS IN KICAD!)
// ---------------------------------------------------------------------------

export interface DiskFootprintPose {
  ref: string;
  x: number;
  y: number;
  rotation: number;
  side: "F.Cu" | "B.Cu";
}

/**
 * Parses a saved KiCad 7/8/9 `.kicad_pcb` file on disk and returns the exact
 * `(x, y, rotation, side)` of every real component footprint so any manual
 * dragging/rotating the user did directly inside KiCad PCB Editor is preserved 100%!
 */
export function readFootprintPositionsFromKicadPcbFile(
  pcbPath: string
): Record<string, DiskFootprintPose> {
  const result: Record<string, DiskFootprintPose> = {};
  if (!pcbPath || !fs.existsSync(pcbPath)) return result;

  let text = "";
  try {
    text = fs.readFileSync(pcbPath, "utf8");
  } catch {
    return result;
  }

  const len = text.length;
  let idx = 0;

  while (idx < len) {
    const start = text.indexOf("(footprint", idx);
    if (start < 0) break;

    // Ensure "(footprint" is followed by whitespace (not "(footprint_...")
    const nextCh = text[start + 10];
    if (nextCh && !/\s/.test(nextCh)) {
      idx = start + 10;
      continue;
    }

    // Scan balanced parentheses for this entire (footprint ...) block
    let depth = 0;
    let inStr = false;
    let end = start;
    for (let i = start; i < len; i++) {
      const ch = text[i];
      if (ch === '"' && text[i - 1] !== "\\") {
        inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end <= start) break;
    const block = text.slice(start, end);
    idx = end;

    // Skip mounting hole footprints
    if (/MountingHole/i.test(block.slice(0, 120))) continue;

    // Extract Reference (KiCad 8/9: `(property "Reference" "U1"`, KiCad 7: `(fp_text reference "U1"`)
    const refMatch =
      block.match(/\(property\s+"Reference"\s+"([^"]+)"/) ||
      block.match(/\(fp_text\s+reference\s+"([^"]+)"/);
    if (!refMatch) continue;
    const ref = refMatch[1].trim().toUpperCase();
    if (!ref || /^H\d+$/.test(ref)) continue;

    // Scan top-level direct children (depth === 1 inside `(footprint ...`) for `(layer ...)` and `(at x y [rot])`
    let side: "F.Cu" | "B.Cu" = "F.Cu";
    let fpX: number | null = null;
    let fpY: number | null = null;
    let fpRot = 0;

    let d = 0;
    let sIn = false;
    let childStart = -1;
    for (let i = 0; i < block.length; i++) {
      const ch = block[i];
      if (ch === '"' && block[i - 1] !== "\\") {
        sIn = !sIn;
        continue;
      }
      if (sIn) continue;
      if (ch === "(") {
        d++;
        if (d === 2) childStart = i;
      } else if (ch === ")") {
        if (d === 2 && childStart >= 0) {
          const child = block.slice(childStart, i + 1);
          if (/^\(layer\s/.test(child)) {
            if (/"B\.Cu"|B\.Cu\b/.test(child)) side = "B.Cu";
            else side = "F.Cu";
          } else if (/^\(at\s/.test(child)) {
            const atM = child.match(
              /^\(at\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s+(-?\d+(?:\.\d+)?))?(?:\s+unlocked)?\s*\)$/i
            );
            if (atM) {
              fpX = Number(atM[1]);
              fpY = Number(atM[2]);
              fpRot = atM[3] !== undefined ? Number(atM[3]) : 0;
            }
          }
          childStart = -1;
        }
        d--;
      }
    }

    if (fpX !== null && fpY !== null && Number.isFinite(fpX) && Number.isFinite(fpY)) {
      const normRot = ((Math.round(fpRot) % 360) + 360) % 360;
      result[ref] = {
        ref,
        x: rMm(fpX),
        y: rMm(fpY),
        rotation: normRot,
        side,
      };
    }
  }

  return result;
}

/**
 * Reads any existing `Edge.Cuts` board outline primitives (`gr_line`, `gr_rect`, `gr_arc`, `gr_poly`)
 * directly from the live `.kicad_pcb` file on disk so manual outline edits the user made in KiCad
 * (e.g. squaring corners, tightening borders, resizing edges) are 100% preserved across stages!
 */
export function readBoardOutlineFromKicadPcbFile(
  pcbPath: string
): PcbCustomOutline | null {
  if (!pcbPath || !fs.existsSync(pcbPath)) return null;
  let text = "";
  try {
    text = fs.readFileSync(pcbPath, "utf8");
  } catch {
    return null;
  }

  const rawEdgeCutsSexpr: string[] = [];
  const xs: number[] = [];
  const ys: number[] = [];

  // Scan top-level direct children of `(kicad_pcb ...)` (depth === 2)
  let depth = 0;
  let inStr = false;
  let childStart = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' && text[i - 1] !== "\\") {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "(") {
      depth++;
      if (depth === 2) childStart = i;
    } else if (ch === ")") {
      if (depth === 2 && childStart >= 0) {
        const block = text.slice(childStart, i + 1);
        if (
          /^(\(gr_line|\(gr_rect|\(gr_arc|\(gr_poly)\b/.test(block) &&
          /\(layer\s+"?Edge\.Cuts"?\)/.test(block)
        ) {
          rawEdgeCutsSexpr.push(`  ${block}`);
          const coordRe = /\((?:start|end|mid|xy)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\)/g;
          let m: RegExpExecArray | null;
          while ((m = coordRe.exec(block)) !== null) {
            const x = Number(m[1]);
            const y = Number(m[2]);
            if (Number.isFinite(x) && Number.isFinite(y)) {
              xs.push(x);
              ys.push(y);
            }
          }
        }
        childStart = -1;
      }
      depth--;
    }
  }

  if (rawEdgeCutsSexpr.length === 0 || xs.length < 2 || ys.length < 2) {
    return null;
  }

  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const widthMm = rMm(maxX - minX);
  const heightMm = rMm(maxY - minY);
  if (widthMm < 10 || heightMm < 10) return null;

  return {
    originX: rMm(minX),
    originY: rMm(minY),
    widthMm,
    heightMm,
    rawEdgeCutsSexpr,
  };
}

// ---------------------------------------------------------------------------
// STAGE 1 & 2: COMPACT 2D OPEN-PLANE PLACEMENT + SNUG BOARD OUTLINE FITTER
// ---------------------------------------------------------------------------

/**
 * Places all components in a compact, true 2D cluster (utilizing upper & lower zones
 * around J1, centralized U1, L1, and J2 — NOT stretched in one long horizontal line!),
 * OR preserves the user's exact world `(absX, absY, rotation, side)` coordinates when
 * read back from KiCad PCB Editor / voice-edited via `modify_pcb_board`, and wraps
 * the tight rounded board bounding rectangle (plus optional mounting holes) around them
 * WITHOUT shifting user-placed components!
 */
function placeComponentsOpenPlaneAndFitBoard(
  realParts: KicadPlacedPart[],
  plan: EngineeringDesignPlan | null,
  pinNetMap: Map<string, string>,
  options: PcbBoardOptions
): {
  originX: number;
  originY: number;
  widthMm: number;
  heightMm: number;
  footprints: PcbPlacedFootprint[];
} {
  const defaultOriginX = 100;
  const defaultOriginY = 80;
  const spacing = Math.max(1.4, options.componentSpacingMm ?? 1.8);
  const connSide: "F.Cu" | "B.Cu" =
    options.connectorPlacement === "bottom_side" ? "B.Cu" : "F.Cu";
  const sameEdge = options.connectorPlacement === "same_edge";

  const clusterDefaults = (
    role: PlanPartRole,
    extraIdx: number
  ): { x: number; y: number; rot: number; side: "F.Cu" | "B.Cu" } => {
    if (role === "input_conn") {
      return { x: 6, y: sameEdge ? 10 : 14, rot: 0, side: connSide };
    }
    if (role === "output_conn") {
      return sameEdge
        ? { x: 6, y: 24, rot: 0, side: connSide }
        : { x: 63, y: 14, rot: 0, side: connSide };
    }
    // Tight left-to-right power-flow architecture with unified polarity
    // (TOP = +VIN_RAW -> +VIN_PROT -> U1 -> SW -> +5V_OUT; BOTTOM = unified GND return row):
    // Input Protection & Bulk/HF Decoupling: J1 -> F1 -> D1 + C1 + C2 (right beside U1 VIN)
    if (role === "fuse") return { x: 15.5, y: 6, rot: 0, side: "F.Cu" };
    if (role === "tvs") return { x: 15.5, y: 16.5, rot: 0, side: "F.Cu" };
    if (role === "input_cap_bulk") return { x: 24, y: 16.5, rot: 0, side: "F.Cu" };
    if (role === "input_cap_ceramic") return { x: 24, y: 6.5, rot: 0, side: "F.Cu" };
    // Buck Regulator & Tight Switching Hot Loop: U1 (SW) -> D2 (directly below) + L1 (immediately right)
    if (role === "buck_ic") return { x: 32, y: 8.5, rot: 0, side: "F.Cu" };
    if (role === "diode_catch") return { x: 32.5, y: 19, rot: 0, side: "F.Cu" };
    if (role === "feedback_r_top") return { x: 39, y: 5, rot: 0, side: "F.Cu" };
    if (role === "feedback_r_bot") return { x: 44, y: 5, rot: 0, side: "F.Cu" };
    if (role === "inductor") return { x: 43.5, y: 16, rot: 0, side: "F.Cu" };
    // Output Filter & Indicator: L1 (+5V_OUT) -> C4 (HF) + C3 (Bulk) + R1/D3 -> J2
    if (role === "output_cap_ceramic") return { x: 49.5, y: 5.5, rot: 0, side: "F.Cu" };
    if (role === "output_cap_bulk") return { x: 54.5, y: 17, rot: 0, side: "F.Cu" };
    if (role === "led_resistor") return { x: 55, y: 5.5, rot: 0, side: "F.Cu" };
    if (role === "status_led") return { x: 60, y: 5.5, rot: 0, side: "F.Cu" };

    // Wrap extra/generic components into a compact 2D cluster grid (never a single long horizontal line!)
    const col = extraIdx % 3;
    const row = Math.floor(extraIdx / 3);
    return {
      x: 18 + col * 14,
      y: 28 + row * 12,
      rot: 0,
      side: "F.Cu",
    };
  };

  /**
   * Compact 2D Square-Aspect Netlist-Aware Packing Engine (scales cleanly from 15 to 200+ components!).
   * Groups components by netlist connectivity, anchors connectors on opposite edges, and packs all
   * internal ICs & passives into wrapped 2D shelves targeting a ~1.15:1 square aspect ratio —
   * NEVER laying out 100 components into a 300mm horizontal line!
   */
  const packComponentsSquare2D = (fps: PcbPlacedFootprint[], gapMm: number) => {
    const isConnFp = (f: PcbPlacedFootprint) =>
      f.role === "input_conn" ||
      f.role === "output_conn" ||
      /^J\d+/i.test(f.ref) ||
      f.footprintName.toLowerCase().includes("connector") ||
      f.footprintName.toLowerCase().includes("terminalblock");

    const leftConns: PcbPlacedFootprint[] = [];
    const rightConns: PcbPlacedFootprint[] = [];
    const interior: PcbPlacedFootprint[] = [];

    let connIdx = 0;
    for (const f of fps) {
      if (f.role === "input_conn") {
        leftConns.push(f);
      } else if (f.role === "output_conn") {
        rightConns.push(f);
      } else if (isConnFp(f)) {
        if (connIdx % 2 === 0) leftConns.push(f);
        else rightConns.push(f);
        connIdx++;
      } else {
        interior.push(f);
      }
    }

    // Build netlist adjacency graph (excluding global GND to keep functional clusters tight)
    const netToRefs = new Map<string, string[]>();
    for (const f of interior) {
      const seenNets = new Set<string>();
      for (const pad of f.pads) {
        const net = (pad.netName || "").trim();
        if (!net || /^gnd$/i.test(net) || seenNets.has(net)) continue;
        seenNets.add(net);
        const list = netToRefs.get(net) || [];
        list.push(f.ref);
        netToRefs.set(net, list);
      }
    }
    const adj = new Map<string, Set<string>>();
    for (const refs of netToRefs.values()) {
      if (refs.length > 12) continue; // skip global broadcast rails
      for (let i = 0; i < refs.length; i++) {
        for (let j = i + 1; j < refs.length; j++) {
          if (!adj.has(refs[i])) adj.set(refs[i], new Set());
          if (!adj.has(refs[j])) adj.set(refs[j], new Set());
          adj.get(refs[i])!.add(refs[j]);
          adj.get(refs[j])!.add(refs[i]);
        }
      }
    }

    // Sort interior by area descending (anchors like ICs/Inductors/Heatsinks first),
    // then BFS-cluster each anchor's directly-connected passives immediately adjacent to it!
    const byRef = new Map(interior.map((f) => [f.ref, f]));
    const sortedSeeds = [...interior].sort(
      (a, b) => b.bodyW * b.bodyH - a.bodyW * a.bodyH
    );
    const ordered: PcbPlacedFootprint[] = [];
    const visited = new Set<string>();
    for (const seed of sortedSeeds) {
      if (visited.has(seed.ref)) continue;
      const queue: PcbPlacedFootprint[] = [seed];
      visited.add(seed.ref);
      while (queue.length > 0) {
        const curr = queue.shift()!;
        ordered.push(curr);
        const neighbors = [...(adj.get(curr.ref) || [])]
          .map((r) => byRef.get(r))
          .filter((x): x is PcbPlacedFootprint => Boolean(x && !visited.has(x.ref)))
          .sort((a, b) => b.bodyW * b.bodyH - a.bodyW * a.bodyH);
        for (const nb of neighbors) {
          visited.add(nb.ref);
          queue.push(nb);
        }
      }
    }

    // Compute exact square-aspect target interior width from total courtyard area
    const padCell = gapMm + 1.4;
    let totalArea = 0;
    let maxSingleW = 0;
    for (const f of ordered) {
      const cw = f.bodyW + padCell;
      const ch = f.bodyH + padCell;
      totalArea += cw * ch;
      if (cw > maxSingleW) maxSingleW = cw;
    }
    const targetAspect = 1.15; // compact square-ish form factor
    const targetInteriorW = Math.max(
      maxSingleW + 4,
      Math.sqrt(totalArea * 1.18 * targetAspect)
    );

    // 2D Shelf / Row Packer (wraps strictly to new Y rows so aspect ratio stays ~square!)
    let curX = 0;
    let curY = 0;
    let rowMaxH = 0;
    let actualMaxX = 0;
    const rows: Array<{ items: PcbPlacedFootprint[]; width: number; yMid: number }> = [];
    let currentRowItems: PcbPlacedFootprint[] = [];

    const flushRow = () => {
      if (currentRowItems.length === 0) return;
      const yMid = curY + rowMaxH / 2;
      for (const item of currentRowItems) {
        item.y = rMm(yMid);
      }
      rows.push({ items: currentRowItems, width: curX, yMid });
      if (curX > actualMaxX) actualMaxX = curX;
      curY += rowMaxH + gapMm + 1.1;
      curX = 0;
      rowMaxH = 0;
      currentRowItems = [];
    };

    for (const f of ordered) {
      const cw = f.bodyW + padCell;
      const ch = f.bodyH + padCell;
      if (currentRowItems.length > 0 && curX + cw > targetInteriorW) {
        flushRow();
      }
      f.x = rMm(curX + cw / 2);
      currentRowItems.push(f);
      curX += cw;
      if (ch > rowMaxH) rowMaxH = ch;
    }
    flushRow();

    // Center each row horizontally inside actualMaxX for balanced space utilization
    for (const row of rows) {
      const shift = (actualMaxX - row.width) / 2;
      if (shift > 0.5) {
        for (const item of row.items) {
          item.x = rMm(item.x + shift);
        }
      }
    }

    const totalH = Math.max(16, curY - (gapMm + 1.1));

    // Place left-edge connectors evenly along X < 0 and right-edge connectors along X > actualMaxX
    if (leftConns.length > 0) {
      const maxLw = Math.max(...leftConns.map((c) => c.bodyW));
      const lx = rMm(-maxLw / 2 - gapMm - 1.6);
      const stepY = totalH / (leftConns.length + 1);
      leftConns.forEach((c, idx) => {
        c.x = lx;
        c.y = rMm(stepY * (idx + 1));
      });
    }
    if (rightConns.length > 0) {
      const maxRw = Math.max(...rightConns.map((c) => c.bodyW));
      const rx = rMm(actualMaxX + maxRw / 2 + gapMm + 1.6);
      const stepY = totalH / (rightConns.length + 1);
      rightConns.forEach((c, idx) => {
        c.x = rx;
        c.y = rMm(stepY * (idx + 1));
      });
    }
  };

  const footprints: PcbPlacedFootprint[] = [];
  const overrides = options.componentOverrides || {};
  const userExactRefs = new Set<string>();
  const userLockedRefs = new Set<string>();

  let extraIdx = 0;
  let genericCount = 0;
  for (const part of realParts) {
    const role = inferRoleForPart(part, plan);
    const geom = buildFootprintGeometry(part, role);
    const def = clusterDefaults(role, extraIdx);
    if (role === "generic") {
      extraIdx++;
      genericCount++;
    }

    const ov = overrides[part.ref.toUpperCase()] || overrides[part.ref];
    let x = def.x;
    let y = def.y;
    let rot = def.rot;
    let side: "F.Cu" | "B.Cu" = def.side;

    if (ov) {
      if (
        ov.absX != null &&
        Number.isFinite(ov.absX) &&
        ov.absY != null &&
        Number.isFinite(ov.absY)
      ) {
        x = rMm(ov.absX);
        y = rMm(ov.absY);
        userExactRefs.add(part.ref.toUpperCase());
        userLockedRefs.add(part.ref.toUpperCase());
      } else {
        if (ov.xFromLeftMm != null && Number.isFinite(ov.xFromLeftMm)) {
          x = rMm(ov.xFromLeftMm);
        } else if (ov.dxMm != null && Number.isFinite(ov.dxMm)) {
          x = rMm(x + ov.dxMm);
        }
        if (ov.yFromTopMm != null && Number.isFinite(ov.yFromTopMm)) {
          y = rMm(ov.yFromTopMm);
        } else if (ov.dyMm != null && Number.isFinite(ov.dyMm)) {
          y = rMm(y + ov.dyMm);
        }
        userLockedRefs.add(part.ref.toUpperCase());
      }
      if (ov.rotation != null && Number.isFinite(ov.rotation)) {
        rot = ((Math.round(ov.rotation) % 360) + 360) % 360;
      }
      if (ov.side === "F.Cu" || ov.side === "B.Cu") {
        side = ov.side;
      }
    }

    const padsWithNets = geom.pads.map((pad) => ({
      ...pad,
      netName: pinNetMap.get(`${part.ref.toUpperCase()}:${pad.num}`),
    }));

    footprints.push({
      ref: part.ref,
      value: part.value,
      mpn: part.mpn,
      footprintName: geom.footprintName,
      role,
      x,
      y,
      rotation: rot,
      side,
      bodyW: geom.bodyW,
      bodyH: geom.bodyH,
      pads: padsWithNets,
    });
  }

  // Are ALL (or almost all) footprints positioned in absolute world KiCad coordinates (synced from disk / user layout)?
  const hasExactWorldLayout = userExactRefs.size > 0;

  // For complex / multi-component boards (>15 parts or >=4 generic/non-buck parts),
  // use the 2D Square-Aspect Netlist-Aware Packer instead of buck-only presets so 100 components pack into a tight square!
  const hasBuckIc = footprints.some((f) => f.role === "buck_ic");
  const useSquare2DPacker =
    !hasExactWorldLayout &&
    userLockedRefs.size === 0 &&
    (footprints.length > 15 || genericCount >= 4 || !hasBuckIc);
  if (useSquare2DPacker) {
    packComponentsSquare2D(footprints, spacing);
  }

  // If mixed (e.g. a brand-new schematic component added after user dragged existing parts),
  // anchor non-exact footprints relative to the user's canvas centroid so they land nearby!
  if (hasExactWorldLayout && userExactRefs.size < footprints.length) {
    let sumX = 0;
    let sumY = 0;
    for (const fp of footprints) {
      if (userExactRefs.has(fp.ref.toUpperCase())) {
        sumX += fp.x;
        sumY += fp.y;
      }
    }
    const baseShiftX = sumX / userExactRefs.size - 28;
    const baseShiftY = sumY / userExactRefs.size - 18;
    for (const fp of footprints) {
      if (!userExactRefs.has(fp.ref.toUpperCase())) {
        fp.x = rMm(fp.x + baseShiftX);
        fp.y = rMm(fp.y + baseShiftY);
      }
    }
  }

  const isThtFp = (fp: PcbPlacedFootprint) =>
    fp.role === "mounting_hole" || fp.pads.some((p) => p.type !== "smd");

  // OPEN-PLANE pairwise courtyard separation ONLY for auto-placed (non-userExact) components!
  // User-positioned components (from KiCad mouse drags or explicit voice placement) are NEVER silently moved!
  const maxSepIters = footprints.length > 30 ? 120 : 80;
  for (let iter = 0; iter < maxSepIters; iter++) {
    let anyMoved = false;
    // Track live span to keep aspect ratio balanced (square-ish, never stretched into a long strip!)
    let spanMinX = Infinity;
    let spanMaxX = -Infinity;
    let spanMinY = Infinity;
    let spanMaxY = -Infinity;
    if (useSquare2DPacker) {
      for (const f of footprints) {
        if (f.x < spanMinX) spanMinX = f.x;
        if (f.x > spanMaxX) spanMaxX = f.x;
        if (f.y < spanMinY) spanMinY = f.y;
        if (f.y > spanMaxY) spanMaxY = f.y;
      }
    }
    const tooWide = useSquare2DPacker && spanMaxX - spanMinX > (spanMaxY - spanMinY) * 1.35;
    const tooTall = useSquare2DPacker && spanMaxY - spanMinY > (spanMaxX - spanMinX) * 1.35;

    for (let i = 0; i < footprints.length; i++) {
      for (let j = i + 1; j < footprints.length; j++) {
        const a = footprints[i];
        const b = footprints[j];
        const aExact = userExactRefs.has(a.ref.toUpperCase());
        const bExact = userExactRefs.has(b.ref.toUpperCase());
        if (aExact && bExact) continue;
        if (a.side !== b.side && !isThtFp(a) && !isThtFp(b)) continue;

        const ba = getWorldCourtyardBox(a, 0.55);
        const bb = getWorldCourtyardBox(b, 0.55);
        const extraIcGap = a.role === "buck_ic" || b.role === "buck_ic" ? 1.4 : 0;
        const reqGap = spacing + extraIcGap;

        const overlapX = Math.min(ba.x2, bb.x2) - Math.max(ba.x1, bb.x1) + reqGap;
        const overlapY = Math.min(ba.y2, bb.y2) - Math.max(ba.y1, bb.y1) + reqGap;
        if (overlapX > 0 && overlapY > 0) {
          const aLocked = aExact || userLockedRefs.has(a.ref.toUpperCase());
          const bLocked = bExact || userLockedRefs.has(b.ref.toUpperCase());
          let pushH = overlapX <= overlapY;
          if (tooWide && overlapY < overlapX * 1.6) pushH = false;
          else if (tooTall && overlapX < overlapY * 1.6) pushH = true;
          const amount = (pushH ? overlapX : overlapY) + 0.2;
          const dir = pushH ? (a.x <= b.x ? -1 : 1) : a.y <= b.y ? -1 : 1;

          if (!aLocked && !bLocked) {
            if (pushH) {
              a.x = rMm(a.x + dir * amount * 0.5);
              b.x = rMm(b.x - dir * amount * 0.5);
            } else {
              a.y = rMm(a.y + dir * amount * 0.5);
              b.y = rMm(b.y - dir * amount * 0.5);
            }
          } else if (!aLocked) {
            if (pushH) a.x = rMm(a.x + dir * amount);
            else a.y = rMm(a.y + dir * amount);
          } else if (!bLocked) {
            if (pushH) b.x = rMm(b.x - dir * amount);
            else b.y = rMm(b.y - dir * amount);
          } else if (!aExact && !bExact) {
            if (pushH) b.x = rMm(b.x - dir * amount);
            else b.y = rMm(b.y - dir * amount);
          }
          anyMoved = true;
        }
      }
    }
    if (!anyMoved) break;
  }

  // Compute exact tight bounding box of all placed footprints
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const fp of footprints) {
    const box = getWorldCourtyardBox(fp, 0.25);
    if (box.x1 < minX) minX = box.x1;
    if (box.y1 < minY) minY = box.y1;
    if (box.x2 > maxX) maxX = box.x2;
    if (box.y2 > maxY) maxY = box.y2;
  }

  const holeSpec = getMountingHoleSpec(options.mountingHoles);
  const userMargin = Math.max(0.8, Math.min(12.0, options.boardMarginMm ?? 2.0));
  // CRITICAL RULE: Board size is determined STRICTLY by components + userMargin (ZERO extra silkscreen padding!).
  // Silkscreen text is placed afterward in available gaps between components — never enlarging the board!
  const edgePadX = userMargin;
  const edgePadTop = userMargin;
  const edgePadBot = userMargin;

  const minAllowedW = Math.ceil((maxX - minX + 1.6) * 2) / 2;
  const minAllowedH = Math.ceil((maxY - minY + 1.6) * 2) / 2;
  const autoW = Math.ceil((maxX - minX + edgePadX * 2) * 2) / 2;
  const autoH = Math.ceil((maxY - minY + edgePadTop + edgePadBot) * 2) / 2;

  let widthMm: number;
  let heightMm: number;
  let originX = defaultOriginX;
  let originY = defaultOriginY;

  const hasPreservedUserOutline =
    options.stage !== "placement" &&
    Boolean(options.customOutline) &&
    options.customOutline!.widthMm >= 10 &&
    options.customOutline!.heightMm >= 10;

  if (hasPreservedUserOutline) {
    // 100% PRESERVE the user's manual KiCad Edge.Cuts outline (zero overwriting, zero re-expanding!)
    originX = options.customOutline!.originX;
    originY = options.customOutline!.originY;
    widthMm = options.customOutline!.widthMm;
    heightMm = options.customOutline!.heightMm;
  } else {
    widthMm =
      options.sizeMode === "custom" && options.widthMm
        ? Math.max(minAllowedW, rMm(options.widthMm))
        : options.sizeMode === "standard"
        ? Math.ceil(autoW * 1.1)
        : autoW;
    heightMm =
      options.sizeMode === "custom" && options.heightMm
        ? Math.max(minAllowedH, rMm(options.heightMm))
        : options.sizeMode === "standard"
        ? Math.ceil(autoH * 1.1)
        : autoH;

    if (hasExactWorldLayout) {
      // Wrap board outline tightly AROUND the user's exact world coordinates — NEVER shift footprints!
      const clusterW = maxX - minX;
      const clusterH = maxY - minY;
      originX = rMm(minX - (widthMm - clusterW) / 2);
      originY = rMm(minY - (heightMm - clusterH) / 2);
    } else {
      // Initial auto-placement: center cluster cleanly at standard KiCad A4 center (100, 80)
      const clusterW = maxX - minX;
      const clusterH = maxY - minY;
      const shiftX = originX + (widthMm - clusterW) / 2 - minX;
      const shiftY = originY + (heightMm - clusterH) / 2 - minY;

      for (const fp of footprints) {
        fp.x = rMm(Math.round((fp.x + shiftX) * 2) / 2);
        fp.y = rMm(Math.round((fp.y + shiftY) * 2) / 2);
      }
    }
  }

  // Add 4 corner mounting holes in outline/polygons/routed stages only
  if (holeSpec && options.stage !== "placement") {
    // Only expand the outline if NOT locked to a user-edited Edge.Cuts outline AND a corner hole collides
    if (!hasPreservedUserOutline) {
      for (let expand = 0; expand < 4; expand++) {
        const testCorners = [
          { x: rMm(originX + holeSpec.inset), y: rMm(originY + holeSpec.inset) },
          { x: rMm(originX + widthMm - holeSpec.inset), y: rMm(originY + holeSpec.inset) },
          { x: rMm(originX + holeSpec.inset), y: rMm(originY + heightMm - holeSpec.inset) },
          { x: rMm(originX + widthMm - holeSpec.inset), y: rMm(originY + heightMm - holeSpec.inset) },
        ];
        let collides = false;
        for (const tc of testCorners) {
          const hx1 = tc.x - holeSpec.courtyardR - 0.5;
          const hx2 = tc.x + holeSpec.courtyardR + 0.5;
          const hy1 = tc.y - holeSpec.courtyardR - 0.5;
          const hy2 = tc.y + holeSpec.courtyardR + 0.5;
          for (const fp of footprints) {
            const fb = getWorldCourtyardBox(fp, 0.3);
            if (Math.min(hx2, fb.x2) > Math.max(hx1, fb.x1) && Math.min(hy2, fb.y2) > Math.max(hy1, fb.y1)) {
              collides = true;
              break;
            }
          }
          if (collides) break;
        }
        if (!collides) break;
        originX = rMm(originX - 1.5);
        originY = rMm(originY - 1.5);
        widthMm = rMm(widthMm + 3);
        heightMm = rMm(heightMm + 3);
      }
    }

    const holePositions = [
      { ref: "H1", x: rMm(originX + holeSpec.inset), y: rMm(originY + holeSpec.inset) },
      { ref: "H2", x: rMm(originX + widthMm - holeSpec.inset), y: rMm(originY + holeSpec.inset) },
      { ref: "H3", x: rMm(originX + holeSpec.inset), y: rMm(originY + heightMm - holeSpec.inset) },
      { ref: "H4", x: rMm(originX + widthMm - holeSpec.inset), y: rMm(originY + heightMm - holeSpec.inset) },
    ];
    for (const hp of holePositions) {
      footprints.push({
        ref: hp.ref,
        value: options.mountingHoles.toUpperCase(),
        footprintName: holeSpec.fpName,
        role: "mounting_hole",
        x: hp.x,
        y: hp.y,
        rotation: 0,
        side: "F.Cu",
        bodyW: holeSpec.courtyardR * 2,
        bodyH: holeSpec.courtyardR * 2,
        pads: [
          {
            num: "1",
            type: "np_thru_hole",
            shape: "circle",
            x: 0,
            y: 0,
            w: holeSpec.drill,
            h: holeSpec.drill,
            drill: holeSpec.drill,
          },
        ],
      });
    }
  }

  return { originX, originY, widthMm, heightMm, footprints };
}

// ---------------------------------------------------------------------------
// STAGE 3: 2-LAYER OCTILINEAR (45°) ROUTER WITH STRICT FINE-PITCH IC ESCAPE
// ---------------------------------------------------------------------------

interface MinHeapNode {
  key: number;
  f: number;
}

class BinaryMinHeap {
  private data: MinHeapNode[] = [];
  get size(): number {
    return this.data.length;
  }
  push(item: MinHeapNode): void {
    this.data.push(item);
    let i = this.data.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.data[p].f <= this.data[i].f) break;
      const tmp = this.data[p];
      this.data[p] = this.data[i];
      this.data[i] = tmp;
      i = p;
    }
  }
  pop(): MinHeapNode | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0];
    const last = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = last;
      let i = 0;
      const n = this.data.length;
      while (true) {
        let best = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < n && this.data[l].f < this.data[best].f) best = l;
        if (r < n && this.data[r].f < this.data[best].f) best = r;
        if (best === i) break;
        const tmp = this.data[i];
        this.data[i] = this.data[best];
        this.data[best] = tmp;
        i = best;
      }
    }
    return top;
  }
}

interface PadWorldInfo {
  ref: string;
  pin: string;
  x: number;
  y: number;
  w: number;
  h: number;
  type: PcbFootprintPad["type"];
  side: "F.Cu" | "B.Cu";
  netName: string;
  fpX: number;
  fpY: number;
  fpRole: PlanPartRole | "mounting_hole";
  isFinePitchIc: boolean;
}

function isPowerComponentRole(role: PlanPartRole | "mounting_hole"): boolean {
  return (
    role === "buck_ic" ||
    role === "inductor" ||
    role === "diode_catch" ||
    role === "reverse_diode" ||
    role === "tvs" ||
    role === "fuse" ||
    role === "input_cap_bulk" ||
    role === "input_cap_ceramic" ||
    role === "output_cap_bulk" ||
    role === "output_cap_ceramic" ||
    role === "input_conn" ||
    role === "output_conn"
  );
}

function routeBoardTwoLayerOctilinear(
  originX: number,
  originY: number,
  widthMm: number,
  heightMm: number,
  footprints: PcbPlacedFootprint[],
  options: PcbBoardOptions,
  topPlaneNet: string,
  netOrderBias: number
): { tracks: PcbTrackSegment[]; vias: PcbViaItem[] } {
  const GRID = 0.5;
  const cols = Math.floor(widthMm / GRID) + 1;
  const rows = Math.floor(heightMm / GRID) + 1;
  const clearance = Math.max(0.22, options.clearanceMm ?? 0.25);
  // Hard wall-clock safety deadline so complex/tight routing can NEVER freeze Node.js!
  const routeDeadlineMs = Date.now() + 3000;

  const toGX = (x: number) => Math.max(0, Math.min(cols - 1, Math.round((x - originX) / GRID)));
  const toGY = (y: number) => Math.max(0, Math.min(rows - 1, Math.round((y - originY) / GRID)));
  const toWX = (gx: number) => rMm(originX + gx * GRID);
  const toWY = (gy: number) => rMm(originY + gy * GRID);

  const allPads: PadWorldInfo[] = [];
  for (const fp of footprints) {
    const isFinePitchIc = fp.role === "buck_ic" && fp.pads.length >= 4;
    for (const pad of fp.pads) {
      const wp = getWorldPadPos(fp, pad);
      const wd = getWorldPadDims(fp, pad);
      allPads.push({
        ref: fp.ref,
        pin: pad.num,
        x: wp.x,
        y: wp.y,
        w: wd.w,
        h: wd.h,
        type: pad.type,
        side: fp.side,
        netName: pad.netName || "",
        fpX: fp.x,
        fpY: fp.y,
        fpRole: fp.role,
        isFinePitchIc,
      });
    }
  }

  const tracks: PcbTrackSegment[] = [];
  const vias: PcbViaItem[] = [];

  const padsByNet = new Map<string, PadWorldInfo[]>();
  for (const p of allPads) {
    if (!p.netName) continue;
    const list = padsByNet.get(p.netName) || [];
    list.push(p);
    padsByNet.set(p.netName, list);
  }

  const isPointClear = (
    wx: number,
    wy: number,
    layerIdx: 0 | 1,
    halfWidth: number,
    netName: string,
    extraMargin = 0
  ): boolean => {
    const edgeClr = Math.max(0.55, halfWidth + 0.35);
    if (
      wx < originX + edgeClr ||
      wx > originX + widthMm - edgeClr ||
      wy < originY + edgeClr ||
      wy > originY + heightMm - edgeClr
    ) {
      return false;
    }
    const layerName = layerIdx === 0 ? "F.Cu" : "B.Cu";
    const clr = clearance + extraMargin;

    for (const p of allPads) {
      if (p.netName && p.netName === netName) continue;
      if (p.type === "smd" && p.side !== layerName) continue;
      const margin = halfWidth + clr;
      if (Math.abs(wx - p.x) < p.w / 2 + margin && Math.abs(wy - p.y) < p.h / 2 + margin) {
        return false;
      }
    }
    for (const v of vias) {
      if (v.netName === netName) continue;
      if (Math.hypot(wx - v.x, wy - v.y) < v.size / 2 + halfWidth + clr) return false;
    }
    for (const t of tracks) {
      if (t.netName === netName || t.layer !== layerName) continue;
      if (pointToSegmentDist(wx, wy, t.x1, t.y1, t.x2, t.y2) < t.width / 2 + halfWidth + clr) {
        return false;
      }
    }
    return true;
  };

  const isSegmentClear = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    layerIdx: 0 | 1,
    width: number,
    netName: string
  ): boolean => {
    const halfW = width / 2;
    const layerName = layerIdx === 0 ? "F.Cu" : "B.Cu";
    const edgeClr = Math.max(0.5, halfW + 0.3);
    if (
      Math.min(x1, x2) < originX + edgeClr ||
      Math.max(x1, x2) > originX + widthMm - edgeClr ||
      Math.min(y1, y2) < originY + edgeClr ||
      Math.max(y1, y2) > originY + heightMm - edgeClr
    ) {
      return false;
    }
    for (const p of allPads) {
      if (p.netName && p.netName === netName) continue;
      if (p.type === "smd" && p.side !== layerName) continue;
      const d = segmentToRectDist(
        x1,
        y1,
        x2,
        y2,
        p.x - p.w / 2,
        p.y - p.h / 2,
        p.x + p.w / 2,
        p.y + p.h / 2
      );
      if (d < halfW + clearance) return false;
    }
    for (const v of vias) {
      if (v.netName === netName) continue;
      if (pointToSegmentDist(v.x, v.y, x1, y1, x2, y2) < v.size / 2 + halfW + clearance) {
        return false;
      }
    }
    for (const t of tracks) {
      if (t.netName === netName || t.layer !== layerName) continue;
      if (
        segmentToSegmentDist(x1, y1, x2, y2, t.x1, t.y1, t.x2, t.y2) <
        t.width / 2 + halfW + clearance
      ) {
        return false;
      }
    }
    return true;
  };

  const buildObstacleGrid = (
    netName: string,
    traceW: number,
    viaSizeMm = 0.8
  ): { blocked: [Uint8Array, Uint8Array]; viaBlocked: Uint8Array } => {
    const size = cols * rows;
    const b0 = new Uint8Array(size);
    const b1 = new Uint8Array(size);
    const vb = new Uint8Array(size);

    const halfW = traceW / 2;
    const viaHalf = Math.max(0.36, viaSizeMm / 2);
    const edgeCells = Math.max(1, Math.ceil((Math.max(halfW, viaHalf) + 0.5) / GRID));

    for (let gy = 0; gy < rows; gy++) {
      for (let gx = 0; gx < cols; gx++) {
        if (
          gx < edgeCells ||
          gx >= cols - edgeCells ||
          gy < edgeCells ||
          gy >= rows - edgeCells
        ) {
          const idx = gy * cols + gx;
          b0[idx] = 1;
          b1[idx] = 1;
          vb[idx] = 1;
        }
      }
    }

    const markRect = (arr: Uint8Array, cx: number, cy: number, hw: number, hh: number) => {
      const gx1 = Math.max(0, Math.floor((cx - hw - originX) / GRID));
      const gx2 = Math.min(cols - 1, Math.ceil((cx + hw - originX) / GRID));
      const gy1 = Math.max(0, Math.floor((cy - hh - originY) / GRID));
      const gy2 = Math.min(rows - 1, Math.ceil((cy + hh - originY) / GRID));
      for (let gy = gy1; gy <= gy2; gy++) {
        const rowOff = gy * cols;
        for (let gx = gx1; gx <= gx2; gx++) {
          arr[rowOff + gx] = 1;
        }
      }
    };

    const markSegment = (
      arr: Uint8Array,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      radius: number
    ) => {
      const gx1 = Math.max(0, Math.floor((Math.min(x1, x2) - radius - originX) / GRID));
      const gx2 = Math.min(cols - 1, Math.ceil((Math.max(x1, x2) + radius - originX) / GRID));
      const gy1 = Math.max(0, Math.floor((Math.min(y1, y2) - radius - originY) / GRID));
      const gy2 = Math.min(rows - 1, Math.ceil((Math.max(y1, y2) + radius - originY) / GRID));
      for (let gy = gy1; gy <= gy2; gy++) {
        const wy = toWY(gy);
        const rowOff = gy * cols;
        for (let gx = gx1; gx <= gx2; gx++) {
          const wx = toWX(gx);
          if (pointToSegmentDist(wx, wy, x1, y1, x2, y2) <= radius) {
            arr[rowOff + gx] = 1;
          }
        }
      }
    };

    for (const p of allPads) {
      markRect(vb, p.x, p.y, p.w / 2 + viaHalf + 0.2, p.h / 2 + viaHalf + 0.2);
      if (p.netName && p.netName === netName) continue;
      // Generous obstacle margin (+0.15mm) so grid-snapped tracks NEVER clip fine-pitch pads!
      const padMargin = halfW + clearance + 0.16;
      if (p.type !== "smd" || p.side === "F.Cu") {
        markRect(b0, p.x, p.y, p.w / 2 + padMargin, p.h / 2 + padMargin);
      }
      if (p.type !== "smd" || p.side === "B.Cu") {
        markRect(b1, p.x, p.y, p.w / 2 + padMargin, p.h / 2 + padMargin);
      }
      markRect(vb, p.x, p.y, p.w / 2 + viaHalf + clearance + 0.18, p.h / 2 + viaHalf + clearance + 0.18);
    }

    for (const v of vias) {
      if (v.netName === netName) continue;
      const r = v.size / 2 + halfW + clearance + 0.12;
      markRect(b0, v.x, v.y, r, r);
      markRect(b1, v.x, v.y, r, r);
      const rv = v.size / 2 + viaHalf + clearance + 0.16;
      markRect(vb, v.x, v.y, rv, rv);
    }

    for (const t of tracks) {
      if (t.netName === netName) continue;
      const r = t.width / 2 + halfW + clearance + 0.12;
      markSegment(t.layer === "F.Cu" ? b0 : b1, t.x1, t.y1, t.x2, t.y2, r);
      markSegment(vb, t.x1, t.y1, t.x2, t.y2, t.width / 2 + viaHalf + clearance + 0.16);
    }

    return { blocked: [b0, b1], viaBlocked: vb };
  };

  /**
   * Clean pad escape:
   * - For fine-pitch IC pins (SOIC-8 / SOT-23-6 / TO-263), ALWAYS fans straight outward
   *   perpendicular to the pin row first using a narrow 0.32mm neck-down stub (guaranteed
   *   never to clip adjacent IC pins!), then snaps to the closest strictly-clear grid cell!
   */
  const findPadEscape = (
    p: PadWorldInfo,
    blocked: [Uint8Array, Uint8Array],
    traceW: number
  ): {
    gx: number;
    gy: number;
    layer: 0 | 1;
    stubWaypoints: Array<{ x: number; y: number }>;
    stubWidth: number;
  } => {
    const startLayer: 0 | 1 = p.type === "smd" && p.side === "B.Cu" ? 1 : 0;
    const altLayers: Array<0 | 1> =
      p.type === "thru_hole" ? [startLayer, (1 - startLayer) as 0 | 1] : [startLayer];

    const stubW = p.isFinePitchIc
      ? Math.min(0.32, traceW)
      : Math.min(traceW, Math.max(0.3, Math.min(p.w, p.h) * 0.8));

    // For fine-pitch IC pins, step straight outward perpendicular to the IC body first!
    let anchorX = p.x;
    let anchorY = p.y;
    const stubWaypoints: Array<{ x: number; y: number }> = [{ x: p.x, y: p.y }];

    if (p.isFinePitchIc) {
      const dx = p.x - p.fpX;
      const dy = p.y - p.fpY;
      // Left/right pin rows fan out horizontally (-X/+X); bottom pin rows fan out vertically (+Y)
      const outX = Math.abs(dx) >= Math.abs(dy) * 0.65 ? Math.sign(dx) * (p.w / 2 + 1.15) : 0;
      const outY = outX === 0 ? Math.sign(dy) * (p.h / 2 + 1.15) : 0;
      const candX = rMm(p.x + outX);
      const candY = rMm(p.y + outY);
      if (isSegmentClear(p.x, p.y, candX, candY, startLayer, stubW, p.netName)) {
        anchorX = candX;
        anchorY = candY;
        stubWaypoints.push({ x: anchorX, y: anchorY });
      }
    }

    const baseGX = toGX(anchorX);
    const baseGY = toGY(anchorY);
    const outDx = Math.sign(anchorX - p.fpX);
    const outDy = Math.sign(anchorY - p.fpY);

    let found = false;
    let bestGx = baseGX;
    let bestGy = baseGY;
    let bestLayer: 0 | 1 = startLayer;
    let bestScore = Infinity;

    for (const layer of altLayers) {
      for (let rad = 0; rad <= 6; rad++) {
        for (let dy = -rad; dy <= rad; dy++) {
          for (let dx = -rad; dx <= rad; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
            const gx = baseGX + dx;
            const gy = baseGY + dy;
            if (gx <= 0 || gx >= cols - 1 || gy <= 0 || gy >= rows - 1) continue;
            if (blocked[layer][gy * cols + gx]) continue;
            const wx = toWX(gx);
            const wy = toWY(gy);
            if (!isSegmentClear(anchorX, anchorY, wx, wy, layer, stubW, p.netName)) continue;
            const dist = Math.hypot(wx - anchorX, wy - anchorY);
            const alignBonus =
              (outDx !== 0 && Math.sign(wx - anchorX) === outDx ? -0.4 : 0) +
              (outDy !== 0 && Math.sign(wy - anchorY) === outDy ? -0.25 : 0);
            const score = dist + alignBonus + (layer !== startLayer ? 0.15 : 0);
            if (score < bestScore) {
              found = true;
              bestGx = gx;
              bestGy = gy;
              bestLayer = layer;
              bestScore = score;
            }
          }
        }
        if (found && rad >= 1) break;
      }
      if (found) break;
    }

    const gxW = toWX(bestGx);
    const gyW = toWY(bestGy);
    if (Math.hypot(gxW - anchorX, gyW - anchorY) > 0.04) {
      stubWaypoints.push({ x: gxW, y: gyW });
    }
    return { gx: bestGx, gy: bestGy, layer: bestLayer, stubWaypoints, stubWidth: stubW };
  };

  const DIRS: Array<{ dx: number; dy: number; cost: number }> = [
    { dx: 1, dy: 0, cost: 1.0 },
    { dx: -1, dy: 0, cost: 1.0 },
    { dx: 0, dy: 1, cost: 1.0 },
    { dx: 0, dy: -1, cost: 1.0 },
    { dx: 1, dy: 1, cost: 1.4142 },
    { dx: -1, dy: 1, cost: 1.4142 },
    { dx: 1, dy: -1, cost: 1.4142 },
    { dx: -1, dy: -1, cost: 1.4142 },
  ];

  const runOctilinearAStar = (
    start: { gx: number; gy: number; layer: 0 | 1 },
    goals: Array<{ gx: number; gy: number; layer: 0 | 1 }>,
    blocked: [Uint8Array, Uint8Array],
    viaBlocked: Uint8Array,
    preferredLayer: "F.Cu" | "B.Cu" | "auto"
  ): Array<{ gx: number; gy: number; layer: 0 | 1 }> | null => {
    const planeSize = cols * rows;
    const totalStates = planeSize * 2;
    const gScore = new Float32Array(totalStates);
    gScore.fill(1e9);
    const parent = new Int32Array(totalStates);
    parent.fill(-1);
    const closed = new Uint8Array(totalStates);

    const goalMask = new Uint8Array(totalStates);
    let minGoalX = cols;
    let maxGoalX = 0;
    let minGoalY = rows;
    let maxGoalY = 0;
    for (const g of goals) {
      const k = g.layer * planeSize + g.gy * cols + g.gx;
      goalMask[k] = 1;
      if (g.gx < minGoalX) minGoalX = g.gx;
      if (g.gx > maxGoalX) maxGoalX = g.gx;
      if (g.gy < minGoalY) minGoalY = g.gy;
      if (g.gy > maxGoalY) maxGoalY = g.gy;
    }

    const octileHeuristic = (gx: number, gy: number) => {
      const dx = gx < minGoalX ? minGoalX - gx : gx > maxGoalX ? gx - maxGoalX : 0;
      const dy = gy < minGoalY ? minGoalY - gy : gy > maxGoalY ? gy - maxGoalY : 0;
      const dMin = Math.min(dx, dy);
      const dMax = Math.max(dx, dy);
      return dMax + 0.4142 * dMin;
    };

    const startKey = start.layer * planeSize + start.gy * cols + start.gx;
    gScore[startKey] = 0;
    const heap = new BinaryMinHeap();
    heap.push({ key: startKey, f: octileHeuristic(start.gx, start.gy) });

    let foundKey = -1;
    let expansions = 0;
    const maxExpansions = 24000;

    while (heap.size > 0 && expansions < maxExpansions) {
      if ((expansions & 511) === 0 && Date.now() > routeDeadlineMs) break;
      const cur = heap.pop()!;
      if (closed[cur.key]) continue;
      closed[cur.key] = 1;
      expansions++;

      if (goalMask[cur.key]) {
        foundKey = cur.key;
        break;
      }

      const layer = (cur.key >= planeSize ? 1 : 0) as 0 | 1;
      const rem = cur.key - layer * planeSize;
      const gy = Math.floor(rem / cols);
      const gx = rem - gy * cols;
      const curG = gScore[cur.key];

      let prevDx = 0;
      let prevDy = 0;
      const pk = parent[cur.key];
      if (pk >= 0) {
        const pLayer = pk >= planeSize ? 1 : 0;
        if (pLayer === layer) {
          const pRem = pk - pLayer * planeSize;
          const pgy = Math.floor(pRem / cols);
          const pgx = pRem - pgy * cols;
          prevDx = gx - pgx;
          prevDy = gy - pgy;
        }
      }

      const layerCostMult =
        preferredLayer === "F.Cu"
          ? layer === 0
            ? 1.0
            : 1.12
          : preferredLayer === "B.Cu"
          ? layer === 1
            ? 1.0
            : 1.15
          : 1.0;

      for (const d of DIRS) {
        const nx = gx + d.dx;
        const ny = gy + d.dy;
        if (nx <= 0 || nx >= cols - 1 || ny <= 0 || ny >= rows - 1) continue;
        const cellIdx = ny * cols + nx;
        const nKey = layer * planeSize + cellIdx;
        if (closed[nKey]) continue;

        if (!goalMask[nKey] && blocked[layer][cellIdx]) continue;
        if (d.dx !== 0 && d.dy !== 0) {
          if (blocked[layer][gy * cols + nx] && blocked[layer][ny * cols + gx]) {
            continue;
          }
        }

        let bendPenalty = 0;
        if (prevDx !== 0 || prevDy !== 0) {
          if (prevDx !== d.dx || prevDy !== d.dy) {
            const dot = prevDx * d.dx + prevDy * d.dy;
            bendPenalty = dot <= 0 ? 1.5 : 0.25;
          }
        }

        const ng = curG + d.cost * layerCostMult + bendPenalty;
        if (ng < gScore[nKey]) {
          gScore[nKey] = ng;
          parent[nKey] = cur.key;
          heap.push({ key: nKey, f: ng + octileHeuristic(nx, ny) * 1.05 });
        }
      }

      // Eagerly allow clean vias between F.Cu and B.Cu so both layers share routing evenly!
      const otherLayer = (1 - layer) as 0 | 1;
      const viaCell = gy * cols + gx;
      const viaKey = otherLayer * planeSize + viaCell;
      if (!closed[viaKey] && (!viaBlocked[viaCell] || goalMask[viaKey])) {
        if (!blocked[otherLayer][viaCell] || goalMask[viaKey]) {
          const viaPenalty = 3.2;
          const ng = curG + viaPenalty;
          if (ng < gScore[viaKey]) {
            gScore[viaKey] = ng;
            parent[viaKey] = cur.key;
            heap.push({ key: viaKey, f: ng + octileHeuristic(gx, gy) * 1.05 });
          }
        }
      }
    }

    if (foundKey < 0) return null;

    const pathNodes: Array<{ gx: number; gy: number; layer: 0 | 1 }> = [];
    let k = foundKey;
    while (k >= 0) {
      const layer = (k >= planeSize ? 1 : 0) as 0 | 1;
      const rem = k - layer * planeSize;
      const gy = Math.floor(rem / cols);
      const gx = rem - gy * cols;
      pathNodes.push({ gx, gy, layer });
      k = parent[k];
    }
    pathNodes.reverse();
    return pathNodes;
  };

  const emitClean45Polyline = (
    pts: Array<{ x: number; y: number }>,
    layerIdx: 0 | 1,
    width: number,
    netName: string
  ) => {
    if (pts.length < 2) return;
    const dedup: Array<{ x: number; y: number }> = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const prev = dedup[dedup.length - 1];
      if (Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y) > 0.05) {
        dedup.push(pts[i]);
      }
    }
    if (dedup.length < 2) return;

    const simp: Array<{ x: number; y: number }> = [dedup[0]];
    for (let i = 1; i < dedup.length - 1; i++) {
      const a = simp[simp.length - 1];
      const b = dedup[i];
      const c = dedup[i + 1];
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
      if (Math.abs(cross) < 1e-3 && dot > 0) continue;
      simp.push(b);
    }
    simp.push(dedup[dedup.length - 1]);

    const chamfered: Array<{ x: number; y: number }> = [simp[0]];
    for (let i = 1; i < simp.length - 1; i++) {
      const a = chamfered[chamfered.length - 1];
      const b = simp[i];
      const c = simp[i + 1];
      const v1x = b.x - a.x;
      const v1y = b.y - a.y;
      const v2x = c.x - b.x;
      const v2y = c.y - b.y;
      const len1 = Math.hypot(v1x, v1y);
      const len2 = Math.hypot(v2x, v2y);
      if (len1 > 0.35 && len2 > 0.35) {
        const cosAngle = (v1x * v2x + v1y * v2y) / (len1 * len2);
        if (cosAngle <= 0.25) {
          const maxCut = Math.min(len1 * 0.44, len2 * 0.44);
          const candidates = [1.25, 0.85, 0.55, 0.35, 0.22]
            .map((cVal) => Math.min(cVal, maxCut))
            .filter((cVal) => cVal >= 0.18);
          let applied = false;
          for (const cut of candidates) {
            const p1 = { x: rMm(b.x - (v1x / len1) * cut), y: rMm(b.y - (v1y / len1) * cut) };
            const p2 = { x: rMm(b.x + (v2x / len2) * cut), y: rMm(b.y + (v2y / len2) * cut) };
            if (isSegmentClear(p1.x, p1.y, p2.x, p2.y, layerIdx, width, netName)) {
              chamfered.push(p1, p2);
              applied = true;
              break;
            }
          }
          if (applied) continue;
        }
      }
      chamfered.push(b);
    }
    chamfered.push(simp[simp.length - 1]);

    const layerName = layerIdx === 0 ? "F.Cu" : "B.Cu";
    for (let i = 0; i < chamfered.length - 1; i++) {
      const a = chamfered[i];
      const b = chamfered[i + 1];
      if (Math.hypot(b.x - a.x, b.y - a.y) < 0.04) continue;
      tracks.push({
        x1: rMm(a.x),
        y1: rMm(a.y),
        x2: rMm(b.x),
        y2: rMm(b.y),
        width: rMm(width),
        layer: layerName,
        netName,
      });
    }
  };

  // Route priority/DRC-flagged nets first, then fine signals, then SW/VIN, then VCC, then GND via B.Cu!
  const allNetNames = Array.from(padsByNet.keys());
  const priorityFirstUpper = new Set(
    (options.priorityNetsFirst || []).map((n) => n.trim().toUpperCase())
  );
  const netPriority = (name: string): number => {
    const u = name.toUpperCase();
    if (priorityFirstUpper.has(u)) return u === "GND" ? 85 : 2;
    if (u === "GND") return 95;
    if (u === "FB" || u === "EN" || u === "BOOT") return 10;
    if (u === "LED_A") return 18;
    if (u === "SW") return 28 + (netOrderBias % 2) * 14;
    if (u.includes("VIN_RAW")) return 35;
    if (u.includes("VIN")) return 45;
    if (name === topPlaneNet || u.includes("VOUT") || u.includes("5V") || u.includes("3V3")) {
      return 60 - (netOrderBias % 2) * 10;
    }
    return 52;
  };
  allNetNames.sort((a, b) => netPriority(a) - netPriority(b));

  const viaKeySet = new Set<string>();
  const addUniqueVia = (vx: number, vy: number, size: number, drill: number, netName: string) => {
    const k = `${Math.round(vx * 2)}:${Math.round(vy * 2)}`;
    if (viaKeySet.has(k)) return;
    viaKeySet.add(k);
    const safeSize = rMm(Math.max(MIN_PRODUCTION_VIA_SIZE_MM, size));
    const safeDrill = rMm(Math.max(0.35, Math.min(drill, rMm(safeSize - 0.3))));
    vias.push({ x: rMm(vx), y: rMm(vy), size: safeSize, drill: safeDrill, netName });
  };

  for (const netName of allNetNames) {
    const pads = padsByNet.get(netName) || [];
    if (pads.length < 2) continue;

    const u = netName.toUpperCase();
    const isGnd = u === "GND";
    const isTopPlane = options.topCopperPlane && netName === topPlaneNet;
    const isPowerNet = isGnd || isTopPlane || /vin|vout|sw|5v|3v3|12v|24v|vcc|pwr/i.test(netName);

    const customW = options.netTraceWidthsMm?.[netName] ?? options.netTraceWidthsMm?.[u];
    const baseWidth = customW
      ? Math.max(0.25, Math.min(2.5, customW))
      : isGnd
      ? Math.max(0.8, options.powerTraceWidthMm)
      : isPowerNet
      ? Math.max(0.85, options.powerTraceWidthMm)
      : options.signalTraceWidthMm;

    // Current- & track-matched via specification (ALWAYS >= 0.7mm production minimum!)
    const netViaSpec = getTrackMatchedViaSpec(baseWidth, isPowerNet);

    // Distribute nets cleanly across BOTH layers:
    // - GND -> B.Cu (solid GND plane + short SMD fanout vias straight down to B.Cu!)
    // - FB / LED_A / VIN_PROT -> B.Cu or auto so F.Cu isn't jammed!
    // - SW / +5V_OUT -> F.Cu (with free via hops to B.Cu whenever needed!)
    const userLayerPref = options.netLayerPreferences?.[netName] ?? options.netLayerPreferences?.[u];
    const preferredLayer: "F.Cu" | "B.Cu" | "auto" =
      userLayerPref ||
      (isGnd
        ? "B.Cu"
        : u === "FB" || u === "LED_A" || u.includes("VIN_PROT")
        ? "B.Cu"
        : isTopPlane
        ? "F.Cu"
        : "auto");

    const { blocked, viaBlocked } = buildObstacleGrid(netName, baseWidth, netViaSpec.size);

    // SOLID BOTTOM COPPER PLANE ROUTING (e.g. solid B.Cu GND plane or B.Cu VCC plane):
    // - Through-hole pads on this net ALREADY connect directly into the B.Cu copper polygon (ZERO tracks!)
    // - B.Cu SMD pads on this net ALREADY sit inside the B.Cu copper polygon (ZERO tracks!)
    // - F.Cu SMD pads on this net get a tiny clean fanout stub + 1 current-matched via straight down into
    //   the B.Cu copper polygon — NEVER route long B.Cu tracks snaking through the B.Cu copper polygon!
    const solidBottomPlaneNet =
      options.groundPlane &&
      !options.bottomSplitPlanes &&
      (options.bottomPlaneNet || "GND").toLowerCase() !== "none"
        ? (options.bottomPlaneNet || "GND").toUpperCase()
        : null;
    const isSolidBottomPlaneNet = Boolean(solidBottomPlaneNet && u === solidBottomPlaneNet);

    if (isSolidBottomPlaneNet) {
      const planeViaNodes: Array<{ gx: number; gy: number; layer: 0 | 1 }> = [];
      const fallbackUnviaNodes: Array<{ gx: number; gy: number; layer: 0 | 1 }> = [];

      for (const p of pads) {
        if (p.type === "thru_hole") {
          planeViaNodes.push({ gx: toGX(p.x), gy: toGY(p.y), layer: 1 });
          continue;
        }
        if (p.side === "B.Cu") {
          planeViaNodes.push({ gx: toGX(p.x), gy: toGY(p.y), layer: 1 });
          continue;
        }
        // Match via size to the component's current class:
        // High-current power parts (caps, diodes, buck IC, connectors) -> big power via (1.2-1.3mm / 0.6mm drill)
        // Low-current indicator/control parts (LED, divider resistor) -> compact production via (0.7mm / 0.35mm drill)
        const padIsPower = isPowerComponentRole(p.fpRole);
        const padViaSpec = padIsPower
          ? getTrackMatchedViaSpec(Math.max(0.9, options.powerTraceWidthMm), true)
          : getTrackMatchedViaSpec(options.signalTraceWidthMm, false);
        const viaHalfClear = padViaSpec.size / 2 + 0.05;
        const stubTargetW = padIsPower ? Math.min(baseWidth, Math.max(0.55, Math.min(p.w, p.h) * 0.8)) : Math.min(0.42, baseWidth);

        const esc = findPadEscape(p, blocked, stubTargetW);
        const anchor = esc.stubWaypoints[esc.stubWaypoints.length - 1];
        let viaPlaced = false;
        const bx = toGX(anchor.x);
        const by = toGY(anchor.y);
        for (let rad = 0; rad <= 10 && !viaPlaced; rad++) {
          for (let dy = -rad; dy <= rad && !viaPlaced; dy++) {
            for (let dx = -rad; dx <= rad && !viaPlaced; dx++) {
              if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
              const gx = bx + dx;
              const gy = by + dy;
              if (gx <= 1 || gx >= cols - 2 || gy <= 1 || gy >= rows - 2) continue;
              const cell = gy * cols + gx;
              if (blocked[1][cell]) continue;
              const wx = toWX(gx);
              const wy = toWY(gy);
              if (
                isPointClear(wx, wy, 0, viaHalfClear, netName, 0.04) &&
                isPointClear(wx, wy, 1, viaHalfClear, netName, 0.04) &&
                isSegmentClear(anchor.x, anchor.y, wx, wy, 0, Math.min(stubTargetW, esc.stubWidth), netName)
              ) {
                for (let i = 0; i < esc.stubWaypoints.length - 1; i++) {
                  tracks.push({
                    x1: esc.stubWaypoints[i].x,
                    y1: esc.stubWaypoints[i].y,
                    x2: esc.stubWaypoints[i + 1].x,
                    y2: esc.stubWaypoints[i + 1].y,
                    width: rMm(esc.stubWidth),
                    layer: p.side,
                    netName,
                  });
                }
                if (Math.hypot(wx - anchor.x, wy - anchor.y) > 0.04) {
                  tracks.push({
                    x1: anchor.x,
                    y1: anchor.y,
                    x2: wx,
                    y2: wy,
                    width: rMm(Math.min(stubTargetW, esc.stubWidth)),
                    layer: p.side,
                    netName,
                  });
                }
                addUniqueVia(wx, wy, padViaSpec.size, padViaSpec.drill, netName);
                planeViaNodes.push({ gx, gy, layer: 1 });
                viaPlaced = true;
              }
            }
          }
        }
        if (!viaPlaced) {
          for (let i = 0; i < esc.stubWaypoints.length - 1; i++) {
            tracks.push({
              x1: esc.stubWaypoints[i].x,
              y1: esc.stubWaypoints[i].y,
              x2: esc.stubWaypoints[i + 1].x,
              y2: esc.stubWaypoints[i + 1].y,
              width: rMm(esc.stubWidth),
              layer: p.side,
              netName,
            });
          }
          fallbackUnviaNodes.push({ gx: esc.gx, gy: esc.gy, layer: esc.layer });
        }
      }

      // Only if a super-cramped F.Cu SMD pad could NOT fit a nearby via, route a tiny F.Cu hop
      // to the nearest via/THT node — NEVER draw redundant B.Cu tracks through the B.Cu polygon!
      if (fallbackUnviaNodes.length > 0 && planeViaNodes.length > 0) {
        const hopW = Math.max(0.5, Math.min(0.8, baseWidth));
        const hopVia = getTrackMatchedViaSpec(hopW, true);
        const hopGrid = buildObstacleGrid(netName, hopW, hopVia.size);
        for (const fn of fallbackUnviaNodes) {
          const targets = planeViaNodes.map((v) => ({ gx: v.gx, gy: v.gy, layer: 0 as const }));
          const route = runOctilinearAStar(fn, targets, hopGrid.blocked, hopGrid.viaBlocked, "F.Cu");
          if (route && route.length >= 2) {
            let runLayer = route[0].layer;
            let runPts: Array<{ x: number; y: number }> = [
              { x: toWX(route[0].gx), y: toWY(route[0].gy) },
            ];
            for (let i = 1; i < route.length; i++) {
              const cur = route[i];
              const wx = toWX(cur.gx);
              const wy = toWY(cur.gy);
              if (cur.layer !== runLayer) {
                emitClean45Polyline(runPts, runLayer, hopW, netName);
                addUniqueVia(wx, wy, hopVia.size, hopVia.drill, netName);
                runLayer = cur.layer;
                runPts = [{ x: wx, y: wy }];
              } else {
                runPts.push({ x: wx, y: wy });
              }
            }
            emitClean45Polyline(runPts, runLayer, hopW, netName);
          }
        }
      }
      continue;
    }

    // Standard 2-layer octilinear routing for all signal & power nets
    const escapes = pads.map((p) => ({
      pad: p,
      esc: findPadEscape(p, blocked, baseWidth),
    }));

    for (const item of escapes) {
      for (let i = 0; i < item.esc.stubWaypoints.length - 1; i++) {
        const a = item.esc.stubWaypoints[i];
        const b = item.esc.stubWaypoints[i + 1];
        if (Math.hypot(b.x - a.x, b.y - a.y) > 0.04) {
          tracks.push({
            x1: a.x,
            y1: a.y,
            x2: b.x,
            y2: b.y,
            width: rMm(item.esc.stubWidth),
            layer: item.esc.layer === 0 ? "F.Cu" : "B.Cu",
            netName,
          });
        }
      }
    }

    const connectedCells: Array<{ gx: number; gy: number; layer: 0 | 1 }> = [
      { gx: escapes[0].esc.gx, gy: escapes[0].esc.gy, layer: escapes[0].esc.layer },
    ];
    const visited = new Set<number>([0]);

    while (visited.size < escapes.length) {
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = 0; i < escapes.length; i++) {
        if (visited.has(i)) continue;
        for (const vi of visited) {
          const d = Math.hypot(
            escapes[i].pad.x - escapes[vi].pad.x,
            escapes[i].pad.y - escapes[vi].pad.y
          );
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }
      }
      if (bestIdx < 0) break;
      visited.add(bestIdx);

      const startEsc = escapes[bestIdx].esc;
      let route = runOctilinearAStar(
        { gx: startEsc.gx, gy: startEsc.gy, layer: startEsc.layer },
        connectedCells,
        blocked,
        viaBlocked,
        preferredLayer
      );

      let usedWidth = baseWidth;
      let usedViaSpec = netViaSpec;
      if (!route && baseWidth > 0.42) {
        // NEVER shrink 1A power tracks down to 0.5mm! Keep power tracks >= 0.75mm!
        usedWidth = isPowerNet
          ? Math.max(0.75, rMm(baseWidth * 0.8))
          : Math.max(0.28, rMm(baseWidth * 0.75));
        usedViaSpec = getTrackMatchedViaSpec(usedWidth, isPowerNet);
        const retryGrid = buildObstacleGrid(netName, usedWidth, usedViaSpec.size);
        route = runOctilinearAStar(
          { gx: startEsc.gx, gy: startEsc.gy, layer: startEsc.layer },
          connectedCells,
          retryGrid.blocked,
          retryGrid.viaBlocked,
          "auto"
        );
      }

      if (route && route.length >= 1) {
        let runLayer = route[0].layer;
        let runPts: Array<{ x: number; y: number }> = [
          { x: toWX(route[0].gx), y: toWY(route[0].gy) },
        ];
        for (let i = 1; i < route.length; i++) {
          const cur = route[i];
          const wx = toWX(cur.gx);
          const wy = toWY(cur.gy);
          if (cur.layer !== runLayer) {
            emitClean45Polyline(runPts, runLayer, usedWidth, netName);
            addUniqueVia(wx, wy, usedViaSpec.size, usedViaSpec.drill, netName);
            runLayer = cur.layer;
            runPts = [{ x: wx, y: wy }];
          } else {
            runPts.push({ x: wx, y: wy });
          }
        }
        emitClean45Polyline(runPts, runLayer, usedWidth, netName);

        for (let i = 0; i < route.length; i += 2) connectedCells.push(route[i]);
        connectedCells.push(route[route.length - 1]);
      } else {
        connectedCells.push({ gx: startEsc.gx, gy: startEsc.gy, layer: startEsc.layer });
      }
    }
  }

  // Global 90-degree elbow eliminator pass: chamfers EVERY remaining degree-2 ~90° bend
  // (including pad-escape-stub to A*-route transitions!) into a crisp 45° miter!
  const isAnchorPt = (wx: number, wy: number): boolean => {
    for (const p of allPads) {
      if (Math.hypot(wx - p.x, wy - p.y) < 0.08) return true;
    }
    for (const v of vias) {
      if (Math.hypot(wx - v.x, wy - v.y) < 0.08) return true;
    }
    return false;
  };

  const ptKey = (x: number, y: number) => `${Math.round(x * 50)}:${Math.round(y * 50)}`;

  for (let pass90 = 0; pass90 < 2; pass90++) {
    const incident = new Map<string, Array<{ idx: number; end: 1 | 2 }>>();
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      const k1 = `${t.layer}|${t.netName}|${ptKey(t.x1, t.y1)}`;
      const k2 = `${t.layer}|${t.netName}|${ptKey(t.x2, t.y2)}`;
      if (!incident.has(k1)) incident.set(k1, []);
      if (!incident.has(k2)) incident.set(k2, []);
      incident.get(k1)!.push({ idx: i, end: 1 });
      incident.get(k2)!.push({ idx: i, end: 2 });
    }

    const addedSegs: PcbTrackSegment[] = [];
    for (const entries of incident.values()) {
      if (entries.length !== 2) continue;
      const e1 = entries[0];
      const e2 = entries[1];
      if (e1.idx === e2.idx) continue;
      const s1 = tracks[e1.idx];
      const s2 = tracks[e2.idx];

      const bx = e1.end === 1 ? s1.x1 : s1.x2;
      const by = e1.end === 1 ? s1.y1 : s1.y2;
      if (isAnchorPt(bx, by)) continue;

      const ax = e1.end === 1 ? s1.x2 : s1.x1;
      const ay = e1.end === 1 ? s1.y2 : s1.y1;
      const cx = e2.end === 1 ? s2.x2 : s2.x1;
      const cy = e2.end === 1 ? s2.y2 : s2.y1;

      // Vectors pointing AWAY from shared corner B -> A and B -> C
      const u1x = ax - bx;
      const u1y = ay - by;
      const u2x = cx - bx;
      const u2y = cy - by;
      const len1 = Math.hypot(u1x, u1y);
      const len2 = Math.hypot(u2x, u2y);
      if (len1 < 0.35 || len2 < 0.35) continue;

      // Angle between incoming (A->B) and outgoing (B->C): cosTurn = -(u1·u2)/(len1*len2)
      const cosTurn = -(u1x * u2x + u1y * u2y) / (len1 * len2);
      // Skip collinear/45-deg gentle turns (cosTurn > 0.35 means <= ~70 deg turn -> already 45-deg smooth!)
      if (cosTurn > 0.35) continue;

      const layerIdx: 0 | 1 = s1.layer === "F.Cu" ? 0 : 1;
      const w = Math.min(s1.width, s2.width);
      const maxCut = Math.min(len1 * 0.42, len2 * 0.42);
      const cutTries = [1.1, 0.75, 0.5, 0.32, 0.2]
        .map((c) => Math.min(c, maxCut))
        .filter((c) => c >= 0.16);

      for (const cut of cutTries) {
        const p1x = rMm(bx + (u1x / len1) * cut);
        const p1y = rMm(by + (u1y / len1) * cut);
        const p2x = rMm(bx + (u2x / len2) * cut);
        const p2y = rMm(by + (u2y / len2) * cut);
        if (isSegmentClear(p1x, p1y, p2x, p2y, layerIdx, w, s1.netName)) {
          if (e1.end === 1) {
            s1.x1 = p1x;
            s1.y1 = p1y;
          } else {
            s1.x2 = p1x;
            s1.y2 = p1y;
          }
          if (e2.end === 1) {
            s2.x1 = p2x;
            s2.y1 = p2y;
          } else {
            s2.x2 = p2x;
            s2.y2 = p2y;
          }
          addedSegs.push({
            x1: p1x,
            y1: p1y,
            x2: p2x,
            y2: p2y,
            width: rMm(w),
            layer: s1.layer,
            netName: s1.netName,
          });
          break;
        }
      }
    }
    if (addedSegs.length === 0) break;
    tracks.push(...addedSegs);
  }

  return { tracks, vias };
}

// ---------------------------------------------------------------------------
// FULL-BOARD FILLED COPPER POLYGON GENERATOR (TOP VCC + BOTTOM GND!)
// ---------------------------------------------------------------------------

function signedPolygonArea(pts: Array<{ x: number; y: number }>): number {
  let a = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % n];
    a += p.x * q.y - q.x * p.y;
  }
  return a * 0.5;
}

function pointInPolygon(x: number, y: number, poly: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function simplifyClosedContourRdp(
  pts: Array<{ x: number; y: number }>,
  epsilon: number
): Array<{ x: number; y: number }> {
  const n = pts.length;
  if (n <= 4) return pts;

  // Pick two farthest points to split the closed loop cleanly without introducing a seam kink
  let idxA = 0;
  let maxDist = -1;
  for (let i = 1; i < n; i++) {
    const d = Math.hypot(pts[i].x - pts[0].x, pts[i].y - pts[0].y);
    if (d > maxDist) {
      maxDist = d;
      idxA = i;
    }
  }
  const rdpOpen = (
    arr: Array<{ x: number; y: number }>,
    eps: number
  ): Array<{ x: number; y: number }> => {
    if (arr.length <= 2) return arr;
    const first = arr[0];
    const last = arr[arr.length - 1];
    let bestD = -1;
    let bestI = 0;
    for (let i = 1; i < arr.length - 1; i++) {
      const d = pointToSegmentDist(arr[i].x, arr[i].y, first.x, first.y, last.x, last.y);
      if (d > bestD) {
        bestD = d;
        bestI = i;
      }
    }
    if (bestD > eps) {
      const left = rdpOpen(arr.slice(0, bestI + 1), eps);
      const right = rdpOpen(arr.slice(bestI), eps);
      return left.slice(0, -1).concat(right);
    }
    return [first, last];
  };

  const chain1 = pts.slice(0, idxA + 1);
  const chain2 = pts.slice(idxA).concat([pts[0]]);
  const s1 = rdpOpen(chain1, epsilon);
  const s2 = rdpOpen(chain2, epsilon);
  const merged = s1.slice(0, -1).concat(s2.slice(0, -1));

  // Drop near-duplicate adjacent vertices
  const clean: Array<{ x: number; y: number }> = [];
  for (const p of merged) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 0.02) {
      clean.push({ x: rMm(p.x), y: rMm(p.y) });
    }
  }
  if (
    clean.length > 2 &&
    Math.hypot(clean[0].x - clean[clean.length - 1].x, clean[0].y - clean[clean.length - 1].y) <= 0.02
  ) {
    clean.pop();
  }
  return clean.length >= 3 ? clean : pts.map((p) => ({ x: rMm(p.x), y: rMm(p.y) }));
}

function mergeHolesIntoOuterPolygon(
  outer: Array<{ x: number; y: number }>,
  holes: Array<Array<{ x: number; y: number }>>
): Array<{ x: number; y: number }> {
  if (holes.length === 0) return outer;
  let poly = outer.slice();

  // Process holes from rightmost to leftmost so each keyhole bridge never crosses an unmerged hole
  const sortedHoles = holes
    .map((h) => {
      let maxIdx = 0;
      for (let i = 1; i < h.length; i++) {
        if (h[i].x > h[maxIdx].x || (h[i].x === h[maxIdx].x && h[i].y < h[maxIdx].y)) {
          maxIdx = i;
        }
      }
      return { hole: h, maxIdx, maxX: h[maxIdx].x };
    })
    .sort((a, b) => b.maxX - a.maxX);

  for (const item of sortedHoles) {
    const h = item.hole;
    const m = h[item.maxIdx];
    const n = poly.length;

    // Cast ray (+X) from rightmost hole vertex m to find the nearest visible point/vertex on poly
    let bestRayX = Infinity;
    let bestEdgeIdx = -1;
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      if ((a.y <= m.y && b.y >= m.y) || (b.y <= m.y && a.y >= m.y)) {
        const dy = b.y - a.y;
        if (Math.abs(dy) < 1e-9) {
          if (Math.max(a.x, b.x) >= m.x) {
            const rx = Math.max(m.x, Math.min(a.x, b.x));
            if (rx < bestRayX) {
              bestRayX = rx;
              bestEdgeIdx = i;
            }
          }
        } else {
          const t = (m.y - a.y) / dy;
          if (t >= 0 && t <= 1) {
            const rx = a.x + t * (b.x - a.x);
            if (rx >= m.x - 1e-6 && rx < bestRayX) {
              bestRayX = rx;
              bestEdgeIdx = i;
            }
          }
        }
      }
    }

    // Choose bridge vertex on outer poly (preferring visible endpoint of intersected edge, else nearest vertex)
    let bridgeIdx = 0;
    if (bestEdgeIdx >= 0) {
      const a = poly[bestEdgeIdx];
      const b = poly[(bestEdgeIdx + 1) % n];
      const candIdx = a.x >= b.x ? bestEdgeIdx : (bestEdgeIdx + 1) % n;
      const candPt = poly[candIdx];
      // Check if any reflex vertex sits inside triangle (m, rayHit, candPt)
      const rayPt = { x: bestRayX, y: m.y };
      const sign = (p1: { x: number; y: number }, p2: { x: number; y: number }, p3: { x: number; y: number }) =>
        (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
      const inTri = (pt: { x: number; y: number }) => {
        const d1 = sign(pt, m, rayPt);
        const d2 = sign(pt, rayPt, candPt);
        const d3 = sign(pt, candPt, m);
        const hasNeg = d1 < -1e-6 || d2 < -1e-6 || d3 < -1e-6;
        const hasPos = d1 > 1e-6 || d2 > 1e-6 || d3 > 1e-6;
        return !(hasNeg && hasPos);
      };
      bridgeIdx = candIdx;
      let bestAngle = Infinity;
      let bestDist = Infinity;
      for (let i = 0; i < n; i++) {
        if (i === candIdx) continue;
        const v = poly[i];
        if (v.x < m.x - 1e-6) continue;
        if (inTri(v)) {
          const ang = Math.abs(Math.atan2(v.y - m.y, v.x - m.x));
          const dist = Math.hypot(v.x - m.x, v.y - m.y);
          if (ang < bestAngle - 1e-5 || (Math.abs(ang - bestAngle) <= 1e-5 && dist < bestDist)) {
            bestAngle = ang;
            bestDist = dist;
            bridgeIdx = i;
          }
        }
      }
    } else {
      let bestD = Infinity;
      for (let i = 0; i < n; i++) {
        const d = Math.hypot(poly[i].x - m.x, poly[i].y - m.y);
        if (d < bestD) {
          bestD = d;
          bridgeIdx = i;
        }
      }
    }

    // Splice hole loop into outer polygon via standard KiCad zero-width keyhole bridge
    const rotatedHole: Array<{ x: number; y: number }> = [];
    for (let k = 0; k < h.length; k++) {
      rotatedHole.push(h[(item.maxIdx + k) % h.length]);
    }
    const nextPoly: Array<{ x: number; y: number }> = [];
    for (let i = 0; i <= bridgeIdx; i++) nextPoly.push(poly[i]);
    for (const hp of rotatedHole) nextPoly.push(hp);
    nextPoly.push(rotatedHole[0]);
    nextPoly.push(poly[bridgeIdx]);
    for (let i = bridgeIdx + 1; i < n; i++) nextPoly.push(poly[i]);
    poly = nextPoly;
  }

  return poly;
}

/**
 * Generates razor-smooth copper polygon pours using a high-resolution Signed Distance Field
 * (SDF) + Marching Squares iso-contour tracer (0.20mm cells with exact edge interpolation)
 * + Douglas-Peucker simplification + keyhole hole-bridging.
 * Produces smooth 45-degree diagonal track clearances and circular pad/via cutouts with ZERO
 * stair-step jaggedness!
 */
function buildFilledCopperZone(
  layer: "F.Cu" | "B.Cu",
  netName: string,
  originX: number,
  originY: number,
  widthMm: number,
  heightMm: number,
  footprints: PcbPlacedFootprint[],
  tracks: PcbTrackSegment[],
  vias: PcbViaItem[],
  zoneClearance = 0.35,
  regionXRange?: [number, number]
): PcbCopperZone {
  const inset = 0.55;
  const fullX0 = rMm(originX + inset);
  const fullX1 = rMm(originX + widthMm - inset);
  const x0 = regionXRange ? rMm(Math.max(fullX0, regionXRange[0])) : fullX0;
  const x1 = regionXRange ? rMm(Math.min(fullX1, regionXRange[1])) : fullX1;
  const y0 = rMm(originY + inset);
  const y1 = rMm(originY + heightMm - inset);

  const outline = [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ];

  if (x1 - x0 < 1.2 || y1 - y0 < 1.2) {
    return {
      netName,
      layer,
      clearance: zoneClearance,
      minThickness: 0.25,
      outline,
      filledPolygons: [],
    };
  }

  // Analytical obstacle primitives for smooth SDF evaluation
  const rectObs: Array<{ cx: number; cy: number; hw: number; hh: number; r: number }> = [];
  const circleObs: Array<{ x: number; y: number; r: number }> = [];
  const segObs: Array<{ x1: number; y1: number; x2: number; y2: number; r: number }> = [];

  for (const fp of footprints) {
    if (fp.role === "mounting_hole") {
      circleObs.push({ x: fp.x, y: fp.y, r: fp.bodyW / 2 + zoneClearance + 0.35 });
      continue;
    }
    for (const pad of fp.pads) {
      if (pad.netName && pad.netName === netName) continue;
      if (pad.type === "smd" && fp.side !== layer) continue;
      const wp = getWorldPadPos(fp, pad);
      const wd = getWorldPadDims(fp, pad);
      if (pad.shape === "circle") {
        circleObs.push({ x: wp.x, y: wp.y, r: Math.max(wd.w, wd.h) / 2 + zoneClearance + 0.08 });
      } else {
        rectObs.push({
          cx: wp.x,
          cy: wp.y,
          hw: wd.w / 2,
          hh: wd.h / 2,
          r: zoneClearance + 0.08,
        });
      }
    }
  }

  for (const v of vias) {
    if (v.netName === netName) continue;
    circleObs.push({ x: v.x, y: v.y, r: v.size / 2 + zoneClearance + 0.08 });
  }

  for (const t of tracks) {
    if (t.netName === netName || t.layer !== layer) continue;
    segObs.push({
      x1: t.x1,
      y1: t.y1,
      x2: t.x2,
      y2: t.y2,
      r: t.width / 2 + zoneClearance + 0.08,
    });
  }

  // Evaluate signed distance (>0 inside copper pour, <0 inside obstacle or outside outline)
  const cell = 0.2;
  const nx = Math.max(4, Math.ceil((x1 - x0) / cell)) + 2; // 1-cell negative padding on each side
  const ny = Math.max(4, Math.ceil((y1 - y0) / cell)) + 2;
  const gx0 = x0 - cell;
  const gy0 = y0 - cell;
  const sdf = new Float32Array((nx + 1) * (ny + 1));

  for (let iy = 0; iy <= ny; iy++) {
    const wy = gy0 + iy * cell;
    const rowOff = iy * (nx + 1);
    const dyBox = Math.min(wy - y0, y1 - wy);
    for (let ix = 0; ix <= nx; ix++) {
      const wx = gx0 + ix * cell;
      let d = Math.min(wx - x0, x1 - wx, dyBox);
      if (d > -cell) {
        for (let i = 0; i < rectObs.length; i++) {
          const ro = rectObs[i];
          const qx = Math.abs(wx - ro.cx) - ro.hw;
          const qy = Math.abs(wy - ro.cy) - ro.hh;
          const ox = qx > 0 ? qx : 0;
          const oy = qy > 0 ? qy : 0;
          const dist = Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - ro.r;
          if (dist < d) d = dist;
        }
        for (let i = 0; i < circleObs.length; i++) {
          const co = circleObs[i];
          const dist = Math.hypot(wx - co.x, wy - co.y) - co.r;
          if (dist < d) d = dist;
        }
        for (let i = 0; i < segObs.length; i++) {
          const so = segObs[i];
          const dist = pointToSegmentDist(wx, wy, so.x1, so.y1, so.x2, so.y2) - so.r;
          if (dist < d) d = dist;
        }
      }
      // Avoid exact 0.0 to keep Marching Squares edge crossings strictly unambiguous
      sdf[rowOff + ix] = d === 0 ? 1e-6 : d;
    }
  }

  // Oriented Marching Squares with exact edge linear interpolation & shared-edge keying
  const nextEdge = new Map<string, string>();
  const edgePt = new Map<string, { x: number; y: number }>();

  const interpH = (ix: number, iy: number, vA: number, vB: number): string => {
    const key = `H:${ix}:${iy}`;
    if (!edgePt.has(key)) {
      const t = vA / (vA - vB);
      edgePt.set(key, {
        x: gx0 + (ix + Math.max(0.001, Math.min(0.999, t))) * cell,
        y: gy0 + iy * cell,
      });
    }
    return key;
  };
  const interpV = (ix: number, iy: number, vA: number, vB: number): string => {
    const key = `V:${ix}:${iy}`;
    if (!edgePt.has(key)) {
      const t = vA / (vA - vB);
      edgePt.set(key, {
        x: gx0 + ix * cell,
        y: gy0 + (iy + Math.max(0.001, Math.min(0.999, t))) * cell,
      });
    }
    return key;
  };

  for (let iy = 0; iy < ny; iy++) {
    const r0 = iy * (nx + 1);
    const r1 = (iy + 1) * (nx + 1);
    for (let ix = 0; ix < nx; ix++) {
      const v00 = sdf[r0 + ix];
      const v10 = sdf[r0 + ix + 1];
      const v11 = sdf[r1 + ix + 1];
      const v01 = sdf[r1 + ix];
      const b00 = v00 >= 0;
      const b10 = v10 >= 0;
      const b11 = v11 >= 0;
      const b01 = v01 >= 0;
      if (b00 === b10 && b10 === b11 && b11 === b01) continue;

      const ins: string[] = [];
      const outs: string[] = [];
      if (b00 && !b10) ins.push(interpH(ix, iy, v00, v10));
      else if (!b00 && b10) outs.push(interpH(ix, iy, v00, v10));

      if (b10 && !b11) ins.push(interpV(ix + 1, iy, v10, v11));
      else if (!b10 && b11) outs.push(interpV(ix + 1, iy, v10, v11));

      if (b11 && !b01) ins.push(interpH(ix, iy + 1, v01, v11));
      else if (!b11 && b01) outs.push(interpH(ix, iy + 1, v01, v11));

      if (b01 && !b00) ins.push(interpV(ix, iy, v00, v01));
      else if (!b01 && b00) outs.push(interpV(ix, iy, v00, v01));

      if (ins.length === 1 && outs.length === 1) {
        nextEdge.set(ins[0], outs[0]);
      } else if (ins.length === 2 && outs.length === 2) {
        const vMid = 0.25 * (v00 + v10 + v11 + v01);
        if (vMid >= 0) {
          nextEdge.set(ins[0], outs[0]);
          nextEdge.set(ins[1], outs[1]);
        } else {
          nextEdge.set(ins[0], outs[1]);
          nextEdge.set(ins[1], outs[0]);
        }
      }
    }
  }

  // Trace closed loops
  const visited = new Set<string>();
  const outerLoops: Array<{ pts: Array<{ x: number; y: number }>; area: number }> = [];
  const holeLoops: Array<{ pts: Array<{ x: number; y: number }>; area: number }> = [];

  for (const startKey of nextEdge.keys()) {
    if (visited.has(startKey)) continue;
    const loopPts: Array<{ x: number; y: number }> = [];
    let cur: string | undefined = startKey;
    let guard = 0;
    while (cur && !visited.has(cur) && guard < 20000) {
      visited.add(cur);
      const pt = edgePt.get(cur);
      if (pt) loopPts.push(pt);
      cur = nextEdge.get(cur);
      guard++;
    }
    if (loopPts.length < 3 || cur !== startKey) continue;

    const simplified = simplifyClosedContourRdp(loopPts, 0.035);
    const area = signedPolygonArea(simplified);
    if (area >= 0.65) {
      outerLoops.push({ pts: simplified, area });
    } else if (area <= -0.1) {
      holeLoops.push({ pts: simplified, area });
    }
  }

  // Pair each hole with its smallest enclosing outer contour and bridge via clean KiCad keyholes
  outerLoops.sort((a, b) => a.area - b.area);
  const holesForOuter: Array<Array<Array<{ x: number; y: number }>>> = outerLoops.map(() => []);
  for (const hole of holeLoops) {
    const sample = hole.pts[0];
    for (let oi = 0; oi < outerLoops.length; oi++) {
      if (pointInPolygon(sample.x, sample.y, outerLoops[oi].pts)) {
        holesForOuter[oi].push(hole.pts);
        break;
      }
    }
  }

  const filledPolygons: Array<Array<{ x: number; y: number }>> = [];
  for (let oi = 0; oi < outerLoops.length; oi++) {
    const merged = mergeHolesIntoOuterPolygon(outerLoops[oi].pts, holesForOuter[oi]);
    if (merged.length >= 3) {
      filledPolygons.push(merged);
    }
  }

  return {
    netName,
    layer,
    clearance: zoneClearance,
    minThickness: 0.25,
    outline,
    filledPolygons,
  };
}

// ---------------------------------------------------------------------------
// BUILT-IN GEOMETRIC DESIGN RULE CHECKER (DRC)
// ---------------------------------------------------------------------------

export function runInternalPcbDrc(
  stage: PcbBuildStage,
  originX: number,
  originY: number,
  widthMm: number,
  heightMm: number,
  footprints: PcbPlacedFootprint[],
  tracks: PcbTrackSegment[],
  vias: PcbViaItem[],
  options: PcbBoardOptions,
  passesRun = 1
): PcbDrcReport {
  const violations: PcbDrcViolation[] = [];
  const minClearance = Math.max(0.18, (options.clearanceMm ?? 0.25) - 0.04);
  const edgeClearance = 0.4;

  const isThtFp = (fp: PcbPlacedFootprint) =>
    fp.role === "mounting_hole" || fp.pads.some((p) => p.type !== "smd");

  // 1. Courtyard overlap check (applies to ALL stages!)
  for (let i = 0; i < footprints.length; i++) {
    for (let j = i + 1; j < footprints.length; j++) {
      const a = footprints[i];
      const b = footprints[j];
      if (a.side !== b.side && !isThtFp(a) && !isThtFp(b)) continue;
      const ba = getWorldCourtyardBox(a, 0.35);
      const bb = getWorldCourtyardBox(b, 0.35);
      const ox = Math.min(ba.x2, bb.x2) - Math.max(ba.x1, bb.x1);
      const oy = Math.min(ba.y2, bb.y2) - Math.max(ba.y1, bb.y1);
      if (ox > 0.05 && oy > 0.05) {
        violations.push({
          code: "courtyard_overlap",
          severity: "error",
          message: `Courtyard overlap between ${a.ref} and ${b.ref} (${rMm(ox)}x${rMm(oy)} mm)`,
          refs: [a.ref, b.ref],
          x: rMm((a.x + b.x) / 2),
          y: rMm((a.y + b.y) / 2),
        });
      }
    }
  }

  // Placement / outline / polygons stages: check courtyard & board boundary only (not yet routed!)
  if (stage !== "routed") {
    const errorCount = violations.filter((v) => v.severity === "error").length;
    return {
      passed: errorCount === 0,
      errorCount,
      warningCount: 0,
      unroutedCount: 0,
      passesRun,
      violations,
    };
  }

  const worldPads: Array<{
    ref: string;
    pin: string;
    x: number;
    y: number;
    w: number;
    h: number;
    type: PcbFootprintPad["type"];
    side: "F.Cu" | "B.Cu";
    netName: string;
  }> = [];

  for (const fp of footprints) {
    for (const pad of fp.pads) {
      const wp = getWorldPadPos(fp, pad);
      const wd = getWorldPadDims(fp, pad);
      worldPads.push({
        ref: fp.ref,
        pin: pad.num,
        x: wp.x,
        y: wp.y,
        w: wd.w,
        h: wd.h,
        type: pad.type,
        side: fp.side,
        netName: pad.netName || "",
      });

      if (fp.role !== "mounting_hole") {
        if (
          wp.x - wd.w / 2 < originX + edgeClearance ||
          wp.x + wd.w / 2 > originX + widthMm - edgeClearance ||
          wp.y - wd.h / 2 < originY + edgeClearance ||
          wp.y + wd.h / 2 > originY + heightMm - edgeClearance
        ) {
          violations.push({
            code: "edge_clearance",
            severity: "error",
            message: `Pad ${fp.ref}:${pad.num} is too close to board edge.`,
            refs: [fp.ref],
            x: wp.x,
            y: wp.y,
          });
        }
      }
    }
  }

  for (const t of tracks) {
    const hw = t.width / 2;
    if (
      Math.min(t.x1, t.x2) - hw < originX + edgeClearance ||
      Math.max(t.x1, t.x2) + hw > originX + widthMm - edgeClearance ||
      Math.min(t.y1, t.y2) - hw < originY + edgeClearance ||
      Math.max(t.y1, t.y2) + hw > originY + heightMm - edgeClearance
    ) {
      violations.push({
        code: "edge_clearance",
        severity: "error",
        message: `Track on ${t.layer} (${t.netName}) violates Edge.Cuts clearance.`,
        layer: t.layer,
        netName: t.netName,
        x: t.x1,
        y: t.y1,
      });
    }

    for (const p of worldPads) {
      if (p.netName && p.netName === t.netName) continue;
      if (p.type === "smd" && p.side !== t.layer) continue;
      const d = segmentToRectDist(
        t.x1,
        t.y1,
        t.x2,
        t.y2,
        p.x - p.w / 2,
        p.y - p.h / 2,
        p.x + p.w / 2,
        p.y + p.h / 2
      );
      if (d < hw + minClearance) {
        violations.push({
          code: "track_pad_clearance",
          severity: "error",
          message: `Track (${t.netName}) on ${t.layer} overlaps/violates clearance to ${p.ref}:${p.pin} (${p.netName || "NPTH"}) [gap=${rMm(d - hw)}mm].`,
          layer: t.layer,
          netName: t.netName,
          refs: [p.ref],
          x: p.x,
          y: p.y,
        });
      }
    }
  }

  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const a = tracks[i];
      const b = tracks[j];
      if (a.layer !== b.layer || a.netName === b.netName) continue;
      const d = segmentToSegmentDist(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2);
      if (d < a.width / 2 + b.width / 2 + minClearance) {
        violations.push({
          code: "track_track_clearance",
          severity: "error",
          message: `Tracks (${a.netName}) and (${b.netName}) violate clearance on ${a.layer}.`,
          layer: a.layer,
          netName: a.netName,
          x: rMm((a.x1 + b.x1) / 2),
          y: rMm((a.y1 + b.y1) / 2),
        });
      }
    }
  }

  for (let i = 0; i < vias.length; i++) {
    const v = vias[i];
    if (v.size < MIN_PRODUCTION_VIA_SIZE_MM - 0.001) {
      violations.push({
        code: "via_too_small",
        severity: "error",
        message: `Via (${v.netName}) size ${v.size}mm is below production minimum ${MIN_PRODUCTION_VIA_SIZE_MM}mm.`,
        netName: v.netName,
        x: v.x,
        y: v.y,
      });
    }
    const isHighCurrentPowerNet = /vin|vout|sw|5v|3v3|12v|24v|vcc|pwr/i.test(v.netName);
    if (isHighCurrentPowerNet && (v.size < 1.0 || v.drill < 0.5)) {
      violations.push({
        code: "via_under_rated",
        severity: "error",
        message: `Power via (${v.netName}) size=${v.size}mm/drill=${v.drill}mm is under-rated for power current.`,
        netName: v.netName,
        x: v.x,
        y: v.y,
      });
    }
    for (const p of worldPads) {
      if (p.netName && p.netName === v.netName) continue;
      const d = segmentToRectDist(
        v.x,
        v.y,
        v.x,
        v.y,
        p.x - p.w / 2,
        p.y - p.h / 2,
        p.x + p.w / 2,
        p.y + p.h / 2
      );
      if (d < v.size / 2 + minClearance) {
        violations.push({
          code: "via_clearance",
          severity: "error",
          message: `Via (${v.netName}) violates clearance to pad ${p.ref}:${p.pin}.`,
          netName: v.netName,
          refs: [p.ref],
          x: v.x,
          y: v.y,
        });
      }
    }
    for (const t of tracks) {
      if (t.netName === v.netName) continue;
      const d = pointToSegmentDist(v.x, v.y, t.x1, t.y1, t.x2, t.y2);
      if (d < v.size / 2 + t.width / 2 + minClearance) {
        violations.push({
          code: "via_clearance",
          severity: "error",
          message: `Via (${v.netName}) violates clearance to track (${t.netName}) on ${t.layer}.`,
          layer: t.layer,
          netName: v.netName,
          x: v.x,
          y: v.y,
        });
      }
    }
  }

  // Connectivity check (0 unrouted nets!)
  let unroutedCount = 0;
  const padsByNet = new Map<string, typeof worldPads>();
  for (const p of worldPads) {
    if (!p.netName) continue;
    const arr = padsByNet.get(p.netName) || [];
    arr.push(p);
    padsByNet.set(p.netName, arr);
  }

  for (const [netName, netPads] of padsByNet.entries()) {
    if (netPads.length < 2) continue;
    const netTracks = tracks.filter((t) => t.netName === netName);
    const netVias = vias.filter((v) => v.netName === netName);

    interface NodeRef {
      x: number;
      y: number;
      layer: "F.Cu" | "B.Cu" | "BOTH";
    }
    const nodes: NodeRef[] = [];
    for (const p of netPads) {
      nodes.push({ x: p.x, y: p.y, layer: p.type === "smd" ? p.side : "BOTH" });
    }
    const trackStartIdx = nodes.length;
    for (const t of netTracks) {
      nodes.push({ x: t.x1, y: t.y1, layer: t.layer });
      nodes.push({ x: t.x2, y: t.y2, layer: t.layer });
    }
    for (const v of netVias) {
      nodes.push({ x: v.x, y: v.y, layer: "BOTH" });
    }

    const uf = Array.from({ length: nodes.length }, (_, idx) => idx);
    const find = (i: number): number => (uf[i] === i ? i : (uf[i] = find(uf[i])));
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) uf[ra] = rb;
    };

    for (let i = 0; i < netTracks.length; i++) {
      union(trackStartIdx + i * 2, trackStartIdx + i * 2 + 1);
    }

    const layerCompat = (a: NodeRef["layer"], b: NodeRef["layer"]) =>
      a === "BOTH" || b === "BOTH" || a === b;

    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        if (!layerCompat(nodes[i].layer, nodes[j].layer)) continue;
        const tol = i < netPads.length || j < netPads.length ? 0.9 : 0.35;
        if (Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y) <= tol) {
          union(i, j);
        }
      }
    }

    for (let ti = 0; ti < netTracks.length; ti++) {
      const t = netTracks[ti];
      const repIdx = trackStartIdx + ti * 2;
      for (let ni = 0; ni < nodes.length; ni++) {
        if (!layerCompat(nodes[ni].layer, t.layer)) continue;
        const tol =
          ni < netPads.length
            ? Math.max(0.85, t.width / 2 + 0.3)
            : Math.max(0.35, t.width / 2 + 0.1);
        if (pointToSegmentDist(nodes[ni].x, nodes[ni].y, t.x1, t.y1, t.x2, t.y2) <= tol) {
          union(ni, repIdx);
        }
      }
    }

    const solidBottomPlaneNet =
      options.groundPlane &&
      !options.bottomSplitPlanes &&
      (options.bottomPlaneNet || "GND").toLowerCase() !== "none"
        ? (options.bottomPlaneNet || "GND").toUpperCase()
        : null;
    if (solidBottomPlaneNet && netName.toUpperCase() === solidBottomPlaneNet) {
      let firstPlane = -1;
      for (let ni = 0; ni < nodes.length; ni++) {
        if (nodes[ni].layer === "B.Cu" || nodes[ni].layer === "BOTH") {
          if (firstPlane < 0) firstPlane = ni;
          else union(firstPlane, ni);
        }
      }
    }

    // Also recognize split copper plane regions (F.Cu or B.Cu) when pads sit inside their own net's split half
    const unionSplitHalf = (layer: "F.Cu" | "B.Cu", splitCfg: PcbSplitPlaneConfig | null | undefined, enabled: boolean) => {
      if (!enabled || !splitCfg) return;
      const splitX = originX + widthMm * (splitCfg.splitRatio ?? 0.5);
      const uNet = netName.toUpperCase();
      if (splitCfg.leftNet.toUpperCase() === uNet) {
        let first = -1;
        for (let ni = 0; ni < nodes.length; ni++) {
          if ((nodes[ni].layer === layer || nodes[ni].layer === "BOTH") && nodes[ni].x <= splitX - 0.5) {
            if (first < 0) first = ni;
            else union(first, ni);
          }
        }
      }
      if (splitCfg.rightNet.toUpperCase() === uNet) {
        let first = -1;
        for (let ni = 0; ni < nodes.length; ni++) {
          if ((nodes[ni].layer === layer || nodes[ni].layer === "BOTH") && nodes[ni].x >= splitX + 0.5) {
            if (first < 0) first = ni;
            else union(first, ni);
          }
        }
      }
    };
    unionSplitHalf("F.Cu", options.topSplitPlanes, Boolean(options.topCopperPlane));
    unionSplitHalf("B.Cu", options.bottomSplitPlanes, Boolean(options.groundPlane));

    const padRoots = new Set<number>();
    for (let pi = 0; pi < netPads.length; pi++) padRoots.add(find(pi));
    if (padRoots.size > 1) {
      const missing = padRoots.size - 1;
      unroutedCount += missing;
      violations.push({
        code: "unrouted_net",
        severity: "error",
        message: `Net ${netName} has ${missing} unrouted connection(s).`,
        netName,
      });
    }
  }

  const errorCount = violations.filter((v) => v.severity === "error").length;
  const warningCount = violations.filter((v) => v.severity === "warning").length;

  return {
    passed: errorCount === 0 && unroutedCount === 0,
    errorCount,
    warningCount,
    unroutedCount,
    passesRun,
    violations,
  };
}

// ---------------------------------------------------------------------------
// KICAD 8/9 3D MODEL RESOLVER & COLLISION-FREE SILKSCREEN OPTIMIZER
// ---------------------------------------------------------------------------

let cachedKicad3dDir: string | null | undefined = undefined;
let cachedKicad3dEnvVar = "${KICAD8_3DMODEL_DIR}";
const cached3dLibFiles = new Map<string, string[]>();

function detectLocalKicad3dModelsDir(): { dir: string | null; envVar: string } {
  if (cachedKicad3dDir !== undefined) {
    return { dir: cachedKicad3dDir, envVar: cachedKicad3dEnvVar };
  }
  const candidates: Array<{ dir: string; envVar: string }> = [
    ...(process.env.KICAD9_3DMODEL_DIR
      ? [{ dir: process.env.KICAD9_3DMODEL_DIR, envVar: "${KICAD9_3DMODEL_DIR}" }]
      : []),
    ...(process.env.KICAD8_3DMODEL_DIR
      ? [{ dir: process.env.KICAD8_3DMODEL_DIR, envVar: "${KICAD8_3DMODEL_DIR}" }]
      : []),
    { dir: "C:\\Program Files\\KiCad\\9.0\\share\\kicad\\3dmodels", envVar: "${KICAD9_3DMODEL_DIR}" },
    { dir: "C:\\Program Files\\KiCad\\8.0\\share\\kicad\\3dmodels", envVar: "${KICAD8_3DMODEL_DIR}" },
    { dir: "C:\\Program Files\\KiCad\\7.0\\share\\kicad\\3dmodels", envVar: "${KICAD7_3DMODEL_DIR}" },
    { dir: "D:\\Program Files\\KiCad\\9.0\\share\\kicad\\3dmodels", envVar: "${KICAD9_3DMODEL_DIR}" },
    { dir: "D:\\Program Files\\KiCad\\8.0\\share\\kicad\\3dmodels", envVar: "${KICAD8_3DMODEL_DIR}" },
    { dir: "/usr/share/kicad/3dmodels", envVar: "${KICAD8_3DMODEL_DIR}" },
  ];
  for (const c of candidates) {
    try {
      if (c.dir && fs.existsSync(c.dir)) {
        cachedKicad3dDir = c.dir;
        cachedKicad3dEnvVar = c.envVar;
        return { dir: cachedKicad3dDir, envVar: cachedKicad3dEnvVar };
      }
    } catch {
      // ignore
    }
  }
  cachedKicad3dDir = null;
  cachedKicad3dEnvVar = "${KICAD8_3DMODEL_DIR}";
  return { dir: null, envVar: cachedKicad3dEnvVar };
}

function listLocal3dShapesDir(baseDir: string, libFolder: string): string[] {
  const key = `${baseDir}::${libFolder}`;
  const hit = cached3dLibFiles.get(key);
  if (hit) return hit;
  try {
    const full = path.join(baseDir, libFolder);
    if (!fs.existsSync(full)) {
      cached3dLibFiles.set(key, []);
      return [];
    }
    const entries = fs
      .readdirSync(full)
      .filter((f) => /\.(step|stp|wrl)$/i.test(f))
      .sort((a, b) => {
        // Prefer .step over .wrl so both KiCad 3D Viewer and STEP/GLB exports render crisply
        const aStep = /\.step$/i.test(a) ? 0 : 1;
        const bStep = /\.step$/i.test(b) ? 0 : 1;
        return aStep - bStep || a.localeCompare(b);
      });
    cached3dLibFiles.set(key, entries);
    return entries;
  } catch {
    cached3dLibFiles.set(key, []);
    return [];
  }
}

function resolveStock3dCandidateForFootprint(fp: Footprint3dInput): {
  existsOnDisk: boolean;
  modelPath: string;
  offsetX: number;
  offsetY: number;
  offsetZ: number;
  rotateZ: number;
  relCandidates: string[];
} | null {
  if (fp.role === "mounting_hole") return null;
  const colonIdx = fp.footprintName.indexOf(":");
  const lib = colonIdx > 0 ? fp.footprintName.slice(0, colonIdx).trim() : "";
  const name = colonIdx > 0 ? fp.footprintName.slice(colonIdx + 1).trim() : fp.footprintName.trim();
  if (!name) return null;

  const { dir, envVar } = detectLocalKicad3dModelsDir();
  const fpLower = fp.footprintName.toLowerCase();
  const padCount = Math.max(1, fp.pads.length);

  let offsetX = 0;
  let offsetY = 0;
  let offsetZ = 0;
  let rotateZ = 0;

  const relCandidates: string[] = [];
  const fuzzySearchLibs: Array<{ libFolder: string; patterns: RegExp[] }> = [];

  if (lib) {
    relCandidates.push(`${lib}.3dshapes/${name}.step`, `${lib}.3dshapes/${name}.wrl`);
  }

  if (fpLower.includes("heatsink") || /^hs\d+/i.test(fp.ref)) {
    fuzzySearchLibs.push({
      libFolder: "Heatsink.3dshapes",
      patterns: [/SK104/i, /Heatsink_/i],
    });
  } else if (fpLower.includes("pinheader")) {
    const nMatch = name.match(/1x0?(\d+)/i);
    const nPins = Math.max(1, Number(nMatch?.[1] || padCount) || 2);
    const nPad = String(nPins).padStart(2, "0");
    const orient = /horizontal/i.test(name) ? "Horizontal" : "Vertical";
    offsetY = rMm(((nPins - 1) / 2) * 2.54);
    rotateZ = 0;
    relCandidates.push(
      `Connector_PinHeader_2.54mm.3dshapes/PinHeader_1x${nPad}_P2.54mm_${orient}.step`,
      `Connector_PinHeader_2.54mm.3dshapes/PinHeader_1x${nPad}_P2.54mm_${orient}.wrl`
    );
    fuzzySearchLibs.push({
      libFolder: "Connector_PinHeader_2.54mm.3dshapes",
      patterns: [new RegExp(`PinHeader_1x0?${nPins}_P2\\.54mm_${orient}`, "i"), /PinHeader_1x02_P2\.54mm_Vertical/i],
    });
  } else if (fpLower.includes("jst")) {
    const isPh = /\bph\b|2\.00/i.test(name);
    const pitch = isPh ? 2.0 : 2.5;
    offsetY = rMm(((padCount - 1) / 2) * pitch);
    rotateZ = -90;
    fuzzySearchLibs.push({
      libFolder: "Connector_JST.3dshapes",
      patterns: [new RegExp(isPh ? `JST_PH_B${padCount}B` : `JST_XH_B${padCount}B`, "i"), /JST_XH_B2B/i],
    });
  } else if (fpLower.includes("barreljack")) {
    offsetX = 0;
    offsetY = 0;
    rotateZ = -90;
    relCandidates.push(
      "Connector_BarrelJack.3dshapes/BarrelJack_Horizontal.step",
      "Connector_BarrelJack.3dshapes/BarrelJack_Horizontal.wrl",
      "Connector_BarrelJack.3dshapes/BarrelJack_CUI_PJ-102AH_Horizontal.step",
      "Connector_BarrelJack.3dshapes/BarrelJack_CUI_PJ-102AH_Horizontal.wrl"
    );
    fuzzySearchLibs.push({
      libFolder: "Connector_BarrelJack.3dshapes",
      patterns: [/Horizontal/i, /BarrelJack/i],
    });
  } else if (
    fpLower.includes("terminalblock") ||
    fp.role === "input_conn" ||
    fp.role === "output_conn"
  ) {
    const is35 = /3\.5|3\.81/.test(name);
    const pitch = /3\.81/.test(name) ? 3.81 : is35 ? 3.5 : 5.08;
    const nPad = String(padCount).padStart(2, "0");
    offsetY = rMm(((padCount - 1) / 2) * pitch);
    rotateZ = -90;
    if (is35) {
      relCandidates.push(
        `TerminalBlock_Phoenix.3dshapes/TerminalBlock_Phoenix_MC-1,5-${padCount}-G-3.5_1x${nPad}_P3.50mm_Horizontal.step`,
        `TerminalBlock_Phoenix.3dshapes/TerminalBlock_Phoenix_MC-1,5-${padCount}-G-3.5_1x${nPad}_P3.50mm_Horizontal.wrl`
      );
    } else {
      relCandidates.push(
        `TerminalBlock_Phoenix.3dshapes/TerminalBlock_Phoenix_MKDS-1,5-${padCount}-5.08_1x${nPad}_P5.08mm_Horizontal.step`,
        `TerminalBlock_Phoenix.3dshapes/TerminalBlock_Phoenix_MKDS-1,5-${padCount}-5.08_1x${nPad}_P5.08mm_Horizontal.wrl`,
        `TerminalBlock.3dshapes/TerminalBlock_bornier-${padCount}_P5.08mm.step`,
        `TerminalBlock.3dshapes/TerminalBlock_bornier-${padCount}_P5.08mm.wrl`
      );
    }
    fuzzySearchLibs.push(
      {
        libFolder: "TerminalBlock_Phoenix.3dshapes",
        patterns: [new RegExp(`1x${nPad}_P${is35 ? "3\\.5" : "5\\.08"}`, "i"), new RegExp(`1x${nPad}_P5`, "i")],
      },
      {
        libFolder: "TerminalBlock.3dshapes",
        patterns: [new RegExp(`bornier-${padCount}`, "i"), /P5\.08mm/i],
      }
    );
  } else if (fp.role === "inductor" || fpLower.includes("inductor_")) {
    const isTht = fpLower.includes("_tht");
    if (isTht) {
      offsetX = -2.5;
      rotateZ = 0;
      relCandidates.push(
        "Inductor_THT.3dshapes/L_Radial_D10.0mm_P5.00mm_Neosid_SD12_style3.step",
        "Inductor_THT.3dshapes/L_Radial_D10.0mm_P5.00mm_Neosid_SD12_style3.wrl",
        "Inductor_THT.3dshapes/L_Radial_D9.5mm_P5.00mm_Fastron_09P.step",
        "Inductor_THT.3dshapes/L_Radial_D9.5mm_P5.00mm_Fastron_09P.wrl"
      );
      fuzzySearchLibs.push({
        libFolder: "Inductor_THT.3dshapes",
        patterns: [/L_Radial_D10.*P5/i, /L_Radial_D9.*P5/i, /L_Radial.*P5\.00mm/i],
      });
    } else {
      rotateZ = 0;
      relCandidates.push(
        "Inductor_SMD.3dshapes/L_12x12mm_H4.5mm.step",
        "Inductor_SMD.3dshapes/L_12x12mm_H4.5mm.wrl",
        "Inductor_SMD.3dshapes/L_12x12mm_H8mm.step",
        "Inductor_SMD.3dshapes/L_12x12mm_H8mm.wrl",
        "Inductor_SMD.3dshapes/L_Bourns_SRR1260.step",
        "Inductor_SMD.3dshapes/L_Bourns_SRR1260.wrl",
        "Inductor_SMD.3dshapes/L_Wuerth_WE-PD-1260.step"
      );
      fuzzySearchLibs.push({
        libFolder: "Inductor_SMD.3dshapes",
        patterns: [/12x12/i, /SRR12/i, /1260|1280/i, /10x10/i],
      });
    }
  } else if (fp.role === "fuse" || fpLower.includes("fuse")) {
    const isTht = fpLower.includes("radial") || fpLower.includes("_tht");
    if (isTht) {
      offsetX = -2.5;
      rotateZ = 0;
      relCandidates.push(
        "Fuse.3dshapes/Fuse_Littelfuse-LVR100.step",
        "Fuse.3dshapes/Fuse_Littelfuse-LVR100.wrl"
      );
      fuzzySearchLibs.push({ libFolder: "Fuse.3dshapes", patterns: [/Radial|P5\.0|LVR/i, /Fuse_/i] });
    } else {
      rotateZ = 0;
      relCandidates.push(
        "Fuse.3dshapes/Fuse_1812_4532Metric.step",
        "Fuse.3dshapes/Fuse_1812_4532Metric.wrl",
        "Resistor_SMD.3dshapes/R_1812_4532Metric.step",
        "Resistor_SMD.3dshapes/R_1812_4532Metric.wrl",
        "Capacitor_SMD.3dshapes/C_1812_4532Metric.step",
        "Capacitor_SMD.3dshapes/C_1812_4532Metric.wrl"
      );
      fuzzySearchLibs.push(
        { libFolder: "Fuse.3dshapes", patterns: [/1812/i, /2010/i, /1206/i] },
        { libFolder: "Resistor_SMD.3dshapes", patterns: [/R_1812_4532Metric/i] }
      );
    }
  } else if (fp.role === "tvs" || fp.role === "diode_catch" || fpLower.includes("diode_")) {
    const isTht = fpLower.includes("_tht");
    if (isTht) {
      offsetY = 4.5;
      rotateZ = -90;
      relCandidates.push(
        "Diode_THT.3dshapes/D_DO-201AD_P12.70mm_Horizontal.step",
        "Diode_THT.3dshapes/D_DO-201AD_P12.70mm_Horizontal.wrl"
      );
      fuzzySearchLibs.push({ libFolder: "Diode_THT.3dshapes", patterns: [/DO-201AD/i, /DO-41/i] });
    } else {
      rotateZ = -90;
      relCandidates.push(
        `Diode_SMD.3dshapes/${name}.step`,
        `Diode_SMD.3dshapes/${name}.wrl`,
        "Diode_SMD.3dshapes/D_SMC.step",
        "Diode_SMD.3dshapes/D_SMC.wrl",
        "Diode_SMD.3dshapes/D_SMB.step",
        "Diode_SMD.3dshapes/D_SMB.wrl",
        "Diode_SMD.3dshapes/D_SMA.step"
      );
      fuzzySearchLibs.push({
        libFolder: "Diode_SMD.3dshapes",
        patterns: [new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i"), /D_SM[ABC]\./i],
      });
    }
  } else if (fp.role === "input_cap_bulk" || fp.role === "output_cap_bulk") {
    const isTht = fpLower.includes("_tht") || fpLower.includes("radial");
    if (isTht) {
      const pitch = /3\.50/.test(name) ? 3.5 : 2.5;
      offsetY = rMm(pitch / 2);
      rotateZ = -90;
      relCandidates.push(
        `Capacitor_THT.3dshapes/${name}.step`,
        `Capacitor_THT.3dshapes/${name}.wrl`,
        "Capacitor_THT.3dshapes/CP_Radial_D8.0mm_P3.50mm.step",
        "Capacitor_THT.3dshapes/CP_Radial_D6.3mm_P2.50mm.step"
      );
      fuzzySearchLibs.push({
        libFolder: "Capacitor_THT.3dshapes",
        patterns: [/CP_Radial_D8\.0mm_P3\.50mm/i, /CP_Radial_D6\.3mm_P2\.50mm/i, /CP_Radial_D/i],
      });
    } else {
      rotateZ = -90;
      if (/8x10/i.test(name)) {
        relCandidates.push(
          "Capacitor_SMD.3dshapes/CP_Elec_8x10.5.step",
          "Capacitor_SMD.3dshapes/CP_Elec_8x10.5.wrl",
          "Capacitor_SMD.3dshapes/CP_Elec_8x10.step",
          "Capacitor_SMD.3dshapes/CP_Elec_8x10.wrl"
        );
        fuzzySearchLibs.push({ libFolder: "Capacitor_SMD.3dshapes", patterns: [/CP_Elec_8x10/i, /CP_Elec_8x/i] });
      } else {
        relCandidates.push(
          "Capacitor_SMD.3dshapes/CP_Elec_6.3x7.7.step",
          "Capacitor_SMD.3dshapes/CP_Elec_6.3x7.7.wrl"
        );
        fuzzySearchLibs.push({ libFolder: "Capacitor_SMD.3dshapes", patterns: [/CP_Elec_6\.3x7\.7/i, /CP_Elec_6\.3x/i] });
      }
    }
  } else if (fp.role === "status_led" || fpLower.includes("led_")) {
    const isTht = fpLower.includes("_tht");
    if (isTht) {
      offsetY = -1.27;
      rotateZ = 90;
      relCandidates.push("LED_THT.3dshapes/LED_D3.0mm.step", "LED_THT.3dshapes/LED_D3.0mm.wrl");
      fuzzySearchLibs.push({ libFolder: "LED_THT.3dshapes", patterns: [/LED_D3\.0mm/i, /LED_D5\.0mm/i] });
    } else {
      rotateZ = 90;
      relCandidates.push("LED_SMD.3dshapes/LED_0805_2012Metric.step", "LED_SMD.3dshapes/LED_0805_2012Metric.wrl");
      fuzzySearchLibs.push({ libFolder: "LED_SMD.3dshapes", patterns: [/LED_0805_2012Metric/i, /LED_0805/i] });
    }
  } else if (fp.role === "buck_ic" || fpLower.includes("to-263") || fpLower.includes("to-220") || fpLower.includes("soic") || fpLower.includes("sot-23")) {
    if (fpLower.includes("to-263")) {
      rotateZ = 90;
      relCandidates.push("Package_TO_SOT_SMD.3dshapes/TO-263-5_TabPin3.step", "Package_TO_SOT_SMD.3dshapes/TO-263-5_TabPin3.wrl");
      fuzzySearchLibs.push({ libFolder: "Package_TO_SOT_SMD.3dshapes", patterns: [/TO-263-5/i] });
    } else if (fpLower.includes("to-220")) {
      offsetX = -2.54;
      rotateZ = 0;
      relCandidates.push("Package_TO_SOT_THT.3dshapes/TO-220-3_Vertical.step", "Package_TO_SOT_THT.3dshapes/TO-220-3_Vertical.wrl");
      fuzzySearchLibs.push({ libFolder: "Package_TO_SOT_THT.3dshapes", patterns: [/TO-220-3_Vertical/i] });
    } else if (fpLower.includes("sot-23-6")) {
      rotateZ = 0;
      relCandidates.push("Package_TO_SOT_SMD.3dshapes/SOT-23-6.step", "Package_TO_SOT_SMD.3dshapes/SOT-23-6.wrl");
      fuzzySearchLibs.push({ libFolder: "Package_TO_SOT_SMD.3dshapes", patterns: [/SOT-23-6\./i] });
    } else {
      rotateZ = 0;
      relCandidates.push("Package_SO.3dshapes/SOIC-8_3.9x4.9mm_P1.27mm.step", "Package_SO.3dshapes/SOIC-8_3.9x4.9mm_P1.27mm.wrl");
      fuzzySearchLibs.push({ libFolder: "Package_SO.3dshapes", patterns: [/SOIC-8_3\.9x4\.9mm_P1\.27mm/i, /SOIC-8/i] });
    }
  } else if (fpLower.includes("_tht") || fpLower.includes("axial")) {
    offsetY = 2.54;
    rotateZ = -90;
    relCandidates.push(
      "Resistor_THT.3dshapes/R_Axial_DIN0207_L6.3mm_D2.5mm_P7.62mm_Horizontal.step",
      "Resistor_THT.3dshapes/R_Axial_DIN0207_L6.3mm_D2.5mm_P7.62mm_Horizontal.wrl"
    );
    fuzzySearchLibs.push({ libFolder: "Resistor_THT.3dshapes", patterns: [/R_Axial_DIN0207.*P7\.62mm/i, /R_Axial_DIN0207/i] });
  } else {
    rotateZ = -90;
    const isCap = fpLower.includes("capacitor_") || fp.ref.toUpperCase().startsWith("C");
    const defaultLib = isCap ? "Capacitor_SMD" : "Resistor_SMD";
    const defaultName = isCap ? "C_0805_2012Metric" : "R_0805_2012Metric";
    relCandidates.push(`${defaultLib}.3dshapes/${defaultName}.step`, `${defaultLib}.3dshapes/${defaultName}.wrl`);
    fuzzySearchLibs.push({
      libFolder: `${defaultLib}.3dshapes`,
      patterns: [new RegExp(defaultName, "i"), /0805_2012Metric/i],
    });
  }

  // 1. Check exact verified candidate paths on local KiCad installation (preferring .step then .wrl)
  if (dir) {
    for (const rel of relCandidates) {
      const full = path.join(dir, rel);
      try {
        if (fs.existsSync(full)) {
          return { existsOnDisk: true, modelPath: `${envVar}/${rel}`, offsetX, offsetY, offsetZ, rotateZ, relCandidates };
        }
      } catch {
        // ignore
      }
    }
    // 2. Dynamic fuzzy scan inside the user's real KiCad 3dmodels folders
    for (const search of fuzzySearchLibs) {
      const files = listLocal3dShapesDir(dir, search.libFolder);
      if (files.length === 0) continue;
      for (const pat of search.patterns) {
        const hit = files.find((f) => pat.test(f));
        if (hit) {
          return {
            existsOnDisk: true,
            modelPath: `${envVar}/${search.libFolder}/${hit}`,
            offsetX,
            offsetY,
            offsetZ,
            rotateZ,
            relCandidates,
          };
        }
      }
    }
  }

  const verifiedFallback =
    relCandidates.find((c) => !/L_12x12mm_H6mm|bornier/i.test(c) && /\.step$/i.test(c)) ||
    relCandidates[0] ||
    `${lib || "Resistor_SMD"}.3dshapes/${name}.step`;
  return {
    existsOnDisk: false,
    modelPath: `${envVar}/${verifiedFallback}`,
    offsetX,
    offsetY,
    offsetZ,
    rotateZ,
    relCandidates,
  };
}

function resolveKicad3dModelForFootprint(fp: PcbPlacedFootprint): {
  modelPath: string;
  offsetX: number;
  offsetY: number;
  offsetZ: number;
  rotateZ: number;
} | null {
  if (fp.role === "mounting_hole") return null;
  // 1. Prefer verified/installed model from Maverick's permanent KiCad 3D library installer cache
  const cached = getCachedInstalled3dModel(fp);
  if (cached) {
    return {
      modelPath: cached.modelPath,
      offsetX: cached.offsetX,
      offsetY: cached.offsetY,
      offsetZ: cached.offsetZ,
      rotateZ: cached.rotateZ,
    };
  }
  // 2. Otherwise check stock local KiCad installation
  const stock = resolveStock3dCandidateForFootprint(fp);
  if (!stock) return null;
  return {
    modelPath: stock.modelPath,
    offsetX: stock.offsetX,
    offsetY: stock.offsetY,
    offsetZ: stock.offsetZ,
    rotateZ: stock.rotateZ,
  };
}

/**
 * Ensures 100% of footprints on the active PCB have a real, physically installed 3D model
 * (local KiCad stock -> Maverick permanent user 3D library -> KiCad GitLab download ->
 * realistic parametric VRML 2.0 permanently installed into KiCad's user 3dmodels folder),
 * then re-renders and saves `.kicad_pcb` if any newly installed 3D models were added.
 */
export async function ensurePcbBoard3dModels(
  board: PcbBoardState,
  options?: { allowNetworkDownload?: boolean }
): Promise<Board3dInstallReport> {
  const report = await ensureBoard3dModelsInstalled(
    board.footprints,
    resolveStock3dCandidateForFootprint,
    options
  );
  if (board.pcbPath) {
    const pcbContent = renderKicadPcbFile(board);
    fs.mkdirSync(path.dirname(board.pcbPath), { recursive: true });
    fs.writeFileSync(board.pcbPath, pcbContent, "utf8");
  }
  return report;
}

function formatCompactSilkValue(rawValue: string): string {
  const s = (rawValue || "").trim();
  if (!s) return "";
  // Keep readable, concise silkscreen values (e.g. "100uF 50V" -> "100uF", "XL1509-5.0E1" -> "XL1509-5V")
  const compact = s
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length <= 10) return compact;
  const firstTok = compact.split(" ")[0];
  if (firstTok && firstTok.length >= 2 && firstTok.length <= 10) return firstTok;
  return compact.slice(0, 10);
}

interface PlacedSilkLabel {
  localDx: number;
  localDy: number;
  worldX: number;
  worldY: number;
  fontSize: number;
  layer: "F.SilkS" | "B.SilkS";
  visible: boolean;
  text: string;
}

interface SilkLabelRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  layer: "F.SilkS" | "B.SilkS";
}

function worldToFootprintLocal(
  fp: PcbPlacedFootprint,
  wx: number,
  wy: number
): { dx: number; dy: number } {
  const dx = wx - fp.x;
  const dy = wy - fp.y;
  const invRad = (fp.rotation * Math.PI) / 180;
  const lx = dx * Math.cos(invRad) - dy * Math.sin(invRad);
  const ly = dx * Math.sin(invRad) + dy * Math.cos(invRad);
  return {
    dx: rMm(fp.side === "B.Cu" ? -lx : lx),
    dy: rMm(ly),
  };
}

/**
 * Computes collision-free, ALWAYS-UPRIGHT (0 deg), visible Reference AND Value
 * silkscreen positions for every component so NO label sits over a through-hole,
 * via, SMD pad, component body, or another silkscreen label!
 */
function computeCleanSilkscreenLabels(
  state: PcbBoardState
): {
  refLabels: Map<string, PlacedSilkLabel>;
  valLabels: Map<string, PlacedSilkLabel>;
  occupiedRects: SilkLabelRect[];
} {
  const refLabels = new Map<string, PlacedSilkLabel>();
  const valLabels = new Map<string, PlacedSilkLabel>();
  const occupiedRects: SilkLabelRect[] = [];

  const x0 = state.originX;
  const y0 = state.originY;
  const x1 = rMm(x0 + state.widthMm);
  const y1 = rMm(y0 + state.heightMm);
  const hasOutline = state.stage !== "placement";
  const showValues = state.options.showValuesOnSilkscreen !== false;

  // Precompute all pads (THT pads block BOTH F.SilkS and B.SilkS; SMD pads block their own side!)
  const padBoxes: Array<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    bothSides: boolean;
    side: "F.SilkS" | "B.SilkS";
  }> = [];
  const bodyBoxes: Array<{
    ref: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    side: "F.SilkS" | "B.SilkS";
    bothSides: boolean;
  }> = [];

  for (const fp of state.footprints) {
    const isBack = fp.side === "B.Cu";
    const silk: "F.SilkS" | "B.SilkS" = isBack ? "B.SilkS" : "F.SilkS";
    const isTht = fp.role === "mounting_hole" || fp.pads.some((p) => p.type !== "smd");
    const b = getWorldCourtyardBox(fp, 0.12);
    bodyBoxes.push({
      ref: fp.ref,
      x1: b.x1,
      y1: b.y1,
      x2: b.x2,
      y2: b.y2,
      side: silk,
      bothSides: fp.role === "mounting_hole",
    });
    for (const pad of fp.pads) {
      const wp = getWorldPadPos(fp, pad);
      const wd = getWorldPadDims(fp, pad);
      const margin = pad.type !== "smd" ? 0.45 : 0.25;
      padBoxes.push({
        x1: wp.x - wd.w / 2 - margin,
        y1: wp.y - wd.h / 2 - margin,
        x2: wp.x + wd.w / 2 + margin,
        y2: wp.y + wd.h / 2 + margin,
        bothSides: pad.type !== "smd",
        side: silk,
      });
    }
  }

  // Vias block BOTH silkscreen layers (no text printed over a through-hole/via!)
  const viaBoxes = state.vias.map((v) => ({
    x1: v.x - v.size / 2 - 0.3,
    y1: v.y - v.size / 2 - 0.3,
    x2: v.x + v.size / 2 + 0.3,
    y2: v.y + v.size / 2 + 0.3,
  }));

  const rectHits = (
    ax1: number,
    ay1: number,
    ax2: number,
    ay2: number,
    bx1: number,
    by1: number,
    bx2: number,
    by2: number
  ) => ax2 > bx1 && ax1 < bx2 && ay2 > by1 && ay1 < by2;

  const isSpotFree = (
    cx: number,
    cy: number,
    halfW: number,
    halfH: number,
    layer: "F.SilkS" | "B.SilkS",
    allowBoardOutside: boolean
  ): boolean => {
    const rx1 = cx - halfW;
    const ry1 = cy - halfH;
    const rx2 = cx + halfW;
    const ry2 = cy + halfH;
    if (hasOutline && !allowBoardOutside) {
      if (rx1 < x0 + 0.35 || rx2 > x1 - 0.35 || ry1 < y0 + 0.35 || ry2 > y1 - 0.35) {
        return false;
      }
    }
    for (const pb of padBoxes) {
      if (!pb.bothSides && pb.side !== layer) continue;
      if (rectHits(rx1, ry1, rx2, ry2, pb.x1, pb.y1, pb.x2, pb.y2)) return false;
    }
    for (const vb of viaBoxes) {
      if (rectHits(rx1, ry1, rx2, ry2, vb.x1, vb.y1, vb.x2, vb.y2)) return false;
    }
    for (const bb of bodyBoxes) {
      if (!bb.bothSides && bb.side !== layer) continue;
      if (rectHits(rx1, ry1, rx2, ry2, bb.x1, bb.y1, bb.x2, bb.y2)) return false;
    }
    for (const occ of occupiedRects) {
      if (occ.layer !== layer) continue;
      if (rectHits(rx1, ry1, rx2, ry2, occ.x1 - 0.15, occ.y1 - 0.15, occ.x2 + 0.15, occ.y2 + 0.15)) {
        return false;
      }
    }
    return true;
  };

  const placeLabelForFootprint = (
    fp: PcbPlacedFootprint,
    text: string,
    preferredFontSize: number,
    minFontSize: number,
    preferOrder: Array<"top" | "bottom" | "left" | "right" | "tr" | "tl" | "br" | "bl">
  ): PlacedSilkLabel => {
    const silk: "F.SilkS" | "B.SilkS" = fp.side === "B.Cu" ? "B.SilkS" : "F.SilkS";
    const box = getWorldCourtyardBox(fp, 0.2);
    const fontSizes = [preferredFontSize, Math.max(minFontSize, rMm(preferredFontSize - 0.12)), minFontSize];
    const radialSteps = [0.65, 1.15, 1.75, 2.5, 3.4];

    for (const allowOutside of [false, true]) {
      for (const fs of fontSizes) {
        const halfW = Math.max(0.7, (text.length * fs * 0.62) / 2);
        const halfH = Math.max(0.42, fs * 0.65);
        for (const step of radialSteps) {
          for (const dir of preferOrder) {
            let cx = fp.x;
            let cy = fp.y;
            if (dir === "top") {
              cy = box.y1 - halfH - step;
            } else if (dir === "bottom") {
              cy = box.y2 + halfH + step;
            } else if (dir === "left") {
              cx = box.x1 - halfW - step;
            } else if (dir === "right") {
              cx = box.x2 + halfW + step;
            } else if (dir === "tr") {
              cx = box.x2 + halfW * 0.55;
              cy = box.y1 - halfH - step;
            } else if (dir === "tl") {
              cx = box.x1 - halfW * 0.55;
              cy = box.y1 - halfH - step;
            } else if (dir === "br") {
              cx = box.x2 + halfW * 0.55;
              cy = box.y2 + halfH + step;
            } else if (dir === "bl") {
              cx = box.x1 - halfW * 0.55;
              cy = box.y2 + halfH + step;
            }
            if (isSpotFree(cx, cy, halfW, halfH, silk, allowOutside)) {
              occupiedRects.push({
                x1: cx - halfW,
                y1: cy - halfH,
                x2: cx + halfW,
                y2: cy + halfH,
                layer: silk,
              });
              const loc = worldToFootprintLocal(fp, cx, cy);
              return {
                localDx: loc.dx,
                localDy: loc.dy,
                worldX: rMm(cx),
                worldY: rMm(cy),
                fontSize: fs,
                layer: silk,
                visible: true,
                text,
              };
            }
          }
        }
      }
    }

    // Last-resort clear offset above/below courtyard
    const fallbackY = preferOrder[0] === "bottom" ? box.y2 + 1.2 : box.y1 - 1.2;
    const loc = worldToFootprintLocal(fp, fp.x, fallbackY);
    const halfW = Math.max(0.7, (text.length * minFontSize * 0.6) / 2);
    const halfH = Math.max(0.4, minFontSize * 0.65);
    occupiedRects.push({
      x1: fp.x - halfW,
      y1: fallbackY - halfH,
      x2: fp.x + halfW,
      y2: fallbackY + halfH,
      layer: silk,
    });
    return {
      localDx: loc.dx,
      localDy: loc.dy,
      worldX: rMm(fp.x),
      worldY: rMm(fallbackY),
      fontSize: minFontSize,
      layer: silk,
      visible: true,
      text,
    };
  };

  // First pass: place all References cleanly
  for (const fp of state.footprints) {
    if (fp.role === "mounting_hole") continue;
    const placed = placeLabelForFootprint(
      fp,
      fp.ref,
      0.8,
      0.62,
      ["top", "left", "right", "bottom", "tl", "tr", "bl", "br"]
    );
    refLabels.set(fp.ref.toUpperCase(), placed);
  }

  // Second pass: place all visible, upright, non-overlapping Values cleanly!
  for (const fp of state.footprints) {
    if (fp.role === "mounting_hole") continue;
    const valStr = formatCompactSilkValue(fp.value);
    if (!showValues || !valStr) {
      valLabels.set(fp.ref.toUpperCase(), {
        localDx: 0,
        localDy: rMm(fp.bodyH / 2 + 1.25),
        worldX: fp.x,
        worldY: rMm(fp.y + fp.bodyH / 2 + 1.25),
        fontSize: 0.65,
        layer: fp.side === "B.Cu" ? "B.SilkS" : "F.SilkS",
        visible: false,
        text: valStr || fp.value,
      });
      continue;
    }
    const placed = placeLabelForFootprint(
      fp,
      valStr,
      0.66,
      0.55,
      ["bottom", "right", "left", "top", "br", "bl", "tr", "tl"]
    );
    valLabels.set(fp.ref.toUpperCase(), placed);
  }

  return { refLabels, valLabels, occupiedRects };
}

function renderKicadFootprintSexpr(
  fp: PcbPlacedFootprint,
  netIds: Map<string, number>,
  refPlacement?: PlacedSilkLabel,
  valPlacement?: PlacedSilkLabel
): string {
  const isBack = fp.side === "B.Cu";
  const silk = isBack ? "B.SilkS" : "F.SilkS";
  const fab = isBack ? "B.Fab" : "F.Fab";
  const crtyd = isBack ? "B.CrtYd" : "F.CrtYd";
  const copper = isBack ? "B.Cu" : "F.Cu";
  const paste = isBack ? "B.Paste" : "F.Paste";
  const mask = isBack ? "B.Mask" : "F.Mask";
  const mirrorStr = isBack ? " (justify mirror)" : "";

  const hw = rMm(fp.bodyW / 2);
  const hh = rMm(fp.bodyH / 2);
  const cw = rMm(hw + 0.45);
  const ch = rMm(hh + 0.45);

  const lines: string[] = [
    `  (footprint "${escapeSexpr(fp.footprintName)}"`,
    `    (layer "${copper}")`,
    `    (uuid "${crypto.randomUUID()}")`,
    `    (at ${fp.x} ${fp.y}${fp.rotation ? ` ${fp.rotation}` : ""})`,
  ];

  const refDx = refPlacement ? refPlacement.localDx : 0;
  const refDy = refPlacement ? refPlacement.localDy : rMm(-hh - 1.25);
  const refFs = refPlacement ? refPlacement.fontSize : 0.8;
  const hideRef = fp.role === "mounting_hole";
  lines.push(
    `    (property "Reference" "${escapeSexpr(fp.ref)}" (at ${refDx} ${refDy} 0) (layer "${silk}")${hideRef ? " (hide yes)" : ""} (uuid "${crypto.randomUUID()}") (effects (font (size ${refFs} ${refFs}) (thickness 0.13))${mirrorStr}))`
  );

  const valDx = valPlacement ? valPlacement.localDx : 0;
  const valDy = valPlacement ? valPlacement.localDy : rMm(hh + 1.25);
  const valFs = valPlacement ? valPlacement.fontSize : 0.65;
  const valVisible = fp.role !== "mounting_hole" && Boolean(valPlacement?.visible);
  const valLayer = valVisible ? silk : fab;
  const valDisplay = valVisible && valPlacement?.text ? valPlacement.text : fp.value;
  lines.push(
    `    (property "Value" "${escapeSexpr(valDisplay)}" (at ${valDx} ${valDy} 0) (layer "${valLayer}")${valVisible ? "" : " (hide yes)"} (uuid "${crypto.randomUUID()}") (effects (font (size ${valFs} ${valFs}) (thickness 0.11))${mirrorStr}))`
  );
  if (fp.mpn) {
    lines.push(
      `    (property "MPN" "${escapeSexpr(fp.mpn)}" (at 0 0 0) (layer "${fab}") (hide yes) (uuid "${crypto.randomUUID()}") (effects (font (size 0.8 0.8) (thickness 0.12))))`
    );
  }

  if (fp.role === "mounting_hole") {
    const rad = rMm(fp.bodyW / 2);
    lines.push(
      `    (fp_circle (center 0 0) (end ${rad} 0) (stroke (width 0.15) (type solid)) (fill none) (layer "${silk}") (uuid "${crypto.randomUUID()}"))`,
      `    (fp_circle (center 0 0) (end ${rMm(rad + 0.35)} 0) (stroke (width 0.05) (type solid)) (fill none) (layer "${crtyd}") (uuid "${crypto.randomUUID()}"))`
    );
  } else {
    let padMaxX = hw;
    let padMaxY = hh;
    for (const pad of fp.pads) {
      padMaxX = Math.max(padMaxX, Math.abs(pad.x) + pad.w / 2 + 0.25);
      padMaxY = Math.max(padMaxY, Math.abs(pad.y) + pad.h / 2 + 0.25);
    }
    const sw = rMm(padMaxX);
    const sh = rMm(padMaxY);
    lines.push(
      `    (fp_rect (start ${-sw} ${-sh}) (end ${sw} ${sh}) (stroke (width 0.12) (type solid)) (fill none) (layer "${silk}") (uuid "${crypto.randomUUID()}"))`,
      `    (fp_rect (start ${-cw} ${-ch}) (end ${cw} ${ch}) (stroke (width 0.05) (type solid)) (fill none) (layer "${crtyd}") (uuid "${crypto.randomUUID()}"))`,
      `    (fp_rect (start ${-hw} ${-hh}) (end ${hw} ${hh}) (stroke (width 0.1) (type solid)) (fill none) (layer "${fab}") (uuid "${crypto.randomUUID()}"))`
    );
    if (
      fp.role === "buck_ic" ||
      fp.role === "input_cap_bulk" ||
      fp.role === "output_cap_bulk" ||
      fp.role === "tvs" ||
      fp.role === "diode_catch" ||
      fp.role === "status_led" ||
      fp.role === "input_conn" ||
      fp.role === "output_conn"
    ) {
      lines.push(
        `    (fp_circle (center ${rMm(-sw - 0.4)} ${rMm(-sh + 0.3)}) (end ${rMm(-sw - 0.15)} ${rMm(-sh + 0.3)}) (stroke (width 0.2) (type solid)) (fill solid) (layer "${silk}") (uuid "${crypto.randomUUID()}"))`
      );
    }
  }

  for (const pad of fp.pads) {
    const netId = pad.netName ? netIds.get(pad.netName) ?? 0 : 0;
    const netToken = pad.netName && netId > 0 ? ` (net ${netId} "${escapeSexpr(pad.netName)}")` : "";
    const drillToken = pad.drill ? ` (drill ${pad.drill})` : "";
    const rrToken = pad.shape === "roundrect" ? " (roundrect_rratio 0.25)" : "";
    const padLayers =
      pad.type === "smd" ? `"${copper}" "${paste}" "${mask}"` : `"*.Cu" "*.Mask"`;
    lines.push(
      `    (pad "${escapeSexpr(pad.num)}" ${pad.type} ${pad.shape} (at ${pad.x} ${pad.y}) (size ${pad.w} ${pad.h})${drillToken} (layers ${padLayers})${rrToken}${netToken} (uuid "${crypto.randomUUID()}"))`
    );
  }

  // Attach KiCad standard 3D model with verified Pin-1 offset & Z orientation so 3D Viewer & STEP/GLB exports align cleanly!
  const modelSpec = resolveKicad3dModelForFootprint(fp);
  if (modelSpec) {
    lines.push(
      `    (model "${escapeSexpr(modelSpec.modelPath)}"`,
      `      (offset (xyz ${modelSpec.offsetX} ${modelSpec.offsetY} ${modelSpec.offsetZ}))`,
      `      (scale (xyz 1 1 1))`,
      `      (rotate (xyz 0 0 ${modelSpec.rotateZ}))`,
      `    )`
    );
  }

  lines.push(`  )`);
  return lines.join("\n");
}

function renderBoardOutline(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  cornerR: number,
  layer: "Edge.Cuts" | "Dwgs.User",
  lineType: "solid" | "dash"
): string[] {
  const cr = Math.max(0, Math.min(cornerR, (x1 - x0) / 6, (y1 - y0) / 6));
  const stroke = `(stroke (width 0.12) (type ${lineType})) (layer "${layer}")`;
  if (cr < 0.3) {
    // Crisp 90-degree square production rectangle using 4 straight editable Edge.Cuts lines
    return [
      `  (gr_line (start ${x0} ${y0}) (end ${x1} ${y0}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
      `  (gr_line (start ${x1} ${y0}) (end ${x1} ${y1}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
      `  (gr_line (start ${x1} ${y1}) (end ${x0} ${y1}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
      `  (gr_line (start ${x0} ${y1}) (end ${x0} ${y0}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    ];
  }
  const s = rMm(cr * (1 - Math.SQRT1_2));
  return [
    `  (gr_line (start ${rMm(x0 + cr)} ${y0}) (end ${rMm(x1 - cr)} ${y0}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_line (start ${x1} ${rMm(y0 + cr)}) (end ${x1} ${rMm(y1 - cr)}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_line (start ${rMm(x1 - cr)} ${y1}) (end ${rMm(x0 + cr)} ${y1}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_line (start ${x0} ${rMm(y1 - cr)}) (end ${x0} ${rMm(y0 + cr)}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_arc (start ${x0} ${rMm(y0 + cr)}) (mid ${rMm(x0 + s)} ${rMm(y0 + s)}) (end ${rMm(x0 + cr)} ${y0}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_arc (start ${rMm(x1 - cr)} ${y0}) (mid ${rMm(x1 - s)} ${rMm(y0 + s)}) (end ${x1} ${rMm(y0 + cr)}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_arc (start ${x1} ${rMm(y1 - cr)}) (mid ${rMm(x1 - s)} ${rMm(y1 - s)}) (end ${rMm(x1 - cr)} ${y1}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_arc (start ${rMm(x0 + cr)} ${y1}) (mid ${rMm(x0 + s)} ${rMm(y1 - s)}) (end ${x0} ${rMm(y1 - cr)}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
  ];
}

function renderKicadZoneSexpr(
  zone: PcbCopperZone,
  netIds: Map<string, number>,
  netCanonicalNames: Map<string, string>
): string {
  const exactNetName = netCanonicalNames.get(zone.netName.toUpperCase()) || zone.netName;
  const nid = netIds.get(exactNetName) ?? 0;
  if (nid <= 0) return "";
  const outlinePts = zone.outline.map((p) => `        (xy ${p.x} ${p.y})`).join("\n");
  const lines: string[] = [
    `  (zone`,
    `    (net ${nid})`,
    `    (net_name "${escapeSexpr(exactNetName)}")`,
    `    (layer "${zone.layer}")`,
    `    (uuid "${crypto.randomUUID()}")`,
    `    (name "${escapeSexpr(exactNetName)}")`,
    `    (hatch edge 0.5)`,
    `    (priority 0)`,
    `    (connect_pads (clearance ${zone.clearance}))`,
    `    (min_thickness ${zone.minThickness})`,
    `    (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.45))`,
    `    (polygon`,
    `      (pts`,
    outlinePts,
    `      )`,
    `    )`,
  ];

  for (const poly of zone.filledPolygons) {
    const pts = poly.map((p) => `(xy ${p.x} ${p.y})`).join(" ");
    lines.push(
      `    (filled_polygon`,
      `      (layer "${zone.layer}")`,
      `      (pts ${pts})`,
      `    )`
    );
  }

  lines.push(`  )`);
  return lines.join("\n");
}

function renderKicadPcbFile(state: PcbBoardState): string {
  const netIds = new Map<string, number>();
  const netCanonicalNames = new Map<string, string>();
  for (const n of state.nets) {
    netIds.set(n.name, n.id);
    if (n.name) netCanonicalNames.set(n.name.toUpperCase(), n.name);
  }

  const x0 = state.originX;
  const y0 = state.originY;
  const x1 = rMm(x0 + state.widthMm);
  const y1 = rMm(y0 + state.heightMm);

  const lines: string[] = [
    `(kicad_pcb`,
    `  (version 20240108)`,
    `  (generator "pcbnew")`,
    `  (generator_version "8.0")`,
    `  (general`,
    `    (thickness 1.6)`,
    `    (legacy_teardrops no)`,
    `  )`,
    `  (paper "A4")`,
    `  (title_block`,
    `    (title "${escapeSexpr(state.title)}")`,
    `    (date "${new Date(state.updatedAt).toISOString().slice(0, 10)}")`,
    `    (rev "${escapeSexpr(state.rev)}")`,
    `    (company "Industratech")`,
    `    (comment 1 "Stage: ${state.stage.toUpperCase()} | Size: ${state.widthMm} x ${state.heightMm} mm")`,
    `    (comment 2 "DRC: ${state.drc.errorCount} errors, ${state.drc.unroutedCount} unrouted | Holes: ${state.options.mountingHoles.toUpperCase()}")`,
    `  )`,
    `  (layers`,
    `    (0 "F.Cu" signal)`,
    ...(state.options.layers === 4
      ? [`    (1 "In1.Cu" signal)`, `    (2 "In2.Cu" signal)`]
      : []),
    `    (31 "B.Cu" signal)`,
    `    (32 "B.Adhes" user "B.Adhesive")`,
    `    (33 "F.Adhes" user "F.Adhesive")`,
    `    (34 "B.Paste" user)`,
    `    (35 "F.Paste" user)`,
    `    (36 "B.SilkS" user "B.Silkscreen")`,
    `    (37 "F.SilkS" user "F.Silkscreen")`,
    `    (38 "B.Mask" user)`,
    `    (39 "F.Mask" user)`,
    `    (40 "Dwgs.User" user "User.Drawings")`,
    `    (41 "Cmts.User" user "User.Comments")`,
    `    (42 "Eco1.User" user "User.Eco1")`,
    `    (43 "Eco2.User" user "User.Eco2")`,
    `    (44 "Edge.Cuts" user)`,
    `    (45 "Margin" user)`,
    `    (46 "B.CrtYd" user "B.Courtyard")`,
    `    (47 "F.CrtYd" user "F.Courtyard")`,
    `    (48 "B.Fab" user)`,
    `    (49 "F.Fab" user)`,
    `  )`,
    `  (setup`,
    `    (pad_to_mask_clearance 0.05)`,
    `    (allow_soldermask_bridges_in_footprints no)`,
    `    (grid_origin 0 0)`,
    `  )`,
  ];

  for (const n of state.nets) {
    lines.push(`  (net ${n.id} "${escapeSexpr(n.name)}")`);
  }

  // Compute collision-free, ALWAYS-UPRIGHT, visible Reference & Value silkscreen labels for every part!
  const silkLayout = computeCleanSilkscreenLabels(state);

  for (const fp of state.footprints) {
    lines.push(
      renderKicadFootprintSexpr(
        fp,
        netIds,
        silkLayout.refLabels.get(fp.ref.toUpperCase()),
        silkLayout.valLabels.get(fp.ref.toUpperCase())
      )
    );
  }

  // Stage 1 ("placement"): PURE clean black canvas — ONLY the placed components + ratsnest nets!
  // Stage 2/3/4: Preserve exact user-edited Edge.Cuts outline if read from KiCad, else crisp square Edge.Cuts!
  if (state.stage !== "placement") {
    if (
      state.options.customOutline?.rawEdgeCutsSexpr &&
      state.options.customOutline.rawEdgeCutsSexpr.length > 0
    ) {
      lines.push(...state.options.customOutline.rawEdgeCutsSexpr);
    } else {
      lines.push(
        ...renderBoardOutline(x0, y0, x1, y1, state.options.cornerRadiusMm, "Edge.Cuts", "solid")
      );
    }
    // SILKSCREEN FITS INSIDE EXISTING GAPS — NEVER DETERMINES OR ENLARGES BOARD SIZE!
    const silkTitleRaw =
      state.options.silkscreenTitle?.trim() ||
      `${state.title.slice(0, 24)} R${state.rev}`;
    const findFreeSilkSpot = (
      text: string,
      preferredLayer: "F.SilkS" | "B.SilkS",
      strictLayerOnly = false
    ): { x: number; y: number; size: number; layer: "F.SilkS" | "B.SilkS" } | null => {
      const checkFree = (cx: number, cy: number, halfW: number, halfH: number, layer: "F.SilkS" | "B.SilkS"): boolean => {
        if (cx - halfW < x0 + 0.55 || cx + halfW > x1 - 0.55 || cy - halfH < y0 + 0.55 || cy + halfH > y1 - 0.55) {
          return false;
        }
        const sideToAvoid = layer === "F.SilkS" ? "F.Cu" : "B.Cu";
        for (const fp of state.footprints) {
          const isThtOrHole = fp.role === "mounting_hole" || fp.pads.some((p) => p.type !== "smd");
          if (!isThtOrHole && fp.side !== sideToAvoid) continue;
          const b = getWorldCourtyardBox(fp, 0.3);
          if (cx + halfW > b.x1 && cx - halfW < b.x2 && cy + halfH > b.y1 && cy - halfH < b.y2) {
            return false;
          }
        }
        for (const v of state.vias) {
          if (
            cx + halfW > v.x - v.size / 2 - 0.25 &&
            cx - halfW < v.x + v.size / 2 + 0.25 &&
            cy + halfH > v.y - v.size / 2 - 0.25 &&
            cy - halfH < v.y + v.size / 2 + 0.25
          ) {
            return false;
          }
        }
        for (const occ of silkLayout.occupiedRects) {
          if (occ.layer !== layer) continue;
          if (cx + halfW > occ.x1 - 0.2 && cx - halfW < occ.x2 + 0.2 && cy + halfH > occ.y1 - 0.2 && cy - halfH < occ.y2 + 0.2) {
            return false;
          }
        }
        return true;
      };

      const layersToTry: Array<"F.SilkS" | "B.SilkS"> = strictLayerOnly
        ? [preferredLayer]
        : preferredLayer === "F.SilkS"
        ? ["F.SilkS", "B.SilkS"]
        : ["B.SilkS", "F.SilkS"];
      const fontSizes = preferredLayer === "B.SilkS" ? [1.05, 0.85, 0.7] : [0.75, 0.6];
      for (const layer of layersToTry) {
        for (const fs of fontSizes) {
          const halfW = (text.length * fs * 0.62) / 2;
          const halfH = fs * 0.68;
          const candYs =
            layer === "B.SilkS"
              ? [rMm((y0 + y1) / 2), rMm(y0 + (y1 - y0) * 0.35), rMm(y0 + (y1 - y0) * 0.65), rMm(y1 - 1.2 - halfH), rMm(y0 + 1.2 + halfH)]
              : [rMm(y1 - 0.9 - halfH), rMm(y0 + 0.9 + halfH)];
          for (let gy = y0 + 2.0; gy <= y1 - 2.0; gy += 1.5) candYs.push(rMm(gy));
          const candXs = [rMm((x0 + x1) / 2)];
          for (let gx = x0 + halfW + 0.8; gx <= x1 - halfW - 0.8; gx += 2.0) candXs.push(rMm(gx));
          for (const cy of candYs) {
            for (const cx of candXs) {
              if (checkFree(cx, cy, halfW, halfH, layer)) {
                silkLayout.occupiedRects.push({
                  x1: cx - halfW,
                  y1: cy - halfH,
                  x2: cx + halfW,
                  y2: cy + halfH,
                  layer,
                });
                return { x: cx, y: cy, size: fs, layer };
              }
            }
          }
        }
      }
      return null;
    };

    // Custom BOTTOM silkscreen text (B.SilkS, mirrored automatically so it reads cleanly on the back!)
    const bottomSilkLines = (state.options.bottomSilkscreenText || "")
      .split(/\r?\n|\|/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (bottomSilkLines.length > 0) {
      for (const lineText of bottomSilkLines) {
        const spot = findFreeSilkSpot(lineText, "B.SilkS", true);
        if (spot) {
          lines.push(
            `  (gr_text "${escapeSexpr(lineText)}" (at ${spot.x} ${spot.y} 0) (layer "B.SilkS") (uuid "${crypto.randomUUID()}") (effects (font (size ${spot.size} ${spot.size}) (thickness ${rMm(Math.max(0.12, spot.size * 0.16))})) (justify mirror)))`
          );
        }
      }
    }

    const titleSpot = findFreeSilkSpot(silkTitleRaw, "F.SilkS");
    if (titleSpot) {
      const titleMirror = titleSpot.layer === "B.SilkS" ? " (justify mirror)" : "";
      lines.push(
        `  (gr_text "${escapeSexpr(silkTitleRaw)}" (at ${titleSpot.x} ${titleSpot.y} 0) (layer "${titleSpot.layer}") (uuid "${crypto.randomUUID()}") (effects (font (size ${titleSpot.size} ${titleSpot.size}) (thickness 0.11))${titleMirror}))`
      );
    }
    // Board dimensions remain outside the board on Dwgs.User (non-copper, non-silkscreen fabrication note)
    lines.push(
      `  (gr_text "${state.widthMm}mm x ${state.heightMm}mm" (at ${rMm((x0 + x1) / 2)} ${rMm(y1 + 2.4)} 0) (layer "Dwgs.User") (uuid "${crypto.randomUUID()}") (effects (font (size 0.9 0.9) (thickness 0.13))))`
    );

    // Connector polarity labels (+VIN/GND/+5V) placed only in clear non-overlapping gaps beside the pins
    const placeConnLabel = (conn: PcbPlacedFootprint, padIdx: number, label: string) => {
      const pad = conn.pads[padIdx];
      if (!pad) return;
      const wp = getWorldPadPos(conn, pad);
      const silkLayer = conn.side === "B.Cu" ? "B.SilkS" : "F.SilkS";
      const mirror = conn.side === "B.Cu" ? " (justify mirror)" : "";
      const halfW = (label.length * 0.68 * 0.62) / 2;
      const halfH = 0.45;
      const candidates = [
        { x: rMm(wp.x + 3.6), y: wp.y },
        { x: rMm(wp.x - 3.6), y: wp.y },
        { x: wp.x, y: rMm(wp.y - 2.6) },
        { x: wp.x, y: rMm(wp.y + 2.6) },
      ];
      for (const c of candidates) {
        if (c.x - halfW < x0 + 0.4 || c.x + halfW > x1 - 0.4 || c.y - halfH < y0 + 0.4 || c.y + halfH > y1 - 0.4) {
          continue;
        }
        let blocked = false;
        for (const fp of state.footprints) {
          if (fp.ref === conn.ref) continue;
          const b = getWorldCourtyardBox(fp, 0.2);
          if (c.x + halfW > b.x1 && c.x - halfW < b.x2 && c.y + halfH > b.y1 && c.y - halfH < b.y2) {
            blocked = true;
            break;
          }
        }
        if (!blocked) {
          lines.push(
            `  (gr_text "${escapeSexpr(label)}" (at ${c.x} ${c.y} 0) (layer "${silkLayer}") (uuid "${crypto.randomUUID()}") (effects (font (size 0.68 0.68) (thickness 0.11))${mirror}))`
          );
          return;
        }
      }
    };

    const j1 = state.footprints.find((f) => f.role === "input_conn");
    const j2 = state.footprints.find((f) => f.role === "output_conn");
    if (j1) {
      placeConnLabel(j1, 0, "+VIN");
      placeConnLabel(j1, 1, "GND");
    }
    if (j2) {
      placeConnLabel(j2, 0, "+5V");
      placeConnLabel(j2, 1, "GND");
    }
  }

  for (const seg of state.tracks) {
    const nid = netIds.get(seg.netName) ?? 0;
    if (seg.x1 === seg.x2 && seg.y1 === seg.y2) continue;
    lines.push(
      `  (segment (start ${seg.x1} ${seg.y1}) (end ${seg.x2} ${seg.y2}) (width ${seg.width}) (layer "${seg.layer}") (net ${nid}) (uuid "${crypto.randomUUID()}"))`
    );
  }

  for (const via of state.vias) {
    const nid = netIds.get(via.netName) ?? 0;
    lines.push(
      `  (via (at ${via.x} ${via.y}) (size ${via.size}) (drill ${via.drill}) (layers "F.Cu" "B.Cu") (net ${nid}) (uuid "${crypto.randomUUID()}"))`
    );
  }

  for (const zone of state.zones) {
    const zStr = renderKicadZoneSexpr(zone, netIds, netCanonicalNames);
    if (zStr) lines.push(zStr);
  }

  lines.push(`)`);
  lines.push(``);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// DASHBOARD SVG PREVIEW RENDERER
// ---------------------------------------------------------------------------

export function buildKicadPcbSvg(state: PcbBoardState): string {
  const pad = 28;
  const viewW = 564;
  const viewH = 380;
  const availW = viewW - pad * 2;
  const availH = viewH - pad * 2 - 24;
  const scale = Math.min(
    availW / Math.max(10, state.widthMm),
    availH / Math.max(10, state.heightMm)
  );
  const drawW = state.widthMm * scale;
  const drawH = state.heightMm * scale;
  const ox = (viewW - drawW) / 2;
  const oy = (viewH - 18 - drawH) / 2 + 12;

  const px = (mmX: number) => rMm(ox + (mmX - state.originX) * scale);
  const py = (mmY: number) => rMm(oy + (mmY - state.originY) * scale);

  const zoneSvg = (state.zones || [])
    .flatMap((z) =>
      z.filledPolygons.map((poly) => {
        const pts = poly.map((pt) => `${px(pt.x)},${py(pt.y)}`).join(" ");
        const fill = z.layer === "B.Cu" ? "#2563EB" : "#DC2626";
        return `<polygon points="${pts}" fill="${fill}" opacity="0.22"/>`;
      })
    )
    .join("");

  const renderTracks = (layer: "B.Cu" | "F.Cu") =>
    state.tracks
      .filter((t) => t.layer === layer)
      .map((t) => {
        const color = layer === "F.Cu" ? "#EF4444" : "#3B82F6";
        const sw = Math.max(1.2, t.width * scale);
        return `<line x1="${px(t.x1)}" y1="${py(t.y1)}" x2="${px(t.x2)}" y2="${py(t.y2)}" stroke="${color}" stroke-width="${rMm(sw)}" stroke-linecap="round" opacity="0.92"/>`;
      })
      .join("");

  const viaSvg = state.vias
    .map(
      (v) =>
        `<circle cx="${px(v.x)}" cy="${py(v.y)}" r="${rMm(Math.max(2.2, (v.size / 2) * scale))}" fill="#E5C07B" stroke="#1E293B" stroke-width="0.8"/><circle cx="${px(v.x)}" cy="${py(v.y)}" r="${rMm(Math.max(1.0, (v.drill / 2) * scale))}" fill="#07130D"/>`
    )
    .join("");

  const fpSvg = state.footprints
    .map((fp) => {
      const cx = px(fp.x);
      const cy = py(fp.y);
      if (fp.role === "mounting_hole") {
        const rr = rMm((fp.bodyW / 2) * scale);
        return `<circle cx="${cx}" cy="${cy}" r="${rr}" fill="#050910" stroke="#F8FAFC" stroke-width="1.4" stroke-dasharray="2 2"/>`;
      }
      const rotNorm = ((fp.rotation % 180) + 180) % 180;
      const bw = rMm((rotNorm === 90 ? fp.bodyH : fp.bodyW) * scale);
      const bh = rMm((rotNorm === 90 ? fp.bodyW : fp.bodyH) * scale);
      const padsHtml = fp.pads
        .map((p) => {
          const wp = getWorldPadPos(fp, p);
          const wd = getWorldPadDims(fp, p);
          const pw = rMm(Math.max(2.0, wd.w * scale));
          const ph = rMm(Math.max(2.0, wd.h * scale));
          const fill =
            p.type === "thru_hole"
              ? "#F5C542"
              : fp.side === "B.Cu"
              ? "#60A5FA"
              : "#E6B422";
          return `<rect x="${rMm(px(wp.x) - pw / 2)}" y="${rMm(py(wp.y) - ph / 2)}" width="${pw}" height="${ph}" rx="1.2" fill="${fill}" opacity="0.95"/>`;
        })
        .join("");
      const strokeColor = fp.side === "B.Cu" ? "#93C5FD" : "#F8FAFC";
      return `
        <rect x="${rMm(cx - bw / 2)}" y="${rMm(cy - bh / 2)}" width="${bw}" height="${bh}" rx="2" fill="#0B2D1E" fill-opacity="0.72" stroke="${strokeColor}" stroke-width="1.1"/>
        ${padsHtml}
        <text x="${cx}" y="${rMm(cy - bh / 2 - 3)}" text-anchor="middle" fill="${strokeColor}" font-family="monospace" font-size="8.5" font-weight="700">${escapeXml(fp.ref)}</text>
      `;
    })
    .join("");

  const cr = rMm(state.options.cornerRadiusMm * scale);
  const stageBadge =
    state.stage === "placement"
      ? "STAGE 1: PLACEMENT"
      : state.stage === "outline"
      ? "STAGE 2: BOARD OUTLINE"
      : state.stage === "polygons"
      ? "STAGE 3: COPPER POLYGONS"
      : state.drc.passed
      ? "STAGE 4: ROUTED · DRC PASS"
      : `STAGE 4: ${state.drc.errorCount} ERR / ${state.drc.unroutedCount} UNROUTED`;
  const badgeColor = state.drc.passed ? "#4AD295" : "#F59E0B";
  const outlineStroke = state.stage === "placement" ? "#94A3B8" : "#FACC15";
  const outlineDash = state.stage === "placement" ? ` stroke-dasharray="6 4"` : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewW} ${viewH}" width="100%" height="100%">
    <rect width="${viewW}" height="${viewH}" fill="#060C15"/>
    <text x="18" y="20" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">${escapeXml(state.title)} · PCB (${state.widthMm} × ${state.heightMm} mm)</text>
    <text x="${viewW - 18}" y="20" text-anchor="end" fill="${badgeColor}" font-family="monospace" font-size="9">${stageBadge}</text>
    <rect x="${rMm(ox)}" y="${rMm(oy)}" width="${rMm(drawW)}" height="${rMm(drawH)}" rx="${cr}" fill="#0A2B1C" stroke="${outlineStroke}" stroke-width="1.8"${outlineDash}/>
    ${zoneSvg}
    ${renderTracks("B.Cu")}
    ${renderTracks("F.Cu")}
    ${fpSvg}
    ${viaSvg}
  </svg>`;
}

// ---------------------------------------------------------------------------
// MAIN ENTRYPOINTS: STAGED BUILD (PLACEMENT -> OUTLINE -> ROUTED) & LIVE MODIFY
// ---------------------------------------------------------------------------

export function buildKicadPcbFromSchematic(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null,
  rawOptions?: Partial<PcbBoardOptions>
): { board: PcbBoardState; summary: string; svgPreview: string } {
  const existing = getActivePcbBoard();
  const prevOpts =
    existing && existing.slug === project.slug
      ? existing.options
      : DEFAULT_PCB_OPTIONS;

  const pinNetMap = resolvePinNetMap(project, plan);
  const netNamesSet = new Set<string>(["GND"]);
  for (const netName of pinNetMap.values()) {
    if (netName && netName.trim()) netNamesSet.add(netName.trim());
  }
  const nets: Array<{ id: number; name: string }> = [{ id: 0, name: "" }];
  let nextNetId = 1;
  for (const name of netNamesSet) nets.push({ id: nextNetId++, name });

  const defaultTopPlaneNet = detectTopVccNet(nets);
  const detectedVinProtNet =
    nets.find((n) => /VIN_PROT|VIN_FILT/i.test(n.name))?.name ||
    nets.find((n) => /VIN/i.test(n.name))?.name ||
    defaultTopPlaneNet;
  const detectedVinRawNet =
    nets.find((n) => /VIN_RAW/i.test(n.name))?.name || detectedVinProtNet;
  const netNamesLookup = new Map<string, string>();
  for (const n of nets) {
    if (n.name) netNamesLookup.set(n.name.toUpperCase(), n.name);
  }
  const canonicalizePlaneNet = (raw: string | undefined, fallback: string): string => {
    const t = raw?.trim();
    if (!t) return fallback;
    const low = t.toLowerCase();
    if (low === "none" || low === "off" || low === "remove" || low === "disable") return "none";
    const up = t.toUpperCase();
    if (netNamesLookup.has(up)) return netNamesLookup.get(up)!;
    if (netNamesLookup.has(`+${up}`)) return netNamesLookup.get(`+${up}`)!;
    if (up === "GROUND" || up === "GND" || low.includes("ground")) return "GND";
    if (
      up === "VCC" ||
      up === "VOUT" ||
      up === "+5V" ||
      up === "5V" ||
      up === "5V_OUT" ||
      up === "OUTPUT" ||
      low.includes("output") ||
      low.includes("vout") ||
      /^\+?5v/i.test(t)
    ) {
      return defaultTopPlaneNet;
    }
    if (
      up === "VIN_RAW" ||
      up === "+VIN_RAW" ||
      low.includes("raw")
    ) {
      return detectedVinRawNet;
    }
    if (
      up === "VIN" ||
      up === "+VIN" ||
      up === "INPUT" ||
      up === "VIN_PROT" ||
      low.includes("input") ||
      low.includes("vin") ||
      /^\+?(?:12|24|30)v/i.test(t)
    ) {
      return detectedVinProtNet;
    }
    if (up === "SWITCH" || up === "SW" || low.includes("switch")) {
      return netNamesLookup.get("SW") || "SW";
    }
    if (up === "FEEDBACK" || up === "FB" || low.includes("feedback")) {
      return netNamesLookup.get("FB") || "FB";
    }
    if (low.includes("led")) {
      return netNamesLookup.get("LED_A") || "LED_A";
    }
    // Partial substring fallback against actual board nets
    for (const [k, v] of netNamesLookup.entries()) {
      if (k.includes(up) || up.includes(k)) return v;
    }
    return t;
  };

  const bottomPlaneEnabled =
    typeof rawOptions?.groundPlane === "boolean"
      ? rawOptions.groundPlane
      : prevOpts.groundPlane;
  const resolvedBottomPlaneNet = canonicalizePlaneNet(
    rawOptions?.bottomPlaneNet ?? prevOpts.bottomPlaneNet,
    "GND"
  );
  const topCopperPlane =
    typeof rawOptions?.topCopperPlane === "boolean"
      ? rawOptions.topCopperPlane
      : typeof rawOptions?.topGroundPlane === "boolean"
      ? rawOptions.topGroundPlane
      : prevOpts.topCopperPlane ?? true;
  const resolvedTopPlaneNet = canonicalizePlaneNet(
    rawOptions?.topPlaneNet ??
      (rawOptions?.topGroundPlane === true ? "GND" : undefined) ??
      prevOpts.topPlaneNet,
    defaultTopPlaneNet
  );
  const normalizeSplit = (
    sp: PcbSplitPlaneConfig | null | undefined
  ): PcbSplitPlaneConfig | null => {
    if (!sp || !sp.leftNet?.trim() || !sp.rightNet?.trim()) return null;
    const ratio =
      sp.splitRatio != null && Number.isFinite(sp.splitRatio)
        ? Math.max(0.22, Math.min(0.78, Number(sp.splitRatio)))
        : undefined;
    return {
      leftNet: canonicalizePlaneNet(sp.leftNet, defaultTopPlaneNet),
      rightNet: canonicalizePlaneNet(sp.rightNet, "GND"),
      ...(ratio !== undefined ? { splitRatio: ratio } : {}),
    };
  };
  const resolvedTopSplit =
    rawOptions && "topSplitPlanes" in rawOptions
      ? normalizeSplit(rawOptions.topSplitPlanes)
      : normalizeSplit(prevOpts.topSplitPlanes);
  const resolvedBottomSplit =
    rawOptions && "bottomSplitPlanes" in rawOptions
      ? normalizeSplit(rawOptions.bottomSplitPlanes)
      : normalizeSplit(prevOpts.bottomSplitPlanes);

  const options: PcbBoardOptions = {
    stage: rawOptions?.stage || prevOpts.stage || "placement",
    sizeMode: rawOptions?.sizeMode || prevOpts.sizeMode,
    widthMm:
      rawOptions?.widthMm != null && Number.isFinite(rawOptions.widthMm)
        ? Math.max(28, Math.min(240, Number(rawOptions.widthMm)))
        : prevOpts.widthMm,
    heightMm:
      rawOptions?.heightMm != null && Number.isFinite(rawOptions.heightMm)
        ? Math.max(22, Math.min(180, Number(rawOptions.heightMm)))
        : prevOpts.heightMm,
    mountingHoles: rawOptions?.mountingHoles || prevOpts.mountingHoles,
    connectorPlacement: rawOptions?.connectorPlacement || prevOpts.connectorPlacement,
    groundPlane:
      bottomPlaneEnabled && (Boolean(resolvedBottomSplit) || resolvedBottomPlaneNet !== "none"),
    bottomPlaneNet: resolvedBottomPlaneNet,
    topCopperPlane:
      topCopperPlane && (Boolean(resolvedTopSplit) || resolvedTopPlaneNet !== "none"),
    topPlaneNet: resolvedTopPlaneNet,
    topSplitPlanes: resolvedTopSplit,
    bottomSplitPlanes: resolvedBottomSplit,
    topGroundPlane:
      topCopperPlane && !resolvedTopSplit && resolvedTopPlaneNet.toUpperCase() === "GND",
    layers: rawOptions?.layers === 4 ? 4 : rawOptions?.layers === 2 ? 2 : prevOpts.layers,
    powerTraceWidthMm:
      rawOptions?.powerTraceWidthMm != null && Number.isFinite(rawOptions.powerTraceWidthMm)
        ? Math.max(0.5, Math.min(2.5, Number(rawOptions.powerTraceWidthMm)))
        : prevOpts.powerTraceWidthMm,
    signalTraceWidthMm:
      rawOptions?.signalTraceWidthMm != null && Number.isFinite(rawOptions.signalTraceWidthMm)
        ? Math.max(0.2, Math.min(1.0, Number(rawOptions.signalTraceWidthMm)))
        : prevOpts.signalTraceWidthMm,
    cornerRadiusMm:
      rawOptions?.cornerRadiusMm != null && Number.isFinite(rawOptions.cornerRadiusMm)
        ? Math.max(0, Math.min(8, Number(rawOptions.cornerRadiusMm)))
        : prevOpts.cornerRadiusMm ?? 0,
    boardMarginMm:
      rawOptions?.boardMarginMm != null && Number.isFinite(rawOptions.boardMarginMm)
        ? Math.max(0.8, Math.min(12, Number(rawOptions.boardMarginMm)))
        : prevOpts.boardMarginMm ?? 2.0,
    customOutline:
      rawOptions && "customOutline" in rawOptions
        ? rawOptions.customOutline ?? null
        : prevOpts.customOutline ?? null,
    clearanceMm:
      rawOptions?.clearanceMm != null && Number.isFinite(rawOptions.clearanceMm)
        ? Math.max(0.2, Math.min(0.6, Number(rawOptions.clearanceMm)))
        : prevOpts.clearanceMm ?? 0.25,
    componentSpacingMm:
      rawOptions?.componentSpacingMm != null && Number.isFinite(rawOptions.componentSpacingMm)
        ? Math.max(1.2, Math.min(5.0, Number(rawOptions.componentSpacingMm)))
        : prevOpts.componentSpacingMm ?? 1.8,
    silkscreenTitle: rawOptions?.silkscreenTitle ?? prevOpts.silkscreenTitle,
    bottomSilkscreenText:
      rawOptions && "bottomSilkscreenText" in rawOptions
        ? rawOptions.bottomSilkscreenText
        : prevOpts.bottomSilkscreenText,
    showValuesOnSilkscreen:
      rawOptions?.showValuesOnSilkscreen !== undefined
        ? rawOptions.showValuesOnSilkscreen
        : prevOpts.showValuesOnSilkscreen ?? true,
    zoneClearanceMm:
      rawOptions?.zoneClearanceMm != null && Number.isFinite(rawOptions.zoneClearanceMm)
        ? Math.max(0.22, Math.min(1.2, Number(rawOptions.zoneClearanceMm)))
        : prevOpts.zoneClearanceMm,
    rerouteSeed:
      rawOptions?.rerouteSeed != null && Number.isFinite(rawOptions.rerouteSeed)
        ? Math.max(0, Math.trunc(Number(rawOptions.rerouteSeed)))
        : prevOpts.rerouteSeed ?? 0,
    netLayerPreferences: (() => {
      const src = rawOptions?.netLayerPreferences ?? prevOpts.netLayerPreferences;
      if (!src) return undefined;
      const out: Record<string, "F.Cu" | "B.Cu" | "auto"> = {};
      for (const [k, v] of Object.entries(src)) {
        out[canonicalizePlaneNet(k, k)] = v;
      }
      return out;
    })(),
    netTraceWidthsMm: (() => {
      const src = rawOptions?.netTraceWidthsMm ?? prevOpts.netTraceWidthsMm;
      if (!src) return undefined;
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(src)) {
        out[canonicalizePlaneNet(k, k)] = v;
      }
      return out;
    })(),
    priorityNetsFirst: (() => {
      const src = rawOptions?.priorityNetsFirst ?? prevOpts.priorityNetsFirst;
      if (!src) return undefined;
      return src.map((n) => canonicalizePlaneNet(n, n));
    })(),
    componentOverrides: rawOptions?.componentOverrides ?? prevOpts.componentOverrides,
  };

  const realParts = project.parts.filter((p) => !p.lib.startsWith("power:"));

  let bestResult: {
    originX: number;
    originY: number;
    widthMm: number;
    heightMm: number;
    footprints: PcbPlacedFootprint[];
    tracks: PcbTrackSegment[];
    vias: PcbViaItem[];
    zones: PcbCopperZone[];
    drc: PcbDrcReport;
  } | null = null;

  const maxPasses = options.stage === "routed" ? 4 : 1;
  let currentSpacing = options.componentSpacingMm ?? 1.8;

  for (let pass = 1; pass <= maxPasses; pass++) {
    const passOpts: PcbBoardOptions = {
      ...options,
      componentSpacingMm: currentSpacing,
      powerTraceWidthMm:
        pass >= 3 ? Math.max(0.65, rMm(options.powerTraceWidthMm * 0.85)) : options.powerTraceWidthMm,
    };

    const placed = placeComponentsOpenPlaneAndFitBoard(realParts, plan, pinNetMap, passOpts);
    let tracks: PcbTrackSegment[] = [];
    let vias: PcbViaItem[] = [];
    const zones: PcbCopperZone[] = [];

    if (passOpts.stage === "routed") {
      const routed = routeBoardTwoLayerOctilinear(
        placed.originX,
        placed.originY,
        placed.widthMm,
        placed.heightMm,
        placed.footprints,
        passOpts,
        resolvedTopPlaneNet,
        pass - 1 + (passOpts.rerouteSeed ?? 0)
      );
      tracks = routed.tracks;
      vias = routed.vias;
    }

    if (passOpts.stage === "polygons" || passOpts.stage === "routed") {
      const zoneClr =
        passOpts.zoneClearanceMm != null && Number.isFinite(passOpts.zoneClearanceMm)
          ? Math.max(0.22, passOpts.zoneClearanceMm)
          : Math.max(0.3, (passOpts.clearanceMm ?? 0.25) + 0.08);
      const splitGapHalf = 0.45;
      const computeDynamicSplitRatio = (
        leftNetName: string,
        rightNetName: string,
        explicitRatio?: number
      ): number => {
        if (explicitRatio !== undefined && Number.isFinite(explicitRatio)) {
          return Math.max(0.22, Math.min(0.78, explicitRatio));
        }
        const leftXs: number[] = [];
        const rightXs: number[] = [];
        const lU = leftNetName.toUpperCase();
        const rU = rightNetName.toUpperCase();
        for (const fp of placed.footprints) {
          if (fp.role === "mounting_hole") continue;
          for (const pad of fp.pads) {
            if (!pad.netName) continue;
            const pU = pad.netName.toUpperCase();
            const wp = getWorldPadPos(fp, pad);
            if (pU === lU) leftXs.push(wp.x);
            if (pU === rU) rightXs.push(wp.x);
          }
        }
        if (leftXs.length > 0 && rightXs.length > 0) {
          const leftMax = Math.max(...leftXs);
          const rightMin = Math.min(...rightXs);
          const leftAvg = leftXs.reduce((a, b) => a + b, 0) / leftXs.length;
          const rightAvg = rightXs.reduce((a, b) => a + b, 0) / rightXs.length;
          const boundaryX =
            leftMax < rightMin
              ? (leftMax + rightMin) / 2
              : (leftAvg + rightAvg) / 2;
          const ratio = (boundaryX - placed.originX) / Math.max(1, placed.widthMm);
          return rMm(Math.max(0.22, Math.min(0.78, ratio)));
        }
        return 0.5;
      };

      if (passOpts.groundPlane) {
        if (passOpts.bottomSplitPlanes) {
          const ratio = computeDynamicSplitRatio(
            passOpts.bottomSplitPlanes.leftNet,
            passOpts.bottomSplitPlanes.rightNet,
            passOpts.bottomSplitPlanes.splitRatio
          );
          passOpts.bottomSplitPlanes = { ...passOpts.bottomSplitPlanes, splitRatio: ratio };
          const splitX = rMm(placed.originX + placed.widthMm * ratio);
          if (passOpts.bottomSplitPlanes.leftNet !== "none") {
            zones.push(
              buildFilledCopperZone(
                "B.Cu",
                passOpts.bottomSplitPlanes.leftNet,
                placed.originX,
                placed.originY,
                placed.widthMm,
                placed.heightMm,
                placed.footprints,
                tracks,
                vias,
                zoneClr,
                [placed.originX + 0.6, splitX - splitGapHalf]
              )
            );
          }
          if (passOpts.bottomSplitPlanes.rightNet !== "none") {
            zones.push(
              buildFilledCopperZone(
                "B.Cu",
                passOpts.bottomSplitPlanes.rightNet,
                placed.originX,
                placed.originY,
                placed.widthMm,
                placed.heightMm,
                placed.footprints,
                tracks,
                vias,
                zoneClr,
                [splitX + splitGapHalf, placed.originX + placed.widthMm - 0.6]
              )
            );
          }
        } else if (resolvedBottomPlaneNet !== "none") {
          zones.push(
            buildFilledCopperZone(
              "B.Cu",
              resolvedBottomPlaneNet,
              placed.originX,
              placed.originY,
              placed.widthMm,
              placed.heightMm,
              placed.footprints,
              tracks,
              vias,
              zoneClr
            )
          );
        }
      }
      if (passOpts.topCopperPlane) {
        if (passOpts.topSplitPlanes) {
          const ratio = computeDynamicSplitRatio(
            passOpts.topSplitPlanes.leftNet,
            passOpts.topSplitPlanes.rightNet,
            passOpts.topSplitPlanes.splitRatio
          );
          passOpts.topSplitPlanes = { ...passOpts.topSplitPlanes, splitRatio: ratio };
          const splitX = rMm(placed.originX + placed.widthMm * ratio);
          if (passOpts.topSplitPlanes.leftNet !== "none") {
            zones.push(
              buildFilledCopperZone(
                "F.Cu",
                passOpts.topSplitPlanes.leftNet,
                placed.originX,
                placed.originY,
                placed.widthMm,
                placed.heightMm,
                placed.footprints,
                tracks,
                vias,
                zoneClr,
                [placed.originX + 0.6, splitX - splitGapHalf]
              )
            );
          }
          if (passOpts.topSplitPlanes.rightNet !== "none") {
            zones.push(
              buildFilledCopperZone(
                "F.Cu",
                passOpts.topSplitPlanes.rightNet,
                placed.originX,
                placed.originY,
                placed.widthMm,
                placed.heightMm,
                placed.footprints,
                tracks,
                vias,
                zoneClr,
                [splitX + splitGapHalf, placed.originX + placed.widthMm - 0.6]
              )
            );
          }
        } else if (resolvedTopPlaneNet !== "none") {
          zones.push(
            buildFilledCopperZone(
              "F.Cu",
              resolvedTopPlaneNet,
              placed.originX,
              placed.originY,
              placed.widthMm,
              placed.heightMm,
              placed.footprints,
              tracks,
              vias,
              zoneClr
            )
          );
        }
      }
    }

    const drc = runInternalPcbDrc(
      passOpts.stage,
      placed.originX,
      placed.originY,
      placed.widthMm,
      placed.heightMm,
      placed.footprints,
      tracks,
      vias,
      passOpts,
      pass
    );

    const candidate = {
      originX: placed.originX,
      originY: placed.originY,
      widthMm: placed.widthMm,
      heightMm: placed.heightMm,
      footprints: placed.footprints,
      tracks,
      vias,
      zones,
      drc,
    };

    if (
      !bestResult ||
      candidate.drc.errorCount + candidate.drc.unroutedCount <
        bestResult.drc.errorCount + bestResult.drc.unroutedCount
    ) {
      bestResult = candidate;
    }

    if (drc.passed) break;
    currentSpacing = rMm(currentSpacing + 0.7);
  }

  const finalRes = bestResult!;
  const now = Date.now();
  const board: PcbBoardState = {
    id:
      existing && existing.slug === project.slug
        ? existing.id
        : `pcb-${now}-${Math.random().toString(36).slice(2, 6)}`,
    slug: project.slug,
    projectName: project.projectName,
    title: project.titleBlock.title || project.projectName,
    rev: project.titleBlock.rev || "1.0",
    projectDir: project.projectDir,
    pcbPath: project.pcbPath,
    proPath: project.proPath,
    schPath: project.schPath,
    stage: options.stage,
    originX: finalRes.originX,
    originY: finalRes.originY,
    widthMm: finalRes.widthMm,
    heightMm: finalRes.heightMm,
    options,
    nets,
    footprints: finalRes.footprints,
    tracks: finalRes.tracks,
    vias: finalRes.vias,
    zones: finalRes.zones,
    drc: finalRes.drc,
    createdAt: existing && existing.slug === project.slug ? existing.createdAt : now,
    updatedAt: now,
  };

  const pcbContent = renderKicadPcbFile(board);
  fs.mkdirSync(path.dirname(board.pcbPath), { recursive: true });
  fs.writeFileSync(board.pcbPath, pcbContent, "utf8");
  saveActivePcbBoard(board);

  let summary: string;
  if (board.stage === "placement") {
    summary = `Stage 1 (Open-Canvas Component Placement): Placed ${board.footprints.length} components cleanly on the open black KiCad canvas with NO board outline, NO polygons, and NO tracks yet. Arrange or rotate parts in KiCad, then tell me when you are ready for Stage 2 (Board Outline).`;
  } else if (board.stage === "outline") {
    const cornerLabel = options.cornerRadiusMm > 0.2 ? `${options.cornerRadiusMm}mm rounded` : "square 90-deg";
    summary = `Stage 2 (Board Outline ONLY): Drew a tight ${cornerLabel} ${board.widthMm} x ${board.heightMm} mm Edge.Cuts outline (${options.boardMarginMm ?? 2.0}mm border, ${options.mountingHoles === "none" ? "no mounting holes" : `4x ${options.mountingHoles.toUpperCase()} corner holes`}) around your exact ${board.footprints.length} placed components with NO polygons and NO tracks yet. Verify or tweak the outline in KiCad, then tell me when you're ready for Stage 3 (Copper Polygons).`;
  } else if (board.stage === "polygons") {
    const planeDesc = board.zones
      .map((z) => `${z.layer} = ${z.netName}`)
      .join(" | ");
    summary = `Stage 3 (Named Copper Polygons ONLY): Poured ${board.zones.length} net-named copper polygon(s) [${planeDesc || "none"}] inside your exact ${board.widthMm} x ${board.heightMm} mm board outline with NO tracks yet. Verify the pours in KiCad, then tell me when you're ready for Stage 4 (Track Routing & DRC).`;
  } else {
    const topTracks = board.tracks.filter((t) => t.layer === "F.Cu").length;
    const botTracks = board.tracks.filter((t) => t.layer === "B.Cu").length;
    const planeDesc = board.zones
      .map((z) => `${z.layer} = ${z.netName}`)
      .join(" + ");
    const drcText = board.drc.passed
      ? `DRC PASSED (0 errors, 0 unrouted after ${board.drc.passesRun} pass${board.drc.passesRun === 1 ? "" : "es"})`
      : `DRC flagged ${board.drc.errorCount} error(s) and ${board.drc.unroutedCount} unrouted`;
    summary = `Stage 4 (Routed & Verified): Routed all remaining airwires on your exact ${board.widthMm} x ${board.heightMm} mm board with ${topTracks} F.Cu + ${botTracks} B.Cu 45-deg tracks, ${board.vias.length} vias, and net-named copper polygons [${planeDesc || "none"}]. ${drcText}.`;
  }

  return {
    board,
    summary,
    svgPreview: buildKicadPcbSvg(board),
  };
}

/**
 * Reads any manual component drags/rotations from the live `.kicad_pcb` file on disk
 * (falling back to the last saved `existing` board state) into exact world `absX`/`absY`
 * overrides so user edits made directly inside KiCad PCB Editor are 100% preserved!
 */
function buildPreservedOverridesFromDisk(
  project: KicadProjectState,
  existing: PcbBoardState | null
): Record<string, PcbComponentOverride> {
  const overrides: Record<string, PcbComponentOverride> = {};
  // Seed from existing saved board state first
  if (existing && existing.slug === project.slug) {
    for (const fp of existing.footprints) {
      if (fp.role === "mounting_hole") continue;
      const k = fp.ref.toUpperCase();
      overrides[k] = {
        ref: k,
        absX: fp.x,
        absY: fp.y,
        rotation: fp.rotation,
        side: fp.side,
      };
    }
  }
  // Overwrite with live on-disk KiCad `.kicad_pcb` positions (captures mouse drags & rotations!)
  const diskPath = existing?.slug === project.slug ? existing.pcbPath : project.pcbPath;
  const diskPoses = readFootprintPositionsFromKicadPcbFile(diskPath);
  for (const [refKey, pose] of Object.entries(diskPoses)) {
    overrides[refKey] = {
      ref: refKey,
      absX: pose.x,
      absY: pose.y,
      rotation: pose.rotation,
      side: pose.side,
    };
  }
  return overrides;
}

export function modifyKicadPcb(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null,
  req: PcbModifyRequest
): {
  board: PcbBoardState;
  summary: string;
  svgPreview: string;
  changesDetected: PcbModifyDiff;
  fileSha256?: string;
} {
  const existing = getActivePcbBoard();
  const baseOpts: PcbBoardOptions =
    existing && existing.slug === project.slug
      ? { ...existing.options }
      : { ...DEFAULT_PCB_OPTIONS };

  // ALWAYS preserve exact live on-disk KiCad positions unless resetOverrides is explicitly requested!
  const overrides: Record<string, PcbComponentOverride> = req.resetOverrides
    ? {}
    : buildPreservedOverridesFromDisk(project, existing);

  const curOriginX = existing && existing.slug === project.slug ? existing.originX : 100;
  const curOriginY = existing && existing.slug === project.slug ? existing.originY : 80;

  if (Array.isArray(req.moveComponents)) {
    for (const mv of req.moveComponents) {
      const refKey = mv.ref.toUpperCase().trim();
      if (!refKey) continue;
      const prev = overrides[refKey] || { ref: refKey };
      const next: PcbComponentOverride = { ...prev, ref: refKey };
      if (mv.xFromLeftMm != null && Number.isFinite(mv.xFromLeftMm)) {
        next.absX = rMm(curOriginX + mv.xFromLeftMm);
        delete next.xFromLeftMm;
        delete next.dxMm;
      } else if (mv.dxMm != null && Number.isFinite(mv.dxMm)) {
        if (next.absX != null) next.absX = rMm(next.absX + mv.dxMm);
        else next.dxMm = rMm((next.dxMm ?? 0) + mv.dxMm);
      }
      if (mv.yFromTopMm != null && Number.isFinite(mv.yFromTopMm)) {
        next.absY = rMm(curOriginY + mv.yFromTopMm);
        delete next.yFromTopMm;
        delete next.dyMm;
      } else if (mv.dyMm != null && Number.isFinite(mv.dyMm)) {
        if (next.absY != null) next.absY = rMm(next.absY + mv.dyMm);
        else next.dyMm = rMm((next.dyMm ?? 0) + mv.dyMm);
      }
      if (mv.rotation != null && Number.isFinite(mv.rotation)) {
        next.rotation = ((Math.round(mv.rotation) % 360) + 360) % 360;
      }
      if (mv.side === "F.Cu" || mv.side === "B.Cu") {
        next.side = mv.side;
      }
      overrides[refKey] = next;
    }
  }

  const diskPath = existing?.slug === project.slug ? existing.pcbPath : project.pcbPath;
  const diskOutline = req.resetOverrides ? null : readBoardOutlineFromKicadPcbFile(diskPath);

  const curWidth = diskOutline?.widthMm ?? existing?.widthMm ?? baseOpts.widthMm ?? 58;
  const curHeight = diskOutline?.heightMm ?? existing?.heightMm ?? baseOpts.heightMm ?? 38;

  const explicitOutlineChange =
    req.widthMm !== undefined ||
    req.heightMm !== undefined ||
    req.deltaWidthMm !== undefined ||
    req.deltaHeightMm !== undefined ||
    req.boardMarginMm !== undefined ||
    req.cornerRadiusMm !== undefined ||
    req.mountingHoles !== undefined ||
    req.resetOverrides === true;

  let nextWidth = req.widthMm ?? (explicitOutlineChange ? undefined : baseOpts.widthMm);
  let nextHeight = req.heightMm ?? (explicitOutlineChange ? undefined : baseOpts.heightMm);
  let nextSizeMode = req.sizeMode ?? baseOpts.sizeMode;

  if (req.boardMarginMm !== undefined && Number.isFinite(req.boardMarginMm)) {
    nextSizeMode = "compact";
    nextWidth = undefined;
    nextHeight = undefined;
  }
  if (req.deltaWidthMm != null && Number.isFinite(req.deltaWidthMm)) {
    nextWidth = rMm(curWidth + req.deltaWidthMm);
    nextSizeMode = "custom";
    if (nextHeight == null) nextHeight = curHeight;
  }
  if (req.deltaHeightMm != null && Number.isFinite(req.deltaHeightMm)) {
    nextHeight = rMm(curHeight + req.deltaHeightMm);
    nextSizeMode = "custom";
    if (nextWidth == null) nextWidth = curWidth;
  }
  if (req.widthMm != null || req.heightMm != null) {
    nextSizeMode = req.sizeMode ?? "custom";
    if (nextWidth == null) nextWidth = curWidth;
    if (nextHeight == null) nextHeight = curHeight;
  }

  // Preserve the user's exact on-disk Edge.Cuts outline whenever they didn't explicitly ask Maverick to resize/reshape it!
  const nextCustomOutline: PcbCustomOutline | null =
    req.stage === "placement" || explicitOutlineChange
      ? null
      : "customOutline" in req
      ? req.customOutline ?? null
      : diskOutline ?? baseOpts.customOutline ?? null;

  const nextLayerPrefs = {
    ...(baseOpts.netLayerPreferences || {}),
    ...(req.netLayerPreferences || {}),
  };
  const nextTraceWidths = {
    ...(baseOpts.netTraceWidthsMm || {}),
    ...(req.netTraceWidthsMm || {}),
  };

  // Resolve split polygon edits cleanly (supports standalone topSplitRatio, swapTopSplit, or disabling topCopperPlane!)
  let resolvedTopSplitReq: PcbSplitPlaneConfig | null | undefined =
    "topSplitPlanes" in req
      ? req.topSplitPlanes
      : req.topCopperPlane === false || req.topPlaneNet
      ? null
      : baseOpts.topSplitPlanes;
  if (req.swapTopSplit && resolvedTopSplitReq) {
    resolvedTopSplitReq = {
      leftNet: resolvedTopSplitReq.rightNet,
      rightNet: resolvedTopSplitReq.leftNet,
      ...(resolvedTopSplitReq.splitRatio !== undefined
        ? { splitRatio: rMm(1 - resolvedTopSplitReq.splitRatio) }
        : {}),
    };
  }
  if (req.topSplitRatio !== undefined && Number.isFinite(req.topSplitRatio) && resolvedTopSplitReq) {
    resolvedTopSplitReq = {
      ...resolvedTopSplitReq,
      splitRatio: Math.max(0.22, Math.min(0.78, Number(req.topSplitRatio))),
    };
  }

  let resolvedBottomSplitReq: PcbSplitPlaneConfig | null | undefined =
    "bottomSplitPlanes" in req
      ? req.bottomSplitPlanes
      : req.groundPlane === false || req.bottomPlaneNet
      ? null
      : baseOpts.bottomSplitPlanes;
  if (req.swapBottomSplit && resolvedBottomSplitReq) {
    resolvedBottomSplitReq = {
      leftNet: resolvedBottomSplitReq.rightNet,
      rightNet: resolvedBottomSplitReq.leftNet,
      ...(resolvedBottomSplitReq.splitRatio !== undefined
        ? { splitRatio: rMm(1 - resolvedBottomSplitReq.splitRatio) }
        : {}),
    };
  }
  if (req.bottomSplitRatio !== undefined && Number.isFinite(req.bottomSplitRatio) && resolvedBottomSplitReq) {
    resolvedBottomSplitReq = {
      ...resolvedBottomSplitReq,
      splitRatio: Math.max(0.22, Math.min(0.78, Number(req.bottomSplitRatio))),
    };
  }

  // Snapshot before-state so we can PROVE whether the modification actually changed the board!
  const beforeSig = existing
    ? {
        w: existing.widthMm,
        h: existing.heightMm,
        cr: existing.options.cornerRadiusMm,
        margin: existing.options.boardMarginMm,
        holes: existing.options.mountingHoles,
        zonesSig: JSON.stringify(
          existing.zones.map((z) => ({
            l: z.layer,
            n: z.netName,
            c: z.clearance,
            o: z.outline.map((p) => [p.x, p.y]),
          }))
        ),
        tracksSig: JSON.stringify(
          existing.tracks.map((t) => [t.layer, t.netName, t.x1, t.y1, t.x2, t.y2, t.width])
        ),
        fpsSig: JSON.stringify(
          existing.footprints.map((f) => [
            f.ref,
            f.footprintName,
            f.bodyW,
            f.bodyH,
            f.pads.length,
            f.x,
            f.y,
            f.rotation,
            f.side,
          ])
        ),
        silkSig: JSON.stringify({
          t: existing.options.silkscreenTitle || "",
          b: existing.options.bottomSilkscreenText || "",
          v: existing.options.showValuesOnSilkscreen ?? true,
        }),
      }
    : null;

  const built = buildKicadPcbFromSchematic(project, plan, {
    stage: req.stage ?? baseOpts.stage,
    sizeMode: nextSizeMode,
    widthMm: nextWidth,
    heightMm: nextHeight,
    mountingHoles: req.mountingHoles ?? baseOpts.mountingHoles,
    connectorPlacement: req.connectorPlacement ?? baseOpts.connectorPlacement,
    groundPlane: req.groundPlane ?? baseOpts.groundPlane,
    bottomPlaneNet: req.bottomPlaneNet ?? baseOpts.bottomPlaneNet,
    topCopperPlane:
      resolvedTopSplitReq !== null && resolvedTopSplitReq !== undefined
        ? req.topCopperPlane ?? true
        : req.topCopperPlane ?? baseOpts.topCopperPlane,
    topPlaneNet: req.topPlaneNet ?? baseOpts.topPlaneNet,
    topSplitPlanes: resolvedTopSplitReq,
    bottomSplitPlanes: resolvedBottomSplitReq,
    topGroundPlane: req.topGroundPlane ?? baseOpts.topGroundPlane,
    layers: req.layers ?? baseOpts.layers,
    powerTraceWidthMm: req.powerTraceWidthMm ?? baseOpts.powerTraceWidthMm,
    signalTraceWidthMm: req.signalTraceWidthMm ?? baseOpts.signalTraceWidthMm,
    cornerRadiusMm:
      req.cornerRadiusMm !== undefined
        ? req.cornerRadiusMm
        : explicitOutlineChange
        ? 0
        : baseOpts.cornerRadiusMm,
    boardMarginMm: req.boardMarginMm ?? baseOpts.boardMarginMm ?? 2.0,
    customOutline: nextCustomOutline,
    clearanceMm: req.clearanceMm ?? baseOpts.clearanceMm,
    zoneClearanceMm: req.zoneClearanceMm ?? baseOpts.zoneClearanceMm,
    rerouteSeed:
      req.rerouteSeed !== undefined
        ? req.rerouteSeed
        : baseOpts.rerouteSeed ?? 0,
    componentSpacingMm: req.componentSpacingMm ?? baseOpts.componentSpacingMm,
    silkscreenTitle: req.silkscreenTitle ?? baseOpts.silkscreenTitle,
    bottomSilkscreenText:
      "bottomSilkscreenText" in req
        ? req.bottomSilkscreenText
        : baseOpts.bottomSilkscreenText,
    showValuesOnSilkscreen:
      req.showValuesOnSilkscreen !== undefined
        ? req.showValuesOnSilkscreen
        : baseOpts.showValuesOnSilkscreen ?? true,
    netLayerPreferences: nextLayerPrefs,
    netTraceWidthsMm: nextTraceWidths,
    priorityNetsFirst: req.priorityNetsFirst ?? baseOpts.priorityNetsFirst,
    componentOverrides: overrides,
  });

  const after = built.board;
  const details: string[] = [];
  let outlineChanged = !beforeSig;
  let zonesChanged = !beforeSig;
  let tracksChanged = !beforeSig;
  let footprintsChanged = !beforeSig;
  let silkscreenChanged = !beforeSig;

  if (beforeSig) {
    outlineChanged =
      beforeSig.w !== after.widthMm ||
      beforeSig.h !== after.heightMm ||
      beforeSig.cr !== after.options.cornerRadiusMm ||
      beforeSig.holes !== after.options.mountingHoles;
    if (outlineChanged) {
      details.push(`Outline: ${beforeSig.w}x${beforeSig.h}mm -> ${after.widthMm}x${after.heightMm}mm`);
    }
    const afterZonesSig = JSON.stringify(
      after.zones.map((z) => ({
        l: z.layer,
        n: z.netName,
        c: z.clearance,
        o: z.outline.map((p) => [p.x, p.y]),
      }))
    );
    zonesChanged = beforeSig.zonesSig !== afterZonesSig;
    if (zonesChanged) {
      details.push(
        `Zones updated: ${after.zones.map((z) => `${z.layer}=${z.netName}`).join(", ") || "none"}`
      );
    }
    const afterTracksSig = JSON.stringify(
      after.tracks.map((t) => [t.layer, t.netName, t.x1, t.y1, t.x2, t.y2, t.width])
    );
    tracksChanged = beforeSig.tracksSig !== afterTracksSig;
    if (tracksChanged) {
      details.push(`Tracks re-routed (${after.tracks.length} segments, ${after.vias.length} vias)`);
    }
    const afterFpsSig = JSON.stringify(
      after.footprints.map((f) => [
        f.ref,
        f.footprintName,
        f.bodyW,
        f.bodyH,
        f.pads.length,
        f.x,
        f.y,
        f.rotation,
        f.side,
      ])
    );
    footprintsChanged = beforeSig.fpsSig !== afterFpsSig;
    if (footprintsChanged) {
      details.push(`Component footprints/placements updated`);
    }
    const afterSilkSig = JSON.stringify({
      t: after.options.silkscreenTitle || "",
      b: after.options.bottomSilkscreenText || "",
      v: after.options.showValuesOnSilkscreen ?? true,
    });
    silkscreenChanged = beforeSig.silkSig !== afterSilkSig;
    if (silkscreenChanged) {
      details.push(`Silkscreen & visible values updated`);
    }
  }

  const changesDetected: PcbModifyDiff = {
    anyChanged:
      outlineChanged ||
      zonesChanged ||
      tracksChanged ||
      footprintsChanged ||
      silkscreenChanged ||
      (req.stage !== undefined && existing?.stage !== after.stage),
    outlineChanged,
    zonesChanged,
    tracksChanged,
    footprintsChanged,
    silkscreenChanged,
    details,
  };

  const fileSha256 = computeFileSha256(after.pcbPath) ?? undefined;
  recordMutationReceipt({
    phase: "pcb",
    action: req.stage ? `pcb_${req.stage}` : "modify_pcb",
    projectTitle: after.title,
    revision: after.rev,
    changed: changesDetected.anyChanged,
    changesApplied:
      changesDetected.details.length > 0
        ? changesDetected.details
        : changesDetected.anyChanged
        ? [`Stage -> ${after.stage.toUpperCase()}`]
        : [],
    filePath: after.pcbPath,
    fileSha256,
  });

  return { ...built, changesDetected, fileSha256 };
}

// ---------------------------------------------------------------------------
// 4-STAGE STEP-BY-STEP PCB WORKFLOW HELPERS
//   Stage 1: create_pcb_from_schematic (placement ONLY — pure black canvas)
//   Stage 2: drawKicadPcbOutline       (outline ONLY — snug Edge.Cuts, NO polygons/tracks)
//   Stage 3a: analyzeKicadPcbPlanes    (engineering check of components/pads/nets -> recommend Top/Bottom/Split)
//   Stage 3b: addKicadPcbPolygons      (polygons ONLY — smooth Top/Bottom/Dual/Split copper pours, NO tracks)
//   Stage 4: routeKicadPcbTracks       (2-layer 45-deg routing + refill zones + full DRC, 0 airwires)
// ---------------------------------------------------------------------------

export interface PcbPlaneNetStat {
  netName: string;
  totalPads: number;
  topSmdPads: number;
  bottomSmdPads: number;
  thtPads: number;
  regionHint: "left_input" | "center" | "right_output" | "full_board";
}

export interface PcbPlaneAnalysis {
  boardWidthMm: number;
  boardHeightMm: number;
  componentCount: number;
  topSmdComponentCount: number;
  bottomSmdComponentCount: number;
  thtComponentCount: number;
  netStats: PcbPlaneNetStat[];
  recommendedBottomPlane: { layer: "B.Cu"; net: string; why: string };
  recommendedTopPlane: { layer: "F.Cu"; net: string; why: string };
  alternativeOptions: Array<{
    id: string;
    label: string;
    topPlane: string;
    bottomPlane: string;
    topSplit?: PcbSplitPlaneConfig;
    notes: string;
  }>;
  engineeringReasoning: string;
  questionForUser: string;
}

/**
 * STAGE 2 ONLY — Reads the user's exact component placement from the saved `.kicad_pcb`
 * file on disk and draws ONLY the snug rounded `Edge.Cuts` board outline (+ optional
 * mounting holes) with ZERO component shifting, ZERO copper polygons, and ZERO tracks!
 */
export function drawKicadPcbOutline(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null,
  req?: Omit<PcbModifyRequest, "stage">
): { board: PcbBoardState; summary: string; svgPreview: string } {
  return modifyKicadPcb(project, plan, {
    ...(req || {}),
    stage: "outline",
  });
}

/**
 * STAGE 3a — Inspects the live placed components, pad layers (F.Cu SMD vs B.Cu SMD vs THT),
 * and net pad distributions on the board so Maverick can advise the user on whether GND /
 * VCC / dual-GND / split copper polygons make the most electrical & thermal sense!
 */
export function analyzeKicadPcbPlanes(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null
): PcbPlaneAnalysis {
  const existing = getActivePcbBoard();
  const overrides = buildPreservedOverridesFromDisk(project, existing);
  const pinNetMap = resolvePinNetMap(project, plan);
  const netNamesSet = new Set<string>(["GND"]);
  for (const netName of pinNetMap.values()) {
    if (netName && netName.trim()) netNamesSet.add(netName.trim());
  }
  const nets: Array<{ id: number; name: string }> = [{ id: 0, name: "" }];
  let nid = 1;
  for (const name of netNamesSet) nets.push({ id: nid++, name });

  const diskPath = existing?.slug === project.slug ? existing.pcbPath : project.pcbPath;
  const diskOutline = readBoardOutlineFromKicadPcbFile(diskPath);

  const realParts = project.parts.filter((p) => !p.lib.startsWith("power:"));
  const baseOpts: PcbBoardOptions =
    existing && existing.slug === project.slug
      ? {
          ...existing.options,
          stage: "outline",
          componentOverrides: overrides,
          customOutline: diskOutline ?? existing.options.customOutline ?? null,
        }
      : {
          ...DEFAULT_PCB_OPTIONS,
          stage: "outline",
          componentOverrides: overrides,
          customOutline: diskOutline ?? null,
        };
  const placed = placeComponentsOpenPlaneAndFitBoard(realParts, plan, pinNetMap, baseOpts);

  let topSmdComponentCount = 0;
  let bottomSmdComponentCount = 0;
  let thtComponentCount = 0;

  const statsMap = new Map<
    string,
    { total: number; topSmd: number; botSmd: number; tht: number; xs: number[] }
  >();

  for (const fp of placed.footprints) {
    if (fp.role === "mounting_hole") continue;
    const hasTht = fp.pads.some((p) => p.type !== "smd");
    if (hasTht) thtComponentCount++;
    else if (fp.side === "B.Cu") bottomSmdComponentCount++;
    else topSmdComponentCount++;

    for (const pad of fp.pads) {
      if (!pad.netName) continue;
      const wp = getWorldPadPos(fp, pad);
      const entry = statsMap.get(pad.netName) || {
        total: 0,
        topSmd: 0,
        botSmd: 0,
        tht: 0,
        xs: [],
      };
      entry.total++;
      if (pad.type !== "smd") entry.tht++;
      else if (fp.side === "B.Cu") entry.botSmd++;
      else entry.topSmd++;
      entry.xs.push(wp.x);
      statsMap.set(pad.netName, entry);
    }
  }

  const netStats: PcbPlaneNetStat[] = Array.from(statsMap.entries())
    .map(([netName, st]) => {
      const minX = Math.min(...st.xs);
      const maxX = Math.max(...st.xs);
      const spanRatio = (maxX - minX) / Math.max(1, placed.widthMm);
      const avgRel =
        (st.xs.reduce((a, b) => a + b, 0) / Math.max(1, st.xs.length) - placed.originX) /
        Math.max(1, placed.widthMm);
      let regionHint: PcbPlaneNetStat["regionHint"] = "center";
      if (spanRatio >= 0.52) regionHint = "full_board";
      else if (avgRel < 0.4) regionHint = "left_input";
      else if (avgRel > 0.6) regionHint = "right_output";
      return {
        netName,
        totalPads: st.total,
        topSmdPads: st.topSmd,
        bottomSmdPads: st.botSmd,
        thtPads: st.tht,
        regionHint,
      };
    })
    .sort((a, b) => b.totalPads - a.totalPads);

  const vccNet = detectTopVccNet(nets);
  const vinNet =
    netStats.find((n) => n.netName.toUpperCase().includes("VIN_PROT"))?.netName ||
    netStats.find((n) => n.netName.toUpperCase().includes("VIN"))?.netName ||
    null;
  const gndStat = netStats.find((n) => n.netName.toUpperCase() === "GND");
  const vccStat = netStats.find((n) => n.netName === vccNet);
  const swStat = netStats.find((n) => n.netName.toUpperCase() === "SW");

  // Dynamically allocate Split Top left/right voltages based on WHERE the user actually placed
  // the input (+VIN) vs output (+5V_OUT/VCC) components on the board (never hardcode left/right!).
  let optimalSplitLeftNet = vinNet || vccNet;
  let optimalSplitRightNet = vccNet;
  let optimalSplitRatio = 0.5;
  if (vinNet && vinNet !== vccNet) {
    const vinXs = statsMap.get(vinNet)?.xs || [];
    const vccXs = statsMap.get(vccNet)?.xs || [];
    const vinAvg = vinXs.length ? vinXs.reduce((a, b) => a + b, 0) / vinXs.length : placed.originX;
    const vccAvg = vccXs.length
      ? vccXs.reduce((a, b) => a + b, 0) / vccXs.length
      : placed.originX + placed.widthMm;
    if (vinAvg <= vccAvg) {
      optimalSplitLeftNet = vinNet;
      optimalSplitRightNet = vccNet;
      const boundaryX =
        vinXs.length && vccXs.length && Math.max(...vinXs) < Math.min(...vccXs)
          ? (Math.max(...vinXs) + Math.min(...vccXs)) / 2
          : (vinAvg + vccAvg) / 2;
      optimalSplitRatio = rMm(
        Math.max(0.22, Math.min(0.78, (boundaryX - placed.originX) / Math.max(1, placed.widthMm)))
      );
    } else {
      // User placed output rail on the LEFT and input rail on the RIGHT — match their real layout!
      optimalSplitLeftNet = vccNet;
      optimalSplitRightNet = vinNet;
      const boundaryX =
        vinXs.length && vccXs.length && Math.max(...vccXs) < Math.min(...vinXs)
          ? (Math.max(...vccXs) + Math.min(...vinXs)) / 2
          : (vccAvg + vinAvg) / 2;
      optimalSplitRatio = rMm(
        Math.max(0.22, Math.min(0.78, (boundaryX - placed.originX) / Math.max(1, placed.widthMm)))
      );
    }
  }

  const mostlyTopSmd = topSmdComponentCount >= bottomSmdComponentCount;
  const vccIsLocalizedOutputOnly = vccStat && vccStat.regionHint !== "full_board";

  const recommendedBottomPlane = {
    layer: "B.Cu" as const,
    net: "GND",
    why: mostlyTopSmd
      ? `All ${topSmdComponentCount} SMD components sit on F.Cu, leaving B.Cu completely open for an unbroken solid GND return plane covering all ${gndStat?.totalPads ?? 0} GND pads — through-hole GND pins tie directly to it and SMD GND pads simply drop a short current-matched via straight down with ZERO bottom GND tracks needed.`
      : `Solid B.Cu GND plane provides the lowest-impedance return path across all ${gndStat?.totalPads ?? 0} GND pads.`,
  };

  const recommendedTopPlane = vccIsLocalizedOutputOnly
    ? {
        layer: "F.Cu" as const,
        net: "GND",
        why: `Because ${vccNet} only sits on the ${vccStat.regionHint.replace("_", " ")} side (${vccStat.totalPads} pads) while ${vinNet || "+VIN"} sits on the opposite side, pouring full-board ${vccNet} across F.Cu puts 5V copper next to 30V input pads. Dual GND (F.Cu GND + B.Cu GND) — OR a Split Top plane matching your exact layout (${optimalSplitLeftNet} Left / ${optimalSplitRightNet} Right at ${Math.round(optimalSplitRatio * 100)}%) — OR Bottom GND only makes far better engineering sense here!`,
      }
    : {
        layer: "F.Cu" as const,
        net: vccNet,
        why: `${vccNet} spans across the board (${vccStat?.totalPads ?? 0} pads), so a Top F.Cu ${vccNet} pour over a solid B.Cu GND plane minimizes power routing while keeping noisy SW (${swStat?.totalPads ?? 0} pads) as a compact localized trace.`,
      };

  const alternativeOptions: PcbPlaneAnalysis["alternativeOptions"] = [
    {
      id: "dual_gnd",
      label: "Dual Ground: Bottom B.Cu = GND  +  Top F.Cu = GND (Recommended for 2-layer buck)",
      topPlane: "GND",
      bottomPlane: "GND",
      notes: "Lowest EMI, cleanest thermal spreading, zero 30V-to-5V top-plane proximity, and every GND pad ties straight to ground with zero GND tracks.",
    },
    ...(vinNet && vinNet !== vccNet
      ? [
          {
            id: "gnd_bottom_split_top",
            label: `Bottom B.Cu = GND  +  Top F.Cu Split (${optimalSplitLeftNet} Left / ${optimalSplitRightNet} Right)`,
            topPlane: `SPLIT(${optimalSplitLeftNet} | ${optimalSplitRightNet})`,
            bottomPlane: "GND",
            topSplit: {
              leftNet: optimalSplitLeftNet,
              rightNet: optimalSplitRightNet,
              splitRatio: optimalSplitRatio,
            },
            notes: `Automatically allocated to match the actual voltages of the components placed on each side: ${optimalSplitLeftNet} on the left (${Math.round(optimalSplitRatio * 100)}%) and ${optimalSplitRightNet} on the right, over an unbroken B.Cu GND plane.`,
          },
        ]
      : []),
    {
      id: "bottom_gnd_only",
      label: "Bottom B.Cu = GND Only (No Top Polygon)",
      topPlane: "none",
      bottomPlane: "GND",
      notes: "Unbroken solid B.Cu GND plane underneath while keeping F.Cu completely clean for short wide power & signal tracks.",
    },
    {
      id: "gnd_bottom_vcc_top",
      label: `Bottom B.Cu = GND  +  Top F.Cu = ${vccNet} (Full-Board Top VCC)`,
      topPlane: vccNet,
      bottomPlane: "GND",
      notes: `Full-board ${vccNet} pour on F.Cu over solid B.Cu GND (best only if ${vccNet} spans most of the board).`,
    },
    {
      id: "vcc_bottom_gnd_top",
      label: `Bottom B.Cu = ${vccNet}  +  Top F.Cu = GND`,
      topPlane: "GND",
      bottomPlane: vccNet,
      notes: "Places GND shielding on the component side and regulated VCC plane underneath.",
    },
  ];

  const engineeringReasoning =
    `Inspected ${placed.footprints.filter((f) => f.role !== "mounting_hole").length} placed components ` +
    `(${topSmdComponentCount} top SMD, ${bottomSmdComponentCount} bottom SMD, ${thtComponentCount} through-hole) on your ${placed.widthMm} x ${placed.heightMm} mm board. ` +
    `GND spans the full board (${gndStat?.totalPads ?? 0} pads), so an unbroken B.Cu GND plane is clearly optimal (zero bottom GND tracks needed — just direct THT connections and short current-matched SMD vias!). ` +
    (vccIsLocalizedOutputOnly
      ? `However, ${vccNet} (${vccStat?.totalPads ?? 0} pads) is localized while ${vinNet || "+VIN"} sits on the opposite side, so Dual GND (B.Cu GND + F.Cu GND), Bottom GND only, or a Split Top plane matched to your layout (${optimalSplitLeftNet} left / ${optimalSplitRightNet} right at ${Math.round(optimalSplitRatio * 100)}%) is much cleaner and avoids pouring the noisy SW node.`
      : `For F.Cu, pouring ${vccNet} (${vccStat?.totalPads ?? 0} pads) or Dual GND keeps power impedance low while avoiding pouring the noisy SW node.`);

  const questionForUser = vccIsLocalizedOutputOnly
    ? `Since GND spans the whole board while ${optimalSplitLeftNet} sits on the left and ${optimalSplitRightNet} sits on the right, I recommend an unbroken GND plane on Bottom (B.Cu) paired with either Dual GND on Top (F.Cu), Bottom GND only, or a Split Top plane (${optimalSplitLeftNet} left / ${optimalSplitRightNet} right). Which polygon setup would you like me to pour?`
    : `I recommend a solid GND plane on Bottom (B.Cu) and ${vccNet} on Top (F.Cu) — or Dual GND, or Bottom GND only. Which copper polygon setup would you like me to pour?`;

  return {
    boardWidthMm: placed.widthMm,
    boardHeightMm: placed.heightMm,
    componentCount: placed.footprints.filter((f) => f.role !== "mounting_hole").length,
    topSmdComponentCount,
    bottomSmdComponentCount,
    thtComponentCount,
    netStats,
    recommendedBottomPlane,
    recommendedTopPlane,
    alternativeOptions,
    engineeringReasoning,
    questionForUser,
  };
}

/**
 * STAGE 3b ONLY — Preserves exact user component placement and board outline,
 * pours ONLY the chosen Top / Bottom / Dual / Split copper polygons (NO tracks yet!)
 * so the user can visually verify the copper pours before routing!
 */
export function addKicadPcbPolygons(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null,
  req?: Omit<PcbModifyRequest, "stage">
): { board: PcbBoardState; summary: string; svgPreview: string } {
  return modifyKicadPcb(project, plan, {
    ...(req || {}),
    stage: "polygons",
  });
}

/**
 * STAGE 4 ONLY — Preserves exact user component placement, board outline, and
 * chosen copper polygon configuration, routes all remaining airwires cleanly in
 * 2-layer 45-degree tracks with 0 90-degree corners, re-fills the copper polygons
 * cleanly around the tracks, and runs full DRC (0 errors, 0 airwires)!
 */
export function routeKicadPcbTracks(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null,
  req?: Omit<PcbModifyRequest, "stage">
): { board: PcbBoardState; summary: string; svgPreview: string } {
  return modifyKicadPcb(project, plan, {
    ...(req || {}),
    stage: "routed",
  });
}

/**
 * Backward-compatible alias wrapping drawKicadPcbOutline / routeKicadPcbTracks.
 */
export function finalizeAndRouteKicadPcb(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null,
  req?: Omit<PcbModifyRequest, "stage"> & { outlineOnly?: boolean }
): { board: PcbBoardState; summary: string; svgPreview: string } {
  if (req?.outlineOnly) {
    return drawKicadPcbOutline(project, plan, req);
  }
  return routeKicadPcbTracks(project, plan, req);
}

/**
 * ITERATIVE POST-ROUTING DRC AUTO-FIX ENGINE:
 * Reads both internal Maverick DRC violations AND official KiCad CLI DRC violation strings,
 * extracts the exact offending nets, and iteratively re-routes ONLY the tracks & vias
 * (prioritizing offending nets, flipping colliding layers F.Cu <-> B.Cu, and tightening
 * clearance margins) while 100% preserving the user's component placement and board outline!
 * NEVER blindly enlarges the board or wipes out manual Edge.Cuts edits!
 */
export function autoFixKicadPcbDrcErrors(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null,
  externalViolations: string[] = []
): {
  board: PcbBoardState;
  beforeErrors: number;
  afterErrors: number;
  fixesApplied: string[];
  summary: string;
  svgPreview: string;
} {
  const existing = getActivePcbBoard();
  const knownNets = new Set<string>(
    (existing?.nets || []).map((n) => n.name).filter(Boolean)
  );
  const beforeInternalErr =
    (existing?.drc.errorCount ?? 0) + (existing?.drc.unroutedCount ?? 0);
  const beforeErrors = Math.max(
    beforeInternalErr,
    externalViolations.filter((v) => v.includes("[ERROR]") || v.includes("[UNROUTED]")).length
  );

  const offendingNets = new Set<string>();
  for (const v of existing?.drc.violations || []) {
    if (v.severity === "error" && v.netName) offendingNets.add(v.netName);
  }
  for (const msg of externalViolations) {
    for (const net of knownNets) {
      if (net.length >= 2 && msg.toUpperCase().includes(net.toUpperCase())) {
        offendingNets.add(net);
      }
    }
  }
  const offendingList = Array.from(offendingNets);
  const fixesApplied: string[] = [];

  const curPrefs = { ...(existing?.options.netLayerPreferences || {}) };
  const baseClr = existing?.options.clearanceMm ?? 0.25;

  const strategies: Array<{ label: string; req: PcbModifyRequest }> = [
    {
      label: offendingList.length
        ? `Prioritized offending net(s) [${offendingList.join(", ")}] with auto 2-layer routing`
        : "Re-routed with clean 2-layer clearance pass",
      req: {
        stage: "routed",
        priorityNetsFirst: offendingList,
        clearanceMm: rMm(Math.min(0.32, baseClr + 0.02)),
      },
    },
    {
      label: offendingList.length
        ? `Flipped layer preference on [${offendingList.join(", ")}] to eliminate copper collision`
        : "Swapped congested signal layer assignments to B.Cu",
      req: {
        stage: "routed",
        priorityNetsFirst: offendingList,
        netLayerPreferences: {
          ...curPrefs,
          ...Object.fromEntries(
            offendingList
              .filter((n) => n.toUpperCase() !== "GND")
              .map((n) => [n, curPrefs[n] === "B.Cu" ? ("F.Cu" as const) : ("B.Cu" as const)])
          ),
        },
        clearanceMm: rMm(Math.min(0.34, baseClr + 0.03)),
      },
    },
    {
      label: "Opened full auto 2-layer layer-switching across offending nets with 0.25mm clearance",
      req: {
        stage: "routed",
        priorityNetsFirst: offendingList,
        netLayerPreferences: {
          ...curPrefs,
          ...Object.fromEntries(
            offendingList
              .filter((n) => n.toUpperCase() !== "GND")
              .map((n) => [n, "auto" as const])
          ),
        },
        clearanceMm: 0.25,
      },
    },
  ];

  let bestBuilt: { board: PcbBoardState; summary: string; svgPreview: string } | null = null;
  let bestScore = Infinity;

  for (const strat of strategies) {
    const built = modifyKicadPcb(project, plan, strat.req);
    const score = built.board.drc.errorCount + built.board.drc.unroutedCount;
    if (score < bestScore) {
      bestScore = score;
      bestBuilt = built;
      fixesApplied.push(strat.label);
    }
    if (score === 0 && built.board.drc.passed) {
      break;
    }
  }

  const finalBuilt = bestBuilt || routeKicadPcbTracks(project, plan, {});
  const afterErrors = finalBuilt.board.drc.errorCount + finalBuilt.board.drc.unroutedCount;
  const summary =
    afterErrors === 0
      ? `Iterative DRC auto-fix resolved all track/via faults (before: ${beforeErrors}, after: 0 errors, 0 unrouted) while preserving your exact component placement and ${finalBuilt.board.widthMm} x ${finalBuilt.board.heightMm} mm board outline.`
      : `Iterative DRC auto-fix reduced faults from ${beforeErrors} to ${afterErrors} while preserving your exact component placement and ${finalBuilt.board.widthMm} x ${finalBuilt.board.heightMm} mm board outline.`;

  return {
    board: finalBuilt.board,
    beforeErrors,
    afterErrors,
    fixesApplied,
    summary,
    svgPreview: finalBuilt.svgPreview,
  };
}

