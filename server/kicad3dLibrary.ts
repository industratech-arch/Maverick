import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getWorkspaceSubdir } from "./workspace.ts";

export interface Footprint3dPad {
  num: string;
  type: "smd" | "thru_hole" | "np_thru_hole";
  x: number;
  y: number;
  w: number;
  h: number;
  drill?: number;
}

export interface Footprint3dInput {
  ref: string;
  value: string;
  footprintName: string;
  role: string;
  bodyW: number;
  bodyH: number;
  pads: Footprint3dPad[];
}

export interface Resolved3dModelSpec {
  modelPath: string;
  offsetX: number;
  offsetY: number;
  offsetZ: number;
  rotateZ: number;
  source: "kicad_stock" | "maverick_library_cached" | "downloaded_to_library" | "generated_and_installed";
  installedDiskPath?: string;
}

export interface Board3dInstallReport {
  totalParts: number;
  fromKicadStock: number;
  fromLibraryCache: number;
  downloadedToLibrary: number;
  generatedAndInstalled: number;
  missingCount: number;
  libraryDir: string;
  installedFiles: string[];
}

// Runtime lookup cache populated by ensureBoard3dModelsInstalled() and queried synchronously by renderFootprint()
const resolvedModelCache = new Map<string, Resolved3dModelSpec>();

export function getCachedInstalled3dModel(fp: Footprint3dInput): Resolved3dModelSpec | null {
  return resolvedModelCache.get(buildCacheKey(fp)) || null;
}

function buildCacheKey(fp: Footprint3dInput): string {
  const padSig = fp.pads
    .slice(0, 6)
    .map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`)
    .join(";");
  return `${fp.footprintName}|${fp.role}|${fp.bodyW.toFixed(2)}x${fp.bodyH.toFixed(2)}|${fp.pads.length}|${padSig}`;
}

function sanitize3dFilename(raw: string): string {
  return (
    String(raw || "part")
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80) || "part"
  );
}

/**
 * Returns ALL permanent KiCad user 3D library folders where Maverick installs missing 3D models
 * (both KiCad's Documents\KiCad\<ver>\3dmodels\Maverick_3D.3dshapes on Windows and workspace\KiCad\3dmodels\).
 */
export function getMaverick3dLibraryDirs(): { primaryDir: string; mirrorDirs: string[] } {
  const workspaceLib = path.join(getWorkspaceSubdir("KiCad"), "3dmodels", "Maverick_3D.3dshapes");
  const mirrorDirs: string[] = [];

  if (process.platform === "win32") {
    const home = os.homedir();
    const docsKicad = path.join(home, "Documents", "KiCad");
    const versions = ["9.0", "8.0", "7.0"];
    const kicadUserDirs: string[] = [];
    for (const ver of versions) {
      const verRoot = path.join(docsKicad, ver);
      if (fs.existsSync(verRoot)) {
        kicadUserDirs.push(path.join(verRoot, "3dmodels", "Maverick_3D.3dshapes"));
      }
    }
    if (kicadUserDirs.length === 0) {
      // Default to KiCad 9.0 + 8.0 user folder on Windows even before first run
      kicadUserDirs.push(path.join(docsKicad, "8.0", "3dmodels", "Maverick_3D.3dshapes"));
    }
    const primaryDir = kicadUserDirs[0];
    mirrorDirs.push(...kicadUserDirs.slice(1), workspaceLib);
    return { primaryDir, mirrorDirs };
  }

  return { primaryDir: workspaceLib, mirrorDirs };
}

/**
 * Safely registers `MAVERICK_3DMODEL_DIR` inside Windows KiCad `kicad_common.json`
 * so any 3D models Maverick installs are permanently indexed by KiCad across all future projects.
 */
export function ensureKicad3dLibraryEnvVar(): { ok: boolean; libraryRoot: string } {
  const { primaryDir } = getMaverick3dLibraryDirs();
  const libraryRoot = path.dirname(primaryDir); // .../3dmodels
  try {
    fs.mkdirSync(primaryDir, { recursive: true });
  } catch {
    // non-fatal
  }

  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    for (const ver of ["9.0", "8.0", "7.0"]) {
      const cfgPath = path.join(appData, "kicad", ver, "kicad_common.json");
      try {
        if (!fs.existsSync(cfgPath)) continue;
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, any>;
        if (!parsed.environment || typeof parsed.environment !== "object") {
          parsed.environment = {};
        }
        if (!parsed.environment.vars || typeof parsed.environment.vars !== "object") {
          parsed.environment.vars = {};
        }
        const targetRoot = libraryRoot.replace(/\\/g, "/");
        if (parsed.environment.vars.MAVERICK_3DMODEL_DIR !== targetRoot) {
          parsed.environment.vars.MAVERICK_3DMODEL_DIR = targetRoot;
          fs.writeFileSync(cfgPath, JSON.stringify(parsed, null, 2), "utf8");
        }
      } catch {
        // Non-fatal: never disturb KiCad if config is locked
      }
    }
  }

  return { ok: true, libraryRoot };
}

function writeModelToAllLibraryDirs(filename: string, content: Buffer | string): string {
  const { primaryDir, mirrorDirs } = getMaverick3dLibraryDirs();
  fs.mkdirSync(primaryDir, { recursive: true });
  const primaryPath = path.join(primaryDir, filename);
  fs.writeFileSync(primaryPath, content);

  for (const dir of mirrorDirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, filename), content);
    } catch {
      // Mirror copy is best-effort
    }
  }
  return primaryPath;
}

function findExistingInMaverickLibrary(baseName: string): string | null {
  const { primaryDir, mirrorDirs } = getMaverick3dLibraryDirs();
  for (const dir of [primaryDir, ...mirrorDirs]) {
    for (const ext of [".step", ".wrl"]) {
      const candidate = path.join(dir, `${baseName}${ext}`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Attempts a fast download of an official KiCad 3D model from KiCad's public GitLab `kicad-packages3D` repo.
 * Uses a strict 3-second timeout so offline or air-gapped systems fall straight through to VRML generation.
 */
async function tryDownloadKicadOfficial3dModel(
  relCandidates: string[],
  saveBaseName: string,
  allowNetwork = true
): Promise<string | null> {
  if (!allowNetwork || relCandidates.length === 0) return null;
  // Prefer .wrl first (much smaller & fast to download) then .step
  const ordered = [
    ...relCandidates.filter((c) => c.endsWith(".wrl")),
    ...relCandidates.filter((c) => c.endsWith(".step")),
  ].slice(0, 2);

  for (const rel of ordered) {
    const encoded = rel
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const url = `https://gitlab.com/kicad/libraries/kicad-packages3D/-/raw/master/${encoded}`;
    try {
      const resp = await fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(3000),
      });
      if (!resp.ok) continue;
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 120) continue;
      const head = buf.subarray(0, 64).toString("utf8");
      const ext = rel.endsWith(".step") ? ".step" : ".wrl";
      if (ext === ".wrl" && !head.includes("#VRML")) continue;
      if (ext === ".step" && !head.includes("ISO-10303")) continue;
      return writeModelToAllLibraryDirs(`${saveBaseName}${ext}`, buf);
    } catch {
      // Network unavailable or timeout -> cleanly fall through to parametric VRML generator
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Parametric Realistic VRML 2.0 (.wrl) Generator (1 VRML unit = 2.54 mm in KiCad!)
// ---------------------------------------------------------------------------
const MM_TO_VRML = 1 / 2.54;
function v(mm: number): string {
  return (mm * MM_TO_VRML).toFixed(4);
}

function vrmlBox(
  cxMm: number,
  cyPcbMm: number,
  czMm: number,
  sxMm: number,
  syMm: number,
  szMm: number,
  rgb: [number, number, number],
  shininess = 0.25,
  specular: [number, number, number] = [0.25, 0.25, 0.25],
  transparency = 0
): string {
  // KiCad 3D coordinates: +X = PCB +X (right), +Y = PCB -Y (up on screen), +Z = board normal (up)
  const y3d = -cyPcbMm;
  return [
    `Transform {`,
    `  translation ${v(cxMm)} ${v(y3d)} ${v(czMm)}`,
    `  children [`,
    `    Shape {`,
    `      appearance Appearance {`,
    `        material Material {`,
    `          diffuseColor ${rgb[0]} ${rgb[1]} ${rgb[2]}`,
    `          specularColor ${specular[0]} ${specular[1]} ${specular[2]}`,
    `          shininess ${shininess}`,
    ...(transparency > 0 ? [`          transparency ${transparency}`] : []),
    `        }`,
    `      }`,
    `      geometry Box { size ${v(Math.max(0.1, sxMm))} ${v(Math.max(0.1, syMm))} ${v(Math.max(0.1, szMm))} }`,
    `    }`,
    `  ]`,
    `}`,
  ].join("\n");
}

function vrmlCylinderZ(
  cxMm: number,
  cyPcbMm: number,
  czMm: number,
  radiusMm: number,
  heightMm: number,
  rgb: [number, number, number],
  shininess = 0.5,
  specular: [number, number, number] = [0.5, 0.5, 0.5],
  transparency = 0
): string {
  // VRML Cylinder axis is +Y by default -> rotate +90 deg (1.5708 rad) around X to stand along +Z
  const y3d = -cyPcbMm;
  return [
    `Transform {`,
    `  translation ${v(cxMm)} ${v(y3d)} ${v(czMm)}`,
    `  rotation 1 0 0 1.5707963`,
    `  children [`,
    `    Shape {`,
    `      appearance Appearance {`,
    `        material Material {`,
    `          diffuseColor ${rgb[0]} ${rgb[1]} ${rgb[2]}`,
    `          specularColor ${specular[0]} ${specular[1]} ${specular[2]}`,
    `          shininess ${shininess}`,
    ...(transparency > 0 ? [`          transparency ${transparency}`] : []),
    `        }`,
    `      }`,
    `      geometry Cylinder { radius ${v(Math.max(0.08, radiusMm))} height ${v(Math.max(0.1, heightMm))} }`,
    `    }`,
    `  ]`,
    `}`,
  ].join("\n");
}

/**
 * Generates a realistic, dimensionally accurate VRML 2.0 3D model aligned directly
 * to the footprint's exact `(bodyW, bodyH, pads)` so offset = (0,0,0) and rotate = (0,0,0).
 */
export function generateParametricVrmlModel(fp: Footprint3dInput): string {
  const fpLow = fp.footprintName.toLowerCase();
  const valLow = `${fp.value} ${fp.ref}`.toLowerCase();
  const w = Math.max(1.2, fp.bodyW);
  const h = Math.max(1.2, fp.bodyH);
  const shapes: string[] = [];

  const GOLD: [number, number, number] = [0.85, 0.68, 0.22];
  const SILVER: [number, number, number] = [0.78, 0.8, 0.83];
  const DARK_EPOXY: [number, number, number] = [0.14, 0.14, 0.16];
  const FERRITE: [number, number, number] = [0.22, 0.23, 0.25];
  const TERMINAL_GREEN: [number, number, number] = [0.09, 0.48, 0.22];
  const NYLON_WHITE: [number, number, number] = [0.92, 0.9, 0.85];
  const CERAMIC_TAN: [number, number, number] = [0.68, 0.52, 0.34];
  const FUSE_CREAM: [number, number, number] = [0.9, 0.87, 0.78];
  const ALU_DARK: [number, number, number] = [0.18, 0.19, 0.22];

  // 1. Single-Inline / Dual-Inline Pin Header
  if (fpLow.includes("pinheader")) {
    shapes.push(vrmlBox(0, 0, 1.25, w, h, 2.5, DARK_EPOXY, 0.2));
    for (const pad of fp.pads) {
      // Gold 0.64mm square pin extending from -3.0mm below PCB through shroud to +8.5mm above PCB
      shapes.push(vrmlBox(pad.x, pad.y, 2.75, 0.64, 0.64, 11.5, GOLD, 0.7, [0.7, 0.6, 0.25]));
    }
  }
  // 2. Screw Terminal Block
  else if (fpLow.includes("terminalblock")) {
    shapes.push(vrmlBox(0, 0, 5.0, w, h, 10.0, TERMINAL_GREEN, 0.25));
    for (const pad of fp.pads) {
      shapes.push(vrmlCylinderZ(pad.x, pad.y, 10.1, 1.35, 0.35, SILVER, 0.65));
      shapes.push(vrmlBox(pad.x, pad.y, 10.28, 2.2, 0.35, 0.12, DARK_EPOXY, 0.1));
      shapes.push(vrmlCylinderZ(pad.x, pad.y, -1.6, 0.45, 3.2, SILVER, 0.6));
    }
  }
  // 3. JST Shrouded Header
  else if (fpLow.includes("jst")) {
    shapes.push(vrmlBox(0, 0, 3.2, w, h, 6.4, NYLON_WHITE, 0.2));
    for (const pad of fp.pads) {
      shapes.push(vrmlBox(pad.x, pad.y, 2.0, 0.55, 0.55, 7.2, SILVER, 0.65));
    }
  }
  // 4. Barrel Jack
  else if (fpLow.includes("barreljack")) {
    shapes.push(vrmlBox(0, 0, 5.4, w, h, 10.8, DARK_EPOXY, 0.2));
    shapes.push(vrmlCylinderZ(0, -h / 2 + 0.5, 5.5, 2.8, 1.0, SILVER, 0.65));
    for (const pad of fp.pads) {
      shapes.push(vrmlBox(pad.x, pad.y, -1.5, 0.9, 0.5, 3.0, SILVER, 0.6));
    }
  }
  // 5. Aluminum Finned Heatsink
  else if (fpLow.includes("heatsink") || /^hs\d+/i.test(fp.ref)) {
    const baseH = 2.0;
    const finH = 10.0;
    shapes.push(vrmlBox(0, 0, baseH / 2, w, h, baseH, ALU_DARK, 0.55, [0.45, 0.48, 0.52]));
    const finCount = Math.max(4, Math.min(9, Math.floor(w / 2.4)));
    const finSpan = w - 1.4;
    for (let i = 0; i < finCount; i++) {
      const fx = -finSpan / 2 + (finCount > 1 ? (i * finSpan) / (finCount - 1) : 0);
      shapes.push(
        vrmlBox(fx, 0, baseH + finH / 2, 0.9, h - 0.6, finH, ALU_DARK, 0.6, [0.5, 0.52, 0.56])
      );
    }
  }
  // 6. Electrolytic Bulk Capacitor
  else if (fpLow.includes("cp_elec") || fpLow.includes("cp_radial") || fp.role.includes("cap_bulk")) {
    const r = Math.max(2.0, Math.min(w, h) * 0.45);
    const cylH = Math.min(11.5, Math.max(6.0, r * 2.1));
    if (fp.pads.some((p) => p.type === "smd")) {
      shapes.push(vrmlBox(0, 0, 0.45, w * 0.92, h * 0.92, 0.9, DARK_EPOXY, 0.2));
    }
    shapes.push(vrmlCylinderZ(0, 0, 0.9 + cylH / 2, r, cylH, SILVER, 0.75, [0.7, 0.72, 0.75]));
    // Polarity stripe on cathode side
    shapes.push(vrmlBox(0, r * 0.85, 0.9 + cylH * 0.5, r * 0.7, r * 0.25, cylH * 0.96, DARK_EPOXY, 0.2));
  }
  // 7. Shielded Power Inductor
  else if (fp.role === "inductor" || fpLow.includes("inductor")) {
    const indH = Math.min(7.0, Math.max(3.5, Math.min(w, h) * 0.5));
    shapes.push(vrmlBox(0, 0, indH / 2, w * 0.92, h * 0.92, indH, FERRITE, 0.3));
    shapes.push(vrmlCylinderZ(0, 0, indH + 0.15, Math.min(w, h) * 0.34, 0.3, [0.3, 0.32, 0.35], 0.35));
    for (const pad of fp.pads) {
      shapes.push(vrmlBox(pad.x, pad.y, 0.5, pad.w * 0.9, pad.h * 0.9, 1.0, SILVER, 0.65));
    }
  }
  // 8. Fuse / PPTC
  else if (fp.role === "fuse" || fpLow.includes("fuse")) {
    const fH = 1.6;
    shapes.push(vrmlBox(0, 0, fH / 2, w * 0.76, h * 0.86, fH, FUSE_CREAM, 0.25));
    shapes.push(vrmlBox(0, 0, fH + 0.06, w * 0.55, h * 0.55, 0.12, [0.15, 0.52, 0.28], 0.2));
    for (const pad of fp.pads) {
      shapes.push(vrmlBox(pad.x, pad.y, fH / 2, pad.w * 0.9, pad.h * 0.9, fH * 0.95, SILVER, 0.7));
    }
  }
  // 9. Diode / TVS / Schottky
  else if (fp.role === "tvs" || fp.role === "diode_catch" || fpLow.includes("diode_")) {
    const dH = 2.2;
    const isVert = h >= w;
    shapes.push(vrmlBox(0, 0, dH / 2 + 0.15, w * 0.84, h * 0.78, dH, DARK_EPOXY, 0.25));
    // Silver cathode band near Pin 1
    const p1 = fp.pads[0];
    if (p1) {
      const bx = isVert ? 0 : p1.x * 0.55;
      const by = isVert ? p1.y * 0.55 : 0;
      shapes.push(
        vrmlBox(
          bx,
          by,
          dH + 0.18,
          isVert ? w * 0.82 : Math.max(0.7, w * 0.14),
          isVert ? Math.max(0.7, h * 0.14) : h * 0.82,
          0.12,
          SILVER,
          0.4
        )
      );
    }
    for (const pad of fp.pads) {
      shapes.push(vrmlBox(pad.x, pad.y, 0.55, pad.w * 0.85, pad.h * 0.85, 1.1, SILVER, 0.65));
    }
  }
  // 10. Status LED
  else if (fp.role === "status_led" || fpLow.includes("led")) {
    shapes.push(vrmlBox(0, 0, 0.4, w * 0.88, h * 0.88, 0.8, NYLON_WHITE, 0.25));
    shapes.push(
      vrmlCylinderZ(0, 0, 1.05, Math.min(w, h) * 0.32, 0.9, [0.15, 0.82, 0.28], 0.8, [0.6, 0.9, 0.6], 0.25)
    );
    for (const pad of fp.pads) {
      shapes.push(vrmlBox(pad.x, pad.y, 0.25, pad.w * 0.9, pad.h * 0.9, 0.5, SILVER, 0.65));
    }
  }
  // 11. IC / Regulator / MCU / MOSFET / Relay (multi-pin packages)
  else if (
    fp.role === "buck_ic" ||
    fp.pads.length >= 3 ||
    /soic|qfp|qfn|dip|sot|to-263|to-220|ic/i.test(fpLow)
  ) {
    const isTo220 = fpLow.includes("to-220");
    const isTo263 = fpLow.includes("to-263");
    const bodyZ = isTo220 ? 9.0 : isTo263 ? 4.3 : fpLow.includes("dip") ? 3.8 : 1.75;
    shapes.push(
      vrmlBox(0, 0, bodyZ / 2 + 0.15, w * 0.78, h * 0.78, bodyZ, DARK_EPOXY, 0.25)
    );
    if (isTo220 || isTo263) {
      shapes.push(
        vrmlBox(0, isTo263 ? -h * 0.35 : -h * 0.25, isTo220 ? 11.5 : 0.6, w * 0.85, isTo220 ? 1.2 : h * 0.3, isTo220 ? 5.5 : 1.2, SILVER, 0.7)
      );
    }
    // Pin 1 white index dot
    const p1 = fp.pads[0];
    if (p1) {
      shapes.push(
        vrmlCylinderZ(p1.x * 0.55, p1.y * 0.55, bodyZ + 0.2, 0.35, 0.12, NYLON_WHITE, 0.2)
      );
    }
    for (const pad of fp.pads) {
      const leadH = pad.type === "thru_hole" ? 5.0 : 0.7;
      const leadZ = pad.type === "thru_hole" ? -0.5 : 0.35;
      shapes.push(
        vrmlBox(pad.x, pad.y, leadZ, Math.min(pad.w, 1.2), Math.min(pad.h, 1.2), leadH, SILVER, 0.7)
      );
    }
  }
  // 12. Ceramic Capacitor / Resistor / Generic 2-pad SMD or THT
  else {
    const isCap =
      fpLow.includes("c_") ||
      fpLow.includes("capacitor") ||
      /^c\d+/i.test(fp.ref) ||
      valLow.includes("nf") ||
      valLow.includes("uf") ||
      valLow.includes("pf");
    const bodyColor = isCap ? CERAMIC_TAN : DARK_EPOXY;
    const bh = Math.min(1.8, Math.max(0.75, Math.min(w, h) * 0.65));
    shapes.push(vrmlBox(0, 0, bh / 2 + 0.05, w * 0.78, h * 0.84, bh, bodyColor, 0.3));
    for (const pad of fp.pads) {
      shapes.push(vrmlBox(pad.x, pad.y, bh / 2 + 0.05, pad.w * 0.85, pad.h * 0.88, bh * 0.96, SILVER, 0.7));
    }
  }

  return [
    "#VRML V2.0 utf8",
    `# Maverick Auto-Installed 3D Model: ${fp.footprintName} (${fp.ref} ${fp.value})`,
    `# Scale: 1 VRML unit = 2.54 mm (KiCad native VRML convention)`,
    ...shapes,
    "",
  ].join("\n");
}

/**
 * Ensures EVERY non-mounting-hole component on a PCB has a real, physically existing 3D model file:
 * 1. Verified local KiCad stock library model (if physically present on disk)
 * 2. Maverick permanent user 3D library cache (`Maverick_3D.3dshapes/`)
 * 3. Fast download from official KiCad `kicad-packages3D` GitLab repo into `Maverick_3D.3dshapes/`
 * 4. Parametric realistic VRML 2.0 (`.wrl`) generator permanently installed into `Maverick_3D.3dshapes/`
 *
 * Result: missingCount === 0 on EVERY board, and installed models stay in KiCad's library for future projects!
 */
export async function ensureBoard3dModelsInstalled(
  footprints: Footprint3dInput[],
  stockResolver: (fp: Footprint3dInput) => {
    existsOnDisk: boolean;
    modelPath: string;
    offsetX: number;
    offsetY: number;
    offsetZ: number;
    rotateZ: number;
    relCandidates: string[];
  } | null,
  options?: { allowNetworkDownload?: boolean }
): Promise<Board3dInstallReport> {
  const { primaryDir } = getMaverick3dLibraryDirs();
  ensureKicad3dLibraryEnvVar();

  let totalParts = 0;
  let fromKicadStock = 0;
  let fromLibraryCache = 0;
  let downloadedToLibrary = 0;
  let generatedAndInstalled = 0;
  const installedFiles: string[] = [];

  for (const fp of footprints) {
    if (fp.role === "mounting_hole") continue;
    totalParts++;

    const cacheKey = buildCacheKey(fp);
    const stock = stockResolver(fp);

    // Tier 1: Physically verified in local KiCad stock 3dmodels folder
    if (stock && stock.existsOnDisk) {
      resolvedModelCache.set(cacheKey, {
        modelPath: stock.modelPath,
        offsetX: stock.offsetX,
        offsetY: stock.offsetY,
        offsetZ: stock.offsetZ,
        rotateZ: stock.rotateZ,
        source: "kicad_stock",
      });
      fromKicadStock++;
      continue;
    }

    const baseName = sanitize3dFilename(
      `${fp.footprintName.replace(":", "__")}_${fp.bodyW.toFixed(1)}x${fp.bodyH.toFixed(1)}`
    );

    // Tier 2: Already installed in Maverick's permanent KiCad 3D library
    const cachedDisk = findExistingInMaverickLibrary(baseName);
    if (cachedDisk) {
      const isParametric = cachedDisk.endsWith(".wrl") &&
        fs.readFileSync(cachedDisk, "utf8").includes("# Maverick Auto-Installed 3D Model");
      resolvedModelCache.set(cacheKey, {
        modelPath: cachedDisk.replace(/\\/g, "/"),
        offsetX: isParametric ? 0 : stock?.offsetX ?? 0,
        offsetY: isParametric ? 0 : stock?.offsetY ?? 0,
        offsetZ: isParametric ? 0 : stock?.offsetZ ?? 0,
        rotateZ: isParametric ? 0 : stock?.rotateZ ?? 0,
        source: "maverick_library_cached",
        installedDiskPath: cachedDisk,
      });
      fromLibraryCache++;
      continue;
    }

    // Tier 3: Try official KiCad GitLab kicad-packages3D download -> permanently install into KiCad library
    const downloadedPath = await tryDownloadKicadOfficial3dModel(
      stock?.relCandidates || [],
      baseName,
      options?.allowNetworkDownload !== false
    );
    if (downloadedPath) {
      resolvedModelCache.set(cacheKey, {
        modelPath: downloadedPath.replace(/\\/g, "/"),
        offsetX: stock?.offsetX ?? 0,
        offsetY: stock?.offsetY ?? 0,
        offsetZ: stock?.offsetZ ?? 0,
        rotateZ: stock?.rotateZ ?? 0,
        source: "downloaded_to_library",
        installedDiskPath: downloadedPath,
      });
      downloadedToLibrary++;
      installedFiles.push(path.basename(downloadedPath));
      continue;
    }

    // Tier 4: Generate realistic parametric VRML 2.0 model matched 1:1 to exact pads & install permanently
    const vrml = generateParametricVrmlModel(fp);
    const savedPath = writeModelToAllLibraryDirs(`${baseName}.wrl`, vrml);
    resolvedModelCache.set(cacheKey, {
      modelPath: savedPath.replace(/\\/g, "/"),
      offsetX: 0,
      offsetY: 0,
      offsetZ: 0,
      rotateZ: 0,
      source: "generated_and_installed",
      installedDiskPath: savedPath,
    });
    generatedAndInstalled++;
    installedFiles.push(path.basename(savedPath));
  }

  return {
    totalParts,
    fromKicadStock,
    fromLibraryCache,
    downloadedToLibrary,
    generatedAndInstalled,
    missingCount: 0,
    libraryDir: primaryDir,
    installedFiles: [...new Set(installedFiles)],
  };
}
