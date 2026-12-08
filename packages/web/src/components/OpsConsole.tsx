import { useEffect, useState } from "react";
import {
  isOrchestratorRole,
  type AgentSession,
  type AvailableModel,
} from "@riftor/contracts";
import { apiFetch } from "../api.ts";
import { OpsModals } from "./ops/OpsModals.tsx";
import { OpsSessionSidebar } from "./ops/OpsSessionSidebar.tsx";
import { OpsTranscriptPane } from "./ops/OpsTranscriptPane.tsx";
import { isLiveSession, type OpsConsoleProps } from "./ops/types.ts";

export function OpsConsole({
  engagement,
  machines,
  sessions,
  activeSessionId,
  messages,
  messagesLoading,
  messagesError,
  onRetryMessages,
  liveDeltas,
  readOnly = false,
  initialSessionFilter,
  onSelectSession,
  onSessionCreated,
  onSessionUpdated,
  onOpenMachine,
}: OpsConsoleProps) {
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showNewSession, setShowNewSession] = useState(false);
  const [showScanModal, setShowScanModal] = useState(false);
  const [sessionModels, setSessionModels] = useState<AvailableModel[]>([]);

  const engSessions = sessions.filter((s) => s.engagementId === engagement.id);
  const activeSession = engSessions.find((s) => s.id === activeSessionId) ?? engSessions[0] ?? null;
  const activeDelta = activeSession ? liveDeltas[activeSession.id] : undefined;
  const orchestratorCandidates = engSessions.filter(
    (s) => isOrchestratorRole(s.role) && s.status !== "archived",
  );

  useEffect(() => {
    if (!activeSession || !isLiveSession(activeSession) || activeSession.provider === "acp") {
      setSessionModels([]);
      return;
    }
    void apiFetch<{ models: AvailableModel[] }>(`/api/sessions/${activeSession.id}/models`)
      .then((res) => setSessionModels(res.models))
      .catch(() => setSessionModels([]));
  }, [activeSession?.id, activeSession?.status]);

  async function handleSendPrompt(message: string, steer: boolean): Promise<boolean> {
    if (!activeSession || !message.trim() || readOnly) return false;
    setSending(true);
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ message: message.trim(), steer }),
      });
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSending(false);
    }
  }

  async function handleResume() {
    if (!activeSession || readOnly) return;
    setSending(true);
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/resume`, { method: "POST" });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleSwitchModel(slug: string) {
    if (!activeSession || !slug || readOnly) return;
    const idx = slug.indexOf("/");
    if (idx <= 0) return;
    const provider = slug.slice(0, idx);
    const modelId = slug.slice(idx + 1);
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/model`, {
        method: "POST",
        body: JSON.stringify({ provider, modelId }),
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSwitchThinking(level: string) {
    if (!activeSession || !level || readOnly) return;
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/thinking`, {
        method: "POST",
        body: JSON.stringify({ level }),
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleAbortSession() {
    if (!activeSession || readOnly) return;
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/abort`, { method: "POST" });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleStopSession() {
    if (!activeSession || readOnly) return;
    setErrorMsg(null);
    try {
      await apiFetch(`/api/sessions/${activeSession.id}/stop`, { method: "POST" });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSettleSession() {
    if (!activeSession || readOnly) return;
    setSending(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${activeSession.id}/settle`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      onSessionUpdated?.(res.session);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  async function handleArchiveSession() {
    if (!activeSession || readOnly) return;
    setSending(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ session: AgentSession }>(`/api/sessions/${activeSession.id}/archive`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      onSessionUpdated?.(res.session);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex h-full w-full min-w-0 flex-col gap-3 overflow-hidden lg:flex-row">
      <OpsSessionSidebar
        sessions={engSessions}
        machines={machines}
        selectedSessionId={activeSession?.id ?? null}
        readOnly={readOnly}
        initialSessionFilter={initialSessionFilter}
        onSelectSession={onSelectSession}
        onOpenNewSession={() => setShowNewSession(true)}
        onOpenScanModal={() => setShowScanModal(true)}
      />

      <OpsTranscriptPane
        activeSession={activeSession}
        messages={messages}
        activeDelta={activeDelta}
        sessionModels={sessionModels}
        sending={sending}
        errorMsg={errorMsg}
        messagesLoading={messagesLoading}
        messagesError={messagesError}
        onRetryMessages={onRetryMessages}
        readOnly={readOnly}
        onSendPrompt={handleSendPrompt}
        onSwitchModel={handleSwitchModel}
        onSwitchThinking={handleSwitchThinking}
        onResume={handleResume}
        onAbort={handleAbortSession}
        onStop={handleStopSession}
        onSettle={handleSettleSession}
        onArchive={handleArchiveSession}
        onOpenNewSession={() => setShowNewSession(true)}
        onOpenScanModal={() => setShowScanModal(true)}
        onOpenMachine={onOpenMachine}
      />

      <OpsModals
        engagement={engagement}
        machines={machines}
        orchestratorCandidates={orchestratorCandidates}
        readOnly={readOnly}
        sending={sending}
        setSending={setSending}
        onError={setErrorMsg}
        showNewSession={showNewSession}
        showScanModal={showScanModal}
        onCloseNewSession={() => setShowNewSession(false)}
        onCloseScanModal={() => setShowScanModal(false)}
        onSessionCreated={onSessionCreated}
        onSelectSession={onSelectSession}
      />
    </div>
  );
}
