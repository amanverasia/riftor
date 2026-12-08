export type BrowserRuntimeSource = "env" | "managed" | "system" | "playwright_cache" | "none";

export type BrowserRuntimeState = "available" | "not_installed" | "installing" | "error";

export interface BrowserInstallProgress {
  stage: string;
  percent?: number;
  detail?: string;
}

export interface BrowserRuntimeStatus {
  machineId: string;
  state: BrowserRuntimeState;
  source: BrowserRuntimeSource;
  executablePath?: string;
  canInstall: boolean;
  installProgress?: BrowserInstallProgress;
  error?: string;
  warmProcessRunning: boolean;
  activeContextCount: number;
}

export type BrowserContextKind = "session" | "interactive";

export interface BrowserContextSummary {
  contextId: string;
  machineId: string;
  engagementId: string;
  kind: BrowserContextKind;
  sessionId?: string;
  label: string;
  profileName?: string;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  createdAt: string;
  lastActivityAt: string;
  blockedCount: number;
  lastBlockedUrl?: string;
  hasFrame: boolean;
}

export interface BrowserProfileMeta {
  name: string;
  engagementId: string;
  updatedAt: string;
  cookieCount: number;
  originCount: number;
  domains: string[];
  sizeBytes: number;
}

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface BrowserStorageOrigin {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
}

export interface BrowserStorageState {
  cookies: BrowserCookie[];
  origins: BrowserStorageOrigin[];
}

export type BrowserInputEvent =
  | { type: "click"; x: number; y: number; button?: "left" | "middle" | "right"; clickCount?: number }
  | { type: "type"; text: string }
  | { type: "key"; key: string; modifiers?: number }
  | { type: "scroll"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "navigate"; url: string }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" };

export interface BrowserFramePayload {
  contextId: string;
  machineId: string;
  engagementId: string;
  mimeType: "image/jpeg";
  frameBase64: string;
  width: number;
  height: number;
  url: string;
  title: string;
  capturedAt: string;
  seq: number;
}

export interface BrowserConsoleEntry {
  level: string;
  text: string;
  timestamp: string;
  url?: string;
}

export interface BrowserNetworkEntry {
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  mimeType?: string;
  timestamp: string;
  blocked?: boolean;
  blockReason?: string;
  headers?: Record<string, string>;
}

export interface BrowserSnapshotResult {
  contextId: string;
  url: string;
  title: string;
  textExcerpt: string;
  links: Array<{ text: string; href: string }>;
  forms: Array<{
    action: string;
    method: string;
    inputs: Array<{ name: string; type: string; placeholder?: string }>;
  }>;
  console: BrowserConsoleEntry[];
  network: BrowserNetworkEntry[];
  blockedCount: number;
  lastBlockedUrl?: string;
}
