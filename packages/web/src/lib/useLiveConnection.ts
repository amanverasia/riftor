import { type ServerWsEvent, WS_HEARTBEAT_INTERVAL_MS } from "@riftor/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, buildWsUrl, getStoredToken, rejectAuthToken } from "../api.ts";
import { shouldRestartLiveConnection } from "./liveConnectionRestart.ts";

export type LiveConnectionState = "connecting" | "live" | "reconnecting" | "disconnected";

const MAX_AUTOMATIC_RETRIES = 5;
const WATCHDOG_INTERVAL_MS = 5_000;
/** Two missed heartbeats, plus slack for a slow link. */
const SILENCE_LIMIT_MS = 2 * WS_HEARTBEAT_INTERVAL_MS + 10_000;

interface LiveConnectionHandlers {
  onEvent: (event: ServerWsEvent) => void;
  /** Live again after a gap. Anything the server sent meanwhile was missed. */
  onReconnect: () => void;
}

/**
 * The `/ws` stream for the signed-in token: retries with backoff, checks the
 * identity when an upgrade fails, and replaces a connection that went silent.
 */
export function useLiveConnection(handlers: LiveConnectionHandlers) {
  const [state, setState] = useState<LiveConnectionState>("connecting");
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(handlers);
  latest.current = handlers;
  // Changes on every frame, so it must not be state: see ConnectionStatus.
  const syncedAt = useRef<number | null>(null);
  const restartRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const token = getStoredToken();
    const wsUrl = buildWsUrl(token);
    if (!wsUrl || !token) {
      setState("disconnected");
      return;
    }
    let ws: WebSocket | null = null;
    let closed = false;
    let hasConnectedOnce = false;
    let retries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let authCheck: AbortController | null = null;
    /** When the open connection last proved it works; null while there is none. */
    let heardAt: number | null = null;

    const connect = () => {
      if (closed || getStoredToken() !== token) return;
      setState(hasConnectedOnce ? "reconnecting" : "connecting");
      const socket = new WebSocket(wsUrl);
      ws = socket;
      let opened = false;
      socket.onopen = () => {
        if (closed || socket !== ws) return;
        opened = true;
        const wasReconnect = hasConnectedOnce;
        hasConnectedOnce = true;
        retries = 0;
        heardAt = syncedAt.current = Date.now();
        setAttempt(0);
        setState("live");
        if (wasReconnect) latest.current.onReconnect();
      };
      socket.onmessage = (message) => {
        if (closed || socket !== ws) return;
        heardAt = syncedAt.current = Date.now();
        latest.current.onEvent(JSON.parse(String(message.data)) as ServerWsEvent);
      };
      socket.onclose = async ({ code }) => {
        if (closed || socket !== ws || getStoredToken() !== token) return;
        heardAt = null;
        // The server explicitly closes expired or revoked connections with 4001.
        if (code === 4001) {
          rejectAuthToken(token);
          return;
        }
        // Browsers hide a failed upgrade's HTTP status. Only an actual 401
        // from the identity endpoint should discard a saved credential.
        if (!opened || code === 1006) {
          setState("disconnected");
          const check = new AbortController();
          authCheck = check;
          const timeout = setTimeout(() => check.abort(), 5000);
          try {
            await apiFetch("/api/auth/me", { cache: "no-store", signal: check.signal });
          } catch {
            // apiFetch handles rejection. A network error isn't a sign-out.
          } finally {
            clearTimeout(timeout);
            if (authCheck === check) authCheck = null;
          }
          if (closed || socket !== ws || getStoredToken() !== token) return;
        }
        if (retries >= MAX_AUTOMATIC_RETRIES) {
          setState("disconnected");
          return;
        }
        retries += 1;
        setAttempt(retries);
        setState("reconnecting");
        retryTimer = setTimeout(connect, Math.min(15_000, 1000 * 2 ** Math.min(retries - 1, 4)));
      };
    };

    const restart = () => {
      if (closed) return;
      authCheck?.abort();
      retries = 0;
      setAttempt(0);
      heardAt = null;
      clearTimeout(retryTimer);
      const previous = ws;
      ws = null;
      previous?.close();
      connect();
    };
    restartRef.current = restart;

    // After sleep or a network change the browser can keep reporting a dead
    // connection as open for minutes. Only missing heartbeats give it away.
    // Returning to the tab or regaining network also restarts a connection
    // that is down: retries may have run out while the tab was hidden.
    const restartOn = (trigger: "watchdog" | "visibility" | "online") => () => {
      if (
        shouldRestartLiveConnection({
          trigger,
          heardAt,
          now: Date.now(),
          silenceLimitMs: SILENCE_LIMIT_MS,
          visibilityState: document.visibilityState,
        })
      ) {
        restart();
      }
    };
    const onWatchdog = restartOn("watchdog");
    const onVisibilityChange = restartOn("visibility");
    const onOnline = restartOn("online");
    const watchdog = setInterval(onWatchdog, WATCHDOG_INTERVAL_MS);
    // Background tabs throttle timers, so also check as soon as someone looks.
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);

    connect();
    return () => {
      closed = true;
      restartRef.current = null;
      authCheck?.abort();
      clearTimeout(retryTimer);
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      ws?.close();
    };
  }, []);

  return {
    state,
    attempt,
    reconnect: useCallback(() => restartRef.current?.(), []),
    /** Epoch ms of the last data from the server. Read it on a timer, not from an effect. */
    getSyncedAt: useCallback(() => syncedAt.current, []),
    markSynced: useCallback(() => {
      syncedAt.current = Date.now();
    }, []),
  };
}

export type LiveConnection = ReturnType<typeof useLiveConnection>;
