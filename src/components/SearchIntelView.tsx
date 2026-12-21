import { useState } from "react";
import { ExternalLink, Globe, Loader2, Search } from "lucide-react";
import { authFetch } from "../lib/auth";
import type { SearchEntry } from "../types";

interface SearchIntelViewProps {
  entries: SearchEntry[];
  onNewSearch: (entry: SearchEntry) => void;
}

const SUGGESTED_QUERIES = [
  "LM7805 maximum input voltage and dropout",
  "ESP32-S3 pinout SPI pins",
  "KiCad 8 latest release notes",
  "FreeCAD 1.0 Python Part.makeBox docs",
];

export function SearchIntelView({ entries, onNewSearch }: SearchIntelViewProps) {
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runSearch = async (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    setError(null);
    setLoading(true);
    try {
      const res = await authFetch("/api/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: clean }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Search failed.");
      onNewSearch(data as SearchEntry);
      setQuery("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not complete web search.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="h-full min-h-0 flex flex-col gap-5 px-5 lg:px-8 py-5 overflow-y-auto quiet-scroll">
      <div className="border-b border-[#1B283F] pb-4 shrink-0">
        <h2 className="font-display text-xl font-semibold text-[#EAF2FB] tracking-tight">
          Web Search &amp; Intel
        </h2>
        <p className="mt-0.5 text-sm text-[#8EA3BE]">
          Live Google Search answers with cited web sources. Voice searches triggered by Maverick appear here too.
        </p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch(query);
        }}
        className="flex flex-col sm:flex-row gap-3 shrink-0"
      >
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-[#5D728F] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search datasheets, news, prices, specs, or docs…"
            className="w-full min-h-[46px] pl-10 pr-4 rounded-xl bg-[#0A101B] border border-[#1B283F] text-sm text-[#EAF2FB] placeholder:text-[#5D728F] focus:outline-none focus:border-[#3B9EFF]"
          />
        </div>
        <button
          type="submit"
          disabled={loading || !query.trim()}
          className="min-h-[46px] px-6 rounded-xl bg-[#EAF2FB] text-[#060A12] hover:bg-[#60B8FF] font-medium text-sm inline-flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
        >
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Globe className="w-4 h-4" />}
          Search web
        </button>
      </form>

      <div className="flex flex-wrap gap-2 text-xs">
        {SUGGESTED_QUERIES.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => void runSearch(q)}
            className="min-h-[34px] px-3 rounded-lg bg-[#0A101B] border border-[#1B283F] text-[#8EA3BE] hover:text-[#EAF2FB] hover:border-[#3B9EFF]/60 transition-colors cursor-pointer"
          >
            {q}
          </button>
        ))}
      </div>

      {error && (
        <p className="text-sm text-[#F0A097] bg-[#24161A] border border-[#5B2F2F] rounded-xl px-4 py-2.5">
          {error}
        </p>
      )}

      {entries.length === 0 ? (
        <div className="rounded-2xl bg-[#0A101B]/70 border border-[#1B283F] p-10 text-center flex flex-col items-center justify-center min-h-[260px]">
          <Globe className="w-8 h-8 text-[#60B8FF]/70 mb-3" />
          <h3 className="font-display text-base font-semibold text-[#EAF2FB]">
            Ask anything current
          </h3>
          <p className="mt-1.5 text-sm text-[#8EA3BE] max-w-md">
            Type a question above or ask Maverick by voice: “Search the web for the latest ESP32-S3 datasheet specs.”
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {entries.map((entry, idx) => (
            <article
              key={`${entry.timestamp}-${idx}`}
              className="rounded-2xl bg-[#0A101B]/90 border border-[#1B283F] p-5 space-y-3"
            >
              <div className="flex items-start justify-between gap-4">
                <h3 className="font-display text-base font-semibold text-[#EAF2FB]">
                  {entry.query}
                </h3>
                <span className="font-mono tabular-nums text-[11px] text-[#5D728F] shrink-0">
                  {new Date(entry.timestamp).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              </div>
              <p className="text-sm text-[#C8D6E8] leading-relaxed whitespace-pre-wrap">
                {entry.answer}
              </p>
              {entry.sources.length > 0 && (
                <div className="flex flex-wrap gap-3 pt-2 border-t border-[#1B283F]/75">
                  {entry.sources.map((src) => (
                    <a
                      key={src.url}
                      href={src.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 text-xs text-[#7EC8FF] hover:text-[#EAF2FB] underline underline-offset-4 transition-colors"
                    >
                      {src.title}
                      <ExternalLink className="w-3 h-3 shrink-0" />
                    </a>
                  ))}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
