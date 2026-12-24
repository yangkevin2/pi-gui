import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type Dispatch,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type SetStateAction,
} from "react";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type {
  DesktopAppState,
  SelectedTranscriptRecord,
  SessionRecord,
  SidePaneTab,
  WorkspaceRecord,
} from "../../../contracts/desktop-state";
import type { TimelineTranscriptItem } from "../../../contracts/timeline-types";
import { sidePaneForSession, sidePaneTabKey } from "../../../contracts/fork-layout";
import type { PiDesktopApi } from "../../../contracts/ipc";
import type { SettingsSection } from "../settings/settings-sections";
import { getEffectiveModelRuntime } from "../settings/model-settings";
import { deriveModelOnboardingState } from "../settings/model-onboarding";
import { buildModelOptions } from "../conversation/composer-commands";
import {
  extractFilesFromDataTransfer,
  extractImageFilesFromClipboardData,
  handleClipboardImageShortcut,
  hasFilesInDataTransfer,
  readComposerAttachmentsFromFiles,
} from "../conversation/composer-attachments";
import { ComposerPanel } from "../conversation/composer-panel";
import { ConversationTimeline } from "../conversation/conversation-timeline";
import { buildDisplayTimelineItems } from "../conversation/timeline-turns";
import { useMentionMenu } from "../conversation/hooks/use-mention-menu";
import { useSlashMenu } from "../conversation/hooks/use-slash-menu";
import { useThreadSearch } from "../conversation/hooks/use-thread-search";
import { useTimelineViewport } from "../conversation/hooks/use-timeline-viewport";
import { usePreCompactionHistory } from "../conversation/hooks/use-pre-compaction-history";
import { useTranscriptAnnotations } from "../conversation/annotations/use-transcript-annotations";
import type { WorkspaceFileLine } from "../conversation/workspace-file-line";
import { useExtensionToolLabels } from "../extensions/extension-tool-labels";
import { CheckIcon, CloseIcon, CopyIcon, PlusIcon } from "../../ui/icons";
import { PaneResizeHandle } from "../../ui/pane-resize-handle";

const SIDE_CHAT_WIDTH_RANGE = { min: 340, max: 1800 } as const;
const SIDE_CHAT_RATIO_KEY = "pi-gui.side-chat-ratio";
const SIDE_CHAT_RATIO_RANGE = { min: 20, max: 75 } as const;

function readPersistedRatio(): number | undefined {
  try {
    const raw = window.localStorage.getItem(SIDE_CHAT_RATIO_KEY);
    if (!raw) return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return undefined;
    return Math.min(SIDE_CHAT_RATIO_RANGE.max, Math.max(SIDE_CHAT_RATIO_RANGE.min, parsed));
  } catch {
    return undefined;
  }
}

interface SideChatPaneProps {
  readonly snapshot: DesktopAppState;
  readonly api: PiDesktopApi;
  readonly setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>;
  readonly updateSnapshot: (
    setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>,
    action: () => Promise<DesktopAppState>,
  ) => Promise<DesktopAppState>;
  readonly selectedWorkspace: WorkspaceRecord | undefined;
  readonly selectedSession: SessionRecord | undefined;
  readonly onFocusInMain: (target: SidePaneTab) => void;
  readonly onOpenSettings: (workspaceId: string | undefined, section?: SettingsSection) => void;
  readonly onOpenWorkspaceFileLine?: (target: WorkspaceFileLine) => void;
}

export function SideChatPane({
  snapshot,
  api,
  setSnapshot,
  updateSnapshot,
  selectedWorkspace,
  selectedSession,
  onFocusInMain,
  onOpenSettings,
  onOpenWorkspaceFileLine,
}: SideChatPaneProps) {
  const panelId = useId();
  const paneRef = useRef<HTMLElement>(null);
  const [ratio, setRatio] = useState<number | undefined>(() => readPersistedRatio());
  const updateRatioFromPx = (pxWidth: number) => {
    const containerWidth = paneRef.current?.parentElement?.clientWidth ?? 0;
    if (containerWidth <= 0) return;
    const pct = Math.min(
      SIDE_CHAT_RATIO_RANGE.max,
      Math.max(SIDE_CHAT_RATIO_RANGE.min, Math.round((pxWidth / containerWidth) * 1000) / 10),
    );
    setRatio(pct);
    try {
      window.localStorage.setItem(SIDE_CHAT_RATIO_KEY, String(pct));
    } catch {
      // Ignore storage errors in private/restricted contexts.
    }
  };
  const reset = () => {
    setRatio(undefined);
    try {
      window.localStorage.removeItem(SIDE_CHAT_RATIO_KEY);
    } catch {
      // Ignore storage errors.
    }
  };

  const selectedSessionKey =
    selectedWorkspace && selectedSession
      ? sidePaneTabKey(selectedWorkspace.id, selectedSession.id)
      : "";
  const sidePane = sidePaneForSession(snapshot.forkLayout, selectedSessionKey);
  const tabs = sidePane.tabs;
  const activeTab = useMemo(() => {
    if (tabs.length === 0) return undefined;
    return (
      tabs.find((tab) => sidePaneTabKey(tab.workspaceId, tab.sessionId) === sidePane.activeTabKey) ??
      tabs[0]
    );
  }, [tabs, sidePane.activeTabKey]);

  const activeTabKey = activeTab ? sidePaneTabKey(activeTab.workspaceId, activeTab.sessionId) : "";
  useEffect(() => {
    setCopiedSideId(false);
  }, [activeTabKey]);

  const sessionLookup = useMemo(() => {
    const map = new Map<string, { workspace: WorkspaceRecord; session: SessionRecord }>();
    for (const workspace of snapshot.workspaces) {
      for (const session of workspace.sessions) {
        map.set(sidePaneTabKey(workspace.id, session.id), { workspace, session });
      }
    }
    return map;
  }, [snapshot.workspaces]);

  const activeInfo = activeTabKey ? sessionLookup.get(activeTabKey) : undefined;
  const activeWorkspace = activeInfo?.workspace;
  const activeSession = activeInfo?.session;
  const activeRuntime = activeWorkspace ? snapshot.runtimeByWorkspace[activeWorkspace.id] : undefined;
  const activeModelRuntime = getEffectiveModelRuntime(snapshot, activeWorkspace);
  const extensionToolLabels = useExtensionToolLabels(activeRuntime);

  const [transcriptByKey, setTranscriptByKey] = useState<
    Readonly<Record<string, SelectedTranscriptRecord>>
  >({});
  const [transcriptFailedByKey, setTranscriptFailedByKey] = useState<
    Readonly<Record<string, { readonly retrying: boolean }>>
  >({});
  const [transcriptRetryNonce, setTranscriptRetryNonce] = useState(0);
  const [draftByKey, setDraftByKey] = useState<Readonly<Record<string, string>>>({});
  const pendingDraftPersistRef = useRef<{
    timer: number;
    target: SidePaneTab;
    draft: string;
  } | null>(null);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState<string | null>(null);
  const [copiedSideId, setCopiedSideId] = useState(false);
  const [copiedSidePath, setCopiedSidePath] = useState(false);
  const [draggedTabKey, setDraggedTabKey] = useState<string | null>(null);
  const [dragOrderKeys, setDragOrderKeys] = useState<readonly string[] | null>(null);
  const dragCommittedRef = useRef(false);
  const timelinePaneRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  const focusComposer = useCallback(() => {
    composerRef.current?.focus();
  }, []);

  useEffect(() => {
    const unsubscribe = api.onSessionTranscriptChanged((record) => {
      const key = sidePaneTabKey(record.workspaceId, record.sessionId);
      setTranscriptByKey((current) => ({ ...current, [key]: record }));
    });
    return unsubscribe;
  }, [api]);

  useEffect(() => {
    return api.onClipboardImagePasted((clipboardImage) => {
      if (document.activeElement !== composerRef.current || !activeTab) return;
      if (!clipboardImage.ok) {
        if (clipboardImage.message) setForkError(clipboardImage.message);
        return;
      }
      void updateSnapshot(setSnapshot, () =>
        api.addSessionAttachments(activeTab, [clipboardImage.attachment]),
      ).catch((error: unknown) => {
        console.error("[renderer] addSessionAttachments(clipboard) failed", error);
      });
    });
  }, [api, activeTab, setSnapshot, updateSnapshot]);

  useEffect(() => {
    if (!activeTab) return;
    let cancelled = false;
    const tabKey = sidePaneTabKey(activeTab.workspaceId, activeTab.sessionId);
    const load = (attempt: number) => {
      void api
        .getSessionTranscript(activeTab)
        .then((record) => {
          if (cancelled) return;
          if (!record) {
            if (attempt < 2) {
              window.setTimeout(() => {
                if (!cancelled) load(attempt + 1);
              }, 400);
            } else {
              setTranscriptFailedByKey((current) => ({
                ...current,
                [tabKey]: { retrying: false },
              }));
            }
            return;
          }
          const key = sidePaneTabKey(record.workspaceId, record.sessionId);
          setTranscriptByKey((current) => ({ ...current, [key]: record }));
          setTranscriptFailedByKey((current) => {
            if (!(key in current)) return current;
            const next = { ...current };
            delete next[key];
            return next;
          });
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          console.error("[renderer] getSessionTranscript failed", error);
          if (attempt < 1) {
            window.setTimeout(() => {
              if (!cancelled) load(attempt + 1);
            }, 400);
          } else {
            setTranscriptFailedByKey((current) => ({
              ...current,
              [tabKey]: { retrying: false },
            }));
          }
        });
    };
    load(0);
    return () => {
      cancelled = true;
    };
  }, [api, activeTab?.workspaceId, activeTab?.sessionId, Boolean(activeSession), transcriptRetryNonce]);

  const activeTranscriptRecord = activeTabKey ? transcriptByKey[activeTabKey] : undefined;
  const activeTranscriptFailed = activeTabKey ? (transcriptFailedByKey[activeTabKey] ?? null) : null;
  const isTranscriptLoading =
    Boolean(activeTab) && !activeTranscriptRecord && !activeTranscriptFailed;
  const isRunning = activeSession?.status === "running";

  const timelineItems = useMemo<readonly TimelineTranscriptItem[]>(() => {
    const raw = activeTranscriptRecord?.transcript ?? [];
    return raw.filter((item): item is TimelineTranscriptItem => item.kind !== "pin");
  }, [activeTranscriptRecord]);

  const preCompaction = usePreCompactionHistory({
    api,
    workspaceId: activeTab?.workspaceId,
    sessionId: activeTab?.sessionId,
    transcript: timelineItems,
  });

  const timelineRows = useMemo(
    () =>
      buildDisplayTimelineItems(preCompaction.combinedTranscript, {
        lastTurnRunning: isRunning,
        runningSince: isRunning ? activeSession?.runningSince : undefined,
      }),
    [preCompaction.combinedTranscript, isRunning, activeSession?.runningSince],
  );

  const viewport = useTimelineViewport({
    sessionKey: activeTabKey,
    rows: timelineRows,
    active: Boolean(activeTab && activeSession),
    transcriptReady: !isTranscriptLoading,
    paneRef: timelinePaneRef,
  });

  const lastJumpedTabRef = useRef<string>("");
  useEffect(() => {
    if (!activeTabKey || isTranscriptLoading || timelineRows.length === 0) {
      if (!activeTabKey) lastJumpedTabRef.current = "";
      return;
    }
    if (lastJumpedTabRef.current === activeTabKey) return;
    lastJumpedTabRef.current = activeTabKey;
    viewport.jumpToLatest();
  }, [activeTabKey, isTranscriptLoading, timelineRows.length, viewport]);

  const threadSearch = useThreadSearch(
    timelinePaneRef,
    viewport.navigateToElement,
    viewport.setSearchMode,
  );
  const annotations = useTranscriptAnnotations(activeTabKey);

  const flushPendingDraftPersist = useCallback(() => {
    const pending = pendingDraftPersistRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingDraftPersistRef.current = null;
    void api
      .persistComposerDraft({ target: pending.target, draft: pending.draft })
      .catch((error: unknown) => {
        console.error("[renderer] persistComposerDraft(side-pane) failed", error);
      });
  }, [api]);

  useEffect(() => flushPendingDraftPersist, [flushPendingDraftPersist]);

  const activeDraft = activeTabKey
    ? (draftByKey[activeTabKey] ?? snapshot.composerDraftsBySession[activeTabKey] ?? "")
    : "";
  const setActiveDraft: Dispatch<SetStateAction<string>> = useCallback(
    (next) => {
      if (!activeTabKey || !activeTab) return;
      let resolvedValue = "";
      setDraftByKey((current) => {
        const prev = current[activeTabKey] ?? snapshot.composerDraftsBySession[activeTabKey] ?? "";
        resolvedValue = typeof next === "function" ? next(prev) : next;
        return { ...current, [activeTabKey]: resolvedValue };
      });
      if (pendingDraftPersistRef.current) {
        const previous = pendingDraftPersistRef.current;
        const previousKey = sidePaneTabKey(previous.target.workspaceId, previous.target.sessionId);
        if (previousKey !== activeTabKey) {
          flushPendingDraftPersist();
        } else {
          window.clearTimeout(previous.timer);
          pendingDraftPersistRef.current = null;
        }
      }
      const target = activeTab;
      const timer = window.setTimeout(() => {
        pendingDraftPersistRef.current = null;
        void api
          .persistComposerDraft({ target, draft: resolvedValue })
          .catch((error: unknown) => {
            console.error("[renderer] persistComposerDraft(side-pane) failed", error);
          });
      }, 150);
      pendingDraftPersistRef.current = { timer, target, draft: resolvedValue };
    },
    [activeTabKey, activeTab, api, flushPendingDraftPersist, snapshot.composerDraftsBySession],
  );

  const activeAttachments = activeTabKey
    ? (snapshot.composerAttachmentsBySession[activeTabKey] ?? [])
    : [];
  const activeQueuedMessages = activeTabKey
    ? (snapshot.queuedComposerMessagesBySession[activeTabKey] ?? [])
    : [];

  const modelOptions = buildModelOptions(activeModelRuntime);
  const defaultEnabled = modelOptions.some(
    (m) =>
      m.providerId === activeModelRuntime?.settings.defaultProvider &&
      m.modelId === activeModelRuntime?.settings.defaultModelId,
  );
  const resolvedProvider =
    activeSession?.config?.provider ??
    (defaultEnabled ? activeModelRuntime?.settings.defaultProvider : undefined);
  const resolvedModelId =
    activeSession?.config?.modelId ??
    (defaultEnabled ? activeModelRuntime?.settings.defaultModelId : undefined);
  const resolvedThinkingLevel =
    activeSession?.config?.thinkingLevel ?? activeModelRuntime?.settings.defaultThinkingLevel;
  const modelOnboarding = deriveModelOnboardingState(activeModelRuntime, {
    provider: resolvedProvider,
    modelId: resolvedModelId,
  });

  const slashMenu = useSlashMenu({
    composerDraft: activeDraft,
    setComposerDraft: setActiveDraft,
    selectedRuntime: activeRuntime,
    selectedModelRuntime: activeModelRuntime,
    sessionCommands: activeTabKey ? (snapshot.sessionCommandsBySession[activeTabKey] ?? []) : [],
    commandCompatibility: activeWorkspace
      ? (snapshot.extensionCommandCompatibilityByWorkspace[activeWorkspace.id] ?? [])
      : [],
    selectedSessionKey: activeTabKey,
    selectedSession: activeSession,
    selectedWorkspace: activeWorkspace,
    isRunning,
    api,
    setSnapshot,
    focusComposer,
    openSettings: onOpenSettings,
    updateSnapshot,
    allowTreeCommand: false,
  });

  const enableMentionExtension = useCallback(
    (filePath: string) => {
      if (!activeWorkspace) return Promise.resolve();
      return updateSnapshot(setSnapshot, () =>
        api.setExtensionEnabled(activeWorkspace.id, filePath, true),
      ).then(() => undefined);
    },
    [api, activeWorkspace, setSnapshot, updateSnapshot],
  );

  const mentionMenu = useMentionMenu({
    composerDraft: activeDraft,
    setComposerDraft: setActiveDraft,
    composerRef,
    workspaceId: activeWorkspace?.id,
    runtime: activeRuntime,
    api,
    onEnableExtension: enableMentionExtension,
  });

  const handleForkCurrentToSidePane = (
    sourceMessageIndex?: number,
    sourceMessageId?: string,
  ) => {
    const sourceWs = sourceMessageIndex !== undefined ? activeWorkspace : selectedWorkspace;
    const sourceSess = sourceMessageIndex !== undefined ? activeSession : selectedSession;
    if (!sourceWs || !sourceSess || forking) return;
    setForking(true);
    setForkError(null);
    const rootWorkspaceId = sourceWs.rootWorkspaceId ?? sourceWs.id;
    void updateSnapshot(setSnapshot, () =>
      api.forkThread({
        sourceWorkspaceId: sourceWs.id,
        sourceSessionId: sourceSess.id,
        rootWorkspaceId,
        environment: "local",
        ...(sourceMessageId ? { sourceMessageId } : {}),
        ...(sourceMessageIndex !== undefined ? { sourceMessageIndex } : {}),
        position: "after",
        openInSidePane: true,
      }),
    )
      .then((next) => {
        if (next.lastError) {
          setForkError(next.lastError);
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        setForkError(message);
        console.error("[renderer] forkThread(openInSidePane) failed", error);
      })
      .finally(() => {
        setForking(false);
      });
  };

  const handleSubmit = (options: { readonly deliverAs?: "steer" | "followUp" } = {}) => {
    if (!activeTab) return;
    const text = activeDraft.trim();
    if (!text && activeAttachments.length === 0) return;
    const key = activeTabKey;
    const target = activeTab;
    const deliverAs = isRunning ? (options.deliverAs ?? "steer") : undefined;
    if (pendingDraftPersistRef.current) {
      const pendingKey = sidePaneTabKey(
        pendingDraftPersistRef.current.target.workspaceId,
        pendingDraftPersistRef.current.target.sessionId,
      );
      if (pendingKey === key) {
        window.clearTimeout(pendingDraftPersistRef.current.timer);
        pendingDraftPersistRef.current = null;
      }
    }
    setDraftByKey((current) => ({ ...current, [key]: "" }));
    void api.persistComposerDraft({ target, draft: "" }).catch(() => undefined);
    if (deliverAs !== "followUp") {
      viewport.jumpToLatest();
    }
    void updateSnapshot(setSnapshot, () =>
      api.submitSessionMessage(target, text, deliverAs ? { deliverAs } : undefined),
    ).catch((error: unknown) => {
      console.error("[renderer] submitSessionMessage failed", error);
      setDraftByKey((current) => ({ ...current, [key]: text }));
    });
  };

  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (
      activeTab &&
      handleClipboardImageShortcut(
        event,
        api.readClipboardImage,
        (clipboardImage) => {
          void updateSnapshot(setSnapshot, () =>
            api.addSessionAttachments(activeTab, [clipboardImage]),
          ).catch((error: unknown) => {
            console.error("[renderer] addSessionAttachments failed", error);
          });
        },
        (error) => {
          setForkError(error);
        },
      )
    ) {
      return;
    }
    if (mentionMenu.handleMentionKeyDown(event)) return;
    if (slashMenu.handleSlashKeyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (isRunning) {
        handleSubmit({ deliverAs: event.metaKey || event.ctrlKey ? "followUp" : "steer" });
      } else {
        handleSubmit();
      }
    }
  };

  const addDroppedOrPastedFiles = async (files: readonly File[]) => {
    if (!activeTab || files.length === 0) return;
    try {
      const attachments = await readComposerAttachmentsFromFiles(files, activeAttachments);
      if (attachments.length === 0) return;
      await updateSnapshot(setSnapshot, () => api.addSessionAttachments(activeTab, attachments));
    } catch (error) {
      console.error("[renderer] addSessionAttachments failed", error);
    }
  };

  const handleComposerPaste = (event: ReactClipboardEvent<HTMLDivElement>) => {
    const files = extractImageFilesFromClipboardData(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    void addDroppedOrPastedFiles(files);
  };

  const handleComposerDrop = (event: ReactDragEvent<HTMLElement>) => {
    if (!hasFilesInDataTransfer(event.dataTransfer)) return;
    event.preventDefault();
    const files = extractFilesFromDataTransfer(event.dataTransfer);
    void addDroppedOrPastedFiles(files);
  };

  const paneStyle: (CSSProperties & { "--side-chat-ratio": string }) | undefined =
    ratio === undefined ? undefined : { "--side-chat-ratio": `${ratio}cqw` };

  const displayedTabs = useMemo(() => {
    if (!dragOrderKeys) return tabs;
    const byKey = new Map(
      tabs.map((tab) => [sidePaneTabKey(tab.workspaceId, tab.sessionId), tab] as const),
    );
    const ordered: SidePaneTab[] = [];
    const seen = new Set<string>();
    for (const key of dragOrderKeys) {
      const tab = byKey.get(key);
      if (tab && !seen.has(key)) {
        seen.add(key);
        ordered.push(tab);
      }
    }
    for (const tab of tabs) {
      const key = sidePaneTabKey(tab.workspaceId, tab.sessionId);
      if (!seen.has(key)) ordered.push(tab);
    }
    return ordered;
  }, [tabs, dragOrderKeys]);

  const commitTabReorder = (nextKeys: readonly string[] | null) => {
    setDraggedTabKey(null);
    setDragOrderKeys(null);
    if (!nextKeys) return;
    const originalKeys = tabs.map((t) => sidePaneTabKey(t.workspaceId, t.sessionId));
    const changed =
      nextKeys.length === originalKeys.length &&
      nextKeys.some((k, i) => k !== originalKeys[i]);
    if (!changed) return;
    void updateSnapshot(setSnapshot, () => api.reorderSidePaneTabs(nextKeys)).catch(
      (error: unknown) => {
        console.error("[renderer] reorderSidePaneTabs failed", error);
      },
    );
  };

  return (
    <aside
      ref={paneRef}
      id={panelId}
      className="side-chat-pane"
      data-testid="side-chat-pane"
      style={paneStyle}
      aria-label="Side chats"
      onPointerDown={() => {
        if (!activeTab || !activeSession?.hasUnseenUpdate) return;
        void updateSnapshot(setSnapshot, () => api.markSessionRead(activeTab)).catch(
          (error: unknown) => {
            console.error("[renderer] markSessionRead(side-pane) failed", error);
          },
        );
      }}
    >
      <PaneResizeHandle
        className="side-chat-pane__resize-handle"
        label="Resize side chats pane"
        controls={panelId}
        edge="left"
        bounds={(_pane, container) => ({
          min: SIDE_CHAT_WIDTH_RANGE.min,
          max: Math.min(
            SIDE_CHAT_WIDTH_RANGE.max,
            Math.max(SIDE_CHAT_WIDTH_RANGE.min, container.clientWidth - 280),
          ),
        })}
        onResize={updateRatioFromPx}
        onReset={reset}
      />

      <div
        className="side-chat-pane__tabbar"
        role="tablist"
        aria-label="Side chat tabs"
        onDoubleClick={(event) => {
          const target = event.target;
          if (
            !(target instanceof HTMLElement) ||
            target.closest("button, .side-chat-pane__tab, .side-chat-pane__tabbar-actions")
          ) {
            return;
          }
          void api.toggleWindowMaximize().catch((error: unknown) => {
            console.error("[renderer] toggleWindowMaximize failed", error);
          });
        }}
      >
        <div
          className="side-chat-pane__tabs"
          onDragOver={(event) => {
            if (!draggedTabKey) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
          }}
          onDrop={(event) => {
            if (!draggedTabKey) return;
            event.preventDefault();
            dragCommittedRef.current = true;
            commitTabReorder(dragOrderKeys);
          }}
        >
          {displayedTabs.map((tab) => {
            const key = sidePaneTabKey(tab.workspaceId, tab.sessionId);
            const info = sessionLookup.get(key);
            const title = info?.session.title ?? "Thread";
            const running = info?.session.status === "running";
            const isActive = key === activeTabKey;
            const isDragging = draggedTabKey === key;
            return (
              <div
                key={key}
                className={`side-chat-pane__tab${isActive ? " side-chat-pane__tab--active" : ""}${isDragging ? " side-chat-pane__tab--dragging" : ""}`}
                role="tab"
                aria-selected={isActive}
                data-side-tab-key={key}
                draggable={tabs.length > 1}
                onDragStart={(event) => {
                  if (tabs.length <= 1) return;
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", key);
                  dragCommittedRef.current = false;
                  setDraggedTabKey(key);
                  setDragOrderKeys(tabs.map((t) => sidePaneTabKey(t.workspaceId, t.sessionId)));
                }}
                onDragEnd={() => {
                  if (!dragCommittedRef.current) {
                    setDraggedTabKey(null);
                    setDragOrderKeys(null);
                  }
                  dragCommittedRef.current = false;
                }}
                onDragOver={(event) => {
                  if (!draggedTabKey || draggedTabKey === key) return;
                  event.preventDefault();
                  event.stopPropagation();
                  event.dataTransfer.dropEffect = "move";
                  setDragOrderKeys((current) => {
                    const keys =
                      current ?? tabs.map((t) => sidePaneTabKey(t.workspaceId, t.sessionId));
                    const fromIdx = keys.indexOf(draggedTabKey);
                    const toIdx = keys.indexOf(key);
                    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return current;
                    const next = [...keys];
                    const [moved] = next.splice(fromIdx, 1);
                    next.splice(toIdx, 0, moved!);
                    return next;
                  });
                }}
                onDrop={(event) => {
                  if (!draggedTabKey) return;
                  event.preventDefault();
                  event.stopPropagation();
                  dragCommittedRef.current = true;
                  commitTabReorder(dragOrderKeys);
                }}
              >
                <button
                  type="button"
                  className="side-chat-pane__tab-select"
                  onMouseEnter={(event) => {
                    const titleEl = event.currentTarget.querySelector<HTMLElement>(
                      ".side-chat-pane__tab-title",
                    );
                    event.currentTarget.title =
                      titleEl && titleEl.scrollWidth > titleEl.clientWidth ? title : "";
                  }}
                  onClick={() => {
                    void updateSnapshot(setSnapshot, () => api.activateSidePaneTab(tab)).catch(
                      (error: unknown) => {
                        console.error("[renderer] activateSidePaneTab failed", error);
                      },
                    );
                  }}
                >
                  {running ? <span className="side-chat-pane__tab-dot" aria-hidden="true" /> : null}
                  <span className="side-chat-pane__tab-title">{title}</span>
                </button>
                <button
                  type="button"
                  className="side-chat-pane__tab-close"
                  aria-label={`Close and archive ${title}`}
                  title={
                    info?.session.pinnedAt ||
                    (tab.workspaceId === selectedWorkspace?.id &&
                      tab.sessionId === selectedSession?.id)
                      ? `Close ${title}`
                      : `Close and archive ${title}`
                  }
                  onClick={(event) => {
                    event.stopPropagation();
                    const isMainOrPinned =
                      Boolean(info?.session.pinnedAt) ||
                      (tab.workspaceId === selectedWorkspace?.id &&
                        tab.sessionId === selectedSession?.id);
                    void updateSnapshot(setSnapshot, async () => {
                      const next = await api.closeSidePaneTab(tab);
                      return isMainOrPinned ? next : api.archiveSession(tab);
                    }).catch((error: unknown) => {
                      console.error("[renderer] closeSidePaneTab/archiveSession failed", error);
                    });
                  }}
                >
                  <CloseIcon />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="icon-button side-chat-pane__add"
            aria-label="Fork current thread to side pane"
            title="Fork current thread into a new side tab"
            disabled={!selectedWorkspace || !selectedSession || forking}
            onClick={() => handleForkCurrentToSidePane()}
          >
            <PlusIcon />
          </button>
        </div>
        <div className="side-chat-pane__tabbar-actions">
          {activeTab ? (
            <>
              <button
                type="button"
                className="topbar__thread-id side-chat-pane__thread-id"
                data-testid="side-pane-thread-id"
                title={
                  copiedSideId
                    ? "Copied thread ID"
                    : `Copy side thread ID: ${activeTab.sessionId}`
                }
                onClick={() => {
                  void navigator.clipboard
                    .writeText(activeTab.sessionId)
                    .then(() => {
                      setCopiedSideId(true);
                      window.setTimeout(() => setCopiedSideId(false), 1500);
                    })
                    .catch((error: unknown) => {
                      console.error("[renderer] copy side sessionId failed", error);
                    });
                }}
              >
                <span>{activeTab.sessionId.slice(0, 8)}</span>
                {copiedSideId ? <CheckIcon /> : <CopyIcon />}
              </button>
              <button
                type="button"
                className="topbar__thread-id side-chat-pane__thread-id"
                data-testid="side-pane-thread-log-path"
                title={
                  copiedSidePath
                    ? "Copied log path"
                    : activeSession?.sessionFilePath
                      ? `Copy log path: ${activeSession.sessionFilePath}`
                      : "Copy side thread log path"
                }
                onClick={() => {
                  void Promise.resolve(
                    activeSession?.sessionFilePath ??
                      api.getSessionFilePath({
                        workspaceId: activeTab.workspaceId,
                        sessionId: activeTab.sessionId,
                      }),
                  )
                    .then((filePath) => {
                      if (!filePath) return;
                      return navigator.clipboard.writeText(filePath).then(() => {
                        setCopiedSidePath(true);
                        window.setTimeout(() => setCopiedSidePath(false), 1500);
                      });
                    })
                    .catch((error: unknown) => {
                      console.error("[renderer] copy side sessionFilePath failed", error);
                    });
                }}
              >
                <span>Log</span>
                {copiedSidePath ? <CheckIcon /> : <CopyIcon />}
              </button>
              <button
                type="button"
                className="side-chat-pane__focus-main"
                title="Promote this side chat to the left sidebar without archiving"
                onClick={() => {
                  void updateSnapshot(setSnapshot, () => api.closeSidePaneTab(activeTab)).catch(
                    (error: unknown) => {
                      console.error("[renderer] promote to sidebar failed", error);
                    },
                  );
                }}
              >
                Sidebar
              </button>
              <button
                type="button"
                className="side-chat-pane__focus-main"
                title="Promote to sidebar and open in the main pane"
                onClick={() => {
                  void updateSnapshot(setSnapshot, () => api.closeSidePaneTab(activeTab))
                    .then(() => {
                      onFocusInMain(activeTab);
                    })
                    .catch((error: unknown) => {
                      console.error("[renderer] focus in main failed", error);
                    });
                }}
              >
                Main
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="icon-button"
            aria-label="Hide side chats pane"
            title="Hide side chats pane"
            onClick={() => {
              void updateSnapshot(setSnapshot, () => api.setSidePaneOpen(false)).catch(
                (error: unknown) => {
                  console.error("[renderer] setSidePaneOpen failed", error);
                },
              );
            }}
          >
            <CloseIcon />
          </button>
        </div>
      </div>

      {forkError ? (
        <div className="side-chat-pane__error" role="alert">
          <span>{forkError}</span>
          <button type="button" className="icon-button" onClick={() => setForkError(null)}>
            <CloseIcon />
          </button>
        </div>
      ) : null}

      {activeTab && activeWorkspace && activeSession ? (
        <>
          <section className="canvas canvas--thread side-chat-pane__canvas">
            <div className="conversation conversation--thread">
              <ConversationTimeline
                key={activeTabKey}
                transcript={preCompaction.combinedTranscript}
                running={isRunning}
                isTranscriptLoading={isTranscriptLoading}
                transcriptFailed={activeTranscriptFailed}
                onRetryTranscript={() => {
                  if (!activeTabKey) return;
                  setTranscriptFailedByKey((current) => ({
                    ...current,
                    [activeTabKey]: { retrying: true },
                  }));
                  setTranscriptRetryNonce((n) => n + 1);
                }}
                viewport={viewport}
                threadSearch={threadSearch}
                onOpenWorkspaceFileLine={onOpenWorkspaceFileLine}
                extensionToolLabels={extensionToolLabels}
                workspacePath={activeWorkspace.path}
                onForkFromMessage={(messageIndex, _preview, sourceMessageId) =>
                  handleForkCurrentToSidePane(messageIndex, sourceMessageId)
                }
                onForkToSideChat={(messageIndex, sourceMessageId) =>
                  handleForkCurrentToSidePane(messageIndex, sourceMessageId)
                }
                annotations={annotations}
                platform={api.platform}
                canLoadPreCompaction={preCompaction.canLoadPreCompaction}
                loadingPreCompaction={preCompaction.loadingPreCompaction}
                onLoadPreCompaction={preCompaction.loadPreCompaction}
              />
            </div>
          </section>
          <ComposerPanel
            key={activeTabKey}
            activeSlashCommand={slashMenu.activeSlashFlow?.command}
            activeSlashCommandMeta={slashMenu.activeSlashFlow?.command?.description}
            attachments={activeAttachments}
            queuedMessages={activeQueuedMessages}
            composerDraft={activeDraft}
            composerRef={composerRef}
            runtime={activeModelRuntime}
            usage={activeTabKey ? snapshot.sessionUsageBySession[activeTabKey] : undefined}
            extensionFlags={snapshot.extensionFlagsBySession[activeTabKey]}
            provider={resolvedProvider}
            modelId={resolvedModelId}
            thinkingLevel={resolvedThinkingLevel}
            onClearSlashCommand={slashMenu.resetSlashUi}
            onComposerKeyDown={handleComposerKeyDown}
            onComposerPaste={handleComposerPaste}
            onComposerDrop={handleComposerDrop}
            onPickAttachments={() => {
              void updateSnapshot(setSnapshot, () => api.pickSessionAttachments(activeTab)).catch(
                (error: unknown) => {
                  console.error("[renderer] pickSessionAttachments failed", error);
                },
              );
            }}
            onRemoveAttachment={(attachmentId) => {
              void updateSnapshot(setSnapshot, () =>
                api.removeSessionAttachment(activeTab, attachmentId),
              ).catch((error: unknown) => {
                console.error("[renderer] removeSessionAttachment failed", error);
              });
            }}
            onEditQueuedMessage={(messageId) => {
              const targetMsg = activeQueuedMessages.find((m) => m.id === messageId);
              if (targetMsg?.text) {
                setActiveDraft(targetMsg.text);
              }
              void updateSnapshot(setSnapshot, () =>
                api.removeSessionQueuedMessage(activeTab, messageId),
              ).catch((error: unknown) => {
                console.error("[renderer] removeSessionQueuedMessage failed", error);
              });
            }}
            onCancelQueuedEdit={() => undefined}
            onRemoveQueuedMessage={(messageId) => {
              void updateSnapshot(setSnapshot, () =>
                api.removeSessionQueuedMessage(activeTab, messageId),
              ).catch((error: unknown) => {
                console.error("[renderer] removeSessionQueuedMessage failed", error);
              });
            }}
            onSteerQueuedMessage={(messageId) => {
              void updateSnapshot(setSnapshot, () =>
                api.steerSessionQueuedMessage(activeTab, messageId),
              ).catch((error: unknown) => {
                console.error("[renderer] steerSessionQueuedMessage failed", error);
              });
            }}
            onSelectSlashCommand={(command) => {
              slashMenu.applySlashCommandSelection(command, "click");
            }}
            onSelectSlashOption={(option) => {
              slashMenu.applySlashOptionSelection(option);
            }}
            onSetModel={(provider, modelId) => {
              void updateSnapshot(setSnapshot, () =>
                api.setSessionModel(activeTab.workspaceId, activeTab.sessionId, provider, modelId),
              ).catch((error: unknown) => {
                console.error("[renderer] setSessionModel failed", error);
              });
            }}
            onSetThinking={(level) => {
              void updateSnapshot(setSnapshot, () =>
                api.setSessionThinkingLevel(
                  activeTab.workspaceId,
                  activeTab.sessionId,
                  level as NonNullable<RuntimeSnapshot["settings"]["defaultThinkingLevel"]>,
                ),
              ).catch((error: unknown) => {
                console.error("[renderer] setSessionThinkingLevel failed", error);
              });
            }}
            modelOnboarding={modelOnboarding}
            onOpenModelSettings={(section) =>
              onOpenSettings(activeWorkspace.rootWorkspaceId ?? activeWorkspace.id, section)
            }
            onSubmit={() => {
              if (isRunning && !activeDraft.trim() && activeAttachments.length === 0) {
                void updateSnapshot(setSnapshot, () => api.cancelSessionRun(activeTab)).catch(
                  (error: unknown) => {
                    console.error("[renderer] cancelSessionRun failed", error);
                  },
                );
                return;
              }
              handleSubmit();
            }}
            onStop={() => {
              void updateSnapshot(setSnapshot, () => api.cancelSessionRun(activeTab)).catch(
                (error: unknown) => {
                  console.error("[renderer] cancelSessionRun failed", error);
                },
              );
            }}
            selectedSession={activeSession}
            selectedSlashCommand={
              slashMenu.activeSlashOptionCommand ?? slashMenu.selectedSlashCommand
            }
            selectedSlashOption={slashMenu.selectedSlashOption}
            slashOptionEmptyState={slashMenu.slashOptionEmptyState}
            setComposerDraft={setActiveDraft}
            showSlashOptionMenu={slashMenu.showSlashOptionMenu}
            showSlashMenu={slashMenu.showSlashMenu}
            slashOptions={slashMenu.slashOptions}
            slashSections={slashMenu.slashSections}
            showMentionMenu={mentionMenu.showMentionMenu}
            mentionOptions={mentionMenu.mentionOptions}
            selectedMentionIndex={mentionMenu.selectedIndex}
            onSelectMention={mentionMenu.insertMention}
            onEnableMentionExtension={mentionMenu.enableMentionExtension}
            extensionDockExpanded={false}
            onToggleExtensionDock={() => undefined}
            onDismissExtensionDock={() => undefined}
            annotations={annotations}
          />
        </>
      ) : (
        <div className="side-chat-pane__empty side-chat-pane__empty--center">
          <p>Fork the current thread or right-click any thread → &ldquo;Open in side pane&rdquo;.</p>
          <button
            type="button"
            className="button button--primary"
            disabled={!selectedWorkspace || !selectedSession || forking}
            onClick={() => handleForkCurrentToSidePane()}
          >
            {forking ? "Forking…" : "Fork current thread here"}
          </button>
        </div>
      )}
    </aside>
  );
}
