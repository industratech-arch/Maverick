import { useState } from "react";
import {
  Box,
  Check,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Loader2,
  Wand2,
} from "lucide-react";
import { authFetch } from "../lib/auth";
import type { FreecadArtifact, KicadArtifact } from "../types";

interface EngineeringStudioProps {
  desktopMode: boolean;
  kicadArtifacts: KicadArtifact[];
  freecadArtifacts: FreecadArtifact[];
  onKicadCreated: (artifact: KicadArtifact) => void;
  onFreecadCreated: (artifact: FreecadArtifact) => void;
  onNotify: (message: string) => void;
}

const KICAD_TEMPLATES = [
  { id: "led_indicator", label: "LED Indicator" },
  { id: "regulator_5v", label: "5V Regulator (LM7805)" },
  { id: "relay_driver", label: "Relay Driver (2N2222)" },
  { id: "esp32_header", label: "ESP32 Carrier Header" },
  { id: "custom", label: "Custom Circuit" },
] as const;

const FREECAD_TEMPLATES = [
  { id: "enclosure", label: "Electronics Enclosure" },
  { id: "l_bracket", label: "L-Bracket Mount" },
  { id: "bearing_mount", label: "Bearing Mount Plate" },
  { id: "hex_spacer", label: "Hex Standoff Spacer" },
  { id: "custom", label: "Custom Part" },
] as const;

const DEFAULT_DIMS: Record<string, Record<string, number>> = {
  enclosure: { length: 95, width: 65, height: 36, wall: 3 },
  l_bracket: { width: 40, height: 55, leg: 45, thickness: 5, hole: 5.2 },
  bearing_mount: { length: 76, width: 48, thickness: 10, bore: 22, bolt: 5.2 },
  hex_spacer: { flatToFlat: 10, height: 25, bore: 3.2 },
  custom: { width: 60, depth: 40, height: 25 },
};

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function EngineeringStudio({
  desktopMode,
  kicadArtifacts,
  freecadArtifacts,
  onKicadCreated,
  onFreecadCreated,
  onNotify,
}: EngineeringStudioProps) {
  const [mode, setMode] = useState<"kicad" | "freecad">("kicad");
  const [kicadTemplate, setKicadTemplate] = useState<string>("regulator_5v");
  const [kicadName, setKicadName] = useState("5V Power Supply");
  const [kicadDesc, setKicadDesc] = useState("");
  const [kicadLoading, setKicadLoading] = useState(false);

  const [freecadTemplate, setFreecadTemplate] = useState<string>("enclosure");
  const [freecadName, setFreecadName] = useState("Controller Enclosure");
  const [freecadDesc, setFreecadDesc] = useState("");
  const [dimensions, setDimensions] = useState<Record<string, number>>(
    DEFAULT_DIMS.enclosure
  );
  const [freecadLoading, setFreecadLoading] = useState(false);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeKicad = kicadArtifacts[0] || null;
  const activeFreecad = freecadArtifacts[0] || null;

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    });
  };

  const generateKicad = async (openInApp: boolean) => {
    setError(null);
    setKicadLoading(true);
    try {
      const res = await authFetch("/api/engineering/kicad", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          template: kicadTemplate,
          name: kicadName.trim() || undefined,
          description: kicadDesc.trim() || undefined,
          openInApp,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Schematic generation failed.");
      onKicadCreated(data as KicadArtifact);
      onNotify(
        openInApp && desktopMode
          ? `Saved and opened ${data.filename} in KiCad.`
          : `Generated KiCad schematic ${data.filename}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not generate schematic.");
    } finally {
      setKicadLoading(false);
    }
  };

  const generateFreecad = async (openInApp: boolean) => {
    setError(null);
    setFreecadLoading(true);
    try {
      const res = await authFetch("/api/engineering/freecad", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          template: freecadTemplate,
          name: freecadName.trim() || undefined,
          description: freecadDesc.trim() || undefined,
          dimensions,
          openInApp,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Macro generation failed.");
      onFreecadCreated(data as FreecadArtifact);
      onNotify(
        openInApp && desktopMode
          ? `Saved and opened ${data.filename} in FreeCAD.`
          : `Generated FreeCAD macro ${data.filename}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not generate macro.");
    } finally {
      setFreecadLoading(false);
    }
  };

  return (
    <div className="h-full min-h-0 flex flex-col gap-5 px-5 lg:px-8 py-5 overflow-y-auto quiet-scroll">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1B283F] pb-4 shrink-0">
        <div>
          <h2 className="font-display text-xl font-semibold text-[#EAF2FB] tracking-tight">
            Engineering Studio
          </h2>
          <p className="mt-0.5 text-sm text-[#8EA3BE]">
            Generate real KiCad 8 schematics and FreeCAD parametric Python macros by click or voice.
          </p>
        </div>

        <div className="inline-flex p-1 rounded-xl bg-[#0A111D] border border-[#1B283F]">
          <button
            type="button"
            onClick={() => {
              setMode("kicad");
              setError(null);
            }}
            className={`min-h-[38px] px-4 rounded-lg text-sm font-medium inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap ${
              mode === "kicad"
                ? "bg-[#15243B] text-[#EAF2FB]"
                : "text-[#8EA3BE] hover:text-[#EAF2FB]"
            }`}
          >
            <Cpu className="w-4 h-4 text-[#60B8FF]" />
            KiCad Schematics
          </button>
          <button
            type="button"
            onClick={() => {
              setMode("freecad");
              setError(null);
            }}
            className={`min-h-[38px] px-4 rounded-lg text-sm font-medium inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap ${
              mode === "freecad"
                ? "bg-[#15243B] text-[#EAF2FB]"
                : "text-[#8EA3BE] hover:text-[#EAF2FB]"
            }`}
          >
            <Box className="w-4 h-4 text-[#60B8FF]" />
            FreeCAD Macros
          </button>
        </div>
      </div>

      {error && (
        <p className="text-sm text-[#F0A097] bg-[#24161A] border border-[#5B2F2F] rounded-xl px-4 py-2.5">
          {error}
        </p>
      )}

      {mode === "kicad" ? (
        <div className="grid grid-cols-1 lg:grid-cols-[340px_minmax(0,1fr)] gap-6 min-h-0 flex-1">
          {/* Controls */}
          <div className="flex flex-col gap-4 rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] p-5 h-fit">
            <div className="space-y-2">
              <label className="text-xs font-medium text-[#8EA3BE]">Template</label>
              <div className="grid grid-cols-1 gap-1.5">
                {KICAD_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => {
                      setKicadTemplate(tpl.id);
                      if (tpl.id !== "custom") setKicadName(tpl.label);
                    }}
                    className={`min-h-[38px] px-3.5 rounded-lg text-left text-sm transition-colors cursor-pointer border ${
                      kicadTemplate === tpl.id
                        ? "bg-[#122238] border-[#3B9EFF]/60 text-[#EAF2FB]"
                        : "bg-transparent border-[#1B283F]/70 text-[#8EA3BE] hover:text-[#EAF2FB] hover:border-[#2B4063]"
                    }`}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="space-y-1.5 text-xs text-[#8EA3BE]">
              <span>Project name</span>
              <input
                type="text"
                value={kicadName}
                onChange={(e) => setKicadName(e.target.value)}
                placeholder="e.g. Motor Driver Board"
                className="w-full min-h-[40px] px-3 rounded-lg bg-[#060A12] border border-[#1B283F] text-sm text-[#EAF2FB] focus:outline-none focus:border-[#3B9EFF]"
              />
            </label>

            <label className="space-y-1.5 text-xs text-[#8EA3BE]">
              <span>Circuit notes {kicadTemplate === "custom" ? "(describe parts & power)" : "(optional)"}</span>
              <textarea
                rows={3}
                value={kicadDesc}
                onChange={(e) => setKicadDesc(e.target.value)}
                placeholder="e.g. 12V to 3.3V buck converter feeding an ESP32 and dual relay header"
                className="w-full p-3 rounded-lg bg-[#060A12] border border-[#1B283F] text-sm text-[#EAF2FB] resize-none focus:outline-none focus:border-[#3B9EFF]"
              />
            </label>

            <div className="flex flex-col gap-2 pt-1">
              <button
                type="button"
                disabled={kicadLoading}
                onClick={() => void generateKicad(desktopMode)}
                className="min-h-[44px] px-4 rounded-xl bg-[#EAF2FB] text-[#060A12] hover:bg-[#60B8FF] font-medium text-sm inline-flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
              >
                {kicadLoading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Wand2 className="w-4 h-4" />
                )}
                {desktopMode ? "Generate & Open in KiCad" : "Generate Schematic"}
              </button>
              <p className="text-xs text-[#5D728F] leading-relaxed">
                {desktopMode
                  ? "Saves directly to Documents/Maverick/KiCad and opens in KiCad."
                  : "Generates a valid KiCad 8 .kicad_sch file ready to download."}
              </p>
            </div>
          </div>

          {/* Preview & BOM */}
          <div className="flex flex-col gap-5 min-w-0">
            {activeKicad ? (
              <>
                <div className="rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-[#1B283F]">
                    <div className="min-w-0">
                      <h3 className="font-display text-base font-semibold text-[#EAF2FB] truncate">
                        {activeKicad.name}
                      </h3>
                      <p className="font-mono text-xs text-[#5D728F]">
                        {activeKicad.filename}
                        {activeKicad.savedPath ? ` · Saved locally` : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleCopy(activeKicad.id, activeKicad.content)}
                        className="min-h-[36px] px-3 rounded-lg bg-[#111A2B] border border-[#243552] text-xs font-medium text-[#EAF2FB] hover:border-[#3B9EFF] inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        {copiedId === activeKicad.id ? (
                          <Check className="w-3.5 h-3.5 text-[#60B8FF]" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 text-[#8EA3BE]" />
                        )}
                        {copiedId === activeKicad.id ? "Copied" : "Copy"}
                      </button>
                      <button
                        type="button"
                        onClick={() => downloadTextFile(activeKicad.filename, activeKicad.content)}
                        className="min-h-[36px] px-3 rounded-lg bg-[#111A2B] border border-[#243552] text-xs font-medium text-[#EAF2FB] hover:border-[#3B9EFF] inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5 text-[#60B8FF]" />
                        Download .kicad_sch
                      </button>
                    </div>
                  </div>
                  <div className="aspect-[560/265] max-h-[310px] w-full bg-[#070D17]">
                    <img
                      src={svgToDataUri(activeKicad.svgPreview)}
                      alt={activeKicad.name}
                      className="w-full h-full object-contain"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
                  <div className="rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] p-5">
                    <h4 className="font-display text-sm font-semibold text-[#EAF2FB] mb-3">
                      Bill of Materials
                    </h4>
                    <div className="divide-y divide-[#1B283F]/75">
                      {activeKicad.parts.map((part, i) => (
                        <div key={`${part.ref}-${i}`} className="py-2 flex items-center justify-between gap-3 text-sm">
                          <span className="font-mono text-[#60B8FF]">{part.ref}</span>
                          <span className="text-[#EAF2FB] flex-1">{part.value}</span>
                          <span className="font-mono text-[11px] text-[#5D728F] truncate max-w-[180px]">
                            {part.footprint.split(":")[1] || part.footprint}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] p-5">
                    <h4 className="font-display text-sm font-semibold text-[#EAF2FB] mb-3">
                      KiCad S-Expression Source
                    </h4>
                    <pre className="max-h-52 overflow-auto quiet-scroll font-mono text-[11px] leading-relaxed text-[#A7BDD8] bg-[#060A12] border border-[#1B283F]/70 rounded-xl p-3">
                      {activeKicad.content}
                    </pre>
                  </div>
                </div>
              </>
            ) : (
              <div className="rounded-2xl bg-[#0A101B]/70 border border-[#1B283F] p-10 text-center flex flex-col items-center justify-center min-h-[300px]">
                <Cpu className="w-8 h-8 text-[#60B8FF]/70 mb-3" />
                <h3 className="font-display text-base font-semibold text-[#EAF2FB]">
                  Ready to draft a KiCad schematic
                </h3>
                <p className="mt-1.5 text-sm text-[#8EA3BE] max-w-md">
                  Pick a template on the left or tell Maverick by voice: “Create a 5V regulator schematic in KiCad.”
                </p>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[340px_minmax(0,1fr)] gap-6 min-h-0 flex-1">
          {/* FreeCAD Controls */}
          <div className="flex flex-col gap-4 rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] p-5 h-fit">
            <div className="space-y-2">
              <label className="text-xs font-medium text-[#8EA3BE]">Part template</label>
              <div className="grid grid-cols-1 gap-1.5">
                {FREECAD_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => {
                      setFreecadTemplate(tpl.id);
                      setDimensions({ ...(DEFAULT_DIMS[tpl.id] || DEFAULT_DIMS.enclosure) });
                      if (tpl.id !== "custom") setFreecadName(tpl.label);
                    }}
                    className={`min-h-[38px] px-3.5 rounded-lg text-left text-sm transition-colors cursor-pointer border ${
                      freecadTemplate === tpl.id
                        ? "bg-[#122238] border-[#3B9EFF]/60 text-[#EAF2FB]"
                        : "bg-transparent border-[#1B283F]/70 text-[#8EA3BE] hover:text-[#EAF2FB] hover:border-[#2B4063]"
                    }`}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="space-y-1.5 text-xs text-[#8EA3BE]">
              <span>Part name</span>
              <input
                type="text"
                value={freecadName}
                onChange={(e) => setFreecadName(e.target.value)}
                placeholder="e.g. NEMA 17 Mount"
                className="w-full min-h-[40px] px-3 rounded-lg bg-[#060A12] border border-[#1B283F] text-sm text-[#EAF2FB] focus:outline-none focus:border-[#3B9EFF]"
              />
            </label>

            {freecadTemplate !== "custom" ? (
              <div className="grid grid-cols-2 gap-3">
                {Object.entries(dimensions).map(([key, value]) => (
                  <label key={key} className="space-y-1 text-xs text-[#8EA3BE]">
                    <span className="capitalize">{key} (mm)</span>
                    <input
                      type="number"
                      step="0.5"
                      min="1"
                      max="500"
                      value={value}
                      onChange={(e) => {
                        const num = parseFloat(e.target.value);
                        if (Number.isFinite(num)) {
                          setDimensions((prev) => ({ ...prev, [key]: num }));
                        }
                      }}
                      className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#060A12] border border-[#1B283F] font-mono tabular-nums text-sm text-[#EAF2FB] focus:outline-none focus:border-[#3B9EFF]"
                    />
                  </label>
                ))}
              </div>
            ) : (
              <label className="space-y-1.5 text-xs text-[#8EA3BE]">
                <span>Describe your 3D part</span>
                <textarea
                  rows={3}
                  value={freecadDesc}
                  onChange={(e) => setFreecadDesc(e.target.value)}
                  placeholder="e.g. 60x40mm sensor mounting plate with 4mm walls and M4 corner holes"
                  className="w-full p-3 rounded-lg bg-[#060A12] border border-[#1B283F] text-sm text-[#EAF2FB] resize-none focus:outline-none focus:border-[#3B9EFF]"
                />
              </label>
            )}

            <div className="flex flex-col gap-2 pt-1">
              <button
                type="button"
                disabled={freecadLoading}
                onClick={() => void generateFreecad(desktopMode)}
                className="min-h-[44px] px-4 rounded-xl bg-[#EAF2FB] text-[#060A12] hover:bg-[#60B8FF] font-medium text-sm inline-flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
              >
                {freecadLoading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Wand2 className="w-4 h-4" />
                )}
                {desktopMode ? "Generate & Open in FreeCAD" : "Generate Macro"}
              </button>
              <p className="text-xs text-[#5D728F] leading-relaxed">
                {desktopMode
                  ? "Saves directly to Documents/Maverick/FreeCAD and opens in FreeCAD."
                  : "Creates a parametric FreeCAD Python macro (.FCMacro) ready to run."}
              </p>
            </div>
          </div>

          {/* FreeCAD Preview & Script */}
          <div className="flex flex-col gap-5 min-w-0">
            {activeFreecad ? (
              <>
                <div className="rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-[#1B283F]">
                    <div className="min-w-0">
                      <h3 className="font-display text-base font-semibold text-[#EAF2FB] truncate">
                        {activeFreecad.name}
                      </h3>
                      <p className="font-mono text-xs text-[#5D728F]">
                        {activeFreecad.filename}
                        {activeFreecad.savedPath ? ` · Saved locally` : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleCopy(activeFreecad.id, activeFreecad.content)}
                        className="min-h-[36px] px-3 rounded-lg bg-[#111A2B] border border-[#243552] text-xs font-medium text-[#EAF2FB] hover:border-[#3B9EFF] inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        {copiedId === activeFreecad.id ? (
                          <Check className="w-3.5 h-3.5 text-[#60B8FF]" />
                        ) : (
                          <Copy className="w-3.5 h-3.5 text-[#8EA3BE]" />
                        )}
                        {copiedId === activeFreecad.id ? "Copied" : "Copy"}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          downloadTextFile(activeFreecad.filename, activeFreecad.content)
                        }
                        className="min-h-[36px] px-3 rounded-lg bg-[#111A2B] border border-[#243552] text-xs font-medium text-[#EAF2FB] hover:border-[#3B9EFF] inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5 text-[#60B8FF]" />
                        Download .FCMacro
                      </button>
                    </div>
                  </div>
                  <div className="aspect-[560/265] max-h-[310px] w-full bg-[#070D17]">
                    <img
                      src={svgToDataUri(activeFreecad.svgPreview)}
                      alt={activeFreecad.name}
                      className="w-full h-full object-contain"
                    />
                  </div>
                </div>

                <div className="rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] p-5">
                  <div className="flex items-center justify-between mb-3">
                    <h4 className="font-display text-sm font-semibold text-[#EAF2FB]">
                      FreeCAD Python Macro
                    </h4>
                    <span className="inline-flex items-center gap-1 text-xs text-[#5D728F]">
                      <ExternalLink className="w-3 h-3" />
                      Macro → Execute inside FreeCAD
                    </span>
                  </div>
                  <pre className="max-h-60 overflow-auto quiet-scroll font-mono text-[11px] leading-relaxed text-[#A7BDD8] bg-[#060A12] border border-[#1B283F]/70 rounded-xl p-3">
                    {activeFreecad.content}
                  </pre>
                </div>
              </>
            ) : (
              <div className="rounded-2xl bg-[#0A101B]/70 border border-[#1B283F] p-10 text-center flex flex-col items-center justify-center min-h-[300px]">
                <Box className="w-8 h-8 text-[#60B8FF]/70 mb-3" />
                <h3 className="font-display text-base font-semibold text-[#EAF2FB]">
                  Ready to build a FreeCAD part
                </h3>
                <p className="mt-1.5 text-sm text-[#8EA3BE] max-w-md">
                  Set your millimeter dimensions on the left or tell Maverick by voice: “Make an electronics enclosure macro in FreeCAD.”
                </p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
