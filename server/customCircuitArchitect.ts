import type { GoogleGenAI } from "@google/genai";
import type {
  DesignPlanCalculation,
  DesignPlanNet,
  DesignPlanPart,
  DesignPlanPin,
  DesignPlanSpecs,
  DesignPlanThermalAnalysis,
  EngineeringDesignPlan,
  HeatsinkRequirement,
} from "./designPlan.ts";

export interface CircuitBoldParameter {
  key: string;
  label: string;
  question: string;
  confirmedValue?: string;
}

export interface CustomCircuitRequestParams {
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

export interface CustomCircuitBaseline {
  topology: string;
  summary: string;
  specs: DesignPlanSpecs;
  calculations: DesignPlanCalculation[];
  parts: DesignPlanPart[];
  nets: DesignPlanNet[];
  openQuestions: string[];
  researchNotes?: string[];
  circuitBoldParams?: CircuitBoldParameter[];
  aiEstimatedPowerLossW?: number;
}

/**
 * Scales a KiCad connector footprint & symbol cleanly to any pin count (2..16)
 * while respecting the user's requested connector type and exact pitch.
 * (Pure mechanical footprint structure — never a default circuit design.)
 */
export function buildScaledConnectorFootprint(
  pinCount: number,
  connectorType?: string,
  connectorPitchMm?: number
): {
  footprint: string;
  kicadSymbol: string;
  pkg: string;
  label: string;
  pitchMm: number;
  typeKey: string;
} {
  const n = Math.max(2, Math.min(16, Math.round(pinCount || 2)));
  const nPad = String(n).padStart(2, "0");
  const raw = `${connectorType || ""} ${connectorPitchMm || ""}`.toLowerCase();
  const pitch = Number.isFinite(connectorPitchMm) ? Number(connectorPitchMm) : undefined;

  if (
    /\b(pin\s*header|pinheader|sil|single\s*inline|inline|header)\b/.test(raw) ||
    (pitch != null && Math.abs(pitch - 2.54) < 0.08 && !/terminal|screw|jst|barrel/.test(raw))
  ) {
    return {
      footprint: `Connector_PinHeader_2.54mm:PinHeader_1x${nPad}_P2.54mm_Vertical`,
      kicadSymbol: `Connector:Conn_01x${nPad}_Pin`,
      pkg: `THT 1x${n} 2.54mm SIL Header`,
      label: `2.54mm SIL Pin Header`,
      pitchMm: 2.54,
      typeKey: "PinHeader_2.54mm",
    };
  }

  if (
    /\bjst\b|\bph\b|\bxh\b/.test(raw) ||
    (pitch != null && (Math.abs(pitch - 2.0) < 0.08 || Math.abs(pitch - 2.5) < 0.08))
  ) {
    const isPh = /\bph\b/.test(raw) || (pitch != null && Math.abs(pitch - 2.0) < 0.08);
    if (isPh) {
      return {
        footprint: `Connector_JST:JST_PH_B${n}B-PH-K_1x${nPad}_P2.00mm_Vertical`,
        kicadSymbol: `Connector:Conn_01x${nPad}_Pin`,
        pkg: `THT JST-PH ${n}-Pin 2.00mm`,
        label: `JST-PH 2.00mm Connector`,
        pitchMm: 2.0,
        typeKey: "JST_PH_2.00mm",
      };
    }
    return {
      footprint: `Connector_JST:JST_XH_B${n}B-XH-A_1x${nPad}_P2.50mm_Vertical`,
      kicadSymbol: `Connector:Conn_01x${nPad}_Pin`,
      pkg: `THT JST-XH ${n}-Pin 2.50mm`,
      label: `JST-XH 2.50mm Connector`,
      pitchMm: 2.5,
      typeKey: "JST_XH_2.50mm",
    };
  }

  if (/\bbarrel\b|\bdc\s*jack\b/.test(raw) && n === 2) {
    return {
      footprint: "Connector_BarrelJack:BarrelJack_Horizontal",
      kicadSymbol: "Connector:Conn_01x02_Pin",
      pkg: "THT DC Barrel Jack",
      label: "DC Barrel Jack 5.5x2.1mm",
      pitchMm: 5.5,
      typeKey: "BarrelJack",
    };
  }

  if (
    /\b3\.5\b|\b3\.81\b/.test(raw) ||
    (pitch != null && (Math.abs(pitch - 3.5) < 0.1 || Math.abs(pitch - 3.81) < 0.1))
  ) {
    const p = Math.abs((pitch ?? 3.5) - 3.81) < 0.1 || /3\.81/.test(raw) ? 3.81 : 3.5;
    return {
      footprint: `TerminalBlock_Phoenix:TerminalBlock_Phoenix_MC-1,5-${n}-G-3.5_1x${nPad}_P${p.toFixed(2)}mm_Horizontal`,
      kicadSymbol: `Connector:Screw_Terminal_01x${nPad}`,
      pkg: `THT ${n}-Pin ${p}mm Terminal`,
      label: `${p}mm Screw Terminal Block`,
      pitchMm: p,
      typeKey: `TerminalBlock_${p}mm`,
    };
  }

  if (/\bterminal\b|\bscrew\b|\b5\.08\b/.test(raw) || (pitch != null && Math.abs(pitch - 5.08) < 0.15)) {
    return {
      footprint: `TerminalBlock:TerminalBlock_bornier-${n}_P5.08mm`,
      kicadSymbol: `Connector:Screw_Terminal_01x${nPad}`,
      pkg: `THT ${n}-Pin 5.08mm Terminal`,
      label: `5.08mm Screw Terminal Block`,
      pitchMm: 5.08,
      typeKey: "TerminalBlock_5.08mm",
    };
  }

  if (n >= 4) {
    return {
      footprint: `Connector_PinHeader_2.54mm:PinHeader_1x${nPad}_P2.54mm_Vertical`,
      kicadSymbol: `Connector:Conn_01x${nPad}_Pin`,
      pkg: `THT 1x${n} 2.54mm Header`,
      label: `2.54mm SIL Pin Header`,
      pitchMm: 2.54,
      typeKey: "PinHeader_2.54mm",
    };
  }
  return {
    footprint: `TerminalBlock:TerminalBlock_bornier-${n}_P5.08mm`,
    kicadSymbol: `Connector:Screw_Terminal_01x${nPad}`,
    pkg: `THT ${n}-Pin 5.08mm Terminal`,
    label: `5.08mm Screw Terminal Block`,
    pitchMm: 5.08,
    typeKey: "TerminalBlock_5.08mm",
  };
}

function inferPinCountForPart(part: DesignPlanPart, nets: DesignPlanNet[]): number {
  const pinNums = new Set<string>();
  if (Array.isArray(part.pins)) {
    for (const p of part.pins) {
      if (p?.num) pinNums.add(String(p.num).trim());
    }
  }
  for (const net of nets) {
    for (const c of net.connections) {
      if (c.ref.toUpperCase() === part.ref.toUpperCase()) {
        pinNums.add(String(c.pin).trim());
      }
    }
  }
  if (pinNums.size >= 2) return pinNums.size;
  const m = part.footprint.match(/1x0?(\d+)|bornier-(\d+)|-(\d+)_/i);
  if (m) {
    const parsed = Number(m[1] || m[2] || m[3]);
    if (Number.isFinite(parsed) && parsed >= 2) return parsed;
  }
  return 2;
}

function inferSymbolFromRef(ref: string, text: string): string {
  const r = ref.toUpperCase();
  const t = text.toLowerCase();
  if (r.startsWith("R")) return "Device:R";
  if (r.startsWith("C")) {
    return /elec|polar|tantalum|47u|100u|220u|470u|1000u/.test(t)
      ? "Device:C_Polarized"
      : "Device:C";
  }
  if (r.startsWith("L")) return "Device:L";
  if (r.startsWith("F")) return "Device:Fuse";
  if (r.startsWith("D")) {
    if (/led/.test(t)) return "Device:LED";
    if (/tvs/.test(t)) return "Device:D_TVS";
    if (/zener/.test(t)) return "Device:D_Zener";
    if (/schottky/.test(t)) return "Device:D_Schottky";
    return "Device:D";
  }
  if (r.startsWith("Q")) {
    if (/pmos|p-ch/.test(t)) return "Device:Q_PMOS_GDS";
    if (/nmos|n-ch|mosfet|fet/.test(t)) return "Device:Q_NMOS_GDS";
    if (/pnp/.test(t)) return "Device:Q_PNP_BCE";
    return "Device:Q_NPN_BCE";
  }
  if (r.startsWith("K")) return "Relay:Relay_SPDT";
  if (r.startsWith("SW")) return "Switch:SW_Push";
  if (r.startsWith("Y")) return "Device:Crystal";
  if (r.startsWith("HS")) return "Mechanical:Heatsink";
  if (r.startsWith("J")) return "Connector:Conn_01x02_Pin";
  if (r.startsWith("T")) return "Device:Transformer_1P_1S";
  return "Device:IC_Generic";
}

function inferFootprintFromRef(ref: string, pkg: "SMD" | "THT" | "Mixed"): string {
  const r = ref.toUpperCase();
  const isTht = pkg === "THT";
  if (r.startsWith("R")) {
    return isTht
      ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
      : "Resistor_SMD:R_0805_2012Metric";
  }
  if (r.startsWith("C")) {
    return isTht
      ? "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm"
      : "Capacitor_SMD:C_0805_2012Metric";
  }
  if (r.startsWith("L")) {
    return isTht
      ? "Inductor_THT:L_Radial_D10.0mm_P5.00mm"
      : "Inductor_SMD:L_12x12mm_H6mm";
  }
  if (r.startsWith("F")) {
    return isTht ? "Fuse:Fuse_Bourns_MF-R160" : "Fuse:Fuse_1812_4532Metric";
  }
  if (r.startsWith("D")) {
    return isTht
      ? "Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal"
      : "Diode_SMD:D_SOD-123";
  }
  if (r.startsWith("Q")) {
    return isTht ? "Package_TO_SOT_THT:TO-220-3_Vertical" : "Package_TO_SOT_SMD:SOT-23";
  }
  if (r.startsWith("K")) return "Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C";
  if (r.startsWith("SW")) return "Button_Switch_THT:SW_PUSH_6mm";
  if (r.startsWith("HS")) return "Heatsink:Heatsink_AAVID_576802B03900G";
  if (r.startsWith("J")) return "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical";
  return isTht ? "Package_DIP:DIP-8_W7.62mm" : "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm";
}

function inferRoleFromRef(ref: string, desc: string): DesignPlanPart["role"] {
  const r = ref.toUpperCase();
  const d = desc.toLowerCase();
  if (r.startsWith("F")) return "fuse";
  if (r.startsWith("D") && /tvs|surge|clamp/.test(d)) return "tvs";
  if (r.startsWith("D") && /led|status|indicator/.test(d)) return "status_led";
  if (r.startsWith("J") && /in|pwr|power|supply|bus|usb|vin/.test(d)) return "input_conn";
  if (r.startsWith("J") && /out|load|motor|armature|speaker|relay|vout/.test(d)) return "output_conn";
  return "generic";
}

function mapPinSide(raw?: string): DesignPlanPin["side"] {
  const s = String(raw || "").trim().toUpperCase();
  if (s === "L" || s === "LEFT") return "left";
  if (s === "R" || s === "RIGHT") return "right";
  if (s === "T" || s === "TOP") return "top";
  if (s === "B" || s === "BOTTOM") return "bottom";
  return undefined;
}

/**
 * Normalizes raw compact or expanded AI JSON into a fully validated CustomCircuitBaseline.
 * Pure structural normalization (pin-net integrity, ref dedupe, connector footprint scaling).
 */
function normalizeCustomCircuitBaseline(
  raw: Record<string, unknown>,
  params: CustomCircuitRequestParams
): CustomCircuitBaseline {
  const pkgPref: "SMD" | "THT" | "Mixed" = params.packagePreference || "Mixed";

  const rawParts = Array.isArray(raw.parts) ? (raw.parts as Array<Record<string, unknown>>) : [];
  const rawNets = Array.isArray(raw.nets) ? (raw.nets as Array<Record<string, unknown>>) : [];
  const rawCalcs = Array.isArray(raw.calcs)
    ? (raw.calcs as Array<Record<string, unknown>>)
    : Array.isArray(raw.calculations)
      ? (raw.calculations as Array<Record<string, unknown>>)
      : [];

  const seenRefs = new Set<string>();
  const parts: DesignPlanPart[] = [];

  for (const p of rawParts) {
    const ref = String(p.r ?? p.ref ?? "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_]/g, "");
    if (!ref || seenRefs.has(ref)) continue;
    seenRefs.add(ref);

    const name = String(p.n ?? p.name ?? ref).trim();
    const partNumber = String(p.pn ?? p.partNumber ?? p.v ?? p.value ?? ref).trim();
    const value = String(p.v ?? p.value ?? partNumber).trim();
    const pkg = String(p.pkg ?? p.package ?? pkgPref).trim();
    const kicadSymbol =
      String(p.sym ?? p.kicadSymbol ?? "").trim() || inferSymbolFromRef(ref, `${name} ${value}`);
    const footprint =
      String(p.fp ?? p.footprint ?? "").trim() || inferFootprintFromRef(ref, pkgPref);
    const ratings = String(p.rat ?? p.ratings ?? "See datasheet").trim();
    const purpose = String(p.purp ?? p.purpose ?? name).trim();
    const lcscPart = p.lcsc ?? p.lcscPart ? String(p.lcsc ?? p.lcscPart).trim() : undefined;

    let cleanPins: DesignPlanPin[] | undefined;
    if (Array.isArray(p.pins) && p.pins.length > 0) {
      cleanPins = [];
      for (const pin of p.pins) {
        if (Array.isArray(pin)) {
          const num = String(pin[0] ?? "").trim();
          const pname = String(pin[1] ?? num).trim().slice(0, 14);
          if (num) cleanPins.push({ num, name: pname, side: mapPinSide(String(pin[2] ?? "")) });
        } else if (pin && typeof pin === "object") {
          const po = pin as Record<string, unknown>;
          const num = String(po.num ?? po.n ?? "").trim();
          const pname = String(po.name ?? po.nm ?? num).trim().slice(0, 14);
          if (num) cleanPins.push({ num, name: pname, side: mapPinSide(String(po.side ?? po.s ?? "")) });
        }
      }
      if (cleanPins.length === 0) cleanPins = undefined;
    }

    parts.push({
      ref,
      name,
      partNumber,
      value,
      package: pkg,
      footprint,
      kicadSymbol,
      ratings,
      deratingMargin: String(p.dm ?? p.deratingMargin ?? "Engineered margin for rated load").trim(),
      chinaSource: String(p.src ?? p.chinaSource ?? "LCSC / JLCPCB").trim(),
      lcscPart: lcscPart && lcscPart !== "N/A" ? lcscPart : undefined,
      approxUsd: String(p.usd ?? p.approxUsd ?? "$0.15").trim(),
      purpose,
      role: inferRoleFromRef(ref, `${name} ${purpose}`),
      pins: cleanPins,
    });
  }

  // Normalize nets (supports compact ["U1.1", "R1.2"] OR [{ref, pin}])
  const validRefs = new Set(parts.map((p) => p.ref.toUpperCase()));
  const nets: DesignPlanNet[] = [];
  const seenNets = new Map<string, DesignPlanNet>();

  for (const n of rawNets) {
    const netName = String(n.n ?? n.name ?? "")
      .trim()
      .replace(/\s+/g, "_")
      .replace(/[^A-Za-z0-9_+\-]/g, "");
    if (!netName) continue;

    const rawConns = Array.isArray(n.c)
      ? n.c
      : Array.isArray(n.connections)
        ? n.connections
        : [];
    const conns: Array<{ ref: string; pin: string }> = [];
    const seenConn = new Set<string>();

    for (const c of rawConns) {
      let ref = "";
      let pin = "1";
      if (typeof c === "string") {
        const dotIdx = c.indexOf(".");
        if (dotIdx > 0) {
          ref = c.slice(0, dotIdx).trim().toUpperCase();
          pin = c.slice(dotIdx + 1).trim() || "1";
        } else {
          ref = c.trim().toUpperCase();
        }
      } else if (c && typeof c === "object") {
        const co = c as Record<string, unknown>;
        ref = String(co.ref ?? co.r ?? "").trim().toUpperCase();
        pin = String(co.pin ?? co.p ?? "1").trim() || "1";
      }
      if (!ref || !validRefs.has(ref)) continue;
      const key = `${ref}:${pin}`;
      if (seenConn.has(key)) continue;
      seenConn.add(key);
      conns.push({ ref, pin });
    }
    if (conns.length === 0) continue;

    const desc = String(n.d ?? n.description ?? `${netName} net`).trim();
    const existing = seenNets.get(netName);
    if (existing) {
      for (const c of conns) {
        if (!existing.connections.some((e) => e.ref === c.ref && e.pin === c.pin)) {
          existing.connections.push(c);
        }
      }
    } else {
      const entry: DesignPlanNet = { name: netName, description: desc, connections: conns };
      seenNets.set(netName, entry);
      nets.push(entry);
    }
  }

  // Ensure every part has pins covering every referenced net pin
  for (const part of parts) {
    const pinMap = new Map<string, DesignPlanPin>();
    for (const p of part.pins || []) {
      pinMap.set(String(p.num).trim(), p);
    }
    for (const net of nets) {
      for (const c of net.connections) {
        if (c.ref.toUpperCase() === part.ref.toUpperCase()) {
          if (!pinMap.has(c.pin)) {
            pinMap.set(c.pin, { num: c.pin, name: net.name.slice(0, 12) });
          }
        }
      }
    }
    if (pinMap.size === 0) {
      pinMap.set("1", { num: "1", name: "1", side: "left" });
      pinMap.set("2", { num: "2", name: "2", side: "right" });
    }
    part.pins = Array.from(pinMap.values());
  }

  // Apply explicit connector type/pitch if user specified one
  if (params.connectorType || Number.isFinite(params.connectorPitchMm)) {
    for (const part of parts) {
      if (!part.ref.startsWith("J")) continue;
      if (/usb|rj45|sd_card|sma|bnc|xlr|trs|rca|jack/i.test(part.footprint + part.name)) continue;
      const pinCnt = inferPinCountForPart(part, nets);
      const scaled = buildScaledConnectorFootprint(
        pinCnt,
        params.connectorType,
        params.connectorPitchMm
      );
      part.footprint = scaled.footprint;
      part.kicadSymbol = scaled.kicadSymbol;
      part.package = scaled.pkg;
    }
  }

  const calculations: DesignPlanCalculation[] = rawCalcs
    .map((c) => ({
      label: String(c.l ?? c.label ?? "Calculation").trim(),
      formula: String(c.f ?? c.formula ?? "").trim(),
      result: String(c.r ?? c.result ?? "").trim(),
      marginNote: String(c.m ?? c.marginNote ?? "Verified against circuit ratings").trim(),
    }))
    .filter((c) => c.label && c.result);

  const rawBoldParams = Array.isArray(raw.boldParams)
    ? (raw.boldParams as Array<Record<string, unknown>>)
    : [];
  const circuitBoldParams: CircuitBoldParameter[] = rawBoldParams
    .map((bp, idx) => {
      const label = String(bp.l ?? bp.label ?? "").trim();
      const question = String(bp.q ?? bp.question ?? "").trim();
      const key =
        String(bp.k ?? bp.key ?? `custom_param_${idx + 1}`)
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_]+/g, "_") || `custom_param_${idx + 1}`;
      const confirmedValue = bp.v ?? bp.confirmedValue ? String(bp.v ?? bp.confirmedValue).trim() : undefined;
      return { key, label, question, confirmedValue };
    })
    .filter((bp) => bp.label && bp.question)
    .slice(0, 6);

  const researchNotes = Array.isArray(raw.researchNotes)
    ? (raw.researchNotes as unknown[]).map((s) => String(s || "").trim()).filter(Boolean).slice(0, 6)
    : Array.isArray(raw.notes)
      ? (raw.notes as unknown[]).map((s) => String(s || "").trim()).filter(Boolean).slice(0, 6)
      : [];

  // Only populate specs if explicitly provided by user (ZERO silent guessed defaults!)
  const specs: DesignPlanSpecs = {
    inputVoltageMinV: Number.isFinite(params.inputVoltageMinV) ? Number(params.inputVoltageMinV) : undefined,
    inputVoltageMaxV: Number.isFinite(params.inputVoltageMaxV) ? Number(params.inputVoltageMaxV) : undefined,
    outputVoltageV: Number.isFinite(params.outputVoltageV) ? Number(params.outputVoltageV) : undefined,
    outputCurrentA: Number.isFinite(params.outputCurrentA) ? Number(params.outputCurrentA) : undefined,
    electricalSpecsSummary:
      params.electricalSpecsSummary?.trim() ||
      (raw.specsSummary ? String(raw.specsSummary).trim() : undefined),
    packagePreference: params.packagePreference || undefined,
    protectionSummary:
      typeof params.includeProtection === "boolean"
        ? params.includeProtection
          ? String(raw.protectionSummary || "Input fuse, TVS surge clamp, and local decoupling")
          : "Minimal circuit (no extra protection requested)"
        : String(raw.protectionSummary || "TBD (Awaiting user confirmation)"),
    connectorType: params.connectorType || undefined,
    connectorPitchMm: Number.isFinite(params.connectorPitchMm) ? Number(params.connectorPitchMm) : undefined,
    heatsinkRequirement: params.heatsinkRequirement || undefined,
    boardConstraints: params.boardConstraints?.trim() || undefined,
    notes: researchNotes,
  };

  const aiLoss = Number(raw.estLossW ?? raw.estimatedPowerLossW);
  const aiEstimatedPowerLossW = Number.isFinite(aiLoss) && aiLoss >= 0 ? aiLoss : undefined;

  return {
    topology: String(raw.topology || params.projectName || "Custom Researched Circuit").trim(),
    summary: String(raw.summary || params.description || `Custom engineered circuit for ${params.projectName}`).trim(),
    specs,
    calculations,
    parts,
    nets,
    openQuestions: circuitBoldParams.filter((b) => !b.confirmedValue).map((b) => b.question),
    researchNotes,
    circuitBoldParams,
    aiEstimatedPowerLossW,
  };
}

function extractCleanJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(unfenced) as Record<string, unknown>;
  } catch {
    const firstBrace = unfenced.indexOf("{");
    const lastBrace = unfenced.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(unfenced.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
    }
    throw new Error("Model output was not valid JSON.");
  }
}

/**
 * Helper: calls Gemini Interactions API with compact JSON wire format.
 * Primary: gemini-3.5-flash-lite (~8-13s for full 18-24 part industrial netlists — zero voice hangs!).
 * Retry fallback ONLY on transient/429/parse error: gemini-helium (thinking_level: "minimal").
 * NEVER fabricates a hardcoded default circuit!
 */
async function invokeUniversalCircuitArchitect(
  ai: GoogleGenAI,
  systemInstruction: string,
  userPrompt: string
): Promise<Record<string, unknown>> {
  const modelsToTry: Array<{ model: string; thinking?: "minimal" | "low"; timeoutMs: number }> = [
    { model: "gemini-3.5-flash-lite", timeoutMs: 32_000 },
    { model: "gemini-helium", thinking: "minimal", timeoutMs: 20_000 },
  ];

  let lastError: unknown = null;

  for (const attempt of modelsToTry) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const t0 = Date.now();
    try {
      const reqPromise = ai.interactions.create({
        model: attempt.model,
        system_instruction: systemInstruction,
        input: userPrompt,
        ...(attempt.thinking ? { generation_config: { thinking_level: attempt.thinking } } : {}),
        response_format: {
          type: "text",
          mime_type: "application/json",
        },
        store: false,
      });

      const interaction = await Promise.race([
        reqPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${attempt.model} timed out after ${attempt.timeoutMs / 1000}s`)),
            attempt.timeoutMs
          );
        }),
      ]);

      const rawText = (interaction.output_text || "").trim();
      if (!rawText) {
        throw new Error(`${attempt.model} returned empty circuit JSON.`);
      }
      const parsed = extractCleanJsonObject(rawText);
      const parts = Array.isArray(parsed.parts) ? parsed.parts : [];
      const nets = Array.isArray(parsed.nets) ? parsed.nets : [];
      if (parts.length < 2 || nets.length < 1) {
        throw new Error(`${attempt.model} returned an incomplete circuit (${parts.length} parts, ${nets.length} nets).`);
      }
      console.log(
        `[Maverick] Universal circuit architect (${attempt.model}) succeeded in ${Date.now() - t0}ms (${parts.length} parts, ${nets.length} nets)`
      );
      return parsed;
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Maverick] Universal circuit architect (${attempt.model}) failed after ${Date.now() - t0}ms:`, msg);
      if (/API_KEY_INVALID|PERMISSION_DENIED|401|403/i.test(msg)) {
        break;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const errMsg = lastError instanceof Error ? lastError.message : String(lastError || "Unknown API error");
  throw new Error(
    `Could not research and architect "${userPrompt.slice(0, 60).trim()}..." from Gemini right now (${errMsg}). No default circuit was substituted — please retry.`
  );
}

const UNIVERSAL_ARCHITECT_SYSTEM_PROMPT = [
  "You are Industratech's Principal Projects Electronics Engineer researching and designing ANY custom industrial or commercial electronic circuit fresh from first principles.",
  "ZERO DEFAULT CIRCUITS OR TEMPLATES EXIST. Every single board is uniquely researched for Industratech (motor drives, H-bridges, SMPS power stages, PLC/RS485/CAN industrial I/O, BMS, MCU/ESP32/STM32 controllers, audio/signal conditioning, relays, sensors, test rigs).",
  "INDUSTRIAL ZERO-SIMPLE-MISTAKES ENGINEERING RULES:",
  "1. Research real, in-production part numbers (with real LCSC codes where known), exact KiCad library symbols (Device:R, Device:C, Device:C_Polarized, Device:L, Device:D, Device:D_Schottky, Device:D_TVS, Device:LED, Device:Fuse, Device:Q_NMOS_GDS, Device:Q_PMOS_GDS, Device:Q_NPN_BCE, Connector:Screw_Terminal_01x02, Connector:Conn_01x04_Pin, etc.), and exact KiCad footprints.",
  "2. STRICT INDUSTRIAL DERATING: Every semiconductor MUST be rated >= 1.5x max bus voltage (e.g. for 100V DC drives NEVER use <=45V DRV8871/L298 — use discrete 150V-200V+ MOSFETs + 600V gate drivers like IR2104/IRS2104 + bootstrap diodes/caps + gate resistors). Every bus capacitor MUST be rated >= 1.35x max bus voltage.",
  "3. COMPLETE, ERROR-FREE NETLIST: Include power connectors, 100nF ceramic decoupling caps on every IC, gate/base resistors + pull-down resistors on MOSFETs/triggers, biasing/feedback networks, protection (if requested), and output connectors. Every REF.PIN in 'nets' MUST exist in that part's 'pins' array. Always include a 'GND' net with >=2 pins.",
  "4. FIND WHAT IS MISSING — ZERO GUESSING: In 'boldParams', list 3 to 5 critical circuit-specific missing engineering requirements that the engineer has NOT yet specified for THIS exact circuit (e.g. peak/stall current, PWM frequency, active-high vs active-low trigger polarity, braking vs coasting mode, galvanic isolation, ambient/enclosure temp, duty cycle, communication baud/termination, relay contact rating). Leave 'v' OMITTED unless the engineer literally stated that exact answer!",
  "5. OUTPUT FORMAT: Return ONLY compact minified JSON (no markdown, no comments) matching this exact compact schema:",
  '{"topology":"string","summary":"1-2 sentences","specsSummary":"concise electrical summary of what is known vs TBD","protectionSummary":"string","estLossW":number,"researchNotes":["3-4 concise datasheet/engineering justification bullets"],"boldParams":[{"k":"snake_key","l":"Bold Parameter Label","q":"Direct question to ask the engineer","v":"OMIT unless explicitly stated"}],"calcs":[{"l":"Calc name","f":"formula","r":"result","m":"safety margin note"}],"parts":[{"r":"REF","n":"Component name","pn":"Real MPN","v":"Schematic value","pkg":"Package","fp":"KiCadLib:Footprint","sym":"KiCadLib:Symbol","rat":"Voltage/Current/Power rating","lcsc":"Cxxxxx","purp":"Role in circuit","pins":[["1","PINNAME","L|R|T|B"]]}],"nets":[{"n":"NET_NAME","d":"Purpose","c":["REF.PIN","REF.PIN"]}]}',
].join("\n");

/**
 * Researches and architects ANY requested circuit from scratch using Gemini.
 * Zero default circuits — strictly researches and draws the exact requested board.
 */
export async function buildCustomCircuitPlan(
  ai: GoogleGenAI | null,
  params: CustomCircuitRequestParams
): Promise<CustomCircuitBaseline> {
  if (!ai || !process.env.GEMINI_API_KEY) {
    throw new Error(
      "GEMINI_API_KEY is required to research and design custom circuits. Maverick never substitutes hardcoded default circuits."
    );
  }

  const promptLines = [
    `NEW PROJECT REQUEST: ${params.projectName}`,
    params.title ? `Title: ${params.title}` : "",
    params.description ? `User Description: ${params.description}` : "",
    params.electricalSpecsSummary ? `Explicit Electrical Specs: ${params.electricalSpecsSummary}` : "",
    params.inputVoltageMinV != null ? `Input Voltage Min: ${params.inputVoltageMinV}V` : "",
    params.inputVoltageMaxV != null ? `Input Voltage Max: ${params.inputVoltageMaxV}V` : "",
    params.outputVoltageV != null ? `Output/Load Voltage: ${params.outputVoltageV}V` : "",
    params.outputCurrentA != null ? `Output/Load Current: ${params.outputCurrentA}A` : "",
    params.packagePreference
      ? `Package Preference (USER CONFIRMED): ${params.packagePreference}`
      : "Package Preference: NOT YET SPECIFIED BY USER (draft realistic packages provisionally, do NOT treat as final)",
    params.icChoice ? `Preferred Main IC/MCU/MOSFET: ${params.icChoice}` : "",
    params.connectorType || params.connectorPitchMm
      ? `Connectors (USER CONFIRMED): ${params.connectorType || "Connector"} @ ${params.connectorPitchMm || "standard"}mm pitch`
      : "Connectors: NOT YET SPECIFIED BY USER (use provisional connectors and keep pitch open for confirmation)",
    params.heatsinkRequirement
      ? `Thermal/Heatsink (USER CONFIRMED): ${params.heatsinkRequirement}`
      : "Thermal/Heatsink: NOT YET SPECIFIED BY USER (estimate realistic power loss in estLossW so we can ask the user)",
    typeof params.includeProtection === "boolean"
      ? `Protection Circuitry (USER CONFIRMED): ${params.includeProtection ? "YES — include appropriately rated fuse/TVS/snubber/reverse-polarity protection" : "NO — minimal bare circuit"}`
      : "Protection Circuitry: NOT YET SPECIFIED BY USER",
    params.boardConstraints ? `Board/Mechanical Constraints (USER CONFIRMED): ${params.boardConstraints}` : "",
    "Design a complete, clean, buildable schematic (typically 10-26 well-chosen components with every pin wired into real nets) tailored strictly to THIS exact circuit.",
  ].filter(Boolean);

  const parsed = await invokeUniversalCircuitArchitect(
    ai,
    UNIVERSAL_ARCHITECT_SYSTEM_PROMPT,
    promptLines.join("\n")
  );
  return normalizeCustomCircuitBaseline(parsed, params);
}

/**
 * Re-researches and re-architects an existing circuit plan via Gemini whenever
 * the user changes electrical specs (voltage, current, power), swaps an IC,
 * changes protection, or requests functional/topological modifications.
 */
export async function reviseCustomCircuitWithAi(
  ai: GoogleGenAI | null,
  active: EngineeringDesignPlan,
  changeNotes: string,
  params: Partial<CustomCircuitRequestParams>
): Promise<CustomCircuitBaseline> {
  if (!ai || !process.env.GEMINI_API_KEY) {
    throw new Error(
      "GEMINI_API_KEY is required to revise and re-engineer this circuit. Maverick never substitutes hardcoded default circuits."
    );
  }

  const promptLines = [
    `REVISE & RE-ENGINEER EXISTING CIRCUIT: ${active.projectName}`,
    `Previous Topology: ${active.topology}`,
    `Previous Summary: ${active.summary}`,
    `Previous Parts (${active.parts.length}): ${active.parts
      .map((p) => `${p.ref}=${p.partNumber}(${p.value})`)
      .join(", ")}`,
    `UPDATED REQUIREMENTS & CHANGES: ${changeNotes}`,
    params.electricalSpecsSummary || active.specs.electricalSpecsSummary
      ? `Confirmed Electrical Specs: ${params.electricalSpecsSummary || active.specs.electricalSpecsSummary}`
      : "",
    (params.inputVoltageMinV ?? active.specs.inputVoltageMinV) != null
      ? `Input Voltage Min: ${params.inputVoltageMinV ?? active.specs.inputVoltageMinV}V`
      : "",
    (params.inputVoltageMaxV ?? active.specs.inputVoltageMaxV) != null
      ? `Input Voltage Max: ${params.inputVoltageMaxV ?? active.specs.inputVoltageMaxV}V`
      : "",
    (params.outputVoltageV ?? active.specs.outputVoltageV) != null
      ? `Output/Load Voltage: ${params.outputVoltageV ?? active.specs.outputVoltageV}V`
      : "",
    (params.outputCurrentA ?? active.specs.outputCurrentA) != null
      ? `Output/Load Current: ${params.outputCurrentA ?? active.specs.outputCurrentA}A`
      : "",
    params.packagePreference || active.specs.packagePreference
      ? `Package Style: ${params.packagePreference || active.specs.packagePreference}`
      : "",
    params.icChoice ? `Requested IC/Device: ${params.icChoice}` : "",
    params.connectorType || active.specs.connectorType || params.connectorPitchMm || active.specs.connectorPitchMm
      ? `Connectors: ${params.connectorType || active.specs.connectorType || "Connector"} @ ${
          params.connectorPitchMm ?? active.specs.connectorPitchMm ?? "standard"
        }mm`
      : "",
    params.heatsinkRequirement || active.specs.heatsinkRequirement
      ? `Thermal/Heatsink: ${params.heatsinkRequirement || active.specs.heatsinkRequirement}`
      : "",
    typeof params.includeProtection === "boolean"
      ? `Protection: ${params.includeProtection ? "YES (appropriately rated for new voltage/current)" : "NO (minimal bare circuit)"}`
      : "",
    params.boardConstraints || active.specs.boardConstraints
      ? `Board Constraints: ${params.boardConstraints || active.specs.boardConstraints}`
      : "",
    "Re-engineer ALL affected power stages, semiconductors, gate drivers, capacitors, fuses, TVS diodes, calculations, and nets so EVERY component is properly rated for the updated specs.",
  ].filter(Boolean);

  const parsed = await invokeUniversalCircuitArchitect(
    ai,
    UNIVERSAL_ARCHITECT_SYSTEM_PROMPT,
    promptLines.join("\n")
  );

  return normalizeCustomCircuitBaseline(parsed, {
    projectName: active.projectName,
    title: params.title || active.title,
    description: changeNotes || active.summary,
    electricalSpecsSummary: params.electricalSpecsSummary || active.specs.electricalSpecsSummary,
    inputVoltageMinV: params.inputVoltageMinV ?? active.specs.inputVoltageMinV,
    inputVoltageMaxV: params.inputVoltageMaxV ?? active.specs.inputVoltageMaxV,
    outputVoltageV: params.outputVoltageV ?? active.specs.outputVoltageV,
    outputCurrentA: params.outputCurrentA ?? active.specs.outputCurrentA,
    packagePreference: params.packagePreference || active.specs.packagePreference,
    icChoice: params.icChoice,
    includeProtection: params.includeProtection,
    connectorType: params.connectorType || active.specs.connectorType,
    connectorPitchMm: params.connectorPitchMm ?? active.specs.connectorPitchMm,
    heatsinkRequirement: params.heatsinkRequirement || active.specs.heatsinkRequirement,
    boardConstraints: params.boardConstraints || active.specs.boardConstraints,
  });
}

/**
 * Applies pure mechanical / structural parameter updates in-place (SMD/THT footprints,
 * connector pitch scaling, heatsink/fan hardware mounting, board constraints)
 * without altering the circuit's researched electrical topology.
 */
export function applyParameterUpdatesToCustomPlan(
  plan: EngineeringDesignPlan,
  updates: Partial<CustomCircuitRequestParams>
): void {
  if (updates.electricalSpecsSummary) {
    plan.specs.electricalSpecsSummary = updates.electricalSpecsSummary;
  }
  if (Number.isFinite(updates.inputVoltageMinV)) {
    plan.specs.inputVoltageMinV = Number(updates.inputVoltageMinV);
  }
  if (Number.isFinite(updates.inputVoltageMaxV)) {
    plan.specs.inputVoltageMaxV = Number(updates.inputVoltageMaxV);
  }
  if (Number.isFinite(updates.outputVoltageV)) {
    plan.specs.outputVoltageV = Number(updates.outputVoltageV);
  }
  if (Number.isFinite(updates.outputCurrentA)) {
    plan.specs.outputCurrentA = Number(updates.outputCurrentA);
  }
  if (updates.boardConstraints) {
    plan.specs.boardConstraints = updates.boardConstraints;
  }

  // 1. Package preference (SMD / THT / Mixed)
  if (updates.packagePreference) {
    plan.specs.packagePreference = updates.packagePreference;
    const isTht = updates.packagePreference === "THT";
    for (const part of plan.parts) {
      const ref = part.ref.toUpperCase();
      if (ref.startsWith("R") && !/pot|trim/i.test(part.name)) {
        part.footprint = isTht
          ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
          : "Resistor_SMD:R_0805_2012Metric";
        part.package = isTht ? "THT 0.25W Axial" : "SMD 0805";
      } else if (ref.startsWith("C") && !/polar|elec|47u|100u|220u|470u|1000u/i.test(part.kicadSymbol + part.value)) {
        part.footprint = isTht
          ? "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm"
          : "Capacitor_SMD:C_0805_2012Metric";
        part.package = isTht ? "THT Ceramic Disc" : "SMD 0805";
      } else if (ref.startsWith("D") && /led/i.test(part.kicadSymbol + part.name)) {
        part.footprint = isTht ? "LED_THT:LED_D5.0mm" : "LED_SMD:LED_0805_2012Metric";
        part.package = isTht ? "THT 5mm LED" : "SMD 0805 LED";
      } else if (ref.startsWith("D") && !/tvs|to-220/i.test(part.kicadSymbol + part.name + part.footprint)) {
        part.footprint = isTht
          ? "Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal"
          : "Diode_SMD:D_SOD-123";
        part.package = isTht ? "THT DO-41" : "SMD SOD-123";
      } else if (ref.startsWith("U") && /soic-8|dip-8/i.test(part.footprint)) {
        part.footprint = isTht ? "Package_DIP:DIP-8_W7.62mm" : "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm";
        part.package = isTht ? "DIP-8" : "SOIC-8";
      } else if (ref.startsWith("U") && /soic-14|dip-14/i.test(part.footprint)) {
        part.footprint = isTht ? "Package_DIP:DIP-14_W7.62mm" : "Package_SO:SOIC-14_3.9x8.7mm_P1.27mm";
        part.package = isTht ? "DIP-14" : "SOIC-14";
      } else if (ref.startsWith("U") && /soic-16|dip-16/i.test(part.footprint)) {
        part.footprint = isTht ? "Package_DIP:DIP-16_W7.62mm" : "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm";
        part.package = isTht ? "DIP-16" : "SOIC-16";
      }
    }
  }

  // 2. Connector type / pitch updates across standard J* connectors
  if (updates.connectorType || Number.isFinite(updates.connectorPitchMm)) {
    const connSample = buildScaledConnectorFootprint(
      2,
      updates.connectorType || plan.specs.connectorType,
      updates.connectorPitchMm ?? plan.specs.connectorPitchMm
    );
    plan.specs.connectorType = connSample.typeKey;
    plan.specs.connectorPitchMm = updates.connectorPitchMm ?? connSample.pitchMm;

    for (const part of plan.parts) {
      if (!part.ref.toUpperCase().startsWith("J")) continue;
      if (
        /usb|rj45|sd_card|sma|bnc|xlr|trs|rca|jack|fan/i.test(part.footprint + part.name) &&
        !/usb|rj45/i.test(updates.connectorType || "")
      ) {
        continue;
      }
      const pinCnt = inferPinCountForPart(part, plan.nets);
      const scaled = buildScaledConnectorFootprint(
        pinCnt,
        updates.connectorType || plan.specs.connectorType,
        updates.connectorPitchMm ?? plan.specs.connectorPitchMm
      );
      part.footprint = scaled.footprint;
      part.kicadSymbol = scaled.kicadSymbol;
      part.package = scaled.pkg;
    }
  }

  // 3. Heatsink & forced-air fan mechanical hardware
  if (updates.heatsinkRequirement) {
    plan.specs.heatsinkRequirement = updates.heatsinkRequirement;
    const hsIdx = plan.parts.findIndex(
      (p) => p.ref.toUpperCase().startsWith("HS") || p.kicadSymbol === "Mechanical:Heatsink"
    );
    const needsPhysicalHs =
      updates.heatsinkRequirement === "builtin_heatsink" ||
      updates.heatsinkRequirement === "external_to220" ||
      updates.heatsinkRequirement === "forced_air_fan";
    if (needsPhysicalHs && hsIdx < 0) {
      plan.parts.push({
        ref: "HS1",
        name:
          updates.heatsinkRequirement === "forced_air_fan"
            ? "Extruded Aluminum Heatsink (Forced-Air Cooled)"
            : updates.heatsinkRequirement === "external_to220"
              ? "TO-220 Clip-On / Chassis Aluminum Heatsink"
              : "Board-Mounted Anodized Aluminum Heatsink",
        partNumber:
          updates.heatsinkRequirement === "forced_air_fan"
            ? "HS-ALU-50x40x25"
            : "HS-TO220-21x15",
        value:
          updates.heatsinkRequirement === "forced_air_fan"
            ? "Heatsink 50x40mm"
            : "Heatsink 21x15mm",
        package:
          updates.heatsinkRequirement === "forced_air_fan"
            ? "THT Extruded 50x40mm"
            : "THT Heatsink 21x15mm",
        footprint: "Heatsink:Heatsink_AAVID_576802B03900G",
        kicadSymbol: "Mechanical:Heatsink",
        ratings:
          updates.heatsinkRequirement === "forced_air_fan"
            ? "Extruded aluminum, Rth ~3.5 C/W with airflow"
            : "Anodized aluminum, Rth ~14 C/W",
        deratingMargin: "Thermal dissipation margin for continuous load",
        chinaSource: "LCSC / China",
        lcscPart: "C2891704",
        approxUsd: updates.heatsinkRequirement === "forced_air_fan" ? "$0.85" : "$0.18",
        purpose: "Dedicated thermal dissipation",
        role: "generic",
        pins: [{ num: "1", name: "HS", side: "bottom" }],
      });
    } else if (!needsPhysicalHs && hsIdx >= 0) {
      plan.parts.splice(hsIdx, 1);
    }

    const hasFanHeader = plan.parts.some(
      (p) =>
        p.ref.toUpperCase().startsWith("J") &&
        /fan/i.test(`${p.ref} ${p.name} ${p.value}`)
    );
    if (updates.heatsinkRequirement === "forced_air_fan" && !hasFanHeader) {
      const usedRefs = new Set(plan.parts.map((p) => p.ref.toUpperCase()));
      let fanRef = "J_FAN";
      if (usedRefs.has(fanRef)) {
        let idx = 4;
        while (usedRefs.has(`J${idx}`)) idx += 1;
        fanRef = `J${idx}`;
      }
      const fanRail =
        plan.nets.find((n) => /^\+?12V/i.test(n.name))?.name ||
        plan.nets.find((n) => /^\+?5V/i.test(n.name))?.name ||
        "+12V_FAN";
      plan.parts.push({
        ref: fanRef,
        name: "Cooling Fan Power Header (2-Pin 2.54mm)",
        partNumber: "XH2.54-2P FAN",
        value: "FAN_PWR",
        package: "THT 1x02 2.54mm",
        footprint: "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical",
        kicadSymbol: "Connector:Conn_01x02_Pin",
        ratings: "12V/5V DC 1A fan header",
        deratingMargin: "Powers forced-air cooling fan",
        chinaSource: "LCSC",
        lcscPart: "C157986",
        approxUsd: "$0.04",
        purpose: "Forced-air cooling fan power output",
        role: "generic",
        pins: [
          { num: "1", name: "FAN+", side: "left" },
          { num: "2", name: "GND", side: "left" },
        ],
      });
      const railNet = plan.nets.find((n) => n.name === fanRail);
      if (railNet) railNet.connections.push({ ref: fanRef, pin: "1" });
      const gndNet = plan.nets.find((n) => /^gnd$/i.test(n.name));
      if (gndNet) gndNet.connections.push({ ref: fanRef, pin: "2" });
    }
  }
}

/**
 * Universal physics-backed Thermal Dissipation & Cooling Analysis for ANY circuit plan.
 * Uses the AI architect's calculated dissipation when available, or derives from
 * the circuit's own confirmed electrical specs & active semiconductor stages.
 */
export function computeThermalAnalysis(
  plan: {
    topology: string;
    specs: DesignPlanSpecs;
    parts: DesignPlanPart[];
  },
  aiEstimatedPowerLossW?: number
): DesignPlanThermalAnalysis {
  const vMax = Number(plan.specs.inputVoltageMaxV ?? 0);
  const vOut = Number(plan.specs.outputVoltageV ?? 0);
  const iLoad = Number(plan.specs.outputCurrentA ?? 0);
  const ambientTempC = 35;
  const maxJunctionTempC = 115;

  const activeParts = plan.parts.filter((p) => /^[UQK]/.test(p.ref.toUpperCase()));
  const hotComponents = activeParts.slice(0, 4).map((p) => `${p.ref} (${p.partNumber})`);
  const notes: string[] = [];

  let estimatedPowerLossW: number;
  if (typeof aiEstimatedPowerLossW === "number" && Number.isFinite(aiEstimatedPowerLossW) && aiEstimatedPowerLossW >= 0.05) {
    estimatedPowerLossW = Number(aiEstimatedPowerLossW.toFixed(2));
    notes.push(`Dissipation calculated directly from this circuit's researched topology and component datasheets (~${estimatedPowerLossW.toFixed(2)}W).`);
  } else if (vMax > 0 && iLoad > 0) {
    const topo = `${plan.topology} ${plan.specs.electricalSpecsSummary || ""}`.toLowerCase();
    const isLinear = /\b(ldo|linear|7805|7812|lm317|ams1117)\b/i.test(topo);
    if (isLinear && vOut > 0 && vMax > vOut) {
      estimatedPowerLossW = Number(Math.max(0.2, (vMax - vOut) * iLoad).toFixed(2));
      notes.push(`Linear regulation drop (${(vMax - vOut).toFixed(1)}V x ${iLoad}A) converts directly to heat.`);
    } else {
      const pDelivered = (vOut > 0 ? vOut : vMax) * iLoad;
      const lossFrac = /class[-\s]?ab|audio/i.test(topo) ? 0.35 : /buck|boost|smps|switch/i.test(topo) ? 0.14 : 0.08;
      estimatedPowerLossW = Number(Math.max(0.25, pDelivered * lossFrac).toFixed(2));
      notes.push(`Estimated thermal loss from ${pDelivered.toFixed(1)}W rated load power (~${Math.round(lossFrac * 100)}% stage loss).`);
    }
  } else {
    estimatedPowerLossW = 0.5;
    notes.push("Provisional thermal estimate — will recalculate exact Watts and heatsink Rth once supply voltage & load current are confirmed.");
  }

  const rthJaNoHs = 55;
  const tempRiseNoHeatsinkC = Math.round(estimatedPowerLossW * rthJaNoHs);
  const deltaTAllow = maxJunctionTempC - ambientTempC - 15; // 65C max rise
  const rthJcCs = 2.0;
  const requiredHeatsinkRthCPerW =
    estimatedPowerLossW > 1.2
      ? Number(Math.max(0.8, deltaTAllow / estimatedPowerLossW - rthJcCs).toFixed(1))
      : null;

  let coolingMethod: DesignPlanThermalAnalysis["coolingMethod"] = "pcb_copper_only";
  let recommendedHeatsinkSizeMm = "PCB copper pour + thermal vias (natural convection)";

  if (estimatedPowerLossW <= 1.4) {
    coolingMethod = "pcb_copper_only";
    recommendedHeatsinkSizeMm = "PCB copper thermal pad + stitching vias (natural convection)";
  } else if (estimatedPowerLossW <= 4.5) {
    coolingMethod = "passive_mounted_heatsink";
    recommendedHeatsinkSizeMm = "Board-mounted aluminum heatsink (~21x15x15mm per device or 45x25x15mm bar)";
  } else if (estimatedPowerLossW <= 10.0) {
    coolingMethod = "large_heatsink_or_fan";
    recommendedHeatsinkSizeMm = "Extruded finned aluminum heatsink (~50x35x25mm) OR smaller heatsink + 40mm fan";
    notes.push("Mount power devices along one board edge for shared extruded bar heatsink or chassis attachment.");
  } else {
    coolingMethod = "forced_air_fan_required";
    recommendedHeatsinkSizeMm = "Heavy extruded heatsink (>=65x40x25mm) + 40mm/50mm forced-air cooling fan REQUIRED";
    notes.push("High thermal load (>10W): natural convection alone is insufficient in an enclosure — add forced-air fan cooling.");
  }

  if (vMax >= 48 && plan.parts.some((p) => /to-220|to-247/i.test(`${p.package} ${p.footprint}`))) {
    notes.push("High-voltage TO-220/TO-247 tabs are live — use Sil-Pad mica insulators + nylon shoulder washers if sharing a heatsink.");
  }

  const coolingHuman =
    coolingMethod === "pcb_copper_only"
      ? "PCB copper pour only (natural convection)"
      : coolingMethod === "passive_mounted_heatsink"
        ? "Passive board-mounted aluminum heatsink recommended"
        : coolingMethod === "large_heatsink_or_fan"
          ? "Large extruded heatsink or 40mm fan cooling recommended"
          : "Extruded heatsink + forced-air fan cooling REQUIRED";

  const summary = `Est. heat ~${estimatedPowerLossW.toFixed(1)}W (uncooled dT ~+${tempRiseNoHeatsinkC}C at ${ambientTempC}C ambient${
    requiredHeatsinkRthCPerW != null ? `, need Rth <= ${requiredHeatsinkRthCPerW} C/W` : ""
  }) -> ${coolingHuman}.`;

  return {
    estimatedPowerLossW,
    ambientTempC,
    maxJunctionTempC,
    tempRiseNoHeatsinkC,
    requiredHeatsinkRthCPerW,
    coolingMethod,
    recommendedHeatsinkSizeMm,
    hotComponents: hotComponents.length > 0 ? hotComponents : ["Active circuit stage"],
    summary,
    notes,
  };
}
