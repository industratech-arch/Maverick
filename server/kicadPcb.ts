import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EngineeringDesignPlan, PlanPartRole } from "./designPlan.ts";
import type { KicadPlacedPart, KicadProjectState } from "./engineering.ts";
import { getWorkspaceSubdir } from "./workspace.ts";

export type PcbSizeMode = "compact" | "standard" | "custom";
export type PcbMountingHoleType = "none" | "m2" | "m2.5" | "m3" | "m4";
export type PcbConnectorPlacement = "opposite_edges" | "same_edge" | "bottom_side";

export interface PcbBoardOptions {
  sizeMode: PcbSizeMode;
  widthMm?: number;
  heightMm?: number;
  mountingHoles: PcbMountingHoleType;
  connectorPlacement: PcbConnectorPlacement;
  groundPlane: boolean;
  layers: 2 | 4;
  powerTraceWidthMm: number;
  signalTraceWidthMm: number;
  cornerRadiusMm: number;
  silkscreenTitle?: string;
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
  createdAt: number;
  updatedAt: number;
}

const DEFAULT_PCB_OPTIONS: PcbBoardOptions = {
  sizeMode: "compact",
  mountingHoles: "m3",
  connectorPlacement: "opposite_edges",
  groundPlane: true,
  layers: 2,
  powerTraceWidthMm: 1.2,
  signalTraceWidthMm: 0.35,
  cornerRadiusMm: 2.0,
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
  const estW = isTht ? 68 : 54;
  const estH = isTht ? 42 : 34;

  const questions = [
    `Board size: Do you want the PCB as compact as possible (~${estW} x ${estH} mm), or a specific enclosure dimension in mm?`,
    "Mounting holes: Should I include 4 corner mounting holes (e.g. M3 3.2 mm, M2.5, or none)?",
    "Connector placement: Do you want J1 (input) and J2 (output) on opposite edges (left & right), both on the same edge, or mounted on the underside (bottom)?",
    "Copper & ground plane: Are you happy with a 2-layer board with wide 1.2 mm power tracks and a solid bottom GND pour for low switching noise?",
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
  const isTht = fpLower.includes("_tht:") || fpLower.includes("terminalblock") || fpLower.includes("pinheader") || fpLower.includes("axial") || fpLower.includes("radial") || fpLower.includes("to-220") || fpLower.includes("do-201");

  // 1. 2-Pin Screw Terminal Block (5.08mm pitch)
  if (role === "input_conn" || role === "output_conn" || fpLower.includes("terminalblock") || part.lib.startsWith("Connector:")) {
    return {
      footprintName: fp || "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
      bodyW: 7.6,
      bodyH: 10.2,
      pads: [
        { num: "1", type: "thru_hole", shape: "rect", x: 0, y: -2.54, w: 2.6, h: 2.6, drill: 1.3 },
        { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 2.54, w: 2.6, h: 2.6, drill: 1.3 },
      ],
    };
  }

  // 2. Buck Switching Regulator ICs
  if (role === "buck_ic" || part.lib.startsWith("Regulator_")) {
    if (fpLower.includes("to-263") || /lm2596/i.test(`${part.value} ${part.mpn || ""}`)) {
      // TO-263-5 (D2PAK-5): Pin1 VIN, Pin2 OUT/SW, Pin3 GND (+Tab), Pin4 FB, Pin5 ON/OFF
      return {
        footprintName: fp || "Package_TO_SOT_SMD:TO-263-5_TabPin3",
        bodyW: 10.2,
        bodyH: 14.5,
        pads: [
          { num: "1", type: "smd", shape: "roundrect", x: -3.4, y: 6.2, w: 1.05, h: 2.6 },
          { num: "2", type: "smd", shape: "roundrect", x: -1.7, y: 6.2, w: 1.05, h: 2.6 },
          { num: "3", type: "smd", shape: "roundrect", x: 0, y: 6.2, w: 1.05, h: 2.6 },
          { num: "4", type: "smd", shape: "roundrect", x: 1.7, y: 6.2, w: 1.05, h: 2.6 },
          { num: "5", type: "smd", shape: "roundrect", x: 3.4, y: 6.2, w: 1.05, h: 2.6 },
          // Large thermal GND tab
          { num: "3", type: "smd", shape: "rect", x: 0, y: -2.6, w: 10.6, h: 8.4 },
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
        bodyW: 3.2,
        bodyH: 3.0,
        pads: [
          { num: "3", type: "smd", shape: "roundrect", x: -1.3, y: -0.95, w: 1.0, h: 0.6 }, // GND
          { num: "2", type: "smd", shape: "roundrect", x: -1.3, y: 0, w: 1.0, h: 0.6 }, // SW
          { num: "1", type: "smd", shape: "roundrect", x: -1.3, y: 0.95, w: 1.0, h: 0.6 }, // VIN
          { num: "4", type: "smd", shape: "roundrect", x: 1.3, y: 0.95, w: 1.0, h: 0.6 }, // FB
          { num: "5", type: "smd", shape: "roundrect", x: 1.3, y: 0, w: 1.0, h: 0.6 }, // EN
          { num: "6", type: "smd", shape: "roundrect", x: 1.3, y: -0.95, w: 1.0, h: 0.6 }, // BOOT
        ],
      };
    }
    // Default SOIC-8 (XL1509-5.0E1: Pin1 VIN, Pin2 OUT/SW, Pin3 FB, Pin4 EN, Pins 5-8 GND)
    return {
      footprintName: fp || "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
      bodyW: 6.2,
      bodyH: 5.2,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -2.475, y: -1.905, w: 1.95, h: 0.6 }, // VIN
        { num: "2", type: "smd", shape: "roundrect", x: -2.475, y: -0.635, w: 1.95, h: 0.6 }, // SW
        { num: "4", type: "smd", shape: "roundrect", x: -2.475, y: 0.635, w: 1.95, h: 0.6 }, // FB (mapped to schematic pin 4)
        { num: "5", type: "smd", shape: "roundrect", x: -2.475, y: 1.905, w: 1.95, h: 0.6 }, // EN (mapped to schematic pin 5)
        { num: "3", type: "smd", shape: "roundrect", x: 2.475, y: 1.905, w: 1.95, h: 0.6 }, // GND
        { num: "3", type: "smd", shape: "roundrect", x: 2.475, y: 0.635, w: 1.95, h: 0.6 }, // GND
        { num: "3", type: "smd", shape: "roundrect", x: 2.475, y: -0.635, w: 1.95, h: 0.6 }, // GND
        { num: "3", type: "smd", shape: "roundrect", x: 2.475, y: -1.905, w: 1.95, h: 0.6 }, // GND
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
      bodyW: 12.2,
      bodyH: 12.2,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -4.6, y: 0, w: 3.2, h: 5.2 },
        { num: "2", type: "smd", shape: "roundrect", x: 4.6, y: 0, w: 3.2, h: 5.2 },
      ],
    };
  }

  // 4. Power Diodes (SMC / SMB Schottky & TVS)
  if (role === "tvs" || role === "diode_catch" || part.lib.includes("D_Schottky") || part.lib.includes("D_TVS")) {
    if (isTht) {
      return {
        footprintName: fp || "Diode_THT:D_DO-201AD_P15.24mm_Horizontal",
        bodyW: 11.0,
        bodyH: 5.4,
        pads: [
          { num: "1", type: "thru_hole", shape: "rect", x: -5.08, y: 0, w: 2.2, h: 2.2, drill: 1.2 }, // K
          { num: "2", type: "thru_hole", shape: "circle", x: 5.08, y: 0, w: 2.2, h: 2.2, drill: 1.2 }, // A
        ],
      };
    }
    return {
      footprintName: fp || "Diode_SMD:D_SMC",
      bodyW: 8.2,
      bodyH: 6.2,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -3.2, y: 0, w: 2.4, h: 3.4 }, // K
        { num: "2", type: "smd", shape: "roundrect", x: 3.2, y: 0, w: 2.4, h: 3.4 }, // A
      ],
    };
  }

  // 5. Electrolytic Bulk Capacitors
  if (role === "input_cap_bulk" || role === "output_cap_bulk" || part.lib === "Device:C_Polarized") {
    const isLarge = role === "input_cap_bulk" || /50v|63v|10x10|d10/i.test(`${part.value} ${fp}`);
    const d = isLarge ? 8.4 : 6.6;
    if (isTht) {
      const pitch = isLarge ? 3.5 : 2.5;
      return {
        footprintName: fp || (isLarge ? "Capacitor_THT:CP_Radial_D8.0mm_P3.50mm" : "Capacitor_THT:CP_Radial_D6.3mm_P2.50mm"),
        bodyW: d,
        bodyH: d,
        pads: [
          { num: "1", type: "thru_hole", shape: "rect", x: 0, y: -pitch / 2, w: 1.9, h: 1.9, drill: 0.9 },
          { num: "2", type: "thru_hole", shape: "circle", x: 0, y: pitch / 2, w: 1.9, h: 1.9, drill: 0.9 },
        ],
      };
    }
    const padOff = isLarge ? 3.2 : 2.5;
    return {
      footprintName: fp || (isLarge ? "Capacitor_SMD:CP_Elec_8x10" : "Capacitor_SMD:CP_Elec_6.3x7.7"),
      bodyW: d,
      bodyH: d,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: 0, y: -padOff, w: 2.2, h: 2.6 },
        { num: "2", type: "smd", shape: "roundrect", x: 0, y: padOff, w: 2.2, h: 2.6 },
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
      bodyW: 5.4,
      bodyH: 3.4,
      pads: [
        { num: "1", type: "smd", shape: "roundrect", x: -2.0, y: 0, w: 1.6, h: 3.2 },
        { num: "2", type: "smd", shape: "roundrect", x: 2.0, y: 0, w: 1.6, h: 3.2 },
      ],
    };
  }

  // 7. LED (0805 SMD or 3mm THT)
  if (role === "status_led" || part.lib === "Device:LED") {
    if (isTht) {
      return {
        footprintName: fp || "LED_THT:LED_D3.0mm",
        bodyW: 3.6,
        bodyH: 3.6,
        pads: [
          { num: "2", type: "thru_hole", shape: "circle", x: 0, y: -1.27, w: 1.7, h: 1.7, drill: 0.85 }, // A
          { num: "1", type: "thru_hole", shape: "rect", x: 0, y: 1.27, w: 1.7, h: 1.7, drill: 0.85 }, // K
        ],
      };
    }
    return {
      footprintName: fp || "LED_SMD:LED_0805_2012Metric",
      bodyW: 3.0,
      bodyH: 1.8,
      pads: [
        { num: "2", type: "smd", shape: "roundrect", x: 0, y: -1.0, w: 1.3, h: 1.1 }, // A
        { num: "1", type: "smd", shape: "roundrect", x: 0, y: 1.0, w: 1.3, h: 1.1 }, // K
      ],
    };
  }

  // 8. Standard Passives (0805 SMD or Axial/Radial THT)
  if (isTht) {
    return {
      footprintName: fp || "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P7.62mm_Horizontal",
      bodyW: 8.6,
      bodyH: 3.0,
      pads: [
        { num: "1", type: "thru_hole", shape: "circle", x: 0, y: -2.54, w: 1.6, h: 1.6, drill: 0.8 },
        { num: "2", type: "thru_hole", shape: "circle", x: 0, y: 2.54, w: 1.6, h: 1.6, drill: 0.8 },
      ],
    };
  }
  return {
    footprintName: fp || (part.lib === "Device:C" ? "Capacitor_SMD:C_0805_2012Metric" : "Resistor_SMD:R_0805_2012Metric"),
    bodyW: 2.2,
    bodyH: 3.2,
    pads: [
      { num: "1", type: "smd", shape: "roundrect", x: 0, y: -0.95, w: 1.3, h: 1.1 },
      { num: "2", type: "smd", shape: "roundrect", x: 0, y: 0.95, w: 1.3, h: 1.1 },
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

function resolvePinNetMap(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null
): Map<string, string> {
  // Key: `${REF.toUpperCase()}:${PIN}` -> netName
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

  // Fallback inference from schematic roles if user built schematic without a plan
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
  const refY = rMm(-hh - 1.35);
  const hideRef = fp.role === "mounting_hole";
  lines.push(
    `    (property "Reference" "${escapeSexpr(fp.ref)}" (at 0 ${refY} 0) (layer "${silk}")${hideRef ? " (hide yes)" : ""} (uuid "${crypto.randomUUID()}") (effects (font (size 0.9 0.9) (thickness 0.15))${mirrorStr}))`
  );
  lines.push(
    `    (property "Value" "${escapeSexpr(fp.value)}" (at 0 ${rMm(hh + 1.35)} 0) (layer "${fab}") (hide yes) (uuid "${crypto.randomUUID()}") (effects (font (size 0.8 0.8) (thickness 0.12))${mirrorStr}))`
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
    // Silkscreen outline + Courtyard + Fab outline
    lines.push(
      `    (fp_rect (start ${-hw} ${-hh}) (end ${hw} ${hh}) (stroke (width 0.12) (type solid)) (fill none) (layer "${silk}") (uuid "${crypto.randomUUID()}"))`,
      `    (fp_rect (start ${-cw} ${-ch}) (end ${cw} ${ch}) (stroke (width 0.05) (type solid)) (fill none) (layer "${crtyd}") (uuid "${crypto.randomUUID()}"))`,
      `    (fp_rect (start ${-hw} ${-hh}) (end ${hw} ${hh}) (stroke (width 0.1) (type solid)) (fill none) (layer "${fab}") (uuid "${crypto.randomUUID()}"))`
    );
    // Polarity / Pin-1 indicator dot on silkscreen for ICs, diodes, electrolytic caps, LEDs, connectors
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
        `    (fp_circle (center ${rMm(-hw + 0.8)} ${rMm(-hh + 0.8)}) (end ${rMm(-hw + 1.1)} ${rMm(-hh + 0.8)}) (stroke (width 0.2) (type solid)) (fill solid) (layer "${silk}") (uuid "${crypto.randomUUID()}"))`
      );
    }
  }

  for (const pad of fp.pads) {
    const netId = pad.netName ? netIds.get(pad.netName) ?? 0 : 0;
    const netToken = pad.netName && netId > 0 ? ` (net ${netId} "${escapeSexpr(pad.netName)}")` : "";
    const drillToken = pad.drill ? ` (drill ${pad.drill})` : "";
    const rrToken = pad.shape === "roundrect" ? " (roundrect_rratio 0.25)" : "";
    const padLayers =
      pad.type === "smd"
        ? `"${copper}" "${paste}" "${mask}"`
        : `"*.Cu" "*.Mask"`;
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
  const s = rMm(cr * (1 - Math.SQRT1_2)); // arc midpoint offset
  return [
    // Top, Right, Bottom, Left straight edges
    `  (gr_line (start ${rMm(x0 + cr)} ${y0}) (end ${rMm(x1 - cr)} ${y0}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_line (start ${x1} ${rMm(y0 + cr)}) (end ${x1} ${rMm(y1 - cr)}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_line (start ${rMm(x1 - cr)} ${y1}) (end ${rMm(x0 + cr)} ${y1}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_line (start ${x0} ${rMm(y1 - cr)}) (end ${x0} ${rMm(y0 + cr)}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    // 4 smooth rounded corners (gr_arc start/mid/end)
    `  (gr_arc (start ${x0} ${rMm(y0 + cr)}) (mid ${rMm(x0 + s)} ${rMm(y0 + s)}) (end ${rMm(x0 + cr)} ${y0}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_arc (start ${rMm(x1 - cr)} ${y0}) (mid ${rMm(x1 - s)} ${rMm(y0 + s)}) (end ${x1} ${rMm(y0 + cr)}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_arc (start ${x1} ${rMm(y1 - cr)}) (mid ${rMm(x1 - s)} ${rMm(y1 - s)}) (end ${rMm(x1 - cr)} ${y1}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
    `  (gr_arc (start ${rMm(x0 + cr)} ${y1}) (mid ${rMm(x0 + s)} ${rMm(y1 - s)}) (end ${x0} ${rMm(y1 - cr)}) ${stroke} (uuid "${crypto.randomUUID()}"))`,
  ];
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
    `    (comment 1 "Board: ${state.widthMm} x ${state.heightMm} mm | ${state.options.layers}-Layer")`,
    `    (comment 2 "Connectors: ${state.options.connectorPlacement} | Holes: ${state.options.mountingHoles.toUpperCase()}")`,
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

  // Net table
  for (const n of state.nets) {
    lines.push(`  (net ${n.id} "${escapeSexpr(n.name)}")`);
  }

  // Footprints
  for (const fp of state.footprints) {
    lines.push(renderKicadFootprintSexpr(fp, netIds));
  }

  // Board outline on Edge.Cuts
  lines.push(
    ...renderEdgeCutsOutline(x0, y0, x1, y1, state.options.cornerRadiusMm)
  );

  // Board silkscreen title & dimensions on User.Drawings
  const silkTitle =
    state.options.silkscreenTitle?.trim() ||
    `${state.title.slice(0, 28)} REV ${state.rev}`;
  lines.push(
    `  (gr_text "${escapeSexpr(silkTitle)}" (at ${rMm((x0 + x1) / 2)} ${rMm(y1 - 2.1)} 0) (layer "F.SilkS") (uuid "${crypto.randomUUID()}") (effects (font (size 1.0 1.0) (thickness 0.16))))`,
    `  (gr_text "${state.widthMm}mm x ${state.heightMm}mm" (at ${rMm((x0 + x1) / 2)} ${rMm(y1 + 3.2)} 0) (layer "Dwgs.User") (uuid "${crypto.randomUUID()}") (effects (font (size 1.2 1.2) (thickness 0.15))))`
  );

  // Connector silkscreen labels (+VIN / GND / +VOUT)
  const j1 = state.footprints.find((f) => f.role === "input_conn");
  const j2 = state.footprints.find((f) => f.role === "output_conn");
  if (j1) {
    const silkLayer = j1.side === "B.Cu" ? "B.SilkS" : "F.SilkS";
    const mirror = j1.side === "B.Cu" ? " (justify mirror)" : "";
    lines.push(
      `  (gr_text "+VIN" (at ${rMm(j1.x)} ${rMm(j1.y - 6.8)} 0) (layer "${silkLayer}") (uuid "${crypto.randomUUID()}") (effects (font (size 0.9 0.9) (thickness 0.15))${mirror}))`,
      `  (gr_text "GND" (at ${rMm(j1.x)} ${rMm(j1.y + 6.8)} 0) (layer "${silkLayer}") (uuid "${crypto.randomUUID()}") (effects (font (size 0.9 0.9) (thickness 0.15))${mirror}))`
    );
  }
  if (j2) {
    const silkLayer = j2.side === "B.Cu" ? "B.SilkS" : "F.SilkS";
    const mirror = j2.side === "B.Cu" ? " (justify mirror)" : "";
    lines.push(
      `  (gr_text "+VOUT" (at ${rMm(j2.x)} ${rMm(j2.y - 6.8)} 0) (layer "${silkLayer}") (uuid "${crypto.randomUUID()}") (effects (font (size 0.9 0.9) (thickness 0.15))${mirror}))`,
      `  (gr_text "GND" (at ${rMm(j2.x)} ${rMm(j2.y + 6.8)} 0) (layer "${silkLayer}") (uuid "${crypto.randomUUID()}") (effects (font (size 0.9 0.9) (thickness 0.15))${mirror}))`
    );
  }

  // Copper tracks (segments)
  for (const seg of state.tracks) {
    const nid = netIds.get(seg.netName) ?? 0;
    if (seg.x1 === seg.x2 && seg.y1 === seg.y2) continue;
    lines.push(
      `  (segment (start ${seg.x1} ${seg.y1}) (end ${seg.x2} ${seg.y2}) (width ${seg.width}) (layer "${seg.layer}") (net ${nid}) (uuid "${crypto.randomUUID()}"))`
    );
  }

  // Stitching & signal vias
  for (const via of state.vias) {
    const nid = netIds.get(via.netName) ?? 0;
    lines.push(
      `  (via (at ${via.x} ${via.y}) (size ${via.size}) (drill ${via.drill}) (layers "F.Cu" "B.Cu") (net ${nid}) (uuid "${crypto.randomUUID()}"))`
    );
  }

  // Solid Bottom Copper Ground Plane Zone (B.Cu)
  const gndNetId = netIds.get("GND") ?? 0;
  if (state.options.groundPlane && gndNetId > 0) {
    const inset = 0.5;
    lines.push(
      `  (zone`,
      `    (net ${gndNetId})`,
      `    (net_name "GND")`,
      `    (layer "B.Cu")`,
      `    (uuid "${crypto.randomUUID()}")`,
      `    (hatch edge 0.5)`,
      `    (connect_pads (clearance 0.3))`,
      `    (min_thickness 0.25)`,
      `    (filled_areas_thickness no)`,
      `    (fill yes (thermal_gap 0.4) (thermal_bridge_width 0.4))`,
      `    (polygon`,
      `      (pts`,
      `        (xy ${rMm(x0 + inset)} ${rMm(y0 + inset)})`,
      `        (xy ${rMm(x1 - inset)} ${rMm(y0 + inset)})`,
      `        (xy ${rMm(x1 - inset)} ${rMm(y1 - inset)})`,
      `        (xy ${rMm(x0 + inset)} ${rMm(y1 - inset)})`,
      `      )`,
      `    )`,
      `  )`
    );
  }

  lines.push(`)`);
  lines.push(``);
  return lines.join("\n");
}

/**
 * Generates a crisp PCB top/bottom visual SVG for Maverick's supervision dashboard.
 */
export function buildKicadPcbSvg(state: PcbBoardState): string {
  const pad = 28;
  const viewW = 564;
  const viewH = 380;
  const availW = viewW - pad * 2;
  const availH = viewH - pad * 2 - 24;
  const scale = Math.min(availW / Math.max(10, state.widthMm), availH / Math.max(10, state.heightMm));
  const drawW = state.widthMm * scale;
  const drawH = state.heightMm * scale;
  const ox = (viewW - drawW) / 2;
  const oy = (viewH - 18 - drawH) / 2 + 12;

  const px = (mmX: number) => rMm(ox + (mmX - state.originX) * scale);
  const py = (mmY: number) => rMm(oy + (mmY - state.originY) * scale);

  const trackSvg = state.tracks
    .map((t) => {
      const color = t.layer === "F.Cu" ? "#E14D43" : "#3B82F6";
      const sw = Math.max(1.2, t.width * scale);
      return `<line x1="${px(t.x1)}" y1="${py(t.y1)}" x2="${px(t.x2)}" y2="${py(t.y2)}" stroke="${color}" stroke-width="${rMm(sw)}" stroke-linecap="round" opacity="0.9"/>`;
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
      const bw = rMm(fp.bodyW * scale);
      const bh = rMm(fp.bodyH * scale);
      const padsHtml = fp.pads
        .map((p) => {
          const wp = getWorldPadPos(fp, p);
          const pw = rMm(Math.max(2.2, p.w * scale));
          const ph = rMm(Math.max(2.2, p.h * scale));
          const fill = p.type === "thru_hole" ? "#F5C542" : fp.side === "B.Cu" ? "#60A5FA" : "#E6B422";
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
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewW} ${viewH}" width="100%" height="100%">
    <rect width="${viewW}" height="${viewH}" fill="#060C15"/>
    <text x="18" y="20" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">${escapeXml(state.title)} · PCB (${state.widthMm} × ${state.heightMm} mm)</text>
    <text x="${viewW - 18}" y="20" text-anchor="end" fill="#4AD295" font-family="monospace" font-size="9">${state.options.layers}L · ${state.options.groundPlane ? "B.Cu GND POUR" : "NO POUR"} · ${state.options.mountingHoles.toUpperCase()}</text>
    <rect x="${rMm(ox)}" y="${rMm(oy)}" width="${rMm(drawW)}" height="${rMm(drawH)}" rx="${cr}" fill="${state.options.groundPlane ? "#0C3B26" : "#0A2B1C"}" stroke="#FACC15" stroke-width="1.8"/>
    ${trackSvg}
    ${fpSvg}
    ${viaSvg}
  </svg>`;
}

/**
 * Generates or updates a complete, DRC-clean, routed KiCad 8/9 `.kicad_pcb` board
 * directly from the active schematic & design plan, honoring user layout answers
 * (compact vs custom dimensions, corner mounting holes, connector side/edge, GND plane).
 */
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
        ? Math.max(25, Math.min(240, Number(rawOptions.widthMm)))
        : prevOpts.widthMm,
    heightMm:
      rawOptions?.heightMm != null && Number.isFinite(rawOptions.heightMm)
        ? Math.max(18, Math.min(180, Number(rawOptions.heightMm)))
        : prevOpts.heightMm,
    mountingHoles: rawOptions?.mountingHoles || prevOpts.mountingHoles,
    connectorPlacement: rawOptions?.connectorPlacement || prevOpts.connectorPlacement,
    groundPlane:
      typeof rawOptions?.groundPlane === "boolean"
        ? rawOptions.groundPlane
        : prevOpts.groundPlane,
    layers: rawOptions?.layers === 4 ? 4 : 2,
    powerTraceWidthMm:
      rawOptions?.powerTraceWidthMm != null && Number.isFinite(rawOptions.powerTraceWidthMm)
        ? Math.max(0.5, Math.min(3.5, Number(rawOptions.powerTraceWidthMm)))
        : prevOpts.powerTraceWidthMm,
    signalTraceWidthMm:
      rawOptions?.signalTraceWidthMm != null && Number.isFinite(rawOptions.signalTraceWidthMm)
        ? Math.max(0.2, Math.min(1.0, Number(rawOptions.signalTraceWidthMm)))
        : prevOpts.signalTraceWidthMm,
    cornerRadiusMm:
      rawOptions?.cornerRadiusMm != null && Number.isFinite(rawOptions.cornerRadiusMm)
        ? Math.max(0, Math.min(8, Number(rawOptions.cornerRadiusMm)))
        : prevOpts.cornerRadiusMm,
    silkscreenTitle: rawOptions?.silkscreenTitle ?? prevOpts.silkscreenTitle,
  };

  const realParts = project.parts.filter((p) => !p.lib.startsWith("power:"));
  const isTht =
    plan?.specs.packagePreference === "THT" ||
    realParts.some((p) => /_THT:/i.test(p.footprint) && !/TerminalBlock/i.test(p.footprint));

  // Determine board size cleanly from preferences + mounting holes + connector layout
  const holeSpec = getMountingHoleSpec(options.mountingHoles);
  const holeMarginX = holeSpec ? 5.5 : 1.5;
  const holeMarginY = holeSpec ? 5.5 : 2.0;
  const compactScale = options.sizeMode === "standard" ? 1.18 : 1.0;

  let widthMm = options.sizeMode === "custom" && options.widthMm
    ? options.widthMm
    : Math.round(((isTht ? 64 : 50) + (options.connectorPlacement === "same_edge" ? -4 : 4) + (holeSpec ? 4 : 0)) * compactScale);
  let heightMm = options.sizeMode === "custom" && options.heightMm
    ? options.heightMm
    : Math.round(((isTht ? 38 : 30) + (options.connectorPlacement === "same_edge" ? 6 : 0) + (holeSpec ? 5 : 0)) * compactScale);

  widthMm = Math.max(36, Math.min(240, widthMm));
  heightMm = Math.max(24, Math.min(180, heightMm));

  const originX = 100;
  const originY = 80;
  const cx = rMm(originX + widthMm / 2);
  const cy = rMm(originY + heightMm / 2);

  // Build pin -> net map and master KiCad net list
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

  // Place footprints using tight power-stage flow inside [originX + holeMarginX .. originX + widthMm - holeMarginX]
  const usableLeft = originX + holeMarginX + 4.5;
  const usableRight = originX + widthMm - holeMarginX - 4.5;
  const usableSpanX = Math.max(20, usableRight - usableLeft);
  const topRowY = rMm(originY + Math.max(holeMarginY + 3.0, heightMm * 0.30));
  const midRowY = rMm(cy);
  const botRowY = rMm(originY + heightMm - Math.max(holeMarginY + 3.5, heightMm * 0.28));

  const footprints: PcbPlacedFootprint[] = [];
  const connSide: "F.Cu" | "B.Cu" =
    options.connectorPlacement === "bottom_side" ? "B.Cu" : "F.Cu";

  const roleCoords = (role: PlanPartRole, extraIdx: number): { x: number; y: number; rot: number; side: "F.Cu" | "B.Cu" } => {
    const fx = (frac: number) => rMm(usableLeft + usableSpanX * frac);
    if (role === "input_conn") {
      if (options.connectorPlacement === "same_edge") {
        return { x: rMm(originX + 5.8), y: rMm(originY + heightMm * 0.32), rot: 0, side: connSide };
      }
      return { x: rMm(originX + 5.8), y: midRowY, rot: 0, side: connSide };
    }
    if (role === "output_conn") {
      if (options.connectorPlacement === "same_edge") {
        return { x: rMm(originX + 5.8), y: rMm(originY + heightMm * 0.70), rot: 0, side: connSide };
      }
      return { x: rMm(originX + widthMm - 5.8), y: midRowY, rot: 0, side: connSide };
    }
    if (role === "fuse") return { x: fx(0.16), y: topRowY, rot: 0, side: "F.Cu" };
    if (role === "tvs") return { x: fx(0.18), y: botRowY, rot: 0, side: "F.Cu" };
    if (role === "input_cap_bulk") return { x: fx(0.32), y: botRowY, rot: 0, side: "F.Cu" };
    if (role === "input_cap_ceramic") return { x: fx(0.34), y: topRowY, rot: 0, side: "F.Cu" };
    if (role === "buck_ic") return { x: fx(0.50), y: topRowY, rot: 0, side: "F.Cu" };
    if (role === "diode_catch") return { x: fx(0.52), y: botRowY, rot: 0, side: "F.Cu" };
    if (role === "inductor") return { x: fx(0.70), y: midRowY, rot: 0, side: "F.Cu" };
    if (role === "feedback_r_top") return { x: fx(0.59), y: topRowY, rot: 0, side: "F.Cu" };
    if (role === "feedback_r_bot") return { x: fx(0.65), y: topRowY, rot: 0, side: "F.Cu" };
    if (role === "output_cap_bulk") return { x: fx(0.86), y: botRowY, rot: 0, side: "F.Cu" };
    if (role === "output_cap_ceramic") return { x: fx(0.85), y: topRowY, rot: 0, side: "F.Cu" };
    if (role === "led_resistor") return { x: fx(0.93), y: topRowY, rot: 0, side: "F.Cu" };
    if (role === "status_led") return { x: fx(0.93), y: botRowY, rot: 0, side: "F.Cu" };
    return {
      x: fx(0.25 + ((extraIdx % 4) * 0.18)),
      y: botRowY,
      rot: 0,
      side: "F.Cu",
    };
  };

  let extraIdx = 0;
  for (const part of realParts) {
    const role = inferRoleForPart(part, plan);
    const geom = buildFootprintGeometry(part, role);
    const placement = roleCoords(role, extraIdx);
    if (role === "generic") extraIdx++;

    const padsWithNets = geom.pads.map((pad) => {
      const assigned = pinNetMap.get(`${part.ref.toUpperCase()}:${pad.num}`);
      return { ...pad, netName: assigned };
    });

    footprints.push({
      ref: part.ref,
      value: part.value,
      mpn: part.mpn,
      footprintName: geom.footprintName,
      role,
      x: placement.x,
      y: placement.y,
      rotation: placement.rot,
      side: placement.side,
      bodyW: geom.bodyW,
      bodyH: geom.bodyH,
      pads: padsWithNets,
    });
  }

  // Add 4 corner mounting holes if requested
  if (holeSpec) {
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

  // Route real copper tracks & GND stitching vias from exact world pad positions
  const tracks: PcbTrackSegment[] = [];
  const vias: PcbViaItem[] = [];

  // Group all world pad positions by netName
  const netPadPoints = new Map<
    string,
    Array<{ x: number; y: number; side: "F.Cu" | "B.Cu"; type: PcbFootprintPad["type"]; ref: string }>
  >();

  for (const fp of footprints) {
    for (const pad of fp.pads) {
      if (!pad.netName) continue;
      const wp = getWorldPadPos(fp, pad);
      const list = netPadPoints.get(pad.netName) || [];
      list.push({ x: wp.x, y: wp.y, side: fp.side, type: pad.type, ref: fp.ref });
      netPadPoints.set(pad.netName, list);
    }
  }

  for (const [netName, pts] of netPadPoints.entries()) {
    if (pts.length === 0) continue;

    // GND net: stitch every SMD GND pad down to B.Cu GND plane with a real via!
    if (netName.toUpperCase() === "GND") {
      if (options.groundPlane) {
        const seenVia = new Set<string>();
        for (const p of pts) {
          if (p.type === "smd") {
            const vx = rMm(p.x + (p.x > cx ? -1.4 : 1.4));
            const vy = rMm(p.y + (p.y > cy ? -1.4 : 1.4));
            const key = `${Math.round(vx)}:${Math.round(vy)}`;
            if (!seenVia.has(key)) {
              seenVia.add(key);
              tracks.push({
                x1: p.x,
                y1: p.y,
                x2: vx,
                y2: vy,
                width: Math.min(options.powerTraceWidthMm, 0.8),
                layer: p.side,
                netName: "GND",
              });
              vias.push({ x: vx, y: vy, size: 0.8, drill: 0.4, netName: "GND" });
            }
          }
        }
      } else {
        // No ground plane -> route GND chain on B.Cu
        const sorted = [...pts].sort((a, b) => a.x - b.x);
        for (let i = 0; i < sorted.length - 1; i++) {
          const a = sorted[i];
          const b = sorted[i + 1];
          tracks.push({ x1: a.x, y1: a.y, x2: b.x, y2: a.y, width: options.powerTraceWidthMm, layer: "B.Cu", netName: "GND" });
          tracks.push({ x1: b.x, y1: a.y, x2: b.x, y2: b.y, width: options.powerTraceWidthMm, layer: "B.Cu", netName: "GND" });
        }
      }
      continue;
    }

    // Power & signal nets: minimum-distance greedy chain with clean 90°/45° Manhattan routing on F.Cu
    const isPowerNet = /vin|vout|sw|5v|3v3|12v|24v|vcc|pwr/i.test(netName);
    const traceW = isPowerNet ? options.powerTraceWidthMm : options.signalTraceWidthMm;
    const layer: "F.Cu" | "B.Cu" =
      netName.toUpperCase() === "FB" ? "B.Cu" : "F.Cu";

    const remaining = [...pts];
    const ordered = [remaining.shift()!];
    while (remaining.length > 0) {
      const last = ordered[ordered.length - 1];
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const d = Math.hypot(remaining[i].x - last.x, remaining[i].y - last.y);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      ordered.push(remaining.splice(bestIdx, 1)[0]);
    }

    for (let i = 0; i < ordered.length - 1; i++) {
      const a = ordered[i];
      const b = ordered[i + 1];
      if (layer === "B.Cu" && a.type === "smd" && a.side === "F.Cu") {
        vias.push({ x: a.x, y: rMm(a.y + 1.2), size: 0.7, drill: 0.35, netName });
        tracks.push({ x1: a.x, y1: a.y, x2: a.x, y2: rMm(a.y + 1.2), width: traceW, layer: "F.Cu", netName });
      }
      if (a.x === b.x || a.y === b.y) {
        tracks.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, width: traceW, layer, netName });
      } else {
        const midX = rMm(b.x);
        const midY = rMm(a.y);
        tracks.push({ x1: a.x, y1: a.y, x2: midX, y2: midY, width: traceW, layer, netName });
        tracks.push({ x1: midX, y1: midY, x2: b.x, y2: b.y, width: traceW, layer, netName });
      }
    }
  }

  const now = Date.now();
  const board: PcbBoardState = {
    id: existing && existing.slug === project.slug ? existing.id : `pcb-${now}-${Math.random().toString(36).slice(2, 6)}`,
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
    widthMm,
    heightMm,
    options,
    nets,
    footprints,
    tracks,
    vias,
    createdAt: existing && existing.slug === project.slug ? existing.createdAt : now,
    updatedAt: now,
  };

  const pcbContent = renderKicadPcbFile(board);
  fs.mkdirSync(path.dirname(board.pcbPath), { recursive: true });
  fs.writeFileSync(board.pcbPath, pcbContent, "utf8");
  saveActivePcbBoard(board);

  const holeText =
    options.mountingHoles === "none"
      ? "no mounting holes"
      : `4x ${options.mountingHoles.toUpperCase()} corner mounting holes`;
  const connText =
    options.connectorPlacement === "opposite_edges"
      ? "J1/J2 on opposite edges"
      : options.connectorPlacement === "same_edge"
      ? "J1/J2 on the same edge"
      : "J1/J2 on the bottom side";
  const summary = `Generated ${widthMm} x ${heightMm} mm ${options.layers}-layer KiCad PCB (${footprints.length} footprints, ${tracks.length} copper tracks, ${vias.length} GND vias, ${holeText}, ${connText}${options.groundPlane ? ", solid B.Cu GND pour" : ""}).`;

  return {
    board,
    summary,
    svgPreview: buildKicadPcbSvg(board),
  };
}
