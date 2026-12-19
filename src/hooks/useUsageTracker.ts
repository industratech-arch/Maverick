import { useCallback, useEffect, useState } from "react";
import type { TurnUsage, UsageRates, UsageTotals } from "../types";

const STORAGE_KEY = "maverick_usage_v1";

const DEFAULT_RATES: UsageRates = {
  inputPerMillion: 0.5,
  outputPerMillion: 2.0,
};

const EMPTY_TOTALS: UsageTotals = {
  promptTokens: 0,
  responseTokens: 0,
  thoughtsTokens: 0,
  totalTokens: 0,
  audioInputTokens: 0,
  audioOutputTokens: 0,
  textInputTokens: 0,
  textOutputTokens: 0,
  turns: 0,
};

interface StoredUsage {
  dayKey: string;
  today: UsageTotals;
  allTime: UsageTotals;
  rates: UsageRates;
}

function getLocalDayKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function sanitizeNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function sanitizeTotals(raw: unknown): UsageTotals {
  if (!raw || typeof raw !== "object") return { ...EMPTY_TOTALS };
  const r = raw as Partial<UsageTotals>;
  return {
    promptTokens: sanitizeNumber(r.promptTokens),
    responseTokens: sanitizeNumber(r.responseTokens),
    thoughtsTokens: sanitizeNumber(r.thoughtsTokens),
    totalTokens: sanitizeNumber(r.totalTokens),
    audioInputTokens: sanitizeNumber(r.audioInputTokens),
    audioOutputTokens: sanitizeNumber(r.audioOutputTokens),
    textInputTokens: sanitizeNumber(r.textInputTokens),
    textOutputTokens: sanitizeNumber(r.textOutputTokens),
    turns: sanitizeNumber(r.turns),
  };
}

function sanitizeRates(raw: unknown): UsageRates {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_RATES };
  const r = raw as Partial<UsageRates>;
  return {
    inputPerMillion: sanitizeNumber(
      r.inputPerMillion,
      DEFAULT_RATES.inputPerMillion
    ),
    outputPerMillion: sanitizeNumber(
      r.outputPerMillion,
      DEFAULT_RATES.outputPerMillion
    ),
  };
}

function loadStoredUsage(): StoredUsage {
  const todayKey = getLocalDayKey();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        dayKey: todayKey,
        today: { ...EMPTY_TOTALS },
        allTime: { ...EMPTY_TOTALS },
        rates: { ...DEFAULT_RATES },
      };
    }
    const parsed = JSON.parse(raw) as Partial<StoredUsage>;
    return {
      dayKey: todayKey,
      today:
        parsed.dayKey === todayKey
          ? sanitizeTotals(parsed.today)
          : { ...EMPTY_TOTALS },
      allTime: sanitizeTotals(parsed.allTime),
      rates: sanitizeRates(parsed.rates),
    };
  } catch {
    return {
      dayKey: todayKey,
      today: { ...EMPTY_TOTALS },
      allTime: { ...EMPTY_TOTALS },
      rates: { ...DEFAULT_RATES },
    };
  }
}

function addTurn(totals: UsageTotals, turn: TurnUsage): UsageTotals {
  return {
    promptTokens: totals.promptTokens + sanitizeNumber(turn.promptTokens),
    responseTokens: totals.responseTokens + sanitizeNumber(turn.responseTokens),
    thoughtsTokens: totals.thoughtsTokens + sanitizeNumber(turn.thoughtsTokens),
    totalTokens: totals.totalTokens + sanitizeNumber(turn.totalTokens),
    audioInputTokens:
      totals.audioInputTokens + sanitizeNumber(turn.audioInputTokens),
    audioOutputTokens:
      totals.audioOutputTokens + sanitizeNumber(turn.audioOutputTokens),
    textInputTokens:
      totals.textInputTokens + sanitizeNumber(turn.textInputTokens),
    textOutputTokens:
      totals.textOutputTokens + sanitizeNumber(turn.textOutputTokens),
    turns: totals.turns + 1,
  };
}

export function useUsageTracker() {
  const [sessionTotals, setSessionTotals] = useState<UsageTotals>({
    ...EMPTY_TOTALS,
  });
  const [stored, setStored] = useState<StoredUsage>(() => loadStoredUsage());

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    } catch {
      // Ignore storage quota errors in restricted environments.
    }
  }, [stored]);

  const recordUsage = useCallback((turn: TurnUsage) => {
    setSessionTotals((prev) => addTurn(prev, turn));
    const currentDay = getLocalDayKey();
    setStored((prev) => {
      const baseToday =
        prev.dayKey === currentDay ? prev.today : { ...EMPTY_TOTALS };
      return {
        ...prev,
        dayKey: currentDay,
        today: addTurn(baseToday, turn),
        allTime: addTurn(prev.allTime, turn),
      };
    });
  }, []);

  const updateRates = useCallback((next: Partial<UsageRates>) => {
    setStored((prev) => ({
      ...prev,
      rates: {
        inputPerMillion:
          next.inputPerMillion !== undefined
            ? sanitizeNumber(next.inputPerMillion, prev.rates.inputPerMillion)
            : prev.rates.inputPerMillion,
        outputPerMillion:
          next.outputPerMillion !== undefined
            ? sanitizeNumber(next.outputPerMillion, prev.rates.outputPerMillion)
            : prev.rates.outputPerMillion,
      },
    }));
  }, []);

  const resetUsage = useCallback(() => {
    const todayKey = getLocalDayKey();
    setSessionTotals({ ...EMPTY_TOTALS });
    setStored((prev) => ({
      dayKey: todayKey,
      today: { ...EMPTY_TOTALS },
      allTime: { ...EMPTY_TOTALS },
      rates: prev.rates,
    }));
  }, []);

  const estimateCost = useCallback(
    (totals: UsageTotals): number => {
      const inputCost =
        (totals.promptTokens / 1_000_000) * stored.rates.inputPerMillion;
      const outputTokens = totals.responseTokens + totals.thoughtsTokens;
      const outputCost =
        (outputTokens / 1_000_000) * stored.rates.outputPerMillion;
      return inputCost + outputCost;
    },
    [stored.rates.inputPerMillion, stored.rates.outputPerMillion]
  );

  const currentDay = getLocalDayKey();
  const todayTotals =
    stored.dayKey === currentDay ? stored.today : { ...EMPTY_TOTALS };

  return {
    sessionTotals,
    todayTotals,
    allTimeTotals: stored.allTime,
    rates: stored.rates,
    recordUsage,
    updateRates,
    resetUsage,
    estimateCost,
  };
}
