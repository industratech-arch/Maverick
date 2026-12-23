export interface VoiceOption {
  id: string;
  name: string;
  tone: string;
}

export type VoiceState =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "error";

export type WorkspaceTab =
  | "command"
  | "engineering"
  | "search"
  | "desktop";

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
  source?: "curated" | "discovered";
}

export interface DesktopStatus {
  desktopMode: boolean;
  platform: string;
  appVersion?: string;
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

export interface WeatherData {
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

export interface SearchEntry {
  query: string;
  answer: string;
  sources: SearchSource[];
  timestamp: number;
}

export type GoogleTaskKind = "search" | "pdf" | "video" | "open";

export interface GoogleTaskRecord {
  id: string;
  kind: GoogleTaskKind;
  label: string;
  query: string;
  url: string;
  localPath?: string;
  sourceHost?: string;
  timestamp: number;
  ok: boolean;
}

export interface WorkspaceConfig {
  rootPath: string;
  source: "custom" | "dropbox" | "documents";
  updatedAt: number;
}

export interface WorkspaceEntry {
  name: string;
  relativePath: string;
  isDirectory: boolean;
  sizeBytes: number;
  modifiedAt: number;
}

export interface PendingDeleteRequest {
  token: string;
  relativePath: string;
  name: string;
  isDirectory: boolean;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number;
}

export interface SystemMetrics {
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

export interface KicadArtifact {
  id: string;
  name: string;
  filename: string;
  template: string;
  summary: string;
  content: string;
  parts: Array<{ ref: string; value: string; footprint: string }>;
  svgPreview: string;
  savedPath?: string;
  timestamp: number;
}

export interface FreecadArtifact {
  id: string;
  name: string;
  filename: string;
  template: string;
  summary: string;
  content: string;
  dimensions: Record<string, number>;
  svgPreview: string;
  savedPath?: string;
  timestamp: number;
}

export interface HardwareDevice {
  id: string;
  name: string;
  url: string;
  method: "GET" | "POST";
  body?: string;
}

export interface DashboardSnapshot {
  appVersion: string;
  hudMode: string;
  globeVisualState: "standby" | "listening" | "speaking" | "thinking";
  globePreview: "standby" | "listening" | "speaking" | "thinking" | null;
  voiceState: VoiceState;
  voiceName: string;
  muted: boolean;
  transcriptOpen: boolean;
  globeScreen: number;
  tasksScreen: number;
  connectedScreens: number;
  location: string;
  weatherSummary: string | null;
  cpuPercent: number;
  memoryPercent: number;
  sessionTokens: number;
  workspaceFolder: string | null;
  workspaceSource: string | null;
  deletePromptOpen: boolean;
  googleTaskCount: number;
  lastGoogleTask: string | null;
  updatedAt: number;
}

export interface EngineeringChecklistItem {
  key: string;
  label: string;
  group: "core" | "circuit";
  answered: boolean;
  currentValue: string | null;
  question: string;
  placeholder?: string;
}

export interface PreFlightAuditIssueView {
  severity: "critical" | "warning" | "info";
  code: string;
  message: string;
  autoFixed?: boolean;
}

export interface PreFlightAuditView {
  ok: boolean;
  criticalCount: number;
  warningCount: number;
  autoFixCount: number;
  passedChecks: string[];
  issues: PreFlightAuditIssueView[];
}

export interface MutationReceiptEntry {
  id: string;
  timestamp: number;
  phase: "plan" | "schematic" | "pcb" | "revert";
  action: string;
  projectTitle: string;
  revision: string;
  changed: boolean;
  changesApplied: string[];
  filePath?: string;
  fileSha256?: string;
}

export interface EngineeringWorkspaceSnapshot {
  activeStage: "idle" | "plan" | "schematic" | "placement" | "outline" | "polygons" | "routed";
  projectTitle: string | null;
  slug: string | null;
  revision: string | null;
  topology: string | null;
  estimatedWatts: number | null;
  pdfPath: string | null;
  schPath: string | null;
  pcbPath: string | null;
  partCount: number;
  netCount: number;
  clearedForBuild: boolean;
  confirmedCount: number;
  totalCount: number;
  checklist: EngineeringChecklistItem[];
  preFlightAudit: PreFlightAuditView | null;
  lastChangesApplied: string[];
  recentMutations: MutationReceiptEntry[];
  updatedAt: number;
}


