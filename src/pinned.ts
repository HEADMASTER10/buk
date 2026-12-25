import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface DiffLine {
  type: 'removed' | 'added';
  text: string;
}

export interface PinnedSnapshot {
  chatId: string;
  chatTitle: string;
  messageId: number;
  text: string;
  editDate: number;
  msgDate?: number;
  senderName?: string;
  messageUrl: string | null;
  lastScannedAt: string;
}

export interface PinnedEditEvent {
  id: string;
  kind: 'edit' | 'new_pin';
  chatId: string;
  chatTitle: string;
  senderName?: string;
  messageId: number;
  messageUrl: string | null;
  editedAt: string;
  detectedAt: string;
  diff: DiffLine[];
  preview?: string;
  summary: string;
  read: boolean;
}

interface PinnedStore {
  snapshots: Record<string, PinnedSnapshot>;
  seededChats: Record<string, boolean>;
  edits: PinnedEditEvent[];
  lastScanAt: string | null;
}

// ───────── Persistence ─────────
// Source of truth is Google Sheets (tabs pinned_snapshots, pinned_events, pinned_state), so history survives
// restarts / redeploys / Render sleeping. The in-memory `store` below is a cache that all the sync functions in
// this file read and write; changes are flushed to the sheet in batches (debounced) to respect Sheets write quotas.
// The old local file is only read once, to migrate existing data into the sheet.
const LEGACY_FILE = path.resolve('.pinned-tracker.json');
const MAX_EDITS = 2000;
const MAX_DIFF_LINES = 14;
const MAX_CELL = 49_000; // Google Sheets cell limit is 50,000 characters

const TABS = { snapshots: 'pinned_snapshots', events: 'pinned_events', state: 'pinned_state' } as const;
type TabName = (typeof TABS)[keyof typeof TABS];

/** Minimal storage surface so the tracker can be tested without Google. Default = the recon Google Sheet. */
export interface PinnedBackend {
  read(tab: string): Promise<unknown[][]>;
  readMany?(tabs: readonly string[]): Promise<Record<string, unknown[][]>>;
  replace(tab: string, rows: unknown[][], prevCount: number): Promise<void>;
}

const emptyStore = (): PinnedStore => ({ snapshots: {}, seededChats: {}, edits: [], lastScanAt: null });

let store: PinnedStore = emptyStore();
let backend: PinnedBackend | null = null;
let loaded = false; // never write to the sheet until we've successfully read it (prevents wiping data)

const str = (v: unknown) => String(v ?? '');
const cell = (v: string) => (v.length > MAX_CELL ? v.slice(0, MAX_CELL - 1) + '…' : v);
const truthy = (v: unknown) => v === true || str(v).toUpperCase() === 'TRUE';

// ── row <-> object mapping (column order must match HEADERS in sheets.ts) ──
const snapshotRow = (s: PinnedSnapshot): unknown[] => [
  s.chatId,
  s.messageId,
  s.chatTitle,
  cell(s.text),
  s.editDate,
  s.senderName ?? '',
  s.messageUrl ?? '',
  s.lastScannedAt,
  s.msgDate ?? 0,
];

function snapshotFromRow(r: unknown[]): PinnedSnapshot | null {
  const chatId = str(r[0]).trim();
  const messageId = Number(r[1]);
  if (!chatId || !Number.isFinite(messageId)) return null;
  const msgDateNum = Number(r[8]) || 0;
  return {
    chatId,
    messageId,
    chatTitle: str(r[2]),
    text: str(r[3]),
    editDate: Number(r[4]) || 0,
    msgDate: msgDateNum > 0 ? msgDateNum : undefined,
    senderName: str(r[5]) || undefined,
    messageUrl: str(r[6]) || null,
    lastScannedAt: str(r[7]),
  };
}

const eventRow = (e: PinnedEditEvent): unknown[] => [
  e.id,
  e.kind,
  e.chatId,
  e.chatTitle,
  e.senderName ?? '',
  e.messageId,
  e.messageUrl ?? '',
  e.editedAt,
  e.detectedAt,
  e.summary,
  cell(e.preview ?? ''),
  cell(JSON.stringify(e.diff ?? [])),
  e.read,
];

function eventFromRow(r: unknown[]): PinnedEditEvent | null {
  const id = str(r[0]).trim();
  const messageId = Number(r[5]);
  if (!id || !Number.isFinite(messageId)) return null;
  let diff: DiffLine[] = [];
  try {
    const parsed = JSON.parse(str(r[11]) || '[]');
    if (Array.isArray(parsed)) {
      diff = parsed
        .filter((d: any) => d && (d.type === 'removed' || d.type === 'added'))
        .map((d: any) => ({ type: d.type, text: str(d.text) }));
    }
  } catch {}
  return {
    id,
    kind: str(r[1]) === 'new_pin' ? 'new_pin' : 'edit',
    chatId: str(r[2]),
    chatTitle: str(r[3]),
    senderName: str(r[4]) || undefined,
    messageId,
    messageUrl: str(r[6]) || null,
    editedAt: str(r[7]),
    detectedAt: str(r[8]),
    summary: str(r[9]),
    preview: str(r[10]) || undefined,
    diff,
    read: truthy(r[12]),
  };
}

function buildRows(st: PinnedStore): Record<TabName, unknown[][]> {
  const snaps = Object.values(st.snapshots).sort(
    (a, b) => a.chatTitle.localeCompare(b.chatTitle) || a.messageId - b.messageId
  );
  const state: unknown[][] = [];
  if (st.lastScanAt) state.push(['last_scan_at', st.lastScanAt]);
  for (const chatId of Object.keys(st.seededChats)) if (st.seededChats[chatId]) state.push(['seeded_chat', chatId]);
  return {
    [TABS.snapshots]: snaps.map(snapshotRow),
    [TABS.events]: st.edits.map(eventRow),
    [TABS.state]: state,
  } as Record<TabName, unknown[][]>;
}

function parseRows(rows: Record<TabName, unknown[][]>): PinnedStore {
  const snapshots: Record<string, PinnedSnapshot> = {};
  for (const r of rows[TABS.snapshots]) {
    const s = snapshotFromRow(r);
    if (s) snapshots[keyOf(s.chatId, s.messageId)] = s;
  }
  const edits = rows[TABS.events]
    .map(eventFromRow)
    .filter((e): e is PinnedEditEvent => e !== null)
    .sort((a, b) => b.detectedAt.localeCompare(a.detectedAt))
    .slice(0, MAX_EDITS);
  const seededChats: Record<string, boolean> = {};
  let lastScanAt: string | null = null;
  for (const r of rows[TABS.state]) {
    const k = str(r[0]);
    const v = str(r[1]);
    if (k === 'last_scan_at' && v) lastScanAt = v;
    else if (k === 'seeded_chat' && v) seededChats[v] = true;
  }
  // A chat that has snapshots has obviously been scanned before
  for (const snap of Object.values(snapshots)) seededChats[snap.chatId] = true;
  return { snapshots, seededChats, edits, lastScanAt };
}

/** One-time import of the old local .pinned-tracker.json (only used if the sheet tabs are still empty). */
function readLegacyFile(): PinnedStore | null {
  try {
    if (!fs.existsSync(LEGACY_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf-8'));
    const snapshots = parsed?.snapshots && typeof parsed.snapshots === 'object' ? parsed.snapshots : {};
    const seededChats: Record<string, boolean> =
      parsed?.seededChats && typeof parsed.seededChats === 'object' ? parsed.seededChats : {};
    for (const snap of Object.values(snapshots) as PinnedSnapshot[]) {
      if (snap?.chatId) seededChats[snap.chatId] = true;
    }
    const edits: PinnedEditEvent[] = Array.isArray(parsed?.edits)
      ? parsed.edits.map((e: any) => ({ ...e, kind: e?.kind === 'new_pin' ? 'new_pin' : 'edit' }))
      : [];
    return {
      snapshots,
      seededChats,
      edits,
      lastScanAt: typeof parsed?.lastScanAt === 'string' ? parsed.lastScanAt : null,
    };
  } catch (err) {
    console.error('[PinnedTracker] Could not read legacy local file:', err);
    return null;
  }
}

async function defaultBackend(): Promise<PinnedBackend> {
  const sheets = await import('./sheets.js'); // lazy: keeps this module importable without Google credentials
  return { read: sheets.readTab, readMany: sheets.readTabs, replace: sheets.replaceRows };
}

// ── batched write-behind to the sheet ──
const FLUSH_QUIET_MS = 4_000; // write once changes have been quiet this long...
const FLUSH_MAX_WAIT_MS = 30_000; // ...but never hold changes longer than this (a long scan keeps making changes)
const FLUSH_RETRY_MS = 20_000;

let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let firstDirtyAt = 0;
let chain: Promise<void> = Promise.resolve();
const rowCounts: Record<TabName, number> = { [TABS.snapshots]: 0, [TABS.events]: 0, [TABS.state]: 0 };
const lastWritten: Partial<Record<TabName, string>> = {};

function scheduleFlush(delayOverride?: number) {
  dirty = true;
  if (!loaded || !backend) return;
  const now = Date.now();
  if (!firstDirtyAt) firstDirtyAt = now;
  if (flushTimer) clearTimeout(flushTimer);
  const wait =
    delayOverride ?? Math.max(0, Math.min(FLUSH_QUIET_MS, firstDirtyAt + FLUSH_MAX_WAIT_MS - now));
  flushTimer = setTimeout(() => {
    flushTimer = null;
    firstDirtyAt = 0;
    chain = chain.then(doFlush);
  }, wait);
  flushTimer.unref?.();
}

async function doFlush(): Promise<void> {
  if (!backend || !loaded || !dirty) return;
  dirty = false;
  const rows = buildRows(store);
  try {
    for (const tab of Object.values(TABS)) {
      const sig = JSON.stringify(rows[tab]);
      if (sig === lastWritten[tab]) continue; // nothing changed in this tab since the last successful write
      await backend.replace(tab, rows[tab], rowCounts[tab]);
      rowCounts[tab] = rows[tab].length;
      lastWritten[tab] = sig;
    }
  } catch (err) {
    console.error('[PinnedTracker] Saving to Google Sheets failed (will retry):', (err as any)?.message || err);
    scheduleFlush(FLUSH_RETRY_MS);
  }
}

/** Writes any pending changes to the sheet now. Call before the process exits. */
export async function flushPinnedStore(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
    firstDirtyAt = 0;
  }
  chain = chain.then(doFlush);
  await chain;
}

/**
 * Loads the tracker state from the Google Sheet. Call once at startup, after ensureHeaders() and before the
 * Telegram listener starts. Throws if the sheet cannot be read, so we never overwrite saved history with nothing.
 */
export async function initPinnedStore(be?: PinnedBackend): Promise<void> {
  loaded = false;
  backend = be ?? (await defaultBackend());
  dirty = false;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  firstDirtyAt = 0;
  for (const t of Object.values(TABS)) delete lastWritten[t];

  const rows = {} as Record<TabName, unknown[][]>;
  const tabList = Object.values(TABS);
  if (backend.readMany) {
    const batch = await backend.readMany(tabList);
    for (const t of tabList) {
      rows[t] = (batch[t] ?? []).filter((r) => r && str(r[0]) !== '');
      rowCounts[t] = rows[t].length;
    }
  } else {
    for (const t of tabList) {
      rows[t] = (await backend.read(t)).filter((r) => r && str(r[0]) !== '');
      rowCounts[t] = rows[t].length;
    }
  }
  store = parseRows(rows);
  loaded = true;

  // One-time self-heal: remove historical backfill `new_pin` alerts where a message older than 24h
  // was mistakenly emitted as a "New pinned message" (keeps all real new pins and all edit alerts).
  const beforeEdits = store.edits.length;
  store.edits = store.edits.filter((e) => {
    if (e.kind !== 'new_pin') return true;
    const edMs = Date.parse(e.editedAt);
    const detMs = Date.parse(e.detectedAt);
    if (!Number.isFinite(edMs) || !Number.isFinite(detMs)) return true;
    return detMs - edMs <= 24 * 3600_000;
  });
  const purged = beforeEdits - store.edits.length;
  if (purged > 0) {
    console.log(`[PinnedTracker] Purged ${purged} historical backfill new-pin alert(s) from pinned_events.`);
    scheduleFlush(0);
    await flushPinnedStore();
  }

  const sheetEmpty = !Object.keys(store.snapshots).length && !store.edits.length && !Object.keys(store.seededChats).length;
  if (sheetEmpty) {
    const legacy = readLegacyFile();
    if (legacy && (Object.keys(legacy.snapshots).length || legacy.edits.length)) {
      store = legacy;
      scheduleFlush();
      await flushPinnedStore();
      try {
        fs.renameSync(LEGACY_FILE, LEGACY_FILE + '.migrated');
      } catch {}
      console.log(
        `[PinnedTracker] Migrated local data to Google Sheets (${Object.keys(legacy.snapshots).length} pinned messages, ${legacy.edits.length} history items).`
      );
      return;
    }
  }
  console.log(
    `[PinnedTracker] Loaded from Google Sheets: ${Object.keys(store.snapshots).length} pinned messages, ${store.edits.length} history items.`
  );
}

/**
 * `urgent = false` is for bookkeeping that changes on every scan (e.g. "last scanned" timestamps): kept in memory
 * and saved along with the next real change, so a scan of many groups doesn't hammer the Sheets API.
 */
function saveStore(urgent = true) {
  if (urgent) scheduleFlush();
}

const clip = (s: string, max = 220) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

/**
 * Computes a compact line-level diff showing ONLY the edited parts of a pinned message.
 */
export function computeCompactDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const b = newText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const m = a.length;
  const n = b.length;

  if (m * n > 25000) {
    const out: DiffLine[] = [];
    if (oldText.trim()) out.push({ type: 'removed', text: clip(oldText.trim(), 240) });
    if (newText.trim()) out.push({ type: 'added', text: clip(newText.trim(), 240) });
    return out;
  }

  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const diff: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      diff.push({ type: 'removed', text: clip(a[i]) });
      i++;
    } else {
      diff.push({ type: 'added', text: clip(b[j]) });
      j++;
    }
  }
  while (i < m) diff.push({ type: 'removed', text: clip(a[i++]) });
  while (j < n) diff.push({ type: 'added', text: clip(b[j++]) });

  if (!diff.length && oldText.trim() !== newText.trim()) {
    diff.push({ type: 'removed', text: clip(oldText.trim(), 200) });
    diff.push({ type: 'added', text: clip(newText.trim(), 200) });
  }

  return diff.slice(0, MAX_DIFF_LINES);
}

export function buildTelegramMessageUrl(entity: any, chatId: string, messageId: number): string | null {
  const username = entity?.username ? String(entity.username).trim() : '';
  if (username) {
    return `https://t.me/${username}/${messageId}`;
  }
  if (chatId.startsWith('-100')) {
    return `https://t.me/c/${chatId.slice(4)}/${messageId}`;
  }
  if (entity?.className === 'Channel' && entity?.id) {
    return `https://t.me/c/${String(entity.id)}/${messageId}`;
  }
  const absId = chatId.replace(/^-/, '');
  if (/^\d+$/.test(absId)) {
    return `tg://openmessage?chat_id=${absId}&message_id=${messageId}`;
  }
  return null;
}

const keyOf = (chatId: string, messageId: number) => `${chatId}:${messageId}`;

export function hasPinnedSnapshot(chatId: string, messageId: number): boolean {
  return Boolean(store.snapshots[keyOf(chatId, messageId)]);
}

export function markChatSeeded(chatId: string) {
  if (!store.seededChats[chatId]) {
    store.seededChats[chatId] = true;
    saveStore();
  }
}

export function isChatSeeded(chatId: string): boolean {
  return Boolean(store.seededChats[chatId]);
}

export function getMaxPinnedMessageId(chatId: string): number {
  let maxId = 0;
  for (const s of Object.values(store.snapshots)) {
    if (s.chatId === chatId && s.messageId > maxId) maxId = s.messageId;
  }
  return maxId;
}

export function upsertPinnedMessage(params: {
  chatId: string;
  chatTitle: string;
  messageId: number;
  text: string;
  editDate: number;
  msgDate?: number;
  senderName?: string;
  messageUrl: string | null;
  allowNewPinEvent?: boolean;
  prevMaxMessageId?: number;
}): PinnedEditEvent | null {
  const k = keyOf(params.chatId, params.messageId);
  const now = new Date().toISOString();
  const prev = store.snapshots[k];
  const nextText = params.text.trim();

  if (!prev) {
    const existingMaxId =
      params.prevMaxMessageId !== undefined ? params.prevMaxMessageId : getMaxPinnedMessageId(params.chatId);

    store.snapshots[k] = {
      chatId: params.chatId,
      chatTitle: params.chatTitle,
      messageId: params.messageId,
      text: nextText,
      editDate: params.editDate,
      msgDate: params.msgDate && params.msgDate > 0 ? params.msgDate : undefined,
      senderName: params.senderName,
      messageUrl: params.messageUrl,
      lastScannedAt: now,
    };

    const shouldNotifyNewPin = Boolean(params.allowNewPinEvent || store.seededChats[params.chatId]);
    if (shouldNotifyNewPin) {
      const pinnedAt =
        params.editDate > 0
          ? new Date(params.editDate * 1000).toISOString()
          : params.msgDate && params.msgDate > 0
          ? new Date(params.msgDate * 1000).toISOString()
          : now;
      // During scans (not real-time pin events), store older historical pins silently without flagging as "new pin":
      // 1) Any messageId <= previous highest tracked messageId in this chat is an older historical backfill pin
      // 2) Any message older than 24h is historical, not a fresh new pin
      const isOlderBackfillId = existingMaxId > 0 && params.messageId <= existingMaxId;
      const ageMs = Date.parse(now) - Date.parse(pinnedAt);
      if (!params.allowNewPinEvent && (isOlderBackfillId || (Number.isFinite(ageMs) && ageMs > 24 * 3600_000))) {
        saveStore();
        return null;
      }
      const event: PinnedEditEvent = {
        id: randomUUID(),
        kind: 'new_pin',
        chatId: params.chatId,
        chatTitle: params.chatTitle,
        senderName: params.senderName,
        messageId: params.messageId,
        messageUrl: params.messageUrl,
        editedAt: pinnedAt,
        detectedAt: now,
        diff: [],
        preview: clip(nextText.replace(/\s+/g, ' '), 160),
        summary: 'New pinned message',
        read: false,
      };
      store.edits = [event, ...store.edits].slice(0, MAX_EDITS);
      saveStore();
      return event;
    }

    saveStore();
    return null;
  }

  const textChanged = prev.text !== nextText;
  const editDateChanged = params.editDate > 0 && params.editDate !== prev.editDate;
  const msgDateBackfilled = Boolean(params.msgDate && params.msgDate > 0 && prev.msgDate !== params.msgDate);

  prev.chatTitle = params.chatTitle;
  if (params.senderName) prev.senderName = params.senderName;
  if (params.msgDate && params.msgDate > 0) prev.msgDate = params.msgDate;
  prev.messageUrl = params.messageUrl ?? prev.messageUrl;
  prev.lastScannedAt = now;

  if (!textChanged) {
    if (editDateChanged) prev.editDate = params.editDate;
    saveStore(msgDateBackfilled || editDateChanged);
    return null;
  }

  const diff = computeCompactDiff(prev.text, nextText);
  const removedCount = diff.filter((d) => d.type === 'removed').length;
  const addedCount = diff.filter((d) => d.type === 'added').length;
  const summaryParts: string[] = [];
  if (removedCount) summaryParts.push(`${removedCount} removed`);
  if (addedCount) summaryParts.push(`${addedCount} added`);
  const summary = summaryParts.join(', ') || 'Message text updated';

  const editedAt = params.editDate > 0 ? new Date(params.editDate * 1000).toISOString() : now;

  const event: PinnedEditEvent = {
    id: randomUUID(),
    kind: 'edit',
    chatId: params.chatId,
    chatTitle: params.chatTitle,
    senderName: params.senderName ?? prev.senderName,
    messageId: params.messageId,
    messageUrl: params.messageUrl ?? prev.messageUrl,
    editedAt,
    detectedAt: now,
    diff,
    summary,
    read: false,
  };

  prev.text = nextText;
  prev.editDate = params.editDate || prev.editDate;

  store.edits = [event, ...store.edits].slice(0, MAX_EDITS);
  saveStore();
  return event;
}

export function setLastPinnedScanAt(iso = new Date().toISOString()) {
  store.lastScanAt = iso;
  saveStore(false);
}

export function getPinnedState() {
  const snaps = Object.values(store.snapshots);
  const trackedGroups = new Set(snaps.map((s) => s.chatId)).size;
  const unreadCount = store.edits.filter((e) => !e.read).length;
  return {
    edits: store.edits,
    unreadCount,
    trackedGroups,
    trackedMessages: snaps.length,
    lastScanAt: store.lastScanAt,
  };
}

export function getPinnedSnapshots(): PinnedSnapshot[] {
  const tsOf = (s: PinnedSnapshot) => Math.max(s.editDate || 0, s.msgDate || 0);
  return Object.values(store.snapshots).sort(
    (a, b) => tsOf(b) - tsOf(a) || a.chatTitle.localeCompare(b.chatTitle) || b.messageId - a.messageId
  );
}

export function markPinnedRead(opts: { id?: string; all?: boolean }): number {
  let changed = 0;
  for (const e of store.edits) {
    if ((opts.all || e.id === opts.id) && !e.read) {
      e.read = true;
      changed++;
    }
  }
  if (changed) saveStore();
  return changed;
}

export function deletePinnedEdit(id: string): boolean {
  const before = store.edits.length;
  store.edits = store.edits.filter((e) => e.id !== id);
  if (store.edits.length !== before) {
    saveStore();
    return true;
  }
  return false;
}
