import fs from "fs";
import os from "os";
import path from "path";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MIN_PDF_BYTES = 2048;

export interface ResolvedPdf {
  ok: boolean;
  partName: string;
  sourceUrl: string;
  sourceHost: string;
  localPath?: string;
  sizeBytes?: number;
  method: "direct" | "canonical" | "bing" | "page_scrape" | "search_fallback";
  fallbackSearchUrl: string;
  message: string;
}

export interface ResolvedYouTubeVideo {
  ok: boolean;
  videoId?: string;
  title?: string;
  url: string;
  isDirectVideo: boolean;
}

const CANONICAL_ALIASES: Record<string, string[]> = {
  "7805": ["https://www.ti.com/lit/ds/symlink/lm340.pdf"],
  lm7805: ["https://www.ti.com/lit/ds/symlink/lm340.pdf"],
  "7812": ["https://www.ti.com/lit/ds/symlink/lm340.pdf"],
  lm7812: ["https://www.ti.com/lit/ds/symlink/lm340.pdf"],
  "7815": ["https://www.ti.com/lit/ds/symlink/lm340.pdf"],
  lm7815: ["https://www.ti.com/lit/ds/symlink/lm340.pdf"],
  "555": ["https://www.ti.com/lit/ds/symlink/ne555.pdf"],
  "555timer": ["https://www.ti.com/lit/ds/symlink/ne555.pdf"],
  "2n2222": [
    "https://www.onsemi.com/pdf/datasheet/p2n2222a-d.pdf",
    "https://www.mouser.com/datasheet/2/308/P2N2222A-D-1111579.pdf",
  ],
  "2n2222a": [
    "https://www.onsemi.com/pdf/datasheet/p2n2222a-d.pdf",
    "https://www.mouser.com/datasheet/2/308/P2N2222A-D-1111579.pdf",
  ],
  bc547: ["https://www.onsemi.com/pdf/datasheet/bc546-d.pdf"],
  bc548: ["https://www.onsemi.com/pdf/datasheet/bc546-d.pdf"],
  bc557: ["https://www.onsemi.com/pdf/datasheet/bc556bta-d.pdf"],
  "1n4007": ["https://www.onsemi.com/pdf/datasheet/1n4001-d.pdf"],
  "1n4148": ["https://www.onsemi.com/pdf/datasheet/1n4148-d.pdf"],
  "1n5819": ["https://www.onsemi.com/pdf/datasheet/1n5819-d.pdf"],
  esp32: [
    "https://www.espressif.com/sites/default/files/documentation/esp32_datasheet_en.pdf",
  ],
  "esp32-s3": [
    "https://www.espressif.com/sites/default/files/documentation/esp32-s3_datasheet_en.pdf",
  ],
  "esp32-c3": [
    "https://www.espressif.com/sites/default/files/documentation/esp32-c3_datasheet_en.pdf",
  ],
  esp8266: [
    "https://www.espressif.com/sites/default/files/documentation/0a-esp8266ex_datasheet_en.pdf",
  ],
  atmega328p: [
    "https://ww1.microchip.com/downloads/en/DeviceDoc/ATmega48A-PA-88A-PA-168A-PA-328-P-DS-DS40002061B.pdf",
  ],
  irfz44n: [
    "https://www.infineon.com/dgdl/Infineon-IRFZ44N-DataSheet-v01_01-EN.pdf?fileId=5546d462533600a40153563b3a9f220d",
  ],
  tip122: ["https://www.onsemi.com/pdf/datasheet/tip120-d.pdf"],
  uln2003: ["https://www.ti.com/lit/ds/symlink/uln2003a.pdf"],
  uln2003a: ["https://www.ti.com/lit/ds/symlink/uln2003a.pdf"],
  l293d: ["https://www.ti.com/lit/ds/symlink/l293d.pdf"],
  l298n: ["https://www.st.com/resource/en/datasheet/l298.pdf"],
  max232: ["https://www.ti.com/lit/ds/symlink/max232.pdf"],
  lm317: ["https://www.ti.com/lit/ds/symlink/lm317.pdf"],
  lm339: ["https://www.ti.com/lit/ds/symlink/lm339.pdf"],
  lm358: ["https://www.ti.com/lit/ds/symlink/lm358.pdf"],
  lm324: ["https://www.ti.com/lit/ds/symlink/lm324.pdf"],
  lm393: ["https://www.ti.com/lit/ds/symlink/lm393.pdf"],
  lm386: ["https://www.ti.com/lit/ds/symlink/lm386.pdf"],
  lm741: ["https://www.ti.com/lit/ds/symlink/lm741.pdf"],
  tl072: ["https://www.ti.com/lit/ds/symlink/tl072.pdf"],
  tl431: ["https://www.ti.com/lit/ds/symlink/tl431.pdf"],
  cd4017: ["https://www.ti.com/lit/ds/symlink/cd4017b.pdf"],
  cd4017b: ["https://www.ti.com/lit/ds/symlink/cd4017b.pdf"],
  sn74hc595: ["https://www.ti.com/lit/ds/symlink/sn74hc595.pdf"],
  "74hc595": ["https://www.ti.com/lit/ds/symlink/sn74hc595.pdf"],
  mpu6050: [
    "https://invensense.tdk.com/wp-content/uploads/2015/02/MPU-6000-Datasheet1.pdf",
  ],
};

function sanitizePublicHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.endsWith(".local")
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeFilename(raw: string): string {
  const cleaned = raw
    .replace(/\b(filetype\s*:\s*pdf|datasheet|pdf|manual|of|the|for|find|open|pull|up|view)\b/gi, " ")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return cleaned || "document";
}

function extractPartToken(query: string): string | null {
  const cleaned = query
    .replace(/\b(filetype\s*:\s*pdf|datasheet|pdf|manual|schematic|pinout|for|the|of|a|an|view|open|pull|up|find|get|show|me)\b/gi, " ")
    .trim();
  const match = cleaned.match(/\b([a-z]{0,4}\d{2,5}[a-z0-9-]*)\b/i);
  if (match) return match[1].toLowerCase();
  const single = cleaned.split(/\s+/).filter(Boolean);
  if (single.length === 1 && /^[a-z0-9-]{3,16}$/i.test(single[0])) {
    return single[0].toLowerCase();
  }
  return null;
}

function buildCanonicalCandidates(query: string): string[] {
  const out: string[] = [];
  const pushUnique = (u: string) => {
    const safe = sanitizePublicHttpUrl(u);
    if (safe && !out.includes(safe)) out.push(safe);
  };

  const part = extractPartToken(query);
  const compact = query.toLowerCase().replace(/[^a-z0-9-]/g, "");

  for (const key of [part, compact]) {
    if (key && CANONICAL_ALIASES[key]) {
      for (const u of CANONICAL_ALIASES[key]) pushUnique(u);
    }
  }

  if (part && part.length >= 3) {
    const plain = part.replace(/-/g, "");
    pushUnique(`https://www.ti.com/lit/ds/symlink/${part}.pdf`);
    if (plain !== part) {
      pushUnique(`https://www.ti.com/lit/ds/symlink/${plain}.pdf`);
    }
    pushUnique(`https://www.st.com/resource/en/datasheet/${part}.pdf`);
    pushUnique(`https://www.onsemi.com/pdf/datasheet/${part}-d.pdf`);
    if (part.startsWith("esp")) {
      pushUnique(
        `https://www.espressif.com/sites/default/files/documentation/${part}_datasheet_en.pdf`
      );
    }
  }

  return out;
}

function decodeBingLinks(html: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const safe = sanitizePublicHttpUrl(raw);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      urls.push(safe);
    }
  };

  for (const m of html.matchAll(/u=a1([A-Za-z0-9_-]+)/g)) {
    try {
      const decoded = Buffer.from(m[1], "base64url").toString("utf8");
      if (/^https?:\/\//i.test(decoded)) add(decoded);
    } catch {
      // Ignore malformed redirect tokens.
    }
  }

  for (const m of html.matchAll(/href="(https?:\/\/[^"]+\.pdf(?:\?[^"]*)?)"/gi)) {
    add(m[1].replace(/&amp;/g, "&"));
  }

  return urls;
}

function rankPdfCandidate(url: string): number {
  const lower = url.toLowerCase();
  if (/ti\.com|st\.com|onsemi\.com|microchip\.com|analog\.com|nxp\.com|infineon\.com|espressif\.com|tdk\.com/.test(lower)) {
    return 100;
  }
  if (/mouser\.com|digikey\.com|farnell\.com|rs-online\.com|sparkfun\.com|adafruit\.com|arduino\.cc/.test(lower)) {
    return 80;
  }
  if (/datasheet|alldatasheet|octopart|archive\.org/.test(lower)) {
    return 60;
  }
  return 40;
}

async function fetchWithTimeout(url: string, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/pdf,text/html;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function downloadAndVerifyPdf(
  candidateUrl: string,
  targetStem: string,
  saveToDisk: boolean
): Promise<{ ok: boolean; finalUrl: string; localPath?: string; sizeBytes?: number }> {
  const safe = sanitizePublicHttpUrl(candidateUrl);
  if (!safe) return { ok: false, finalUrl: candidateUrl };

  try {
    const res = await fetchWithTimeout(safe, 9000);
    if (!res.ok) return { ok: false, finalUrl: res.url || safe };

    const contentLength = Number(res.headers.get("content-length") || "0");
    if (contentLength > MAX_PDF_BYTES) {
      return { ok: false, finalUrl: res.url || safe };
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < MIN_PDF_BYTES || buf.length > MAX_PDF_BYTES) {
      return { ok: false, finalUrl: res.url || safe };
    }

    const header = buf.subarray(0, 5).toString("ascii");
    if (header !== "%PDF-") {
      return { ok: false, finalUrl: res.url || safe };
    }

    let localPath: string | undefined;
    if (saveToDisk) {
      try {
        const pdfDir = path.join(os.homedir(), "Documents", "Maverick", "PDFs");
        fs.mkdirSync(pdfDir, { recursive: true });
        const filename = `${sanitizeFilename(targetStem)}_datasheet.pdf`;
        localPath = path.join(pdfDir, filename);
        fs.writeFileSync(localPath, buf);
      } catch {
        localPath = undefined;
      }
    }

    return {
      ok: true,
      finalUrl: res.url || safe,
      localPath,
      sizeBytes: buf.length,
    };
  } catch {
    return { ok: false, finalUrl: safe };
  }
}

async function findBingPdfCandidates(query: string): Promise<{ pdfs: string[]; pages: string[] }> {
  const q = /\bpdf\b/i.test(query)
    ? query.replace(/\bpdf\b/gi, "").trim() + " filetype:pdf"
    : `${query.trim()} datasheet filetype:pdf`;
  try {
    const res = await fetchWithTimeout(
      `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en`,
      7000
    );
    if (!res.ok) return { pdfs: [], pages: [] };
    const html = await res.text();
    const all = decodeBingLinks(html);
    const pdfs = all
      .filter((u) => /\.pdf(\?|$)/i.test(u))
      .sort((a, b) => rankPdfCandidate(b) - rankPdfCandidate(a));
    const pages = all
      .filter((u) => !/\.pdf(\?|$)/i.test(u) && !/bing\.com|microsoft\.com|amazon\./i.test(u))
      .slice(0, 4);
    return { pdfs: pdfs.slice(0, 6), pages };
  } catch {
    return { pdfs: [], pages: [] };
  }
}

async function scrapePdfLinksFromPage(pageUrl: string): Promise<string[]> {
  const safe = sanitizePublicHttpUrl(pageUrl);
  if (!safe) return [];
  try {
    const res = await fetchWithTimeout(safe, 6000);
    if (!res.ok) return [];
    const ct = res.headers.get("content-type") || "";
    if (!/text\/html/i.test(ct)) return [];
    const html = await res.text();
    const found: string[] = [];
    const seen = new Set<string>();
    for (const m of html.matchAll(/href=["']([^"']+\.pdf(?:\?[^"']*)?)["']/gi)) {
      try {
        const resolved = new URL(m[1].replace(/&amp;/g, "&"), safe).toString();
        const checked = sanitizePublicHttpUrl(resolved);
        if (checked && !seen.has(checked)) {
          seen.add(checked);
          found.push(checked);
        }
      } catch {
        // Skip malformed href.
      }
    }
    return found.sort((a, b) => rankPdfCandidate(b) - rankPdfCandidate(a)).slice(0, 4);
  } catch {
    return [];
  }
}

export async function resolveAndDownloadPdf(
  query: string,
  options: { directUrl?: string; saveToDisk?: boolean } = {}
): Promise<ResolvedPdf> {
  const cleanQuery = query.trim().replace(/\bfiletype\s*:\s*pdf\b/gi, "").trim();
  const partName = (extractPartToken(cleanQuery) || cleanQuery || "document").toUpperCase();
  const fallbackTerms = /\bdatasheet|manual|guide\b/i.test(cleanQuery)
    ? `${cleanQuery} filetype:pdf`
    : `${cleanQuery} datasheet filetype:pdf`;
  const fallbackSearchUrl = `https://www.google.com/search?q=${encodeURIComponent(fallbackTerms)}`;
  const saveToDisk = Boolean(options.saveToDisk);

  // 1. Direct PDF URL provided explicitly
  if (options.directUrl) {
    const direct = await downloadAndVerifyPdf(options.directUrl, partName, saveToDisk);
    if (direct.ok) {
      return {
        ok: true,
        partName,
        sourceUrl: direct.finalUrl,
        sourceHost: new URL(direct.finalUrl).hostname.replace(/^www\./i, ""),
        localPath: direct.localPath,
        sizeBytes: direct.sizeBytes,
        method: "direct",
        fallbackSearchUrl,
        message: `Downloaded ${partName} PDF (${Math.round((direct.sizeBytes || 0) / 1024)} KB).`,
      };
    }
  }

  // 2. Fast canonical manufacturer PDF lookup (TI, ST, ON Semi, Espressif, Microchip, etc.)
  const canonicals = buildCanonicalCandidates(cleanQuery);
  for (const url of canonicals) {
    const checked = await downloadAndVerifyPdf(url, partName, saveToDisk);
    if (checked.ok) {
      return {
        ok: true,
        partName,
        sourceUrl: checked.finalUrl,
        sourceHost: new URL(checked.finalUrl).hostname.replace(/^www\./i, ""),
        localPath: checked.localPath,
        sizeBytes: checked.sizeBytes,
        method: "canonical",
        fallbackSearchUrl,
        message: `Verified ${partName} PDF from ${new URL(checked.finalUrl).hostname.replace(/^www\./i, "")} (${Math.round((checked.sizeBytes || 0) / 1024)} KB).`,
      };
    }
  }

  // 3. Bing live PDF search + decode direct .pdf links
  const bing = await findBingPdfCandidates(cleanQuery);
  for (const url of bing.pdfs) {
    const checked = await downloadAndVerifyPdf(url, partName, saveToDisk);
    if (checked.ok) {
      return {
        ok: true,
        partName,
        sourceUrl: checked.finalUrl,
        sourceHost: new URL(checked.finalUrl).hostname.replace(/^www\./i, ""),
        localPath: checked.localPath,
        sizeBytes: checked.sizeBytes,
        method: "bing",
        fallbackSearchUrl,
        message: `Found and verified ${partName} PDF from ${new URL(checked.finalUrl).hostname.replace(/^www\./i, "")} (${Math.round((checked.sizeBytes || 0) / 1024)} KB).`,
      };
    }
  }

  // 4. Scrape top non-PDF datasheet/product pages for embedded .pdf links
  for (const page of bing.pages) {
    const pdfLinks = await scrapePdfLinksFromPage(page);
    for (const url of pdfLinks) {
      const checked = await downloadAndVerifyPdf(url, partName, saveToDisk);
      if (checked.ok) {
        return {
          ok: true,
          partName,
          sourceUrl: checked.finalUrl,
          sourceHost: new URL(checked.finalUrl).hostname.replace(/^www\./i, ""),
          localPath: checked.localPath,
          sizeBytes: checked.sizeBytes,
          method: "page_scrape",
          fallbackSearchUrl,
          message: `Found ${partName} PDF on ${new URL(checked.finalUrl).hostname.replace(/^www\./i, "")} (${Math.round((checked.sizeBytes || 0) / 1024)} KB).`,
        };
      }
    }
  }

  return {
    ok: false,
    partName,
    sourceUrl: fallbackSearchUrl,
    sourceHost: "google.com",
    method: "search_fallback",
    fallbackSearchUrl,
    message: `Could not verify a direct PDF file for ${cleanQuery}; opening Google PDF search instead.`,
  };
}

function decodeJsonEscaped(raw: string): string {
  try {
    return JSON.parse(`"${raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`) as string;
  } catch {
    return raw.replace(/\\u0026/g, "&").replace(/\\"/g, '"');
  }
}

export async function resolveYouTubeVideo(query: string): Promise<ResolvedYouTubeVideo> {
  const cleanQuery = query.trim();
  const fallbackUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQuery)}`;
  if (!cleanQuery) {
    return { ok: false, url: "https://www.youtube.com", isDirectVideo: false };
  }

  try {
    const res = await fetchWithTimeout(fallbackUrl, 8000);
    if (!res.ok) {
      return { ok: false, url: fallbackUrl, isDirectVideo: false };
    }
    const html = await res.text();
    const idMatch = html.match(/"videoRenderer":\{"videoId":"([a-zA-Z0-9_-]{11})"/);
    if (!idMatch) {
      return { ok: false, url: fallbackUrl, isDirectVideo: false };
    }

    const videoId = idMatch[1];
    let title: string | undefined;
    const afterIdx = idMatch.index ?? 0;
    const snippet = html.slice(afterIdx, afterIdx + 1200);
    const titleMatch = snippet.match(/"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/);
    if (titleMatch) {
      title = decodeJsonEscaped(titleMatch[1]).slice(0, 80);
    }

    return {
      ok: true,
      videoId,
      title: title || cleanQuery,
      url: `https://www.youtube.com/watch?v=${videoId}&autoplay=1`,
      isDirectVideo: true,
    };
  } catch {
    return { ok: false, url: fallbackUrl, isDirectVideo: false };
  }
}
