import ExcelJS from "exceljs";
import fs from "fs";
import path from "path";
import { getWorkspaceSubdir } from "./workspace.ts";

export interface BomLineItem {
  ref: string;
  description: string;
  mpn?: string;
  footprint?: string;
  qtyPerBoard: number;
  unitPriceUsd: number;
  supplier?: string;
}

export interface BomWorkbookRequest {
  title: string;
  filename: string;
  boardQuantity?: number;
  shippingUsd?: number;
  exchangeRateZar?: number;
  items?: BomLineItem[];
  useSampleDcConverter?: boolean;
}

export interface BomWorkbookResult {
  filename: string;
  savedPath: string;
  buffer: Buffer;
  itemCount: number;
  boardQuantity: number;
  shippingUsd: number;
  exchangeRateZar: number;
  rateSource: "live" | "override" | "fallback";
  subtotalUsd: number;
  subtotalZar: number;
  grandTotalUsd: number;
  grandTotalZar: number;
  costPerBoardZar: number;
}

export const SAMPLE_DC_CONVERTER_BOM: BomLineItem[] = [
  {
    ref: "U1",
    description: "Buck Switching Regulator IC (5V 3A)",
    mpn: "LM2596S-5.0/NOPB",
    footprint: "TO-263-5",
    qtyPerBoard: 1,
    unitPriceUsd: 1.85,
    supplier: "Mouser / TI",
  },
  {
    ref: "L1",
    description: "Power Inductor 33uH 4A Shielded",
    mpn: "SRR1260-330M",
    footprint: "SMD 12x12mm",
    qtyPerBoard: 1,
    unitPriceUsd: 1.25,
    supplier: "Bourns",
  },
  {
    ref: "D1",
    description: "Schottky Flyback Diode 40V 3A",
    mpn: "SS34 (SMA)",
    footprint: "DO-214AC (SMA)",
    qtyPerBoard: 1,
    unitPriceUsd: 0.22,
    supplier: "ON Semi",
  },
  {
    ref: "C1",
    description: "Input Electrolytic Capacitor 470uF 35V Low-ESR",
    mpn: "EEU-FR1V471",
    footprint: "Radial 10x16mm",
    qtyPerBoard: 1,
    unitPriceUsd: 0.58,
    supplier: "Panasonic",
  },
  {
    ref: "C2",
    description: "Output Electrolytic Capacitor 220uF 25V Low-ESR",
    mpn: "EEU-FR1E221",
    footprint: "Radial 8x11.5mm",
    qtyPerBoard: 1,
    unitPriceUsd: 0.42,
    supplier: "Panasonic",
  },
  {
    ref: "C3, C4",
    description: "Ceramic Decoupling Capacitor 100nF 50V X7R",
    mpn: "CL21B104KBCNNNC",
    footprint: "SMD 0805",
    qtyPerBoard: 2,
    unitPriceUsd: 0.04,
    supplier: "Samsung",
  },
  {
    ref: "C5",
    description: "Output Noise Bypass Capacitor 10uF 25V X5R",
    mpn: "CL21A106KAYNNNE",
    footprint: "SMD 0805",
    qtyPerBoard: 1,
    unitPriceUsd: 0.09,
    supplier: "Samsung",
  },
  {
    ref: "R1",
    description: "Power LED Current-Limiting Resistor 1k 1%",
    mpn: "RC0805FR-071KL",
    footprint: "SMD 0805",
    qtyPerBoard: 1,
    unitPriceUsd: 0.02,
    supplier: "Yageo",
  },
  {
    ref: "R2",
    description: "Input Pull-Down / Bleeder Resistor 10k 1%",
    mpn: "RC0805FR-0710KL",
    footprint: "SMD 0805",
    qtyPerBoard: 1,
    unitPriceUsd: 0.02,
    supplier: "Yageo",
  },
  {
    ref: "D2",
    description: "Output Status Indicator LED (Green)",
    mpn: "LTST-C171GKT",
    footprint: "SMD 0805",
    qtyPerBoard: 1,
    unitPriceUsd: 0.11,
    supplier: "Lite-On",
  },
  {
    ref: "F1",
    description: "Resettable Polyfuse PTC 3A 30V",
    mpn: "MF-R300",
    footprint: "Radial THT",
    qtyPerBoard: 1,
    unitPriceUsd: 0.48,
    supplier: "Bourns",
  },
  {
    ref: "D3",
    description: "TVS Input Surge Diode 24V Uni-Dir",
    mpn: "SMBJ24A",
    footprint: "DO-214AA (SMB)",
    qtyPerBoard: 1,
    unitPriceUsd: 0.34,
    supplier: "Littelfuse",
  },
  {
    ref: "J1, J2",
    description: "2-Pin Screw Terminal Block 5.08mm (IN/OUT)",
    mpn: "MKDS 1,5/ 2-5,08",
    footprint: "THT 5.08mm",
    qtyPerBoard: 2,
    unitPriceUsd: 0.65,
    supplier: "Phoenix Contact",
  },
  {
    ref: "HS1",
    description: "Compact Clip-On Aluminum Heatsink",
    mpn: "AAVID 577102B00000G",
    footprint: "TO-263 / Tab",
    qtyPerBoard: 1,
    unitPriceUsd: 0.72,
    supplier: "Boyd / Aavid",
  },
  {
    ref: "PCB1",
    description: "2-Layer FR4 PCB (50x35mm, 1oz Cu, HASL)",
    mpn: "MAV-DC5V3A-REV1",
    footprint: "50x35mm",
    qtyPerBoard: 1,
    unitPriceUsd: 2.10,
    supplier: "JLCPCB / PCBWay",
  },
];

export async function fetchUsdToZarRate(): Promise<{
  rate: number;
  source: "live" | "fallback";
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch("https://open.er-api.com/v6/latest/USD", {
      signal: controller.signal,
    });
    if (res.ok) {
      const data = (await res.json()) as { rates?: { ZAR?: number } };
      const zar = Number(data?.rates?.ZAR);
      if (Number.isFinite(zar) && zar > 5 && zar < 100) {
        return { rate: Math.round(zar * 100) / 100, source: "live" };
      }
    }
  } catch {
    // Use fallback rate when offline.
  } finally {
    clearTimeout(timer);
  }
  return { rate: 18.5, source: "fallback" };
}

function sanitizeBaseFilename(raw: string): string {
  const cleaned = path
    .basename(raw, path.extname(raw))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return cleaned || "maverick_bom";
}

function parseCsvRow(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function parseCsvToBomItems(csvContent: string): BomLineItem[] {
  const lines = csvContent
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const header = parseCsvRow(lines[0]).map((h) => h.toLowerCase());
  const colIdx = (pattern: RegExp, fallback = -1) => {
    const found = header.findIndex((h) => pattern.test(h));
    return found >= 0 ? found : fallback;
  };

  const refIdx = colIdx(/^(ref|designator|id|part)/, 0);
  const descIdx = colIdx(/desc|component|name|item|value/, 1);
  const mpnIdx = colIdx(/mpn|part ?#|part ?no|model|manufacturer/, -1);
  const footIdx = colIdx(/foot|pack|case|size/, -1);
  const qtyIdx = colIdx(/qty|quant|count/, -1);
  const priceIdx = colIdx(/price|cost|usd|unit|\$/, -1);
  const supIdx = colIdx(/suppl|vendor|source|store/, -1);

  const items: BomLineItem[] = [];
  for (let r = 1; r < lines.length; r += 1) {
    const row = parseCsvRow(lines[r]);
    if (row.every((c) => !c)) continue;
    const rawQty = qtyIdx >= 0 ? Number(row[qtyIdx]?.replace(/[^0-9.]/g, "")) : 1;
    const rawPrice =
      priceIdx >= 0 ? Number(row[priceIdx]?.replace(/[^0-9.]/g, "")) : 0;
    const ref = row[refIdx] || `P${r}`;
    const description = row[descIdx] || ref;
    items.push({
      ref,
      description,
      mpn: mpnIdx >= 0 ? row[mpnIdx] || "" : "",
      footprint: footIdx >= 0 ? row[footIdx] || "" : "",
      qtyPerBoard: Number.isFinite(rawQty) && rawQty > 0 ? Math.round(rawQty) : 1,
      unitPriceUsd: Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : 0,
      supplier: supIdx >= 0 ? row[supIdx] || "" : "",
    });
  }
  return items;
}

const THIN_BORDER: Partial<ExcelJS.Border> = {
  style: "thin",
  color: { argb: "FFB5C7D3" },
};
const MED_NAVY_BORDER: Partial<ExcelJS.Border> = {
  style: "medium",
  color: { argb: "FF0F2940" },
};
const DOUBLE_NAVY_BORDER: Partial<ExcelJS.Border> = {
  style: "double",
  color: { argb: "FF0F2940" },
};

const CELL_BOX_BORDER: Partial<ExcelJS.Borders> = {
  top: THIN_BORDER,
  left: THIN_BORDER,
  bottom: THIN_BORDER,
  right: THIN_BORDER,
};

function applyBoxBorder(row: ExcelJS.Row, startCol: number, endCol: number) {
  for (let c = startCol; c <= endCol; c += 1) {
    row.getCell(c).border = CELL_BOX_BORDER;
  }
}

export async function generateFormattedBomWorkbook(
  req: BomWorkbookRequest
): Promise<BomWorkbookResult> {
  const items =
    req.items && req.items.length > 0
      ? req.items
      : SAMPLE_DC_CONVERTER_BOM;

  const boardQuantity =
    typeof req.boardQuantity === "number" && Number.isFinite(req.boardQuantity) && req.boardQuantity >= 1
      ? Math.round(req.boardQuantity)
      : 1;
  const shippingUsd =
    typeof req.shippingUsd === "number" && Number.isFinite(req.shippingUsd) && req.shippingUsd >= 0
      ? Math.round(req.shippingUsd * 100) / 100
      : 12.0;

  let exchangeRateZar: number;
  let rateSource: "live" | "override" | "fallback";
  if (
    typeof req.exchangeRateZar === "number" &&
    Number.isFinite(req.exchangeRateZar) &&
    req.exchangeRateZar > 1
  ) {
    exchangeRateZar = Math.round(req.exchangeRateZar * 100) / 100;
    rateSource = "override";
  } else {
    const live = await fetchUsdToZarRate();
    exchangeRateZar = live.rate;
    rateSource = live.source;
  }

  // Precompute numeric totals for cached formula results + spoken reply accuracy.
  const subtotalUsd = items.reduce(
    (sum, item) => sum + item.qtyPerBoard * boardQuantity * item.unitPriceUsd,
    0
  );
  const subtotalZar = items.reduce(
    (sum, item) =>
      sum + item.qtyPerBoard * boardQuantity * (item.unitPriceUsd * exchangeRateZar),
    0
  );
  const shippingZar = shippingUsd * exchangeRateZar;
  const grandTotalUsd = subtotalUsd + shippingUsd;
  const grandTotalZar = subtotalZar + shippingZar;
  const costPerBoardZar = grandTotalZar / boardQuantity;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Maverick Engineering Assistant";
  workbook.created = new Date();
  workbook.modified = new Date();

  const sheet = workbook.addWorksheet("Bill of Materials", {
    views: [{ state: "frozen", ySplit: 10, showGridLines: true }],
    pageSetup: {
      orientation: "landscape",
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      paperSize: 9, // A4
      margins: {
        left: 0.35,
        right: 0.35,
        top: 0.45,
        bottom: 0.45,
        header: 0.25,
        footer: 0.25,
      },
    },
  });

  // Explicit generous column widths so Excel NEVER bunches content left or shows ###
  sheet.columns = [
    { key: "idx", width: 6 },         // A: #
    { key: "ref", width: 11 },        // B: Ref
    { key: "desc", width: 34 },       // C: Component Description
    { key: "mpn", width: 22 },        // D: MPN
    { key: "foot", width: 17 },       // E: Package / Footprint
    { key: "qtyBoard", width: 12 },   // F: Qty / Board
    { key: "totalQty", width: 12 },   // G: Total Qty
    { key: "unitUsd", width: 13 },    // H: Unit USD
    { key: "unitZar", width: 13 },    // I: Unit ZAR
    { key: "totalUsd", width: 14 },   // J: Line Total USD
    { key: "totalZar", width: 15 },   // K: Line Total ZAR
  ];

  // Title Banner (Rows 1–2)
  sheet.mergeCells("A1:K1");
  const titleCell = sheet.getCell("A1");
  titleCell.value = `BILL OF MATERIALS — ${(req.title || "LM2596 DC-DC Buck Converter (12V to 5V 3A)").toUpperCase()}`;
  titleCell.font = { name: "Calibri", size: 15, bold: true, color: { argb: "FFFFFFFF" } };
  titleCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F2940" } };
  titleCell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  sheet.getRow(1).height = 30;

  sheet.mergeCells("A2:K2");
  const subCell = sheet.getCell("A2");
  const dateLabel = new Date().toLocaleDateString("en-ZA", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  subCell.value = `Prepared by Maverick · ${dateLabel} · Blue values are editable inputs — all ZAR, quantities & totals recalculate automatically`;
  subCell.font = { name: "Calibri", size: 9.5, italic: true, color: { argb: "FFC6E2F5" } };
  subCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF163A57" } };
  subCell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  sheet.getRow(2).height = 19;

  sheet.getRow(3).height = 8;

  // Row coordinates for table & totals (needed for KPI header links!)
  const tableHeaderRow = 10;
  const firstDataRow = 11;
  const lastDataRow = firstDataRow + items.length - 1;
  const subtotalRow = lastDataRow + 1;
  const shippingRow = lastDataRow + 2;
  const grandTotalRow = lastDataRow + 3;
  const perBoardRow = lastDataRow + 4;

  // Left Parameter Block (A4:E8)
  sheet.mergeCells("A4:E4");
  const paramHdr = sheet.getCell("A4");
  paramHdr.value = "PROJECT PARAMETERS (EDIT BLUE INPUTS)";
  paramHdr.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
  paramHdr.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E78" } };
  paramHdr.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  sheet.getRow(4).height = 22;
  applyBoxBorder(sheet.getRow(4), 1, 5);

  const params: Array<[number, string, number | { formula: string; result: number }, string, string, boolean]> = [
    [
      5,
      "USD → ZAR Exchange Rate",
      exchangeRateZar,
      '"R"#,##0.00',
      rateSource === "live"
        ? "Live market rate"
        : rateSource === "override"
        ? "Custom rate"
        : "Default offline rate",
      true,
    ],
    [6, "Board Quantity (Units)", boardQuantity, "#,##0", "Boards to build", true],
    [7, "Shipping & Handling (USD)", shippingUsd, "$#,##0.00", "International freight", true],
    [
      8,
      "Shipping & Handling (ZAR)",
      { formula: "C7*C5", result: Math.round(shippingZar * 100) / 100 },
      '"R"#,##0.00',
      "Calculated (=USD × Rate)",
      false,
    ],
  ];

  for (const [rowNum, label, value, numFmt, note, isInput] of params) {
    const r = sheet.getRow(rowNum);
    r.height = 20;
    sheet.mergeCells(`A${rowNum}:B${rowNum}`);
    const lblCell = sheet.getCell(`A${rowNum}`);
    lblCell.value = label;
    lblCell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF1A3446" } };
    lblCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAF2F8" } };
    lblCell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };

    const valCell = sheet.getCell(`C${rowNum}`);
    valCell.value = value;
    valCell.numFmt = numFmt;
    valCell.font = {
      name: "Calibri",
      size: 10.5,
      bold: true,
      color: { argb: isInput ? "FF0044CC" : "FF0F2940" },
    };
    valCell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: isInput ? "FFFFFBEB" : "FFF4F8FB" },
    };
    valCell.alignment = { horizontal: "right", vertical: "middle" };

    sheet.mergeCells(`D${rowNum}:E${rowNum}`);
    const noteCell = sheet.getCell(`D${rowNum}`);
    noteCell.value = note;
    noteCell.font = { name: "Calibri", size: 9, italic: true, color: { argb: "FF526B7C" } };
    noteCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
    noteCell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };

    applyBoxBorder(r, 1, 5);
  }

  // Right KPI Summary Box (G4:K8)
  sheet.mergeCells("G4:K4");
  const kpiHdr = sheet.getCell("G4");
  kpiHdr.value = "LIVE COST SUMMARY (AUTO-CALCULATED)";
  kpiHdr.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
  kpiHdr.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E78" } };
  kpiHdr.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  applyBoxBorder(sheet.getRow(4), 7, 11);

  const kpis: Array<[number, string, string, number, string, string, boolean]> = [
    [5, "Components Subtotal", `J${subtotalRow}`, subtotalUsd, `K${subtotalRow}`, '"R"#,##0.00', false],
    [6, "Shipping & Handling", `J${shippingRow}`, shippingUsd, `K${shippingRow}`, '"R"#,##0.00', false],
    [7, "Grand Total (All Boards)", `J${grandTotalRow}`, grandTotalUsd, `K${grandTotalRow}`, '"R"#,##0.00', true],
    [8, "Cost Per Single Board", `J${perBoardRow}`, grandTotalUsd / boardQuantity, `K${perBoardRow}`, '"R"#,##0.00', true],
  ];

  for (const [rowNum, label, usdFormula, usdResult, zarFormula, zarFmt, highlight] of kpis) {
    const r = sheet.getRow(rowNum);
    sheet.mergeCells(`G${rowNum}:I${rowNum}`);
    const lblCell = sheet.getCell(`G${rowNum}`);
    lblCell.value = label;
    lblCell.font = {
      name: "Calibri",
      size: 10,
      bold: highlight,
      color: { argb: "FF0F2940" },
    };
    lblCell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: highlight ? "FFDCECF8" : "FFEAF2F8" },
    };
    lblCell.alignment = { horizontal: "left", vertical: "middle", indent: 1 };

    const usdCell = sheet.getCell(`J${rowNum}`);
    usdCell.value = { formula: usdFormula, result: Math.round(usdResult * 100) / 100 };
    usdCell.numFmt = "$#,##0.00";
    usdCell.font = { name: "Calibri", size: 10, bold: highlight, color: { argb: "FF0F2940" } };
    usdCell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: highlight ? "FFDCECF8" : "FFFFFFFF" },
    };
    usdCell.alignment = { horizontal: "right", vertical: "middle" };

    const zarVal =
      rowNum === 5
        ? subtotalZar
        : rowNum === 6
        ? shippingZar
        : rowNum === 7
        ? grandTotalZar
        : costPerBoardZar;
    const zarCell = sheet.getCell(`K${rowNum}`);
    zarCell.value = { formula: zarFormula, result: Math.round(zarVal * 100) / 100 };
    zarCell.numFmt = zarFmt;
    zarCell.font = { name: "Calibri", size: 10, bold: highlight, color: { argb: "FF0F2940" } };
    zarCell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: highlight ? "FFDCECF8" : "FFFFFFFF" },
    };
    zarCell.alignment = { horizontal: "right", vertical: "middle" };

    applyBoxBorder(r, 7, 11);
  }

  sheet.getRow(9).height = 10;

  // Table Header Row (Row 10)
  const headers = [
    "#",
    "Ref",
    "Component Description",
    "Part Number / MPN",
    "Package / Footprint",
    "Qty / Board",
    "Total Qty",
    "Unit USD",
    "Unit ZAR",
    "Total USD",
    "Total ZAR",
  ];
  const hdrRow = sheet.getRow(tableHeaderRow);
  hdrRow.height = 28;
  headers.forEach((text, i) => {
    const cell = hdrRow.getCell(i + 1);
    cell.value = text;
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F2940" } };
    cell.alignment = {
      horizontal: i >= 2 && i <= 4 ? "left" : "center",
      vertical: "middle",
      wrapText: true,
    };
    cell.border = {
      top: MED_NAVY_BORDER,
      bottom: MED_NAVY_BORDER,
      left: THIN_BORDER,
      right: THIN_BORDER,
    };
  });

  // Enable Excel autofilter across the component rows
  sheet.autoFilter = {
    from: { row: tableHeaderRow, column: 1 },
    to: { row: lastDataRow, column: 11 },
  };

  // Component Line Rows
  items.forEach((item, idx) => {
    const rowNum = firstDataRow + idx;
    const r = sheet.getRow(rowNum);
    r.height = 21;
    const bg = idx % 2 === 1 ? "FFF4F8FB" : "FFFFFFFF";
    const totalQty = item.qtyPerBoard * boardQuantity;
    const unitZar = item.unitPriceUsd * exchangeRateZar;
    const lineUsd = totalQty * item.unitPriceUsd;
    const lineZar = totalQty * unitZar;

    r.getCell(1).value = idx + 1;
    r.getCell(1).alignment = { horizontal: "center", vertical: "middle" };

    r.getCell(2).value = item.ref;
    r.getCell(2).alignment = { horizontal: "center", vertical: "middle" };
    r.getCell(2).font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F2940" } };

    r.getCell(3).value = item.description;
    r.getCell(3).alignment = { horizontal: "left", vertical: "middle" };

    r.getCell(4).value = item.mpn || "—";
    r.getCell(4).alignment = { horizontal: "left", vertical: "middle" };

    r.getCell(5).value = item.footprint || "—";
    r.getCell(5).alignment = { horizontal: "left", vertical: "middle" };

    // Editable blue input: Qty / Board
    r.getCell(6).value = item.qtyPerBoard;
    r.getCell(6).numFmt = "#,##0";
    r.getCell(6).alignment = { horizontal: "center", vertical: "middle" };
    r.getCell(6).font = { name: "Calibri", size: 10, color: { argb: "FF0044CC" } };

    // Formula: Total Qty = Qty/Board * Board Quantity ($C$6)
    r.getCell(7).value = { formula: `F${rowNum}*$C$6`, result: totalQty };
    r.getCell(7).numFmt = "#,##0";
    r.getCell(7).alignment = { horizontal: "center", vertical: "middle" };

    // Editable blue input: Unit USD
    r.getCell(8).value = item.unitPriceUsd;
    r.getCell(8).numFmt = "$#,##0.000";
    r.getCell(8).alignment = { horizontal: "right", vertical: "middle" };
    r.getCell(8).font = { name: "Calibri", size: 10, color: { argb: "FF0044CC" } };

    // Formula: Unit ZAR = Unit USD * Exchange Rate ($C$5)
    r.getCell(9).value = {
      formula: `H${rowNum}*$C$5`,
      result: Math.round(unitZar * 100) / 100,
    };
    r.getCell(9).numFmt = '"R"#,##0.00';
    r.getCell(9).alignment = { horizontal: "right", vertical: "middle" };

    // Formula: Line Total USD = Total Qty * Unit USD
    r.getCell(10).value = {
      formula: `G${rowNum}*H${rowNum}`,
      result: Math.round(lineUsd * 100) / 100,
    };
    r.getCell(10).numFmt = "$#,##0.00";
    r.getCell(10).alignment = { horizontal: "right", vertical: "middle" };

    // Formula: Line Total ZAR = Total Qty * Unit ZAR
    r.getCell(11).value = {
      formula: `G${rowNum}*I${rowNum}`,
      result: Math.round(lineZar * 100) / 100,
    };
    r.getCell(11).numFmt = '"R"#,##0.00';
    r.getCell(11).alignment = { horizontal: "right", vertical: "middle" };

    for (let c = 1; c <= 11; c += 1) {
      const cell = r.getCell(c);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bg } };
      cell.border = CELL_BOX_BORDER;
      if (c !== 2 && c !== 6 && c !== 8) {
        cell.font = { name: "Calibri", size: 10, color: { argb: "FF1D2E3B" } };
      }
    }
  });

  // Footer Totals Block
  const subRow = sheet.getRow(subtotalRow);
  subRow.height = 22;
  sheet.mergeCells(`A${subtotalRow}:F${subtotalRow}`);
  subRow.getCell(1).value = "COMPONENTS SUBTOTAL";
  subRow.getCell(1).alignment = { horizontal: "right", vertical: "middle" };
  subRow.getCell(7).value = {
    formula: `SUM(G${firstDataRow}:G${lastDataRow})`,
    result: items.reduce((s, i) => s + i.qtyPerBoard * boardQuantity, 0),
  };
  subRow.getCell(7).numFmt = "#,##0";
  subRow.getCell(7).alignment = { horizontal: "center", vertical: "middle" };
  subRow.getCell(10).value = {
    formula: `SUM(J${firstDataRow}:J${lastDataRow})`,
    result: Math.round(subtotalUsd * 100) / 100,
  };
  subRow.getCell(10).numFmt = "$#,##0.00";
  subRow.getCell(10).alignment = { horizontal: "right", vertical: "middle" };
  subRow.getCell(11).value = {
    formula: `SUM(K${firstDataRow}:K${lastDataRow})`,
    result: Math.round(subtotalZar * 100) / 100,
  };
  subRow.getCell(11).numFmt = '"R"#,##0.00';
  subRow.getCell(11).alignment = { horizontal: "right", vertical: "middle" };
  for (let c = 1; c <= 11; c += 1) {
    const cell = subRow.getCell(c);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAF2F8" } };
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F2940" } };
    cell.border = {
      top: MED_NAVY_BORDER,
      bottom: THIN_BORDER,
      left: THIN_BORDER,
      right: THIN_BORDER,
    };
  }

  const shipRow = sheet.getRow(shippingRow);
  shipRow.height = 21;
  sheet.mergeCells(`A${shippingRow}:I${shippingRow}`);
  shipRow.getCell(1).value = "SHIPPING & HANDLING";
  shipRow.getCell(1).alignment = { horizontal: "right", vertical: "middle" };
  shipRow.getCell(10).value = { formula: "C7", result: shippingUsd };
  shipRow.getCell(10).numFmt = "$#,##0.00";
  shipRow.getCell(10).alignment = { horizontal: "right", vertical: "middle" };
  shipRow.getCell(11).value = { formula: "C8", result: Math.round(shippingZar * 100) / 100 };
  shipRow.getCell(11).numFmt = '"R"#,##0.00';
  shipRow.getCell(11).alignment = { horizontal: "right", vertical: "middle" };
  for (let c = 1; c <= 11; c += 1) {
    const cell = shipRow.getCell(c);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF7FAFC" } };
    cell.font = { name: "Calibri", size: 10, color: { argb: "FF1D2E3B" } };
    cell.border = CELL_BOX_BORDER;
  }

  const grandRow = sheet.getRow(grandTotalRow);
  grandRow.height = 24;
  sheet.mergeCells(`A${grandTotalRow}:I${grandTotalRow}`);
  grandRow.getCell(1).value = "GRAND TOTAL (COMPONENTS + SHIPPING)";
  grandRow.getCell(1).alignment = { horizontal: "right", vertical: "middle" };
  grandRow.getCell(10).value = {
    formula: `J${subtotalRow}+J${shippingRow}`,
    result: Math.round(grandTotalUsd * 100) / 100,
  };
  grandRow.getCell(10).numFmt = "$#,##0.00";
  grandRow.getCell(10).alignment = { horizontal: "right", vertical: "middle" };
  grandRow.getCell(11).value = {
    formula: `K${subtotalRow}+K${shippingRow}`,
    result: Math.round(grandTotalZar * 100) / 100,
  };
  grandRow.getCell(11).numFmt = '"R"#,##0.00';
  grandRow.getCell(11).alignment = { horizontal: "right", vertical: "middle" };
  for (let c = 1; c <= 11; c += 1) {
    const cell = grandRow.getCell(c);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F2940" } };
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFFFFFFF" } };
    cell.border = {
      top: MED_NAVY_BORDER,
      bottom: DOUBLE_NAVY_BORDER,
      left: THIN_BORDER,
      right: THIN_BORDER,
    };
  }

  const unitBoardRow = sheet.getRow(perBoardRow);
  unitBoardRow.height = 22;
  sheet.mergeCells(`A${perBoardRow}:I${perBoardRow}`);
  unitBoardRow.getCell(1).value = "COST PER SINGLE BOARD (INCLUDING SHIPPING SHARE)";
  unitBoardRow.getCell(1).alignment = { horizontal: "right", vertical: "middle" };
  unitBoardRow.getCell(10).value = {
    formula: `IF(C6>0,J${grandTotalRow}/C6,0)`,
    result: Math.round((grandTotalUsd / boardQuantity) * 100) / 100,
  };
  unitBoardRow.getCell(10).numFmt = "$#,##0.00";
  unitBoardRow.getCell(10).alignment = { horizontal: "right", vertical: "middle" };
  unitBoardRow.getCell(11).value = {
    formula: `IF(C6>0,K${grandTotalRow}/C6,0)`,
    result: Math.round(costPerBoardZar * 100) / 100,
  };
  unitBoardRow.getCell(11).numFmt = '"R"#,##0.00';
  unitBoardRow.getCell(11).alignment = { horizontal: "right", vertical: "middle" };
  for (let c = 1; c <= 11; c += 1) {
    const cell = unitBoardRow.getCell(c);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCECF8" } };
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F2940" } };
    cell.border = {
      top: THIN_BORDER,
      bottom: MED_NAVY_BORDER,
      left: THIN_BORDER,
      right: THIN_BORDER,
    };
  }

  // Notes footer
  const noteRowIdx = perBoardRow + 2;
  sheet.mergeCells(`A${noteRowIdx}:K${noteRowIdx}`);
  const noteCell = sheet.getCell(`A${noteRowIdx}`);
  noteCell.value =
    "Note: Prices are indicative supplier estimates (USD). Edit C5 (USD→ZAR rate), C6 (board quantity), C7 (shipping USD), Qty/Board (col F), or Unit USD (col H) to recalculate immediately.";
  noteCell.font = { name: "Calibri", size: 9, italic: true, color: { argb: "FF526B7C" } };

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  const buffer = Buffer.from(arrayBuffer);

  const baseName = sanitizeBaseFilename(req.filename || req.title || "dc_converter_bom");
  const filename = `${baseName}.xlsx`;
  const excelDir = getWorkspaceSubdir("Excel");
  const savedPath = path.join(excelDir, filename);
  fs.writeFileSync(savedPath, buffer);

  return {
    filename,
    savedPath,
    buffer,
    itemCount: items.length,
    boardQuantity,
    shippingUsd,
    exchangeRateZar,
    rateSource,
    subtotalUsd: Math.round(subtotalUsd * 100) / 100,
    subtotalZar: Math.round(subtotalZar * 100) / 100,
    grandTotalUsd: Math.round(grandTotalUsd * 100) / 100,
    grandTotalZar: Math.round(grandTotalZar * 100) / 100,
    costPerBoardZar: Math.round(costPerBoardZar * 100) / 100,
  };
}
