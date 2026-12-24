import type { ReactNode } from "react";
import type { SessionRecord, ThreadCategory } from "../../../contracts/desktop-state";
import { formatShortcut } from "../../../contracts/ipc";
import {
  ArchiveIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  ForkIcon,
  PencilIcon,
  PinIcon,
  RestoreIcon,
} from "../../ui/icons";

/**
 * The one list of things a thread can do. The thread header menu, the sidebar
 * row's right-click menu and the command palette all render this list, so they
 * cannot drift apart.
 */
export type ThreadActionId =
  | "open-in-side-pane"
  | "assign-category"
  | "rename-thread"
  | "pin-thread"
  | "archive-thread"
  | "restore-thread"
  | "mark-read"
  | "scheduled-task"
  | "copy-session-id"
  | "copy-session-file-path";

export interface ThreadAction {
  readonly id: ThreadActionId;
  readonly title: string;
  readonly icon: ReactNode;
  readonly hint?: string;
  readonly run: () => void;
}

/** The thread an action applies to. Sidebar entries and the open thread both fit. */
export interface ThreadActionSubject {
  readonly workspaceId: string;
  readonly session: SessionRecord;
}

export interface ThreadActionHandlers {
  readonly platform: NodeJS.Platform;
  readonly hasScheduledTask: (subject: ThreadActionSubject) => boolean;
  readonly startRename: (subject: ThreadActionSubject) => void;
  readonly setPinned: (subject: ThreadActionSubject, pinned: boolean) => void;
  readonly archive: (subject: ThreadActionSubject) => void;
  readonly restore: (subject: ThreadActionSubject) => void;
  readonly markRead: (subject: ThreadActionSubject) => void;
  readonly openScheduledTask: (subject: ThreadActionSubject) => void;
  readonly copySessionId: (subject: ThreadActionSubject) => void;
  readonly copySessionFilePath: (subject: ThreadActionSubject) => void;
  readonly openInSidePane?: (subject: ThreadActionSubject) => void;
  readonly categories?: readonly ThreadCategory[];
  readonly currentCategoryId?: (subject: ThreadActionSubject) => string | undefined;
  readonly assignCategory?: (subject: ThreadActionSubject, categoryId: string | null) => void;
}

export function renameThreadShortcut(platform: NodeJS.Platform): string {
  return formatShortcut(platform, "R", { shift: true });
}

export function archiveThreadShortcut(platform: NodeJS.Platform): string {
  return formatShortcut(platform, "A", { shift: true });
}

export function buildThreadActions(
  subject: ThreadActionSubject,
  handlers: ThreadActionHandlers,
): readonly ThreadAction[] {
  const { session } = subject;
  const archived = Boolean(session.archivedAt);
  const pinned = Boolean(session.pinnedAt);
  const actions: ThreadAction[] = [];
  if (!archived && handlers.openInSidePane) {
    actions.push({
      id: "open-in-side-pane",
      title: "Open in side pane",
      icon: <ForkIcon />,
      run: () => handlers.openInSidePane?.(subject),
    });
  }
  actions.push({
    id: "rename-thread",
    title: "Rename thread",
    icon: <PencilIcon />,
    hint: renameThreadShortcut(handlers.platform),
    run: () => handlers.startRename(subject),
  });
  if (!archived && handlers.assignCategory && (handlers.categories?.length ?? 0) > 0) {
    const activeCatId = handlers.currentCategoryId?.(subject);
    for (const cat of handlers.categories ?? []) {
      const isAssigned = activeCatId === cat.id;
      actions.push({
        id: "assign-category",
        title: isAssigned ? `Remove from "${cat.name}"` : `Move to "${cat.name}"`,
        icon: isAssigned ? <CheckIcon /> : <FolderIcon />,
        run: () => handlers.assignCategory?.(subject, isAssigned ? null : cat.id),
      });
    }
  }
  if (archived) {
    actions.push({
      id: "restore-thread",
      title: "Restore thread",
      icon: <RestoreIcon />,
      run: () => handlers.restore(subject),
    });
  } else {
    actions.push(
      {
        id: "pin-thread",
        title: pinned ? "Unpin thread" : "Pin thread",
        icon: <PinIcon filled={pinned} />,
        run: () => handlers.setPinned(subject, !pinned),
      },
      {
        id: "archive-thread",
        title: "Archive thread",
        icon: <ArchiveIcon />,
        hint: archiveThreadShortcut(handlers.platform),
        run: () => handlers.archive(subject),
      },
    );
  }
  if (session.hasUnseenUpdate) {
    actions.push({
      id: "mark-read",
      title: "Mark as read",
      icon: <CheckIcon />,
      run: () => handlers.markRead(subject),
    });
  }
  actions.push(
    {
      id: "scheduled-task",
      title: handlers.hasScheduledTask(subject) ? "Edit scheduled task…" : "Add scheduled task…",
      icon: <ClockIcon />,
      run: () => handlers.openScheduledTask(subject),
    },
    {
      id: "copy-session-id",
      title: "Copy session ID",
      icon: <CopyIcon />,
      run: () => handlers.copySessionId(subject),
    },
    {
      id: "copy-session-file-path",
      title: "Copy log path",
      icon: <CopyIcon />,
      run: () => handlers.copySessionFilePath(subject),
    },
  );
  return actions;
}

interface ThreadActionsMenuProps {
  readonly actions: readonly ThreadAction[];
  readonly className: string;
}

export function ThreadActionsMenu({ actions, className }: ThreadActionsMenuProps) {
  return (
    <div className={`workspace-menu ${className}`} role="menu">
      {actions.map((action) => (
        <button
          key={`${action.id}:${action.title}`}
          className="workspace-menu__item"
          data-thread-action={action.id}
          type="button"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            action.run();
          }}
        >
          <span>{action.title}</span>
          {action.hint ? (
            <span className="workspace-menu__shortcut" aria-hidden="true">
              {action.hint}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  );
}
