import os from "node:os";
import type { GoogleGenAI } from "@google/genai";

export interface WeatherResult {
  location: string;
  country?: string;
  timezone?: string;
  temperatureC: number;
  feelsLikeC: number;
  humidity: number;
  windKmh: number;
  condition: string;
  isDay: boolean;
  highC: number;
  lowC: number;
  hourly: Array<{ time: string; tempC: number; condition: string }>;
  updatedAt: number;
}

export interface SearchSource {
  title: string;
  url: string;
}

export interface SearchResult {
  query: string;
  answer: string;
  sources: SearchSource[];
  timestamp: number;
}

export interface SystemStatus {
  hostname: string;
  platform: string;
  arch: string;
  osRelease: string;
  cpuModel: string;
  cpuCores: number;
  loadAvg1m: number;
  memoryTotalGb: number;
  memoryUsedGb: number;
  memoryPercent: number;
  uptimeSeconds: number;
  timestamp: number;
}

export interface HardwareCommandInput {
  url: string;
  method?: "GET" | "POST";
  body?: string;
}

export interface HardwareCommandResult {
  ok: boolean;
  executed: boolean;
  status?: number;
  message: string;
  responsePreview?: string;
}

function weatherCodeToLabel(code: number): string {
  if (code === 0) return "Clear sky";
  if (code === 1) return "Mainly clear";
  if (code === 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Foggy";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67) return "Rain";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 80 && code <= 82) return "Rain showers";
  if (code === 85 || code === 86) return "Snow showers";
  if (code >= 95) return "Thunderstorm";
  return "Variable";
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 8000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Request failed (${res.status})`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function getLiveWeather(cityInput?: string): Promise<WeatherResult> {
  const queryCity = (cityInput || "Durban").trim().slice(0, 80);

  const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(
    queryCity
  )}&count=1&language=en&format=json`;
  const geo = (await fetchJsonWithTimeout(geoUrl)) as {
    results?: Array<{
      name: string;
      country?: string;
      admin1?: string;
      latitude: number;
      longitude: number;
    }>;
  };

  const place = geo.results?.[0];
  if (!place) {
    throw new Error(`Could not find weather location "${queryCity}".`);
  }

  const forecastUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
    `&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m` +
    `&hourly=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min` +
    `&timezone=auto&forecast_days=1`;

  const data = (await fetchJsonWithTimeout(forecastUrl)) as {
    current?: {
      temperature_2m: number;
      relative_humidity_2m: number;
      apparent_temperature: number;
      is_day: number;
      weather_code: number;
      wind_speed_10m: number;
    };
    daily?: {
      temperature_2m_max?: number[];
      temperature_2m_min?: number[];
    };
    hourly?: {
      time?: string[];
      temperature_2m?: number[];
      weather_code?: number[];
    };
    utc_offset_seconds?: number;
    timezone?: string;
  };

  if (!data.current) {
    throw new Error("Weather forecast data was unavailable.");
  }

  const nowHourIndex = (() => {
    const times = data.hourly?.time ?? [];
    if (times.length === 0) return 0;
    const targetMs = Date.now() + (data.utc_offset_seconds ?? 0) * 1000;
    const isoPrefix = new Date(targetMs).toISOString().slice(0, 13);
    const idx = times.findIndex((t) => t.startsWith(isoPrefix));
    return idx >= 0 ? idx : 0;
  })();

  const hourly: Array<{ time: string; tempC: number; condition: string }> = [];
  const times = data.hourly?.time ?? [];
  const temps = data.hourly?.temperature_2m ?? [];
  const codes = data.hourly?.weather_code ?? [];
  for (let i = nowHourIndex; i < Math.min(times.length, nowHourIndex + 5); i++) {
    const rawTime = times[i] || "";
    const hhmm = rawTime.includes("T") ? rawTime.split("T")[1].slice(0, 5) : rawTime;
    hourly.push({
      time: hhmm,
      tempC: Math.round((temps[i] ?? data.current.temperature_2m) * 10) / 10,
      condition: weatherCodeToLabel(codes[i] ?? data.current.weather_code),
    });
  }

  const label = place.admin1 ? `${place.name}, ${place.admin1}` : place.name;

  return {
    location: label,
    country: place.country,
    timezone: data.timezone || "Africa/Johannesburg",
    temperatureC: Math.round(data.current.temperature_2m * 10) / 10,
    feelsLikeC: Math.round(data.current.apparent_temperature * 10) / 10,
    humidity: Math.round(data.current.relative_humidity_2m),
    windKmh: Math.round(data.current.wind_speed_10m),
    condition: weatherCodeToLabel(data.current.weather_code),
    isDay: data.current.is_day === 1,
    highC: Math.round((data.daily?.temperature_2m_max?.[0] ?? data.current.temperature_2m) * 10) / 10,
    lowC: Math.round((data.daily?.temperature_2m_min?.[0] ?? data.current.temperature_2m) * 10) / 10,
    hourly,
    updatedAt: Date.now(),
  };
}

export async function runLiveWebSearch(
  ai: GoogleGenAI,
  queryInput: string
): Promise<SearchResult> {
  const query = queryInput.trim().slice(0, 300);
  if (!query) {
    throw new Error("Please provide a search query.");
  }
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured on the server.");
  }

  let interaction;
  try {
    interaction = await ai.interactions.create({
      model: "gemini-helium",
      input: `Answer concisely and factually in 2 to 4 clear sentences with exact figures or dates when relevant. Query: ${query}`,
      tools: [{ type: "google_search" }],
      store: false,
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    if (/429|RESOURCE_EXHAUSTED|quota/i.test(raw)) {
      throw new Error(
        "Gemini Search quota reached right now. Ask me to open the search in Google Chrome instead."
      );
    }
    throw err;
  }

  const seenUrls = new Set<string>();
  const sources: SearchSource[] = [];
  for (const step of interaction.steps ?? []) {
    if (step.type === "model_output") {
      for (const block of step.content ?? []) {
        if (block.type === "text") {
          for (const ann of block.annotations ?? []) {
            if (
              ann.type === "url_citation" &&
              typeof ann.url === "string" &&
              (ann.url.startsWith("https://") || ann.url.startsWith("http://")) &&
              !seenUrls.has(ann.url)
            ) {
              seenUrls.add(ann.url);
              sources.push({
                url: ann.url,
                title: ann.title || new URL(ann.url).hostname,
              });
            }
          }
        }
      }
    }
  }

  return {
    query,
    answer: (interaction.output_text || "No search summary was returned.").trim(),
    sources: sources.slice(0, 6),
    timestamp: Date.now(),
  };
}

export function getHostSystemStatus(): SystemStatus {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const cpus = os.cpus();
  const load = os.loadavg()[0] || 0;

  return {
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    osRelease: os.release(),
    cpuModel: cpus[0]?.model?.trim() || "CPU",
    cpuCores: cpus.length || 1,
    loadAvg1m: Math.round(load * 100) / 100,
    memoryTotalGb: Math.round((totalBytes / 1024 ** 3) * 10) / 10,
    memoryUsedGb: Math.round((usedBytes / 1024 ** 3) * 10) / 10,
    memoryPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
    uptimeSeconds: Math.floor(os.uptime()),
    timestamp: Date.now(),
  };
}

function isAllowedLanHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (
    h === "169.254.169.254" ||
    h === "metadata.google.internal" ||
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1"
  ) {
    return false;
  }
  if (h.endsWith(".local") || h.endsWith(".lan")) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const match172 = h.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (match172) {
    const octet = Number(match172[1]);
    return octet >= 16 && octet <= 31;
  }
  return false;
}

export async function triggerLocalHardware(
  input: HardwareCommandInput,
  desktopMode: boolean
): Promise<HardwareCommandResult> {
  let parsed: URL;
  try {
    parsed = new URL(input.url.trim());
  } catch {
    return {
      ok: false,
      executed: false,
      message: "Invalid hardware device URL.",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      executed: false,
      message: "Hardware URLs must use http:// or https://.",
    };
  }

  if (!isAllowedLanHost(parsed.hostname)) {
    return {
      ok: false,
      executed: false,
      message:
        "For safety, local hardware requests only allow private LAN addresses (192.168.x.x, 10.x.x.x, 172.16–31.x.x, or .local).",
    };
  }

  if (!desktopMode) {
    return {
      ok: false,
      executed: false,
      message: `Preview mode cannot reach your local network device (${parsed.hostname}). Run Maverick Desktop on your PC to trigger it.`,
    };
  }

  const method = input.method === "POST" ? "POST" : "GET";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(parsed.toString(), {
      method,
      headers: method === "POST" && input.body ? { "Content-Type": "application/json" } : undefined,
      body: method === "POST" && input.body ? input.body : undefined,
      signal: controller.signal,
    });
    const text = (await res.text()).slice(0, 240);
    return {
      ok: res.ok,
      executed: true,
      status: res.status,
      message: res.ok
        ? `Sent ${method} to ${parsed.hostname} (HTTP ${res.status}).`
        : `Device ${parsed.hostname} responded with HTTP ${res.status}.`,
      responsePreview: text,
    };
  } catch (err) {
    return {
      ok: false,
      executed: true,
      message: `Could not reach ${parsed.hostname}: ${
        err instanceof Error ? err.message : "network error"
      }.`,
    };
  } finally {
    clearTimeout(timer);
  }
}
