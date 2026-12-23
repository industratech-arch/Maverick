import React, { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Wrench,
  X,
} from "lucide-react";
import type {
  EngineeringChecklistItem,
  EngineeringWorkspaceSnapshot,
} from "../types";

interface EngineeringInspectorDrawerProps {
  open: boolean;
  onClose: () => void;
  snapshot: EngineeringWorkspaceSnapshot | null;
  busyAction: string | null;
  feedback: { tone: "ok" | "warn" | "error"; text: string } | null;
  onRefresh: () => void;
  onOpenLatestPdf: () => void;
  onReloadKicad: () => void;
  onRevertStage: (targetStage: string) => void;
  onAnswerRequirement: (item: EngineeringChecklistItem, value: string) => Promise<void>;
  onSubmitCorrection: (instruction: string) => Promise<void>;
}

const STAGE_LABELS: Record<EngineeringWorkspaceSnapshot["activeStage"], string> = {
  idle: "No active project",
  plan: "Phase 1 · Design Plan",
  schematic: "Phase 2 · KiCad Schematic",
  placement: "Phase 3 · PCB Placement",
  outline: "Phase 3 · PCB Outline",
  polygons: "Phase 3 · Copper Polygons",
  routed: "Phase 3 · Routed PCB",
};

const REVERT_TARGETS: Array<{ value: string; label: string }> = [
  { value: "plan", label: "Phase 1: Design Plan" },
  { value: "schematic", label: "Phase 2: Schematic" },
  { value: "placement", label: "Stage 1: Placement" },
  { value: "outline", label: "Stage 2: Outline" },
  { value: "polygons", label: "Stage 3: Polygons" },
];

function formatReceiptTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return "--:--:--";
  }
}

export const EngineeringInspectorDrawer: React.FC<EngineeringInspectorDrawerProps> = ({
  open,
  onClose,
  snapshot,
  busyAction,
  feedback,
  onRefresh,
  onOpenLatestPdf,
  onReloadKicad,
  onRevertStage,
  onAnswerRequirement,
  onSubmitCorrection,
}) => {
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState("");
  const [correctionInput, setCorrectionInput] = useState("");
  const [revertTarget, setRevertTarget] = useState("plan");

  if (!open) return null;

  const hasProject = Boolean(snapshot && snapshot.projectTitle);
  const missingItems = (snapshot?.checklist || []).filter((c) => !c.answered);
  const confirmedItems = (snapshot?.checklist || []).filter((c) => c.answered);
  const orderedChecklist = [...missingItems, ...confirmedItems];
  const audit = snapshot?.preFlightAudit ?? null;
  const mutations = snapshot?.recentMutations || [];
  const isBusy = busyAction !== null;

  const handleStartEdit = (item: EngineeringChecklistItem) => {
    setEditingKey(item.key);
    setEditingValue(item.currentValue || "");
  };

  const handleSaveRequirement = async (
    e: React.FormEvent,
    item: EngineeringChecklistItem
  ) => {
    e.preventDefault();
    const cleaned = editingValue.trim();
    if (!cleaned || isBusy) return;
    await onAnswerRequirement(item, cleaned);
    setEditingKey(null);
    setEditingValue("");
  };

  const handleCorrectionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = correctionInput.trim();
    if (!cleaned || isBusy) return;
    await onSubmitCorrection(cleaned);
    setCorrectionInput("");
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/60 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <aside
        className="relative flex h-full w-full max-w-[460px] flex-col border-l border-slate-800 bg-[#0A111D] text-slate-100 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        aria-label="Industratech Engineering Inspector"
      >
        {/* Top Header */}
        <div className="flex items-center justify-between border-b border-slate-800/90 px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.14em] text-slate-400">
              <span>Industratech Engineering</span>
              <span className="text-slate-600">·</span>
              <span className="tabular-nums text-slate-300">
                {snapshot ? STAGE_LABELS[snapshot.activeStage] : "Connecting"}
              </span>
            </div>
            <h2 className="mt-1 truncate text-base font-semibold tracking-tight text-slate-50">
              {snapshot?.projectTitle || "No active design loaded"}
            </h2>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onRefresh}
              disabled={isBusy}
              title="Refresh engineering state"
              className="rounded border border-slate-800 bg-slate-900/70 p-1.5 text-slate-400 transition-colors hover:border-slate-700 hover:text-slate-100 disabled:opacity-40"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busyAction === "refresh" ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Close inspector"
              className="rounded border border-slate-800 bg-slate-900/70 p-1.5 text-slate-400 transition-colors hover:border-slate-700 hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto">
          {feedback && (
            <div
              className={`border-b px-5 py-2.5 text-xs leading-relaxed ${
                feedback.tone === "ok"
                  ? "border-emerald-900/60 bg-emerald-950/35 text-emerald-300"
                  : feedback.tone === "warn"
                  ? "border-amber-900/60 bg-amber-950/35 text-amber-300"
                  : "border-rose-900/60 bg-rose-950/35 text-rose-300"
              }`}
            >
              {feedback.text}
            </div>
          )}

          {!hasProject ? (
            <div className="px-5 py-10 text-sm text-slate-400">
              <p className="font-medium text-slate-200">Ready for a new Industratech design.</p>
              <p className="mt-2 leading-relaxed text-slate-400">
                Speak a circuit brief to Maverick (for example, an industrial H-bridge DC drive,
                isolated power supply, or PLC interface board). Requirements, pre-flight checks,
                and verified file revisions will appear here in real time.
              </p>
            </div>
          ) : (
            <>
              {/* Section 1: Active Project Telemetry & Stage Actions */}
              <section className="border-b border-slate-800/80 px-5 py-4">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400 tabular-nums">
                  <span className="font-medium text-slate-200">
                    Rev {snapshot?.revision || "1.0"}
                  </span>
                  <span className="text-slate-600">·</span>
                  <span>{snapshot?.partCount ?? 0} parts</span>
                  <span className="text-slate-600">·</span>
                  <span>{snapshot?.netCount ?? 0} nets</span>
                  {typeof snapshot?.estimatedWatts === "number" && (
                    <>
                      <span className="text-slate-600">·</span>
                      <span>{snapshot.estimatedWatts.toFixed(1)} W thermal</span>
                    </>
                  )}
                </div>
                {snapshot?.topology && (
                  <p className="mt-1.5 text-xs text-slate-400">{snapshot.topology}</p>
                )}

                <div className="mt-3.5 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={onOpenLatestPdf}
                    disabled={isBusy || !snapshot?.pdfPath}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-100 transition-colors hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <FileText className="h-3.5 w-3.5 text-sky-400" />
                    <span>{busyAction === "pdf" ? "Opening..." : "Open Latest PDF"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={onReloadKicad}
                    disabled={isBusy || (!snapshot?.schPath && !snapshot?.pcbPath)}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-100 transition-colors hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 text-emerald-400 ${
                        busyAction === "kicad" ? "animate-spin" : ""
                      }`}
                    />
                    <span>{busyAction === "kicad" ? "Reloading..." : "Reload KiCad"}</span>
                  </button>
                </div>

                {/* Reverse Stage Control */}
                <div className="mt-3 flex items-center gap-2">
                  <select
                    value={revertTarget}
                    onChange={(e) => setRevertTarget(e.target.value)}
                    disabled={isBusy}
                    aria-label="Revert workflow stage target"
                    className="flex-1 rounded border border-slate-800 bg-[#0D1626] px-2.5 py-1.5 text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
                  >
                    {REVERT_TARGETS.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => onRevertStage(revertTarget)}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-800 bg-slate-900/90 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-slate-600 hover:text-slate-100 disabled:opacity-40"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{busyAction === "revert" ? "Reverting..." : "Revert"}</span>
                  </button>
                </div>
              </section>

              {/* Section 2: Quick Surgical Correction Bar */}
              <section className="border-b border-slate-800/80 px-5 py-4">
                <div className="flex items-center justify-between">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-[0.12em] text-slate-300">
                    <Wrench className="h-3.5 w-3.5 text-sky-400" />
                    <span>Direct Correction</span>
                  </h3>
                  <span className="text-[11px] text-slate-500">Verified diff</span>
                </div>
                <form onSubmit={handleCorrectionSubmit} className="mt-2.5 flex gap-2">
                  <input
                    type="text"
                    value={correctionInput}
                    onChange={(e) => setCorrectionInput(e.target.value)}
                    disabled={isBusy}
                    placeholder="e.g. change R1 to 4.7k or add a 5V power LED"
                    className="min-w-0 flex-1 rounded border border-slate-800 bg-[#0D1626] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={isBusy || !correctionInput.trim()}
                    className="rounded border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 transition-colors hover:border-sky-400/60 hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {busyAction === "correct" ? "Applying..." : "Apply"}
                  </button>
                </form>
              </section>

              {/* Section 3: Keyed Requirements Gate Checklist */}
              <section className="border-b border-slate-800/80 px-5 py-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-slate-300">
                    Requirements Gate
                  </h3>
                  <span
                    className={`text-xs font-medium tabular-nums ${
                      snapshot?.clearedForBuild ? "text-emerald-400" : "text-amber-300"
                    }`}
                  >
                    {snapshot?.confirmedCount ?? 0}/{snapshot?.totalCount ?? 0} confirmed ·{" "}
                    {snapshot?.clearedForBuild ? "Cleared" : "Blocked"}
                  </span>
                </div>

                {orderedChecklist.length === 0 ? (
                  <p className="mt-2 text-xs text-slate-500">
                    No open design requirements for this project.
                  </p>
                ) : (
                  <div className="mt-3 divide-y divide-slate-800/70 border-t border-slate-800/70">
                    {orderedChecklist.map((item) => {
                      const isEditing = editingKey === item.key;
                      return (
                        <div key={item.key} className="py-2.5">
                          <div className="flex items-start justify-between gap-3">
                            <button
                              type="button"
                              onClick={() =>
                                isEditing ? setEditingKey(null) : handleStartEdit(item)
                              }
                              className="min-w-0 flex-1 text-left group"
                            >
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-medium text-slate-200 group-hover:text-sky-300">
                                  {item.label}
                                </span>
                                <span
                                  className={`text-[11px] font-medium ${
                                    item.answered ? "text-emerald-400" : "text-amber-300"
                                  }`}
                                >
                                  {item.answered ? "Confirmed" : "Missing"}
                                </span>
                              </div>
                              <p className="mt-0.5 text-[11px] leading-snug text-slate-400">
                                {item.answered && item.currentValue
                                  ? item.currentValue
                                  : item.question}
                              </p>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                isEditing ? setEditingKey(null) : handleStartEdit(item)
                              }
                              className="shrink-0 text-[11px] font-medium text-slate-400 hover:text-slate-100"
                            >
                              {isEditing ? "Cancel" : item.answered ? "Edit" : "Answer"}
                            </button>
                          </div>

                          {isEditing && (
                            <form
                              onSubmit={(e) => handleSaveRequirement(e, item)}
                              className="mt-2 flex gap-2"
                            >
                              <input
                                type="text"
                                autoFocus
                                value={editingValue}
                                onChange={(e) => setEditingValue(e.target.value)}
                                disabled={isBusy}
                                placeholder={item.placeholder || `Enter ${item.label.toLowerCase()}`}
                                className="min-w-0 flex-1 rounded border border-slate-700 bg-[#0D1626] px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                              />
                              <button
                                type="submit"
                                disabled={isBusy || !editingValue.trim()}
                                className="rounded border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-200 hover:border-emerald-400/60 hover:bg-emerald-500/25 disabled:opacity-40"
                              >
                                Apply
                              </button>
                            </form>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Section 4: Pre-Flight Audit */}
              {audit && (
                <section className="border-b border-slate-800/80 px-5 py-4">
                  <div className="flex items-center justify-between">
                    <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-[0.12em] text-slate-300">
                      <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                      <span>Pre-Flight Audit</span>
                    </h3>
                    <span
                      className={`text-xs font-medium tabular-nums ${
                        audit.criticalCount > 0
                          ? "text-rose-400"
                          : audit.warningCount > 0
                          ? "text-amber-300"
                          : "text-emerald-400"
                      }`}
                    >
                      {audit.criticalCount > 0
                        ? `${audit.criticalCount} critical`
                        : audit.warningCount > 0
                        ? `${audit.warningCount} warning${audit.warningCount === 1 ? "" : "s"}`
                        : "Passed"}
                      {audit.autoFixCount > 0 ? ` · ${audit.autoFixCount} auto-fixed` : ""}
                    </span>
                  </div>

                  {audit.issues.length > 0 ? (
                    <ul className="mt-2.5 space-y-2">
                      {audit.issues.slice(0, 8).map((issue, idx) => (
                        <li
                          key={`${issue.code}-${idx}`}
                          className="flex items-start gap-2 text-xs leading-snug"
                        >
                          {issue.severity === "critical" ? (
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                          ) : issue.severity === "warning" ? (
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
                          ) : (
                            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          )}
                          <span
                            className={
                              issue.severity === "critical"
                                ? "text-rose-300"
                                : issue.severity === "warning"
                                ? "text-amber-200"
                                : "text-slate-300"
                            }
                          >
                            {issue.message}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2 text-xs text-slate-400">
                      {audit.passedChecks.slice(0, 4).join(" · ") || "All engineering checks passed."}
                    </p>
                  )}
                </section>
              )}

              {/* Section 5: Verified Changes Log */}
              <section className="px-5 py-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-[0.12em] text-slate-300">
                    Verified Changes Log
                  </h3>
                  <span className="text-[11px] tabular-nums text-slate-500">
                    {mutations.length} recent
                  </span>
                </div>

                {mutations.length === 0 ? (
                  <p className="mt-2 text-xs text-slate-500">
                    Verified before-and-after file diffs will appear here after each edit.
                  </p>
                ) : (
                  <div className="mt-2.5 divide-y divide-slate-800/70 border-t border-slate-800/70">
                    {mutations.slice(0, 10).map((m) => (
                      <div key={m.id} className="py-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2 tabular-nums">
                          <span className="font-medium text-slate-200">
                            {m.phase.toUpperCase()} · Rev {m.revision}
                          </span>
                          <span
                            className={
                              m.changed ? "text-emerald-400" : "text-amber-300"
                            }
                          >
                            {m.changed ? "Verified" : "No change"} · {formatReceiptTime(m.timestamp)}
                          </span>
                        </div>
                        {m.changesApplied.length > 0 ? (
                          <ul className="mt-1 space-y-0.5 text-[11px] text-slate-400">
                            {m.changesApplied.slice(0, 4).map((line, i) => (
                              <li key={i} className="leading-snug">
                                {line}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="mt-1 text-[11px] text-amber-300/90">
                            No structural difference detected — file was not overwritten.
                          </p>
                        )}
                        {m.fileSha256 && (
                          <p className="mt-1 font-mono text-[10px] tabular-nums text-slate-500">
                            SHA-256 {m.fileSha256.slice(0, 12)}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  );
};
