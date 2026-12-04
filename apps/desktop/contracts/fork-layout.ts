import type { ChildThreadLink } from "./desktop-state";

export interface ThreadCategory {
  readonly id: string;
  readonly name: string;
  readonly collapsed?: boolean;
}

export interface SidePaneTab {
  readonly workspaceId: string;
  readonly sessionId: string;
}

export interface SidePaneState {
  readonly open: boolean;
  readonly tabs: readonly SidePaneTab[];
  readonly activeTabKey?: string;
}

export interface ForkLayoutState {
  readonly version: 1;
  readonly forkLinks: readonly ChildThreadLink[];
  readonly categories: readonly ThreadCategory[];
  readonly categoryIdBySession: Readonly<Record<string, string>>;
  /** Per-main-thread side-chat panes, keyed by `${workspaceId}:${sessionId}`. */
  readonly sidePaneBySession: Readonly<Record<string, SidePaneState>>;
}

export const EMPTY_SIDE_PANE_STATE: SidePaneState = {
  open: false,
  tabs: [],
};

export function sidePaneTabKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}:${sessionId}`;
}

export function sidePaneForSession(
  layout: ForkLayoutState | undefined,
  sessionKey: string,
): SidePaneState {
  if (!layout || !sessionKey) return EMPTY_SIDE_PANE_STATE;
  return layout.sidePaneBySession[sessionKey] ?? EMPTY_SIDE_PANE_STATE;
}

export function allSidePaneTabKeys(layout: ForkLayoutState | undefined): Set<string> {
  const keys = new Set<string>();
  if (!layout) return keys;
  for (const pane of Object.values(layout.sidePaneBySession)) {
    for (const tab of pane.tabs) {
      keys.add(sidePaneTabKey(tab.workspaceId, tab.sessionId));
    }
  }
  return keys;
}

export function createEmptyForkLayoutState(): ForkLayoutState {
  return {
    version: 1,
    forkLinks: [],
    categories: [],
    categoryIdBySession: {},
    sidePaneBySession: {},
  };
}
