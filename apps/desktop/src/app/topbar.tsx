import { useEffect, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { AppView, WorkspaceRecord, WorktreeRecord } from "../../contracts/desktop-state";
import { getSidePanelToggleShortcutLabel, type PiDesktopApi } from "../../contracts/ipc";
import { CheckIcon, CopyIcon, SidePanelIcon } from "../ui/icons";

interface TopbarProps {
  readonly activeView: AppView;
  readonly sessionTitle?: string;
  readonly sessionId?: string;
  readonly sessionFilePath?: string;
  readonly children?: ReactNode;
  readonly rootWorkspace: WorkspaceRecord | undefined;
  readonly selectedWorkspace: WorkspaceRecord | undefined;
  readonly selectedWorktree: WorktreeRecord | undefined;
  readonly api: PiDesktopApi;
  readonly panelAvailable: boolean;
  readonly panelVisible: boolean;
  /** Rendered in the actions cluster, next to the side-panel toggle. */
  readonly editorControl?: ReactNode;
  readonly onTogglePanel: () => void;
}

export function Topbar({
  activeView,
  sessionTitle,
  sessionId,
  sessionFilePath,
  children,
  rootWorkspace,
  selectedWorkspace,
  selectedWorktree,
  api,
  panelAvailable,
  panelVisible,
  editorControl,
  onTogglePanel,
}: TopbarProps) {
  const [copiedId, setCopiedId] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  useEffect(() => {
    setCopiedId(false);
    setCopiedPath(false);
  }, [sessionId]);

  const handleCopySessionId = () => {
    if (!sessionId) return;
    void navigator.clipboard
      .writeText(sessionId)
      .then(() => {
        setCopiedId(true);
        window.setTimeout(() => setCopiedId(false), 1500);
      })
      .catch((error: unknown) => {
        console.error("[renderer] copy sessionId failed", error);
      });
  };

  const handleCopySessionPath = () => {
    if (!sessionId || !selectedWorkspace) return;
    void Promise.resolve(
      sessionFilePath ??
        api.getSessionFilePath({
          workspaceId: selectedWorkspace.id,
          sessionId,
        }),
    )
      .then((filePath) => {
        if (!filePath) return;
        return navigator.clipboard.writeText(filePath).then(() => {
          setCopiedPath(true);
          window.setTimeout(() => setCopiedPath(false), 1500);
        });
      })
      .catch((error: unknown) => {
        console.error("[renderer] copy sessionFilePath failed", error);
      });
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.closest(".topbar__actions, .topbar__thread-id"))
      return;
    void api.toggleWindowMaximize().catch((error: unknown) => {
      console.error("[renderer] toggleWindowMaximize failed", error);
    });
  };
  const checkoutLabel =
    selectedWorkspace?.kind === "worktree"
      ? (selectedWorktree?.name ?? selectedWorkspace.branchName ?? selectedWorkspace.name)
      : selectedWorkspace?.branchName;

  return (
    <header className="topbar" data-testid="topbar" onDoubleClick={handleDoubleClick}>
      <div className="topbar__title">
        <span
          className="topbar__workspace"
          title={checkoutLabel ? `${rootWorkspace?.name ?? ""} · ${checkoutLabel}` : undefined}
        >
          {rootWorkspace ? rootWorkspace.name : "Open a folder to begin"}
        </span>
        {sessionTitle ? (
          <>
            <span className="topbar__separator">/</span>
            <h1
              className="chat-header__title"
              onMouseEnter={(event) => {
                const el = event.currentTarget;
                el.title = el.scrollWidth > el.clientWidth ? sessionTitle : "";
              }}
            >
              {sessionTitle}
            </h1>
            {sessionId ? (
              <>
                <button
                  type="button"
                  className="topbar__thread-id"
                  data-testid="topbar-thread-id"
                  title={copiedId ? "Copied thread ID" : `Copy thread ID: ${sessionId}`}
                  onClick={handleCopySessionId}
                >
                  <span>{sessionId.slice(0, 8)}</span>
                  {copiedId ? <CheckIcon /> : <CopyIcon />}
                </button>
                <button
                  type="button"
                  className="topbar__thread-id"
                  data-testid="topbar-thread-log-path"
                  title={
                    copiedPath
                      ? "Copied log path"
                      : sessionFilePath
                        ? `Copy log path: ${sessionFilePath}`
                        : "Copy thread log path"
                  }
                  onClick={handleCopySessionPath}
                >
                  <span>Log</span>
                  {copiedPath ? <CheckIcon /> : <CopyIcon />}
                </button>
              </>
            ) : null}
          </>
        ) : activeView === "threads" && checkoutLabel ? (
          <>
            <span className="topbar__separator">/</span>
            <span className="topbar__session">{checkoutLabel}</span>
          </>
        ) : activeView === "new-thread" && rootWorkspace ? (
          <>
            <span className="topbar__separator">/</span>
            <span className="topbar__session">New thread</span>
          </>
        ) : null}
      </div>
      <div className="topbar__actions">
        {children}
        {editorControl}
        {!panelVisible ? (
          <div className="shortcut-tooltip-wrap topbar__tooltip-wrap">
            <button
              type="button"
              aria-label="Toggle side panel"
              aria-pressed={panelVisible}
              aria-controls="task-workbench"
              data-testid="toggle-side-panel"
              className={`icon-button topbar__icon${panelVisible ? " icon-button--active" : ""}`}
              disabled={!panelAvailable}
              onClick={onTogglePanel}
            >
              <SidePanelIcon />
            </button>
            <span className="shortcut-tooltip topbar__tooltip" role="tooltip">
              <span>{panelVisible ? "Hide side panel" : "Show side panel"}</span>
              <kbd>{getSidePanelToggleShortcutLabel(api.platform)}</kbd>
            </span>
          </div>
        ) : null}
      </div>
    </header>
  );
}
