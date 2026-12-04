import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createEmptyDesktopAppState, type DesktopAppState } from "../../contracts/desktop-state";
import {
  readForkLayoutState,
  writeForkLayoutState,
} from "../../electron/persistence/fork-layout-store";
import { buildThreadSidebarModel } from "../../src/features/threads/thread-groups";

test("fork-layout-store round-trips categories, fork links, and side-pane tabs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-gui-fork-layout-"));
  try {
    const filePath = join(dir, "fork-layout-state.json");
    const initial = await readForkLayoutState(filePath);
    expect(initial.categories).toEqual([]);
    expect(initial.forkLinks).toEqual([]);
    expect(initial.sidePaneBySession).toEqual({});

    await writeForkLayoutState(filePath, {
      version: 1,
      forkLinks: [
        {
          id: "fork:ws-1:child-1",
          parentWorkspaceId: "ws-1",
          parentSessionId: "parent-1",
          childWorkspaceId: "ws-1",
          childSessionId: "child-1",
          title: "Forked child",
          status: "complete",
        },
      ],
      categories: [
        { id: "cat-wait", name: "Waiting" },
        { id: "cat-done", name: "Done", collapsed: true },
      ],
      categoryIdBySession: {
        "ws-1:parent-1": "cat-wait",
        "ws-1:orphan": "missing-cat",
      },
      sidePaneBySession: {
        "ws-1:parent-1": {
          open: true,
          tabs: [{ workspaceId: "ws-1", sessionId: "child-1" }],
          activeTabKey: "ws-1:child-1",
        },
      },
    });

    const loaded = await readForkLayoutState(filePath);
    expect(loaded.categories).toEqual([
      { id: "cat-wait", name: "Waiting" },
      { id: "cat-done", name: "Done", collapsed: true },
    ]);
    expect(loaded.categoryIdBySession).toEqual({ "ws-1:parent-1": "cat-wait" });
    expect(loaded.forkLinks).toHaveLength(1);
    expect(loaded.forkLinks[0]?.parentSessionId).toBe("parent-1");
    expect(loaded.sidePaneBySession["ws-1:parent-1"]).toEqual({
      open: true,
      tabs: [{ workspaceId: "ws-1", sessionId: "child-1" }],
      activeTabKey: "ws-1:child-1",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildThreadSidebarModel groups categorized threads with their nested forks", () => {
  const base = createEmptyDesktopAppState();
  const state: DesktopAppState = {
    ...base,
    workspaces: [
      {
        id: "ws-1",
        name: "precog8",
        path: "/tmp/precog8",
        kind: "primary",
        sessions: [
          {
            id: "parent-1",
            title: "Main task",
            updatedAt: "2026-12-03T00:00:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
          {
            id: "child-1",
            title: "Main task (fork)",
            updatedAt: "2026-12-03T01:00:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
          {
            id: "other-1",
            title: "Uncategorized task",
            updatedAt: "2026-12-03T02:00:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
        ],
      },
    ],
    childThreadLinks: [
      {
        id: "fork:ws-1:child-1",
        parentWorkspaceId: "ws-1",
        parentSessionId: "parent-1",
        childWorkspaceId: "ws-1",
        childSessionId: "child-1",
        title: "Main task (fork)",
        status: "complete",
      },
    ],
    forkLayout: {
      version: 1,
      forkLinks: [],
      categories: [{ id: "cat-wait", name: "Waiting" }],
      categoryIdBySession: { "ws-1:parent-1": "cat-wait" },
      sidePaneBySession: {},
    },
  };

  const model = buildThreadSidebarModel(state);
  expect(model.categoryGroups).toHaveLength(1);
  expect(model.categoryGroups[0]?.category.name).toBe("Waiting");
  expect(model.categoryGroups[0]?.threads.map((t) => t.session.id)).toEqual(["parent-1"]);
  expect(model.categoryGroups[0]?.threads[0]?.children?.map((c) => c.session.id)).toEqual([
    "child-1",
  ]);
  expect(model.workspaceGroups[0]?.threads.map((t) => t.session.id)).toEqual(["other-1"]);
});

test("buildThreadSidebarModel omits unpinned side-pane tabs from the left sidebar", () => {
  const base = createEmptyDesktopAppState();
  const state: DesktopAppState = {
    ...base,
    selectedWorkspaceId: "ws-1",
    selectedSessionId: "parent-1",
    workspaces: [
      {
        id: "ws-1",
        name: "precog8",
        path: "/tmp/precog8",
        kind: "primary",
        sessions: [
          {
            id: "parent-1",
            title: "Main task",
            updatedAt: "2026-12-03T00:00:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
          {
            id: "side-fork-1",
            title: "Main task (fork)",
            updatedAt: "2026-12-03T01:00:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
        ],
      },
    ],
    childThreadLinks: [
      {
        id: "fork:ws-1:side-fork-1",
        parentWorkspaceId: "ws-1",
        parentSessionId: "parent-1",
        childWorkspaceId: "ws-1",
        childSessionId: "side-fork-1",
        title: "Main task (fork)",
        status: "complete",
      },
    ],
    forkLayout: {
      version: 1,
      forkLinks: [],
      categories: [],
      categoryIdBySession: {},
      sidePaneBySession: {
        "ws-1:parent-1": {
          open: true,
          tabs: [{ workspaceId: "ws-1", sessionId: "side-fork-1" }],
          activeTabKey: "ws-1:side-fork-1",
        },
      },
    },
  };

  const model = buildThreadSidebarModel(state);
  expect(model.workspaceGroups[0]?.threads.map((t) => t.session.id)).toEqual(["parent-1"]);
  expect(model.workspaceGroups[0]?.threads[0]?.children).toBeUndefined();
});

test("buildThreadSidebarModel rolls up running side-pane tab status onto parent until promoted", () => {
  const base = createEmptyDesktopAppState();
  const makeState = (inSidePane: boolean): DesktopAppState => ({
    ...base,
    selectedWorkspaceId: "ws-1",
    selectedSessionId: "parent-1",
    workspaces: [
      {
        id: "ws-1",
        name: "precog8",
        path: "/tmp/precog8",
        kind: "primary",
        sessions: [
          {
            id: "parent-1",
            title: "Main task",
            updatedAt: "2026-12-03T00:00:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
          {
            id: "side-fork-1",
            title: "Main task (fork)",
            updatedAt: "2026-12-03T01:00:00.000Z",
            status: "running",
            hasUnseenUpdate: false,
          },
        ],
      },
    ],
    forkLayout: {
      version: 1,
      forkLinks: [],
      categories: [],
      categoryIdBySession: {},
      sidePaneBySession: inSidePane
        ? {
            "ws-1:parent-1": {
              open: true,
              tabs: [{ workspaceId: "ws-1", sessionId: "side-fork-1" }],
              activeTabKey: "ws-1:side-fork-1",
            },
          }
        : {},
    },
  });

  const whileInSidePane = buildThreadSidebarModel(makeState(true));
  expect(whileInSidePane.workspaceGroups[0]?.threads[0]?.sidePaneStatus).toBe("running");

  const afterPromoted = buildThreadSidebarModel(makeState(false));
  expect(afterPromoted.workspaceGroups[0]?.threads[0]?.sidePaneStatus).toBeUndefined();
});
