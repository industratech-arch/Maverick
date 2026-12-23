/**
 * Server-side Turn & Speech Barrier for Maverick's multi-phase electronics workflow.
 *
 * Prevents Gemini Live from chaining multiple engineering phases/stages in one turn
 * or self-advancing on background noise, silence, or speaker echo without real user speech.
 */

export const STAGE_ADVANCING_TOOLS = new Set<string>([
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
  "update_design_plan",
  "update_kicad_project",
  "review_kicad_schematic",
  "modify_pcb_board",
  "run_pcb_drc",
]);

export const STAGE_REVERTING_TOOLS = new Set<string>([
  "revert_workflow_stage",
]);

const STAGE_LABELS: Record<string, string> = {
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

export interface StageBarrierDecision {
  allowed: boolean;
  reason?: string;
}

export class StageTurnBarrier {
  private stageLockActive = false;
  private lastStageTool: string | null = null;
  private lastStageCompletedAt = 0;
  private turnCompletedSinceLock = false;
  private userSpeechSinceLock = "";
  private userTypedSinceLock = false;
  private readonly postToolCooldownMs: number;

  constructor(options?: { postToolCooldownMs?: number }) {
    this.postToolCooldownMs = options?.postToolCooldownMs ?? 1200;
  }

  /** Called when Gemini Live emits `serverContent.inputTranscription.text`. */
  recordUserAudioTranscript(delta: string, now = Date.now()): void {
    if (!delta) return;
    if (this.stageLockActive && now - this.lastStageCompletedAt < this.postToolCooldownMs) {
      // Ignore trailing mic buffer / speaker tail right after a stage tool finishes.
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
  }

  /** Called when Gemini Live emits `serverContent.turnComplete`. */
  recordAssistantTurnComplete(): void {
    if (this.stageLockActive) {
      this.turnCompletedSinceLock = true;
    }
  }

  /**
   * Checks whether a tool call is allowed right now.
   * For any stage-advancing tool, strictly allows at most ONE execution per real spoken user turn.
   * Reverse navigation (`revert_workflow_stage`) is ALWAYS allowed on user request and resets the lock to the target stage.
   */
  checkAndConsume(toolName: string, now = Date.now()): StageBarrierDecision {
    if (STAGE_REVERTING_TOOLS.has(toolName)) {
      // Reverting backward is always permitted so the user can move in reverse and modify any earlier phase,
      // then locks until the user speaks again so Maverick doesn't immediately jump forward again!
      this.stageLockActive = true;
      this.lastStageTool = toolName;
      this.lastStageCompletedAt = now;
      this.turnCompletedSinceLock = false;
      this.userSpeechSinceLock = "";
      this.userTypedSinceLock = false;
      return { allowed: true };
    }

    if (SAME_STAGE_ENGINEERING_TOOLS.has(toolName)) {
      // Same-stage edits/reviews consume the user's speech so Maverick cannot edit AND auto-advance in the same turn.
      if (this.stageLockActive) {
        this.userSpeechSinceLock = "";
        this.userTypedSinceLock = false;
        this.lastStageCompletedAt = now;
        this.turnCompletedSinceLock = false;
      }
      return { allowed: true };
    }

    if (!STAGE_ADVANCING_TOOLS.has(toolName)) {
      return { allowed: true };
    }

    if (this.stageLockActive) {
      const meaningful = extractMeaningfulSpeech(this.userSpeechSinceLock);
      const hasRealSpeech = meaningful.length >= 2;
      const hasClearBargeIn = meaningful.length >= 6;
      const userActuallyReplied =
        this.userTypedSinceLock ||
        (hasRealSpeech && (this.turnCompletedSinceLock || hasClearBargeIn));

      if (!userActuallyReplied) {
        const prevLabel =
          (this.lastStageTool && STAGE_LABELS[this.lastStageTool]) ||
          this.lastStageTool ||
          "the previous step";
        const nextLabel = STAGE_LABELS[toolName] || toolName;
        return {
          allowed: false,
          reason:
            `STOP — DO NOT CALL ${toolName} YET! You already finished ${prevLabel} and the user has NOT spoken a reply yet. ` +
            `Do NOT advance to ${nextLabel} on your own. Briefly summarize ${prevLabel} in 1-2 calm sentences, ask the user to review it or answer your question, and WAIT silently for them to speak.`,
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
    return { allowed: true };
  }

  /** Refreshes the cooldown timestamp right when a stage tool finishes executing (e.g. after KiCad reloads). */
  markStageToolFinished(toolName: string, now = Date.now()): void {
    if (
      STAGE_ADVANCING_TOOLS.has(toolName) ||
      SAME_STAGE_ENGINEERING_TOOLS.has(toolName) ||
      STAGE_REVERTING_TOOLS.has(toolName)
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
    this.userSpeechSinceLock = "";
    this.userTypedSinceLock = false;
  }

  getDebugState() {
    return {
      stageLockActive: this.stageLockActive,
      lastStageTool: this.lastStageTool,
      turnCompletedSinceLock: this.turnCompletedSinceLock,
      meaningfulSpeech: extractMeaningfulSpeech(this.userSpeechSinceLock),
    };
  }
}
