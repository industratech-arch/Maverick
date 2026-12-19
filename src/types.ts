export interface VoiceOption {
  id: string;
  name: string;
  tone: string;
}

export type VoiceState =
  | "idle"
  | "connecting"
  | "listening"
  | "speaking"
  | "error";

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
  timestamp: number;
  final: boolean;
}

export interface DesktopAppInfo {
  id: string;
  name: string;
  category: string;
}

export interface DesktopStatus {
  desktopMode: boolean;
  platform: string;
  apps: DesktopAppInfo[];
}

export interface DesktopActionLog {
  id: string;
  name: string;
  target?: string;
  ok: boolean;
  executed: boolean;
  message: string;
  timestamp: number;
}

export interface TurnUsage {
  promptTokens: number;
  responseTokens: number;
  thoughtsTokens: number;
  totalTokens: number;
  audioInputTokens: number;
  audioOutputTokens: number;
  textInputTokens: number;
  textOutputTokens: number;
  timestamp: number;
}

export interface UsageTotals {
  promptTokens: number;
  responseTokens: number;
  thoughtsTokens: number;
  totalTokens: number;
  audioInputTokens: number;
  audioOutputTokens: number;
  textInputTokens: number;
  textOutputTokens: number;
  turns: number;
}

export interface UsageRates {
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface DesktopUpdateStatus {
  status:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "downloaded"
    | "up-to-date"
    | "dev"
    | "error";
  version?: string;
  nextVersion?: string;
  percent?: number;
  message?: string;
}

