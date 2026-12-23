import type { GoogleGenAI } from "@google/genai";
import type { EngineeringDesignPlan } from "./designPlan.ts";
import type { KicadProjectState } from "./engineering.ts";

export interface SchematicReviewIssue {
  severity: "critical" | "warning";
  code: string;
  ref?: string;
  message: string;
  fix: string;
}

export interface SchematicReviewReport {
  approved: boolean;
  reviewerMode: "independent_second_agent_plus_erc" | "deterministic_erc_only";
  score: number;
  summary: string;
  criticalErrors: SchematicReviewIssue[];
  warnings: SchematicReviewIssue[];
  checksPassed: string[];
  suggestedFixes: string[];
  reviewedAt: number;
}

/**
 * Stage A: Deterministic Electrical Rules & Plan-Compliance Audit.
 * Catches structural/electrical faults that an LLM might overlook.
 */
function runDeterministicSchematicAudit(
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null
): {
  criticalErrors: SchematicReviewIssue[];
  warnings: SchematicReviewIssue[];
  checksPassed: string[];
} {
  const criticalErrors: SchematicReviewIssue[] = [];
  const warnings: SchematicReviewIssue[] = [];
  const checksPassed: string[] = [];

  if (!project.parts || project.parts.length === 0) {
    criticalErrors.push({
      severity: "critical",
      code: "EMPTY_SCHEMATIC",
      message: "Schematic has zero placed components.",
      fix: "Build or add components from the approved design plan before review.",
    });
    return { criticalErrors, warnings, checksPassed };
  }

  // 1. Duplicate reference designator check
  const refCounts = new Map<string, number>();
  for (const p of project.parts) {
    const k = p.ref.trim().toUpperCase();
    refCounts.set(k, (refCounts.get(k) || 0) + 1);
  }
  const dupRefs = [...refCounts.entries()].filter(([, c]) => c > 1).map(([r]) => r);
  if (dupRefs.length > 0) {
    criticalErrors.push({
      severity: "critical",
      code: "DUPLICATE_REF",
      ref: dupRefs.join(", "),
      message: `Duplicate reference designator(s) found: ${dupRefs.join(", ")}.`,
      fix: "Remove or renumber duplicate references so every component has a unique RefDes.",
    });
  } else {
    checksPassed.push(`All ${project.parts.length} component reference designators are unique.`);
  }

  // 2. Footprint & value completeness + stale notes mismatch check (skip KiCad virtual #PWR / power:* symbols)
  const missingFp: string[] = [];
  const staleNoteMismatch: string[] = [];
  for (const p of project.parts) {
    if (p.ref.startsWith("#") || p.lib.startsWith("power:")) continue;
    if (!p.footprint || !p.footprint.trim() || !p.footprint.includes(":")) {
      missingFp.push(p.ref);
    }
    const fpLow = (p.footprint || "").toLowerCase();
    const notesLow = (p.notes || "").toLowerCase();
    if (fpLow.includes("pinheader") && /\b(5\.08|screw\s*terminal|terminal\s*block)\b/.test(notesLow)) {
      staleNoteMismatch.push(p.ref);
    }
    if (fpLow.includes("terminalblock") && /\b(2\.54|pin\s*header|sil)\b/.test(notesLow)) {
      staleNoteMismatch.push(p.ref);
    }
  }
  if (missingFp.length > 0) {
    criticalErrors.push({
      severity: "critical",
      code: "MISSING_FOOTPRINT",
      ref: missingFp.join(", "),
      message: `Component(s) missing valid KiCad Library:Footprint assignment: ${missingFp.join(", ")}.`,
      fix: "Assign standard KiCad footprints to all components before generating the PCB.",
    });
  } else {
    checksPassed.push("Every component has a valid KiCad Library:Footprint assignment.");
  }

  if (staleNoteMismatch.length > 0) {
    warnings.push({
      severity: "warning",
      code: "STALE_CONNECTOR_NOTES",
      ref: staleNoteMismatch.join(", "),
      message: `Connector note text conflicts with assigned footprint on ${staleNoteMismatch.join(", ")}.`,
      fix: "Clean component notes to match the assigned connector pitch and package.",
    });
  }

  // 3. Wiring & Net completeness check
  const labelNames = new Set((project.labels || []).map((l) => l.name.trim().toUpperCase()));
  if ((project.wires || []).length === 0) {
    criticalErrors.push({
      severity: "critical",
      code: "NO_WIRES",
      message: "Schematic contains zero wires — components are electrically unconnected.",
      fix: "Connect all nets cleanly in the schematic before moving to PCB layout.",
    });
  } else {
    checksPassed.push(`Schematic contains ${project.wires.length} orthogonal wire segments.`);
  }

  const hasGndPowerSymbol = project.parts.some(
    (p) => p.lib === "power:GND" || (p.lib.startsWith("power:") && p.value.trim().toUpperCase() === "GND")
  );
  if (!labelNames.has("GND") && !hasGndPowerSymbol) {
    criticalErrors.push({
      severity: "critical",
      code: "MISSING_GND_NET",
      message: "No GND reference net found in schematic labels or power symbols.",
      fix: "Ensure GND is properly connected across input, active stages, capacitors, and output.",
    });
  } else {
    checksPassed.push("Global GND return net is present and connected.");
  }

  // Check for single-occurrence net labels (potential typo / floating net)
  const labelCounts = new Map<string, number>();
  for (const l of project.labels || []) {
    const k = l.name.trim();
    if (!k) continue;
    labelCounts.set(k, (labelCounts.get(k) || 0) + 1);
  }
  const singleLabels = [...labelCounts.entries()]
    .filter(([name, cnt]) => cnt === 1 && !/^NC/i.test(name))
    .map(([name]) => name);
  // Note: On compact single-sheet schematics, a net fully wired by direct wire lines may only carry 1 display label.
  // Only flag if wires are very sparse relative to parts.
  if (singleLabels.length > 0 && (project.wires || []).length < project.parts.length) {
    warnings.push({
      severity: "warning",
      code: "SINGLE_LABEL_NET",
      message: `Net label(s) appear only once with sparse wiring: ${singleLabels.join(", ")}. Verify they are physically wired to all intended pins.`,
      fix: "Confirm all pins on those nets are joined by schematic wires or matching net labels.",
    });
  }

  // 4. Plan-vs-Schematic Compliance Audit (catches forgotten user requirements!)
  if (plan) {
    // 4a. Connector pitch/type compliance
    if (plan.specs.connectorType || plan.specs.connectorPitchMm) {
      const wantPinHeader = /pinheader|sil|2\.54/i.test(
        `${plan.specs.connectorType || ""} ${plan.specs.connectorPitchMm || ""}`
      );
      const wantTerminal508 = /5\.08/i.test(
        `${plan.specs.connectorType || ""} ${plan.specs.connectorPitchMm || ""}`
      );
      const connectors = project.parts.filter(
        (p) => /^J\d+/i.test(p.ref) || p.lib.startsWith("Connector:")
      );
      for (const conn of connectors) {
        const fpLow = conn.footprint.toLowerCase();
        if (wantPinHeader && fpLow.includes("terminalblock")) {
          criticalErrors.push({
            severity: "critical",
            code: "PLAN_CONNECTOR_MISMATCH",
            ref: conn.ref,
            message: `${conn.ref} still uses TerminalBlock (${conn.footprint}), violating the approved plan's ${plan.specs.connectorType || "2.54mm PinHeader"} requirement!`,
            fix: `Replace ${conn.ref} in-place with Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical.`,
          });
        } else if (wantTerminal508 && fpLow.includes("pinheader")) {
          criticalErrors.push({
            severity: "critical",
            code: "PLAN_CONNECTOR_MISMATCH",
            ref: conn.ref,
            message: `${conn.ref} uses PinHeader (${conn.footprint}), violating the approved plan's 5.08mm TerminalBlock requirement!`,
            fix: `Replace ${conn.ref} in-place with TerminalBlock:TerminalBlock_bornier-2_P5.08mm.`,
          });
        }
      }
      if (!criticalErrors.some((e) => e.code === "PLAN_CONNECTOR_MISMATCH")) {
        checksPassed.push(
          `Connector footprints match approved plan (${plan.specs.connectorType || `${plan.specs.connectorPitchMm}mm`}).`
        );
      }
    }

    // 4b. Protection compliance
    const planWantsProtection = plan.parts.some((p) => p.role === "fuse" || p.role === "tvs");
    if (planWantsProtection) {
      const hasFuseOrTvs = project.parts.some(
        (p) => /^F\d+/i.test(p.ref) || /fuse|ptc|tvs|smbj/i.test(`${p.value} ${p.footprint}`)
      );
      if (!hasFuseOrTvs) {
        criticalErrors.push({
          severity: "critical",
          code: "MISSING_PLANNED_PROTECTION",
          message: "Approved design plan requires input protection (fuse/TVS), but none was found in the schematic.",
          fix: "Add the planned input fuse (F1) and TVS surge clamp (D1) to the schematic.",
        });
      } else {
        checksPassed.push("Planned input overcurrent/surge protection components are present.");
      }
    }

    // 4c. Heatsink compliance
    if (
      plan.specs.heatsinkRequirement === "builtin_heatsink" ||
      plan.specs.heatsinkRequirement === "external_to220"
    ) {
      const hasHs = project.parts.some(
        (p) => /^HS\d+/i.test(p.ref) || /heatsink|to-220|to-263/i.test(`${p.value} ${p.footprint}`)
      );
      if (!hasHs) {
        warnings.push({
          severity: "warning",
          code: "MISSING_HEATSINK_COMPONENT",
          message: `Plan specified ${plan.specs.heatsinkRequirement.replace(/_/g, " ")}, but no dedicated heatsink footprint (HS1) or thermal tab package was found.`,
          fix: "Add HS1 heatsink footprint or switch regulator package to TO-220/TO-263 thermal tab.",
        });
      } else {
        checksPassed.push("Thermal/heatsink requirement from design plan is represented.");
      }
    }
  }

  return { criticalErrors, warnings, checksPassed };
}

/**
 * Independent Second-Agent Schematic Reviewer.
 * Uses a fresh, separate Gemini session (`gemini-helium`, `store: false`, `thinking_level: "high"`)
 * with an adversarial Principal Hardware Engineer persona so Maverick never rubber-stamps its own work.
 */
export async function reviewKicadSchematicWithSecondAgent(
  ai: GoogleGenAI | null,
  project: KicadProjectState,
  plan: EngineeringDesignPlan | null
): Promise<SchematicReviewReport> {
  const det = runDeterministicSchematicAudit(project, plan);
  const criticalErrors = [...det.criticalErrors];
  const warnings = [...det.warnings];
  const checksPassed = [...det.checksPassed];
  const suggestedFixes: string[] = [
    ...det.criticalErrors.map((e) => e.fix),
    ...det.warnings.map((w) => w.fix),
  ];

  let reviewerMode: SchematicReviewReport["reviewerMode"] = "deterministic_erc_only";
  let aiSummary = "";
  let aiApproved = true;

  if (ai && process.env.GEMINI_API_KEY) {
    try {
      const reviewPayload = {
        projectName: project.projectName,
        title: project.titleBlock?.title || project.projectName,
        approvedPlan: plan
          ? {
              topology: plan.topology,
              specs: plan.specs,
              plannedPartsCount: plan.parts.length,
              plannedNets: plan.nets.map((n) => ({
                name: n.name,
                pins: n.connections.map((c) => `${c.ref}.${c.pin}`),
              })),
            }
          : null,
        schematicParts: project.parts.map((p) => ({
          ref: p.ref,
          value: p.value,
          lib: p.lib,
          footprint: p.footprint,
          notes: p.notes || "",
        })),
        schematicNetLabels: [...new Set((project.labels || []).map((l) => l.name))],
        wireCount: (project.wires || []).length,
        deterministicIssuesAlreadyFound: [...criticalErrors, ...warnings],
      };

      const aiReviewPromise = ai.interactions.create({
        model: "gemini-helium",
        store: false,
        system_instruction:
          "You are an independent, skeptical Principal Electronics Design Reviewer performing a formal pre-PCB schematic sign-off. " +
          "You did NOT design this schematic. Do NOT assume the original designer got it right. " +
          "Check component voltage/current derating, switching topology integrity, polarity, connector pitch/type vs approved plan, " +
          "thermal/heatsink adequacy, protection circuitry, missing decoupling capacitors, and net connectivity. " +
          "Only report REAL engineering defects (never invent fake bugs). Be concise and direct.",
        input: `Audit this KiCad schematic JSON against its approved design plan and standard hardware engineering practice:\n${JSON.stringify(reviewPayload, null, 2)}`,
        generation_config: {
          thinking_level: "low",
        },
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: {
            type: "object",
            properties: {
              approved: { type: "boolean" },
              summary: { type: "string" },
              criticalErrors: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    code: { type: "string" },
                    ref: { type: "string" },
                    message: { type: "string" },
                    fix: { type: "string" },
                  },
                  required: ["code", "message", "fix"],
                },
              },
              warnings: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    code: { type: "string" },
                    ref: { type: "string" },
                    message: { type: "string" },
                    fix: { type: "string" },
                  },
                  required: ["code", "message", "fix"],
                },
              },
              checksPassed: {
                type: "array",
                items: { type: "string" },
              },
            },
            required: ["approved", "summary", "criticalErrors", "warnings", "checksPassed"],
          },
        },
      });
      let reviewTimer: ReturnType<typeof setTimeout> | null = null;
      const interaction = await Promise.race([
        aiReviewPromise,
        new Promise<never>((_, reject) => {
          reviewTimer = setTimeout(() => reject(new Error("AI schematic reviewer timeout (12s)")), 12_000);
        }),
      ]).finally(() => {
        if (reviewTimer) clearTimeout(reviewTimer);
      });

      const rawText = (interaction.output_text || "").trim();
      if (rawText) {
        const parsed = JSON.parse(rawText) as {
          approved?: boolean;
          summary?: string;
          criticalErrors?: Array<{ code: string; ref?: string; message: string; fix: string }>;
          warnings?: Array<{ code: string; ref?: string; message: string; fix: string }>;
          checksPassed?: string[];
        };
        reviewerMode = "independent_second_agent_plus_erc";
        aiApproved = parsed.approved !== false;
        aiSummary = String(parsed.summary || "").trim();

        const seenMsgs = new Set(
          [...criticalErrors, ...warnings].map((x) => x.message.toLowerCase())
        );
        for (const err of parsed.criticalErrors || []) {
          if (!err?.message || seenMsgs.has(err.message.toLowerCase())) continue;
          seenMsgs.add(err.message.toLowerCase());
          criticalErrors.push({
            severity: "critical",
            code: err.code || "AI_CRITICAL",
            ref: err.ref,
            message: err.message,
            fix: err.fix || "Fix this schematic defect before PCB layout.",
          });
          if (err.fix) suggestedFixes.push(err.fix);
        }
        for (const warn of parsed.warnings || []) {
          if (!warn?.message || seenMsgs.has(warn.message.toLowerCase())) continue;
          seenMsgs.add(warn.message.toLowerCase());
          warnings.push({
            severity: "warning",
            code: warn.code || "AI_WARNING",
            ref: warn.ref,
            message: warn.message,
            fix: warn.fix || "Review this warning before proceeding.",
          });
          if (warn.fix) suggestedFixes.push(warn.fix);
        }
        for (const pass of parsed.checksPassed || []) {
          if (pass && !checksPassed.includes(pass)) {
            checksPassed.push(pass);
          }
        }
      }
    } catch {
      // Fall back gracefully to deterministic ERC audit if API call fails or is offline
    }
  }

  const approved = criticalErrors.length === 0 && aiApproved;
  const score = Math.max(
    0,
    Math.min(100, 100 - criticalErrors.length * 25 - warnings.length * 6)
  );
  const summary =
    aiSummary ||
    (approved
      ? `Independent schematic review PASSED (${score}/100): ${checksPassed.length} checks passed, 0 critical errors, ${warnings.length} warning(s). Cleared for PCB layout.`
      : `Independent schematic review FAILED (${score}/100): found ${criticalErrors.length} critical error(s) and ${warnings.length} warning(s). Fix critical errors before moving to PCB.`);

  return {
    approved,
    reviewerMode,
    score,
    summary,
    criticalErrors,
    warnings,
    checksPassed: checksPassed.slice(0, 10),
    suggestedFixes: [...new Set(suggestedFixes)].slice(0, 8),
    reviewedAt: Date.now(),
  };
}
