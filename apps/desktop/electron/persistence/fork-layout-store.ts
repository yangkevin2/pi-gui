import type { ChildThreadLink } from "../../contracts/desktop-state";
import {
  createEmptyForkLayoutState,
  sidePaneTabKey,
  type ForkLayoutState,
  type SidePaneState,
  type SidePaneTab,
  type ThreadCategory,
} from "../../contracts/fork-layout";
import { readJsonWithBackup, writeFileAtomicQueued } from "./atomic-file-write";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function decodeForkLinks(raw: unknown): ChildThreadLink[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: ChildThreadLink[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const parentWorkspaceId = nonEmptyString(item.parentWorkspaceId);
    const parentSessionId = nonEmptyString(item.parentSessionId);
    const childWorkspaceId = nonEmptyString(item.childWorkspaceId);
    const childSessionId = nonEmptyString(item.childSessionId);
    if (!parentWorkspaceId || !parentSessionId || !childWorkspaceId || !childSessionId) continue;
    const childKey = `${childWorkspaceId}:${childSessionId}`;
    if (seen.has(childKey)) continue;
    seen.add(childKey);
    result.push({
      id: nonEmptyString(item.id) ?? `fork:${childKey}`,
      parentWorkspaceId,
      parentSessionId,
      childWorkspaceId,
      childSessionId,
      title: nonEmptyString(item.title) ?? "",
      status: "complete",
    });
  }
  return result;
}

function decodeCategories(raw: unknown): ThreadCategory[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: ThreadCategory[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = nonEmptyString(item.id);
    const name = nonEmptyString(item.name);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    result.push({
      id,
      name,
      ...(item.collapsed === true ? { collapsed: true } : {}),
    });
  }
  return result;
}

function decodeCategoryMap(
  raw: unknown,
  validCategoryIds: ReadonlySet<string>,
): Record<string, string> {
  if (!isRecord(raw)) return {};
  const result: Record<string, string> = {};
  for (const [sessionKey, categoryId] of Object.entries(raw)) {
    const id = nonEmptyString(categoryId);
    if (sessionKey.trim().length > 0 && id && validCategoryIds.has(id)) {
      result[sessionKey] = id;
    }
  }
  return result;
}

function decodeSidePane(raw: unknown): SidePaneState {
  if (!isRecord(raw)) {
    return { open: false, tabs: [] };
  }
  const tabs: SidePaneTab[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.tabs)) {
    for (const item of raw.tabs) {
      if (!isRecord(item)) continue;
      const workspaceId = nonEmptyString(item.workspaceId);
      const sessionId = nonEmptyString(item.sessionId);
      if (!workspaceId || !sessionId) continue;
      const key = sidePaneTabKey(workspaceId, sessionId);
      if (seen.has(key)) continue;
      seen.add(key);
      tabs.push({ workspaceId, sessionId });
    }
  }
  const activeTabKey =
    typeof raw.activeTabKey === "string" && seen.has(raw.activeTabKey)
      ? raw.activeTabKey
      : tabs[0]
        ? sidePaneTabKey(tabs[0].workspaceId, tabs[0].sessionId)
        : undefined;
  return {
    open: raw.open === true,
    tabs,
    ...(activeTabKey ? { activeTabKey } : {}),
  };
}

function decodeSidePaneBySession(raw: unknown): Record<string, SidePaneState> {
  if (!isRecord(raw)) return {};
  const result: Record<string, SidePaneState> = {};
  for (const [ownerKey, paneRaw] of Object.entries(raw)) {
    if (!ownerKey.trim()) continue;
    const pane = decodeSidePane(paneRaw);
    if (pane.open || pane.tabs.length > 0) {
      result[ownerKey] = pane;
    }
  }
  return result;
}

export function decodeForkLayoutState(parsed: unknown): ForkLayoutState {
  if (!isRecord(parsed)) {
    return createEmptyForkLayoutState();
  }
  const categories = decodeCategories(parsed.categories);
  const validCategoryIds = new Set(categories.map((cat) => cat.id));
  return {
    version: 1,
    forkLinks: decodeForkLinks(parsed.forkLinks),
    categories,
    categoryIdBySession: decodeCategoryMap(parsed.categoryIdBySession, validCategoryIds),
    sidePaneBySession: decodeSidePaneBySession(parsed.sidePaneBySession),
  };
}

export async function readForkLayoutState(filePath: string): Promise<ForkLayoutState> {
  try {
    const result = await readJsonWithBackup(filePath);
    return result.value === undefined
      ? createEmptyForkLayoutState()
      : decodeForkLayoutState(result.value);
  } catch {
    return createEmptyForkLayoutState();
  }
}

export async function writeForkLayoutState(
  filePath: string,
  state: ForkLayoutState,
): Promise<void> {
  await writeFileAtomicQueued(
    filePath,
    `${JSON.stringify(state, null, 2)}\n`,
    decodeForkLayoutState,
  );
}
