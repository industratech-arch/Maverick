import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import ExcelJS from "exceljs";
import type { EngineeringDesignPlan } from "./designPlan.ts";
import type { KicadProjectState } from "./engineering.ts";
import type { PcbBoardState, PcbPlacedFootprint } from "./kicadPcb.ts";
import { getWorkspaceRoot } from "./workspace.ts";
import { exportKicadGerbersAndDrill } from "../desktop/controller.ts";

// ---------------------------------------------------------------------------
// ZERO-DEPENDENCY PURE-TYPESCRIPT ZIP WRITER (100% PCBWay / Windows / Linux Compatible)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function createZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((Math.floor(now.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const raw = entry.data;
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

// ---------------------------------------------------------------------------
// SOFTWARE RS-274X GERBER & EXCELLON DRILL FALLBACK (when kicad-cli isn't installed)
// ---------------------------------------------------------------------------

function gCoord(mm: number): string {
  // Format 4.6 mm (KiCad standard RS-274X metric coordinates)
  return String(Math.round(mm * 1_000_000));
}

function getWorldPad(fp: PcbPlacedFootprint, pad: PcbPlacedFootprint["pads"][number]) {
  const rad = (-fp.rotation * Math.PI) / 180;
  const px = fp.side === "B.Cu" ? -pad.x : pad.x;
  const py = pad.y;
  const rx = px * Math.cos(rad) - py * Math.sin(rad);
  const ry = px * Math.sin(rad) + py * Math.cos(rad);
  const rotNorm = ((fp.rotation % 180) + 180) % 180;
  return {
    x: fp.x + rx,
    y: fp.y + ry,
    w: rotNorm === 90 ? pad.h : pad.w,
    h: rotNorm === 90 ? pad.w : pad.h,
  };
}

function writeSoftwareFallbackGerbers(board: PcbBoardState, gerberDir: string): string[] {
  fs.mkdirSync(gerberDir, { recursive: true });
  const slug = board.slug;
  const files: string[] = [];

  const header = (layerDesc: string) => [
    `G04 Maverick PCBWay Gerber (${layerDesc}) - ${board.projectName} Rev ${board.rev}*`,
    `%FSLAX46Y46*%`,
    `%MOMM*%`,
    `%LPD*%`,
  ];

  // Invert Y for Gerber Cartesian (+Y up) relative to board bottom
  const flipY = (y: number) => board.originY + board.heightMm - (y - board.originY);

  // 1. Edge.Cuts (.gm1)
  {
    const x0 = board.originX;
    const y0 = board.originY;
    const x1 = x0 + board.widthMm;
    const y1 = y0 + board.heightMm;
    const lines = [
      ...header("Edge.Cuts"),
      `%ADD10C,0.150000*%`,
      `D10*`,
      `X${gCoord(x0)}Y${gCoord(flipY(y0))}D02*`,
      `X${gCoord(x1)}Y${gCoord(flipY(y0))}D01*`,
      `X${gCoord(x1)}Y${gCoord(flipY(y1))}D01*`,
      `X${gCoord(x0)}Y${gCoord(flipY(y1))}D01*`,
      `X${gCoord(x0)}Y${gCoord(flipY(y0))}D01*`,
      `M02*`,
    ];
    const p = path.join(gerberDir, `${slug}-Edge_Cuts.gm1`);
    fs.writeFileSync(p, lines.join("\n") + "\n", "utf8");
    files.push(p);
  }

  // 2. Copper layers (F.Cu -> .gtl, B.Cu -> .gbl) + Solder Masks (.gts, .gbs) + Paste (.gtp, .gbp) + Silkscreen (.gto, .gbo)
  const copperLayers: Array<{ layer: "F.Cu" | "B.Cu"; ext: string; maskExt: string; pasteExt: string; silkExt: string }> = [
    { layer: "F.Cu", ext: "gtl", maskExt: "gts", pasteExt: "gtp", silkExt: "gto" },
    { layer: "B.Cu", ext: "gbl", maskExt: "gbs", pasteExt: "gbp", silkExt: "gbo" },
  ];

  for (const cl of copperLayers) {
    const apertures = new Map<string, number>();
    let nextD = 10;
    const getAp = (def: string) => {
      let id = apertures.get(def);
      if (!id) {
        id = nextD++;
        apertures.set(def, id);
      }
      return id;
    };

    const cuBody: string[] = [];
    const maskBody: string[] = [];
    const pasteBody: string[] = [];

    // Tracks
    for (const tr of board.tracks) {
      if (tr.layer !== cl.layer) continue;
      const d = getAp(`C,${tr.width.toFixed(6)}`);
      cuBody.push(
        `D${d}*`,
        `X${gCoord(tr.x1)}Y${gCoord(flipY(tr.y1))}D02*`,
        `X${gCoord(tr.x2)}Y${gCoord(flipY(tr.y2))}D01*`
      );
    }

    // Vias
    for (const v of board.vias) {
      const d = getAp(`C,${v.size.toFixed(6)}`);
      cuBody.push(`D${d}*`, `X${gCoord(v.x)}Y${gCoord(flipY(v.y))}D03*`);
    }

    // Pads
    for (const fp of board.footprints) {
      for (const pad of fp.pads) {
        if (pad.type === "np_thru_hole") continue;
        if (pad.type === "smd" && fp.side !== cl.layer) continue;
        const wp = getWorldPad(fp, pad);
        const def =
          pad.shape === "circle"
            ? `C,${wp.w.toFixed(6)}`
            : `R,${wp.w.toFixed(6)}X${wp.h.toFixed(6)}`;
        const d = getAp(def);
        const flash = [`D${d}*`, `X${gCoord(wp.x)}Y${gCoord(flipY(wp.y))}D03*`];
        cuBody.push(...flash);
        maskBody.push(...flash);
        if (pad.type === "smd") pasteBody.push(...flash);
      }
    }

    // Copper Zones (Region G36..G37)
    for (const z of board.zones) {
      if (z.layer !== cl.layer) continue;
      const polys = z.filledPolygons.length > 0 ? z.filledPolygons : [z.outline];
      for (const poly of polys) {
        if (poly.length < 3) continue;
        cuBody.push(`G36*`);
        cuBody.push(`X${gCoord(poly[0].x)}Y${gCoord(flipY(poly[0].y))}D02*`);
        for (let i = 1; i < poly.length; i++) {
          cuBody.push(`X${gCoord(poly[i].x)}Y${gCoord(flipY(poly[i].y))}D01*`);
        }
        cuBody.push(`X${gCoord(poly[0].x)}Y${gCoord(flipY(poly[0].y))}D01*`);
        cuBody.push(`G37*`);
      }
    }

    const apLines = [...apertures.entries()].map(([def, id]) => `%ADD${id}${def}*%`);

    const cuPath = path.join(gerberDir, `${slug}-${cl.layer.replace(".", "_")}.${cl.ext}`);
    fs.writeFileSync(cuPath, [...header(cl.layer), ...apLines, ...cuBody, "M02*"].join("\n") + "\n", "utf8");
    files.push(cuPath);

    const maskPath = path.join(gerberDir, `${slug}-${cl.layer === "F.Cu" ? "F_Mask" : "B_Mask"}.${cl.maskExt}`);
    fs.writeFileSync(maskPath, [...header(`${cl.layer} Mask`), ...apLines, ...maskBody, "M02*"].join("\n") + "\n", "utf8");
    files.push(maskPath);

    const pastePath = path.join(gerberDir, `${slug}-${cl.layer === "F.Cu" ? "F_Paste" : "B_Paste"}.${cl.pasteExt}`);
    fs.writeFileSync(pastePath, [...header(`${cl.layer} Paste`), ...apLines, ...pasteBody, "M02*"].join("\n") + "\n", "utf8");
    files.push(pastePath);

    // Silkscreen courtyard outlines
    const silkBody: string[] = [`%ADD10C,0.120000*%`, `D10*`];
    for (const fp of board.footprints) {
      if (fp.side !== cl.layer) continue;
      const hw = fp.bodyW / 2;
      const hh = fp.bodyH / 2;
      const xA = fp.x - hw;
      const xB = fp.x + hw;
      const yA = flipY(fp.y - hh);
      const yB = flipY(fp.y + hh);
      silkBody.push(
        `X${gCoord(xA)}Y${gCoord(yA)}D02*`,
        `X${gCoord(xB)}Y${gCoord(yA)}D01*`,
        `X${gCoord(xB)}Y${gCoord(yB)}D01*`,
        `X${gCoord(xA)}Y${gCoord(yB)}D01*`,
        `X${gCoord(xA)}Y${gCoord(yA)}D01*`
      );
    }
    const silkPath = path.join(gerberDir, `${slug}-${cl.layer === "F.Cu" ? "F_Silkscreen" : "B_Silkscreen"}.${cl.silkExt}`);
    fs.writeFileSync(silkPath, [...header(`${cl.layer} Silkscreen`), ...silkBody, "M02*"].join("\n") + "\n", "utf8");
    files.push(silkPath);
  }

  // 3. Excellon Drill file (.drl)
  const toolMap = new Map<string, { id: number; dia: number; holes: Array<{ x: number; y: number }> }>();
  let nextT = 1;
  const addHole = (dia: number, x: number, y: number) => {
    const key = dia.toFixed(3);
    let t = toolMap.get(key);
    if (!t) {
      t = { id: nextT++, dia, holes: [] };
      toolMap.set(key, t);
    }
    t.holes.push({ x, y });
  };
  for (const v of board.vias) addHole(v.drill, v.x, v.y);
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (pad.drill && pad.drill > 0) {
        const wp = getWorldPad(fp, pad);
        addHole(pad.drill, wp.x, wp.y);
      }
    }
  }
  const drlLines: string[] = [
    "M48",
    "; Maverick PCBWay Excellon Drill File",
    "FMAT,2",
    "METRIC,TZ",
  ];
  for (const t of toolMap.values()) {
    drlLines.push(`T${t.id}C${t.dia.toFixed(3)}`);
  }
  drlLines.push("%", "G90", "G05");
  for (const t of toolMap.values()) {
    drlLines.push(`T${t.id}`);
    for (const h of t.holes) {
      drlLines.push(`X${h.x.toFixed(3)}Y${flipY(h.y).toFixed(3)}`);
    }
  }
  drlLines.push("T0", "M30");
  const drlPath = path.join(gerberDir, `${slug}-PTH.drl`);
  fs.writeFileSync(drlPath, drlLines.join("\n") + "\n", "utf8");
  files.push(drlPath);

  return files;
}

// ---------------------------------------------------------------------------
// FORMATTED EXCEL BOM (.xlsx) & PICK-AND-PLACE CPL (.csv) GENERATOR
// ---------------------------------------------------------------------------

export interface BomLineItem {
  itemNo: number;
  designators: string;
  qty: number;
  value: string;
  description: string;
  mpn: string;
  packageName: string;
  supplier: string;
  unitPriceUsd: number;
  extPriceUsd: number;
  notes: string;
}

function buildGroupedBomItems(
  project: KicadProjectState,
  board: PcbBoardState,
  plan: EngineeringDesignPlan | null
): BomLineItem[] {
  const planByRef = new Map<string, EngineeringDesignPlan["parts"][number]>();
  for (const pp of plan?.parts || []) {
    planByRef.set(pp.ref.toUpperCase(), pp);
  }
  const schByRef = new Map<string, KicadProjectState["parts"][number]>();
  for (const sp of project.parts) {
    if (!sp.lib.startsWith("power:")) {
      schByRef.set(sp.ref.toUpperCase(), sp);
    }
  }

  const groups = new Map<
    string,
    {
      refs: string[];
      value: string;
      description: string;
      mpn: string;
      packageName: string;
      supplier: string;
      unitPriceUsd: number;
      notes: string;
    }
  >();

  for (const fp of board.footprints) {
    if (fp.role === "mounting_hole") continue;
    const refUp = fp.ref.toUpperCase();
    const pp = planByRef.get(refUp);
    const sp = schByRef.get(refUp);
    const value = pp?.value || fp.value || sp?.value || "";
    const mpn = pp?.partNumber || fp.mpn || sp?.mpn || "Generic / Equivalent";
    const pkg = pp?.package || fp.footprintName.split(":").pop() || fp.footprintName;
    const desc = pp?.purpose || pp?.name || sp?.notes || fp.role.replace(/_/g, " ");
    const supplier = [pp?.chinaSource || "LCSC / SZLCSC", pp?.lcscPart].filter(Boolean).join(" • ");
    const parsedPrice = pp?.approxUsd ? parseFloat(pp.approxUsd.replace(/[^0-9.]/g, "")) : NaN;
    const unitPriceUsd = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : 0.08;
    const notes = [pp?.ratings, pp?.deratingMargin].filter(Boolean).join(" | ");

    const key = `${value.toUpperCase()}|${mpn.toUpperCase()}|${pkg.toUpperCase()}`;
    const existing = groups.get(key);
    if (existing) {
      existing.refs.push(fp.ref);
    } else {
      groups.set(key, {
        refs: [fp.ref],
        value,
        description: desc,
        mpn,
        packageName: pkg,
        supplier,
        unitPriceUsd,
        notes,
      });
    }
  }

  let idx = 1;
  const items: BomLineItem[] = [];
  for (const g of groups.values()) {
    const qty = g.refs.length;
    items.push({
      itemNo: idx++,
      designators: g.refs.join(", "),
      qty,
      value: g.value,
      description: g.description,
      mpn: g.mpn,
      packageName: g.packageName,
      supplier: g.supplier,
      unitPriceUsd: Number(g.unitPriceUsd.toFixed(4)),
      extPriceUsd: Number((g.unitPriceUsd * qty).toFixed(4)),
      notes: g.notes,
    });
  }
  return items;
}

export async function generateExcelBomXlsx(
  project: KicadProjectState,
  board: PcbBoardState,
  plan: EngineeringDesignPlan | null,
  outPath: string
): Promise<{ bomPath: string; lineCount: number; totalParts: number; totalCostUsd: number }> {
  const items = buildGroupedBomItems(project, board, plan);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Maverick Engineering";
  workbook.created = new Date();

  const sheet = workbook.addWorksheet("Bill of Materials", {
    views: [{ state: "frozen", ySplit: 6 }],
  });

  // Title & Metadata Header Block
  sheet.mergeCells("A1:K1");
  const titleCell = sheet.getCell("A1");
  titleCell.value = `${board.projectName} — Bill of Materials (PCBWay / Production Ready)`;
  titleCell.font = { name: "Calibri", size: 15, bold: true, color: { argb: "FFFFFFFF" } };
  titleCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F2942" } };
  titleCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  sheet.getRow(1).height = 28;

  sheet.mergeCells("A2:K2");
  const metaCell = sheet.getCell("A2");
  metaCell.value = `Revision: ${board.rev}   |   Board Size: ${board.widthMm} x ${board.heightMm} mm (${board.options.layers}-Layer FR4 1.6mm)   |   Date: ${new Date().toISOString().slice(0, 10)}`;
  metaCell.font = { name: "Calibri", size: 10, italic: true, color: { argb: "FF1E3A5F" } };
  metaCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8F1FA" } };
  metaCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  sheet.getRow(2).height = 20;

  sheet.mergeCells("A3:K3");
  const specCell = sheet.getCell("A3");
  specCell.value = plan
    ? `Target Specs: ${plan.specs.inputVoltageMinV}V–${plan.specs.inputVoltageMaxV}V In -> ${plan.specs.outputVoltageV}V @ ${plan.specs.outputCurrentA}A Out (${plan.topology})`
    : `Generated from KiCad PCB: ${path.basename(board.pcbPath)}`;
  specCell.font = { name: "Calibri", size: 10, color: { argb: "FF334155" } };
  specCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  sheet.getRow(3).height = 18;

  sheet.getRow(4).height = 8;

  // Column widths
  sheet.columns = [
    { key: "itemNo", width: 8 },
    { key: "designators", width: 16 },
    { key: "qty", width: 7 },
    { key: "value", width: 16 },
    { key: "description", width: 28 },
    { key: "mpn", width: 24 },
    { key: "packageName", width: 24 },
    { key: "supplier", width: 22 },
    { key: "unitPriceUsd", width: 13 },
    { key: "extPriceUsd", width: 14 },
    { key: "notes", width: 32 },
  ];

  // Table Headers on Row 6
  const headerRow = sheet.getRow(6);
  headerRow.values = [
    "Item #",
    "Designators",
    "Qty",
    "Value",
    "Part / Function",
    "Manufacturer PN (MPN)",
    "Package / Footprint",
    "Supplier / LCSC",
    "Unit Est. ($)",
    "Ext. Est. ($)",
    "Ratings & Notes",
  ];
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E40AF" } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    cell.border = {
      top: { style: "thin", color: { argb: "FF0F172A" } },
      bottom: { style: "medium", color: { argb: "FF0F172A" } },
      left: { style: "thin", color: { argb: "FF94A3B8" } },
      right: { style: "thin", color: { argb: "FF94A3B8" } },
    };
  });

  let totalParts = 0;
  let totalCostUsd = 0;

  items.forEach((item, idx) => {
    totalParts += item.qty;
    totalCostUsd += item.extPriceUsd;
    const row = sheet.addRow(item);
    row.height = 20;
    const zebra = idx % 2 === 1 ? "FFF8FAFC" : "FFFFFFFF";
    row.eachCell((cell, colNumber) => {
      cell.font = { name: "Calibri", size: 10, color: { argb: "FF0F172A" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: zebra } };
      cell.alignment = {
        vertical: "middle",
        horizontal: colNumber === 1 || colNumber === 3 ? "center" : colNumber === 9 || colNumber === 10 ? "right" : "left",
        wrapText: true,
      };
      if (colNumber === 9 || colNumber === 10) {
        cell.numFmt = "$#,##0.000";
      }
      cell.border = {
        top: { style: "hair", color: { argb: "FFCBD5E1" } },
        bottom: { style: "hair", color: { argb: "FFCBD5E1" } },
        left: { style: "hair", color: { argb: "FFCBD5E1" } },
        right: { style: "hair", color: { argb: "FFCBD5E1" } },
      };
    });
  });

  // Totals Footer Row
  const totalRow = sheet.addRow([
    "",
    "TOTAL",
    totalParts,
    `${items.length} unique lines`,
    "",
    "",
    "",
    "",
    "",
    Number(totalCostUsd.toFixed(3)),
    "Estimated unit prototype BOM cost (excl. PCB fab & shipping)",
  ]);
  totalRow.height = 24;
  totalRow.eachCell((cell, colNumber) => {
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FF0F172A" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDBEAFE" } };
    cell.alignment = {
      vertical: "middle",
      horizontal: colNumber === 3 ? "center" : colNumber === 10 ? "right" : "left",
    };
    if (colNumber === 10) cell.numFmt = "$#,##0.00";
    cell.border = {
      top: { style: "medium", color: { argb: "FF1E40AF" } },
      bottom: { style: "double", color: { argb: "FF1E40AF" } },
    };
  });

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await workbook.xlsx.writeFile(outPath);

  return {
    bomPath: outPath,
    lineCount: items.length,
    totalParts,
    totalCostUsd: Number(totalCostUsd.toFixed(2)),
  };
}

function writePickAndPlaceCsv(board: PcbBoardState, outPath: string): string {
  const rows = ["Designator,Val,Package,Mid X,Mid Y,Rotation,Layer"];
  for (const fp of board.footprints) {
    if (fp.role === "mounting_hole") continue;
    const relX = (fp.x - board.originX).toFixed(3);
    const relY = (board.heightMm - (fp.y - board.originY)).toFixed(3);
    const layer = fp.side === "B.Cu" ? "bottom" : "top";
    const esc = (s: string) => `"${String(s || "").replace(/"/g, '""')}"`;
    rows.push(
      `${esc(fp.ref)},${esc(fp.value)},${esc(fp.footprintName)},${relX}mm,${relY}mm,${fp.rotation},${layer}`
    );
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, rows.join("\n") + "\n", "utf8");
  return outPath;
}

// ---------------------------------------------------------------------------
// PUBLIC ORCHESTRATOR: PCBWAY GERBERS + DRILL + ZIP + EXCEL BOM + CPL
// ---------------------------------------------------------------------------

export interface PcbManufacturingPackageResult {
  ok: boolean;
  manufacturingDir: string;
  gerberDir: string;
  gerberZipPath: string;
  bomXlsxPath: string;
  cplCsvPath: string;
  gerberFileCount: number;
  usedKicadCli: boolean;
  bomLineCount: number;
  totalParts: number;
  totalCostUsd: number;
  summary: string;
}

export async function packagePcbManufacturing(
  project: KicadProjectState,
  board: PcbBoardState,
  plan: EngineeringDesignPlan | null
): Promise<PcbManufacturingPackageResult> {
  const workspaceRoot = path.resolve(getWorkspaceRoot());
  const projectDir = path.resolve(board.projectDir);
  if (!projectDir.startsWith(workspaceRoot + path.sep)) {
    throw new Error("Project folder is outside the active Maverick workspace.");
  }

  const mfgDir = path.join(projectDir, "Manufacturing");
  const gerberDir = path.join(mfgDir, "Gerbers");
  fs.mkdirSync(gerberDir, { recursive: true });

  // Clean old files inside Gerbers/ so the ZIP only contains fresh current-revision layers
  for (const f of fs.readdirSync(gerberDir)) {
    try {
      fs.unlinkSync(path.join(gerberDir, f));
    } catch {
      // ignore
    }
  }

  // 1. Export Gerbers + Excellon Drill via KiCad CLI (or software RS-274X fallback)
  let gerberFiles: string[] = [];
  let usedKicadCli = false;
  const cliExport = await exportKicadGerbersAndDrill(board.pcbPath, gerberDir);
  if (cliExport.ok && cliExport.files.length > 0) {
    gerberFiles = cliExport.files;
    usedKicadCli = true;
  } else {
    gerberFiles = writeSoftwareFallbackGerbers(board, gerberDir);
    usedKicadCli = false;
  }

  // 2. Zip all Gerbers + Drill files cleanly for PCBWay upload
  const zipPath = path.join(mfgDir, `${board.slug}_PCBWay_Gerbers.zip`);
  const zipEntries = gerberFiles
    .filter((fp) => fs.existsSync(fp) && fs.statSync(fp).isFile())
    .map((fp) => ({
      name: path.basename(fp),
      data: fs.readFileSync(fp),
    }));
  const zipBuf = createZipBuffer(zipEntries);
  fs.writeFileSync(zipPath, zipBuf);

  // 3. Generate formatted Excel Bill of Materials (.xlsx)
  const bomXlsxPath = path.join(mfgDir, `${board.slug}_BOM.xlsx`);
  const bomRes = await generateExcelBomXlsx(project, board, plan, bomXlsxPath);

  // 4. Generate Pick-and-Place Centroid CSV for SMT assembly
  const cplCsvPath = path.join(mfgDir, `${board.slug}_CPL_PickAndPlace.csv`);
  writePickAndPlaceCsv(board, cplCsvPath);

  const relMfg = path.relative(workspaceRoot, mfgDir);
  const summary =
    `PCBWay manufacturing package ready in ${relMfg}: ` +
    `${path.basename(zipPath)} (${zipEntries.length} ${usedKicadCli ? "native KiCad" : "RS-274X"} Gerber & drill files), ` +
    `${path.basename(bomXlsxPath)} (${bomRes.lineCount} BOM lines, ${bomRes.totalParts} parts, ~$${bomRes.totalCostUsd.toFixed(2)} est.), ` +
    `and ${path.basename(cplCsvPath)}.`;

  return {
    ok: true,
    manufacturingDir: mfgDir,
    gerberDir,
    gerberZipPath: zipPath,
    bomXlsxPath,
    cplCsvPath,
    gerberFileCount: zipEntries.length,
    usedKicadCli,
    bomLineCount: bomRes.lineCount,
    totalParts: bomRes.totalParts,
    totalCostUsd: bomRes.totalCostUsd,
    summary,
  };
}
