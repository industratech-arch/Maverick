import fs from "node:fs";
import path from "node:path";
import type { GoogleGenAI } from "@google/genai";
import { getWorkspaceSubdir } from "./workspace.ts";
import { sanitizeEngineeringName } from "./engineering.ts";
import {
  applyParameterUpdatesToCustomPlan,
  buildCustomCircuitPlan,
  buildScaledConnectorFootprint,
  computeThermalAnalysis,
  reviseCustomCircuitWithAi,
  type CircuitBoldParameter,
} from "./customCircuitArchitect.ts";
import { generateDesignPlanPdfDocument } from "./planSchematicPdf.ts";
import {
  applySurgicalPlanCorrections,
  computeFileSha256,
  diffDesignPlanSnapshots,
  parseDirectCorrectionFromNotes,
  recordMutationReceipt,
  runDesignPlanPreFlightAudit,
  snapshotDesignPlan,
  type PlanNetEditOp,
  type PlanPartAddOp,
  type PlanPartEditOp,
  type PreFlightAuditResult,
} from "./engineeringAudit.ts";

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
  circuitSpecificBoldParams?: CircuitBoldParameter[];
}

export interface DesignPlanSpecs {
  inputVoltageMinV?: number;
  inputVoltageMaxV?: number;
  outputVoltageV?: number;
  outputCurrentA?: number;
  electricalSpecsSummary?: string;
  switchingFreqKhz?: number;
  targetEfficiencyPct?: number;
  packagePreference?: "SMD" | "THT" | "Mixed";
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
  /** Always "custom_circuit" — ZERO hardcoded default circuits exist. */
  circuitKind?: "custom_circuit";
  topology: string;
  summary: string;
  projectDir: string;
  pdfPath: string;
  pdfOpenedToUser?: boolean;
  specs: DesignPlanSpecs;
  calculations: DesignPlanCalculation[];
  thermalAnalysis?: DesignPlanThermalAnalysis;
  preFlightAudit?: PreFlightAuditResult;
  lastChangesApplied?: string[];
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

/**
 * Evaluates the Zero-Assumptions Bold Parameters Gate for ANY unique circuit.
 * The 6 universal engineering parameters MUST be explicitly confirmed by the user
 * (never guessed!), and circuit-specific bold parameters discovered during research
 * are surfaced prominently alongside them.
 */
export function evaluateDesignPlanGate(
  confirmed: Partial<Record<PlanParameterKey, string>>,
  specs: DesignPlanSpecs,
  isApprovedByUser: boolean,
  thermal?: DesignPlanThermalAnalysis,
  circuitSpecificBoldParams?: CircuitBoldParameter[]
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
      label: "Supply Voltage & Load/Current Specs",
      question:
        "Supply voltage & load current: What exact supply voltage(s) and continuous/peak load current (or power rating) must this circuit handle?",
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
        "Connector type & pitch: What exact connectors and pin pitch do you want for power and signals (e.g. 5.08mm screw terminals, 3.5mm terminals, 2.54mm SIL pin headers, or JST)?",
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
        "Board constraints: Any enclosure size limits, mounting holes (e.g. 4x M3), heatsink edge alignment, or connector placement? (Say 'compact square, no special limits' if none.)",
    },
  ];

  const parameters: DesignPlanParameterItem[] = definitions.map((d) => {
    const val = confirmed[d.key]?.trim();
    return {
      key: d.key,
      label: d.label,
      status: val ? "confirmed" : "unanswered",
      value: val || "UNCONFIRMED — ASK USER",
      question: d.question,
    };
  });

  const unansweredCore = parameters.filter((p) => p.status === "unanswered");
  const circuitParams = circuitSpecificBoldParams || [];
  const unansweredCircuit = circuitParams.filter((bp) => !bp.confirmedValue?.trim());

  const totalCount = parameters.length + circuitParams.length;
  const confirmedCount =
    parameters.length - unansweredCore.length + (circuitParams.length - unansweredCircuit.length);
  const allConfirmed = unansweredCore.length === 0 && unansweredCircuit.length === 0;
  const clearedForBuild = allConfirmed && isApprovedByUser;

  const extraQuestions = unansweredCircuit.map((bp) => `${bp.label}: ${bp.question}`);

  const combinedQuestions = [
    ...unansweredCore.map((u) => u.question),
    ...extraQuestions,
  ];

  return {
    phase: clearedForBuild
      ? "cleared_for_build"
      : confirmedCount === 0
        ? "outline"
        : "parameters_pending",
    clearedForBuild,
    confirmedCount,
    totalCount,
    unansweredKeys: [
      ...unansweredCore.map((u) => u.key),
      ...(unansweredCircuit.map((bp) => bp.key as PlanParameterKey)),
    ],
    nextQuestions:
      combinedQuestions.length > 0
        ? combinedQuestions.slice(0, 3)
        : [
            `All ${totalCount} engineering parameters are confirmed (${specs.packagePreference || "Confirmed"}, ${
              specs.connectorPitchMm ? `${specs.connectorPitchMm}mm` : "confirmed"
            } connectors, ${specs.heatsinkRequirement || "confirmed thermal"}). Shall I approve and clear this plan to build the KiCad schematic?`,
          ],
    parameters,
    circuitSpecificBoldParams,
  };
}

export function buildRevisionPdfPath(projectDir: string, slug: string, revision: string): string {
  const revTag = String(revision || "1.0").replace(/[^0-9A-Za-z]+/g, "_");
  return path.join(projectDir, `${slug}_Design_Plan_Rev${revTag}.pdf`);
}

/**
 * Generates the universal 3+ page A4 Engineering Design Plan PDF
 * (Page 1: Bold Parameters + Research + Calcs + Thermal,
 *  Page 2: Wired Vector Theoretical Circuit Schematic on A4 Frame,
 *  Page 3+: Paginated Full BOM & Complete Netlist Matrix).
 */
export async function generateDesignPlanPdf(
  plan: EngineeringDesignPlan
): Promise<string> {
  return generateDesignPlanPdfDocument(plan);
}

function formatHeatsinkLabel(hs?: HeatsinkRequirement): string {
  if (hs === "none") return "None (standard PCB)";
  if (hs === "copper_thermal_pad") return "PCB copper thermal pad + thermal vias";
  if (hs === "builtin_heatsink") return "Board-mounted aluminum heatsink (HS1)";
  if (hs === "external_to220") return "External TO-220 / chassis aluminum heatsink (HS1)";
  if (hs === "forced_air_fan") return "Extruded aluminum heatsink + forced-air cooling fan (HS1 + fan header)";
  return "TBD";
}

function hasExplicitSupplyAndCurrent(params: {
  electricalSpecsSummary?: string;
  inputVoltageMinV?: number;
  inputVoltageMaxV?: number;
  outputVoltageV?: number;
  outputCurrentA?: number;
  description?: string;
}): boolean {
  const combinedSpecText = `${params.electricalSpecsSummary || ""} ${params.description || ""}`;
  // Strip control-trigger voltage mentions like "5-volt trigger" so they never count as main supply voltage!
  const cleanedForSupplyV = combinedSpecText.replace(
    /\b\d+(?:\.\d+)?\s*[-\s]?(?:v|volt|volts)\s*(?:dc\s*)?(?:trigger|logic|control|enable|signal|pwm)\b/gi,
    ""
  );
  const hasExplicitSupplyV =
    Number.isFinite(params.inputVoltageMinV) ||
    Number.isFinite(params.inputVoltageMaxV) ||
    Number.isFinite(params.outputVoltageV) ||
    /\b\d+(?:\.\d+)?\s*(?:v|volt|volts)\b/i.test(cleanedForSupplyV);
  const hasExplicitLoadCurrent =
    Number.isFinite(params.outputCurrentA) ||
    /\b\d+(?:\.\d+)?\s*(?:a|amp|amps|ma|w|watt|watts|va)\b/i.test(combinedSpecText);
  return hasExplicitSupplyV && hasExplicitLoadCurrent;
}

/**
 * Phase 1A: Researches & creates a custom, zero-default Engineering Design Plan PDF
 * for ANY electronic circuit the user describes.
 * ONLY the A4 engineering structure is default — EVERY circuit, component, net,
 * calculation, and bold parameter checklist is uniquely researched for THIS request!
 */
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
  const slug = sanitizeEngineeringName(params.projectName, "custom_circuit_project");
  const kicadRoot = path.resolve(getWorkspaceSubdir("KiCad"));
  fs.mkdirSync(kicadRoot, { recursive: true });
  const projectDir = path.resolve(kicadRoot, slug);
  if (!projectDir.startsWith(kicadRoot + path.sep)) {
    throw new Error("Invalid design plan project path.");
  }
  fs.mkdirSync(projectDir, { recursive: true });

  // 100% Universal AI Circuit Research & Architecture — ZERO hardcoded default circuits!
  const baseline = await buildCustomCircuitPlan(ai, {
    projectName: params.projectName,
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

  // ZERO-ASSUMPTIONS GATE: only mark parameters confirmed when explicitly stated by the user!
  const confirmed: Partial<Record<PlanParameterKey, string>> = {};
  if (hasExplicitSupplyAndCurrent(params)) {
    confirmed.electrical_specs =
      params.electricalSpecsSummary?.trim() ||
      [
        params.inputVoltageMinV != null || params.inputVoltageMaxV != null
          ? `Vin ${params.inputVoltageMinV ?? params.inputVoltageMaxV}V${
              params.inputVoltageMaxV != null && params.inputVoltageMinV != null && params.inputVoltageMaxV !== params.inputVoltageMinV
                ? `-${params.inputVoltageMaxV}V`
                : ""
            }`
          : "",
        params.outputVoltageV != null ? `Vout ${params.outputVoltageV}V` : "",
        params.outputCurrentA != null ? `Iload ${params.outputCurrentA}A` : "",
      ]
        .filter(Boolean)
        .join(", ");
  }

  if (params.packagePreference) {
    confirmed.package_technology = params.packagePreference;
  }
  if (params.connectorType || Number.isFinite(params.connectorPitchMm)) {
    const connSpec = buildScaledConnectorFootprint(2, params.connectorType, params.connectorPitchMm);
    confirmed.connector_pitch = `${connSpec.label} (${connSpec.pitchMm}mm pitch)`;
  }
  if (params.heatsinkRequirement) {
    confirmed.thermal_heatsink = formatHeatsinkLabel(params.heatsinkRequirement);
  }
  if (typeof params.includeProtection === "boolean") {
    confirmed.protection_circuitry = params.includeProtection
      ? baseline.specs.protectionSummary
      : "No extra protection (minimal circuit)";
  }
  if (params.boardConstraints?.trim()) {
    confirmed.board_constraints = params.boardConstraints.trim();
  }

  const thermalAnalysis = computeThermalAnalysis(
    {
      topology: baseline.topology,
      specs: baseline.specs,
      parts: baseline.parts,
    },
    baseline.aiEstimatedPowerLossW
  );

  const gate = evaluateDesignPlanGate(
    confirmed,
    baseline.specs,
    false,
    thermalAnalysis,
    baseline.circuitBoldParams
  );

  const planTitle = params.title?.trim() || params.projectName.trim() || baseline.topology;
  const initialRev = "1.0";

  const plan: EngineeringDesignPlan = {
    id: `plan_${Date.now()}`,
    slug,
    projectName: params.projectName.trim() || slug,
    title: planTitle,
    revision: initialRev,
    status: "draft",
    circuitKind: "custom_circuit",
    topology: baseline.topology,
    summary: baseline.summary,
    projectDir,
    pdfPath: buildRevisionPdfPath(projectDir, slug, initialRev),
    pdfOpenedToUser: false,
    specs: baseline.specs,
    calculations: baseline.calculations,
    thermalAnalysis,
    parts: baseline.parts,
    nets: baseline.nets,
    openQuestions: gate.nextQuestions,
    planningGate: gate,
    researchSources: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  // Run Industratech Zero-Simple-Mistakes Pre-Flight Audit before generating the PDF!
  plan.preFlightAudit = runDesignPlanPreFlightAudit(plan);
  plan.lastChangesApplied = [
    `Created fresh researched design "${plan.title}" (${plan.parts.length} parts, ${plan.nets.length} nets)`,
    ...plan.preFlightAudit.autoFixesApplied.map((f) => `Pre-flight auto-fix: ${f}`),
  ];

  await generateDesignPlanPdf(plan);
  saveActiveDesignPlan(plan);
  recordMutationReceipt({
    id: `mut_${Date.now()}`,
    timestamp: Date.now(),
    phase: "plan",
    action: "create_design_plan",
    changed: true,
    revisionAfter: plan.revision,
    filePath: plan.pdfPath,
    fileName: path.basename(plan.pdfPath),
    fileSha256: computeFileSha256(plan.pdfPath) || undefined,
    changesApplied: plan.lastChangesApplied,
    auditSummary: plan.preFlightAudit.summary,
  });
  return plan;
}

/**
 * Phase 1B / 1C: Records user-confirmed bold parameters, re-researches & re-architects
 * the circuit whenever electrical specs / IC / protection / behavior change, recalculates
 * thermal analysis, regenerates the A4 3+ page PDF, and clears for KiCad build ONLY once
 * all bold parameters are confirmed and the user explicitly approves.
 */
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
    confirmCircuitParams?: Record<string, string>;
    editParts?: PlanPartEditOp[];
    addParts?: PlanPartAddOp[];
    removeRefs?: string[];
    editNets?: PlanNetEditOp[];
    changeNotes?: string;
    approve?: boolean;
  }
): Promise<{
  ok: boolean;
  noChangeDetected?: boolean;
  plan: EngineeringDesignPlan | null;
  message: string;
  clearedForBuild?: boolean;
  unansweredParameters?: string[];
  nextQuestions?: string[];
  changesApplied?: string[];
  preFlightAudit?: PreFlightAuditResult;
  fileSha256?: string;
}> {
  const active = getActiveDesignPlan();
  if (!active) {
    return {
      ok: false,
      plan: null,
      message: "No active engineering design plan found. Please call create_design_plan first.",
    };
  }

  const prevRevision = active.revision;
  const beforeSnapshot = snapshotDesignPlan(active);

  // Reconstruct previously confirmed core parameters
  const confirmed: Partial<Record<PlanParameterKey, string>> = {};
  if (active.planningGate?.parameters) {
    for (const item of active.planningGate.parameters) {
      if (item.status === "confirmed") {
        confirmed[item.key] = item.value;
      }
    }
  }

  const pkgPref = params.packagePreference || active.specs.packagePreference;
  const connectorType = params.connectorType || active.specs.connectorType;
  const connectorPitchMm = Number.isFinite(params.connectorPitchMm)
    ? Number(params.connectorPitchMm)
    : active.specs.connectorPitchMm;
  const heatsinkRequirement = params.heatsinkRequirement || active.specs.heatsinkRequirement;
  const boardConstraints = params.boardConstraints?.trim() || active.specs.boardConstraints;

  // Step 1: Run deterministic surgical corrections FIRST (instant, exact, zero hallucinated side-effects!)
  const parsedNoteOps = parseDirectCorrectionFromNotes(params.changeNotes, active);
  const combinedSurgicalOps = {
    editParts: [...(params.editParts || []), ...(parsedNoteOps.editParts || [])],
    addParts: [...(params.addParts || []), ...(parsedNoteOps.addParts || [])],
    removeRefs: [...(params.removeRefs || []), ...(parsedNoteOps.removeRefs || [])],
    editNets: [...(params.editNets || []), ...(parsedNoteOps.editNets || [])],
    includeLed:
      typeof params.includeLed === "boolean" ? params.includeLed : parsedNoteOps.includeLed,
  };
  const surgicalResult = applySurgicalPlanCorrections(active, combinedSurgicalOps);

  // Determine whether full AI electrical/topological redesign is genuinely required
  const parsedNoteHadSurgicalIntent = Boolean(
    (parsedNoteOps.editParts && parsedNoteOps.editParts.length > 0) ||
      (parsedNoteOps.addParts && parsedNoteOps.addParts.length > 0) ||
      (parsedNoteOps.removeRefs && parsedNoteOps.removeRefs.length > 0) ||
      (parsedNoteOps.editNets && parsedNoteOps.editNets.length > 0) ||
      typeof parsedNoteOps.includeLed === "boolean"
  );
  const hasUnparsedChangeNotes =
    Boolean(params.changeNotes?.trim()) &&
    surgicalResult.appliedCount === 0 &&
    !parsedNoteHadSurgicalIntent;
  const electricalChanged =
    params.inputVoltageMinV != null ||
    params.inputVoltageMaxV != null ||
    params.outputVoltageV != null ||
    params.outputCurrentA != null ||
    Boolean(params.electricalSpecsSummary?.trim()) ||
    Boolean(params.icChoice?.trim()) ||
    typeof params.includeProtection === "boolean" ||
    hasUnparsedChangeNotes;

  let aiEstimatedLossW: number | undefined;
  let circuitSpecificBoldParams = active.planningGate?.circuitSpecificBoldParams
    ? active.planningGate.circuitSpecificBoldParams.map((bp) => ({ ...bp }))
    : undefined;

  if (electricalChanged) {
    const changePieces = [
      params.changeNotes?.trim() || "",
      params.electricalSpecsSummary?.trim()
        ? `Updated electrical specs: ${params.electricalSpecsSummary.trim()}`
        : "",
      params.inputVoltageMaxV != null ? `Supply voltage updated to ${params.inputVoltageMaxV}V` : "",
      params.outputVoltageV != null ? `Output/load voltage updated to ${params.outputVoltageV}V` : "",
      params.outputCurrentA != null ? `Load current updated to ${params.outputCurrentA}A` : "",
      params.icChoice?.trim() ? `Switch main IC/device to ${params.icChoice.trim()}` : "",
      typeof params.includeProtection === "boolean"
        ? params.includeProtection
          ? "Include full voltage/current-rated input & load protection circuitry"
          : "Remove optional protection circuitry for a minimal bare board"
        : "",
    ].filter(Boolean);

    const revised = await reviseCustomCircuitWithAi(ai, active, changePieces.join(". "), {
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

    active.topology = revised.topology;
    active.summary = revised.summary;
    active.specs = { ...active.specs, ...revised.specs };
    active.calculations = revised.calculations;
    active.parts = revised.parts;
    active.nets = revised.nets;
    aiEstimatedLossW = revised.aiEstimatedPowerLossW;

    // Preserve already-confirmed circuit-specific parameters instead of wiping them out!
    if (revised.circuitBoldParams && revised.circuitBoldParams.length > 0) {
      const prevConfirmedMap = new Map<string, string>();
      for (const oldBp of circuitSpecificBoldParams || []) {
        if (oldBp.confirmedValue) prevConfirmedMap.set(oldBp.key, oldBp.confirmedValue);
      }
      circuitSpecificBoldParams = revised.circuitBoldParams.map((bp) => ({
        ...bp,
        confirmedValue: prevConfirmedMap.get(bp.key) || bp.confirmedValue,
      }));
    }

    // Re-apply explicit surgical edits if both electrical + surgical edits were passed together
    if (surgicalResult.appliedCount > 0) {
      applySurgicalPlanCorrections(active, combinedSurgicalOps);
    }
  }

  // Step 2: Apply mechanical/structural parameter updates cleanly (SMD/THT, connector pitch, heatsink/fan, board constraints)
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

  // Step 3: Strict per-key confirmation (ZERO bulk-stamping, ZERO silent guessing!)
  const hasVNow =
    Number.isFinite(params.inputVoltageMaxV) ||
    Number.isFinite(params.outputVoltageV) ||
    /\b\d+(?:\.\d+)?\s*(?:v|volt|volts)\b/i.test(
      (params.electricalSpecsSummary || "").replace(
        /\b\d+(?:\.\d+)?\s*[-\s]?(?:v|volt|volts)\s*(?:dc\s*)?(?:trigger|logic|control|enable|signal|pwm)\b/gi,
        ""
      )
    );
  const hasINow =
    Number.isFinite(params.outputCurrentA) ||
    /\b\d+(?:\.\d+)?\s*(?:a|amp|amps|ma|w|watt|watts|va)\b/i.test(params.electricalSpecsSummary || "");
  const alreadyHasV =
    Number.isFinite(active.specs.inputVoltageMaxV) || Number.isFinite(active.specs.outputVoltageV);
  const alreadyHasI = Number.isFinite(active.specs.outputCurrentA);

  if (params.confirmElectricalSpecs || ((hasVNow || alreadyHasV) && (hasINow || alreadyHasI) && (hasVNow || hasINow))) {
    confirmed.electrical_specs =
      params.electricalSpecsSummary?.trim() ||
      [
        active.specs.inputVoltageMaxV != null ? `${active.specs.inputVoltageMaxV}V supply` : "",
        active.specs.outputVoltageV != null ? `${active.specs.outputVoltageV}V output` : "",
        active.specs.outputCurrentA != null ? `${active.specs.outputCurrentA}A load` : "",
      ]
        .filter(Boolean)
        .join(", ") ||
      "Confirmed by engineer";
  }

  if (params.packagePreference) {
    confirmed.package_technology = params.packagePreference;
  }
  if (params.connectorType || Number.isFinite(params.connectorPitchMm)) {
    const connSpec = buildScaledConnectorFootprint(2, connectorType, connectorPitchMm);
    confirmed.connector_pitch = `${connSpec.label} (${connSpec.pitchMm}mm pitch)`;
  }
  if (params.heatsinkRequirement) {
    confirmed.thermal_heatsink = formatHeatsinkLabel(params.heatsinkRequirement);
  }
  if (typeof params.includeProtection === "boolean") {
    confirmed.protection_circuitry = params.includeProtection
      ? active.specs.protectionSummary
      : "No extra protection (minimal circuit)";
  }
  if (params.boardConstraints?.trim()) {
    confirmed.board_constraints = params.boardConstraints.trim();
  }

  // Per-key confirmation for circuit-specific parameters ONLY when explicitly keyed by the caller!
  if (circuitSpecificBoldParams && params.confirmCircuitParams && typeof params.confirmCircuitParams === "object") {
    const incomingEntries = Object.entries(params.confirmCircuitParams).filter(
      ([, v]) => typeof v === "string" && v.trim().length > 0
    );
    circuitSpecificBoldParams = circuitSpecificBoldParams.map((bp) => {
      if (bp.confirmedValue) return bp;
      const direct = params.confirmCircuitParams![bp.key];
      if (typeof direct === "string" && direct.trim()) {
        return { ...bp, confirmedValue: direct.trim().slice(0, 80) };
      }
      // Fuzzy key/label match ONLY when caller used a close key name for THIS specific parameter
      const bpNorm = `${bp.key} ${bp.label}`.toLowerCase();
      for (const [k, v] of incomingEntries) {
        const kNorm = k.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        if (kNorm.length >= 3 && bpNorm.includes(kNorm)) {
          return { ...bp, confirmedValue: v.trim().slice(0, 80) };
        }
      }
      return bp;
    });
  }

  if (params.title?.trim()) active.title = params.title.trim();

  // Step 4: Recompute thermal analysis & run Zero-Simple-Mistakes Pre-Flight Audit
  active.thermalAnalysis = computeThermalAnalysis(
    {
      topology: active.topology,
      specs: active.specs,
      parts: active.parts,
    },
    aiEstimatedLossW
  );
  active.preFlightAudit = runDesignPlanPreFlightAudit(active);

  const wantsApprove = Boolean(params.approve);
  const gate = evaluateDesignPlanGate(
    confirmed,
    active.specs,
    wantsApprove,
    active.thermalAnalysis,
    circuitSpecificBoldParams
  );
  active.planningGate = gate;
  active.openQuestions = gate.nextQuestions;

  // Step 5: VERIFIED STRUCTURAL DIFF HONESTY CHECK
  const afterSnapshot = snapshotDesignPlan(active);
  const diff = diffDesignPlanSnapshots(beforeSnapshot, afterSnapshot);
  const approvalChanged = wantsApprove && gate.clearedForBuild && active.status !== "approved";

  const unansweredLabels = [
    ...gate.parameters.filter((p) => p.status === "unanswered").map((p) => p.label),
    ...(gate.circuitSpecificBoldParams || [])
      .filter((bp) => !bp.confirmedValue?.trim())
      .map((bp) => bp.label),
  ];

  if (!diff.changed && !approvalChanged) {
    if (wantsApprove && unansweredLabels.length > 0) {
      return {
        ok: false,
        noChangeDetected: true,
        plan: active,
        clearedForBuild: false,
        unansweredParameters: unansweredLabels,
        nextQuestions: gate.nextQuestions,
        changesApplied: [],
        preFlightAudit: active.preFlightAudit,
        message: `Cannot clear for build yet — ${unansweredLabels.length} parameter(s) still missing: ${unansweredLabels.join(", ")}. Ask the engineer for these exact details first — never guess!`,
      };
    }
    return {
      ok: false,
      noChangeDetected: true,
      plan: active,
      clearedForBuild: gate.clearedForBuild,
      unansweredParameters: unansweredLabels,
      nextQuestions: gate.nextQuestions,
      changesApplied: [],
      preFlightAudit: active.preFlightAudit,
      message:
        "NO STRUCTURAL CHANGE DETECTED on the design plan! Nothing was altered, so I did NOT fake a new revision. Pass explicit edits (editParts, addParts, removeRefs, editNets, confirmCircuitParams, or differing specs/changeNotes) to apply the requested correction.",
    };
  }

  // Genuine verified change! Bump revision & write revision-stamped PDF so Chrome NEVER shows cached bytes!
  const curRev = Number.parseFloat(active.revision) || 1.0;
  active.revision = (curRev + 0.1).toFixed(1);
  active.pdfPath = buildRevisionPdfPath(active.projectDir, active.slug, active.revision);

  if (wantsApprove && !gate.clearedForBuild) {
    active.status = "draft";
  } else if (gate.clearedForBuild) {
    active.status = "approved";
  }
  active.updatedAt = Date.now();
  active.lastChangesApplied = approvalChanged
    ? [...diff.changesApplied, "Plan approved & cleared for KiCad schematic build"]
    : diff.changesApplied;

  await generateDesignPlanPdf(active);
  const fileSha256 = computeFileSha256(active.pdfPath) || undefined;
  saveActiveDesignPlan(active);

  recordMutationReceipt({
    id: `mut_${Date.now()}`,
    timestamp: Date.now(),
    phase: "plan",
    action: "update_design_plan",
    changed: true,
    revisionBefore: prevRevision,
    revisionAfter: active.revision,
    filePath: active.pdfPath,
    fileName: path.basename(active.pdfPath),
    fileSha256,
    changesApplied: active.lastChangesApplied,
    auditSummary: active.preFlightAudit.summary,
  });

  const thermalNote = active.thermalAnalysis
    ? ` Thermal check: ${active.thermalAnalysis.summary}`
    : "";
  const auditNote =
    active.preFlightAudit && !active.preFlightAudit.passed
      ? ` WARNING — ${active.preFlightAudit.summary}`
      : "";
  const diffSummary = active.lastChangesApplied.slice(0, 4).join("; ");

  let message: string;
  if (gate.clearedForBuild) {
    message = `Design plan Rev ${active.revision} updated (${diffSummary}) — all ${gate.confirmedCount}/${gate.totalCount} parameters confirmed and CLEARED FOR BUILD.${thermalNote}${auditNote} Ready to generate the KiCad schematic when you say go ahead.`;
  } else if (wantsApprove && unansweredLabels.length > 0) {
    message = `Design plan Rev ${active.revision} updated (${diffSummary}), but cannot clear for build yet — ${unansweredLabels.length} parameter(s) still missing: ${unansweredLabels.join(", ")}.${thermalNote}${auditNote} Ask for these details before moving on.`;
  } else if (unansweredLabels.length === 0) {
    message = `Design plan Rev ${active.revision} updated (${diffSummary}) — all ${gate.totalCount}/${gate.totalCount} parameters confirmed!${thermalNote}${auditNote} Review the updated PDF and say 'approve plan' to build the KiCad schematic.`;
  } else {
    message = `Design plan Rev ${active.revision} updated (${diffSummary}). Confirmed ${gate.confirmedCount}/${gate.totalCount} parameters.${thermalNote}${auditNote} Still missing: ${unansweredLabels.join(", ")}. Ask the next 2-3 questions from nextQuestionsToAsk.`;
  }

  return {
    ok: true,
    noChangeDetected: false,
    plan: active,
    message,
    clearedForBuild: gate.clearedForBuild,
    unansweredParameters: unansweredLabels,
    nextQuestions: gate.nextQuestions,
    changesApplied: active.lastChangesApplied,
    preFlightAudit: active.preFlightAudit,
    fileSha256,
  };
}
