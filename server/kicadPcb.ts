import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EngineeringDesignPlan, PlanPartRole } from "./designPlan.ts";
import type { KicadPlacedPart, KicadProjectState } from "./engineering.ts";
import { getWorkspaceSubdir } from "./workspace.ts";

export type PcbSizeMode = "compact" | "standard" | "custom";
export type PcbMountingHoleType = "none" | "m2" | "m2.5" | "m3" | "m4";
export type PcbConnectorPlacement = "opposite_edges" | "same_edge" | "bottom_side";

export interface PcbComponentOverride {
  ref: string;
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
  sizeMode: PcbSizeMode;
  widthMm?: number;
  heightMm?: number;
  mountingHoles: PcbMountingHoleType;
  connectorPlacement: PcbConnectorPlacement;
  groundPlane: boolean;
  topGroundPlane?: boolean;
  layers: 2 | 4;
  powerTraceWidthMm: number;
  signalTraceWidthMm: number;
  cornerRadiusMm: number;
  silkscreenTitle?: string;
  clearanceMm?: number;
  componentSpacingMm?: number;
  netLayerPreferences?: Record<string, "F.Cu" | "B.Cu" | "auto">;
  netTraceWidthsMm?: Record<string, number>;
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
    | "unrouted_net"
    | "sharp_90_angle";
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
  sizeMode?: PcbSizeMode;
  widthMm?: number;
  heightMm?: number;
  deltaWidthMm?: number;
  deltaHeightMm?: number;
  mountingHoles?: PcbMountingHoleType;
  connectorPlacement?: PcbConnectorPlacement;
  groundPlane?: boolean;
  topGroundPlane?: boolean;
  layers?: 2 | 4;
  powerTraceWidthMm?: number;
  signalTraceWidthMm?: number;
  cornerRadiusMm?: number;
  clearanceMm?: number;
  componentSpacingMm?: number;
  silkscreenTitle?: string;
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
  resetOverrides?: boolean;
}

const DEFAULT_PCB_OPTIONS: PcbBoardOptions = {
  sizeMode: "compact",
  mountingHoles: "m3",
  connectorPlacement: "opposite_edges",
  groundPlane: true,
  topGroundPlane: false,
  layers: 2,
  powerTraceWidthMm: 1.0,
  signalTraceWidthMm: 0.35,
  cornerRadiusMm: 2.0,
  clearanceMm: 0.25,
  componentSpacingMm: 1.6,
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
 * BEFORE generating the board from the schematic.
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
  const estW = isTht ? 86 : 74;
  const estH = isTht ? 52 : 44;

  const questions = [
    `Board size: Do you want the PCB as compact as cleanly possible (~${estW} x ${estH} mm with zero courtyard overlaps), or a specific enclosure dimension in mm?`,
    "Mounting holes: Should I include 4 corner mounting holes (e.g. M3 3.2 mm, M2.5, or none)?",
    "Connector placement: Do you want J1 (input) and J2 (output) on opposite edges (left & right), both on the same edge, or mounted on the underside (bottom)?",
    "Copper & ground planes: Are you happy with a 2-layer board using both top and bottom 45-degree chamfered tracks, wide power traces, and a filled bottom GND copper pour (or top & bottom GND pours)?",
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

  // 1. 2-Pin Screw Terminal Block (5.08mm pitch)
  if (
    role === "input_conn" ||
    role === "output_conn" ||
    fpLower.includes("terminalblock") ||
    part.lib.startsWith("Connector:")
  ) {
    return {
      footprintName: fp || "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
      bodyW: 7.6,
      bodyH: 10.2,
      pads: [
        { num: "1", type: "thru_hole", shape: "rect", x: 0, y: -2.54, w: 2.5, h: 2.5, drill: 1.3 },
        { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 2.54, w: 2.5, h: 2.5, drill: 1.3 },
      ],
    };
  }

  // 2. Buck Switching Regulator ICs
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
    // Default SOIC-8 (XL1509-5.0E1: Pin1 VIN, Pin2 OUT/SW, Pin4 FB, Pin5 EN, Pin3/6/7/8 GND)
    // Oriented cleanly so VIN/EN are on the left side and SW/FB/GND are neatly accessible
    return {
      footprintName: fp || "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
      bodyW: 6.8,
      bodyH: 5.4,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -2.5, y: -1.905, w: 1.75, h: 0.58 }, // VIN
        { num: "2", type: "smd", shape: "roundrect", x: -2.5, y: -0.635, w: 1.75, h: 0.58 }, // SW
        { num: "4", type: "smd", shape: "roundrect", x: -2.5, y: 0.635, w: 1.75, h: 0.58 },  // FB
        { num: "5", type: "smd", shape: "roundrect", x: -2.5, y: 1.905, w: 1.75, h: 0.58 },  // EN
        { num: "3", type: "smd", shape: "roundrect", x: 2.5, y: 1.905, w: 1.75, h: 0.58 },   // GND
        { num: "3", type: "smd", shape: "roundrect", x: 2.5, y: 0.635, w: 1.75, h: 0.58 },   // GND
        { num: "3", type: "smd", shape: "roundrect", x: 2.5, y: -0.635, w: 1.75, h: 0.58 },  // GND
        { num: "3", type: "smd", shape: "roundrect", x: 2.5, y: -1.905, w: 1.75, h: 0.58 },  // GND
      ],
    };
  }

  // 3. Shielded Power Inductor (CDRH127 12x12 SMD or THT Radial)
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

  // 4. Power Diodes (SMC / SMB Schottky & TVS) — Vertical native orientation: Pin1 K UP (power), Pin2 A DOWN (GND)
  if (
    role === "tvs" ||
    role === "diode_catch" ||
    part.lib.includes("D_Schottky") ||
    part.lib.includes("D_TVS")
  ) {
    if (isTht) {
      return {
        footprintName: fp || "Diode_THT:D_DO-201AD_P12.70mm_Vertical",
        bodyW: 5.4,
        bodyH: 11.4,
        pads: [
          { num: "1", type: "thru_hole", shape: "rect", x: 0, y: -4.5, w: 2.2, h: 2.2, drill: 1.2 }, // K (UP)
          { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 4.5, w: 2.2, h: 2.2, drill: 1.2 }, // A (DOWN)
        ],
      };
    }
    return {
      footprintName: fp || "Diode_SMD:D_SMC",
      bodyW: 6.2,
      bodyH: 8.6,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: 0, y: -3.2, w: 3.2, h: 2.2 }, // K (UP -> power/SW)
        { num: "2", type: "smd", shape: "roundrect", x: 0, y: 3.2, w: 3.2, h: 2.2 },  // A (DOWN -> GND)
      ],
    };
  }

  // 5. Electrolytic Bulk Capacitors (Pin1 '+' UP, Pin2 'GND' DOWN)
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

  // 6. Fuse (1812 SMD or Radial THT)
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

  // 7. LED (0805 SMD or 3mm THT — Pin2 A UP, Pin1 K DOWN)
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
        { num: "2", type: "smd", shape: "roundrect", x: 0, y: -1.0, w: 1.3, h: 1.1 }, // A (UP)
        { num: "1", type: "smd", shape: "roundrect", x: 0, y: 1.0, w: 1.3, h: 1.1 },  // K (DOWN)
      ],
    };
  }

  // 8. Standard Passives (0805 SMD or Axial/Radial THT)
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
  if (rotNorm === 90) {
    return { w: pad.h, h: pad.w };
  }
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
// GEOMETRY HELPERS (segment-to-point, segment-to-segment, box overlap)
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

  if (((o1 > 1e-6 && o2 < -1e-6) || (o1 < -1e-6 && o2 > 1e-6)) &&
      ((o3 > 1e-6 && o4 < -1e-6) || (o3 < -1e-6 && o4 > 1e-6))) {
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
  // Check if either endpoint is inside rect
  if (
    (x1 >= rx1 && x1 <= rx2 && y1 >= ry1 && y1 <= ry2) ||
    (x2 >= rx1 && x2 <= rx2 && y2 >= ry1 && y2 <= ry2)
  ) {
    return 0;
  }
  const dTop = segmentToSegmentDist(x1, y1, x2, y2, rx1, ry1, rx2, ry1);
  const dBot = segmentToSegmentDist(x1, y1, x2, y2, rx1, ry2, rx2, ry2);
  const dLeft = segmentToSegmentDist(x1, y1, x2, y2, rx1, ry1, rx1, ry2);
  const dRight = segmentToSegmentDist(x1, y1, x2, y2, rx2, ry1, rx2, ry2);
  return Math.min(dTop, dBot, dLeft, dRight);
}

// ---------------------------------------------------------------------------
// ZERO-OVERLAP COMPONENT PLACEMENT ENGINE
// ---------------------------------------------------------------------------

function placeFootprintsCleanly(
  realParts: KicadPlacedPart[],
  plan: EngineeringDesignPlan | null,
  pinNetMap: Map<string, string>,
  originX: number,
  originY: number,
  widthMm: number,
  heightMm: number,
  options: PcbBoardOptions
): { footprints: PcbPlacedFootprint[]; allFitWithoutOverlap: boolean } {
  const holeSpec = getMountingHoleSpec(options.mountingHoles);
  const spacing = Math.max(1.2, options.componentSpacingMm ?? 1.6);
  const edgeMargin = 1.6;
  const connSide: "F.Cu" | "B.Cu" =
    options.connectorPlacement === "bottom_side" ? "B.Cu" : "F.Cu";

  const leftWall = originX + (options.connectorPlacement === "same_edge" ? 13.5 : 13.0);
  const rightWall =
    originX + widthMm - (options.connectorPlacement === "same_edge" ? 4.0 : 13.0);
  const topWall = originY + (holeSpec ? Math.max(4.5, holeSpec.inset + 1.0) : 3.5);
  const botWall = originY + heightMm - (holeSpec ? Math.max(4.5, holeSpec.inset + 1.0) : 3.5);

  const spanX = Math.max(26, rightWall - leftWall);
  const spanY = Math.max(18, botWall - topWall);
  const cy = originY + heightMm / 2;

  const fx = (t: number) => rMm(leftWall + spanX * t);
  const fy = (t: number) => rMm(topWall + spanY * t);

  // Carefully structured left-to-right signal-flow zones with dedicated routing channels
  const roleDefaults = (
    role: PlanPartRole,
    extraIdx: number
  ): { x: number; y: number; rot: number; side: "F.Cu" | "B.Cu"; locked?: boolean } => {
    if (role === "input_conn") {
      if (options.connectorPlacement === "same_edge") {
        return { x: rMm(originX + 6.0), y: rMm(originY + heightMm * 0.30), rot: 0, side: connSide, locked: true };
      }
      return { x: rMm(originX + 6.0), y: rMm(cy), rot: 0, side: connSide, locked: true };
    }
    if (role === "output_conn") {
      if (options.connectorPlacement === "same_edge") {
        return { x: rMm(originX + 6.0), y: rMm(originY + heightMm * 0.72), rot: 0, side: connSide, locked: true };
      }
      return { x: rMm(originX + widthMm - 6.0), y: rMm(cy), rot: 0, side: connSide, locked: true };
    }
    // Input protection & bulk filter zone (left column)
    if (role === "fuse") return { x: fx(0.08), y: fy(0.14), rot: 0, side: "F.Cu" };
    if (role === "tvs") return { x: fx(0.08), y: fy(0.76), rot: 0, side: "F.Cu" };
    if (role === "input_cap_bulk") return { x: fx(0.24), y: fy(0.76), rot: 0, side: "F.Cu" };
    if (role === "input_cap_ceramic") return { x: fx(0.26), y: fy(0.18), rot: 0, side: "F.Cu" };

    // Buck switching regulator & catch diode (center-left)
    if (role === "buck_ic") return { x: fx(0.43), y: fy(0.22), rot: 0, side: "F.Cu" };
    if (role === "diode_catch") return { x: fx(0.43), y: fy(0.78), rot: 0, side: "F.Cu" };

    // Feedback divider cleanly placed above/right of U1 with generous spacing
    if (role === "feedback_r_top") return { x: fx(0.58), y: fy(0.12), rot: 0, side: "F.Cu" };
    if (role === "feedback_r_bot") return { x: fx(0.66), y: fy(0.12), rot: 0, side: "F.Cu" };

    // Big shielded inductor centered cleanly to the right of U1/D2 with zero overlap
    if (role === "inductor") return { x: fx(0.64), y: fy(0.60), rot: 0, side: "F.Cu" };

    // Output filtering & LED cleanly on the right side
    if (role === "output_cap_ceramic") return { x: fx(0.84), y: fy(0.16), rot: 0, side: "F.Cu" };
    if (role === "output_cap_bulk") return { x: fx(0.85), y: fy(0.68), rot: 0, side: "F.Cu" };
    if (role === "led_resistor") return { x: fx(0.96), y: fy(0.20), rot: 0, side: "F.Cu" };
    if (role === "status_led") return { x: fx(0.96), y: fy(0.76), rot: 0, side: "F.Cu" };

    return {
      x: fx(0.20 + (extraIdx % 4) * 0.20),
      y: fy(0.48),
      rot: 0,
      side: "F.Cu",
    };
  };

  const footprints: PcbPlacedFootprint[] = [];
  const lockedRefs = new Set<string>();
  const overrides = options.componentOverrides || {};

  let extraIdx = 0;
  for (const part of realParts) {
    const role = inferRoleForPart(part, plan);
    const geom = buildFootprintGeometry(part, role);
    const def = roleDefaults(role, extraIdx);
    if (role === "generic") extraIdx++;

    const ov = overrides[part.ref.toUpperCase()] || overrides[part.ref];
    let x = def.x;
    let y = def.y;
    let rot = def.rot;
    let side: "F.Cu" | "B.Cu" = def.side;

    if (ov) {
      if (ov.xFromLeftMm != null && Number.isFinite(ov.xFromLeftMm)) {
        x = rMm(originX + ov.xFromLeftMm);
      } else if (ov.dxMm != null && Number.isFinite(ov.dxMm)) {
        x = rMm(x + ov.dxMm);
      }
      if (ov.yFromTopMm != null && Number.isFinite(ov.yFromTopMm)) {
        y = rMm(originY + ov.yFromTopMm);
      } else if (ov.dyMm != null && Number.isFinite(ov.dyMm)) {
        y = rMm(y + ov.dyMm);
      }
      if (ov.rotation != null && Number.isFinite(ov.rotation)) {
        rot = ((Math.round(ov.rotation / 90) * 90) % 360 + 360) % 360;
      }
      if (ov.side === "F.Cu" || ov.side === "B.Cu") {
        side = ov.side;
      }
      lockedRefs.add(part.ref.toUpperCase());
    } else if (def.locked) {
      lockedRefs.add(part.ref.toUpperCase());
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

  // Add 4 corner mounting holes (locked)
  if (holeSpec) {
    const holePositions = [
      { ref: "H1", x: rMm(originX + holeSpec.inset), y: rMm(originY + holeSpec.inset) },
      { ref: "H2", x: rMm(originX + widthMm - holeSpec.inset), y: rMm(originY + holeSpec.inset) },
      { ref: "H3", x: rMm(originX + holeSpec.inset), y: rMm(originY + heightMm - holeSpec.inset) },
      { ref: "H4", x: rMm(originX + widthMm - holeSpec.inset), y: rMm(originY + heightMm - holeSpec.inset) },
    ];
    for (const hp of holePositions) {
      lockedRefs.add(hp.ref);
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

  const isThtFp = (fp: PcbPlacedFootprint) =>
    fp.role === "mounting_hole" || fp.pads.some((p) => p.type !== "smd");

  const clampInsideBoard = (fp: PcbPlacedFootprint) => {
    if (fp.role === "mounting_hole") return;
    const box = getWorldCourtyardBox(fp, 0.5);
    const halfW = box.w / 2;
    const halfH = box.h / 2;
    const minX = originX + edgeMargin + halfW;
    const maxX = originX + widthMm - edgeMargin - halfW;
    const minY = originY + edgeMargin + halfH + 1.2; // room for upright ref silkscreen
    const maxY = originY + heightMm - edgeMargin - halfH - 0.8;
    fp.x = rMm(Math.max(minX, Math.min(maxX, fp.x)));
    fp.y = rMm(Math.max(minY, Math.min(maxY, fp.y)));
  };

  for (const fp of footprints) {
    if (!lockedRefs.has(fp.ref.toUpperCase())) clampInsideBoard(fp);
  }

  // Iterative pairwise courtyard repulsion so NO two footprints EVER overlap!
  for (let iter = 0; iter < 60; iter++) {
    let anyMoved = false;
    for (let i = 0; i < footprints.length; i++) {
      for (let j = i + 1; j < footprints.length; j++) {
        const a = footprints[i];
        const b = footprints[j];
        // Opposite-side pure SMD parts don't physically collide
        if (a.side !== b.side && !isThtFp(a) && !isThtFp(b)) continue;

        const ba = getWorldCourtyardBox(a, 0.45);
        const bb = getWorldCourtyardBox(b, 0.45);
        const reqGap =
          a.role === "mounting_hole" || b.role === "mounting_hole"
            ? 1.8
            : spacing;

        const overlapX = Math.min(ba.x2, bb.x2) - Math.max(ba.x1, bb.x1) + reqGap;
        const overlapY = Math.min(ba.y2, bb.y2) - Math.max(ba.y1, bb.y1) + reqGap;
        if (overlapX > 0 && overlapY > 0) {
          const aLocked = lockedRefs.has(a.ref.toUpperCase());
          const bLocked = lockedRefs.has(b.ref.toUpperCase());
          if (aLocked && bLocked) continue;

          const pushHorizontal = overlapX <= overlapY;
          const amount = (pushHorizontal ? overlapX : overlapY) + 0.15;
          const dir = pushHorizontal
            ? a.x <= b.x
              ? -1
              : 1
            : a.y <= b.y
            ? -1
            : 1;

          if (!aLocked && !bLocked) {
            if (pushHorizontal) {
              a.x = rMm(a.x + dir * (amount * 0.5));
              b.x = rMm(b.x - dir * (amount * 0.5));
            } else {
              a.y = rMm(a.y + dir * (amount * 0.5));
              b.y = rMm(b.y - dir * (amount * 0.5));
            }
          } else if (!aLocked) {
            if (pushHorizontal) a.x = rMm(a.x + dir * amount);
            else a.y = rMm(a.y + dir * amount);
          } else if (!bLocked) {
            if (pushHorizontal) b.x = rMm(b.x - dir * amount);
            else b.y = rMm(b.y - dir * amount);
          }

          if (!aLocked) clampInsideBoard(a);
          if (!bLocked) clampInsideBoard(b);
          anyMoved = true;
        }
      }
    }
    if (!anyMoved) break;
  }

  // Snap non-locked components cleanly to 0.5mm placement grid and check final overlap
  for (const fp of footprints) {
    if (!lockedRefs.has(fp.ref.toUpperCase())) {
      fp.x = rMm(Math.round(fp.x * 2) / 2);
      fp.y = rMm(Math.round(fp.y * 2) / 2);
      clampInsideBoard(fp);
    }
  }

  let allFitWithoutOverlap = true;
  for (let i = 0; i < footprints.length; i++) {
    for (let j = i + 1; j < footprints.length; j++) {
      const a = footprints[i];
      const b = footprints[j];
      if (a.side !== b.side && !isThtFp(a) && !isThtFp(b)) continue;
      const ba = getWorldCourtyardBox(a, 0.45);
      const bb = getWorldCourtyardBox(b, 0.45);
      const ox = Math.min(ba.x2, bb.x2) - Math.max(ba.x1, bb.x1) + 0.35;
      const oy = Math.min(ba.y2, bb.y2) - Math.max(ba.y1, bb.y1) + 0.35;
      if (ox > 0 && oy > 0) {
        allFitWithoutOverlap = false;
      }
    }
  }

  return { footprints, allFitWithoutOverlap };
}

// ---------------------------------------------------------------------------
// 2-LAYER OCTILINEAR (45° / H / V) OBSTACLE-AVOIDING A* AUTO-ROUTER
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
}

function routeBoardTwoLayerOctilinear(
  originX: number,
  originY: number,
  widthMm: number,
  heightMm: number,
  footprints: PcbPlacedFootprint[],
  options: PcbBoardOptions,
  netOrderBias: number
): { tracks: PcbTrackSegment[]; vias: PcbViaItem[] } {
  const GRID = 0.5; // 0.5 mm routing grid
  const cols = Math.floor(widthMm / GRID) + 1;
  const rows = Math.floor(heightMm / GRID) + 1;
  const clearance = Math.max(0.22, options.clearanceMm ?? 0.25);

  const toGX = (x: number) => Math.max(0, Math.min(cols - 1, Math.round((x - originX) / GRID)));
  const toGY = (y: number) => Math.max(0, Math.min(rows - 1, Math.round((y - originY) / GRID)));
  const toWX = (gx: number) => rMm(originX + gx * GRID);
  const toWY = (gy: number) => rMm(originY + gy * GRID);

  // Collect all world pads & mounting holes
  const allPads: PadWorldInfo[] = [];
  for (const fp of footprints) {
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
      });
    }
  }

  const tracks: PcbTrackSegment[] = [];
  const vias: PcbViaItem[] = [];

  // Group pads by net
  const padsByNet = new Map<string, PadWorldInfo[]>();
  for (const p of allPads) {
    if (!p.netName) continue;
    const list = padsByNet.get(p.netName) || [];
    list.push(p);
    padsByNet.set(p.netName, list);
  }

  // Helper: check if a point (wx, wy) on layerIdx (0=F.Cu, 1=B.Cu) violates any foreign obstacle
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
      const affectsLayer = p.type !== "smd" || p.side === layerName;
      if (!affectsLayer) continue;
      const margin = halfWidth + clr;
      const hw = p.w / 2 + margin;
      const hh = p.h / 2 + margin;
      if (Math.abs(wx - p.x) < hw && Math.abs(wy - p.y) < hh) {
        return false;
      }
    }
    for (const v of vias) {
      if (v.netName === netName) continue;
      if (Math.hypot(wx - v.x, wy - v.y) < v.size / 2 + halfWidth + clr) {
        return false;
      }
    }
    for (const t of tracks) {
      if (t.netName === netName || t.layer !== layerName) continue;
      if (pointToSegmentDist(wx, wy, t.x1, t.y1, t.x2, t.y2) < t.width / 2 + halfWidth + clr) {
        return false;
      }
    }
    return true;
  };

  // Helper: check if a segment (x1,y1)->(x2,y2) on layerIdx is clear of all foreign obstacles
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
      const affectsLayer = p.type !== "smd" || p.side === layerName;
      if (!affectsLayer) continue;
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
      if (segmentToSegmentDist(x1, y1, x2, y2, t.x1, t.y1, t.x2, t.y2) < t.width / 2 + halfW + clearance) {
        return false;
      }
    }
    return true;
  };

  // Build obstacle grid (Uint8Array: 0 = free, 1 = blocked) for a specific net & trace width
  const buildObstacleGrid = (
    netName: string,
    traceW: number
  ): { blocked: [Uint8Array, Uint8Array]; viaBlocked: Uint8Array } => {
    const size = cols * rows;
    const b0 = new Uint8Array(size);
    const b1 = new Uint8Array(size);
    const vb = new Uint8Array(size);

    const halfW = traceW / 2;
    const edgeCells = Math.max(1, Math.ceil((halfW + 0.45) / GRID));

    // Board boundary keepout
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

    const markRect = (
      arr: Uint8Array,
      cx: number,
      cy: number,
      hw: number,
      hh: number
    ) => {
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

    // Foreign pads + mounting holes
    const viaHalf = 0.42;
    for (const p of allPads) {
      // Vias should NEVER land right on top of ANY pad (even same-net SMD pads) to keep solder clean
      markRect(vb, p.x, p.y, p.w / 2 + viaHalf + 0.18, p.h / 2 + viaHalf + 0.18);

      if (p.netName && p.netName === netName) continue;
      const padMargin = halfW + clearance + 0.08;
      if (p.type !== "smd" || p.side === "F.Cu") {
        markRect(b0, p.x, p.y, p.w / 2 + padMargin, p.h / 2 + padMargin);
      }
      if (p.type !== "smd" || p.side === "B.Cu") {
        markRect(b1, p.x, p.y, p.w / 2 + padMargin, p.h / 2 + padMargin);
      }
      markRect(vb, p.x, p.y, p.w / 2 + viaHalf + clearance + 0.12, p.h / 2 + viaHalf + clearance + 0.12);
    }

    // Foreign vias
    for (const v of vias) {
      if (v.netName === netName) continue;
      const r = v.size / 2 + halfW + clearance + 0.08;
      markRect(b0, v.x, v.y, r, r);
      markRect(b1, v.x, v.y, r, r);
      const rv = v.size / 2 + viaHalf + clearance + 0.12;
      markRect(vb, v.x, v.y, rv, rv);
    }

    // Foreign tracks
    for (const t of tracks) {
      if (t.netName === netName) continue;
      const r = t.width / 2 + halfW + clearance + 0.08;
      markSegment(t.layer === "F.Cu" ? b0 : b1, t.x1, t.y1, t.x2, t.y2, r);
      markSegment(vb, t.x1, t.y1, t.x2, t.y2, t.width / 2 + viaHalf + clearance + 0.12);
    }

    return { blocked: [b0, b1], viaBlocked: vb };
  };

  // Find a clean grid escape point right next to a pad (especially fine-pitch SOIC-8 / SOT-23-6)
  const findPadEscape = (
    p: PadWorldInfo,
    blocked: [Uint8Array, Uint8Array],
    traceW: number
  ): { gx: number; gy: number; layer: 0 | 1; stubWidth: number } => {
    const startLayer: 0 | 1 = p.type === "smd" && p.side === "B.Cu" ? 1 : 0;
    const altLayers: Array<0 | 1> =
      p.type === "thru_hole" ? [startLayer, (1 - startLayer) as 0 | 1] : [startLayer];

    const stubW = Math.min(traceW, Math.max(0.28, Math.min(p.w, p.h) * 0.85));
    const baseGX = toGX(p.x);
    const baseGY = toGY(p.y);

    // Direction away from footprint center (ideal fanout direction for IC pins)
    const outDx = Math.sign(p.x - p.fpX);
    const outDy = Math.sign(p.y - p.fpY);

    let found = false;
    let bestGx = baseGX;
    let bestGy = baseGY;
    let bestLayer: 0 | 1 = startLayer;
    let bestScore = Infinity;
    for (const layer of altLayers) {
      for (let rad = 0; rad <= 5; rad++) {
        for (let dy = -rad; dy <= rad; dy++) {
          for (let dx = -rad; dx <= rad; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
            const gx = baseGX + dx;
            const gy = baseGY + dy;
            if (gx <= 0 || gx >= cols - 1 || gy <= 0 || gy >= rows - 1) continue;
            if (blocked[layer][gy * cols + gx]) continue;
            const wx = toWX(gx);
            const wy = toWY(gy);
            if (!isSegmentClear(p.x, p.y, wx, wy, layer, stubW, p.netName)) continue;

            // Prefer closest clear cell in the outward fanout direction
            const dist = Math.hypot(wx - p.x, wy - p.y);
            const alignBonus =
              (outDx !== 0 && Math.sign(wx - p.x) === outDx ? -0.35 : 0) +
              (outDy !== 0 && Math.sign(wy - p.y) === outDy ? -0.25 : 0);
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

    return { gx: bestGx, gy: bestGy, layer: bestLayer, stubWidth: stubW };
  };

  // 8-direction vectors (cardinal + 45° diagonals)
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

  // Octilinear 2-layer A* between a source cell and a target cell (or set of already-routed net cells)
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
    const maxExpansions = 48000;

    while (heap.size > 0 && expansions < maxExpansions) {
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

      // Determine previous movement direction for bend / 90° penalty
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

      // Layer preference slight bias (encourages clean 2-layer distribution without forcing vias)
      const layerCostMult =
        preferredLayer === "F.Cu"
          ? layer === 0
            ? 1.0
            : 1.18
          : preferredLayer === "B.Cu"
          ? layer === 1
            ? 1.0
            : 1.18
          : 1.0;

      // 8 planar octilinear neighbors
      for (const d of DIRS) {
        const nx = gx + d.dx;
        const ny = gy + d.dy;
        if (nx <= 0 || nx >= cols - 1 || ny <= 0 || ny >= rows - 1) continue;
        const cellIdx = ny * cols + nx;
        const nKey = layer * planeSize + cellIdx;
        if (closed[nKey]) continue;

        if (!goalMask[nKey] && blocked[layer][cellIdx]) continue;
        // Diagonal corner-clip protection
        if (d.dx !== 0 && d.dy !== 0) {
          if (blocked[layer][gy * cols + nx] && blocked[layer][ny * cols + gx]) {
            continue;
          }
        }

        let bendPenalty = 0;
        if (prevDx !== 0 || prevDy !== 0) {
          if (prevDx !== d.dx || prevDy !== d.dy) {
            // Check dot product: 0 => 90° turn (penalize heavily so router chooses 45° chamfer!)
            const dot = prevDx * d.dx + prevDy * d.dy;
            bendPenalty = dot <= 0 ? 1.4 : 0.25;
          }
        }

        const ng = curG + d.cost * layerCostMult + bendPenalty;
        if (ng < gScore[nKey]) {
          gScore[nKey] = ng;
          parent[nKey] = cur.key;
          heap.push({ key: nKey, f: ng + octileHeuristic(nx, ny) * 1.05 });
        }
      }

      // Layer switch via move (F.Cu <-> B.Cu)
      const otherLayer = (1 - layer) as 0 | 1;
      const viaCell = gy * cols + gx;
      const viaKey = otherLayer * planeSize + viaCell;
      if (!closed[viaKey] && (!viaBlocked[viaCell] || goalMask[viaKey])) {
        if (!blocked[otherLayer][viaCell] || goalMask[viaKey]) {
          const viaPenalty = 5.5;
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

  // Simplify collinear segments and chamfer any 90° corners into clean 45° bevels!
  const emitClean45Polyline = (
    pts: Array<{ x: number; y: number }>,
    layerIdx: 0 | 1,
    width: number,
    netName: string
  ) => {
    if (pts.length < 2) return;
    // 1. Remove zero-length duplicates
    const dedup: Array<{ x: number; y: number }> = [pts[0]];
    for (let i = 1; i < pts.length; i++) {
      const prev = dedup[dedup.length - 1];
      if (Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y) > 0.05) {
        dedup.push(pts[i]);
      }
    }
    if (dedup.length < 2) return;

    // 2. Collapse collinear vertices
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

    // 3. Chamfer any 90° or sharper corners into clean 45° miters (verified obstacle-free!)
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
      if (len1 > 0.45 && len2 > 0.45) {
        const cosAngle = (v1x * v2x + v1y * v2y) / (len1 * len2);
        // If turn is ~90° (cosAngle <= 0.15) or sharper, bevel with a 45° chamfer!
        if (cosAngle <= 0.15) {
          const cut = Math.min(1.25, len1 * 0.42, len2 * 0.42);
          if (cut >= 0.25) {
            const p1 = {
              x: rMm(b.x - (v1x / len1) * cut),
              y: rMm(b.y - (v1y / len1) * cut),
            };
            const p2 = {
              x: rMm(b.x + (v2x / len2) * cut),
              y: rMm(b.y + (v2y / len2) * cut),
            };
            if (isSegmentClear(p1.x, p1.y, p2.x, p2.y, layerIdx, width, netName)) {
              chamfered.push(p1, p2);
              continue;
            }
          }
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

  // Determine smart routing order: fine-pitch signals -> short switching node -> power rails -> GND
  const allNetNames = Array.from(padsByNet.keys());
  const netPriority = (name: string): number => {
    const u = name.toUpperCase();
    if (u === "GND") return 90;
    if (u === "FB" || u === "EN" || u === "BOOT") return 10;
    if (u === "LED_A") return 20;
    if (u === "SW") return 30 + (netOrderBias % 2) * 15;
    if (u.includes("VIN_RAW")) return 40;
    if (u.includes("VIN")) return 50;
    if (u.includes("VOUT") || u.includes("5V") || u.includes("3V3")) return 60 - (netOrderBias % 2) * 12;
    return 55;
  };
  allNetNames.sort((a, b) => netPriority(a) - netPriority(b));

  for (const netName of allNetNames) {
    const pads = padsByNet.get(netName) || [];
    if (pads.length < 2) continue;

    const u = netName.toUpperCase();
    const isGnd = u === "GND";
    const isPowerNet = isGnd || /vin|vout|sw|5v|3v3|12v|24v|vcc|pwr/i.test(netName);
    const customW =
      options.netTraceWidthsMm?.[netName] ?? options.netTraceWidthsMm?.[u];
    const baseWidth = customW
      ? Math.max(0.25, Math.min(2.5, customW))
      : isGnd
      ? Math.min(options.powerTraceWidthMm, 0.7)
      : isPowerNet
      ? options.powerTraceWidthMm
      : options.signalTraceWidthMm;

    // Layer preference: GND & FB prefer B.Cu (genuine 2-layer routing!); power prefers F.Cu with free B.Cu crossing!
    const userLayerPref =
      options.netLayerPreferences?.[netName] ?? options.netLayerPreferences?.[u];
    const preferredLayer: "F.Cu" | "B.Cu" | "auto" =
      userLayerPref ||
      (isGnd ? "B.Cu" : u === "FB" || u === "LED_A" ? "B.Cu" : "F.Cu");

    const { blocked, viaBlocked } = buildObstacleGrid(netName, baseWidth);

    // Compute clean escape points for all pads on this net
    const escapes = pads.map((p) => ({
      pad: p,
      esc: findPadEscape(p, blocked, baseWidth),
    }));

    // For GND SMD pads: place a dedicated nearby GND stitching via down to B.Cu if clear!
    const viaKeySet = new Set<string>();
    const addUniqueVia = (vx: number, vy: number, size: number, drill: number) => {
      const k = `${Math.round(vx * 2)}:${Math.round(vy * 2)}`;
      if (viaKeySet.has(k)) return;
      viaKeySet.add(k);
      vias.push({ x: rMm(vx), y: rMm(vy), size, drill, netName });
    };

    // Emit short pad-to-escape stubs so every pad connects cleanly on center
    for (const item of escapes) {
      const wx = toWX(item.esc.gx);
      const wy = toWY(item.esc.gy);
      if (Math.hypot(wx - item.pad.x, wy - item.pad.y) > 0.04) {
        tracks.push({
          x1: item.pad.x,
          y1: item.pad.y,
          x2: wx,
          y2: wy,
          width: rMm(item.esc.stubWidth),
          layer: item.esc.layer === 0 ? "F.Cu" : "B.Cu",
          netName,
        });
      }
    }

    // Build Minimum Spanning Tree over pad escape points and route each edge into the growing routed net tree!
    const connectedCells: Array<{ gx: number; gy: number; layer: 0 | 1 }> = [
      { gx: escapes[0].esc.gx, gy: escapes[0].esc.gy, layer: escapes[0].esc.layer },
    ];
    const visited = new Set<number>([0]);

    while (visited.size < escapes.length) {
      // Pick closest unvisited pad to any already-visited pad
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

      // If power trace width was too wide for a tight gap, automatically neck-down slightly and retry!
      let usedWidth = baseWidth;
      if (!route && baseWidth > 0.45) {
        usedWidth = Math.max(0.4, rMm(baseWidth * 0.6));
        const retryGrid = buildObstacleGrid(netName, usedWidth);
        route = runOctilinearAStar(
          { gx: startEsc.gx, gy: startEsc.gy, layer: startEsc.layer },
          connectedCells,
          retryGrid.blocked,
          retryGrid.viaBlocked,
          "auto"
        );
      }

      if (route && route.length >= 1) {
        // Split route into planar segments per layer and emit vias at every layer transition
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
            const viaSize = isPowerNet ? 0.85 : 0.75;
            const viaDrill = isPowerNet ? 0.4 : 0.35;
            addUniqueVia(wx, wy, viaSize, viaDrill);
            runLayer = cur.layer;
            runPts = [{ x: wx, y: wy }];
          } else {
            runPts.push({ x: wx, y: wy });
          }
        }
        emitClean45Polyline(runPts, runLayer, usedWidth, netName);

        // Add sampled route cells into connectedCells so future pads of the same net can T-tap cleanly!
        for (let i = 0; i < route.length; i += 2) {
          connectedCells.push(route[i]);
        }
        connectedCells.push(route[route.length - 1]);
      } else {
        // Last-resort check: at least add this escape point so routing continues cleanly
        connectedCells.push({
          gx: startEsc.gx,
          gy: startEsc.gy,
          layer: startEsc.layer,
        });
      }
    }

    // For GND with solid bottom pour: ensure every SMD GND pad has a bottom-layer stitching via nearby if not already via'd
    if (isGnd && options.groundPlane) {
      for (const item of escapes) {
        if (item.pad.type !== "smd" || item.pad.side !== "F.Cu") continue;
        const alreadyHasVia = vias.some(
          (v) =>
            v.netName === "GND" &&
            Math.hypot(v.x - item.pad.x, v.y - item.pad.y) < 3.5
        );
        if (alreadyHasVia) continue;
        // Find nearest clear via cell on both layers
        const bx = toGX(item.pad.x);
        const by = toGY(item.pad.y);
        let placed = false;
        for (let rad = 2; rad <= 5 && !placed; rad++) {
          for (let dy = -rad; dy <= rad && !placed; dy++) {
            for (let dx = -rad; dx <= rad && !placed; dx++) {
              if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
              const gx = bx + dx;
              const gy = by + dy;
              if (gx <= 1 || gx >= cols - 2 || gy <= 1 || gy >= rows - 2) continue;
              const wx = toWX(gx);
              const wy = toWY(gy);
              if (
                isPointClear(wx, wy, 0, 0.45, "GND", 0.05) &&
                isPointClear(wx, wy, 1, 0.45, "GND", 0.05) &&
                isSegmentClear(item.pad.x, item.pad.y, wx, wy, 0, 0.45, "GND")
              ) {
                tracks.push({
                  x1: item.pad.x,
                  y1: item.pad.y,
                  x2: wx,
                  y2: wy,
                  width: 0.45,
                  layer: "F.Cu",
                  netName: "GND",
                });
                addUniqueVia(wx, wy, 0.8, 0.4);
                placed = true;
              }
            }
          }
        }
      }
    }
  }

  return { tracks, vias };
}

// ---------------------------------------------------------------------------
// FILLED COPPER POUR POLYGON GENERATOR (B.Cu GND + OPTIONAL F.Cu GND)
// ---------------------------------------------------------------------------

/**
 * Computes real obstacle-cleared filled copper strips/polygons for KiCad `(filled_polygon ...)`
 * so the copper pour is IMMEDIATELY FILLED when KiCad opens the board (zero missing fill,
 * zero shorts to non-GND pads/tracks/vias, and clean clearance around mounting holes).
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
  zoneClearance = 0.35
): PcbCopperZone {
  const inset = 0.6;
  const x0 = rMm(originX + inset);
  const y0 = rMm(originY + inset);
  const x1 = rMm(originX + widthMm - inset);
  const y1 = rMm(originY + heightMm - inset);

  const outline = [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ];

  // Collect all keepout obstacles on this layer for non-zone nets (+ mounting holes)
  const rectObstacles: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const circleObstacles: Array<{ x: number; y: number; r: number }> = [];
  const segObstacles: Array<{ x1: number; y1: number; x2: number; y2: number; r: number }> = [];

  for (const fp of footprints) {
    if (fp.role === "mounting_hole") {
      circleObstacles.push({ x: fp.x, y: fp.y, r: fp.bodyW / 2 + zoneClearance + 0.45 });
      continue;
    }
    for (const pad of fp.pads) {
      if (pad.netName && pad.netName === netName) continue;
      const affects = pad.type !== "smd" || fp.side === layer;
      if (!affects) continue;
      const wp = getWorldPadPos(fp, pad);
      const wd = getWorldPadDims(fp, pad);
      rectObstacles.push({
        x1: wp.x - wd.w / 2 - zoneClearance - 0.28,
        y1: wp.y - wd.h / 2 - zoneClearance - 0.28,
        x2: wp.x + wd.w / 2 + zoneClearance + 0.28,
        y2: wp.y + wd.h / 2 + zoneClearance + 0.28,
      });
    }
  }

  for (const v of vias) {
    if (v.netName === netName) continue;
    circleObstacles.push({ x: v.x, y: v.y, r: v.size / 2 + zoneClearance + 0.28 });
  }

  for (const t of tracks) {
    if (t.netName === netName || t.layer !== layer) continue;
    segObstacles.push({
      x1: t.x1,
      y1: t.y1,
      x2: t.x2,
      y2: t.y2,
      r: t.width / 2 + zoneClearance + 0.28,
    });
  }

  // Scan horizontal strips (step = 0.8mm) and merge contiguous clear spans into crisp filled rectangles!
  const stepY = 0.8;
  const stepX = 0.5;
  const spansByRow: Array<{ yA: number; yB: number; spans: Array<{ xA: number; xB: number }> }> = [];

  const isCellBlocked = (wx: number, wy: number): boolean => {
    for (const r of rectObstacles) {
      if (wx >= r.x1 && wx <= r.x2 && wy >= r.y1 && wy <= r.y2) return true;
    }
    for (const c of circleObstacles) {
      if (Math.hypot(wx - c.x, wy - c.y) <= c.r) return true;
    }
    for (const s of segObstacles) {
      if (pointToSegmentDist(wx, wy, s.x1, s.y1, s.x2, s.y2) <= s.r) return true;
    }
    return false;
  };

  for (let y = y0; y < y1 - 0.2; y = rMm(y + stepY)) {
    const yB = rMm(Math.min(y1, y + stepY));
    const yMid = (y + yB) / 2;
    const spans: Array<{ xA: number; xB: number }> = [];
    let inSpan = false;
    let spanStart = x0;

    for (let x = x0; x <= x1 + 0.01; x = rMm(x + stepX)) {
      const blocked = x >= x1 || isCellBlocked(x, yMid) || isCellBlocked(x, y + 0.1) || isCellBlocked(x, yB - 0.1);
      if (!blocked && !inSpan) {
        inSpan = true;
        spanStart = x;
      } else if (blocked && inSpan) {
        inSpan = false;
        const spanEnd = rMm(Math.max(spanStart, x - stepX));
        if (spanEnd - spanStart >= 1.0) {
          spans.push({ xA: spanStart, xB: spanEnd });
        }
      }
    }
    spansByRow.push({ yA: y, yB, spans });
  }

  // Vertically merge adjacent identical [xA, xB] spans to keep the .kicad_pcb file compact & ultra-clean!
  interface RectIsland {
    xA: number;
    xB: number;
    yA: number;
    yB: number;
  }
  const activeIslands: RectIsland[] = [];
  const completed: RectIsland[] = [];

  for (const row of spansByRow) {
    const nextActive: RectIsland[] = [];
    const usedSpan = new Uint8Array(row.spans.length);

    for (const isl of activeIslands) {
      let extended = false;
      for (let i = 0; i < row.spans.length; i++) {
        if (usedSpan[i]) continue;
        const sp = row.spans[i];
        if (Math.abs(sp.xA - isl.xA) < 0.05 && Math.abs(sp.xB - isl.xB) < 0.05) {
          isl.yB = row.yB;
          usedSpan[i] = 1;
          nextActive.push(isl);
          extended = true;
          break;
        }
      }
      if (!extended) completed.push(isl);
    }
    for (let i = 0; i < row.spans.length; i++) {
      if (!usedSpan[i]) {
        nextActive.push({
          xA: row.spans[i].xA,
          xB: row.spans[i].xB,
          yA: row.yA,
          yB: row.yB,
        });
      }
    }
    activeIslands.length = 0;
    activeIslands.push(...nextActive);
  }
  completed.push(...activeIslands);

  // Convert merged rectangles into KiCad polygon point arrays (tiny overlap 0.02mm horizontally avoided, exact edge touch)
  const filledPolygons: Array<Array<{ x: number; y: number }>> = completed
    .filter((r) => r.xB - r.xA >= 1.0 && r.yB - r.yA >= 0.7)
    .map((r) => [
      { x: rMm(r.xA), y: rMm(r.yA) },
      { x: rMm(r.xB), y: rMm(r.yA) },
      { x: rMm(r.xB), y: rMm(r.yB) },
      { x: rMm(r.xA), y: rMm(r.yB) },
    ]);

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

  // 1. Courtyard overlap check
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

  // Collect world pads for clearance & connectivity checks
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

      // 2. Pad-to-edge clearance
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

  // 3. Track-to-foreign-pad clearance & track-to-edge clearance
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
          message: `Track (${t.netName}) on ${t.layer} is too close to ${p.ref}:${p.pin} (${p.netName || "NPTH"}) [gap=${rMm(d - hw)}mm].`,
          layer: t.layer,
          netName: t.netName,
          refs: [p.ref],
          x: p.x,
          y: p.y,
        });
      }
    }
  }

  // 4. Track-to-foreign-track clearance (same layer)
  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const a = tracks[i];
      const b = tracks[j];
      if (a.layer !== b.layer || a.netName === b.netName) continue;
      const d = segmentToSegmentDist(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2);
      const req = a.width / 2 + b.width / 2 + minClearance;
      if (d < req) {
        violations.push({
          code: "track_track_clearance",
          severity: "error",
          message: `Tracks (${a.netName}) and (${b.netName}) collide/violate clearance on ${a.layer} [gap=${rMm(d - a.width / 2 - b.width / 2)}mm].`,
          layer: a.layer,
          netName: a.netName,
          x: rMm((a.x1 + b.x1) / 2),
          y: rMm((a.y1 + b.y1) / 2),
        });
      }
    }
  }

  // 5. Via-to-foreign-pad / via-to-foreign-track / via-to-foreign-via clearance
  for (let i = 0; i < vias.length; i++) {
    const v = vias[i];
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
          message: `Via (${v.netName}) is too close to pad ${p.ref}:${p.pin}.`,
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
    for (let j = i + 1; j < vias.length; j++) {
      const v2 = vias[j];
      if (v2.netName === v.netName) continue;
      if (Math.hypot(v.x - v2.x, v.y - v2.y) < v.size / 2 + v2.size / 2 + minClearance) {
        violations.push({
          code: "via_clearance",
          severity: "error",
          message: `Vias (${v.netName}) and (${v2.netName}) violate clearance.`,
          netName: v.netName,
          x: v.x,
          y: v.y,
        });
      }
    }
  }

  // 6. Electrical Connectivity Check (Unrouted airwires count!)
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

    // Build Union-Find across pads + track endpoints + vias on this net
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
    const viaStartIdx = nodes.length;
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

    // Connect each track's two endpoints
    for (let i = 0; i < netTracks.length; i++) {
      union(trackStartIdx + i * 2, trackStartIdx + i * 2 + 1);
    }

    // Connect spatially touching nodes on compatible layers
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

    // Also connect any node touching the interior of a same-net track segment (T-junctions!)
    for (let ti = 0; ti < netTracks.length; ti++) {
      const t = netTracks[ti];
      const repIdx = trackStartIdx + ti * 2;
      for (let ni = 0; ni < nodes.length; ni++) {
        if (!layerCompat(nodes[ni].layer, t.layer)) continue;
        const tol = ni < netPads.length ? Math.max(0.85, t.width / 2 + 0.3) : Math.max(0.35, t.width / 2 + 0.1);
        if (pointToSegmentDist(nodes[ni].x, nodes[ni].y, t.x1, t.y1, t.x2, t.y2) <= tol) {
          union(ni, repIdx);
        }
      }
    }

    // If GND has a bottom ground plane, all B.Cu-reaching nodes (THT pads & GND vias) connect through the B.Cu copper plane
    if (netName.toUpperCase() === "GND" && options.groundPlane) {
      let firstPlaneNode = -1;
      for (let ni = 0; ni < nodes.length; ni++) {
        if (nodes[ni].layer === "B.Cu" || nodes[ni].layer === "BOTH") {
          if (firstPlaneNode < 0) firstPlaneNode = ni;
          else union(firstPlaneNode, ni);
        }
      }
    }

    // Count distinct connected components among pads of this net
    const padRoots = new Set<number>();
    for (let pi = 0; pi < netPads.length; pi++) {
      padRoots.add(find(pi));
    }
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
// KICAD 8/9 S-EXPRESSION SERIALIZER
// ---------------------------------------------------------------------------

function renderKicadFootprintSexpr(
  fp: PcbPlacedFootprint,
  netIds: Map<string, number>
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

  // Clean upright centered silkscreen Reference right above footprint (or hidden for mounting holes)
  const refY = rMm(-hh - 1.25);
  const hideRef = fp.role === "mounting_hole";
  lines.push(
    `    (property "Reference" "${escapeSexpr(fp.ref)}" (at 0 ${refY} 0) (layer "${silk}")${hideRef ? " (hide yes)" : ""} (uuid "${crypto.randomUUID()}") (effects (font (size 0.85 0.85) (thickness 0.14))${mirrorStr}))`
  );
  lines.push(
    `    (property "Value" "${escapeSexpr(fp.value)}" (at 0 ${rMm(hh + 1.25)} 0) (layer "${fab}") (hide yes) (uuid "${crypto.randomUUID()}") (effects (font (size 0.8 0.8) (thickness 0.12))${mirrorStr}))`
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
    // Keep silkscreen outline cleanly outside every pad envelope to prevent silk_over_copper warnings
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

  lines.push(`  )`);
  return lines.join("\n");
}

function renderEdgeCutsOutline(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  cornerR: number
): string[] {
  const cr = Math.max(0, Math.min(cornerR, (x1 - x0) / 6, (y1 - y0) / 6));
  const stroke = `(stroke (width 0.1) (type solid)) (layer "Edge.Cuts")`;
  if (cr < 0.3) {
    return [
      `  (gr_rect (start ${x0} ${y0}) (end ${x1} ${y1}) ${stroke} (fill none) (uuid "${crypto.randomUUID()}"))`,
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
  netIds: Map<string, number>
): string {
  const nid = netIds.get(zone.netName) ?? 1;
  const outlinePts = zone.outline.map((p) => `        (xy ${p.x} ${p.y})`).join("\n");
  const lines: string[] = [
    `  (zone`,
    `    (net ${nid})`,
    `    (net_name "${escapeSexpr(zone.netName)}")`,
    `    (layer "${zone.layer}")`,
    `    (uuid "${crypto.randomUUID()}")`,
    `    (hatch edge 0.5)`,
    `    (connect_pads (clearance ${zone.clearance}))`,
    `    (min_thickness ${zone.minThickness})`,
    `    (filled_areas_thickness no)`,
    `    (fill yes (thermal_gap 0.35) (thermal_bridge_width 0.45))`,
    `    (polygon`,
    `      (pts`,
    outlinePts,
    `      )`,
    `    )`,
  ];

  // Emit pre-computed obstacle-cleared filled copper polygons so copper pours are visibly filled immediately!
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
  for (const n of state.nets) netIds.set(n.name, n.id);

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
    `    (company "Maverick")`,
    `    (comment 1 "Board: ${state.widthMm} x ${state.heightMm} mm | ${state.options.layers}-Layer | 45-deg Routed")`,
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
    `  )`,
  ];

  for (const n of state.nets) {
    lines.push(`  (net ${n.id} "${escapeSexpr(n.name)}")`);
  }

  for (const fp of state.footprints) {
    lines.push(renderKicadFootprintSexpr(fp, netIds));
  }

  lines.push(...renderEdgeCutsOutline(x0, y0, x1, y1, state.options.cornerRadiusMm));

  // Clean board title & dimensions (non-overlapping!)
  const silkTitle =
    state.options.silkscreenTitle?.trim() ||
    `${state.title.slice(0, 30)} REV ${state.rev}`;
  lines.push(
    `  (gr_text "${escapeSexpr(silkTitle)}" (at ${rMm((x0 + x1) / 2)} ${rMm(y1 - 1.8)} 0) (layer "F.SilkS") (uuid "${crypto.randomUUID()}") (effects (font (size 0.9 0.9) (thickness 0.14))))`,
    `  (gr_text "${state.widthMm}mm x ${state.heightMm}mm" (at ${rMm((x0 + x1) / 2)} ${rMm(y1 + 3.2)} 0) (layer "Dwgs.User") (uuid "${crypto.randomUUID()}") (effects (font (size 1.2 1.2) (thickness 0.15))))`
  );

  // Connector polarity silkscreen placed cleanly BELOW/BESIDE J1 & J2 (never overlapping Reference text!)
  const j1 = state.footprints.find((f) => f.role === "input_conn");
  const j2 = state.footprints.find((f) => f.role === "output_conn");
  if (j1) {
    const silkLayer = j1.side === "B.Cu" ? "B.SilkS" : "F.SilkS";
    const mirror = j1.side === "B.Cu" ? " (justify mirror)" : "";
    lines.push(
      `  (gr_text "+VIN" (at ${rMm(j1.x + 5.6)} ${rMm(j1.y - 2.54)} 0) (layer "${silkLayer}") (uuid "${crypto.randomUUID()}") (effects (font (size 0.8 0.8) (thickness 0.13))${mirror}))`,
      `  (gr_text "GND" (at ${rMm(j1.x + 5.6)} ${rMm(j1.y + 2.54)} 0) (layer "${silkLayer}") (uuid "${crypto.randomUUID()}") (effects (font (size 0.8 0.8) (thickness 0.13))${mirror}))`
    );
  }
  if (j2) {
    const silkLayer = j2.side === "B.Cu" ? "B.SilkS" : "F.SilkS";
    const mirror = j2.side === "B.Cu" ? " (justify mirror)" : "";
    const labelOffsetX = state.options.connectorPlacement === "same_edge" ? 5.6 : -5.8;
    lines.push(
      `  (gr_text "+5V" (at ${rMm(j2.x + labelOffsetX)} ${rMm(j2.y - 2.54)} 0) (layer "${silkLayer}") (uuid "${crypto.randomUUID()}") (effects (font (size 0.8 0.8) (thickness 0.13))${mirror}))`,
      `  (gr_text "GND" (at ${rMm(j2.x + labelOffsetX)} ${rMm(j2.y + 2.54)} 0) (layer "${silkLayer}") (uuid "${crypto.randomUUID()}") (effects (font (size 0.8 0.8) (thickness 0.13))${mirror}))`
    );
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
    lines.push(renderKicadZoneSexpr(zone, netIds));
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

  // Render filled copper pours subtly under tracks
  const zoneSvg = (state.zones || [])
    .flatMap((z) =>
      z.filledPolygons.map((poly) => {
        const pts = poly.map((pt) => `${px(pt.x)},${py(pt.y)}`).join(" ");
        const fill = z.layer === "B.Cu" ? "#1D4ED8" : "#991B1B";
        return `<polygon points="${pts}" fill="${fill}" opacity="0.24"/>`;
      })
    )
    .join("");

  // Render B.Cu tracks first, then F.Cu tracks on top
  const renderTracks = (layer: "B.Cu" | "F.Cu") =>
    state.tracks
      .filter((t) => t.layer === layer)
      .map((t) => {
        const color = layer === "F.Cu" ? "#E14D43" : "#3B82F6";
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
  const drcBadge = state.drc.passed
    ? "DRC PASS (0 ERR)"
    : `DRC: ${state.drc.errorCount} ERR / ${state.drc.unroutedCount} UNROUTED`;
  const drcColor = state.drc.passed ? "#4AD295" : "#F59E0B";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewW} ${viewH}" width="100%" height="100%">
    <rect width="${viewW}" height="${viewH}" fill="#060C15"/>
    <text x="18" y="20" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">${escapeXml(state.title)} · PCB (${state.widthMm} × ${state.heightMm} mm)</text>
    <text x="${viewW - 18}" y="20" text-anchor="end" fill="${drcColor}" font-family="monospace" font-size="9">${state.options.layers}L · ${drcBadge}</text>
    <rect x="${rMm(ox)}" y="${rMm(oy)}" width="${rMm(drawW)}" height="${rMm(drawH)}" rx="${cr}" fill="#0A2B1C" stroke="#FACC15" stroke-width="1.8"/>
    ${zoneSvg}
    ${renderTracks("B.Cu")}
    ${renderTracks("F.Cu")}
    ${fpSvg}
    ${viaSvg}
  </svg>`;
}

// ---------------------------------------------------------------------------
// MAIN ENTRYPOINTS: BUILD & LIVE-MODIFY WITH ITERATIVE DRC AUTO-REPAIR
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

  const options: PcbBoardOptions = {
    sizeMode: rawOptions?.sizeMode || prevOpts.sizeMode,
    widthMm:
      rawOptions?.widthMm != null && Number.isFinite(rawOptions.widthMm)
        ? Math.max(30, Math.min(240, Number(rawOptions.widthMm)))
        : prevOpts.widthMm,
    heightMm:
      rawOptions?.heightMm != null && Number.isFinite(rawOptions.heightMm)
        ? Math.max(24, Math.min(180, Number(rawOptions.heightMm)))
        : prevOpts.heightMm,
    mountingHoles: rawOptions?.mountingHoles || prevOpts.mountingHoles,
    connectorPlacement: rawOptions?.connectorPlacement || prevOpts.connectorPlacement,
    groundPlane:
      typeof rawOptions?.groundPlane === "boolean"
        ? rawOptions.groundPlane
        : prevOpts.groundPlane,
    topGroundPlane:
      typeof rawOptions?.topGroundPlane === "boolean"
        ? rawOptions.topGroundPlane
        : prevOpts.topGroundPlane ?? false,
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
        : prevOpts.cornerRadiusMm,
    clearanceMm:
      rawOptions?.clearanceMm != null && Number.isFinite(rawOptions.clearanceMm)
        ? Math.max(0.2, Math.min(0.6, Number(rawOptions.clearanceMm)))
        : prevOpts.clearanceMm ?? 0.25,
    componentSpacingMm:
      rawOptions?.componentSpacingMm != null && Number.isFinite(rawOptions.componentSpacingMm)
        ? Math.max(1.0, Math.min(5.0, Number(rawOptions.componentSpacingMm)))
        : prevOpts.componentSpacingMm ?? 1.6,
    silkscreenTitle: rawOptions?.silkscreenTitle ?? prevOpts.silkscreenTitle,
    netLayerPreferences: rawOptions?.netLayerPreferences ?? prevOpts.netLayerPreferences,
    netTraceWidthsMm: rawOptions?.netTraceWidthsMm ?? prevOpts.netTraceWidthsMm,
    componentOverrides: rawOptions?.componentOverrides ?? prevOpts.componentOverrides,
  };

  const realParts = project.parts.filter((p) => !p.lib.startsWith("power:"));
  const isTht =
    plan?.specs.packagePreference === "THT" ||
    realParts.some((p) => /_THT:/i.test(p.footprint) && !/TerminalBlock/i.test(p.footprint));

  const holeSpec = getMountingHoleSpec(options.mountingHoles);
  const compactScale = options.sizeMode === "standard" ? 1.15 : 1.0;

  let widthMm =
    options.sizeMode === "custom" && options.widthMm
      ? options.widthMm
      : Math.round(
          ((isTht ? 80 : 70) +
            (options.connectorPlacement === "same_edge" ? -4 : 4) +
            (holeSpec ? 4 : 0)) *
            compactScale
        );
  let heightMm =
    options.sizeMode === "custom" && options.heightMm
      ? options.heightMm
      : Math.round(
          ((isTht ? 48 : 40) +
            (options.connectorPlacement === "same_edge" ? 4 : 0) +
            (holeSpec ? 4 : 0)) *
            compactScale
        );

  widthMm = Math.max(40, Math.min(240, widthMm));
  heightMm = Math.max(28, Math.min(180, heightMm));

  const originX = 100;
  const originY = 80;

  const pinNetMap = resolvePinNetMap(project, plan);
  const netNamesSet = new Set<string>(["GND"]);
  for (const netName of pinNetMap.values()) {
    if (netName && netName.trim()) netNamesSet.add(netName.trim());
  }
  const nets: Array<{ id: number; name: string }> = [{ id: 0, name: "" }];
  let nextNetId = 1;
  for (const name of netNamesSet) {
    nets.push({ id: nextNetId++, name });
  }

  // Iterative Placement + 2-Layer 45° Routing + Filled Zones + DRC Auto-Repair Loop
  let bestResult: {
    widthMm: number;
    heightMm: number;
    footprints: PcbPlacedFootprint[];
    tracks: PcbTrackSegment[];
    vias: PcbViaItem[];
    zones: PcbCopperZone[];
    drc: PcbDrcReport;
  } | null = null;

  const maxPasses = 4;
  for (let pass = 1; pass <= maxPasses; pass++) {
    const passOpts: PcbBoardOptions = {
      ...options,
      powerTraceWidthMm:
        pass >= 3 ? Math.max(0.7, rMm(options.powerTraceWidthMm * 0.85)) : options.powerTraceWidthMm,
    };

    const placed = placeFootprintsCleanly(
      realParts,
      plan,
      pinNetMap,
      originX,
      originY,
      widthMm,
      heightMm,
      passOpts
    );

    // If auto-size mode and components couldn't fit with zero courtyard overlaps, gently expand board!
    if (!placed.allFitWithoutOverlap && options.sizeMode !== "custom" && pass < maxPasses) {
      widthMm = Math.min(240, widthMm + 6);
      heightMm = Math.min(180, heightMm + 4);
      continue;
    }

    const routed = routeBoardTwoLayerOctilinear(
      originX,
      originY,
      widthMm,
      heightMm,
      placed.footprints,
      passOpts,
      pass - 1
    );

    const zones: PcbCopperZone[] = [];
    if (passOpts.groundPlane) {
      zones.push(
        buildFilledCopperZone(
          "B.Cu",
          "GND",
          originX,
          originY,
          widthMm,
          heightMm,
          placed.footprints,
          routed.tracks,
          routed.vias,
          Math.max(0.3, (passOpts.clearanceMm ?? 0.25) + 0.08)
        )
      );
    }
    if (passOpts.topGroundPlane) {
      zones.push(
        buildFilledCopperZone(
          "F.Cu",
          "GND",
          originX,
          originY,
          widthMm,
          heightMm,
          placed.footprints,
          routed.tracks,
          routed.vias,
          Math.max(0.3, (passOpts.clearanceMm ?? 0.25) + 0.08)
        )
      );
    }

    const drc = runInternalPcbDrc(
      originX,
      originY,
      widthMm,
      heightMm,
      placed.footprints,
      routed.tracks,
      routed.vias,
      passOpts,
      pass
    );

    const candidate = {
      widthMm,
      heightMm,
      footprints: placed.footprints,
      tracks: routed.tracks,
      vias: routed.vias,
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

    // Auto-fix strategy for next pass: expand auto-sized board slightly so congested corridors open up
    if (options.sizeMode !== "custom") {
      widthMm = Math.min(240, widthMm + 6);
      heightMm = Math.min(180, heightMm + 4);
    }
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
    originX,
    originY,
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

  const topTracks = board.tracks.filter((t) => t.layer === "F.Cu").length;
  const botTracks = board.tracks.filter((t) => t.layer === "B.Cu").length;
  const filledPolys = board.zones.reduce((acc, z) => acc + z.filledPolygons.length, 0);
  const holeText =
    options.mountingHoles === "none"
      ? "no mounting holes"
      : `4x ${options.mountingHoles.toUpperCase()} corner holes`;
  const drcText = board.drc.passed
    ? `DRC PASSED (0 errors, 0 unrouted after ${board.drc.passesRun} pass${board.drc.passesRun === 1 ? "" : "es"})`
    : `DRC flagged ${board.drc.errorCount} issue(s) and ${board.drc.unroutedCount} unrouted`;

  const summary = `Generated ${board.widthMm} x ${board.heightMm} mm ${options.layers}-layer KiCad PCB (${board.footprints.length} footprints, ${topTracks} F.Cu + ${botTracks} B.Cu 45-deg tracks, ${board.vias.length} vias, ${board.zones.length} filled copper pour zone(s) [${filledPolys} fill regions], ${holeText}). ${drcText}.`;

  return {
    board,
    summary,
    svgPreview: buildKicadPcbSvg(board),
  };
}

/**
 * Surgically modifies the active KiCad PCB (move/rotate/flip components, resize board,
 * change net routing layer or trace width, toggle top/bottom copper pours, adjust spacing),
 * automatically re-routes in 2-layer 45°, refills copper polygons, and re-runs DRC.
 */
export function modifyKicadPcb(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null,
  req: PcbModifyRequest
): { board: PcbBoardState; summary: string; svgPreview: string } {
  const existing = getActivePcbBoard();
  const baseOpts: PcbBoardOptions =
    existing && existing.slug === project.slug
      ? { ...existing.options }
      : { ...DEFAULT_PCB_OPTIONS };

  const overrides: Record<string, PcbComponentOverride> = req.resetOverrides
    ? {}
    : { ...(baseOpts.componentOverrides || {}) };

  if (Array.isArray(req.moveComponents)) {
    for (const mv of req.moveComponents) {
      const refKey = mv.ref.toUpperCase().trim();
      if (!refKey) continue;
      const prev = overrides[refKey] || { ref: refKey };
      const next: PcbComponentOverride = { ...prev, ref: refKey };
      if (mv.xFromLeftMm != null && Number.isFinite(mv.xFromLeftMm)) {
        next.xFromLeftMm = mv.xFromLeftMm;
        delete next.dxMm;
      } else if (mv.dxMm != null && Number.isFinite(mv.dxMm)) {
        if (next.xFromLeftMm != null) next.xFromLeftMm = rMm(next.xFromLeftMm + mv.dxMm);
        else next.dxMm = rMm((next.dxMm ?? 0) + mv.dxMm);
      }
      if (mv.yFromTopMm != null && Number.isFinite(mv.yFromTopMm)) {
        next.yFromTopMm = mv.yFromTopMm;
        delete next.dyMm;
      } else if (mv.dyMm != null && Number.isFinite(mv.dyMm)) {
        if (next.yFromTopMm != null) next.yFromTopMm = rMm(next.yFromTopMm + mv.dyMm);
        else next.dyMm = rMm((next.dyMm ?? 0) + mv.dyMm);
      }
      if (mv.rotation != null && Number.isFinite(mv.rotation)) {
        next.rotation = mv.rotation;
      }
      if (mv.side === "F.Cu" || mv.side === "B.Cu") {
        next.side = mv.side;
      }
      overrides[refKey] = next;
    }
  }

  let nextWidth = req.widthMm ?? baseOpts.widthMm;
  let nextHeight = req.heightMm ?? baseOpts.heightMm;
  let nextSizeMode = req.sizeMode ?? baseOpts.sizeMode;

  if (req.deltaWidthMm != null && Number.isFinite(req.deltaWidthMm)) {
    nextWidth = rMm((existing?.widthMm ?? nextWidth ?? 74) + req.deltaWidthMm);
    nextSizeMode = "custom";
  }
  if (req.deltaHeightMm != null && Number.isFinite(req.deltaHeightMm)) {
    nextHeight = rMm((existing?.heightMm ?? nextHeight ?? 44) + req.deltaHeightMm);
    nextSizeMode = "custom";
  }
  if (req.widthMm != null || req.heightMm != null) {
    nextSizeMode = req.sizeMode ?? "custom";
    if (nextWidth == null && existing) nextWidth = existing.widthMm;
    if (nextHeight == null && existing) nextHeight = existing.heightMm;
  }

  const nextLayerPrefs = {
    ...(baseOpts.netLayerPreferences || {}),
    ...(req.netLayerPreferences || {}),
  };
  const nextTraceWidths = {
    ...(baseOpts.netTraceWidthsMm || {}),
    ...(req.netTraceWidthsMm || {}),
  };

  return buildKicadPcbFromSchematic(project, plan, {
    sizeMode: nextSizeMode,
    widthMm: nextWidth,
    heightMm: nextHeight,
    mountingHoles: req.mountingHoles ?? baseOpts.mountingHoles,
    connectorPlacement: req.connectorPlacement ?? baseOpts.connectorPlacement,
    groundPlane: req.groundPlane ?? baseOpts.groundPlane,
    topGroundPlane: req.topGroundPlane ?? baseOpts.topGroundPlane,
    layers: req.layers ?? baseOpts.layers,
    powerTraceWidthMm: req.powerTraceWidthMm ?? baseOpts.powerTraceWidthMm,
    signalTraceWidthMm: req.signalTraceWidthMm ?? baseOpts.signalTraceWidthMm,
    cornerRadiusMm: req.cornerRadiusMm ?? baseOpts.cornerRadiusMm,
    clearanceMm: req.clearanceMm ?? baseOpts.clearanceMm,
    componentSpacingMm: req.componentSpacingMm ?? baseOpts.componentSpacingMm,
    silkscreenTitle: req.silkscreenTitle ?? baseOpts.silkscreenTitle,
    netLayerPreferences: nextLayerPrefs,
    netTraceWidthsMm: nextTraceWidths,
    componentOverrides: overrides,
  });
}
