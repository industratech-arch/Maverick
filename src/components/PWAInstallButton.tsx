import { useState } from "react";
import { Download, X } from "lucide-react";
import { usePWAInstall } from "../hooks/usePWAInstall";

export function PWAInstallButton() {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  const handleClick = () => {
    if (isInstallable) {
      void install();
    } else {
      setShowGuide(true);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        className="min-h-[40px] inline-flex items-center gap-1.5 text-sm font-medium text-[#8EA3BE] hover:text-[#EAF2FB] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
      >
        <Download className="w-3.5 h-3.5" />
        <span>Install</span>
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="install-guide-title"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-[#0C121E] border border-[#1B283F] p-6 text-left"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <h2
                  id="install-guide-title"
                  className="font-display text-lg font-semibold text-[#EAF2FB] tracking-tight"
                >
                  {isIOS ? "Add to Home Screen" : "Run as a desktop app"}
                </h2>
                <p className="mt-1 text-sm text-[#8EA3BE]">
                  {isIOS
                    ? "Open this page in Safari to launch it like a native app."
                    : "Launch Maverick in its own window straight from your Dock, Start Menu, or taskbar."}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                aria-label="Close install instructions"
                className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-[#8EA3BE] hover:text-[#EAF2FB] hover:bg-[#142035] transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {isIOS ? (
              <ol className="space-y-3 text-sm text-[#EAF2FB] leading-relaxed">
                <li>1. Tap the Share button in Safari.</li>
                <li>2. Scroll down and select Add to Home Screen.</li>
                <li>3. Tap Add to place Maverick on your screen.</li>
              </ol>
            ) : (
              <ol className="space-y-3 text-sm text-[#EAF2FB] leading-relaxed">
                <li>
                  1. Open the app directly in Chrome, Edge, or Safari on macOS
                  (outside an embedded preview frame).
                </li>
                <li>
                  2. In Chrome or Edge, click the Install icon in the address
                  bar or choose{" "}
                  <span className="text-[#7EC8FF]">Save and share</span>, then{" "}
                  <span className="text-[#7EC8FF]">Install page as app</span>.
                </li>
                <li>
                  3. On macOS Safari, choose{" "}
                  <span className="text-[#7EC8FF]">File</span>, then{" "}
                  <span className="text-[#7EC8FF]">Add to Dock</span>.
                </li>
              </ol>
            )}

            <div className="mt-6 flex justify-end">
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="min-h-[40px] px-5 rounded-full bg-[#111A2B] border border-[#253654] text-sm font-medium text-[#EAF2FB] hover:border-[#34507C] transition-colors cursor-pointer"
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
