import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ArrowUp, Trash2, X } from "lucide-react";
import type { TranscriptEntry } from "../types";

interface TranscriptDrawerProps {
  open: boolean;
  entries: TranscriptEntry[];
  isConnected: boolean;
  onClose: () => void;
  onClear: () => void;
  onSendText: (text: string) => void;
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function TranscriptDrawer({
  open,
  entries,
  isConnected,
  onClose,
  onClear,
  onSendText,
}: TranscriptDrawerProps) {
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [entries, open]);

  if (!open) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || !isConnected) return;
    onSendText(draft);
    setDraft("");
  };

  return (
    <>
      <div
        className="fixed inset-0 z-30 bg-black/55 backdrop-blur-xs lg:hidden"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        aria-label="Conversation transcript"
        className="fixed inset-y-0 right-0 z-40 w-full max-w-sm lg:static lg:z-auto lg:w-[360px] xl:w-[400px] shrink-0 flex flex-col bg-[#090F1A]/95 backdrop-blur-md border-l border-[#1B283F]"
      >
        <div className="flex items-center justify-between gap-3 h-16 px-5 border-b border-[#1B283F] shrink-0">
          <h2 className="font-display text-sm font-semibold text-[#EAF2FB] tracking-tight">
            Transcript
          </h2>
          <div className="flex items-center gap-1">
            {entries.length > 0 && (
              <button
                type="button"
                onClick={onClear}
                aria-label="Clear transcript"
                className="min-h-[36px] px-2.5 inline-flex items-center gap-1.5 rounded-lg text-xs text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#131E31] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Clear</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close transcript"
              className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#131E31] transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto quiet-scroll px-5 py-6">
          {entries.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center px-4">
              <p className="text-sm text-[#8EA3BE] leading-relaxed max-w-[24ch]">
                Your spoken commands and replies will appear here live.
              </p>
            </div>
          ) : (
            <div className="space-y-6">
              {entries.map((entry) => (
                <div key={entry.id} className="space-y-1.5">
                  <div className="flex items-center gap-2 text-xs text-[#5D728F]">
                    <span
                      className={
                        entry.role === "assistant"
                          ? "font-medium text-[#60B8FF]"
                          : "font-medium text-[#8EA3BE]"
                      }
                    >
                      {entry.role === "assistant" ? "Maverick" : "You"}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums text-[11px]">
                      {formatTime(entry.timestamp)}
                    </span>
                  </div>
                  <p
                    className={`text-[15px] leading-relaxed ${
                      entry.role === "assistant"
                        ? "text-[#EAF2FB]"
                        : "text-[#B4C4DA]"
                    }`}
                  >
                    {entry.text}
                  </p>
                </div>
              ))}
              <div ref={endRef} />
            </div>
          )}
        </div>

        <form
          onSubmit={handleSubmit}
          className="p-4 border-t border-[#1B283F] shrink-0"
        >
          <div className="flex items-center gap-2 rounded-xl bg-[#0F1727] border border-[#1B283F] focus-within:border-[#3B9EFF]/65 px-3 py-1.5 transition-colors">
            <input
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={!isConnected}
              placeholder={
                isConnected
                  ? "Type a command..."
                  : "Press Space to start talking..."
              }
              aria-label="Send a text command"
              className="flex-1 bg-transparent text-sm text-[#EAF2FB] placeholder:text-[#5D728F] focus:outline-none disabled:opacity-60 min-w-0 py-1.5"
            />
            <button
              type="submit"
              disabled={!isConnected || !draft.trim()}
              aria-label="Send command"
              className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg bg-[#3B9EFF] text-[#060A12] hover:bg-[#7EC8FF] disabled:bg-[#1B283F] disabled:text-[#5D728F] transition-colors cursor-pointer disabled:cursor-not-allowed shrink-0"
            >
              <ArrowUp className="w-4 h-4" />
            </button>
          </div>
        </form>
      </aside>
    </>
  );
}
