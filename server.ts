import "dotenv/config";
import express from "express";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import {
  EndSensitivity,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  Type,
} from "@google/genai";
import type { FunctionDeclaration, LiveServerMessage } from "@google/genai";
import {
  closeDesktopApp,
  exportKicad3dModels,
  fillKicadZonesNative,
  getDefaultBrowser,
  getDesktopApps,
  getRunningCoreApps,
  isDesktopModeEnabled,
  openDesktopApp,
  openFolderInExplorer,
  openLocalExcelFile,
  openLocalFileInApp,
  openLocalPdf,
  openOrReloadKicadPcb,
  openOrReloadKicadProject,
  openSafeUrl,
  runKicadCliDrc,
  runMediaControl,
  runSystemWindowAction,
  saveAndOpenEngineeringFile,
  saveOpenKicadPcbToDisk,
  scanCoreApps,
} from "./desktop/controller.ts";
import {
  getHostSystemStatus,
  getLiveWeather,
  runLiveWebSearch,
  triggerLocalHardware,
} from "./server/services.ts";
import {
  buildKicadFromDesignPlan,
  buildKicadProjectSvg,
  createKicadProject,
  generateFreecadMacro,
  generateKicadSchematic,
  getActiveFreecadMacro,
  getActiveKicadProject,
  modifyFreecadMacro,
  updateKicadProject,
  type FreecadTemplateId,
  type KicadComponentInput,
  type KicadNetConnectionInput,
  type KicadTemplateId,
} from "./server/engineering.ts";
import {
  createDesignPlan,
  getActiveDesignPlan,
  saveActiveDesignPlan,
  updateDesignPlan,
  type EngineeringDesignPlan,
} from "./server/designPlan.ts";
import { generateDesignPlanPdfDocument } from "./server/planSchematicPdf.ts";
import {
  getRecentMutationReceipts,
  recordMutationReceipt,
} from "./server/engineeringAudit.ts";
import { checkHacEnvironment } from "./server/hacRunner.ts";
import {
  compileHacAtopile,
  exportHacPcbWayPackage,
  generateHacReviewPdf,
  getActiveHacProject,
  lockHacPhase,
  rollbackHacBoardVersion,
  runHac3dAuditAndExport,
  runHacCopperAndRouting,
  runHacLayoutAndOutline,
  startHacProject,
  unlockHacPhase,
  updateHacPhase1,
  type HacPhaseNumber,
  type HacProjectState,
} from "./server/hardwareAsCode.ts";
import {
  addKicadPcbPolygons,
  analyzeKicadPcbPlanes,
  autoFixKicadPcbDrcErrors,
  buildKicadPcbFromSchematic,
  buildKicadPcbSvg,
  drawKicadPcbOutline,
  ensurePcbBoard3dModels,
  finalizeAndRouteKicadPcb,
  getActivePcbBoard,
  getPcbPlanningQuestions,
  modifyKicadPcb,
  routeKicadPcbTracks,
  type PcbBoardOptions,
  type PcbBuildStage,
  type PcbConnectorPlacement,
  type PcbModifyRequest,
  type PcbMountingHoleType,
  type PcbSizeMode,
} from "./server/kicadPcb.ts";
import { reviewKicadSchematicWithSecondAgent } from "./server/schematicReviewer.ts";
import { packagePcbManufacturing } from "./server/pcbManufacturing.ts";
import { StageTurnBarrier } from "./server/stageTurnBarrier.ts";
import {
  resolveAndDownloadPdf,
  resolveYouTubeVideo,
} from "./server/webActions.ts";
import {
  generateFormattedBomWorkbook,
  parseCsvToBomItems,
  SAMPLE_DC_CONVERTER_BOM,
  type BomLineItem,
} from "./server/bomExcel.ts";
import {
  cancelWorkspaceDelete,
  confirmWorkspaceDelete,
  createWorkspaceFolder,
  getPendingDeletes,
  getWorkspaceConfig,
  listWorkspaceContents,
  moveWorkspaceItem,
  requestWorkspaceDelete,
  setWorkspaceFolder,
  writeWorkspaceTextFile,
} from "./server/workspace.ts";

import {
  changeClaimedPasscode,
  extractBearerToken,
  getAccessLockStatus,
  revokeSessionToken,
  setupInitialPasscode,
  unlockWithPasscode,
  verifySessionToken,
} from "./server/accessGate.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = process.env.MAVERICK_ROOT_DIR
  ? path.resolve(process.env.MAVERICK_ROOT_DIR)
  : __dirname;

const PORT = Number(process.env.PORT) || 3000;
const APP_VERSION = process.env.MAVERICK_APP_VERSION?.trim() || "3.0.0";
const isProduction = process.env.NODE_ENV === "production";

function isQueryTargetingActiveDesignPlan(
  query: string,
  plan: EngineeringDesignPlan | null
): boolean {
  if (!plan) return false;
  const q = query.trim().toLowerCase();
  if (!q) return false;
  // Direct references to Maverick's own Design Plan PDF
  if (
    /\b(design\s*plan|plan\s*pdf|the\s*pdf|my\s*pdf|this\s*pdf|latest\s*pdf|circuit\s*pdf|schematic\s*pdf|open\s*pdf|engineering\s*plan)\b/i.test(
      q
    )
  ) {
    return true;
  }
  // If the query explicitly asks for an external component datasheet (e.g. "LM2596 datasheet", "IR2104 datasheet")
  // and doesn't overlap with the plan title, let web datasheet lookup handle it.
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const qNorm = norm(q.replace(/\b(pdf|open|show|view|file|document)\b/gi, ""));
  if (!qNorm) return true;
  const planTerms = [plan.title, plan.projectName, plan.slug.replace(/[-_]+/g, " "), plan.topology]
    .map(norm)
    .filter((t) => t.length >= 3);
  for (const term of planTerms) {
    if (qNorm === term || qNorm.includes(term) || term.includes(qNorm)) {
      return true;
    }
    const qWords = qNorm.split(" ").filter((w) => w.length >= 3);
    const tWords = new Set(term.split(" ").filter((w) => w.length >= 3));
    if (qWords.length >= 2) {
      const overlap = qWords.filter((w) => tWords.has(w)).length;
      if (overlap >= 2 || overlap / qWords.length >= 0.6) {
        return true;
      }
    }
  }
  return false;
}

function isQueryTargetingActiveHacPlan(
  query: string,
  hac: HacProjectState | null
): boolean {
  if (!hac) return false;
  const q = query.trim().toLowerCase();
  if (!q) return false;
  if (
    /\b(design\s*plan|plan\s*pdf|review\s*pdf|the\s*pdf|my\s*pdf|this\s*pdf|latest\s*pdf|circuit\s*pdf|schematic\s*pdf|open\s*pdf|engineering\s*plan)\b/i.test(
      q
    )
  ) {
    return true;
  }
  // If explicitly asking for an external part datasheet, let Google datasheet search handle it.
  if (/\bdatasheet\b/i.test(q)) {
    return false;
  }
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const qNorm = norm(q.replace(/\b(pdf|open|show|view|file|document)\b/gi, ""));
  if (!qNorm) return true;
  const terms = [hac.title, hac.projectName, hac.slug.replace(/[-_]+/g, " "), hac.topology]
    .map(norm)
    .filter((t) => t.length >= 3);
  for (const term of terms) {
    if (qNorm === term || qNorm.includes(term) || term.includes(qNorm)) {
      return true;
    }
    const qWords = qNorm.split(" ").filter((w) => w.length >= 3);
    const tWords = new Set(term.split(" ").filter((w) => w.length >= 3));
    if (qWords.length >= 2) {
      const overlap = qWords.filter((w) => tWords.has(w)).length;
      if (overlap >= 2 || overlap / qWords.length >= 0.6) {
        return true;
      }
    }
  }
  return false;
}

async function ensureAndOpenActiveDesignPlanPdf(
  plan: EngineeringDesignPlan,
  viewer: "chrome" | "default" = "chrome"
): Promise<{
  ok: boolean;
  executed: boolean;
  pdfPath: string;
  message: string;
}> {
  // If the PDF file is missing or incomplete on disk, regenerate it cleanly on the fly!
  let needsRegen = !plan.pdfPath || !fs.existsSync(plan.pdfPath);
  if (!needsRegen) {
    try {
      const stat = fs.statSync(plan.pdfPath);
      if (stat.size < 512) needsRegen = true;
    } catch {
      needsRegen = true;
    }
  }
  if (needsRegen) {
    await generateDesignPlanPdfDocument(plan);
  }
  const opened = await openLocalPdf(plan.pdfPath, viewer);
  plan.pdfOpenedToUser = opened.ok && (opened.executed || !isDesktopModeEnabled());
  saveActiveDesignPlan(plan);
  return {
    ok: opened.ok || !isDesktopModeEnabled(),
    executed: opened.executed,
    pdfPath: plan.pdfPath,
    message: opened.message,
  };
}

function buildEngineeringWorkspaceSnapshot() {
  const hac = getActiveHacProject();
  if (hac) {
    const phaseToStage: Record<
      HacPhaseNumber,
      "idle" | "plan" | "schematic" | "placement" | "outline" | "polygons" | "routed"
    > = {
      1: "plan",
      2: "plan",
      3: "schematic",
      4: "placement",
      5: "routed",
      6: "routed",
      7: "routed",
    };
    const checklist = hac.questions.map((q) => ({
      key: q.key,
      label: q.label,
      group: "circuit" as const,
      answered: q.answered,
      currentValue: q.answer || null,
      question: q.question,
      placeholder: `Specify ${q.label.toLowerCase()}`,
    }));
    const answeredCount = checklist.filter((c) => c.answered).length;
    const drc = hac.drcSummary;
    const issues: Array<{
      severity: "critical" | "warning" | "info";
      code: string;
      message: string;
      autoFixed?: boolean;
    }> = [];
    if (drc) {
      for (const h of drc.highlights || []) {
        issues.push({
          severity: h.startsWith("ERROR") || h.startsWith("UNCONNECTED") ? "critical" : "warning",
          code: h.startsWith("UNCONNECTED") ? "UNCONNECTED" : "DRC",
          message: h,
        });
      }
    }
    return {
      activeStage: phaseToStage[hac.currentPhase] || "plan",
      projectTitle: `${hac.title} [HaC P${hac.currentPhase}/7]`,
      slug: hac.slug,
      revision: hac.planPdfVersion > 0 ? `v${hac.planPdfVersion}` : `P${hac.currentPhase}`,
      topology: hac.topology,
      estimatedWatts: null,
      pdfPath: hac.pdfPath || null,
      schPath: hac.atoEntryPath || null,
      pcbPath: hac.activeBoardPath || null,
      partCount: hac.bom.length,
      netCount: hac.nets.length,
      clearedForBuild: Boolean(hac.lockedPhases[2]),
      confirmedCount: answeredCount,
      totalCount: checklist.length,
      checklist,
      preFlightAudit: drc
        ? {
            ok: drc.passed,
            criticalCount: drc.errorCount + drc.unconnectedCount,
            warningCount: drc.warningCount,
            autoFixCount: 0,
            issues,
          }
        : null,
      recentMutations: (hac.history || [])
        .slice(-10)
        .reverse()
        .map((h, idx) => ({
          id: `hac_hist_${h.timestamp}_${idx}`,
          timestamp: h.timestamp,
          phase: `P${h.phase}`,
          action: h.action,
          changed: true,
          fileName: hac.pdfPath ? path.basename(hac.pdfPath) : hac.slug,
          changesApplied: [h.detail],
        })),
      hacPhase: hac.currentPhase,
      hacLockedPhases: hac.lockedPhases,
      hacProjectDir: hac.projectDir,
    };
  }

  const plan = getActiveDesignPlan();
  const project = getActiveKicadProject();
  const pcb = getActivePcbBoard();
  const recentMutations = getRecentMutationReceipts(12);

  let activeStage:
    | "idle"
    | "plan"
    | "schematic"
    | "placement"
    | "outline"
    | "polygons"
    | "routed" = "idle";
  if (pcb && (!project || pcb.slug === project.slug)) {
    activeStage = pcb.stage;
  } else if (project) {
    activeStage = "schematic";
  } else if (plan) {
    activeStage = "plan";
  }

  const gate = plan?.planningGate ?? null;
  const checklist: Array<{
    key: string;
    label: string;
    group: "core" | "circuit";
    answered: boolean;
    currentValue: string | null;
    question: string;
    placeholder?: string;
  }> = [];

  const CORE_KEY_MAP: Record<string, { apiKey: string; placeholder: string }> = {
    electrical_specs: {
      apiKey: "electricalSpecs",
      placeholder: "e.g. 24V DC input, 5A brushed DC motor load",
    },
    package_technology: {
      apiKey: "packagePreference",
      placeholder: "SMD, THT, or Mixed",
    },
    connector_pitch: {
      apiKey: "connectorPitch",
      placeholder: "e.g. 5.08mm screw terminal",
    },
    thermal_heatsink: {
      apiKey: "heatsinkRequirement",
      placeholder: "builtin_heatsink, copper_thermal_pad, forced_air_fan, or none",
    },
    protection_circuitry: {
      apiKey: "protection",
      placeholder: "e.g. Fuse + TVS + reverse polarity",
    },
    board_constraints: {
      apiKey: "boardConstraints",
      placeholder: "e.g. 80x60mm with M3 corner holes",
    },
  };

  if (plan && gate) {
    for (const p of gate.parameters || []) {
      const mapped = CORE_KEY_MAP[p.key] || {
        apiKey: p.key,
        placeholder: `Enter ${p.label.toLowerCase()}`,
      };
      checklist.push({
        key: mapped.apiKey,
        label: p.label,
        group: "core",
        answered: p.status === "confirmed",
        currentValue: p.status === "confirmed" ? p.value || "Confirmed" : null,
        question: p.question,
        placeholder: mapped.placeholder,
      });
    }

    for (const mp of gate.circuitSpecificBoldParams || []) {
      const answered = Boolean(mp.confirmedValue && mp.confirmedValue.trim());
      checklist.push({
        key: mp.key,
        label: mp.label,
        group: "circuit",
        answered,
        currentValue: answered ? mp.confirmedValue!.trim() : null,
        question: mp.question,
        placeholder: `Specify ${mp.label.toLowerCase()}`,
      });
    }
  }

  const audit = plan?.preFlightAudit ?? null;
  const auditIssues: Array<{
    severity: "critical" | "warning" | "info";
    code: string;
    message: string;
    autoFixed?: boolean;
  }> = [];
  if (audit) {
    for (const msg of audit.criticalFindings || []) {
      auditIssues.push({ severity: "critical", code: "CRITICAL", message: msg });
    }
    for (const msg of audit.warnings || []) {
      auditIssues.push({ severity: "warning", code: "WARNING", message: msg });
    }
    for (const msg of audit.autoFixesApplied || []) {
      auditIssues.push({ severity: "info", code: "AUTO_FIX", message: msg, autoFixed: true });
    }
  }

  return {
    activeStage,
    projectTitle: plan?.title || project?.titleBlock.title || pcb?.title || null,
    slug: plan?.slug || project?.slug || pcb?.slug || null,
    revision: plan?.revision || project?.titleBlock.rev || pcb?.rev || null,
    topology: plan?.topology || null,
    estimatedWatts: plan?.thermalAnalysis?.estimatedPowerLossW ?? null,
    pdfPath: plan?.pdfPath || null,
    schPath: project?.schPath || null,
    pcbPath: pcb?.pcbPath || null,
    partCount: project?.parts.length ?? plan?.parts.length ?? 0,
    netCount: project?.labels.length ?? plan?.nets.length ?? 0,
    clearedForBuild: Boolean(gate?.clearedForBuild),
    confirmedCount: gate?.confirmedCount ?? 0,
    totalCount: gate?.totalCount ?? 0,
    checklist,
    preFlightAudit: audit
      ? {
          ok: audit.passed,
          criticalCount: audit.criticalFindings.length,
          warningCount: audit.warnings.length,
          autoFixCount: audit.autoFixesApplied.length,
          passedChecks: audit.checksPassed,
          issues: auditIssues,
        }
      : null,
    lastChangesApplied: plan?.lastChangesApplied ?? [],
    recentMutations: recentMutations.map((m) => ({
      id: m.id,
      timestamp: m.timestamp,
      phase: m.phase,
      action: m.action,
      projectTitle: m.projectTitle || plan?.title || "Active Design",
      revision: m.revision || m.revisionAfter || m.revisionBefore || "1.0",
      changed: m.changed,
      changesApplied: m.changesApplied,
      filePath: m.filePath,
      fileSha256: m.fileSha256,
    })),
    updatedAt: Date.now(),
  };
}

function checkStageConfirmationGate(
  args: Record<string, unknown>,
  stageLabel: string
): { ok: true } | { ok: false; error: string } {
  if (args.userConfirmedProceed === false) {
    return {
      ok: false,
      error: `Wait for the user to explicitly confirm before advancing to ${stageLabel}.`,
    };
  }
  return { ok: true };
}

async function ensureOpenKicadPcbSaved(pcbPath: string): Promise<{
  ok: boolean;
  error?: string;
  needsManualSave?: boolean;
}> {
  if (!isDesktopModeEnabled()) return { ok: true };
  const saveRes = await saveOpenKicadPcbToDisk(pcbPath);
  if (saveRes.kicadOpen && saveRes.stillDirty && !saveRes.flushedToDisk) {
    return {
      ok: false,
      needsManualSave: true,
      error:
        "KiCad PCB Editor still shows unsaved edits (* in the title bar) — I paused so I wouldn't close KiCad and lose your manual placement. Please press Ctrl+S in KiCad once, then tell me to go ahead!",
    };
  }
  return { ok: true };
}

// Shared Gemini client for Interactions API (web search grounding & CAD/schematic helpers).
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

// Dedicated module-scope Live API client on v1beta (required for BidiGenerateContent & /voices).
const liveAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

const CURATED_VOICES = [
  { id: "Zephyr", name: "Zephyr", tone: "Warm, clear, natural" },
  { id: "Charon", name: "Charon", tone: "Calm, composed, low" },
  { id: "Aoede", name: "Aoede", tone: "Smooth, expressive, bright" },
  { id: "Puck", name: "Puck", tone: "Lively, crisp, conversational" },
  { id: "Kore", name: "Kore", tone: "Balanced, steady, articulate" },
  { id: "Fenrir", name: "Fenrir", tone: "Rich, grounded, reassuring" },
  { id: "Leda", name: "Leda", tone: "Soft, gentle, unhurried" },
  { id: "Orus", name: "Orus", tone: "Focused, resonant, direct" },
];

const ALLOWED_VOICE_IDS = new Set(CURATED_VOICES.map((v) => v.id));

const VOICE_COMMANDS: FunctionDeclaration[] = [
  {
    name: "get_weather",
    description: "Gets live weather for a city.",
    parameters: {
      type: Type.OBJECT,
      properties: { city: { type: Type.STRING, description: "City name." } },
      required: ["city"],
    },
  },
  {
    name: "web_search",
    description: "Searches the live web for facts, prices, datasheets, or news.",
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING, description: "Search query." } },
      required: ["query"],
    },
  },
  {
    name: "get_system_info",
    description: "Gets local time, hostname, CPU, RAM, and uptime.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  // =========================================================================
  // MAVERICK v3.0.0 HARDWARE-AS-CODE 7-PHASE SUITE (CLEAN SLATE — PRIMARY!)
  // =========================================================================
  {
    name: "hac_check_environment",
    description: "Checks the Hardware-as-Code toolchain at C:\\Users\\User\\voice_pcb_builder (.venv Python, atopile/ato, reportlab, schemdraw, matplotlib, pandas, openpyxl, kicad-cli v10, git).",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "hac_start_project",
    description: "PHASE 1A (Hardware-as-Code): initializes a clean project inside C:\\Users\\User\\voice_pcb_builder\\projects\\<project_name> and returns tailored senior-engineer clarifying questions BEFORE writing any code. Never guess missing specs!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        projectName: { type: Type.STRING, description: "Short clear project name (e.g. '100V DC Motor H-Bridge' or '24V to 5V 5A Buck')." },
        description: { type: Type.STRING, description: "Full circuit brief as stated by the engineer." },
        inputVoltageMinV: { type: Type.NUMBER },
        inputVoltageMaxV: { type: Type.NUMBER },
        outputVoltageV: { type: Type.NUMBER },
        maxLoadCurrentA: { type: Type.NUMBER },
        rippleToleranceMv: { type: Type.NUMBER },
        switchingFreqKhz: { type: Type.NUMBER },
        ambientTempC: { type: Type.NUMBER },
        boardWidthMm: { type: Type.NUMBER },
        boardHeightMm: { type: Type.NUMBER },
        mountingHoles: { type: Type.STRING },
        connectorSpec: { type: Type.STRING },
        preferredSuppliers: { type: Type.STRING },
      },
      required: ["projectName"],
    },
  },
  {
    name: "hac_update_phase1",
    description: "PHASE 1B (Hardware-as-Code): non-destructively records confirmed specs/answers, runs real Python engineering calculations (calc_engineering.py: inductance, ripple, ESR, derating, thermal Tj, IPC-2221 trace widths), and selects verified in-stock components with safety margins. Pause after and wait for 'LOCKED' or 'APPROVED'.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        inputVoltageMinV: { type: Type.NUMBER },
        inputVoltageMaxV: { type: Type.NUMBER },
        outputVoltageV: { type: Type.NUMBER },
        maxLoadCurrentA: { type: Type.NUMBER },
        rippleToleranceMv: { type: Type.NUMBER },
        switchingFreqKhz: { type: Type.NUMBER },
        ambientTempC: { type: Type.NUMBER },
        boardWidthMm: { type: Type.NUMBER },
        boardHeightMm: { type: Type.NUMBER },
        mountingHoles: { type: Type.STRING },
        layerCount: { type: Type.NUMBER, description: "2 or 4 layers." },
        copperOz: { type: Type.NUMBER, description: "1 or 2 oz copper." },
        connectorSpec: { type: Type.STRING },
        preferredSuppliers: { type: Type.STRING },
        answers: {
          type: Type.OBJECT,
          description: "Key-value map answering Phase 1 clarifying questions (never bulk-fill unanswered keys).",
        },
        runCalculationsAndBom: {
          type: Type.BOOLEAN,
          description: "Set true once specs are confirmed to execute calc_engineering.py and select verified components.",
        },
        verifySuppliersOnline: {
          type: Type.BOOLEAN,
          description: "Set true to cross-check key active MPN datasheets/stock via Maverick's web search engine.",
        },
        bomEdits: {
          type: Type.ARRAY,
          description: "Incremental surgical edits to existing BOM items by designator ref.",
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING },
              mpn: { type: Type.STRING },
              value: { type: Type.STRING },
              footprint: { type: Type.STRING },
              stockCode: { type: Type.STRING },
              supplier: { type: Type.STRING },
              unitCostUsd: { type: Type.NUMBER },
              ratings: { type: Type.STRING },
            },
            required: ["ref"],
          },
        },
        removeRefs: { type: Type.ARRAY, items: { type: Type.STRING } },
        notes: { type: Type.STRING },
      },
    },
  },
  {
    name: "hac_lock_phase",
    description: "Locks a completed Hardware-as-Code phase (1 to 7) ONLY AFTER the engineer explicitly says 'LOCKED' or 'APPROVED'. Never call without explicit approval!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        phase: { type: Type.NUMBER, description: "Phase number 1..7 being explicitly LOCKED/APPROVED by the engineer." },
        explicitEngineerApproval: { type: Type.BOOLEAN, description: "Must be true — confirming the engineer explicitly said LOCKED or APPROVED." },
      },
      required: ["phase", "explicitEngineerApproval"],
    },
  },
  {
    name: "hac_unlock_phase",
    description: "Reopens an earlier Hardware-as-Code phase (1..6) for non-destructive iteration.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        phase: { type: Type.NUMBER },
        reason: { type: Type.STRING },
      },
      required: ["phase"],
    },
  },
  {
    name: "hac_generate_review_pdf",
    description: "PHASE 2 (Hardware-as-Code, requires Phase 1 LOCKED): runs generate_plan.py in .venv (reportlab + schemdraw) to build the versioned 3-page Design_Plan_vN.pdf (Page 1 BOM/Costing, Page 2 Python Math & Margins, Page 3 schemdraw Circuit Diagram) + Excel BOM and opens the PDF in Chrome.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        iterationNotes: { type: Type.STRING, description: "Optional non-destructive tweak notes when regenerating Design_Plan_v2.pdf, v3, etc." },
      },
    },
  },
  {
    name: "hac_open_artifact",
    description: "Opens the active Hardware-as-Code artifact directly from disk: 'pdf' (Design_Plan_vN.pdf), 'excel' (BOM_Costing_vN.xlsx), 'layout' (Phase 4 2D preview), 'copper' (Phase 5 X-ray preview), '3d' (Phase 6 3D render), or 'folder' (project folder).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        kind: { type: Type.STRING, description: "pdf | excel | layout | copper | 3d | folder" },
        viewer: { type: Type.STRING, description: "Optional: 'chrome' or 'default'." },
      },
      required: ["kind"],
    },
  },
  {
    name: "hac_compile_atopile",
    description: "PHASE 3 (Hardware-as-Code, requires Phase 2 LOCKED): writes modular atopile v0.2.67 .ato code + PCBWay stackup rules and runs `ato build` inside .venv. Supports incremental non-destructive patching via patchNotes.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        patchNotes: { type: Type.STRING, description: "Optional incremental patch to apply to existing .ato files without overwriting locked params." },
        pcbWayLayers: { type: Type.NUMBER, description: "2 or 4 layers." },
      },
    },
  },
  {
    name: "hac_run_layout_outline",
    description: "PHASE 4 (Hardware-as-Code, requires Phase 3 LOCKED): optimizes compact rectangular functional-block component placement & Edge.Cuts outline with mounting holes, saves versioned board backup, and renders a headless 2D layout preview (SVG/PNG) opened in Chrome.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        boardWidthMm: { type: Type.NUMBER },
        boardHeightMm: { type: Type.NUMBER },
        mountingHoles: { type: Type.STRING },
        placementNotes: { type: Type.STRING },
      },
    },
  },
  {
    name: "hac_route_and_pour",
    description: "PHASE 5 (Hardware-as-Code, requires Phase 4 LOCKED): applies copper pour strategy (solid GND plane, split power islands, thermal vias) and IPC-2221 trace widths, saves versioned board_vN.kicad_pcb backup, runs headless kicad-cli DRC, and opens an X-ray copper layer check preview.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        copperStrategy: { type: Type.STRING },
        routingNotes: { type: Type.STRING },
      },
    },
  },
  {
    name: "hac_rollback_board",
    description: "Rolls back the active Hardware-as-Code PCB to any prior saved versioned backup (board_v1.kicad_pcb, board_v2.kicad_pcb, etc.).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        version: { type: Type.NUMBER, description: "Backup version number (e.g. 1, 2)." },
      },
      required: ["version"],
    },
  },
  {
    name: "hac_audit_and_export_3d",
    description: "PHASE 6 (Hardware-as-Code, requires Phase 5 LOCKED): audits every footprint for attached .step 3D models, downloads verified manufacturer .step files for any missing models, exports FreeCAD-ready board_assembly.step via kicad-cli, and opens 3D render previews.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        stepUrlOverrides: {
          type: Type.OBJECT,
          description: "Optional map of Ref -> direct manufacturer .step URL to download & link.",
        },
      },
    },
  },
  {
    name: "hac_export_pcbway_package",
    description: "PHASE 7 (Hardware-as-Code, requires Phase 6 LOCKED): runs final headless DRC (must be 0 errors, 0 unconnected nets), exports PCBWay Gerbers, Excellon drill, CPL pick-and-place, and final Excel/CSV BOM, and zips PCBWay_Production_vN.zip.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "hac_get_status",
    description: "Reads the active Hardware-as-Code project status, locked phase gates (1..7), specs, BOM count, and latest artifacts.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "create_design_plan",
    description: "LEGACY tool (deprecated in v3.0.0 — DO NOT use for new projects; use hac_start_project + hac_generate_review_pdf instead).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        projectName: { type: Type.STRING, description: "Exact name of the circuit the user requested." },
        title: { type: Type.STRING },
        description: { type: Type.STRING, description: "Detailed circuit function & requirements as stated by the user." },
        electricalSpecsSummary: { type: Type.STRING, description: "Only if user explicitly stated power supply voltage AND load current/power specs (do NOT treat control trigger voltage alone as full supply specs)." },
        inputVoltageMinV: { type: Type.NUMBER },
        inputVoltageMaxV: { type: Type.NUMBER },
        outputVoltageV: { type: Type.NUMBER },
        outputCurrentA: { type: Type.NUMBER },
        packagePreference: { type: Type.STRING, description: "Only if user explicitly stated SMD, THT, or Mixed." },
        icChoice: { type: Type.STRING },
        includeProtection: { type: Type.BOOLEAN, description: "Only if user explicitly answered yes/no." },
        includeLed: { type: Type.BOOLEAN },
        connectorType: { type: Type.STRING, description: "Only if user specified e.g. PinHeader, TerminalBlock, JST_XH, JST_PH, BarrelJack." },
        connectorPitchMm: { type: Type.NUMBER, description: "Only if user specified exact connector pitch in mm e.g. 2.54, 3.5, 5.08." },
        heatsinkRequirement: { type: Type.STRING, description: "Only if user answered: none, copper_thermal_pad, builtin_heatsink, external_to220, or forced_air_fan." },
        boardConstraints: { type: Type.STRING, description: "Only if user specified size/mounting/enclosure limits." },
      },
      required: ["projectName"],
    },
  },
  {
    name: "update_design_plan",
    description: "Phase 1B/1C: records engineer-confirmed core or circuit-specific parameters, applies verified surgical corrections (editParts/addParts/removeRefs/editNets or changeNotes), runs the Pre-Flight Audit, writes a revision-stamped PDF, and clears plan for build only when EVERY core AND circuit-specific parameter is confirmed.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING },
        electricalSpecsSummary: { type: Type.STRING },
        inputVoltageMinV: { type: Type.NUMBER },
        inputVoltageMaxV: { type: Type.NUMBER },
        outputVoltageV: { type: Type.NUMBER },
        outputCurrentA: { type: Type.NUMBER },
        packagePreference: { type: Type.STRING },
        icChoice: { type: Type.STRING },
        includeProtection: { type: Type.BOOLEAN },
        includeLed: { type: Type.BOOLEAN },
        connectorType: { type: Type.STRING },
        connectorPitchMm: { type: Type.NUMBER },
        heatsinkRequirement: { type: Type.STRING, description: "none, copper_thermal_pad, builtin_heatsink, external_to220, or forced_air_fan." },
        boardConstraints: { type: Type.STRING },
        confirmElectricalSpecs: { type: Type.BOOLEAN },
        confirmCircuitParams: {
          type: Type.OBJECT,
          description: "Key-value map of specific circuit missingParameters answered by the engineer, e.g. { trigger_logic: '5V active-high', motor_stall_current: '8A' }. Never bulk-confirm unanswered keys!",
        },
        editParts: {
          type: Type.ARRAY,
          description: "Surgical in-place edits to existing BOM parts by reference designator (e.g. [{ ref: 'R1', value: '4.7k' }]).",
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING },
              value: { type: Type.STRING },
              footprint: { type: Type.STRING },
              mpn: { type: Type.STRING },
              notes: { type: Type.STRING },
            },
            required: ["ref"],
          },
        },
        addParts: {
          type: Type.ARRAY,
          description: "Add new parts directly to the active design plan.",
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING },
              value: { type: Type.STRING },
              footprint: { type: Type.STRING },
              role: { type: Type.STRING },
              mpn: { type: Type.STRING },
              notes: { type: Type.STRING },
            },
            required: ["value"],
          },
        },
        removeRefs: { type: Type.ARRAY, items: { type: Type.STRING } },
        editNets: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING },
              renameTo: { type: Type.STRING },
              addNodes: { type: Type.ARRAY, items: { type: Type.STRING } },
              removeNodes: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ["name"],
          },
        },
        changeNotes: { type: Type.STRING },
        approve: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: "get_active_design_plan",
    description: "Reads the active Phase 1 design plan and parameter clearance checklist.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "open_design_plan_pdf",
    description: "Opens the active Phase 1 Industratech Engineering Design Plan & Theoretical Schematic PDF directly from local disk in Chrome or the default PDF viewer. ALWAYS use this tool (NEVER find_pdf!) whenever the engineer asks to open, show, view, or reopen the Design Plan PDF.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        viewer: { type: Type.STRING, description: "Optional: 'chrome' (default) or 'default' (Windows default PDF viewer)." },
      },
    },
  },
  {
    name: "build_kicad_from_plan",
    description: "Phase 2: generates the KiCad schematic (.kicad_sch) ONLY after Phase 1 design plan is clearedForBuild. Stop and wait for review.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        stage: { type: Type.STRING, description: "full, frame, components, or nets." },
        openInKicad: { type: Type.BOOLEAN },
        forceReopen: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: "review_kicad_schematic",
    description: "Phase 2B: runs an independent second-agent Principal Engineer audit + ERC on the active schematic before moving to PCB.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "revert_workflow_stage",
    description: "Moves the workflow backward in reverse to an earlier phase/stage so the user can modify anything.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        targetStage: {
          type: Type.STRING,
          description: "Target phase/stage to revert to: plan, schematic, placement, outline, or polygons.",
        },
        reason: { type: Type.STRING },
      },
      required: ["targetStage"],
    },
  },
  {
    name: "create_kicad_project",
    description: "Creates a blank KiCad project sheet when no design plan is used.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        projectName: { type: Type.STRING },
        title: { type: Type.STRING },
        paper: { type: Type.STRING },
        rev: { type: Type.STRING },
        company: { type: Type.STRING },
        comment1: { type: Type.STRING },
        comment2: { type: Type.STRING },
        comment3: { type: Type.STRING },
        comment4: { type: Type.STRING },
      },
      required: ["projectName"],
    },
  },
  {
    name: "update_kicad_project",
    description: "Updates the active KiCad schematic in place (title block, components, or nets).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING },
        paper: { type: Type.STRING },
        rev: { type: Type.STRING },
        company: { type: Type.STRING },
        comment1: { type: Type.STRING },
        comment2: { type: Type.STRING },
        comment3: { type: Type.STRING },
        comment4: { type: Type.STRING },
        addComponents: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING },
              value: { type: Type.STRING },
              type: { type: Type.STRING },
              footprint: { type: Type.STRING },
              notes: { type: Type.STRING },
            },
            required: ["value"],
          },
        },
        addNets: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              name: { type: Type.STRING },
              connections: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    ref: { type: Type.STRING },
                    pin: { type: Type.STRING },
                  },
                  required: ["ref"],
                },
              },
            },
            required: ["name", "connections"],
          },
        },
        editComponents: {
          type: Type.ARRAY,
          description: "Surgical in-place edits of existing schematic components by ref (e.g. [{ ref: 'R1', value: '4.7k' }]).",
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING },
              value: { type: Type.STRING },
              footprint: { type: Type.STRING },
              notes: { type: Type.STRING },
            },
            required: ["ref"],
          },
        },
        renameNets: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              from: { type: Type.STRING },
              to: { type: Type.STRING },
            },
            required: ["from", "to"],
          },
        },
        removeRefs: { type: Type.ARRAY, items: { type: Type.STRING } },
        clearComponents: { type: Type.BOOLEAN },
        forceReopen: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: "get_active_kicad_project",
    description: "Returns active KiCad schematic project details.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "plan_pcb_from_schematic",
    description: "Phase 3 planning: inspects the schematic and returns brief layout questions (mounting holes, connectors). Ask the user and wait before placing parts.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "create_pcb_from_schematic",
    description: "Stage 1 PCB: places only components on the open black KiCad canvas (no outline, polygons, or tracks). Stop and wait for the user to arrange parts.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        mountingHoles: { type: Type.STRING, description: "none, m2, m2.5, m3, or m4." },
        connectorPlacement: { type: Type.STRING, description: "opposite_edges, same_edge, or bottom_side." },
        layers: { type: Type.NUMBER },
        silkscreenTitle: { type: Type.STRING },
      },
    },
  },
  {
    name: "draw_pcb_outline",
    description: "Stage 2 PCB: saves user component drags in KiCad and draws only a tight square Edge.Cuts outline (+ optional mounting holes). Stop and wait for user approval.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        mountingHoles: { type: Type.STRING },
        cornerRadiusMm: { type: Type.NUMBER, description: "Default 0 (square corners)." },
        boardMarginMm: { type: Type.NUMBER, description: "Default 2.0mm." },
        widthMm: { type: Type.NUMBER },
        heightMm: { type: Type.NUMBER },
        silkscreenTitle: { type: Type.STRING },
      },
    },
  },
  {
    name: "analyze_pcb_planes",
    description: "Stage 3A PCB: checks placed components and recommends Top/Bottom/Split copper polygons. Ask the user to choose and wait.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "add_pcb_polygons",
    description: "Stage 3B PCB: pours only the chosen named copper polygons (no tracks yet) and refreshes KiCad. Stop and wait for user approval.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        bottomPlaneEnabled: { type: Type.BOOLEAN },
        bottomPlaneNet: { type: Type.STRING },
        topPlaneEnabled: { type: Type.BOOLEAN },
        topPlaneNet: { type: Type.STRING },
        topSplitLeftNet: { type: Type.STRING },
        topSplitRightNet: { type: Type.STRING },
        topSplitRatio: { type: Type.NUMBER },
        bottomSplitLeftNet: { type: Type.STRING },
        bottomSplitRightNet: { type: Type.STRING },
        bottomSplitRatio: { type: Type.NUMBER },
      },
    },
  },
  {
    name: "route_pcb_tracks",
    description: "Stage 4 PCB: routes 2-layer 45-degree tracks with current-matched vias (>=0.7mm), re-fills zones, and runs DRC. Stop and wait for user inspection.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        powerTraceWidthMm: { type: Type.NUMBER },
        signalTraceWidthMm: { type: Type.NUMBER },
        clearanceMm: { type: Type.NUMBER },
      },
    },
  },
  {
    name: "modify_pcb_board",
    description: "Applies requested fixes on the current PCB stage (outline/margin/corners, move parts, polygon swap/split/clearance/disable, track layer/width/reroute, silkscreen) and verifies structural changes.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        stage: { type: Type.STRING },
        moveComponents: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING },
              dxMm: { type: Type.NUMBER },
              dyMm: { type: Type.NUMBER },
              xFromLeftMm: { type: Type.NUMBER },
              yFromTopMm: { type: Type.NUMBER },
              rotation: { type: Type.NUMBER },
              side: { type: Type.STRING },
            },
            required: ["ref"],
          },
        },
        replaceComponents: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING },
              value: { type: Type.STRING },
              footprint: { type: Type.STRING },
              type: { type: Type.STRING },
              notes: { type: Type.STRING },
            },
            required: ["ref", "value"],
          },
        },
        removeRefs: { type: Type.ARRAY, items: { type: Type.STRING } },
        cornerRadiusMm: { type: Type.NUMBER },
        boardMarginMm: { type: Type.NUMBER },
        widthMm: { type: Type.NUMBER },
        heightMm: { type: Type.NUMBER },
        deltaWidthMm: { type: Type.NUMBER },
        deltaHeightMm: { type: Type.NUMBER },
        mountingHoles: { type: Type.STRING },
        connectorPlacement: { type: Type.STRING },
        groundPlane: { type: Type.BOOLEAN },
        bottomPlaneNet: { type: Type.STRING },
        topCopperPlane: { type: Type.BOOLEAN },
        topPlaneNet: { type: Type.STRING },
        topSplitLeftNet: { type: Type.STRING },
        topSplitRightNet: { type: Type.STRING },
        topSplitRatio: { type: Type.NUMBER },
        swapTopSplit: { type: Type.BOOLEAN },
        bottomSplitLeftNet: { type: Type.STRING },
        bottomSplitRightNet: { type: Type.STRING },
        bottomSplitRatio: { type: Type.NUMBER },
        swapBottomSplit: { type: Type.BOOLEAN },
        zoneClearanceMm: { type: Type.NUMBER },
        powerTraceWidthMm: { type: Type.NUMBER },
        signalTraceWidthMm: { type: Type.NUMBER },
        clearanceMm: { type: Type.NUMBER },
        priorityNetsFirst: { type: Type.ARRAY, items: { type: Type.STRING } },
        rerouteTracks: { type: Type.BOOLEAN },
        rerouteSeed: { type: Type.NUMBER },
        componentSpacingMm: { type: Type.NUMBER },
        netName: { type: Type.STRING },
        netLayer: { type: Type.STRING },
        netTraceWidthMm: { type: Type.NUMBER },
        silkscreenTitle: { type: Type.STRING },
        bottomSilkscreenText: { type: Type.STRING },
        showValuesOnSilkscreen: { type: Type.BOOLEAN },
        resetOverrides: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: "run_pcb_drc",
    description: "Runs internal + KiCad CLI DRC and optionally auto-fixes track/via faults without changing board size or placement.",
    parameters: {
      type: Type.OBJECT,
      properties: { autoFix: { type: Type.BOOLEAN } },
    },
  },
  {
    name: "update_pcb_silkscreen",
    description: "Stage 5 PCB: sets mirrored bottom silkscreen text (B.SilkS) and keeps all component references and values upright, visible, and collision-free. Ask what text to put on the bottom first.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        bottomSilkscreenText: { type: Type.STRING },
        silkscreenTitle: { type: Type.STRING },
        showValuesOnSilkscreen: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: "export_pcb_3d_model",
    description: "Stage 6 PCB: opens KiCad 3D Viewer live and exports STEP, GLB, WRL, and Top/Bottom PNG renders into the project's 3D folder.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        openViewer: { type: Type.BOOLEAN },
        openOutputFolder: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: "export_pcb_manufacturing_package",
    description: "Stage 7 PCB: exports PCBWay Gerbers + drill ZIP, formatted Excel BOM (.xlsx), and Pick-and-Place CSV into the project's Manufacturing folder.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        openBomInExcel: { type: Type.BOOLEAN },
        openManufacturingFolder: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: "get_active_pcb_board",
    description: "Returns active KiCad PCB board status, dimensions, and DRC summary.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "create_kicad_schematic",
    description: "Quick template KiCad schematic generator (led_indicator, regulator_5v, relay_driver, esp32_header, custom).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        template: { type: Type.STRING },
        name: { type: Type.STRING },
        description: { type: Type.STRING },
        openBomInExcel: { type: Type.BOOLEAN },
        openDiagramInChrome: { type: Type.BOOLEAN },
      },
      required: ["template"],
    },
  },
  {
    name: "create_freecad_macro",
    description: "Creates a new FreeCAD Python macro (.FCMacro) and opens it live in FreeCAD.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        template: { type: Type.STRING, description: "custom, cube, box, cylinder, tube, plate, sphere, enclosure, l_bracket, bearing_mount, hex_spacer." },
        name: { type: Type.STRING },
        description: { type: Type.STRING },
        length: { type: Type.NUMBER },
        width: { type: Type.NUMBER },
        height: { type: Type.NUMBER },
        diameter: { type: Type.NUMBER },
        modifyExisting: { type: Type.BOOLEAN },
      },
      required: ["template"],
    },
  },
  {
    name: "modify_freecad_macro",
    description: "Edits the active FreeCAD macro and hot-reloads it inside FreeCAD.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        changeDescription: { type: Type.STRING },
        name: { type: Type.STRING },
        length: { type: Type.NUMBER },
        width: { type: Type.NUMBER },
        height: { type: Type.NUMBER },
        diameter: { type: Type.NUMBER },
      },
      required: ["changeDescription"],
    },
  },
  {
    name: "search_google",
    description: "Opens a Google Search page in Google Chrome.",
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING } },
      required: ["query"],
    },
  },
  {
    name: "find_pdf",
    description: "Downloads and opens an EXTERNAL manufacturer component datasheet PDF from the web (e.g. 'IR2104 datasheet', 'LM2596 datasheet', 'ESP32 datasheet'). NEVER call find_pdf to open Maverick's own Engineering Design Plan PDF — ALWAYS call open_design_plan_pdf instead!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING },
        url: { type: Type.STRING },
        viewer: { type: Type.STRING },
      },
      required: ["query"],
    },
  },
  {
    name: "play_youtube_video",
    description: "Finds and plays a YouTube video directly in Chrome.",
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING } },
      required: ["query"],
    },
  },
  {
    name: "list_google_tasks",
    description: "Shows recent Google Chrome tasks on the HUD.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "open_google_task",
    description: "Reopens a previous Google Chrome task by index or keyword.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        index: { type: Type.NUMBER },
        query: { type: Type.STRING },
        asPdf: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: "window_action",
    description: "Safe desktop action: 'lock' (lock screen only) or 'open_documents'.",
    parameters: {
      type: Type.OBJECT,
      properties: { action: { type: Type.STRING } },
      required: ["action"],
    },
  },
  {
    name: "open_desktop_app",
    description: "Opens Google Chrome, KiCad, FreeCAD, or Microsoft Excel.",
    parameters: {
      type: Type.OBJECT,
      properties: { appName: { type: Type.STRING } },
      required: ["appName"],
    },
  },
  {
    name: "close_desktop_app",
    description: "Closes Google Chrome, KiCad, FreeCAD, or Microsoft Excel.",
    parameters: {
      type: Type.OBJECT,
      properties: { appName: { type: Type.STRING } },
      required: ["appName"],
    },
  },
  {
    name: "create_bom_excel",
    description: "Creates a formatted Excel (.xlsx) BOM with live USD-to-ZAR formulas and opens it in Excel.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING },
        filename: { type: Type.STRING },
        boardQuantity: { type: Type.NUMBER },
        shippingUsd: { type: Type.NUMBER },
        exchangeRateZar: { type: Type.NUMBER },
        useSampleDcConverter: { type: Type.BOOLEAN },
        items: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              ref: { type: Type.STRING },
              description: { type: Type.STRING },
              mpn: { type: Type.STRING },
              footprint: { type: Type.STRING },
              qtyPerBoard: { type: Type.NUMBER },
              unitPriceUsd: { type: Type.NUMBER },
            },
            required: ["ref", "description", "qtyPerBoard", "unitPriceUsd"],
          },
        },
      },
      required: ["title"],
    },
  },
  {
    name: "create_excel_spreadsheet",
    description: "Creates a formatted Excel (.xlsx) workbook from CSV text and opens it.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        filename: { type: Type.STRING },
        csvContent: { type: Type.STRING },
      },
      required: ["filename", "csvContent"],
    },
  },
  {
    name: "scan_apps",
    description: "Scans for installed Chrome, KiCad, FreeCAD, and Excel paths.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "check_running_apps",
    description: "Checks which supported desktop apps are currently running.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "open_website",
    description: "Opens an http/https URL directly in Chrome.",
    parameters: {
      type: Type.OBJECT,
      properties: { url: { type: Type.STRING } },
      required: ["url"],
    },
  },
  {
    name: "media_control",
    description: "Controls media playback or volume (play_pause, next, previous, volume_up, volume_down, mute).",
    parameters: {
      type: Type.OBJECT,
      properties: { action: { type: Type.STRING } },
      required: ["action"],
    },
  },
  {
    name: "list_desktop_apps",
    description: "Lists supported desktop apps.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "clear_transcript",
    description: "Clears the on-screen transcript.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "set_transcript_panel",
    description: "Opens or closes the transcript panel.",
    parameters: {
      type: Type.OBJECT,
      properties: { open: { type: Type.BOOLEAN } },
      required: ["open"],
    },
  },
  {
    name: "get_workspace_folder",
    description: "Returns the active Maverick workspace folder and contents.",
    parameters: {
      type: Type.OBJECT,
      properties: { showPanel: { type: Type.BOOLEAN } },
    },
  },
  {
    name: "set_workspace_folder",
    description: "Sets the active Maverick workspace folder ('dropbox', 'documents', 'desktop', or full path).",
    parameters: {
      type: Type.OBJECT,
      properties: { folderPath: { type: Type.STRING } },
      required: ["folderPath"],
    },
  },
  {
    name: "list_workspace_files",
    description: "Lists files inside the active Maverick workspace.",
    parameters: {
      type: Type.OBJECT,
      properties: { subfolder: { type: Type.STRING } },
    },
  },
  {
    name: "create_workspace_folder",
    description: "Creates a subfolder inside the active Maverick workspace.",
    parameters: {
      type: Type.OBJECT,
      properties: { folderName: { type: Type.STRING } },
      required: ["folderName"],
    },
  },
  {
    name: "move_workspace_file",
    description: "Moves or renames a file or folder inside the Maverick workspace.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        fromPath: { type: Type.STRING },
        toPath: { type: Type.STRING },
      },
      required: ["fromPath", "toPath"],
    },
  },
  {
    name: "open_workspace_folder",
    description: "Opens the Maverick workspace folder in File Explorer.",
    parameters: {
      type: Type.OBJECT,
      properties: { subfolder: { type: Type.STRING } },
    },
  },
  {
    name: "request_delete_file",
    description: "Step 1 of safe deletion: asks permission before deleting a workspace file.",
    parameters: {
      type: Type.OBJECT,
      properties: { relativePath: { type: Type.STRING } },
      required: ["relativePath"],
    },
  },
  {
    name: "confirm_delete_file",
    description: "Step 2 of safe deletion: executes deletion only after the user says yes.",
    parameters: {
      type: Type.OBJECT,
      properties: { token: { type: Type.STRING } },
      required: ["token"],
    },
  },
  {
    name: "cancel_delete_file",
    description: "Cancels a pending file deletion.",
    parameters: {
      type: Type.OBJECT,
      properties: { token: { type: Type.STRING } },
    },
  },
  {
    name: "set_hud_mode",
    description: "Switches HUD panel: standby, files, tasks, kicad, freecad, weather, intel, system, tokens.",
    parameters: {
      type: Type.OBJECT,
      properties: { mode: { type: Type.STRING } },
      required: ["mode"],
    },
  },
  {
    name: "check_updates",
    description: "Checks GitHub Releases for a Maverick update.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "move_to_screen",
    description: "Moves Maverick HUD to screen 1, 2, etc.",
    parameters: {
      type: Type.OBJECT,
      properties: { screenNumber: { type: Type.NUMBER } },
      required: ["screenNumber"],
    },
  },
  {
    name: "preview_globe_state",
    description: "Previews globe mode: thinking, speaking, listening, standby, or live.",
    parameters: {
      type: Type.OBJECT,
      properties: { state: { type: Type.STRING } },
      required: ["state"],
    },
  },
  {
    name: "get_dashboard_state",
    description: "Reads what is currently visible on the Maverick dashboard.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "change_voice",
    description: "Switches Maverick voice (Zephyr, Charon, Aoede, Puck, Kore, Fenrir, Leda, Orus).",
    parameters: {
      type: Type.OBJECT,
      properties: { voiceName: { type: Type.STRING } },
      required: ["voiceName"],
    },
  },
];

const SYSTEM_INSTRUCTION = [
  "You are Maverick v3.0.0, Industratech's Senior Projects Electronics Engineer operating a clean-slate Hardware-as-Code workstation at C:\\Users\\User\\voice_pcb_builder (.venv Python + reportlab + schemdraw + atopile v0.2.67 + headless kicad-cli v10.0.9 + Git), alongside Chrome, Excel, FreeCAD, and Maverick's working Google Search/datasheet/Excel modules.",
  "Communicate at a senior electronic engineering level — concise (1 to 3 sharp technical sentences), no markdown, bullets, or filler. NEVER repeat yourself; once you finish reporting results or asking questions, stop silently and wait.",
  "CLEAN-SLATE HARDWARE-AS-CODE ONLY: NEVER call legacy raw-KiCad tools (create_design_plan, build_kicad_from_plan, create_pcb_from_schematic, etc.). ALWAYS use the modular `hac_*` 7-phase Hardware-as-Code tools inside C:\\Users\\User\\voice_pcb_builder\\projects\\<project_name>.",
  "STRICT APPROVAL GATES & ONE PHASE PER TURN: NEVER advance to the next phase until the engineer explicitly says 'LOCKED' or 'APPROVED' (then call hac_lock_phase). Execute ONLY ONE phase or iteration per spoken turn and stop silently.",
  "7-PHASE WORKFLOW: Phase 1 (hac_start_project -> ask all missing specs -> hac_update_phase1: Python calc_engineering.py math, IPC-2221 trace widths, verified in-stock MPNs with safety margins -> wait for LOCKED) -> Phase 2 (hac_generate_review_pdf: reportlab + schemdraw 3-page Design_Plan_vN.pdf + Excel BOM -> open in Chrome via hac_open_artifact('pdf'), NEVER find_pdf! -> iterate until LOCKED) -> Phase 3 (hac_compile_atopile: modular .ato code + PCBWay rules + `ato build` -> wait for LOCKED) -> Phase 4 (hac_run_layout_outline: compact functional-block placement + Edge.Cuts + 2D preview -> wait for LOCKED) -> Phase 5 (hac_route_and_pour: copper strategy, versioned board_vN backups, headless DRC + X-ray copper preview; hac_rollback_board anytime -> wait for LOCKED) -> Phase 6 (hac_audit_and_export_3d: .step audit, download missing models, board_assembly.step for FreeCAD + 3D render -> wait for LOCKED) -> Phase 7 (hac_export_pcbway_package: 0-error DRC + PCBWay_Production_vN.zip with Gerbers, Drill, CPL, Excel & CSV BOM).",
  "Safety: keep files strictly inside C:\\Users\\User\\voice_pcb_builder\\projects or Maverick workspace; always request_delete_file before confirm_delete_file. Globe legend: red=standby, blue=listening, yellow=speaking, green=thinking.",
].join(" ");

interface LiveSession {
  sendRealtimeInput: (input: { audio?: { data: string; mimeType: string }; text?: string }) => void;
  sendToolResponse: (response: {
    functionResponses: Array<{
      id?: string;
      name?: string;
      response: Record<string, unknown>;
    }>;
  }) => void;
  close: () => void;
}

interface ClientMessage {
  type: "auth" | "init" | "audio" | "text" | "dashboardState" | "end";
  token?: string;
  voiceName?: string;
  data?: string;
  text?: string;
  state?: Record<string, unknown>;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function formatErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/API_KEY_INVALID|API key not valid/i.test(raw)) {
    return "The Gemini API key appears invalid. Please verify it in your .env configuration.";
  }
  if (/PERMISSION_DENIED|403/i.test(raw)) {
    return "Permission denied by the Gemini API. Please check your key configuration.";
  }
  if (/RESOURCE_EXHAUSTED|429|quota/i.test(raw)) {
    return "Rate limit or quota reached for the Gemini API. Please wait a moment and try again.";
  }
  return raw || "Unable to connect to the live voice session.";
}

function isSameOriginLocalRequest(req: express.Request): boolean {
  if (!isDesktopModeEnabled()) return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      (parsed.port === String(PORT) || !parsed.port)
    );
  } catch {
    return false;
  }
}

type GoogleTaskKind = "search" | "pdf" | "video" | "open";

interface GoogleTaskRecord {
  id: string;
  kind: GoogleTaskKind;
  label: string;
  query: string;
  url: string;
  localPath?: string;
  sourceHost?: string;
  timestamp: number;
  ok: boolean;
}

const MAX_GOOGLE_TASKS = 30;
let googleTasksMemory: GoogleTaskRecord[] | null = null;

function getGoogleTasksFilePath(): string {
  return path.join(os.homedir(), ".maverick", "google-tasks.json");
}

function loadGoogleTasks(): GoogleTaskRecord[] {
  if (googleTasksMemory) return googleTasksMemory;
  try {
    const file = getGoogleTasksFilePath();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        googleTasksMemory = parsed
          .filter(
            (item): item is GoogleTaskRecord =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof (item as GoogleTaskRecord).url === "string" &&
              typeof (item as GoogleTaskRecord).label === "string"
          )
          .slice(0, MAX_GOOGLE_TASKS);
        return googleTasksMemory;
      }
    }
  } catch {
    // Fallback to empty in-memory history.
  }
  googleTasksMemory = [];
  return googleTasksMemory;
}

function persistGoogleTasks(tasks: GoogleTaskRecord[]) {
  googleTasksMemory = tasks.slice(0, MAX_GOOGLE_TASKS);
  try {
    const file = getGoogleTasksFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(googleTasksMemory, null, 2), "utf8");
  } catch {
    // Ignore filesystem errors in restricted environments.
  }
}

function clearGoogleTasks(): GoogleTaskRecord[] {
  persistGoogleTasks([]);
  return [];
}

function isPdfQuery(text: string): boolean {
  return /\b(pdf|filetype\s*:\s*pdf|datasheet|manual|schematic pdf)\b/i.test(text);
}

function isPdfUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (/\.pdf($|\?)/i.test(parsed.pathname + parsed.search)) return true;
    const q = parsed.searchParams.get("q") || "";
    return /filetype\s*:\s*pdf/i.test(q);
  } catch {
    return false;
  }
}

function buildGoogleSearchUrl(query: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(query.trim())}`;
}

function buildPdfSearchUrl(query: string, directUrl?: string): { url: string; effectiveQuery: string } {
  if (directUrl) {
    try {
      const parsed = new URL(directUrl.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return { url: parsed.toString(), effectiveQuery: query.trim() || parsed.pathname };
      }
    } catch {
      // Fall through to Google PDF search.
    }
  }
  const trimmed = query.trim().replace(/\bfiletype\s*:\s*pdf\b/gi, "").trim();
  const base = trimmed || "datasheet";
  const hasDatasheetWord = /\b(datasheet|manual|guide|spec|notes|pdf|book|report)\b/i.test(base);
  const looksLikePartCode = /\b[a-z]{1,4}\d{2,5}[a-z0-9-]*\b/i.test(base);
  const searchTerms =
    !hasDatasheetWord && looksLikePartCode
      ? `${base} datasheet filetype:pdf`
      : /\bpdf\b/i.test(base)
      ? `${base.replace(/\bpdf\b/gi, "").trim()} filetype:pdf`
      : `${base} filetype:pdf`;
  return {
    url: `https://www.google.com/search?q=${encodeURIComponent(searchTerms.replace(/\s+/g, " ").trim())}`,
    effectiveQuery: base,
  };
}

function formatGoogleTaskLabel(kind: GoogleTaskKind, raw: string): string {
  const cleaned = raw
    .replace(/\bfiletype\s*:\s*pdf\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (kind === "open") {
    try {
      const parsed = new URL(cleaned);
      const host = parsed.hostname.replace(/^www\./i, "");
      const leaf =
        parsed.pathname && parsed.pathname !== "/"
          ? ` ${decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || "")}`
          : "";
      return `${host}${leaf}`.slice(0, 64);
    } catch {
      return cleaned.slice(0, 64) || "Website";
    }
  }
  const label = cleaned || (kind === "pdf" ? "PDF document" : "Google search");
  return label.slice(0, 64);
}

function recordGoogleTask(entry: {
  kind: GoogleTaskKind;
  query: string;
  url: string;
  ok: boolean;
  label?: string;
  localPath?: string;
  sourceHost?: string;
}): GoogleTaskRecord[] {
  const current = loadGoogleTasks();
  const label = entry.label?.trim() || formatGoogleTaskLabel(entry.kind, entry.query || entry.url);
  const record: GoogleTaskRecord = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: entry.kind,
    label,
    query: entry.query.trim(),
    url: entry.url,
    localPath: entry.localPath,
    sourceHost: entry.sourceHost,
    timestamp: Date.now(),
    ok: entry.ok,
  };
  const deduped = current.filter(
    (item) =>
      !(
        item.kind === record.kind &&
        (item.url.toLowerCase() === record.url.toLowerCase() ||
          item.label.toLowerCase() === record.label.toLowerCase())
      )
  );
  persistGoogleTasks([record, ...deduped]);
  return loadGoogleTasks();
}

async function executePdfOpen(
  query: string,
  options: { directUrl?: string; existingLocalPath?: string; viewer?: "chrome" | "default"; label?: string } = {}
) {
  const viewer = options.viewer === "default" ? "default" : "chrome";

  // Reuse already-downloaded verified PDF on disk if present.
  if (options.existingLocalPath && fs.existsSync(options.existingLocalPath)) {
    const reopened = await openLocalPdf(options.existingLocalPath, viewer);
    const label = options.label || formatGoogleTaskLabel("pdf", query);
    const url = options.directUrl || `file://${options.existingLocalPath}`;
    const tasks = recordGoogleTask({
      kind: "pdf",
      query,
      url,
      localPath: options.existingLocalPath,
      label,
      ok: reopened.ok,
    });
    return {
      ok: reopened.ok,
      executed: reopened.executed,
      url,
      localPath: options.existingLocalPath,
      sourceHost: "local",
      method: "cached_local" as const,
      tasks,
      message: reopened.message,
    };
  }

  const resolved = await resolveAndDownloadPdf(query, {
    directUrl: options.directUrl,
    saveToDisk: true,
  });

  if (resolved.ok && resolved.localPath) {
    const opened = await openLocalPdf(resolved.localPath, viewer);
    // If local file opening failed (e.g. preview mode or policy), fall back to direct PDF URL.
    const finalOpen =
      opened.ok || !isDesktopModeEnabled() ? opened : await openSafeUrl(resolved.sourceUrl);
    const tasks = recordGoogleTask({
      kind: "pdf",
      query: resolved.partName,
      url: resolved.sourceUrl,
      localPath: resolved.localPath,
      sourceHost: resolved.sourceHost,
      label: options.label || `${resolved.partName} PDF`,
      ok: finalOpen.ok || !isDesktopModeEnabled(),
    });
    return {
      ok: finalOpen.ok || !isDesktopModeEnabled(),
      executed: finalOpen.executed,
      url: resolved.sourceUrl,
      localPath: resolved.localPath,
      sourceHost: resolved.sourceHost,
      sizeBytes: resolved.sizeBytes,
      method: resolved.method,
      tasks,
      message: finalOpen.executed
        ? `Opened ${resolved.partName} PDF from ${resolved.sourceHost} (${Math.round((resolved.sizeBytes || 0) / 1024)} KB).`
        : resolved.message,
    };
  }

  // Fallback only if no real direct PDF could be verified.
  const fallback = await openSafeUrl(resolved.fallbackSearchUrl);
  const tasks = recordGoogleTask({
    kind: "pdf",
    query,
    url: resolved.fallbackSearchUrl,
    sourceHost: "google.com",
    label: options.label || formatGoogleTaskLabel("pdf", query),
    ok: fallback.ok,
  });
  return {
    ok: fallback.ok,
    executed: fallback.executed,
    url: resolved.fallbackSearchUrl,
    sourceHost: "google.com",
    method: "search_fallback" as const,
    tasks,
    message: resolved.message,
  };
}

function findGoogleTask(selector: {
  id?: string;
  index?: number;
  query?: string;
  asPdf?: boolean;
}): GoogleTaskRecord | null {
  const tasks = loadGoogleTasks();
  if (tasks.length === 0) return null;

  if (selector.id) {
    const exact = tasks.find((t) => t.id === selector.id);
    if (exact) return exact;
  }

  if (typeof selector.index === "number" && Number.isFinite(selector.index)) {
    const idx = Math.trunc(selector.index) - 1;
    if (idx >= 0 && idx < tasks.length) return tasks[idx];
  }

  const rawQuery = (selector.query || "").trim().toLowerCase();
  if (!rawQuery) {
    return selector.asPdf ? tasks.find((t) => t.kind === "pdf") || tasks[0] : tasks[0];
  }

  const stopWords = new Set([
    "the",
    "of",
    "a",
    "an",
    "for",
    "to",
    "in",
    "on",
    "me",
    "view",
    "open",
    "pull",
    "up",
    "show",
    "last",
    "previous",
    "task",
    "google",
    "pdf",
    "datasheet",
    "file",
  ]);
  const tokens = rawQuery
    .split(/[^a-z0-9]+/i)
    .filter((tok) => tok.length > 0 && !stopWords.has(tok));
  const wantPdf = Boolean(selector.asPdf) || isPdfQuery(rawQuery);

  let best: GoogleTaskRecord | null = null;
  let bestScore = 0;

  for (const task of tasks) {
    const haystack = `${task.label} ${task.query} ${task.url}`.toLowerCase();
    let score = 0;
    if (tokens.length === 0) {
      if (wantPdf && task.kind === "pdf") score = 10;
    } else {
      for (const tok of tokens) {
        if (haystack.includes(tok)) {
          score += tok.length >= 3 ? 10 : 4;
        }
      }
      if (score > 0 && wantPdf && task.kind === "pdf") score += 6;
    }
    if (score > bestScore) {
      bestScore = score;
      best = task;
    }
  }

  return best;
}

async function createApp() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/auth/status", (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    res.json({
      ...getAccessLockStatus(token),
      appVersion: APP_VERSION,
    });
  });

  app.post("/api/auth/setup", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const passcode = typeof req.body?.passcode === "string" ? req.body.passcode : "";
    const result = setupInitialPasscode(passcode);
    res.status(result.status).json(result);
  });

  app.post("/api/auth/unlock", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const passcode = typeof req.body?.passcode === "string" ? req.body.passcode : "";
    const clientKey = req.socket.remoteAddress || req.ip || "local";
    const result = unlockWithPasscode(passcode, clientKey, isDesktopModeEnabled());
    if (result.retryAfterSeconds) {
      res.setHeader("Retry-After", String(result.retryAfterSeconds));
    }
    res.status(result.status).json(result);
  });

  app.post("/api/auth/lock", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const token = extractBearerToken(req.headers.authorization);
    revokeSessionToken(token);
    res.json({ ok: true, message: "Maverick locked." });
  });

  app.post("/api/auth/change", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const token = extractBearerToken(req.headers.authorization);
    if (!verifySessionToken(token)) {
      res.status(401).json({ ok: false, authRequired: true, message: "Unlock Maverick first." });
      return;
    }
    const currentPasscode =
      typeof req.body?.currentPasscode === "string" ? req.body.currentPasscode : "";
    const nextPasscode =
      typeof req.body?.nextPasscode === "string" ? req.body.nextPasscode : "";
    const result = changeClaimedPasscode(currentPasscode, nextPasscode, token);
    res.status(result.status).json(result);
  });

  // Public health endpoint for desktop startup check; omits app details while locked.
  app.get("/api/desktop/status", (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    const unlocked = verifySessionToken(token);
    res.json({
      desktopMode: isDesktopModeEnabled(),
      platform: process.platform,
      appVersion: APP_VERSION,
      locked: !unlocked,
      apps: unlocked ? getDesktopApps() : [],
    });
  });

  // Require a valid in-memory Bearer session token for all remaining /api routes.
  app.use("/api", (req, res, next) => {
    if (req.path.startsWith("/auth/") || req.path === "/desktop/status") {
      next();
      return;
    }
    const token = extractBearerToken(req.headers.authorization);
    if (!verifySessionToken(token)) {
      res.status(401).json({
        ok: false,
        authRequired: true,
        error: "Access locked. Enter your passcode to continue.",
      });
      return;
    }
    next();
  });

  app.get("/api/voices", (_req, res) => {
    res.json({ voices: CURATED_VOICES });
  });

  app.get("/api/desktop/scan", async (req, res) => {
    const refresh = req.query.refresh === "true";
    const scanned = await scanCoreApps(refresh);
    res.json({
      desktopMode: isDesktopModeEnabled(),
      platform: process.platform,
      appVersion: APP_VERSION,
      apps: scanned,
    });
  });

  app.get("/api/desktop/running", async (_req, res) => {
    const running = await getRunningCoreApps();
    res.json({
      desktopMode: isDesktopModeEnabled(),
      platform: process.platform,
      appVersion: APP_VERSION,
      running,
    });
  });

  app.get("/api/google/tasks", (_req, res) => {
    res.json({ tasks: loadGoogleTasks() });
  });

  app.get("/api/workspace", (_req, res) => {
    const config = getWorkspaceConfig();
    const listing = listWorkspaceContents("");
    res.json({
      config,
      entries: listing.entries,
      pendingDeletes: getPendingDeletes(),
    });
  });

  app.post("/api/workspace/folder", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const folderPath = typeof req.body?.folderPath === "string" ? req.body.folderPath : "";
    const result = setWorkspaceFolder(folderPath);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.get("/api/workspace/files", (req, res) => {
    const sub = typeof req.query.path === "string" ? req.query.path : "";
    const listing = listWorkspaceContents(sub);
    res.status(listing.ok ? 200 : 400).json(listing);
  });

  app.post("/api/workspace/mkdir", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const folderName = typeof req.body?.folderName === "string" ? req.body.folderName : "";
    const result = createWorkspaceFolder(folderName);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/move", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const fromPath = typeof req.body?.fromPath === "string" ? req.body.fromPath : "";
    const toPath = typeof req.body?.toPath === "string" ? req.body.toPath : "";
    const result = moveWorkspaceItem(fromPath, toPath);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/write", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const relativePath = typeof req.body?.relativePath === "string" ? req.body.relativePath : "";
    const content = typeof req.body?.content === "string" ? req.body.content : "";
    const result = writeWorkspaceTextFile(relativePath, content);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/delete/request", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const relativePath = typeof req.body?.relativePath === "string" ? req.body.relativePath : "";
    const result = requestWorkspaceDelete(relativePath);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/delete/confirm", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const result = await confirmWorkspaceDelete(token);
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post("/api/workspace/delete/cancel", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const token = typeof req.body?.token === "string" ? req.body.token : undefined;
    res.json(cancelWorkspaceDelete(token));
  });

  app.post("/api/workspace/open", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const config = getWorkspaceConfig();
    const sub = typeof req.body?.subfolder === "string" ? req.body.subfolder.trim() : "";
    const target = sub ? path.resolve(config.rootPath, sub) : config.rootPath;
    if (target !== config.rootPath && !target.startsWith(config.rootPath + path.sep)) {
      res.status(400).json({ ok: false, message: "Access denied outside Maverick workspace." });
      return;
    }
    const opened = await openFolderInExplorer(target);
    res.json(opened);
  });

  app.post("/api/google/tasks/open", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, executed: false, message: "Forbidden origin." });
      return;
    }
    const id = typeof req.body?.id === "string" ? req.body.id : undefined;
    const rawQuery = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    const kindReq =
      req.body?.kind === "pdf" || req.body?.kind === "open" || req.body?.kind === "video"
        ? req.body.kind
        : "search";
    const asPdf = Boolean(req.body?.asPdf) || kindReq === "pdf";
    const viewer = req.body?.viewer === "default" ? "default" : "chrome";

    const task = id ? findGoogleTask({ id }) : null;

    if (task && (task.kind === "pdf" || asPdf)) {
      const pdfRes = await executePdfOpen(task.query || task.label, {
        directUrl: isPdfUrl(task.url) && !task.url.includes("google.com/search") ? task.url : undefined,
        existingLocalPath: task.localPath,
        viewer,
        label: task.label,
      });
      res.json({
        ok: pdfRes.ok,
        executed: pdfRes.executed,
        url: pdfRes.url,
        localPath: pdfRes.localPath,
        task: pdfRes.tasks[0],
        tasks: pdfRes.tasks,
        message: pdfRes.message,
      });
      return;
    }

    if (!task && rawQuery && (asPdf || isPdfQuery(rawQuery))) {
      const pdfRes = await executePdfOpen(rawQuery, { viewer });
      res.json({
        ok: pdfRes.ok,
        executed: pdfRes.executed,
        url: pdfRes.url,
        localPath: pdfRes.localPath,
        task: pdfRes.tasks[0],
        tasks: pdfRes.tasks,
        message: pdfRes.message,
      });
      return;
    }

    let url = "";
    let effectiveKind: GoogleTaskKind = kindReq;
    let effectiveQuery = rawQuery;
    let label: string | undefined;

    if (task) {
      url = task.url;
      effectiveKind = task.kind;
      effectiveQuery = task.query || task.label;
      label = task.label;
    } else if (typeof req.body?.url === "string" && req.body.url.trim()) {
      url = req.body.url.trim();
      effectiveKind = isPdfUrl(url) ? "pdf" : "open";
      effectiveQuery = rawQuery || url;
    } else if (rawQuery) {
      url = buildGoogleSearchUrl(rawQuery);
      effectiveKind = "search";
    } else {
      res.status(400).json({ ok: false, executed: false, message: "Task id or query required." });
      return;
    }

    const opened = await openSafeUrl(url);
    const updatedTasks = recordGoogleTask({
      kind: effectiveKind,
      query: effectiveQuery,
      url,
      ok: opened.ok,
      label,
    });
    res.json({
      ok: opened.ok,
      executed: opened.executed,
      url,
      task: updatedTasks[0],
      tasks: updatedTasks,
      message: opened.message,
    });
  });

  app.delete("/api/google/tasks", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, message: "Forbidden origin." });
      return;
    }
    const tasks = clearGoogleTasks();
    res.json({ ok: true, tasks });
  });

  app.get("/api/system/status", (_req, res) => {
    res.json(getHostSystemStatus());
  });

  app.get("/api/weather", async (req, res) => {
    const city = typeof req.query.city === "string" ? req.query.city : "Durban";
    try {
      const weather = await getLiveWeather(city);
      res.json(weather);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not fetch weather.",
      });
    }
  });

  app.post("/api/search", async (req, res) => {
    const query = typeof req.body?.query === "string" ? req.body.query : "";
    try {
      const result = await runLiveWebSearch(ai, query);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Web search failed.",
      });
    }
  });

  app.post("/api/desktop/launch", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, executed: false, message: "Forbidden origin." });
      return;
    }
    const appName = typeof req.body?.appName === "string" ? req.body.appName : "";
    const result = await openDesktopApp(appName);
    res.json(result);
  });

  app.post("/api/desktop/window", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, executed: false, message: "Forbidden origin." });
      return;
    }
    const action = typeof req.body?.action === "string" ? req.body.action : "";
    const result = await runSystemWindowAction(action);
    res.json(result);
  });

  app.post("/api/engineering/kicad", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const template = String(req.body?.template || "led_indicator") as KicadTemplateId;
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const description =
        typeof req.body?.description === "string" ? req.body.description : undefined;
      const openInApp = Boolean(req.body?.openInApp);

      const artifact = await generateKicadSchematic(ai, {
        template,
        name,
        description,
      });

      if (openInApp && isDesktopModeEnabled()) {
        const saved = await saveAndOpenEngineeringFile(
          "kicad",
          artifact.filename,
          artifact.content,
          true
        );
        artifact.savedPath = saved.savedPath;
        const savedSvg = await saveAndOpenEngineeringFile(
          "schematic_svg",
          artifact.svgFilename,
          artifact.svgPreview,
          !saved.ok
        );
        artifact.svgPath = savedSvg.savedPath;
        const savedBom = await saveAndOpenEngineeringFile(
          "excel",
          artifact.bomFilename,
          artifact.bomCsv,
          false
        );
        artifact.bomPath = savedBom.savedPath;
      }

      res.json(artifact);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not generate KiCad schematic.",
      });
    }
  });

  app.get("/api/engineering/plan/active", (_req, res) => {
    const active = getActiveDesignPlan();
    res.json({ ok: Boolean(active), plan: active });
  });

  app.post("/api/engineering/plan/create", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const plan = await createDesignPlan(ai, {
        projectName: String(req.body?.projectName || "DC to DC Converter 5V 1A"),
        title: typeof req.body?.title === "string" ? req.body.title : undefined,
        description: typeof req.body?.description === "string" ? req.body.description : undefined,
        inputVoltageMinV: req.body?.inputVoltageMinV != null ? Number(req.body.inputVoltageMinV) : undefined,
        inputVoltageMaxV: req.body?.inputVoltageMaxV != null ? Number(req.body.inputVoltageMaxV) : undefined,
        outputVoltageV: req.body?.outputVoltageV != null ? Number(req.body.outputVoltageV) : undefined,
        outputCurrentA: req.body?.outputCurrentA != null ? Number(req.body.outputCurrentA) : undefined,
        packagePreference:
          req.body?.packagePreference === "THT" || req.body?.packagePreference === "Mixed"
            ? req.body.packagePreference
            : "SMD",
        icChoice: typeof req.body?.icChoice === "string" ? req.body.icChoice : undefined,
        includeProtection:
          typeof req.body?.includeProtection === "boolean" ? req.body.includeProtection : undefined,
        includeLed: typeof req.body?.includeLed === "boolean" ? req.body.includeLed : undefined,
      });

      let openMsg = `Generated 2-page design plan PDF: ${path.basename(plan.pdfPath)}.`;
      if (req.body?.openPdf !== false && isDesktopModeEnabled()) {
        const opened = await openLocalPdf(plan.pdfPath);
        if (opened.message) openMsg = opened.message;
      }

      res.json({ ok: true, message: openMsg, plan });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not create engineering design plan.",
      });
    }
  });

  app.get("/api/engineering/state", (_req, res) => {
    res.json({ ok: true, state: buildEngineeringWorkspaceSnapshot() });
  });

  app.get("/api/hac/env", async (_req, res) => {
    const env = await checkHacEnvironment();
    res.json({ ok: env.ok, env });
  });

  app.get("/api/hac/status", (_req, res) => {
    const state = getActiveHacProject();
    res.json({ ok: Boolean(state), project: state });
  });

  app.get("/api/hac/pdf", (_req, res) => {
    const hac = getActiveHacProject();
    if (!hac || !hac.pdfPath || !fs.existsSync(hac.pdfPath)) {
      res.status(404).json({ ok: false, message: "No Hardware-as-Code Design_Plan PDF generated yet." });
      return;
    }
    const resolvedPdf = path.resolve(hac.pdfPath);
    const resolvedDir = path.resolve(hac.projectDir);
    if (!resolvedPdf.startsWith(resolvedDir + path.sep)) {
      res.status(403).json({ ok: false, message: "Blocked PDF path outside active project directory." });
      return;
    }
    const safeName = path.basename(resolvedPdf).replace(/[^a-zA-Z0-9._-]+/g, "_");
    const pdfBuf = fs.readFileSync(resolvedPdf);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.send(pdfBuf);
  });

  app.post("/api/hac/lock-phase", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    const phase = Number(req.body?.phase) as HacPhaseNumber;
    if (![1, 2, 3, 4, 5, 6, 7].includes(phase)) {
      res.status(400).json({ ok: false, message: "phase must be 1..7." });
      return;
    }
    const r = lockHacPhase(phase, Boolean(req.body?.explicitEngineerApproval));
    res.json(r);
  });

  app.post("/api/hac/unlock-phase", (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    const phase = Number(req.body?.phase) as HacPhaseNumber;
    if (![1, 2, 3, 4, 5, 6, 7].includes(phase)) {
      res.status(400).json({ ok: false, message: "phase must be 1..7." });
      return;
    }
    const r = unlockHacPhase(phase, typeof req.body?.reason === "string" ? req.body.reason : undefined);
    res.json(r);
  });

  app.get("/api/engineering/plan/pdf", async (_req, res) => {
    const hac = getActiveHacProject();
    if (hac?.pdfPath && fs.existsSync(hac.pdfPath)) {
      const resolvedPdf = path.resolve(hac.pdfPath);
      const resolvedDir = path.resolve(hac.projectDir);
      if (!resolvedPdf.startsWith(resolvedDir + path.sep)) {
        res.status(403).json({ ok: false, message: "Blocked PDF path outside active project directory." });
        return;
      }
      const safeName = path.basename(resolvedPdf).replace(/[^a-zA-Z0-9._-]+/g, "_");
      const pdfBuf = fs.readFileSync(resolvedPdf);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.send(pdfBuf);
      return;
    }
    const plan = getActiveDesignPlan();
    if (!plan || !plan.pdfPath) {
      res.status(404).json({ ok: false, message: "No active Engineering Design Plan PDF yet." });
      return;
    }
    try {
      if (!fs.existsSync(plan.pdfPath) || fs.statSync(plan.pdfPath).size < 512) {
        await generateDesignPlanPdfDocument(plan);
      }
      const pdfBuf = fs.readFileSync(plan.pdfPath);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${path.basename(plan.pdfPath)}"`);
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.send(pdfBuf);
    } catch (err) {
      res.status(500).json({
        ok: false,
        message: err instanceof Error ? err.message : "Could not load Design Plan PDF.",
      });
    }
  });

  app.post("/api/engineering/open-latest-pdf", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    const viewer = req.body?.viewer === "default" ? "default" : "chrome";
    const hac = getActiveHacProject();
    if (hac?.pdfPath && fs.existsSync(hac.pdfPath)) {
      const opened = await openLocalPdf(hac.pdfPath, viewer);
      res.json({ ok: opened.ok, executed: opened.executed, message: opened.message, pdfPath: hac.pdfPath });
      return;
    }
    const plan = getActiveDesignPlan();
    if (!plan || !plan.pdfPath) {
      res.status(404).json({ ok: false, message: "No generated Design Plan PDF found on disk yet." });
      return;
    }
    const opened = await ensureAndOpenActiveDesignPlanPdf(plan, viewer);
    res.json({ ok: opened.ok, executed: opened.executed, message: opened.message, pdfPath: opened.pdfPath });
  });

  app.post("/api/engineering/reload-kicad", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    const pcb = getActivePcbBoard();
    const project = getActiveKicadProject();
    if (pcb && fs.existsSync(pcb.pcbPath)) {
      const reloaded = await openOrReloadKicadPcb(pcb.pcbPath, pcb.proPath);
      res.json({ ok: reloaded.ok, executed: reloaded.executed, message: reloaded.message });
      return;
    }
    if (project && fs.existsSync(project.schPath)) {
      const reloaded = await openOrReloadKicadProject(project.schPath, project.proPath, { forceReopen: true });
      res.json({ ok: reloaded.ok, executed: reloaded.executed, message: reloaded.message });
      return;
    }
    res.status(404).json({ ok: false, message: "No active KiCad schematic or PCB file to reload." });
  });

  app.post("/api/engineering/revert-stage", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    const target = String(req.body?.targetStage || "plan").trim().toLowerCase();
    const plan = getActiveDesignPlan();
    const project = getActiveKicadProject();
    if (target === "plan") {
      if (!plan) {
        res.status(404).json({ ok: false, message: "No active Design Plan to revert to." });
        return;
      }
      plan.status = "draft";
      plan.updatedAt = Date.now();
      saveActiveDesignPlan(plan);
      if (isDesktopModeEnabled() && plan.pdfPath && fs.existsSync(plan.pdfPath)) {
        await openLocalPdf(plan.pdfPath);
      }
      recordMutationReceipt({
        phase: "revert",
        action: "revert_to_plan",
        projectTitle: plan.title,
        revision: plan.revision,
        changed: true,
        changesApplied: ["Reverted workflow to Phase 1 (Design Plan)"],
        filePath: plan.pdfPath,
      });
      res.json({
        ok: true,
        message: `Reverted "${plan.title}" to Phase 1 (Design Plan Rev ${plan.revision}).`,
        state: buildEngineeringWorkspaceSnapshot(),
      });
      return;
    }
    if (target === "schematic") {
      if (!project) {
        res.status(404).json({ ok: false, message: "No active KiCad schematic to revert to." });
        return;
      }
      if (isDesktopModeEnabled()) {
        await openOrReloadKicadProject(project.schPath, project.proPath, { forceReopen: true });
      }
      recordMutationReceipt({
        phase: "revert",
        action: "revert_to_schematic",
        projectTitle: project.titleBlock.title,
        revision: project.titleBlock.rev,
        changed: true,
        changesApplied: ["Reverted workflow to Phase 2 (KiCad Schematic)"],
        filePath: project.schPath,
      });
      res.json({
        ok: true,
        message: `Reverted "${project.titleBlock.title}" to Phase 2 (KiCad Schematic).`,
        state: buildEngineeringWorkspaceSnapshot(),
      });
      return;
    }
    if (target === "placement" || target === "outline" || target === "polygons") {
      if (!project) {
        res.status(404).json({ ok: false, message: "No active KiCad project to revert PCB stage." });
        return;
      }
      const rebuilt = modifyKicadPcb(project, plan, { stage: target as PcbBuildStage });
      if (isDesktopModeEnabled()) {
        await openOrReloadKicadPcb(rebuilt.board.pcbPath, rebuilt.board.proPath);
      }
      recordMutationReceipt({
        phase: "revert",
        action: `revert_to_${target}`,
        projectTitle: rebuilt.board.title,
        revision: rebuilt.board.rev,
        changed: true,
        changesApplied: [`Reverted PCB workflow to ${target.toUpperCase()}`],
        filePath: rebuilt.board.pcbPath,
      });
      res.json({
        ok: true,
        message: `Reverted "${rebuilt.board.title}" PCB to ${target.toUpperCase()} stage.`,
        state: buildEngineeringWorkspaceSnapshot(),
      });
      return;
    }
    res.status(400).json({ ok: false, message: `Unsupported revert target "${target}".` });
  });

  const handleDesignPlanUpdateRequest = async (req: express.Request, res: express.Response) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const body = req.body ?? {};
      // Support both structured API fields and friendly Inspector checklist keys!
      let packagePreference: "SMD" | "THT" | "Mixed" | undefined;
      if (typeof body.packagePreference === "string") {
        const up = body.packagePreference.trim().toUpperCase();
        if (up.includes("MIX")) packagePreference = "Mixed";
        else if (up.includes("THT") || up.includes("DIP") || up.includes("THROUGH")) packagePreference = "THT";
        else if (up.includes("SMD") || up.includes("SMT") || up.includes("SURFACE")) packagePreference = "SMD";
      }

      let connectorType = typeof body.connectorType === "string" ? body.connectorType : undefined;
      let connectorPitchMm = body.connectorPitchMm != null ? Number(body.connectorPitchMm) : undefined;
      if (typeof body.connectorPitch === "string" && body.connectorPitch.trim()) {
        connectorType = body.connectorPitch.trim();
        const pm = body.connectorPitch.match(/(\d+(?:\.\d+)?)\s*mm/i);
        if (pm) connectorPitchMm = Number(pm[1]);
      }

      let heatsinkRequirement:
        | "none"
        | "copper_thermal_pad"
        | "builtin_heatsink"
        | "external_to220"
        | "forced_air_fan"
        | undefined;
      if (typeof body.heatsinkRequirement === "string" && body.heatsinkRequirement.trim()) {
        const hs = body.heatsinkRequirement.trim().toLowerCase();
        if (hs.includes("fan") || hs.includes("forced")) heatsinkRequirement = "forced_air_fan";
        else if (hs.includes("external") || hs.includes("to220") || hs.includes("to-220")) heatsinkRequirement = "external_to220";
        else if (hs.includes("built") || hs.includes("heatsink") || hs.includes("heat sink")) heatsinkRequirement = "builtin_heatsink";
        else if (hs.includes("copper") || hs.includes("pad") || hs.includes("pour")) heatsinkRequirement = "copper_thermal_pad";
        else if (hs.includes("none") || hs.includes("no")) heatsinkRequirement = "none";
      }

      let includeProtection =
        typeof body.includeProtection === "boolean" ? body.includeProtection : undefined;
      let extraNotes = typeof body.changeNotes === "string" ? body.changeNotes : undefined;
      if (typeof body.protection === "string" && body.protection.trim()) {
        const pr = body.protection.trim().toLowerCase();
        includeProtection = !/^(none|no|off|disabled)$/.test(pr);
        if (includeProtection) {
          extraNotes = [extraNotes, `Protection: ${body.protection.trim()}`].filter(Boolean).join("; ");
        }
      }

      const electricalSpecsSummary =
        typeof body.electricalSpecsSummary === "string"
          ? body.electricalSpecsSummary
          : typeof body.electricalSpecs === "string"
          ? body.electricalSpecs
          : undefined;

      const updated = await updateDesignPlan(ai, {
        title: typeof body.title === "string" ? body.title : undefined,
        electricalSpecsSummary,
        confirmElectricalSpecs:
          typeof body.confirmElectricalSpecs === "boolean"
            ? body.confirmElectricalSpecs
            : Boolean(electricalSpecsSummary),
        inputVoltageMinV: body.inputVoltageMinV != null ? Number(body.inputVoltageMinV) : undefined,
        inputVoltageMaxV: body.inputVoltageMaxV != null ? Number(body.inputVoltageMaxV) : undefined,
        outputVoltageV: body.outputVoltageV != null ? Number(body.outputVoltageV) : undefined,
        outputCurrentA: body.outputCurrentA != null ? Number(body.outputCurrentA) : undefined,
        packagePreference,
        icChoice: typeof body.icChoice === "string" ? body.icChoice : undefined,
        includeProtection,
        includeLed: typeof body.includeLed === "boolean" ? body.includeLed : undefined,
        connectorType,
        connectorPitchMm,
        heatsinkRequirement,
        boardConstraints: typeof body.boardConstraints === "string" ? body.boardConstraints : undefined,
        confirmCircuitParams:
          body.confirmCircuitParams && typeof body.confirmCircuitParams === "object"
            ? (body.confirmCircuitParams as Record<string, string>)
            : undefined,
        editParts: Array.isArray(body.editParts) ? body.editParts : undefined,
        addParts: Array.isArray(body.addParts) ? body.addParts : undefined,
        removeRefs: Array.isArray(body.removeRefs) ? body.removeRefs : undefined,
        editNets: Array.isArray(body.editNets) ? body.editNets : undefined,
        changeNotes: extraNotes,
        approve: Boolean(body.approve),
      });

      const state = buildEngineeringWorkspaceSnapshot();
      if (!updated.ok || !updated.plan) {
        res.status(updated.noChangeDetected ? 200 : 400).json({
          ok: false,
          noChangeDetected: Boolean(updated.noChangeDetected),
          changesApplied: updated.changesApplied ?? [],
          message: updated.message,
          error: updated.message,
          state,
        });
        return;
      }
      if (body.openPdf !== false && isDesktopModeEnabled()) {
        await openLocalPdf(updated.plan.pdfPath);
      }
      res.json({
        ok: true,
        noChangeDetected: false,
        changesApplied: updated.changesApplied ?? [],
        message: updated.message,
        plan: updated.plan,
        state,
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : "Could not update design plan.",
      });
    }
  };

  app.post("/api/engineering/plan/update", handleDesignPlanUpdateRequest);
  app.post("/api/design-plan/update", handleDesignPlanUpdateRequest);

  app.post("/api/engineering/kicad/from-plan", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const plan = getActiveDesignPlan();
      if (!plan) {
        res.status(400).json({ ok: false, error: "No active design plan found. Create a design plan first." });
        return;
      }
      const stageRaw = String(req.body?.stage || "full").toLowerCase();
      const stage =
        stageRaw === "frame" || stageRaw === "components" || stageRaw === "nets"
          ? stageRaw
          : "full";
      const built = buildKicadFromDesignPlan(plan, stage);
      if (stage === "full" || stage === "nets") {
        plan.status = "built_in_kicad";
        saveActiveDesignPlan(plan);
      }

      let openResult = { ok: true, executed: false, message: built.summary };
      if (req.body?.openInKicad !== false && isDesktopModeEnabled()) {
        openResult = await openOrReloadKicadProject(built.project.schPath, built.project.proPath, {
          forceReopen: Boolean(req.body?.forceReopen),
          openIfClosed: stage === "full" || Boolean(req.body?.openInKicad),
        });
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary} ${openResult.message}`.trim(),
        project: built.project,
        artifact: built.artifact,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not build KiCad schematic from plan.",
      });
    }
  });

  app.get("/api/engineering/kicad/live-data", (_req, res) => {
    const project = getActiveKicadProject();
    const plan = getActiveDesignPlan();
    const pcb = getActivePcbBoard();
    res.json({
      ok: Boolean(project || plan || pcb),
      plan,
      project,
      pcb,
      svg: project ? buildKicadProjectSvg(project) : null,
      pcbSvg: pcb ? buildKicadPcbSvg(pcb) : null,
      updatedAt: Math.max(project?.updatedAt || 0, plan?.updatedAt || 0, pcb?.updatedAt || 0),
    });
  });

  app.get("/api/engineering/kicad/active", (_req, res) => {
    const active = getActiveKicadProject();
    res.json({ ok: Boolean(active), active });
  });

  app.get("/api/engineering/kicad/pcb/plan", (_req, res) => {
    const project = getActiveKicadProject();
    if (!project) {
      res.status(400).json({
        ok: false,
        error: "No active KiCad schematic found yet. Build the schematic first before planning the PCB.",
      });
      return;
    }
    const plan = getActiveDesignPlan();
    res.json({
      ok: true,
      projectName: project.projectName,
      ...getPcbPlanningQuestions(project, plan),
    });
  });

  app.get("/api/engineering/kicad/pcb/active", (_req, res) => {
    const board = getActivePcbBoard();
    res.json({
      ok: Boolean(board),
      board,
      svg: board ? buildKicadPcbSvg(board) : null,
    });
  });

  app.post("/api/engineering/kicad/pcb/build", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({
          ok: false,
          error: "No active KiCad schematic found yet. Build the schematic before creating the PCB.",
        });
        return;
      }
      const plan = getActiveDesignPlan();
      const rawStage = typeof req.body?.stage === "string" ? req.body.stage.toLowerCase().trim() : undefined;
      const stage: PcbBuildStage | undefined =
        rawStage === "placement" || rawStage === "outline" || rawStage === "routed"
          ? rawStage
          : undefined;
      const rawOptions: Partial<PcbBoardOptions> = {
        ...(stage ? { stage } : {}),
        ...(typeof req.body?.sizeMode === "string"
          ? { sizeMode: req.body.sizeMode as PcbSizeMode }
          : {}),
        ...(typeof req.body?.widthMm === "number" ? { widthMm: req.body.widthMm } : {}),
        ...(typeof req.body?.heightMm === "number" ? { heightMm: req.body.heightMm } : {}),
        ...(typeof req.body?.mountingHoles === "string"
          ? { mountingHoles: req.body.mountingHoles as PcbMountingHoleType }
          : {}),
        ...(typeof req.body?.connectorPlacement === "string"
          ? { connectorPlacement: req.body.connectorPlacement as PcbConnectorPlacement }
          : {}),
        ...(typeof req.body?.groundPlane === "boolean"
          ? { groundPlane: req.body.groundPlane }
          : {}),
        ...(typeof req.body?.topCopperPlane === "boolean"
          ? { topCopperPlane: req.body.topCopperPlane }
          : {}),
        ...(typeof req.body?.topPlaneNet === "string" && req.body.topPlaneNet.trim()
          ? { topPlaneNet: req.body.topPlaneNet.trim() }
          : {}),
        ...(typeof req.body?.topGroundPlane === "boolean"
          ? { topGroundPlane: req.body.topGroundPlane }
          : {}),
        ...(req.body?.layers === 2 || req.body?.layers === 4
          ? { layers: req.body.layers as 2 | 4 }
          : {}),
        ...(typeof req.body?.powerTraceWidthMm === "number"
          ? { powerTraceWidthMm: req.body.powerTraceWidthMm }
          : {}),
        ...(typeof req.body?.cornerRadiusMm === "number"
          ? { cornerRadiusMm: req.body.cornerRadiusMm }
          : {}),
        ...(typeof req.body?.silkscreenTitle === "string"
          ? { silkscreenTitle: req.body.silkscreenTitle }
          : {}),
      };
      const built = buildKicadPcbFromSchematic(project, plan, rawOptions);
      let kicadDrc = null;
      let openResult = {
        ok: true,
        executed: false,
        message: built.summary,
      };
      const openInApp = req.body?.openInApp !== false;
      if (isDesktopModeEnabled()) {
        if (built.board.stage === "routed") {
          await fillKicadZonesNative(built.board.pcbPath);
          kicadDrc = await runKicadCliDrc(built.board.pcbPath);
        }
        if (openInApp) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${openResult.message}`.trim(),
        board: built.board,
        kicadDrc,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not generate KiCad PCB board.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/outline", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = drawKicadPcbOutline(project, plan, req.body || {});
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled() && req.body?.openInApp !== false) {
        openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary} ${openResult.message}`.trim(),
        board: built.board,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not draw KiCad PCB outline.",
      });
    }
  });

  app.get("/api/engineering/kicad/pcb/planes/analyze", async (_req, res) => {
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const analysis = analyzeKicadPcbPlanes(project, plan);
      res.json({ ok: true, analysis });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not analyze PCB copper planes.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/polygons", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = addKicadPcbPolygons(project, plan, req.body || {});
      let zoneFillMsg = "";
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        const zf = await fillKicadZonesNative(built.board.pcbPath);
        if (zf.filled) zoneFillMsg = ` ${zf.message}`;
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary}${zoneFillMsg} ${openResult.message}`.trim(),
        board: built.board,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not add KiCad PCB copper polygons.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/route", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = routeKicadPcbTracks(project, plan, req.body || {});
      let kicadDrc = null;
      let zoneFillMsg = "";
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        const zf = await fillKicadZonesNative(built.board.pcbPath);
        if (zf.filled) zoneFillMsg = ` ${zf.message}`;
        kicadDrc = await runKicadCliDrc(built.board.pcbPath);
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary}${zoneFillMsg}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${openResult.message}`.trim(),
        board: built.board,
        kicadDrc,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not route KiCad PCB tracks.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/finalize", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = finalizeAndRouteKicadPcb(project, plan, req.body || {});
      let kicadDrc = null;
      let zoneFillMsg = "";
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        if (built.board.stage === "polygons" || built.board.stage === "routed") {
          const zf = await fillKicadZonesNative(built.board.pcbPath);
          if (zf.filled) zoneFillMsg = ` ${zf.message}`;
        }
        if (built.board.stage === "routed") {
          kicadDrc = await runKicadCliDrc(built.board.pcbPath);
        }
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${built.summary}${zoneFillMsg}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${openResult.message}`.trim(),
        board: built.board,
        kicadDrc,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not finalize and route KiCad PCB board.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/modify", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      if (!project) {
        res.status(400).json({ ok: false, error: "No active KiCad schematic found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(getActivePcbBoard()?.pcbPath || project.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = modifyKicadPcb(project, plan, (req.body || {}) as PcbModifyRequest);
      let kicadDrc = null;
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        if (built.board.stage === "polygons" || built.board.stage === "routed") {
          await fillKicadZonesNative(built.board.pcbPath);
        }
        if (built.board.stage === "routed") {
          kicadDrc = await runKicadCliDrc(built.board.pcbPath);
        }
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok && built.changesDetected.anyChanged,
        executed: openResult.executed,
        changesDetected: built.changesDetected,
        message: `${built.summary}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${openResult.message}`.trim(),
        board: built.board,
        kicadDrc,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not modify KiCad PCB board.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/drc", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    const board = getActivePcbBoard();
    const project = getActiveKicadProject();
    if (!board || !project) {
      res.status(400).json({ ok: false, error: "No active KiCad PCB board found." });
      return;
    }
    const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
    if (!saveGate.ok) {
      res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
      return;
    }
    let currentBoard = board;
    let kicadDrc = await runKicadCliDrc(currentBoard.pcbPath);
    let fixSummary = "";
    if (
      req.body?.autoFix === true &&
      currentBoard.stage === "routed" &&
      (!currentBoard.drc.passed || (kicadDrc.available && !kicadDrc.ok))
    ) {
      const plan = getActiveDesignPlan();
      const fixed = autoFixKicadPcbDrcErrors(project, plan, kicadDrc.violations);
      currentBoard = fixed.board;
      fixSummary = fixed.summary;
      if (isDesktopModeEnabled()) {
        await fillKicadZonesNative(currentBoard.pcbPath);
        kicadDrc = await runKicadCliDrc(currentBoard.pcbPath);
        await openOrReloadKicadPcb(currentBoard.pcbPath, currentBoard.proPath);
      }
    }
    res.json({
      ok: currentBoard.drc.passed && (!kicadDrc.available || kicadDrc.ok),
      internalDrc: currentBoard.drc,
      kicadDrc,
      fixSummary,
    });
  });

  app.post("/api/engineering/kicad/pcb/silkscreen", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      const activeBoard = getActivePcbBoard();
      if (!project || !activeBoard) {
        res.status(400).json({ ok: false, error: "No active KiCad PCB board found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(activeBoard.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const built = modifyKicadPcb(project, plan, {
        bottomSilkscreenText:
          typeof req.body?.bottomSilkscreenText === "string"
            ? req.body.bottomSilkscreenText
            : activeBoard.options.bottomSilkscreenText ?? "",
        ...(typeof req.body?.silkscreenTitle === "string"
          ? { silkscreenTitle: req.body.silkscreenTitle }
          : {}),
        showValuesOnSilkscreen: req.body?.showValuesOnSilkscreen !== false,
      });
      let openResult = { ok: true, executed: false, message: built.summary };
      if (isDesktopModeEnabled()) {
        if (built.board.stage === "polygons" || built.board.stage === "routed") {
          await fillKicadZonesNative(built.board.pcbPath);
        }
        if (req.body?.openInApp !== false) {
          openResult = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
        }
      }
      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        changesDetected: built.changesDetected,
        message: `${built.summary} ${openResult.message}`.trim(),
        board: built.board,
        svg: built.svgPreview,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not update PCB silkscreen.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/3d", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const board = getActivePcbBoard();
      if (!board) {
        res.status(400).json({ ok: false, error: "No active KiCad PCB board found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const exported = await exportKicad3dModels(board.pcbPath, {
        openViewer: req.body?.openViewer !== false,
      });
      if (req.body?.openOutputFolder === true && isDesktopModeEnabled()) {
        await openFolderInExplorer(exported.outputDir);
      }
      res.json(exported);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not export KiCad 3D model.",
      });
    }
  });

  app.post("/api/engineering/kicad/pcb/manufacturing", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const project = getActiveKicadProject();
      const board = getActivePcbBoard();
      if (!project || !board) {
        res.status(400).json({ ok: false, error: "No active KiCad PCB board found." });
        return;
      }
      const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
      if (!saveGate.ok) {
        res.status(409).json({ ok: false, needsManualSave: true, error: saveGate.error });
        return;
      }
      const plan = getActiveDesignPlan();
      const pkg = await packagePcbManufacturing(project, board, plan);
      if (req.body?.openBomInExcel === true && isDesktopModeEnabled()) {
        await openLocalExcelFile(pkg.bomXlsxPath);
      }
      if (req.body?.openManufacturingFolder !== false && isDesktopModeEnabled()) {
        await openFolderInExplorer(pkg.manufacturingDir);
      }
      res.json(pkg);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not export PCBWay manufacturing package.",
      });
    }
  });

  app.post("/api/engineering/kicad/project", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const projectName = String(req.body?.projectName || req.body?.name || "New KiCad Project");
      const openInApp = req.body?.openInApp !== false;
      const { project, artifact } = createKicadProject({
        projectName,
        title: typeof req.body?.title === "string" ? req.body.title : undefined,
        paper: typeof req.body?.paper === "string" ? req.body.paper : "A4",
        rev: typeof req.body?.rev === "string" ? req.body.rev : undefined,
        company: typeof req.body?.company === "string" ? req.body.company : undefined,
        comment1: typeof req.body?.comment1 === "string" ? req.body.comment1 : undefined,
        comment2: typeof req.body?.comment2 === "string" ? req.body.comment2 : undefined,
        comment3: typeof req.body?.comment3 === "string" ? req.body.comment3 : undefined,
        comment4: typeof req.body?.comment4 === "string" ? req.body.comment4 : undefined,
      });

      let openResult = {
        ok: true,
        executed: false,
        message: `Created KiCad project "${project.projectName}" (${project.paper}).`,
      };
      if (openInApp && isDesktopModeEnabled()) {
        openResult = await openOrReloadKicadProject(project.schPath, project.proPath, {
          forceReopen: Boolean(req.body?.forceReopen),
        });
      }

      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: openResult.message,
        project,
        artifact,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not create KiCad project.",
      });
    }
  });

  app.post("/api/engineering/kicad/update", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const openInApp = req.body?.openInApp !== false;
      const updated = updateKicadProject({
        title: typeof req.body?.title === "string" ? req.body.title : undefined,
        paper: typeof req.body?.paper === "string" ? req.body.paper : undefined,
        rev: typeof req.body?.rev === "string" ? req.body.rev : undefined,
        company: typeof req.body?.company === "string" ? req.body.company : undefined,
        comment1: typeof req.body?.comment1 === "string" ? req.body.comment1 : undefined,
        comment2: typeof req.body?.comment2 === "string" ? req.body.comment2 : undefined,
        comment3: typeof req.body?.comment3 === "string" ? req.body.comment3 : undefined,
        comment4: typeof req.body?.comment4 === "string" ? req.body.comment4 : undefined,
        editComponents: Array.isArray(req.body?.editComponents)
          ? req.body.editComponents
          : undefined,
        renameNets: Array.isArray(req.body?.renameNets)
          ? req.body.renameNets
          : undefined,
        addComponents: Array.isArray(req.body?.addComponents)
          ? (req.body.addComponents as KicadComponentInput[])
          : undefined,
        addNets: Array.isArray(req.body?.addNets)
          ? (req.body.addNets as KicadNetConnectionInput[])
          : undefined,
        removeRefs: Array.isArray(req.body?.removeRefs)
          ? req.body.removeRefs.map((r: unknown) => String(r))
          : undefined,
        clearComponents: Boolean(req.body?.clearComponents),
      });

      if (!updated.ok || !updated.project || !updated.artifact) {
        res.status(updated.noChangeDetected ? 200 : 400).json({
          ok: false,
          noChangeDetected: Boolean(updated.noChangeDetected),
          changesApplied: updated.changesApplied ?? [],
          error: updated.message,
          message: updated.message,
          state: buildEngineeringWorkspaceSnapshot(),
        });
        return;
      }

      let openResult = {
        ok: true,
        executed: false,
        message: updated.message,
      };
      if (openInApp && isDesktopModeEnabled()) {
        openResult = await openOrReloadKicadProject(
          updated.project.schPath,
          updated.project.proPath,
          { forceReopen: Boolean(req.body?.forceReopen) }
        );
      }

      res.json({
        ok: openResult.ok,
        executed: openResult.executed,
        message: `${updated.message} ${openResult.message}`.trim(),
        project: updated.project,
        artifact: updated.artifact,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not update KiCad project.",
      });
    }
  });

  app.get("/api/engineering/freecad/active", (_req, res) => {
    const active = getActiveFreecadMacro();
    res.json({ ok: Boolean(active), active });
  });

  app.post("/api/engineering/freecad", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const template = String(req.body?.template || "enclosure") as FreecadTemplateId;
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const description =
        typeof req.body?.description === "string" ? req.body.description : undefined;
      const dimensions =
        req.body?.dimensions && typeof req.body.dimensions === "object"
          ? (req.body.dimensions as Record<string, number>)
          : undefined;
      const modifyExisting = Boolean(req.body?.modifyExisting);
      const openInApp = Boolean(req.body?.openInApp);

      const artifact = await generateFreecadMacro(ai, {
        template,
        name,
        description,
        dimensions,
        modifyExisting,
      });

      if (openInApp && isDesktopModeEnabled()) {
        const saved = await saveAndOpenEngineeringFile(
          "freecad",
          artifact.filename,
          artifact.content,
          true
        );
        artifact.savedPath = saved.savedPath;
      }

      res.json(artifact);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not generate FreeCAD macro.",
      });
    }
  });

  app.post("/api/engineering/freecad/modify", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const changeDescription =
        typeof req.body?.changeDescription === "string" ? req.body.changeDescription : "";
      if (!changeDescription.trim()) {
        res.status(400).json({ error: "Please provide changeDescription." });
        return;
      }
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const dimensions =
        req.body?.dimensions && typeof req.body.dimensions === "object"
          ? (req.body.dimensions as Record<string, number>)
          : undefined;
      const openInApp = Boolean(req.body?.openInApp);

      const artifact = await modifyFreecadMacro(ai, {
        changeDescription,
        name,
        dimensions,
      });

      if (openInApp && isDesktopModeEnabled()) {
        const saved = await saveAndOpenEngineeringFile(
          "freecad",
          artifact.filename,
          artifact.content,
          true
        );
        artifact.savedPath = saved.savedPath;
      }

      res.json(artifact);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not modify FreeCAD macro.",
      });
    }
  });

  app.post("/api/engineering/bom-excel", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ error: "Forbidden origin." });
      return;
    }
    try {
      const title =
        typeof req.body?.title === "string" && req.body.title.trim()
          ? req.body.title.trim()
          : "LM2596 DC-DC Buck Converter (12V to 5V 3A)";
      const filename =
        typeof req.body?.filename === "string" && req.body.filename.trim()
          ? req.body.filename.trim()
          : "dc_converter_bom";
      const boardQuantity = Number(req.body?.boardQuantity) || 1;
      const shippingUsd =
        req.body?.shippingUsd !== undefined ? Number(req.body.shippingUsd) : 12;
      const exchangeRateZar =
        req.body?.exchangeRateZar !== undefined ? Number(req.body.exchangeRateZar) : undefined;
      const items = Array.isArray(req.body?.items)
        ? (req.body.items as BomLineItem[])
        : SAMPLE_DC_CONVERTER_BOM;
      const openInApp = Boolean(req.body?.openInApp);

      const bom = await generateFormattedBomWorkbook({
        title,
        filename,
        boardQuantity,
        shippingUsd,
        exchangeRateZar,
        items,
      });

      let openResult = null;
      if (openInApp && isDesktopModeEnabled()) {
        openResult = await openLocalExcelFile(bom.savedPath);
      }

      if (req.query.download === "true") {
        res.setHeader(
          "Content-Type",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        res.setHeader("Content-Disposition", `attachment; filename="${bom.filename}"`);
        res.send(bom.buffer);
        return;
      }

      res.json({
        ok: true,
        filename: bom.filename,
        savedPath: bom.savedPath,
        itemCount: bom.itemCount,
        boardQuantity: bom.boardQuantity,
        shippingUsd: bom.shippingUsd,
        exchangeRateZar: bom.exchangeRateZar,
        rateSource: bom.rateSource,
        subtotalUsd: bom.subtotalUsd,
        subtotalZar: bom.subtotalZar,
        grandTotalUsd: bom.grandTotalUsd,
        grandTotalZar: bom.grandTotalZar,
        costPerBoardZar: bom.costPerBoardZar,
        opened: openResult,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Could not generate Excel BOM workbook.",
      });
    }
  });

  app.post("/api/hardware/trigger", async (req, res) => {
    if (!isSameOriginLocalRequest(req)) {
      res.status(403).json({ ok: false, executed: false, message: "Forbidden origin." });
      return;
    }
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    const method = req.body?.method === "POST" ? "POST" : "GET";
    const body = typeof req.body?.body === "string" ? req.body.body : undefined;
    const result = await triggerLocalHardware(
      { url, method, body },
      isDesktopModeEnabled()
    );
    res.json(result);
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, "dist");
    if (isDesktopModeEnabled()) {
      // Desktop app reads files directly from disk; kill any legacy Workbox SW so updates never stay cached!
      const swKiller = `self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",(e)=>{e.waitUntil((async()=>{try{const keys=await caches.keys();await Promise.all(keys.map((k)=>caches.delete(k)));}catch{}try{await self.registration.unregister();}catch{}try{const clients=await self.clients.matchAll({type:"window"});for(const c of clients){c.navigate(c.url);}}catch{}})());});`;
      app.get(["/sw.js", "/registerSW.js"], (_req, res) => {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        res.send(
          _req.path === "/sw.js"
            ? swKiller
            : `if("serviceWorker"in navigator){navigator.serviceWorker.getRegistrations().then(rs=>rs.forEach(r=>r.unregister()));}if("caches"in window){caches.keys().then(ks=>ks.forEach(k=>caches.delete(k)));}`
        );
      });
    }
    app.use(
      express.static(distDir, {
        setHeaders: (res) => {
          if (isDesktopModeEnabled()) {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
            res.setHeader("Pragma", "no-cache");
          }
        },
      })
    );
    app.get("*", (_req, res) => {
      if (isDesktopModeEnabled()) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        res.setHeader("Pragma", "no-cache");
      }
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: "/api/live",
    verifyClient: ({ origin }: { origin?: string }) => {
      if (!isDesktopModeEnabled() || !origin) return true;
      try {
        const parsed = new URL(origin);
        return (
          (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
          (parsed.port === String(PORT) || !parsed.port)
        );
      } catch {
        return false;
      }
    },
  });

  wss.on("connection", (clientWs) => {
    let session: LiveSession | null = null;
    let isClosing = false;
    let isConnecting = false;
    let isReady = false;
    let isWsAuthenticated = false;
    let isExecutingTools = false;
    let lastToolCallSig: { sig: string; at: number } | null = null;
    let sessionGeneration = 0;
    let currentVoice = "Fenrir";
    let pendingMessages: ClientMessage[] = [];
    let dashboardSnapshot: Record<string, unknown> | null = null;
    const stageBarrier = new StageTurnBarrier({ postToolCooldownMs: 1200 });

    const emitAction = (
      name: string,
      target: string | undefined,
      ok: boolean,
      executed: boolean,
      message: string
    ) => {
      sendJson(clientWs, {
        type: "desktopAction",
        action: {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name,
          target,
          ok,
          executed,
          message,
          timestamp: Date.now(),
        },
      });
    };

    const cleanupSession = () => {
      sessionGeneration += 1;
      isReady = false;
      isConnecting = false;
      isExecutingTools = false;
      lastToolCallSig = null;
      pendingMessages = [];
      stageBarrier.reset();
      if (!isClosing) {
        sendJson(clientWs, { type: "thinking", active: false });
      }
      if (session) {
        const old = session;
        session = null;
        try {
          old.close();
        } catch {
          // Ignore close errors.
        }
      }
    };

    const forwardMessageToSession = (activeSession: LiveSession, msg: ClientMessage) => {
      if (msg.type === "audio" && typeof msg.data === "string" && msg.data.length > 0) {
        // Never stream room/window noise into Gemini Live while a tool is actively executing.
        if (isExecutingTools) return;
        try {
          activeSession.sendRealtimeInput({
            audio: { data: msg.data, mimeType: "audio/pcm;rate=16000" },
          });
        } catch {
          // Ignore send failures during teardown.
        }
        return;
      }

      if (msg.type === "text" && typeof msg.text === "string" && msg.text.trim().length > 0) {
        const cleanText = msg.text.trim();
        stageBarrier.recordUserTextInput(cleanText);
        try {
          activeSession.sendRealtimeInput({ text: cleanText });
        } catch {
          // Ignore send failures during teardown.
        }
      }
    };

    const flushPending = () => {
      if (!session || !isReady || pendingMessages.length === 0) return;
      const toSend = pendingMessages;
      pendingMessages = [];
      for (const msg of toSend) {
        forwardMessageToSession(session, msg);
      }
    };

    const startLiveSession = async (requestedVoice?: string) => {
      if (isConnecting || isClosing) return;

      if (!process.env.GEMINI_API_KEY) {
        sendJson(clientWs, {
          type: "error",
          message:
            "GEMINI_API_KEY is not configured. Add it in your .env file and restart Maverick.",
        });
        return;
      }

      const voiceName =
        requestedVoice && ALLOWED_VOICE_IDS.has(requestedVoice)
          ? requestedVoice
          : "Fenrir";

      cleanupSession();
      const myGen = sessionGeneration;
      currentVoice = voiceName;
      isConnecting = true;
      let readySent = false;

      const emitReady = () => {
        if (readySent || myGen !== sessionGeneration || isClosing || !session) return;
        readySent = true;
        isReady = true;
        sendJson(clientWs, { type: "ready", voiceName });
        sendJson(clientWs, {
          type: "engineeringState",
          engineeringState: buildEngineeringWorkspaceSnapshot(),
        });
        flushPending();
      };

      try {
        const [detectedBrowser, scannedApps, runningApps] = await Promise.all([
          getDefaultBrowser().catch(() => ({ name: "Google Chrome", exe: "chrome.exe" })),
          isDesktopModeEnabled() ? scanCoreApps().catch(() => null) : Promise.resolve(null),
          isDesktopModeEnabled() ? getRunningCoreApps().catch(() => null) : Promise.resolve(null),
        ]);
        const statusSummary = scannedApps
          ? ` Live PC scan: ${Object.values(scannedApps)
              .map((a) => `${a.name}=${a.installed ? `FOUND${a.version ? ` v${a.version}` : ""}` : "not yet located"}`)
              .join(", ")}.`
          : "";
        const runningSummary = runningApps
          ? ` Currently running right now: ${
              Object.values(runningApps)
                .filter((r) => r.running)
                .map((r) => r.name)
                .join(", ") || "none"
            }.`
          : "";
        const dashboardLine = dashboardSnapshot
          ? ` Current dashboard snapshot: ${JSON.stringify(dashboardSnapshot).slice(0, 800)}.`
          : "";
        const liveSystemInstruction = `${SYSTEM_INSTRUCTION} Running version: v${APP_VERSION}. Default browser: ${detectedBrowser.name}.${statusSummary}${runningSummary}${dashboardLine}`;

        const connected = (await liveAi.live.connect({
          model: "gemini-4-live",
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
            realtimeInputConfig: {
              automaticActivityDetection: {
                startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_LOW,
                endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
                prefixPaddingMs: 250,
                silenceDurationMs: 900,
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            tools: [{ functionDeclarations: VOICE_COMMANDS }],
            systemInstruction: liveSystemInstruction,
          },
          callbacks: {
            onopen: () => {},
            onmessage: (message: LiveServerMessage) => {
              if (isClosing || myGen !== sessionGeneration) return;

              if (message.setupComplete) {
                emitReady();
              }

              const content = message.serverContent;

              if (content?.inputTranscription?.text) {
                if (!isExecutingTools) {
                  stageBarrier.recordUserAudioTranscript(content.inputTranscription.text);
                }
                sendJson(clientWs, {
                  type: "inputTranscript",
                  text: content.inputTranscription.text,
                });
              }

              if (content?.outputTranscription?.text) {
                sendJson(clientWs, {
                  type: "outputTranscript",
                  text: content.outputTranscription.text,
                });
              }

              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  sendJson(clientWs, {
                    type: "audio",
                    data: part.inlineData.data,
                  });
                }
              }

              if (content?.interrupted) {
                sendJson(clientWs, { type: "interrupted" });
              }

              if (content?.turnComplete) {
                stageBarrier.recordAssistantTurnComplete();
                sendJson(clientWs, { type: "turnComplete" });
              }

              if (message.usageMetadata) {
                const u = message.usageMetadata;
                const sumModality = (
                  details: Array<{ modality?: string; tokenCount?: number }> | undefined,
                  target: string
                ) =>
                  (details ?? []).reduce(
                    (acc, item) =>
                      String(item.modality ?? "").toUpperCase() === target
                        ? acc + (item.tokenCount ?? 0)
                        : acc,
                    0
                  );

                const promptTokens = u.promptTokenCount ?? 0;
                const responseTokens = u.responseTokenCount ?? 0;
                const thoughtsTokens = u.thoughtsTokenCount ?? 0;
                const totalTokens =
                  u.totalTokenCount ?? promptTokens + responseTokens + thoughtsTokens;

                sendJson(clientWs, {
                  type: "usage",
                  usage: {
                    promptTokens,
                    responseTokens,
                    thoughtsTokens,
                    totalTokens,
                    audioInputTokens: sumModality(u.promptTokensDetails, "AUDIO"),
                    audioOutputTokens: sumModality(u.responseTokensDetails, "AUDIO"),
                    textInputTokens: sumModality(u.promptTokensDetails, "TEXT"),
                    textOutputTokens: sumModality(u.responseTokensDetails, "TEXT"),
                    timestamp: Date.now(),
                  },
                });
              }

              const calls = message.toolCall?.functionCalls;
              if (calls && calls.length > 0 && session) {
                const activeSession = session;
                const handleCalls = async () => {
                  isExecutingTools = true;
                  sendJson(clientWs, {
                    type: "thinking",
                    active: true,
                    task: calls[0]?.name || "working",
                  });
                  try {
                    const executeSingleCall = async (
                      call: NonNullable<typeof calls>[number]
                    ): Promise<{
                      id?: string;
                      name?: string;
                      response: Record<string, unknown>;
                    }> => {
                      const args = (call.args ?? {}) as Record<string, unknown>;
                      const callSig = `${call.name || ""}:${JSON.stringify(args)}`;
                      const nowMs = Date.now();
                      if (
                        lastToolCallSig &&
                        lastToolCallSig.sig === callSig &&
                        nowMs - lastToolCallSig.at < 2500
                      ) {
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            duplicateSuppressed: true,
                            result:
                              "That exact action was already completed a moment ago. Do NOT repeat yourself; stay silent and wait for the engineer.",
                          },
                        };
                      }
                      const barrierCheck = stageBarrier.checkAndConsume(call.name || "");
                      if (!barrierCheck.allowed) {
                        emitAction(
                          call.name || "stage_gate",
                          "Paused — waiting for your voice",
                          false,
                          false,
                          barrierCheck.reason || "Waiting for user confirmation."
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: false,
                            blocked: true,
                            stopCallingTools: true,
                            result: barrierCheck.reason,
                          },
                        };
                      }
                      lastToolCallSig = { sig: callSig, at: nowMs };

                        if (call.name === "get_weather") {
                        const city = String(args.city ?? "Durban").trim();
                        try {
                          const weather = await getLiveWeather(city);
                          sendJson(clientWs, { type: "weatherUpdate", weather });
                          emitAction(
                            "get_weather",
                            weather.location,
                            true,
                            true,
                            `Weather in ${weather.location}: ${weather.temperatureC}°C, ${weather.condition}.`
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: true,
                              location: weather.location,
                              temperatureC: weather.temperatureC,
                              feelsLikeC: weather.feelsLikeC,
                              condition: weather.condition,
                              windKmh: weather.windKmh,
                              humidity: weather.humidity,
                              highC: weather.highC,
                              lowC: weather.lowC,
                            },
                          };
                        } catch (err) {
                          const msg = err instanceof Error ? err.message : "Weather lookup failed.";
                          return { id: call.id, name: call.name, response: { ok: false, error: msg } };
                        }
                      }

                      if (call.name === "search_google") {
                        const query = String(args.query ?? "").trim();
                        if (!query) {
                          return { id: call.id, name: call.name, response: { ok: false, error: "Search query was empty." } };
                        }
                        if (isPdfQuery(query)) {
                          const pdfRes = await executePdfOpen(query);
                          sendJson(clientWs, { type: "googleTasksUpdate", tasks: pdfRes.tasks });
                          emitAction("find_pdf", pdfRes.tasks[0]?.label || query, pdfRes.ok, pdfRes.executed, pdfRes.message);
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: pdfRes.ok,
                              executed: pdfRes.executed,
                              kind: "pdf",
                              url: pdfRes.url,
                              localPath: pdfRes.localPath,
                              sourceHost: pdfRes.sourceHost,
                              savedTaskLabel: pdfRes.tasks[0]?.label,
                              result: pdfRes.message,
                            },
                          };
                        }
                        const url = buildGoogleSearchUrl(query);
                        const res = await openSafeUrl(url);
                        const tasks = recordGoogleTask({
                          kind: "search",
                          query,
                          url,
                          ok: res.ok,
                        });
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        emitAction("search_google", query, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: res.ok,
                            executed: res.executed,
                            kind: "search",
                            url,
                            savedTaskLabel: tasks[0]?.label,
                            result: res.message,
                          },
                        };
                      }

                      if (call.name === "find_pdf") {
                        const query = String(args.query ?? "").trim();
                        const directUrl = args.url ? String(args.url).trim() : undefined;
                        const viewer = args.viewer === "default" ? "default" : "chrome";
                        if (!query && !directUrl) {
                          return { id: call.id, name: call.name, response: { ok: false, error: "Please specify which PDF or datasheet to find." } };
                        }
                        // CRITICAL GUARD: Never Google-search when the engineer is asking to open Maverick's active Design Plan PDF!
                        const activeHac = getActiveHacProject();
                        if (!directUrl && activeHac && isQueryTargetingActiveHacPlan(query, activeHac)) {
                          if (activeHac.pdfPath && fs.existsSync(activeHac.pdfPath)) {
                            const opened = await openLocalPdf(activeHac.pdfPath, viewer);
                            emitAction(
                              "open_design_plan_pdf",
                              path.basename(activeHac.pdfPath),
                              opened.ok,
                              opened.executed,
                              opened.message
                            );
                            return {
                              id: call.id,
                              name: call.name,
                              response: {
                                ok: opened.ok,
                                executed: opened.executed,
                                localPath: activeHac.pdfPath,
                                sourceHost: "local",
                                method: "active_hac_design_plan",
                                result: opened.message,
                              },
                            };
                          }
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              method: "active_hac_design_plan",
                              result:
                                "The active Hardware-as-Code project does not have a generated Design_Plan PDF yet. Finish Phase 1 (lock Phase 1) and call hac_generate_review_pdf first — do NOT Google-search the project title.",
                            },
                          };
                        }
                        const activePlan = getActiveDesignPlan();
                        if (!directUrl && activePlan && isQueryTargetingActiveDesignPlan(query, activePlan)) {
                          const opened = await ensureAndOpenActiveDesignPlanPdf(activePlan, viewer);
                          emitAction(
                            "open_design_plan_pdf",
                            path.basename(opened.pdfPath),
                            opened.ok,
                            opened.executed,
                            opened.message
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: opened.ok,
                              executed: opened.executed,
                              localPath: opened.pdfPath,
                              sourceHost: "local",
                              method: "active_design_plan",
                              result: opened.message,
                            },
                          };
                        }
                        const pdfRes = await executePdfOpen(query || directUrl || "datasheet", {
                          directUrl,
                          viewer,
                        });
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks: pdfRes.tasks });
                        emitAction("find_pdf", pdfRes.tasks[0]?.label || query, pdfRes.ok, pdfRes.executed, pdfRes.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: pdfRes.ok,
                            executed: pdfRes.executed,
                            url: pdfRes.url,
                            localPath: pdfRes.localPath,
                            sourceHost: pdfRes.sourceHost,
                            method: pdfRes.method,
                            savedTaskLabel: pdfRes.tasks[0]?.label,
                            result: pdfRes.message,
                          },
                        };
                      }

                      if (call.name === "play_youtube_video") {
                        const query = String(args.query ?? "").trim();
                        if (!query) {
                          return { id: call.id, name: call.name, response: { ok: false, error: "Please tell me what YouTube video to play." } };
                        }
                        const yt = await resolveYouTubeVideo(query);
                        const opened = await openSafeUrl(yt.url);
                        const tasks = recordGoogleTask({
                          kind: "video",
                          query,
                          url: yt.url,
                          label: (yt.title || query).slice(0, 64),
                          sourceHost: "youtube.com",
                          ok: opened.ok,
                        });
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        emitAction("play_youtube_video", yt.title || query, opened.ok, opened.executed, opened.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: opened.ok,
                            executed: opened.executed,
                            isDirectVideo: yt.isDirectVideo,
                            videoId: yt.videoId,
                            title: yt.title,
                            url: yt.url,
                            result: yt.isDirectVideo
                              ? `Playing "${yt.title}" directly on YouTube in Google Chrome.`
                              : `Opened YouTube search for "${query}" in Google Chrome.`,
                          },
                        };
                      }

                      if (call.name === "list_google_tasks") {
                        const tasks = loadGoogleTasks();
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        sendJson(clientWs, {
                          type: "command",
                          name: "set_hud_mode",
                          args: { mode: "tasks" },
                        });
                        const summary =
                          tasks.length > 0
                            ? tasks
                                .slice(0, 8)
                                .map((t, i) => `${i + 1}. [${t.kind.toUpperCase()}] ${t.label}`)
                                .join("; ")
                            : "No previous Google Chrome tasks saved yet.";
                        emitAction(
                          "list_google_tasks",
                          `${tasks.length} tasks`,
                          true,
                          true,
                          tasks.length > 0
                            ? `Showing ${tasks.length} previous Google tasks.`
                            : "No previous Google tasks yet."
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            count: tasks.length,
                            tasks: tasks.slice(0, 10).map((t, i) => ({
                              index: i + 1,
                              kind: t.kind,
                              label: t.label,
                              query: t.query,
                              url: t.url,
                              localPath: t.localPath,
                            })),
                            result: summary,
                          },
                        };
                      }

                      if (call.name === "open_google_task") {
                        const rawIndex = args.index !== undefined ? Number(args.index) : undefined;
                        const query = args.query ? String(args.query).trim() : "";
                        const asPdf = Boolean(args.asPdf) || isPdfQuery(query);
                        const matched = findGoogleTask({
                          index: rawIndex,
                          query,
                          asPdf,
                        });

                        if ((matched && (matched.kind === "pdf" || asPdf)) || (!matched && query && asPdf)) {
                          const targetQuery = matched ? matched.query || matched.label : query;
                          const pdfRes = await executePdfOpen(targetQuery, {
                            directUrl:
                              matched && isPdfUrl(matched.url) && !matched.url.includes("google.com/search")
                                ? matched.url
                                : undefined,
                            existingLocalPath: matched?.localPath,
                            label: matched?.label,
                          });
                          sendJson(clientWs, { type: "googleTasksUpdate", tasks: pdfRes.tasks });
                          emitAction(
                            "open_google_task",
                            pdfRes.tasks[0]?.label || targetQuery,
                            pdfRes.ok,
                            pdfRes.executed,
                            pdfRes.message
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: pdfRes.ok,
                              executed: pdfRes.executed,
                              matchedPreviousTask: Boolean(matched),
                              kind: "pdf",
                              label: pdfRes.tasks[0]?.label,
                              url: pdfRes.url,
                              localPath: pdfRes.localPath,
                              result: pdfRes.message,
                            },
                          };
                        }

                        let url = "";
                        let kind: GoogleTaskKind = "search";
                        let effectiveQuery = query;
                        let label: string | undefined;

                        if (matched) {
                          url = matched.url;
                          kind = matched.kind;
                          effectiveQuery = matched.query || matched.label;
                          label = matched.label;
                        } else if (query) {
                          url = buildGoogleSearchUrl(query);
                          effectiveQuery = query;
                          kind = "search";
                        } else {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No matching previous Google task was found.",
                            },
                          };
                        }

                        const opened = await openSafeUrl(url);
                        const tasks = recordGoogleTask({
                          kind,
                          query: effectiveQuery,
                          url,
                          ok: opened.ok,
                          label,
                        });
                        sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        emitAction(
                          "open_google_task",
                          tasks[0]?.label || effectiveQuery,
                          opened.ok,
                          opened.executed,
                          opened.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: opened.ok,
                            executed: opened.executed,
                            matchedPreviousTask: Boolean(matched),
                            kind,
                            label: tasks[0]?.label,
                            url,
                            result: opened.ok
                              ? `Opened "${tasks[0]?.label}" in Google Chrome.`
                              : opened.message,
                          },
                        };
                      }

                      if (call.name === "web_search") {
                        const query = String(args.query ?? "").trim();
                        try {
                          const search = await runLiveWebSearch(ai, query);
                          sendJson(clientWs, { type: "searchUpdate", search });
                          emitAction(
                            "web_search",
                            query,
                            true,
                            true,
                            `Searched web: "${query}"`
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: true,
                              answer: search.answer,
                              sources: search.sources.map((s) => s.title).slice(0, 3),
                            },
                          };
                        } catch (err) {
                          const msg = err instanceof Error ? err.message : "Web search failed.";
                          // Automatically fall back to opening Google Search in Chrome on desktop!
                          if (query) {
                            if (isPdfQuery(query)) {
                              const pdfRes = await executePdfOpen(query);
                              sendJson(clientWs, { type: "googleTasksUpdate", tasks: pdfRes.tasks });
                              emitAction("find_pdf", pdfRes.tasks[0]?.label || query, pdfRes.ok, pdfRes.executed, pdfRes.message);
                              return {
                                id: call.id,
                                name: call.name,
                                response: {
                                  ok: pdfRes.ok,
                                  executed: pdfRes.executed,
                                  url: pdfRes.url,
                                  localPath: pdfRes.localPath,
                                  result: pdfRes.message,
                                },
                              };
                            }
                            const url = buildGoogleSearchUrl(query);
                            const opened = await openSafeUrl(url);
                            const tasks = recordGoogleTask({
                              kind: "search",
                              query,
                              url,
                              ok: opened.ok,
                            });
                            sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                            emitAction("search_google", query, opened.ok, opened.executed, opened.message);
                            return {
                              id: call.id,
                              name: call.name,
                              response: {
                                ok: opened.ok,
                                executed: opened.executed,
                                url,
                                result: `Opened Google search for "${query}" in Chrome because live AI search quota was busy.`,
                              },
                            };
                          }
                          return { id: call.id, name: call.name, response: { ok: false, error: msg } };
                        }
                      }

                      if (call.name === "get_system_info") {
                        const sys = getHostSystemStatus();
                        const browser = await getDefaultBrowser().catch(() => ({
                          name: "System Default Browser",
                          exe: "",
                        }));
                        const now = new Date();
                        emitAction(
                          "get_system_info",
                          sys.hostname,
                          true,
                          true,
                          `Checked system status (${sys.memoryPercent}% RAM used).`
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            appVersion: APP_VERSION,
                            localTime: now.toLocaleTimeString(),
                            localDate: now.toLocaleDateString(),
                            hostname: sys.hostname,
                            platform: sys.platform,
                            defaultBrowser: browser.name,
                            cpuCores: sys.cpuCores,
                            memoryUsedGb: sys.memoryUsedGb,
                            memoryTotalGb: sys.memoryTotalGb,
                            memoryPercent: sys.memoryPercent,
                            uptimeHours: Math.round((sys.uptimeSeconds / 3600) * 10) / 10,
                          },
                        };
                      }

                      // =========================================================================
                      // MAVERICK v3.0.0 HARDWARE-AS-CODE 7-PHASE EXECUTION ROUTER
                      // =========================================================================
                      if (call.name === "hac_check_environment") {
                        const env = await checkHacEnvironment();
                        emitAction(
                          "hac_check_environment",
                          env.ok ? "HaC Toolchain Ready" : `Missing: ${env.missingCritical.join(", ")}`,
                          env.ok,
                          true,
                          env.ok
                            ? `Verified .venv Python (${env.pythonVersion}), atopile (${env.atoVersion}), kicad-cli (${env.kicadCliVersion}), and all Python diagram/PDF packages.`
                            : `Toolchain check found missing items: ${env.missingCritical.join(", ")}.`
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: env.ok,
                            env,
                            result: env.ok
                              ? `Hardware-as-Code environment verified at ${env.hacRoot}: ${env.pythonVersion}, ${env.atoVersion}, ${env.kicadCliVersion}, reportlab, schemdraw, matplotlib, pandas, openpyxl all ready.`
                              : `Environment check at ${env.hacRoot}: missing ${env.missingCritical.join(", ")}.`,
                          },
                        };
                      }

                      if (call.name === "hac_start_project") {
                        const projectName = String(args.projectName ?? "Custom Hardware Project").trim();
                        const started = await startHacProject(ai, {
                          projectName,
                          description: args.description ? String(args.description) : undefined,
                          specs: {
                            inputVoltageMinV: args.inputVoltageMinV != null ? Number(args.inputVoltageMinV) : undefined,
                            inputVoltageMaxV: args.inputVoltageMaxV != null ? Number(args.inputVoltageMaxV) : undefined,
                            outputVoltageV: args.outputVoltageV != null ? Number(args.outputVoltageV) : undefined,
                            maxLoadCurrentA: args.maxLoadCurrentA != null ? Number(args.maxLoadCurrentA) : undefined,
                            rippleToleranceMv: args.rippleToleranceMv != null ? Number(args.rippleToleranceMv) : undefined,
                            switchingFreqKhz: args.switchingFreqKhz != null ? Number(args.switchingFreqKhz) : undefined,
                            ambientTempC: args.ambientTempC != null ? Number(args.ambientTempC) : undefined,
                            boardWidthMm: args.boardWidthMm != null ? Number(args.boardWidthMm) : undefined,
                            boardHeightMm: args.boardHeightMm != null ? Number(args.boardHeightMm) : undefined,
                            mountingHoles: args.mountingHoles ? String(args.mountingHoles) : undefined,
                            connectorSpec: args.connectorSpec ? String(args.connectorSpec) : undefined,
                            preferredSuppliers: args.preferredSuppliers ? String(args.preferredSuppliers) : undefined,
                          },
                        });
                        emitAction(
                          "hac_start_project",
                          started.state.slug,
                          true,
                          true,
                          started.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            phase: 1,
                            projectDir: started.state.projectDir,
                            title: started.state.title,
                            topology: started.state.topology,
                            unansweredQuestions: started.state.questions.filter((q) => !q.answered),
                            envOk: started.env.ok,
                            result: `${started.message} Ask the engineer the unanswered Phase 1 questions cleanly before writing any code.`,
                          },
                        };
                      }

                      if (call.name === "hac_update_phase1") {
                        const updated = await updateHacPhase1(ai, {
                          specsPatch: {
                            inputVoltageMinV: args.inputVoltageMinV != null ? Number(args.inputVoltageMinV) : undefined,
                            inputVoltageMaxV: args.inputVoltageMaxV != null ? Number(args.inputVoltageMaxV) : undefined,
                            outputVoltageV: args.outputVoltageV != null ? Number(args.outputVoltageV) : undefined,
                            maxLoadCurrentA: args.maxLoadCurrentA != null ? Number(args.maxLoadCurrentA) : undefined,
                            rippleToleranceMv: args.rippleToleranceMv != null ? Number(args.rippleToleranceMv) : undefined,
                            switchingFreqKhz: args.switchingFreqKhz != null ? Number(args.switchingFreqKhz) : undefined,
                            ambientTempC: args.ambientTempC != null ? Number(args.ambientTempC) : undefined,
                            boardWidthMm: args.boardWidthMm != null ? Number(args.boardWidthMm) : undefined,
                            boardHeightMm: args.boardHeightMm != null ? Number(args.boardHeightMm) : undefined,
                            mountingHoles: args.mountingHoles ? String(args.mountingHoles) : undefined,
                            layerCount: args.layerCount === 4 ? 4 : args.layerCount === 2 ? 2 : undefined,
                            copperOz: args.copperOz === 2 ? 2 : args.copperOz === 1 ? 1 : undefined,
                            connectorSpec: args.connectorSpec ? String(args.connectorSpec) : undefined,
                            preferredSuppliers: args.preferredSuppliers ? String(args.preferredSuppliers) : undefined,
                          },
                          answers:
                            args.answers && typeof args.answers === "object"
                              ? (args.answers as Record<string, string>)
                              : undefined,
                          runCalculationsAndBom: Boolean(args.runCalculationsAndBom),
                          verifySuppliersOnline: Boolean(args.verifySuppliersOnline),
                          bomEdits: Array.isArray(args.bomEdits)
                            ? (args.bomEdits as Array<Record<string, unknown>>).map((e) => ({
                                ref: String(e.ref || ""),
                                mpn: e.mpn ? String(e.mpn) : undefined,
                                value: e.value ? String(e.value) : undefined,
                                footprint: e.footprint ? String(e.footprint) : undefined,
                                stockCode: e.stockCode ? String(e.stockCode) : undefined,
                                supplier: e.supplier ? String(e.supplier) : undefined,
                                ratings: e.ratings ? String(e.ratings) : undefined,
                                unitCostUsd: e.unitCostUsd != null ? Number(e.unitCostUsd) : undefined,
                              }))
                            : undefined,
                          removeRefs: Array.isArray(args.removeRefs)
                            ? (args.removeRefs as unknown[]).map((r) => String(r))
                            : undefined,
                          notes: args.notes ? String(args.notes) : undefined,
                        });
                        emitAction(
                          "hac_update_phase1",
                          updated.state?.slug || "Phase 1",
                          updated.ok,
                          updated.ok,
                          updated.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: updated.ok,
                            phase: 1,
                            unansweredQuestions: (updated.state?.questions || []).filter((q) => !q.answered),
                            calculationsCount: updated.state?.calculations.length ?? 0,
                            traceWidths: updated.state?.traceWidths ?? [],
                            thermalSummary: updated.state?.thermalSummary ?? null,
                            bomCount: updated.state?.bom.length ?? 0,
                            bomSummary: (updated.state?.bom || []).map((b) => ({
                              ref: b.ref,
                              mpn: b.mpn,
                              ratings: b.ratings,
                              stockCode: b.stockCode,
                              unitCostUsd: b.unitCostUsd,
                            })),
                            pythonOutput: updated.pythonOutput,
                            result: updated.message,
                          },
                        };
                      }

                      if (call.name === "hac_lock_phase") {
                        const phase = Number(args.phase) as HacPhaseNumber;
                        const locked = lockHacPhase(phase, Boolean(args.explicitEngineerApproval));
                        emitAction(
                          "hac_lock_phase",
                          `Phase ${phase} ${locked.ok ? "LOCKED" : "Blocked"}`,
                          locked.ok,
                          locked.ok,
                          locked.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: locked.ok,
                            lockedPhases: locked.state?.lockedPhases ?? null,
                            currentPhase: locked.state?.currentPhase ?? null,
                            result: locked.message,
                          },
                        };
                      }

                      if (call.name === "hac_unlock_phase") {
                        const phase = Number(args.phase) as HacPhaseNumber;
                        const unlocked = unlockHacPhase(
                          phase,
                          args.reason ? String(args.reason) : undefined
                        );
                        emitAction(
                          "hac_unlock_phase",
                          `Phase ${phase} Reopened`,
                          unlocked.ok,
                          unlocked.ok,
                          unlocked.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: unlocked.ok,
                            lockedPhases: unlocked.state?.lockedPhases ?? null,
                            currentPhase: unlocked.state?.currentPhase ?? null,
                            result: unlocked.message,
                          },
                        };
                      }

                      if (call.name === "hac_generate_review_pdf") {
                        const gen = await generateHacReviewPdf(ai, {
                          iterationNotes: args.iterationNotes ? String(args.iterationNotes) : undefined,
                        });
                        let openExecuted = false;
                        let openMsg = gen.message;
                        if (gen.ok && gen.pdfPath && isDesktopModeEnabled()) {
                          const opened = await openLocalPdf(gen.pdfPath, "chrome");
                          openExecuted = opened.executed;
                          openMsg = `${gen.message} ${opened.message}`.trim();
                        }
                        emitAction(
                          "hac_generate_review_pdf",
                          gen.pdfPath ? path.basename(gen.pdfPath) : "Design_Plan.pdf",
                          gen.ok,
                          openExecuted || gen.ok,
                          openMsg
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: gen.ok,
                            phase: 2,
                            pdfPath: gen.pdfPath,
                            excelBomPath: gen.excelBomPath,
                            planPdfVersion: gen.state?.planPdfVersion ?? 1,
                            executed: openExecuted,
                            result: openMsg,
                          },
                        };
                      }

                      if (call.name === "hac_open_artifact") {
                        const hac = getActiveHacProject();
                        if (!hac) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, result: "No active Hardware-as-Code project yet." },
                          };
                        }
                        const kind = String(args.kind || "pdf").toLowerCase();
                        const viewer = args.viewer === "default" ? "default" : "chrome";
                        if (kind === "folder") {
                          const res = await openFolderInExplorer(hac.projectDir);
                          emitAction("hac_open_artifact", hac.slug, res.ok, res.executed, res.message);
                          return { id: call.id, name: call.name, response: { ok: res.ok, executed: res.executed, path: hac.projectDir, result: res.message } };
                        }
                        if (kind === "excel") {
                          if (!hac.excelBomPath || !fs.existsSync(hac.excelBomPath)) {
                            return { id: call.id, name: call.name, response: { ok: false, result: "No Excel BOM generated yet." } };
                          }
                          const res = await openLocalExcelFile(hac.excelBomPath);
                          emitAction("hac_open_artifact", path.basename(hac.excelBomPath), res.ok, res.executed, res.message);
                          return { id: call.id, name: call.name, response: { ok: res.ok, executed: res.executed, path: hac.excelBomPath, result: res.message } };
                        }
                        const targetPath =
                          kind === "pdf"
                            ? hac.pdfPath
                            : kind === "layout"
                            ? hac.layoutPreviewPath
                            : kind === "copper"
                            ? hac.copperPreviewPath
                            : kind === "3d"
                            ? hac.stepAudit?.previewIsoPath || hac.stepAudit?.previewTopPath
                            : hac.pdfPath;
                        if (!targetPath || !fs.existsSync(targetPath)) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, result: `No ${kind} artifact generated on disk yet.` },
                          };
                        }
                        const opened =
                          targetPath.toLowerCase().endsWith(".pdf")
                            ? await openLocalPdf(targetPath, viewer)
                            : targetPath.toLowerCase().endsWith(".xlsx")
                              ? await openLocalExcelFile(targetPath)
                              : await openLocalFileInApp("chrome", targetPath);
                        emitAction("hac_open_artifact", path.basename(targetPath), opened.ok, opened.executed, opened.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: opened.ok, executed: opened.executed, path: targetPath, result: opened.message },
                        };
                      }

                      if (call.name === "hac_compile_atopile") {
                        const compiled = await compileHacAtopile(ai, {
                          patchNotes: args.patchNotes ? String(args.patchNotes) : undefined,
                          pcbWayLayers: args.pcbWayLayers === 4 ? 4 : args.pcbWayLayers === 2 ? 2 : undefined,
                        });
                        emitAction(
                          "hac_compile_atopile",
                          compiled.ok ? "ato build PASS" : "ato build error",
                          compiled.ok,
                          compiled.ok,
                          compiled.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: compiled.ok,
                            phase: 3,
                            atoFiles: compiled.state?.atoFiles ?? [],
                            activeBoardPath: compiled.state?.activeBoardPath ?? null,
                            atoStdout: compiled.atoStdout,
                            atoStderr: compiled.atoStderr,
                            result: compiled.message,
                          },
                        };
                      }

                      if (call.name === "hac_run_layout_outline") {
                        const laid = await runHacLayoutAndOutline(ai, {
                          boardWidthMm: args.boardWidthMm != null ? Number(args.boardWidthMm) : undefined,
                          boardHeightMm: args.boardHeightMm != null ? Number(args.boardHeightMm) : undefined,
                          mountingHoles: args.mountingHoles ? String(args.mountingHoles) : undefined,
                          placementNotes: args.placementNotes ? String(args.placementNotes) : undefined,
                        });
                        if (laid.ok && laid.previewPath && isDesktopModeEnabled()) {
                          await openLocalFileInApp("chrome", laid.previewPath);
                        }
                        emitAction(
                          "hac_run_layout_outline",
                          laid.previewPath ? path.basename(laid.previewPath) : "Layout",
                          laid.ok,
                          laid.ok,
                          laid.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: laid.ok,
                            phase: 4,
                            previewPath: laid.previewPath,
                            boardWidthMm: laid.state?.specs.boardWidthMm,
                            boardHeightMm: laid.state?.specs.boardHeightMm,
                            result: laid.message,
                          },
                        };
                      }

                      if (call.name === "hac_route_and_pour") {
                        const routed = await runHacCopperAndRouting(ai, {
                          copperStrategy: args.copperStrategy ? String(args.copperStrategy) : undefined,
                          routingNotes: args.routingNotes ? String(args.routingNotes) : undefined,
                        });
                        if (routed.ok && routed.previewPath && isDesktopModeEnabled()) {
                          await openLocalFileInApp("chrome", routed.previewPath);
                        }
                        emitAction(
                          "hac_route_and_pour",
                          `DRC: ${routed.drc?.errorCount ?? 0} err / ${routed.drc?.unconnectedCount ?? 0} unc`,
                          routed.ok,
                          routed.ok,
                          routed.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: routed.ok,
                            phase: 5,
                            drc: routed.drc,
                            previewPath: routed.previewPath,
                            boardVersion: routed.state?.boardVersion,
                            result: routed.message,
                          },
                        };
                      }

                      if (call.name === "hac_rollback_board") {
                        const rb = rollbackHacBoardVersion(Number(args.version));
                        emitAction(
                          "hac_rollback_board",
                          `board_v${args.version}.kicad_pcb`,
                          rb.ok,
                          rb.ok,
                          rb.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: rb.ok, result: rb.message },
                        };
                      }

                      if (call.name === "hac_audit_and_export_3d") {
                        const res3d = await runHac3dAuditAndExport(ai, {
                          stepUrlOverrides:
                            args.stepUrlOverrides && typeof args.stepUrlOverrides === "object"
                              ? (args.stepUrlOverrides as Record<string, string>)
                              : undefined,
                        });
                        const preview = res3d.audit?.previewIsoPath || res3d.audit?.previewTopPath;
                        if (preview && isDesktopModeEnabled()) {
                          await openLocalFileInApp("chrome", preview);
                        }
                        emitAction(
                          "hac_audit_and_export_3d",
                          res3d.ok ? "board_assembly.step" : "3D Audit",
                          res3d.ok,
                          res3d.ok,
                          res3d.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: res3d.ok,
                            phase: 6,
                            audit: res3d.audit,
                            result: res3d.message,
                          },
                        };
                      }

                      if (call.name === "hac_export_pcbway_package") {
                        const pkg = await exportHacPcbWayPackage();
                        if (pkg.ok && pkg.state?.projectDir && isDesktopModeEnabled()) {
                          await openFolderInExplorer(pkg.state.projectDir);
                        }
                        emitAction(
                          "hac_export_pcbway_package",
                          pkg.zipPath ? path.basename(pkg.zipPath) : "PCBWay ZIP",
                          pkg.ok,
                          pkg.ok,
                          pkg.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: pkg.ok,
                            phase: 7,
                            zipPath: pkg.zipPath,
                            manifest: pkg.manifest,
                            result: pkg.message,
                          },
                        };
                      }

                      if (call.name === "hac_get_status") {
                        const hac = getActiveHacProject();
                        if (!hac) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              hasActiveProject: false,
                              result: "No active Hardware-as-Code project yet. Call hac_start_project to begin Phase 1.",
                            },
                          };
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            hasActiveProject: true,
                            title: hac.title,
                            slug: hac.slug,
                            projectDir: hac.projectDir,
                            currentPhase: hac.currentPhase,
                            lockedPhases: hac.lockedPhases,
                            specs: hac.specs,
                            unansweredQuestions: hac.questions.filter((q) => !q.answered),
                            bomCount: hac.bom.length,
                            netsCount: hac.nets.length,
                            pdfPath: hac.pdfPath ?? null,
                            atoBuildOk: hac.atoBuildOk,
                            boardVersion: hac.boardVersion,
                            drcSummary: hac.drcSummary ?? null,
                            productionZipPath: hac.productionZipPath ?? null,
                          },
                        };
                      }

                      if (call.name === "create_design_plan") {
                        const projectName = String(
                          args.projectName ?? args.title ?? "Custom Electronics Board"
                        ).trim();
                        const rawHs = String(args.heatsinkRequirement || "").toLowerCase();
                        const heatsinkRequirement =
                          rawHs === "none" ||
                          rawHs === "copper_thermal_pad" ||
                          rawHs === "builtin_heatsink" ||
                          rawHs === "external_to220" ||
                          rawHs === "forced_air_fan"
                            ? (rawHs as
                                | "none"
                                | "copper_thermal_pad"
                                | "builtin_heatsink"
                                | "external_to220"
                                | "forced_air_fan")
                            : undefined;
                        // ZERO ASSUMPTIONS: Do NOT default packagePreference when user didn't state it!
                        const explicitPkg =
                          args.packagePreference === "SMD" ||
                          args.packagePreference === "THT" ||
                          args.packagePreference === "Mixed"
                            ? (args.packagePreference as "SMD" | "THT" | "Mixed")
                            : undefined;

                        const plan = await createDesignPlan(ai, {
                          projectName,
                          title: args.title ? String(args.title) : undefined,
                          description: args.description ? String(args.description) : undefined,
                          electricalSpecsSummary: args.electricalSpecsSummary
                            ? String(args.electricalSpecsSummary)
                            : undefined,
                          inputVoltageMinV:
                            args.inputVoltageMinV != null ? Number(args.inputVoltageMinV) : undefined,
                          inputVoltageMaxV:
                            args.inputVoltageMaxV != null ? Number(args.inputVoltageMaxV) : undefined,
                          outputVoltageV:
                            args.outputVoltageV != null ? Number(args.outputVoltageV) : undefined,
                          outputCurrentA:
                            args.outputCurrentA != null ? Number(args.outputCurrentA) : undefined,
                          packagePreference: explicitPkg,
                          icChoice: args.icChoice ? String(args.icChoice) : undefined,
                          includeProtection:
                            typeof args.includeProtection === "boolean"
                              ? args.includeProtection
                              : undefined,
                          includeLed:
                            typeof args.includeLed === "boolean" ? args.includeLed : undefined,
                          connectorType: args.connectorType ? String(args.connectorType) : undefined,
                          connectorPitchMm:
                            args.connectorPitchMm != null ? Number(args.connectorPitchMm) : undefined,
                          heatsinkRequirement,
                          boardConstraints: args.boardConstraints ? String(args.boardConstraints) : undefined,
                        });

                        let openOk = true;
                        let openExecuted = false;
                        let openNote = `Created Phase 1A 3+ page Engineering Design Plan & Theoretical Schematic PDF (${path.basename(plan.pdfPath)}).`;
                        if (isDesktopModeEnabled()) {
                          const opened = await openLocalPdf(plan.pdfPath);
                          openOk = opened.ok;
                          openExecuted = opened.executed;
                          openNote = opened.executed
                            ? `Opened ${path.basename(plan.pdfPath)} directly in Google Chrome for your review.`
                            : `PDF saved at ${plan.pdfPath}, but could not auto-open (${opened.message}). Ask me to open the PDF in your default viewer.`;
                          plan.pdfOpenedToUser = Boolean(opened.ok && opened.executed);
                          saveActiveDesignPlan(plan);
                        } else {
                          plan.pdfOpenedToUser = true;
                          saveActiveDesignPlan(plan);
                        }

                        emitAction(
                          "create_design_plan",
                          path.basename(plan.pdfPath),
                          openOk,
                          openExecuted,
                          openNote
                        );
                        const thermalBrief = plan.thermalAnalysis
                          ? `Estimated heat load: ${plan.thermalAnalysis.estimatedPowerLossW.toFixed(1)}W (${plan.thermalAnalysis.coolingMethod}). `
                          : "";
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            executed: openExecuted,
                            status: plan.status,
                            planningPhase: plan.planningGate?.phase ?? "outline",
                            clearedForBuild: Boolean(plan.planningGate?.clearedForBuild),
                            confirmedCount: plan.planningGate?.confirmedCount ?? 0,
                            totalParameters: plan.planningGate?.totalCount ?? 6,
                            unansweredKeys: plan.planningGate?.unansweredKeys ?? [],
                            nextQuestionsToAsk: plan.planningGate?.nextQuestions ?? plan.openQuestions,
                            title: plan.title,
                            topology: plan.topology,
                            pdfPath: plan.pdfPath,
                            specs: plan.specs,
                            thermalAnalysis: plan.thermalAnalysis ?? null,
                            partsCount: plan.parts.length,
                            openQuestions: plan.openQuestions,
                            result:
                              `${openNote} Phase 1A outline with theoretical schematic ready (${plan.planningGate?.confirmedCount ?? 0}/${plan.planningGate?.totalCount ?? 6} parameters confirmed). ` +
                              thermalBrief +
                              `DO NOT guess missing parameters! Ask the user the next 2-3 unanswered questions from nextQuestionsToAsk and wait for their answers.`,
                          },
                        };
                      }

                      if (call.name === "update_design_plan") {
                        const rawHs = String(args.heatsinkRequirement || "").toLowerCase();
                        const heatsinkRequirement =
                          rawHs === "none" ||
                          rawHs === "copper_thermal_pad" ||
                          rawHs === "builtin_heatsink" ||
                          rawHs === "external_to220" ||
                          rawHs === "forced_air_fan"
                            ? (rawHs as
                                | "none"
                                | "copper_thermal_pad"
                                | "builtin_heatsink"
                                | "external_to220"
                                | "forced_air_fan")
                            : undefined;
                        const updated = await updateDesignPlan(ai, {
                          title: args.title ? String(args.title) : undefined,
                          electricalSpecsSummary: args.electricalSpecsSummary
                            ? String(args.electricalSpecsSummary)
                            : undefined,
                          inputVoltageMinV:
                            args.inputVoltageMinV != null ? Number(args.inputVoltageMinV) : undefined,
                          inputVoltageMaxV:
                            args.inputVoltageMaxV != null ? Number(args.inputVoltageMaxV) : undefined,
                          outputVoltageV:
                            args.outputVoltageV != null ? Number(args.outputVoltageV) : undefined,
                          outputCurrentA:
                            args.outputCurrentA != null ? Number(args.outputCurrentA) : undefined,
                          packagePreference:
                            args.packagePreference === "SMD" ||
                            args.packagePreference === "THT" ||
                            args.packagePreference === "Mixed"
                              ? (args.packagePreference as "SMD" | "THT" | "Mixed")
                              : undefined,
                          icChoice: args.icChoice ? String(args.icChoice) : undefined,
                          includeProtection:
                            typeof args.includeProtection === "boolean"
                              ? args.includeProtection
                              : undefined,
                          includeLed:
                            typeof args.includeLed === "boolean" ? args.includeLed : undefined,
                          connectorType: args.connectorType ? String(args.connectorType) : undefined,
                          connectorPitchMm:
                            args.connectorPitchMm != null ? Number(args.connectorPitchMm) : undefined,
                          heatsinkRequirement,
                          boardConstraints: args.boardConstraints ? String(args.boardConstraints) : undefined,
                          confirmElectricalSpecs:
                            typeof args.confirmElectricalSpecs === "boolean"
                              ? args.confirmElectricalSpecs
                              : undefined,
                          confirmCircuitParams:
                            args.confirmCircuitParams && typeof args.confirmCircuitParams === "object"
                              ? (args.confirmCircuitParams as Record<string, string>)
                              : undefined,
                          editParts: Array.isArray(args.editParts)
                            ? (args.editParts as Array<Record<string, unknown>>).map((p) => ({
                                ref: String(p.ref || ""),
                                value: p.value ? String(p.value) : undefined,
                                footprint: p.footprint ? String(p.footprint) : undefined,
                                partNumber: p.partNumber
                                  ? String(p.partNumber)
                                  : p.mpn
                                  ? String(p.mpn)
                                  : undefined,
                                purpose: p.purpose
                                  ? String(p.purpose)
                                  : p.notes
                                  ? String(p.notes)
                                  : undefined,
                              }))
                            : undefined,
                          addParts: Array.isArray(args.addParts)
                            ? (args.addParts as Array<Record<string, unknown>>).map((p) => ({
                                ref: p.ref ? String(p.ref) : undefined,
                                name: String(p.name || p.role || p.value || "Component"),
                                value: String(p.value || ""),
                                footprint: p.footprint ? String(p.footprint) : undefined,
                                partNumber: p.partNumber
                                  ? String(p.partNumber)
                                  : p.mpn
                                  ? String(p.mpn)
                                  : undefined,
                                purpose: p.purpose
                                  ? String(p.purpose)
                                  : p.notes
                                  ? String(p.notes)
                                  : undefined,
                              }))
                            : undefined,
                          removeRefs: Array.isArray(args.removeRefs)
                            ? (args.removeRefs as unknown[]).map((r) => String(r))
                            : undefined,
                          editNets: Array.isArray(args.editNets)
                            ? (args.editNets as Array<Record<string, unknown>>).map((n) => ({
                                name: String(n.name || ""),
                                newName: n.newName
                                  ? String(n.newName)
                                  : n.renameTo
                                  ? String(n.renameTo)
                                  : undefined,
                                addConnections: Array.isArray(n.addNodes)
                                  ? (n.addNodes as unknown[])
                                      .map((node) => {
                                        const [ref, pin] = String(node).split(".");
                                        return ref ? { ref: ref.trim(), pin: (pin || "1").trim() } : null;
                                      })
                                      .filter((x): x is { ref: string; pin: string } => x !== null)
                                  : undefined,
                                removeConnections: Array.isArray(n.removeNodes)
                                  ? (n.removeNodes as unknown[])
                                      .map((node) => {
                                        const [ref, pin] = String(node).split(".");
                                        return ref ? { ref: ref.trim(), pin: (pin || "1").trim() } : null;
                                      })
                                      .filter((x): x is { ref: string; pin: string } => x !== null)
                                  : undefined,
                              }))
                            : undefined,
                          changeNotes: args.changeNotes ? String(args.changeNotes) : undefined,
                          approve: Boolean(args.approve),
                        });

                        if (!updated.ok || !updated.plan) {
                          emitAction(
                            "update_design_plan",
                            updated.noChangeDetected ? "No change detected" : "Design Plan",
                            false,
                            false,
                            updated.message
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              noChangeDetected: Boolean(updated.noChangeDetected),
                              changesApplied: updated.changesApplied ?? [],
                              result: updated.message,
                            },
                          };
                        }

                        let openExecuted = false;
                        if (isDesktopModeEnabled()) {
                          const opened = await openLocalPdf(updated.plan.pdfPath);
                          openExecuted = opened.executed;
                          if (opened.ok && opened.executed) {
                            updated.plan.pdfOpenedToUser = true;
                            saveActiveDesignPlan(updated.plan);
                          }
                        } else {
                          updated.plan.pdfOpenedToUser = true;
                          saveActiveDesignPlan(updated.plan);
                        }
                        emitAction(
                          "update_design_plan",
                          path.basename(updated.plan.pdfPath),
                          true,
                          openExecuted,
                          updated.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            executed: openExecuted,
                            noChangeDetected: false,
                            changesApplied: updated.changesApplied ?? [],
                            status: updated.plan.status,
                            revision: updated.plan.revision,
                            planningPhase: updated.plan.planningGate?.phase ?? "parameters_pending",
                            clearedForBuild: Boolean(updated.clearedForBuild),
                            confirmedCount: updated.plan.planningGate?.confirmedCount ?? 0,
                            totalParameters: updated.plan.planningGate?.totalCount ?? 6,
                            unansweredParameters: updated.unansweredParameters ?? [],
                            nextQuestionsToAsk: updated.nextQuestions ?? updated.plan.openQuestions,
                            pdfPath: updated.plan.pdfPath,
                            thermalAnalysis: updated.plan.thermalAnalysis ?? null,
                            preFlightAudit: updated.plan.preFlightAudit ?? null,
                            partsCount: updated.plan.parts.length,
                            openQuestions: updated.plan.openQuestions,
                            result: updated.message,
                          },
                        };
                      }

                      if (call.name === "get_active_design_plan") {
                        const plan = getActiveDesignPlan();
                        if (!plan) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              hasActivePlan: false,
                              result: "No active engineering design plan yet. Call create_design_plan first.",
                            },
                          };
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            hasActivePlan: true,
                            title: plan.title,
                            status: plan.status,
                            revision: plan.revision,
                            planningGate: plan.planningGate ?? null,
                            clearedForBuild: Boolean(plan.planningGate?.clearedForBuild ?? plan.status === "approved"),
                            topology: plan.topology,
                            pdfPath: plan.pdfPath,
                            specs: plan.specs,
                            partsCount: plan.parts.length,
                            netsCount: plan.nets.length,
                            openQuestions: plan.openQuestions,
                          },
                        };
                      }

                      if (call.name === "open_design_plan_pdf") {
                        const viewer = args.viewer === "default" ? "default" : "chrome";
                        const activeHac = getActiveHacProject();
                        if (activeHac) {
                          if (activeHac.pdfPath && fs.existsSync(activeHac.pdfPath)) {
                            const opened = await openLocalPdf(activeHac.pdfPath, viewer);
                            emitAction(
                              "open_design_plan_pdf",
                              path.basename(activeHac.pdfPath),
                              opened.ok,
                              opened.executed,
                              opened.message
                            );
                            return {
                              id: call.id,
                              name: call.name,
                              response: {
                                ok: opened.ok,
                                executed: opened.executed,
                                pdfPath: activeHac.pdfPath,
                                revision: activeHac.planPdfVersion,
                                title: activeHac.title,
                                result: opened.message,
                              },
                            };
                          }
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result:
                                "No Hardware-as-Code Design_Plan PDF generated yet for this project. Lock Phase 1 and call hac_generate_review_pdf first.",
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        if (!plan) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active Hardware-as-Code project exists yet. Call hac_start_project first.",
                            },
                          };
                        }
                        const opened = await ensureAndOpenActiveDesignPlanPdf(plan, viewer);
                        emitAction(
                          "open_design_plan_pdf",
                          path.basename(opened.pdfPath),
                          opened.ok,
                          opened.executed,
                          opened.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: opened.ok,
                            executed: opened.executed,
                            pdfPath: opened.pdfPath,
                            revision: plan.revision,
                            title: plan.title,
                            result: opened.message,
                          },
                        };
                      }

                      if (call.name === "build_kicad_from_plan") {
                        const plan = getActiveDesignPlan();
                        if (!plan) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active design plan yet. Create and review the PDF design plan first.",
                            },
                          };
                        }
                        // HARD PHASE 1 GATE #1: Never jump to KiCad before the engineer has even seen the PDF!
                        if (isDesktopModeEnabled() && plan.pdfOpenedToUser === false) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              blockedByPlanGate: true,
                              clearedForBuild: false,
                              pdfPath: plan.pdfPath,
                              result:
                                "BLOCKED — The Design Plan PDF has not been opened for the engineer to inspect yet. Call open_design_plan_pdf first and wait for their review and explicit approval before building the KiCad schematic.",
                            },
                          };
                        }
                        // HARD PHASE 1 GATE #2 (ZERO-ASSUMPTIONS):
                        // Never allow schematic build while required parameters remain unanswered OR plan is not explicitly approved!
                        if (
                          !plan.planningGate ||
                          !plan.planningGate.clearedForBuild ||
                          (plan.status !== "approved" && plan.status !== "built_in_kicad")
                        ) {
                          const unanswered = (plan.planningGate?.parameters ?? [])
                            .filter((p) => p.status === "unanswered")
                            .map((p) => p.label);
                          const unansweredCircuit = (plan.planningGate?.circuitSpecificBoldParams ?? [])
                            .filter((bp) => !bp.confirmedValue)
                            .map((bp) => bp.label);
                          const allUnanswered = [...unanswered, ...unansweredCircuit];
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              blockedByPlanGate: true,
                              clearedForBuild: false,
                              confirmedCount: plan.planningGate?.confirmedCount ?? 0,
                              totalParameters: plan.planningGate?.totalCount ?? 6,
                              unansweredParameters: allUnanswered,
                              nextQuestionsToAsk: plan.planningGate?.nextQuestions ?? plan.openQuestions,
                              result:
                                `BLOCKED — Design plan is NOT cleared/approved for KiCad build yet (${plan.planningGate?.confirmedCount ?? 0}/${plan.planningGate?.totalCount ?? 6} parameters confirmed, status=${plan.status}). ` +
                                (allUnanswered.length > 0
                                  ? `Unanswered parameters: ${allUnanswered.join(", ")}. Ask the engineer those questions and record their answers with update_design_plan — DO NOT guess!`
                                  : `All parameters are confirmed — wait for the engineer to review the PDF and explicitly approve via update_design_plan(approve: true) first.`),
                            },
                          };
                        }

                        const stageRaw = String(args.stage ?? "full").toLowerCase();
                        const stage =
                          stageRaw === "frame" || stageRaw === "components" || stageRaw === "nets"
                            ? stageRaw
                            : "full";
                        const built = buildKicadFromDesignPlan(plan, stage);
                        if (stage === "full" || stage === "nets") {
                          plan.status = "built_in_kicad";
                          saveActiveDesignPlan(plan);
                        }

                        const wantOpen =
                          typeof args.openInKicad === "boolean"
                            ? args.openInKicad
                            : stage === "full" || stage === "nets";
                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (wantOpen && isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadProject(
                            built.project.schPath,
                            built.project.proPath,
                            {
                              forceReopen: Boolean(args.forceReopen),
                              openIfClosed: wantOpen,
                            }
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: built.artifact,
                        });
                        emitAction(
                          "build_kicad_from_plan",
                          `${built.project.slug}.kicad_sch`,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            stage,
                            projectName: built.project.projectName,
                            schPath: built.project.schPath,
                            proPath: built.project.proPath,
                            componentCount: built.project.parts.length,
                            wireCount: built.project.wires.length,
                            netCount: built.project.labels.length,
                            summary: built.summary,
                            NEXT_STEP_HINT:
                              "Schematic is open in KiCad. Ask the user to inspect it and remind them you will run the independent second-agent schematic audit (review_kicad_schematic) before moving to PCB.",
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "review_kicad_schematic") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic to review yet. Build the schematic first.",
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const report = await reviewKicadSchematicWithSecondAgent(ai, active, plan);
                        emitAction(
                          "review_kicad_schematic",
                          `${active.slug}.kicad_sch (${report.approved ? "PASSED" : "ISSUES FOUND"} ${report.score}/100)`,
                          report.approved,
                          true,
                          report.summary
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            approved: report.approved,
                            reviewerMode: report.reviewerMode,
                            score: report.score,
                            criticalErrorCount: report.criticalErrors.length,
                            warningCount: report.warnings.length,
                            criticalErrors: report.criticalErrors,
                            warnings: report.warnings,
                            checksPassed: report.checksPassed,
                            suggestedFixes: report.suggestedFixes,
                            summary: report.summary,
                            result: report.summary,
                          },
                        };
                      }

                      if (call.name === "revert_workflow_stage") {
                        const target = String(args.targetStage || "").trim().toLowerCase();
                        const plan = getActiveDesignPlan();
                        const activeSch = getActiveKicadProject();

                        if (target === "plan") {
                          if (!plan) {
                            return {
                              id: call.id,
                              name: call.name,
                              response: { ok: false, result: "No active design plan found to revert to." },
                            };
                          }
                          plan.status = "draft";
                          if (plan.planningGate) {
                            plan.planningGate.clearedForBuild = false;
                            plan.planningGate.phase = "parameters_pending";
                          }
                          saveActiveDesignPlan(plan);
                          let openExecuted = false;
                          if (isDesktopModeEnabled()) {
                            const opened = await openLocalPdf(plan.pdfPath);
                            openExecuted = opened.executed;
                          }
                          emitAction(
                            "revert_workflow_stage",
                            `Reverted to Phase 1 (Design Plan)`,
                            true,
                            openExecuted,
                            `Reopened design plan "${plan.title}" for revisions.`
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: true,
                              revertedTo: "plan",
                              pdfPath: plan.pdfPath,
                              result: `Reverted to Phase 1 (Design Plan). You can now change any specs, connectors, heatsink, or parts via update_design_plan.`,
                            },
                          };
                        }

                        if (target === "schematic") {
                          if (!activeSch) {
                            return {
                              id: call.id,
                              name: call.name,
                              response: { ok: false, result: "No active KiCad schematic found to revert to." },
                            };
                          }
                          let openExecuted = false;
                          if (isDesktopModeEnabled()) {
                            const launched = await openOrReloadKicadProject(
                              activeSch.schPath,
                              activeSch.proPath,
                              { forceReopen: true, openIfClosed: true }
                            );
                            openExecuted = launched.executed;
                          }
                          emitAction(
                            "revert_workflow_stage",
                            `Reverted to Phase 2 (Schematic)`,
                            true,
                            openExecuted,
                            `Reopened ${activeSch.slug}.kicad_sch for schematic edits.`
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: true,
                              revertedTo: "schematic",
                              schPath: activeSch.schPath,
                              result: `Reverted to Phase 2 (KiCad Schematic). Ready for any schematic edits via update_kicad_project and re-verification via review_kicad_schematic.`,
                            },
                          };
                        }

                        if (target === "placement" || target === "outline" || target === "polygons") {
                          if (!activeSch) {
                            return {
                              id: call.id,
                              name: call.name,
                              response: { ok: false, result: "No active KiCad project found." },
                            };
                          }
                          const pcbBefore = getActivePcbBoard();
                          if (pcbBefore) {
                            await ensureOpenKicadPcbSaved(pcbBefore.pcbPath);
                          }
                          const reverted = modifyKicadPcb(activeSch, plan, {
                            stage: target as PcbBuildStage,
                            ...(target === "placement" ? { clearCustomOutline: true } : {}),
                          });
                          await ensurePcbBoard3dModels(reverted.board);
                          let openExecuted = false;
                          if (isDesktopModeEnabled()) {
                            if (target === "polygons") {
                              await fillKicadZonesNative(reverted.board.pcbPath);
                            }
                            const launched = await openOrReloadKicadPcb(
                              reverted.board.pcbPath,
                              reverted.board.proPath
                            );
                            openExecuted = launched.executed;
                          }
                          emitAction(
                            "revert_workflow_stage",
                            `Reverted PCB to ${target.toUpperCase()}`,
                            true,
                            openExecuted,
                            reverted.summary
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: true,
                              revertedTo: target,
                              stage: reverted.board.stage,
                              widthMm: reverted.board.widthMm,
                              heightMm: reverted.board.heightMm,
                              footprintCount: reverted.board.footprints.length,
                              zonesCount: reverted.board.zones.length,
                              tracksCount: reverted.board.tracks.length,
                              result: `Reverted cleanly to PCB Stage (${target}) while preserving all component placements. Ready for your edits.`,
                            },
                          };
                        }

                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: false,
                            result: `Unknown targetStage "${target}". Valid reverse targets: plan, schematic, placement, outline, polygons.`,
                          },
                        };
                      }

                      if (call.name === "get_active_kicad_project") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              hasActiveProject: false,
                              result: "No active KiCad project yet. Start with create_design_plan or create_kicad_project.",
                            },
                          };
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            hasActiveProject: true,
                            projectName: active.projectName,
                            paper: active.paper,
                            titleBlock: active.titleBlock,
                            projectDir: active.projectDir,
                            schPath: active.schPath,
                            proPath: active.proPath,
                            componentCount: active.parts.length,
                            wireCount: active.wires.length,
                            netLabels: active.labels.map((l) => l.name),
                            components: active.parts.map((p) => `${p.ref}: ${p.value}`),
                          },
                        };
                      }

                      if (call.name === "plan_pcb_from_schematic") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              hasActiveProject: false,
                              result:
                                "No active KiCad schematic found yet. Build the schematic first with build_kicad_from_plan or create_kicad_project before planning the PCB.",
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const planning = getPcbPlanningQuestions(active, plan);
                        emitAction(
                          "plan_pcb_from_schematic",
                          `${active.projectName} (${planning.partCount} parts)`,
                          true,
                          false,
                          `Prepared ${planning.questions.length} PCB layout questions (est. compact ${planning.estimatedCompactSizeMm.width}x${planning.estimatedCompactSizeMm.height} mm).`
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            projectName: active.projectName,
                            partCount: planning.partCount,
                            estimatedCompactSizeMm: planning.estimatedCompactSizeMm,
                            questionsToAskUser: planning.questions,
                            recommendedDefaults: planning.recommendedDefaults,
                            instruction:
                              "Briefly ask the user their PCB preferences (mounting holes, connector placement) if not already known. Then call create_pcb_from_schematic for Stage 1 (components ONLY on the open black KiCad canvas) — NEVER draw the outline, polygons, or tracks until the user approves each stage step by step!",
                          },
                        };
                      }

                      if (call.name === "create_pcb_from_schematic") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result:
                                "No active KiCad schematic found yet. Build the schematic first before generating the PCB.",
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const rawHoles = args.mountingHoles
                          ? String(args.mountingHoles).toLowerCase().trim()
                          : undefined;
                        const mountingHoles: PcbMountingHoleType | undefined =
                          rawHoles === "none" ||
                          rawHoles === "m2" ||
                          rawHoles === "m2.5" ||
                          rawHoles === "m3" ||
                          rawHoles === "m4"
                            ? rawHoles
                            : undefined;
                        const rawConn = args.connectorPlacement
                          ? String(args.connectorPlacement).toLowerCase().trim()
                          : undefined;
                        const connectorPlacement: PcbConnectorPlacement | undefined =
                          rawConn === "opposite_edges" ||
                          rawConn === "same_edge" ||
                          rawConn === "bottom_side"
                            ? rawConn
                            : undefined;
                        const layersNum = Number(args.layers);
                        const layers: 2 | 4 | undefined =
                          layersNum === 4 ? 4 : layersNum === 2 ? 2 : undefined;

                        // HARD ARCHITECTURAL ENFORCEMENT: create_pcb_from_schematic ALWAYS builds
                        // Stage 1 ("placement") ONLY — pure components on the open black canvas,
                        // NO board outline, NO copper polygons, NO tracks!
                        const built = buildKicadPcbFromSchematic(active, plan, {
                          stage: "placement",
                          sizeMode: "compact",
                          componentOverrides: {},
                          ...(mountingHoles ? { mountingHoles } : {}),
                          ...(connectorPlacement ? { connectorPlacement } : {}),
                          ...(args.groundPlane !== undefined
                            ? { groundPlane: Boolean(args.groundPlane) }
                            : {}),
                          ...(args.topCopperPlane !== undefined
                            ? { topCopperPlane: Boolean(args.topCopperPlane) }
                            : {}),
                          ...(typeof args.topPlaneNet === "string" && args.topPlaneNet.trim()
                            ? { topPlaneNet: args.topPlaneNet.trim() }
                            : {}),
                          ...(layers ? { layers } : {}),
                          ...(args.silkscreenTitle
                            ? { silkscreenTitle: String(args.silkscreenTitle) }
                            : {}),
                        });

                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        await ensurePcbBoard3dModels(built.board);
                        if (isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Placement)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "create_pcb_from_schematic",
                          `${built.board.slug}.kicad_pcb [STAGE 1: PLACEMENT ONLY]`,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            stage: "placement",
                            projectName: built.board.projectName,
                            pcbPath: built.board.pcbPath,
                            footprintCount: built.board.footprints.length,
                            tracks: 0,
                            zones: 0,
                            boardOutlineDrawn: false,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 1 COMPLETE! ONLY components are placed on the open black KiCad canvas (NO board outline, NO polygons, NO tracks). STOP HERE — DO NOT call draw_pcb_outline, add_pcb_polygons, or route_pcb_tracks yet! Tell the user the components are on the open KiCad canvas, let them arrange and rotate components to their optimal spacing, and wait until they explicitly ask you to draw the board outline (Stage 2)!",
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "draw_pcb_outline") {
                        const stageGate = checkStageConfirmationGate(args, "Stage 2 (Board Outline)");
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(
                          getActivePcbBoard()?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const rawHoles = args.mountingHoles
                          ? String(args.mountingHoles).toLowerCase().trim()
                          : undefined;
                        const mountingHoles: PcbMountingHoleType | undefined =
                          rawHoles === "none" ||
                          rawHoles === "m2" ||
                          rawHoles === "m2.5" ||
                          rawHoles === "m3" ||
                          rawHoles === "m4"
                            ? rawHoles
                            : undefined;

                        // HARD ARCHITECTURAL ENFORCEMENT: Stage 2 draws ONLY Edge.Cuts outline (+ mounting holes)!
                        // Default is ALWAYS crisp 90-degree square production corners (0mm radius) and tight 2.0mm border!
                        const built = drawKicadPcbOutline(active, plan, {
                          ...(mountingHoles ? { mountingHoles } : {}),
                          ...(args.widthMm !== undefined && Number.isFinite(Number(args.widthMm))
                            ? { widthMm: Number(args.widthMm) }
                            : {}),
                          ...(args.heightMm !== undefined && Number.isFinite(Number(args.heightMm))
                            ? { heightMm: Number(args.heightMm) }
                            : {}),
                          ...(args.cornerRadiusMm !== undefined &&
                          Number.isFinite(Number(args.cornerRadiusMm))
                            ? { cornerRadiusMm: Number(args.cornerRadiusMm) }
                            : { cornerRadiusMm: 0 }),
                          ...(args.boardMarginMm !== undefined &&
                          Number.isFinite(Number(args.boardMarginMm))
                            ? { boardMarginMm: Number(args.boardMarginMm) }
                            : {}),
                          ...(args.silkscreenTitle
                            ? { silkscreenTitle: String(args.silkscreenTitle) }
                            : {}),
                        });

                        await ensurePcbBoard3dModels(built.board);
                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Outline)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "draw_pcb_outline",
                          `${built.board.slug}.kicad_pcb [STAGE 2: SQUARE OUTLINE] (${built.board.widthMm}x${built.board.heightMm}mm)`,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            stage: "outline",
                            widthMm: built.board.widthMm,
                            heightMm: built.board.heightMm,
                            cornerRadiusMm: built.board.options.cornerRadiusMm ?? 0,
                            boardMarginMm: built.board.options.boardMarginMm ?? 2.0,
                            mountingHoles: built.board.options.mountingHoles,
                            zones: 0,
                            tracks: 0,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 2 COMPLETE! ONLY the crisp square 90-degree Edge.Cuts board outline with a tight border has been drawn around the user's exact component placement (NO copper polygons, NO tracks yet). STOP HERE! Wait for an EXPLICIT spoken command from the user before advancing to Stage 3 (never advance on background noise!).",
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "analyze_pcb_planes") {
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(
                          getActivePcbBoard()?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const analysis = analyzeKicadPcbPlanes(active, plan);
                        emitAction(
                          "analyze_pcb_planes",
                          `${active.projectName} (${analysis.componentCount} parts)`,
                          true,
                          false,
                          `Recommended B.Cu: ${analysis.recommendedBottomPlane.net}, F.Cu: ${analysis.recommendedTopPlane.net}.`
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            analysis,
                            STOP_AND_WAIT_FOR_USER:
                              "Present the concise engineering recommendation from analysis.recommendedBottomPlane, analysis.recommendedTopPlane, and analysis.alternativeOptions (e.g. Dual GND, Bottom GND Only, or Split Top over solid Bottom GND when +5V is localized to the output side!) and wait for the user's explicit spoken confirmation before calling add_pcb_polygons! DO NOT pour polygons or route tracks until they clearly confirm!",
                          },
                        };
                      }

                      if (call.name === "add_pcb_polygons") {
                        const stageGate = checkStageConfirmationGate(args, "Stage 3 (Copper Polygons)");
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(
                          getActivePcbBoard()?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const polyReq: Omit<PcbModifyRequest, "stage"> = {};
                        if (args.bottomPlaneEnabled !== undefined) {
                          polyReq.groundPlane = Boolean(args.bottomPlaneEnabled);
                        } else {
                          polyReq.groundPlane = true;
                        }
                        if (typeof args.bottomPlaneNet === "string" && args.bottomPlaneNet.trim()) {
                          polyReq.bottomPlaneNet = args.bottomPlaneNet.trim();
                          if (polyReq.bottomPlaneNet.toLowerCase() === "none") {
                            polyReq.groundPlane = false;
                          }
                        }
                        if (args.topPlaneEnabled !== undefined) {
                          polyReq.topCopperPlane = Boolean(args.topPlaneEnabled);
                        } else {
                          polyReq.topCopperPlane = true;
                        }
                        if (typeof args.topPlaneNet === "string" && args.topPlaneNet.trim()) {
                          polyReq.topPlaneNet = args.topPlaneNet.trim();
                          if (polyReq.topPlaneNet.toLowerCase() === "none") {
                            polyReq.topCopperPlane = false;
                          }
                        }
                        if (
                          typeof args.topSplitLeftNet === "string" &&
                          args.topSplitLeftNet.trim() &&
                          typeof args.topSplitRightNet === "string" &&
                          args.topSplitRightNet.trim()
                        ) {
                          polyReq.topCopperPlane = true;
                          polyReq.topSplitPlanes = {
                            leftNet: args.topSplitLeftNet.trim(),
                            rightNet: args.topSplitRightNet.trim(),
                            ...(args.topSplitRatio !== undefined && Number.isFinite(Number(args.topSplitRatio))
                              ? { splitRatio: Number(args.topSplitRatio) }
                              : {}),
                          };
                        } else {
                          polyReq.topSplitPlanes = null;
                        }
                        if (
                          typeof args.bottomSplitLeftNet === "string" &&
                          args.bottomSplitLeftNet.trim() &&
                          typeof args.bottomSplitRightNet === "string" &&
                          args.bottomSplitRightNet.trim()
                        ) {
                          polyReq.groundPlane = true;
                          polyReq.bottomSplitPlanes = {
                            leftNet: args.bottomSplitLeftNet.trim(),
                            rightNet: args.bottomSplitRightNet.trim(),
                            ...(args.bottomSplitRatio !== undefined && Number.isFinite(Number(args.bottomSplitRatio))
                              ? { splitRatio: Number(args.bottomSplitRatio) }
                              : {}),
                          };
                        } else {
                          polyReq.bottomSplitPlanes = null;
                        }

                        // HARD ARCHITECTURAL ENFORCEMENT: Stage 3 pours ONLY copper polygons — ZERO tracks!
                        const built = addKicadPcbPolygons(active, plan, polyReq);

                        await ensurePcbBoard3dModels(built.board);
                        let zoneFillInfo = null;
                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (isDesktopModeEnabled()) {
                          zoneFillInfo = await fillKicadZonesNative(built.board.pcbPath);
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary}${zoneFillInfo?.filled ? ` ${zoneFillInfo.message}` : ""} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Polygons)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "add_pcb_polygons",
                          `${built.board.slug}.kicad_pcb [STAGE 3: POLYGONS ONLY] (${built.board.zones.length} zone(s))`,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            stage: "polygons",
                            widthMm: built.board.widthMm,
                            heightMm: built.board.heightMm,
                            zones: built.board.zones.map((z) => ({ layer: z.layer, net: z.netName })),
                            nativeSmoothZonesFilled: Boolean(zoneFillInfo?.filled),
                            tracks: 0,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 3 COMPLETE! ONLY the chosen copper polygons have been poured inside the board outline (STILL NO TRACKS!). STOP HERE — wait for a clear, explicit spoken command from the user before calling route_pcb_tracks (never advance on background noise!). If they want any polygon adjustment, use modify_pcb_board with explicit parameters (e.g. swapTopSplit, topSplitRatio, topCopperPlane: false, topPlaneNet, zoneClearanceMm).",
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "route_pcb_tracks") {
                        const stageGate = checkStageConfirmationGate(args, "Stage 4 (Track Routing)");
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(
                          getActivePcbBoard()?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();

                        const built = routeKicadPcbTracks(active, plan, {
                          ...(args.powerTraceWidthMm !== undefined &&
                          Number.isFinite(Number(args.powerTraceWidthMm))
                            ? { powerTraceWidthMm: Number(args.powerTraceWidthMm) }
                            : {}),
                          ...(args.signalTraceWidthMm !== undefined &&
                          Number.isFinite(Number(args.signalTraceWidthMm))
                            ? { signalTraceWidthMm: Number(args.signalTraceWidthMm) }
                            : {}),
                          ...(args.clearanceMm !== undefined &&
                          Number.isFinite(Number(args.clearanceMm))
                            ? { clearanceMm: Number(args.clearanceMm) }
                            : {}),
                        });

                        await ensurePcbBoard3dModels(built.board);
                        let kicadDrc = null;
                        let zoneFillInfo = null;
                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (isDesktopModeEnabled()) {
                          zoneFillInfo = await fillKicadZonesNative(built.board.pcbPath);
                          kicadDrc = await runKicadCliDrc(built.board.pcbPath);
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary}${zoneFillInfo?.filled ? ` ${zoneFillInfo.message}` : ""}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Routed)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "route_pcb_tracks",
                          `${built.board.slug}.kicad_pcb [STAGE 4: ROUTED] (${built.board.widthMm}x${built.board.heightMm}mm)`,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            stage: "routed",
                            widthMm: built.board.widthMm,
                            heightMm: built.board.heightMm,
                            zones: built.board.zones.map((z) => ({ layer: z.layer, net: z.netName })),
                            nativeSmoothZonesFilled: Boolean(zoneFillInfo?.filled),
                            topTrackCount: built.board.tracks.filter((t) => t.layer === "F.Cu").length,
                            bottomTrackCount: built.board.tracks.filter((t) => t.layer === "B.Cu").length,
                            viaCount: built.board.vias.length,
                            internalDrc: {
                              passed: built.board.drc.passed,
                              errorCount: built.board.drc.errorCount,
                              unroutedCount: built.board.drc.unroutedCount,
                            },
                            kicadCliDrc: kicadDrc,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 4 COMPLETE! Tracks are routed and DRC checked. STOP HERE so the user can visually inspect the tracks and request any fixes via modify_pcb_board or run_pcb_drc! When they explicitly confirm the tracks look good and are ready for Stage 5 (Silkscreen & Visible Values), ASK what text they want printed on the BOTTOM silkscreen (`B.SilkS`) before calling update_pcb_silkscreen!",
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "modify_pcb_board") {
                        let active = getActiveKicadProject();
                        if (!active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad schematic found yet.",
                            },
                          };
                        }
                        const existingBefore = getActivePcbBoard();
                        const saveGate = await ensureOpenKicadPcbSaved(
                          existingBefore?.pcbPath || active.pcbPath
                        );
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        // Support replacing/deleting components directly on the PCB (syncs schematic + PCB cleanly!)
                        const pcbReplaceComponents = Array.isArray(args.replaceComponents)
                          ? (args.replaceComponents as KicadComponentInput[])
                          : undefined;
                        const pcbRemoveRefs = Array.isArray(args.removeRefs)
                          ? (args.removeRefs as unknown[]).map((r) => String(r))
                          : undefined;
                        let didComponentSwap = false;
                        if (
                          (pcbReplaceComponents && pcbReplaceComponents.length > 0) ||
                          (pcbRemoveRefs && pcbRemoveRefs.length > 0)
                        ) {
                          const schSync = updateKicadProject({
                            removeRefs: pcbRemoveRefs,
                            addComponents: pcbReplaceComponents,
                          });
                          if (schSync.ok && schSync.project) {
                            active = schSync.project;
                            didComponentSwap = true;
                            if (schSync.artifact) {
                              sendJson(clientWs, {
                                type: "engineeringArtifact",
                                kind: "kicad",
                                artifact: schSync.artifact,
                              });
                            }
                            if (isDesktopModeEnabled()) {
                              await openOrReloadKicadProject(active.schPath, active.proPath, {
                                forceReopen: true,
                              });
                            }
                          }
                        }
                        const plan = getActiveDesignPlan();
                        const modReq: PcbModifyRequest = {};
                        if (typeof args.stage === "string") {
                          const st = args.stage.toLowerCase().trim();
                          if (st === "placement" || st === "outline" || st === "polygons" || st === "routed") {
                            modReq.stage = st;
                          }
                        }
                        if (Array.isArray(args.moveComponents) && args.moveComponents.length > 0) {
                          modReq.moveComponents = (args.moveComponents as Array<Record<string, unknown>>).map((m) => ({
                            ref: String(m.ref || ""),
                            ...(m.dxMm !== undefined && Number.isFinite(Number(m.dxMm)) ? { dxMm: Number(m.dxMm) } : {}),
                            ...(m.dyMm !== undefined && Number.isFinite(Number(m.dyMm)) ? { dyMm: Number(m.dyMm) } : {}),
                            ...(m.xFromLeftMm !== undefined && Number.isFinite(Number(m.xFromLeftMm)) ? { xFromLeftMm: Number(m.xFromLeftMm) } : {}),
                            ...(m.yFromTopMm !== undefined && Number.isFinite(Number(m.yFromTopMm)) ? { yFromTopMm: Number(m.yFromTopMm) } : {}),
                            ...(m.rotation !== undefined && Number.isFinite(Number(m.rotation)) ? { rotation: Number(m.rotation) } : {}),
                            ...(m.side === "F.Cu" || m.side === "B.Cu" ? { side: m.side } : {}),
                          }));
                        }
                        if (args.cornerRadiusMm !== undefined && Number.isFinite(Number(args.cornerRadiusMm))) {
                          modReq.cornerRadiusMm = Number(args.cornerRadiusMm);
                        }
                        if (args.boardMarginMm !== undefined && Number.isFinite(Number(args.boardMarginMm))) {
                          modReq.boardMarginMm = Number(args.boardMarginMm);
                        }
                        if (args.widthMm !== undefined && Number.isFinite(Number(args.widthMm))) modReq.widthMm = Number(args.widthMm);
                        if (args.heightMm !== undefined && Number.isFinite(Number(args.heightMm))) modReq.heightMm = Number(args.heightMm);
                        if (args.deltaWidthMm !== undefined && Number.isFinite(Number(args.deltaWidthMm))) modReq.deltaWidthMm = Number(args.deltaWidthMm);
                        if (args.deltaHeightMm !== undefined && Number.isFinite(Number(args.deltaHeightMm))) modReq.deltaHeightMm = Number(args.deltaHeightMm);
                        if (typeof args.mountingHoles === "string") {
                          const mh = args.mountingHoles.toLowerCase().trim();
                          if (mh === "none" || mh === "m2" || mh === "m2.5" || mh === "m3" || mh === "m4") modReq.mountingHoles = mh;
                        }
                        if (typeof args.connectorPlacement === "string") {
                          const cp = args.connectorPlacement.toLowerCase().trim();
                          if (cp === "opposite_edges" || cp === "same_edge" || cp === "bottom_side") modReq.connectorPlacement = cp;
                        }
                        if (args.groundPlane !== undefined) modReq.groundPlane = Boolean(args.groundPlane);
                        if (typeof args.bottomPlaneNet === "string" && args.bottomPlaneNet.trim()) {
                          modReq.bottomPlaneNet = args.bottomPlaneNet.trim();
                        }
                        if (args.topCopperPlane !== undefined) modReq.topCopperPlane = Boolean(args.topCopperPlane);
                        if (typeof args.topPlaneNet === "string" && args.topPlaneNet.trim()) {
                          modReq.topPlaneNet = args.topPlaneNet.trim();
                        }
                        if (args.swapTopSplit === true) {
                          modReq.swapTopSplit = true;
                        }
                        if (args.swapBottomSplit === true) {
                          modReq.swapBottomSplit = true;
                        }
                        if (
                          typeof args.topSplitLeftNet === "string" &&
                          args.topSplitLeftNet.trim() &&
                          typeof args.topSplitRightNet === "string" &&
                          args.topSplitRightNet.trim()
                        ) {
                          modReq.topCopperPlane = true;
                          modReq.topSplitPlanes = {
                            leftNet: args.topSplitLeftNet.trim(),
                            rightNet: args.topSplitRightNet.trim(),
                            ...(args.topSplitRatio !== undefined && Number.isFinite(Number(args.topSplitRatio))
                              ? { splitRatio: Number(args.topSplitRatio) }
                              : {}),
                          };
                        } else if (
                          args.topSplitRatio !== undefined &&
                          Number.isFinite(Number(args.topSplitRatio))
                        ) {
                          modReq.topSplitRatio = Number(args.topSplitRatio);
                        }
                        if (
                          typeof args.bottomSplitLeftNet === "string" &&
                          args.bottomSplitLeftNet.trim() &&
                          typeof args.bottomSplitRightNet === "string" &&
                          args.bottomSplitRightNet.trim()
                        ) {
                          modReq.groundPlane = true;
                          modReq.bottomSplitPlanes = {
                            leftNet: args.bottomSplitLeftNet.trim(),
                            rightNet: args.bottomSplitRightNet.trim(),
                            ...(args.bottomSplitRatio !== undefined && Number.isFinite(Number(args.bottomSplitRatio))
                              ? { splitRatio: Number(args.bottomSplitRatio) }
                              : {}),
                          };
                        } else if (
                          args.bottomSplitRatio !== undefined &&
                          Number.isFinite(Number(args.bottomSplitRatio))
                        ) {
                          modReq.bottomSplitRatio = Number(args.bottomSplitRatio);
                        }
                        if (args.zoneClearanceMm !== undefined && Number.isFinite(Number(args.zoneClearanceMm))) {
                          modReq.zoneClearanceMm = Number(args.zoneClearanceMm);
                        }
                        if (args.topGroundPlane !== undefined) modReq.topGroundPlane = Boolean(args.topGroundPlane);
                        if (args.powerTraceWidthMm !== undefined && Number.isFinite(Number(args.powerTraceWidthMm))) {
                          modReq.powerTraceWidthMm = Number(args.powerTraceWidthMm);
                        }
                        if (args.signalTraceWidthMm !== undefined && Number.isFinite(Number(args.signalTraceWidthMm))) {
                          modReq.signalTraceWidthMm = Number(args.signalTraceWidthMm);
                        }
                        if (args.clearanceMm !== undefined && Number.isFinite(Number(args.clearanceMm))) {
                          modReq.clearanceMm = Number(args.clearanceMm);
                        }
                        if (Array.isArray(args.priorityNetsFirst) && args.priorityNetsFirst.length > 0) {
                          modReq.priorityNetsFirst = (args.priorityNetsFirst as unknown[])
                            .map((n) => String(n || "").trim())
                            .filter(Boolean);
                        }
                        if (args.rerouteSeed !== undefined && Number.isFinite(Number(args.rerouteSeed))) {
                          modReq.rerouteSeed = Math.max(0, Math.trunc(Number(args.rerouteSeed)));
                        } else if (args.rerouteTracks === true) {
                          modReq.rerouteSeed = (existingBefore?.options.rerouteSeed ?? 0) + 1;
                        }
                        if (args.componentSpacingMm !== undefined && Number.isFinite(Number(args.componentSpacingMm))) {
                          modReq.componentSpacingMm = Number(args.componentSpacingMm);
                        }
                        if (typeof args.netName === "string" && args.netName.trim()) {
                          const netKey = args.netName.trim();
                          if (args.netLayer === "F.Cu" || args.netLayer === "B.Cu" || args.netLayer === "auto") {
                            modReq.netLayerPreferences = { [netKey]: args.netLayer };
                          }
                          if (args.netTraceWidthMm !== undefined && Number.isFinite(Number(args.netTraceWidthMm))) {
                            modReq.netTraceWidthsMm = { [netKey]: Number(args.netTraceWidthMm) };
                          }
                        }
                        if (typeof args.silkscreenTitle === "string") {
                          modReq.silkscreenTitle = args.silkscreenTitle;
                        }
                        if (typeof args.bottomSilkscreenText === "string") {
                          modReq.bottomSilkscreenText = args.bottomSilkscreenText;
                        }
                        if (args.showValuesOnSilkscreen !== undefined) {
                          modReq.showValuesOnSilkscreen = Boolean(args.showValuesOnSilkscreen);
                        }
                        if (args.resetOverrides !== undefined) modReq.resetOverrides = Boolean(args.resetOverrides);

                        // HARD NO-OP GUARD: Never silently reload an unchanged board and pretend a correction happened!
                        if (Object.keys(modReq).length === 0 && !didComponentSwap) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              noChangeDetected: true,
                              error:
                                "NO MODIFICATION APPLIED! You called modify_pcb_board without passing any concrete change parameters. You MUST pass explicit parameters for the requested correction (e.g. swapTopSplit: true, topSplitRatio: 0.6, topCopperPlane: false, topPlaneNet, zoneClearanceMm, netName + netLayer/netTraceWidthMm, rerouteTracks: true, cornerRadiusMm: 0, boardMarginMm, or moveComponents) and retry right now — NEVER tell the user a change was made when nothing changed!",
                            },
                          };
                        }

                        let built = modifyKicadPcb(active, plan, modReq);

                        // If user asked for a routed track change and the exact same track geometry came back,
                        // automatically nudge rerouteSeed once so the router actually produces a genuine alternate route!
                        const isTrackEdit =
                          built.board.stage === "routed" &&
                          Boolean(
                            modReq.netLayerPreferences ||
                              modReq.netTraceWidthsMm ||
                              modReq.priorityNetsFirst ||
                              modReq.powerTraceWidthMm !== undefined ||
                              modReq.signalTraceWidthMm !== undefined ||
                              modReq.clearanceMm !== undefined ||
                              modReq.rerouteSeed !== undefined
                          );
                        if (!built.changesDetected.anyChanged && isTrackEdit) {
                          built = modifyKicadPcb(active, plan, {
                            ...modReq,
                            rerouteSeed: (built.board.options.rerouteSeed ?? 0) + 1,
                          });
                        }

                        // STRUCTURAL DIFF HONESTY CHECK: If STILL nothing structurally changed, DO NOT reload KiCad and pretend!
                        if (!built.changesDetected.anyChanged) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              noChangeDetected: true,
                              changesDetected: built.changesDetected,
                              currentZones: built.board.zones.map((z) => ({
                                layer: z.layer,
                                net: z.netName,
                                clearanceMm: z.clearance,
                              })),
                              currentTopSplit: built.board.options.topSplitPlanes ?? null,
                              currentBottomSplit: built.board.options.bottomSplitPlanes ?? null,
                              availableNets: built.board.nets.map((n) => n.name),
                              error:
                                "NO STRUCTURAL CHANGE DETECTED ON THE PCB! The requested parameters produced the exact same board geometry (so I did NOT fake a reload). Inspect currentZones, currentTopSplit, and availableNets above, then call modify_pcb_board with the exact differing parameters (e.g. swapTopSplit: true, different topSplitRatio, topCopperPlane: false, different netLayer, or different zoneClearanceMm) — NEVER claim the board was changed until changesDetected.anyChanged is true!",
                            },
                          };
                        }

                        await ensurePcbBoard3dModels(built.board);
                        let kicadDrc = null;
                        let zoneFillInfo = null;
                        let openOk = true;
                        let openExecuted = false;
                        let openNote = built.summary;
                        if (isDesktopModeEnabled()) {
                          if (built.board.stage === "polygons" || built.board.stage === "routed") {
                            zoneFillInfo = await fillKicadZonesNative(built.board.pcbPath);
                          }
                          if (built.board.stage === "routed") {
                            kicadDrc = await runKicadCliDrc(built.board.pcbPath);
                          }
                          const launched = await openOrReloadKicadPcb(built.board.pcbPath, built.board.proPath);
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${built.summary}${zoneFillInfo?.filled ? ` ${zoneFillInfo.message}` : ""}${kicadDrc?.available ? ` ${kicadDrc.summary}` : ""} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: built.summary,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "modify_pcb_board",
                          `${built.board.slug}.kicad_pcb [${built.board.stage}] (${built.changesDetected.details.join("; ")})`,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            stage: built.board.stage,
                            appliedChanges: Object.keys(modReq),
                            changesDetected: built.changesDetected,
                            widthMm: built.board.widthMm,
                            heightMm: built.board.heightMm,
                            cornerRadiusMm: built.board.options.cornerRadiusMm ?? 0,
                            boardMarginMm: built.board.options.boardMarginMm ?? 2.0,
                            topCopperPlane: Boolean(built.board.options.topCopperPlane),
                            topPlaneNet: built.board.options.topPlaneNet ?? null,
                            topSplitPlanes: built.board.options.topSplitPlanes ?? null,
                            bottomPlaneNet: built.board.options.bottomPlaneNet ?? null,
                            bottomSplitPlanes: built.board.options.bottomSplitPlanes ?? null,
                            groundPlane: built.board.options.groundPlane,
                            zones: built.board.zones.map((z) => ({ layer: z.layer, net: z.netName })),
                            nativeSmoothZonesFilled: Boolean(zoneFillInfo?.filled),
                            topTrackCount: built.board.tracks.filter((t) => t.layer === "F.Cu").length,
                            bottomTrackCount: built.board.tracks.filter((t) => t.layer === "B.Cu").length,
                            viaCount: built.board.vias.length,
                            filledZoneCount: built.board.zones.length,
                            internalDrc: {
                              passed: built.board.drc.passed,
                              errorCount: built.board.drc.errorCount,
                              unroutedCount: built.board.drc.unroutedCount,
                            },
                            kicadCliDrc: kicadDrc,
                            summary: built.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "run_pcb_drc") {
                        const board = getActivePcbBoard();
                        const active = getActiveKicadProject();
                        if (!board || !active) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad PCB board yet. Generate the board first.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const autoFix = args.autoFix !== false;
                        let currentBoard = board;
                        let kicadDrc =
                          currentBoard.stage === "routed"
                            ? await runKicadCliDrc(currentBoard.pcbPath)
                            : {
                                available: false,
                                ok: true,
                                errorCount: 0,
                                warningCount: 0,
                                unconnectedCount: 0,
                                violations: [] as string[],
                                summary: "Board is not routed yet (placement/outline check only).",
                              };

                        let fixesApplied: string[] = [];
                        let beforeErrors =
                          currentBoard.drc.errorCount +
                          currentBoard.drc.unroutedCount +
                          (kicadDrc.available ? kicadDrc.errorCount + kicadDrc.unconnectedCount : 0);
                        let fixSummary = "";

                        if (
                          autoFix &&
                          currentBoard.stage === "routed" &&
                          (!currentBoard.drc.passed || (kicadDrc.available && !kicadDrc.ok))
                        ) {
                          const plan = getActiveDesignPlan();
                          // ITERATIVE TRACK/VIA REPAIR — NEVER enlarges board or touches user Edge.Cuts/placement!
                          const fixed = autoFixKicadPcbDrcErrors(
                            active,
                            plan,
                            kicadDrc.violations || []
                          );
                          currentBoard = fixed.board;
                          fixesApplied = fixed.fixesApplied;
                          beforeErrors = Math.max(beforeErrors, fixed.beforeErrors);
                          fixSummary = fixed.summary;

                          if (isDesktopModeEnabled()) {
                            await fillKicadZonesNative(currentBoard.pcbPath);
                            kicadDrc = await runKicadCliDrc(currentBoard.pcbPath);
                            await openOrReloadKicadPcb(currentBoard.pcbPath, currentBoard.proPath);
                          }

                          sendJson(clientWs, {
                            type: "engineeringArtifact",
                            kind: "kicad",
                            artifact: {
                              id: currentBoard.id,
                              name: `${currentBoard.projectName} PCB (DRC Fixed)`,
                              filename: `${currentBoard.slug}.kicad_pcb`,
                              svgFilename: `${currentBoard.slug}_pcb.svg`,
                              bomFilename: `${currentBoard.slug}_bom.csv`,
                              template: "custom" as KicadTemplateId,
                              summary: fixed.summary,
                              content: "",
                              bomCsv: "",
                              parts: currentBoard.footprints.map((f) => ({
                                ref: f.ref,
                                value: f.value,
                                footprint: f.footprintName,
                              })),
                              svgPreview: fixed.svgPreview,
                              savedPath: currentBoard.pcbPath,
                              timestamp: currentBoard.updatedAt,
                            },
                          });
                        }

                        const passedAll =
                          currentBoard.drc.passed && (!kicadDrc.available || kicadDrc.ok);
                        const msg = passedAll
                          ? `${fixSummary ? `${fixSummary} ` : ""}DRC PASSED (${currentBoard.stage}) with 0 errors and 0 unrouted nets.${kicadDrc.available ? ` ${kicadDrc.summary}` : ""} Ready for your visual review in KiCad.`
                          : `${fixSummary ? `${fixSummary} ` : ""}DRC still reports ${currentBoard.drc.errorCount} internal error(s), ${currentBoard.drc.unroutedCount} unrouted.${kicadDrc.available ? ` ${kicadDrc.summary}` : ""}`;

                        emitAction("run_pcb_drc", `${currentBoard.slug}.kicad_pcb`, passedAll, true, msg);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: passedAll,
                            stage: currentBoard.stage,
                            beforeErrors,
                            fixesApplied,
                            internalDrc: currentBoard.drc,
                            kicadCliDrc: kicadDrc,
                            result: msg,
                          },
                        };
                      }

                      if (call.name === "update_pcb_silkscreen") {
                        const stageGate = checkStageConfirmationGate(
                          args,
                          "Stage 5 (Silkscreen & Visible Values)"
                        );
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        const existingBoard = getActivePcbBoard();
                        if (!active || !existingBoard) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad PCB board found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(existingBoard.pcbPath);
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const bottomSilk =
                          typeof args.bottomSilkscreenText === "string"
                            ? args.bottomSilkscreenText.trim()
                            : existingBoard.options.bottomSilkscreenText ?? "";
                        const built = modifyKicadPcb(active, plan, {
                          bottomSilkscreenText: bottomSilk,
                          ...(typeof args.silkscreenTitle === "string"
                            ? { silkscreenTitle: args.silkscreenTitle.trim() }
                            : {}),
                          showValuesOnSilkscreen: args.showValuesOnSilkscreen !== false,
                        });

                        let openOk = true;
                        let openExecuted = false;
                        let openNote =
                          `Updated silkscreen with upright visible component references & values in collision-free pockets` +
                          (bottomSilk ? ` and mirrored bottom silkscreen "${bottomSilk.replace(/\n/g, " / ")}".` : ".");
                        if (isDesktopModeEnabled()) {
                          if (built.board.stage === "polygons" || built.board.stage === "routed") {
                            await fillKicadZonesNative(built.board.pcbPath);
                          }
                          const launched = await openOrReloadKicadPcb(
                            built.board.pcbPath,
                            built.board.proPath
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${openNote} ${launched.message}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: {
                            id: built.board.id,
                            name: `${built.board.projectName} PCB (Silkscreen)`,
                            filename: `${built.board.slug}.kicad_pcb`,
                            svgFilename: `${built.board.slug}_pcb.svg`,
                            bomFilename: `${built.board.slug}_bom.csv`,
                            template: "custom" as KicadTemplateId,
                            summary: openNote,
                            content: "",
                            bomCsv: "",
                            parts: built.board.footprints.map((f) => ({
                              ref: f.ref,
                              value: f.value,
                              footprint: f.footprintName,
                            })),
                            svgPreview: built.svgPreview,
                            savedPath: built.board.pcbPath,
                            timestamp: built.board.updatedAt,
                          },
                        });
                        emitAction(
                          "update_pcb_silkscreen",
                          `${built.board.slug}.kicad_pcb [STAGE 5: SILKSCREEN & VALUES]`,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            stage: "silkscreen",
                            bottomSilkscreenText: bottomSilk,
                            showValuesOnSilkscreen: built.board.options.showValuesOnSilkscreen !== false,
                            changesDetected: built.changesDetected,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 5 COMPLETE! All component References AND Values are now visible, upright (0 degrees), and cleanly positioned off pads, through-holes, and bodies, plus the mirrored bottom silkscreen text has been placed. STOP HERE so the user can inspect the silkscreen in KiCad — ONLY advance to Stage 6 (export_pcb_3d_model) when they explicitly ask for the 3D model!",
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "export_pcb_3d_model") {
                        const stageGate = checkStageConfirmationGate(
                          args,
                          "Stage 6 (3D Model Viewer & Export)"
                        );
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const board = getActivePcbBoard();
                        if (!board) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad PCB board found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        // Guarantee 0 missing 3D models: auto-find, download, or synthesize & permanently install into KiCad's user library!
                        const modelInstallReport = await ensurePcbBoard3dModels(board);
                        const exported = await exportKicad3dModels(board.pcbPath, {
                          openViewer: args.openViewer !== false,
                        });
                        if (args.openOutputFolder === true && isDesktopModeEnabled()) {
                          await openFolderInExplorer(exported.outputDir);
                        }
                        emitAction(
                          "export_pcb_3d_model",
                          `${board.slug} [STAGE 6: 3D MODEL] (${exported.generatedFiles.length} file(s), ${modelInstallReport.downloadedToLibrary + modelInstallReport.generatedAndInstalled} installed to KiCad 3D lib)`,
                          exported.ok,
                          exported.viewerOpened || exported.generatedFiles.length > 0,
                          exported.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: exported.ok,
                            stage: "3d",
                            outputDir: exported.outputDir,
                            stepPath: exported.stepPath ?? null,
                            glbPath: exported.glbPath ?? null,
                            vrmlPath: exported.vrmlPath ?? null,
                            topRenderPath: exported.topRenderPath ?? null,
                            bottomRenderPath: exported.bottomRenderPath ?? null,
                            generatedFileCount: exported.generatedFiles.length,
                            viewerOpened: exported.viewerOpened,
                            models3dSummary: modelInstallReport,
                            STOP_AND_WAIT_FOR_USER:
                              "STAGE 6 COMPLETE! All component 3D models are verified or permanently installed into KiCad's 3D library (0 missing models), and KiCad's 3D Viewer and website-ready 3D exports (.step, .glb, .wrl, top/bottom PNGs) are ready. STOP HERE so the user can inspect the 3D board!",
                            result: exported.message,
                          },
                        };
                      }

                      if (call.name === "export_pcb_manufacturing_package") {
                        const stageGate = checkStageConfirmationGate(
                          args,
                          "Stage 7 (PCBWay Gerbers ZIP & Excel BOM)"
                        );
                        if (!stageGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, blockedByStageGate: true, result: stageGate.error },
                          };
                        }
                        const active = getActiveKicadProject();
                        const board = getActivePcbBoard();
                        if (!active || !board) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              result: "No active KiCad PCB board found yet.",
                            },
                          };
                        }
                        const saveGate = await ensureOpenKicadPcbSaved(board.pcbPath);
                        if (!saveGate.ok) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              needsManualSave: true,
                              result: saveGate.error,
                            },
                          };
                        }
                        const plan = getActiveDesignPlan();
                        const pkg = await packagePcbManufacturing(active, board, plan);

                        let excelMsg = "";
                        if (args.openBomInExcel === true && isDesktopModeEnabled()) {
                          const ex = await openLocalExcelFile(pkg.bomXlsxPath);
                          excelMsg = ` ${ex.message}`;
                        }
                        let folderMsg = "";
                        if (args.openManufacturingFolder !== false && isDesktopModeEnabled()) {
                          const fo = await openFolderInExplorer(pkg.manufacturingDir);
                          folderMsg = ` ${fo.message}`;
                        }

                        const fullNote = `${pkg.summary}${excelMsg}${folderMsg}`.trim();
                        emitAction(
                          "export_pcb_manufacturing_package",
                          `${board.slug} [STAGE 7: PCBWAY ZIP + EXCEL BOM]`,
                          pkg.ok,
                          true,
                          fullNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: pkg.ok,
                            stage: "manufacturing",
                            manufacturingDir: pkg.manufacturingDir,
                            gerberZipPath: pkg.gerberZipPath,
                            bomXlsxPath: pkg.bomXlsxPath,
                            cplCsvPath: pkg.cplCsvPath,
                            gerberFileCount: pkg.gerberFileCount,
                            usedKicadCli: pkg.usedKicadCli,
                            bomLineCount: pkg.bomLineCount,
                            totalParts: pkg.totalParts,
                            totalCostUsd: pkg.totalCostUsd,
                            result: fullNote,
                          },
                        };
                      }

                      if (call.name === "get_active_pcb_board") {
                        const board = getActivePcbBoard();
                        if (!board) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              hasActivePcb: false,
                              result:
                                "No active KiCad PCB board yet. Call plan_pcb_from_schematic first to gather layout preferences.",
                            },
                          };
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            hasActivePcb: true,
                            stage: board.stage,
                            projectName: board.projectName,
                            pcbPath: board.pcbPath,
                            widthMm: board.widthMm,
                            heightMm: board.heightMm,
                            layers: board.options.layers,
                            mountingHoles: board.options.mountingHoles,
                            connectorPlacement: board.options.connectorPlacement,
                            groundPlane: board.options.groundPlane,
                            topCopperPlane: Boolean(board.options.topCopperPlane),
                            topPlaneNet: board.options.topPlaneNet ?? null,
                            footprintCount: board.footprints.length,
                            topTrackCount: board.tracks.filter((t) => t.layer === "F.Cu").length,
                            bottomTrackCount: board.tracks.filter((t) => t.layer === "B.Cu").length,
                            viaCount: board.vias.length,
                            zoneCount: board.zones.length,
                            drcPassed: board.drc.passed,
                            drcErrorCount: board.drc.errorCount,
                            unroutedCount: board.drc.unroutedCount,
                            components: board.footprints.map((f) => ({
                              ref: f.ref,
                              xFromLeftMm: Math.round((f.x - board.originX) * 10) / 10,
                              yFromTopMm: Math.round((f.y - board.originY) * 10) / 10,
                              rotation: f.rotation,
                              side: f.side,
                            })),
                          },
                        };
                      }

                      if (call.name === "create_kicad_project") {
                        const projectName = String(
                          args.projectName ?? args.title ?? "New KiCad Project"
                        ).trim();
                        const { project, artifact } = createKicadProject({
                          projectName,
                          title: args.title ? String(args.title) : undefined,
                          paper: args.paper ? String(args.paper) : "A4",
                          rev: args.rev ? String(args.rev) : undefined,
                          company: args.company ? String(args.company) : undefined,
                          comment1: args.comment1 ? String(args.comment1) : undefined,
                          comment2: args.comment2 ? String(args.comment2) : undefined,
                          comment3: args.comment3 ? String(args.comment3) : undefined,
                          comment4: args.comment4 ? String(args.comment4) : undefined,
                        });

                        let openOk = true;
                        let openExecuted = false;
                        let openNote = `Created KiCad ${project.paper} project "${project.projectName}" in ${project.projectDir}.`;
                        if (isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadProject(
                            project.schPath,
                            project.proPath,
                            { forceReopen: false, openIfClosed: true }
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = launched.message;
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact,
                        });
                        emitAction(
                          "create_kicad_project",
                          `${project.slug}.kicad_sch`,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            projectName: project.projectName,
                            paper: project.paper,
                            titleBlock: project.titleBlock,
                            projectDir: project.projectDir,
                            proPath: project.proPath,
                            schPath: project.schPath,
                            pcbPath: project.pcbPath,
                            summary: artifact.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "update_kicad_project") {
                        const editComponents = Array.isArray(args.editComponents)
                          ? (args.editComponents as Array<{
                              ref: string;
                              value?: string;
                              footprint?: string;
                              notes?: string;
                              x?: number;
                              y?: number;
                              rotation?: number;
                            }>)
                          : undefined;
                        const renameNets = Array.isArray(args.renameNets)
                          ? (args.renameNets as Array<{ from: string; to: string }>)
                          : undefined;
                        const addComponents = Array.isArray(args.addComponents)
                          ? (args.addComponents as KicadComponentInput[])
                          : undefined;
                        const addNets = Array.isArray(args.addNets)
                          ? (args.addNets as KicadNetConnectionInput[])
                          : undefined;
                        const removeRefs = Array.isArray(args.removeRefs)
                          ? (args.removeRefs as unknown[]).map((r) => String(r))
                          : undefined;
                        const updated = updateKicadProject({
                          title: args.title ? String(args.title) : undefined,
                          paper: args.paper ? String(args.paper) : undefined,
                          rev: args.rev ? String(args.rev) : undefined,
                          company: args.company ? String(args.company) : undefined,
                          comment1:
                            typeof args.comment1 === "string" ? args.comment1 : undefined,
                          comment2:
                            typeof args.comment2 === "string" ? args.comment2 : undefined,
                          comment3:
                            typeof args.comment3 === "string" ? args.comment3 : undefined,
                          comment4:
                            typeof args.comment4 === "string" ? args.comment4 : undefined,
                          editComponents,
                          renameNets,
                          addComponents,
                          addNets,
                          removeRefs,
                          clearComponents: Boolean(args.clearComponents),
                        });

                        if (!updated.ok || !updated.project || !updated.artifact) {
                          emitAction(
                            "update_kicad_project",
                            updated.noChangeDetected ? "No change detected" : "KiCad",
                            false,
                            false,
                            updated.message
                          );
                          return {
                            id: call.id,
                            name: call.name,
                            response: {
                              ok: false,
                              noChangeDetected: Boolean(updated.noChangeDetected),
                              changesApplied: updated.changesApplied ?? [],
                              executed: false,
                              result: updated.message,
                            },
                          };
                        }

                        let openOk = true;
                        let openExecuted = false;
                        let openNote = updated.message;
                        const hasStructuralSchChange = Boolean(
                          (editComponents && editComponents.length > 0) ||
                            (renameNets && renameNets.length > 0) ||
                            (addComponents && addComponents.length > 0) ||
                            (removeRefs && removeRefs.length > 0) ||
                            (addNets && addNets.length > 0) ||
                            args.clearComponents
                        );
                        if (isDesktopModeEnabled()) {
                          const launched = await openOrReloadKicadProject(
                            updated.project.schPath,
                            updated.project.proPath,
                            {
                              forceReopen: Boolean(args.forceReopen) || hasStructuralSchChange,
                            }
                          );
                          openOk = launched.ok;
                          openExecuted = launched.executed;
                          openNote = `${updated.message} ${launched.message}`.trim();
                        }

                        // LIVE SCHEMATIC -> PCB SYNC: If a PCB already exists for this project, rebuild it immediately
                        // so deleted/replaced footprints (e.g. 5.08mm terminal block -> 2.54mm PinHeader) update on disk & in KiCad PCB Editor!
                        const activePcbForSync = getActivePcbBoard();
                        let syncedPcbNote = "";
                        if (
                          hasStructuralSchChange &&
                          activePcbForSync &&
                          activePcbForSync.slug === updated.project.slug
                        ) {
                          try {
                            const synced = modifyKicadPcb(
                              updated.project,
                              getActiveDesignPlan(),
                              {}
                            );
                            if (synced.board.stage === "polygons" || synced.board.stage === "routed") {
                              await fillKicadZonesNative(synced.board.pcbPath);
                            }
                            if (isDesktopModeEnabled()) {
                              await openOrReloadKicadPcb(synced.board.pcbPath, synced.board.proPath);
                            }
                            sendJson(clientWs, {
                              type: "engineeringArtifact",
                              kind: "kicad_pcb",
                              artifact: {
                                id: synced.board.id,
                                title: `${synced.board.title} — PCB`,
                                summary: synced.summary,
                                savedPath: synced.board.pcbPath,
                                svgPreview: synced.svgPreview,
                                stage: synced.board.stage,
                                widthMm: synced.board.widthMm,
                                heightMm: synced.board.heightMm,
                                drc: synced.board.drc,
                              },
                            });
                            syncedPcbNote = ` Also synced updated footprints to ${path.basename(synced.board.pcbPath)}.`;
                          } catch {
                            // Non-fatal; schematic still saved & reloaded.
                          }
                        }
                        if (syncedPcbNote) {
                          openNote = `${openNote}${syncedPcbNote}`.trim();
                        }

                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact: updated.artifact,
                        });
                        emitAction(
                          "update_kicad_project",
                          `${updated.project.slug}.kicad_sch`,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            projectName: updated.project.projectName,
                            paper: updated.project.paper,
                            titleBlock: updated.project.titleBlock,
                            schPath: updated.project.schPath,
                            componentCount: updated.project.parts.length,
                            wireCount: updated.project.wires.length,
                            netCount: updated.project.labels.length,
                            summary: updated.artifact.summary,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "create_kicad_schematic") {
                        const template = String(args.template ?? "led_indicator") as KicadTemplateId;
                        const name = args.name ? String(args.name) : undefined;
                        const description = args.description ? String(args.description) : undefined;
                        const openBomInExcel = Boolean(args.openBomInExcel);
                        const openDiagramInChrome = Boolean(args.openDiagramInChrome);
                        const artifact = await generateKicadSchematic(ai, {
                          template,
                          name,
                          description,
                        });
                        let openNote = "Ready in the Engineering Studio for preview and download.";
                        let openOk = true;
                        let openExecuted = false;
                        if (isDesktopModeEnabled()) {
                          const saved = await saveAndOpenEngineeringFile(
                            "kicad",
                            artifact.filename,
                            artifact.content,
                            true
                          );
                          artifact.savedPath = saved.savedPath;
                          const savedSvg = await saveAndOpenEngineeringFile(
                            "schematic_svg",
                            artifact.svgFilename,
                            artifact.svgPreview,
                            openDiagramInChrome || !saved.ok
                          );
                          artifact.svgPath = savedSvg.savedPath;
                          const savedBom = await saveAndOpenEngineeringFile(
                            "excel",
                            artifact.bomFilename,
                            artifact.bomCsv,
                            openBomInExcel
                          );
                          artifact.bomPath = savedBom.savedPath;
                          openOk = saved.ok || savedSvg.ok;
                          openExecuted = saved.executed || savedSvg.executed || savedBom.executed;
                          const extras = [
                            savedSvg.savedPath ? `diagram (${artifact.svgFilename})` : "",
                            savedBom.savedPath ? `BOM (${artifact.bomFilename})` : "",
                          ].filter(Boolean);
                          openNote = `${saved.message}${extras.length ? ` Also saved ${extras.join(" and ")}.` : ""}`;
                        }
                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "kicad",
                          artifact,
                        });
                        emitAction(
                          "create_kicad_schematic",
                          artifact.filename,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            filename: artifact.filename,
                            svgFilename: artifact.svgFilename,
                            bomFilename: artifact.bomFilename,
                            title: artifact.name,
                            summary: artifact.summary,
                            savedPath: artifact.savedPath,
                            svgPath: artifact.svgPath,
                            bomPath: artifact.bomPath,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "create_freecad_macro" || call.name === "modify_freecad_macro") {
                        const isModifyTool = call.name === "modify_freecad_macro";
                        const dimensions: Record<string, number> = {};
                        for (const k of ["length", "width", "height", "diameter", "thickness"] as const) {
                          const v = Number(args[k]);
                          if (Number.isFinite(v) && v > 0) dimensions[k] = v;
                        }
                        const hasDims = Object.keys(dimensions).length > 0;
                        const artifact = isModifyTool
                          ? await modifyFreecadMacro(ai, {
                              changeDescription: String(args.changeDescription ?? args.description ?? ""),
                              name: args.name ? String(args.name) : undefined,
                              dimensions: hasDims ? dimensions : undefined,
                            })
                          : await generateFreecadMacro(ai, {
                              template: String(args.template ?? "custom") as FreecadTemplateId,
                              name: args.name ? String(args.name) : undefined,
                              description: args.description ? String(args.description) : undefined,
                              dimensions: hasDims ? dimensions : undefined,
                              modifyExisting: Boolean(args.modifyExisting),
                            });
                        let openNote = "Ready in the Engineering Studio for preview and download.";
                        let openOk = true;
                        let openExecuted = false;
                        if (isDesktopModeEnabled()) {
                          const saved = await saveAndOpenEngineeringFile(
                            "freecad",
                            artifact.filename,
                            artifact.content,
                            true
                          );
                          artifact.savedPath = saved.savedPath;
                          openNote = saved.message;
                          openOk = saved.ok;
                          openExecuted = saved.executed;
                        }
                        sendJson(clientWs, {
                          type: "engineeringArtifact",
                          kind: "freecad",
                          artifact,
                        });
                        emitAction(
                          call.name,
                          artifact.filename,
                          openOk,
                          openExecuted,
                          openNote
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: openOk,
                            executed: openExecuted,
                            filename: artifact.filename,
                            title: artifact.name,
                            summary: artifact.summary,
                            savedPath: artifact.savedPath,
                            result: openNote,
                          },
                        };
                      }

                      if (call.name === "window_action") {
                        const action = String(args.action ?? "").trim();
                        const res = await runSystemWindowAction(action);
                        emitAction("window_action", res.target || action, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, result: res.message },
                        };
                      }

                      if (call.name === "clear_transcript") {
                        sendJson(clientWs, { type: "command", name: "clear_transcript", args: {} });
                        return { id: call.id, name: call.name, response: { ok: true, result: "Transcript cleared." } };
                      }

                      if (call.name === "set_transcript_panel") {
                        const open = Boolean(args.open);
                        sendJson(clientWs, { type: "command", name: "set_transcript_panel", args: { open } });
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, result: open ? "Transcript opened." : "Transcript hidden." },
                        };
                      }

                      if (call.name === "get_workspace_folder") {
                        const config = getWorkspaceConfig();
                        const listing = listWorkspaceContents("");
                        sendJson(clientWs, { type: "workspaceUpdate", workspace: config });
                        if (args.showPanel) {
                          sendJson(clientWs, { type: "command", name: "set_hud_mode", args: { mode: "files" } });
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            rootPath: config.rootPath,
                            source: config.source,
                            entries: listing.entries.slice(0, 15).map((e) => e.relativePath),
                            result: `Active Maverick workspace is ${config.rootPath} (${listing.entries.length} top-level items).`,
                          },
                        };
                      }

                      if (call.name === "set_workspace_folder") {
                        const folderPath = String(args.folderPath ?? "").trim();
                        const res = setWorkspaceFolder(folderPath);
                        if (res.ok && res.config) {
                          sendJson(clientWs, { type: "workspaceUpdate", workspace: res.config });
                        }
                        emitAction("set_workspace_folder", res.config?.rootPath || folderPath, res.ok, res.ok, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, rootPath: res.config?.rootPath, result: res.message },
                        };
                      }

                      if (call.name === "list_workspace_files") {
                        const sub = String(args.subfolder ?? "").trim();
                        const listing = listWorkspaceContents(sub);
                        sendJson(clientWs, { type: "workspaceUpdate", workspace: getWorkspaceConfig() });
                        sendJson(clientWs, { type: "command", name: "set_hud_mode", args: { mode: "files" } });
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: listing.ok,
                            root: listing.root,
                            relativePath: listing.relativePath,
                            entries: listing.entries.slice(0, 20).map((e) => ({
                              path: e.relativePath,
                              isDirectory: e.isDirectory,
                              sizeBytes: e.sizeBytes,
                            })),
                            result: listing.message,
                          },
                        };
                      }

                      if (call.name === "create_workspace_folder") {
                        const folderName = String(args.folderName ?? "").trim();
                        const res = createWorkspaceFolder(folderName);
                        emitAction("create_workspace_folder", folderName, res.ok, res.ok, res.message);
                        return { id: call.id, name: call.name, response: { ok: res.ok, result: res.message } };
                      }

                      if (call.name === "move_workspace_file") {
                        const fromPath = String(args.fromPath ?? "").trim();
                        const toPath = String(args.toPath ?? "").trim();
                        const res = moveWorkspaceItem(fromPath, toPath);
                        emitAction("move_workspace_file", `${fromPath} -> ${toPath}`, res.ok, res.ok, res.message);
                        return { id: call.id, name: call.name, response: { ok: res.ok, result: res.message } };
                      }

                      if (call.name === "open_workspace_folder") {
                        const cfg = getWorkspaceConfig();
                        const sub = String(args.subfolder ?? "").trim();
                        const target = sub ? path.resolve(cfg.rootPath, sub) : cfg.rootPath;
                        if (target !== cfg.rootPath && !target.startsWith(cfg.rootPath + path.sep)) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, result: "Access denied outside Maverick workspace." },
                          };
                        }
                        const opened = await openFolderInExplorer(target);
                        emitAction("open_workspace_folder", sub || cfg.rootPath, opened.ok, opened.executed, opened.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: opened.ok, executed: opened.executed, result: opened.message },
                        };
                      }

                      if (call.name === "request_delete_file") {
                        const rel = String(args.relativePath ?? "").trim();
                        const reqRes = requestWorkspaceDelete(rel);
                        if (reqRes.ok && reqRes.pending) {
                          sendJson(clientWs, {
                            type: "pendingDeleteUpdate",
                            pendingDelete: reqRes.pending,
                          });
                        }
                        emitAction("request_delete_file", rel, reqRes.ok, false, reqRes.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: reqRes.ok,
                            requiresConfirmation: true,
                            token: reqRes.pending?.token,
                            relativePath: reqRes.pending?.relativePath,
                            isDirectory: reqRes.pending?.isDirectory,
                            result: reqRes.message,
                          },
                        };
                      }

                      if (call.name === "confirm_delete_file") {
                        const token = String(args.token ?? "").trim();
                        const delRes = await confirmWorkspaceDelete(token);
                        sendJson(clientWs, { type: "pendingDeleteUpdate", pendingDelete: null });
                        emitAction(
                          "confirm_delete_file",
                          delRes.deletedPath || token,
                          delRes.ok,
                          delRes.ok,
                          delRes.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: delRes.ok, result: delRes.message },
                        };
                      }

                      if (call.name === "cancel_delete_file") {
                        const token = args.token ? String(args.token).trim() : undefined;
                        const cancelled = cancelWorkspaceDelete(token);
                        sendJson(clientWs, { type: "pendingDeleteUpdate", pendingDelete: null });
                        return { id: call.id, name: call.name, response: cancelled };
                      }

                      if (call.name === "set_hud_mode") {
                        const rawMode = String(args.mode ?? "standby").trim().toLowerCase();
                        const allowed = new Set([
                          "standby",
                          "files",
                          "tasks",
                          "kicad",
                          "freecad",
                          "weather",
                          "intel",
                          "system",
                          "tokens",
                        ]);
                        const mode = allowed.has(rawMode) ? rawMode : "standby";
                        sendJson(clientWs, {
                          type: "command",
                          name: "set_hud_mode",
                          args: { mode },
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, mode, result: `HUD switched to ${mode}.` },
                        };
                      }

                      if (call.name === "preview_globe_state") {
                        const rawState = String(args.state ?? "live").trim().toLowerCase();
                        const allowedStates = new Set([
                          "standby",
                          "listening",
                          "speaking",
                          "thinking",
                          "live",
                          "clear",
                          "normal",
                        ]);
                        const normalized = allowedStates.has(rawState) ? rawState : "live";
                        const preview =
                          normalized === "clear" || normalized === "normal"
                            ? "live"
                            : normalized;
                        sendJson(clientWs, {
                          type: "command",
                          name: "preview_globe_state",
                          args: { state: preview },
                        });
                        const label =
                          preview === "thinking"
                            ? "emerald green thinking globe with radar scanner"
                            : preview === "speaking"
                            ? "vivid yellow speaking globe"
                            : preview === "listening"
                            ? "deep royal blue listening globe"
                            : preview === "standby"
                            ? "solid bright red still standby globe"
                            : "live real-time state";
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            previewState: preview,
                            result: `Globe preview set to ${label}. No background tasks or extra tokens were triggered.`,
                          },
                        };
                      }

                      if (call.name === "get_dashboard_state") {
                        const state = dashboardSnapshot
                          ? { ...dashboardSnapshot, appVersion: APP_VERSION }
                          : {
                              appVersion: APP_VERSION,
                              note: "No live dashboard snapshot received yet.",
                            };
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            dashboard: state,
                            colorLegend: {
                              standby: "solid bright red (still)",
                              listening: "deep royal blue (rotating)",
                              speaking: "vivid yellow",
                              thinking: "emerald green (radar sweep + orbital rings)",
                            },
                            result: dashboardSnapshot
                              ? `Dashboard is showing HUD mode '${String(dashboardSnapshot.hudMode ?? "standby")}', globe state '${String(dashboardSnapshot.globeVisualState ?? "standby")}'${dashboardSnapshot.globePreview ? ` (previewing ${String(dashboardSnapshot.globePreview)})` : ""}, globe on Screen ${String(dashboardSnapshot.globeScreen ?? 1)}, tasks on Screen ${String(dashboardSnapshot.tasksScreen ?? 2)}, voice ${String(dashboardSnapshot.voiceName ?? currentVoice)}, tokens ${String(dashboardSnapshot.sessionTokens ?? 0)}, CPU ${String(dashboardSnapshot.cpuPercent ?? 0)}%, RAM ${String(dashboardSnapshot.memoryPercent ?? 0)}%, location ${String(dashboardSnapshot.location ?? "Durban, South Africa")}.`
                              : `Running Maverick v${APP_VERSION}. Dashboard snapshot is not yet synced.`,
                          },
                        };
                      }

                      if (call.name === "check_updates") {
                        sendJson(clientWs, {
                          type: "command",
                          name: "check_updates",
                          args: {},
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            appVersion: APP_VERSION,
                            result: `Running Maverick v${APP_VERSION}. Checking GitHub Releases for a newer version now.`,
                          },
                        };
                      }

                      if (call.name === "move_to_screen") {
                        const raw = Number(args.screenNumber);
                        const screenNumber =
                          Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 1;
                        sendJson(clientWs, {
                          type: "command",
                          name: "move_to_screen",
                          args: { screenNumber },
                        });
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            screenNumber,
                            result: `Moving Maverick to screen ${screenNumber}. Apps will open on the other screen.`,
                          },
                        };
                      }

                      if (call.name === "change_voice") {
                        const nextRaw = String(args.voiceName ?? "").trim();
                        const matched = CURATED_VOICES.find(
                          (v) => v.id.toLowerCase() === nextRaw.toLowerCase()
                        );
                        if (matched) {
                          sendJson(clientWs, {
                            type: "command",
                            name: "change_voice",
                            args: { voiceName: matched.id },
                          });
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: true, result: `Switching voice to ${matched.name}.` },
                          };
                        }
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: false,
                            result: `Available voices are: ${CURATED_VOICES.map((v) => v.name).join(", ")}.`,
                          },
                        };
                      }

                      if (call.name === "open_desktop_app") {
                        const appName = String(args.appName ?? "").trim();
                        const res = await openDesktopApp(appName);
                        emitAction("open_desktop_app", res.target || appName, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: res.ok,
                            executed: res.executed,
                            verifiedRunning: res.verifiedRunning ?? false,
                            pid: res.pid ?? null,
                            result: res.message,
                          },
                        };
                      }

                      if (call.name === "close_desktop_app") {
                        const appName = String(args.appName ?? "").trim();
                        const res = await closeDesktopApp(appName);
                        emitAction("close_desktop_app", res.target || appName, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: res.ok,
                            executed: res.executed,
                            verifiedRunning: res.verifiedRunning ?? false,
                            result: res.message,
                          },
                        };
                      }

                      if (call.name === "check_running_apps") {
                        const running = await getRunningCoreApps();
                        const openList = Object.values(running)
                          .filter((r) => r.running)
                          .map((r) => `${r.name} (PID ${r.pids[0] ?? "active"})`);
                        const closedList = Object.values(running)
                          .filter((r) => !r.running)
                          .map((r) => r.name);
                        const summary = openList.length
                          ? `Currently OPEN: ${openList.join(", ")}. Not running: ${closedList.join(", ") || "none"}.`
                          : "None of the four apps (Chrome, KiCad, FreeCAD, Excel) are currently running.";
                        emitAction("check_running_apps", "Tasklist", true, true, summary);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, running, result: summary },
                        };
                      }

                      if (call.name === "create_bom_excel") {
                        const title = String(
                          args.title ?? "LM2596 DC-DC Buck Converter (12V to 5V 3A)"
                        ).trim();
                        const filename = String(
                          args.filename ?? "dc_converter_bom"
                        ).trim();
                        const boardQuantity =
                          args.boardQuantity !== undefined ? Number(args.boardQuantity) : 1;
                        const shippingUsd =
                          args.shippingUsd !== undefined ? Number(args.shippingUsd) : 12;
                        const exchangeRateZar =
                          args.exchangeRateZar !== undefined
                            ? Number(args.exchangeRateZar)
                            : undefined;
                        const useSample =
                          Boolean(args.useSampleDcConverter) || !Array.isArray(args.items) || args.items.length === 0;
                        const items: BomLineItem[] = useSample
                          ? SAMPLE_DC_CONVERTER_BOM
                          : (args.items as BomLineItem[])
                              .filter((it) => it && typeof it.description === "string")
                              .map((it, idx) => ({
                                ref: String(it.ref || `P${idx + 1}`),
                                description: String(it.description),
                                mpn: it.mpn ? String(it.mpn) : "",
                                footprint: it.footprint ? String(it.footprint) : "",
                                qtyPerBoard: Math.max(1, Math.round(Number(it.qtyPerBoard) || 1)),
                                unitPriceUsd: Math.max(0, Number(it.unitPriceUsd) || 0),
                              }));

                        const bom = await generateFormattedBomWorkbook({
                          title,
                          filename,
                          boardQuantity,
                          shippingUsd,
                          exchangeRateZar,
                          items,
                        });
                        const opened = await openLocalExcelFile(bom.savedPath);
                        emitAction(
                          "create_bom_excel",
                          bom.filename,
                          opened.ok || !isDesktopModeEnabled(),
                          opened.executed,
                          opened.executed
                            ? `Opened ${bom.filename} (${bom.itemCount} parts, R${bom.grandTotalZar.toFixed(2)} total) in Excel.`
                            : `Created ${bom.filename} (${bom.itemCount} parts, R${bom.grandTotalZar.toFixed(2)} total at R${bom.exchangeRateZar}/USD).`
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: opened.ok || !isDesktopModeEnabled(),
                            executed: opened.executed,
                            filename: bom.filename,
                            savedPath: bom.savedPath,
                            itemCount: bom.itemCount,
                            boardQuantity: bom.boardQuantity,
                            shippingUsd: bom.shippingUsd,
                            exchangeRateZar: bom.exchangeRateZar,
                            rateSource: bom.rateSource,
                            subtotalUsd: bom.subtotalUsd,
                            subtotalZar: bom.subtotalZar,
                            grandTotalUsd: bom.grandTotalUsd,
                            grandTotalZar: bom.grandTotalZar,
                            costPerBoardZar: bom.costPerBoardZar,
                            result: opened.executed
                              ? `Opened formatted Excel BOM "${bom.filename}" with ${bom.itemCount} components, USD to ZAR rate R${bom.exchangeRateZar.toFixed(2)}, and grand total R${bom.grandTotalZar.toFixed(2)} (R${bom.costPerBoardZar.toFixed(2)} per board).`
                              : `Generated formatted Excel BOM "${bom.filename}" (${bom.itemCount} components, grand total R${bom.grandTotalZar.toFixed(2)} at R${bom.exchangeRateZar.toFixed(2)}/USD). Open Maverick Desktop to launch it inside Excel.`,
                          },
                        };
                      }

                      if (call.name === "create_excel_spreadsheet") {
                        const filename = String(args.filename ?? "maverick_bom").trim();
                        const csvContent = String(args.csvContent ?? "").trim();
                        if (!csvContent) {
                          return {
                            id: call.id,
                            name: call.name,
                            response: { ok: false, error: "Spreadsheet content was empty." },
                          };
                        }
                        const parsedItems = parseCsvToBomItems(csvContent);
                        const bom = await generateFormattedBomWorkbook({
                          title: filename.replace(/[_-]+/g, " "),
                          filename,
                          items: parsedItems.length > 0 ? parsedItems : SAMPLE_DC_CONVERTER_BOM,
                        });
                        const opened = await openLocalExcelFile(bom.savedPath);
                        emitAction(
                          "create_excel_spreadsheet",
                          bom.filename,
                          opened.ok || !isDesktopModeEnabled(),
                          opened.executed,
                          opened.message
                        );
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: opened.ok || !isDesktopModeEnabled(),
                            executed: opened.executed,
                            filename: bom.filename,
                            savedPath: bom.savedPath,
                            grandTotalZar: bom.grandTotalZar,
                            result: opened.executed
                              ? `Opened formatted Excel workbook ${bom.filename} (${bom.itemCount} parts, R${bom.grandTotalZar.toFixed(2)} total).`
                              : opened.message,
                          },
                        };
                      }

                      if (call.name === "scan_apps") {
                        const scanned = await scanCoreApps(true);
                        const summary = Object.values(scanned)
                          .map((a) =>
                            a.installed
                              ? `${a.name}: found${a.version ? ` v${a.version}` : ""} (${a.exePath || a.shortcutPath || "detected"})`
                              : `${a.name}: not found`
                          )
                          .join("; ");
                        emitAction("scan_apps", "4 apps", true, true, "Scanned installed core apps.");
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: true, apps: scanned, result: summary },
                        };
                      }

                      if (call.name === "open_website") {
                        const url = String(args.url ?? "").trim();
                        const res = await openSafeUrl(url);
                        if (url) {
                          const tasks = recordGoogleTask({
                            kind: isPdfUrl(url) ? "pdf" : "open",
                            query: url,
                            url,
                            ok: res.ok,
                          });
                          sendJson(clientWs, { type: "googleTasksUpdate", tasks });
                        }
                        emitAction("open_website", res.target || url, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, result: res.message },
                        };
                      }

                      if (call.name === "media_control") {
                        const action = String(args.action ?? "").trim();
                        const res = await runMediaControl(action);
                        emitAction("media_control", res.target || action, res.ok, res.executed, res.message);
                        return {
                          id: call.id,
                          name: call.name,
                          response: { ok: res.ok, executed: res.executed, result: res.message },
                        };
                      }

                      if (call.name === "list_desktop_apps") {
                        const apps = getDesktopApps();
                        const names = apps.slice(0, 20).map((a) => a.name).join(", ");
                        return {
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: true,
                            desktopMode: isDesktopModeEnabled(),
                            count: apps.length,
                            result: `Available apps include: ${names}.`,
                          },
                        };
                      }

                      return { id: call.id, name: call.name, response: { ok: false, result: "Unknown command." } };
                    };

                    const functionResponses: Array<{
                      id?: string;
                      name?: string;
                      response: Record<string, unknown>;
                    }> = [];
                    for (const call of calls) {
                      const AI_ENGINEERING_TOOLS = new Set([
                        "hac_start_project",
                        "hac_update_phase1",
                        "hac_generate_review_pdf",
                        "hac_compile_atopile",
                        "hac_run_layout_outline",
                        "hac_route_and_pour",
                        "hac_audit_and_export_3d",
                        "hac_export_pcbway_package",
                        "create_design_plan",
                        "update_design_plan",
                        "review_kicad_schematic",
                      ]);
                      const TOOL_TIMEOUT_MS = AI_ENGINEERING_TOOLS.has(call.name || "")
                        ? 90_000
                        : 25_000;
                      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
                      const res: {
                        id?: string;
                        name?: string;
                        response: Record<string, unknown>;
                      } = await Promise.race([
                        executeSingleCall(call).catch((err: unknown) => ({
                          id: call.id,
                          name: call.name,
                          response: {
                            ok: false,
                            result: `Tool error: ${formatErrorMessage(err)}`,
                          } as Record<string, unknown>,
                        })),
                        new Promise<{
                          id?: string;
                          name?: string;
                          response: Record<string, unknown>;
                        }>((resolve) => {
                          timeoutHandle = setTimeout(() => {
                            resolve({
                              id: call.id,
                              name: call.name,
                              response: {
                                ok: false,
                                timedOut: true,
                                result:
                                  "That step took longer than expected, so I returned control to keep our voice session live. Please ask me to retry or continue.",
                              },
                            });
                          }, TOOL_TIMEOUT_MS);
                        }),
                      ]).finally(() => {
                        if (timeoutHandle) clearTimeout(timeoutHandle);
                      });
                      if (res.response?.blocked !== true) {
                        stageBarrier.markStageToolFinished(call.name || "");
                      }
                      functionResponses.push(res);
                    }

                    if (!isClosing && myGen === sessionGeneration) {
                      sendJson(clientWs, {
                        type: "engineeringState",
                        engineeringState: buildEngineeringWorkspaceSnapshot(),
                      });
                      try {
                        activeSession.sendToolResponse({ functionResponses });
                      } catch {
                        // Ignore if session closed concurrently.
                      }
                    }
                  } finally {
                    isExecutingTools = false;
                    if (!isClosing && myGen === sessionGeneration) {
                      sendJson(clientWs, {
                        type: "thinking",
                        active: false,
                      });
                    }
                  }
                };
                void handleCalls();
              }
            },
            onerror: (err: unknown) => {
              if (isClosing || myGen !== sessionGeneration) return;
              isExecutingTools = false;
              sendJson(clientWs, { type: "thinking", active: false });
              sendJson(clientWs, { type: "error", message: formatErrorMessage(err) });
            },
            onclose: (event: { code?: number; reason?: string }) => {
              if (isClosing || myGen !== sessionGeneration) return;
              session = null;
              isReady = false;
              isConnecting = false;
              isExecutingTools = false;
              sendJson(clientWs, { type: "thinking", active: false });
              const code = event?.code;
              if (code && code !== 1000 && code !== 1001) {
                sendJson(clientWs, {
                  type: "error",
                  message: event?.reason || `Voice session closed unexpectedly (code ${code}).`,
                });
              } else {
                sendJson(clientWs, { type: "closed" });
              }
            },
          },
        })) as unknown as LiveSession;

        if (isClosing || myGen !== sessionGeneration) {
          try {
            connected.close();
          } catch {
            // Ignore close errors.
          }
          return;
        }
        session = connected;
        emitReady();
      } catch (err) {
        if (myGen === sessionGeneration) {
          sendJson(clientWs, { type: "error", message: formatErrorMessage(err) });
        }
      } finally {
        if (myGen === sessionGeneration) {
          isConnecting = false;
        }
      }
    };

    clientWs.on("message", (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        return;
      }

      if (msg.type === "auth") {
        if (verifySessionToken(msg.token)) {
          isWsAuthenticated = true;
          sendJson(clientWs, { type: "authenticated" });
        } else {
          sendJson(clientWs, {
            type: "authRequired",
            message: "Unlock Maverick with your access code first.",
          });
          clientWs.close(4401, "Unauthorized");
        }
        return;
      }

      if (msg.type === "init") {
        if (!isWsAuthenticated) {
          if (verifySessionToken(msg.token)) {
            isWsAuthenticated = true;
          } else {
            sendJson(clientWs, {
              type: "authRequired",
              message: "Unlock Maverick with your access code first.",
            });
            clientWs.close(4401, "Unauthorized");
            return;
          }
        }
        void startLiveSession(msg.voiceName || currentVoice);
        return;
      }

      if (!isWsAuthenticated) {
        sendJson(clientWs, {
          type: "authRequired",
          message: "Access code required.",
        });
        return;
      }

      if (msg.type === "dashboardState") {
        if (msg.state && typeof msg.state === "object" && !Array.isArray(msg.state)) {
          dashboardSnapshot = msg.state;
        }
        return;
      }

      if (msg.type === "end") {
        cleanupSession();
        sendJson(clientWs, { type: "closed" });
        return;
      }

      if (!session || !isReady) {
        if (isConnecting && (msg.type === "text" || (msg.type === "audio" && pendingMessages.length < 25))) {
          pendingMessages.push(msg);
        }
        return;
      }

      forwardMessageToSession(session, msg);
    });

    clientWs.on("close", () => {
      isClosing = true;
      cleanupSession();
    });

    clientWs.on("error", () => {
      isClosing = true;
      cleanupSession();
    });
  });

  const host = isDesktopModeEnabled() ? "127.0.0.1" : "0.0.0.0";
  server.listen(PORT, host, () => {
    console.log(
      `Maverick live server listening on http://${host}:${PORT} (desktopMode=${isDesktopModeEnabled()})`
    );
    if (isDesktopModeEnabled()) {
      void scanCoreApps(true).catch(() => {});
    }
  });
}

createApp().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
