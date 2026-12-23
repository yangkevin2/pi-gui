import { useCallback, useMemo, useState } from "react";
import type { TimelineTranscriptItem } from "../../../../contracts/timeline-types";
import type { PiDesktopApi } from "../../../../contracts/ipc";

export function usePreCompactionHistory({
  api,
  workspaceId,
  sessionId,
  transcript,
}: {
  readonly api: PiDesktopApi | undefined;
  readonly workspaceId: string | undefined;
  readonly sessionId: string | undefined;
  readonly transcript: readonly TimelineTranscriptItem[];
}) {
  const sessionKey = workspaceId && sessionId ? `${workspaceId}:${sessionId}` : "";
  const [loadedBySession, setLoadedBySession] = useState<
    Readonly<Record<string, readonly TimelineTranscriptItem[]>>
  >({});
  const [loadingKey, setLoadingKey] = useState<string | null>(null);

  const hasCompaction = useMemo(
    () => transcript.some((item) => item.kind === "message" && item.role === "compactionSummary"),
    [transcript],
  );
  const loaded = sessionKey ? loadedBySession[sessionKey] : undefined;
  const canLoadPreCompaction = Boolean(sessionKey && hasCompaction && loaded === undefined);
  const loadingPreCompaction = Boolean(sessionKey && loadingKey === sessionKey);

  const loadPreCompaction = useCallback(() => {
    if (!api || !workspaceId || !sessionId || !sessionKey) return;
    if (loadedBySession[sessionKey] !== undefined || loadingKey === sessionKey) return;
    setLoadingKey(sessionKey);
    void api
      .getPreCompactionTranscript({ workspaceId, sessionId })
      .then((items) => {
        const filtered = items.filter((item): item is TimelineTranscriptItem => item.kind !== "pin");
        setLoadedBySession((current) => ({ ...current, [sessionKey]: filtered }));
      })
      .catch((error: unknown) => {
        console.error("[renderer] getPreCompactionTranscript failed", error);
      })
      .finally(() => {
        setLoadingKey((current) => (current === sessionKey ? null : current));
      });
  }, [api, workspaceId, sessionId, sessionKey, loadedBySession, loadingKey]);

  const combinedTranscript = useMemo(() => {
    if (!loaded || loaded.length === 0) return transcript;
    const existingIds = new Set(transcript.map((item) => item.id));
    const uniqueEarlier = loaded.filter((item) => !existingIds.has(item.id));
    return uniqueEarlier.length > 0 ? [...uniqueEarlier, ...transcript] : transcript;
  }, [loaded, transcript]);

  return {
    combinedTranscript,
    canLoadPreCompaction,
    loadingPreCompaction,
    loadPreCompaction,
  };
}
