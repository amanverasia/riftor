import type { Tone } from "./select.ts";

export interface WindowInfo {
  name: string;
  /** Whether the terminal has this window yet. The others point to the web app. */
  built: boolean;
  /** The web app's view for it, as its `tab` URL parameter. */
  webTab: string;
}

/** The windows, numbered like the keys that open them. */
export const WINDOWS: readonly WindowInfo[] = [
  { name: "overview", built: true, webTab: "dashboard" },
  { name: "agents", built: true, webTab: "ops" },
  { name: "findings", built: false, webTab: "findings" },
  { name: "surface", built: false, webTab: "scope" },
  { name: "fleet", built: false, webTab: "machines" },
  { name: "log", built: false, webTab: "activity" },
  { name: "report", built: false, webTab: "findings" },
];

/** Text being typed on the key line. */
export type Input =
  | { kind: "prompt"; sessionId: string; steer: boolean; text: string }
  | { kind: "answer"; approvalId: string; text: string };

/** A question on the key line that `y` answers. */
export type Confirm = { kind: "stop"; sessionId: string };

export type Overlay =
  | { kind: "help" }
  | { kind: "engagements"; index: number }
  | { kind: "options"; approvalId: string; index: number };

export interface UiState {
  window: number;
  /** The list that the arrow keys move in, on the overview. */
  overviewFocus: "needs" | "agents";
  needsIndex: number;
  /** The selected session, in the overview's agent list and the agents window's sidebar. */
  agentIndex: number;
  /** The sessions in the agents window's panes, in order. */
  panes: string[];
  /** The focused pane. */
  pane: number;
  zoom: boolean;
  /** Lines scrolled up from the end, per session. */
  scroll: Map<string, number>;
  input: Input | null;
  confirm: Confirm | null;
  overlay: Overlay | null;
  toast: { text: string; tone: Tone; until: number } | null;
}

export function initialUi(): UiState {
  return {
    window: 0,
    overviewFocus: "needs",
    needsIndex: 0,
    agentIndex: 0,
    panes: [],
    pane: 0,
    zoom: false,
    scroll: new Map(),
    input: null,
    confirm: null,
    overlay: null,
    toast: null,
  };
}

/** A link to one of the web app's views, without a token: the browser has its own sign-in. */
export function webUrl(baseUrl: string, engagementId: string | null, tab: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams();
  if (engagementId) params.set("eng", engagementId);
  params.set("tab", tab);
  for (const [key, value] of Object.entries(extra)) params.set(key, value);
  return `${baseUrl}/?${params}`;
}
