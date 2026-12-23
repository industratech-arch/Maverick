import fs from "node:fs";
import path from "node:path";
import type { GoogleGenAI } from "@google/genai";
import { getWorkspaceSubdir } from "./workspace.ts";
import { sanitizeEngineeringName } from "./engineering.ts";
import {
  applyParameterUpdatesToCustomPlan,
  buildCustomCircuitPlan,
  buildHighVoltageHBridgeBaseline,
  computeThermalAnalysis,
  isExplicitBuckConverterRequest,
  reviseCustomCircuitWithAi,
} from "./customCircuitArchitect.ts";
import { generateDesignPlanPdfDocument } from "./planSchematicPdf.ts";

export type HeatsinkRequirement =
  | "none"
  | "copper_thermal_pad"
  | "builtin_heatsink"
  | "external_to220"
  | "forced_air_fan";

export interface DesignPlanThermalAnalysis {
  estimatedPowerLossW: number;
  ambientTempC: number;
  maxJunctionTempC: number;
  tempRiseNoHeatsinkC: number;
  requiredHeatsinkRthCPerW: number | null;
  coolingMethod:
    | "pcb_copper_only"
    | "passive_mounted_heatsink"
    | "large_heatsink_or_fan"
    | "forced_air_fan_required";
  recommendedHeatsinkSizeMm: string;
  hotComponents: string[];
  summary: string;
  notes: string[];
}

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
  heatsinkRequirement?: HeatsinkRequirement;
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
  thermalAnalysis?: DesignPlanThermalAnalysis;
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

// PDF rendering helpers live in ./planSchematicPdf.ts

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
  isApprovedByUser: boolean,
  thermal?: DesignPlanThermalAnalysis
): DesignPlanGate {
  const thermalPrompt = thermal
    ? `Thermal & cooling (est. ~${thermal.estimatedPowerLossW.toFixed(1)}W heat, ${
        thermal.requiredHeatsinkRthCPerW != null
          ? `need Rth <= ${thermal.requiredHeatsinkRthCPerW} C/W`
          : "low heat"
      }): Do you want PCB copper cooling only, a board-mounted heatsink, an external TO-220/chassis heatsink, or extruded heatsink with a forced-air cooling fan?`
    : "Thermal & heatsink: Does the board need PCB copper thermal pads, a board-mounted heatsink, an external TO-220 heatsink, or forced-air cooling with a fan?";

  const definitions: Array<{
    key: PlanParameterKey;
    label: string;
    question: string;
  }> = [
    {
      key: "electrical_specs",
      label: "Supply Voltage & Load Current Specs",
      question:
        "Supply voltage & current: What exact power supply voltage (e.g. 12V, 24V, 48V, 100V DC) and continuous/stall load current (in Amps) must this board handle?",
    },
    {
      key: "package_technology",
      label: "Component Package Style (SMD vs DIP/THT)",
      question:
        "Package style: Do you want SMD components, through-hole DIP/THT components, or a Mixed build (e.g. SMD control + THT power parts)?",
    },
    {
      key: "connector_pitch",
      label: "Connector Type & Pin Pitch",
      question:
        "Connector type & pitch: What exact connectors and pin pitch do you want for power and control signals (e.g. 5.08mm screw terminals, 3.5mm terminals, 2.54mm SIL pin headers, or JST)?",
    },
    {
      key: "thermal_heatsink",
      label: "Thermal Dissipation, Heatsink & Fan Cooling",
      question: thermalPrompt,
    },
    {
      key: "protection_circuitry",
      label: "Built-In Protection Circuitry",
      question:
        "Protection circuitry: Do you want built-in protection (fuse, TVS surge clamp, snubber/flyback/reverse-polarity protection), or a minimal bare circuit?",
    },
    {
      key: "board_constraints",
      label: "Board Form Factor & Mechanical Constraints",
      question:
        "Board constraints: Any enclosure size limits, mounting holes (e.g. 4x M3), heatsink edge alignment, or opposite-end connector placement? (Say 'compact square, no special limits' if none.)",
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
      `All ${parameters.length} engineering parameters are confirmed (${specs.packagePreference}, ${specs.connectorType || "connector set"}, ${specs.heatsinkRequirement || "thermal set"}). Review the theoretical schematic on Page 2 and say 'approve plan' to build in KiCad.`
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
  heatsinkRequirement?: HeatsinkRequirement;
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

  if (
    heatsinkReq === "builtin_heatsink" ||
    heatsinkReq === "external_to220" ||
    heatsinkReq === "forced_air_fan"
  ) {
    parts.push({
      ref: "HS1",
      name:
        heatsinkReq === "forced_air_fan"
          ? "Extruded Aluminum Heatsink (Forced-Air Fan Cooled)"
          : heatsinkReq === "external_to220"
            ? "TO-220 Clip-On Aluminum Heatsink"
            : "Built-In Finned SMD/Board Heatsink",
      partNumber:
        heatsinkReq === "forced_air_fan"
          ? "HS-ALU-35x25x20"
          : heatsinkReq === "external_to220"
            ? "HS-TO220-15x10x20"
            : "HS-ALU-14x14x8",
      value: "HEATSINK_ALU",
      package:
        heatsinkReq === "forced_air_fan"
          ? "Heatsink 35x25mm"
          : heatsinkReq === "external_to220"
            ? "Heatsink TO-220 15x10mm"
            : "Heatsink 14x14mm",
      footprint:
        heatsinkReq === "external_to220" || heatsinkReq === "forced_air_fan"
          ? "Heatsink:Heatsink_Fischer_SK104-STC-STIC_35x13mm_2xDrill2.5mm"
          : "Heatsink:Heatsink_14x14mm_ThermalPad",
      kicadSymbol: "Mechanical:Heatsink",
      ratings:
        heatsinkReq === "forced_air_fan"
          ? "Anodized aluminum, Rth ~4-6 C/W with airflow"
          : "Anodized aluminum, Rth ~14 C/W",
      deratingMargin: "Thermal dissipation margin for continuous load",
      chinaSource: "LCSC / China",
      lcscPart: "C2891704",
      approxUsd: "$0.18",
      purpose: "Dedicated thermal dissipation for regulator IC",
      role: "generic",
    });
    if (heatsinkReq === "forced_air_fan") {
      parts.push({
        ref: "J4",
        name: "Cooling Fan Header (2-Pin 2.54mm)",
        partNumber: "XH-2A",
        value: "FAN_12V",
        package: "JST-XH-2P 2.54mm",
        footprint: "Connector_JST:JST_XH_B2B-XH-A_1x02_P2.50mm_Vertical",
        kicadSymbol: "Connector_Generic:Conn_01x02",
        ratings: "3A, 250V",
        deratingMargin: ">5x fan current",
        chinaSource: "LCSC / JLCPCB Basic",
        lcscPart: "C158012",
        approxUsd: "$0.06",
        purpose: "Dedicated 2-pin header for forced-air cooling fan",
        role: "generic",
      });
    }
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
    // Hard 4.5s timeout so optional web research NEVER stalls or disconnects Gemini Live!
    const researchPromise = ai.interactions.create({
      model: "gemini-helium",
      input: [
        `You are a senior hardware engineer sourcing low-cost, high-availability China / LCSC / JLCPCB parts for a robust prototype.`,
        `Design brief: ${queryContext}`,
        `Search the web to verify real LCSC part availability, approximate China unit prices, key max voltage/current ratings, and KiCad standard library availability.`,
        `Return 3 concise, factual bullet points (plain text, 1 line each) with exact part numbers, ratings, and approx USD prices.`,
      ].join("\n"),
      generation_config: { thinking_level: "low" },
      tools: [{ type: "google_search" }],
      store: false,
    });
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Web research timeout (4.5s)")), 4500)
    );
    const interaction = await Promise.race([researchPromise, timeoutPromise]);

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
// Multi-Page (3+ Page) Native Vector PDF Generator (delegated to planSchematicPdf.ts)
// ---------------------------------------------------------------------------
export async function generateDesignPlanPdf(
  plan: EngineeringDesignPlan
): Promise<string> {
  return generateDesignPlanPdfDocument(plan);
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
    heatsinkRequirement?: HeatsinkRequirement;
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

  // ZERO-ASSUMPTIONS ELECTRICAL SPEC CHECK:
  // NEVER mark supply specs confirmed just because the description says "5-volt trigger"!
  // Require BOTH an explicit supply/power voltage AND an explicit load current or power rating!
  const hasExplicitElectricalBuck =
    Number.isFinite(params.inputVoltageMaxV) &&
    Number.isFinite(params.outputVoltageV) &&
    Number.isFinite(params.outputCurrentA);

  const summaryClean = (params.electricalSpecsSummary || "").trim();
  const hasExplicitSupplyVoltage =
    Number.isFinite(params.inputVoltageMaxV) ||
    Number.isFinite(params.inputVoltageMinV) ||
    (/\b\d+(?:\.\d+)?\s*(v|volt)/i.test(summaryClean) &&
      !/^\s*5\s*-?\s*v(olt)?\s*trigger/i.test(summaryClean));
  const hasExplicitLoadCurrent =
    Number.isFinite(params.outputCurrentA) ||
    /\b\d+(?:\.\d+)?\s*(a|amp|amps|ma|w|watt|watts)\b/i.test(summaryClean);
  const hasExplicitElectricalCustom =
    hasExplicitElectricalBuck || (hasExplicitSupplyVoltage && hasExplicitLoadCurrent);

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

  // Compute real physics-backed Thermal Dissipation & Cooling Analysis!
  const thermalAnalysis = computeThermalAnalysis({
    topology: baseline.topology,
    specs: baseline.specs,
    parts: baseline.parts,
  });

  // ZERO-ASSUMPTIONS GATE: Only mark a parameter confirmed if the user EXPLICITLY provided it!
  const confirmed: Partial<Record<PlanParameterKey, string>> = {};
  if (isBuckRequest && hasExplicitElectricalBuck) {
    confirmed.electrical_specs = `${vinMin}-${vinMax}V -> ${vout}V @ ${iout}A`;
  } else if (!isBuckRequest && hasExplicitElectricalCustom) {
    confirmed.electrical_specs =
      summaryClean ||
      `${params.inputVoltageMinV ?? params.inputVoltageMaxV ?? "?"}V-${params.inputVoltageMaxV ?? "?"}V @ ${params.outputCurrentA ?? "?"}A`;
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

  const planningGate = evaluateDesignPlanGate(confirmed, baseline.specs, false, thermalAnalysis);

  // Fast optional China/LCSC web research ONLY for buck converters (custom AI architect already provides LCSC parts!)
  // This prevents stacking two sequential Gemini calls and eliminates 30-second voice disconnects!
  let researchSources: Array<{ title: string; url: string }> = [];
  if (isBuckRequest) {
    const research = await enrichWithWebResearch(
      ai,
      `${cleanName} (${params.description || `${vinMin}V to ${vinMax}V input, ${vout}V ${iout}A output buck converter`}), package ${params.packagePreference || "TBD"}, candidate IC ${params.icChoice || "XL1509-5.0E1 or LM2596S-5.0"}, low-cost China LCSC/JLCPCB parts.`
    );
    if (research.notes.length > 0) {
      baseline.specs.notes = [...baseline.specs.notes, ...research.notes].slice(0, 6);
    }
    researchSources = research.sources;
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
    thermalAnalysis,
    parts: baseline.parts,
    nets: baseline.nets,
    openQuestions: planningGate.nextQuestions,
    planningGate,
    researchSources,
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
    heatsinkRequirement?: HeatsinkRequirement;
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
    const prevVmax = Number(active.specs.inputVoltageMaxV ?? 0);
    const nextVmax = Number(params.inputVoltageMaxV ?? prevVmax);
    const crossedHighVoltage = nextVmax > 40 && (prevVmax <= 40 || Math.abs(nextVmax - prevVmax) >= 20);
    const isMotorHBridge = /motor|h[-\s]?bridge|armature|dc\s*drive/i.test(
      `${active.projectName} ${active.title} ${active.topology} ${params.changeNotes || ""}`
    );

    if (isMotorHBridge && crossedHighVoltage) {
      // Instant high-voltage discrete 4x MOSFET H-bridge redesign (e.g. 24V -> 100V) in milliseconds!
      const hv = buildHighVoltageHBridgeBaseline(
        {
          projectName: active.projectName,
          title: params.title || active.title,
          description: `${active.summary} ${params.changeNotes || ""}`,
          electricalSpecsSummary: params.electricalSpecsSummary || active.specs.electricalSpecsSummary,
          inputVoltageMinV: params.inputVoltageMinV ?? active.specs.inputVoltageMinV,
          inputVoltageMaxV: nextVmax,
          outputVoltageV: params.outputVoltageV ?? nextVmax,
          outputCurrentA: params.outputCurrentA ?? active.specs.outputCurrentA,
          packagePreference: pkgPref,
          includeProtection: params.includeProtection,
          connectorType,
          connectorPitchMm,
          heatsinkRequirement,
          boardConstraints,
        },
        nextVmax
      );
      active.topology = hv.topology;
      active.summary = hv.summary;
      active.specs = { ...active.specs, ...hv.specs };
      active.calculations = hv.calculations;
      active.parts = hv.parts;
      active.nets = hv.nets;
    } else if (
      (params.changeNotes?.trim() || params.icChoice?.trim() || crossedHighVoltage) &&
      ai &&
      process.env.GEMINI_API_KEY
    ) {
      const changeDesc = [
        params.changeNotes?.trim() || "",
        crossedHighVoltage ? `Redesign power stage & derate all parts for ${nextVmax}V supply voltage` : "",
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

    // Mark electrical specs confirmed when user explicitly provides voltage+current OR confirmElectricalSpecs
    const hasVNow =
      Number.isFinite(active.specs.inputVoltageMaxV) ||
      Number.isFinite(params.inputVoltageMaxV) ||
      /\b\d+(?:\.\d+)?\s*v\b/i.test(params.electricalSpecsSummary || "");
    const hasINow =
      Number.isFinite(active.specs.outputCurrentA) ||
      Number.isFinite(params.outputCurrentA) ||
      /\b\d+(?:\.\d+)?\s*(a|amp|ma|w)\b/i.test(params.electricalSpecsSummary || "");
    if (params.confirmElectricalSpecs || (hasVNow && hasINow)) {
      confirmed.electrical_specs =
        params.electricalSpecsSummary?.trim() ||
        `${active.specs.inputVoltageMaxV ?? "?"}V DC @ ${active.specs.outputCurrentA ?? "?"}A`;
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

  // Recompute real thermal dissipation & cooling verdict after any voltage/current/heatsink change!
  active.thermalAnalysis = computeThermalAnalysis({
    topology: active.topology,
    specs: active.specs,
    parts: active.parts,
  });

  const gate = evaluateDesignPlanGate(confirmed, active.specs, Boolean(params.approve), active.thermalAnalysis);
  active.planningGate = gate;
  active.openQuestions = gate.nextQuestions;

  if (params.title?.trim()) active.title = params.title.trim();
  if (params.addNote?.trim()) active.specs.notes.push(params.addNote.trim());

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
        `Thermal check: ${active.thermalAnalysis.summary} ` +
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
      ? `ALL ${gate.totalCount}/${gate.totalCount} parameters confirmed! Design plan "${active.title}" (Rev ${active.revision}) is CLEARED FOR BOARD BUILD. ${active.thermalAnalysis.summary} Ready to generate the KiCad schematic.`
      : `Updated design plan "${active.title}" (Rev ${active.revision}) — ${gate.confirmedCount}/${gate.totalCount} parameters confirmed. ${active.thermalAnalysis.summary} Still unanswered: ${unansweredLabels.join(", ") || "final user approval"}.`,
  };
}
