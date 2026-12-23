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
}

/**
 * Returns true ONLY when the user genuinely requested a DC-DC buck / step-down converter.
 * Any other circuit (ESP32, STM32, relay board, motor driver, audio amp, boost, charger,
 * BMS, sensor hub, op-amp filter, 555 timer, LED driver, USB/RS485/CAN interface, etc.)
 * MUST return false so Maverick builds the REAL requested circuit!
 */
export function isExplicitBuckConverterRequest(params: {
  projectName?: string;
  title?: string;
  description?: string;
  electricalSpecsSummary?: string;
  icChoice?: string;
}): boolean {
  const text = [
    params.projectName || "",
    params.title || "",
    params.description || "",
    params.electricalSpecsSummary || "",
    params.icChoice || "",
  ]
    .join(" ")
    .toLowerCase();

  // If the request clearly describes a non-buck electronics domain, NEVER hijack it as a buck converter!
  const nonBuckDomainRe =
    /\b(esp32|esp8266|stm32|atmega|attiny|arduino|rp2040|pico|mcu|microcontroller|relay|motor|h[-\s]?bridge|stepper|servo|drv88\d+|l298|l293|audio|amp(lifier)?|speaker|tpa\d+|lm386|pam8\d+|tda\d+|op[-\s]?amp|lm358|tl07\d|ne5532|filter|preamp|dac|adc|sensor|bms|charger|tp4056|bq24|boost|step[-\s]?up|sepic|flyback|inverter|led\s*driver|constant\s*current|ne555|555|timer|oscillator|pwm\s*(fan|dimmer|controller)|rs485|max485|can\s*bus|mcp2515|uart|i2c|spi|usb[-\s]?c|ch340|cp2102|ft232|lora|wifi|bluetooth|zigbee|plc|thermostat|dimmer|triac|ssr|ldo|linear\s*reg|ams1117|7805|l7805|battery|solar|mppt|power\s*dist|breakout|shield|hat|matrix|display|oled|lcd|keypad|rfid|gps|imu|accelerometer|gps)\b/i;

  if (nonBuckDomainRe.test(text)) {
    return false;
  }

  const buckRe =
    /\b(buck|step[-\s]?down|dc[-\s]?to[-\s]?dc|dc[-\s]?dc|xl1509|lm2596|mp1584|tps54\d+|lm2576|xl4015|xl4016|mp2307|sy8303)\b/i;

  return buckRe.test(text);
}

/**
 * Scales a KiCad connector footprint & symbol cleanly to any pin count (2..16)
 * while respecting the user's requested connector type and exact pitch!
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

  // Default for custom multi-pin headers if user hasn't specified yet: 2.54mm header for >=4 pins, 5.08mm terminal for 2-3 pin power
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

/**
 * Ensures every custom circuit part has valid KiCad symbols, footprints matching user preferences,
 * explicit pin arrays matching all net connections, unique refs, and valid nets.
 */
function normalizeCustomCircuitBaseline(
  raw: {
    topology: string;
    summary: string;
    electricalSpecsSummary?: string;
    inputVoltageMinV?: number;
    inputVoltageMaxV?: number;
    outputVoltageV?: number;
    outputCurrentA?: number;
    protectionSummary?: string;
    notes?: string[];
    calculations: DesignPlanCalculation[];
    parts: DesignPlanPart[];
    nets: DesignPlanNet[];
  },
  params: CustomCircuitRequestParams
): CustomCircuitBaseline {
  const pkgPref: "SMD" | "THT" | "Mixed" = params.packagePreference || "SMD";

  // Deduplicate refs & sanitize parts
  const seenRefs = new Set<string>();
  const parts: DesignPlanPart[] = [];

  for (const p of raw.parts || []) {
    const ref = String(p.ref || "").trim().toUpperCase().replace(/[^A-Z0-9_]/g, "");
    if (!ref || seenRefs.has(ref)) continue;
    seenRefs.add(ref);

    const kicadSymbol = String(p.kicadSymbol || "").trim() || inferSymbolFromRef(ref, p.name || p.value || "");
    const footprint = String(p.footprint || "").trim() || inferFootprintFromRef(ref, pkgPref);

    const cleanPins: DesignPlanPin[] | undefined =
      Array.isArray(p.pins) && p.pins.length > 0
        ? p.pins
            .filter((pin) => pin && String(pin.num || "").trim())
            .map((pin) => ({
              num: String(pin.num).trim(),
              name: String(pin.name || pin.num).trim().slice(0, 14),
              side:
                pin.side === "left" ||
                pin.side === "right" ||
                pin.side === "top" ||
                pin.side === "bottom"
                  ? pin.side
                  : undefined,
            }))
        : undefined;

    parts.push({
      ref,
      name: String(p.name || ref).trim(),
      partNumber: String(p.partNumber || p.value || ref).trim(),
      value: String(p.value || p.partNumber || ref).trim(),
      package: String(p.package || pkgPref).trim(),
      footprint,
      kicadSymbol,
      ratings: String(p.ratings || "Standard industrial rating").trim(),
      deratingMargin: String(p.deratingMargin || "Derated for continuous operation").trim(),
      chinaSource: String(p.chinaSource || "LCSC / JLCPCB China").trim(),
      lcscPart: p.lcscPart ? String(p.lcscPart).trim() : undefined,
      approxUsd: p.approxUsd ? String(p.approxUsd).trim() : "$0.10",
      purpose: String(p.purpose || p.name || "Circuit function").trim(),
      role: p.role || inferRoleFromRef(ref, p.name || p.purpose || ""),
      pins: cleanPins,
    });
  }

  // Clean & validate nets (only keep connections referencing existing parts)
  const validRefs = new Set(parts.map((p) => p.ref.toUpperCase()));
  const nets: DesignPlanNet[] = [];
  const seenNets = new Map<string, DesignPlanNet>();

  for (const n of raw.nets || []) {
    const netName = String(n.name || "")
      .trim()
      .replace(/\s+/g, "_")
      .replace(/[^A-Za-z0-9_+\-]/g, "");
    if (!netName) continue;
    const conns: Array<{ ref: string; pin: string }> = [];
    const seenConn = new Set<string>();
    for (const c of n.connections || []) {
      const ref = String(c.ref || "").trim().toUpperCase();
      const pin = String(c.pin || "1").trim();
      if (!validRefs.has(ref)) continue;
      const key = `${ref}:${pin}`;
      if (seenConn.has(key)) continue;
      seenConn.add(key);
      conns.push({ ref, pin });
    }
    if (conns.length === 0) continue;
    const existing = seenNets.get(netName);
    if (existing) {
      for (const c of conns) {
        if (!existing.connections.some((e) => e.ref === c.ref && e.pin === c.pin)) {
          existing.connections.push(c);
        }
      }
    } else {
      const entry: DesignPlanNet = {
        name: netName,
        description: String(n.description || `${netName} signal/power net`).trim(),
        connections: conns,
      };
      seenNets.set(netName, entry);
      nets.push(entry);
    }
  }

  // Ensure every part's pins array includes every pin referenced in nets
  for (const part of parts) {
    if (part.ref.startsWith("HS") || part.kicadSymbol === "Mechanical:Heatsink") continue;
    const netPins = new Map<string, string>();
    for (const net of nets) {
      for (const c of net.connections) {
        if (c.ref === part.ref) {
          netPins.set(c.pin, net.name);
        }
      }
    }
    if (!part.pins || part.pins.length === 0) {
      const sortedPins = Array.from(netPins.keys()).sort((a, b) => {
        const na = Number(a);
        const nb = Number(b);
        if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
        return a.localeCompare(b);
      });
      if (sortedPins.length > 0) {
        part.pins = sortedPins.map((num, idx) => ({
          num,
          name: netPins.get(num)?.slice(0, 12) || `P${num}`,
          side: idx < Math.ceil(sortedPins.length / 2) ? "left" : "right",
        }));
      }
    } else {
      const existingNums = new Set(part.pins.map((p) => p.num));
      for (const [num, netName] of netPins.entries()) {
        if (!existingNums.has(num)) {
          part.pins.push({
            num,
            name: netName.slice(0, 12) || `P${num}`,
            side: part.pins.length % 2 === 0 ? "left" : "right",
          });
        }
      }
    }

    // Apply explicit user connector type/pitch to J* connectors (preserving USB/special jacks unless user explicitly overrode)
    if (
      part.ref.startsWith("J") &&
      !/usb|rj45|sd_card|barrel/i.test(part.footprint) &&
      (params.connectorType || Number.isFinite(params.connectorPitchMm))
    ) {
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

  // Honor explicit heatsink / cooling requirement
  if (
    (params.heatsinkRequirement === "builtin_heatsink" ||
      params.heatsinkRequirement === "external_to220" ||
      params.heatsinkRequirement === "forced_air_fan") &&
    !parts.some((p) => p.ref.startsWith("HS") || p.kicadSymbol === "Mechanical:Heatsink")
  ) {
    parts.push({
      ref: "HS1",
      name:
        params.heatsinkRequirement === "forced_air_fan"
          ? "Extruded Aluminum Heatsink + Fan Cooling"
          : params.heatsinkRequirement === "external_to220"
          ? "TO-220 Clip-On / Chassis Aluminum Heatsink"
          : "Board-Mounted Anodized Aluminum Heatsink",
      partNumber:
        params.heatsinkRequirement === "forced_air_fan"
          ? "HS-ALU-50x40x25"
          : "HS-TO220-21x15",
      value:
        params.heatsinkRequirement === "forced_air_fan"
          ? "Heatsink 50x40mm"
          : "Heatsink 21x15mm",
      package:
        params.heatsinkRequirement === "forced_air_fan"
          ? "THT Extruded 50x40mm"
          : "THT Heatsink 21x15mm",
      footprint: "Heatsink:Heatsink_AAVID_576802B03900G",
      kicadSymbol: "Mechanical:Heatsink",
      ratings:
        params.heatsinkRequirement === "forced_air_fan"
          ? "Extruded aluminum, Rth ~3.5 C/W with airflow"
          : "Anodized aluminum, Rth ~14 C/W",
      deratingMargin: "Thermal dissipation margin for continuous load",
      chinaSource: "LCSC / China",
      lcscPart: "C2891704",
      approxUsd: params.heatsinkRequirement === "forced_air_fan" ? "$0.85" : "$0.18",
      purpose: "Thermal dissipation for main power semiconductors",
      role: "generic",
    });
  }

  const connScaled =
    params.connectorType || Number.isFinite(params.connectorPitchMm)
      ? buildScaledConnectorFootprint(2, params.connectorType, params.connectorPitchMm)
      : null;

  const electricalSummary =
    params.electricalSpecsSummary?.trim() ||
    raw.electricalSpecsSummary?.trim() ||
    params.description?.trim() ||
    raw.summary;

  const specs: DesignPlanSpecs = {
    inputVoltageMinV: params.inputVoltageMinV ?? raw.inputVoltageMinV,
    inputVoltageMaxV: params.inputVoltageMaxV ?? raw.inputVoltageMaxV,
    outputVoltageV: params.outputVoltageV ?? raw.outputVoltageV,
    outputCurrentA: params.outputCurrentA ?? raw.outputCurrentA,
    electricalSpecsSummary: electricalSummary,
    packagePreference: pkgPref,
    connectorType: connScaled?.typeKey,
    connectorPitchMm: params.connectorPitchMm ?? connScaled?.pitchMm,
    heatsinkRequirement: params.heatsinkRequirement,
    boardConstraints: params.boardConstraints,
    protectionSummary:
      raw.protectionSummary ||
      (params.includeProtection === false
        ? "Minimal circuit (no added input protection)"
        : "Input polyfuse + surge/ESD clamping + local decoupling"),
    notes: [
      ...(raw.notes || []),
      "All parts selected for high stock & low cost on LCSC / JLCPCB China.",
      ...(params.heatsinkRequirement
        ? [`Thermal management: ${params.heatsinkRequirement.replace(/_/g, " ")}.`]
        : []),
      ...(params.boardConstraints
        ? [`Board constraints: ${params.boardConstraints}.`]
        : []),
    ].slice(0, 6),
  };

  const calculations: DesignPlanCalculation[] =
    Array.isArray(raw.calculations) && raw.calculations.length > 0
      ? raw.calculations.slice(0, 6).map((c) => ({
          label: String(c.label || "Design Check").trim(),
          formula: String(c.formula || "-").trim(),
          result: String(c.result || "Verified").trim(),
          marginNote: String(c.marginNote || "Within safe operating limits").trim(),
        }))
      : [
          {
            label: "Power Supply Budget",
            formula: "P_total = V_in x I_max",
            result: electricalSummary.slice(0, 48),
            marginNote: "Verified for continuous operation with thermal margin",
          },
          {
            label: "Decoupling & Filtering",
            formula: "100nF ceramic per IC VCC pin + bulk electrolytic",
            result: "Local high-frequency + bulk decoupling included",
            marginNote: "Place 100nF caps within 2mm of IC power pins",
          },
        ];

  return {
    topology: String(raw.topology || params.title || params.projectName).trim(),
    summary: String(raw.summary || `${params.projectName} (${pkgPref}, China/LCSC high-stock parts).`).trim(),
    specs,
    calculations,
    parts,
    nets,
    openQuestions: [],
  };
}

function inferSymbolFromRef(ref: string, name: string): string {
  const r = ref.toUpperCase();
  const n = name.toLowerCase();
  if (r.startsWith("R")) return "Device:R";
  if (r.startsWith("C")) return /elec|tant|polar|uf/i.test(n) ? "Device:C_Polarized" : "Device:C";
  if (r.startsWith("L")) return "Device:L";
  if (r.startsWith("F")) return "Device:Fuse";
  if (r.startsWith("D")) {
    if (/led/i.test(n)) return "Device:LED";
    if (/tvs|smbj|smaj/i.test(n)) return "Device:D_TVS";
    if (/schottky|ss\d|1n58/i.test(n)) return "Device:D_Schottky";
    return "Device:D";
  }
  if (r.startsWith("Q")) return /mosfet|fet|irf|ao34|si23/i.test(n) ? "Transistor_FET:MOSFET_N" : "Transistor_BJT:2N2222";
  if (r.startsWith("K")) return "Relay:Relay_SPDT";
  if (r.startsWith("Y")) return "Device:Crystal";
  if (r.startsWith("SW")) return "Switch:SW_Push";
  if (r.startsWith("HS")) return "Mechanical:Heatsink";
  if (r.startsWith("J")) return "Connector:Conn_01x02_Pin";
  return `IC:${ref}_IC`;
}

function inferFootprintFromRef(ref: string, pkgPref: "SMD" | "THT" | "Mixed"): string {
  const r = ref.toUpperCase();
  const isTht = pkgPref === "THT";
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
  if (r.startsWith("L")) return "Inductor_SMD:L_10.4x10.4_H4.8";
  if (r.startsWith("F")) return "Fuse:Fuse_1812_4532Metric";
  if (r.startsWith("D")) return isTht ? "Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal" : "Diode_SMD:D_SOD-123";
  if (r.startsWith("Q")) return isTht ? "Package_TO_SOT_THT:TO-92_Inline" : "Package_TO_SOT_SMD:SOT-23";
  if (r.startsWith("K")) return "Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C";
  if (r.startsWith("Y")) return "Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm";
  if (r.startsWith("SW")) return "Button_Switch_SMD:SW_SPST_CK_RS282G05A3";
  if (r.startsWith("HS")) return "Heatsink:Heatsink_AAVID_576802B03900G";
  if (r.startsWith("J")) return "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical";
  return isTht ? "Package_DIP:DIP-8_W7.62mm" : "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm";
}

function inferRoleFromRef(ref: string, text: string): DesignPlanPart["role"] {
  const r = ref.toUpperCase();
  const t = text.toLowerCase();
  if (r === "J1" || (r.startsWith("J") && /power|input|vin|supply|usb/i.test(t))) return "input_conn";
  if (r.startsWith("J") && /out|load|motor|speaker|relay/i.test(t)) return "output_conn";
  if (r.startsWith("F")) return "fuse";
  if (r.startsWith("D") && /tvs|surge|esd/i.test(t)) return "tvs";
  if (r.startsWith("D") && /led|status|indicator/i.test(t)) return "status_led";
  return "generic";
}

/**
 * Gemini-powered Universal Circuit Architect (`gemini-helium`, structured JSON).
 * Architects ANY arbitrary electronics circuit requested by the user with real
 * LCSC parts, KiCad footprints, pinouts, engineering calculations, and netlists.
 */
export async function buildCustomCircuitPlan(
  ai: GoogleGenAI | null,
  params: CustomCircuitRequestParams
): Promise<CustomCircuitBaseline> {
  if (ai && process.env.GEMINI_API_KEY) {
    try {
      const pkgPref = params.packagePreference || "SMD";
      const promptLines = [
        `Design a complete, electrically accurate, production-ready electronics circuit for this exact user request:`,
        `- Project Name: ${params.projectName}`,
        params.title ? `- Title: ${params.title}` : "",
        params.description ? `- Description / Requirements: ${params.description}` : "",
        params.electricalSpecsSummary ? `- Electrical Specs Summary: ${params.electricalSpecsSummary}` : "",
        params.inputVoltageMinV != null || params.inputVoltageMaxV != null
          ? `- Input Voltage: ${params.inputVoltageMinV ?? "?"}V to ${params.inputVoltageMaxV ?? "?"}V`
          : "",
        params.outputVoltageV != null ? `- Output/Rail Voltage: ${params.outputVoltageV}V` : "",
        params.outputCurrentA != null ? `- Max Current: ${params.outputCurrentA}A` : "",
        params.icChoice ? `- Preferred Main IC/MCU: ${params.icChoice}` : "",
        `- Component Package Preference: ${pkgPref}`,
        params.connectorType || params.connectorPitchMm
          ? `- Connector Requirement: ${params.connectorType || "standard"} (${params.connectorPitchMm || "standard"}mm pitch)`
          : "- Connector Requirement: appropriate standard connectors (2.54mm headers for signals/IO, screw terminals for power/relays/motors)",
        params.heatsinkRequirement
          ? `- Thermal/Heatsink Requirement: ${params.heatsinkRequirement}`
          : "",
        typeof params.includeProtection === "boolean"
          ? `- Input Protection: ${params.includeProtection ? "YES (include polyfuse/TVS/flyback/ESD as appropriate)" : "NO (keep minimal without extra input protection)"}`
          : "- Input Protection: include sensible circuit protection (polyfuse/TVS/flyback diodes for relays/motors)",
        params.boardConstraints ? `- Board Constraints: ${params.boardConstraints}` : "",
      ].filter(Boolean);

      const systemInstruction = [
        "You are a principal hardware & PCB design engineer specializing in production KiCad schematics and LCSC/JLCPCB China manufacturing.",
        "CRITICAL RULES:",
        "1. Design the EXACT circuit requested — NEVER default to a buck converter unless specifically asked for one.",
        "2. Use REAL, widely-stocked China/LCSC parts with realistic LCSC C-numbers, MPNs, ratings, and approx USD prices.",
        "3. Select standard KiCad footprint strings matching the requested SMD/THT/Mixed package preference:",
        "   - Resistors: Resistor_SMD:R_0805_2012Metric (SMD) or Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal (THT)",
        "   - Capacitors: Capacitor_SMD:C_0805_2012Metric, Capacitor_SMD:CP_Elec_6.3x7.7, Capacitor_THT:CP_Radial_D8.0mm_P3.50mm, Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm",
        "   - Diodes/LEDs: Diode_SMD:D_SOD-123, Diode_SMD:D_SMA, Diode_SMD:D_SMB, Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal, LED_SMD:LED_0805_2012Metric, LED_THT:LED_D5.0mm",
        "   - Transistors/MOSFETs: Package_TO_SOT_SMD:SOT-23, Package_TO_SOT_SMD:SOT-223-3_TabPin2, Package_TO_SOT_SMD:TO-252-2, Package_TO_SOT_THT:TO-220-3_Vertical, Package_TO_SOT_THT:TO-92_Inline",
        "   - ICs: Package_SO:SOIC-8_3.9x4.9mm_P1.27mm, Package_SO:SOIC-14_3.9x8.7mm_P1.27mm, Package_SO:SOIC-16_3.9x9.9mm_P1.27mm, Package_SO:TSSOP-16_4.4x5mm_P0.65mm, Package_QFP:LQFP-32_7x7mm_P0.8mm, Package_QFP:LQFP-48_7x7mm_P0.5mm, Package_DIP:DIP-8_W7.62mm, Package_DIP:DIP-16_W7.62mm, RF_Module:ESP32-WROOM-32",
        "   - Relays/Switches/Crystals: Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C, Button_Switch_SMD:SW_SPST_CK_RS282G05A3, Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm",
        "   - Connectors: Connector_PinHeader_2.54mm:PinHeader_1xNN_P2.54mm_Vertical, TerminalBlock:TerminalBlock_bornier-N_P5.08mm, TerminalBlock_Phoenix:TerminalBlock_Phoenix_MC-1,5-N-G-3.5_1xNN_P3.50mm_Horizontal, Connector_JST:JST_XH_B_N_B-XH-A_1xNN_P2.50mm_Vertical, Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12",
        "4. For EVERY part, provide an explicit `pins` array (`[{ num, name, side }]`) with `side` in `left|right|top|bottom` so the schematic renderer draws exact symbols with clean pinouts! Keep IC pin lists concise & functional (all power, GND, control, I/O, and active pins used in the circuit; e.g. 4-16 pins for MCUs/drivers, exact pins for MOSFETs/relays/connectors).",
        "5. Provide a COMPLETE, electrically valid `nets` array where EVERY active component pin connects to a real net (including `GND` and power rails like `+12V`, `+5V`, `+3V3`). Zero floating parts! Use `1` and `2` for 2-pin passives (`R`, `C`, `L`, `F`, `D` where `1`=K and `2`=A for diodes/LEDs).",
        "6. HIGH-VOLTAGE POWER / MOTOR DRIVE RULE: If designing a brushed DC motor H-bridge with supply > 40V (e.g. 48V, 60V, 100V, 120V), NEVER use low-voltage integrated drivers (like DRV8871 or L298N)! Always design a discrete 4x N-Channel Power MOSFET H-Bridge (Q1-Q4 rated >= 1.5x V_max, e.g. 150V/200V TO-220 MOSFETs like IRFB4115/IRF640N for 100V), driven by 2x 600V Half-Bridge Gate Drivers (U1, U2: IR2104/EG2104) with bootstrap diodes/caps, 5V trigger input conditioning (ON/EN, FWD, REV), an auxiliary 12V gate-drive supply, and bus bulk capacitors rated >= 1.5x V_max (160V/200V for 100V)!",
        "7. Aim for a realistic, clean, buildable engineering design (typically 12 to 26 parts for standard boards). Keep pin names concise and clear.",
      ].join("\n");

      const schema = {
        type: "object",
        properties: {
          topology: { type: "string" },
          summary: { type: "string" },
          electricalSpecsSummary: { type: "string" },
          inputVoltageMinV: { type: "number" },
          inputVoltageMaxV: { type: "number" },
          outputVoltageV: { type: "number" },
          outputCurrentA: { type: "number" },
          protectionSummary: { type: "string" },
          notes: { type: "array", items: { type: "string" } },
          calculations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                label: { type: "string" },
                formula: { type: "string" },
                result: { type: "string" },
                marginNote: { type: "string" },
              },
              required: ["label", "formula", "result", "marginNote"],
            },
          },
          parts: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ref: { type: "string" },
                name: { type: "string" },
                partNumber: { type: "string" },
                value: { type: "string" },
                package: { type: "string" },
                footprint: { type: "string" },
                kicadSymbol: { type: "string" },
                ratings: { type: "string" },
                deratingMargin: { type: "string" },
                chinaSource: { type: "string" },
                lcscPart: { type: "string" },
                approxUsd: { type: "string" },
                purpose: { type: "string" },
                pins: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      num: { type: "string" },
                      name: { type: "string" },
                      side: { type: "string" },
                    },
                    required: ["num", "name"],
                  },
                },
              },
              required: [
                "ref",
                "name",
                "partNumber",
                "value",
                "package",
                "footprint",
                "kicadSymbol",
                "ratings",
                "purpose",
                "pins",
              ],
            },
          },
          nets: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                description: { type: "string" },
                connections: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      ref: { type: "string" },
                      pin: { type: "string" },
                    },
                    required: ["ref", "pin"],
                  },
                },
              },
              required: ["name", "description", "connections"],
            },
          },
        },
        required: ["topology", "summary", "calculations", "parts", "nets"],
      };

      // Low-latency voice-safe timeout (13.5s max) + thinking_level: "low" prevents Gemini Live 30s disconnects!
      const aiPromise = ai.interactions.create({
        model: "gemini-helium",
        system_instruction: systemInstruction,
        input: promptLines.join("\n"),
        generation_config: { thinking_level: "low" },
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema,
        },
        store: false,
      });
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("AI circuit architect timeout (13.5s)")), 13500)
      );
      const interaction = await Promise.race([aiPromise, timeoutPromise]);

      const rawText = interaction.output_text?.trim();
      if (rawText) {
        const parsed = JSON.parse(rawText);
        if (parsed && Array.isArray(parsed.parts) && parsed.parts.length >= 3 && Array.isArray(parsed.nets) && parsed.nets.length >= 2) {
          // Safety guard: if high-voltage motor H-bridge (>40V) accidentally returned DRV8871/L298, enforce discrete HV H-bridge!
          const reqVmax = Number(params.inputVoltageMaxV ?? parsed.inputVoltageMaxV ?? 0);
          const isMotorHBridge = /motor|h[-\s]?bridge|armature|dc\s*drive/i.test(
            `${params.projectName} ${params.title || ""} ${params.description || ""}`
          );
          const hasUnderRatedDriver = parsed.parts.some((p: { partNumber?: string; value?: string }) =>
            /drv8871|drv8833|l298|l293|tb6612/i.test(`${p.partNumber || ""} ${p.value || ""}`)
          );
          if (isMotorHBridge && reqVmax > 40 && hasUnderRatedDriver) {
            return buildHighVoltageHBridgeBaseline(params, reqVmax);
          }
          return normalizeCustomCircuitBaseline(parsed, params);
        }
      }
    } catch (err) {
      console.error("[Maverick] Custom circuit AI architect error, using domain fallback:", err);
    }
  }

  return buildDeterministicDomainFallback(params);
}

/**
 * Revises an existing custom circuit via Gemini when the user asks to add/remove/modify
 * blocks, swap ICs, or change circuit behavior/voltage class during Phase 1 planning.
 */
export async function reviseCustomCircuitWithAi(
  ai: GoogleGenAI | null,
  active: EngineeringDesignPlan,
  changeNotes: string,
  params: Partial<CustomCircuitRequestParams>
): Promise<CustomCircuitBaseline | null> {
  const targetVmax = Number(params.inputVoltageMaxV ?? active.specs.inputVoltageMaxV ?? 0);
  const isMotorHBridge = /motor|h[-\s]?bridge|armature|dc\s*drive/i.test(
    `${active.projectName} ${active.title} ${active.topology} ${changeNotes}`
  );
  // Instant, deterministic high-voltage discrete H-bridge upgrade when switching a motor drive to >40V (e.g. 24V -> 100V)
  if (isMotorHBridge && targetVmax > 40 && (!ai || !process.env.GEMINI_API_KEY)) {
    return buildHighVoltageHBridgeBaseline(
      {
        projectName: active.projectName,
        title: params.title || active.title,
        description: `${active.summary} ${changeNotes}`,
        electricalSpecsSummary: params.electricalSpecsSummary || active.specs.electricalSpecsSummary,
        inputVoltageMinV: params.inputVoltageMinV ?? active.specs.inputVoltageMinV,
        inputVoltageMaxV: targetVmax,
        outputVoltageV: params.outputVoltageV ?? active.specs.outputVoltageV,
        outputCurrentA: params.outputCurrentA ?? active.specs.outputCurrentA,
        packagePreference: params.packagePreference || active.specs.packagePreference,
        includeProtection: params.includeProtection,
        connectorType: params.connectorType || active.specs.connectorType,
        connectorPitchMm: params.connectorPitchMm ?? active.specs.connectorPitchMm,
        heatsinkRequirement: params.heatsinkRequirement || active.specs.heatsinkRequirement,
        boardConstraints: params.boardConstraints || active.specs.boardConstraints,
      },
      targetVmax
    );
  }
  if (!ai || !process.env.GEMINI_API_KEY) return null;
  try {
    const req: CustomCircuitRequestParams = {
      projectName: active.projectName,
      title: params.title || active.title,
      description: [
        `Existing circuit topology: ${active.topology}`,
        `Existing summary: ${active.summary}`,
        `Existing parts: ${active.parts.map((p) => `${p.ref}=${p.partNumber}(${p.value})`).join(", ")}`,
        `USER REQUESTED CHANGES: ${changeNotes}`,
      ].join("\n"),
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
    };
    return await buildCustomCircuitPlan(ai, req);
  } catch (err) {
    console.error("[Maverick] reviseCustomCircuitWithAi failed:", err);
    if (isMotorHBridge && targetVmax > 40) {
      return buildHighVoltageHBridgeBaseline(
        {
          projectName: active.projectName,
          title: params.title || active.title,
          description: `${active.summary} ${changeNotes}`,
          inputVoltageMaxV: targetVmax,
          outputCurrentA: params.outputCurrentA ?? active.specs.outputCurrentA,
          packagePreference: params.packagePreference || active.specs.packagePreference,
          connectorType: params.connectorType || active.specs.connectorType,
          connectorPitchMm: params.connectorPitchMm ?? active.specs.connectorPitchMm,
          heatsinkRequirement: params.heatsinkRequirement || active.specs.heatsinkRequirement,
          boardConstraints: params.boardConstraints || active.specs.boardConstraints,
        },
        targetVmax
      );
    }
    return null;
  }
}

/**
 * Applies explicit Phase 1 parameter answers (package style, connector pitch/type,
 * heatsink, protection, board constraints) directly to an existing custom circuit
 * WITHOUT overwriting or resetting it to a buck converter!
 */
export function applyParameterUpdatesToCustomPlan(
  plan: EngineeringDesignPlan,
  updates: {
    packagePreference?: "SMD" | "THT" | "Mixed";
    connectorType?: string;
    connectorPitchMm?: number;
    heatsinkRequirement?: HeatsinkRequirement;
    includeProtection?: boolean;
    boardConstraints?: string;
    electricalSpecsSummary?: string;
    inputVoltageMinV?: number;
    inputVoltageMaxV?: number;
    outputVoltageV?: number;
    outputCurrentA?: number;
  }
): void {
  if (updates.inputVoltageMinV != null) plan.specs.inputVoltageMinV = updates.inputVoltageMinV;
  if (updates.inputVoltageMaxV != null) plan.specs.inputVoltageMaxV = updates.inputVoltageMaxV;
  if (updates.outputVoltageV != null) plan.specs.outputVoltageV = updates.outputVoltageV;
  if (updates.outputCurrentA != null) plan.specs.outputCurrentA = updates.outputCurrentA;
  if (updates.electricalSpecsSummary?.trim()) {
    plan.specs.electricalSpecsSummary = updates.electricalSpecsSummary.trim();
  }
  if (updates.boardConstraints?.trim()) {
    plan.specs.boardConstraints = updates.boardConstraints.trim();
  }

  // 1. Package preference updates (SMD <-> THT <-> Mixed)
  if (updates.packagePreference) {
    plan.specs.packagePreference = updates.packagePreference;
    const isTht = updates.packagePreference === "THT";
    for (const part of plan.parts) {
      const ref = part.ref.toUpperCase();
      if (ref.startsWith("R")) {
        part.footprint = isTht
          ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
          : "Resistor_SMD:R_0805_2012Metric";
        part.package = isTht ? "THT Axial 1/4W" : "SMD 0805";
      } else if (ref.startsWith("C") && !/elec|cp_/i.test(part.footprint)) {
        part.footprint = isTht
          ? "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm"
          : "Capacitor_SMD:C_0805_2012Metric";
        part.package = isTht ? "THT Ceramic Disc" : "SMD 0805 MLCC";
      } else if (ref.startsWith("C") && /elec|cp_/i.test(part.footprint)) {
        part.footprint =
          updates.packagePreference === "SMD"
            ? "Capacitor_SMD:CP_Elec_6.3x7.7"
            : "Capacitor_THT:CP_Radial_D8.0mm_P3.50mm";
        part.package = updates.packagePreference === "SMD" ? "SMD Radial Elec" : "THT Radial Elec";
      } else if (ref.startsWith("D") && /led/i.test(part.kicadSymbol + part.name)) {
        part.footprint = isTht ? "LED_THT:LED_D5.0mm" : "LED_SMD:LED_0805_2012Metric";
        part.package = isTht ? "THT 5mm LED" : "SMD 0805 LED";
      } else if (ref.startsWith("D") && !/tvs/i.test(part.kicadSymbol + part.name)) {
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

  // 2. Connector type / pitch updates across all standard J* connectors (preserving pin counts!)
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
      if (/usb|rj45|sd_card/i.test(part.footprint) && !/usb|rj45/i.test(updates.connectorType || "")) {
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

  // 3. Heatsink & Cooling requirement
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
            ? "Extruded Aluminum Heatsink + Fan Cooling"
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
      });
    } else if (!needsPhysicalHs && hsIdx >= 0) {
      plan.parts.splice(hsIdx, 1);
    }
    // Add 2-pin cooling fan header when forced-air fan cooling is requested
    const hasFanHeader = plan.parts.some(
      (p) =>
        p.ref.toUpperCase().startsWith("J") &&
        /fan/i.test(`${p.ref} ${p.name} ${p.value}`)
    );
    if (updates.heatsinkRequirement === "forced_air_fan" && !hasFanHeader) {
      const usedRefs = new Set(plan.parts.map((p) => p.ref.toUpperCase()));
      let fanRef = "J4";
      if (usedRefs.has(fanRef)) {
        let idx = 5;
        while (usedRefs.has(`J${idx}`)) idx += 1;
        fanRef = `J${idx}`;
      }
      const fanRail =
        plan.nets.find((n) => /^\+?12V/i.test(n.name))?.name ||
        plan.nets.find((n) => /^\+?5V/i.test(n.name))?.name ||
        "+12V_DRV";
      plan.parts.push({
        ref: fanRef,
        name: "Cooling Fan Power Header (2-Pin 2.54mm)",
        partNumber: "XH2.54-2P FAN",
        value: "FAN_12V",
        package: "THT 1x02 2.54mm",
        footprint: "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical",
        kicadSymbol: "Connector:Conn_01x02_Pin",
        ratings: "12V/5V DC 1A fan header",
        deratingMargin: "Powers 40mm/50mm forced-air cooling fan",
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

  // 4. Protection circuitry toggle
  if (typeof updates.includeProtection === "boolean") {
    if (updates.includeProtection) {
      plan.specs.protectionSummary = "Resettable PTC polyfuse + TVS surge clamp + local decoupling";
      // Ensure input protection fuse F1 exists if there is a primary power input rail
      if (!plan.parts.some((p) => p.ref.toUpperCase().startsWith("F"))) {
        const powerNet = plan.nets.find((n) =>
          /^\+?(vin|vcc|12v|24v|5v|vbat|pwr)/i.test(n.name)
        );
        const inputConn = powerNet?.connections.find((c) => c.ref.toUpperCase().startsWith("J"));
        if (powerNet && inputConn) {
          const rawRailName = `${powerNet.name}_RAW`;
          powerNet.connections = powerNet.connections.filter(
            (c) => !(c.ref === inputConn.ref && c.pin === inputConn.pin)
          );
          powerNet.connections.unshift({ ref: "F1", pin: "2" });
          plan.nets.unshift({
            name: rawRailName,
            description: "Unprotected power input feeding resettable polyfuse F1",
            connections: [
              { ref: inputConn.ref, pin: inputConn.pin },
              { ref: "F1", pin: "1" },
            ],
          });
          plan.parts.push({
            ref: "F1",
            name: "Resettable PTC Polyfuse",
            partNumber: "JK-mSMD150-24V",
            value: "1.5A PTC",
            package: plan.specs.packagePreference === "THT" ? "THT Radial PTC" : "SMD 1812",
            footprint:
              plan.specs.packagePreference === "THT"
                ? "Fuse:Fuse_Bourns_MF-R160"
                : "Fuse:Fuse_1812_4532Metric",
            kicadSymbol: "Device:Fuse",
            ratings: "1.5A hold / 3.0A trip / 24V+",
            deratingMargin: "Overcurrent & short-circuit protection",
            chinaSource: "LCSC / JinKe",
            lcscPart: "C70079",
            approxUsd: "$0.06",
            purpose: "Input overcurrent protection",
            role: "fuse",
            pins: [
              { num: "1", name: "IN", side: "left" },
              { num: "2", name: "OUT", side: "right" },
            ],
          });
        }
      }
    } else {
      plan.specs.protectionSummary = "Minimal circuit (no added input protection)";
      // Remove optional TVS / polyfuse cleanly if present
      const tvsRefs = new Set(
        plan.parts.filter((p) => p.role === "tvs").map((p) => p.ref.toUpperCase())
      );
      if (tvsRefs.size > 0) {
        plan.parts = plan.parts.filter((p) => !tvsRefs.has(p.ref.toUpperCase()));
        for (const n of plan.nets) {
          n.connections = n.connections.filter((c) => !tvsRefs.has(c.ref.toUpperCase()));
        }
      }
    }
  }
}

/**
 * Smart domain-aware offline fallback (used ONLY when no Gemini API key is configured,
 * e.g. in local headless unit tests). NEVER returns a buck converter!
 */
function buildDeterministicDomainFallback(
  params: CustomCircuitRequestParams
): CustomCircuitBaseline {
  const text = `${params.projectName} ${params.title || ""} ${params.description || ""}`.toLowerCase();
  const isTht = params.packagePreference === "THT";
  const rFp = isTht
    ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
    : "Resistor_SMD:R_0805_2012Metric";
  const cFp = isTht
    ? "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm"
    : "Capacitor_SMD:C_0805_2012Metric";
  const dFp = isTht
    ? "Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal"
    : "Diode_SMD:D_SOD-123";
  const ledFp = isTht ? "LED_THT:LED_D5.0mm" : "LED_SMD:LED_0805_2012Metric";
  const cElecFp =
    params.packagePreference === "SMD"
      ? "Capacitor_SMD:CP_Elec_6.3x7.7"
      : "Capacitor_THT:CP_Radial_D8.0mm_P3.50mm";

  // 1) Audio Amplifier fallback
  if (/audio|amp(lifier)?|speaker|tpa|lm386|pam8|preamp/i.test(text)) {
    return normalizeCustomCircuitBaseline(
      {
        topology: "Class-AB / Bridge Audio Power Amplifier (LM386 / PAM8403)",
        summary: `Compact low-noise audio amplifier circuit for "${params.projectName}" with input coupling, gain setting, Zobel stability network, and speaker terminal.`,
        electricalSpecsSummary: params.description || "5V-12V DC supply, mono audio input to 8-Ohm speaker output",
        inputVoltageMinV: params.inputVoltageMinV ?? 5,
        inputVoltageMaxV: params.inputVoltageMaxV ?? 12,
        outputVoltageV: params.outputVoltageV ?? 5,
        outputCurrentA: params.outputCurrentA ?? 1,
        calculations: [
          {
            label: "Input High-Pass Cutoff",
            formula: "f_c = 1 / (2 * pi * R_in * C_in) = 1 / (2*pi*10k*1uF)",
            result: "f_c = 15.9 Hz (full audio band 20Hz-20kHz)",
            marginNote: "Blocks DC offset while passing sub-bass cleanly",
          },
          {
            label: "Output Coupling Cutoff",
            formula: "f_out = 1 / (2 * pi * 8Ohm * 220uF)",
            result: "f_out = 90 Hz (increase to 470uF for deeper bass)",
            marginNote: "16V electrolytic rating provides >30% voltage headroom",
          },
          {
            label: "Zobel Stability Network",
            formula: "R_z = 10 Ohm, C_z = 100nF in series across output",
            result: "Prevents ultrasonic oscillation into inductive speakers",
            marginNote: "Place R2 & C4 close to U1 output pin 5",
          },
        ],
        parts: [
          {
            ref: "J1",
            name: "Power Input Connector",
            partNumber: "KF301-2P",
            value: "5V-12V PWR",
            package: "THT 2-Pin",
            footprint: "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
            kicadSymbol: "Connector:Screw_Terminal_01x02",
            ratings: "300V / 10A",
            deratingMargin: "Ample power margin",
            chinaSource: "LCSC",
            lcscPart: "C8465",
            approxUsd: "$0.08",
            purpose: "DC power input",
            role: "input_conn",
            pins: [{ num: "1", name: "+VCC", side: "right" }, { num: "2", name: "GND", side: "right" }],
          },
          {
            ref: "J2",
            name: "Audio Signal Input Header",
            partNumber: "PinHeader 1x02 2.54mm",
            value: "AUDIO_IN",
            package: "THT 1x02 2.54mm",
            footprint: "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical",
            kicadSymbol: "Connector:Conn_01x02_Pin",
            ratings: "250V / 3A",
            deratingMargin: "Line-level audio input",
            chinaSource: "LCSC",
            lcscPart: "C2337",
            approxUsd: "$0.02",
            purpose: "Line-level audio signal input",
            role: "generic",
            pins: [{ num: "1", name: "AIN", side: "right" }, { num: "2", name: "GND", side: "right" }],
          },
          {
            ref: "U1",
            name: "Low-Voltage Audio Power Amplifier IC",
            partNumber: "LM386M-1",
            value: "LM386",
            package: isTht ? "DIP-8" : "SOIC-8",
            footprint: isTht ? "Package_DIP:DIP-8_W7.62mm" : "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
            kicadSymbol: "Amplifier_Audio:LM386",
            ratings: "4V-12V supply, 0.7W into 8 Ohm",
            deratingMargin: "20x-200x gain capable",
            chinaSource: "LCSC / TI",
            lcscPart: "C7613",
            approxUsd: "$0.22",
            purpose: "Core audio power amplifier",
            role: "generic",
            pins: [
              { num: "1", name: "GAIN1", side: "left" },
              { num: "2", name: "IN-", side: "left" },
              { num: "3", name: "IN+", side: "left" },
              { num: "4", name: "GND", side: "bottom" },
              { num: "5", name: "VOUT", side: "right" },
              { num: "6", name: "VS", side: "top" },
              { num: "7", name: "BYPASS", side: "right" },
              { num: "8", name: "GAIN8", side: "left" },
            ],
          },
          {
            ref: "C1",
            name: "Audio Input Coupling Capacitor",
            partNumber: "1uF 25V X7R",
            value: "1uF",
            package: isTht ? "THT Disc" : "SMD 0805",
            footprint: cFp,
            kicadSymbol: "Device:C",
            ratings: "25V X7R",
            deratingMargin: "DC blocking input",
            chinaSource: "LCSC",
            lcscPart: "C28323",
            approxUsd: "$0.01",
            purpose: "AC couples audio input",
            role: "generic",
            pins: [{ num: "1", name: "1", side: "left" }, { num: "2", name: "2", side: "right" }],
          },
          {
            ref: "R1",
            name: "Input Bias / Load Resistor",
            partNumber: "10k 1%",
            value: "10k",
            package: isTht ? "THT 1/4W" : "SMD 0805",
            footprint: rFp,
            kicadSymbol: "Device:R",
            ratings: "1/8W 1%",
            deratingMargin: "Standard",
            chinaSource: "LCSC",
            lcscPart: "C17414",
            approxUsd: "$0.01",
            purpose: "Sets input impedance & DC ground reference",
            role: "generic",
            pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
          },
          {
            ref: "C2",
            name: "Supply Decoupling Bulk Cap",
            partNumber: "100uF 25V",
            value: "100uF 25V",
            package: "Radial Elec",
            footprint: cElecFp,
            kicadSymbol: "Device:C_Polarized",
            ratings: "25V low-ESR",
            deratingMargin: ">2x supply voltage",
            chinaSource: "LCSC",
            lcscPart: "C134743",
            approxUsd: "$0.04",
            purpose: "Stabilizes amplifier supply rail",
            role: "input_cap_bulk",
            pins: [{ num: "1", name: "+", side: "top" }, { num: "2", name: "-", side: "bottom" }],
          },
          {
            ref: "C3",
            name: "Bypass Pin Filter Capacitor",
            partNumber: "100nF 50V",
            value: "100nF",
            package: isTht ? "THT Disc" : "SMD 0805",
            footprint: cFp,
            kicadSymbol: "Device:C",
            ratings: "50V X7R",
            deratingMargin: "Noise rejection",
            chinaSource: "LCSC",
            lcscPart: "C49678",
            approxUsd: "$0.01",
            purpose: "Filters internal voltage reference (PSRR)",
            role: "generic",
            pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
          },
          {
            ref: "C4",
            name: "Zobel Network Capacitor",
            partNumber: "100nF 50V",
            value: "100nF",
            package: isTht ? "THT Disc" : "SMD 0805",
            footprint: cFp,
            kicadSymbol: "Device:C",
            ratings: "50V X7R",
            deratingMargin: "High-freq stability",
            chinaSource: "LCSC",
            lcscPart: "C49678",
            approxUsd: "$0.01",
            purpose: "Zobel network capacitor",
            role: "generic",
            pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
          },
          {
            ref: "R2",
            name: "Zobel Network Resistor",
            partNumber: "10R 1%",
            value: "10R",
            package: isTht ? "THT 1/4W" : "SMD 0805",
            footprint: rFp,
            kicadSymbol: "Device:R",
            ratings: "1/4W",
            deratingMargin: "Prevents oscillation",
            chinaSource: "LCSC",
            lcscPart: "C17415",
            approxUsd: "$0.01",
            purpose: "Zobel damping resistor",
            role: "generic",
            pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
          },
          {
            ref: "C5",
            name: "Speaker Output Coupling Cap",
            partNumber: "220uF 16V",
            value: "220uF 16V",
            package: "Radial Elec",
            footprint: cElecFp,
            kicadSymbol: "Device:C_Polarized",
            ratings: "16V low-ESR",
            deratingMargin: "Blocks DC from speaker coil",
            chinaSource: "LCSC",
            lcscPart: "C127328",
            approxUsd: "$0.05",
            purpose: "DC-blocking speaker coupling cap",
            role: "output_cap_bulk",
            pins: [{ num: "1", name: "+", side: "left" }, { num: "2", name: "-", side: "right" }],
          },
          {
            ref: "J3",
            name: "Speaker Output Terminal",
            partNumber: "KF301-2P",
            value: "SPK_OUT",
            package: "THT 2-Pin",
            footprint: "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
            kicadSymbol: "Connector:Screw_Terminal_01x02",
            ratings: "300V / 10A",
            deratingMargin: "8 Ohm speaker terminal",
            chinaSource: "LCSC",
            lcscPart: "C8465",
            approxUsd: "$0.08",
            purpose: "8-Ohm speaker output connection",
            role: "output_conn",
            pins: [{ num: "1", name: "SPK+", side: "left" }, { num: "2", name: "GND", side: "left" }],
          },
        ],
        nets: [
          { name: "+VCC", description: "Audio amplifier DC supply", connections: [{ ref: "J1", pin: "1" }, { ref: "C2", pin: "1" }, { ref: "U1", pin: "6" }] },
          { name: "AUDIO_IN", description: "Raw audio signal input", connections: [{ ref: "J2", pin: "1" }, { ref: "C1", pin: "1" }] },
          { name: "AMP_IN", description: "AC-coupled audio input to U1", connections: [{ ref: "C1", pin: "2" }, { ref: "R1", pin: "1" }, { ref: "U1", pin: "3" }] },
          { name: "BYPASS", description: "Internal reference bypass node", connections: [{ ref: "U1", pin: "7" }, { ref: "C3", pin: "1" }] },
          { name: "AMP_OUT", description: "Amplifier output driving coupling cap & Zobel", connections: [{ ref: "U1", pin: "5" }, { ref: "C5", pin: "1" }, { ref: "C4", pin: "1" }] },
          { name: "ZOBEL_MID", description: "Zobel RC midpoint", connections: [{ ref: "C4", pin: "2" }, { ref: "R2", pin: "1" }] },
          { name: "SPK_OUT", description: "DC-blocked speaker drive signal", connections: [{ ref: "C5", pin: "2" }, { ref: "J3", pin: "1" }] },
          {
            name: "GND",
            description: "Star audio ground plane",
            connections: [
              { ref: "J1", pin: "2" },
              { ref: "J2", pin: "2" },
              { ref: "R1", pin: "2" },
              { ref: "C2", pin: "2" },
              { ref: "C3", pin: "2" },
              { ref: "R2", pin: "2" },
              { ref: "U1", pin: "2" },
              { ref: "U1", pin: "4" },
              { ref: "J3", pin: "2" },
            ],
          },
        ],
      },
      params
    );
  }

  // 2) Motor Driver / H-Bridge fallback (automatically selects discrete HV MOSFET H-Bridge when V_bus > 40V!)
  if (/motor|h[-\s]?bridge|stepper|drv88|l298|servo|armature|dc\s*drive/i.test(text)) {
    const reqVmax = Number(params.inputVoltageMaxV ?? 0);
    if (reqVmax > 40 || /\b(48|60|72|80|90|100|110|120|150)\s*v/i.test(text)) {
      const vBus = reqVmax > 40 ? reqVmax : Number(text.match(/\b(48|60|72|80|90|100|110|120|150)\s*v/i)?.[1] || 100);
      return buildHighVoltageHBridgeBaseline(params, vBus);
    }
    return normalizeCustomCircuitBaseline(
      {
        topology: "Brushed DC Motor H-Bridge Drive (5V EN/FWD/REV Triggers)",
        summary: `Compact bidirectional brushed DC motor H-bridge drive for "${params.projectName}" with 5V logic trigger header, bulk bus filtering, and 5.08mm supply/armature terminals.`,
        electricalSpecsSummary: params.description || "Supply voltage & load current TBD — provisional 24V / 3A H-bridge draft",
        inputVoltageMinV: params.inputVoltageMinV,
        inputVoltageMaxV: params.inputVoltageMaxV,
        outputCurrentA: params.outputCurrentA,
        calculations: [
          {
            label: "Current Limit Resistor (R_ILIM)",
            formula: "I_lim = 64kV / R_ilim => R_ilim = 64k / 2.0A = 32k (use 33k)",
            result: "I_lim = 1.94A peak current regulation",
            marginNote: "Protects motor and driver during stall conditions",
          },
          {
            label: "Motor Bus Bulk Capacitance",
            formula: "C_bulk >= 100uF low-ESR rated >= 1.5x V_motor_max",
            result: "220uF / 35V electrolytic + 100nF 50V ceramic",
            marginNote: "Absorbs regenerative motor braking spikes",
          },
        ],
        parts: [
          {
            ref: "J1",
            name: "Motor Power Input",
            partNumber: "KF301-2P",
            value: "VMOT_IN",
            package: "THT 2-Pin",
            footprint: "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
            kicadSymbol: "Connector:Screw_Terminal_01x02",
            ratings: "300V / 10A",
            deratingMargin: "High-current motor supply",
            chinaSource: "LCSC",
            lcscPart: "C8465",
            approxUsd: "$0.08",
            purpose: "Motor supply input",
            role: "input_conn",
            pins: [{ num: "1", name: "+VMOT", side: "right" }, { num: "2", name: "GND", side: "right" }],
          },
          {
            ref: "J2",
            name: "Logic PWM Control Header",
            partNumber: "PinHeader 1x03 2.54mm",
            value: "PWM_CTRL",
            package: "THT 1x03 2.54mm",
            footprint: "Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical",
            kicadSymbol: "Connector:Conn_01x03_Pin",
            ratings: "3.3V/5V logic",
            deratingMargin: "Direct MCU PWM interface",
            chinaSource: "LCSC",
            lcscPart: "C2337",
            approxUsd: "$0.03",
            purpose: "IN1, IN2, GND logic control",
            role: "generic",
            pins: [
              { num: "1", name: "IN1", side: "right" },
              { num: "2", name: "IN2", side: "right" },
              { num: "3", name: "GND", side: "right" },
            ],
          },
          {
            ref: "U1",
            name: "3.6A Brushed DC Motor H-Bridge IC",
            partNumber: "DRV8871DDAR",
            value: "DRV8871",
            package: "SOIC-8-EP",
            footprint: "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
            kicadSymbol: "Driver_Motor:DRV8871",
            ratings: "6.5V-45V, 3.6A peak",
            deratingMargin: "Integrated current limiting & thermal shutdown",
            chinaSource: "LCSC / TI",
            lcscPart: "C115350",
            approxUsd: "$1.10",
            purpose: "Full H-bridge motor driver",
            role: "generic",
            pins: [
              { num: "1", name: "GND", side: "bottom" },
              { num: "2", name: "IN2", side: "left" },
              { num: "3", name: "IN1", side: "left" },
              { num: "4", name: "ILIM", side: "left" },
              { num: "5", name: "VM", side: "top" },
              { num: "6", name: "OUT1", side: "right" },
              { num: "7", name: "PGND", side: "bottom" },
              { num: "8", name: "OUT2", side: "right" },
            ],
          },
          {
            ref: "C1",
            name: "VMOT Bulk Cap",
            partNumber: "220uF 35V",
            value: "220uF 35V",
            package: "Radial Elec",
            footprint: cElecFp,
            kicadSymbol: "Device:C_Polarized",
            ratings: "35V low-ESR",
            deratingMargin: "Regenerative spike absorption",
            chinaSource: "LCSC",
            lcscPart: "C134752",
            approxUsd: "$0.06",
            purpose: "Motor bus bulk decoupling",
            role: "input_cap_bulk",
            pins: [{ num: "1", name: "+", side: "top" }, { num: "2", name: "-", side: "bottom" }],
          },
          {
            ref: "C2",
            name: "VMOT Ceramic Decoupling",
            partNumber: "100nF 50V",
            value: "100nF",
            package: isTht ? "THT Disc" : "SMD 0805",
            footprint: cFp,
            kicadSymbol: "Device:C",
            ratings: "50V X7R",
            deratingMargin: ">2x VMOT",
            chinaSource: "LCSC",
            lcscPart: "C49678",
            approxUsd: "$0.01",
            purpose: "High-frequency bypass at U1 VM pin",
            role: "input_cap_ceramic",
            pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
          },
          {
            ref: "R1",
            name: "Current Limit Programming Resistor",
            partNumber: "33k 1%",
            value: "33k",
            package: isTht ? "THT 1/4W" : "SMD 0805",
            footprint: rFp,
            kicadSymbol: "Device:R",
            ratings: "1/8W 1%",
            deratingMargin: "Sets 1.94A current limit",
            chinaSource: "LCSC",
            lcscPart: "C17629",
            approxUsd: "$0.01",
            purpose: "Sets DRV8871 peak current limit",
            role: "generic",
            pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
          },
          {
            ref: "J3",
            name: "Motor Output Terminal",
            partNumber: "KF301-2P",
            value: "MOTOR_OUT",
            package: "THT 2-Pin",
            footprint: "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
            kicadSymbol: "Connector:Screw_Terminal_01x02",
            ratings: "300V / 10A",
            deratingMargin: "Bidirectional motor leads",
            chinaSource: "LCSC",
            lcscPart: "C8465",
            approxUsd: "$0.08",
            purpose: "Connects to DC motor terminals",
            role: "output_conn",
            pins: [{ num: "1", name: "M+", side: "left" }, { num: "2", name: "M-", side: "left" }],
          },
        ],
        nets: [
          { name: "+VMOT", description: "Motor power bus", connections: [{ ref: "J1", pin: "1" }, { ref: "C1", pin: "1" }, { ref: "C2", pin: "1" }, { ref: "U1", pin: "5" }] },
          { name: "PWM_IN1", description: "H-bridge control input 1", connections: [{ ref: "J2", pin: "1" }, { ref: "U1", pin: "3" }] },
          { name: "PWM_IN2", description: "H-bridge control input 2", connections: [{ ref: "J2", pin: "2" }, { ref: "U1", pin: "2" }] },
          { name: "ILIM", description: "Current limit sense node", connections: [{ ref: "U1", pin: "4" }, { ref: "R1", pin: "1" }] },
          { name: "MOTOR_A", description: "H-bridge output 1", connections: [{ ref: "U1", pin: "6" }, { ref: "J3", pin: "1" }] },
          { name: "MOTOR_B", description: "H-bridge output 2", connections: [{ ref: "U1", pin: "8" }, { ref: "J3", pin: "2" }] },
          {
            name: "GND",
            description: "Common power and logic ground",
            connections: [
              { ref: "J1", pin: "2" },
              { ref: "J2", pin: "3" },
              { ref: "C1", pin: "2" },
              { ref: "C2", pin: "2" },
              { ref: "R1", pin: "2" },
              { ref: "U1", pin: "1" },
              { ref: "U1", pin: "7" },
            ],
          },
        ],
      },
      params
    );
  }

  // 3) Default Microcontroller / ESP32 / Relay / Sensor Controller fallback
  const isRelay = /relay|switch|actuator|solenoid/i.test(text);
  const parts: DesignPlanPart[] = [
    {
      ref: "J1",
      name: "5V Power Input Connector",
      partNumber: "KF301-2P",
      value: "5V_IN",
      package: "THT 2-Pin",
      footprint: "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
      kicadSymbol: "Connector:Screw_Terminal_01x02",
      ratings: "300V / 10A",
      deratingMargin: "5V main board power input",
      chinaSource: "LCSC",
      lcscPart: "C8465",
      approxUsd: "$0.08",
      purpose: "Primary 5V DC supply input",
      role: "input_conn",
      pins: [{ num: "1", name: "+5V", side: "right" }, { num: "2", name: "GND", side: "right" }],
    },
    {
      ref: "U2",
      name: "3.3V Low-Dropout Linear Regulator",
      partNumber: "AMS1117-3.3",
      value: "AMS1117-3.3",
      package: "SOT-223",
      footprint: "Package_TO_SOT_SMD:SOT-223-3_TabPin2",
      kicadSymbol: "Regulator_Linear:AMS1117",
      ratings: "15V max in, 3.3V / 1A out",
      deratingMargin: "Powers 3.3V MCU & logic cleanly",
      chinaSource: "LCSC / AMS",
      lcscPart: "C6186",
      approxUsd: "$0.05",
      purpose: "Generates clean 3.3V rail from 5V input",
      role: "generic",
      pins: [
        { num: "1", name: "GND", side: "bottom" },
        { num: "2", name: "VOUT", side: "right" },
        { num: "3", name: "VIN", side: "left" },
      ],
    },
    {
      ref: "C1",
      name: "5V Input Decoupling Cap",
      partNumber: "10uF 25V X5R",
      value: "10uF",
      package: isTht ? "THT Radial" : "SMD 0805",
      footprint: cFp,
      kicadSymbol: "Device:C",
      ratings: "25V",
      deratingMargin: "5x voltage margin",
      chinaSource: "LCSC",
      lcscPart: "C15850",
      approxUsd: "$0.02",
      purpose: "5V input filtering for U2",
      role: "input_cap_ceramic",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "C2",
      name: "3.3V Output Bulk Cap",
      partNumber: "22uF 16V",
      value: "22uF",
      package: isTht ? "THT Radial" : "SMD 0805",
      footprint: cFp,
      kicadSymbol: "Device:C",
      ratings: "16V X5R",
      deratingMargin: "Stabilizes AMS1117 + WiFi peaks",
      chinaSource: "LCSC",
      lcscPart: "C45783",
      approxUsd: "$0.02",
      purpose: "3.3V rail stabilization",
      role: "output_cap_ceramic",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "U1",
      name: "ESP32-WROOM-32 WiFi/BLE MCU Module",
      partNumber: "ESP32-WROOM-32E",
      value: "ESP32-WROOM-32",
      package: "SMD Module 18x25.5mm",
      footprint: "RF_Module:ESP32-WROOM-32",
      kicadSymbol: "RF_Module:ESP32-WROOM-32",
      ratings: "3.3V / 500mA peak, 240MHz dual-core",
      deratingMargin: "High-stock industrial module",
      chinaSource: "LCSC / Espressif",
      lcscPart: "C701341",
      approxUsd: "$2.40",
      purpose: "Main wireless microcontroller",
      role: "generic",
      pins: [
        { num: "1", name: "3V3", side: "left" },
        { num: "2", name: "EN", side: "left" },
        { num: "3", name: "GND", side: "bottom" },
        { num: "4", name: "IO2", side: "right" },
        { num: "5", name: "TX0", side: "right" },
        { num: "6", name: "RX0", side: "right" },
      ],
    },
    {
      ref: "R1",
      name: "ESP32 EN Pull-Up Resistor",
      partNumber: "10k 1%",
      value: "10k",
      package: isTht ? "THT 1/4W" : "SMD 0805",
      footprint: rFp,
      kicadSymbol: "Device:R",
      ratings: "1/8W 1%",
      deratingMargin: "Standard RC reset pull-up",
      chinaSource: "LCSC",
      lcscPart: "C17414",
      approxUsd: "$0.01",
      purpose: "Holds ESP32 EN high for normal boot",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "C3",
      name: "ESP32 EN Power-On Reset Cap",
      partNumber: "100nF 50V",
      value: "100nF",
      package: isTht ? "THT Disc" : "SMD 0805",
      footprint: cFp,
      kicadSymbol: "Device:C",
      ratings: "50V X7R",
      deratingMargin: "Clean boot reset delay",
      chinaSource: "LCSC",
      lcscPart: "C49678",
      approxUsd: "$0.01",
      purpose: "RC power-on reset delay on EN",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "J2",
      name: "UART Programming / Expansion Header",
      partNumber: "PinHeader 1x04 2.54mm",
      value: "UART_PROG",
      package: "THT 1x04 2.54mm",
      footprint: "Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical",
      kicadSymbol: "Connector:Conn_01x04_Pin",
      ratings: "250V / 3A",
      deratingMargin: "Standard 2.54mm debug header",
      chinaSource: "LCSC",
      lcscPart: "C2337",
      approxUsd: "$0.03",
      purpose: "3V3, TX0, RX0, GND programming header",
      role: "generic",
      pins: [
        { num: "1", name: "3V3", side: "left" },
        { num: "2", name: "TX0", side: "left" },
        { num: "3", name: "RX0", side: "left" },
        { num: "4", name: "GND", side: "left" },
      ],
    },
    {
      ref: "R2",
      name: "Status LED Current-Limit Resistor",
      partNumber: "1k 1%",
      value: "1k",
      package: isTht ? "THT 1/4W" : "SMD 0805",
      footprint: rFp,
      kicadSymbol: "Device:R",
      ratings: "1/8W 1%",
      deratingMargin: "~1.3mA LED current",
      chinaSource: "LCSC",
      lcscPart: "C17513",
      approxUsd: "$0.01",
      purpose: "Limits 3.3V power status LED current",
      role: "led_resistor",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "D1",
      name: "3.3V Power Status LED",
      partNumber: "Green LED",
      value: "Green LED",
      package: isTht ? "THT 5mm" : "SMD 0805",
      footprint: ledFp,
      kicadSymbol: "Device:LED",
      ratings: "2.1V Vf / 20mA max",
      deratingMargin: "Operated at ~1.3mA",
      chinaSource: "LCSC",
      lcscPart: "C2297",
      approxUsd: "$0.01",
      purpose: "Indicates active 3.3V rail",
      role: "status_led",
      pins: [{ num: "1", name: "K", side: "bottom" }, { num: "2", name: "A", side: "top" }],
    },
  ];

  const nets: DesignPlanNet[] = [
    { name: "+5V", description: "5V primary power rail", connections: [{ ref: "J1", pin: "1" }, { ref: "C1", pin: "1" }, { ref: "U2", pin: "3" }] },
    { name: "+3V3", description: "Regulated 3.3V logic power rail", connections: [{ ref: "U2", pin: "2" }, { ref: "C2", pin: "1" }, { ref: "U1", pin: "1" }, { ref: "R1", pin: "1" }, { ref: "R2", pin: "1" }, { ref: "J2", pin: "1" }] },
    { name: "ESP_EN", description: "ESP32 enable / RC reset line", connections: [{ ref: "R1", pin: "2" }, { ref: "C3", pin: "1" }, { ref: "U1", pin: "2" }] },
    { name: "UART_TX", description: "UART transmit line", connections: [{ ref: "U1", pin: "5" }, { ref: "J2", pin: "2" }] },
    { name: "UART_RX", description: "UART receive line", connections: [{ ref: "U1", pin: "6" }, { ref: "J2", pin: "3" }] },
    { name: "LED_A", description: "Status LED anode", connections: [{ ref: "R2", pin: "2" }, { ref: "D1", pin: "2" }] },
    {
      name: "GND",
      description: "Common ground plane",
      connections: [
        { ref: "J1", pin: "2" },
        { ref: "C1", pin: "2" },
        { ref: "U2", pin: "1" },
        { ref: "C2", pin: "2" },
        { ref: "U1", pin: "3" },
        { ref: "C3", pin: "2" },
        { ref: "D1", pin: "1" },
        { ref: "J2", pin: "4" },
      ],
    },
  ];

  if (isRelay) {
    parts.push(
      {
        ref: "R3",
        name: "Relay Driver Gate/Base Resistor",
        partNumber: "1k 1%",
        value: "1k",
        package: isTht ? "THT 1/4W" : "SMD 0805",
        footprint: rFp,
        kicadSymbol: "Device:R",
        ratings: "1/8W 1%",
        deratingMargin: "Limits GPIO drive current",
        chinaSource: "LCSC",
        lcscPart: "C17513",
        approxUsd: "$0.01",
        purpose: "Base drive resistor for Q1",
        role: "generic",
        pins: [{ num: "1", name: "1", side: "left" }, { num: "2", name: "2", side: "right" }],
      },
      {
        ref: "Q1",
        name: "NPN Relay Coil Driver Transistor",
        partNumber: "MMBT2222A / 2N2222",
        value: "2N2222",
        package: isTht ? "TO-92" : "SOT-23",
        footprint: isTht ? "Package_TO_SOT_THT:TO-92_Inline" : "Package_TO_SOT_SMD:SOT-23",
        kicadSymbol: "Transistor_BJT:2N2222",
        ratings: "40V / 600mA",
        deratingMargin: ">6x relay coil current margin",
        chinaSource: "LCSC",
        lcscPart: "C8512",
        approxUsd: "$0.02",
        purpose: "Low-side switch for relay coil K1",
        role: "generic",
        pins: [
          { num: "1", name: "E", side: "bottom" },
          { num: "2", name: "B", side: "left" },
          { num: "3", name: "C", side: "top" },
        ],
      },
      {
        ref: "D2",
        name: "Relay Coil Flyback Diode",
        partNumber: "1N4148W / 1N4007",
        value: "1N4148",
        package: isTht ? "DO-41" : "SOD-123",
        footprint: dFp,
        kicadSymbol: "Device:D",
        ratings: "100V / 300mA",
        deratingMargin: "Clamps inductive kickback from K1",
        chinaSource: "LCSC",
        lcscPart: "C2099",
        approxUsd: "$0.01",
        purpose: "Protects Q1 from inductive coil flyback",
        role: "generic",
        pins: [{ num: "1", name: "K", side: "top" }, { num: "2", name: "A", side: "bottom" }],
      },
      {
        ref: "K1",
        name: "5V 10A SPDT Power Relay",
        partNumber: "SRD-05VDC-SL-C",
        value: "SRD-05VDC",
        package: "THT SPDT Relay",
        footprint: "Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C",
        kicadSymbol: "Relay:Relay_SPDT",
        ratings: "5V coil (71mA), 250VAC/30VDC 10A contacts",
        deratingMargin: "Galvanically isolated load switching",
        chinaSource: "LCSC / Songle",
        lcscPart: "C35449",
        approxUsd: "$0.35",
        purpose: "Isolated relay output contact stage",
        role: "generic",
        pins: [
          { num: "1", name: "A1", side: "left" },
          { num: "2", name: "A2", side: "left" },
          { num: "3", name: "NO", side: "right" },
          { num: "4", name: "COM", side: "right" },
          { num: "5", name: "NC", side: "right" },
        ],
      },
      {
        ref: "J3",
        name: "Relay Output Contact Terminal",
        partNumber: "KF301-3P 5.08mm",
        value: "RELAY_OUT",
        package: "THT 3-Pin 5.08mm",
        footprint: "TerminalBlock:TerminalBlock_bornier-3_P5.08mm",
        kicadSymbol: "Connector:Screw_Terminal_01x03",
        ratings: "300V / 10A",
        deratingMargin: "NO / COM / NC screw output",
        chinaSource: "LCSC",
        lcscPart: "C8466",
        approxUsd: "$0.11",
        purpose: "External load relay contacts",
        role: "output_conn",
        pins: [
          { num: "1", name: "COM", side: "left" },
          { num: "2", name: "NO", side: "left" },
          { num: "3", name: "NC", side: "left" },
        ],
      }
    );

    nets.find((n) => n.name === "+5V")?.connections.push({ ref: "K1", pin: "1" }, { ref: "D2", pin: "1" });
    nets.find((n) => n.name === "GND")?.connections.push({ ref: "Q1", pin: "1" });
    nets.push(
      { name: "RELAY_GPIO", description: "MCU GPIO driving relay transistor", connections: [{ ref: "U1", pin: "4" }, { ref: "R3", pin: "1" }] },
      { name: "Q1_BASE", description: "Transistor Q1 base drive", connections: [{ ref: "R3", pin: "2" }, { ref: "Q1", pin: "2" }] },
      { name: "RELAY_COIL_LO", description: "Low-side switched relay coil node", connections: [{ ref: "K1", pin: "2" }, { ref: "D2", pin: "2" }, { ref: "Q1", pin: "3" }] },
      { name: "RLY_COM", description: "Relay common contact", connections: [{ ref: "K1", pin: "4" }, { ref: "J3", pin: "1" }] },
      { name: "RLY_NO", description: "Relay normally-open contact", connections: [{ ref: "K1", pin: "3" }, { ref: "J3", pin: "2" }] },
      { name: "RLY_NC", description: "Relay normally-closed contact", connections: [{ ref: "K1", pin: "5" }, { ref: "J3", pin: "3" }] }
    );
  }

  return normalizeCustomCircuitBaseline(
    {
      topology: isRelay
        ? "ESP32 WiFi/BLE Smart Relay Controller (AMS1117-3.3 + SPDT Relay)"
        : "ESP32-WROOM-32 Embedded Controller Board (5V->3.3V LDO + UART)",
      summary: `Custom ${isRelay ? "ESP32 relay controller" : "ESP32 microcontroller board"} for "${params.projectName}" with 3.3V LDO regulation, RC reset, UART debug header, and high-stock LCSC components.`,
      electricalSpecsSummary:
        params.description ||
        (isRelay ? "5V DC input, 3.3V MCU rail, 10A isolated SPDT relay output" : "5V DC input, 3.3V regulated MCU rail, UART header"),
      inputVoltageMinV: params.inputVoltageMinV ?? 5,
      inputVoltageMaxV: params.inputVoltageMaxV ?? 5.5,
      outputVoltageV: params.outputVoltageV ?? 3.3,
      outputCurrentA: params.outputCurrentA ?? 0.5,
      calculations: [
        {
          label: "LDO Thermal Dissipation",
          formula: "P_ldo = (5.0V - 3.3V) * 0.25A = 0.425W",
          result: "Delta-T ~28C on SOT-223 copper pad (safe < 85C)",
          marginNote: "AMS1117-3.3 rated to 1A with thermal shutdown",
        },
        {
          label: "ESP32 RC Boot Delay",
          formula: "tau = R1 * C3 = 10k * 100nF = 1.0ms",
          result: "Clean EN rise after 3.3V rail stabilizes",
          marginNote: "Follows Espressif hardware design guidelines",
        },
        ...(isRelay
          ? [
              {
                label: "Relay Coil Driver Base Current",
                formula: "I_b = (3.3V - 0.7V) / 1k = 2.6mA; I_coil = 71mA",
                result: "Forced beta = 27 (hard saturation in 2N2222)",
                marginNote: "D2 clamps coil inductive spike cleanly",
              },
            ]
          : []),
      ],
      parts,
      nets,
    },
    params
  );
}

/**
 * High-Voltage Brushed DC Motor H-Bridge Drive (>40V, e.g. 48V, 60V, 100V, 120V):
 * Discrete 4x N-Channel Power MOSFETs (200V TO-220) + 2x 600V IR2104 Half-Bridge
 * Gate Drivers with automatic dead-time, bootstrap circuits, 5V ON/FWD/REV triggers,
 * voltage-derated bus capacitors, and opposite-end 5.08mm supply/armature terminals.
 */
export function buildHighVoltageHBridgeBaseline(
  params: CustomCircuitRequestParams,
  vBus: number
): CustomCircuitBaseline {
  const vMax = Math.max(48, Math.round(vBus || 100));
  const iLoad = Math.max(1, Number(params.outputCurrentA || 5));
  const isTht = params.packagePreference === "THT";
  const rFp = isTht
    ? "Resistor_THT:R_Axial_DIN0207_L6.3mm_D2.5mm_P10.16mm_Horizontal"
    : "Resistor_SMD:R_0805_2012Metric";
  const cFp = isTht
    ? "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm"
    : "Capacitor_SMD:C_0805_2012Metric";
  const dFp = isTht
    ? "Diode_THT:D_DO-41_SOD81_P10.16mm_Horizontal"
    : "Diode_SMD:D_SMA";

  // Voltage-derated component selection (>= 1.5x V_bus safety margin)
  const capV = vMax <= 60 ? 100 : vMax <= 100 ? 160 : vMax <= 130 ? 200 : 250;
  const mosfetPart = vMax <= 100 && iLoad >= 8 ? "IRFB4115PbF" : "IRF640NPbF";
  const mosfetRating =
    vMax <= 100 && iLoad >= 8
      ? "150V / 104A / 9.3mOhm TO-220"
      : "200V / 18A / 150mOhm TO-220";
  const mosfetRds = vMax <= 100 && iLoad >= 8 ? 0.011 : 0.15;
  const mosfetLcsc = vMax <= 100 && iLoad >= 8 ? "C108657" : "C2545";
  const pCond = 2 * iLoad * iLoad * mosfetRds;
  const pSw = 0.5 * vMax * iLoad * 120e-9 * 16000 * 2; // 16kHz PWM est. switching loss
  const pTotalW = Math.max(0.5, Number((pCond + pSw).toFixed(2)));
  const rthReq = pTotalW > 1 ? Math.max(1.5, Number(((110 - 35) / pTotalW - 2.0).toFixed(1))) : 25;
  const includeProt = params.includeProtection !== false;
  const busNetName = `+VMOT_${vMax}V`;

  const parts: DesignPlanPart[] = [
    {
      ref: "J1",
      name: `DC Motor Supply Input (${vMax}V 5.08mm Terminal)`,
      partNumber: "KF301-2P 5.08mm",
      value: `VMOT_${vMax}V`,
      package: "THT 2-Pin 5.08mm",
      footprint: "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
      kicadSymbol: "Connector:Screw_Terminal_01x02",
      ratings: "300V / 15A screw terminal",
      deratingMargin: `>=${(300 / vMax).toFixed(1)}x voltage clearance`,
      chinaSource: "LCSC",
      lcscPart: "C8465",
      approxUsd: "$0.09",
      purpose: `High-voltage ${vMax}V DC bus power input`,
      role: "input_conn",
      pins: [
        { num: "1", name: busNetName, side: "right" },
        { num: "2", name: "GND", side: "right" },
      ],
    },
    ...(includeProt
      ? [
          {
            ref: "F1",
            name: "High-Voltage DC Bus Fuse",
            partNumber: `5x20mm ${Math.ceil(iLoad * 1.6)}A 250V`,
            value: `${Math.ceil(iLoad * 1.6)}A_250V`,
            package: "THT 5x20mm Fuse",
            footprint: "Fuse:Fuse_Bourns_MF-R160",
            kicadSymbol: "Device:Fuse",
            ratings: `250V DC / ${Math.ceil(iLoad * 1.6)}A slow-blow`,
            deratingMargin: "Protects H-bridge & wiring on motor stall/short",
            chinaSource: "LCSC",
            lcscPart: "C2891712",
            approxUsd: "$0.14",
            purpose: "Main DC bus overcurrent protection",
            role: "fuse" as const,
            pins: [
              { num: "1", name: "IN", side: "left" as const },
              { num: "2", name: "OUT", side: "right" as const },
            ],
          },
          {
            ref: "D1",
            name: "DC Bus TVS Surge Clamp",
            partNumber: vMax <= 100 ? "SMBJ120A" : "SMBJ150A",
            value: vMax <= 100 ? "SMBJ120A" : "SMBJ150A",
            package: "SMB (DO-214AA)",
            footprint: "Diode_SMD:D_SMB",
            kicadSymbol: "Device:D_TVS",
            ratings: `${vMax <= 100 ? 120 : 150}V standoff, 600W peak`,
            deratingMargin: "Clamps inductive motor regenerative spikes",
            chinaSource: "LCSC",
            lcscPart: "C113524",
            approxUsd: "$0.09",
            purpose: "DC bus transient voltage clamping",
            role: "tvs" as const,
            pins: [
              { num: "1", name: "K", side: "top" as const },
              { num: "2", name: "A", side: "bottom" as const },
            ],
          },
        ]
      : []),
    {
      ref: "C1",
      name: `DC Bus Bulk Electrolytic Cap (${capV}V)`,
      partNumber: `470uF ${capV}V Low-ESR`,
      value: `470uF_${capV}V`,
      package: "THT Radial D16mm",
      footprint: "Capacitor_THT:CP_Radial_D8.0mm_P3.50mm",
      kicadSymbol: "Device:C_Polarized",
      ratings: `${capV}V DC, 105 degC, low ESR`,
      deratingMargin: `${capV}V vs ${vMax}V bus (+${Math.round((capV / vMax - 1) * 100)}%)`,
      chinaSource: "LCSC / Nichicon/Lelon",
      lcscPart: "C176591",
      approxUsd: "$0.55",
      purpose: "Absorbs H-bridge ripple & regenerative braking energy",
      role: "input_cap_bulk",
      pins: [
        { num: "1", name: "+", side: "top" },
        { num: "2", name: "-", side: "bottom" },
      ],
    },
    {
      ref: "C2",
      name: "DC Bus High-Frequency Snubber Cap",
      partNumber: "100nF 250V Film/X7R",
      value: "100nF_250V",
      package: isTht ? "THT Film 250V" : "SMD 1206 250V",
      footprint: cFp,
      kicadSymbol: "Device:C",
      ratings: "250V DC X7R",
      deratingMargin: "2.5x bus voltage rating",
      chinaSource: "LCSC",
      lcscPart: "C24497",
      approxUsd: "$0.04",
      purpose: "Suppresses high-frequency MOSFET switching spikes",
      role: "input_cap_ceramic",
      pins: [
        { num: "1", name: "1", side: "top" },
        { num: "2", name: "2", side: "bottom" },
      ],
    },
    {
      ref: "J2",
      name: "5V Trigger & 12V Aux Control Header",
      partNumber: "PinHeader 1x05 2.54mm",
      value: "CTRL_5V_TRIG",
      package: "THT 1x05 2.54mm",
      footprint: "Connector_PinHeader_2.54mm:PinHeader_1x05_P2.54mm_Vertical",
      kicadSymbol: "Connector:Conn_01x05_Pin",
      ratings: "5V logic triggers + 12V gate-drive aux",
      deratingMargin: "Isolated opposite end from HV power",
      chinaSource: "LCSC",
      lcscPart: "C2337",
      approxUsd: "$0.04",
      purpose: "5V ON/EN, 5V FWD, 5V REV trigger inputs + 12V gate aux",
      role: "generic",
      pins: [
        { num: "1", name: "ON_5V", side: "right" },
        { num: "2", name: "FWD_5V", side: "right" },
        { num: "3", name: "REV_5V", side: "right" },
        { num: "4", name: "+12V_DRV", side: "right" },
        { num: "5", name: "GND", side: "right" },
      ],
    },
    {
      ref: "R5",
      name: "ON_5V Fail-Safe Pull-Down",
      partNumber: "10k 1%",
      value: "10k",
      package: isTht ? "THT 1/4W" : "SMD 0805",
      footprint: rFp,
      kicadSymbol: "Device:R",
      ratings: "1/8W 1%",
      deratingMargin: "Keeps drive OFF if cable unplugged",
      chinaSource: "LCSC",
      lcscPart: "C17414",
      approxUsd: "$0.01",
      purpose: "Fail-safe pull-down on 5V enable trigger",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "R6",
      name: "FWD_5V Fail-Safe Pull-Down",
      partNumber: "10k 1%",
      value: "10k",
      package: isTht ? "THT 1/4W" : "SMD 0805",
      footprint: rFp,
      kicadSymbol: "Device:R",
      ratings: "1/8W 1%",
      deratingMargin: "Prevents floating forward trigger",
      chinaSource: "LCSC",
      lcscPart: "C17414",
      approxUsd: "$0.01",
      purpose: "Fail-safe pull-down on 5V forward trigger",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "R7",
      name: "REV_5V Fail-Safe Pull-Down",
      partNumber: "10k 1%",
      value: "10k",
      package: isTht ? "THT 1/4W" : "SMD 0805",
      footprint: rFp,
      kicadSymbol: "Device:R",
      ratings: "1/8W 1%",
      deratingMargin: "Prevents floating reverse trigger",
      chinaSource: "LCSC",
      lcscPart: "C17414",
      approxUsd: "$0.01",
      purpose: "Fail-safe pull-down on 5V reverse trigger",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "U1",
      name: "600V Half-Bridge Gate Driver (Leg A / FWD)",
      partNumber: "IR2104S / EG2104",
      value: "IR2104",
      package: isTht ? "DIP-8" : "SOIC-8",
      footprint: isTht ? "Package_DIP:DIP-8_W7.62mm" : "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
      kicadSymbol: "Driver_FET:IR2104",
      ratings: "600V high-side offset, 12V VCC, 520ns internal dead-time",
      deratingMargin: `${(600 / vMax).toFixed(1)}x bus voltage rating; shoot-through proof`,
      chinaSource: "LCSC / Infineon/EG",
      lcscPart: "C2062",
      approxUsd: "$0.32",
      purpose: "Drives H-bridge half-bridge A (Q1 high-side, Q2 low-side)",
      role: "generic",
      pins: [
        { num: "1", name: "VCC", side: "top" },
        { num: "2", name: "IN", side: "left" },
        { num: "3", name: "SD_N", side: "left" },
        { num: "4", name: "COM", side: "bottom" },
        { num: "5", name: "LO", side: "right" },
        { num: "6", name: "VS", side: "right" },
        { num: "7", name: "HO", side: "right" },
        { num: "8", name: "VB", side: "top" },
      ],
    },
    {
      ref: "U2",
      name: "600V Half-Bridge Gate Driver (Leg B / REV)",
      partNumber: "IR2104S / EG2104",
      value: "IR2104",
      package: isTht ? "DIP-8" : "SOIC-8",
      footprint: isTht ? "Package_DIP:DIP-8_W7.62mm" : "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
      kicadSymbol: "Driver_FET:IR2104",
      ratings: "600V high-side offset, 12V VCC, 520ns internal dead-time",
      deratingMargin: `${(600 / vMax).toFixed(1)}x bus voltage rating; shoot-through proof`,
      chinaSource: "LCSC / Infineon/EG",
      lcscPart: "C2062",
      approxUsd: "$0.32",
      purpose: "Drives H-bridge half-bridge B (Q3 high-side, Q4 low-side)",
      role: "generic",
      pins: [
        { num: "1", name: "VCC", side: "top" },
        { num: "2", name: "IN", side: "left" },
        { num: "3", name: "SD_N", side: "left" },
        { num: "4", name: "COM", side: "bottom" },
        { num: "5", name: "LO", side: "right" },
        { num: "6", name: "VS", side: "right" },
        { num: "7", name: "HO", side: "right" },
        { num: "8", name: "VB", side: "top" },
      ],
    },
    {
      ref: "D2",
      name: "Bootstrap Fast Diode (Leg A)",
      partNumber: "US1M 1000V 1A",
      value: "US1M",
      package: isTht ? "DO-41" : "SMA",
      footprint: dFp,
      kicadSymbol: "Device:D",
      ratings: "1000V / 1A ultra-fast recovery (75ns)",
      deratingMargin: "High-voltage bootstrap isolation for U1",
      chinaSource: "LCSC",
      lcscPart: "C2480",
      approxUsd: "$0.02",
      purpose: "Charges Leg A high-side bootstrap capacitor C3",
      role: "generic",
      pins: [{ num: "1", name: "K", side: "right" }, { num: "2", name: "A", side: "left" }],
    },
    {
      ref: "D3",
      name: "Bootstrap Fast Diode (Leg B)",
      partNumber: "US1M 1000V 1A",
      value: "US1M",
      package: isTht ? "DO-41" : "SMA",
      footprint: dFp,
      kicadSymbol: "Device:D",
      ratings: "1000V / 1A ultra-fast recovery (75ns)",
      deratingMargin: "High-voltage bootstrap isolation for U2",
      chinaSource: "LCSC",
      lcscPart: "C2480",
      approxUsd: "$0.02",
      purpose: "Charges Leg B high-side bootstrap capacitor C4",
      role: "generic",
      pins: [{ num: "1", name: "K", side: "right" }, { num: "2", name: "A", side: "left" }],
    },
    {
      ref: "C3",
      name: "Bootstrap Cap (Leg A)",
      partNumber: "100nF 50V X7R",
      value: "100nF",
      package: isTht ? "THT Disc" : "SMD 0805",
      footprint: cFp,
      kicadSymbol: "Device:C",
      ratings: "50V X7R MLCC",
      deratingMargin: "Floating 12V gate charge reservoir for Q1",
      chinaSource: "LCSC",
      lcscPart: "C49678",
      approxUsd: "$0.01",
      purpose: "High-side bootstrap reservoir for U1 VB-VS",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "C4",
      name: "Bootstrap Cap (Leg B)",
      partNumber: "100nF 50V X7R",
      value: "100nF",
      package: isTht ? "THT Disc" : "SMD 0805",
      footprint: cFp,
      kicadSymbol: "Device:C",
      ratings: "50V X7R MLCC",
      deratingMargin: "Floating 12V gate charge reservoir for Q3",
      chinaSource: "LCSC",
      lcscPart: "C49678",
      approxUsd: "$0.01",
      purpose: "High-side bootstrap reservoir for U2 VB-VS",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "top" }, { num: "2", name: "2", side: "bottom" }],
    },
    {
      ref: "R1",
      name: "Gate Resistor Q1 (High-Side A)",
      partNumber: "22R 1%",
      value: "22R",
      package: isTht ? "THT 1/4W" : "SMD 0805",
      footprint: rFp,
      kicadSymbol: "Device:R",
      ratings: "1/4W",
      deratingMargin: "Damps gate ringing & controls dV/dt",
      chinaSource: "LCSC",
      lcscPart: "C17560",
      approxUsd: "$0.01",
      purpose: "Series gate damping for Q1",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "left" }, { num: "2", name: "2", side: "right" }],
    },
    {
      ref: "R2",
      name: "Gate Resistor Q2 (Low-Side A)",
      partNumber: "22R 1%",
      value: "22R",
      package: isTht ? "THT 1/4W" : "SMD 0805",
      footprint: rFp,
      kicadSymbol: "Device:R",
      ratings: "1/4W",
      deratingMargin: "Damps gate ringing",
      chinaSource: "LCSC",
      lcscPart: "C17560",
      approxUsd: "$0.01",
      purpose: "Series gate damping for Q2",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "left" }, { num: "2", name: "2", side: "right" }],
    },
    {
      ref: "R3",
      name: "Gate Resistor Q3 (High-Side B)",
      partNumber: "22R 1%",
      value: "22R",
      package: isTht ? "THT 1/4W" : "SMD 0805",
      footprint: rFp,
      kicadSymbol: "Device:R",
      ratings: "1/4W",
      deratingMargin: "Damps gate ringing",
      chinaSource: "LCSC",
      lcscPart: "C17560",
      approxUsd: "$0.01",
      purpose: "Series gate damping for Q3",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "left" }, { num: "2", name: "2", side: "right" }],
    },
    {
      ref: "R4",
      name: "Gate Resistor Q4 (Low-Side B)",
      partNumber: "22R 1%",
      value: "22R",
      package: isTht ? "THT 1/4W" : "SMD 0805",
      footprint: rFp,
      kicadSymbol: "Device:R",
      ratings: "1/4W",
      deratingMargin: "Damps gate ringing",
      chinaSource: "LCSC",
      lcscPart: "C17560",
      approxUsd: "$0.01",
      purpose: "Series gate damping for Q4",
      role: "generic",
      pins: [{ num: "1", name: "1", side: "left" }, { num: "2", name: "2", side: "right" }],
    },
    {
      ref: "Q1",
      name: "H-Bridge High-Side Power MOSFET A",
      partNumber: mosfetPart,
      value: mosfetPart,
      package: "TO-220-3",
      footprint: "Package_TO_SOT_THT:TO-220-3_Vertical",
      kicadSymbol: "Transistor_FET:MOSFET_N",
      ratings: mosfetRating,
      deratingMargin: `>=1.5x ${vMax}V bus rating; heatsink mountable`,
      chinaSource: "LCSC / Infineon",
      lcscPart: mosfetLcsc,
      approxUsd: "$0.48",
      purpose: "High-side power switch for Armature A (+)",
      role: "generic",
      pins: [
        { num: "1", name: "G", side: "left" },
        { num: "2", name: "D", side: "top" },
        { num: "3", name: "S", side: "bottom" },
      ],
    },
    {
      ref: "Q2",
      name: "H-Bridge Low-Side Power MOSFET A",
      partNumber: mosfetPart,
      value: mosfetPart,
      package: "TO-220-3",
      footprint: "Package_TO_SOT_THT:TO-220-3_Vertical",
      kicadSymbol: "Transistor_FET:MOSFET_N",
      ratings: mosfetRating,
      deratingMargin: `>=1.5x ${vMax}V bus rating; heatsink mountable`,
      chinaSource: "LCSC / Infineon",
      lcscPart: mosfetLcsc,
      approxUsd: "$0.48",
      purpose: "Low-side power switch for Armature A (+)",
      role: "generic",
      pins: [
        { num: "1", name: "G", side: "left" },
        { num: "2", name: "D", side: "top" },
        { num: "3", name: "S", side: "bottom" },
      ],
    },
    {
      ref: "Q3",
      name: "H-Bridge High-Side Power MOSFET B",
      partNumber: mosfetPart,
      value: mosfetPart,
      package: "TO-220-3",
      footprint: "Package_TO_SOT_THT:TO-220-3_Vertical",
      kicadSymbol: "Transistor_FET:MOSFET_N",
      ratings: mosfetRating,
      deratingMargin: `>=1.5x ${vMax}V bus rating; heatsink mountable`,
      chinaSource: "LCSC / Infineon",
      lcscPart: mosfetLcsc,
      approxUsd: "$0.48",
      purpose: "High-side power switch for Armature B (-)",
      role: "generic",
      pins: [
        { num: "1", name: "G", side: "left" },
        { num: "2", name: "D", side: "top" },
        { num: "3", name: "S", side: "bottom" },
      ],
    },
    {
      ref: "Q4",
      name: "H-Bridge Low-Side Power MOSFET B",
      partNumber: mosfetPart,
      value: mosfetPart,
      package: "TO-220-3",
      footprint: "Package_TO_SOT_THT:TO-220-3_Vertical",
      kicadSymbol: "Transistor_FET:MOSFET_N",
      ratings: mosfetRating,
      deratingMargin: `>=1.5x ${vMax}V bus rating; heatsink mountable`,
      chinaSource: "LCSC / Infineon",
      lcscPart: mosfetLcsc,
      approxUsd: "$0.48",
      purpose: "Low-side power switch for Armature B (-)",
      role: "generic",
      pins: [
        { num: "1", name: "G", side: "left" },
        { num: "2", name: "D", side: "top" },
        { num: "3", name: "S", side: "bottom" },
      ],
    },
    {
      ref: "J3",
      name: "Motor Armature Output (5.08mm Terminal)",
      partNumber: "KF301-2P 5.08mm",
      value: "ARMATURE_OUT",
      package: "THT 2-Pin 5.08mm",
      footprint: "TerminalBlock:TerminalBlock_bornier-2_P5.08mm",
      kicadSymbol: "Connector:Screw_Terminal_01x02",
      ratings: "300V / 15A screw terminal",
      deratingMargin: "High-voltage brushed DC motor armature leads",
      chinaSource: "LCSC",
      lcscPart: "C8465",
      approxUsd: "$0.09",
      purpose: "Bidirectional DC motor armature output (ARM+ / ARM-)",
      role: "output_conn",
      pins: [
        { num: "1", name: "ARM+", side: "left" },
        { num: "2", name: "ARM-", side: "left" },
      ],
    },
  ];

  const busProtectedNet = includeProt ? `${busNetName}_PROT` : busNetName;
  const nets: DesignPlanNet[] = [
    ...(includeProt
      ? [
          {
            name: `${busNetName}_RAW`,
            description: `Unprotected ${vMax}V DC supply feeding fuse F1`,
            connections: [
              { ref: "J1", pin: "1" },
              { ref: "F1", pin: "1" },
            ],
          },
          {
            name: busProtectedNet,
            description: `Protected ${vMax}V DC H-bridge power bus`,
            connections: [
              { ref: "F1", pin: "2" },
              { ref: "D1", pin: "1" },
              { ref: "C1", pin: "1" },
              { ref: "C2", pin: "1" },
              { ref: "Q1", pin: "2" },
              { ref: "Q3", pin: "2" },
            ],
          },
        ]
      : [
          {
            name: busProtectedNet,
            description: `${vMax}V DC H-bridge power bus`,
            connections: [
              { ref: "J1", pin: "1" },
              { ref: "C1", pin: "1" },
              { ref: "C2", pin: "1" },
              { ref: "Q1", pin: "2" },
              { ref: "Q3", pin: "2" },
            ],
          },
        ]),
    {
      name: "+12V_DRV",
      description: "12V gate-driver & bootstrap supply rail",
      connections: [
        { ref: "J2", pin: "4" },
        { ref: "U1", pin: "1" },
        { ref: "U2", pin: "1" },
        { ref: "D2", pin: "2" },
        { ref: "D3", pin: "2" },
      ],
    },
    {
      name: "ON_5V",
      description: "5V active-high global H-bridge enable trigger (SD_N)",
      connections: [
        { ref: "J2", pin: "1" },
        { ref: "R5", pin: "1" },
        { ref: "U1", pin: "3" },
        { ref: "U2", pin: "3" },
      ],
    },
    {
      name: "FWD_5V",
      description: "5V forward direction trigger feeding Half-Bridge A",
      connections: [
        { ref: "J2", pin: "2" },
        { ref: "R6", pin: "1" },
        { ref: "U1", pin: "2" },
      ],
    },
    {
      name: "REV_5V",
      description: "5V reverse direction trigger feeding Half-Bridge B",
      connections: [
        { ref: "J2", pin: "3" },
        { ref: "R7", pin: "1" },
        { ref: "U2", pin: "2" },
      ],
    },
    {
      name: "VB_A",
      description: "Bootstrap floating supply for High-Side A",
      connections: [
        { ref: "D2", pin: "1" },
        { ref: "C3", pin: "1" },
        { ref: "U1", pin: "8" },
      ],
    },
    {
      name: "VB_B",
      description: "Bootstrap floating supply for High-Side B",
      connections: [
        { ref: "D3", pin: "1" },
        { ref: "C4", pin: "1" },
        { ref: "U2", pin: "8" },
      ],
    },
    {
      name: "HO_A",
      description: "High-side gate drive output A",
      connections: [
        { ref: "U1", pin: "7" },
        { ref: "R1", pin: "1" },
      ],
    },
    {
      name: "Q1_G",
      description: "Damped gate drive to Q1",
      connections: [
        { ref: "R1", pin: "2" },
        { ref: "Q1", pin: "1" },
      ],
    },
    {
      name: "LO_A",
      description: "Low-side gate drive output A",
      connections: [
        { ref: "U1", pin: "5" },
        { ref: "R2", pin: "1" },
      ],
    },
    {
      name: "Q2_G",
      description: "Damped gate drive to Q2",
      connections: [
        { ref: "R2", pin: "2" },
        { ref: "Q2", pin: "1" },
      ],
    },
    {
      name: "HO_B",
      description: "High-side gate drive output B",
      connections: [
        { ref: "U2", pin: "7" },
        { ref: "R3", pin: "1" },
      ],
    },
    {
      name: "Q3_G",
      description: "Damped gate drive to Q3",
      connections: [
        { ref: "R3", pin: "2" },
        { ref: "Q3", pin: "1" },
      ],
    },
    {
      name: "LO_B",
      description: "Low-side gate drive output B",
      connections: [
        { ref: "U2", pin: "5" },
        { ref: "R4", pin: "1" },
      ],
    },
    {
      name: "Q4_G",
      description: "Damped gate drive to Q4",
      connections: [
        { ref: "R4", pin: "2" },
        { ref: "Q4", pin: "1" },
      ],
    },
    {
      name: "ARM_POS",
      description: "Half-bridge A output to motor armature (+)",
      connections: [
        { ref: "Q1", pin: "3" },
        { ref: "Q2", pin: "2" },
        { ref: "U1", pin: "6" },
        { ref: "C3", pin: "2" },
        { ref: "J3", pin: "1" },
      ],
    },
    {
      name: "ARM_NEG",
      description: "Half-bridge B output to motor armature (-)",
      connections: [
        { ref: "Q3", pin: "3" },
        { ref: "Q4", pin: "2" },
        { ref: "U2", pin: "6" },
        { ref: "C4", pin: "2" },
        { ref: "J3", pin: "2" },
      ],
    },
    {
      name: "GND",
      description: "High-current star power ground & logic reference",
      connections: [
        { ref: "J1", pin: "2" },
        ...(includeProt ? [{ ref: "D1", pin: "2" }] : []),
        { ref: "C1", pin: "2" },
        { ref: "C2", pin: "2" },
        { ref: "J2", pin: "5" },
        { ref: "R5", pin: "2" },
        { ref: "R6", pin: "2" },
        { ref: "R7", pin: "2" },
        { ref: "U1", pin: "4" },
        { ref: "U2", pin: "4" },
        { ref: "Q2", pin: "3" },
        { ref: "Q4", pin: "3" },
      ],
    },
  ];

  return normalizeCustomCircuitBaseline(
    {
      topology: `${vMax}V Discrete 4x N-MOSFET H-Bridge DC Drive (2x IR2104 600V Gate Drivers)`,
      summary: `High-voltage ${vMax}V / ${iLoad}A brushed DC motor H-bridge drive for "${params.projectName}" using 4x ${mosfetPart} TO-220 MOSFETs, 2x 600V IR2104 half-bridge drivers with 520ns dead-time, 5V ON/FWD/REV triggers, ${capV}V bus decoupling, and 5.08mm supply/armature terminals.`,
      electricalSpecsSummary:
        params.electricalSpecsSummary ||
        `${vMax}V DC motor bus, ${iLoad}A continuous load, 5V ON/FWD/REV logic triggers, 12V gate-drive aux`,
      inputVoltageMinV: params.inputVoltageMinV ?? Math.round(vMax * 0.8),
      inputVoltageMaxV: vMax,
      outputVoltageV: vMax,
      outputCurrentA: iLoad,
      calculations: [
        {
          label: "MOSFET Voltage Derating",
          formula: `V_DS >= 1.5 x ${vMax}V = ${Math.round(vMax * 1.5)}V`,
          result: `${mosfetPart} (${mosfetRating})`,
          marginNote: "Safe margin against inductive motor kickback",
        },
        {
          label: "H-Bridge Power Dissipation",
          formula: `P_loss = 2*I^2*Rds + P_sw = ${pCond.toFixed(2)}W + ${pSw.toFixed(2)}W`,
          result: `~${pTotalW.toFixed(2)}W total across active MOSFET pair`,
          marginNote: `Requires heatsink Rth <= ${rthReq} C/W (use insulated TO-220 pads!)`,
        },
        {
          label: "DC Bus Capacitor Rating",
          formula: `V_cap >= 1.5 x ${vMax}V = ${Math.round(vMax * 1.5)}V`,
          result: `470uF / ${capV}V Low-ESR + 100nF 250V snubber`,
          marginNote: "Absorbs regenerative braking voltage rise",
        },
        {
          label: "Gate Driver Shoot-Through Safety",
          formula: "IR2104 internal dead-time = 520ns, V_offset = 600V",
          result: "Hardware cross-conduction interlock built in",
          marginNote: "22R gate resistors limit dV/dt ringing",
        },
        {
          label: "HV PCB Creepage & Clearance",
          formula: `IPC-2221 for ${vMax}V DC uncoated/coated copper`,
          result: ">= 1.5mm clearance between +VMOT and 5V logic",
          marginNote: "Keep 5.08mm HV terminals on opposite board edge from 5V triggers",
        },
      ],
      parts,
      nets,
    },
    params
  );
}

/**
 * Physics-backed Thermal Dissipation & Cooling Analysis for ANY circuit plan.
 * Computes estimated heat load (Watts), uncooled junction temp rise, required heatsink Rth (C/W),
 * recommended physical heatsink dimensions, and whether passive vs forced-air fan cooling is needed.
 */
export function computeThermalAnalysis(plan: {
  topology: string;
  specs: DesignPlanSpecs;
  parts: DesignPlanPart[];
}): DesignPlanThermalAnalysis {
  const topo = `${plan.topology} ${plan.specs.electricalSpecsSummary || ""}`.toLowerCase();
  const vMax = Number(plan.specs.inputVoltageMaxV ?? 0);
  const vOut = Number(plan.specs.outputVoltageV ?? 0);
  const iLoad = Number(plan.specs.outputCurrentA ?? 0);
  const ambientTempC = 35;
  const maxJunctionTempC = 115;

  const isHBridge = /h[-\s]?bridge|motor|armature|dc\s*drive|ir2104|drv88|mosfet/i.test(topo) ||
    plan.parts.filter((p) => p.ref.toUpperCase().startsWith("Q")).length >= 4;
  const isBuck = /buck|step[-\s]?down|xl1509|lm2596|tps54|mp1584/i.test(topo);
  const isLinear = /ldo|linear|ams1117|7805|lm317/i.test(topo) && !isBuck && !isHBridge;
  const isAudio = /audio|lm386|tpa|pam8|amp/i.test(topo);

  let estimatedPowerLossW = 0.6;
  const hotComponents: string[] = [];
  const notes: string[] = [];

  if (isHBridge) {
    const busV = vMax > 0 ? vMax : 24;
    const loadI = iLoad > 0 ? iLoad : busV >= 48 ? 5 : 2.5;
    const fets = plan.parts.filter((p) => p.ref.toUpperCase().startsWith("Q"));
    if (fets.length >= 2) {
      hotComponents.push(...fets.slice(0, 4).map((f) => `${f.ref} (${f.partNumber})`));
      const rds = busV > 40 ? (loadI >= 8 ? 0.015 : 0.14) : 0.035;
      const pCond = 2 * loadI * loadI * rds;
      const pSw = 0.5 * busV * loadI * 110e-9 * 16000 * 2;
      estimatedPowerLossW = Number(Math.max(0.5, pCond + pSw).toFixed(2));
      notes.push(
        `H-Bridge loss model at ${busV}V / ${loadI}A: conduction ~${pCond.toFixed(2)}W + switching ~${pSw.toFixed(2)}W across active MOSFET pair.`
      );
      if (busV >= 48) {
        notes.push(
          "TO-220 drains are connected to +VMOT / Armature — use Sil-Pad mica insulators + nylon shoulder washers if sharing one heatsink!"
        );
      }
    } else {
      const driver = plan.parts.find((p) => p.ref.toUpperCase().startsWith("U"));
      if (driver) hotComponents.push(`${driver.ref} (${driver.partNumber})`);
      estimatedPowerLossW = Number(Math.max(0.6, loadI * loadI * 0.56).toFixed(2));
      notes.push(
        `Integrated H-bridge loss at ${loadI}A (Rds_on ~0.56 Ohm total): ~${estimatedPowerLossW.toFixed(2)}W.`
      );
    }
  } else if (isBuck) {
    const pOut = (vOut || 5) * (iLoad || 1);
    const eff = (plan.specs.targetEfficiencyPct || 84) / 100;
    estimatedPowerLossW = Number(Math.max(0.35, pOut * (1 / eff - 1)).toFixed(2));
    const u1 = plan.parts.find((p) => p.role === "buck_ic" || p.ref.toUpperCase() === "U1");
    const d2 = plan.parts.find((p) => p.role === "diode_catch");
    if (u1) hotComponents.push(`${u1.ref} (${u1.partNumber})`);
    if (d2) hotComponents.push(`${d2.ref} (${d2.partNumber})`);
    notes.push(
      `Buck converter loss at ${pOut.toFixed(1)}W output (~${Math.round(eff * 100)}% eff.): split between U1 switch and catch diode.`
    );
  } else if (isLinear) {
    const vDrop = Math.max(1.2, (vMax || 12) - (vOut || 3.3));
    const loadI = iLoad || 0.35;
    estimatedPowerLossW = Number(Math.max(0.25, vDrop * loadI).toFixed(2));
    const reg = plan.parts.find((p) => /1117|7805|317|ldo|reg/i.test(`${p.partNumber} ${p.name}`));
    if (reg) hotComponents.push(`${reg.ref} (${reg.partNumber})`);
    notes.push(`Linear drop (${vDrop.toFixed(1)}V x ${loadI}A) dissipates directly as heat in regulator.`);
  } else if (isAudio) {
    const pOut = Math.max(1, (vMax || 12) * (iLoad || 0.5) * 0.25);
    estimatedPowerLossW = Number(Math.max(0.5, pOut * 0.65).toFixed(2));
    const u1 = plan.parts.find((p) => p.ref.toUpperCase().startsWith("U"));
    if (u1) hotComponents.push(`${u1.ref} (${u1.partNumber})`);
    notes.push("Class-AB/D audio stage peaks during continuous sine/bass load.");
  } else {
    const pEst = vMax > 0 && iLoad > 0 ? Math.max(0.3, vMax * iLoad * 0.08) : 0.5;
    estimatedPowerLossW = Number(Math.min(25, pEst).toFixed(2));
    const active = plan.parts.filter((p) => /^[UQK]/.test(p.ref.toUpperCase())).slice(0, 3);
    hotComponents.push(...active.map((p) => `${p.ref} (${p.partNumber})`));
    notes.push("Estimated continuous board dissipation across active semiconductor / coil stages.");
  }

  // Junction rise without heatsink (typical TO-220/SOIC-8EP ~50-60 C/W free-air)
  const rthJaNoHs = 55;
  const tempRiseNoHeatsinkC = Math.round(estimatedPowerLossW * rthJaNoHs);
  const deltaTAllow = maxJunctionTempC - ambientTempC - 15; // 15C safety margin => 65C max rise
  const rthJcCs = 2.0; // TO-220 junction-to-sink with thermal pad
  const requiredHeatsinkRthCPerW =
    estimatedPowerLossW > 1.2
      ? Number(Math.max(0.8, deltaTAllow / estimatedPowerLossW - rthJcCs).toFixed(1))
      : null;

  let coolingMethod: DesignPlanThermalAnalysis["coolingMethod"] = "pcb_copper_only";
  let recommendedHeatsinkSizeMm = "PCB 2oz copper pour + thermal vias (no external heatsink needed)";

  if (estimatedPowerLossW <= 1.4) {
    coolingMethod = "pcb_copper_only";
    recommendedHeatsinkSizeMm = "PCB copper thermal pad + stitching vias (natural convection)";
  } else if (estimatedPowerLossW <= 4.5) {
    coolingMethod = "passive_mounted_heatsink";
    recommendedHeatsinkSizeMm = "Board-mounted TO-220 aluminum heatsink (~21x15x15mm per device or 45x25x15mm bar)";
  } else if (estimatedPowerLossW <= 10.0) {
    coolingMethod = "large_heatsink_or_fan";
    recommendedHeatsinkSizeMm = "Extruded finned aluminum heatsink (~50x35x25mm) OR smaller heatsink + 40mm fan";
    notes.push("Recommend mounting TO-220 power devices along one board edge for a shared extruded bar heatsink or chassis mount.");
  } else {
    coolingMethod = "forced_air_fan_required";
    recommendedHeatsinkSizeMm = "Heavy extruded heatsink (>=65x40x25mm) + 40mm/50mm forced-air cooling fan REQUIRED";
    notes.push("High thermal load (>10W): natural convection alone is insufficient in a closed enclosure — add forced-air fan header!");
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
    hotComponents: hotComponents.length > 0 ? hotComponents : ["Active power stage"],
    summary,
    notes,
  };
}

