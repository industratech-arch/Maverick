import fs from "node:fs";
import path from "node:path";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import type {
  DesignPlanNet,
  DesignPlanPart,
  DesignPlanPin,
  EngineeringDesignPlan,
  PlanPartRole,
} from "./designPlan.ts";

function safePdfText(raw: string): string {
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
      let token = w;
      while (token.length > 4 && font.widthOfTextAtSize(token, fontSize) > maxWidth) {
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
  while (clean.length > 3 && font.widthOfTextAtSize(`${clean}...`, fontSize) > maxWidth) {
    clean = clean.slice(0, -1);
  }
  return `${clean}...`;
}

function drawLine(
  page: PDFPage,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness = 1.1,
  color = rgb(0.08, 0.25, 0.48)
) {
  page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color });
}

function drawDot(page: PDFPage, x: number, y: number, r = 2.3, color = rgb(0.08, 0.25, 0.48)) {
  page.drawCircle({ x, y, size: r, color });
}

function drawGndSymbol(page: PDFPage, x: number, y: number, scale = 1) {
  const c = rgb(0.09, 0.42, 0.22);
  drawLine(page, x, y, x, y - 7 * scale, 1.1, c);
  drawLine(page, x - 7 * scale, y - 7 * scale, x + 7 * scale, y - 7 * scale, 1.4, c);
  drawLine(page, x - 4.5 * scale, y - 10 * scale, x + 4.5 * scale, y - 10 * scale, 1.1, c);
  drawLine(page, x - 2 * scale, y - 13 * scale, x + 2 * scale, y - 13 * scale, 0.9, c);
}

function drawPowerFlag(
  page: PDFPage,
  x: number,
  y: number,
  netName: string,
  fontBold: PDFFont
) {
  const c = rgb(0.75, 0.14, 0.14);
  drawLine(page, x, y, x, y + 8, 1.2, c);
  drawLine(page, x - 5, y + 8, x + 5, y + 8, 1.5, c);
  page.drawText(safePdfText(netName.slice(0, 12)), {
    x: x - Math.min(20, netName.length * 2.2),
    y: y + 10.5,
    size: 5.8,
    font: fontBold,
    color: c,
  });
}

function drawNetFlag(
  page: PDFPage,
  x: number,
  y: number,
  dir: "left" | "right",
  label: string,
  fontMono: PDFFont,
  color = rgb(0.08, 0.34, 0.62)
) {
  const clean = safePdfText(label.slice(0, 13));
  const tw = fontMono.widthOfTextAtSize(clean, 5.8);
  const bw = tw + 7;
  const bh = 9;
  const stub = 10;
  if (dir === "right") {
    drawLine(page, x, y, x + stub, y, 1.0, color);
    page.drawRectangle({
      x: x + stub,
      y: y - bh / 2,
      width: bw,
      height: bh,
      color: rgb(0.95, 0.98, 1),
      borderWidth: 0.7,
      borderColor: color,
    });
    page.drawText(clean, {
      x: x + stub + 3.5,
      y: y - 2.2,
      size: 5.8,
      font: fontMono,
      color,
    });
  } else {
    drawLine(page, x, y, x - stub, y, 1.0, color);
    page.drawRectangle({
      x: x - stub - bw,
      y: y - bh / 2,
      width: bw,
      height: bh,
      color: rgb(0.95, 0.98, 1),
      borderWidth: 0.7,
      borderColor: color,
    });
    page.drawText(clean, {
      x: x - stub - bw + 3.5,
      y: y - 2.2,
      size: 5.8,
      font: fontMono,
      color,
    });
  }
}

function isGndNetName(name: string): boolean {
  return /^(gnd|pgnd|agnd|dgnd|vss|0v|com)$/i.test(name.trim());
}

function isPowerNetName(name: string): boolean {
  return /^(\+|vcc|vdd|vin|vmot|vbus|vbat|5v|3v3|12v|24v|48v|100v)/i.test(name.trim()) &&
    !isGndNetName(name);
}

// ---------------------------------------------------------------------------
// Dedicated Buck Converter Vector Schematic Helpers (preserved crispness)
// ---------------------------------------------------------------------------
function drawCapV(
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
  drawLine(page, x, yTop, x, mid + 4, 1.2, col);
  drawLine(page, x - 9, mid + 4, x + 9, mid + 4, 1.8, col);
  drawLine(page, x - 9, mid - 4, x + 9, mid - 4, 1.8, col);
  drawLine(page, x, mid - 4, x, yBot, 1.2, col);
  if (polar) {
    page.drawText("+", {
      x: x - 12,
      y: mid + 6,
      size: 8,
      font: fontBold,
      color: rgb(0.75, 0.15, 0.12),
    });
  }
  page.drawText(safePdfText(ref), { x: x + 11, y: mid + 2, size: 7.5, font: fontBold, color: rgb(0.07, 0.12, 0.2) });
  page.drawText(safePdfText(val.slice(0, 11)), { x: x + 11, y: mid - 7, size: 6.5, font: fontReg, color: rgb(0.28, 0.36, 0.45) });
}

function drawResistorV(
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
  drawLine(page, x, yTop, x, mid + 13, 1.2, col);
  page.drawRectangle({
    x: x - 5,
    y: mid - 13,
    width: 10,
    height: 26,
    borderWidth: 1.2,
    borderColor: col,
    color: rgb(0.97, 0.98, 1),
  });
  drawLine(page, x, mid - 13, x, yBot, 1.2, col);
  page.drawText(safePdfText(ref), { x: x + 8, y: mid + 2, size: 7.5, font: fontBold, color: rgb(0.07, 0.12, 0.2) });
  page.drawText(safePdfText(val.slice(0, 10)), { x: x + 8, y: mid - 7, size: 6.5, font: fontReg, color: rgb(0.28, 0.36, 0.45) });
}

function drawDiodeV(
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
  drawLine(page, x, yTop, x, mid + 8, 1.2, col);
  drawLine(page, x, mid - 8, x, yBot, 1.2, col);
  if (pointUp) {
    drawLine(page, x - 8, mid + 8, x + 8, mid + 8, 1.8, col);
    drawLine(page, x - 8, mid - 7, x + 8, mid - 7, 1.2, col);
    drawLine(page, x - 8, mid - 7, x, mid + 8, 1.2, col);
    drawLine(page, x + 8, mid - 7, x, mid + 8, 1.2, col);
    if (isSchottky) {
      drawLine(page, x - 8, mid + 8, x - 8, mid + 4, 1.4, col);
      drawLine(page, x + 8, mid + 8, x + 8, mid + 11, 1.4, col);
    }
  } else {
    drawLine(page, x - 8, mid - 8, x + 8, mid - 8, 1.8, col);
    drawLine(page, x - 8, mid + 7, x + 8, mid + 7, 1.2, col);
    drawLine(page, x - 8, mid + 7, x, mid - 8, 1.2, col);
    drawLine(page, x + 8, mid + 7, x, mid - 8, 1.2, col);
    if (isLed) {
      const lc = rgb(0.1, 0.55, 0.25);
      drawLine(page, x + 10, mid + 2, x + 17, mid + 8, 1.0, lc);
      drawLine(page, x + 10, mid - 4, x + 17, mid + 2, 1.0, lc);
    }
  }
  const labelX = x + (isLed ? 20 : 12);
  page.drawText(safePdfText(ref), { x: labelX, y: mid + 2, size: 7.5, font: fontBold, color: rgb(0.07, 0.12, 0.2) });
  page.drawText(safePdfText(val.slice(0, 12)), { x: labelX, y: mid - 7, size: 6.5, font: fontReg, color: rgb(0.28, 0.36, 0.45) });
}

function drawInductorH(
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
  drawLine(page, x1, y, startCoil, y, 1.3, col);
  drawLine(page, startCoil + 48, y, x2, y, 1.3, col);
  for (let hump = 0; hump < 4; hump++) {
    const cx = startCoil + 6 + hump * 12;
    const r = 6;
    for (let s = 0; s < 8; s++) {
      const a1 = Math.PI - (s / 8) * Math.PI;
      const a2 = Math.PI - ((s + 1) / 8) * Math.PI;
      drawLine(page, cx + Math.cos(a1) * r, y + Math.sin(a1) * r, cx + Math.cos(a2) * r, y + Math.sin(a2) * r, 1.4, col);
    }
  }
  page.drawText(safePdfText(ref), { x: midX - 8, y: y + 12, size: 8, font: fontBold, color: rgb(0.07, 0.12, 0.2) });
  page.drawText(safePdfText(val), { x: midX - 16, y: y - 13, size: 7, font: fontReg, color: rgb(0.28, 0.36, 0.45) });
}

// ---------------------------------------------------------------------------
// Universal Real Vector Schematic Renderer (Page 2 for ANY Custom Circuit!)
// ---------------------------------------------------------------------------
interface PinAnchor {
  ref: string;
  pin: string;
  x: number;
  y: number;
  dir: "left" | "right" | "top" | "bottom";
  colIdx: number;
}

function getEffectivePins(part: DesignPlanPart, nets: DesignPlanNet[]): DesignPlanPin[] {
  if (part.pins && part.pins.length > 0) return part.pins;
  const found = new Map<string, string>();
  for (const n of nets) {
    for (const c of n.connections) {
      if (c.ref.toUpperCase() === part.ref.toUpperCase()) {
        found.set(c.pin, n.name);
      }
    }
  }
  const nums = Array.from(found.keys()).sort((a, b) => Number(a) - Number(b));
  if (nums.length === 0) {
    return [
      { num: "1", name: "1", side: "left" },
      { num: "2", name: "2", side: "right" },
    ];
  }
  return nums.map((num, idx) => ({
    num,
    name: found.get(num)?.slice(0, 10) || `P${num}`,
    side: idx < Math.ceil(nums.length / 2) ? "left" : "right",
  }));
}

function drawUniversalComponentSymbol(
  page: PDFPage,
  part: DesignPlanPart,
  cx: number,
  cy: number,
  colIdx: number,
  pins: DesignPlanPin[],
  fontBold: PDFFont,
  fontReg: PDFFont,
  fontMono: PDFFont,
  pinAnchors: Map<string, PinAnchor>
): void {
  const ref = part.ref.toUpperCase();
  const sym = (part.kicadSymbol || "").toLowerCase();
  const col = rgb(0.07, 0.24, 0.48);
  const labelCol = rgb(0.06, 0.14, 0.24);
  const valCol = rgb(0.26, 0.35, 0.46);

  const registerPin = (pinNum: string, x: number, y: number, dir: PinAnchor["dir"]) => {
    pinAnchors.set(`${ref}:${pinNum}`, { ref, pin: pinNum, x, y, dir, colIdx });
  };

  // 1) Mechanical Heatsink
  if (ref.startsWith("HS") || sym.includes("heatsink")) {
    const w = 44;
    const h = 24;
    page.drawRectangle({
      x: cx - w / 2,
      y: cy - h / 2,
      width: w,
      height: h,
      color: rgb(0.93, 0.95, 0.97),
      borderWidth: 1.0,
      borderColor: rgb(0.35, 0.42, 0.5),
    });
    for (let fx = cx - 16; fx <= cx + 16; fx += 8) {
      drawLine(page, fx, cy - h / 2, fx, cy + h / 2, 1.0, rgb(0.35, 0.42, 0.5));
    }
    page.drawText(safePdfText(`${ref} ${part.value.slice(0, 14)}`), {
      x: cx - 22,
      y: cy + h / 2 + 4,
      size: 6.5,
      font: fontBold,
      color: labelCol,
    });
    return;
  }

  // 2) Power MOSFET / BJT Transistor (Q*)
  if (ref.startsWith("Q") || sym.includes("mosfet") || sym.includes("transistor")) {
    const isMosfet = sym.includes("mosfet") || /irf|mosfet|fet|ao34|si23/i.test(`${part.name} ${part.partNumber}`);
    const r = 16;
    page.drawCircle({
      x: cx,
      y: cy,
      size: r,
      color: rgb(0.96, 0.985, 1),
      borderWidth: 1.2,
      borderColor: col,
    });
    if (isMosfet) {
      // Gate bar + channel bar + Drain (top) & Source (bottom)
      drawLine(page, cx - 24, cy, cx - 7, cy, 1.1, col);
      drawLine(page, cx - 7, cy - 8, cx - 7, cy + 8, 1.6, col);
      drawLine(page, cx - 3, cy - 9, cx - 3, cy + 9, 1.3, col);
      // Drain lead (top)
      drawLine(page, cx - 3, cy + 6, cx + 6, cy + 6, 1.1, col);
      drawLine(page, cx + 6, cy + 6, cx + 6, cy + 20, 1.1, col);
      // Source lead (bottom) + arrow
      drawLine(page, cx - 3, cy - 6, cx + 6, cy - 6, 1.1, col);
      drawLine(page, cx + 6, cy - 6, cx + 6, cy - 20, 1.1, col);
      drawLine(page, cx - 3, cy, cx + 6, cy, 1.0, col);
      drawLine(page, cx + 6, cy, cx + 6, cy - 6, 1.0, col);
      // Pin labels
      page.drawText("G", { x: cx - 22, y: cy + 3, size: 5.8, font: fontMono, color: col });
      page.drawText("D", { x: cx + 9, y: cy + 12, size: 5.8, font: fontMono, color: col });
      page.drawText("S", { x: cx + 9, y: cy - 16, size: 5.8, font: fontMono, color: col });
      const gPin = pins.find((p) => /^g/i.test(p.name))?.num || "1";
      const dPin = pins.find((p) => /^d/i.test(p.name))?.num || "2";
      const sPin = pins.find((p) => /^s/i.test(p.name))?.num || "3";
      registerPin(gPin, cx - 24, cy, "left");
      registerPin(dPin, cx + 6, cy + 20, "top");
      registerPin(sPin, cx + 6, cy - 20, "bottom");
    } else {
      // BJT NPN
      drawLine(page, cx - 24, cy, cx - 5, cy, 1.1, col);
      drawLine(page, cx - 5, cy - 9, cx - 5, cy + 9, 1.8, col);
      drawLine(page, cx - 5, cy + 4, cx + 6, cy + 14, 1.2, col);
      drawLine(page, cx + 6, cy + 14, cx + 6, cy + 20, 1.1, col);
      drawLine(page, cx - 5, cy - 4, cx + 6, cy - 14, 1.2, col);
      drawLine(page, cx + 6, cy - 14, cx + 6, cy - 20, 1.1, col);
      page.drawText("B", { x: cx - 22, y: cy + 3, size: 5.8, font: fontMono, color: col });
      page.drawText("C", { x: cx + 9, y: cy + 12, size: 5.8, font: fontMono, color: col });
      page.drawText("E", { x: cx + 9, y: cy - 16, size: 5.8, font: fontMono, color: col });
      const ePin = pins.find((p) => /^e/i.test(p.name))?.num || "1";
      const bPin = pins.find((p) => /^b/i.test(p.name))?.num || "2";
      const cPin = pins.find((p) => /^c/i.test(p.name))?.num || "3";
      registerPin(bPin, cx - 24, cy, "left");
      registerPin(cPin, cx + 6, cy + 20, "top");
      registerPin(ePin, cx + 6, cy - 20, "bottom");
    }
    page.drawText(safePdfText(ref), { x: cx + 18, y: cy + 3, size: 7.2, font: fontBold, color: labelCol });
    page.drawText(safePdfText(part.value.slice(0, 11)), { x: cx + 18, y: cy - 6, size: 6.0, font: fontReg, color: valCol });
    return;
  }

  // 3) Resistor (R*) — horizontal or vertical
  if (ref.startsWith("R")) {
    const horiz = pins.some((p) => p.side === "left" || p.side === "right");
    if (horiz) {
      drawLine(page, cx - 24, cy, cx - 12, cy, 1.1, col);
      page.drawRectangle({
        x: cx - 12,
        y: cy - 4.5,
        width: 24,
        height: 9,
        color: rgb(0.98, 0.99, 1),
        borderWidth: 1.1,
        borderColor: col,
      });
      drawLine(page, cx + 12, cy, cx + 24, cy, 1.1, col);
      page.drawText(safePdfText(`${ref} ${part.value.slice(0, 9)}`), {
        x: cx - 16,
        y: cy + 7.5,
        size: 6.4,
        font: fontBold,
        color: labelCol,
      });
      registerPin(pins[0]?.num || "1", cx - 24, cy, "left");
      registerPin(pins[1]?.num || "2", cx + 24, cy, "right");
    } else {
      drawLine(page, cx, cy + 20, cx, cy + 10, 1.1, col);
      page.drawRectangle({
        x: cx - 4.5,
        y: cy - 10,
        width: 9,
        height: 20,
        color: rgb(0.98, 0.99, 1),
        borderWidth: 1.1,
        borderColor: col,
      });
      drawLine(page, cx, cy - 10, cx, cy - 20, 1.1, col);
      page.drawText(safePdfText(ref), { x: cx + 7, y: cy + 2, size: 6.8, font: fontBold, color: labelCol });
      page.drawText(safePdfText(part.value.slice(0, 9)), { x: cx + 7, y: cy - 6, size: 5.8, font: fontReg, color: valCol });
      registerPin(pins[0]?.num || "1", cx, cy + 20, "top");
      registerPin(pins[1]?.num || "2", cx, cy - 20, "bottom");
    }
    return;
  }

  // 4) Capacitor (C*)
  if (ref.startsWith("C")) {
    const polar = sym.includes("polar") || /elec|uf/i.test(`${part.name} ${part.value}`);
    const horiz = pins.some((p) => p.side === "left" || p.side === "right") && !pins.some((p) => p.side === "top");
    if (horiz) {
      drawLine(page, cx - 20, cy, cx - 3, cy, 1.1, col);
      drawLine(page, cx - 3, cy - 8, cx - 3, cy + 8, 1.6, col);
      drawLine(page, cx + 3, cy - 8, cx + 3, cy + 8, 1.6, col);
      drawLine(page, cx + 3, cy, cx + 20, cy, 1.1, col);
      if (polar) page.drawText("+", { x: cx - 10, y: cy + 5, size: 7, font: fontBold, color: rgb(0.75, 0.14, 0.14) });
      page.drawText(safePdfText(`${ref} ${part.value.slice(0, 10)}`), { x: cx - 18, y: cy + 11, size: 6.3, font: fontBold, color: labelCol });
      registerPin(pins[0]?.num || "1", cx - 20, cy, "left");
      registerPin(pins[1]?.num || "2", cx + 20, cy, "right");
    } else {
      drawLine(page, cx, cy + 20, cx, cy + 3.5, 1.1, col);
      drawLine(page, cx - 8, cy + 3.5, cx + 8, cy + 3.5, 1.6, col);
      drawLine(page, cx - 8, cy - 3.5, cx + 8, cy - 3.5, 1.6, col);
      drawLine(page, cx, cy - 3.5, cx, cy - 20, 1.1, col);
      if (polar) page.drawText("+", { x: cx - 12, y: cy + 5, size: 7.5, font: fontBold, color: rgb(0.75, 0.14, 0.14) });
      page.drawText(safePdfText(ref), { x: cx + 10, y: cy + 2, size: 6.8, font: fontBold, color: labelCol });
      page.drawText(safePdfText(part.value.slice(0, 11)), { x: cx + 10, y: cy - 6, size: 5.8, font: fontReg, color: valCol });
      registerPin(pins[0]?.num || "1", cx, cy + 20, "top");
      registerPin(pins[1]?.num || "2", cx, cy - 20, "bottom");
    }
    return;
  }

  // 5) Fuse (F*)
  if (ref.startsWith("F")) {
    drawLine(page, cx - 24, cy, cx - 13, cy, 1.2, col);
    page.drawRectangle({
      x: cx - 13,
      y: cy - 5.5,
      width: 26,
      height: 11,
      color: rgb(1, 0.98, 0.94),
      borderWidth: 1.2,
      borderColor: rgb(0.7, 0.22, 0.12),
    });
    drawLine(page, cx - 13, cy, cx + 13, cy, 0.9, rgb(0.7, 0.22, 0.12));
    drawLine(page, cx + 13, cy, cx + 24, cy, 1.2, col);
    page.drawText(safePdfText(`${ref} ${part.value.slice(0, 10)}`), {
      x: cx - 18,
      y: cy + 9,
      size: 6.6,
      font: fontBold,
      color: labelCol,
    });
    registerPin(pins[0]?.num || "1", cx - 24, cy, "left");
    registerPin(pins[1]?.num || "2", cx + 24, cy, "right");
    return;
  }

  // 6) Diode / TVS / Schottky / LED (D*)
  if (ref.startsWith("D")) {
    const isLed = sym.includes("led") || /led/i.test(part.name);
    const horiz = pins.some((p) => p.side === "left" || p.side === "right");
    if (horiz) {
      drawLine(page, cx - 20, cy, cx - 6, cy, 1.1, col);
      drawLine(page, cx + 6, cy, cx + 20, cy, 1.1, col);
      // Triangle pointing right (A left -> K right)
      drawLine(page, cx - 6, cy - 6, cx - 6, cy + 6, 1.1, col);
      drawLine(page, cx - 6, cy + 6, cx + 6, cy, 1.1, col);
      drawLine(page, cx - 6, cy - 6, cx + 6, cy, 1.1, col);
      drawLine(page, cx + 6, cy - 6, cx + 6, cy + 6, 1.6, col);
      page.drawText(safePdfText(`${ref} ${part.value.slice(0, 9)}`), { x: cx - 16, y: cy + 9, size: 6.3, font: fontBold, color: labelCol });
      const kPin = pins.find((p) => /^k/i.test(p.name))?.num || "1";
      const aPin = pins.find((p) => /^a/i.test(p.name))?.num || "2";
      registerPin(aPin, cx - 20, cy, "left");
      registerPin(kPin, cx + 20, cy, "right");
    } else {
      drawDiodeV(page, cx, cy + 20, cy - 20, !isLed, ref, part.value, sym.includes("schottky"), isLed, fontBold, fontReg);
      const kPin = pins.find((p) => /^k/i.test(p.name))?.num || "1";
      const aPin = pins.find((p) => /^a/i.test(p.name))?.num || "2";
      if (!isLed) {
        registerPin(kPin, cx, cy + 20, "top");
        registerPin(aPin, cx, cy - 20, "bottom");
      } else {
        registerPin(aPin, cx, cy + 20, "top");
        registerPin(kPin, cx, cy - 20, "bottom");
      }
    }
    return;
  }

  // 7) Inductor (L*)
  if (ref.startsWith("L")) {
    drawInductorH(page, cx - 32, cx + 32, cy, ref, part.value, fontBold, fontReg);
    registerPin(pins[0]?.num || "1", cx - 32, cy, "left");
    registerPin(pins[1]?.num || "2", cx + 32, cy, "right");
    return;
  }

  // 8) Connectors (J*)
  if (ref.startsWith("J")) {
    const isOutput =
      part.role === "output_conn" ||
      colIdx >= 3 ||
      /out|armature|motor|spk|load|relay/i.test(`${part.name} ${part.purpose}`);
    const pinSide: "left" | "right" = isOutput ? "left" : "right";
    const rowH = Math.min(13, Math.max(9.5, 68 / Math.max(2, pins.length)));
    const boxH = Math.max(26, pins.length * rowH + 12);
    const boxW = 54;
    const x0 = cx - boxW / 2;
    const y0 = cy - boxH / 2;
    page.drawRectangle({
      x: x0,
      y: y0,
      width: boxW,
      height: boxH,
      color: isOutput ? rgb(0.95, 0.99, 0.96) : rgb(0.95, 0.97, 1),
      borderWidth: 1.3,
      borderColor: isOutput ? rgb(0.1, 0.48, 0.28) : col,
    });
    page.drawText(safePdfText(ref), {
      x: x0 + 4,
      y: y0 + boxH + 4,
      size: 7.4,
      font: fontBold,
      color: labelCol,
    });
    page.drawText(truncateText(part.value, fontReg, 6.0, 74), {
      x: x0 + 22,
      y: y0 + boxH + 4,
      size: 6.0,
      font: fontReg,
      color: valCol,
    });

    pins.forEach((pin, idx) => {
      const py = y0 + boxH - 9 - idx * rowH;
      const stubX = pinSide === "right" ? x0 + boxW + 10 : x0 - 10;
      const edgeX = pinSide === "right" ? x0 + boxW : x0;
      drawLine(page, edgeX, py, stubX, py, 1.1, col);
      page.drawCircle({ x: edgeX + (pinSide === "right" ? -4 : 4), y: py, size: 1.8, color: col });
      const label = truncateText(`${pin.num} ${pin.name}`, fontMono, 5.8, boxW - 12);
      page.drawText(label, {
        x: pinSide === "right" ? x0 + 4 : x0 + 9,
        y: py - 2.1,
        size: 5.8,
        font: fontMono,
        color: labelCol,
      });
      registerPin(pin.num, stubX, py, pinSide);
    });
    return;
  }

  // 9) Multi-Pin IC / Gate Driver / Relay / MCU / Regulator Box (U*, K*, Y*, SW*, etc.)
  const leftPins = pins.filter((p) => p.side === "left" || p.side === "bottom");
  const rightPins = pins.filter((p) => p.side === "right" || p.side === "top");
  // Balance pins cleanly if all defaulted to one side
  let lList = leftPins;
  let rList = rightPins;
  if (lList.length === 0 || rList.length === 0) {
    const mid = Math.ceil(pins.length / 2);
    lList = pins.slice(0, mid);
    rList = pins.slice(mid);
  }
  const maxSide = Math.max(lList.length, rList.length, 2);
  const pinPitch = Math.min(13, Math.max(9.5, 96 / maxSide));
  const boxH = Math.max(36, maxSide * pinPitch + 18);
  const boxW = maxSide >= 5 ? 92 : 78;
  const x0 = cx - boxW / 2;
  const y0 = cy - boxH / 2;

  page.drawRectangle({
    x: x0,
    y: y0,
    width: boxW,
    height: boxH,
    color: ref.startsWith("K") ? rgb(0.99, 0.97, 0.92) : rgb(0.93, 0.965, 1),
    borderWidth: 1.4,
    borderColor: ref.startsWith("K") ? rgb(0.55, 0.32, 0.06) : col,
  });
  page.drawText(safePdfText(ref), {
    x: x0 + 4,
    y: y0 + boxH + 4,
    size: 7.8,
    font: fontBold,
    color: labelCol,
  });
  page.drawText(truncateText(part.value || part.partNumber, fontBold, 6.4, boxW - 14), {
    x: x0 + 22,
    y: y0 + boxH + 4,
    size: 6.4,
    font: fontBold,
    color: rgb(0.08, 0.34, 0.58),
  });
  page.drawText(truncateText(part.package, fontReg, 5.6, boxW - 8), {
    x: x0 + 4,
    y: y0 + 3,
    size: 5.6,
    font: fontReg,
    color: valCol,
  });

  lList.forEach((pin, idx) => {
    const py = y0 + boxH - 12 - idx * pinPitch;
    drawLine(page, x0 - 10, py, x0, py, 1.1, col);
    page.drawText(truncateText(`${pin.num} ${pin.name}`, fontMono, 5.6, boxW / 2 - 4), {
      x: x0 + 3,
      y: py - 2,
      size: 5.6,
      font: fontMono,
      color: labelCol,
    });
    registerPin(pin.num, x0 - 10, py, "left");
  });

  rList.forEach((pin, idx) => {
    const py = y0 + boxH - 12 - idx * pinPitch;
    drawLine(page, x0 + boxW, py, x0 + boxW + 10, py, 1.1, col);
    const txt = truncateText(`${pin.name} ${pin.num}`, fontMono, 5.6, boxW / 2 - 4);
    const tw = fontMono.widthOfTextAtSize(txt, 5.6);
    page.drawText(txt, {
      x: x0 + boxW - tw - 3,
      y: py - 2,
      size: 5.6,
      font: fontMono,
      color: labelCol,
    });
    registerPin(pin.num, x0 + boxW + 10, py, "right");
  });
}

function drawUniversalSchematicSheet(
  page: PDFPage,
  plan: EngineeringDesignPlan,
  W: number,
  H: number,
  fontBold: PDFFont,
  fontReg: PDFFont,
  fontMono: PDFFont
): void {
  const powerCol = rgb(0.76, 0.14, 0.14);
  const gndCol = rgb(0.09, 0.42, 0.22);
  const sigPalette = [
    rgb(0.08, 0.3, 0.62),
    rgb(0.55, 0.26, 0.04),
    rgb(0.42, 0.14, 0.56),
    rgb(0.06, 0.44, 0.46),
  ];

  // Top Power Bus Rail & Bottom Ground Bus Rail
  const yPowerTop = 500;
  const yPowerAux = 484;
  const yGndBus = 148;

  const powerNets = plan.nets.filter((n) => isPowerNetName(n.name));
  const primaryPowerNet =
    powerNets.find((n) => /prot|vmot|vbus|vin|vcc/i.test(n.name) && !/raw/i.test(n.name)) ||
    powerNets[0];
  const auxPowerNet = powerNets.find((n) => n !== primaryPowerNet && /12v|5v|3v3|drv/i.test(n.name));

  // Draw top primary power bus
  drawLine(page, 42, yPowerTop, W - 42, yPowerTop, 1.8, powerCol);
  page.drawText(safePdfText(primaryPowerNet ? `${primaryPowerNet.name} POWER BUS` : "+VCC POWER BUS"), {
    x: 48,
    y: yPowerTop + 5,
    size: 7.4,
    font: fontBold,
    color: powerCol,
  });

  if (auxPowerNet) {
    drawLine(page, 180, yPowerAux, W - 180, yPowerAux, 1.3, rgb(0.82, 0.36, 0.06));
    page.drawText(safePdfText(`${auxPowerNet.name} AUX RAIL`), {
      x: 186,
      y: yPowerAux + 4,
      size: 6.6,
      font: fontBold,
      color: rgb(0.82, 0.36, 0.06),
    });
  }

  // Draw bottom common GND bus
  drawLine(page, 42, yGndBus, W - 42, yGndBus, 1.8, gndCol);
  drawGndSymbol(page, 420, yGndBus, 1.0);
  page.drawText("COMMON GND BUS", {
    x: 432,
    y: yGndBus - 11,
    size: 7.2,
    font: fontBold,
    color: gndCol,
  });

  // Classify parts into 4 crisp schematic flow columns (Left -> Right):
  // Col 0: Inputs, Triggers, Bus Protection (J1, J2, F1, D1, C1, C2)
  // Col 1: Signal Conditioning, Gate Drivers, Core Logic ICs (R5-R7, U1, U2, D2, D3, C3, C4)
  // Col 2: Power Stage / Gate Resistors / MOSFETs / Switching / Couplers (R1-R4, Q1-Q4, L1, K1)
  // Col 3: Output Stage, Armature/Load Connectors, Heatsinks (J3, J4, HS1, output caps)
  const col0: DesignPlanPart[] = [];
  const col1: DesignPlanPart[] = [];
  const col2: DesignPlanPart[] = [];
  const col3: DesignPlanPart[] = [];

  for (const part of plan.parts) {
    const ref = part.ref.toUpperCase();
    const txt = `${part.name} ${part.purpose}`.toLowerCase();
    if (
      part.role === "output_conn" ||
      ref.startsWith("HS") ||
      (ref.startsWith("J") && /out|armature|motor|spk|load|relay|fan/i.test(txt))
    ) {
      col3.push(part);
    } else if (
      part.role === "input_conn" ||
      part.role === "fuse" ||
      part.role === "tvs" ||
      part.role === "input_cap_bulk" ||
      part.role === "input_cap_ceramic" ||
      ref.startsWith("J")
    ) {
      col0.push(part);
    } else if (ref.startsWith("Q") || ref.startsWith("K") || ref.startsWith("L")) {
      col2.push(part);
    } else if (ref.startsWith("U") || ref.startsWith("Y")) {
      col1.push(part);
    } else if (/gate|zobel|output|armature|led/i.test(txt)) {
      col2.push(part);
    } else {
      col1.push(part);
    }
  }

  // Rebalance if col2 is empty and col1 is overloaded
  if (col2.length === 0 && col1.length > 4) {
    const move = col1.splice(Math.ceil(col1.length / 2));
    col2.push(...move);
  }

  const cols = [col0, col1, col2, col3];
  const colCenters = [110, 305, 535, 735];
  const stageTitles = [
    "STAGE 1: INPUT / TRIGGERS / BUS",
    "STAGE 2: CONTROL / GATE DRIVERS",
    "STAGE 3: POWER SWITCHING / BRIDGE",
    "STAGE 4: LOAD / ARMATURE / COOLING",
  ];

  // Subtle column zone dividers
  for (let i = 0; i < 4; i++) {
    page.drawText(stageTitles[i], {
      x: colCenters[i] - 66,
      y: yPowerTop + 16,
      size: 6.2,
      font: fontBold,
      color: rgb(0.32, 0.44, 0.58),
    });
    if (i > 0) {
      const divX = (colCenters[i - 1] + colCenters[i]) / 2;
      drawLine(page, divX, yGndBus + 4, divX, yPowerTop - 4, 0.4, rgb(0.86, 0.9, 0.94));
    }
  }

  const pinAnchors = new Map<string, PinAnchor>();
  const topSlotY = yPowerAux - 34;
  const botSlotY = yGndBus + 36;
  const usableH = topSlotY - botSlotY;

  cols.forEach((items, colIdx) => {
    const n = items.length;
    if (n === 0) return;
    // If a column has >5 items, lay out in 2 neat sub-columns so symbols NEVER overlap!
    const useTwoSubCols = n > 5;
    const subColOffset = colIdx === 1 || colIdx === 2 ? 52 : 38;

    items.forEach((part, idx) => {
      let cx = colCenters[colIdx];
      let cy = (topSlotY + botSlotY) / 2;
      if (useTwoSubCols) {
        const subCol = idx % 2;
        const row = Math.floor(idx / 2);
        const totalRows = Math.ceil(n / 2);
        cx = colCenters[colIdx] + (subCol === 0 ? -subColOffset : subColOffset);
        const step = totalRows > 1 ? usableH / (totalRows - 1) : 0;
        cy = totalRows === 1 ? (topSlotY + botSlotY) / 2 : topSlotY - row * step;
      } else {
        const step = n > 1 ? usableH / (n - 1) : 0;
        cy = n === 1 ? (topSlotY + botSlotY) / 2 : topSlotY - idx * step;
      }

      const pins = getEffectivePins(part, plan.nets);
      drawUniversalComponentSymbol(
        page,
        part,
        cx,
        cy,
        colIdx,
        pins,
        fontBold,
        fontReg,
        fontMono,
        pinAnchors
      );
    });
  });

  // Wire up EVERY net cleanly (Power flags/drops, GND symbols, and Orthogonal Point-to-Point Signal Wires!)
  let channelLane = 0;
  let sigIdx = 0;

  for (const net of plan.nets) {
    const anchors: PinAnchor[] = [];
    for (const c of net.connections) {
      const a = pinAnchors.get(`${c.ref.toUpperCase()}:${c.pin}`);
      if (a) anchors.push(a);
    }
    if (anchors.length === 0) continue;

    if (isGndNetName(net.name)) {
      // Every GND pin gets a crisp green ground drop / triangle symbol (cleanest zero-spaghetti schematic standard!)
      for (const a of anchors) {
        if (a.y - yGndBus <= 44) {
          drawLine(page, a.x, a.y, a.x, yGndBus, 1.0, gndCol);
          drawDot(page, a.x, yGndBus, 2.0, gndCol);
        } else {
          drawGndSymbol(page, a.x, a.y, 0.85);
        }
      }
      continue;
    }

    if (isPowerNetName(net.name)) {
      const isPrimary = primaryPowerNet && net.name === primaryPowerNet.name;
      const isAux = auxPowerNet && net.name === auxPowerNet.name;
      const railY = isPrimary ? yPowerTop : isAux ? yPowerAux : null;
      const col = isAux ? rgb(0.82, 0.36, 0.06) : powerCol;

      for (const a of anchors) {
        if (railY != null && railY - a.y <= 52) {
          drawLine(page, a.x, a.y, a.x, railY, 1.1, col);
          drawDot(page, a.x, railY, 2.0, col);
        } else {
          drawPowerFlag(page, a.x, a.y, net.name, fontBold);
        }
      }
      continue;
    }

    // Signal / Gate / Armature / Feedback Net
    const sigCol = sigPalette[sigIdx % sigPalette.length];
    sigIdx += 1;

    // For 2-pin or 3-pin nets connecting adjacent columns or close vertical neighbors, draw REAL ORTHOGONAL WIRES!
    if (anchors.length === 2) {
      const [p1, p2] = anchors;
      const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y);
      if (dist <= 270) {
        const midX = (p1.x + p2.x) / 2 + ((channelLane % 5) - 2) * 5;
        channelLane += 1;
        drawLine(page, p1.x, p1.y, midX, p1.y, 1.15, sigCol);
        drawLine(page, midX, p1.y, midX, p2.y, 1.15, sigCol);
        drawLine(page, midX, p2.y, p2.x, p2.y, 1.15, sigCol);
        drawDot(page, p1.x, p1.y, 1.7, sigCol);
        drawDot(page, p2.x, p2.y, 1.7, sigCol);
        // Net label near midpoint
        const lx = Math.min(p1.x, p2.x) + Math.abs(p1.x - p2.x) * 0.25;
        const ly = p1.y + 3.5;
        page.drawText(safePdfText(net.name.slice(0, 12)), {
          x: lx,
          y: ly,
          size: 5.8,
          font: fontBold,
          color: sigCol,
        });
        continue;
      }
    }

    // For multi-pin or long-span nets (e.g. ON_5V, ARM_POS, ARM_NEG, VB_A), wire close pairs AND place crisp net flag badges!
    const sorted = [...anchors].sort((a, b) => a.x - b.x || b.y - a.y);
    for (let i = 0; i < sorted.length; i++) {
      const cur = sorted[i];
      const next = sorted[i + 1];
      if (next && Math.hypot(cur.x - next.x, cur.y - next.y) <= 175) {
        const midX = (cur.x + next.x) / 2 + ((channelLane % 4) - 1.5) * 4;
        channelLane += 1;
        drawLine(page, cur.x, cur.y, midX, cur.y, 1.15, sigCol);
        drawLine(page, midX, cur.y, midX, next.y, 1.15, sigCol);
        drawLine(page, midX, next.y, next.x, next.y, 1.15, sigCol);
        drawDot(page, cur.x, cur.y, 1.8, sigCol);
        drawDot(page, next.x, next.y, 1.8, sigCol);
      }
      const flagDir: "left" | "right" = cur.dir === "left" ? "left" : "right";
      drawNetFlag(page, cur.x, cur.y, flagDir, net.name, fontMono, sigCol);
    }
  }
}

// ---------------------------------------------------------------------------
// Main 3+ Page Engineering Design Plan PDF Generator
// ---------------------------------------------------------------------------
export async function generateDesignPlanPdfDocument(
  plan: EngineeringDesignPlan
): Promise<string> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(`${plan.title} — Engineering Design Plan`);
  pdfDoc.setAuthor("Maverick Engineering Assistant");

  const fontReg = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);

  const W = 842; // A4 Landscape width (pt)
  const H = 595; // A4 Landscape height (pt)
  const isCustomPlan =
    plan.circuitKind === "custom_circuit" || !plan.parts.some((p) => p.role === "buck_ic");

  // Calculate total pages up front (Page 1: Specs/Gate/Calcs/Thermal, Page 2: Wired Schematic, Page 3+: Full BOM + Netlist + Questions)
  const partsPerBomPage = 18;
  const bomPageCount = Math.max(1, Math.ceil(plan.parts.length / partsPerBomPage));
  const totalPages = 2 + bomPageCount;

  // =========================================================================
  // PAGE 1: BRIEF, ZERO-ASSUMPTIONS CHECKLIST, CALCULATIONS & THERMAL ANALYSIS
  // =========================================================================
  const p1 = pdfDoc.addPage([W, H]);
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
  p1.drawText(truncateText(plan.title.toUpperCase(), fontBold, 15.5, W - 230), {
    x: 32,
    y: H - 42,
    size: 15.5,
    font: fontBold,
    color: rgb(0.95, 0.98, 1),
  });
  p1.drawText(
    truncateText(
      `ENGINEERING DESIGN PLAN  |  ${plan.topology}  |  REV ${plan.revision}  |  ${new Date(plan.updatedAt).toISOString().slice(0, 10)}  |  PAGE 1/${totalPages}`,
      fontMono,
      8.2,
      W - 220
    ),
    { x: 32, y: H - 60, size: 8.2, font: fontMono, color: rgb(0.56, 0.82, 0.97) }
  );

  const gate = plan.planningGate;
  const statusLabel =
    plan.status === "approved"
      ? "CLEARED FOR KICAD"
      : plan.status === "built_in_kicad"
      ? "BUILT IN KICAD"
      : `DRAFT (${gate ? `${gate.confirmedCount}/${gate.totalCount}` : "REVIEW"})`;
  const statusColor = plan.status === "draft" ? rgb(0.84, 0.52, 0.08) : rgb(0.08, 0.55, 0.34);
  p1.drawRectangle({ x: W - 186, y: H - 56, width: 154, height: 22, color: statusColor });
  p1.drawText(statusLabel, { x: W - 176, y: H - 48, size: 8, font: fontBold, color: rgb(1, 1, 1) });

  // Summary Banner
  let y = H - 88;
  p1.drawRectangle({
    x: 28,
    y: y - 30,
    width: W - 56,
    height: 36,
    color: rgb(0.92, 0.95, 0.99),
    borderWidth: 0.7,
    borderColor: rgb(0.72, 0.82, 0.92),
  });
  p1.drawText(truncateText(plan.summary, fontBold, 8.2, W - 76), {
    x: 36,
    y: y - 8,
    size: 8.2,
    font: fontBold,
    color: rgb(0.07, 0.18, 0.34),
  });
  p1.drawText(
    truncateText(
      `Parts: ${plan.parts.length}  |  Nets: ${plan.nets.length}  |  See Page 2 for Theoretical Schematic Diagram & Page 3 for Complete Parts List`,
      fontReg,
      7.6,
      W - 76
    ),
    { x: 36, y: y - 22, size: 7.6, font: fontReg, color: rgb(0.24, 0.34, 0.46) }
  );

  // Section 1: Zero-Assumptions Parameter Clarification Checklist (2 columns x 3 rows)
  y -= 46;
  p1.drawText(
    `1. DESIGN PARAMETERS CHECKLIST (ZERO-ASSUMPTIONS GATE — ${gate ? `${gate.confirmedCount}/${gate.totalCount} CONFIRMED` : "IN REVIEW"})`,
    { x: 28, y, size: 9.2, font: fontBold, color: rgb(0.07, 0.2, 0.38) }
  );
  y -= 10;

  const paramsList = gate?.parameters ?? [];
  const cardW = (W - 66) / 2;
  const cardH = 31;
  for (let i = 0; i < paramsList.length; i++) {
    const item = paramsList[i];
    const col = i % 2;
    const row = Math.floor(i / 2);
    const cx = 28 + col * (cardW + 10);
    const cy = y - (row + 1) * (cardH + 5);
    const isOk = item.status === "confirmed";
    p1.drawRectangle({
      x: cx,
      y: cy,
      width: cardW,
      height: cardH,
      color: isOk ? rgb(0.94, 0.99, 0.95) : rgb(1, 0.98, 0.93),
      borderWidth: 0.8,
      borderColor: isOk ? rgb(0.16, 0.58, 0.34) : rgb(0.84, 0.56, 0.12),
    });
    // Badge
    p1.drawRectangle({
      x: cx + 6,
      y: cy + 16,
      width: 62,
      height: 11,
      color: isOk ? rgb(0.12, 0.52, 0.3) : rgb(0.82, 0.48, 0.06),
    });
    p1.drawText(isOk ? "CONFIRMED" : "ASK USER", {
      x: cx + 11,
      y: cy + 19,
      size: 6.4,
      font: fontBold,
      color: rgb(1, 1, 1),
    });
    p1.drawText(truncateText(item.label, fontBold, 7.6, cardW - 80), {
      x: cx + 74,
      y: cy + 19,
      size: 7.6,
      font: fontBold,
      color: rgb(0.08, 0.14, 0.24),
    });
    p1.drawText(truncateText(item.value, fontReg, 7.2, cardW - 14), {
      x: cx + 8,
      y: cy + 5,
      size: 7.2,
      font: fontReg,
      color: isOk ? rgb(0.1, 0.32, 0.2) : rgb(0.55, 0.3, 0.04),
    });
  }
  y -= Math.ceil(paramsList.length / 2) * (cardH + 5) + 14;

  // Section 2: Engineering Calculations & Voltage/Current Derating Table
  p1.drawText("2. ENGINEERING CALCULATIONS & DERATING MARGINS", {
    x: 28,
    y,
    size: 9.2,
    font: fontBold,
    color: rgb(0.07, 0.2, 0.38),
  });
  y -= 14;
  p1.drawRectangle({ x: 28, y: y - 4, width: W - 56, height: 15, color: rgb(0.11, 0.24, 0.42) });
  p1.drawText("PARAMETER", { x: 34, y, size: 7.3, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("FORMULA / BASIS", { x: 175, y, size: 7.3, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("CALCULATED / SELECTED", { x: 425, y, size: 7.3, font: fontBold, color: rgb(1, 1, 1) });
  p1.drawText("SAFETY & DERATING MARGIN", { x: 600, y, size: 7.3, font: fontBold, color: rgb(1, 1, 1) });
  y -= 15;

  plan.calculations.slice(0, 6).forEach((calc, idx) => {
    if (idx % 2 === 1) {
      p1.drawRectangle({ x: 28, y: y - 3, width: W - 56, height: 14, color: rgb(0.95, 0.97, 0.995) });
    }
    p1.drawText(truncateText(calc.label, fontBold, 7.4, 136), { x: 34, y, size: 7.4, font: fontBold, color: rgb(0.1, 0.16, 0.24) });
    p1.drawText(truncateText(calc.formula, fontReg, 7.1, 244), { x: 175, y, size: 7.1, font: fontReg, color: rgb(0.24, 0.3, 0.38) });
    p1.drawText(truncateText(calc.result, fontBold, 7.2, 168), { x: 425, y, size: 7.2, font: fontBold, color: rgb(0.06, 0.34, 0.22) });
    p1.drawText(truncateText(calc.marginNote, fontReg, 7.1, 208), { x: 600, y, size: 7.1, font: fontReg, color: rgb(0.24, 0.3, 0.38) });
    y -= 14;
  });

  // Section 3: Dedicated Thermal Dissipation, Heatsink Sizing & Forced Cooling Analysis
  const th = plan.thermalAnalysis;
  const thBoxTop = Math.min(y - 8, 174);
  const thBoxH = Math.max(118, thBoxTop - 30);
  const isHot =
    th?.coolingMethod === "forced_air_fan_required" || th?.coolingMethod === "large_heatsink_or_fan";
  p1.drawRectangle({
    x: 28,
    y: 30,
    width: W - 56,
    height: thBoxH,
    color: isHot ? rgb(1, 0.96, 0.94) : rgb(0.94, 0.98, 0.99),
    borderWidth: 1.1,
    borderColor: isHot ? rgb(0.76, 0.22, 0.12) : rgb(0.12, 0.44, 0.58),
  });
  p1.drawRectangle({
    x: 28,
    y: 30 + thBoxH - 18,
    width: W - 56,
    height: 18,
    color: isHot ? rgb(0.72, 0.18, 0.1) : rgb(0.1, 0.36, 0.5),
  });
  p1.drawText("3. THERMAL DISSIPATION, HEATSINK SIZING & COOLING ANALYSIS", {
    x: 36,
    y: 30 + thBoxH - 12.5,
    size: 8.4,
    font: fontBold,
    color: rgb(1, 1, 1),
  });

  if (th) {
    let ty = 30 + thBoxH - 32;
    const coolingBadge =
      th.coolingMethod === "forced_air_fan_required"
        ? "FORCED-AIR FAN + HEATSINK REQUIRED"
        : th.coolingMethod === "large_heatsink_or_fan"
        ? "EXTRUDED HEATSINK OR 40mm FAN"
        : th.coolingMethod === "passive_mounted_heatsink"
        ? "PASSIVE BOARD-MOUNTED HEATSINK"
        : "PCB COPPER POUR (NATURAL CONVECTION)";

    p1.drawText(
      safePdfText(
        `EST. HEAT LOAD: ~${th.estimatedPowerLossW.toFixed(2)} W   |   UNCOOLED dT: +${th.tempRiseNoHeatsinkC} degC (at ${th.ambientTempC} degC ambient)   |   REQ. HEATSINK Rth: ${
          th.requiredHeatsinkRthCPerW != null ? `<= ${th.requiredHeatsinkRthCPerW} degC/W` : "N/A (low heat)"
        }`
      ),
      { x: 38, y: ty, size: 8.2, font: fontBold, color: isHot ? rgb(0.62, 0.12, 0.08) : rgb(0.06, 0.26, 0.38) }
    );
    ty -= 15;
    p1.drawText(safePdfText(`COOLING VERDICT: ${coolingBadge}`), {
      x: 38,
      y: ty,
      size: 8.0,
      font: fontBold,
      color: rgb(0.08, 0.16, 0.24),
    });
    ty -= 14;
    p1.drawText(truncateText(`RECOMMENDED HEATSINK / COOLING: ${th.recommendedHeatsinkSizeMm}`, fontReg, 7.6, W - 76), {
      x: 38,
      y: ty,
      size: 7.6,
      font: fontReg,
      color: rgb(0.18, 0.24, 0.32),
    });
    ty -= 13;
    p1.drawText(truncateText(`PRIMARY HEAT SOURCES: ${th.hotComponents.join(", ")}`, fontReg, 7.5, W - 76), {
      x: 38,
      y: ty,
      size: 7.5,
      font: fontReg,
      color: rgb(0.22, 0.28, 0.36),
    });
    ty -= 13;
    for (const note of th.notes.slice(0, 3)) {
      if (ty < 36) break;
      p1.drawText(truncateText(`- ${note}`, fontReg, 7.2, W - 76), {
        x: 42,
        y: ty,
        size: 7.2,
        font: fontReg,
        color: rgb(0.25, 0.3, 0.38),
      });
      ty -= 11.5;
    }
  }

  // =========================================================================
  // PAGE 2: REAL WIRED THEORETICAL CIRCUIT SCHEMATIC DIAGRAM
  // =========================================================================
  const p2 = pdfDoc.addPage([W, H]);
  p2.drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(0.995, 0.998, 1) });
  p2.drawRectangle({ x: 16, y: 16, width: W - 32, height: H - 32, borderWidth: 1.5, borderColor: rgb(0.1, 0.24, 0.42) });
  p2.drawRectangle({ x: 26, y: 26, width: W - 52, height: H - 52, borderWidth: 1.0, borderColor: rgb(0.14, 0.36, 0.6) });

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

  p2.drawText(truncateText(`THEORETICAL CIRCUIT SCHEMATIC: ${plan.title}`, fontBold, 10.8, W - 80), {
    x: 42,
    y: H - 44,
    size: 10.8,
    font: fontBold,
    color: rgb(0.08, 0.2, 0.38),
  });
  p2.drawText(
    safePdfText(
      `Inspect all symbols, power rails, signal paths, and gate/control wiring below BEFORE Maverick builds in KiCad.`
    ),
    { x: 42, y: H - 56, size: 7.4, font: fontReg, color: rgb(0.32, 0.42, 0.54) }
  );

  if (isCustomPlan) {
    drawUniversalSchematicSheet(p2, plan, W, H, fontBold, fontReg, fontMono);
  } else {
    // Classic Buck Converter Crisp Vector Schematic
    const byRole = (r: PlanPartRole) => plan.parts.find((p) => p.role === r);
    const yTopRail = 418;
    const yGndRail = 220;
    const wireCol = rgb(0.08, 0.28, 0.54);
    const powerCol = rgb(0.75, 0.14, 0.14);

    const j1 = byRole("input_conn");
    p2.drawRectangle({ x: 48, y: 356, width: 48, height: 78, borderWidth: 1.4, borderColor: wireCol, color: rgb(0.94, 0.97, 1) });
    p2.drawText(safePdfText(j1?.ref || "J1"), { x: 64, y: 404, size: 9, font: fontBold, color: rgb(0.06, 0.14, 0.26) });
    p2.drawText(safePdfText(`${plan.specs.inputVoltageMinV ?? 8}-${plan.specs.inputVoltageMaxV ?? 30}V`), { x: 53, y: 390, size: 7.2, font: fontReg, color: powerCol });
    p2.drawText("1 +IN", { x: 68, y: 414, size: 6.5, font: fontMono, color: rgb(0.25, 0.35, 0.45) });
    p2.drawText("2 GND", { x: 64, y: 365, size: 6.5, font: fontMono, color: rgb(0.25, 0.35, 0.45) });
    drawLine(p2, 96, 368, 114, 368, 1.3, wireCol);
    drawLine(p2, 114, 368, 114, yGndRail, 1.3, wireCol);

    let curX = 96;
    const f1 = byRole("fuse");
    if (f1) {
      drawLine(p2, curX, yTopRail, 126, yTopRail, 1.4, powerCol);
      p2.drawText("+VIN_RAW", { x: 99, y: yTopRail + 6, size: 6.8, font: fontBold, color: powerCol });
      p2.drawRectangle({ x: 126, y: yTopRail - 7, width: 38, height: 14, borderWidth: 1.3, borderColor: wireCol, color: rgb(0.98, 0.99, 1) });
      drawLine(p2, 126, yTopRail, 164, yTopRail, 0.9, wireCol);
      p2.drawText(safePdfText(`${f1.ref} ${f1.value}`), { x: 124, y: yTopRail + 12, size: 7.2, font: fontBold, color: rgb(0.08, 0.14, 0.24) });
      curX = 164;
    }

    drawLine(p2, curX, yTopRail, 342, yTopRail, 1.5, powerCol);
    p2.drawText(f1 ? "+VIN_PROT" : "+VIN", { x: curX + 12, y: yTopRail + 6, size: 7.2, font: fontBold, color: powerCol });

    const d1 = byRole("tvs");
    if (d1) {
      drawDot(p2, 192, yTopRail, 2.5, powerCol);
      drawDiodeV(p2, 192, yTopRail, yGndRail, true, d1.ref, d1.value, false, false, fontBold, fontReg);
      drawDot(p2, 192, yGndRail);
    }
    const c1 = byRole("input_cap_bulk");
    if (c1) {
      drawDot(p2, 248, yTopRail, 2.5, powerCol);
      drawCapV(p2, 248, yTopRail, yGndRail, c1.ref, c1.value, true, fontBold, fontReg);
      drawDot(p2, 248, yGndRail);
    }
    const c2 = byRole("input_cap_ceramic");
    if (c2) {
      drawDot(p2, 298, yTopRail, 2.5, powerCol);
      drawCapV(p2, 298, yTopRail, yGndRail, c2.ref, c2.value, false, fontBold, fontReg);
      drawDot(p2, 298, yGndRail);
    }

    const u1 = byRole("buck_ic");
    const uX = 342;
    const uW = 108;
    const uY = 318;
    const uH = 122;
    p2.drawRectangle({ x: uX, y: uY, width: uW, height: uH, borderWidth: 1.6, borderColor: rgb(0.06, 0.22, 0.45), color: rgb(0.93, 0.96, 1) });
    p2.drawText(safePdfText(u1?.ref || "U1"), { x: uX + 44, y: uY + 74, size: 10.5, font: fontBold, color: rgb(0.06, 0.14, 0.26) });
    p2.drawText(truncateText(u1?.partNumber || "BUCK IC", fontBold, 8, uW - 12), { x: uX + 10, y: uY + 58, size: 8, font: fontBold, color: rgb(0.08, 0.34, 0.56) });
    p2.drawText(truncateText(u1?.package || "SOIC-8", fontReg, 7, uW - 12), { x: uX + 10, y: uY + 46, size: 7, font: fontReg, color: rgb(0.32, 0.4, 0.48) });
    p2.drawText("1 VIN", { x: uX + 5, y: yTopRail - 3, size: 7, font: fontMono, color: powerCol });
    p2.drawText("5 EN", { x: uX + 5, y: 344, size: 7, font: fontMono, color: rgb(0.2, 0.3, 0.4) });
    p2.drawText("SW 2", { x: uX + uW - 26, y: yTopRail - 3, size: 7, font: fontMono, color: rgb(0.55, 0.24, 0.04) });
    p2.drawText("FB 4", { x: uX + uW - 26, y: 344, size: 7, font: fontMono, color: rgb(0.1, 0.42, 0.22) });
    p2.drawText("3 GND", { x: uX + 40, y: uY + 6, size: 7, font: fontMono, color: rgb(0.12, 0.35, 0.22) });
    drawLine(p2, uX + 54, uY, uX + 54, yGndRail, 1.3, wireCol);
    drawDot(p2, uX + 54, yGndRail);
    drawLine(p2, uX, 347, uX - 16, 347, 1.1, wireCol);
    drawLine(p2, uX - 16, 347, uX - 16, yGndRail, 1.1, wireCol);
    drawDot(p2, uX - 16, yGndRail);

    const d2 = byRole("diode_catch");
    const l1 = byRole("inductor");
    const xSw = 486;
    drawLine(p2, uX + uW, yTopRail, xSw + 14, yTopRail, 1.5, rgb(0.62, 0.28, 0.04));
    p2.drawText("SW", { x: 458, y: yTopRail + 6, size: 7.5, font: fontBold, color: rgb(0.62, 0.28, 0.04) });
    drawDot(p2, xSw, yTopRail, 2.5, rgb(0.62, 0.28, 0.04));
    if (d2) {
      drawDiodeV(p2, xSw, yTopRail, yGndRail, true, d2.ref, d2.value, true, false, fontBold, fontReg);
      drawDot(p2, xSw, yGndRail);
    }
    drawInductorH(p2, xSw + 14, 594, yTopRail, l1?.ref || "L1", l1?.value || "47uH", fontBold, fontReg);

    const outNetName = `+${plan.specs.outputVoltageV ?? 5}V_OUT`;
    drawLine(p2, 594, yTopRail, 754, yTopRail, 1.6, rgb(0.08, 0.48, 0.24));
    p2.drawText(safePdfText(`${outNetName} (${plan.specs.outputCurrentA ?? 1}A)`), { x: 616, y: yTopRail + 8, size: 7.8, font: fontBold, color: rgb(0.08, 0.48, 0.24) });

    const fbTop = byRole("feedback_r_top");
    const fbBot = byRole("feedback_r_bot");
    if (fbTop && fbBot) {
      drawDot(p2, 610, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
      drawResistorV(p2, 610, yTopRail, 347, fbTop.ref, fbTop.value, fontBold, fontReg);
      drawResistorV(p2, 610, 347, yGndRail, fbBot.ref, fbBot.value, fontBold, fontReg);
      drawDot(p2, 610, 347, 2.4, rgb(0.08, 0.48, 0.24));
      drawDot(p2, 610, yGndRail);
      drawLine(p2, uX + uW, 347, 610, 347, 1.1, rgb(0.1, 0.48, 0.25));
      p2.drawText("FB", { x: 540, y: 351, size: 7, font: fontBold, color: rgb(0.1, 0.48, 0.25) });
    } else {
      drawLine(p2, uX + uW, 347, 608, 347, 1.1, rgb(0.1, 0.48, 0.25));
      drawLine(p2, 608, 347, 608, yTopRail, 1.1, rgb(0.1, 0.48, 0.25));
      drawDot(p2, 608, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
      p2.drawText("FB SENSE", { x: 520, y: 351, size: 7, font: fontBold, color: rgb(0.1, 0.48, 0.25) });
    }

    const c3 = byRole("output_cap_bulk");
    if (c3) {
      drawDot(p2, 648, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
      drawCapV(p2, 648, yTopRail, yGndRail, c3.ref, c3.value, true, fontBold, fontReg);
      drawDot(p2, 648, yGndRail);
    }
    const c4 = byRole("output_cap_ceramic");
    if (c4) {
      drawDot(p2, 688, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
      drawCapV(p2, 688, yTopRail, yGndRail, c4.ref, c4.value, false, fontBold, fontReg);
      drawDot(p2, 688, yGndRail);
    }
    const rLed = byRole("led_resistor");
    const dLed = byRole("status_led");
    if (rLed && dLed) {
      drawDot(p2, 724, yTopRail, 2.4, rgb(0.08, 0.48, 0.24));
      drawResistorV(p2, 724, yTopRail, 318, rLed.ref, rLed.value, fontBold, fontReg);
      drawDiodeV(p2, 724, 318, yGndRail, false, dLed.ref, "LED", false, true, fontBold, fontReg);
      drawDot(p2, 724, yGndRail);
    }

    const j2 = byRole("output_conn");
    p2.drawRectangle({ x: 754, y: 356, width: 52, height: 78, borderWidth: 1.4, borderColor: wireCol, color: rgb(0.94, 0.99, 0.96) });
    p2.drawText(safePdfText(j2?.ref || "J2"), { x: 774, y: 404, size: 9, font: fontBold, color: rgb(0.06, 0.14, 0.26) });
    p2.drawText(safePdfText(`${plan.specs.outputVoltageV ?? 5}V ${plan.specs.outputCurrentA ?? 1}A`), { x: 760, y: 390, size: 7.2, font: fontBold, color: rgb(0.08, 0.48, 0.24) });
    p2.drawText("+OUT 1", { x: 758, y: 414, size: 6.5, font: fontMono, color: rgb(0.2, 0.35, 0.28) });
    p2.drawText("GND 2", { x: 758, y: 365, size: 6.5, font: fontMono, color: rgb(0.2, 0.35, 0.28) });
    drawLine(p2, 742, 368, 754, 368, 1.3, wireCol);
    drawLine(p2, 742, 368, 742, yGndRail, 1.3, wireCol);

    drawLine(p2, 114, yGndRail, 742, yGndRail, 1.6, rgb(0.12, 0.35, 0.22));
    drawGndSymbol(p2, 412, yGndRail, 1.1);
    p2.drawText("GND BUS", { x: 425, y: yGndRail - 14, size: 7.5, font: fontBold, color: rgb(0.12, 0.35, 0.22) });
  }

  // Bottom-Left Key Signal & Legend Box on Page 2
  p2.drawRectangle({
    x: 38,
    y: 36,
    width: 446,
    height: 92,
    color: rgb(0.96, 0.98, 1),
    borderWidth: 0.9,
    borderColor: rgb(0.62, 0.74, 0.86),
  });
  p2.drawText("KEY NETS & SIGNAL LEGEND (FULL NETLIST ON PAGE 3)", {
    x: 48,
    y: 114,
    size: 7.6,
    font: fontBold,
    color: rgb(0.08, 0.22, 0.42),
  });
  let netY = 100;
  plan.nets.slice(0, 5).forEach((net) => {
    const pinsStr = net.connections.map((c) => `${c.ref}.${c.pin}`).join(", ");
    p2.drawText(safePdfText(net.name.slice(0, 14)), {
      x: 48,
      y: netY,
      size: 7.0,
      font: fontBold,
      color: isPowerNetName(net.name)
        ? rgb(0.75, 0.14, 0.14)
        : isGndNetName(net.name)
        ? rgb(0.09, 0.42, 0.22)
        : rgb(0.06, 0.28, 0.48),
    });
    p2.drawText(truncateText(`${pinsStr}  (${net.description})`, fontReg, 6.6, 354), {
      x: 122,
      y: netY,
      size: 6.6,
      font: fontReg,
      color: rgb(0.24, 0.3, 0.38),
    });
    netY -= 12.2;
  });

  // Bottom-Right Standard A4 Engineering Title Block
  const tbX = 496;
  const tbY = 36;
  const tbW = 310;
  const tbH = 92;
  p2.drawRectangle({
    x: tbX,
    y: tbY,
    width: tbW,
    height: tbH,
    color: rgb(0.97, 0.985, 1),
    borderWidth: 1.3,
    borderColor: rgb(0.1, 0.24, 0.42),
  });
  drawLine(p2, tbX, tbY + 66, tbX + tbW, tbY + 66, 0.8, rgb(0.45, 0.58, 0.72));
  drawLine(p2, tbX, tbY + 42, tbX + tbW, tbY + 42, 0.8, rgb(0.45, 0.58, 0.72));
  drawLine(p2, tbX, tbY + 22, tbX + tbW, tbY + 22, 0.8, rgb(0.45, 0.58, 0.72));
  drawLine(p2, tbX + 188, tbY, tbX + 188, tbY + 22, 0.8, rgb(0.45, 0.58, 0.72));
  drawLine(p2, tbX + 248, tbY, tbX + 248, tbY + 22, 0.8, rgb(0.45, 0.58, 0.72));

  p2.drawText(truncateText(plan.title, fontBold, 10.2, tbW - 16), { x: tbX + 8, y: tbY + 74, size: 10.2, font: fontBold, color: rgb(0.06, 0.14, 0.26) });
  p2.drawText(
    truncateText(
      plan.thermalAnalysis ? plan.thermalAnalysis.summary : plan.specs.electricalSpecsSummary || plan.summary,
      fontBold,
      7.2,
      tbW - 16
    ),
    { x: tbX + 8, y: tbY + 50, size: 7.2, font: fontBold, color: rgb(0.08, 0.34, 0.56) }
  );
  p2.drawText(
    truncateText(`Topology: ${plan.topology}  |  ${plan.parts.length} parts`, fontReg, 7.1, tbW - 16),
    { x: tbX + 8, y: tbY + 28, size: 7.1, font: fontReg, color: rgb(0.24, 0.3, 0.38) }
  );
  p2.drawText(safePdfText(`DATE: ${new Date(plan.updatedAt).toISOString().slice(0, 10)}  |  MAVERICK`), {
    x: tbX + 8,
    y: tbY + 7,
    size: 7.0,
    font: fontMono,
    color: rgb(0.24, 0.3, 0.38),
  });
  p2.drawText(safePdfText(`REV: ${plan.revision}`), { x: tbX + 195, y: tbY + 7, size: 7.2, font: fontBold, color: rgb(0.08, 0.28, 0.52) });
  p2.drawText(`A4  2/${totalPages}`, { x: tbX + 255, y: tbY + 7, size: 7.2, font: fontBold, color: rgb(0.08, 0.28, 0.52) });

  // =========================================================================
  // PAGE 3 (AND PAGE 4 IF >18 PARTS): COMPLETE BOM + FULL NETLIST + OPEN QUESTIONS
  // =========================================================================
  for (let bIdx = 0; bIdx < bomPageCount; bIdx++) {
    const pageNum = 3 + bIdx;
    const pb = pdfDoc.addPage([W, H]);
    pb.drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(0.985, 0.99, 0.996) });
    pb.drawRectangle({ x: 18, y: 18, width: W - 36, height: H - 36, borderWidth: 1.2, borderColor: rgb(0.12, 0.28, 0.48) });
    pb.drawRectangle({ x: 18, y: H - 58, width: W - 36, height: 40, color: rgb(0.06, 0.14, 0.26) });
    pb.drawText(
      truncateText(
        `${plan.title.toUpperCase()} — COMPLETE PARTS LIST, NETLIST & CLARIFICATIONS`,
        fontBold,
        12.5,
        W - 140
      ),
      { x: 32, y: H - 38, size: 12.5, font: fontBold, color: rgb(0.95, 0.98, 1) }
    );
    pb.drawText(`REV ${plan.revision}  |  PAGE ${pageNum}/${totalPages}`, {
      x: W - 132,
      y: H - 38,
      size: 8.5,
      font: fontMono,
      color: rgb(0.56, 0.82, 0.97),
    });

    const slice = plan.parts.slice(bIdx * partsPerBomPage, (bIdx + 1) * partsPerBomPage);
    let by = H - 76;
    pb.drawText(
      `COMPLETE SCHEMATIC PARTS LIST (${bIdx * partsPerBomPage + 1}-${bIdx * partsPerBomPage + slice.length} OF ${plan.parts.length} PARTS — CHINA / LCSC SOURCING)`,
      { x: 28, y: by, size: 9.0, font: fontBold, color: rgb(0.07, 0.2, 0.38) }
    );
    by -= 14;
    pb.drawRectangle({ x: 28, y: by - 4, width: W - 56, height: 15, color: rgb(0.11, 0.24, 0.42) });
    pb.drawText("REF", { x: 33, y: by, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
    pb.drawText("PART / VALUE", { x: 66, y: by, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
    pb.drawText("PACKAGE", { x: 196, y: by, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
    pb.drawText("MAX RATINGS & DERATING", { x: 282, y: by, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
    pb.drawText("LCSC / USD", { x: 474, y: by, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
    pb.drawText("KICAD SYMBOL", { x: 552, y: by, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
    pb.drawText("CIRCUIT FUNCTION", { x: 676, y: by, size: 7.2, font: fontBold, color: rgb(1, 1, 1) });
    by -= 14.5;

    slice.forEach((part, idx) => {
      if (idx % 2 === 1) {
        pb.drawRectangle({ x: 28, y: by - 3, width: W - 56, height: 13.5, color: rgb(0.95, 0.97, 0.995) });
      }
      pb.drawText(safePdfText(part.ref), { x: 33, y: by, size: 7.2, font: fontBold, color: rgb(0.07, 0.22, 0.44) });
      pb.drawText(truncateText(part.partNumber || part.value, fontBold, 7.1, 124), { x: 66, y: by, size: 7.1, font: fontBold, color: rgb(0.1, 0.14, 0.2) });
      pb.drawText(truncateText(part.package, fontReg, 6.9, 82), { x: 196, y: by, size: 6.9, font: fontReg, color: rgb(0.24, 0.3, 0.38) });
      pb.drawText(truncateText(part.ratings, fontReg, 6.8, 186), { x: 282, y: by, size: 6.8, font: fontReg, color: rgb(0.2, 0.26, 0.34) });
      const lcscCol = [part.lcscPart, part.approxUsd].filter(Boolean).join(" / ") || "China";
      pb.drawText(truncateText(lcscCol, fontMono, 6.7, 74), { x: 474, y: by, size: 6.7, font: fontMono, color: rgb(0.08, 0.42, 0.26) });
      pb.drawText(truncateText(part.kicadSymbol, fontMono, 6.5, 118), { x: 552, y: by, size: 6.5, font: fontMono, color: rgb(0.22, 0.3, 0.4) });
      pb.drawText(truncateText(part.purpose, fontReg, 6.8, 134), { x: 676, y: by, size: 6.8, font: fontReg, color: rgb(0.24, 0.3, 0.38) });
      by -= 13.5;
    });

    // On the last BOM page, render the Complete Netlist Matrix & Open Questions Sign-Off Box!
    if (bIdx === bomPageCount - 1) {
      by -= 8;
      if (by > 145) {
        pb.drawText(`COMPLETE NETLIST MATRIX (${plan.nets.length} NETS)`, {
          x: 28,
          y: by,
          size: 8.6,
          font: fontBold,
          color: rgb(0.07, 0.2, 0.38),
        });
        by -= 12;
        const half = Math.ceil(plan.nets.length / 2);
        const maxRows = Math.max(4, Math.floor((by - 108) / 10.5));
        const netColW = (W - 66) / 2;
        for (let r = 0; r < Math.min(half, maxRows); r++) {
          const leftNet = plan.nets[r];
          const rightNet = plan.nets[r + half];
          const rowY = by - r * 10.5;
          if (leftNet) {
            const pStr = leftNet.connections.map((c) => `${c.ref}.${c.pin}`).join(", ");
            pb.drawText(safePdfText(leftNet.name.slice(0, 14)), { x: 30, y: rowY, size: 6.6, font: fontBold, color: rgb(0.07, 0.26, 0.48) });
            pb.drawText(truncateText(pStr, fontMono, 6.2, netColW - 88), { x: 112, y: rowY, size: 6.2, font: fontMono, color: rgb(0.22, 0.28, 0.36) });
          }
          if (rightNet) {
            const rx = 30 + netColW + 10;
            const pStr = rightNet.connections.map((c) => `${c.ref}.${c.pin}`).join(", ");
            pb.drawText(safePdfText(rightNet.name.slice(0, 14)), { x: rx, y: rowY, size: 6.6, font: fontBold, color: rgb(0.07, 0.26, 0.48) });
            pb.drawText(truncateText(pStr, fontMono, 6.2, netColW - 88), { x: rx + 82, y: rowY, size: 6.2, font: fontMono, color: rgb(0.22, 0.28, 0.36) });
          }
        }
      }

      // Open Questions for Engineer Clarification (Bottom Box)
      const qBoxH = 74;
      pb.drawRectangle({
        x: 28,
        y: 28,
        width: W - 56,
        height: qBoxH,
        color: rgb(1, 0.985, 0.94),
        borderWidth: 0.95,
        borderColor: rgb(0.84, 0.62, 0.2),
      });
      pb.drawText("OPEN QUESTIONS TO CONFIRM WITH MAVERICK BEFORE MOVING TO KICAD SCHEMATIC", {
        x: 38,
        y: 28 + qBoxH - 13,
        size: 8.2,
        font: fontBold,
        color: rgb(0.55, 0.32, 0.04),
      });
      let qY = 28 + qBoxH - 26;
      const qList = plan.openQuestions.length > 0 ? plan.openQuestions : ["All engineering parameters confirmed! Say 'approve plan' to build the KiCad schematic."];
      qList.slice(0, 4).forEach((q, idx) => {
        const lines = wrapTextLines(`${idx + 1}. ${q}`, fontReg, 7.2, W - 80);
        for (const ln of lines.slice(0, 2)) {
          if (qY < 33) break;
          pb.drawText(ln, { x: 40, y: qY, size: 7.2, font: fontReg, color: rgb(0.22, 0.18, 0.12) });
          qY -= 10.5;
        }
      });
    }
  }

  const pdfBytes = await pdfDoc.save();
  fs.mkdirSync(path.dirname(plan.pdfPath), { recursive: true });
  fs.writeFileSync(plan.pdfPath, Buffer.from(pdfBytes));
  return plan.pdfPath;
}
