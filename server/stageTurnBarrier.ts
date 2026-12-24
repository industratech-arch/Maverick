/**
 * Server-side Turn & Speech Barrier for Maverick's multi-phase electronics workflow.
 *
 * Prevents Gemini Live from chaining multiple engineering phases/stages in one turn
 * or self-advancing on background noise, silence, or speaker echo without real user speech.
 */

export const STAGE_ADVANCING_TOOLS = new Set<string>([
  // Maverick v3.0.0 Hardware-as-Code 7-Phase Pipeline
  "hac_start_project",
  "hac_generate_review_pdf",
  "hac_compile_atopile",
  "hac_run_layout_outline",
  "hac_route_and_pour",
  "hac_audit_and_export_3d",
  "hac_export_pcbway_package",
  // Legacy stage tools (kept for backward compatibility)
  "create_design_plan",
  "build_kicad_from_plan",
  "plan_pcb_from_schematic",
  "create_pcb_from_schematic",
  "draw_pcb_outline",
  "analyze_pcb_planes",
  "add_pcb_polygons",
  "route_pcb_tracks",
  "update_pcb_silkscreen",
  "export_pcb_3d_model",
  "export_pcb_manufacturing_package",
]);

export const SAME_STAGE_ENGINEERING_TOOLS = new Set<string>([
  "hac_update_phase1",
  "hac_lock_phase",
  "update_design_plan",
  "update_kicad_project",
  "review_kicad_schematic",
  "modify_pcb_board",
  "run_pcb_drc",
]);

export const STAGE_REVERTING_TOOLS = new Set<string>([
  "hac_unlock_phase",
  "hac_rollback_board",
  "revert_workflow_stage",
]);

export const ARTIFACT_OPEN_TOOLS = new Set<string>([
  "hac_open_artifact",
  "open_design_plan_pdf",
]);

const STAGE_LABELS: Record<string, string> = {
  hac_start_project: "Phase 1 (Hardware-as-Code Requirements)",
  hac_update_phase1: "Phase 1 (Python Math & Verified BOM)",
  hac_generate_review_pdf: "Phase 2 (3-Page Design_Plan PDF)",
  hac_open_artifact: "Open Review Artifact",
  hac_compile_atopile: "Phase 3 (atopile Compilation)",
  hac_run_layout_outline: "Phase 4 (Placement & Board Outline)",
  hac_route_and_pour: "Phase 5 (Copper Pours, Routing & DRC)",
  hac_audit_and_export_3d: "Phase 6 (3D STEP Audit & Export)",
  hac_export_pcbway_package: "Phase 7 (PCBWay Manufacturing ZIP)",
  hac_lock_phase: "Phase Lock Gate",
  hac_unlock_phase: "Phase Unlock / Iterate",
  hac_rollback_board: "Board Version Rollback",
  create_design_plan: "Phase 1 (Design Plan PDF)",
  build_kicad_from_plan: "Phase 2 (KiCad Schematic)",
  review_kicad_schematic: "Phase 2B (Independent Schematic Review)",
  revert_workflow_stage: "Reverse Phase/Stage Navigation",
  plan_pcb_from_schematic: "Phase 3 Planning Questions",
  create_pcb_from_schematic: "Stage 1 (Component Placement)",
  draw_pcb_outline: "Stage 2 (Board Outline)",
  analyze_pcb_planes: "Stage 3A (Polygon Analysis)",
  add_pcb_polygons: "Stage 3B (Copper Polygons)",
  route_pcb_tracks: "Stage 4 (Track Routing)",
  update_pcb_silkscreen: "Stage 5 (Silkscreen & Values)",
  export_pcb_3d_model: "Stage 6 (3D Model)",
  export_pcb_manufacturing_package: "Stage 7 (PCBWay Gerbers & BOM)",
};

/** Strips noise tags, punctuation, and single-syllable filler grunts. */
export function extractMeaningfulSpeech(raw: string): string {
  const withoutTags = String(raw || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\([^)]*\)/g, " ");
  const words = withoutTags
    .toLowerCase()
    .replace(/[^a-z0-9'\s]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .filter(
      (w) =>
        !/^(uh+|um+|hm+|mm+|mhm+|ah+|eh+|oh+|er+|erm+|huh|ha+|cough|sigh|noise|inaudible)$/.test(
          w
        )
    );
  return words.join(" ").trim();
}

/** Detects when a mic transcript is actually Maverick's own speaker output echoing back. */
function isLikelyAssistantEcho(userText: string, assistantText: string): boolean {
  const uWords = extractMeaningfulSpeech(userText)
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  if (uWords.length < 2) return false;
  const aSet = new Set(
    extractMeaningfulSpeech(assistantText)
      .split(/\s+/)
      .filter((w) => w.length >= 3)
  );
  if (aSet.size === 0) return false;
  const matched = uWords.filter((w) => aSet.has(w)).length;
  return matched / uWords.length >= 0.6;
}

export interface StageBarrierDecision {
  allowed: boolean;
  reason?: string;
}

export class StageTurnBarrier {
  private stageLockActive = false;
  private lastStageTool: string | null = null;
  private lastStageCompletedAt = 0;
  private turnCompletedSinceLock = false;
  private isAssistantSpeaking = false;
  private assistantEndedAt = 0;
  private lastAssistantOutput = "";
  private userSpeechSinceLock = "";
  private userTypedSinceLock = false;
  private readonly postToolCooldownMs: number;
  private readonly postSpeechEchoCooldownMs: number;

  constructor(options?: { postToolCooldownMs?: number; postSpeechEchoCooldownMs?: number }) {
    this.postToolCooldownMs = options?.postToolCooldownMs ?? 2500;
    this.postSpeechEchoCooldownMs = options?.postSpeechEchoCooldownMs ?? 1800;
  }

  /** Called whenever Maverick emits audio or outputTranscription chunks. */
  recordAssistantSpeaking(outputTextDelta?: string): void {
    this.isAssistantSpeaking = true;
    if (outputTextDelta) {
      this.lastAssistantOutput = `${this.lastAssistantOutput} ${outputTextDelta}`.slice(-500);
    }
  }

  /** Called when Gemini Live emits `serverContent.inputTranscription.text`. */
  recordUserAudioTranscript(delta: string, now = Date.now()): void {
    if (!delta) return;
    // Ignore speaker feedback while Maverick is actively speaking or immediately after finishing!
    if (this.isAssistantSpeaking) {
      return;
    }
    if (this.assistantEndedAt > 0 && now - this.assistantEndedAt < this.postSpeechEchoCooldownMs) {
      return;
    }
    if (this.stageLockActive && now - this.lastStageCompletedAt < this.postToolCooldownMs) {
      return;
    }
    if (this.lastAssistantOutput && isLikelyAssistantEcho(delta, this.lastAssistantOutput)) {
      return;
    }
    this.userSpeechSinceLock = `${this.userSpeechSinceLock} ${delta}`.slice(-400);
  }

  /** Called when the user explicitly sends a typed chat command. */
  recordUserTextInput(text: string): void {
    if (!text || !text.trim()) return;
    this.userSpeechSinceLock = `${this.userSpeechSinceLock} ${text.trim()}`.slice(-400);
    this.userTypedSinceLock = true;
    this.turnCompletedSinceLock = true;
    this.isAssistantSpeaking = false;
  }

  /** Called when Gemini Live emits `serverContent.turnComplete`. */
  recordAssistantTurnComplete(now = Date.now()): void {
    this.isAssistantSpeaking = false;
    this.assistantEndedAt = now;
    if (this.stageLockActive) {
      this.turnCompletedSinceLock = true;
    }
  }

  /**
   * Checks whether a tool call is allowed right now.
   * For any stage-advancing tool (and duplicate artifact-open calls right after a stage tool),
   * strictly allows at most ONE execution per real non-echo spoken/typed user turn.
   */
  checkAndConsume(toolName: string, now = Date.now()): StageBarrierDecision {
    if (STAGE_REVERTING_TOOLS.has(toolName)) {
      this.stageLockActive = true;
      this.lastStageTool = toolName;
      this.lastStageCompletedAt = now;
      this.turnCompletedSinceLock = false;
      this.userSpeechSinceLock = "";
      this.userTypedSinceLock = false;
      this.lastAssistantOutput = "";
      return { allowed: true };
    }

    if (SAME_STAGE_ENGINEERING_TOOLS.has(toolName)) {
      if (this.stageLockActive) {
        this.userSpeechSinceLock = "";
        this.userTypedSinceLock = false;
        this.lastStageCompletedAt = now;
        this.turnCompletedSinceLock = false;
      }
      return { allowed: true };
    }

    // Prevent Maverick from auto-calling hac_open_artifact / open_design_plan_pdf right after
    // hac_generate_review_pdf / hac_run_layout_outline / hac_route_and_pour already opened Chrome!
    if (ARTIFACT_OPEN_TOOLS.has(toolName)) {
      if (this.stageLockActive) {
        const meaningful = extractMeaningfulSpeech(this.userSpeechSinceLock);
        const userAsked = this.userTypedSinceLock || (this.turnCompletedSinceLock && meaningful.length >= 2);
        if (!userAsked) {
          return {
            allowed: false,
            reason:
              `STOP — the file is ALREADY open in Chrome! Do NOT call ${toolName} again. ` +
              `Stay silent and wait for the engineer to review and respond.`,
          };
        }
      }
      return { allowed: true };
    }

    if (!STAGE_ADVANCING_TOOLS.has(toolName)) {
      return { allowed: true };
    }

    if (this.stageLockActive) {
      const meaningful = extractMeaningfulSpeech(this.userSpeechSinceLock);
      const hasRealSpeech = meaningful.length >= 2;
      const userActuallyReplied =
        this.userTypedSinceLock || (hasRealSpeech && this.turnCompletedSinceLock);

      if (!userActuallyReplied) {
        const prevLabel =
          (this.lastStageTool && STAGE_LABELS[this.lastStageTool]) ||
          this.lastStageTool ||
          "the previous step";
        const nextLabel = STAGE_LABELS[toolName] || toolName;
        return {
          allowed: false,
          reason:
            `STOP — DO NOT CALL ${toolName} YET! You already finished ${prevLabel} and the engineer has NOT spoken a reply yet. ` +
            `Do NOT repeat ${nextLabel} or re-open files, and DO NOT repeat what you already spoke. Stay silent and wait for the engineer.`,
        };
      }
    }

    // Acquire lock for this stage tool and reset user-speech tracker so NO second stage can chain!
    this.stageLockActive = true;
    this.lastStageTool = toolName;
    this.lastStageCompletedAt = now;
    this.turnCompletedSinceLock = false;
    this.userSpeechSinceLock = "";
    this.userTypedSinceLock = false;
    this.lastAssistantOutput = "";
    return { allowed: true };
  }

  /** Refreshes the cooldown timestamp right when a stage tool finishes executing. */
  markStageToolFinished(toolName: string, now = Date.now()): void {
    if (
      STAGE_ADVANCING_TOOLS.has(toolName) ||
      SAME_STAGE_ENGINEERING_TOOLS.has(toolName) ||
      STAGE_REVERTING_TOOLS.has(toolName) ||
      ARTIFACT_OPEN_TOOLS.has(toolName)
    ) {
      this.lastStageCompletedAt = now;
      this.userSpeechSinceLock = "";
      this.userTypedSinceLock = false;
    }
  }

  /** Resets barrier state on Live session reconnect. */
  reset(): void {
    this.stageLockActive = false;
    this.lastStageTool = null;
    this.lastStageCompletedAt = 0;
    this.turnCompletedSinceLock = false;
    this.isAssistantSpeaking = false;
    this.assistantEndedAt = 0;
    this.lastAssistantOutput = "";
    this.userSpeechSinceLock = "";
    this.userTypedSinceLock = false;
  }

  getDebugState() {
    return {
      stageLockActive: this.stageLockActive,
      lastStageTool: this.lastStageTool,
      isAssistantSpeaking: this.isAssistantSpeaking,
      turnCompletedSinceLock: this.turnCompletedSinceLock,
      meaningfulSpeech: extractMeaningfulSpeech(this.userSpeechSinceLock),
    };
  }
}
