import { useState } from "react";
import { BarChart3, ChevronDown, ChevronUp, ExternalLink, RotateCcw, X } from "lucide-react";
import type { UsageRates, UsageTotals } from "../types";

type UsageTab = "session" | "today" | "all";

interface UsagePanelProps {
  open: boolean;
  sessionTotals: UsageTotals;
  todayTotals: UsageTotals;
  allTimeTotals: UsageTotals;
  rates: UsageRates;
  estimateCost: (totals: UsageTotals) => number;
  onUpdateRates: (next: Partial<UsageRates>) => void;
  onReset: () => void;
  onClose: () => void;
}

function formatNumber(n: number): string {
  return Math.round(n).toLocaleString();
}

function formatUsd(amount: number): string {
  if (amount > 0 && amount < 0.0001) return "<$0.0001";
  return `$${amount.toFixed(4)}`;
}

function modalityNote(audio: number, text: number): string {
  const parts: string[] = [];
  if (audio > 0) parts.push(`${formatNumber(audio)} audio`);
  if (text > 0) parts.push(`${formatNumber(text)} text`);
  return parts.join(" · ");
}

export function UsagePanel({
  open,
  sessionTotals,
  todayTotals,
  allTimeTotals,
  rates,
  estimateCost,
  onUpdateRates,
  onReset,
  onClose,
}: UsagePanelProps) {
  const [tab, setTab] = useState<UsageTab>("session");
  const [ratesOpen, setRatesOpen] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  if (!open) return null;

  const activeTotals =
    tab === "session"
      ? sessionTotals
      : tab === "today"
      ? todayTotals
      : allTimeTotals;

  const estimatedSpend = estimateCost(activeTotals);
  const inputNote = modalityNote(
    activeTotals.audioInputTokens,
    activeTotals.textInputTokens
  );
  const outputNote = modalityNote(
    activeTotals.audioOutputTokens,
    activeTotals.textOutputTokens
  );

  const handleClose = () => {
    setConfirmReset(false);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="usage-panel-title"
      onClick={handleClose}
    >
      <div
        className="w-full max-w-lg max-h-[85dvh] flex flex-col rounded-2xl bg-[#0C121E] border border-[#1B283F] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 px-6 py-5 border-b border-[#1B283F] shrink-0">
          <div>
            <div className="flex items-center gap-2.5">
              <BarChart3 className="w-4 h-4 text-[#60B8FF]" />
              <h2
                id="usage-panel-title"
                className="font-display text-lg font-semibold text-[#EAF2FB] tracking-tight"
              >
                Usage &amp; Spend
              </h2>
            </div>
            <p className="mt-1 text-sm text-[#8EA3BE]">
              Real tokens reported by Maverick&apos;s live voice sessions on this device.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close usage panel"
            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#142035] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto quiet-scroll px-6 py-5 space-y-6">
          {/* Segmented timeframe tabs */}
          <div
            role="tablist"
            aria-label="Usage timeframe"
            className="grid grid-cols-3 p-1 rounded-xl bg-[#070B13] border border-[#1B283F]"
          >
            {(
              [
                { id: "session", label: "This session" },
                { id: "today", label: "Today" },
                { id: "all", label: "All time" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => {
                  setTab(item.id);
                  setConfirmReset(false);
                }}
                className={`min-h-[38px] rounded-lg text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  tab === item.id
                    ? "bg-[#142035] text-[#EAF2FB]"
                    : "text-[#8EA3BE] hover:text-[#EAF2FB]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          {/* Headline readouts */}
          <div className="grid grid-cols-2 gap-6 py-1">
            <div>
              <p className="text-xs font-medium text-[#5D728F] uppercase tracking-wider">
                Total tokens
              </p>
              <p className="mt-1.5 font-mono tabular-nums text-2xl sm:text-[26px] font-medium text-[#EAF2FB] tracking-tight">
                {formatNumber(activeTotals.totalTokens)}
              </p>
            </div>
            <div>
              <p className="text-xs font-medium text-[#5D728F] uppercase tracking-wider">
                Estimated spend
              </p>
              <p className="mt-1.5 font-mono tabular-nums text-2xl sm:text-[26px] font-medium text-[#60B8FF] tracking-tight">
                {formatUsd(estimatedSpend)}
              </p>
            </div>
          </div>

          {/* Modality breakdown */}
          <div className="divide-y divide-[#1B283F]/75 border-t border-b border-[#1B283F]/75">
            <div className="flex items-center justify-between gap-4 py-3 text-sm">
              <div>
                <p className="text-[#EAF2FB]">Input tokens</p>
                {inputNote && (
                  <p className="mt-0.5 font-mono tabular-nums text-[11px] text-[#5D728F]">
                    {inputNote}
                  </p>
                )}
              </div>
              <span className="font-mono tabular-nums text-[#EAF2FB]">
                {formatNumber(activeTotals.promptTokens)}
              </span>
            </div>

            <div className="flex items-center justify-between gap-4 py-3 text-sm">
              <div>
                <p className="text-[#EAF2FB]">Output tokens</p>
                {outputNote && (
                  <p className="mt-0.5 font-mono tabular-nums text-[11px] text-[#5D728F]">
                    {outputNote}
                  </p>
                )}
              </div>
              <span className="font-mono tabular-nums text-[#EAF2FB]">
                {formatNumber(activeTotals.responseTokens)}
              </span>
            </div>

            <div className="flex items-center justify-between gap-4 py-3 text-sm">
              <p className="text-[#EAF2FB]">Thinking tokens</p>
              <span className="font-mono tabular-nums text-[#EAF2FB]">
                {formatNumber(activeTotals.thoughtsTokens)}
              </span>
            </div>

            <div className="flex items-center justify-between gap-4 py-3 text-sm">
              <p className="text-[#EAF2FB]">Turns recorded</p>
              <span className="font-mono tabular-nums text-[#8EA3BE]">
                {formatNumber(activeTotals.turns)}
              </span>
            </div>
          </div>

          {/* Editable estimate rates */}
          <section className="space-y-3">
            <button
              type="button"
              onClick={() => setRatesOpen((prev) => !prev)}
              className="w-full flex items-center justify-between gap-3 text-left text-sm font-medium text-[#B4C4DA] hover:text-[#EAF2FB] transition-colors cursor-pointer"
            >
              <span>
                Estimate rates (${rates.inputPerMillion.toFixed(2)} in / $
                {rates.outputPerMillion.toFixed(2)} out per 1M)
              </span>
              {ratesOpen ? (
                <ChevronUp className="w-4 h-4 shrink-0 text-[#5D728F]" />
              ) : (
                <ChevronDown className="w-4 h-4 shrink-0 text-[#5D728F]" />
              )}
            </button>

            {ratesOpen && (
              <div className="grid grid-cols-2 gap-4 pt-1">
                <label className="space-y-1.5 text-xs text-[#8EA3BE]">
                  <span>Input ($ / 1M tokens)</span>
                  <input
                    type="number"
                    min="0"
                    step="0.05"
                    value={rates.inputPerMillion}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value);
                      if (Number.isFinite(val) && val >= 0) {
                        onUpdateRates({ inputPerMillion: val });
                      }
                    }}
                    className="w-full min-h-[40px] px-3 rounded-lg bg-[#070B13] border border-[#1B283F] font-mono tabular-nums text-sm text-[#EAF2FB] focus:outline-none focus:border-[#3B9EFF]"
                  />
                </label>

                <label className="space-y-1.5 text-xs text-[#8EA3BE]">
                  <span>Output ($ / 1M tokens)</span>
                  <input
                    type="number"
                    min="0"
                    step="0.05"
                    value={rates.outputPerMillion}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value);
                      if (Number.isFinite(val) && val >= 0) {
                        onUpdateRates({ outputPerMillion: val });
                      }
                    }}
                    className="w-full min-h-[40px] px-3 rounded-lg bg-[#070B13] border border-[#1B283F] font-mono tabular-nums text-sm text-[#EAF2FB] focus:outline-none focus:border-[#3B9EFF]"
                  />
                </label>
              </div>
            )}
          </section>

          {/* Official billing honesty note */}
          <p className="text-xs text-[#5D728F] leading-relaxed">
            API keys cannot read your account-wide billing balance directly, so
            spend above is an estimate from your real live tokens and the rates
            you set. For official invoice totals, check your{" "}
            <a
              href="https://aistudio.google.com/usage"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[#8EA3BE] hover:text-[#EAF2FB] underline underline-offset-4 transition-colors"
            >
              Google AI Studio Usage dashboard
              <ExternalLink className="w-3 h-3" />
            </a>
            .
          </p>
        </div>

        <div className="px-6 py-4 border-t border-[#1B283F] flex items-center justify-between gap-4 shrink-0">
          {confirmReset ? (
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  onReset();
                  setConfirmReset(false);
                }}
                className="min-h-[38px] px-4 rounded-full bg-[#3A1E21] border border-[#7E423F] text-xs font-medium text-[#F4C4BE] hover:bg-[#4C2629] transition-colors cursor-pointer whitespace-nowrap"
              >
                Confirm reset
              </button>
              <button
                type="button"
                onClick={() => setConfirmReset(false)}
                className="min-h-[38px] px-3 text-xs text-[#8EA3BE] hover:text-[#EAF2FB] transition-colors cursor-pointer"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmReset(true)}
              className="min-h-[38px] inline-flex items-center gap-1.5 text-xs font-medium text-[#8EA3BE] hover:text-[#EAF2FB] transition-colors cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset totals
            </button>
          )}

          <button
            type="button"
            onClick={handleClose}
            className="min-h-[40px] px-5 rounded-full bg-[#111A2B] border border-[#253654] text-sm font-medium text-[#EAF2FB] hover:border-[#34507C] transition-colors cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
