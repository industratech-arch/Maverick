import { Check, X } from "lucide-react";
import type { VoiceOption } from "../types";

interface VoicePickerProps {
  open: boolean;
  voices: VoiceOption[];
  selectedVoice: string;
  isConnected: boolean;
  onSelect: (voiceId: string) => void;
  onClose: () => void;
}

export function VoicePicker({
  open,
  voices,
  selectedVoice,
  isConnected,
  onSelect,
  onClose,
}: VoicePickerProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="voice-picker-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl bg-[#0C121E] border border-[#1B283F] p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 mb-5">
          <div>
            <h2
              id="voice-picker-title"
              className="font-display text-lg font-semibold text-[#EAF2FB] tracking-tight"
            >
              Choose a voice
            </h2>
            <p className="mt-1 text-sm text-[#8EA3BE]">
              {isConnected
                ? "Switching reconnects the live session briefly."
                : "You can also ask aloud to switch voices anytime."}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close voice selector"
            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#142035] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {voices.map((voice) => {
            const active = voice.id === selectedVoice;
            return (
              <button
                key={voice.id}
                type="button"
                onClick={() => {
                  onSelect(voice.id);
                  onClose();
                }}
                className={`flex items-start justify-between gap-2 text-left rounded-xl px-4 py-3 border transition-colors cursor-pointer min-h-[60px] ${
                  active
                    ? "bg-[#112038] border-[#3B9EFF]/65 text-[#EAF2FB]"
                    : "bg-[#0F1727] border-[#1B283F] text-[#EAF2FB] hover:border-[#2C4266] hover:bg-[#131F34]"
                }`}
              >
                <div className="min-w-0">
                  <div className="text-sm font-medium leading-tight">
                    {voice.name}
                  </div>
                  <div className="mt-1 text-xs text-[#8EA3BE] leading-snug">
                    {voice.tone}
                  </div>
                </div>
                {active && (
                  <Check className="w-4 h-4 text-[#60B8FF] shrink-0 mt-0.5" />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
