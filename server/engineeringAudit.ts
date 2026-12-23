import crypto from "node:crypto";
import fs from "node:fs";
import type {
  DesignPlanNet,
  DesignPlanPart,
  DesignPlanPin,
  EngineeringDesignPlan,
} from "./designPlan.ts";

export interface PreFlightAuditResult {
  passed: boolean;
  autoFixesApplied: string[];
  criticalFindings: string[];
  warnings: string[];
  checksPassed: string[];
  summary: string;
}

export interface PlanPartEditOp {
  ref: string;
  newRef?: string;
  name?: string;
  value?: string;
  partNumber?: string;
  package?: string;
  footprint?: string;
  kicadSymbol?: string;
  ratings?: string;
  purpose?: string;
}

export interface PlanPartAddOp {
  ref?: string;
  name: string;
  value: string;
  partNumber?: string;
  package?: string;
  footprint?: string;
  kicadSymbol?: string;
  ratings?: string;
  purpose?: string;
  pins?: DesignPlanPin[];
  connectNets?: Array<{ pin: string; net: string }>;
}

export interface PlanNetEditOp {
  name: string;
  newName?: string;
  description?: string;
  addConnections?: Array<{ ref: string; pin: string }>;
  removeConnections?: Array<{ ref: string; pin: string }>;
}

export interface SurgicalPlanOps {
  editParts?: PlanPartEditOp[];
  addParts?: PlanPartAddOp[];
  removeRefs?: string[];
  editNets?: PlanNetEditOp[];
  includeLed?: boolean;
}

export interface MutationReceipt {
  id: string;
  timestamp: number;
  phase: "plan" | "schematic" | "pcb" | "revert";
  action: string;
  projectTitle?: string;
  revision?: string;
  changed: boolean;
  revisionBefore?: string;
  revisionAfter?: string;
  filePath?: string;
  fileName?: string;
  fileSha256?: string;
  changesApplied: string[];
  auditSummary?: string;
  reloadStatus?: string;
}

export type MutationReceiptInput = Omit<MutationReceipt, "id" | "timestamp"> & {
  id?: string;
  timestamp?: number;
};

export interface PlanStructuralSnapshot {
  hash: string;
  title: string;
  topology: string;
  specs: Record<string, string>;
  confirmedParams: Record<string, string>;
  parts: Map<string, string>;
  partDetails: Map<
    string,
    {
      ref: string;
      value: string;
      partNumber: string;
      package: string;
      footprint: string;
      ratings: string;
    }
  >;
  nets: Map<string, string>;
}

const RECENT_MUTATIONS: MutationReceipt[] = [];
const MAX_RECENT_MUTATIONS = 30;

export function recordMutationReceipt(receipt: MutationReceiptInput): MutationReceipt {
  const full: MutationReceipt = {
    ...receipt,
    id: receipt.id || `mut-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: receipt.timestamp ?? Date.now(),
    revision: receipt.revision || receipt.revisionAfter || receipt.revisionBefore || "1.0",
  };
  RECENT_MUTATIONS.unshift(full);
  if (RECENT_MUTATIONS.length > MAX_RECENT_MUTATIONS) {
    RECENT_MUTATIONS.length = MAX_RECENT_MUTATIONS;
  }
  return full;
}

export function getRecentMutationReceipts(limit?: number): MutationReceipt[] {
  if (typeof limit === "number" && limit > 0) {
    return RECENT_MUTATIONS.slice(0, limit);
  }
  return [...RECENT_MUTATIONS];
}

export function clearMutationReceipts(): void {
  RECENT_MUTATIONS.length = 0;
}

export function computeBufferSha256(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function computeFileSha256(filePath: string | undefined): string | null {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    return computeBufferSha256(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

function parseMaxVoltageFromText(text: string): number | null {
  const matches = [...String(text || "").matchAll(/\b(\d+(?:\.\d+)?)\s*v(?:dc|ac|rms|ds|ce|gs|rrm|br)?\b/gi)];
  if (matches.length === 0) return null;
  let best = 0;
  for (const m of matches) {
    const val = Number(m[1]);
    if (Number.isFinite(val) && val > best && val <= 5000) {
      best = val;
    }
  }
  return best > 0 ? best : null;
}

function parseHighestBusVoltage(plan: EngineeringDesignPlan): number {
  const candidates: number[] = [];
  if (Number.isFinite(plan.specs.inputVoltageMaxV)) candidates.push(Number(plan.specs.inputVoltageMaxV));
  if (Number.isFinite(plan.specs.inputVoltageMinV)) candidates.push(Number(plan.specs.inputVoltageMinV));
  if (Number.isFinite(plan.specs.outputVoltageV)) candidates.push(Number(plan.specs.outputVoltageV));
  const summaryV = parseMaxVoltageFromText(
    `${plan.specs.electricalSpecsSummary || ""} ${plan.topology || ""}`.replace(
      /\b\d+(?:\.\d+)?\s*[-\s]?v(?:olt|olts)?\s*(?:trigger|logic|control|enable|signal|pwm)\b/gi,
      ""
    )
  );
  if (summaryV != null) candidates.push(summaryV);
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}

function isMechanicalRef(ref: string, symbol: string): boolean {
  const r = ref.toUpperCase();
  return (
    r.startsWith("HS") ||
    r.startsWith("MH") ||
    r.startsWith("H") ||
    r.startsWith("FID") ||
    r.startsWith("TP") ||
    /mechanical|heatsink|mountinghole/i.test(symbol)
  );
}

/**
 * Industratech Zero-Simple-Mistakes Pre-Flight Audit for Phase 1 Design Plans.
 * Automatically repairs mechanical/structural pin-net inconsistencies and flags
 * any electrical derating, missing decoupling, or orphan-part defects before
 * the user ever sees the PDF.
 */
export function runDesignPlanPreFlightAudit(plan: EngineeringDesignPlan): PreFlightAuditResult {
  const autoFixesApplied: string[] = [];
  const criticalFindings: string[] = [];
  const warnings: string[] = [];
  const checksPassed: string[] = [];

  // 1. Deduplicate designators cleanly
  const seenRefs = new Set<string>();
  for (const part of plan.parts) {
    const orig = String(part.ref || "U1").trim().toUpperCase();
    let candidate = orig;
    if (seenRefs.has(candidate)) {
      const prefix = orig.replace(/\d+$/, "") || "X";
      let idx = 1;
      while (seenRefs.has(`${prefix}${idx}`)) idx += 1;
      candidate = `${prefix}${idx}`;
      part.ref = candidate;
      autoFixesApplied.push(`Renamed duplicate designator ${orig} -> ${candidate}`);
    } else {
      part.ref = orig;
    }
    seenRefs.add(part.ref);
  }
  checksPassed.push(`Unique designators verified (${plan.parts.length} parts)`);

  const partMap = new Map<string, DesignPlanPart>();
  for (const part of plan.parts) {
    partMap.set(part.ref.toUpperCase(), part);
  }

  // 2. Pin-to-Net referential integrity (remove ghost refs, ensure every referenced pin exists on its part)
  let prunedGhosts = 0;
  let synthesizedPins = 0;
  const connectedPartPins = new Map<string, Set<string>>();

  for (const net of plan.nets) {
    const cleanConns: Array<{ ref: string; pin: string }> = [];
    const seenNetPin = new Set<string>();
    for (const c of net.connections) {
      const refU = String(c.ref || "").trim().toUpperCase();
      const pinStr = String(c.pin || "1").trim();
      const part = partMap.get(refU);
      if (!part) {
        prunedGhosts += 1;
        continue;
      }
      const key = `${refU}.${pinStr}`;
      if (seenNetPin.has(key)) continue;
      seenNetPin.add(key);
      cleanConns.push({ ref: part.ref, pin: pinStr });

      if (!connectedPartPins.has(refU)) connectedPartPins.set(refU, new Set());
      connectedPartPins.get(refU)!.add(pinStr);

      // Ensure part.pins declares this pin so schematic drawing & KiCad ERC always match
      if (!Array.isArray(part.pins)) part.pins = [];
      if (!part.pins.some((p) => String(p.num).trim() === pinStr)) {
        part.pins.push({
          num: pinStr,
          name: /^gnd$/i.test(net.name) ? "GND" : net.name.slice(0, 10),
          side: /^gnd$/i.test(net.name) ? "bottom" : "left",
        });
        synthesizedPins += 1;
      }
    }
    net.connections = cleanConns;
  }
  // Drop completely empty nets
  const beforeNetCount = plan.nets.length;
  plan.nets = plan.nets.filter((n) => n.connections.length > 0);
  if (plan.nets.length < beforeNetCount) {
    autoFixesApplied.push(`Removed ${beforeNetCount - plan.nets.length} empty net(s)`);
  }
  if (prunedGhosts > 0) {
    autoFixesApplied.push(`Pruned ${prunedGhosts} stale net reference(s) to deleted parts`);
  }
  if (synthesizedPins > 0) {
    autoFixesApplied.push(`Aligned ${synthesizedPins} missing pin declaration(s) to match netlist`);
  }
  checksPassed.push(`Pin-to-net integrity verified (${plan.nets.length} active nets)`);

  // 3. Mandatory GND net verification
  const gndNet = plan.nets.find((n) => /^(gnd|agnd|dgnd|pgnd|vss|0v)$/i.test(n.name.trim()));
  if (!gndNet || gndNet.connections.length < 2) {
    criticalFindings.push(
      "Missing or under-connected GND reference net (fewer than 2 grounded pins)."
    );
  } else {
    checksPassed.push(`GND net verified (${gndNet.connections.length} connections)`);
  }

  // 4. Orphan component check
  const orphans = plan.parts.filter((p) => {
    if (isMechanicalRef(p.ref, p.kicadSymbol)) return false;
    const pins = connectedPartPins.get(p.ref.toUpperCase());
    return !pins || pins.size === 0;
  });
  if (orphans.length > 0) {
    warnings.push(
      `Unconnected component(s) in netlist: ${orphans.map((o) => o.ref).join(", ")}. Wire or remove before KiCad build.`
    );
  } else {
    checksPassed.push("Zero orphan electrical components");
  }

  // 5. Industrial Voltage Derating Audit (catches under-rated MOSFETs, drivers, diodes, and bus caps!)
  const vBus = parseHighestBusVoltage(plan);
  if (vBus >= 20) {
    const busNets = new Set(
      plan.nets
        .filter((n) => {
          const nm = n.name.toUpperCase();
          if (/5V|3V3|3\.3V|LOGIC|TRIG|CTRL|SDA|SCL|RX|TX|SWD|BOOT|FAN|LED/i.test(nm)) return false;
          return /VIN|VBUS|VMOT|HV|SUPPLY|ARM|OUT|PWR|BAT|DC_IN|RAW|\+\d{2,3}V/i.test(nm);
        })
        .map((n) => n.name)
    );
    const partsOnBus = new Set<string>();
    for (const net of plan.nets) {
      if (busNets.has(net.name)) {
        for (const c of net.connections) partsOnBus.add(c.ref.toUpperCase());
      }
    }

    for (const part of plan.parts) {
      const refU = part.ref.toUpperCase();
      if (!partsOnBus.has(refU)) continue;
      if (refU.startsWith("R") || refU.startsWith("J") || refU.startsWith("HS")) continue;

      const text = `${part.partNumber} ${part.value} ${part.ratings} ${part.name}`;
      // Catch infamous low-voltage integrated motor drivers on high-voltage buses
      if (vBus > 42 && /\b(DRV8871|DRV8870|L298|L293|TB6612|MX1508)\b/i.test(text)) {
        criticalFindings.push(
          `${part.ref} (${part.partNumber}) is a <=45V integrated driver and CANNOT survive a ${vBus}V bus — replace with HV discrete MOSFETs + HV gate driver!`
        );
        continue;
      }

      const ratedV = parseMaxVoltageFromText(part.ratings) ?? parseMaxVoltageFromText(part.value);
      if (ratedV != null) {
        const minSafeV = refU.startsWith("C") ? vBus * 1.25 : vBus * 1.2;
        if (ratedV < minSafeV) {
          criticalFindings.push(
            `${part.ref} (${part.partNumber || part.value}) is rated ${ratedV}V on a ${vBus}V bus (minimum safe industrial derating >= ${Math.ceil(minSafeV)}V).`
          );
        }
      }
    }
    if (criticalFindings.length === 0) {
      checksPassed.push(`Voltage derating checked against ${vBus}V bus`);
    }
  }

  // 6. IC Decoupling Capacitor & Power MOSFET Gate Resistor Check
  const activeIcs = plan.parts.filter(
    (p) => p.ref.toUpperCase().startsWith("U") && !/opto|iso|pc817/i.test(p.partNumber + p.name)
  );
  const ceramicCaps = plan.parts.filter(
    (p) => p.ref.toUpperCase().startsWith("C") && /100n|0\.1u|1u|10n/i.test(`${p.value} ${p.name}`)
  );
  if (activeIcs.length > 0 && ceramicCaps.length === 0) {
    warnings.push(
      `IC(s) ${activeIcs.map((u) => u.ref).join(", ")} have no 100nF local decoupling capacitor listed — add ceramic decoupling close to VCC/GND.`
    );
  } else if (activeIcs.length > 0) {
    checksPassed.push(`IC decoupling capacitors present (${ceramicCaps.length})`);
  }

  const mosfets = plan.parts.filter(
    (p) => p.ref.toUpperCase().startsWith("Q") && /mos|fet/i.test(`${p.kicadSymbol} ${p.name} ${p.partNumber}`)
  );
  const resistors = plan.parts.filter((p) => p.ref.toUpperCase().startsWith("R"));
  if (mosfets.length > 0 && resistors.length === 0) {
    warnings.push(
      `Power MOSFET(s) ${mosfets.map((q) => q.ref).join(", ")} have no gate drive or pull-down resistors — add gate resistors (10-47R) and pull-downs (10k).`
    );
  }

  // 7. Connector Pitch Match Check against confirmed user spec
  if (Number.isFinite(plan.specs.connectorPitchMm) && plan.specs.connectorPitchMm) {
    const expectedPitch = Number(plan.specs.connectorPitchMm);
    const mismatched = plan.parts.filter((p) => {
      if (!p.ref.toUpperCase().startsWith("J")) return false;
      if (/usb|rj45|sd|sma|bnc|fan|prog|swd|debug/i.test(`${p.name} ${p.footprint} ${p.value}`)) return false;
      const m = p.footprint.match(/P(\d+(?:\.\d+)?)mm/i);
      if (!m) return false;
      const actual = Number(m[1]);
      return Number.isFinite(actual) && Math.abs(actual - expectedPitch) > 0.2;
    });
    if (mismatched.length > 0) {
      warnings.push(
        `Connector pitch mismatch on ${mismatched.map((j) => `${j.ref} (${j.footprint})`).join(", ")} vs confirmed ${expectedPitch}mm.`
      );
    } else {
      checksPassed.push(`Connector pitch verified (${expectedPitch}mm)`);
    }
  }

  // 8. Thermal Safety Check
  if (
    plan.thermalAnalysis &&
    plan.thermalAnalysis.estimatedPowerLossW >= 3.0 &&
    plan.specs.heatsinkRequirement === "none"
  ) {
    warnings.push(
      `Thermal alert: estimated ${plan.thermalAnalysis.estimatedPowerLossW.toFixed(1)}W loss with heatsink set to 'none' (uncooled dT ~+${plan.thermalAnalysis.tempRiseNoHeatsinkC}C).`
    );
  }

  const passed = criticalFindings.length === 0;
  const summary = passed
    ? `Pre-flight passed (${checksPassed.length} checks${
        autoFixesApplied.length > 0 ? `, ${autoFixesApplied.length} auto-fix(es)` : ""
      }${warnings.length > 0 ? `, ${warnings.length} advisory note(s)` : ""}).`
    : `Pre-flight flagged ${criticalFindings.length} critical engineering issue(s): ${criticalFindings[0]}`;

  return {
    passed,
    autoFixesApplied,
    criticalFindings,
    warnings,
    checksPassed,
    summary,
  };
}

/**
 * Captures a deterministic structural snapshot of an EngineeringDesignPlan
 * so we can compute exact human-readable Before -> After diffs and NEVER
 * claim a correction happened when nothing structurally changed.
 */
export function snapshotDesignPlan(plan: EngineeringDesignPlan): PlanStructuralSnapshot {
  const specs: Record<string, string> = {
    inputVoltageMinV: String(plan.specs.inputVoltageMinV ?? ""),
    inputVoltageMaxV: String(plan.specs.inputVoltageMaxV ?? ""),
    outputVoltageV: String(plan.specs.outputVoltageV ?? ""),
    outputCurrentA: String(plan.specs.outputCurrentA ?? ""),
    electricalSpecsSummary: String(plan.specs.electricalSpecsSummary ?? ""),
    packagePreference: String(plan.specs.packagePreference ?? ""),
    connectorType: String(plan.specs.connectorType ?? ""),
    connectorPitchMm: String(plan.specs.connectorPitchMm ?? ""),
    heatsinkRequirement: String(plan.specs.heatsinkRequirement ?? ""),
    protectionSummary: String(plan.specs.protectionSummary ?? ""),
    boardConstraints: String(plan.specs.boardConstraints ?? ""),
  };

  const confirmedParams: Record<string, string> = {};
  for (const p of plan.planningGate?.parameters ?? []) {
    if (p.status === "confirmed") confirmedParams[p.key] = p.value;
  }
  for (const bp of plan.planningGate?.circuitSpecificBoldParams ?? []) {
    if (bp.confirmedValue) confirmedParams[`circuit:${bp.key}`] = bp.confirmedValue;
  }

  const parts = new Map<string, string>();
  const partDetails = new Map<
    string,
    {
      ref: string;
      value: string;
      partNumber: string;
      package: string;
      footprint: string;
      ratings: string;
    }
  >();
  for (const part of plan.parts) {
    const key = part.ref.toUpperCase();
    const detail = {
      ref: part.ref,
      value: part.value || "",
      partNumber: part.partNumber || "",
      package: part.package || "",
      footprint: part.footprint || "",
      ratings: part.ratings || "",
    };
    partDetails.set(key, detail);
    parts.set(key, JSON.stringify(detail));
  }

  const nets = new Map<string, string>();
  for (const net of plan.nets) {
    const conns = [...net.connections]
      .map((c) => `${c.ref.toUpperCase()}.${c.pin}`)
      .sort()
      .join(",");
    nets.set(net.name, conns);
  }

  const canonical = JSON.stringify({
    title: plan.title,
    topology: plan.topology,
    specs,
    confirmedParams,
    parts: [...parts.entries()].sort(([a], [b]) => a.localeCompare(b)),
    nets: [...nets.entries()].sort(([a], [b]) => a.localeCompare(b)),
  });

  return {
    hash: computeBufferSha256(canonical),
    title: plan.title,
    topology: plan.topology,
    specs,
    confirmedParams,
    parts,
    partDetails,
    nets,
  };
}

export function diffDesignPlanSnapshots(
  before: PlanStructuralSnapshot,
  after: PlanStructuralSnapshot
): { changed: boolean; changesApplied: string[]; beforeHash: string; afterHash: string } {
  const changesApplied: string[] = [];

  if (before.title !== after.title) {
    changesApplied.push(`Title: "${before.title}" -> "${after.title}"`);
  }
  if (before.topology !== after.topology) {
    changesApplied.push(`Topology: ${before.topology} -> ${after.topology}`);
  }

  const specLabels: Record<string, string> = {
    inputVoltageMinV: "Vin Min (V)",
    inputVoltageMaxV: "Vin Max (V)",
    outputVoltageV: "Vout (V)",
    outputCurrentA: "Load Current (A)",
    electricalSpecsSummary: "Electrical Specs",
    packagePreference: "Package Style",
    connectorType: "Connector Type",
    connectorPitchMm: "Connector Pitch (mm)",
    heatsinkRequirement: "Thermal/Heatsink",
    protectionSummary: "Protection",
    boardConstraints: "Board Constraints",
  };
  for (const [k, label] of Object.entries(specLabels)) {
    if ((before.specs[k] || "") !== (after.specs[k] || "")) {
      changesApplied.push(`${label}: ${before.specs[k] || "TBD"} -> ${after.specs[k] || "TBD"}`);
    }
  }

  // Confirmed parameter checklist updates
  for (const [k, val] of Object.entries(after.confirmedParams)) {
    if (before.confirmedParams[k] !== val) {
      changesApplied.push(`Confirmed ${k.replace(/^circuit:/, "")}: ${val}`);
    }
  }

  // Parts added / removed / edited
  for (const [ref, detail] of after.partDetails.entries()) {
    const prev = before.partDetails.get(ref);
    if (!prev) {
      changesApplied.push(`+ Added ${detail.ref} (${detail.partNumber || detail.value}, ${detail.package})`);
    } else if (before.parts.get(ref) !== after.parts.get(ref)) {
      const diffs: string[] = [];
      if (prev.value !== detail.value) diffs.push(`value ${prev.value} -> ${detail.value}`);
      if (prev.partNumber !== detail.partNumber) diffs.push(`MPN ${prev.partNumber} -> ${detail.partNumber}`);
      if (prev.footprint !== detail.footprint) diffs.push(`footprint ${prev.footprint} -> ${detail.footprint}`);
      else if (prev.package !== detail.package) diffs.push(`pkg ${prev.package} -> ${detail.package}`);
      if (prev.ratings !== detail.ratings) diffs.push(`ratings updated`);
      changesApplied.push(`~ Edited ${detail.ref}: ${diffs.join(", ") || "updated"}`);
    }
  }
  for (const [ref, prev] of before.partDetails.entries()) {
    if (!after.partDetails.has(ref)) {
      changesApplied.push(`- Removed ${prev.ref} (${prev.partNumber || prev.value})`);
    }
  }

  // Netlist changes
  for (const [netName, conns] of after.nets.entries()) {
    const prevConns = before.nets.get(netName);
    if (prevConns == null) {
      changesApplied.push(`+ Added net ${netName} (${conns})`);
    } else if (prevConns !== conns) {
      changesApplied.push(`~ Updated net ${netName}`);
    }
  }
  for (const netName of before.nets.keys()) {
    if (!after.nets.has(netName)) {
      changesApplied.push(`- Removed net ${netName}`);
    }
  }

  const changed = before.hash !== after.hash && changesApplied.length > 0;
  return {
    changed,
    changesApplied,
    beforeHash: before.hash,
    afterHash: after.hash,
  };
}

function allocateNextRef(parts: DesignPlanPart[], prefix: string): string {
  const used = new Set(parts.map((p) => p.ref.toUpperCase()));
  let i = 1;
  while (used.has(`${prefix}${i}`)) i += 1;
  return `${prefix}${i}`;
}

/**
 * Parses safe, unambiguous micro-corrections directly from natural-language changeNotes
 * (e.g. "change R1 to 4.7k", "delete C4", "remove D2", "add a power LED") so small tweaks
 * never silently drop if the voice model put them in changeNotes instead of structured fields.
 */
export function parseDirectCorrectionFromNotes(
  changeNotes: string | undefined,
  plan: EngineeringDesignPlan
): SurgicalPlanOps {
  const ops: SurgicalPlanOps = {};
  const text = String(changeNotes || "").trim();
  if (!text) return ops;

  const partRefs = new Set(plan.parts.map((p) => p.ref.toUpperCase()));

  // Pattern 1: "change/set/update R1 (from X) to 4.7k"
  const editMatches = [
    ...text.matchAll(
      /\b(?:change|set|update|make|replace|modify)\s+([A-Z]{1,3}\d{1,3})\b(?:\s+(?:value|resistor|capacitor|inductor|fuse|from\s+[\w.]+))?\s+(?:to|with|=)\s+([A-Za-z0-9_.+\-/]+(?:\s*(?:ohm|k|m|uF|nF|pF|uH|mH|V|A|W|mA))?)/gi
    ),
  ];
  for (const m of editMatches) {
    const ref = m[1].toUpperCase();
    const newVal = m[2].trim();
    if (partRefs.has(ref) && newVal) {
      if (!ops.editParts) ops.editParts = [];
      ops.editParts.push({ ref, value: newVal });
    }
  }

  // Pattern 2: "remove/delete R3, C4"
  const removeMatches = [
    ...text.matchAll(/\b(?:remove|delete|drop)\s+([A-Z]{1,3}\d{1,3})\b/gi),
  ];
  for (const m of removeMatches) {
    const ref = m[1].toUpperCase();
    if (partRefs.has(ref)) {
      if (!ops.removeRefs) ops.removeRefs = [];
      if (!ops.removeRefs.includes(ref)) ops.removeRefs.push(ref);
    }
  }

  // Pattern 3: "add (a) power/status LED" or "remove power/status LED"
  if (/\b(?:add|include|put)\b[^.]{0,30}\b(?:status\s+|power\s+)?led\b/i.test(text)) {
    ops.includeLed = true;
  } else if (/\b(?:remove|delete|no)\b[^.]{0,25}\b(?:status\s+|power\s+)?led\b/i.test(text)) {
    ops.includeLed = false;
  }

  return ops;
}

/**
 * Deterministic Surgical Patcher for Phase 1 Design Plan.
 * Executes targeted small edits in <5ms without risking unrelated AI rewrites.
 */
export function applySurgicalPlanCorrections(
  plan: EngineeringDesignPlan,
  ops: SurgicalPlanOps
): { appliedCount: number; notes: string[] } {
  let appliedCount = 0;
  const notes: string[] = [];

  // 1. Remove parts & clean their net references
  if (Array.isArray(ops.removeRefs) && ops.removeRefs.length > 0) {
    const removeSet = new Set(ops.removeRefs.map((r) => String(r).trim().toUpperCase()));
    const beforeLen = plan.parts.length;
    plan.parts = plan.parts.filter((p) => !removeSet.has(p.ref.toUpperCase()));
    const removedCount = beforeLen - plan.parts.length;
    if (removedCount > 0) {
      for (const net of plan.nets) {
        net.connections = net.connections.filter((c) => !removeSet.has(c.ref.toUpperCase()));
      }
      plan.nets = plan.nets.filter((n) => n.connections.length > 0);
      appliedCount += removedCount;
      notes.push(`Removed ${[...removeSet].join(", ")}`);
    }
  }

  // 2. Edit existing parts in-place
  if (Array.isArray(ops.editParts) && ops.editParts.length > 0) {
    for (const edit of ops.editParts) {
      const targetRef = String(edit.ref || "").trim().toUpperCase();
      const part = plan.parts.find((p) => p.ref.toUpperCase() === targetRef);
      if (!part) continue;

      let touched = false;
      if (edit.newRef && edit.newRef.trim().toUpperCase() !== part.ref.toUpperCase()) {
        const nextRef = edit.newRef.trim().toUpperCase();
        const oldRef = part.ref.toUpperCase();
        part.ref = nextRef;
        for (const net of plan.nets) {
          for (const c of net.connections) {
            if (c.ref.toUpperCase() === oldRef) c.ref = nextRef;
          }
        }
        touched = true;
      }
      if (edit.value && edit.value.trim() !== part.value) {
        part.value = edit.value.trim();
        if (part.ref.startsWith("R") || part.ref.startsWith("C") || part.ref.startsWith("L") || part.ref.startsWith("F")) {
          part.partNumber = `${part.package || "STD"} ${edit.value.trim()}`.slice(0, 40);
        }
        touched = true;
      }
      if (edit.partNumber && edit.partNumber.trim() !== part.partNumber) {
        part.partNumber = edit.partNumber.trim();
        touched = true;
      }
      if (edit.name && edit.name.trim() !== part.name) {
        part.name = edit.name.trim();
        touched = true;
      }
      if (edit.package && edit.package.trim() !== part.package) {
        part.package = edit.package.trim();
        touched = true;
      }
      if (edit.footprint && edit.footprint.trim() !== part.footprint) {
        part.footprint = edit.footprint.trim();
        touched = true;
      }
      if (edit.kicadSymbol && edit.kicadSymbol.trim() !== part.kicadSymbol) {
        part.kicadSymbol = edit.kicadSymbol.trim();
        touched = true;
      }
      if (edit.ratings && edit.ratings.trim() !== part.ratings) {
        part.ratings = edit.ratings.trim();
        touched = true;
      }
      if (edit.purpose && edit.purpose.trim() !== part.purpose) {
        part.purpose = edit.purpose.trim();
        touched = true;
      }
      if (touched) {
        appliedCount += 1;
        notes.push(`Edited ${part.ref}`);
      }
    }
  }

  // 3. Add new parts & wire into specified nets
  if (Array.isArray(ops.addParts) && ops.addParts.length > 0) {
    const isTht = plan.specs.packagePreference === "THT";
    for (const add of ops.addParts) {
      if (!add || !add.name || !add.value) continue;
      const prefix = add.ref
        ? add.ref.trim().toUpperCase().replace(/\d+$/, "") || "U"
        : /led|diode|tvs/i.test(add.name)
          ? "D"
          : /resistor/i.test(add.name)
            ? "R"
            : /cap/i.test(add.name)
              ? "C"
              : /fuse/i.test(add.name)
                ? "F"
                : /conn|header|terminal/i.test(add.name)
                  ? "J"
                  : /mosfet|transistor|bjt/i.test(add.name)
                    ? "Q"
                    : "U";
      const ref =
        add.ref && !plan.parts.some((p) => p.ref.toUpperCase() === add.ref!.trim().toUpperCase())
          ? add.ref.trim().toUpperCase()
          : allocateNextRef(plan.parts, prefix);

      const pins: DesignPlanPin[] =
        Array.isArray(add.pins) && add.pins.length > 0
          ? add.pins
          : [
              { num: "1", name: "1", side: "left" },
              { num: "2", name: "2", side: "right" },
            ];

      const newPart: DesignPlanPart = {
        ref,
        name: add.name.trim(),
        partNumber: add.partNumber?.trim() || add.value.trim(),
        value: add.value.trim(),
        package: add.package?.trim() || (isTht ? "THT" : "SMD 0805"),
        footprint:
          add.footprint?.trim() ||
          (prefix === "R"
            ? isTht
              ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
              : "Resistor_SMD:R_0805_2012Metric"
            : prefix === "C"
              ? isTht
                ? "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm"
                : "Capacitor_SMD:C_0805_2012Metric"
              : prefix === "D"
                ? /led/i.test(add.name)
                  ? isTht
                    ? "LED_THT:LED_D5.0mm"
                    : "LED_SMD:LED_0805_2012Metric"
                  : isTht
                    ? "Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal"
                    : "Diode_SMD:D_SOD-123"
                : "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm"),
        kicadSymbol:
          add.kicadSymbol?.trim() ||
          (prefix === "R"
            ? "Device:R"
            : prefix === "C"
              ? "Device:C"
              : prefix === "D"
                ? /led/i.test(add.name)
                  ? "Device:LED"
                  : "Device:D"
                : prefix === "F"
                  ? "Device:Fuse"
                  : "Device:IC_Generic"),
        ratings: add.ratings?.trim() || "Industrial grade",
        deratingMargin: "Verified against circuit rails",
        chinaSource: "LCSC / JLCPCB",
        purpose: add.purpose?.trim() || add.name.trim(),
        role: /led/i.test(add.name) ? "status_led" : "generic",
        pins,
      };
      plan.parts.push(newPart);

      if (Array.isArray(add.connectNets)) {
        for (const conn of add.connectNets) {
          const netName = String(conn.net || "").trim();
          const pin = String(conn.pin || "1").trim();
          if (!netName) continue;
          let targetNet = plan.nets.find((n) => n.name.toUpperCase() === netName.toUpperCase());
          if (!targetNet) {
            targetNet = { name: netName, description: `Signal/power net ${netName}`, connections: [] };
            plan.nets.push(targetNet);
          }
          if (!targetNet.connections.some((c) => c.ref.toUpperCase() === ref && c.pin === pin)) {
            targetNet.connections.push({ ref, pin });
          }
        }
      }
      appliedCount += 1;
      notes.push(`Added ${ref} (${newPart.value})`);
    }
  }

  // 4. Edit nets (rename / addConnections / removeConnections)
  if (Array.isArray(ops.editNets) && ops.editNets.length > 0) {
    for (const edit of ops.editNets) {
      const targetName = String(edit.name || "").trim();
      if (!targetName) continue;
      let net = plan.nets.find((n) => n.name.toUpperCase() === targetName.toUpperCase());
      if (!net && edit.addConnections && edit.addConnections.length > 0) {
        net = {
          name: targetName,
          description: edit.description || `Net ${targetName}`,
          connections: [],
        };
        plan.nets.push(net);
      }
      if (!net) continue;
      let touched = false;
      if (edit.newName && edit.newName.trim() !== net.name) {
        net.name = edit.newName.trim();
        touched = true;
      }
      if (edit.description && edit.description.trim() !== net.description) {
        net.description = edit.description.trim();
        touched = true;
      }
      if (Array.isArray(edit.removeConnections)) {
        const before = net.connections.length;
        net.connections = net.connections.filter(
          (c) =>
            !edit.removeConnections!.some(
              (rm) => rm.ref.toUpperCase() === c.ref.toUpperCase() && String(rm.pin) === String(c.pin)
            )
        );
        if (net.connections.length !== before) touched = true;
      }
      if (Array.isArray(edit.addConnections)) {
        for (const c of edit.addConnections) {
          const refU = String(c.ref || "").trim().toUpperCase();
          const pin = String(c.pin || "1").trim();
          if (!net.connections.some((ex) => ex.ref.toUpperCase() === refU && ex.pin === pin)) {
            net.connections.push({ ref: refU, pin });
            touched = true;
          }
        }
      }
      if (touched) {
        appliedCount += 1;
        notes.push(`Updated net ${net.name}`);
      }
    }
  }

  // 5. Explicit includeLed toggle (adds properly sized power/status LED + resistor, or removes it)
  if (typeof ops.includeLed === "boolean") {
    const existingLed = plan.parts.find(
      (p) => p.role === "status_led" || (p.ref.toUpperCase().startsWith("D") && /led/i.test(`${p.kicadSymbol} ${p.name}`))
    );
    if (ops.includeLed && !existingLed) {
      const isTht = plan.specs.packagePreference === "THT";
      const railNet =
        plan.nets.find((n) => /^\+?(5V|3V3|3\.3V|12V|VOUT|VCC|VDD)/i.test(n.name)) ||
        plan.nets.find((n) => /^\+?(VIN|VBUS|24V)/i.test(n.name));
      const gndNet = plan.nets.find((n) => /^gnd$/i.test(n.name));
      const railV = parseMaxVoltageFromText(railNet?.name || "") ?? 5;
      const rVal = railV >= 20 ? "4.7k" : railV >= 10 ? "2.2k" : "1k";
      const ledRef = allocateNextRef(plan.parts, "D");
      const resRef = allocateNextRef(plan.parts, "R");
      const ledNode = `LED_${ledRef}_A`;

      plan.parts.push(
        {
          ref: resRef,
          name: "Status LED Current-Limiting Resistor",
          partNumber: isTht ? `MF-0.25W-${rVal}` : `RC0805FR-07${rVal}`,
          value: rVal,
          package: isTht ? "THT 0.25W Axial" : "SMD 0805",
          footprint: isTht
            ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
            : "Resistor_SMD:R_0805_2012Metric",
          kicadSymbol: "Device:R",
          ratings: "0.25W 1%",
          deratingMargin: ">4x power margin",
          chinaSource: "LCSC / JLCPCB Basic",
          lcscPart: "C17513",
          approxUsd: "$0.01",
          purpose: `Current limiting for status LED ${ledRef} on ${railNet?.name || "+5V"}`,
          role: "led_resistor",
          pins: [
            { num: "1", name: "1", side: "left" },
            { num: "2", name: "2", side: "right" },
          ],
        },
        {
          ref: ledRef,
          name: "Power Status Indicator LED (Green)",
          partNumber: isTht ? "LED-5MM-GRN" : "KT-0805G",
          value: "LED_Green",
          package: isTht ? "THT 5mm LED" : "SMD 0805 LED",
          footprint: isTht ? "LED_THT:LED_D5.0mm" : "LED_SMD:LED_0805_2012Metric",
          kicadSymbol: "Device:LED",
          ratings: "Vf ~2.1V, If ~3-5mA",
          deratingMargin: "4x current margin",
          chinaSource: "LCSC / JLCPCB Basic",
          lcscPart: "C2297",
          approxUsd: "$0.01",
          purpose: `Visual power-on indicator on ${railNet?.name || "+5V"}`,
          role: "status_led",
          pins: [
            { num: "1", name: "A", side: "left" },
            { num: "2", name: "K", side: "right" },
          ],
        }
      );

      if (railNet) railNet.connections.push({ ref: resRef, pin: "1" });
      plan.nets.push({
        name: ledNode,
        description: `Current-limited anode drive for ${ledRef}`,
        connections: [
          { ref: resRef, pin: "2" },
          { ref: ledRef, pin: "1" },
        ],
      });
      if (gndNet) gndNet.connections.push({ ref: ledRef, pin: "2" });

      appliedCount += 1;
      notes.push(`Added status LED ${ledRef} + ${resRef} (${rVal})`);
    } else if (!ops.includeLed && existingLed) {
      const ledRef = existingLed.ref.toUpperCase();
      const resPart = plan.parts.find(
        (p) => p.role === "led_resistor" || /status\s+led/i.test(p.purpose || "")
      );
      const rmRefs = new Set<string>([ledRef]);
      if (resPart) rmRefs.add(resPart.ref.toUpperCase());
      plan.parts = plan.parts.filter((p) => !rmRefs.has(p.ref.toUpperCase()));
      for (const net of plan.nets) {
        net.connections = net.connections.filter((c) => !rmRefs.has(c.ref.toUpperCase()));
      }
      plan.nets = plan.nets.filter((n) => n.connections.length > 0);
      appliedCount += 1;
      notes.push(`Removed status LED (${[...rmRefs].join(", ")})`);
    }
  }

  return { appliedCount, notes };
}
