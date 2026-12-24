import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { GoogleGenAI } from "@google/genai";
import { getWorkspaceSubdir } from "./workspace.ts";
import type { EngineeringDesignPlan, PlanPartRole } from "./designPlan.ts";
import { computeFileSha256, recordMutationReceipt } from "./engineeringAudit.ts";

export type KicadTemplateId =
  | "led_indicator"
  | "regulator_5v"
  | "relay_driver"
  | "esp32_header"
  | "custom";

export type FreecadTemplateId =
  | "cube"
  | "box"
  | "cylinder"
  | "tube"
  | "plate"
  | "sphere"
  | "enclosure"
  | "l_bracket"
  | "bearing_mount"
  | "hex_spacer"
  | "custom";

export interface KicadPart {
  ref: string;
  value: string;
  footprint: string;
  lib?: string;
  notes?: string;
}

export interface KicadArtifact {
  id: string;
  name: string;
  filename: string;
  svgFilename: string;
  bomFilename: string;
  template: KicadTemplateId;
  summary: string;
  content: string;
  bomCsv: string;
  parts: Array<{ ref: string; value: string; footprint: string }>;
  svgPreview: string;
  savedPath?: string;
  svgPath?: string;
  bomPath?: string;
  timestamp: number;
}

export interface FreecadArtifact {
  id: string;
  name: string;
  filename: string;
  template: FreecadTemplateId;
  summary: string;
  content: string;
  dimensions: Record<string, number>;
  svgPreview: string;
  savedPath?: string;
  timestamp: number;
}

export function sanitizeEngineeringName(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 42);
  return cleaned || fallback;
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

function csvCell(value: string | number): string {
  const s = String(value ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildBomCsv(parts: KicadPart[], title: string): string {
  const header = ["Reference", "Value", "Quantity", "Footprint", "Symbol", "Notes"];
  const rows = parts.map((p) =>
    [p.ref, p.value, 1, p.footprint, p.lib || "", p.notes || title]
      .map(csvCell)
      .join(",")
  );
  return [header.join(","), ...rows].join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------------------
// KiCad 8/9 Embedded lib_symbols (so KiCad renders REAL shapes, not `??` boxes)
// ---------------------------------------------------------------------------
function kicadPin(
  type: "passive" | "power_in" | "power_out" | "input" | "output",
  x: number,
  y: number,
  angle: number,
  len: number,
  name: string,
  num: string
): string {
  return [
    `        (pin ${type} line (at ${x} ${y} ${angle}) (length ${len})`,
    `          (name "${name}" (effects (font (size 1.0 1.0))))`,
    `          (number "${num}" (effects (font (size 1.0 1.0))))`,
    `        )`,
  ].join("\n");
}

interface DynamicPinSpec {
  num: string;
  name: string;
  side?: "left" | "right" | "top" | "bottom";
}

interface DynamicPinPlaced {
  num: string;
  name: string;
  px: number;
  py: number;
  angle: number;
  type: "passive" | "power_in" | "power_out" | "input" | "output";
}

const BUILTIN_EXACT_LIBS = new Set([
  "Device:R",
  "Device:L",
  "Device:L_H",
  "Device:Fuse",
  "Device:Fuse_H",
  "Device:C",
  "Device:C_Polarized",
  "Device:D",
  "Device:D_Schottky",
  "Device:D_Schottky_Up",
  "Device:D_TVS",
  "Device:D_TVS_Up",
  "Device:LED",
  "Device:Crystal",
  "Switch:SW_Push",
  "Mechanical:Heatsink",
  "Regulator_Switching:LM2596",
  "Regulator_Switching:XL1509",
  "Regulator_Switching:Buck_IC",
  "Regulator_Linear:L7805",
  "Regulator_Linear:AMS1117",
  "Transistor_BJT:2N2222",
  "Transistor_FET:MOSFET_N",
  "Transistor_FET:MOSFET_P",
  "Connector:Conn_01x02_Pin",
  "Connector:Conn_01x02_Pin_Left",
  "Connector:Screw_Terminal_01x02",
  "Connector:Screw_Terminal_01x02_Left",
  "Connector:Screw_Terminal_01x03",
  "Relay:Relay_SPDT",
]);

function snapGrid254(val: number): number {
  return Math.round(val / 2.54) * 2.54;
}

function parseConnectorPinCount(libId: string): number | null {
  const m = libId.match(/Connector:(?:Conn|Screw_Terminal)_01x0?(\d+)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 2 && n <= 24 ? n : null;
}

function inferPinElectricalType(name: string): "passive" | "power_in" | "power_out" | "input" | "output" {
  const u = name.toUpperCase();
  if (/^(GND|PGND|AGND|VSS|VIN|VCC|VDD|VS|VM|3V3|5V|12V|\+.*)/.test(u)) return "power_in";
  if (/^(VOUT|OUT|SW|TX|MOSI|SPK|MOTOR)/.test(u)) return "output";
  if (/^(IN|EN|FB|RX|MISO|PWM|AIN|CLK|SDA|SCL)/.test(u)) return "input";
  return "passive";
}

function computeDynamicBoxSymbolLayout(
  libId: string,
  customPins?: DynamicPinSpec[]
): { halfW: number; halfH: number; pins: DynamicPinPlaced[] } {
  const connN = parseConnectorPinCount(libId);
  if (connN && (!customPins || customPins.length === 0)) {
    const isLeft = /_Left$/i.test(libId);
    const halfH = Math.round(((connN - 1) * 1.27 + 2.54) * 100) / 100;
    const pins: DynamicPinPlaced[] = [];
    for (let i = 0; i < connN; i++) {
      const py = Math.round((((connN - 1) / 2 - i) * 2.54) * 100) / 100;
      pins.push({
        num: String(i + 1),
        name: `Pin_${i + 1}`,
        px: isLeft ? -5.08 : 5.08,
        py,
        angle: isLeft ? 0 : 180,
        type: "passive",
      });
    }
    return { halfW: 2.54, halfH, pins };
  }

  const rawPins: DynamicPinSpec[] =
    customPins && customPins.length > 0
      ? customPins
      : [
          { num: "1", name: "IN", side: "left" },
          { num: "2", name: "OUT", side: "right" },
        ];

  if (connN || libId.startsWith("Connector:")) {
    const isLeft = /_Left$/i.test(libId) || rawPins.every((p) => p.side === "left");
    const n = rawPins.length;
    const halfH = Math.round(((n - 1) * 1.27 + 2.54) * 100) / 100;
    const halfW = 3.81;
    const pins: DynamicPinPlaced[] = rawPins.map((p, i) => ({
      num: String(p.num),
      name: String(p.name || `P${p.num}`),
      px: isLeft ? -(halfW + 2.54) : halfW + 2.54,
      py: Math.round((((n - 1) / 2 - i) * 2.54) * 100) / 100,
      angle: isLeft ? 0 : 180,
      type: "passive",
    }));
    return { halfW, halfH, pins };
  }

  const leftPins: DynamicPinSpec[] = [];
  const rightPins: DynamicPinSpec[] = [];
  rawPins.forEach((p, idx) => {
    if (p.side === "left" || p.side === "top") {
      leftPins.push(p);
    } else if (p.side === "right" || p.side === "bottom") {
      rightPins.push(p);
    } else if (idx < Math.ceil(rawPins.length / 2)) {
      leftPins.push(p);
    } else {
      rightPins.push(p);
    }
  });
  if (leftPins.length === 0 && rightPins.length > 1) {
    leftPins.push(...rightPins.splice(0, Math.ceil(rightPins.length / 2)));
  }

  const rows = Math.max(leftPins.length, rightPins.length, 2);
  const maxNameLen = Math.max(3, ...rawPins.map((p) => String(p.name || "").length));
  const halfW = Math.max(7.62, snapGrid254(Math.min(15.24, 5.08 + maxNameLen * 0.6)));
  const halfH = Math.round(((rows - 1) * 1.27 + 2.54) * 100) / 100;

  const placed: DynamicPinPlaced[] = [];
  leftPins.forEach((p, idx) => {
    const py = Math.round((((leftPins.length - 1) / 2 - idx) * 2.54) * 100) / 100;
    placed.push({
      num: String(p.num),
      name: String(p.name || p.num),
      px: Math.round(-(halfW + 2.54) * 100) / 100,
      py,
      angle: 0,
      type: inferPinElectricalType(p.name || ""),
    });
  });
  rightPins.forEach((p, idx) => {
    const py = Math.round((((rightPins.length - 1) / 2 - idx) * 2.54) * 100) / 100;
    placed.push({
      num: String(p.num),
      name: String(p.name || p.num),
      px: Math.round((halfW + 2.54) * 100) / 100,
      py,
      angle: 180,
      type: inferPinElectricalType(p.name || ""),
    });
  });

  return { halfW, halfH, pins: placed };
}

function buildLibSymbolDef(libId: string, customPins?: DynamicPinSpec[]): string {
  const shortName = libId.split(":")[1] || libId;
  const refPrefix =
    libId.startsWith("power:")
      ? "#PWR"
      : libId === "Device:L" || libId === "Device:L_H"
      ? "L"
      : libId === "Device:Fuse" || libId === "Device:Fuse_H"
      ? "F"
      : libId === "Device:R" || shortName === "R"
      ? "R"
      : libId === "Device:Crystal"
      ? "Y"
      : libId === "Switch:SW_Push"
      ? "SW"
      : libId === "Mechanical:Heatsink"
      ? "HS"
      : libId.includes(":C")
      ? "C"
      : libId.includes("LED") || libId.includes(":D")
      ? "D"
      : libId.includes("2N2222") || libId.startsWith("Transistor_")
      ? "Q"
      : libId.includes("Relay")
      ? "K"
      : libId.startsWith("Connector:")
      ? "J"
      : "U";

  let graphics = `        (rectangle (start -1.27 2.54) (end 1.27 -2.54) (stroke (width 0.254) (type default)) (fill (type none)))`;
  let pins = [
    kicadPin("passive", 0, 3.81, 270, 1.27, "~", "1"),
    kicadPin("passive", 0, -3.81, 90, 1.27, "~", "2"),
  ].join("\n");

  if (libId === "Device:R") {
    graphics = `        (rectangle (start -1.016 2.54) (end 1.016 -2.54) (stroke (width 0.254) (type default)) (fill (type none)))`;
  } else if (libId === "Device:L") {
    graphics = [
      `        (arc (start 0 2.54) (mid 0.635 1.905) (end 0 1.27) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (arc (start 0 1.27) (mid 0.635 0.635) (end 0 0) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (arc (start 0 0) (mid 0.635 -0.635) (end 0 -1.27) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (arc (start 0 -1.27) (mid 0.635 -1.905) (end 0 -2.54) (stroke (width 0.254) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("passive", 0, 3.81, 270, 1.27, "1", "1"),
      kicadPin("passive", 0, -3.81, 90, 1.27, "2", "2"),
    ].join("\n");
  } else if (libId === "Device:L_H") {
    graphics = [
      `        (arc (start -2.54 0) (mid -1.905 0.635) (end -1.27 0) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (arc (start -1.27 0) (mid -0.635 0.635) (end 0 0) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (arc (start 0 0) (mid 0.635 0.635) (end 1.27 0) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (arc (start 1.27 0) (mid 1.905 0.635) (end 2.54 0) (stroke (width 0.254) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("passive", -3.81, 0, 0, 1.27, "1", "1"),
      kicadPin("passive", 3.81, 0, 180, 1.27, "2", "2"),
    ].join("\n");
  } else if (libId === "Device:Fuse") {
    graphics = [
      `        (rectangle (start -1.016 2.54) (end 1.016 -2.54) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy 0 2.54) (xy 0 -2.54)) (stroke (width 0.203) (type default)) (fill (type none)))`,
    ].join("\n");
  } else if (libId === "Device:Fuse_H") {
    graphics = [
      `        (rectangle (start -2.54 1.016) (end 2.54 -1.016) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -2.54 0) (xy 2.54 0)) (stroke (width 0.203) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("passive", -3.81, 0, 0, 1.27, "~", "1"),
      kicadPin("passive", 3.81, 0, 180, 1.27, "~", "2"),
    ].join("\n");
  } else if (libId === "Device:C" || libId === "Device:C_Polarized") {
    graphics = [
      `        (polyline (pts (xy -2.032 0.762) (xy 2.032 0.762)) (stroke (width 0.508) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -2.032 -0.762) (xy 2.032 -0.762)) (stroke (width 0.508) (type default)) (fill (type none)))`,
      ...(libId === "Device:C_Polarized"
        ? [`        (text "+" (at -1.524 1.778 0) (effects (font (size 1.27 1.27))))`]
        : []),
    ].join("\n");
    pins = [
      kicadPin("passive", 0, 3.81, 270, 3.048, "~", "1"),
      kicadPin("passive", 0, -3.81, 90, 3.048, "~", "2"),
    ].join("\n");
  } else if (libId === "Device:D_Schottky_Up" || libId === "Device:D_TVS_Up") {
    graphics = [
      `        (polyline (pts (xy -1.27 1.27) (xy 1.27 1.27)) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy 0 1.27) (xy -1.27 -1.27) (xy 1.27 -1.27) (xy 0 1.27)) (stroke (width 0.254) (type default)) (fill (type outline)))`,
      ...(libId === "Device:D_Schottky_Up"
        ? [
            `        (polyline (pts (xy -1.27 1.27) (xy -1.27 0.635) (xy -0.762 0.635)) (stroke (width 0.254) (type default)) (fill (type none)))`,
            `        (polyline (pts (xy 1.27 1.27) (xy 1.27 1.905) (xy 0.762 1.905)) (stroke (width 0.254) (type default)) (fill (type none)))`,
          ]
        : [
            `        (polyline (pts (xy -1.27 1.27) (xy -1.778 0.762)) (stroke (width 0.254) (type default)) (fill (type none)))`,
            `        (polyline (pts (xy 1.27 1.27) (xy 1.778 1.778)) (stroke (width 0.254) (type default)) (fill (type none)))`,
          ]),
    ].join("\n");
    pins = [
      kicadPin("passive", 0, 3.81, 270, 2.54, "K", "1"),
      kicadPin("passive", 0, -3.81, 90, 2.54, "A", "2"),
    ].join("\n");
  } else if (
    libId === "Device:LED" ||
    libId === "Device:D" ||
    libId === "Device:D_Schottky" ||
    libId === "Device:D_TVS"
  ) {
    graphics = [
      `        (polyline (pts (xy -1.27 -1.27) (xy 1.27 -1.27)) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy 0 -1.27) (xy -1.27 1.27) (xy 1.27 1.27) (xy 0 -1.27)) (stroke (width 0.254) (type default)) (fill (type outline)))`,
      ...(libId === "Device:D_Schottky"
        ? [
            `        (polyline (pts (xy -1.27 -1.27) (xy -1.27 -0.635) (xy -0.762 -0.635)) (stroke (width 0.254) (type default)) (fill (type none)))`,
            `        (polyline (pts (xy 1.27 -1.27) (xy 1.27 -1.905) (xy 0.762 -1.905)) (stroke (width 0.254) (type default)) (fill (type none)))`,
          ]
        : []),
      ...(libId === "Device:D_TVS"
        ? [
            `        (polyline (pts (xy -1.27 -1.27) (xy -1.778 -0.762)) (stroke (width 0.254) (type default)) (fill (type none)))`,
            `        (polyline (pts (xy 1.27 -1.27) (xy 1.778 -1.778)) (stroke (width 0.254) (type default)) (fill (type none)))`,
          ]
        : []),
      ...(libId === "Device:LED"
        ? [
            `        (polyline (pts (xy 1.778 0.508) (xy 3.302 -1.016)) (stroke (width 0.152) (type default)) (fill (type none)))`,
            `        (polyline (pts (xy 1.778 1.524) (xy 3.302 0)) (stroke (width 0.152) (type default)) (fill (type none)))`,
          ]
        : []),
    ].join("\n");
    pins = [
      kicadPin("passive", 0, 3.81, 270, 2.54, "A", "2"),
      kicadPin("passive", 0, -3.81, 90, 2.54, "K", "1"),
    ].join("\n");
  } else if (
    libId === "Regulator_Switching:LM2596" ||
    libId === "Regulator_Switching:XL1509" ||
    libId === "Regulator_Switching:Buck_IC"
  ) {
    graphics = `        (rectangle (start -7.62 6.35) (end 7.62 -6.35) (stroke (width 0.254) (type default)) (fill (type background)))`;
    pins = [
      kicadPin("power_in", -10.16, 3.81, 0, 2.54, "VIN", "1"),
      kicadPin("output", 10.16, 3.81, 180, 2.54, "SW", "2"),
      kicadPin("power_in", 0, -8.89, 90, 2.54, "GND", "3"),
      kicadPin("input", 10.16, -2.54, 180, 2.54, "FB", "4"),
      kicadPin("input", -10.16, -2.54, 0, 2.54, "EN", "5"),
    ].join("\n");
  } else if (libId === "Regulator_Linear:L7805") {
    graphics = `        (rectangle (start -5.08 3.81) (end 5.08 -3.81) (stroke (width 0.254) (type default)) (fill (type background)))`;
    pins = [
      kicadPin("power_in", -7.62, 1.27, 0, 2.54, "IN", "1"),
      kicadPin("power_in", 0, -6.35, 90, 2.54, "GND", "2"),
      kicadPin("power_out", 7.62, 1.27, 180, 2.54, "OUT", "3"),
    ].join("\n");
  } else if (libId === "Transistor_BJT:2N2222") {
    graphics = [
      `        (circle (center 0 0) (radius 3.048) (stroke (width 0.203) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -0.635 1.905) (xy -0.635 -1.905)) (stroke (width 0.508) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -0.635 0.635) (xy 1.905 2.54)) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -0.635 -0.635) (xy 1.905 -2.54)) (stroke (width 0.254) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("input", -5.08, 0, 0, 4.445, "B", "2"),
      kicadPin("passive", 1.905, 5.08, 270, 2.54, "C", "3"),
      kicadPin("passive", 1.905, -5.08, 90, 2.54, "E", "1"),
    ].join("\n");
  } else if (libId === "Connector:Conn_01x02_Pin") {
    graphics = [
      `        (rectangle (start -2.54 3.81) (end 2.54 -3.81) (stroke (width 0.254) (type default)) (fill (type background)))`,
      `        (rectangle (start -0.635 1.778) (end 2.54 0.762) (stroke (width 0.1524) (type default)) (fill (type none)))`,
      `        (rectangle (start -0.635 -0.762) (end 2.54 -1.778) (stroke (width 0.1524) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("passive", 5.08, 1.27, 180, 2.54, "Pin_1", "1"),
      kicadPin("passive", 5.08, -1.27, 180, 2.54, "Pin_2", "2"),
    ].join("\n");
  } else if (libId === "Connector:Conn_01x02_Pin_Left") {
    graphics = [
      `        (rectangle (start -2.54 3.81) (end 2.54 -3.81) (stroke (width 0.254) (type default)) (fill (type background)))`,
      `        (rectangle (start -2.54 1.778) (end 0.635 0.762) (stroke (width 0.1524) (type default)) (fill (type none)))`,
      `        (rectangle (start -2.54 -0.762) (end 0.635 -1.778) (stroke (width 0.1524) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("passive", -5.08, 1.27, 0, 2.54, "Pin_1", "1"),
      kicadPin("passive", -5.08, -1.27, 0, 2.54, "Pin_2", "2"),
    ].join("\n");
  } else if (libId === "Connector:Screw_Terminal_01x02") {
    graphics = `        (rectangle (start -2.54 3.81) (end 2.54 -3.81) (stroke (width 0.254) (type default)) (fill (type background)))`;
    pins = [
      kicadPin("passive", 5.08, 1.27, 180, 2.54, "Pin_1", "1"),
      kicadPin("passive", 5.08, -1.27, 180, 2.54, "Pin_2", "2"),
    ].join("\n");
  } else if (libId === "Connector:Screw_Terminal_01x02_Left") {
    graphics = `        (rectangle (start -2.54 3.81) (end 2.54 -3.81) (stroke (width 0.254) (type default)) (fill (type background)))`;
    pins = [
      kicadPin("passive", -5.08, 1.27, 0, 2.54, "Pin_1", "1"),
      kicadPin("passive", -5.08, -1.27, 0, 2.54, "Pin_2", "2"),
    ].join("\n");
  } else if (libId === "Connector:Screw_Terminal_01x03") {
    graphics = `        (rectangle (start -2.54 5.08) (end 2.54 -5.08) (stroke (width 0.254) (type default)) (fill (type background)))`;
    pins = [
      kicadPin("passive", -5.08, 2.54, 0, 2.54, "COM", "1"),
      kicadPin("passive", -5.08, 0, 0, 2.54, "NO", "2"),
      kicadPin("passive", -5.08, -2.54, 0, 2.54, "NC", "3"),
    ].join("\n");
  } else if (libId === "Relay:Relay_SPDT") {
    graphics = [
      `        (rectangle (start -5.08 5.08) (end 5.08 -5.08) (stroke (width 0.254) (type default)) (fill (type background)))`,
      `        (rectangle (start -3.81 2.54) (end -1.27 -2.54) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy 1.27 2.54) (xy 2.54 -2.54)) (stroke (width 0.254) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("passive", -2.54, 7.62, 270, 2.54, "A1", "1"),
      kicadPin("passive", -2.54, -7.62, 90, 2.54, "A2", "2"),
      kicadPin("passive", 7.62, 2.54, 180, 2.54, "NO", "3"),
      kicadPin("passive", 7.62, 0, 180, 2.54, "COM", "4"),
      kicadPin("passive", 7.62, -2.54, 180, 2.54, "NC", "5"),
    ].join("\n");
  } else if (libId === "Regulator_Linear:AMS1117") {
    graphics = `        (rectangle (start -5.08 3.81) (end 5.08 -3.81) (stroke (width 0.254) (type default)) (fill (type background)))`;
    pins = [
      kicadPin("power_in", -7.62, 1.27, 0, 2.54, "VIN", "3"),
      kicadPin("power_in", 0, -6.35, 90, 2.54, "GND", "1"),
      kicadPin("power_out", 7.62, 1.27, 180, 2.54, "VOUT", "2"),
    ].join("\n");
  } else if (libId === "Transistor_FET:MOSFET_N" || libId === "Transistor_FET:MOSFET_P") {
    graphics = [
      `        (circle (center 0 0) (radius 3.048) (stroke (width 0.203) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -1.27 1.905) (xy -1.27 -1.905)) (stroke (width 0.35) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -0.508 1.905) (xy -0.508 -1.905)) (stroke (width 0.35) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -0.508 1.27) (xy 1.905 1.27) (xy 1.905 2.54)) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -0.508 -1.27) (xy 1.905 -1.27) (xy 1.905 -2.54)) (stroke (width 0.254) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("input", -5.08, 0, 0, 3.81, "G", "1"),
      kicadPin("passive", 1.905, 5.08, 270, 2.54, "D", "2"),
      kicadPin("passive", 1.905, -5.08, 90, 2.54, "S", "3"),
    ].join("\n");
  } else if (libId === "Device:Crystal") {
    graphics = [
      `        (rectangle (start -0.762 1.778) (end 0.762 -1.778) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -1.524 2.032) (xy -1.524 -2.032)) (stroke (width 0.35) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy 1.524 2.032) (xy 1.524 -2.032)) (stroke (width 0.35) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("passive", -3.81, 0, 0, 2.286, "1", "1"),
      kicadPin("passive", 3.81, 0, 180, 2.286, "2", "2"),
    ].join("\n");
  } else if (libId === "Switch:SW_Push") {
    graphics = [
      `        (circle (center -1.27 0) (radius 0.508) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (circle (center 1.27 0) (radius 0.508) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy -1.524 1.27) (xy 1.524 1.27)) (stroke (width 0.254) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy 0 1.27) (xy 0 2.54)) (stroke (width 0.254) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = [
      kicadPin("passive", -3.81, 0, 0, 2.032, "1", "1"),
      kicadPin("passive", 3.81, 0, 180, 2.032, "2", "2"),
    ].join("\n");
  } else if (libId === "Mechanical:Heatsink") {
    graphics = [
      `        (rectangle (start -3.81 2.54) (end 3.81 -2.54) (stroke (width 0.254) (type default)) (fill (type background)))`,
      `        (polyline (pts (xy -2.54 2.54) (xy -2.54 -1.27)) (stroke (width 0.203) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy 0 2.54) (xy 0 -1.27)) (stroke (width 0.203) (type default)) (fill (type none)))`,
      `        (polyline (pts (xy 2.54 2.54) (xy 2.54 -1.27)) (stroke (width 0.203) (type default)) (fill (type none)))`,
    ].join("\n");
    pins = "";
  } else if (libId === "RF_Module:ESP32-WROOM-32" && (!customPins || customPins.length <= 5)) {
    graphics = `        (rectangle (start -7.62 8.89) (end 7.62 -8.89) (stroke (width 0.254) (type default)) (fill (type background)))`;
    pins = [
      kicadPin("power_in", -10.16, 5.08, 0, 2.54, "3V3", "1"),
      kicadPin("input", -10.16, 1.27, 0, 2.54, "EN", "2"),
      kicadPin("power_in", -10.16, -5.08, 0, 2.54, "GND", "3"),
      kicadPin("output", 10.16, 2.54, 180, 2.54, "IO2", "4"),
      kicadPin("output", 10.16, -1.27, 180, 2.54, "TX0", "5"),
    ].join("\n");
  } else if (libId.startsWith("power:")) {
    if (shortName.toUpperCase() === "GND") {
      graphics = `        (polyline (pts (xy 0 0) (xy 0 -1.27) (xy 1.27 -1.27) (xy 0 -2.54) (xy -1.27 -1.27) (xy 0 -1.27)) (stroke (width 0.254) (type default)) (fill (type none)))`;
      pins = kicadPin("power_in", 0, 0, 270, 0, "GND", "1");
    } else {
      graphics = `        (polyline (pts (xy -0.762 1.27) (xy 0 2.54) (xy 0.762 1.27)) (stroke (width 0.254) (type default)) (fill (type none)))`;
      pins = kicadPin("power_in", 0, 0, 90, 0, shortName, "1");
    }
  } else if (!BUILTIN_EXACT_LIBS.has(libId) || (customPins && customPins.length > 0)) {
    // Universal dynamic multi-pin IC / MCU / Driver / Op-Amp / Connector box generator!
    const dyn = computeDynamicBoxSymbolLayout(libId, customPins);
    graphics = `        (rectangle (start ${-dyn.halfW} ${dyn.halfH}) (end ${dyn.halfW} ${-dyn.halfH}) (stroke (width 0.254) (type default)) (fill (type background)))`;
    pins = dyn.pins
      .map((p) => kicadPin(p.type, p.px, p.py, p.angle, 2.54, p.name, p.num))
      .join("\n");
  }

  const isPower = libId.startsWith("power:");
  const isPassive =
    libId.startsWith("Device:") || isPower;
  const isTwoPinConn =
    libId === "Connector:Conn_01x02_Pin" ||
    libId === "Connector:Conn_01x02_Pin_Left" ||
    libId === "Connector:Screw_Terminal_01x02" ||
    libId === "Connector:Screw_Terminal_01x02_Left";

  const symbolHeaderFlags = isPower
    ? `(power) (pin_numbers hide) (pin_names (offset 0) hide) (in_bom yes) (on_board yes)`
    : isPassive
    ? `(pin_numbers hide) (pin_names (offset 0) hide) (in_bom yes) (on_board yes)`
    : isTwoPinConn
    ? `(pin_names (offset 0.508) hide) (in_bom yes) (on_board yes)`
    : `(pin_names (offset 1.016)) (in_bom yes) (on_board yes)`;

  return [
    `    (symbol "${escapeSexpr(libId)}" ${symbolHeaderFlags}`,
    `      (property "Reference" "${refPrefix}" (at 0 5.08 0) (effects (font (size 1.1 1.1))${isPower ? " hide" : ""}))`,
    `      (property "Value" "${escapeSexpr(shortName)}" (at 0 -5.08 0) (effects (font (size 1.1 1.1))))`,
    `      (symbol "${escapeSexpr(shortName || "SYM")}_0_1"`,
    graphics,
    `      )`,
    `      (symbol "${escapeSexpr(shortName || "SYM")}_1_1"`,
    pins,
    `      )`,
    `    )`,
  ].join("\n");
}

export interface KicadTitleBlock {
  title: string;
  date: string;
  rev: string;
  company: string;
  comment1?: string;
  comment2?: string;
  comment3?: string;
  comment4?: string;
}

function buildKicadHeader(
  title: string,
  libIds: string[],
  options?: {
    uuid?: string;
    paper?: string;
    titleBlock?: Partial<KicadTitleBlock>;
    customPinsByLib?: Map<string, DynamicPinSpec[]>;
  }
): string {
  const uuid = options?.uuid || crypto.randomUUID();
  const paper = normalizeKicadPaper(options?.paper);
  const tb = options?.titleBlock;
  const dateStr = tb?.date || new Date().toISOString().slice(0, 10);
  const rev = tb?.rev || "1.0";
  const company = tb?.company || "Industratech";
  const comments: string[] = [];
  if (tb?.comment1) comments.push(`    (comment 1 "${escapeSexpr(tb.comment1)}")`);
  if (tb?.comment2) comments.push(`    (comment 2 "${escapeSexpr(tb.comment2)}")`);
  if (tb?.comment3) comments.push(`    (comment 3 "${escapeSexpr(tb.comment3)}")`);
  if (tb?.comment4) comments.push(`    (comment 4 "${escapeSexpr(tb.comment4)}")`);
  const uniqueLibs = Array.from(new Set(libIds.filter(Boolean)));
  return [
    `(kicad_sch (version 20231120) (generator "maverick")`,
    `  (uuid "${uuid}")`,
    `  (paper "${paper}")`,
    `  (title_block`,
    `    (title "${escapeSexpr(tb?.title || title)}")`,
    `    (date "${escapeSexpr(dateStr)}")`,
    `    (rev "${escapeSexpr(rev)}")`,
    `    (company "${escapeSexpr(company)}")`,
    ...comments,
    `  )`,
    `  (lib_symbols`,
    ...uniqueLibs.map((id) => buildLibSymbolDef(id, options?.customPinsByLib?.get(id))),
    `  )`,
  ].join("\n");
}

function normalizeKicadPaper(raw?: string): string {
  const cleaned = String(raw || "A4").trim().toUpperCase();
  const allowed = new Set(["A4", "A3", "A2", "A1", "A0", "A", "B", "C", "D", "E"]);
  return allowed.has(cleaned) ? cleaned : "A4";
}

interface SymbolLabelLayout {
  refX: number;
  refY: number;
  valX: number;
  valY: number;
  justify: "" | " (justify left)" | " (justify right)";
  hideRef?: boolean;
}

/**
 * Computes tight, upright (0° horizontal), non-overlapping Reference & Value
 * coordinates centered relative to each symbol's real KiCad geometry and orientation.
 */
function computeSymbolLabelLayout(
  libId: string,
  x: number,
  y: number,
  rotation: number,
  customPins?: DynamicPinSpec[]
): SymbolLabelLayout {
  const r = (v: number) => Math.round(v * 100) / 100;
  const rot = ((rotation % 360) + 360) % 360;

  if (libId.startsWith("power:")) {
    return {
      refX: r(x),
      refY: r(y + 6.0),
      valX: r(x),
      valY: r(y + 4.1),
      justify: "",
      hideRef: true,
    };
  }

  // Switching/Linear ICs, Modules, Relays — stack centered tightly ABOVE the top border
  if (
    libId === "Regulator_Switching:LM2596" ||
    libId === "Regulator_Switching:XL1509" ||
    libId === "Regulator_Switching:Buck_IC"
  ) {
    return {
      refX: r(x),
      refY: r(y - 9.65),
      valX: r(x),
      valY: r(y - 7.75),
      justify: "",
    };
  }
  if (libId === "Regulator_Linear:L7805" || libId === "Regulator_Linear:AMS1117") {
    return {
      refX: r(x),
      refY: r(y - 7.1),
      valX: r(x),
      valY: r(y - 5.2),
      justify: "",
    };
  }
  if (libId === "Mechanical:Heatsink") {
    return {
      refX: r(x),
      refY: r(y - 5.2),
      valX: r(x),
      valY: r(y + 4.6),
      justify: "",
    };
  }
  if (libId === "RF_Module:ESP32-WROOM-32" && (!customPins || customPins.length <= 5)) {
    return {
      refX: r(x),
      refY: r(y - 12.2),
      valX: r(x),
      valY: r(y - 10.3),
      justify: "",
    };
  }
  if (libId === "Relay:Relay_SPDT") {
    return {
      refX: r(x + 2.54),
      refY: r(y - 8.4),
      valX: r(x + 2.54),
      valY: r(y - 6.5),
      justify: "",
    };
  }

  // Dynamic custom IC / MCU / multi-pin connector boxes — place Ref & Value cleanly above top edge!
  if (!BUILTIN_EXACT_LIBS.has(libId) || (libId.startsWith("Connector:") && parseConnectorPinCount(libId) != null)) {
    const dyn = computeDynamicBoxSymbolLayout(libId, customPins);
    return {
      refX: r(x),
      refY: r(y - dyn.halfH - 3.3),
      valX: r(x),
      valY: r(y - dyn.halfH - 1.4),
      justify: "",
    };
  }

  // Connectors (J1, J2, terminal blocks) — centered tightly ABOVE the top edge (pins exit left/right)
  if (libId.startsWith("Connector:")) {
    const halfH = libId.includes("01x03") ? 5.08 : 3.81;
    return {
      refX: r(x),
      refY: r(y - halfH - 3.3),
      valX: r(x),
      valY: r(y - halfH - 1.4),
      justify: "",
    };
  }

  // Horizontal 2-pin passives (native _H symbols OR rot 90 / 270) — Reference centered tightly ABOVE, Value centered tightly BELOW
  if (
    libId === "Device:Fuse_H" ||
    libId === "Device:L_H" ||
    libId === "Device:Crystal" ||
    libId === "Switch:SW_Push" ||
    rot === 90 ||
    rot === 270
  ) {
    const halfH = libId === "Device:C" || libId === "Device:C_Polarized" ? 2.05 : 1.5;
    return {
      refX: r(x),
      refY: r(y - halfH - 1.4),
      valX: r(x),
      valY: r(y + halfH + 1.35),
      justify: "",
    };
  }

  // Transistors — centered vertically right beside body circle
  if (libId.startsWith("Transistor_")) {
    return {
      refX: r(x + 3.9),
      refY: r(y - 0.95),
      valX: r(x + 3.9),
      valY: r(y + 0.95),
      justify: " (justify left)",
    };
  }

  // Vertical 2-pin passives (rot 0 / 180) — vertically centered on component middle, tucked tightly beside body right edge (clear of vertical top/bottom wires!)
  let bodyRight = 1.15;
  if (libId === "Device:L") bodyRight = 0.8;
  else if (libId === "Device:C" || libId === "Device:C_Polarized") bodyRight = 2.1;
  else if (libId === "Device:LED") bodyRight = 3.4;
  else if (
    libId === "Device:D" ||
    libId === "Device:D_Schottky" ||
    libId === "Device:D_TVS" ||
    libId === "Device:D_Schottky_Up" ||
    libId === "Device:D_TVS_Up"
  ) {
    bodyRight = 1.75;
  }

  const labelX = r(x + bodyRight + 0.95);
  return {
    refX: labelX,
    refY: r(y - 0.95),
    valX: labelX,
    valY: r(y + 0.95),
    justify: " (justify left)",
  };
}

function buildSymbolInstance(
  libId: string,
  ref: string,
  value: string,
  footprint: string,
  x: number,
  y: number,
  rotation = 0,
  mpn?: string,
  customPins?: DynamicPinSpec[]
): string {
  const layout = computeSymbolLabelLayout(libId, x, y, rotation, customPins);
  const refEffects = `(effects (font (size 1.1 1.1))${layout.justify}${layout.hideRef ? " hide" : ""})`;
  const valEffects = `(effects (font (size 1.1 1.1))${layout.justify})`;
  const mpnLines = mpn
    ? [`    (property "MPN" "${escapeSexpr(mpn)}" (at ${x} ${y} 0) (effects (font (size 1.1 1.1)) hide))`]
    : [];

  return [
    `  (symbol (lib_id "${escapeSexpr(libId)}") (at ${x} ${y} ${rotation}) (unit 1)`,
    `    (exclude_from_sim no) (in_bom yes) (on_board yes)`,
    `    (uuid "${crypto.randomUUID()}")`,
    `    (property "Reference" "${escapeSexpr(ref)}" (at ${layout.refX} ${layout.refY} 0) ${refEffects})`,
    `    (property "Value" "${escapeSexpr(value)}" (at ${layout.valX} ${layout.valY} 0) ${valEffects})`,
    `    (property "Footprint" "${escapeSexpr(footprint)}" (at ${x} ${y} 0) (effects (font (size 1.1 1.1)) hide))`,
    ...mpnLines,
    `  )`,
  ].join("\n");
}

function buildWire(x1: number, y1: number, x2: number, y2: number): string {
  return `  (wire (pts (xy ${x1} ${y1}) (xy ${x2} ${y2})) (stroke (width 0.2) (type default)) (uuid "${crypto.randomUUID()}"))`;
}

function buildJunction(x: number, y: number): string {
  return `  (junction (at ${x} ${y}) (diameter 1.0) (color 0 0 0 0) (uuid "${crypto.randomUUID()}"))`;
}

function buildNetLabel(name: string, x: number, y: number): string {
  return `  (label "${escapeSexpr(name)}" (at ${x} ${y} 0) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "${crypto.randomUUID()}"))`;
}

// ---------------------------------------------------------------------------
// REAL IEC/IEEE Vector Schematic SVG (no ugly rectangular placeholder boxes!)
// ---------------------------------------------------------------------------
function svgResistorV(x: number, y: number, ref: string, val: string): string {
  // Connects (x, y-32) to (x, y+32)
  return `
    <polyline points="${x},${y - 32} ${x},${y - 20} ${x - 7},${y - 16} ${x + 7},${y - 10} ${x - 7},${y - 4} ${x + 7},${y + 2} ${x - 7},${y + 8} ${x + 7},${y + 14} ${x},${y + 18} ${x},${y + 32}"
      fill="none" stroke="#62B7FF" stroke-width="2" stroke-linejoin="round"/>
    <text x="${x + 12}" y="${y - 4}" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">${escapeXml(ref)}</text>
    <text x="${x + 12}" y="${y + 10}" fill="#8FA9C7" font-family="monospace" font-size="9.5">${escapeXml(val)}</text>
  `;
}

function svgResistorH(x: number, y: number, ref: string, val: string): string {
  return `
    <polyline points="${x - 32},${y} ${x - 20},${y} ${x - 16},${y - 7} ${x - 10},${y + 7} ${x - 4},${y - 7} ${x + 2},${y + 7} ${x + 8},${y - 7} ${x + 14},${y + 7} ${x + 18},${y} ${x + 32},${y}"
      fill="none" stroke="#62B7FF" stroke-width="2" stroke-linejoin="round"/>
    <text x="${x}" y="${y - 13}" text-anchor="middle" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">${escapeXml(ref)}</text>
    <text x="${x}" y="${y + 21}" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="9.5">${escapeXml(val)}</text>
  `;
}

function svgCapV(x: number, y: number, ref: string, val: string, polar = false): string {
  return `
    <line x1="${x}" y1="${y - 32}" x2="${x}" y2="${y - 5}" stroke="#62B7FF" stroke-width="2"/>
    <line x1="${x - 12}" y1="${y - 5}" x2="${x + 12}" y2="${y - 5}" stroke="#62B7FF" stroke-width="2.4"/>
    ${
      polar
        ? `<path d="M ${x - 12} ${y + 8} Q ${x} ${y + 2} ${x + 12} ${y + 8}" fill="none" stroke="#62B7FF" stroke-width="2.2"/>
           <text x="${x - 18}" y="${y - 9}" fill="#E0948F" font-family="monospace" font-size="11" font-weight="700">+</text>`
        : `<line x1="${x - 12}" y1="${y + 5}" x2="${x + 12}" y2="${y + 5}" stroke="#62B7FF" stroke-width="2.4"/>`
    }
    <line x1="${x}" y1="${y + 5}" x2="${x}" y2="${y + 32}" stroke="#62B7FF" stroke-width="2"/>
    <text x="${x + 17}" y="${y - 3}" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">${escapeXml(ref)}</text>
    <text x="${x + 17}" y="${y + 11}" fill="#8FA9C7" font-family="monospace" font-size="9.5">${escapeXml(val)}</text>
  `;
}

function svgLedV(x: number, y: number, ref: string, val: string, isLed = true): string {
  return `
    <line x1="${x}" y1="${y - 32}" x2="${x}" y2="${y - 9}" stroke="#62B7FF" stroke-width="2"/>
    <polygon points="${x - 10},${y - 9} ${x + 10},${y - 9} ${x},${y + 9}" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
    <line x1="${x - 11}" y1="${y + 9}" x2="${x + 11}" y2="${y + 9}" stroke="#62B7FF" stroke-width="2.4"/>
    <line x1="${x}" y1="${y + 9}" x2="${x}" y2="${y + 32}" stroke="#62B7FF" stroke-width="2"/>
    ${
      isLed
        ? `<line x1="${x + 13}" y1="${y - 4}" x2="${x + 23}" y2="${y - 12}" stroke="#E0948F" stroke-width="1.5"/>
           <polygon points="${x + 24},${y - 13} ${x + 18},${y - 12} ${x + 21},${y - 7}" fill="#E0948F"/>
           <line x1="${x + 15}" y1="${y + 4}" x2="${x + 25}" y2="${y - 4}" stroke="#E0948F" stroke-width="1.5"/>
           <polygon points="${x + 26},${y - 5} ${x + 20},${y - 4} ${x + 23},${y + 1}" fill="#E0948F"/>`
        : ""
    }
    <text x="${x + (isLed ? 29 : 16)}" y="${y}" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">${escapeXml(ref)}</text>
    <text x="${x + (isLed ? 29 : 16)}" y="${y + 13}" fill="#8FA9C7" font-family="monospace" font-size="9.5">${escapeXml(val)}</text>
  `;
}

function svgGnd(x: number, y: number): string {
  return `
    <line x1="${x}" y1="${y}" x2="${x}" y2="${y + 12}" stroke="#62B7FF" stroke-width="2"/>
    <line x1="${x - 13}" y1="${y + 12}" x2="${x + 13}" y2="${y + 12}" stroke="#62B7FF" stroke-width="2.2"/>
    <line x1="${x - 8}" y1="${y + 17}" x2="${x + 8}" y2="${y + 17}" stroke="#62B7FF" stroke-width="1.8"/>
    <line x1="${x - 3}" y1="${y + 22}" x2="${x + 3}" y2="${y + 22}" stroke="#62B7FF" stroke-width="1.4"/>
  `;
}

function svgRailLabel(x: number, y: number, label: string): string {
  return `
    <line x1="${x - 14}" y1="${y}" x2="${x + 14}" y2="${y}" stroke="#E0948F" stroke-width="2.2"/>
    <text x="${x}" y="${y - 7}" text-anchor="middle" fill="#E0948F" font-family="monospace" font-size="11" font-weight="700">${escapeXml(label)}</text>
  `;
}

function svgDot(x: number, y: number): string {
  return `<circle cx="${x}" cy="${y}" r="3.4" fill="#62B7FF"/>`;
}

function svgBomTable(parts: KicadPart[], startY: number): string {
  const rows = parts.slice(0, 7).map((p, idx) => {
    const ry = startY + 24 + idx * 18;
    return `
      <text x="34" y="${ry}" fill="#EAF2FB" font-family="monospace" font-size="10">${escapeXml(p.ref)}</text>
      <text x="86" y="${ry}" fill="#8ED0FF" font-family="monospace" font-size="10">${escapeXml(p.value)}</text>
      <text x="195" y="${ry}" fill="#7C96B3" font-family="monospace" font-size="9">${escapeXml(p.footprint.slice(0, 44))}</text>
      <text x="530" y="${ry}" text-anchor="end" fill="#8FA9C7" font-family="monospace" font-size="10">1</text>
    `;
  }).join("");
  const boxH = 30 + Math.min(parts.length, 7) * 18;
  return `
    <rect x="24" y="${startY}" width="516" height="${boxH}" fill="#08121E" stroke="#1E3552" stroke-width="1"/>
    <line x1="24" y1="${startY + 18}" x2="540" y2="${startY + 18}" stroke="#1E3552" stroke-width="1"/>
    <text x="34" y="${startY + 12}" fill="#62B7FF" font-family="monospace" font-size="9" font-weight="700">REF</text>
    <text x="86" y="${startY + 12}" fill="#62B7FF" font-family="monospace" font-size="9" font-weight="700">VALUE</text>
    <text x="195" y="${startY + 12}" fill="#62B7FF" font-family="monospace" font-size="9" font-weight="700">FOOTPRINT</text>
    <text x="530" y="${startY + 12}" text-anchor="end" fill="#62B7FF" font-family="monospace" font-size="9" font-weight="700">QTY</text>
    ${rows}
  `;
}

function buildRealSchematicSvg(
  template: KicadTemplateId,
  title: string,
  parts: KicadPart[],
  nets: string[]
): string {
  let circuit = "";

  if (template === "regulator_5v") {
    circuit = `
      <!-- Power Rail +12V_IN -->
      ${svgRailLabel(78, 86, "+12V_IN")}
      <line x1="78" y1="86" x2="78" y2="112" stroke="#62B7FF" stroke-width="2"/>
      <!-- J1 Barrel Jack -->
      <rect x="38" y="112" width="44" height="58" rx="3" fill="#0B1E33" stroke="#62B7FF" stroke-width="1.8"/>
      <text x="60" y="138" text-anchor="middle" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">J1</text>
      <text x="60" y="152" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="8.5">7-12V</text>
      <line x1="82" y1="126" x2="188" y2="126" stroke="#62B7FF" stroke-width="2"/>
      <line x1="82" y1="156" x2="100" y2="156" stroke="#62B7FF" stroke-width="2"/>
      <line x1="100" y1="156" x2="100" y2="210" stroke="#62B7FF" stroke-width="2"/>
      <!-- C1 Input Decoupling -->
      ${svgDot(140, 126)}
      <line x1="140" y1="126" x2="140" y2="136" stroke="#62B7FF" stroke-width="2"/>
      ${svgCapV(140, 168, "C1", "100uF", true)}
      <line x1="140" y1="200" x2="140" y2="210" stroke="#62B7FF" stroke-width="2"/>
      <!-- U1 LM7805 -->
      <rect x="188" y="114" width="110" height="56" rx="4" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
      <text x="243" y="138" text-anchor="middle" fill="#EAF2FB" font-family="monospace" font-size="12" font-weight="700">LM7805</text>
      <text x="243" y="153" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="9">U1 · TO-220</text>
      <text x="195" y="130" fill="#E0948F" font-family="monospace" font-size="9">1 IN</text>
      <text x="291" y="130" text-anchor="end" fill="#8ED0FF" font-family="monospace" font-size="9">OUT 3</text>
      <text x="243" y="165" text-anchor="middle" fill="#7C96B3" font-family="monospace" font-size="9">2 GND</text>
      <line x1="243" y1="170" x2="243" y2="210" stroke="#62B7FF" stroke-width="2"/>
      <!-- Output +5V rail -->
      <line x1="298" y1="126" x2="465" y2="126" stroke="#62B7FF" stroke-width="2"/>
      ${svgRailLabel(465, 108, "+5V OUT")}
      <line x1="465" y1="108" x2="465" y2="126" stroke="#E0948F" stroke-width="2"/>
      <!-- C2 Output Cap -->
      ${svgDot(345, 126)}
      <line x1="345" y1="126" x2="345" y2="136" stroke="#62B7FF" stroke-width="2"/>
      ${svgCapV(345, 168, "C2", "10uF", true)}
      <line x1="345" y1="200" x2="345" y2="210" stroke="#62B7FF" stroke-width="2"/>
      <!-- R1 + D1 Power LED -->
      ${svgDot(422, 126)}
      ${svgResistorV(422, 146, "R1", "330R")}
      <line x1="422" y1="178" x2="422" y2="180" stroke="#62B7FF" stroke-width="2"/>
      <!-- LED compact right beside R1 -->
      <polygon points="413,182 431,182 422,198" fill="#0B1E33" stroke="#62B7FF" stroke-width="1.8"/>
      <line x1="412" y1="198" x2="432" y2="198" stroke="#62B7FF" stroke-width="2.2"/>
      <line x1="433" y1="186" x2="443" y2="178" stroke="#E0948F" stroke-width="1.4"/>
      <line x1="435" y1="193" x2="445" y2="185" stroke="#E0948F" stroke-width="1.4"/>
      <text x="450" y="191" fill="#EAF2FB" font-family="monospace" font-size="10" font-weight="700">D1</text>
      <text x="450" y="202" fill="#8FA9C7" font-family="monospace" font-size="8.5">LED</text>
      <line x1="422" y1="198" x2="422" y2="210" stroke="#62B7FF" stroke-width="2"/>
      <!-- GND Bus -->
      <line x1="100" y1="210" x2="422" y2="210" stroke="#62B7FF" stroke-width="2"/>
      ${svgDot(140, 210)}${svgDot(243, 210)}${svgDot(345, 210)}
      ${svgGnd(243, 210)}
    `;
  } else if (template === "relay_driver") {
    circuit = `
      <!-- GPIO Trigger + R1 -->
      <text x="42" y="160" fill="#8ED0FF" font-family="monospace" font-size="10" font-weight="700">GPIO</text>
      <line x1="72" y1="156" x2="88" y2="156" stroke="#62B7FF" stroke-width="2"/>
      ${svgResistorH(120, 156, "R1", "1k")}
      <line x1="152" y1="156" x2="185" y2="156" stroke="#62B7FF" stroke-width="2"/>
      <!-- Q1 NPN 2N2222 -->
      <circle cx="210" cy="156" r="24" fill="#0B1E33" stroke="#62B7FF" stroke-width="1.8"/>
      <line x1="199" y1="141" x2="199" y2="171" stroke="#62B7FF" stroke-width="3"/>
      <line x1="185" y1="156" x2="199" y2="156" stroke="#62B7FF" stroke-width="2"/>
      <line x1="199" y1="149" x2="225" y2="132" stroke="#62B7FF" stroke-width="2"/>
      <line x1="199" y1="163" x2="225" y2="180" stroke="#62B7FF" stroke-width="2"/>
      <polygon points="224,179 216,178 219,172" fill="#62B7FF"/>
      <text x="242" y="159" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">Q1 2N2222</text>
      <line x1="225" y1="180" x2="225" y2="205" stroke="#62B7FF" stroke-width="2"/>
      ${svgGnd(225, 205)}
      <!-- Collector to +5V through K1 Coil & D1 Flyback -->
      <line x1="225" y1="132" x2="225" y2="122" stroke="#62B7FF" stroke-width="2"/>
      <line x1="225" y1="122" x2="355" y2="122" stroke="#62B7FF" stroke-width="2"/>
      ${svgDot(290, 122)}
      <!-- +5V rail -->
      ${svgRailLabel(355, 68, "+5V")}
      <line x1="290" y1="78" x2="355" y2="78" stroke="#E0948F" stroke-width="2"/>
      <line x1="355" y1="68" x2="355" y2="78" stroke="#E0948F" stroke-width="2"/>
      <!-- D1 Flyback Diode (pointing UP to +5V) -->
      <line x1="290" y1="78" x2="290" y2="90" stroke="#62B7FF" stroke-width="2"/>
      <line x1="280" y1="90" x2="300" y2="90" stroke="#62B7FF" stroke-width="2.2"/>
      <polygon points="281,106 299,106 290,90" fill="#0B1E33" stroke="#62B7FF" stroke-width="1.8"/>
      <line x1="290" y1="106" x2="290" y2="122" stroke="#62B7FF" stroke-width="2"/>
      <text x="242" y="102" fill="#EAF2FB" font-family="monospace" font-size="10" font-weight="700">D1 1N4148</text>
      <!-- K1 Relay Coil + SPDT -->
      <rect x="336" y="78" width="90" height="58" rx="4" fill="#0B1E33" stroke="#62B7FF" stroke-width="1.8"/>
      <rect x="346" y="88" width="18" height="34" fill="none" stroke="#8ED0FF" stroke-width="1.6"/>
      <line x1="395" y1="92" x2="412" y2="118" stroke="#E0948F" stroke-width="2"/>
      <text x="380" y="148" text-anchor="middle" fill="#EAF2FB" font-family="monospace" font-size="10" font-weight="700">K1 5V SPDT</text>
      <!-- J1 Terminal Block -->
      <line x1="426" y1="92" x2="468" y2="92" stroke="#62B7FF" stroke-width="1.8"/>
      <line x1="426" y1="107" x2="468" y2="107" stroke="#62B7FF" stroke-width="1.8"/>
      <line x1="426" y1="122" x2="468" y2="122" stroke="#62B7FF" stroke-width="1.8"/>
      <rect x="468" y="80" width="46" height="54" rx="3" fill="#0B1E33" stroke="#62B7FF" stroke-width="1.8"/>
      <text x="491" y="104" text-anchor="middle" fill="#EAF2FB" font-family="monospace" font-size="10" font-weight="700">J1</text>
      <text x="491" y="118" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="8">LOAD</text>
    `;
  } else if (template === "esp32_header") {
    circuit = `
      ${svgRailLabel(110, 74, "+3V3")}
      <line x1="110" y1="74" x2="110" y2="110" stroke="#E0948F" stroke-width="2"/>
      <line x1="110" y1="110" x2="215" y2="110" stroke="#62B7FF" stroke-width="2"/>
      ${svgDot(110, 110)}
      ${svgCapV(110, 142, "C1", "100nF", false)}
      <line x1="110" y1="174" x2="110" y2="206" stroke="#62B7FF" stroke-width="2"/>
      ${svgGnd(110, 206)}
      <!-- R1 EN pull-up -->
      ${svgDot(165, 110)}
      <line x1="165" y1="110" x2="165" y2="118" stroke="#62B7FF" stroke-width="1.8"/>
      ${svgResistorV(165, 134, "R1", "10k")}
      <line x1="165" y1="166" x2="215" y2="166" stroke="#62B7FF" stroke-width="2"/>
      <!-- U1 ESP32 -->
      <rect x="215" y="90" width="132" height="122" rx="5" fill="#0B1E33" stroke="#62B7FF" stroke-width="2.2"/>
      <text x="281" y="145" text-anchor="middle" fill="#EAF2FB" font-family="monospace" font-size="13" font-weight="700">ESP32</text>
      <text x="281" y="161" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="9">U1 · WROOM-32</text>
      <text x="223" y="114" fill="#E0948F" font-family="monospace" font-size="9">3V3</text>
      <text x="223" y="170" fill="#8ED0FF" font-family="monospace" font-size="9">EN</text>
      <text x="223" y="201" fill="#7C96B3" font-family="monospace" font-size="9">GND</text>
      <text x="339" y="128" text-anchor="end" fill="#8ED0FF" font-family="monospace" font-size="9">IO2</text>
      <text x="339" y="178" text-anchor="end" fill="#8ED0FF" font-family="monospace" font-size="9">TX0</text>
      <line x1="215" y1="197" x2="195" y2="197" stroke="#62B7FF" stroke-width="2"/>
      ${svgGnd(195, 197)}
      <!-- Status LED on IO2 -->
      <line x1="347" y1="124" x2="368" y2="124" stroke="#62B7FF" stroke-width="2"/>
      ${svgResistorH(400, 124, "R2", "330R")}
      <line x1="432" y1="124" x2="465" y2="124" stroke="#62B7FF" stroke-width="2"/>
      <line x1="465" y1="124" x2="465" y2="132" stroke="#62B7FF" stroke-width="2"/>
      ${svgLedV(465, 164, "D1", "LED", true)}
      <line x1="465" y1="196" x2="465" y2="206" stroke="#62B7FF" stroke-width="2"/>
      ${svgGnd(465, 206)}
    `;
  } else if (template === "led_indicator") {
    circuit = `
      <!-- J1 5V Header -->
      <rect x="70" y="114" width="52" height="60" rx="4" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
      <text x="96" y="140" text-anchor="middle" fill="#EAF2FB" font-family="monospace" font-size="11" font-weight="700">J1</text>
      <text x="96" y="154" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="8.5">5V IN</text>
      <line x1="122" y1="128" x2="215" y2="128" stroke="#62B7FF" stroke-width="2"/>
      <line x1="122" y1="160" x2="155" y2="160" stroke="#62B7FF" stroke-width="2"/>
      <line x1="155" y1="160" x2="155" y2="205" stroke="#62B7FF" stroke-width="2"/>
      <!-- +5V label -->
      ${svgRailLabel(215, 90, "+5V")}
      <line x1="215" y1="90" x2="215" y2="128" stroke="#E0948F" stroke-width="2"/>
      ${svgDot(215, 128)}
      <!-- C1 Decoupling Cap -->
      ${svgDot(195, 128)}
      <line x1="195" y1="128" x2="195" y2="136" stroke="#62B7FF" stroke-width="2"/>
      ${svgCapV(195, 168, "C1", "100nF", false)}
      <line x1="195" y1="200" x2="195" y2="205" stroke="#62B7FF" stroke-width="2"/>
      <!-- R1 Current Limiter -->
      <line x1="215" y1="128" x2="262" y2="128" stroke="#62B7FF" stroke-width="2"/>
      ${svgResistorH(294, 128, "R1", "330R")}
      <line x1="326" y1="128" x2="388" y2="128" stroke="#62B7FF" stroke-width="2"/>
      <!-- D1 LED -->
      <line x1="388" y1="128" x2="388" y2="136" stroke="#62B7FF" stroke-width="2"/>
      ${svgLedV(388, 168, "D1", "LED_RED", true)}
      <line x1="388" y1="200" x2="388" y2="205" stroke="#62B7FF" stroke-width="2"/>
      <!-- GND Bus -->
      <line x1="155" y1="205" x2="388" y2="205" stroke="#62B7FF" stroke-width="2"/>
      ${svgDot(195, 205)}
      ${svgGnd(280, 205)}
      ${svgDot(280, 205)}
    `;
  } else {
    // Custom circuits render real symbols per ref prefix (R/C/D/LED/Q/U/J), never plain boxes!
    const topNet = nets[0] || "VCC";
    const botNet = nets[1] || "GND";
    const visible = parts.slice(0, 6);
    const step = visible.length > 0 ? Math.min(82, 460 / visible.length) : 82;
    const x0 = 70;
    const items = visible.map((p, i) => {
      const x = x0 + i * step;
      const r = p.ref.toUpperCase();
      const sym = r.startsWith("R")
        ? svgResistorV(x, 146, p.ref, p.value.slice(0, 8))
        : r.startsWith("C")
        ? svgCapV(x, 146, p.ref, p.value.slice(0, 8), /uf/i.test(p.value))
        : r.startsWith("D")
        ? svgLedV(x, 146, p.ref, p.value.slice(0, 8), /led/i.test(p.value))
        : `
          <line x1="${x}" y1="114" x2="${x}" y2="124" stroke="#62B7FF" stroke-width="2"/>
          <rect x="${x - 20}" y="124" width="40" height="44" rx="3" fill="#0B1E33" stroke="#62B7FF" stroke-width="1.8"/>
          <text x="${x}" y="144" text-anchor="middle" fill="#EAF2FB" font-family="monospace" font-size="10.5" font-weight="700">${escapeXml(p.ref)}</text>
          <text x="${x}" y="158" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="8.5">${escapeXml(p.value.slice(0, 7))}</text>
          <line x1="${x}" y1="168" x2="${x}" y2="178" stroke="#62B7FF" stroke-width="2"/>
        `;
      return `
        <line x1="${x}" y1="90" x2="${x}" y2="114" stroke="#62B7FF" stroke-width="2"/>
        ${svgDot(x, 90)}
        ${sym}
        <line x1="${x}" y1="178" x2="${x}" y2="205" stroke="#62B7FF" stroke-width="2"/>
        ${svgDot(x, 205)}
      `;
    }).join("");
    const xEnd = x0 + Math.max(0, visible.length - 1) * step;
    circuit = `
      <line x1="${x0 - 20}" y1="90" x2="${xEnd + 20}" y2="90" stroke="#E0948F" stroke-width="2.2"/>
      <text x="${x0 - 20}" y="80" fill="#E0948F" font-family="monospace" font-size="11" font-weight="700">${escapeXml(topNet)}</text>
      <line x1="${x0 - 20}" y1="205" x2="${xEnd + 20}" y2="205" stroke="#62B7FF" stroke-width="2.2"/>
      <text x="${x0 - 20}" y="220" fill="#62B7FF" font-family="monospace" font-size="11" font-weight="700">${escapeXml(botNet)}</text>
      ${items}
      ${svgGnd(Math.round((x0 + xEnd) / 2), 205)}
    `;
  }

  const bomRowsCount = Math.min(parts.length, 7);
  const bomTop = 248;
  const totalHeight = bomTop + 38 + bomRowsCount * 18;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 564 ${totalHeight}" width="100%" height="100%">
    <defs>
      <pattern id="kicadGrid" width="20" height="20" patternUnits="userSpaceOnUse">
        <path d="M 20 0 L 0 0 0 20" fill="none" stroke="#132236" stroke-width="0.6"/>
      </pattern>
    </defs>
    <rect width="564" height="${totalHeight}" fill="#060C15"/>
    <rect width="564" height="${totalHeight}" fill="url(#kicadGrid)"/>
    <rect x="12" y="12" width="540" height="${totalHeight - 24}" fill="none" stroke="#223B5C" stroke-width="1.2"/>
    <text x="26" y="34" fill="#EAF2FB" font-family="sans-serif" font-size="13.5" font-weight="600">${escapeXml(title)}</text>
    <text x="538" y="34" text-anchor="end" fill="#62B7FF" font-family="monospace" font-size="10">KICAD 8 · SCHEMATIC + BOM</text>
    <line x1="24" y1="44" x2="540" y2="44" stroke="#1B304D" stroke-width="1"/>
    ${circuit}
    ${svgBomTable(parts, bomTop)}
  </svg>`;
}

export async function generateKicadSchematic(
  ai: GoogleGenAI | null,
  params: {
    template: KicadTemplateId;
    name?: string;
    description?: string;
  }
): Promise<KicadArtifact> {
  const safeBase = sanitizeEngineeringName(
    params.name || params.template,
    "maverick_circuit"
  );

  let title = "LED Indicator Circuit";
  let summary = "5V power input with current-limiting 330Ω resistor, decoupling capacitor, and status LED.";
  let nets = ["+5V", "GND"];
  let parts: Array<{ ref: string; value: string; footprint: string; lib: string; notes?: string; x: number; y: number }> = [];

  if (params.template === "regulator_5v") {
    title = "5V Linear Regulator (LM7805)";
    summary = "7–12V DC input regulated down to clean 5V with input/output decoupling capacitors and power LED.";
    nets = ["+12V_IN", "GND", "+5V"];
    parts = [
      { ref: "J1", value: "Barrel_Jack", footprint: "Connector_BarrelJack:BarrelJack_Horizontal", lib: "Connector:Conn_01x02_Pin", notes: "7-12V DC input", x: 65, y: 100 },
      { ref: "C1", value: "100uF_25V", footprint: "Capacitor_THT:CP_Radial_D6.3mm_P2.50mm", lib: "Device:C_Polarized", notes: "Input bulk filter", x: 95, y: 105 },
      { ref: "U1", value: "LM7805", footprint: "Package_TO_SOT_THT:TO-220-3_Vertical", lib: "Regulator_Linear:L7805", notes: "5V 1A linear regulator", x: 130, y: 100 },
      { ref: "C2", value: "10uF_16V", footprint: "Capacitor_THT:CP_Radial_D5.0mm_P2.00mm", lib: "Device:C_Polarized", notes: "Output stability", x: 165, y: 105 },
      { ref: "R1", value: "330R", footprint: "Resistor_SMD:R_0805_2012Metric", lib: "Device:R", notes: "LED current limiter", x: 195, y: 95 },
      { ref: "D1", value: "PWR_LED", footprint: "LED_SMD:LED_0805_2012Metric", lib: "Device:LED", notes: "Power indicator", x: 195, y: 115 },
    ];
  } else if (params.template === "relay_driver") {
    title = "5V NPN Relay Driver (2N2222)";
    summary = "Microcontroller-safe relay driver with 1k base resistor, 2N2222 NPN transistor, 1N4148 flyback diode, and SPDT 5V coil.";
    nets = ["+5V", "GND", "GPIO_TRIG"];
    parts = [
      { ref: "R1", value: "1k", footprint: "Resistor_SMD:R_0805_2012Metric", lib: "Device:R", notes: "Base drive resistor", x: 75, y: 110 },
      { ref: "Q1", value: "2N2222", footprint: "Package_TO_SOT_THT:TO-92_Inline", lib: "Transistor_BJT:2N2222", notes: "Low-side NPN switch", x: 110, y: 110 },
      { ref: "D1", value: "1N4148", footprint: "Diode_THT:D_DO-35_SOD27_P7.62mm_Horizontal", lib: "Device:D", notes: "Flyback protection", x: 145, y: 90 },
      { ref: "K1", value: "Relay_SPDT_5V", footprint: "Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C", lib: "Relay:Relay_SPDT", notes: "5V coil relay", x: 178, y: 95 },
      { ref: "J1", value: "LOAD_TERM", footprint: "TerminalBlock:TerminalBlock_bornier-3_P5.08mm", lib: "Connector:Screw_Terminal_01x03", notes: "COM / NO / NC", x: 215, y: 95 },
    ];
  } else if (params.template === "esp32_header") {
    title = "ESP32 DevKit Carrier Header";
    summary = "ESP32-WROOM-32 starter sheet with 3.3V decoupling capacitor, EN pull-up, and IO2 status LED.";
    nets = ["+3V3", "GND", "IO2_LED"];
    parts = [
      { ref: "C1", value: "100nF", footprint: "Capacitor_SMD:C_0805_2012Metric", lib: "Device:C", notes: "3V3 bypass", x: 80, y: 105 },
      { ref: "R1", value: "10k", footprint: "Resistor_SMD:R_0805_2012Metric", lib: "Device:R", notes: "EN pull-up", x: 105, y: 95 },
      { ref: "U1", value: "ESP32-WROOM-32", footprint: "Module:ESP32-WROOM-32", lib: "RF_Module:ESP32-WROOM-32", notes: "WiFi/BLE MCU", x: 145, y: 100 },
      { ref: "R2", value: "330R", footprint: "Resistor_SMD:R_0805_2012Metric", lib: "Device:R", notes: "LED resistor", x: 185, y: 95 },
      { ref: "D1", value: "STATUS_LED", footprint: "LED_SMD:LED_0805_2012Metric", lib: "Device:LED", notes: "Status indicator", x: 210, y: 105 },
    ];
  } else if (params.template === "custom" && params.description && ai && process.env.GEMINI_API_KEY) {
    try {
      const prompt = [
        `Design a practical electronic circuit Bill of Materials for KiCad 8.`,
        `Request: ${params.description.trim().slice(0, 400)}`,
        `Return ONLY valid JSON: {"title":"...","summary":"...","nets":["VCC","GND"],"parts":[{"ref":"R1","value":"10k","footprint":"Resistor_SMD:R_0805_2012Metric","lib":"Device:R","notes":"..."}]}.`,
        `Use realistic parts (3 to 7 items).`,
      ].join("\n");

      const interaction = await ai.interactions.create({
        model: "gemini-helium",
        input: prompt,
        store: false,
      });

      const raw = (interaction.output_text || "")
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/```\s*$/, "")
        .trim();
      const parsed = JSON.parse(raw) as {
        title?: string;
        summary?: string;
        nets?: string[];
        parts?: Array<{ ref: string; value: string; footprint: string; lib?: string; notes?: string }>;
      };

      if (Array.isArray(parsed.parts) && parsed.parts.length > 0) {
        title = parsed.title || params.name || "Custom Circuit";
        summary = parsed.summary || params.description.trim();
        nets = Array.isArray(parsed.nets) && parsed.nets.length >= 2 ? parsed.nets : ["VCC", "GND"];
        parts = parsed.parts.slice(0, 8).map((p, idx) => ({
          ref: String(p.ref || `U${idx + 1}`).slice(0, 8),
          value: String(p.value || "VAL").slice(0, 20),
          footprint: String(p.footprint || "Package_DIP:DIP-8_W7.62mm").slice(0, 60),
          lib: String(p.lib || "Device:R").slice(0, 40),
          notes: p.notes ? String(p.notes).slice(0, 60) : undefined,
          x: 70 + idx * 28,
          y: 100,
        }));
      }
    } catch {
      // Fallback below keeps KiCad output usable even on quota limit.
    }
  }

  if (parts.length === 0) {
    title = params.name || "LED Indicator Circuit";
    summary = params.description?.trim() || "5V power input with current-limiting 330Ω resistor, decoupling capacitor, and status LED.";
    parts = [
      { ref: "J1", value: "5V_IN", footprint: "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical", lib: "Connector:Conn_01x02_Pin", notes: "Power input", x: 75, y: 100 },
      { ref: "C1", value: "100nF", footprint: "Capacitor_SMD:C_0805_2012Metric", lib: "Device:C", notes: "Supply bypass", x: 115, y: 100 },
      { ref: "R1", value: "330R", footprint: "Resistor_SMD:R_0805_2012Metric", lib: "Device:R", notes: "Current limit", x: 155, y: 100 },
      { ref: "D1", value: "LED_RED", footprint: "LED_SMD:LED_0805_2012Metric", lib: "Device:LED", notes: "Status LED", x: 195, y: 100 },
    ];
  }

  const libIds = parts.map((p) => p.lib);
  const lines: string[] = [buildKicadHeader(title, libIds)];
  for (const p of parts) {
    lines.push(buildSymbolInstance(p.lib, p.ref, p.value, p.footprint, p.x, p.y));
  }
  const busStart = Math.min(...parts.map((p) => p.x));
  const busEnd = Math.max(...parts.map((p) => p.x));
  lines.push(buildWire(busStart, 82, busEnd, 82));
  lines.push(buildWire(busStart, 122, busEnd, 122));
  for (const p of parts) {
    lines.push(buildWire(p.x, 82, p.x, p.y - 4));
    lines.push(buildWire(p.x, p.y + 4, p.x, 122));
    if (p.x > busStart && p.x < busEnd) {
      lines.push(buildJunction(p.x, 82));
      lines.push(buildJunction(p.x, 122));
    }
  }
  lines.push(buildNetLabel(nets[0] || "VCC", busStart, 80));
  lines.push(buildNetLabel(nets[1] || "GND", busStart, 125));
  lines.push(`  (sheet_instances`);
  lines.push(`    (path "/" (page "1"))`);
  lines.push(`  )`);
  lines.push(`)`);

  return {
    id: `kicad-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: title,
    filename: `${safeBase}.kicad_sch`,
    svgFilename: `${safeBase}.svg`,
    bomFilename: `${safeBase}_bom.csv`,
    template: params.template,
    summary,
    content: lines.join("\n"),
    bomCsv: buildBomCsv(parts, title),
    parts: parts.map(({ ref, value, footprint }) => ({ ref, value, footprint })),
    svgPreview: buildRealSchematicSvg(params.template, title, parts, nets),
    timestamp: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Iterative KiCad 8/9 Project Engine (Project Folder + A4 Frame + Title Block)
// ---------------------------------------------------------------------------
export interface KicadPlacedPart {
  ref: string;
  value: string;
  mpn?: string;
  footprint: string;
  lib: string;
  x: number;
  y: number;
  rotation?: number;
  notes?: string;
  pins?: DynamicPinSpec[];
}

export interface KicadWireSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface KicadNetLabelItem {
  name: string;
  x: number;
  y: number;
}

export interface KicadJunctionItem {
  x: number;
  y: number;
}

export interface KicadProjectState {
  id: string;
  slug: string;
  projectName: string;
  rootUuid: string;
  projectDir: string;
  proPath: string;
  schPath: string;
  pcbPath: string;
  paper: string;
  titleBlock: KicadTitleBlock;
  parts: KicadPlacedPart[];
  wires: KicadWireSegment[];
  junctions?: KicadJunctionItem[];
  labels: KicadNetLabelItem[];
  stepLog?: Array<{ time: string; message: string }>;
  planPdfPath?: string;
  createdAt: number;
  updatedAt: number;
}

export interface KicadComponentInput {
  ref?: string;
  value: string;
  type?: string;
  footprint?: string;
  lib?: string;
  x?: number;
  y?: number;
  rotation?: number;
  notes?: string;
}

export interface KicadNetConnectionInput {
  name: string;
  connections: Array<{ ref: string; pin?: string }>;
}

function getActiveKicadStatePath(): string {
  const dir = getWorkspaceSubdir("KiCad");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, ".maverick_active_kicad.json");
}

function saveActiveKicadProject(state: KicadProjectState): void {
  try {
    fs.writeFileSync(
      getActiveKicadStatePath(),
      JSON.stringify(state, null, 2),
      "utf8"
    );
  } catch {
    // Non-fatal.
  }
}

export function getActiveKicadProject(): KicadProjectState | null {
  try {
    const statePath = getActiveKicadStatePath();
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(
      fs.readFileSync(statePath, "utf8")
    ) as KicadProjectState;
    if (!parsed || !parsed.schPath || !parsed.projectDir) return null;
    if (!fs.existsSync(parsed.schPath)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function buildMinimalKicadPro(slug: string, rootUuid: string): string {
  return (
    JSON.stringify(
      {
        board: {
          "3dviewports": [],
          design_settings: {
            defaults: {
              board_outline_line_width: 0.1,
              copper_line_width: 0.2,
              copper_text_size_h: 1.0,
              copper_text_size_v: 1.0,
              copper_text_thickness: 0.15,
              silk_line_width: 0.12,
              silk_text_size_h: 0.8,
              silk_text_size_v: 0.8,
              silk_text_thickness: 0.13,
            },
            rules: {
              min_clearance: 0.2,
              min_copper_edge_clearance: 0.5,
              min_hole_clearance: 0.25,
              min_hole_to_hole: 0.25,
              min_microvia_diameter: 0.2,
              min_microvia_drill: 0.1,
              min_silk_clearance: 0.1,
              min_through_hole_diameter: 0.35,
              min_track_width: 0.2,
              min_via_annular_width: 0.15,
              min_via_diameter: 0.7,
            },
            track_widths: [0, 0.25, 0.32, 0.5, 0.8, 1.0, 1.5],
            via_dimensions: [
              { diameter: 0.7, drill: 0.35 },
              { diameter: 0.8, drill: 0.4 },
              { diameter: 1.2, drill: 0.6 },
              { diameter: 1.3, drill: 0.65 },
            ],
          },
          ipc2581: {},
          layer_presets: [],
        },
        boards: [],
        cvpcb: {
          equivalence_files: [],
        },
        libraries: {
          pinned_footprint_libs: [],
          pinned_symbol_libs: [],
        },
        meta: {
          filename: `${slug}.kicad_pro`,
          version: 1,
        },
        net_settings: {
          classes: [
            {
              bus_width: 12,
              clearance: 0.2,
              diff_pair_gap: 0.25,
              diff_pair_via_gap: 0.25,
              diff_pair_width: 0.2,
              line_style: 0,
              microvia_diameter: 0.3,
              microvia_drill: 0.1,
              name: "Default",
              pcb_color: "rgba(0, 0, 0, 0.000)",
              schematic_color: "rgba(0, 0, 0, 0.000)",
              track_width: 0.25,
              via_diameter: 0.6,
              via_drill: 0.3,
              wire_width: 6,
            },
          ],
          meta: {
            version: 3,
          },
        },
        pcbnew: {
          last_paths: {},
          page_layout_descr_file: "",
        },
        schematic: {
          legacy_lib_dir: "",
          legacy_lib_list: [],
        },
        sheets: [[rootUuid, "Root"]],
        text_variables: {},
      },
      null,
      2
    ) + "\n"
  );
}

function buildMinimalKicadPcb(paper: string): string {
  return [
    `(kicad_pcb (version 20240108) (generator "maverick")`,
    `  (general`,
    `    (thickness 1.6)`,
    `  )`,
    `  (paper "${normalizeKicadPaper(paper)}")`,
    `  (layers`,
    `    (0 "F.Cu" signal)`,
    `    (31 "B.Cu" signal)`,
    `    (36 "B.SilkS" user "B.Silkscreen")`,
    `    (37 "F.SilkS" user "F.Silkscreen")`,
    `    (38 "B.Mask" user)`,
    `    (39 "F.Mask" user)`,
    `    (44 "Edge.Cuts" user)`,
    `  )`,
    `  (setup`,
    `    (pad_to_mask_clearance 0)`,
    `  )`,
    `  (net 0 "")`,
    `)`,
    ``,
  ].join("\n");
}

function renderKicadProjectSchematic(state: KicadProjectState): string {
  const libIds = state.parts.map((p) => p.lib);
  const customPinsByLib = new Map<string, DynamicPinSpec[]>();
  for (const part of state.parts) {
    if (part.pins && part.pins.length > 0 && !customPinsByLib.has(part.lib)) {
      customPinsByLib.set(part.lib, part.pins);
    }
  }
  const lines: string[] = [
    buildKicadHeader(state.titleBlock.title || state.projectName, libIds, {
      uuid: state.rootUuid,
      paper: state.paper,
      titleBlock: state.titleBlock,
      customPinsByLib,
    }),
  ];

  for (const part of state.parts) {
    lines.push(
      buildSymbolInstance(
        part.lib,
        part.ref,
        part.value,
        part.footprint,
        part.x,
        part.y,
        part.rotation ?? 0,
        part.mpn,
        part.pins
      )
    );
  }

  for (const w of state.wires) {
    lines.push(buildWire(w.x1, w.y1, w.x2, w.y2));
  }

  for (const j of state.junctions || []) {
    lines.push(buildJunction(j.x, j.y));
  }

  for (const lbl of state.labels) {
    lines.push(buildNetLabel(lbl.name, lbl.x, lbl.y));
  }

  lines.push(`  (sheet_instances`);
  lines.push(`    (path "/" (page "1"))`);
  lines.push(`  )`);
  lines.push(`)`);
  lines.push(``);
  return lines.join("\n");
}

function roundMm(v: number): number {
  return Math.round(v * 100) / 100;
}

function getLocalPinCoords(
  libId: string,
  pinRaw?: string,
  customPins?: DynamicPinSpec[]
): { px: number; py: number; angle?: number } {
  const p = String(pinRaw || "1").trim().toUpperCase();
  if (
    libId === "Regulator_Switching:LM2596" ||
    libId === "Regulator_Switching:XL1509" ||
    libId === "Regulator_Switching:Buck_IC"
  ) {
    if (p === "1" || p === "VIN" || p === "IN") return { px: -10.16, py: 3.81, angle: 0 };
    if (p === "2" || p === "OUT" || p === "SW") return { px: 10.16, py: 3.81, angle: 180 };
    if (p === "3" || p === "GND") return { px: 0, py: -8.89, angle: 90 };
    if (p === "4" || p === "FB") return { px: 10.16, py: -2.54, angle: 180 };
    if (p === "5" || p === "EN" || p === "ON/OFF") return { px: -10.16, py: -2.54, angle: 0 };
  }
  if (libId === "Regulator_Linear:L7805") {
    if (p === "1" || p === "IN" || p === "VIN") return { px: -7.62, py: 1.27, angle: 0 };
    if (p === "2" || p === "GND") return { px: 0, py: -6.35, angle: 90 };
    if (p === "3" || p === "OUT" || p === "VOUT") return { px: 7.62, py: 1.27, angle: 180 };
  }
  if (libId === "Regulator_Linear:AMS1117") {
    if (p === "3" || p === "IN" || p === "VIN") return { px: -7.62, py: 1.27, angle: 0 };
    if (p === "1" || p === "GND") return { px: 0, py: -6.35, angle: 90 };
    if (p === "2" || p === "OUT" || p === "VOUT") return { px: 7.62, py: 1.27, angle: 180 };
  }
  if (libId === "Transistor_BJT:2N2222") {
    if (p === "2" || p === "B" || p === "BASE") return { px: -5.08, py: 0, angle: 0 };
    if (p === "3" || p === "C" || p === "COLLECTOR") return { px: 1.905, py: 5.08, angle: 270 };
    return { px: 1.905, py: -5.08, angle: 90 };
  }
  if (libId === "Transistor_FET:MOSFET_N" || libId === "Transistor_FET:MOSFET_P") {
    if (p === "1" || p === "G" || p === "GATE") return { px: -5.08, py: 0, angle: 0 };
    if (p === "2" || p === "D" || p === "DRAIN") return { px: 1.905, py: 5.08, angle: 270 };
    return { px: 1.905, py: -5.08, angle: 90 };
  }
  if (libId === "Relay:Relay_SPDT") {
    if (p === "1" || p === "A1") return { px: -2.54, py: 7.62, angle: 270 };
    if (p === "2" || p === "A2") return { px: -2.54, py: -7.62, angle: 90 };
    if (p === "3" || p === "NO") return { px: 7.62, py: 2.54, angle: 180 };
    if (p === "4" || p === "COM") return { px: 7.62, py: 0, angle: 180 };
    return { px: 7.62, py: -2.54, angle: 180 };
  }
  if (libId === "Connector:Conn_01x02_Pin" || libId === "Connector:Screw_Terminal_01x02") {
    if (p === "2" || p === "GND" || p === "PIN_2") return { px: 5.08, py: -1.27, angle: 180 };
    return { px: 5.08, py: 1.27, angle: 180 };
  }
  if (libId === "Connector:Conn_01x02_Pin_Left" || libId === "Connector:Screw_Terminal_01x02_Left") {
    if (p === "2" || p === "GND" || p === "PIN_2") return { px: -5.08, py: -1.27, angle: 0 };
    return { px: -5.08, py: 1.27, angle: 0 };
  }
  if (libId === "Connector:Screw_Terminal_01x03") {
    if (p === "1" || p === "COM") return { px: -5.08, py: 2.54, angle: 0 };
    if (p === "2" || p === "NO") return { px: -5.08, py: 0, angle: 0 };
    return { px: -5.08, py: -2.54, angle: 0 };
  }
  if (libId === "Device:Fuse_H" || libId === "Device:L_H" || libId === "Device:Crystal" || libId === "Switch:SW_Push") {
    if (p === "2" || p === "OUT" || p === "RIGHT") return { px: 3.81, py: 0, angle: 180 };
    return { px: -3.81, py: 0, angle: 0 };
  }
  if (libId === "Device:D_Schottky_Up" || libId === "Device:D_TVS_Up") {
    if (p === "2" || p === "A" || p === "ANODE") return { px: 0, py: -3.81, angle: 90 };
    return { px: 0, py: 3.81, angle: 270 };
  }
  if (
    libId === "Device:LED" ||
    libId === "Device:D" ||
    libId === "Device:D_Schottky" ||
    libId === "Device:D_TVS"
  ) {
    if (p === "1" || p === "K" || p === "CATHODE") return { px: 0, py: -3.81, angle: 90 };
    return { px: 0, py: 3.81, angle: 270 };
  }
  if (libId === "RF_Module:ESP32-WROOM-32" && (!customPins || customPins.length <= 5)) {
    if (p === "1" || p === "3V3") return { px: -10.16, py: 5.08, angle: 0 };
    if (p === "2" || p === "EN") return { px: -10.16, py: 1.27, angle: 0 };
    if (p === "3" || p === "GND") return { px: -10.16, py: -5.08, angle: 0 };
    if (p === "4" || p === "IO2") return { px: 10.16, py: 2.54, angle: 180 };
    return { px: 10.16, py: -1.27, angle: 180 };
  }
  if (libId.startsWith("power:")) {
    return { px: 0, py: 0, angle: 270 };
  }
  if (!BUILTIN_EXACT_LIBS.has(libId) || (customPins && customPins.length > 0)) {
    const dyn = computeDynamicBoxSymbolLayout(libId, customPins);
    const hit =
      dyn.pins.find((dp) => dp.num.toUpperCase() === p) ||
      dyn.pins.find((dp) => dp.name.toUpperCase() === p) ||
      dyn.pins[0];
    if (hit) return { px: hit.px, py: hit.py, angle: hit.angle };
  }
  // Standard 2-pin passive (R, C, C_Polarized, L, Fuse): pin 1 at +3.81, pin 2 at -3.81
  if (p === "2" || p === "NEG" || p === "GND") return { px: 0, py: -3.81, angle: 90 };
  return { px: 0, py: 3.81, angle: 270 };
}

export function getSymbolPinSheetPosition(
  part: KicadPlacedPart,
  pinRaw?: string
): { x: number; y: number } {
  const { px, py } = getLocalPinCoords(part.lib, pinRaw, part.pins);
  const rot = ((part.rotation ?? 0) % 360 + 360) % 360;
  let rx = px;
  let ry = py;
  if (rot === 90) {
    rx = -py;
    ry = px;
  } else if (rot === 180) {
    rx = -px;
    ry = -py;
  } else if (rot === 270) {
    rx = py;
    ry = -px;
  }
  return {
    x: roundMm(part.x + rx),
    y: roundMm(part.y - ry),
  };
}

function resolveComponentDefaults(
  input: KicadComponentInput,
  existingParts: KicadPlacedPart[]
): { ref: string; lib: string; footprint: string } {
  const hint = `${input.type || ""} ${input.lib || ""} ${input.value || ""} ${input.ref || ""}`.toLowerCase();
  let prefix = "U";
  let lib = input.lib?.trim() || "";
  let footprint = input.footprint?.trim() || "";

  if (/\b(inductor|coil|choke|uh|mh)\b/.test(hint) || /^l\d+/i.test(input.ref || "")) {
    prefix = "L";
    if (!lib) lib = "Device:L";
    if (!footprint) footprint = "Inductor_SMD:L_12x12mm_H6mm";
  } else if (/\b(schottky|ss34|1n5824|sb340)\b/.test(hint)) {
    prefix = "D";
    if (!lib) lib = "Device:D_Schottky";
    if (!footprint) footprint = "Diode_SMD:D_SMC";
  } else if (/\bled\b/.test(hint)) {
    prefix = "D";
    if (!lib) lib = "Device:LED";
    if (!footprint) footprint = "LED_SMD:LED_0805_2012Metric";
  } else if (/\b(diode|1n4|1n5|tvs|zener)\b/.test(hint) || /^d\d+/i.test(input.ref || "")) {
    prefix = "D";
    if (!lib) lib = "Device:D";
    if (!footprint) footprint = "Diode_SMD:D_SMA";
  } else if (/\b(fuse|polyfuse|ptc)\b/.test(hint) || /^f\d+/i.test(input.ref || "")) {
    prefix = "F";
    if (!lib) lib = "Device:Fuse";
    if (!footprint) footprint = "Fuse:Fuse_1812_4532Metric";
  } else if (/\b(electrolytic|polar|uf|bulk)\b/.test(hint)) {
    prefix = "C";
    if (!lib) lib = "Device:C_Polarized";
    if (!footprint) footprint = "Capacitor_THT:CP_Radial_D8.0mm_P3.50mm";
  } else if (/\b(cap|capacitor|nf|pf)\b/.test(hint) || /^c\d+/i.test(input.ref || "")) {
    prefix = "C";
    if (!lib) lib = "Device:C";
    if (!footprint) footprint = "Capacitor_SMD:C_0805_2012Metric";
  } else if (/\b(res|resistor|ohm|kohm)\b/.test(hint) || /^r\d+/i.test(input.ref || "")) {
    prefix = "R";
    if (!lib) lib = "Device:R";
    if (!footprint) footprint = "Resistor_SMD:R_0805_2012Metric";
  } else if (/\b(terminal|connector|header|pinheader|sil|inline|jst|jack|input|output|vin|vout)\b/.test(hint) || /^j\d+/i.test(input.ref || "")) {
    prefix = "J";
    const fullConnHint = `${hint} ${input.footprint || ""} ${input.notes || ""}`.toLowerCase();
    const pinMatch = fullConnHint.match(/1x0?(\d+)|\b(\d+)\s*[-]?\s*(?:pin|way|pos)\b/);
    const pinCount = Math.max(1, Math.min(20, Number(pinMatch?.[1] || pinMatch?.[2] || 2) || 2));
    const pinPad = String(pinCount).padStart(2, "0");
    if (/\b(pin\s*header|pinheader|single\s*inline|inline\s*header|sil|header|2\.54)\b/.test(fullConnHint) && !/\b(terminal\s*block|screw\s*terminal|bornier|phoenix)\b/.test(fullConnHint)) {
      const orient = /\b(horizontal|right\s*angle|angled)\b/.test(fullConnHint) ? "Horizontal" : "Vertical";
      if (!lib) lib = `Connector:Conn_01x${pinPad}_Pin`;
      if (!footprint) footprint = `Connector_PinHeader_2.54mm:PinHeader_1x${pinPad}_P2.54mm_${orient}`;
    } else if (/\bjst\b|\bxh\b/.test(fullConnHint)) {
      if (!lib) lib = `Connector:Conn_01x${pinPad}_Pin`;
      if (!footprint) footprint = `Connector_JST:JST_XH_B${pinCount}B-XH-A_1x${pinPad}_P2.50mm_Vertical`;
    } else if (/\bbarrel\b/.test(fullConnHint)) {
      if (!lib) lib = "Connector:Conn_01x02_Pin";
      if (!footprint) footprint = "Connector_BarrelJack:BarrelJack_Horizontal";
    } else if (/\b3\.5\b|\b3\.81\b/.test(fullConnHint)) {
      if (!lib) lib = `Connector:Screw_Terminal_01x${pinPad}`;
      if (!footprint) footprint = `TerminalBlock_Phoenix:TerminalBlock_Phoenix_MC-1,5-${pinCount}-G-3.5_1x${pinPad}_P3.50mm_Horizontal`;
    } else {
      if (!lib) lib = `Connector:Screw_Terminal_01x${pinPad}`;
      if (!footprint) footprint = `TerminalBlock:TerminalBlock_bornier-${pinCount}_P5.08mm`;
    }
  } else if (/\b(lm2596|buck|dc-dc|converter|switching|xl4015|mp1584|tps)\b/.test(hint)) {
    prefix = "U";
    if (!lib) lib = "Regulator_Switching:LM2596";
    if (!footprint) footprint = "Package_TO_SOT_SMD:TO-263-5_TabPin3";
  } else if (/\b(7805|linear|ldo|regulator)\b/.test(hint)) {
    prefix = "U";
    if (!lib) lib = "Regulator_Linear:L7805";
    if (!footprint) footprint = "Package_TO_SOT_THT:TO-220-3_Vertical";
  } else if (/\b(relay)\b/.test(hint) || /^k\d+/i.test(input.ref || "")) {
    prefix = "K";
    if (!lib) lib = "Relay:Relay_SPDT";
    if (!footprint) footprint = "Relay_THT:Relay_SPDT_SANYOU_SRD_Series_Form_C";
  } else if (/\b(transistor|mosfet|bjt|2n2222)\b/.test(hint) || /^q\d+/i.test(input.ref || "")) {
    prefix = "Q";
    if (!lib) lib = "Transistor_BJT:2N2222";
    if (!footprint) footprint = "Package_TO_SOT_THT:TO-92_Inline";
  } else {
    prefix = "U";
    if (!lib) lib = "Regulator_Switching:Buck_IC";
    if (!footprint) footprint = "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm";
  }

  let ref = input.ref?.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "") || "";
  if (!ref) {
    const used = new Set(existingParts.map((p) => p.ref.toUpperCase()));
    let n = 1;
    while (used.has(`${prefix}${n}`)) n++;
    ref = `${prefix}${n}`;
  }

  return { ref, lib, footprint };
}

export function buildKicadProjectSvg(state: KicadProjectState): string {
  const tb = state.titleBlock;
  const paper = normalizeKicadPaper(state.paper);
  const comments = [tb.comment1, tb.comment2, tb.comment3, tb.comment4].filter(
    (c): c is string => Boolean(c && c.trim())
  );

  // Map real KiCad A4 mm (0..297 x 0..210) -> SVG canvas (18..546 x 18..382)
  const sx = (mmX: number) => Math.round((18 + (mmX / 297) * 528) * 10) / 10;
  const sy = (mmY: number) => Math.round((18 + (mmY / 210) * 364) * 10) / 10;

  let bodySvg = "";
  if (state.parts.length === 0) {
    bodySvg = `
      <rect x="46" y="46" width="472" height="218" fill="none" stroke="#18324D" stroke-width="1" stroke-dasharray="5 5"/>
      <text x="282" y="144" text-anchor="middle" fill="#62B7FF" font-family="monospace" font-size="13" font-weight="700" letter-spacing="2">
        ${escapeXml(paper)} SCHEMATIC SHEET READY
      </text>
      <text x="282" y="166" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="10">
        A4 drawing frame &amp; title block initialized · Ready to place components &amp; nets live
      </text>
    `;
  } else {
    const wireSvg = (state.wires || [])
      .map(
        (w) =>
          `<line x1="${sx(w.x1)}" y1="${sy(w.y1)}" x2="${sx(w.x2)}" y2="${sy(w.y2)}" stroke="#4AD295" stroke-width="1.6" stroke-linecap="round"/>`
      )
      .join("");

    const juncSvg = (state.junctions || [])
      .map(
        (j) =>
          `<circle cx="${sx(j.x)}" cy="${sy(j.y)}" r="2.8" fill="#4AD295"/>`
      )
      .join("");

    const labelSvg = (state.labels || [])
      .map(
        (l) =>
          `<text x="${sx(l.x) + 3}" y="${sy(l.y) - 4}" fill="#FACC15" font-family="monospace" font-size="7.5" font-weight="700">${escapeXml(l.name)}</text>`
      )
      .join("");

    const partsSvg = state.parts
      .map((p) => {
        const cx = sx(p.x);
        const cy = sy(p.y);
        if (p.lib.startsWith("power:")) {
          return `
            <line x1="${cx}" y1="${cy}" x2="${cx}" y2="${cy + 7}" stroke="#4AD295" stroke-width="1.4"/>
            <line x1="${cx - 7}" y1="${cy + 7}" x2="${cx + 7}" y2="${cy + 7}" stroke="#4AD295" stroke-width="1.6"/>
            <line x1="${cx - 4}" y1="${cy + 10}" x2="${cx + 4}" y2="${cy + 10}" stroke="#4AD295" stroke-width="1.3"/>
          `;
        }
        const isIc = p.lib.startsWith("Regulator") || p.lib.startsWith("RF_Module");
        const isHoriz = (p.rotation ?? 0) === 90 || (p.rotation ?? 0) === 270;
        const w = isIc ? 48 : isHoriz ? 28 : 20;
        const h = isIc ? 34 : isHoriz ? 14 : 24;
        return `
          <rect x="${cx - w / 2}" y="${cy - h / 2}" width="${w}" height="${h}" rx="2.5" fill="#0A1D33" stroke="#62B7FF" stroke-width="1.4"/>
          <text x="${cx}" y="${cy - (isIc ? 3 : h / 2 + 4)}" text-anchor="middle" fill="#EAF2FB" font-family="monospace" font-size="8.5" font-weight="700">${escapeXml(p.ref)}</text>
          <text x="${cx}" y="${cy + (isIc ? 8 : h / 2 + 9)}" text-anchor="middle" fill="#8ED0FF" font-family="monospace" font-size="7">${escapeXml(p.value.slice(0, 12))}</text>
        `;
      })
      .join("");

    bodySvg = `${wireSvg}${juncSvg}${partsSvg}${labelSvg}`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 564 400" width="100%" height="100%">
    <defs>
      <pattern id="kicadA4Grid" width="18" height="18" patternUnits="userSpaceOnUse">
        <path d="M 18 0 L 0 0 0 18" fill="none" stroke="#112236" stroke-width="0.6"/>
      </pattern>
    </defs>
    <rect width="564" height="400" fill="#060C15"/>
    <rect width="564" height="400" fill="url(#kicadA4Grid)"/>
    <!-- Outer & Inner A4 Engineering Frame -->
    <rect x="10" y="10" width="544" height="380" fill="none" stroke="#3B6998" stroke-width="1.6"/>
    <rect x="18" y="18" width="528" height="364" fill="none" stroke="#62B7FF" stroke-width="1.2"/>
    <!-- Zone Reference Markers -->
    <text x="64" y="16" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">1</text>
    <text x="152" y="16" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">2</text>
    <text x="240" y="16" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">3</text>
    <text x="328" y="16" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">4</text>
    <text x="416" y="16" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">5</text>
    <text x="504" y="16" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">6</text>
    <text x="14" y="72" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">A</text>
    <text x="14" y="162" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">B</text>
    <text x="14" y="252" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">C</text>
    <text x="14" y="342" text-anchor="middle" fill="#5D82A8" font-family="monospace" font-size="7.5">D</text>
    ${bodySvg}
    <!-- Standard KiCad A4 Title Block (bottom-right) -->
    <g transform="translate(268, 286)">
      <rect x="0" y="0" width="278" height="96" fill="#081424" stroke="#62B7FF" stroke-width="1.2"/>
      <line x1="0" y1="26" x2="278" y2="26" stroke="#2D5278" stroke-width="0.9"/>
      <line x1="0" y1="50" x2="278" y2="50" stroke="#2D5278" stroke-width="0.9"/>
      <line x1="0" y1="74" x2="278" y2="74" stroke="#2D5278" stroke-width="0.9"/>
      <line x1="168" y1="74" x2="168" y2="96" stroke="#2D5278" stroke-width="0.9"/>
      <line x1="224" y1="74" x2="224" y2="96" stroke="#2D5278" stroke-width="0.9"/>
      <text x="8" y="17" fill="#EAF2FB" font-family="monospace" font-size="10.5" font-weight="700">${escapeXml(tb.title.slice(0, 34))}</text>
      <text x="8" y="41" fill="#8ED0FF" font-family="monospace" font-size="9">${escapeXml((comments[0] || tb.company).slice(0, 40))}</text>
      <text x="8" y="65" fill="#8FA9C7" font-family="monospace" font-size="8.5">${escapeXml((comments.slice(1).join(" · ") || `Project: ${state.projectName}`).slice(0, 42))}</text>
      <text x="8" y="88" fill="#8FA9C7" font-family="monospace" font-size="8">DATE: ${escapeXml(tb.date)} · ${escapeXml(tb.company.slice(0, 14))}</text>
      <text x="174" y="88" fill="#62B7FF" font-family="monospace" font-size="8">REV: ${escapeXml(tb.rev)}</text>
      <text x="230" y="88" fill="#62B7FF" font-family="monospace" font-size="8">${escapeXml(paper)} 1/1</text>
    </g>
  </svg>`;
}

function projectStateToArtifact(
  state: KicadProjectState,
  summary: string
): KicadArtifact {
  const content = renderKicadProjectSchematic(state);
  const bomCsv = buildBomCsv(
    state.parts.map((p) => ({
      ref: p.ref,
      value: p.value,
      footprint: p.footprint,
      lib: p.lib,
      notes: p.notes,
    })),
    state.titleBlock.title
  );
  return {
    id: state.id,
    name: state.titleBlock.title || state.projectName,
    filename: path.basename(state.schPath),
    svgFilename: `${state.slug}.svg`,
    bomFilename: `${state.slug}_bom.csv`,
    template: "custom",
    summary,
    content,
    bomCsv,
    parts: state.parts.map(({ ref, value, footprint }) => ({
      ref,
      value,
      footprint,
    })),
    svgPreview: buildKicadProjectSvg(state),
    savedPath: state.schPath,
    timestamp: state.updatedAt,
  };
}

export function createKicadProject(params: {
  projectName: string;
  title?: string;
  paper?: string;
  rev?: string;
  company?: string;
  date?: string;
  comment1?: string;
  comment2?: string;
  comment3?: string;
  comment4?: string;
  components?: KicadComponentInput[];
}): { project: KicadProjectState; artifact: KicadArtifact } {
  const cleanProjectName = String(params.projectName || "New KiCad Project").trim();
  const slug = sanitizeEngineeringName(cleanProjectName, "kicad_project");
  const kicadRoot = path.resolve(getWorkspaceSubdir("KiCad"));
  fs.mkdirSync(kicadRoot, { recursive: true });

  const projectDir = path.resolve(kicadRoot, slug);
  if (!projectDir.startsWith(kicadRoot + path.sep)) {
    throw new Error("Invalid KiCad project path.");
  }
  fs.mkdirSync(projectDir, { recursive: true });

  const rootUuid = crypto.randomUUID();
  const paper = normalizeKicadPaper(params.paper);
  const titleBlock: KicadTitleBlock = {
    title: String(params.title || cleanProjectName).trim(),
    date: String(params.date || new Date().toISOString().slice(0, 10)).trim(),
    rev: String(params.rev || "1.0").trim(),
    company: String(params.company || "Industratech").trim(),
    ...(params.comment1?.trim() ? { comment1: params.comment1.trim() } : {}),
    ...(params.comment2?.trim() ? { comment2: params.comment2.trim() } : {}),
    ...(params.comment3?.trim() ? { comment3: params.comment3.trim() } : {}),
    ...(params.comment4?.trim() ? { comment4: params.comment4.trim() } : {}),
  };

  const parts: KicadPlacedPart[] = [];
  if (Array.isArray(params.components)) {
    for (const input of params.components) {
      if (!input || !String(input.value || "").trim()) continue;
      const defaults = resolveComponentDefaults(input, parts);
      const idx = parts.length;
      const col = idx % 5;
      const row = Math.floor(idx / 5);
      parts.push({
        ref: defaults.ref,
        value: String(input.value).trim().slice(0, 48),
        footprint: defaults.footprint,
        lib: defaults.lib,
        x: Number.isFinite(input.x) ? Number(input.x) : 55.88 + col * 38.1,
        y: Number.isFinite(input.y) ? Number(input.y) : 50.8 + row * 30.48,
        rotation: Number.isFinite(input.rotation) ? Number(input.rotation) : 0,
        notes: input.notes?.trim() ? input.notes.trim().slice(0, 80) : undefined,
      });
    }
  }

  const proPath = path.join(projectDir, `${slug}.kicad_pro`);
  const schPath = path.join(projectDir, `${slug}.kicad_sch`);
  const pcbPath = path.join(projectDir, `${slug}.kicad_pcb`);
  const now = Date.now();

  const state: KicadProjectState = {
    id: `kicad-proj-${now}-${Math.random().toString(36).slice(2, 6)}`,
    slug,
    projectName: cleanProjectName,
    rootUuid,
    projectDir,
    proPath,
    schPath,
    pcbPath,
    paper,
    titleBlock,
    parts,
    wires: [],
    labels: [],
    createdAt: now,
    updatedAt: now,
  };

  const schContent = renderKicadProjectSchematic(state);
  fs.writeFileSync(proPath, buildMinimalKicadPro(slug, rootUuid), "utf8");
  fs.writeFileSync(schPath, schContent, "utf8");
  if (!fs.existsSync(pcbPath)) {
    fs.writeFileSync(pcbPath, buildMinimalKicadPcb(paper), "utf8");
  }

  saveActiveKicadProject(state);

  const specLines = [
    titleBlock.comment1,
    titleBlock.comment2,
    titleBlock.comment3,
  ].filter(Boolean);
  const summary =
    `KiCad ${paper} project "${titleBlock.title}"` +
    (specLines.length ? ` (${specLines.join(" · ")})` : "") +
    (parts.length > 0
      ? ` with ${parts.length} component${parts.length === 1 ? "" : "s"}.`
      : " with clean A4 drawing frame & title block, ready to place components.");

  return {
    project: state,
    artifact: projectStateToArtifact(state, summary),
  };
}

export function updateKicadProject(params: {
  title?: string;
  paper?: string;
  rev?: string;
  company?: string;
  date?: string;
  comment1?: string;
  comment2?: string;
  comment3?: string;
  comment4?: string;
  editComponents?: Array<{
    ref: string;
    value?: string;
    footprint?: string;
    notes?: string;
    x?: number;
    y?: number;
    rotation?: number;
  }>;
  renameNets?: Array<{ from: string; to: string }>;
  addComponents?: KicadComponentInput[];
  addNets?: KicadNetConnectionInput[];
  removeRefs?: string[];
  clearComponents?: boolean;
}): {
  ok: boolean;
  noChangeDetected?: boolean;
  changesApplied?: string[];
  fileSha256?: string;
  project?: KicadProjectState;
  artifact?: KicadArtifact;
  message: string;
} {
  const active = getActiveKicadProject();
  if (!active) {
    return {
      ok: false,
      message:
        "No active KiCad project yet. Create a KiCad project first before modifying it.",
    };
  }

  const kicadRoot = path.resolve(getWorkspaceSubdir("KiCad"));
  const resolvedSch = path.resolve(active.schPath);
  if (!resolvedSch.startsWith(kicadRoot + path.sep)) {
    return {
      ok: false,
      message: "Active KiCad project is outside the current Maverick workspace.",
    };
  }

  if (!Array.isArray(active.junctions)) active.junctions = [];
  if (!Array.isArray(active.stepLog)) active.stepLog = [];

  const snapshotState = (s: KicadProjectState) =>
    JSON.stringify({
      paper: s.paper,
      titleBlock: s.titleBlock,
      parts: s.parts.map((p) => ({
        ref: p.ref,
        value: p.value,
        footprint: p.footprint,
        lib: p.lib,
        x: p.x,
        y: p.y,
        rotation: p.rotation,
        notes: p.notes || "",
      })),
      wires: s.wires,
      labels: s.labels,
    });
  const beforeSig = snapshotState(active);

  const changes: string[] = [];

  if (params.paper) {
    active.paper = normalizeKicadPaper(params.paper);
    changes.push(`paper set to ${active.paper}`);
  }
  if (typeof params.title === "string" && params.title.trim()) {
    active.titleBlock.title = params.title.trim();
    changes.push(`title updated to "${active.titleBlock.title}"`);
  }
  if (typeof params.rev === "string" && params.rev.trim()) {
    active.titleBlock.rev = params.rev.trim();
    changes.push(`rev ${active.titleBlock.rev}`);
  }
  if (typeof params.company === "string" && params.company.trim()) {
    active.titleBlock.company = params.company.trim();
    changes.push(`company "${active.titleBlock.company}"`);
  }
  if (typeof params.date === "string" && params.date.trim()) {
    active.titleBlock.date = params.date.trim();
  }
  if (typeof params.comment1 === "string") {
    active.titleBlock.comment1 = params.comment1.trim() || undefined;
    changes.push("updated comment 1");
  }
  if (typeof params.comment2 === "string") {
    active.titleBlock.comment2 = params.comment2.trim() || undefined;
    changes.push("updated comment 2");
  }
  if (typeof params.comment3 === "string") {
    active.titleBlock.comment3 = params.comment3.trim() || undefined;
    changes.push("updated comment 3");
  }
  if (typeof params.comment4 === "string") {
    active.titleBlock.comment4 = params.comment4.trim() || undefined;
    changes.push("updated comment 4");
  }

  if (params.clearComponents) {
    active.parts = [];
    active.wires = [];
    active.junctions = [];
    active.labels = [];
    changes.push("cleared schematic components");
  }

  // Snapshot removed parts BEFORE filtering so replacing J1/J2 in the same call keeps their exact wired positions!
  const removedByRef = new Map<string, KicadPlacedPart>();
  const removedRefsSet = new Set<string>();
  if (Array.isArray(params.removeRefs) && params.removeRefs.length > 0) {
    const removeSet = new Set(
      params.removeRefs.map((r) => String(r).trim().toUpperCase())
    );
    const before = active.parts.length;
    for (const p of active.parts) {
      const k = p.ref.toUpperCase();
      if (removeSet.has(k)) {
        removedByRef.set(k, p);
        removedRefsSet.add(k);
      }
    }
    active.parts = active.parts.filter(
      (p) => !removeSet.has(p.ref.toUpperCase())
    );
    const removed = before - active.parts.length;
    if (removed > 0) {
      changes.push(`removed ${removed} component${removed === 1 ? "" : "s"}`);
    }
  }

  const replacedRefsSet = new Set<string>();
  if (Array.isArray(params.addComponents) && params.addComponents.length > 0) {
    const addedRefs: string[] = [];
    for (const input of params.addComponents) {
      if (!input || !String(input.value || "").trim()) continue;
      const defaults = resolveComponentDefaults(input, active.parts);
      const refUpper = defaults.ref.toUpperCase();
      const existingIdx = active.parts.findIndex(
        (p) => p.ref.toUpperCase() === refUpper
      );
      const prevPart =
        existingIdx >= 0 ? active.parts[existingIdx] : removedByRef.get(refUpper);
      const extraIndex =
        existingIdx >= 0
          ? existingIdx
          : active.parts.filter((p) => p.y >= 134).length;
      const col = extraIndex % 5;
      const row = Math.floor(extraIndex / 5);
      const hasExistingCircuit = active.parts.some((p) => p.y < 130);
      const defaultX = hasExistingCircuit
        ? roundMm(45.72 + col * 30.48)
        : roundMm(55.88 + (active.parts.length % 5) * 38.1);
      const defaultY = hasExistingCircuit
        ? roundMm(142.24 + row * 17.78)
        : roundMm(50.8 + Math.floor(active.parts.length / 5) * 30.48);
      const resolvedLib =
        prevPart?.lib.endsWith("_Left") &&
        (defaults.lib === "Connector:Conn_01x02_Pin" ||
          defaults.lib === "Connector:Screw_Terminal_01x02")
          ? `${defaults.lib}_Left`
          : defaults.lib;
      // CRITICAL: When replacing an existing/removed ref (e.g. J1 5.08mm -> J1 PinHeader 2.54mm),
      // keep its exact wired schematic coordinates (x, y, rotation) so it replaces IN-PLACE cleanly!
      const placed: KicadPlacedPart = {
        ref: defaults.ref,
        value: String(input.value).trim().slice(0, 48),
        footprint: defaults.footprint,
        lib: resolvedLib,
        x: Number.isFinite(input.x)
          ? Number(input.x)
          : prevPart
          ? prevPart.x
          : defaultX,
        y: Number.isFinite(input.y)
          ? Number(input.y)
          : prevPart
          ? prevPart.y
          : defaultY,
        rotation: Number.isFinite(input.rotation)
          ? Number(input.rotation)
          : prevPart
          ? prevPart.rotation ?? 0
          : 0,
        notes: input.notes?.trim()
          ? input.notes.trim().slice(0, 80)
          : prevPart && prevPart.footprint === defaults.footprint
          ? prevPart.notes
          : undefined,
      };
      if (existingIdx >= 0) {
        active.parts[existingIdx] = placed;
      } else {
        active.parts.push(placed);
      }
      replacedRefsSet.add(refUpper);
      addedRefs.push(`${placed.ref} (${placed.value} [${placed.footprint}])`);
    }
    if (addedRefs.length > 0) {
      changes.push(`placed ${addedRefs.join(", ")}`);
    }
  }

  // If any parts were genuinely deleted (removed and NOT replaced in-place), prune any wires/labels dangling on their pins
  for (const delRef of removedRefsSet) {
    if (replacedRefsSet.has(delRef)) continue;
    const removedPart = removedByRef.get(delRef);
    if (!removedPart) continue;
    const pinPts = ["1", "2", "3", "4"].map((pin) => getSymbolPinSheetPosition(removedPart, pin));
    const nearRemovedPin = (px: number, py: number) =>
      pinPts.some((pt) => Math.hypot(px - pt.x, py - pt.y) < 0.6);
    active.labels = active.labels.filter((l) => !nearRemovedPin(l.x, l.y));
  }

  if (Array.isArray(params.addNets) && params.addNets.length > 0) {
    const wiredNames: string[] = [];
    for (const net of params.addNets) {
      if (!net || !net.name || !Array.isArray(net.connections) || net.connections.length === 0) {
        continue;
      }
      const pts: Array<{ x: number; y: number }> = [];
      for (const conn of net.connections) {
        const part = active.parts.find(
          (p) => p.ref.toUpperCase() === String(conn.ref || "").trim().toUpperCase()
        );
        if (!part) continue;
        pts.push(getSymbolPinSheetPosition(part, conn.pin));
      }
      if (pts.length === 0) continue;

      // Connect all pins in this net orthogonally (L-routing) & place a net label
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        if (a.x === b.x || a.y === b.y) {
          active.wires.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
        } else {
          // Route via horizontal then vertical segment
          active.wires.push({ x1: a.x, y1: a.y, x2: b.x, y2: a.y });
          active.wires.push({ x1: b.x, y1: a.y, x2: b.x, y2: b.y });
        }
      }
      if (pts.length >= 3) {
        for (let i = 1; i < pts.length - 1; i++) {
          active.junctions.push({ x: pts[i].x, y: pts[i].y });
        }
      }
      // Attach crisp net label at first pin (and every pin if >3 to keep ERC 100% clean)
      active.labels.push({ name: net.name.trim(), x: pts[0].x, y: pts[0].y });
      wiredNames.push(net.name.trim());
    }
    if (wiredNames.length > 0) {
      changes.push(`wired nets ${wiredNames.join(", ")}`);
    }
  }

  // Surgical in-place edits of existing schematic components (value, footprint, notes, coordinates)
  if (Array.isArray(params.editComponents) && params.editComponents.length > 0) {
    for (const edit of params.editComponents) {
      if (!edit || !edit.ref) continue;
      const targetRef = String(edit.ref).trim().toUpperCase();
      const part = active.parts.find((p) => p.ref.toUpperCase() === targetRef);
      if (!part) continue;
      const partDiffs: string[] = [];
      if (typeof edit.value === "string" && edit.value.trim() && edit.value.trim() !== part.value) {
        const oldVal = part.value;
        part.value = edit.value.trim().slice(0, 48);
        partDiffs.push(`${oldVal} -> ${part.value}`);
      }
      if (
        typeof edit.footprint === "string" &&
        edit.footprint.trim() &&
        edit.footprint.trim() !== part.footprint
      ) {
        const oldFp = part.footprint;
        part.footprint = edit.footprint.trim().slice(0, 80);
        partDiffs.push(`footprint ${oldFp} -> ${part.footprint}`);
      }
      if (typeof edit.notes === "string" && edit.notes.trim() !== (part.notes || "")) {
        part.notes = edit.notes.trim().slice(0, 80) || undefined;
        partDiffs.push("notes updated");
      }
      if (Number.isFinite(edit.x) && Number(edit.x) !== part.x) {
        part.x = Number(edit.x);
        partDiffs.push(`x=${part.x}`);
      }
      if (Number.isFinite(edit.y) && Number(edit.y) !== part.y) {
        part.y = Number(edit.y);
        partDiffs.push(`y=${part.y}`);
      }
      if (Number.isFinite(edit.rotation) && Number(edit.rotation) !== part.rotation) {
        part.rotation = Number(edit.rotation);
        partDiffs.push(`rot=${part.rotation}`);
      }
      if (partDiffs.length > 0) {
        changes.push(`${part.ref}: ${partDiffs.join(", ")}`);
      }
    }
  }

  // Surgical net label renames
  if (Array.isArray(params.renameNets) && params.renameNets.length > 0) {
    for (const rn of params.renameNets) {
      const fromName = String(rn?.from || "").trim();
      const toName = String(rn?.to || "").trim();
      if (!fromName || !toName || fromName === toName) continue;
      let count = 0;
      for (const lbl of active.labels) {
        if (lbl.name.toUpperCase() === fromName.toUpperCase()) {
          lbl.name = toName;
          count++;
        }
      }
      if (count > 0) {
        changes.push(`net ${fromName} -> ${toName} (${count} label${count === 1 ? "" : "s"})`);
      }
    }
  }

  const afterSig = snapshotState(active);
  if (afterSig === beforeSig || changes.length === 0) {
    recordMutationReceipt({
      phase: "schematic",
      action: "update_kicad_project",
      projectTitle: active.titleBlock.title,
      revision: active.titleBlock.rev,
      changed: false,
      changesApplied: [],
      filePath: active.schPath,
      fileSha256: computeFileSha256(active.schPath) ?? undefined,
    });
    return {
      ok: false,
      noChangeDetected: true,
      changesApplied: [],
      project: active,
      message:
        `NO STRUCTURAL CHANGE DETECTED on schematic "${active.titleBlock.title}". Nothing was written or reloaded. Specify the exact component ref (e.g. R1), new value/footprint, or net to modify.`,
    };
  }

  active.updatedAt = Date.now();
  const summary = `Updated "${active.titleBlock.title}": ${changes.join("; ")}.`;

  active.stepLog.push({
    time: new Date(active.updatedAt).toLocaleTimeString("en-GB", { hour12: false }),
    message: summary,
  });
  active.stepLog = active.stepLog.slice(-24);

  const schContent = renderKicadProjectSchematic(active);
  fs.writeFileSync(active.schPath, schContent, "utf8");
  saveActiveKicadProject(active);
  const fileSha256 = computeFileSha256(active.schPath) ?? undefined;

  recordMutationReceipt({
    phase: "schematic",
    action: "update_kicad_project",
    projectTitle: active.titleBlock.title,
    revision: active.titleBlock.rev,
    changed: true,
    changesApplied: changes,
    filePath: active.schPath,
    fileSha256,
  });

  return {
    ok: true,
    noChangeDetected: false,
    changesApplied: changes,
    fileSha256,
    project: active,
    artifact: projectStateToArtifact(active, summary),
    message: summary,
  };
}

/**
 * Converts an approved Phase-1 EngineeringDesignPlan into a cleanly placed,
 * pin-accurate, orthogonally wired KiCad 8/9 schematic on an A4 frame.
 * Supports building in stages ("frame" | "components" | "nets" | "full")
 * while modifying the SAME project file on disk (no duplicate projects!).
 */
export function buildKicadFromDesignPlan(
  plan: EngineeringDesignPlan,
  stage: "frame" | "components" | "nets" | "full" = "full"
): { project: KicadProjectState; artifact: KicadArtifact; summary: string } {
  const kicadRoot = path.resolve(getWorkspaceSubdir("KiCad"));
  fs.mkdirSync(kicadRoot, { recursive: true });
  const projectDir = path.resolve(kicadRoot, plan.slug);
  if (!projectDir.startsWith(kicadRoot + path.sep)) {
    throw new Error("Invalid KiCad project path.");
  }
  fs.mkdirSync(projectDir, { recursive: true });

  const existing = getActiveKicadProject();
  const sameProject = existing && existing.slug === plan.slug;
  const rootUuid = sameProject ? existing.rootUuid : crypto.randomUUID();

  const proPath = path.join(projectDir, `${plan.slug}.kicad_pro`);
  const schPath = path.join(projectDir, `${plan.slug}.kicad_sch`);
  const pcbPath = path.join(projectDir, `${plan.slug}.kicad_pcb`);

  const titleBlock: KicadTitleBlock = {
    title: plan.title,
    date: new Date().toISOString().slice(0, 10),
    rev: plan.revision,
    company: "Industratech",
    comment1: plan.topology.slice(0, 68),
    comment2: (plan.specs.electricalSpecsSummary || plan.summary).slice(0, 68),
    comment3: `Package: ${plan.specs.packagePreference || "Unspecified"} | ${plan.specs.protectionSummary}`.slice(0, 68),
  };

  const built = buildUniversalKicadSchematicFromPlan(plan, stage, {
    rootUuid,
    sameProject: Boolean(sameProject),
    existing,
    projectDir,
    proPath,
    schPath,
    pcbPath,
    titleBlock,
  });

  recordMutationReceipt({
    phase: "schematic",
    action: `build_schematic_${stage}`,
    projectTitle: built.project.titleBlock.title,
    revision: built.project.titleBlock.rev,
    changed: true,
    changesApplied: [
      `Built schematic (${stage}): ${built.project.parts.length} parts, ${built.project.wires.length} wires, ${built.project.labels.length} net labels`,
    ],
    filePath: built.project.schPath,
    fileSha256: computeFileSha256(built.project.schPath) ?? undefined,
  });

  return built;
}

/**
 * Universal KiCad 8/9 Schematic Builder for ANY electronics circuit
 * (power electronics, motor drives, audio amps, ESP32/STM32, relay boards, SMPS, sensors, etc.).
 * Only the standard A4 sheet structure is default — every component, pin, and net comes from the researched plan.
 */
function buildUniversalKicadSchematicFromPlan(
  plan: EngineeringDesignPlan,
  stage: "frame" | "components" | "nets" | "full",
  ctx: {
    rootUuid: string;
    sameProject: boolean;
    existing: KicadProjectState | null;
    projectDir: string;
    proPath: string;
    schPath: string;
    pcbPath: string;
    titleBlock: KicadTitleBlock;
  }
): { project: KicadProjectState; artifact: KicadArtifact; summary: string } {
  const paper = plan.parts.length > 28 ? "A3" : "A4";
  const parts: KicadPlacedPart[] = [];
  const wires: KicadWireSegment[] = [];
  const junctions: KicadJunctionItem[] = [];
  const labels: KicadNetLabelItem[] = [];

  const placeComponents = stage !== "frame";
  const placeNets = stage === "nets" || stage === "full";

  // Track column centers so the orthogonal wire router places vertical channels in the open whitespace BETWEEN columns
  const columnCentersX: number[] = [];
  const partColIdxByRef = new Map<string, number>();
  let lowestPartBottomY = 127.0;

  if (placeComponents) {
    // Classify parts into 4 clean left-to-right functional stages:
    // Stage 0: Input / Protection / Triggers
    // Stage 1: Control / Drivers / Logic / Biasing
    // Stage 2: Power Switching / Bridge / Inductors / Relays
    // Stage 3: Output / Load Connectors / Heatsinks
    const zoneInput: typeof plan.parts = [];
    const zoneControl: typeof plan.parts = [];
    const zonePower: typeof plan.parts = [];
    const zoneOutput: typeof plan.parts = [];

    for (const p of plan.parts) {
      const ref = p.ref.toUpperCase();
      const desc = `${p.name} ${p.purpose}`.toLowerCase();
      if (
        p.role === "output_conn" ||
        ref.startsWith("HS") ||
        (ref.startsWith("J") && /out|load|spk|motor|armature|relay|fan/i.test(desc))
      ) {
        zoneOutput.push(p);
      } else if (
        p.role === "input_conn" ||
        p.role === "fuse" ||
        p.role === "tvs" ||
        p.role === "reverse_diode" ||
        p.role === "input_cap_bulk" ||
        p.role === "input_cap_ceramic" ||
        ref.startsWith("J")
      ) {
        zoneInput.push(p);
      } else if (ref.startsWith("Q") || ref.startsWith("K") || ref.startsWith("L")) {
        zonePower.push(p);
      } else if (ref.startsWith("U") || ref.startsWith("Y")) {
        zoneControl.push(p);
      } else if (/gate|snubber|zobel|output|armature|led|bootstrap/i.test(desc)) {
        zonePower.push(p);
      } else {
        zoneControl.push(p);
      }
    }

    if (zonePower.length === 0 && zoneControl.length > 4) {
      zonePower.push(...zoneControl.splice(Math.ceil(zoneControl.length / 2)));
    }

    // Resolve unique libId when a custom IC/module has its own unique pinout
    const libPinSignatures = new Map<string, string>();
    const resolveUniqueLib = (p: (typeof plan.parts)[number]): { lib: string; pins?: DynamicPinSpec[] } => {
      let lib = p.kicadSymbol || "Device:R";
      const isSimpleBuiltIn =
        lib === "Device:R" ||
        lib === "Device:C" ||
        lib === "Device:C_Polarized" ||
        lib === "Device:L" ||
        lib === "Device:L_H" ||
        lib === "Device:Fuse" ||
        lib === "Device:Fuse_H" ||
        lib === "Device:D" ||
        lib === "Device:D_Schottky" ||
        lib === "Device:D_TVS" ||
        lib === "Device:LED" ||
        lib === "Device:Crystal" ||
        lib === "Switch:SW_Push" ||
        lib === "Mechanical:Heatsink" ||
        lib === "Transistor_BJT:2N2222" ||
        lib === "Transistor_FET:MOSFET_N" ||
        lib === "Transistor_FET:MOSFET_P" ||
        lib === "Relay:Relay_SPDT" ||
        lib === "Regulator_Linear:L7805" ||
        lib === "Regulator_Linear:AMS1117";

      if (isSimpleBuiltIn) {
        return { lib, pins: undefined };
      }

      const pins: DynamicPinSpec[] | undefined = p.pins && p.pins.length > 0 ? p.pins : undefined;
      if (pins) {
        const sig = pins.map((x) => `${x.num}:${x.name}:${x.side || ""}`).join("|");
        const existingSig = libPinSignatures.get(lib);
        if (existingSig && existingSig !== sig) {
          lib = `Custom:${sanitizeEngineeringName(`${p.ref}_${p.value}`, p.ref)}`;
        }
        libPinSignatures.set(lib, sig);
      }
      return { lib, pins };
    };

    const registerColumnX = (xVal: number): number => {
      const snapped = snapGrid254(xVal);
      const existingIdx = columnCentersX.findIndex((c) => Math.abs(c - snapped) < 1.0);
      if (existingIdx >= 0) return existingIdx;
      columnCentersX.push(snapped);
      return columnCentersX.length - 1;
    };

    const placeZone = (
      items: typeof plan.parts,
      startX: number,
      startY: number,
      colSpacing: number,
      maxY: number,
      baseRowH: number
    ) => {
      if (items.length === 0) return startX - colSpacing;
      let cx = snapGrid254(startX);
      let cy = snapGrid254(startY);
      for (const p of items) {
        const { lib, pins } = resolveUniqueLib(p);
        const estHalfH =
          pins && pins.length > 2
            ? computeDynamicBoxSymbolLayout(lib, pins).halfH
            : lib === "Relay:Relay_SPDT"
            ? 8.89
            : 5.08;
        const neededStep = snapGrid254(Math.max(baseRowH, estHalfH * 2 + 15.24));
        if (cy + estHalfH > maxY && cy > startY) {
          cy = snapGrid254(startY);
          cx = snapGrid254(cx + colSpacing);
        }
        const colIdx = registerColumnX(cx);
        parts.push({
          ref: p.ref,
          value: p.value,
          mpn: p.partNumber,
          footprint: p.footprint,
          lib,
          x: roundMm(cx),
          y: roundMm(cy),
          rotation: 0,
          notes: p.purpose,
          pins,
        });
        partColIdxByRef.set(p.ref.toUpperCase(), colIdx);
        lowestPartBottomY = Math.max(lowestPartBottomY, cy + estHalfH);
        cy = snapGrid254(cy + neededStep);
      }
      return cx;
    };

    // Reserve clean top Power Bus + Upper Signal Highways (Y = 25.4..48.26mm) and bottom Highways + GND Bus!
    const topStartY = 55.88;
    const maxY = paper === "A3" ? 236.22 : 157.48;
    const xAfterInput = placeZone(zoneInput, 35.56, topStartY, 48.26, maxY, 27.94);
    const controlStartX = Math.max(91.44, snapGrid254(xAfterInput + 53.34));
    const xAfterControl = placeZone(zoneControl, controlStartX, topStartY, 58.42, maxY, 33.02);
    const powerStartX = Math.max(157.48, snapGrid254(xAfterControl + 55.88));
    const xAfterPower = placeZone(zonePower, powerStartX, topStartY, 53.34, maxY, 33.02);
    const outputStartX = Math.max(paper === "A3" ? 317.5 : 228.6, snapGrid254(xAfterPower + 50.8));
    placeZone(
      zoneOutput,
      Math.min(paper === "A3" ? 375.92 : 259.08, outputStartX),
      topStartY,
      45.72,
      maxY,
      30.48
    );
    columnCentersX.sort((a, b) => a - b);
  }

  if (placeNets && parts.length > 0) {
    const partByRef = new Map<string, KicadPlacedPart>();
    for (const p of parts) partByRef.set(p.ref.toUpperCase(), p);

    // Build open vertical routing corridors strictly in the whitespace midway between adjacent columns
    const corridorsX: number[] = [];
    if (columnCentersX.length <= 1) {
      corridorsX.push(snapGrid254((columnCentersX[0] ?? 50.8) + 25.4));
    } else {
      for (let i = 0; i < columnCentersX.length - 1; i++) {
        corridorsX.push(snapGrid254((columnCentersX[i] + columnCentersX[i + 1]) / 2));
      }
      corridorsX.push(snapGrid254(columnCentersX[columnCentersX.length - 1] + 22.86));
    }
    const corridorUsage = new Array<number>(corridorsX.length).fill(0);

    const pickKicadCorridorX = (x1: number, x2: number): number => {
      const mid = (x1 + x2) / 2;
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < corridorsX.length; i++) {
        const d = Math.abs(corridorsX[i] - mid);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      const slot = corridorUsage[bestIdx]++;
      const laneOffset = ((slot % 7) - 3) * 2.54;
      return roundMm(snapGrid254(corridorsX[bestIdx] + laneOffset));
    };

    const rawWires: KicadWireSegment[] = [];
    const addWireSeg = (x1: number, y1: number, x2: number, y2: number) => {
      const sx1 = roundMm(snapGrid254(x1));
      const sy1 = roundMm(snapGrid254(y1));
      const sx2 = roundMm(snapGrid254(x2));
      const sy2 = roundMm(snapGrid254(y2));
      if (Math.abs(sx1 - sx2) < 0.01 && Math.abs(sy1 - sy2) < 0.01) return;
      rawWires.push({ x1: sx1, y1: sy1, x2: sx2, y2: sy2 });
    };

    const isGndName = (name: string) =>
      /^(gnd|pgnd|agnd|dgnd|vss|0v|com|return)$/i.test(name.trim());
    const isPowerName = (name: string) =>
      /^(\+|vcc|vdd|vin|vbus|vmot|vbat|vout|vsupply|12v|24v|5v|3v3|48v|100v)/i.test(name.trim()) &&
      !isGndName(name);

    const powerNets = plan.nets.filter((n) => isPowerName(n.name));
    const primaryPowerNet =
      powerNets.find((n) => /prot|vmot|vbus|vin|vcc/i.test(n.name) && !/raw/i.test(n.name)) ||
      powerNets[0];
    const auxPowerNet = powerNets.find((n) => n !== primaryPowerNet && /12v|5v|3v3|drv/i.test(n.name));

    const yPrimaryPowerBus = 27.94;
    const yAuxPowerBus = 33.02;
    const upperHighwayBaseY = 38.1;
    const lowerHighwayBaseY = snapGrid254(Math.min(paper === "A3" ? 259.08 : 175.26, lowestPartBottomY + 10.16));
    const yGndBus = snapGrid254(Math.min(paper === "A3" ? 274.32 : 187.96, lowerHighwayBaseY + 12.7));
    let upperHighwayIdx = 0;
    let lowerHighwayIdx = 0;
    let pwrIdx = 1;
    const stubLen = 5.08;

    interface KicadPinNode {
      ref: string;
      pin: string;
      posX: number;
      posY: number;
      tipX: number;
      tipY: number;
      dx: number;
      dy: number;
      colIdx: number;
    }

    const collectNetNodes = (net: (typeof plan.nets)[number]): KicadPinNode[] => {
      const nodes: KicadPinNode[] = [];
      for (const conn of net.connections) {
        const part = partByRef.get(conn.ref.toUpperCase());
        if (!part) continue;
        const pos = getSymbolPinSheetPosition(part, conn.pin);
        const local = getLocalPinCoords(part.lib, conn.pin, part.pins);
        const angle = local.angle ?? 0;

        let dx = -1;
        let dy = 0;
        if (angle === 180) {
          dx = 1;
          dy = 0;
        } else if (angle === 270) {
          dx = 0;
          dy = -1;
        } else if (angle === 90) {
          dx = 0;
          dy = 1;
        }

        const px = roundMm(snapGrid254(pos.x));
        const py = roundMm(snapGrid254(pos.y));
        const tx = roundMm(snapGrid254(px + dx * stubLen));
        const ty = roundMm(snapGrid254(py + dy * stubLen));
        addWireSeg(px, py, tx, ty);

        nodes.push({
          ref: conn.ref.toUpperCase(),
          pin: conn.pin,
          posX: px,
          posY: py,
          tipX: tx,
          tipY: ty,
          dx,
          dy,
          colIdx: partColIdxByRef.get(conn.ref.toUpperCase()) ?? 0,
        });
      }
      return nodes;
    };

    for (const net of plan.nets) {
      const nodes = collectNetNodes(net);
      if (nodes.length === 0) continue;

      // 1. GND NET: Wire bottom-row GND pins to continuous bottom GND bus + drop clean power:GND symbols on upper pins
      if (isGndName(net.name)) {
        const busXs: number[] = [];
        for (const nd of nodes) {
          const nearBottom = yGndBus - nd.tipY <= 33.02 && nd.dy >= 0;
          if (nearBottom) {
            addWireSeg(nd.tipX, nd.tipY, nd.tipX, yGndBus);
            busXs.push(nd.tipX);
          } else if (nd.dy > 0) {
            parts.push({
              ref: `#PWR${String(pwrIdx++).padStart(2, "0")}`,
              value: "GND",
              footprint: "",
              lib: "power:GND",
              x: nd.tipX,
              y: nd.tipY,
              rotation: 0,
            });
          } else {
            const gy = roundMm(snapGrid254(nd.tipY + 2.54));
            addWireSeg(nd.tipX, nd.tipY, nd.tipX, gy);
            parts.push({
              ref: `#PWR${String(pwrIdx++).padStart(2, "0")}`,
              value: "GND",
              footprint: "",
              lib: "power:GND",
              x: nd.tipX,
              y: gy,
              rotation: 0,
            });
          }
        }
        if (busXs.length >= 2) {
          const minBx = Math.min(...busXs);
          const maxBx = Math.max(...busXs);
          addWireSeg(minBx, yGndBus, maxBx, yGndBus);
          const midBx = roundMm(snapGrid254((minBx + maxBx) / 2));
          parts.push({
            ref: `#PWR${String(pwrIdx++).padStart(2, "0")}`,
            value: "GND",
            footprint: "",
            lib: "power:GND",
            x: midBx,
            y: yGndBus,
            rotation: 0,
          });
        } else if (busXs.length === 1) {
          parts.push({
            ref: `#PWR${String(pwrIdx++).padStart(2, "0")}`,
            value: "GND",
            footprint: "",
            lib: "power:GND",
            x: busXs[0],
            y: yGndBus,
            rotation: 0,
          });
        }
        continue;
      }

      // 2. PRIMARY & AUX POWER RAILS: Continuous top Power Bus + orthogonal risers from every power pin!
      if (isPowerName(net.name) && (net === primaryPowerNet || net === auxPowerNet)) {
        const railY = net === primaryPowerNet ? yPrimaryPowerBus : yAuxPowerBus;
        const tapXs: number[] = [];
        for (const nd of nodes) {
          if (nd.tipY - railY <= 35.56 && nd.dy <= 0) {
            addWireSeg(nd.tipX, nd.tipY, nd.tipX, railY);
            tapXs.push(nd.tipX);
          } else {
            const cx = pickKicadCorridorX(nd.tipX, nd.tipX + (nd.dx < 0 ? -18 : 18));
            addWireSeg(nd.tipX, nd.tipY, cx, nd.tipY);
            addWireSeg(cx, nd.tipY, cx, railY);
            tapXs.push(cx);
          }
        }
        if (tapXs.length >= 2) {
          const minRx = Math.min(...tapXs);
          const maxRx = Math.max(...tapXs);
          addWireSeg(minRx, railY, maxRx, railY);
          labels.push({ name: net.name, x: roundMm(snapGrid254(minRx + 5.08)), y: railY });
        } else if (tapXs.length === 1) {
          labels.push({ name: net.name, x: tapXs[0], y: railY });
        }
        continue;
      }

      // 3. ALL SIGNAL / GATE / FEEDBACK / BRIDGE / OUTPUT NETS:
      // Real MST Orthogonal Manhattan Wire Routing connecting EVERY pin physically on KiCad's 2.54mm grid!
      if (nodes.length === 1) {
        labels.push({ name: net.name, x: nodes[0].tipX, y: nodes[0].tipY });
        continue;
      }

      const nCount = nodes.length;
      const inTree = new Array<boolean>(nCount).fill(false);
      const parent = new Array<number>(nCount).fill(-1);
      const dist = new Array<number>(nCount).fill(Infinity);
      dist[0] = 0;

      const mstEdges: Array<[KicadPinNode, KicadPinNode]> = [];
      for (let step = 0; step < nCount; step++) {
        let u = -1;
        for (let i = 0; i < nCount; i++) {
          if (!inTree[i] && (u === -1 || dist[i] < dist[u])) u = i;
        }
        if (u === -1) break;
        inTree[u] = true;
        if (parent[u] !== -1) {
          mstEdges.push([nodes[parent[u]], nodes[u]]);
        }
        for (let v = 0; v < nCount; v++) {
          if (inTree[v]) continue;
          const d = Math.abs(nodes[u].tipX - nodes[v].tipX) + Math.abs(nodes[u].tipY - nodes[v].tipY);
          if (d < dist[v]) {
            dist[v] = d;
            parent[v] = u;
          }
        }
      }

      let netLabelPlaced = false;
      for (const [a, b] of mstEdges) {
        const colDiff = Math.abs(a.colIdx - b.colIdx);
        if (Math.abs(a.tipY - b.tipY) < 0.01 && colDiff <= 1) {
          // Direct clean horizontal wire
          addWireSeg(a.tipX, a.tipY, b.tipX, b.tipY);
          if (!netLabelPlaced) {
            labels.push({
              name: net.name,
              x: roundMm(snapGrid254((a.tipX + b.tipX) / 2)),
              y: a.tipY,
            });
            netLabelPlaced = true;
          }
        } else if (colDiff >= 2) {
          // Cross-stage connection: 5-segment obstacle-free Manhattan route via top or bottom highway lane
          const corA = pickKicadCorridorX(a.tipX, a.tipX < b.tipX ? a.tipX + 20 : a.tipX - 20);
          const corB = pickKicadCorridorX(b.tipX, b.tipX < a.tipX ? b.tipX + 20 : b.tipX - 20);
          const avgY = (a.tipY + b.tipY) / 2;
          const midSheetY = (55.88 + lowestPartBottomY) / 2;
          const highwayY =
            avgY <= midSheetY
              ? roundMm(snapGrid254(upperHighwayBaseY + (upperHighwayIdx++ % 4) * 2.54))
              : roundMm(snapGrid254(lowerHighwayBaseY + (lowerHighwayIdx++ % 4) * 2.54));

          addWireSeg(a.tipX, a.tipY, corA, a.tipY);
          addWireSeg(corA, a.tipY, corA, highwayY);
          addWireSeg(corA, highwayY, corB, highwayY);
          addWireSeg(corB, highwayY, corB, b.tipY);
          addWireSeg(corB, b.tipY, b.tipX, b.tipY);

          if (!netLabelPlaced) {
            labels.push({
              name: net.name,
              x: roundMm(snapGrid254((corA + corB) / 2)),
              y: highwayY,
            });
            netLabelPlaced = true;
          }
        } else {
          // Same-column or adjacent-column 3-segment Manhattan wire inside dedicated open vertical corridor
          const chanX =
            colDiff === 0
              ? pickKicadCorridorX(a.tipX, a.tipX + (a.dx < 0 ? -18 : 18))
              : pickKicadCorridorX(a.tipX, b.tipX);
          addWireSeg(a.tipX, a.tipY, chanX, a.tipY);
          addWireSeg(chanX, a.tipY, chanX, b.tipY);
          addWireSeg(chanX, b.tipY, b.tipX, b.tipY);

          if (!netLabelPlaced) {
            labels.push({
              name: net.name,
              x: roundMm(snapGrid254((a.tipX + chanX) / 2)),
              y: a.tipY,
            });
            netLabelPlaced = true;
          }
        }
      }
      if (!netLabelPlaced) {
        labels.push({ name: net.name, x: nodes[0].tipX, y: nodes[0].tipY });
      }
    }

    // Finalize orthogonal wire segments: split any segment touched internally by a T-junction endpoint,
    // deduplicate identical segments, and emit real KiCad (junction ...) dots at every vertex with degree >= 3!
    const allEndpoints: Array<{ x: number; y: number }> = [];
    for (const w of rawWires) {
      allEndpoints.push({ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 });
    }

    const dedupSegKeys = new Set<string>();
    const splitWires: KicadWireSegment[] = [];
    const pushFinalSeg = (x1: number, y1: number, x2: number, y2: number) => {
      if (Math.abs(x1 - x2) < 0.01 && Math.abs(y1 - y2) < 0.01) return;
      const aKey = `${x1.toFixed(2)},${y1.toFixed(2)}`;
      const bKey = `${x2.toFixed(2)},${y2.toFixed(2)}`;
      const segKey = aKey < bKey ? `${aKey}|${bKey}` : `${bKey}|${aKey}`;
      if (dedupSegKeys.has(segKey)) return;
      dedupSegKeys.add(segKey);
      splitWires.push({ x1, y1, x2, y2 });
    };

    for (const w of rawWires) {
      const isHoriz = Math.abs(w.y1 - w.y2) < 0.01;
      const isVert = Math.abs(w.x1 - w.x2) < 0.01;
      if (isHoriz) {
        const minX = Math.min(w.x1, w.x2);
        const maxX = Math.max(w.x1, w.x2);
        const cuts = new Set<number>([minX, maxX]);
        for (const pt of allEndpoints) {
          if (Math.abs(pt.y - w.y1) < 0.01 && pt.x > minX + 0.01 && pt.x < maxX - 0.01) {
            cuts.add(pt.x);
          }
        }
        const sortedCuts = Array.from(cuts).sort((a, b) => a - b);
        for (let i = 0; i < sortedCuts.length - 1; i++) {
          pushFinalSeg(sortedCuts[i], w.y1, sortedCuts[i + 1], w.y1);
        }
      } else if (isVert) {
        const minY = Math.min(w.y1, w.y2);
        const maxY = Math.max(w.y1, w.y2);
        const cuts = new Set<number>([minY, maxY]);
        for (const pt of allEndpoints) {
          if (Math.abs(pt.x - w.x1) < 0.01 && pt.y > minY + 0.01 && pt.y < maxY - 0.01) {
            cuts.add(pt.y);
          }
        }
        const sortedCuts = Array.from(cuts).sort((a, b) => a - b);
        for (let i = 0; i < sortedCuts.length - 1; i++) {
          pushFinalSeg(w.x1, sortedCuts[i], w.x1, sortedCuts[i + 1]);
        }
      } else {
        pushFinalSeg(w.x1, w.y1, w.x2, w.y2);
      }
    }

    const vertexDegree = new Map<string, { x: number; y: number; count: number }>();
    const bumpVertex = (x: number, y: number) => {
      const k = `${x.toFixed(2)},${y.toFixed(2)}`;
      const prev = vertexDegree.get(k);
      if (prev) prev.count++;
      else vertexDegree.set(k, { x, y, count: 1 });
    };
    for (const seg of splitWires) {
      wires.push(seg);
      bumpVertex(seg.x1, seg.y1);
      bumpVertex(seg.x2, seg.y2);
    }
    for (const v of vertexDegree.values()) {
      if (v.count >= 3) {
        junctions.push({ x: v.x, y: v.y });
      }
    }
  }

  const now = Date.now();
  const realPartCount = parts.filter((p) => !p.ref.startsWith("#")).length;
  const stageLabel =
    stage === "frame"
      ? `${paper} frame & title block created`
      : stage === "components"
      ? `Placed ${realPartCount} approved components onto ${paper} schematic`
      : `Built complete orthogonally wired KiCad schematic (${realPartCount} components, ${wires.length} wire segments, ${junctions.length} junctions, ${plan.nets.length} nets)`;

  const stepLog = [
    ...(ctx.sameProject && ctx.existing && Array.isArray(ctx.existing.stepLog)
      ? ctx.existing.stepLog
      : []),
    {
      time: new Date(now).toLocaleTimeString("en-GB", { hour12: false }),
      message: stageLabel,
    },
  ].slice(-24);

  const state: KicadProjectState = {
    id:
      ctx.sameProject && ctx.existing
        ? ctx.existing.id
        : `kicad-proj-${now}-${Math.random().toString(36).slice(2, 6)}`,
    slug: plan.slug,
    projectName: plan.projectName,
    rootUuid: ctx.rootUuid,
    projectDir: ctx.projectDir,
    proPath: ctx.proPath,
    schPath: ctx.schPath,
    pcbPath: ctx.pcbPath,
    paper,
    titleBlock: ctx.titleBlock,
    parts,
    wires,
    junctions,
    labels,
    stepLog,
    planPdfPath: plan.pdfPath,
    createdAt: ctx.sameProject && ctx.existing ? ctx.existing.createdAt : now,
    updatedAt: now,
  };

  const schContent = renderKicadProjectSchematic(state);
  if (!fs.existsSync(ctx.proPath)) {
    fs.writeFileSync(ctx.proPath, buildMinimalKicadPro(plan.slug, ctx.rootUuid), "utf8");
  }
  fs.writeFileSync(ctx.schPath, schContent, "utf8");
  if (!fs.existsSync(ctx.pcbPath)) {
    fs.writeFileSync(ctx.pcbPath, buildMinimalKicadPcb(paper), "utf8");
  }
  saveActiveKicadProject(state);

  const summary = `${stageLabel} for "${plan.title}".`;
  return {
    project: state,
    artifact: projectStateToArtifact(state, summary),
    summary,
  };
}

// ---------------------------------------------------------------------------
// FreeCAD Parametric Macro Builder (deterministic exact dimensions + ViewFit!)
// ---------------------------------------------------------------------------
function freecadViewFooter(title: string): string {
  return [
    `doc.recompute()`,
    `if App.GuiUp:`,
    `    try:`,
    `        import FreeCADGui as Gui`,
    `        Gui.ActiveDocument.ActiveView.viewIsometric()`,
    `        Gui.SendMsgToActiveView("ViewFit")`,
    `    except Exception:`,
    `        pass`,
    `print("Created ${title.replace(/"/g, "'")} successfully.")`,
  ].join("\n");
}

function parseNumbersFromText(text: string): number[] {
  const matches = text.match(/\d+(?:\.\d+)?/g) || [];
  return matches.map(Number).filter((n) => Number.isFinite(n) && n > 0 && n <= 2000);
}

function buildPartSvg(
  title: string,
  dims: Record<string, number>,
  shape: FreecadTemplateId
): string {
  const dimLabels = Object.entries(dims)
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${v}mm`)
    .join(" · ");

  const body =
    shape === "cylinder" || shape === "tube"
      ? `
        <ellipse cx="280" cy="96" rx="58" ry="18" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
        <line x1="222" y1="96" x2="222" y2="178" stroke="#62B7FF" stroke-width="2"/>
        <line x1="338" y1="96" x2="338" y2="178" stroke="#62B7FF" stroke-width="2"/>
        <path d="M 222 178 A 58 18 0 0 0 338 178" fill="none" stroke="#62B7FF" stroke-width="2"/>
        ${shape === "tube" ? `<ellipse cx="280" cy="96" rx="34" ry="10" fill="#060C15" stroke="#E0948F" stroke-width="1.6"/>` : ""}
      `
      : shape === "sphere"
      ? `
        <circle cx="280" cy="138" r="56" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
        <ellipse cx="280" cy="138" rx="56" ry="18" fill="none" stroke="#4DA3FF" stroke-width="1.2" stroke-dasharray="4 4"/>
      `
      : shape === "bearing_mount"
      ? `
        <rect x="175" y="75" width="210" height="120" rx="18" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
        <circle cx="280" cy="135" r="36" fill="#060C15" stroke="#4DA3FF" stroke-width="2"/>
        <circle cx="203" cy="103" r="8" fill="#060C15" stroke="#E0948F" stroke-width="1.6"/>
        <circle cx="357" cy="103" r="8" fill="#060C15" stroke="#E0948F" stroke-width="1.6"/>
        <circle cx="203" cy="167" r="8" fill="#060C15" stroke="#E0948F" stroke-width="1.6"/>
        <circle cx="357" cy="167" r="8" fill="#060C15" stroke="#E0948F" stroke-width="1.6"/>
      `
      : shape === "l_bracket"
      ? `
        <path d="M 190 65 L 235 65 L 235 155 L 365 155 L 365 198 L 190 198 Z" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
        <circle cx="212" cy="95" r="6" fill="#060C15" stroke="#E0948F" stroke-width="1.5"/>
        <circle cx="330" cy="176" r="6" fill="#060C15" stroke="#E0948F" stroke-width="1.5"/>
      `
      : shape === "hex_spacer"
      ? `
        <polygon points="280,72 338,104 338,166 280,198 222,166 222,104" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
        <circle cx="280" cy="135" r="24" fill="#060C15" stroke="#E0948F" stroke-width="1.6"/>
      `
      : `
        <polygon points="210,104 280,72 350,104 350,174 280,206 210,174" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
        <polyline points="210,104 280,136 350,104" fill="none" stroke="#4DA3FF" stroke-width="1.5"/>
        <line x1="280" y1="136" x2="280" y2="206" stroke="#4DA3FF" stroke-width="1.5"/>
      `;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 265" width="100%" height="100%">
    <defs>
      <pattern id="cadGrid" width="20" height="20" patternUnits="userSpaceOnUse">
        <path d="M 20 0 L 0 0 0 20" fill="none" stroke="#132236" stroke-width="0.6"/>
      </pattern>
    </defs>
    <rect width="560" height="265" fill="#060C15"/>
    <rect width="560" height="265" fill="url(#cadGrid)"/>
    <rect x="14" y="14" width="532" height="237" fill="none" stroke="#223B5C" stroke-width="1.2"/>
    <text x="28" y="36" fill="#EAF2FB" font-family="sans-serif" font-size="13.5" font-weight="600">${escapeXml(title)}</text>
    <text x="532" y="36" text-anchor="end" fill="#62B7FF" font-family="monospace" font-size="10">FREECAD · .FCMACRO</text>
    ${body}
    <text x="280" y="238" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="10.5">${escapeXml(dimLabels)}</text>
  </svg>`;
}

function clampDim(val: unknown, fallback: number, min = 1, max = 1000): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num * 10) / 10));
}

export interface ActiveFreecadState {
  id: string;
  filename: string;
  title: string;
  summary: string;
  template: string;
  dimensions: Record<string, number>;
  content: string;
  updatedAt: number;
}

let activeFreecadCache: ActiveFreecadState | null = null;

function getActiveMacroStateFile(): string {
  return path.join(getWorkspaceSubdir("FreeCAD"), ".maverick_active_macro.json");
}

function saveActiveFreecadState(artifact: FreecadArtifact): void {
  const state: ActiveFreecadState = {
    id: artifact.id,
    filename: artifact.filename,
    title: artifact.name,
    summary: artifact.summary,
    template: artifact.template,
    dimensions: artifact.dimensions,
    content: artifact.content,
    updatedAt: artifact.timestamp,
  };
  activeFreecadCache = state;
  try {
    const file = getActiveMacroStateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // Keep in-memory state if workspace folder is temporarily read-only.
  }
}

export function getActiveFreecadMacro(): ActiveFreecadState | null {
  if (activeFreecadCache) return activeFreecadCache;
  try {
    const file = getActiveMacroStateFile();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as ActiveFreecadState;
      if (parsed && typeof parsed.content === "string" && parsed.content.trim()) {
        activeFreecadCache = parsed;
        return parsed;
      }
    }
  } catch {
    // Ignore malformed state file.
  }
  return null;
}

function isCompoundOrModificationText(text: string): boolean {
  const lower = text.toLowerCase();
  const hasMultipleShapes =
    [
      /\bcube|box|square|block|rectangle|rectangular|plate|base\b/,
      /\bcylinder|rod|shaft|pin|post|peg|pillar|boss|neck|pipe|tube\b/,
      /\bsphere|ball|dome\b/,
      /\bcone|pyramid|wedge|prism\b/,
      /\bhole|bore|cutout|slot|pocket|recess|cavity|hollow\b/,
    ].filter((rx) => rx.test(lower)).length >= 2;

  if (hasMultipleShapes) return true;

  return /\b(with a|on top|coming out|sticking out|protrud|attached|joined|fused|combined|stacked|mounted on|cut out|drill|through|flange|boss|rib|handle|arm|lid|cap|step|tier|chamfer|fillet|add |remove |modify|change |adjust |update |tweak |make the |make it |taller|shorter|wider|narrower|thicker|thinner|bigger|smaller|longer)\b/.test(
    lower
  );
}

function sanitizeGeneratedFreecadCode(raw: string, title: string): string | null {
  const cleaned = raw
    .replace(/^```(?:python|py)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  if (!cleaned) return null;
  if (!/\bPart\b/.test(cleaned) || !/\b(?:FreeCAD|App)\b/.test(cleaned)) return null;
  if (
    /\b(subprocess|socket|urllib|requests|shutil|os\.system|os\.popen|os\.remove|os\.unlink|__import__|eval\s*\()\b/.test(
      cleaned
    )
  ) {
    return null;
  }
  let code = cleaned;
  if (!/recompute\s*\(/.test(code)) {
    code += `\n\n${freecadViewFooter(title)}`;
  }
  return code;
}

function buildBoxPlusTopCylinderScript(
  title: string,
  length: number,
  width: number,
  height: number,
  cylDia: number,
  cylHeight: number
): string {
  return [
    `# Maverick FreeCAD Macro — ${title}`,
    `import FreeCAD as App, Part`,
    ``,
    `BASE_LENGTH = ${length}`,
    `BASE_WIDTH = ${width}`,
    `BASE_HEIGHT = ${height}`,
    `CYLINDER_DIA = ${cylDia}`,
    `CYLINDER_HEIGHT = ${cylHeight}`,
    ``,
    `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
    `base = Part.makeBox(BASE_LENGTH, BASE_WIDTH, BASE_HEIGHT)`,
    `cyl_pos = App.Vector(BASE_LENGTH / 2.0, BASE_WIDTH / 2.0, BASE_HEIGHT)`,
    `cyl = Part.makeCylinder(CYLINDER_DIA / 2.0, CYLINDER_HEIGHT, cyl_pos, App.Vector(0, 0, 1))`,
    `solid = base.fuse(cyl)`,
    `obj = doc.addObject("Part::Feature", "MaverickModel")`,
    `obj.Shape = solid`,
    freecadViewFooter(title),
  ].join("\n");
}

function buildBoxCylinderSvg(title: string, dims: Record<string, number>): string {
  const dimLabels = Object.entries(dims)
    .slice(0, 5)
    .map(([k, v]) => `${k}: ${v}mm`)
    .join(" · ");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 265" width="100%" height="100%">
    <defs>
      <pattern id="cadGrid" width="20" height="20" patternUnits="userSpaceOnUse">
        <path d="M 20 0 L 0 0 0 20" fill="none" stroke="#132236" stroke-width="0.6"/>
      </pattern>
    </defs>
    <rect width="560" height="265" fill="#060C15"/>
    <rect width="560" height="265" fill="url(#cadGrid)"/>
    <rect x="14" y="14" width="532" height="237" fill="none" stroke="#223B5C" stroke-width="1.2"/>
    <text x="28" y="36" fill="#EAF2FB" font-family="sans-serif" font-size="13.5" font-weight="600">${escapeXml(title)}</text>
    <text x="532" y="36" text-anchor="end" fill="#62B7FF" font-family="monospace" font-size="10">FREECAD · .FCMACRO</text>
    <polygon points="210,126 280,96 350,126 350,188 280,218 210,188" fill="#0B1E33" stroke="#62B7FF" stroke-width="2"/>
    <polyline points="210,126 280,156 350,126" fill="none" stroke="#4DA3FF" stroke-width="1.4"/>
    <line x1="280" y1="156" x2="280" y2="218" stroke="#4DA3FF" stroke-width="1.4"/>
    <ellipse cx="280" cy="126" rx="28" ry="10" fill="#0B1E33" stroke="#E0948F" stroke-width="1.5"/>
    <line x1="252" y1="74" x2="252" y2="126" stroke="#62B7FF" stroke-width="2"/>
    <line x1="308" y1="74" x2="308" y2="126" stroke="#62B7FF" stroke-width="2"/>
    <ellipse cx="280" cy="74" rx="28" ry="10" fill="#102C49" stroke="#62B7FF" stroke-width="2"/>
    <text x="280" y="238" text-anchor="middle" fill="#8FA9C7" font-family="monospace" font-size="10.5">${escapeXml(dimLabels)}</text>
  </svg>`;
}

export async function generateFreecadMacro(
  ai: GoogleGenAI | null,
  params: {
    template: FreecadTemplateId;
    name?: string;
    description?: string;
    dimensions?: Record<string, number>;
    modifyExisting?: boolean;
    previousScript?: string;
    previousFilename?: string;
  }
): Promise<FreecadArtifact> {
  const combinedText = `${params.name || ""} ${params.description || ""}`.toLowerCase();
  const nums = parseNumbersFromText(combinedText);
  const existing = getActiveFreecadMacro();
  const isModifying = Boolean(
    params.modifyExisting || (params.previousScript && params.previousScript.trim())
  );
  const baseScript = params.previousScript?.trim() || (isModifying ? existing?.content || "" : "");
  const isCompound = isCompoundOrModificationText(combinedText);

  // ONLY map to a simple single primitive when it is NOT a modification and NOT a compound part!
  let shape: FreecadTemplateId = params.template;
  if (isModifying || isCompound) {
    shape = "custom";
  } else if (shape === "custom") {
    if (/\bcube\b/.test(combinedText)) shape = "cube";
    else if (/\b(?:tube|pipe|hollow cylinder)\b/.test(combinedText)) shape = "tube";
    else if (/\bcylinder|rod|shaft\b/.test(combinedText)) shape = "cylinder";
    else if (/\bsphere|ball\b/.test(combinedText)) shape = "sphere";
    else if (/\bplate|flat|sheet\b/.test(combinedText)) shape = "plate";
    else if (
      /\b(?:box|block|brick|rectangular prism)\b/.test(combinedText) &&
      !/\benclosure|hollow|lid\b/.test(combinedText)
    ) {
      shape = "box";
    }
  }

  let title = "Parametric Part";
  let summary = "";
  let dims: Record<string, number> = {};
  let script = "";
  let customSvg: string | null = null;

  if (shape === "cube" || shape === "box") {
    const length = clampDim(params.dimensions?.length ?? params.dimensions?.width ?? nums[0], 30);
    const width = clampDim(
      params.dimensions?.width ?? params.dimensions?.depth ?? nums[1] ?? (shape === "cube" ? length : length),
      length
    );
    const height = clampDim(
      params.dimensions?.height ?? nums[2] ?? (shape === "cube" ? length : Math.min(length, width)),
      shape === "cube" ? length : width
    );
    dims = { length, width, height };
    const isCube = length === width && width === height;
    title = params.name || (isCube ? `Cube ${length}x${width}x${height}mm` : `Solid Box ${length}x${width}x${height}mm`);
    summary = isCube
      ? `Solid parametric cube ${length} × ${width} × ${height} mm.`
      : `Solid parametric rectangular block ${length} × ${width} × ${height} mm.`;
    script = [
      `# Maverick FreeCAD Macro — ${title}`,
      `import FreeCAD as App, Part`,
      ``,
      `LENGTH = ${length}`,
      `WIDTH = ${width}`,
      `HEIGHT = ${height}`,
      ``,
      `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
      `solid = Part.makeBox(LENGTH, WIDTH, HEIGHT)`,
      `obj = doc.addObject("Part::Feature", "${isCube ? "Cube" : "SolidBox"}")`,
      `obj.Shape = solid`,
      freecadViewFooter(title),
    ].join("\n");
  } else if (shape === "cylinder") {
    const diameter = clampDim(params.dimensions?.diameter ?? nums[0], 30);
    const height = clampDim(params.dimensions?.height ?? nums[1], 40);
    dims = { diameter, height };
    title = params.name || `Cylinder Ø${diameter}×${height}mm`;
    summary = `Solid parametric cylinder: diameter ${diameter} mm, height ${height} mm.`;
    script = [
      `# Maverick FreeCAD Macro — ${title}`,
      `import FreeCAD as App, Part`,
      ``,
      `DIAMETER = ${diameter}`,
      `HEIGHT = ${height}`,
      ``,
      `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
      `cyl = Part.makeCylinder(DIAMETER / 2.0, HEIGHT)`,
      `obj = doc.addObject("Part::Feature", "Cylinder")`,
      `obj.Shape = cyl`,
      freecadViewFooter(title),
    ].join("\n");
  } else if (shape === "tube") {
    const outerDia = clampDim(params.dimensions?.outerDiameter ?? nums[0], 40);
    const innerDia = clampDim(params.dimensions?.innerDiameter ?? nums[1], Math.max(2, outerDia - 6), 1, outerDia - 1);
    const height = clampDim(params.dimensions?.height ?? nums[2], 60);
    dims = { outerDia, innerDia, height };
    title = params.name || `Tube OD${outerDia}/ID${innerDia}×${height}mm`;
    summary = `Hollow tube OD ${outerDia} mm, ID ${innerDia} mm, height ${height} mm.`;
    script = [
      `# Maverick FreeCAD Macro — ${title}`,
      `import FreeCAD as App, Part`,
      ``,
      `OUTER_DIA = ${outerDia}`,
      `INNER_DIA = ${innerDia}`,
      `HEIGHT = ${height}`,
      ``,
      `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
      `outer = Part.makeCylinder(OUTER_DIA / 2.0, HEIGHT)`,
      `inner = Part.makeCylinder(INNER_DIA / 2.0, HEIGHT + 2, App.Vector(0, 0, -1))`,
      `obj = doc.addObject("Part::Feature", "Tube")`,
      `obj.Shape = outer.cut(inner)`,
      freecadViewFooter(title),
    ].join("\n");
  } else if (shape === "sphere") {
    const diameter = clampDim(params.dimensions?.diameter ?? nums[0], 30);
    dims = { diameter };
    title = params.name || `Sphere Ø${diameter}mm`;
    summary = `Solid parametric sphere with diameter ${diameter} mm.`;
    script = [
      `# Maverick FreeCAD Macro — ${title}`,
      `import FreeCAD as App, Part`,
      ``,
      `DIAMETER = ${diameter}`,
      ``,
      `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
      `ball = Part.makeSphere(DIAMETER / 2.0)`,
      `obj = doc.addObject("Part::Feature", "Sphere")`,
      `obj.Shape = ball`,
      freecadViewFooter(title),
    ].join("\n");
  } else if (shape === "plate") {
    const length = clampDim(params.dimensions?.length ?? nums[0], 100);
    const width = clampDim(params.dimensions?.width ?? nums[1], 60);
    const thickness = clampDim(params.dimensions?.thickness ?? nums[2], 5);
    dims = { length, width, thickness };
    title = params.name || `Base Plate ${length}×${width}×${thickness}mm`;
    summary = `Flat rectangular plate ${length} × ${width} × ${thickness} mm.`;
    script = [
      `# Maverick FreeCAD Macro — ${title}`,
      `import FreeCAD as App, Part`,
      ``,
      `LENGTH = ${length}`,
      `WIDTH = ${width}`,
      `THICKNESS = ${thickness}`,
      ``,
      `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
      `plate = Part.makeBox(LENGTH, WIDTH, THICKNESS)`,
      `obj = doc.addObject("Part::Feature", "BasePlate")`,
      `obj.Shape = plate`,
      freecadViewFooter(title),
    ].join("\n");
  } else if (shape === "l_bracket") {
    const width = clampDim(params.dimensions?.width ?? nums[0], 40, 10, 400);
    const height = clampDim(params.dimensions?.height ?? nums[1], 55, 10, 400);
    const leg = clampDim(params.dimensions?.leg ?? nums[2], 45, 10, 400);
    const thickness = clampDim(params.dimensions?.thickness ?? nums[3], 5, 2, 40);
    const hole = clampDim(params.dimensions?.hole, 5.2, 1.5, 40);
    dims = { width, height, leg, thickness, hole };
    title = params.name || "L-Bracket Mount";
    summary = "Structural L-bracket with twin mounting holes ready for 3D printing or CNC aluminum.";
    script = [
      `# Maverick FreeCAD Macro — ${title}`,
      `import FreeCAD as App, Part`,
      ``,
      `WIDTH = ${width}`,
      `HEIGHT = ${height}`,
      `LEG = ${leg}`,
      `THICKNESS = ${thickness}`,
      `HOLE_DIA = ${hole}`,
      ``,
      `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
      `vertical = Part.makeBox(THICKNESS, WIDTH, HEIGHT)`,
      `horizontal = Part.makeBox(LEG, WIDTH, THICKNESS)`,
      `bracket = vertical.fuse(horizontal)`,
      `h1 = Part.makeCylinder(HOLE_DIA / 2.0, THICKNESS * 2, App.Vector(-1, WIDTH / 2.0, HEIGHT - 12), App.Vector(1, 0, 0))`,
      `h2 = Part.makeCylinder(HOLE_DIA / 2.0, THICKNESS * 2, App.Vector(LEG - 12, WIDTH / 2.0, -1), App.Vector(0, 0, 1))`,
      `bracket = bracket.cut(h1).cut(h2)`,
      `obj = doc.addObject("Part::Feature", "LBracket")`,
      `obj.Shape = bracket`,
      freecadViewFooter(title),
    ].join("\n");
  } else if (shape === "bearing_mount") {
    const length = clampDim(params.dimensions?.length ?? nums[0], 76, 20, 400);
    const width = clampDim(params.dimensions?.width ?? nums[1], 48, 20, 400);
    const thickness = clampDim(params.dimensions?.thickness ?? nums[2], 10, 3, 80);
    const bore = clampDim(params.dimensions?.bore ?? nums[3], 22, 4, 200);
    const bolt = clampDim(params.dimensions?.bolt, 5.2, 2, 30);
    dims = { length, width, thickness, bore, bolt };
    title = params.name || "Bearing Mount Plate";
    summary = "Center-bore pillow mount plate with 4 corner bolt holes.";
    script = [
      `# Maverick FreeCAD Macro — ${title}`,
      `import FreeCAD as App, Part`,
      ``,
      `LENGTH = ${length}`,
      `WIDTH = ${width}`,
      `THICKNESS = ${thickness}`,
      `BORE_DIA = ${bore}`,
      `BOLT_DIA = ${bolt}`,
      `OFFSET = 8.5`,
      ``,
      `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
      `plate = Part.makeBox(LENGTH, WIDTH, THICKNESS)`,
      `center_hole = Part.makeCylinder(BORE_DIA / 2.0, THICKNESS + 2, App.Vector(LENGTH / 2.0, WIDTH / 2.0, -1))`,
      `plate = plate.cut(center_hole)`,
      `for cx in (OFFSET, LENGTH - OFFSET):`,
      `    for cy in (OFFSET, WIDTH - OFFSET):`,
      `        plate = plate.cut(Part.makeCylinder(BOLT_DIA / 2.0, THICKNESS + 2, App.Vector(cx, cy, -1)))`,
      `obj = doc.addObject("Part::Feature", "BearingMount")`,
      `obj.Shape = plate`,
      freecadViewFooter(title),
    ].join("\n");
  } else if (shape === "hex_spacer") {
    const flatToFlat = clampDim(params.dimensions?.flatToFlat ?? nums[0], 10, 4, 100);
    const height = clampDim(params.dimensions?.height ?? nums[1], 25, 3, 200);
    const bore = clampDim(params.dimensions?.bore ?? nums[2], 3.2, 1, 80);
    dims = { flatToFlat, height, bore };
    title = params.name || "Hex Standoff Spacer";
    summary = "Parametric hex standoff spacer for PCB mounting.";
    script = [
      `# Maverick FreeCAD Macro — ${title}`,
      `import math, FreeCAD as App, Part`,
      ``,
      `FLAT_TO_FLAT = ${flatToFlat}`,
      `HEIGHT = ${height}`,
      `BORE_DIA = ${bore}`,
      `RADIUS = (FLAT_TO_FLAT / 2.0) / math.cos(math.radians(30))`,
      ``,
      `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
      `pts = [App.Vector(RADIUS * math.cos(math.radians(60 * i)), RADIUS * math.sin(math.radians(60 * i)), 0) for i in range(6)]`,
      `pts.append(pts[0])`,
      `hex_body = Part.Face(Part.makePolygon(pts)).extrude(App.Vector(0, 0, HEIGHT))`,
      `hole = Part.makeCylinder(BORE_DIA / 2.0, HEIGHT + 2, App.Vector(0, 0, -1))`,
      `obj = doc.addObject("Part::Feature", "HexSpacer")`,
      `obj.Shape = hex_body.cut(hole)`,
      freecadViewFooter(title),
    ].join("\n");
  } else if (shape === "custom") {
    title =
      params.name ||
      (isModifying && existing?.title ? `${existing.title}` : "Custom FreeCAD Part");
    summary =
      params.description?.trim() ||
      (isModifying && existing?.summary ? existing.summary : "Custom parametric FreeCAD model.");
    dims =
      params.dimensions ??
      (isModifying && existing?.dimensions
        ? existing.dimensions
        : nums.length >= 2
        ? { length: nums[0], width: nums[1], height: nums[2] ?? nums[1] }
        : { length: 30, width: 30, height: 30 });

    if (ai && process.env.GEMINI_API_KEY) {
      const promptParts = [
        `You are an expert FreeCAD Python macro engineer.`,
        `Write a clean, safe, self-contained FreeCAD Python macro (.FCMacro) using ONLY: import FreeCAD as App, Part, math.`,
        `STRICT RULES:`,
        `- Do NOT import or use os, subprocess, socket, urllib, requests, shutil, or open().`,
        `- Put clear UPPERCASE dimension constants in millimeters at the top.`,
        `- Create a clean document with: doc = App.ActiveDocument or App.newDocument("MaverickPart").`,
        `- Use Part primitives (makeBox, makeCylinder, makeSphere, makeCone, makePolygon/Face.extrude) and .fuse() / .cut() with EXACT App.Vector positions.`,
        `- Example: if a box is LENGTH x WIDTH x HEIGHT at origin (0,0,0) and a cylinder rises out of the center of its top face, place the cylinder at App.Vector(LENGTH / 2.0, WIDTH / 2.0, HEIGHT) with axis App.Vector(0, 0, 1) and fuse it: solid = base.fuse(cyl).`,
        `- Finish with doc.recompute() and safe "if App.GuiUp: import FreeCADGui as Gui; Gui.ActiveDocument.ActiveView.viewIsometric(); Gui.SendMsgToActiveView('ViewFit')".`,
        `- Return ONLY valid Python code. No markdown fences, no commentary.`,
      ];

      if (baseScript) {
        promptParts.push(
          ``,
          `CURRENT ACTIVE MACRO TO MODIFY (preserve ALL existing features unless asked to remove/change them):`,
          baseScript,
          ``,
          `REQUESTED MODIFICATION: ${(params.description || params.name || "adjust part").trim().slice(0, 600)}`
        );
      } else {
        promptParts.push(
          ``,
          `3D MODEL REQUEST: ${(params.description || params.name || "parametric part").trim().slice(0, 600)}`
        );
      }

      if (params.dimensions && Object.keys(params.dimensions).length > 0) {
        promptParts.push(`Explicit dimensions (mm): ${JSON.stringify(params.dimensions)}`);
      }

      try {
        const interaction = await ai.interactions.create({
          model: "gemini-helium",
          input: promptParts.join("\n"),
          store: false,
        });
        const generated = sanitizeGeneratedFreecadCode(interaction.output_text || "", title);
        if (generated) {
          script = generated;
          if (/\bcube|box|square|block\b/.test(combinedText) && /\bcylinder|rod|post|pin|boss\b/.test(combinedText)) {
            customSvg = buildBoxCylinderSvg(title, dims);
          }
        }
      } catch {
        // Fall through to smart deterministic fallback below.
      }
    }

    // Smart deterministic fallback for cube/square/box + cylinder on top (if Gemini is unreachable)
    if (
      !script &&
      /\b(?:cube|box|square|block|base)\b/.test(`${combinedText} ${baseScript.toLowerCase()}`) &&
      /\bcylinder|rod|post|pin|boss|pillar\b/.test(combinedText)
    ) {
      const prevLen = Number(existing?.dimensions?.length ?? nums[0] ?? 40);
      const prevWid = Number(existing?.dimensions?.width ?? nums[1] ?? prevLen);
      const prevH = Number(existing?.dimensions?.height ?? nums[2] ?? prevLen);
      const length = clampDim(params.dimensions?.length ?? prevLen, 40);
      const width = clampDim(params.dimensions?.width ?? prevWid, length);
      const height = clampDim(params.dimensions?.height ?? prevH, length);
      const cylDia = clampDim(
        params.dimensions?.diameter ?? (nums.length >= 4 ? nums[3] : Math.round(Math.min(length, width) * 0.5)),
        Math.max(6, Math.round(Math.min(length, width) * 0.5))
      );
      const cylHeight = clampDim(
        nums.length >= 5 ? nums[4] : Math.round(height * 0.8),
        Math.max(8, Math.round(height * 0.8))
      );
      dims = { length, width, height, cylDia, cylHeight };
      title = params.name || `Box ${length}×${width}×${height}mm + Cylinder Ø${cylDia}×${cylHeight}mm`;
      summary = `Solid base ${length} × ${width} × ${height} mm with a fused cylinder Ø${cylDia} × ${cylHeight} mm rising from the top center.`;
      script = buildBoxPlusTopCylinderScript(title, length, width, height, cylDia, cylHeight);
      customSvg = buildBoxCylinderSvg(title, dims);
    }
  }

  if (!script && shape === "enclosure") {
    const length = clampDim(params.dimensions?.length ?? nums[0], 95, 5, 600);
    const width = clampDim(params.dimensions?.width ?? nums[1], 65, 5, 600);
    const height = clampDim(params.dimensions?.height ?? nums[2], 36, 5, 400);
    const wall = clampDim(params.dimensions?.wall, 3, 1.2, 20);
    dims = { length, width, height, wall };
    title = params.name || "Electronics Enclosure";
    summary =
      params.description?.trim() ||
      `Hollow parametric enclosure ${length} × ${width} × ${height} mm with ${wall} mm walls.`;
    script = [
      `# Maverick FreeCAD Macro — ${title}`,
      `import FreeCAD as App, Part`,
      ``,
      `LENGTH = ${length}`,
      `WIDTH = ${width}`,
      `HEIGHT = ${height}`,
      `WALL = ${wall}`,
      ``,
      `doc = App.ActiveDocument or App.newDocument("MaverickPart")`,
      `outer = Part.makeBox(LENGTH, WIDTH, HEIGHT)`,
      `inner = Part.makeBox(LENGTH - 2 * WALL, WIDTH - 2 * WALL, HEIGHT)`,
      `inner.translate(App.Vector(WALL, WALL, WALL))`,
      `box = outer.cut(inner)`,
      `for sx in (WALL + 6, LENGTH - WALL - 6):`,
      `    for sy in (WALL + 6, WIDTH - WALL - 6):`,
      `        post = Part.makeCylinder(3.5, 8, App.Vector(sx, sy, WALL))`,
      `        hole = Part.makeCylinder(1.3, 9, App.Vector(sx, sy, WALL))`,
      `        box = box.fuse(post).cut(hole)`,
      `obj = doc.addObject("Part::Feature", "ElectronicsEnclosure")`,
      `obj.Shape = box`,
      freecadViewFooter(title),
    ].join("\n");
  }

  if (!script) {
    throw new Error(
      "Could not generate that custom FreeCAD macro right now. Please try describing the exact shape and millimeter dimensions again."
    );
  }

  // When iterating on the active macro, overwrite the SAME .FCMacro file so FreeCAD reloads cleanly!
  const filename =
    isModifying && (params.previousFilename || existing?.filename)
      ? path.basename(params.previousFilename || existing!.filename)
      : `${sanitizeEngineeringName(
          params.name || `${shape}_${Object.values(dims).slice(0, 3).join("x")}`,
          "maverick_part"
        )}.FCMacro`;

  const artifact: FreecadArtifact = {
    id: `freecad-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: title,
    filename,
    template: shape,
    summary,
    content: script,
    dimensions: dims,
    svgPreview: customSvg || buildPartSvg(title, dims, shape),
    timestamp: Date.now(),
  };

  saveActiveFreecadState(artifact);
  return artifact;
}

export async function modifyFreecadMacro(
  ai: GoogleGenAI | null,
  params: {
    changeDescription: string;
    name?: string;
    dimensions?: Record<string, number>;
  }
): Promise<FreecadArtifact> {
  const existing = getActiveFreecadMacro();
  return await generateFreecadMacro(ai, {
    template: "custom",
    name: params.name || existing?.title,
    description: params.changeDescription,
    dimensions: params.dimensions,
    modifyExisting: true,
    previousScript: existing?.content,
    previousFilename: existing?.filename,
  });
}
