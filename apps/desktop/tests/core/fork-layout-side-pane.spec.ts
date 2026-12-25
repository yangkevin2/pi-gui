import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import {
  createNamedThread,
  emitTestSessionEvent,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
} from "../helpers/electron-app";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";

test("categories, nested forks, geometry, live streaming, and per-thread side-chat lifecycle", async () => {
  test.setTimeout(45_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("fork-layout-workspace");
  let mainSessionId = "";
  let mainWorkspaceId = "";

  const firstRun = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await firstRun.firstWindow();
    await createNamedThread(window, "Main task");
    const initialState = await getDesktopState(window);
    mainSessionId = initialState.selectedSessionId;
    mainWorkspaceId = initialState.selectedWorkspaceId;

    // 1. Create a sidebar category ("Waiting") and assign the main thread to it.
    await window.getByRole("button", { name: "New category" }).click();
    await window.getByLabel("New category name").fill("Waiting");
    await window.getByRole("button", { name: "Add" }).click();
    await expect(window.getByTestId("category-section")).toContainText("Waiting");

    const mainRow = window.locator(`[data-session-id="${mainSessionId}"]`);
    await mainRow.click({ button: "right" });
    await window.getByRole("button", { name: 'Move to "Waiting"' }).click();
    await expect(window.getByTestId("category-section")).toContainText("Main task");
  } finally {
    await firstRun.close();
  }

  // Append 14 long turns to the session file so the timeline definitely overflows the viewport.
  const sessionFile = await sessionFilePathFromCatalog(userDataDir, {
    workspaceId: mainWorkspaceId,
    sessionId: mainSessionId,
  });
  const turns: { role: "user" | "assistant"; text: string }[] = [];
  for (let i = 1; i <= 14; i += 1) {
    turns.push({
      role: "user",
      text: `Question ${i}: checking long transcript scroll behavior and non-overlap geometry.`,
    });
    turns.push({
      role: "assistant",
      text: `Answer ${i}: This is a multi-line response verifying that the side-chat timeline stays strictly above the composer and scrolls cleanly to the bottom when opened.\n\n- Bullet A for turn ${i}\n- Bullet B for turn ${i}`,
    });
  }
  await appendMessagesToSessionFile(sessionFile, turns);

  const secondRun = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await secondRun.firstWindow();

    // 2. Category survived restart, and main-thread messages show local timestamps.
    await expect(window.getByTestId("category-section")).toContainText("Waiting");
    await expect(window.getByTestId("category-section")).toContainText("Main task");
    await expect(window.getByTestId("message-timestamp").last()).toBeVisible();

    // 3. Click the one-click "Side chat" button directly on the last main-thread message
    //    (no popup dialog!) to open a forked side-chat tab.
    await expect(window.getByTestId("topbar-thread-id")).toHaveText(mainSessionId.slice(0, 8));
    await window.getByTestId("side-chat-from-message").last().click();
    const sidePane = window.getByTestId("side-chat-pane");
    await expect(sidePane).toBeVisible();
    await expect(sidePane.locator(".side-chat-pane__tab")).toHaveCount(1);
    await expect(sidePane.getByTestId("side-pane-thread-id")).toBeVisible();

    // Clicking the per-message Fork button inside the side chat opens a new tab in the SAME side pane.
    await sidePane.getByRole("button", { name: "Fork" }).last().click();
    await expect(sidePane.locator(".side-chat-pane__tab")).toHaveCount(2);
    // Close the extra fork tab so the rest of the test checks the 1-tab flow cleanly.
    await sidePane.locator(".side-chat-pane__tab").nth(1).locator(".side-chat-pane__tab-close").click();
    await expect(sidePane.locator(".side-chat-pane__tab")).toHaveCount(1);

    // Wait for the last turn to be rendered in the side pane.
    await expect(sidePane).toContainText("Answer 14:");

    // 4. Verify geometry: timeline stays strictly above composer (zero overlap),
    //    is scrollable, is scrolled to the bottom, and has a visible left divider.
    const timelineBox = await sidePane.locator(".timeline-pane").boundingBox();
    const composerBox = await sidePane.locator(".composer").boundingBox();
    expect(timelineBox).not.toBeNull();
    expect(composerBox).not.toBeNull();
    expect(timelineBox!.y + timelineBox!.height).toBeLessThanOrEqual(composerBox!.y + 2);

    const scrollMetrics = await sidePane.locator(".timeline-pane").evaluate((el) => ({
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }));
    expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight);
    expect(scrollMetrics.scrollTop + scrollMetrics.clientHeight).toBeGreaterThanOrEqual(
      scrollMetrics.scrollHeight - 40,
    );

    const borderLeft = await sidePane.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return { width: parseFloat(style.borderLeftWidth), color: style.borderLeftColor };
    });
    expect(borderLeft.width).toBeGreaterThanOrEqual(1);
    expect(borderLeft.color).not.toBe("rgba(0, 0, 0, 0)");

    // 5. Verify fork-layout-state.json & sidebar de-duplication:
    //    forked session is NOT duplicated in the left sidebar while open in the side pane.
    const forkLayoutRaw = JSON.parse(
      await readFile(join(userDataDir, "fork-layout-state.json"), "utf8"),
    ) as {
      version: number;
      categories: { name: string }[];
      forkLinks: { parentSessionId: string; childSessionId: string }[];
      sidePaneBySession: Record<string, { open: boolean; tabs: { sessionId: string }[] }>;
    };
    const ownerKey = `${mainWorkspaceId}:${mainSessionId}`;
    const ownerPane = forkLayoutRaw.sidePaneBySession[ownerKey];
    const forkedSessionId = ownerPane!.tabs[0]!.sessionId;
    expect(forkedSessionId).not.toBe(mainSessionId);
    await expect(window.locator(`.sidebar [data-session-id="${forkedSessionId}"]`)).toHaveCount(0);

    // 6. Verify live streaming updates + Working indicator in the side pane!
    const stateBeforeRun = await getDesktopState(window);
    const wsRecord = stateBeforeRun.workspaces.find((w) => w.id === mainWorkspaceId)!;
    const forkedRef = { workspaceId: mainWorkspaceId, sessionId: forkedSessionId };
    const wsRef = { workspaceId: wsRecord.id, path: wsRecord.path, displayName: wsRecord.name };
    const runId = "side-run-1";
    const startedAt = new Date().toISOString();

    await emitTestSessionEvent(secondRun, {
      type: "sessionUpdated",
      sessionRef: forkedRef,
      timestamp: startedAt,
      runId,
      snapshot: {
        ref: forkedRef,
        workspace: wsRef,
        title: "Main task",
        status: "running",
        updatedAt: startedAt,
        preview: "Working",
        runningRunId: runId,
      },
    } satisfies Extract<SessionDriverEvent, { type: "sessionUpdated" }>);

    await emitTestSessionEvent(secondRun, {
      type: "assistantDelta",
      sessionRef: forkedRef,
      timestamp: new Date().toISOString(),
      runId,
      text: "Live streamed side-chat reply!",
    } satisfies Extract<SessionDriverEvent, { type: "assistantDelta" }>);

    await expect(sidePane).toContainText("Live streamed side-chat reply!");

    // Capture a real screenshot while the side pane is open with overflowing transcript + live delta!
    await window.screenshot({ path: "/tmp/side-pane-verify.png" });

    await emitTestSessionEvent(secondRun, {
      type: "runCompleted",
      sessionRef: forkedRef,
      timestamp: new Date(Date.now() + 1_000).toISOString(),
      runId,
      snapshot: {
        ref: forkedRef,
        workspace: wsRef,
        title: "Main task",
        status: "idle",
        updatedAt: new Date(Date.now() + 1_000).toISOString(),
        preview: "Live streamed side-chat reply!",
      },
    } satisfies Extract<SessionDriverEvent, { type: "runCompleted" }>);

    // 7. Per-thread isolation: switching to a second main thread gives it its own closed side pane.
    await createNamedThread(window, "Second task");
    await expect(window.getByTestId("side-chat-pane")).toHaveCount(0);

    // Switch back to Main task -> side pane returns with the forked tab AND stays scrolled to the bottom!
    await window.locator(`[data-session-id="${mainSessionId}"]`).click();
    await expect(window.getByTestId("side-chat-pane")).toBeVisible();
    await expect(sidePane.locator(".side-chat-pane__tab")).toHaveCount(1);
    await expect(sidePane).toContainText("Live streamed side-chat reply!");
    await expect
      .poll(async () =>
        sidePane.locator(".timeline-pane").evaluate((el) => ({
          atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 40,
          scrollable: el.scrollHeight > el.clientHeight,
        })),
      )
      .toEqual({ atBottom: true, scrollable: true });

    // 8. Clicking "Sidebar" promotes the side tab to the left sidebar without archiving it.
    await sidePane.getByRole("button", { name: "Sidebar", exact: true }).click();
    await expect(window.locator(`.sidebar [data-session-id="${forkedSessionId}"]`)).toHaveCount(1);
    const stateAfterPromote = await getDesktopState(window);
    const promoted = stateAfterPromote.workspaces
      .flatMap((w) => w.sessions)
      .find((s) => s.id === forkedSessionId);
    expect(promoted?.archivedAt).toBeUndefined();

    // 9. Fork a second side tab and click its tab "×" -> closes AND archives it.
    await window.getByTestId("toggle-side-chats").click();
    await expect(sidePane).toBeVisible();
    await sidePane.getByRole("button", { name: "Fork current thread here" }).click();
    await expect(sidePane.locator(".side-chat-pane__tab")).toHaveCount(1);
    const stateBeforeArchive = await getDesktopState(window);
    const secondForkId =
      stateBeforeArchive.forkLayout.sidePaneBySession[ownerKey]!.tabs[0]!.sessionId;
    await sidePane.locator(".side-chat-pane__tab-close").click();
    await expect(window.getByTestId("side-chat-pane")).toHaveCount(0);
    const stateAfterArchive = await getDesktopState(window);
    const archivedSession = stateAfterArchive.workspaces
      .flatMap((w) => w.sessions)
      .find((s) => s.id === secondForkId);
    expect(archivedSession?.archivedAt).toBeTruthy();
  } finally {
    await secondRun.close();
  }
});

test("multiple side-chat tabs, independent drafts, background streaming, queued messages, fork-while-running, category rename/collapse/delete, and ui-state v19 cleanliness", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("fork-layout-multi-workspace");
  let mainSessionId = "";
  let mainWorkspaceId = "";

  const seedRun = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await seedRun.firstWindow();
    await createNamedThread(window, "Alpha thread");
    const state = await getDesktopState(window);
    mainSessionId = state.selectedSessionId;
    mainWorkspaceId = state.selectedWorkspaceId;
  } finally {
    await seedRun.close();
  }

  const sessionFile = await sessionFilePathFromCatalog(userDataDir, {
    workspaceId: mainWorkspaceId,
    sessionId: mainSessionId,
  });
  await appendMessagesToSessionFile(sessionFile, [
    { role: "user", text: "Seed question" },
    { role: "assistant", text: "Seed answer" },
  ]);

  const run = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await run.firstWindow();
    const ownerKey = `${mainWorkspaceId}:${mainSessionId}`;

    // 1. Categories: create, rename, collapse/expand, assign, and delete.
    await window.getByRole("button", { name: "New category" }).click();
    await window.getByLabel("New category name").fill("Waiting");
    await window.getByRole("button", { name: "Add" }).click();
    await expect(window.getByTestId("category-section")).toContainText("Waiting");

    await window.getByRole("button", { name: "Rename category Waiting" }).click();
    await window.getByRole("textbox", { name: "Rename category Waiting" }).fill("In Progress");
    await window.getByRole("button", { name: "Save" }).click();
    await expect(window.getByTestId("category-section")).toContainText("In Progress");

    // Assign thread to category, collapse category -> thread hidden, expand -> visible.
    await window.locator(`.sidebar [data-session-id="${mainSessionId}"]`).click({ button: "right" });
    await window.getByRole("button", { name: 'Move to "In Progress"' }).click();
    await expect(window.getByTestId("category-section")).toContainText("Alpha thread");

    await window.locator(".category-row .workspace-row__select").first().click();
    await expect(window.locator(`.category-group [data-session-id="${mainSessionId}"]`)).toHaveCount(0);
    await window.locator(".category-row .workspace-row__select").first().click();
    await expect(window.locator(`.category-group [data-session-id="${mainSessionId}"]`)).toHaveCount(1);

    // Delete category -> thread remains reachable in workspace list.
    await window.getByRole("button", { name: "Delete category In Progress" }).click();
    await expect(window.getByTestId("category-section")).toHaveCount(0);
    await expect(window.locator(`.sidebar [data-session-id="${mainSessionId}"]`)).toHaveCount(1);

    // 2. Multiple side-chat tabs on the same main thread + independent drafts.
    await window.getByTestId("toggle-side-chats").click();
    const sidePane = window.getByTestId("side-chat-pane");
    await expect(sidePane).toBeVisible();

    await sidePane.getByRole("button", { name: "Fork current thread here" }).click();
    await expect(sidePane.locator(".side-chat-pane__tab")).toHaveCount(1);
    await sidePane.getByRole("button", { name: "Fork current thread to side pane" }).click();
    await expect(sidePane.locator(".side-chat-pane__tab")).toHaveCount(2);

    const twoTabState = await getDesktopState(window);
    const tabs = twoTabState.forkLayout.sidePaneBySession[ownerKey]!.tabs;
    expect(tabs).toHaveLength(2);
    const [tab1, tab2] = tabs as [
      { workspaceId: string; sessionId: string },
      { workspaceId: string; sessionId: string },
    ];
    expect(tab1.sessionId).not.toBe(tab2.sessionId);

    // Drag Tab 2 onto Tab 1 to reorder, then drag back to original order.
    const tab1El = sidePane.locator(".side-chat-pane__tab").nth(0);
    const tab2El = sidePane.locator(".side-chat-pane__tab").nth(1);
    await tab2El.dragTo(tab1El);
    await expect(sidePane.locator(".side-chat-pane__tab").nth(0)).toHaveAttribute(
      "data-side-tab-key",
      `${tab2.workspaceId}:${tab2.sessionId}`,
    );
    await sidePane.locator(".side-chat-pane__tab").nth(1).dragTo(sidePane.locator(".side-chat-pane__tab").nth(0));
    await expect(sidePane.locator(".side-chat-pane__tab").nth(0)).toHaveAttribute(
      "data-side-tab-key",
      `${tab1.workspaceId}:${tab1.sessionId}`,
    );

    // Type draft in Tab 2, switch to Tab 1, type draft in Tab 1, switch back to Tab 2.
    const sideComposer = sidePane.getByTestId("composer");
    await sideComposer.fill("Draft for tab two");
    await sidePane.locator(".side-chat-pane__tab-select").nth(0).click();
    await expect(sideComposer).toHaveValue("");
    await sideComposer.fill("Draft for tab one");
    await sidePane.locator(".side-chat-pane__tab-select").nth(1).click();
    await expect(sideComposer).toHaveValue("Draft for tab two");

    // 3. Background streaming into Tab 1 while Tab 2 is active.
    const wsRecord = twoTabState.workspaces.find((w) => w.id === mainWorkspaceId)!;
    const wsRef = { workspaceId: wsRecord.id, path: wsRecord.path, displayName: wsRecord.name };
    const tab1Ref = { workspaceId: tab1.workspaceId, sessionId: tab1.sessionId };
    const tab2Ref = { workspaceId: tab2.workspaceId, sessionId: tab2.sessionId };

    await emitTestSessionEvent(run, {
      type: "sessionUpdated",
      sessionRef: tab1Ref,
      timestamp: new Date().toISOString(),
      runId: "bg-run-1",
      snapshot: {
        ref: tab1Ref,
        workspace: wsRef,
        title: "Alpha thread",
        status: "running",
        updatedAt: new Date().toISOString(),
        preview: "Background running",
        runningRunId: "bg-run-1",
      },
    } satisfies Extract<SessionDriverEvent, { type: "sessionUpdated" }>);

    await emitTestSessionEvent(run, {
      type: "assistantDelta",
      sessionRef: tab1Ref,
      timestamp: new Date().toISOString(),
      runId: "bg-run-1",
      text: "Streamed while tab 1 was in background!",
    } satisfies Extract<SessionDriverEvent, { type: "assistantDelta" }>);

    // Tab 1 shows running indicator dot while Tab 2 is active, and rolls up onto Alpha thread's sidebar row!
    await expect(sidePane.locator(".side-chat-pane__tab").nth(0).locator(".side-chat-pane__tab-dot")).toBeVisible();
    await expect(window.locator(`.sidebar [data-session-id="${mainSessionId}"]`)).toHaveAttribute(
      "data-sidebar-indicator",
      "running",
    );

    // Switch to Tab 1 -> background streamed text is already there!
    await sidePane.locator(".side-chat-pane__tab-select").nth(0).click();
    await expect(sidePane).toContainText("Streamed while tab 1 was in background!");

    // 4. Queued messages (Steer / Edit / Delete) while Tab 1 is running!
    await emitTestSessionEvent(run, {
      type: "sessionUpdated",
      sessionRef: tab1Ref,
      timestamp: new Date().toISOString(),
      runId: "bg-run-1",
      snapshot: {
        ref: tab1Ref,
        workspace: wsRef,
        title: "Alpha thread",
        status: "running",
        updatedAt: new Date().toISOString(),
        preview: "Background running",
        runningRunId: "bg-run-1",
        queuedMessages: [
          {
            id: "queued-side-1",
            text: "Queued follow-up in side pane",
            mode: "followUp",
            createdAt: new Date().toISOString(),
            attachments: [],
          },
        ],
      },
    } satisfies Extract<SessionDriverEvent, { type: "sessionUpdated" }>);

    const queuedStrip = sidePane.getByTestId("queued-composer-messages");
    await expect(queuedStrip).toBeVisible();
    await expect(queuedStrip).toContainText("Queued follow-up in side pane");
    await expect(queuedStrip.getByRole("button", { name: "Steer" })).toBeVisible();
    await expect(queuedStrip.getByRole("button", { name: "Edit" })).toBeVisible();

    // Edit returns text to side composer and removes queued chip.
    await queuedStrip.getByRole("button", { name: "Edit" }).click();
    await expect(sideComposer).toHaveValue("Queued follow-up in side pane");
    await expect(queuedStrip).toHaveCount(0);

    // Emit another queued message and test Delete.
    await emitTestSessionEvent(run, {
      type: "sessionUpdated",
      sessionRef: tab1Ref,
      timestamp: new Date().toISOString(),
      runId: "bg-run-1",
      snapshot: {
        ref: tab1Ref,
        workspace: wsRef,
        title: "Alpha thread",
        status: "running",
        updatedAt: new Date().toISOString(),
        preview: "Background running",
        runningRunId: "bg-run-1",
        queuedMessages: [
          {
            id: "queued-side-2",
            text: "Second queued follow-up",
            mode: "followUp",
            createdAt: new Date().toISOString(),
            attachments: [],
          },
        ],
      },
    } satisfies Extract<SessionDriverEvent, { type: "sessionUpdated" }>);
    await expect(queuedStrip).toBeVisible();
    await queuedStrip.getByRole("button", { name: /Delete/ }).click();
    await expect(queuedStrip).toHaveCount(0);

    // Finish Tab 1 run.
    await emitTestSessionEvent(run, {
      type: "runCompleted",
      sessionRef: tab1Ref,
      timestamp: new Date(Date.now() + 1_000).toISOString(),
      runId: "bg-run-1",
      snapshot: {
        ref: tab1Ref,
        workspace: wsRef,
        title: "Alpha thread",
        status: "idle",
        updatedAt: new Date(Date.now() + 1_000).toISOString(),
        preview: "Streamed while tab 1 was in background!",
      },
    } satisfies Extract<SessionDriverEvent, { type: "runCompleted" }>);

    // 5. Closing Tab 1 with "×" archives ONLY Tab 1 and keeps Tab 2 open!
    await sidePane.locator(".side-chat-pane__tab").nth(0).locator(".side-chat-pane__tab-close").click();
    await expect(sidePane.locator(".side-chat-pane__tab")).toHaveCount(1);
    const afterCloseOne = await getDesktopState(window);
    const archivedTab1 = afterCloseOne.workspaces
      .flatMap((w) => w.sessions)
      .find((s) => s.id === tab1.sessionId);
    expect(archivedTab1?.archivedAt).toBeTruthy();

    // 6. Promote Tab 2 via "Sidebar" -> appears nested under Alpha thread with child-count badge "1"!
    await sidePane.getByRole("button", { name: "Sidebar", exact: true }).click();
    const parentRow = window.locator(`.sidebar [data-session-id="${mainSessionId}"]`);
    await expect(parentRow.locator(".session-row__child-count")).toHaveText("1");
    await expect(window.locator(`.sidebar [data-session-id="${tab2Ref.sessionId}"]`)).toHaveCount(1);

    // 7. Forking while main thread is running: main thread running still allows "+" side-pane fork!
    const mainRef = { workspaceId: mainWorkspaceId, sessionId: mainSessionId };
    await emitTestSessionEvent(run, {
      type: "sessionUpdated",
      sessionRef: mainRef,
      timestamp: new Date().toISOString(),
      runId: "main-run-1",
      snapshot: {
        ref: mainRef,
        workspace: wsRef,
        title: "Alpha thread",
        status: "running",
        updatedAt: new Date().toISOString(),
        preview: "Main running",
        runningRunId: "main-run-1",
      },
    } satisfies Extract<SessionDriverEvent, { type: "sessionUpdated" }>);

    await window.getByTestId("toggle-side-chats").click();
    await expect(sidePane).toBeVisible();
    await sidePane.getByRole("button", { name: "Fork current thread here" }).click();
    await expect(sidePane.locator(".side-chat-pane__tab")).toHaveCount(1);

    // 8. Verify ui-state.json stays valid v19 with ZERO fork-layout keys leaked into it!
    const uiStateRaw = JSON.parse(
      await readFile(join(userDataDir, "ui-state.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(uiStateRaw.version).toBe(19);
    expect("forkLayout" in uiStateRaw).toBe(false);
    expect("sidePaneBySession" in uiStateRaw).toBe(false);
    expect("categories" in uiStateRaw).toBe(false);
  } finally {
    await run.close();
  }
});

test("persisted side-pane tabs restore cleanly with zero errors after app restart", async () => {
  test.setTimeout(30_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("repro-restart-ws");
  let mainSessionId = "";
  let mainWorkspaceId = "";

  const r1 = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const w = await r1.firstWindow();
    await createNamedThread(w, "Parent thread");
    const st = await getDesktopState(w);
    mainSessionId = st.selectedSessionId;
    mainWorkspaceId = st.selectedWorkspaceId;
  } finally {
    await r1.close();
  }

  const sf = await sessionFilePathFromCatalog(userDataDir, {
    workspaceId: mainWorkspaceId,
    sessionId: mainSessionId,
  });
  await appendMessagesToSessionFile(sf, [
    { role: "user", text: "Hello parent" },
    { role: "assistant", text: "Reply parent" },
  ]);

  const r2 = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const w = await r2.firstWindow();
    await w.getByTestId("toggle-side-chats").click();
    const sp = w.getByTestId("side-chat-pane");
    await sp.getByRole("button", { name: "Fork current thread here" }).click();
    await expect(sp).toContainText("Reply parent");

    // Type a draft in the side chat, switch to another thread (unmounting SideChatPane),
    // switch back, and verify the draft is still there!
    await sp.getByTestId("composer").fill("Unfinished side-chat thought");
    await w.waitForTimeout(250);
    await createNamedThread(w, "Other thread");
    await expect(w.getByTestId("side-chat-pane")).toHaveCount(0);
    await w.locator(`.sidebar [data-session-id="${mainSessionId}"]`).click();
    await expect(sp).toBeVisible();
    await expect(sp.getByTestId("composer")).toHaveValue("Unfinished side-chat thought");
  } finally {
    await r2.close();
  }

  const r3 = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const w = await r3.firstWindow();
    const errors: string[] = [];
    w.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    w.on("pageerror", (err) => errors.push(String(err)));
    const sp = w.getByTestId("side-chat-pane");
    await expect(sp).toBeVisible();
    await expect(sp).toContainText("Reply parent");
    await expect(sp.getByTestId("composer")).toHaveValue("Unfinished side-chat thought");
    expect(errors).toEqual([]);
  } finally {
    await r3.close();
  }
});

test("dragging a thread onto another thread in the sidebar nests it, and dragging onto the workspace header unnests it", async () => {
  test.setTimeout(30_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("drag-nest-ws");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await window.getByRole("button", { name: "Customize Sidebar" }).click();
    await window.getByRole("menuitem", { name: "Grouping" }).click();
    await window.getByRole("menuitemradio", { name: "Workspace" }).click();
    await createNamedThread(window, "Parent target");
    const s1 = await getDesktopState(window);
    const parentId = s1.selectedSessionId;

    await createNamedThread(window, "Child to drag");
    const s2 = await getDesktopState(window);
    const childId = s2.selectedSessionId;

    const childRow = window.locator(`.sidebar [data-session-id="${childId}"]`);
    const parentRow = window.locator(`.sidebar [data-session-id="${parentId}"]`);
    await childRow.dragTo(parentRow);

    await expect(parentRow.locator(".session-row__child-count")).toHaveText("1");
    await expect(
      window.locator(`.sidebar [data-session-id="${childId}"]`),
    ).toHaveAttribute("data-parent-thread", `${s1.selectedWorkspaceId}:${parentId}`);

    // Drag the nested child onto the workspace header to unnest it back to top-level.
    const wsHeader = window.locator(".sidebar .workspace-row").first();
    await childRow.dragTo(wsHeader);
    await expect(parentRow.locator(".session-row__child-count")).toHaveCount(0);
    await expect(
      window.locator(`.sidebar [data-session-id="${childId}"]`),
    ).not.toHaveAttribute("data-parent-thread", /.+/);
  } finally {
    await harness.close();
  }
});

test("compacted threads load pre-compaction history and allow forking from a pre-compaction message", async () => {
  test.setTimeout(30_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("compaction-history-ws");
  let mainSessionId = "";
  let mainWorkspaceId = "";

  const r1 = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const w = await r1.firstWindow();
    await createNamedThread(w, "Compacted thread");
    const st = await getDesktopState(w);
    mainSessionId = st.selectedSessionId;
    mainWorkspaceId = st.selectedWorkspaceId;
  } finally {
    await r1.close();
  }

  const sf = await sessionFilePathFromCatalog(userDataDir, {
    workspaceId: mainWorkspaceId,
    sessionId: mainSessionId,
  });
  const existingLines = (await readFile(sf, "utf8")).trim().split("\n");
  const lastExisting = JSON.parse(existingLines[existingLines.length - 1]!) as { id?: string };
  const rootParent = lastExisting.id ?? null;
  const t1 = "2026-12-19T10:00:00.000Z";
  const t2 = "2026-12-19T10:01:00.000Z";
  const t3 = "2026-12-19T10:02:00.000Z";
  const t4 = "2026-12-19T10:03:00.000Z";
  const t5 = "2026-12-19T10:04:00.000Z";
  const entries = [
    {
      type: "message",
      id: "pre-u1",
      parentId: rootParent,
      timestamp: t1,
      message: { role: "user", content: [{ type: "text", text: "Early question before compaction" }], timestamp: Date.parse(t1) },
    },
    {
      type: "message",
      id: "pre-a1",
      parentId: "pre-u1",
      timestamp: t2,
      message: { role: "assistant", content: [{ type: "text", text: "Early answer before compaction" }], stopReason: "stop", timestamp: Date.parse(t2) },
    },
    {
      type: "message",
      id: "kept-u1",
      parentId: "pre-a1",
      timestamp: t3,
      message: { role: "user", content: [{ type: "text", text: "Recent kept question" }], timestamp: Date.parse(t3) },
    },
    {
      type: "message",
      id: "kept-a1",
      parentId: "kept-u1",
      timestamp: t4,
      message: { role: "assistant", content: [{ type: "text", text: "Recent kept answer" }], stopReason: "stop", timestamp: Date.parse(t4) },
    },
    {
      type: "compaction",
      id: "cmp-1",
      parentId: "kept-a1",
      timestamp: t5,
      summary: "Summary of early conversation.",
      firstKeptEntryId: "kept-u1",
      tokensBefore: 100000,
    },
  ];
  await appendFile(sf, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

  const r2 = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const w = await r2.firstWindow();
    // Load earlier pre-compaction messages via the top banner button above the compaction summary.
    await expect(w.getByTestId("load-pre-compaction")).toBeVisible();
    await w.getByRole("button", { name: "Load earlier messages before compaction" }).click();
    await expect(w.locator(".canvas")).toContainText("Early answer before compaction", {
      timeout: 5_000,
    });
    await expect(w.locator(".canvas")).toContainText("Summary of early conversation.");

    // Click "Side chat" on the pre-compaction assistant message ("Early answer before compaction").
    const preCompactionArticle = w
      .locator(".canvas article.timeline-item--assistant")
      .filter({ hasText: "Early answer before compaction" })
      .first();
    await preCompactionArticle.getByTestId("side-chat-from-message").click();

    const sidePane = w.getByTestId("side-chat-pane");
    await expect(sidePane).toBeVisible();
    await expect(sidePane).toContainText("Early answer before compaction");
    await expect(sidePane).not.toContainText("Recent kept answer");
  } finally {
    await r2.close();
  }
});

test("new thread composer draft persists per project across switching threads and projects", async () => {
  test.setTimeout(30_000);
  const userDataDir = await makeUserDataDir();
  const wsA = await makeWorkspace("draft-project-a");
  const wsB = await makeWorkspace("draft-project-b");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [wsA, wsB],
    testMode: "background",
  });
  try {
    const w = await harness.firstWindow();
    const state = await getDesktopState(w);
    const idA = state.workspaces.find((ws) => ws.path === wsA)!.id;
    const idB = state.workspaces.find((ws) => ws.path === wsB)!.id;

    // Create an existing thread in project A so we can click away to it.
    await createNamedThread(w, "Existing thread A");
    const existingSessionId = (await getDesktopState(w)).selectedSessionId;

    // Open New thread for project A and type a draft without sending.
    await w.getByRole("button", { name: "New thread" }).first().click();
    const composer = w.getByTestId("new-thread-composer");
    const workspaceSelect = w.locator("select.new-thread__workspace");
    await expect(composer).toBeVisible();
    await workspaceSelect.selectOption(idA);
    await composer.fill("Draft for project A");

    // Click away to the existing thread, then click back to New thread for project A.
    await w.locator(`.sidebar [data-session-id="${existingSessionId}"]`).click();
    await expect(w.getByTestId("composer")).toBeVisible();
    await w.getByRole("button", { name: "New thread" }).first().click();
    await expect(composer).toHaveValue("Draft for project A");

    // Switch to project B's New thread: should be empty, then store project B's own draft.
    await workspaceSelect.selectOption(idB);
    await expect(composer).toHaveValue("");
    await composer.fill("Draft for project B");

    // Switching back to project A restores project A's draft; back to B restores B's draft.
    await workspaceSelect.selectOption(idA);
    await expect(composer).toHaveValue("Draft for project A");
    await workspaceSelect.selectOption(idB);
    await expect(composer).toHaveValue("Draft for project B");
  } finally {
    await harness.close();
  }
});
