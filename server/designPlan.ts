import fs from "node:fs";
import path from "node:path";
import type { GoogleGenAI } from "@google/genai";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { getWorkspaceSubdir } from "./workspace.ts";
import { sanitizeEngineeringName } from "./engineering.ts";
import {
  applyParameterUpdatesToCustomPlan,
  buildCustomCircuitPlan,
  isExplicitBuckConverterRequest,
  reviseCustomCircuitWithAi,
} from "./customCircuitArchitect.ts";

export interface DesignPlanPin {
  num: string;
  name: string;
  side?: "left" | "right" | "top" | "bottom";
}

export type PlanPartRole =
  | "input_conn"
  | "fuse"
  | "reverse_diode"
  | "tvs"
  | "input_cap_bulk"
  | "input_cap_ceramic"
  | "buck_ic"
  | "diode_catch"
  | "inductor"
  | "feedback_r_top"
  | "feedback_r_bot"
  | "output_cap_bulk"
  | "output_cap_ceramic"
  | "led_resistor"
  | "status_led"
  | "output_conn"
  | "generic";

export interface DesignPlanPart {
  ref: string;
  name: string;
  partNumber: string;
  value: string;
  package: string;
  footprint: string;
  kicadSymbol: string;
  ratings: string;
  deratingMargin: string;
  chinaSource: string;
  lcscPart?: string;
  approxUsd?: string;
  purpose: string;
  role: PlanPartRole;
  pins?: DesignPlanPin[];
}

export interface DesignPlanCalculation {
  label: string;
  formula: string;
  result: string;
  marginNote: string;
}

export interface DesignPlanNet {
  name: string;
  description: string;
  connections: Array<{ ref: string; pin: string }>;
}

export type PlanParameterKey =
  | "electrical_specs"
  | "package_technology"
  | "connector_pitch"
  | "thermal_heatsink"
  | "protection_circuitry"
  | "board_constraints";

export interface DesignPlanParameterItem {
  key: PlanParameterKey;
  label: string;
  status: "confirmed" | "unanswered";
  value: string;
  question: string;
}

export interface DesignPlanGate {
  phase: "outline" | "parameters_pending" | "cleared_for_build";
  clearedForBuild: boolean;
  confirmedCount: number;
  totalCount: number;
  unansweredKeys: PlanParameterKey[];
  nextQuestions: string[];
  parameters: DesignPlanParameterItem[];
}

export interface DesignPlanSpecs {
  inputVoltageMinV?: number;
  inputVoltageMaxV?: number;
  outputVoltageV?: number;
  outputCurrentA?: number;
  electricalSpecsSummary?: string;
  switchingFreqKhz?: number;
  targetEfficiencyPct?: number;
  packagePreference: "SMD" | "THT" | "Mixed";
  connectorType?: string;
  connectorPitchMm?: number;
  heatsinkRequirement?: "none" | "copper_thermal_pad" | "builtin_heatsink" | "external_to220";
  boardConstraints?: string;
  protectionSummary: string;
  notes: string[];
}

export interface EngineeringDesignPlan {
  id: string;
  slug: string;
  projectName: string;
  title: string;
  revision: string;
  status: "draft" | "approved" | "built_in_kicad";
  circuitKind?: "buck_converter" | "custom_circuit";
  topology: string;
  summary: string;
  projectDir: string;
  pdfPath: string;
  specs: DesignPlanSpecs;
  calculations: DesignPlanCalculation[];
  parts: DesignPlanPart[];
  nets: DesignPlanNet[];
  openQuestions: string[];
  planningGate?: DesignPlanGate;
  researchSources: Array<{ title: string; url: string }>;
  createdAt: number;
  updatedAt: number;
}

function getActivePlanStatePath(): string {
  const dir = getWorkspaceSubdir("KiCad");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, ".maverick_active_plan.json");
}

export function saveActiveDesignPlan(plan: EngineeringDesignPlan): void {
  try {
    fs.writeFileSync(
      getActivePlanStatePath(),
      JSON.stringify(plan, null, 2),
      "utf8"
    );
  } catch {
    // Non-fatal.
  }
}

export function getActiveDesignPlan(): EngineeringDesignPlan | null {
  try {
    const statePath = getActivePlanStatePath();
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(
      fs.readFileSync(statePath, "utf8")
    ) as EngineeringDesignPlan;
    if (!parsed || !parsed.slug || !parsed.projectDir) return null;
    return parsed;
  } catch {
    return null;
  }
}

function safePdfText(raw: string): string {
  // Standard PDF WinAnsi fonts cannot encode arbitrary Unicode glyphs like Ω/µ/≥/— directly.
  return String(raw || "")
    .replace(/\u00B5|\u03BC/g, "u")
    .replace(/\u03A9/g, "Ohm")
    .replace(/\u2265/g, ">=")
    .replace(/\u2264/g, "<=")
    .replace(/\u00D7/g, "x")
    .replace(/\u2014|\u2013/g, "-")
    .replace(/\u2022|\u00B7/g, "|")
    .replace(/\u2192/g, "->")
    .replace(/\u00B0/g, " deg")
    .replace(/[^\x20-\x7E]/g, " ");
}

function wrapTextLines(
  text: string,
  font: PDFFont,
  fontSize: number,
  maxWidth: number
): string[] {
  const clean = safePdfText(text).replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      // Truncate overly long single tokens safely
      let token = w;
      while (
        token.length > 4 &&
        font.widthOfTextAtSize(token, fontSize) > maxWidth
      ) {
        token = token.slice(0, -1);
      }
      current = token;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function truncateText(
  text: string,
  font: PDFFont,
  fontSize: number,
  maxWidth: number
): string {
  let clean = safePdfText(text).replace(/\s+/g, " ").trim();
  if (font.widthOfTextAtSize(clean, fontSize) <= maxWidth) return clean;
  while (
    clean.length > 3 &&
    font.widthOfTextAtSize(`${clean}...`, fontSize) > maxWidth
  ) {
    clean = clean.slice(0, -1);
  }
  return `${clean}...`;
}

// ---------------------------------------------------------------------------
// Engineering Math & Robust China / LCSC Component Calculation Engine
// ---------------------------------------------------------------------------
function roundNiceInductorUh(calcUh: number): number {
  const std = [10, 15, 22, 33, 47, 68, 100, 150, 220];
  for (const val of std) {
    if (val >= calcUh) return val;
  }
  return 220;
}

function roundNiceCapRatingV(vinMax: number): number {
  const target = vinMax * 1.5;
  const std = [16, 25, 35, 50, 63, 100];
  for (const v of std) {
    if (v >= target) return v;
  }
  return 100;
}

function resolvePlanConnectorSpec(
  connectorType?: string,
  connectorPitchMm?: number
): {
  label: string;
  partNumber: string;
  pkg: string;
  footprint: string;
  kicadSymbol: string;
  ratings: string;
  lcscPart: string;
  approxUsd: string;
  pitchMm: number;
  typeKey: string;
} {
  const raw = `${connectorType || ""} ${connectorPitchMm || ""}`.toLowerCase();
  const pitch = Number.isFinite(connectorPitchMm) ? Number(connectorPitchMm) : undefined;

  if (
    /\b(pin\s*header|pinheader|sil|single\s*inline|inline|header)\b/.test(raw) ||
    (pitch != null && Math.abs(pitch - 2.54) < 0.08 && !/terminal|screw|jst|barrel/.test(raw))
  ) {
    return {
      label: "2.54mm Single-Inline Pin Header",
      partNumber: "PinHeader 1x02 2.54mm",
      pkg: "THT 1x02 2.54mm SIL Header",
      footprint: "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical",
      kicadSymbol: "Connector:Conn_01x02_Pin",
      ratings: "250V / 3A 2.54mm header",
      lcscPart: "C2337",
      approxUsd: "$0.02",
      pitchMm: 2.54,
      typeKey: "PinHeader_2.54mm",
    };
  }
  if (/\bjst\b|\bph\b|\bxh\b/.test(raw) || (pitch != null && (Math.abs(pitch - 2.0) < 0.08 || Math.abs(pitch - 2.5) < 0.08))) {
    const isPh = /\bph\b/.test(raw) || (pitch != null && Math.abs(pitch - 2.0) < 0.08);
    return isPh
      ? {
          label: "JST-PH 2.00mm Connector",
          partNumber: "B2B-PH-K-S 2.00mm",
          pkg: "THT JST-PH 2-Pin 2.00mm",
          footprint: "Connector_JST:JST_PH_B2B-PH-K_1x02_P2.00mm_Vertical",
          kicadSymbol: "Connector:Conn_01x02_Pin",
          ratings: "100V / 2A JST-PH",
          lcscPart: "C131337",
          approxUsd: "$0.04",
          pitchMm: 2.0,
          typeKey: "JST_PH_2.00mm",
        }
      : {
          label: "JST-XH 2.50mm Connector",
          partNumber: "B2B-XH-A 2.50mm",
          pkg: "THT JST-XH 2-Pin 2.50mm",
          footprint: "Connector_JST:JST_XH_B2B-XH-A_1x02_P2.50mm_Vertical",
          kicadSymbol: "Connector:Conn_01x02_Pin",
          ratings: "250V / 3A JST-XH",
          lcscPart: "C157986",
          approxUsd: "$0.05",
          pitchMm: 2.5,
          typeKey: "JST_XH_2.50mm",
        };
  }
  if (/\bbarrel\b|\bdc\s*jack\b/.test(raw)) {
    return {
      label: "DC Barrel Jack 5.5x2.1mm",
      partNumber: "DC-005 5.5x2.1mm",
      pkg: "THT Barrel Jack",
      footprint: "Connector_BarrelJack:BarrelJack_Horizontal",
      kicadSymbol: "Connector:Conn_01x02_Pin",
      ratings: "30V / 5A barrel jack",
      lcscPart: "C319134",
      approxUsd: "$0.09",
      pitchMm: 5.5,
      typeKey: "BarrelJack",
    };
  }
  if (/\b3\.5\b|\b3\.81\b/.test(raw) || (pitch != null && (Math.abs(pitch - 3.5) < 0.1 || Math.abs(pitch - 3.81) < 0.1))) {
    const p = Math.abs((pitch ?? 3.5) - 3.81) < 0.1 || /3\.81/.test(raw) ? 3.81 : 3.5;
    return {
      label: `${p}mm Screw Terminal Block`,
      partNumber: `KF350-2P ${p}mm`,
      pkg: `THT 2-Pin ${p}mm Terminal`,
      footprint: `TerminalBlock_Phoenix:TerminalBlock_Phoenix_MC-1,5-2-G-3.5_1x02_P${p.toFixed(2)}mm_Horizontal`,
      kicadSymbol: "Connector:Screw_Terminal_01x02",
      ratings: "300V / 8A screw terminal",
      lcscPart: "C8464",
      approxUsd: "$0.08",
      pitchMm: p,
      typeKey: `TerminalBlock_${p}mm`,
    };
  }
  return {
    label: "5.08mm Screw Terminal Block",
    partNumber: "KF301-2P 5.08mm",
    pkg: "THT 2-Pin 5.08mm",
    footprint: "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
    kicadSymbol: "Connector:Screw_Terminal_01x02",
    ratings: "300V / 10A screw terminal",
    lcscPart: "C8465",
    approxUsd: "$0.08",
    pitchMm: 5.08,
    typeKey: "TerminalBlock_5.08mm",
  };
}

export function evaluateDesignPlanGate(
  confirmed: Partial<Record<PlanParameterKey, string>>,
  specs: DesignPlanSpecs,
  isApprovedByUser: boolean
): DesignPlanGate {
  const definitions: Array<{
    key: PlanParameterKey;
    label: string;
    question: string;
  }> = [
    {
      key: "electrical_specs",
      label: "Electrical Input/Output Specs",
      question:
        "Electrical specs: Confirm your exact input voltage range, output voltage(s), and max load current.",
    },
    {
      key: "package_technology",
      label: "Component Package Style (SMD vs DIP/THT)",
      question:
        "Package style: Do you want SMD components, through-hole DIP/THT components, or a Mixed build?",
    },
    {
      key: "connector_pitch",
      label: "Connector Type & Pin Pitch",
      question:
        "Connector type & pitch: What exact connectors and pin pitch do you want (e.g. 2.54mm SIL pin header, 3.5mm or 5.08mm screw terminal, JST-XH 2.5mm, or barrel jack)?",
    },
    {
      key: "thermal_heatsink",
      label: "Heatsink / Thermal Management",
      question:
        "Thermal & heatsink: Does the board need a built-in heatsink, copper thermal pad with thermal vias, an external TO-220 heatsink, or no heatsink?",
    },
    {
      key: "protection_circuitry",
      label: "Built-In Protection Circuitry",
      question:
        "Protection circuitry: Do you want built-in input protection (resettable fuse, TVS surge clamp, reverse-polarity protection), or a minimal bare circuit?",
    },
    {
      key: "board_constraints",
      label: "Board Form Factor & Mechanical Constraints",
      question:
        "Board constraints: Any target size/enclosure limits, mounting holes (e.g. 4x M3), or preferred connector edges? (Say 'compact square, no special limits' if none.)",
    },
  ];

  const parameters: DesignPlanParameterItem[] = definitions.map((d) => {
    const val = confirmed[d.key]?.trim();
    return {
      key: d.key,
      label: d.label,
      status: val ? "confirmed" : "unanswered",
      value: val || "TBD (Awaiting user decision — do NOT guess)",
      question: d.question,
    };
  });

  const unanswered = parameters.filter((p) => p.status === "unanswered");
  const confirmedCount = parameters.length - unanswered.length;
  const allConfirmed = unanswered.length === 0;
  const clearedForBuild = allConfirmed && isApprovedByUser;
  const phase: DesignPlanGate["phase"] = clearedForBuild
    ? "cleared_for_build"
    : confirmedCount <= 1
    ? "outline"
    : "parameters_pending";

  const nextQuestions = unanswered.slice(0, 3).map((u) => u.question);
  if (allConfirmed && !isApprovedByUser) {
    nextQuestions.push(
      `All ${parameters.length} engineering parameters are confirmed (${specs.packagePreference}, ${specs.connectorType || "connector set"}, ${specs.heatsinkRequirement || "thermal set"}). Say 'approve plan' to clear this design for KiCad schematic build.`
    );
  }

  return {
    phase,
    clearedForBuild,
    confirmedCount,
    totalCount: parameters.length,
    unansweredKeys: unanswered.map((u) => u.key),
    nextQuestions,
    parameters,
  };
}

export function buildBuckConverterDesignBaseline(params: {
  projectName: string;
  vinMin: number;
  vinMax: number;
  vout: number;
  iout: number;
  packagePreference?: "SMD" | "THT" | "Mixed";
  icChoice?: string;
  includeProtection?: boolean;
  includeLed?: boolean;
  connectorType?: string;
  connectorPitchMm?: number;
  heatsinkRequirement?: "none" | "copper_thermal_pad" | "builtin_heatsink" | "external_to220";
  boardConstraints?: string;
}): {
  topology: string;
  summary: string;
  specs: DesignPlanSpecs;
  calculations: DesignPlanCalculation[];
  parts: DesignPlanPart[];
  nets: DesignPlanNet[];
  openQuestions: string[];
} {
  const vinMin = Math.max(params.vout + 1.5, params.vinMin || 8);
  const vinMax = Math.max(vinMin + 2, params.vinMax || 30);
  const vout = Math.max(1.25, params.vout || 5);
  const iout = Math.max(0.1, params.iout || 1);
  const pkgPref = params.packagePreference || "SMD";
  const includeProtection = params.includeProtection !== false;
  const includeLed = params.includeLed !== false;
  const connSpec = resolvePlanConnectorSpec(params.connectorType, params.connectorPitchMm);
  const heatsinkReq = params.heatsinkRequirement;

  // Choose an ultra-common, low-cost, robust China/LCSC buck IC rated comfortably above VinMax
  const wantThroughHole = pkgPref === "THT";
  const icLower = (params.icChoice || "").toLowerCase();
  const isFixed5V = Math.abs(vout - 5) < 0.05;

  let icPart = isFixed5V ? "XL1509-5.0E1" : "XL1509-ADJE1";
  let icPkg = "SOIC-8";
  let icFootprint = "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm";
  let icSymbol = "Regulator_Switching:XL1509";
  let icLcsc = isFixed5V ? "C61063" : "C61064";
  let icUsd = "$0.22";
  let fSwKhz = 150;
  let icRating = "Vin 4.5-40V, 2A max switch, 150kHz";
  let adjustable = !isFixed5V;

  if (icLower.includes("lm2596") || wantThroughHole) {
    icPart = isFixed5V ? "LM2596S-5.0" : "LM2596S-ADJ";
    icPkg = wantThroughHole ? "TO-220-5" : "TO-263-5 (D2PAK)";
    icFootprint = wantThroughHole
      ? "Package_TO_SOT_THT:TO-220-5_Vertical"
      : "Package_TO_SOT_SMD:TO-263-5_TabPin3";
    icSymbol = "Regulator_Switching:LM2596";
    icLcsc = isFixed5V ? "C347420" : "C29781";
    icUsd = "$0.35";
    fSwKhz = 150;
    icRating = "Vin 4.5-40V, 3A max switch, 150kHz";
  } else if (icLower.includes("tps54302") || icLower.includes("tps54")) {
    icPart = "TPS54302DDCR";
    icPkg = "SOT-23-6";
    icFootprint = "Package_TO_SOT_SMD:SOT-23-6";
    icSymbol = "Regulator_Switching:Buck_IC";
    icLcsc = "C129127";
    icUsd = "$0.48";
    fSwKhz = 400;
    icRating = "Vin 4.5-28/30V sync buck, 3A, 400kHz";
    adjustable = true;
  } else if (icLower.includes("mp1584")) {
    icPart = "MP1584EN-LF-Z";
    icPkg = "SOIC-8E";
    icFootprint = "Package_SO:SOIC-8-1EP_3.9x4.9mm_P1.27mm_EP2.29x3mm";
    icSymbol = "Regulator_Switching:Buck_IC";
    icLcsc = "C14259";
    icUsd = "$0.34";
    fSwKhz = 500;
    icRating = "Vin 4.5-28V (note: tight at 30V!), 3A";
    adjustable = true;
  }

  // Real switching buck converter calculations
  const dMax = vout / vinMin;
  const dMin = vout / vinMax;
  const rippleRatio = 0.35; // 35% ripple current target for good efficiency & compact inductor
  const deltaIl = iout * rippleRatio;
  const iPeak = iout + deltaIl / 2;
  const lMinUh = ((vout * (vinMax - vout)) / (fSwKhz * 1000 * deltaIl * vinMax)) * 1e6;
  const lChosenUh = roundNiceInductorUh(lMinUh * 1.25); // 25% headroom
  const lIsatMin = Math.ceil(iPeak * 1.8 * 10) / 10;
  const cinVoltRating = roundNiceCapRatingV(vinMax);
  const coutVoltRating = vout <= 6 ? 16 : vout <= 12 ? 25 : 50;
  const diodeVrMin = Math.ceil(vinMax * 1.33);
  const diodePart = diodeVrMin <= 40 ? "SS34 (40V 3A)" : "SS36 (60V 3A)";
  const diodeLcsc = diodeVrMin <= 40 ? "C8678" : "C65392";
  const fuseRatingA = Math.max(1.5, Math.ceil((vout * iout / (vinMin * 0.82)) * 2.2 * 2) / 2);
  const tvsPart = vinMax <= 30 ? "SMBJ33A (33V standoff)" : "SMBJ40A (40V standoff)";
  const tvsLcsc = vinMax <= 30 ? "C111013" : "C113517";
  const pOut = vout * iout;
  const effEst = 84;
  const pLoss = pOut * (100 / effEst - 1);
  const ledR = Math.round(((vout - 2.0) / 0.005) / 100) * 100 || 1000;

  // Feedback resistors if adjustable (Vref = 1.23V typical for XL1509/LM2596)
  const rBotK = 1.0;
  const rTopK = Math.max(1, Math.round(rBotK * (vout / 1.23 - 1) * 10) / 10);

  const calculations: DesignPlanCalculation[] = [
    {
      label: "Duty Cycle Range (D)",
      formula: `D = Vout / Vin (${vout}V / ${vinMin}..${vinMax}V)`,
      result: `${Math.round(dMin * 100)}% to ${Math.round(dMax * 100)}%`,
      marginNote: `Headroom at ${vinMin}V min input (${(vinMin - vout).toFixed(1)}V drop)`,
    },
    {
      label: "Inductor Value (L)",
      formula: `L >= Vout*(VinMax-Vout)/(f*dI*VinMax), f=${fSwKhz}kHz, dI=${deltaIl.toFixed(2)}A`,
      result: `Min ${lMinUh.toFixed(1)}uH -> Select ${lChosenUh}uH`,
      marginNote: `Isat >= ${lIsatMin.toFixed(1)}A (Ipeak=${iPeak.toFixed(2)}A + 80% margin)`,
    },
    {
      label: "Input Bulk Capacitor (C1)",
      formula: `Vrated >= 1.5 x ${vinMax}V = ${(vinMax * 1.5).toFixed(0)}V`,
      result: `100uF / ${cinVoltRating}V Low-ESR + 100nF ceramic`,
      marginNote: `${Math.round((cinVoltRating / vinMax - 1) * 100)}% voltage derating margin`,
    },
    {
      label: "Catch Schottky Diode (D2)",
      formula: `Vr >= 1.33 x ${vinMax}V, If >= 2 x ${iout}A`,
      result: diodePart,
      marginNote: `Low Vf (~0.45V), low reverse recovery loss`,
    },
    {
      label: "Output Filter Cap (C3/C4)",
      formula: `Vrated >= 2.5 x ${vout}V, low ESR for <50mV ripple`,
      result: `220uF / ${coutVoltRating}V Low-ESR + 100nF ceramic`,
      marginNote: `Suppresses switching ripple & load transients`,
    },
    {
      label: "Thermal & Efficiency Est.",
      formula: `Pout = ${pOut.toFixed(1)}W at ~${effEst}% est. efficiency`,
      result: `Ploss ~ ${pLoss.toFixed(2)}W total`,
      marginNote: `Safe without external heatsink using copper pour`,
    },
  ];

  const parts: DesignPlanPart[] = [];
  parts.push({
    ref: "J1",
    name: `DC Power Input (${connSpec.label})`,
    partNumber: connSpec.partNumber,
    value: `VIN_${vinMin}-${vinMax}V`,
    package: connSpec.pkg,
    footprint: connSpec.footprint,
    kicadSymbol: connSpec.kicadSymbol,
    ratings: connSpec.ratings,
    deratingMargin: ">3x voltage & current margin",
    chinaSource: "LCSC / JLCPCB Basic",
    lcscPart: connSpec.lcscPart,
    approxUsd: connSpec.approxUsd,
    purpose: `Main ${vinMin}V-${vinMax}V DC input (${connSpec.pitchMm}mm pitch)`,
    role: "input_conn",
  });

  if (includeProtection) {
    parts.push({
      ref: "F1",
      name: "Input Resettable Polyfuse",
      partNumber: `PPTC ${fuseRatingA}A 36V`,
      value: `${fuseRatingA}A_PTC`,
      package: wantThroughHole ? "THT Radial" : "SMD 1812",
      footprint: wantThroughHole
        ? "Fuse:Fuse_Bourns_MF-R050"
        : "Fuse:Fuse_1812_4532Metric",
      kicadSymbol: "Device:Fuse",
      ratings: `36V max, ${fuseRatingA}A hold / ${(fuseRatingA * 2).toFixed(1)}A trip`,
      deratingMargin: `Protects input against shorts & surges`,
      chinaSource: "LCSC / China",
      lcscPart: "C70072",
      approxUsd: "$0.07",
      purpose: "Overcurrent & short-circuit input protection",
      role: "fuse",
    });

    parts.push({
      ref: "D1",
      name: "Input TVS Surge Diode",
      partNumber: tvsPart.split(" ")[0],
      value: tvsPart.split(" ")[0],
      package: "SMB (DO-214AA)",
      footprint: "Diode_SMD:D_SMB",
      kicadSymbol: "Device:D_TVS",
      ratings: "33V standoff, 600W peak pulse",
      deratingMargin: "Clamps >33V automotive/supply spikes",
      chinaSource: "LCSC / JLCPCB",
      lcscPart: tvsLcsc,
      approxUsd: "$0.06",
      purpose: "Transient overvoltage & reverse surge clamp",
      role: "tvs",
    });
  }

  parts.push({
    ref: "C1",
    name: "Input Bulk Electrolytic Cap",
    partNumber: `100uF ${cinVoltRating}V Low-ESR`,
    value: `100uF_${cinVoltRating}V`,
    package: wantThroughHole ? "Radial D8x11mm" : "SMD 8x10.2mm",
    footprint: wantThroughHole
      ? "Capacitor_THT:CP_Radial_D8.0mm_P3.50mm"
      : "Capacitor_SMD:CP_Elec_8x10",
    kicadSymbol: "Device:C_Polarized",
    ratings: `${cinVoltRating}V DC, 105 degC, low ESR`,
    deratingMargin: `${cinVoltRating}V vs ${vinMax}V max (+${Math.round((cinVoltRating / vinMax - 1) * 100)}%)`,
    chinaSource: "LCSC (Changzhou / Lelon)",
    lcscPart: "C72500",
    approxUsd: "$0.09",
    purpose: "Input bulk energy storage & ripple bypass",
    role: "input_cap_bulk",
  });

  parts.push({
    ref: "C2",
    name: "Input HF Ceramic Bypass",
    partNumber: `100nF ${cinVoltRating}V X7R`,
    value: `100nF_${cinVoltRating}V`,
    package: wantThroughHole ? "Radial 5mm" : "SMD 0805",
    footprint: wantThroughHole
      ? "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm"
      : "Capacitor_SMD:C_0805_2012Metric",
    kicadSymbol: "Device:C",
    ratings: `${cinVoltRating}V X7R MLCC`,
    deratingMargin: "Place right next to U1 VIN & GND",
    chinaSource: "LCSC Basic (Samsung/Yageo)",
    lcscPart: "C49678",
    approxUsd: "$0.01",
    purpose: "High-frequency switching noise decoupling",
    role: "input_cap_ceramic",
  });

  parts.push({
    ref: "U1",
    name: "Buck Switching Regulator IC",
    partNumber: icPart,
    value: icPart,
    package: icPkg,
    footprint: icFootprint,
    kicadSymbol: icSymbol,
    ratings: icRating,
    deratingMargin: `40V max vs ${vinMax}V input (+33%); 2-3A vs ${iout}A load`,
    chinaSource: "LCSC / XLSemi China (high stock)",
    lcscPart: icLcsc,
    approxUsd: icUsd,
    purpose: `Step-down ${vinMin}-${vinMax}V to ${vout}V ${iout}A`,
    role: "buck_ic",
  });

  parts.push({
    ref: "D2",
    name: "Catch Schottky Diode",
    partNumber: diodePart.split(" ")[0],
    value: diodePart.split(" ")[0],
    package: wantThroughHole ? "DO-201AD (1N5824)" : "SMA/SMC (DO-214AB)",
    footprint: wantThroughHole
      ? "Diode_THT:D_DO-201AD_P15.24mm_Horizontal"
      : "Diode_SMD:D_SMC",
    kicadSymbol: "Device:D_Schottky",
    ratings: `${diodeVrMin <= 40 ? "40V" : "60V"} reverse, 3A avg`,
    deratingMargin: `3x output current margin, low Vf`,
    chinaSource: "LCSC Basic",
    lcscPart: diodeLcsc,
    approxUsd: "$0.04",
    purpose: "Freewheeling path during switch off-time",
    role: "diode_catch",
  });

  parts.push({
    ref: "L1",
    name: "Shielded Power Inductor",
    partNumber: `CDRH127-${lChosenUh}uH 3A`,
    value: `${lChosenUh}uH_3A`,
    package: wantThroughHole ? "THT Toroid/Radial" : "SMD 12x12x6mm",
    footprint: wantThroughHole
      ? "Inductor_THT:L_Radial_D10.0mm_P5.00mm"
      : "Inductor_SMD:L_12x12mm_H6mm",
    kicadSymbol: "Device:L",
    ratings: `${lChosenUh}uH, Isat >= 3.0A, DCR < 0.08 Ohm`,
    deratingMargin: `Isat 3A vs ${iPeak.toFixed(2)}A peak (+${Math.round((3 / iPeak - 1) * 100)}%)`,
    chinaSource: "LCSC (Sunlord / Cyntec / Mingda)",
    lcscPart: "C167220",
    approxUsd: "$0.19",
    purpose: "Main energy transfer & current smoothing",
    role: "inductor",
  });

  if (adjustable) {
    parts.push({
      ref: "R1",
      name: "Feedback Upper Resistor",
      partNumber: `${rTopK}k 1% 0805`,
      value: `${rTopK}k`,
      package: wantThroughHole ? "Axial 1/4W" : "SMD 0805",
      footprint: wantThroughHole
        ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
        : "Resistor_SMD:R_0805_2012Metric",
      kicadSymbol: "Device:R",
      ratings: "1% tolerance, 1/8W",
      deratingMargin: `Sets Vout = 1.23*(1 + R1/R2) = ${vout}V`,
      chinaSource: "LCSC Basic",
      lcscPart: "C17414",
      approxUsd: "$0.01",
      purpose: "Feedback voltage divider (top)",
      role: "feedback_r_top",
    });
    parts.push({
      ref: "R2",
      name: "Feedback Lower Resistor",
      partNumber: `1.0k 1% 0805`,
      value: `1k`,
      package: wantThroughHole ? "Axial 1/4W" : "SMD 0805",
      footprint: wantThroughHole
        ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
        : "Resistor_SMD:R_0805_2012Metric",
      kicadSymbol: "Device:R",
      ratings: "1% tolerance, 1/8W",
      deratingMargin: "1% accuracy for tight output voltage",
      chinaSource: "LCSC Basic",
      lcscPart: "C17513",
      approxUsd: "$0.01",
      purpose: "Feedback voltage divider (bottom)",
      role: "feedback_r_bot",
    });
  }

  parts.push({
    ref: "C3",
    name: "Output Bulk Electrolytic Cap",
    partNumber: `220uF ${coutVoltRating}V Low-ESR`,
    value: `220uF_${coutVoltRating}V`,
    package: wantThroughHole ? "Radial D8x11mm" : "SMD 6.3x7.7mm",
    footprint: wantThroughHole
      ? "Capacitor_THT:CP_Radial_D8.0mm_P3.50mm"
      : "Capacitor_SMD:CP_Elec_6.3x7.7",
    kicadSymbol: "Device:C_Polarized",
    ratings: `${coutVoltRating}V DC, Low-ESR, 105 degC`,
    deratingMargin: `${coutVoltRating}V vs ${vout}V output (>3x margin)`,
    chinaSource: "LCSC China",
    lcscPart: "C134791",
    approxUsd: "$0.07",
    purpose: "Output voltage smoothing & load transient buffer",
    role: "output_cap_bulk",
  });

  parts.push({
    ref: "C4",
    name: "Output HF Ceramic Cap",
    partNumber: `100nF 25V X7R`,
    value: "100nF_25V",
    package: wantThroughHole ? "Radial 5mm" : "SMD 0805",
    footprint: wantThroughHole
      ? "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm"
      : "Capacitor_SMD:C_0805_2012Metric",
    kicadSymbol: "Device:C",
    ratings: "25V X7R MLCC",
    deratingMargin: "Filters high-frequency switching spikes",
    chinaSource: "LCSC Basic",
    lcscPart: "C49678",
    approxUsd: "$0.01",
    purpose: "Output HF noise bypass",
    role: "output_cap_ceramic",
  });

  if (includeLed) {
    parts.push({
      ref: adjustable ? "R3" : "R1",
      name: "Power LED Resistor",
      partNumber: `${ledR}R 0805`,
      value: `${ledR}R`,
      package: wantThroughHole ? "Axial 1/4W" : "SMD 0805",
      footprint: wantThroughHole
        ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
        : "Resistor_SMD:R_0805_2012Metric",
      kicadSymbol: "Device:R",
      ratings: "1/8W, limits LED current to ~3-5mA",
      deratingMargin: "Minimal standby power draw",
      chinaSource: "LCSC Basic",
      lcscPart: "C17513",
      approxUsd: "$0.01",
      purpose: "Current limit for power-good LED",
      role: "led_resistor",
    });

    parts.push({
      ref: "D3",
      name: "Output Power LED",
      partNumber: "LED Green 0805",
      value: "PWR_LED_GRN",
      package: wantThroughHole ? "3mm THT LED" : "SMD 0805",
      footprint: wantThroughHole
        ? "LED_THT:LED_D3.0mm"
        : "LED_SMD:LED_0805_2012Metric",
      kicadSymbol: "Device:LED",
      ratings: "Vf ~2.0V, 20mA max (driven at 4mA)",
      deratingMargin: "Long-life indicator",
      chinaSource: "LCSC Basic",
      lcscPart: "C2297",
      approxUsd: "$0.01",
      purpose: `Visual ${vout}V output rail indicator`,
      role: "status_led",
    });
  }

  parts.push({
    ref: "J2",
    name: `Regulated Output (${connSpec.label})`,
    partNumber: connSpec.partNumber,
    value: `VOUT_${vout}V_${iout}A`,
    package: connSpec.pkg,
    footprint: connSpec.footprint,
    kicadSymbol: connSpec.kicadSymbol,
    ratings: connSpec.ratings,
    deratingMargin: ">3x current margin",
    chinaSource: "LCSC / JLCPCB Basic",
    lcscPart: connSpec.lcscPart,
    approxUsd: connSpec.approxUsd,
    purpose: `Regulated ${vout}V / ${iout}A output (${connSpec.pitchMm}mm pitch)`,
    role: "output_conn",
  });

  if (heatsinkReq === "builtin_heatsink" || heatsinkReq === "external_to220") {
    parts.push({
      ref: "HS1",
      name: heatsinkReq === "external_to220" ? "TO-220 Clip-On Aluminum Heatsink" : "Built-In Finned SMD/Board Heatsink",
      partNumber: heatsinkReq === "external_to220" ? "HS-TO220-15x10x20" : "HS-ALU-14x14x8",
      value: "HEATSINK_ALU",
      package: heatsinkReq === "external_to220" ? "Heatsink TO-220 15x10mm" : "Heatsink 14x14mm",
      footprint:
        heatsinkReq === "external_to220"
          ? "Heatsink:Heatsink_Fischer_SK104-STC-STIC_35x13mm_2xDrill2.5mm"
          : "Heatsink:Heatsink_14x14mm_ThermalPad",
      kicadSymbol: "Mechanical:Heatsink",
      ratings: "Anodized aluminum, Rth ~14 C/W",
      deratingMargin: "Thermal dissipation margin for continuous load",
      chinaSource: "LCSC / China",
      lcscPart: "C2891704",
      approxUsd: "$0.18",
      purpose: "Dedicated thermal dissipation for regulator IC",
      role: "generic",
    });
  }

  const ledResRef = adjustable ? "R3" : "R1";
  const nets: DesignPlanNet[] = [
    ...(includeProtection
      ? [
          {
            name: "+VIN_RAW",
            description: `Unprotected ${vinMin}-${vinMax}V input to fuse`,
            connections: [
              { ref: "J1", pin: "1" },
              { ref: "F1", pin: "1" },
            ],
          },
          {
            name: "+VIN_PROT",
            description: "Protected input power rail feeding buck IC",
            connections: [
              { ref: "F1", pin: "2" },
              { ref: "D1", pin: "1" },
              { ref: "C1", pin: "1" },
              { ref: "C2", pin: "1" },
              { ref: "U1", pin: "1" },
            ],
          },
        ]
      : [
          {
            name: "+VIN",
            description: `${vinMin}-${vinMax}V input rail feeding buck IC`,
            connections: [
              { ref: "J1", pin: "1" },
              { ref: "C1", pin: "1" },
              { ref: "C2", pin: "1" },
              { ref: "U1", pin: "1" },
            ],
          },
        ]),
    {
      name: "SW",
      description: `High-speed ${fSwKhz}kHz switch node (keep PCB trace short & wide)`,
      connections: [
        { ref: "U1", pin: "2" },
        { ref: "D2", pin: "1" },
        { ref: "L1", pin: "1" },
      ],
    },
    ...(adjustable
      ? [
          {
            name: "FB",
            description: "Feedback voltage divider node to U1 FB pin",
            connections: [
              { ref: "U1", pin: "4" },
              { ref: "R1", pin: "2" },
              { ref: "R2", pin: "1" },
            ],
          },
        ]
      : []),
    {
      name: `+${vout}V_OUT`,
      description: `Regulated ${vout}V / ${iout}A output bus`,
      connections: [
        { ref: "L1", pin: "2" },
        ...(adjustable ? [{ ref: "R1", pin: "1" }] : [{ ref: "U1", pin: "4" }]),
        { ref: "C3", pin: "1" },
        { ref: "C4", pin: "1" },
        ...(includeLed ? [{ ref: ledResRef, pin: "1" }] : []),
        { ref: "J2", pin: "1" },
      ],
    },
    ...(includeLed
      ? [
          {
            name: "LED_A",
            description: "Power LED anode via current-limit resistor",
            connections: [
              { ref: ledResRef, pin: "2" },
              { ref: "D3", pin: "2" },
            ],
          },
        ]
      : []),
    {
      name: "GND",
      description: "Common power ground plane (star/solid pour)",
      connections: [
        { ref: "J1", pin: "2" },
        ...(includeProtection ? [{ ref: "D1", pin: "2" }] : []),
        { ref: "C1", pin: "2" },
        { ref: "C2", pin: "2" },
        { ref: "U1", pin: "3" },
        { ref: "U1", pin: "5" },
        { ref: "D2", pin: "2" },
        ...(adjustable ? [{ ref: "R2", pin: "2" }] : []),
        { ref: "C3", pin: "2" },
        { ref: "C4", pin: "2" },
        ...(includeLed ? [{ ref: "D3", pin: "1" }] : []),
        { ref: "J2", pin: "2" },
      ],
    },
  ];

  const openQuestions: string[] = [
    `Package style: Currently planned as ${pkgPref} (low-cost LCSC/JLCPCB assembly). Do you prefer SMD or through-hole for hand-soldering the prototype?`,
    `Buck IC choice: ${icPart} (${icLcsc}, ~${icUsd}, rated to 40V / 2-3A) gives strong 30V headroom. Happy with ${icPart}, or prefer LM2596S-5.0?`,
    includeProtection
      ? `Input protection: Included a ${fuseRatingA}A resettable polyfuse (F1) and 33V TVS clamp (D1). Should we also add a series reverse-polarity Schottky diode?`
      : `Input protection: Currently omitted. Would you like to add a resettable fuse and 33V TVS surge clamp for robustness?`,
  ];

  return {
    topology: `Non-Synchronous Buck DC-DC Converter (${icPart})`,
    summary: `Low-cost, robust ${vinMin}V-${vinMax}V input to ${vout}V ${iout}A output buck converter using ${icPart} (${pkgPref}, ${connSpec.label}, China/LCSC high-stock parts, ~${effEst}% est. efficiency).`,
    specs: {
      inputVoltageMinV: vinMin,
      inputVoltageMaxV: vinMax,
      outputVoltageV: vout,
      outputCurrentA: iout,
      switchingFreqKhz: fSwKhz,
      targetEfficiencyPct: effEst,
      packagePreference: pkgPref,
      connectorType: params.connectorType ? connSpec.typeKey : undefined,
      connectorPitchMm: params.connectorPitchMm ?? (params.connectorType ? connSpec.pitchMm : undefined),
      heatsinkRequirement: heatsinkReq,
      boardConstraints: params.boardConstraints,
      protectionSummary: includeProtection
        ? `${fuseRatingA}A PTC Polyfuse + ${tvsPart} + ${cinVoltRating}V derated input caps`
        : `${cinVoltRating}V derated input caps`,
      notes: [
        "All parts selected for high stock & low cost on LCSC / JLCPCB China.",
        "Minimum 33-50% voltage derating and >=80% inductor saturation current headroom.",
        "Keep SW node trace short and wide; place C2 (100nF) within 2mm of U1 VIN/GND.",
        ...(heatsinkReq
          ? [`Thermal management: ${heatsinkReq.replace(/_/g, " ")}.`]
          : []),
        ...(params.boardConstraints
          ? [`Board constraints: ${params.boardConstraints}.`]
          : []),
      ],
    },
    calculations,
    parts,
    nets,
    openQuestions,
  };
}

// ---------------------------------------------------------------------------
// Live Web Research Helper (LCSC / China Parts & KiCad Library Verification)
// ---------------------------------------------------------------------------
async function enrichWithWebResearch(
  ai: GoogleGenAI | null,
  queryContext: string
): Promise<{
  notes: string[];
  sources: Array<{ title: string; url: string }>;
}> {
  if (!ai || !process.env.GEMINI_API_KEY) {
    return { notes: [], sources: [] };
  }
  try {
    const interaction = await ai.interactions.create({
      model: "gemini-helium",
      input: [
        `You are a senior hardware engineer sourcing low-cost, high-availability China / LCSC / JLCPCB parts for a robust prototype.`,
        `Design brief: ${queryContext}`,
        `Search the web to verify real LCSC part availability, approximate China unit prices, key max voltage/current ratings, and KiCad standard library availability.`,
        `Return 3 concise, factual bullet points (plain text, 1 line each) with exact part numbers, ratings, and approx USD prices.`,
      ].join("\n"),
      tools: [{ type: "google_search" }],
      store: false,
    });

    const sources: Array<{ title: string; url: string }> = [];
    const seen = new Set<string>();
    for (const step of interaction.steps ?? []) {
      if (step.type === "model_output") {
        for (const block of step.content ?? []) {
          if (block.type === "text") {
            for (const ann of block.annotations ?? []) {
              if (
                ann.type === "url_citation" &&
                typeof ann.url === "string" &&
                /^https?:\/\//i.test(ann.url) &&
                !seen.has(ann.url)
              ) {
                seen.add(ann.url);
                sources.push({
                  url: ann.url,
                  title: ann.title || new URL(ann.url).hostname,
                });
              }
            }
          }
        }
      }
    }

    const lines = (interaction.output_text || "")
      .split(/\r?\n/)
      .map((l) => l.replace(/^[\s\-*•\d.)]+/, "").trim())
      .filter((l) => l.length > 12)
      .slice(0, 3);

    return { notes: lines, sources: sources.slice(0, 5) };
  } catch {
    return { notes: [], sources: [] };
  }
}

// ---------------------------------------------------------------------------
// Multi-Page Native Vector PDF Generator (Page 1: Specs+Calcs+Parts, Page 2: A4 Concept Schematic)
// ---------------------------------------------------------------------------
function drawPdfLine(
  page: PDFPage,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness = 1.2,
  color = rgb(0.08, 0.25, 0.48)
) {
  page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color });
}

function drawPdfDot(page: PDFPage, x: number, y: number, r = 2.6, color = rgb(0.08, 0.25, 0.48)) {
  page.drawCircle({ x, y, size: r, color });
}

function drawPdfGnd(page: PDFPage, x: number, y: number) {
  const c = rgb(0.12, 0.35, 0.22);
  drawPdfLine(page, x, y, x, y - 10, 1.2, c);
  drawPdfLine(page, x - 9, y - 10, x + 9, y - 10, 1.5, c);
  drawPdfLine(page, x - 6, y - 13.5, x + 6, y - 13.5, 1.2, c);
  drawPdfLine(page, x - 2.5, y - 17, x + 2.5, y - 17, 1.0, c);
}

function drawPdfCapV(
  page: PDFPage,
  x: number,
  yTop: number,
  yBot: number,
  ref: string,
  val: string,
  polar: boolean,
  fontBold: PDFFont,
  fontReg: PDFFont
) {
  const mid = (yTop + yBot) / 2;
  const col = rgb(0.08, 0.25, 0.48);
  drawPdfLine(page, x, yTop, x, mid + 4, 1.2, col);
  drawPdfLine(page, x - 9, mid + 4, x + 9, mid + 4, 1.8, col);
  drawPdfLine(page, x - 9, mid - 4, x + 9, mid - 4, 1.8, col);
  drawPdfLine(page, x, mid - 4, x, yBot, 1.2, col);
  if (polar) {
    page.drawText("+", {
      x: x - 12,
      y: mid + 6,
      size: 8,
      font: fontBold,
      color: rgb(0.75, 0.15, 0.12),
    });
  }
  page.drawText(safePdfText(ref), {
    x: x + 11,
    y: mid + 2,
    size: 7.5,
    font: fontBold,
    color: rgb(0.07, 0.12, 0.2),
  });
  page.drawText(safePdfText(val.slice(0, 11)), {
    x: x + 11,
    y: mid - 7,
    size: 6.5,
    font: fontReg,
    color: rgb(0.28, 0.36, 0.45),
  });
}

function drawPdfResistorV(
  page: PDFPage,
  x: number,
  yTop: number,
  yBot: number,
  ref: string,
  val: string,
  fontBold: PDFFont,
  fontReg: PDFFont
) {
  const mid = (yTop + yBot) / 2;
  const col = rgb(0.08, 0.25, 0.48);
  drawPdfLine(page, x, yTop, x, mid + 13, 1.2, col);
  page.drawRectangle({
    x: x - 5,
    y: mid - 13,
    width: 10,
    height: 26,
    borderWidth: 1.2,
    borderColor: col,
    color: rgb(0.97, 0.98, 1),
  });
  drawPdfLine(page, x, mid - 13, x, yBot, 1.2, col);
  page.drawText(safePdfText(ref), {
    x: x + 8,
    y: mid + 2,
    size: 7.5,
    font: fontBold,
    color: rgb(0.07, 0.12, 0.2),
  });
  page.drawText(safePdfText(val.slice(0, 10)), {
    x: x + 8,
    y: mid - 7,
    size: 6.5,
    font: fontReg,
    color: rgb(0.28, 0.36, 0.45),
  });
}

function drawPdfDiodeV(
  page: PDFPage,
  x: number,
  yTop: number,
  yBot: number,
  pointUp: boolean,
  ref: string,
  val: string,
  isSchottky: boolean,
  isLed: boolean,
  fontBold: PDFFont,
  fontReg: PDFFont
) {
  const mid = (yTop + yBot) / 2;
  const col = rgb(0.08, 0.25, 0.48);
  drawPdfLine(page, x, yTop, x, mid + 8, 1.2, col);
  drawPdfLine(page, x, mid - 8, x, yBot, 1.2, col);
  if (pointUp) {
    // Cathode bar at top, anode triangle pointing up
    drawPdfLine(page, x - 8, mid + 8, x + 8, mid + 8, 1.8, col);
    drawPdfLine(page, x - 8, mid - 7, x + 8, mid - 7, 1.2, col);
    drawPdfLine(page, x - 8, mid - 7, x, mid + 8, 1.2, col);
    drawPdfLine(page, x + 8, mid - 7, x, mid + 8, 1.2, col);
    if (isSchottky) {
      drawPdfLine(page, x - 8, mid + 8, x - 8, mid + 4, 1.4, col);
      drawPdfLine(page, x + 8, mid + 8, x + 8, mid + 11, 1.4, col);
    }
  } else {
    // Anode at top, cathode bar at bottom
    drawPdfLine(page, x - 8, mid - 8, x + 8, mid - 8, 1.8, col);
    drawPdfLine(page, x - 8, mid + 7, x + 8, mid + 7, 1.2, col);
    drawPdfLine(page, x - 8, mid + 7, x, mid - 8, 1.2, col);
    drawPdfLine(page, x + 8, mid + 7, x, mid - 8, 1.2, col);
    if (isLed) {
      const lc = rgb(0.1, 0.55, 0.25);
      drawPdfLine(page, x + 10, mid + 2, x + 17, mid + 8, 1.0, lc);
      drawPdfLine(page, x + 10, mid - 4, x + 17, mid + 2, 1.0, lc);
    }
  }
  const labelX = x + (isLed ? 20 : 12);
  page.drawText(safePdfText(ref), {
    x: labelX,
    y: mid + 2,
    size: 7.5,
    font: fontBold,
    color: rgb(0.07, 0.12, 0.2),
  });
  page.drawText(safePdfText(val.slice(0, 12)), {
    x: labelX,
    y: mid - 7,
    size: 6.5,
    font: fontReg,
    color: rgb(0.28, 0.36, 0.45),
  });
}

function drawPdfInductorH(
  page: PDFPage,
  x1: number,
  x2: number,
  y: number,
  ref: string,
  val: string,
  fontBold: PDFFont,
  fontReg: PDFFont
) {
  const col = rgb(0.08, 0.25, 0.48);
  const midX = (x1 + x2) / 2;
  const startCoil = midX - 24;
  drawPdfLine(page, x1, y, startCoil, y, 1.3, col);
  drawPdfLine(page, startCoil + 48, y, x2, y, 1.3, col);
  // 4 semi-circular coil humps drawn cleanly with short segments
  for (let hump = 0; hump < 4; hump++) {
    const cx = startCoil + 6 + hump * 12;
    const r = 6;
    for (let s = 0; s < 8; s++) {
      const a1 = Math.PI - (s / 8) * Math.PI;
      const a2 = Math.PI - ((s + 1) / 8) * Math.PI;
      drawPdfLine(
        page,
        cx + Math.cos(a1) * r,
        y + Math.sin(a1) * r,
        cx + Math.cos(a2) * r,
        y + Math.sin(a2) * r,
        1.4,
        col
      );
    }
  }
  page.drawText(safePdfText(ref), {
    x: midX - 8,
    y: y + 12,
    size: 8,
    font: fontBold,
    color: rgb(0.07, 0.12, 0.2),
  });
  page.drawText(safePdfText(val), {
    x: midX - 16,
    y: y - 13,
    size: 7,
    font: fontReg,
    color: rgb(0.28, 0.36, 0.45),
  });
}

export async function generateDesignPlanPdf(
  plan: EngineeringDesignPlan
): Promise<string> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(`${plan.title} — Engineering Design Plan`);
  pdfDoc.setAuthor("Maverick Engineering Assistant");

  const fontReg = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);

  // A4 Landscape: 841.89 x 595.28 pt
  const W = 842;
  const H = 595;

  // =========================================================================
  // PAGE 1: SPECIFICATIONS, ENGINEERING CALCULATIONS & INITIAL PARTS LIST
  // =========================================================================
  const p1 = pdfDoc.addPage([W, H]);

  // Subtle light blueprint background + outer border
  p1.drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(0.985, 0.99, 0.996) });
  p1.drawRectangle({
    x: 18,
    y: 18,
    width: W - 36,
    height: H - 36,
    borderWidth: 1.2,
    borderColor: rgb(0.12, 0.28, 0.48),
  });

  // Top Header Bar
  p1.drawRectangle({ x: 18, y: H - 72, width: W - 36, height: 54, color: rgb(0.06, 0.14, 0.26) });
  p1.drawText(safePdfText(plan.title.toUpperCase()), {
    x: 32,
    y: H - 42,
    size: 16,
    font: fontBold,
    color: rgb(0.95, 0.98, 1),
  });
  p1.drawText(
    safePdfText(
      `ENGINEERING DESIGN PLAN  |  ${plan.topology}  |  REV ${plan.revision}  |  ${new Date(plan.updatedAt).toISOString().slice(0, 10)}`
    ),
    {
      x: 32,
      y: H - 60,
      size: 8.5,
      font: fontMono,
      color: rgb(0.56, 0.82, 0.97),
    }
  );

  // Status Pill
  const statusLabel =
    plan.status === "approved"
      ? "APPROVED FOR KICAD"
      : plan.status === "built_in_kicad"
      ? "BUILT IN KICAD"
      : "DRAFT PLAN - FOR REVIEW";
  const statusColor =
    plan.status === "draft" ? rgb(0.85, 0.55, 0.08) : rgb(0.08, 0.55, 0.34);
  p1.drawRectangle({ x: W - 186, y: H - 56, width: 154, height: 22, color: statusColor });
  p1.drawText(statusLabel, {
    x: W - 178,
    y: H - 48,
    size: 8,
    font: fontBold,
    color: rgb(1, 1, 1),
  });

  // Specs Summary Bar
  let y = H - 96;
  p1.drawRectangle({
    x: 28,
    y: y - 24,
    width: W - 56,
    height: 36,
    color: rgb(0.92, 0.95, 0.99),
    borderWidth: 0.7,
    borderColor: rgb(0.72, 0.82, 0.92),
  });
  const isCustomPlan =
    plan.circuitKind === "custom_circuit" || !plan.parts.some((p) => p.role === "buck_ic");
  const specText = [
    isCustomPlan && plan.specs.electricalSpecsSummary
      ? `SPEC: ${plan.specs.electricalSpecsSummary}`
      : "",
    !isCustomPlan && plan.specs.inputVoltageMinV != null && plan.specs.inputVoltageMaxV != null
      ? `INPUT: ${plan.specs.inputVoltageMinV}V - ${plan.specs.inputVoltageMaxV}V DC`
      : "",
    !isCustomPlan && plan.specs.outputVoltageV != null
      ? `OUTPUT: ${plan.specs.outputVoltageV}V DC / ${plan.specs.outputCurrentA ?? 1}A`
      : "",
    plan.specs.switchingFreqKhz ? `F_SW: ${plan.specs.switchingFreqKhz}kHz` : "",
    `PACKAGE: ${plan.specs.packagePreference}`,
    `PROTECTION: ${plan.specs.protectionSummary}`,
  ]
    .filter(Boolean)
    .join("   |   ");
  p1.drawText(truncateText(specText, fontBold, 8.5, W - 76), {
    x: 38,
    y: y - 4,
    size: 8.5,
    font: fontBold,
    color: rgb(0.07, 0.18, 0.34),
  });
  p1.drawText(truncateText(plan.summary, fontReg, 8, W - 76), {
    x: 38,
    y: y - 17,
    size: 8,
    font: fontReg,
    color: rgb(0.22, 0.3, 0.4),
  });

  // Section 1: Engineering Calculations Table
  y -= 42;
  p1.drawText("1. ENGINEERING CALCULATIONS & DERATING MARGINS", {
    x: 28,
    y,
    size: 9.5,
    font: fontBold,
    color: rgb(0.07, 0.2, 0.38),
  });
  y -= 14;
  p1.drawRectangle({ x: 28, y: y - 4, width: W - 56, height: 15, color: rgb(0.11, 0.24, 0.42) });
  p1.drawText("PARAMETER", { x: 34, y: y, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("FORMULA / BASIS", { x: 175, y: y, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("CALCULATED / SELECTED", { x: 425, y: y, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("SAFETY & DERATING MARGIN", { x: 600, y: y, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
  y -= 16;

  plan.calculations.slice(0, 6).forEach((calc, idx) => {
    if (idx % 2 === 1) {
      p1.drawRectangle({ x: 28, y: y - 3, width: W - 56, height: 14, color: rgb(0.95, 0.97, 0.995) });
    }
    p1.drawText(truncateText(calc.label, fontBold, 7.5, 136), {
      x: 34,
      y,
      size: 7.5,
      font: fontBold,
      color: rgb(0.1, 0.16, 0.24),
    });
    p1.drawText(truncateText(calc.formula, fontReg, 7.2, 244), {
      x: 175,
      y,
      size: 7.2,
      font: fontReg,
      color: rgb(0.24, 0.3, 0.38),
    });
    p1.drawText(truncateText(calc.result, fontBold, 7.3, 168), {
      x: 425,
      y,
      size: 7.3,
      font: fontBold,
      color: rgb(0.06, 0.34, 0.22),
    });
    p1.drawText(truncateText(calc.marginNote, fontReg, 7.2, 208), {
      x: 600,
      y,
      size: 7.2,
      font: fontReg,
      color: rgb(0.24, 0.3, 0.38),
    });
    y -= 14;
  });

  // Section 2: Initial Schematic Parts List (NOT a procurement BOM yet)
  y -= 10;
  p1.drawText(
    "2. INITIAL SCHEMATIC PARTS LIST (LOW-COST CHINA / LCSC SOURCING - CONCEPT STAGE, NOT FINAL BOM)",
    {
      x: 28,
      y,
      size: 9.5,
      font: fontBold,
      color: rgb(0.07, 0.2, 0.38),
    }
  );
  y -= 14;
  p1.drawRectangle({ x: 28, y: y - 4, width: W - 56, height: 15, color: rgb(0.11, 0.24, 0.42) });
  p1.drawText("REF", { x: 33, y, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("PART / VALUE", { x: 64, y, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("PACKAGE", { x: 190, y, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("MAX RATINGS & DERATING", { x: 274, y, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("LCSC / USD", { x: 468, y, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("KICAD SYMBOL", { x: 546, y, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("FUNCTION", { x: 672, y, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
  y -= 15;

  plan.parts.slice(0, 14).forEach((part, idx) => {
    if (idx % 2 === 1) {
      p1.drawRectangle({ x: 28, y: y - 3, width: W - 56, height: 13.5, color: rgb(0.95, 0.97, 0.995) });
    }
    p1.drawText(safePdfText(part.ref), {
      x: 33,
      y,
      size: 7.3,
      font: fontBold,
      color: rgb(0.07, 0.22, 0.44),
    });
    p1.drawText(truncateText(part.partNumber || part.value, fontBold, 7.2, 122), {
      x: 64,
      y,
      size: 7.2,
      font: fontBold,
      color: rgb(0.1, 0.14, 0.2),
    });
    p1.drawText(truncateText(part.package, fontReg, 7, 80), {
      x: 190,
      y,
      size: 7,
      font: fontReg,
      color: rgb(0.24, 0.3, 0.38),
    });
    p1.drawText(truncateText(part.ratings, fontReg, 6.9, 188), {
      x: 274,
      y,
      size: 6.9,
      font: fontReg,
      color: rgb(0.2, 0.26, 0.34),
    });
    const lcscCol = [part.lcscPart, part.approxUsd].filter(Boolean).join(" / ") || "China";
    p1.drawText(truncateText(lcscCol, fontMono, 6.8, 74), {
      x: 468,
      y,
      size: 6.8,
      font: fontMono,
      color: rgb(0.08, 0.42, 0.26),
    });
    p1.drawText(truncateText(part.kicadSymbol, fontMono, 6.6, 122), {
      x: 546,
      y,
      size: 6.6,
      font: fontMono,
      color: rgb(0.22, 0.3, 0.4),
    });
    p1.drawText(truncateText(part.purpose, fontReg, 6.9, 138), {
      x: 672,
      y,
      size: 6.9,
      font: fontReg,
      color: rgb(0.24, 0.3, 0.38),
    });
    y -= 13.5;
  });

  // Section 3: Open Questions for Engineer Sign-off
  const qBoxTop = Math.min(y - 6, 118);
  p1.drawRectangle({
    x: 28,
    y: 28,
    width: W - 56,
    height: Math.max(66, qBoxTop - 28),
    color: rgb(1, 0.985, 0.94),
    borderWidth: 0.9,
    borderColor: rgb(0.84, 0.62, 0.2),
  });
  p1.drawText("3. QUESTIONS TO CONFIRM BEFORE MOVING TO KICAD SCHEMATIC", {
    x: 38,
    y: Math.max(82, qBoxTop - 13),
    size: 8.5,
    font: fontBold,
    color: rgb(0.55, 0.32, 0.04),
  });
  let qY = Math.max(68, qBoxTop - 27);
  plan.openQuestions.slice(0, 3).forEach((q, idx) => {
    const lines = wrapTextLines(`${idx + 1}. ${q}`, fontReg, 7.5, W - 80);
    for (const ln of lines.slice(0, 2)) {
      if (qY < 34) break;
      p1.drawText(ln, { x: 40, y: qY, size: 7.5, font: fontReg, color: rgb(0.22, 0.18, 0.12) });
      qY -= 11;
    }
  });

  // =========================================================================
  // PAGE 2: A4 CONCEPT SCHEMATIC DRAWING WITH FRAME, NETS & TITLE BLOCK
  // =========================================================================
  const p2 = pdfDoc.addPage([W, H]);
  p2.drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(0.995, 0.998, 1) });

  // Outer & Inner A4 Engineering Frame
  p2.drawRectangle({
    x: 16,
    y: 16,
    width: W - 32,
    height: H - 32,
    borderWidth: 1.5,
    borderColor: rgb(0.1, 0.24, 0.42),
  });
  p2.drawRectangle({
    x: 26,
    y: 26,
    width: W - 52,
    height: H - 52,
    borderWidth: 1.0,
    borderColor: rgb(0.14, 0.36, 0.6),
  });

  // Zone Grid Markers (1-6, A-D)
  for (let i = 0; i < 6; i++) {
    const zx = 92 + i * 132;
    p2.drawText(String(i + 1), { x: zx, y: H - 24, size: 7, font: fontMono, color: rgb(0.35, 0.48, 0.62) });
    p2.drawText(String(i + 1), { x: zx, y: 18, size: 7, font: fontMono, color: rgb(0.35, 0.48, 0.62) });
  }
  ["A", "B", "C", "D"].forEach((lbl, idx) => {
    const zy = H - 90 - idx * 135;
    p2.drawText(lbl, { x: 18.5, y: zy, size: 7, font: fontMono, color: rgb(0.35, 0.48, 0.62) });
    p2.drawText(lbl, { x: W - 23.5, y: zy, size: 7, font: fontMono, color: rgb(0.35, 0.48, 0.62) });
  });

  // Sheet Banner
  p2.drawText(safePdfText(`CONCEPT SCHEMATIC PLAN: ${plan.title}`), {
    x: 42,
    y: H - 46,
    size: 11,
    font: fontBold,
    color: rgb(0.08, 0.2, 0.38),
  });
  p2.drawText(
    safePdfText(
      `Review component values, protection stage, and net connections before Maverick builds the live KiCad schematic.`
    ),
    {
      x: 42,
      y: H - 59,
      size: 7.8,
      font: fontReg,
      color: rgb(0.32, 0.42, 0.54),
    }
  );

  // Draw Page 2 Concept Schematic: Buck Vector Diagram OR Dynamic Universal Architecture Sheet
  const byRole = (r: PlanPartRole) => plan.parts.find((p) => p.role === r);
  const yTopRail = 418;
  const yGndRail = 220;
  const wireCol = rgb(0.08, 0.28, 0.54);
  const powerCol = rgb(0.75, 0.14, 0.14);

  if (isCustomPlan) {
    // Dynamic 4-Zone Vector Architecture & Pinout Concept Schematic for ANY custom circuit
    const inputParts = plan.parts.filter(
      (p) =>
        p.role === "input_conn" ||
        p.role === "fuse" ||
        p.role === "tvs" ||
        p.role === "reverse_diode" ||
        (p.ref.startsWith("J") && p.role !== "output_conn" && !/out|load|spk|motor|relay/i.test(p.name + p.purpose))
    );
    const outputParts = plan.parts.filter(
      (p) =>
        !inputParts.includes(p) &&
        (p.role === "output_conn" ||
          p.ref.startsWith("K") ||
          (p.ref.startsWith("J") && /out|load|spk|motor|relay/i.test(p.name + p.purpose)))
    );
    const activeParts = plan.parts.filter(
      (p) =>
        !inputParts.includes(p) &&
        !outputParts.includes(p) &&
        (p.ref.startsWith("U") || p.ref.startsWith("Q") || p.ref.startsWith("Y"))
    );
    const supportParts = plan.parts.filter(
      (p) => !inputParts.includes(p) && !outputParts.includes(p) && !activeParts.includes(p)
    );

    const columns: Array<{
      title: string;
      x: number;
      w: number;
      accent: ReturnType<typeof rgb>;
      fill: ReturnType<typeof rgb>;
      items: DesignPlanPart[];
    }> = [
      {
        title: "1. INPUT & PROTECTION",
        x: 38,
        w: 162,
        accent: rgb(0.68, 0.16, 0.16),
        fill: rgb(0.99, 0.96, 0.96),
        items: inputParts,
      },
      {
        title: "2. CORE ICs / ACTIVE STAGES",
        x: 218,
        w: 222,
        accent: rgb(0.08, 0.28, 0.54),
        fill: rgb(0.94, 0.97, 1),
        items: activeParts,
      },
      {
        title: "3. PASSIVES & SUPPORT",
        x: 458,
        w: 170,
        accent: rgb(0.12, 0.42, 0.28),
        fill: rgb(0.95, 0.99, 0.96),
        items: supportParts,
      },
      {
        title: "4. OUTPUTS & ACTUATORS",
        x: 646,
        w: 160,
        accent: rgb(0.55, 0.32, 0.06),
        fill: rgb(0.99, 0.97, 0.92),
        items: outputParts,
      },
    ];

    // Draw stage-flow arrows between columns
    const arrowY = 344;
    for (let i = 0; i < columns.length - 1; i++) {
      const ax1 = columns[i].x + columns[i].w + 2;
      const ax2 = columns[i + 1].x - 3;
      drawPdfLine(p2, ax1, arrowY, ax2, arrowY, 1.6, wireCol);
      drawPdfLine(p2, ax2 - 5, arrowY + 4, ax2, arrowY, 1.4, wireCol);
      drawPdfLine(p2, ax2 - 5, arrowY - 4, ax2, arrowY, 1.4, wireCol);
    }

    const topY = 516;
    const botY = 170;
    const colH = topY - botY;

    for (const col of columns) {
      p2.drawRectangle({
        x: col.x,
        y: botY,
        width: col.w,
        height: colH,
        color: col.fill,
        borderWidth: 1.0,
        borderColor: col.accent,
      });
      p2.drawRectangle({
        x: col.x,
        y: topY - 19,
        width: col.w,
        height: 19,
        color: col.accent,
      });
      p2.drawText(safePdfText(col.title), {
        x: col.x + 6,
        y: topY - 13,
        size: 7.4,
        font: fontBold,
        color: rgb(1, 1, 1),
      });

      if (col.items.length === 0) {
        p2.drawText("(None in this stage)", {
          x: col.x + 8,
          y: topY - 38,
          size: 7,
          font: fontReg,
          color: rgb(0.45, 0.52, 0.6),
        });
        continue;
      }

      let cy = topY - 26;
      const maxCards = col.items.length > 9 ? 11 : col.items.length;
      const availH = colH - 28;
      const cardGap = 4;
      const cardH = Math.max(24, Math.min(58, Math.floor((availH - cardGap * maxCards) / Math.max(1, maxCards))));

      col.items.slice(0, maxCards).forEach((part) => {
        const boxY = cy - cardH;
        if (boxY < botY + 4) return;
        p2.drawRectangle({
          x: col.x + 5,
          y: boxY,
          width: col.w - 10,
          height: cardH,
          color: rgb(1, 1, 1),
          borderWidth: 0.75,
          borderColor: rgb(0.55, 0.66, 0.78),
        });
        p2.drawText(
          truncateText(`${part.ref}  ${part.value}`, fontBold, 7.6, col.w - 18),
          {
            x: col.x + 9,
            y: boxY + cardH - 11,
            size: 7.6,
            font: fontBold,
            color: rgb(0.06, 0.14, 0.26),
          }
        );
        if (cardH >= 32) {
          p2.drawText(
            truncateText(`${part.partNumber} (${part.package})`, fontReg, 6.4, col.w - 18),
            {
              x: col.x + 9,
              y: boxY + cardH - 21,
              size: 6.4,
              font: fontReg,
              color: rgb(0.28, 0.36, 0.46),
            }
          );
        }
        if (cardH >= 44 && part.pins && part.pins.length > 0) {
          const pinSummary = part.pins
            .slice(0, 6)
            .map((pin) => `${pin.num}:${pin.name}`)
            .join(" ");
          p2.drawText(truncateText(pinSummary, fontMono, 5.9, col.w - 18), {
            x: col.x + 9,
            y: boxY + 5,
            size: 5.9,
            font: fontMono,
            color: rgb(0.1, 0.34, 0.56),
          });
        }
        cy = boxY - cardGap;
      });
      if (col.items.length > maxCards) {
        p2.drawText(`+${col.items.length - maxCards} more parts (see Page 1 BOM)`, {
          x: col.x + 8,
          y: botY + 5,
          size: 6.4,
          font: fontBold,
          color: col.accent,
        });
      }
    }
  } else {
  // J1 Input Terminal
  const j1 = byRole("input_conn");
  p2.drawRectangle({
    x: 48,
    y: 356,
    width: 48,
    height: 78,
    borderWidth: 1.4,
    borderColor: wireCol,
    color: rgb(0.94, 0.97, 1),
  });
  p2.drawText(safePdfText(j1?.ref || "J1"), { x: 64, y: 404, size: 9, font: fontBold, color: rgb(0.06, 0.14, 0.26) });
  p2.drawText(safePdfText(`${plan.specs.inputVoltageMinV ?? 8}-${plan.specs.inputVoltageMaxV ?? 30}V`), {
    x: 53,
    y: 390,
    size: 7.2,
    font: fontReg,
    color: powerCol,
  });
  p2.drawText("1 +IN", { x: 68, y: 414, size: 6.5, font: fontMono, color: rgb(0.25, 0.35, 0.45) });
  p2.drawText("2 GND", { x: 64, y: 365, size: 6.5, font: fontMono, color: rgb(0.25, 0.35, 0.45) });
  drawPdfLine(pageOr(p2), 96, 368, 114, 368, 1.3, wireCol);
  drawPdfLine(p2, 114, 368, 114, yGndRail, 1.3, wireCol);

  // Input rail + optional Fuse F1
  let curX = 96;
  const f1 = byRole("fuse");
  if (f1) {
    drawPdfLine(p2, curX, yTopRail, 126, yTopRail, 1.4, powerCol);
    p2.drawText("+VIN_RAW", { x: 99, y: yTopRail + 6, size: 6.8, font: fontBold, color: powerCol });
    p2.drawRectangle({
      x: 126,
      y: yTopRail - 7,
      width: 38,
      height: 14,
      borderWidth: 1.3,
      borderColor: wireCol,
      color: rgb(0.98, 0.99, 1),
    });
    drawPdfLine(p2, 126, yTopRail, 164, yTopRail, 0.9, wireCol);
    p2.drawText(safePdfText(`${f1.ref} ${f1.value}`), {
      x: 124,
      y: yTopRail + 12,
      size: 7.2,
      font: fontBold,
      color: rgb(0.08, 0.14, 0.24),
    });
    curX = 164;
  }

  // Protected VIN bus from curX to U1 VIN pin (x=342)
  drawPdfLine(p2, curX, yTopRail, 342, yTopRail, 1.5, powerCol);
  p2.drawText(f1 ? "+VIN_PROT" : "+VIN", {
    x: curX + 12,
    y: yTopRail + 6,
    size: 7.2,
    font: fontBold,
    color: powerCol,
  });

  // D1 TVS Clamp
  const d1 = byRole("tvs");
  if (d1) {
    const xTvs = 192;
    drawPdfDot(p2, xTvs, yTopRail, 2.5, powerCol);
    drawPdfDiodeV(p2, xTvs, yTopRail, yGndRail, true, d1.ref, d1.value, false, false, fontBold, fontReg);
    drawPdfDot(p2, xTvs, yGndRail);
  }

  // C1 Input Bulk Cap
  const c1 = byRole("input_cap_bulk");
  if (c1) {
    const xC1 = 248;
    drawPdfDot(p2, xC1, yTopRail, 2.5, powerCol);
    drawPdfCapV(p2, xC1, yTopRail, yGndRail, c1.ref, c1.value, true, fontBold, fontReg);
    drawPdfDot(p2, xC1, yGndRail);
  }

  // C2 Input Ceramic Cap
  const c2 = byRole("input_cap_ceramic");
  if (c2) {
    const xC2 = 298;
    drawPdfDot(p2, xC2, yTopRail, 2.5, powerCol);
    drawPdfCapV(p2, xC2, yTopRail, yGndRail, c2.ref, c2.value, false, fontBold, fontReg);
    drawPdfDot(p2, xC2, yGndRail);
  }

  // U1 Buck IC Box
  const u1 = byRole("buck_ic");
  const uX = 342;
  const uW = 108;
  const uY = 318;
  const uH = 122;
  p2.drawRectangle({
    x: uX,
    y: uY,
    width: uW,
    height: uH,
    borderWidth: 1.6,
    borderColor: rgb(0.06, 0.22, 0.45),
    color: rgb(0.93, 0.96, 1),
  });
  p2.drawText(safePdfText(u1?.ref || "U1"), {
    x: uX + 44,
    y: uY + 74,
    size: 10.5,
    font: fontBold,
    color: rgb(0.06, 0.14, 0.26),
  });
  p2.drawText(truncateText(u1?.partNumber || "BUCK IC", fontBold, 8, uW - 12), {
    x: uX + 10,
    y: uY + 58,
    size: 8,
    font: fontBold,
    color: rgb(0.08, 0.34, 0.56),
  });
  p2.drawText(truncateText(u1?.package || "SOIC-8", fontReg, 7, uW - 12), {
    x: uX + 10,
    y: uY + 46,
    size: 7,
    font: fontReg,
    color: rgb(0.32, 0.4, 0.48),
  });
  // U1 Pin Labels
  p2.drawText("1 VIN", { x: uX + 5, y: yTopRail - 3, size: 7, font: fontMono, color: powerCol });
  p2.drawText("5 EN", { x: uX + 5, y: 344, size: 7, font: fontMono, color: rgb(0.2, 0.3, 0.4) });
  p2.drawText("SW 2", { x: uX + uW - 26, y: yTopRail - 3, size: 7, font: fontMono, color: rgb(0.55, 0.24, 0.04) });
  p2.drawText("FB 4", { x: uX + uW - 26, y: 344, size: 7, font: fontMono, color: rgb(0.1, 0.42, 0.22) });
  p2.drawText("3 GND", { x: uX + 40, y: uY + 6, size: 7, font: fontMono, color: rgb(0.12, 0.35, 0.22) });
  // U1 GND & EN ties
  drawPdfLine(p2, uX + 54, uY, uX + 54, yGndRail, 1.3, wireCol);
  drawPdfDot(p2, uX + 54, yGndRail);
  drawPdfLine(p2, uX, 347, uX - 16, 347, 1.1, wireCol);
  drawPdfLine(p2, uX - 16, 347, uX - 16, yGndRail, 1.1, wireCol);
  drawPdfDot(p2, uX - 16, yGndRail);

  // SW Node -> D2 Catch Schottky -> L1 Power Inductor
  const d2 = byRole("diode_catch");
  const l1 = byRole("inductor");
  const xSw = 486;
  drawPdfLine(p2, uX + uW, yTopRail, xSw + 14, yTopRail, 1.5, rgb(0.62, 0.28, 0.04));
  p2.drawText("SW", { x: 458, y: yTopRail + 6, size: 7.5, font: fontBold, color: rgb(0.62, 0.28, 0.04) });
  drawPdfDot(p2, xSw, yTopRail, 2.5, rgb(0.62, 0.28, 0.04));
  if (d2) {
    drawPdfDiodeV(p2, xSw, yTopRail, yGndRail, true, d2.ref, d2.value, true, false, fontBold, fontReg);
    drawPdfDot(p2, xSw, yGndRail);
  }
  drawPdfInductorH(p2, xSw + 14, 594, yTopRail, l1?.ref || "L1", l1?.value || "47uH", fontBold, fontReg);

  // Regulated Output Rail (+5V_OUT) from x=594 to J2 (x=754)
  const outNetName = `+${plan.specs.outputVoltageV ?? 5}V_OUT`;
  drawPdfLine(p2, 594, yTopRail, 754, yTopRail, 1.6, rgb(0.08, 0.48, 0.24));
  p2.drawText(safePdfText(`${outNetName} (${plan.specs.outputCurrentA ?? 1}A)`), {
    x: 616,
    y: yTopRail + 8,
    size: 7.8,
    font: fontBold,
    color: rgb(0.08, 0.48, 0.24),
  });

  // Feedback Path (either direct fixed 5V or R1/R2 divider)
  const fbTop = byRole("feedback_r_top");
  const fbBot = byRole("feedback_r_bot");
  if (fbTop && fbBot) {
    const xFb = 610;
    const yFbMid = 347;
    drawPdfDot(p2, xFb, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
    drawPdfResistorV(p2, xFb, yTopRail, yFbMid, fbTop.ref, fbTop.value, fontBold, fontReg);
    drawPdfResistorV(p2, xFb, yFbMid, yGndRail, fbBot.ref, fbBot.value, fontBold, fontReg);
    drawPdfDot(p2, xFb, yFbMid, 2.4, rgb(0.08, 0.48, 0.24));
    drawPdfDot(p2, xFb, yGndRail);
    // Route FB line back cleanly to U1 pin 4 (uX+uW, 347)
    drawPdfLine(p2, uX + uW, 347, xFb, 347, 1.1, rgb(0.1, 0.48, 0.25));
    p2.drawText("FB", { x: 540, y: 351, size: 7, font: fontBold, color: rgb(0.1, 0.48, 0.25) });
  } else {
    // Fixed-voltage direct sense from output back to U1 FB pin
    drawPdfLine(p2, uX + uW, 347, 608, 347, 1.1, rgb(0.1, 0.48, 0.25));
    drawPdfLine(p2, 608, 347, 608, yTopRail, 1.1, rgb(0.1, 0.48, 0.25));
    drawPdfDot(p2, 608, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
    p2.drawText("FB SENSE", { x: 520, y: 351, size: 7, font: fontBold, color: rgb(0.1, 0.48, 0.25) });
  }

  // C3 Output Bulk Cap
  const c3 = byRole("output_cap_bulk");
  if (c3) {
    const xC3 = 648;
    drawPdfDot(p2, xC3, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
    drawPdfCapV(p2, xC3, yTopRail, yGndRail, c3.ref, c3.value, true, fontBold, fontReg);
    drawPdfDot(p2, xC3, yGndRail);
  }

  // C4 Output HF Ceramic Cap
  const c4 = byRole("output_cap_ceramic");
  if (c4) {
    const xC4 = 688;
    drawPdfDot(p2, xC4, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
    drawPdfCapV(p2, xC4, yTopRail, yGndRail, c4.ref, c4.value, false, fontBold, fontReg);
    drawPdfDot(p2, xC4, yGndRail);
  }

  // Power LED branch
  const rLed = byRole("led_resistor");
  const dLed = byRole("status_led");
  if (rLed && dLed) {
    const xLed = 724;
    const yMidLed = 318;
    drawPdfDot(p2, xLed, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
    drawPdfResistorV(p2, xLed, yTopRail, yMidLed, rLed.ref, rLed.value, fontBold, fontReg);
    drawPdfDiodeV(p2, xLed, yMidLed, yGndRail, false, dLed.ref, "LED", false, true, fontBold, fontReg);
    drawPdfDot(p2, xLed, yGndRail);
  }

  // J2 Output Terminal
  const j2 = byRole("output_conn");
  p2.drawRectangle({
    x: 754,
    y: 356,
    width: 52,
    height: 78,
    borderWidth: 1.4,
    borderColor: wireCol,
    color: rgb(0.94, 0.99, 0.96),
  });
  p2.drawText(safePdfText(j2?.ref || "J2"), { x: 774, y: 404, size: 9, font: fontBold, color: rgb(0.06, 0.14, 0.26) });
  p2.drawText(safePdfText(`${plan.specs.outputVoltageV ?? 5}V ${plan.specs.outputCurrentA ?? 1}A`), {
    x: 760,
    y: 390,
    size: 7.2,
    font: fontBold,
    color: rgb(0.08, 0.48, 0.24),
  });
  p2.drawText("+OUT 1", { x: 758, y: 414, size: 6.5, font: fontMono, color: rgb(0.2, 0.35, 0.28) });
  p2.drawText("GND 2", { x: 758, y: 365, size: 6.5, font: fontMono, color: rgb(0.2, 0.35, 0.28) });
  drawPdfLine(p2, 742, 368, 754, 368, 1.3, wireCol);
  drawPdfLine(p2, 742, 368, 742, yGndRail, 1.3, wireCol);

  // Common GND Bus + Ground Symbol
  drawPdfLine(p2, 114, yGndRail, 742, yGndRail, 1.6, rgb(0.12, 0.35, 0.22));
  drawPdfGnd(p2, 412, yGndRail);
  p2.drawText("GND BUS", { x: 425, y: yGndRail - 14, size: 7.5, font: fontBold, color: rgb(0.12, 0.35, 0.22) });
  } // end if (!isCustomPlan)

  // Bottom-Left Netlist Verification Strip
  p2.drawRectangle({
    x: 38,
    y: 38,
    width: 446,
    height: 118,
    color: rgb(0.96, 0.98, 1),
    borderWidth: 0.9,
    borderColor: rgb(0.62, 0.74, 0.86),
  });
  p2.drawText("PLANNED NET CONNECTIONS (TO BE WIRED IN KICAD)", {
    x: 48,
    y: 141,
    size: 8,
    font: fontBold,
    color: rgb(0.08, 0.22, 0.42),
  });
  let netY = 126;
  plan.nets.slice(0, 7).forEach((net) => {
    const pinsStr = net.connections.map((c) => `${c.ref}.${c.pin}`).join(", ");
    p2.drawText(safePdfText(net.name), {
      x: 48,
      y: netY,
      size: 7.2,
      font: fontBold,
      color: rgb(0.06, 0.28, 0.48),
    });
    p2.drawText(truncateText(`${pinsStr}  (${net.description})`, fontReg, 6.8, 360), {
      x: 114,
      y: netY,
      size: 6.8,
      font: fontReg,
      color: rgb(0.24, 0.3, 0.38),
    });
    netY -= 12.5;
  });

  // Bottom-Right Standard KiCad-Style A4 Title Block
  const tbX = 496;
  const tbY = 38;
  const tbW = 310;
  const tbH = 118;
  p2.drawRectangle({
    x: tbX,
    y: tbY,
    width: tbW,
    height: tbH,
    color: rgb(0.97, 0.985, 1),
    borderWidth: 1.3,
    borderColor: rgb(0.1, 0.24, 0.42),
  });
  drawPdfLine(p2, tbX, tbY + 86, tbX + tbW, tbY + 86, 0.8, rgb(0.45, 0.58, 0.72));
  drawPdfLine(p2, tbX, tbY + 56, tbX + tbW, tbY + 56, 0.8, rgb(0.45, 0.58, 0.72));
  drawPdfLine(p2, tbX, tbY + 28, tbX + tbW, tbY + 28, 0.8, rgb(0.45, 0.58, 0.72));
  drawPdfLine(p2, tbX + 188, tbY, tbX + 188, tbY + 28, 0.8, rgb(0.45, 0.58, 0.72));
  drawPdfLine(p2, tbX + 246, tbY, tbX + 246, tbY + 28, 0.8, rgb(0.45, 0.58, 0.72));

  p2.drawText(truncateText(plan.title, fontBold, 11, tbW - 16), {
    x: tbX + 8,
    y: tbY + 98,
    size: 11,
    font: fontBold,
    color: rgb(0.06, 0.14, 0.26),
  });
  p2.drawText(
    truncateText(
      isCustomPlan
        ? plan.specs.electricalSpecsSummary || plan.summary
        : `Input: ${plan.specs.inputVoltageMinV ?? 8}V-${plan.specs.inputVoltageMaxV ?? 30}V DC  |  Output: ${plan.specs.outputVoltageV ?? 5}V / ${plan.specs.outputCurrentA ?? 1}A`,
      fontBold,
      8,
      tbW - 16
    ),
    {
      x: tbX + 8,
      y: tbY + 68,
      size: 8,
      font: fontBold,
      color: rgb(0.08, 0.34, 0.56),
    }
  );
  p2.drawText(
    truncateText(
      `Topology: ${plan.topology}  |  ${plan.specs.packagePreference}`,
      fontReg,
      7.5,
      tbW - 16
    ),
    {
      x: tbX + 8,
      y: tbY + 39,
      size: 7.5,
      font: fontReg,
      color: rgb(0.24, 0.3, 0.38),
    }
  );
  p2.drawText(
    safePdfText(`DATE: ${new Date(plan.updatedAt).toISOString().slice(0, 10)}  |  MAVERICK`),
    { x: tbX + 8, y: tbY + 10, size: 7.2, font: fontMono, color: rgb(0.24, 0.3, 0.38) }
  );
  p2.drawText(safePdfText(`REV: ${plan.revision}`), {
    x: tbX + 195,
    y: tbY + 10,
    size: 7.5,
    font: fontBold,
    color: rgb(0.08, 0.28, 0.52),
  });
  p2.drawText("A4  2/2", {
    x: tbX + 255,
    y: tbY + 10,
    size: 7.5,
    font: fontBold,
    color: rgb(0.08, 0.28, 0.52),
  });

  const pdfBytes = await pdfDoc.save();
  fs.mkdirSync(path.dirname(plan.pdfPath), { recursive: true });
  fs.writeFileSync(plan.pdfPath, Buffer.from(pdfBytes));
  return plan.pdfPath;
}

function pageOr(p: PDFPage): PDFPage {
  return p;
}

// ---------------------------------------------------------------------------
// Public API: Create, Update, and Approve Design Plans
// ---------------------------------------------------------------------------
export async function createDesignPlan(
  ai: GoogleGenAI | null,
  params: {
    projectName: string;
    title?: string;
    description?: string;
    electricalSpecsSummary?: string;
    inputVoltageMinV?: number;
    inputVoltageMaxV?: number;
    outputVoltageV?: number;
    outputCurrentA?: number;
    packagePreference?: "SMD" | "THT" | "Mixed";
    icChoice?: string;
    includeProtection?: boolean;
    includeLed?: boolean;
    connectorType?: string;
    connectorPitchMm?: number;
    heatsinkRequirement?: "none" | "copper_thermal_pad" | "builtin_heatsink" | "external_to220";
    boardConstraints?: string;
  }
): Promise<EngineeringDesignPlan> {
  const cleanName = String(params.projectName || params.title || "Custom Electronics Board").trim();
  const slug = sanitizeEngineeringName(cleanName, "design_plan");
  const kicadRoot = path.resolve(getWorkspaceSubdir("KiCad"));
  fs.mkdirSync(kicadRoot, { recursive: true });
  const projectDir = path.resolve(kicadRoot, slug);
  if (!projectDir.startsWith(kicadRoot + path.sep)) {
    throw new Error("Invalid project path.");
  }
  fs.mkdirSync(projectDir, { recursive: true });

  const isBuckRequest = isExplicitBuckConverterRequest({
    projectName: cleanName,
    title: params.title,
    description: params.description,
    electricalSpecsSummary: params.electricalSpecsSummary,
    icChoice: params.icChoice,
  });

  const hasExplicitElectricalBuck =
    Number.isFinite(params.inputVoltageMaxV) &&
    Number.isFinite(params.outputVoltageV) &&
    Number.isFinite(params.outputCurrentA);
  const hasExplicitElectricalCustom =
    Boolean(params.electricalSpecsSummary?.trim()) ||
    hasExplicitElectricalBuck ||
    (Boolean(params.description?.trim()) &&
      /\d+\s*(v|volt|a|amp|ma|w|watt|ohm|hz|khz|mhz|ch|channel)/i.test(params.description || ""));

  const vinMin = Number.isFinite(params.inputVoltageMinV) ? Number(params.inputVoltageMinV) : 8;
  const vinMax = Number.isFinite(params.inputVoltageMaxV) ? Number(params.inputVoltageMaxV) : 30;
  const vout = Number.isFinite(params.outputVoltageV) ? Number(params.outputVoltageV) : 5;
  const iout = Number.isFinite(params.outputCurrentA) ? Number(params.outputCurrentA) : 1;

  const baseline = isBuckRequest
    ? buildBuckConverterDesignBaseline({
        projectName: cleanName,
        vinMin,
        vinMax,
        vout,
        iout,
        packagePreference: params.packagePreference || "SMD",
        icChoice: params.icChoice,
        includeProtection: params.includeProtection,
        includeLed: params.includeLed,
        connectorType: params.connectorType,
        connectorPitchMm: params.connectorPitchMm,
        heatsinkRequirement: params.heatsinkRequirement,
        boardConstraints: params.boardConstraints,
      })
    : await buildCustomCircuitPlan(ai, {
        projectName: cleanName,
        title: params.title,
        description: params.description,
        electricalSpecsSummary: params.electricalSpecsSummary,
        inputVoltageMinV: params.inputVoltageMinV,
        inputVoltageMaxV: params.inputVoltageMaxV,
        outputVoltageV: params.outputVoltageV,
        outputCurrentA: params.outputCurrentA,
        packagePreference: params.packagePreference,
        icChoice: params.icChoice,
        includeProtection: params.includeProtection,
        includeLed: params.includeLed,
        connectorType: params.connectorType,
        connectorPitchMm: params.connectorPitchMm,
        heatsinkRequirement: params.heatsinkRequirement,
        boardConstraints: params.boardConstraints,
      });

  // ZERO-ASSUMPTIONS GATE: Only mark a parameter confirmed if the user EXPLICITLY provided it!
  const confirmed: Partial<Record<PlanParameterKey, string>> = {};
  if (isBuckRequest && hasExplicitElectricalBuck) {
    confirmed.electrical_specs = `${vinMin}-${vinMax}V -> ${vout}V @ ${iout}A`;
  } else if (!isBuckRequest && hasExplicitElectricalCustom) {
    confirmed.electrical_specs =
      params.electricalSpecsSummary?.trim() ||
      params.description?.trim() ||
      `${vinMin}-${vinMax}V -> ${vout}V @ ${iout}A`;
  }
  if (params.packagePreference) {
    confirmed.package_technology = params.packagePreference;
  }
  if (params.connectorType || Number.isFinite(params.connectorPitchMm)) {
    const cs = resolvePlanConnectorSpec(params.connectorType, params.connectorPitchMm);
    confirmed.connector_pitch = `${cs.label} (${cs.pitchMm}mm pitch)`;
  }
  if (params.heatsinkRequirement) {
    confirmed.thermal_heatsink = params.heatsinkRequirement.replace(/_/g, " ");
  }
  if (typeof params.includeProtection === "boolean") {
    confirmed.protection_circuitry = params.includeProtection
      ? baseline.specs.protectionSummary
      : "No input protection (minimal circuit)";
  }
  if (params.boardConstraints?.trim()) {
    confirmed.board_constraints = params.boardConstraints.trim();
  }

  const planningGate = evaluateDesignPlanGate(confirmed, baseline.specs, false);

  // Live China / LCSC web research grounding
  const research = await enrichWithWebResearch(
    ai,
    isBuckRequest
      ? `${cleanName} (${params.description || `${vinMin}V to ${vinMax}V input, ${vout}V ${iout}A output buck converter`}), package ${params.packagePreference || "TBD"}, candidate IC ${params.icChoice || "XL1509-5.0E1 or LM2596S-5.0"}, low-cost China LCSC/JLCPCB parts.`
      : `${cleanName} (${params.description || baseline.topology}), main parts: ${baseline.parts
          .slice(0, 6)
          .map((p) => p.partNumber)
          .join(", ")}, package ${params.packagePreference || "TBD"}, low-cost China LCSC/JLCPCB parts.`
  );
  if (research.notes.length > 0) {
    baseline.specs.notes = [...baseline.specs.notes, ...research.notes].slice(0, 6);
  }

  const now = Date.now();
  const planTitle = isBuckRequest
    ? String(params.title || `${iout}A DC to DC Converter (${vinMin}-${vinMax}V to ${vout}V)`).trim()
    : String(params.title || cleanName).trim();

  const plan: EngineeringDesignPlan = {
    id: `plan-${now}-${Math.random().toString(36).slice(2, 6)}`,
    slug,
    projectName: cleanName,
    title: planTitle,
    revision: "1.0",
    status: "draft",
    circuitKind: isBuckRequest ? "buck_converter" : "custom_circuit",
    topology: baseline.topology,
    summary: baseline.summary,
    projectDir,
    pdfPath: path.join(projectDir, `${slug}_design_plan.pdf`),
    specs: baseline.specs,
    calculations: baseline.calculations,
    parts: baseline.parts,
    nets: baseline.nets,
    openQuestions: planningGate.nextQuestions,
    planningGate,
    researchSources: research.sources,
    createdAt: now,
    updatedAt: now,
  };

  await generateDesignPlanPdf(plan);
  saveActiveDesignPlan(plan);
  return plan;
}

export async function updateDesignPlan(
  ai: GoogleGenAI | null,
  params: {
    title?: string;
    electricalSpecsSummary?: string;
    inputVoltageMinV?: number;
    inputVoltageMaxV?: number;
    outputVoltageV?: number;
    outputCurrentA?: number;
    packagePreference?: "SMD" | "THT" | "Mixed";
    icChoice?: string;
    includeProtection?: boolean;
    includeLed?: boolean;
    connectorType?: string;
    connectorPitchMm?: number;
    heatsinkRequirement?: "none" | "copper_thermal_pad" | "builtin_heatsink" | "external_to220";
    boardConstraints?: string;
    confirmElectricalSpecs?: boolean;
    addNote?: string;
    approve?: boolean;
    changeNotes?: string;
  }
): Promise<{
  ok: boolean;
  plan?: EngineeringDesignPlan;
  clearedForBuild?: boolean;
  unansweredParameters?: string[];
  nextQuestions?: string[];
  message: string;
}> {
  const active = getActiveDesignPlan();
  if (!active) {
    return {
      ok: false,
      message: "No active design plan yet. Start by creating a design plan first.",
    };
  }

  // Carry forward previously confirmed parameters from the gate
  const confirmed: Partial<Record<PlanParameterKey, string>> = {};
  if (active.planningGate?.parameters) {
    for (const item of active.planningGate.parameters) {
      if (item.status === "confirmed") {
        confirmed[item.key] = item.value;
      }
    }
  }

  const isCustom =
    active.circuitKind === "custom_circuit" || !active.parts.some((p) => p.role === "buck_ic");

  const pkgPref = params.packagePreference || active.specs.packagePreference;
  const connectorType = params.connectorType || active.specs.connectorType;
  const connectorPitchMm = Number.isFinite(params.connectorPitchMm)
    ? Number(params.connectorPitchMm)
    : active.specs.connectorPitchMm;
  const heatsinkRequirement = params.heatsinkRequirement || active.specs.heatsinkRequirement;
  const boardConstraints = params.boardConstraints?.trim() || active.specs.boardConstraints;

  if (isCustom) {
    // Preserve custom circuit! If structural change notes or new IC were requested, ask AI architect to revise it.
    if ((params.changeNotes?.trim() || params.icChoice?.trim()) && ai && process.env.GEMINI_API_KEY) {
      const changeDesc = [
        params.changeNotes?.trim() || "",
        params.icChoice?.trim() ? `Switch main IC/MCU to ${params.icChoice.trim()}` : "",
      ]
        .filter(Boolean)
        .join(". ");
      const revised = await reviseCustomCircuitWithAi(ai, active, changeDesc, {
        title: params.title,
        electricalSpecsSummary: params.electricalSpecsSummary,
        inputVoltageMinV: params.inputVoltageMinV,
        inputVoltageMaxV: params.inputVoltageMaxV,
        outputVoltageV: params.outputVoltageV,
        outputCurrentA: params.outputCurrentA,
        packagePreference: pkgPref,
        icChoice: params.icChoice,
        includeProtection: params.includeProtection,
        connectorType,
        connectorPitchMm,
        heatsinkRequirement,
        boardConstraints,
      });
      if (revised) {
        active.topology = revised.topology;
        active.summary = revised.summary;
        active.specs = { ...active.specs, ...revised.specs };
        active.calculations = revised.calculations;
        active.parts = revised.parts;
        active.nets = revised.nets;
      }
    }

    // Deterministically apply all explicit parameter answers in-place on the custom circuit
    applyParameterUpdatesToCustomPlan(active, {
      packagePreference: params.packagePreference,
      connectorType: params.connectorType,
      connectorPitchMm: params.connectorPitchMm,
      heatsinkRequirement: params.heatsinkRequirement,
      includeProtection: params.includeProtection,
      boardConstraints: params.boardConstraints,
      electricalSpecsSummary: params.electricalSpecsSummary,
      inputVoltageMinV: params.inputVoltageMinV,
      inputVoltageMaxV: params.inputVoltageMaxV,
      outputVoltageV: params.outputVoltageV,
      outputCurrentA: params.outputCurrentA,
    });
    active.circuitKind = "custom_circuit";

    if (
      params.confirmElectricalSpecs ||
      params.electricalSpecsSummary?.trim() ||
      Number.isFinite(params.inputVoltageMinV) ||
      Number.isFinite(params.inputVoltageMaxV) ||
      Number.isFinite(params.outputVoltageV) ||
      Number.isFinite(params.outputCurrentA)
    ) {
      confirmed.electrical_specs =
        params.electricalSpecsSummary?.trim() ||
        active.specs.electricalSpecsSummary ||
        active.summary;
    }
  } else {
    const vinMin = Number.isFinite(params.inputVoltageMinV)
      ? Number(params.inputVoltageMinV)
      : active.specs.inputVoltageMinV ?? 8;
    const vinMax = Number.isFinite(params.inputVoltageMaxV)
      ? Number(params.inputVoltageMaxV)
      : active.specs.inputVoltageMaxV ?? 30;
    const vout = Number.isFinite(params.outputVoltageV)
      ? Number(params.outputVoltageV)
      : active.specs.outputVoltageV ?? 5;
    const iout = Number.isFinite(params.outputCurrentA)
      ? Number(params.outputCurrentA)
      : active.specs.outputCurrentA ?? 1;
    const hasProt =
      typeof params.includeProtection === "boolean"
        ? params.includeProtection
        : active.parts.some((p) => p.role === "fuse" || p.role === "tvs");
    const hasLed =
      typeof params.includeLed === "boolean"
        ? params.includeLed
        : active.parts.some((p) => p.role === "status_led");

    const rebuilt = buildBuckConverterDesignBaseline({
      projectName: active.projectName,
      vinMin,
      vinMax,
      vout,
      iout,
      packagePreference: pkgPref,
      icChoice: params.icChoice || active.parts.find((p) => p.role === "buck_ic")?.partNumber,
      includeProtection: hasProt,
      includeLed: hasLed,
      connectorType,
      connectorPitchMm,
      heatsinkRequirement,
      boardConstraints,
    });

    active.circuitKind = "buck_converter";
    active.topology = rebuilt.topology;
    active.summary = rebuilt.summary;
    active.specs = rebuilt.specs;
    active.calculations = rebuilt.calculations;
    active.parts = rebuilt.parts;
    active.nets = rebuilt.nets;

    if (
      params.confirmElectricalSpecs ||
      Number.isFinite(params.inputVoltageMinV) ||
      Number.isFinite(params.inputVoltageMaxV) ||
      Number.isFinite(params.outputVoltageV) ||
      Number.isFinite(params.outputCurrentA)
    ) {
      confirmed.electrical_specs = `${vinMin}-${vinMax}V -> ${vout}V @ ${iout}A`;
    }
  }

  // Record newly answered/confirmed parameters (ONLY from explicit user-provided inputs!)
  if (params.packagePreference) {
    confirmed.package_technology = params.packagePreference;
  }
  if (params.connectorType || Number.isFinite(params.connectorPitchMm)) {
    const cs = resolvePlanConnectorSpec(connectorType, connectorPitchMm);
    confirmed.connector_pitch = `${cs.label} (${cs.pitchMm}mm pitch)`;
  }
  if (params.heatsinkRequirement) {
    confirmed.thermal_heatsink = params.heatsinkRequirement.replace(/_/g, " ");
  }
  if (typeof params.includeProtection === "boolean") {
    confirmed.protection_circuitry = params.includeProtection
      ? active.specs.protectionSummary
      : "No input protection (minimal circuit)";
  }
  if (params.boardConstraints?.trim()) {
    confirmed.board_constraints = params.boardConstraints.trim();
  }

  const gate = evaluateDesignPlanGate(confirmed, active.specs, Boolean(params.approve));
  active.planningGate = gate;
  active.openQuestions = gate.nextQuestions;

  if (params.title?.trim()) active.title = params.title.trim();
  if (params.addNote?.trim()) active.specs.notes.push(params.addNote.trim());
  if (params.changeNotes?.trim()) {
    const research = await enrichWithWebResearch(
      ai,
      `Update to ${active.projectName}: ${params.changeNotes.trim()}`
    );
    if (research.notes.length > 0) {
      active.specs.notes.push(...research.notes.slice(0, 2));
    }
    if (research.sources.length > 0) {
      active.researchSources = [...research.sources, ...active.researchSources].slice(0, 6);
    }
  }

  // Bump minor revision number
  const revMatch = active.revision.match(/^(\d+)\.(\d+)$/);
  if (revMatch) {
    active.revision = `${revMatch[1]}.${Number(revMatch[2]) + 1}`;
  }

  // ONLY mark approved/cleared when ALL required parameters have been explicitly answered!
  if (gate.clearedForBuild) {
    active.status = "approved";
  } else {
    active.status = "draft";
  }
  active.updatedAt = Date.now();

  await generateDesignPlanPdf(active);
  saveActiveDesignPlan(active);

  const unansweredLabels = gate.parameters
    .filter((p) => p.status === "unanswered")
    .map((p) => p.label);

  if (params.approve && !gate.clearedForBuild) {
    return {
      ok: true,
      plan: active,
      clearedForBuild: false,
      unansweredParameters: unansweredLabels,
      nextQuestions: gate.nextQuestions,
      message:
        `CANNOT CLEAR FOR BUILD YET (${gate.confirmedCount}/${gate.totalCount} parameters confirmed). ` +
        `Missing: ${unansweredLabels.join(", ")}. Ask the user the remaining questions — do NOT guess or fill in blanks!`,
    };
  }

  return {
    ok: true,
    plan: active,
    clearedForBuild: gate.clearedForBuild,
    unansweredParameters: unansweredLabels,
    nextQuestions: gate.nextQuestions,
    message: gate.clearedForBuild
      ? `ALL ${gate.totalCount}/${gate.totalCount} parameters confirmed! Design plan "${active.title}" (Rev ${active.revision}) is CLEARED FOR BOARD BUILD. Ready to generate the KiCad schematic.`
      : `Updated design plan "${active.title}" (Rev ${active.revision}) — ${gate.confirmedCount}/${gate.totalCount} parameters confirmed. Still unanswered: ${unansweredLabels.join(", ") || "final user approval"}.`,
  };
}
