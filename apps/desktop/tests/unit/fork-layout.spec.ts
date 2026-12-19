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

test("buildThreadSidebarModel attaches active scheduledTask metadata to target/origin and rolls up from side-pane tabs, ignoring paused/runs", () => {
  const base = createEmptyDesktopAppState();
  const state: DesktopAppState = {
    ...base,
    selectedWorkspaceId: "ws-1",
    selectedSessionId: "parent-with-side",
    workspaces: [
      {
        id: "ws-1",
        name: "precog8",
        path: "/tmp/precog8",
        kind: "primary",
        sessions: [
          {
            id: "origin-1",
            title: "Origin thread",
            updatedAt: "2026-12-19T10:00:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
          {
            id: "target-1",
            title: "Target thread",
            updatedAt: "2026-12-19T10:01:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
          {
            id: "run-1",
            title: "Historical run thread",
            updatedAt: "2026-12-19T10:02:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
          {
            id: "paused-1",
            title: "Paused thread",
            updatedAt: "2026-12-19T10:03:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
          {
            id: "parent-with-side",
            title: "Parent with timed side chat",
            updatedAt: "2026-12-19T10:04:00.000Z",
            status: "idle",
            hasUnseenUpdate: false,
          },
          {
            id: "side-timed",
            title: "Side chat with timer",
            updatedAt: "2026-12-19T10:05:00.000Z",
            status: "idle",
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
      sidePaneBySession: {
        "ws-1:parent-with-side": {
          open: true,
          tabs: [{ workspaceId: "ws-1", sessionId: "side-timed" }],
          activeTabKey: "ws-1:side-timed",
        },
      },
    },
    scheduledTasks: [
      {
        id: "task-1",
        title: "Check checkpoints every 2h",
        instruction: "Check HF",
        status: "active",
        schedule: { kind: "interval", everyMs: 7200000 },
        target: { kind: "existing-thread", workspaceId: "ws-1", sessionId: "target-1" },
        originSessionId: "origin-1",
        createdAt: "2026-12-19T10:00:00.000Z",
        updatedAt: "2026-12-19T10:00:00.000Z",
        nextRunAt: "2026-12-19T12:00:00.000Z",
        runs: [
          {
            id: "r1",
            sessionId: "run-1",
            workspaceId: "ws-1",
            firedAt: "2026-12-19T10:02:00.000Z",
            instruction: "Check HF",
            outcome: "started",
          },
        ],
      },
      {
        id: "task-side",
        title: "Side chat timer",
        instruction: "Check",
        status: "active",
        schedule: { kind: "interval", everyMs: 3600000 },
        target: { kind: "existing-thread", workspaceId: "ws-1", sessionId: "side-timed" },
        originSessionId: "side-timed",
        createdAt: "2026-12-19T10:05:00.000Z",
        updatedAt: "2026-12-19T10:05:00.000Z",
        runs: [],
      },
      {
        id: "task-paused",
        title: "Paused task",
        instruction: "Paused",
        status: "paused",
        schedule: { kind: "interval", everyMs: 900000 },
        target: { kind: "existing-thread", workspaceId: "ws-1", sessionId: "paused-1" },
        createdAt: "2026-12-19T08:00:00.000Z",
        updatedAt: "2026-12-19T09:00:00.000Z",
        runs: [],
      },
    ],
  };

  const model = buildThreadSidebarModel(state);
  const byId = new Map(model.workspaceGroups[0]!.threads.map((t) => [t.session.id, t]));
  expect(byId.get("origin-1")?.scheduledTask?.status).toBe("active");
  expect(byId.get("target-1")?.scheduledTask?.status).toBe("active");
  expect(byId.get("parent-with-side")?.scheduledTask?.status).toBe("active");
  expect(byId.get("run-1")?.scheduledTask).toBeUndefined();
  expect(byId.get("paused-1")?.scheduledTask).toBeUndefined();
});
