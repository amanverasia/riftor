import type { AssetCoverageStatus } from "@riftor/contracts";
import type { NavTab } from "./attentionQueue.ts";

export const NAV_TABS: readonly NavTab[] = [
  "dashboard",
  "ops",
  "browser",
  "activity",
  "scope",
  "findings",
  "methodology",
  "machines",
  "tailscale",
  "settings",
];

const ASSET_FILTERS: ReadonlyArray<"all" | AssetCoverageStatus> = ["all", "untested", "in_progress", "tested", "out_of_scope"];
const OPS_FILTERS = ["all", "attention", "working"] as const;
type OpsFilter = (typeof OPS_FILTERS)[number];

/** Navigation state mirrored into the URL query string so refreshes and shared links land in the same place. */
export interface NavUrlState {
  engagementId?: string | undefined;
  tab?: NavTab | undefined;
  sessionId?: string | undefined;
  findingId?: string | undefined;
  findingReview?: string | undefined;
  /** Raw FindingsView severity filter value (e.g. "high" or "high_risk"). */
  findingSeverity?: string | undefined;
  findingStatus?: string | undefined;
  findingQuery?: string | undefined;
  assetFilter?: "all" | AssetCoverageStatus | undefined;
  opsFilter?: OpsFilter | undefined;
  onlyRemaining?: boolean | undefined;
  activityQuery?: string | undefined;
  activityType?: string | undefined;
}

/** Query keys this module owns; anything else in the URL is left untouched. */
const KEYS = {
  engagementId: "eng",
  tab: "tab",
  sessionId: "session",
  findingId: "finding",
  findingReview: "review",
  findingSeverity: "severity",
  findingStatus: "fstatus",
  findingQuery: "fq",
  assetFilter: "assets",
  opsFilter: "ops",
  onlyRemaining: "remaining",
  activityQuery: "aq",
  activityType: "atype",
} as const satisfies Record<keyof NavUrlState, string>;

const MAX_LEN = 200;

function clean(value: string | null): string | undefined {
  const v = value?.trim();
  return v ? v.slice(0, MAX_LEN) : undefined;
}

export function parseNavParams(search: string): NavUrlState {
  const p = new URLSearchParams(search);
  const tab = clean(p.get(KEYS.tab));
  const assets = clean(p.get(KEYS.assetFilter));
  const ops = clean(p.get(KEYS.opsFilter));
  const state: NavUrlState = {
    engagementId: clean(p.get(KEYS.engagementId)),
    tab: tab && (NAV_TABS as readonly string[]).includes(tab) ? (tab as NavTab) : undefined,
    sessionId: clean(p.get(KEYS.sessionId)),
    findingId: clean(p.get(KEYS.findingId)),
    findingReview: clean(p.get(KEYS.findingReview)),
    findingSeverity: clean(p.get(KEYS.findingSeverity)),
    findingStatus: clean(p.get(KEYS.findingStatus)),
    findingQuery: clean(p.get(KEYS.findingQuery)),
    assetFilter: assets && (ASSET_FILTERS as readonly string[]).includes(assets) ? (assets as NavUrlState["assetFilter"]) : undefined,
    opsFilter: ops && (OPS_FILTERS as readonly string[]).includes(ops) ? (ops as OpsFilter) : undefined,
    onlyRemaining: p.get(KEYS.onlyRemaining) === "1" ? true : undefined,
    activityQuery: clean(p.get(KEYS.activityQuery)),
    activityType: clean(p.get(KEYS.activityType)),
  };
  for (const k of Object.keys(state) as Array<keyof NavUrlState>) {
    if (state[k] === undefined) delete state[k];
  }
  return state;
}

/**
 * Write `state` into `search`, preserving unrelated query params. Default values
 * (dashboard tab, "all" filters) are omitted to keep URLs short. Returns the new
 * search string including the leading "?" (or "" when empty).
 */
export function applyNavParams(search: string, state: NavUrlState): string {
  const p = new URLSearchParams(search);
  for (const key of Object.values(KEYS)) p.delete(key);
  const set = (key: string, value: string | undefined) => {
    const v = value?.trim();
    if (v) p.set(key, v.slice(0, MAX_LEN));
  };
  set(KEYS.engagementId, state.engagementId);
  if (state.tab && state.tab !== "dashboard") set(KEYS.tab, state.tab);
  set(KEYS.sessionId, state.sessionId);
  set(KEYS.findingId, state.findingId);
  set(KEYS.findingReview, state.findingReview);
  set(KEYS.findingSeverity, state.findingSeverity);
  set(KEYS.findingStatus, state.findingStatus);
  set(KEYS.findingQuery, state.findingQuery);
  if (state.assetFilter && state.assetFilter !== "all") set(KEYS.assetFilter, state.assetFilter);
  if (state.opsFilter && state.opsFilter !== "all") set(KEYS.opsFilter, state.opsFilter);
  if (state.onlyRemaining) set(KEYS.onlyRemaining, "1");
  set(KEYS.activityQuery, state.activityQuery);
  set(KEYS.activityType, state.activityType);
  const out = p.toString();
  return out ? `?${out}` : "";
}

/**
 * URL copied by "Copy link" buttons. The operator's current token is never
 * embedded when it is the master token (`isMaster`) or any admin token — a
 * copied link is meant to be shared/opened elsewhere, and pairing URLs for
 * other people are issued as scoped tokens instead. Scoped non-admin tokens
 * keep the pairing behaviour (opening the link on your own other device).
 */
export function buildCopyLinkUrl(
  baseUrl: string,
  currentToken: string | null,
  principal: { isMaster: boolean; role: string } | null | undefined,
): string {
  const token = currentToken?.trim();
  if (!token || !principal || principal.isMaster || principal.role === "admin") {
    return baseUrl;
  }
  return `${baseUrl}/#token=${token}`;
}

/**
 * Pull an auth token out of the URL hash (`#token=`) or query (`?token=`), removing
 * only the `token` param so navigation state and other params survive.
 */
export function extractTokenFromUrl(search: string, hash: string): { token: string | null; search: string; hash: string } {
  let token: string | null = null;
  let nextHash = hash;
  let nextSearch = search;

  const hashBody = hash.startsWith("#") ? hash.slice(1) : hash;
  if (hashBody.includes("token=")) {
    const hp = new URLSearchParams(hashBody);
    token = hp.get("token");
    hp.delete("token");
    const rest = hp.toString();
    nextHash = rest ? `#${rest}` : "";
  }

  const qp = new URLSearchParams(search);
  if (qp.has("token")) {
    token = token || qp.get("token");
    qp.delete("token");
    const rest = qp.toString();
    nextSearch = rest ? `?${rest}` : "";
  }

  return { token: token || null, search: nextSearch, hash: nextHash };
}
