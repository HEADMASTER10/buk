import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { NewMessage } from 'telegram/events/index.js';
import {
  buildTelegramMessageUrl,
  getMaxPinnedMessageId,
  hasPinnedSnapshot,
  markChatSeeded,
  setLastPinnedScanAt,
  upsertPinnedMessage,
} from './pinned.js';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  parseTelegramMessage,
  normUnit,
  weekStartOf,
  todayET,
  type Kind,
  type Party,
} from './domain.js';
import { createEntries, snapshot, type Entry } from './sheets.js';

export interface TelegramParsedExpense {
  unit?: string;
  amountCents?: number;
  reportRef?: string;
  party: Party;
  note: string;
}

const SYNC_STATE_FILE = path.resolve('.tg-sync-state.json');
const ACTIVITY_LOG_FILE = path.resolve('.tg-activity-log.json');
const MAX_ACTIVITY_ITEMS = 200;

export interface TelegramActivityItem {
  id: string;
  status: 'added' | 'mistake';
  reason: string;
  mode: 'live' | 'sync' | 'history';
  chatId: string;
  chatTitle: string;
  messageId: number;
  messageUrl: string | null;
  senderName?: string;
  kind: Kind;
  unit?: string;
  party?: Party;
  amountCents?: number;
  note?: string;
  reportRef?: string;
  weekStart?: string;
  entryId?: string;
  rawText: string;
  messageAt: string;
  processedAt: string;
  seen: boolean;
}

interface SyncState {
  lastSeenIds: Record<string, number>;
}

function loadActivityLog(): TelegramActivityItem[] {
  try {
    if (fs.existsSync(ACTIVITY_LOG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ACTIVITY_LOG_FILE, 'utf-8'));
      if (Array.isArray(parsed)) return parsed.slice(0, MAX_ACTIVITY_ITEMS);
    }
  } catch {}
  return [];
}

let activityLog: TelegramActivityItem[] = loadActivityLog();

function saveActivityLog() {
  try {
    fs.writeFileSync(ACTIVITY_LOG_FILE, JSON.stringify(activityLog.slice(0, MAX_ACTIVITY_ITEMS), null, 2));
  } catch (err) {
    console.error('[Telegram] Failed to save activity log:', err);
  }
}

function recordActivity(item: Omit<TelegramActivityItem, 'id'>) {
  const dedupKey = item.chatId && item.messageId ? `${item.chatId}:${item.messageId}` : '';
  const idx = dedupKey
    ? activityLog.findIndex((x) => `${x.chatId}:${x.messageId}` === dedupKey)
    : -1;

  if (idx >= 0) {
    const existing = activityLog[idx];
    // Never overwrite a recorded 'added' item with a mistake, and avoid resetting 'seen' on identical repeated sync mistakes
    if (existing.status === 'added' && item.status === 'mistake') return;
    if (existing.status === item.status && existing.reason === item.reason && item.mode === 'sync') return;
    activityLog.splice(idx, 1);
  }

  activityLog.unshift({
    id: randomUUID(),
    ...item,
    rawText: item.rawText.length > 600 ? item.rawText.slice(0, 599) + '…' : item.rawText,
  });
  if (activityLog.length > MAX_ACTIVITY_ITEMS) {
    activityLog = activityLog.slice(0, MAX_ACTIVITY_ITEMS);
  }
  saveActivityLog();
}

export function getTelegramActivity() {
  // Merge recent sheet-persisted Telegram entries (if not already in activityLog) so history is visible even after fresh deploy
  const knownEntryIds = new Set(activityLog.map((x) => x.entryId).filter(Boolean));
  const knownMsgIds = new Set(activityLog.filter((x) => x.messageId > 0).map((x) => x.messageId));
  const sheetFallback: TelegramActivityItem[] = [];

  try {
    const s = snapshot();
    const tgEntries = [...s.latest.values()]
      .filter((e) => !e.voided && e.source === 'telegram')
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .slice(0, 40);

    for (const e of tgEntries) {
      if (knownEntryIds.has(e.id)) continue;
      const m = /\[tg:(\d+)\]/.exec(e.statusNote || '');
      const msgId = m ? Number(m[1]) : 0;
      if (msgId && knownMsgIds.has(msgId)) continue;
      sheetFallback.push({
        id: `sheet:${e.id}`,
        status: 'added',
        reason: 'Added to ledger',
        mode: 'history',
        chatId: '',
        chatTitle: e.kind === 'reimbursement' ? 'BUK REIMBURSEMENTS' : 'BUK charges',
        messageId: msgId,
        messageUrl: null,
        kind: e.kind,
        unit: e.unit,
        party: e.party,
        amountCents: e.amountCents,
        note: e.note,
        reportRef: e.sourceRef || undefined,
        weekStart: e.weekStart,
        entryId: e.id,
        rawText: e.note,
        messageAt: e.createdAt || (e.eventDate ? `${e.eventDate}T12:00:00.000Z` : new Date().toISOString()),
        processedAt: e.createdAt || new Date().toISOString(),
        seen: true,
      });
    }
  } catch {}

  const items = [...activityLog, ...sheetFallback]
    .sort((a, b) => (b.processedAt || b.messageAt).localeCompare(a.processedAt || a.messageAt))
    .slice(0, 120);

  const addedCount = items.filter((x) => x.status === 'added').length;
  const mistakeCount = items.filter((x) => x.status === 'mistake').length;
  const unseenMistakes = activityLog.filter((x) => x.status === 'mistake' && !x.seen).length;

  return { items, addedCount, mistakeCount, unseenMistakes };
}

export function markTelegramActivitySeen(): number {
  let changed = 0;
  for (const x of activityLog) {
    if (!x.seen) {
      x.seen = true;
      changed++;
    }
  }
  if (changed) saveActivityLog();
  return changed;
}

export function deleteTelegramActivityItem(id: string): boolean {
  const before = activityLog.length;
  activityLog = activityLog.filter((x) => x.id !== id);
  if (activityLog.length !== before) {
    saveActivityLog();
    return true;
  }
  return false;
}

export function clearTelegramActivity(onlyMistakes = false): number {
  const before = activityLog.length;
  activityLog = onlyMistakes ? activityLog.filter((x) => x.status !== 'mistake') : [];
  const removed = before - activityLog.length;
  if (removed) saveActivityLog();
  return removed;
}

const looksLikeFinancialAttempt = (text: string): boolean =>
  /\d|\$|unit|truck|reimb|charge|detention|layover|lumper|toll|scale|efs|amount|advance|deduct|fee|fine|damage|repair|tire|oil|\bpm\b|owner|driver/i.test(
    text
  );

function loadSyncState(): SyncState {
  try {
    if (fs.existsSync(SYNC_STATE_FILE)) {
      return JSON.parse(fs.readFileSync(SYNC_STATE_FILE, 'utf-8'));
    }
  } catch {}
  return { lastSeenIds: {} };
}

function saveSyncState(state: SyncState) {
  try {
    fs.writeFileSync(SYNC_STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('[Telegram] Failed to save sync state:', err);
  }
}

/**
 * Finds the latest eventDate or createdAt among all Telegram entries in Google Sheets.
 * Returns YYYY-MM-DD or null if no telegram entries exist.
 */
export function getLastTelegramEntryDate(): string | null {
  const s = snapshot();
  let latestDate: string | null = null;
  for (const e of s.latest.values()) {
    if (e.source === 'telegram') {
      const d = e.eventDate || (e.createdAt ? e.createdAt.slice(0, 10) : null);
      if (d && (!latestDate || d > latestDate)) {
        latestDate = d;
      }
    }
  }
  return latestDate;
}

/**
 * Uses Groq LLM (openai/gpt-oss-120b) to extract expense details from freeform text.
 */
async function parseWithGroq(
  text: string,
  kind: Kind
): Promise<TelegramParsedExpense | null> {
  const groqKey = process.env.GROQ?.trim();
  if (!groqKey) return null;

  const prompt = `You are a logistics fleet accounting assistant. Extract financial entry details from this Telegram message sent to a fleet dispatch group.
The entry type is: ${kind.toUpperCase()}.

Message:
"""${text}"""

Extract and respond ONLY with a raw JSON object (no markdown formatting, no backticks, just the json):
{
  "unit": string or null (the truck or unit number, e.g. "121", "997", "126B", "701A", "S009"),
  "amount": number or null (e.g. 250.00, 113.00, 500.00),
  "reportRef": string or null (strictly for EFS Reference codes or Money Transfer codes in charges. For reimbursements, set to null),
  "party": "driver" or "owner" (if message says "charge owner" or "owner of unit" use "owner", otherwise default "driver"),
  "note": string (clean summary description. If there is a Load #, include it in the note, e.g. "Detention (Load 1283799)")
}`;

  try {
    let res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
      }),
    });

    let data: any = await res.json();
    if (res.status === 429 || data.error?.code === 'rate_limit_exceeded') {
      console.log('[Telegram Groq Rate Limit] Backing off 1.5s before retrying...');
      await new Promise((r) => setTimeout(r, 1500));
      res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.1,
        }),
      });
      data = await res.json();
    }

    if (data.error) {
      console.error('[Telegram Groq Error]:', data.error);
      return null;
    }

    const raw = data.choices?.[0]?.message?.content?.trim() ?? '{}';
    const cleanJson = raw.replace(/^```json/i, '').replace(/^```/i, '').replace(/```$/i, '').trim();
    const parsed = JSON.parse(cleanJson);

    const unit = normUnit(parsed.unit);
    const amountVal = Number(parsed.amount);
    const amountCents = !isNaN(amountVal) && amountVal > 0 ? Math.round(amountVal * 100) : undefined;
    const party: Party = parsed.party === 'owner' ? 'owner' : 'driver';
    const note = String(parsed.note || '').trim() || (kind === 'chargeback' ? 'Telegram charge' : 'Telegram reimbursement');
    // Report reference is ONLY used in charges (EFS reference code). Never in reimbursements!
    const reportRef = kind === 'chargeback' && parsed.reportRef ? String(parsed.reportRef).trim() : undefined;

    return {
      unit: unit || undefined,
      amountCents,
      reportRef,
      party,
      note,
    };
  } catch (err) {
    console.error('[Telegram Groq Parse Exception]:', err);
    return null;
  }
}

async function parseExpenseDetailed(
  text: string,
  kind: Kind
): Promise<{ parsed: TelegramParsedExpense | null; partialUnit?: string; partialAmountCents?: number }> {
  const cleanText = text.replace(/[*_`]/g, '').trim();
  const isOwner = /(?:charge\s+owner|owner\s+of\s+unit|\bowner\b)/i.test(cleanText);
  const party: Party = isOwner ? 'owner' : 'driver';

  // 1. Try regex parser
  const reg = parseTelegramMessage(cleanText);
  const regUnit = normUnit(reg.unit) || undefined;
  const regAmt = reg.amountCents && reg.amountCents > 0 ? reg.amountCents : undefined;
  if (regUnit && regAmt) {
    const reportRef = kind === 'chargeback' ? (reg.reportRef || reg.moneyTransferCode) : undefined;
    return {
      parsed: {
        unit: regUnit,
        amountCents: regAmt,
        reportRef,
        party,
        note: reg.combinedNote || (kind === 'chargeback' ? 'Charge' : 'Reimbursement'),
      },
    };
  }

  // 2. Fall back to Groq
  const ai = await parseWithGroq(cleanText, kind);
  if (ai && ai.unit && ai.amountCents && ai.amountCents > 0) {
    if (kind === 'reimbursement') ai.reportRef = undefined;
    return { parsed: ai };
  }

  return {
    parsed: null,
    partialUnit: ai?.unit || regUnit,
    partialAmountCents: ai?.amountCents || regAmt,
  };
}

/**
 * Hybrid Parser: Regex first, Groq LLM fallback for freeform text.
 */
export async function parseExpense(
  text: string,
  kind: Kind
): Promise<TelegramParsedExpense | null> {
  const res = await parseExpenseDetailed(text, kind);
  return res.parsed;
}

interface MonitoredTarget {
  kind: Kind | 'test';
  title: string;
  entity: any;
  isTest?: boolean;
}

let tgClient: TelegramClient | null = null;
let lastTelegramError: string | null = null;
let isStartingListener = false;
let isDisconnecting = false;
const monitoredMap = new Map<string, MonitoredTarget>();
const allGroupDialogs = new Map<string, { title: string; entity: any }>();
let pinnedInterval: ReturnType<typeof setInterval> | null = null;

function peerIdFromMessage(message: any): string {
  if (message?.peerId?.channelId) return `-100${message.peerId.channelId}`;
  if (message?.peerId?.chatId) return `-${message.peerId.chatId}`;
  if (message?.peerId?.userId) return `${message.peerId.userId}`;
  return '';
}

async function resolveSenderName(msg: any, fallbackTitle: string): Promise<string> {
  try {
    if (msg?.postAuthor) return String(msg.postAuthor).trim();
    const sender = msg?.sender ?? (typeof msg?.getSender === 'function' ? await msg.getSender() : null);
    if (sender) {
      const full = [sender.firstName, sender.lastName].filter(Boolean).join(' ').trim();
      if (full) return full;
      if (sender.title) return String(sender.title).trim();
      if (sender.username) return `@${sender.username}`;
    }
  } catch {}
  return fallbackTitle;
}

export async function scanPinnedMessages(): Promise<{
  ok: boolean;
  groupsScanned: number;
  pinnedFound: number;
  newEdits: number;
  error?: string;
}> {
  const connected = await ensureTelegramConnected();
  if (!connected || !tgClient) {
    return { ok: false, groupsScanned: 0, pinnedFound: 0, newEdits: 0, error: lastTelegramError || 'Telegram not connected' };
  }

  let groupsScanned = 0;
  let pinnedFound = 0;
  let newEdits = 0;

  try {
    const dialogs = await tgClient.getDialogs({ limit: 200 });
    allGroupDialogs.clear();

    for (const d of dialogs) {
      if (!d.isGroup && !d.isChannel) continue;
      if (!d.id || !d.entity) continue;
      const chatId = d.id.toString();
      const title = d.title || d.name || `Group ${chatId}`;
      allGroupDialogs.set(chatId, { title, entity: d.entity });
      groupsScanned++;

      try {
        // Capture pre-scan watermark so deeper historical pins are stored in snapshots silently
        // (visible in Active Pins & AI Load Audit) without EVER flagging them as "New pinned message" alerts.
        const prevMaxId = getMaxPinnedMessageId(chatId);
        const MAX_PINS_PER_CHAT = 250;
        const PAGE_SIZE = 50;
        let fetchedForChat = 0;
        let offsetId = 0;

        while (fetchedForChat < MAX_PINS_PER_CHAT) {
          const reqLimit = Math.min(PAGE_SIZE, MAX_PINS_PER_CHAT - fetchedForChat);
          const getParams: any = {
            filter: new Api.InputMessagesFilterPinned(),
            limit: reqLimit,
          };
          if (offsetId > 0) getParams.offsetId = offsetId;

          const pinnedMsgs: any = await tgClient.getMessages(d.entity, getParams);
          if (!pinnedMsgs || !pinnedMsgs.length) break;

          for (const msg of pinnedMsgs) {
            if (!msg || !msg.id) continue;
            const text = String(msg.message ?? msg.text ?? '').trim();
            if (!text) continue;
            pinnedFound++;
            const senderName = await resolveSenderName(msg, title);
            const evt = upsertPinnedMessage({
              chatId,
              chatTitle: title,
              messageId: msg.id,
              text,
              editDate: Number(msg.editDate ?? 0),
              msgDate: Number(msg.date ?? 0),
              senderName,
              messageUrl: buildTelegramMessageUrl(d.entity, chatId, msg.id),
              prevMaxMessageId: prevMaxId,
            });
            if (evt) {
              newEdits++;
              console.log(`[PinnedTracker] ${evt.kind === 'new_pin' ? 'New pin' : 'Edit'} detected in "${title}" (msg #${msg.id}): ${evt.summary}`);
            }
          }

          fetchedForChat += pinnedMsgs.length;
          if (pinnedMsgs.length < reqLimit) break;
          offsetId = pinnedMsgs[pinnedMsgs.length - 1].id;
          await new Promise((r) => setTimeout(r, 250));
        }

        markChatSeeded(chatId);
        await new Promise((r) => setTimeout(r, 300));
      } catch (chatErr) {
        console.warn(`[PinnedTracker] Could not read pinned messages for "${title}":`, (chatErr as any)?.message || chatErr);
      }
    }

    setLastPinnedScanAt();
    return { ok: true, groupsScanned, pinnedFound, newEdits };
  } catch (err: any) {
    return { ok: false, groupsScanned, pinnedFound, newEdits, error: err?.message || String(err) };
  }
}

/**
 * Read-only pinned-message fetch for AI Load Audit.
 * Completely isolated from Pinned Tracker: NEVER writes to pinned_snapshots, pinned_events,
 * or triggers any Pinned Tracker alerts.
 */
export async function fetchAuditPinnedMessages(
  chatIds?: string[],
  opts?: { limit?: number }
): Promise<{
  ok: boolean;
  chatsRefreshed: number;
  pinnedFetched: number;
  messages: Array<{
    chatId: string;
    chatTitle: string;
    messageId: number;
    text: string;
    editDate: number;
    msgDate?: number;
    senderName?: string;
    messageUrl: string | null;
    lastScannedAt: string;
  }>;
  error?: string;
}> {
  const connected = await ensureTelegramConnected();
  if (!connected || !tgClient) {
    return {
      ok: false,
      chatsRefreshed: 0,
      pinnedFetched: 0,
      messages: [],
      error: lastTelegramError || 'Telegram not connected',
    };
  }

  const limit = Math.max(20, Math.min(300, Number(opts?.limit) || 250));
  if (!allGroupDialogs.size) {
    try {
      const dialogs = await tgClient.getDialogs({ limit: 200 });
      for (const d of dialogs) {
        if ((d.isGroup || d.isChannel) && d.id && d.entity) {
          allGroupDialogs.set(d.id.toString(), { title: d.title || d.name || `Group ${d.id}`, entity: d.entity });
        }
      }
    } catch (err: any) {
      return {
        ok: false,
        chatsRefreshed: 0,
        pinnedFetched: 0,
        messages: [],
        error: err?.message || String(err),
      };
    }
  }

  const targetIds = chatIds?.length ? chatIds : [...allGroupDialogs.keys()];
  const nowIso = new Date().toISOString();
  let chatsRefreshed = 0;
  let pinnedFetched = 0;
  const messages: Array<{
    chatId: string;
    chatTitle: string;
    messageId: number;
    text: string;
    editDate: number;
    msgDate?: number;
    senderName?: string;
    messageUrl: string | null;
    lastScannedAt: string;
  }> = [];

  for (const chatId of targetIds) {
    const meta = allGroupDialogs.get(chatId);
    if (!meta) continue;
    try {
      let fetchedForChat = 0;
      let offsetId = 0;
      const pageSize = Math.min(50, limit);
      while (fetchedForChat < limit) {
        const params: any = {
          filter: new Api.InputMessagesFilterPinned(),
          limit: Math.min(pageSize, limit - fetchedForChat),
        };
        if (offsetId > 0) params.offsetId = offsetId;
        const batch: any = await tgClient.getMessages(meta.entity, params);
        if (!batch || !batch.length) break;
        for (const msg of batch) {
          if (!msg || !msg.id) continue;
          const text = String(msg.message ?? msg.text ?? '').trim();
          if (!text) continue;
          pinnedFetched++;
          messages.push({
            chatId,
            chatTitle: meta.title,
            messageId: msg.id,
            text,
            editDate: Number(msg.editDate ?? 0),
            msgDate: Number(msg.date ?? 0) || undefined,
            messageUrl: buildTelegramMessageUrl(meta.entity, chatId, msg.id),
            lastScannedAt: nowIso,
          });
        }
        fetchedForChat += batch.length;
        if (batch.length < params.limit) break;
        offsetId = batch[batch.length - 1].id;
        await new Promise((r) => setTimeout(r, 250));
      }
      chatsRefreshed++;
      if (targetIds.length > 1) await new Promise((r) => setTimeout(r, 200));
    } catch (chatErr) {
      console.warn(`[LoadAudit] Could not read pinned messages for "${meta.title}":`, (chatErr as any)?.message || chatErr);
    }
  }

  return { ok: true, chatsRefreshed, pinnedFetched, messages };
}

// ───────────────────────── Full-Chat Reader & Media Downloader (AI Off-Day Audit) ─────────────────────────

export type AuditMediaType = 'none' | 'photo' | 'pdf' | 'image_doc' | 'document' | 'voice' | 'other';

export interface AuditChatMessage {
  chatId: string;
  chatTitle: string;
  messageId: number;
  dateSec: number;
  dateET: string; // YYYY-MM-DD
  timeET: string; // HH:mm
  senderName: string;
  text: string;
  replyToMsgId: number | null;
  isPinned: boolean;
  mediaType: AuditMediaType;
  fileName: string;
  mimeType: string;
  messageUrl: string | null;
  urls: string[];
}

interface ChatCacheFile {
  chatId: string;
  chatTitle: string;
  cachedFromDate: string;
  cachedToDate: string;
  updatedAt: string;
  messages: AuditChatMessage[];
}

const CHAT_CACHE_DIR = path.resolve('.tg-chat-cache');

function safeChatCachePath(chatId: string): string {
  const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(CHAT_CACHE_DIR, `${safe}.json`);
}

function loadChatCache(chatId: string): ChatCacheFile | null {
  try {
    const p = safeChatCachePath(chatId);
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
    if (parsed && Array.isArray(parsed.messages)) return parsed as ChatCacheFile;
  } catch {}
  return null;
}

function saveChatCache(data: ChatCacheFile): void {
  try {
    if (!fs.existsSync(CHAT_CACHE_DIR)) fs.mkdirSync(CHAT_CACHE_DIR, { recursive: true });
    fs.writeFileSync(safeChatCachePath(data.chatId), JSON.stringify(data));
  } catch (err) {
    console.warn('[Telegram] Failed to save chat cache:', (err as any)?.message || err);
  }
}

function formatSecToET(sec: number): { dateET: string; timeET: string } {
  const d = new Date(sec * 1000);
  if (!Number.isFinite(d.getTime())) return { dateET: '', timeET: '' };
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    dateET: `${get('year')}-${get('month')}-${get('day')}`,
    timeET: `${get('hour')}:${get('minute')}`,
  };
}

function classifyMessageMedia(msg: any): { mediaType: AuditMediaType; fileName: string; mimeType: string } {
  if (!msg?.media) return { mediaType: 'none', fileName: '', mimeType: '' };
  if (msg.photo || msg.media?.className === 'MessageMediaPhoto') {
    return { mediaType: 'photo', fileName: 'photo.jpg', mimeType: 'image/jpeg' };
  }
  const doc = msg.document || msg.media?.document;
  if (doc) {
    const mime = String(doc.mimeType || '').toLowerCase();
    let fileName = '';
    if (Array.isArray(doc.attributes)) {
      for (const attr of doc.attributes) {
        if (attr?.fileName) {
          fileName = String(attr.fileName);
          break;
        }
      }
    }
    if (mime.includes('pdf') || fileName.toLowerCase().endsWith('.pdf')) {
      return { mediaType: 'pdf', fileName: fileName || 'document.pdf', mimeType: mime || 'application/pdf' };
    }
    if (mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|heic)$/i.test(fileName)) {
      return { mediaType: 'image_doc', fileName: fileName || 'image', mimeType: mime || 'image/jpeg' };
    }
    if (mime.startsWith('audio/') || mime.includes('ogg')) {
      return { mediaType: 'voice', fileName, mimeType: mime };
    }
    return { mediaType: 'document', fileName, mimeType: mime };
  }
  return { mediaType: 'other', fileName: '', mimeType: '' };
}

function extractMessageUrls(msg: any, text: string): string[] {
  const urls: string[] = [];
  const rawMatches = text.match(/https?:\/\/[^\s<>"')\]}]+/gi) ?? [];
  for (const u of rawMatches) urls.push(u.replace(/[.,;:!?]+$/, '').trim());
  if (Array.isArray(msg?.entities)) {
    for (const ent of msg.entities) {
      if (typeof ent?.url === 'string' && /^https?:\/\//i.test(ent.url)) {
        urls.push(ent.url.trim());
      }
    }
  }
  return [...new Set(urls.filter(Boolean))];
}

function shiftYmdDays(ymd: string, deltaDays: number): string {
  const ms = Date.parse(`${ymd}T00:00:00Z`) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Read-only full-chat history fetcher for AI Off-Day Audit.
 * Fetches ALL messages (text, BOL/POD photos, PDFs, links, timestamps) across [fromDate - 2d, toDate + 2d]
 * for 1 month, 2 months, or more. Cached per chat on disk; completely isolated from Pinned Tracker.
 */
export async function fetchAuditChatMessages(
  chatIds: string[],
  opts: {
    fromDate: string;
    toDate: string;
    limitPerChat?: number;
    forceRefresh?: boolean;
  }
): Promise<{
  ok: boolean;
  messagesByChat: Map<string, AuditChatMessage[]>;
  fetchedFromTelegram: number;
  loadedFromCache: number;
  note: string;
  error?: string;
}> {
  const messagesByChat = new Map<string, AuditChatMessage[]>();
  const padFrom = shiftYmdDays(opts.fromDate, -2);
  const padTo = shiftYmdDays(opts.toDate, 2);
  const minEpochSec = Math.floor(Date.parse(`${padFrom}T00:00:00Z`) / 1000) - 6 * 3600;
  const maxEpochSec = Math.floor(Date.parse(`${padTo}T23:59:59Z`) / 1000) + 6 * 3600;
  const limitPerChat = Math.max(100, Math.min(5000, Number(opts.limitPerChat) || 2500));

  let loadedFromCache = 0;
  let fetchedFromTelegram = 0;
  const toFetch: string[] = [];

  for (const chatId of chatIds) {
    const cached = !opts.forceRefresh ? loadChatCache(chatId) : null;
    if (cached && cached.cachedFromDate <= padFrom && cached.cachedToDate >= padTo) {
      const sliced = cached.messages.filter((m) => m.dateET >= padFrom && m.dateET <= padTo);
      messagesByChat.set(chatId, sliced);
      loadedFromCache += sliced.length;
    } else {
      toFetch.push(chatId);
    }
  }

  if (!toFetch.length) {
    return {
      ok: true,
      messagesByChat,
      fetchedFromTelegram: 0,
      loadedFromCache,
      note: `Loaded ${loadedFromCache} chat message(s) from local cache`,
    };
  }

  const connected = await ensureTelegramConnected();
  if (!connected || !tgClient) {
    // Graceful fallback: return any partial cache we have
    for (const chatId of toFetch) {
      const cached = loadChatCache(chatId);
      if (cached) {
        const sliced = cached.messages.filter((m) => m.dateET >= padFrom && m.dateET <= padTo);
        messagesByChat.set(chatId, sliced);
        loadedFromCache += sliced.length;
      } else {
        messagesByChat.set(chatId, []);
      }
    }
    return {
      ok: loadedFromCache > 0,
      messagesByChat,
      fetchedFromTelegram: 0,
      loadedFromCache,
      note: lastTelegramError || 'Telegram not connected — used cached chat messages only',
      error: lastTelegramError || 'Telegram not connected',
    };
  }

  if (!allGroupDialogs.size) {
    try {
      const dialogs = await tgClient.getDialogs({ limit: 200 });
      for (const d of dialogs) {
        if ((d.isGroup || d.isChannel) && d.id && d.entity) {
          allGroupDialogs.set(d.id.toString(), { title: d.title || d.name || `Group ${d.id}`, entity: d.entity });
        }
      }
    } catch (err: any) {
      return {
        ok: false,
        messagesByChat,
        fetchedFromTelegram,
        loadedFromCache,
        note: err?.message || String(err),
        error: err?.message || String(err),
      };
    }
  }

  for (const chatId of toFetch) {
    const meta = allGroupDialogs.get(chatId);
    if (!meta) {
      const cached = loadChatCache(chatId);
      messagesByChat.set(chatId, cached ? cached.messages.filter((m) => m.dateET >= padFrom && m.dateET <= padTo) : []);
      continue;
    }

    const collected: AuditChatMessage[] = [];
    const senderNameCache = new Map<string, string>();
    let offsetId = 0;
    let scanned = 0;
    let reachedOlderThanStart = false;

    try {
      while (scanned < limitPerChat) {
        const params: any = { limit: Math.min(100, limitPerChat - scanned) };
        if (offsetId > 0) params.offsetId = offsetId;
        const batch: any = await tgClient.getMessages(meta.entity, params);
        if (!batch || !batch.length) break;

        for (const msg of batch) {
          if (!msg || !msg.id) continue;
          const dateSec = Number(msg.date ?? 0);
          if (!dateSec) continue;

          if (dateSec < minEpochSec) {
            reachedOlderThanStart = true;
            break;
          }
          if (dateSec > maxEpochSec) {
            continue;
          }

          const text = String(msg.message ?? msg.text ?? '').trim();
          const { mediaType, fileName, mimeType } = classifyMessageMedia(msg);
          if (!text && mediaType === 'none') continue;

          const senderKey = String(msg.fromId?.userId || msg.fromId?.channelId || msg.postAuthor || '');
          let senderName = senderKey ? senderNameCache.get(senderKey) || '' : '';
          if (!senderName) {
            senderName = await resolveSenderName(msg, meta.title);
            if (senderKey) senderNameCache.set(senderKey, senderName);
          }

          const { dateET, timeET } = formatSecToET(dateSec);
          const replyToMsgId = Number(msg.replyTo?.replyToMsgId ?? 0) || null;
          const urls = extractMessageUrls(msg, text);

          collected.push({
            chatId,
            chatTitle: meta.title,
            messageId: Number(msg.id),
            dateSec,
            dateET,
            timeET,
            senderName,
            text,
            replyToMsgId,
            isPinned: Boolean(msg.pinned),
            mediaType,
            fileName,
            mimeType,
            messageUrl: buildTelegramMessageUrl(meta.entity, chatId, Number(msg.id)),
            urls,
          });
        }

        scanned += batch.length;
        if (reachedOlderThanStart || batch.length < params.limit) break;
        offsetId = batch[batch.length - 1].id;
        await new Promise((r) => setTimeout(r, 220));
      }

      // Sort chronologically (oldest -> newest)
      collected.sort((a, b) => a.dateSec - b.dateSec || a.messageId - b.messageId);
      fetchedFromTelegram += collected.length;

      // Merge with existing cache so we never shrink previously cached date coverage
      const prevCache = loadChatCache(chatId);
      const mergedMap = new Map<number, AuditChatMessage>();
      for (const m of prevCache?.messages ?? []) mergedMap.set(m.messageId, m);
      for (const m of collected) mergedMap.set(m.messageId, m);
      const mergedList = [...mergedMap.values()].sort((a, b) => a.dateSec - b.dateSec || a.messageId - b.messageId);

      saveChatCache({
        chatId,
        chatTitle: meta.title,
        cachedFromDate: prevCache?.cachedFromDate && prevCache.cachedFromDate < padFrom ? prevCache.cachedFromDate : padFrom,
        cachedToDate: prevCache?.cachedToDate && prevCache.cachedToDate > padTo ? prevCache.cachedToDate : padTo,
        updatedAt: new Date().toISOString(),
        messages: mergedList.slice(-8000),
      });

      messagesByChat.set(
        chatId,
        collected.filter((m) => m.dateET >= padFrom && m.dateET <= padTo)
      );
      if (toFetch.length > 1) await new Promise((r) => setTimeout(r, 250));
    } catch (chatErr) {
      console.warn(`[LoadAudit] Could not fetch full chat for "${meta.title}":`, (chatErr as any)?.message || chatErr);
      messagesByChat.set(chatId, collected);
    }
  }

  const parts: string[] = [];
  if (fetchedFromTelegram > 0) parts.push(`fetched ${fetchedFromTelegram} message(s) from Telegram`);
  if (loadedFromCache > 0) parts.push(`${loadedFromCache} from local cache`);

  return {
    ok: true,
    messagesByChat,
    fetchedFromTelegram,
    loadedFromCache,
    note: parts.length ? `Full chat: ${parts.join(' + ')}` : 'Full chat scanned (0 messages in range)',
  };
}

/**
 * Downloads media bytes (photo or PDF) for a single Telegram message on demand for Local AI OCR.
 */
export async function downloadAuditMessageMedia(
  chatId: string,
  messageId: number,
  maxBytes = 12 * 1024 * 1024
): Promise<Buffer | null> {
  const connected = await ensureTelegramConnected();
  if (!connected || !tgClient) return null;

  if (!allGroupDialogs.size) {
    try {
      const dialogs = await tgClient.getDialogs({ limit: 200 });
      for (const d of dialogs) {
        if ((d.isGroup || d.isChannel) && d.id && d.entity) {
          allGroupDialogs.set(d.id.toString(), { title: d.title || d.name || `Group ${d.id}`, entity: d.entity });
        }
      }
    } catch {
      return null;
    }
  }

  const meta = allGroupDialogs.get(chatId);
  if (!meta) return null;

  try {
    const msgs: any = await tgClient.getMessages(meta.entity, { ids: [messageId] });
    const msg = Array.isArray(msgs) ? msgs[0] : null;
    if (!msg || !msg.media) return null;

    // Guard against huge files/videos
    const docSize = Number(msg.document?.size ?? msg.media?.document?.size ?? 0);
    if (docSize > maxBytes) return null;

    const raw = await tgClient.downloadMedia(msg, {});
    if (!raw) return null;
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as any);
    return buf.length > 0 && buf.length <= maxBytes ? buf : null;
  } catch (err) {
    console.warn(`[LoadAudit] Failed to download media ${chatId}:${messageId}:`, (err as any)?.message || err);
    return null;
  }
}

export function getTelegramStatus() {
  return {
    connected: Boolean(tgClient && tgClient.connected),
    monitoredChannels: Array.from(monitoredMap.values()).map((m) => m.title),
    monitoredCount: monitoredMap.size,
    lastEntryDate: getLastTelegramEntryDate(),
    lastError: lastTelegramError,
  };
}

export async function disconnectTelegram() {
  isDisconnecting = true;
  if (pinnedInterval) {
    clearInterval(pinnedInterval);
    pinnedInterval = null;
  }
  if (tgClient) {
    try {
      console.log('[Telegram] Disconnecting MTProto client...');
      await tgClient.destroy();
    } catch (e) {
      console.error('[Telegram] Disconnect error:', e);
    } finally {
      tgClient = null;
    }
  }
}

/**
 * Ensures MTProto client is connected and listening.
 */
export async function ensureTelegramConnected(): Promise<boolean> {
  if (tgClient && tgClient.connected) {
    return true;
  }
  if (isDisconnecting) {
    return false;
  }
  if (isStartingListener) {
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 400));
      if (tgClient && tgClient.connected) return true;
      if (!isStartingListener || isDisconnecting) break;
    }
    if (isStartingListener || isDisconnecting) {
      return Boolean(tgClient && tgClient.connected);
    }
  }
  try {
    await startTelegramListener();
    return Boolean(tgClient && tgClient.connected);
  } catch (err: any) {
    lastTelegramError = err.message || String(err);
    console.error('[Telegram] ensureTelegramConnected failed:', lastTelegramError);
    return false;
  }
}

/**
 * Processes a single Telegram message and saves to Google Sheets if valid.
 * Never posts replies back to Telegram groups; instead logs outcome (added / mistake) for the in-app Bot Activity panel.
 */
async function processMessage(
  message: any,
  targetInfo: MonitoredTarget,
  mode: 'live' | 'sync' = 'live',
  chatIdHint = ''
): Promise<boolean> {
  const text = message.text?.trim() || '';
  if (!text) return false;

  // Ignore bot's own legacy replies
  if (text.startsWith('✅') || text.startsWith('🧪') || text.startsWith('📢') || text.startsWith('Important🚨')) {
    return false;
  }

  const isTestChannel = Boolean(targetInfo.isTest || targetInfo.kind === 'test');
  let actualKind: Kind;
  if (targetInfo.kind === 'reimbursement') {
    actualKind = 'reimbursement';
  } else if (targetInfo.kind === 'chargeback') {
    actualKind = 'chargeback';
  } else {
    // Test channel keyword check
    const isReimbKeyword = /(?:reimb|reimbursement|detention|layover|lumper|refund|scale|cat\s*scale|def|toll|dry\s*run)/i.test(text);
    const isChargeKeyword = /(?:charge|chargeback|advance|cash\s*advance|deduction|fee|late\s*fee|damage|fine|pm\s*service)/i.test(text);
    if (isReimbKeyword && !isChargeKeyword) {
      actualKind = 'reimbursement';
    } else if (isChargeKeyword && !isReimbKeyword) {
      actualKind = 'chargeback';
    } else {
      actualKind = isReimbKeyword ? 'reimbursement' : 'chargeback';
    }
  }

  const chatId = chatIdHint || peerIdFromMessage(message) || '';
  const messageUrl = chatId && message.id ? buildTelegramMessageUrl(targetInfo.entity, chatId, message.id) : null;
  const messageAt = message.date ? new Date(message.date * 1000).toISOString() : new Date().toISOString();
  const processedAt = new Date().toISOString();

  const { parsed, partialUnit, partialAmountCents } = await parseExpenseDetailed(text, actualKind);
  if (!parsed || !parsed.unit || !parsed.amountCents) {
    if (looksLikeFinancialAttempt(text)) {
      const senderName = await resolveSenderName(message, targetInfo.title);
      const reason =
        partialUnit && !partialAmountCents
          ? `Missing amount (found Unit ${partialUnit})`
          : !partialUnit && partialAmountCents
          ? `Missing unit number (found $${(partialAmountCents / 100).toFixed(2)})`
          : 'Could not extract unit or amount';
      recordActivity({
        status: 'mistake',
        reason,
        mode,
        chatId,
        chatTitle: targetInfo.title,
        messageId: Number(message.id) || 0,
        messageUrl,
        senderName,
        kind: actualKind,
        unit: partialUnit,
        amountCents: partialAmountCents,
        rawText: text,
        messageAt,
        processedAt,
        seen: false,
      });
    }
    return false;
  }

  // Determine event date from message timestamp
  const msgDate = message.date ? new Date(message.date * 1000).toISOString().slice(0, 10) : todayET();
  const curWeek = weekStartOf(msgDate);
  const amtFmt = (parsed.amountCents / 100).toFixed(2);
  const finalNote = parsed.note;
  const tgRefTag = `[tg:${message.id}]`;

  // Duplicate Check: Check if an entry with identical message ID or (unit, amount, kind, date) already exists
  const s = snapshot();
  const alreadyExists = [...s.latest.values()].some(
    (e) =>
      e.unit === parsed.unit &&
      e.amountCents === parsed.amountCents &&
      e.kind === actualKind &&
      (e.eventDate === msgDate || e.weekStart === curWeek) &&
      (
        (parsed.reportRef && e.sourceRef === parsed.reportRef) ||
        e.note === finalNote ||
        (e.statusNote && e.statusNote.includes(tgRefTag))
      )
  );

  if (alreadyExists) {
    console.log(`[Telegram ${mode === 'sync' ? 'Catch-Up' : 'Live'}] Skipping duplicate entry for Unit ${parsed.unit} ($${amtFmt}) [msgId: ${message.id}]`);
    if (mode === 'live') {
      const senderName = await resolveSenderName(message, targetInfo.title);
      recordActivity({
        status: 'mistake',
        reason: 'Duplicate — already recorded',
        mode,
        chatId,
        chatTitle: targetInfo.title,
        messageId: Number(message.id) || 0,
        messageUrl,
        senderName,
        kind: actualKind,
        unit: parsed.unit,
        party: parsed.party,
        amountCents: parsed.amountCents,
        note: finalNote,
        reportRef: parsed.reportRef,
        weekStart: curWeek,
        rawText: text,
        messageAt,
        processedAt,
        seen: false,
      });
    }
    return false;
  }

  const senderName = await resolveSenderName(message, targetInfo.title);

  // Only record entries for existing active fleet units
  const isActiveUnit = s.units.some((u) => u.unit === parsed.unit);
  if (!isActiveUnit) {
    console.log(`[Telegram] Skipping entry for unknown/inactive unit ${parsed.unit} ($${amtFmt}) [msgId: ${message.id}]`);
    recordActivity({
      status: 'mistake',
      reason: `Unit ${parsed.unit} not in active fleet`,
      mode,
      chatId,
      chatTitle: targetInfo.title,
      messageId: Number(message.id) || 0,
      messageUrl,
      senderName,
      kind: actualKind,
      unit: parsed.unit,
      party: parsed.party,
      amountCents: parsed.amountCents,
      note: finalNote,
      reportRef: parsed.reportRef,
      weekStart: curWeek,
      rawText: text,
      messageAt,
      processedAt,
      seen: false,
    });
    return false;
  }

  const now = new Date().toISOString();
  const baseStatusNote = isTestChannel
    ? `Test from ${targetInfo.title}`
    : parsed.reportRef
    ? `Ref: ${parsed.reportRef}`
    : 'Telegram Ingestion';
  const fullStatusNote = `${baseStatusNote} ${tgRefTag}`;

  const entry: Entry = {
    id: randomUUID(),
    version: 1,
    savedAt: now,
    savedBy: 'telegram-bot',
    weekStart: curWeek,
    eventDate: msgDate,
    unit: parsed.unit,
    kind: actualKind,
    amountCents: parsed.amountCents,
    note: finalNote,
    status: 'incomplete',
    statusNote: fullStatusNote,
    source: 'telegram',
    sourceRef: parsed.reportRef || '',
    weekReason: '',
    voided: false,
    voidReason: '',
    createdAt: now,
    createdBy: 'telegram-bot',
    party: parsed.party,
  };

  try {
    await createEntries([entry]);
  } catch (saveErr: any) {
    recordActivity({
      status: 'mistake',
      reason: `Save failed: ${saveErr?.message || 'Google Sheets error'}`,
      mode,
      chatId,
      chatTitle: targetInfo.title,
      messageId: Number(message.id) || 0,
      messageUrl,
      senderName,
      kind: actualKind,
      unit: parsed.unit,
      party: parsed.party,
      amountCents: parsed.amountCents,
      note: finalNote,
      reportRef: parsed.reportRef,
      weekStart: curWeek,
      rawText: text,
      messageAt,
      processedAt: new Date().toISOString(),
      seen: false,
    });
    throw saveErr;
  }

  console.log(`[Telegram Ingested SUCCESS]: Unit ${parsed.unit} (${parsed.party}): ${actualKind} $${amtFmt} - "${finalNote}" (${tgRefTag})`);

  recordActivity({
    status: 'added',
    reason: 'Added to ledger',
    mode,
    chatId,
    chatTitle: targetInfo.title,
    messageId: Number(message.id) || 0,
    messageUrl,
    senderName,
    kind: actualKind,
    unit: parsed.unit,
    party: parsed.party,
    amountCents: parsed.amountCents,
    note: finalNote,
    reportRef: parsed.reportRef,
    weekStart: curWeek,
    entryId: entry.id,
    rawText: text,
    messageAt,
    processedAt: now,
    seen: true,
  });

  return true;
}

export interface CatchUpOptions {
  fromDate?: string; // YYYY-MM-DD
  days?: number;     // Lookback in days
}

/**
 * Scans past messages sent while server was offline and ingests them chronologically one by one.
 * Automatically goes back to the day changes were last added in Google Sheets if not explicitly specified.
 */
export async function catchUpMissedMessages(options?: CatchUpOptions): Promise<{
  ok: boolean;
  totalProcessed: number;
  newEntries: number;
  fromDate: string;
  channelsChecked: number;
  error?: string;
}> {
  const connected = await ensureTelegramConnected();
  if (!connected || !tgClient) {
    const errMsg = lastTelegramError
      ? `Telegram connection error: ${lastTelegramError}`
      : 'Telegram client could not connect. Please check API_ID, API_HASH, and TELEGRAM_SESSION.';
    return {
      ok: false,
      totalProcessed: 0,
      newEntries: 0,
      fromDate: '',
      channelsChecked: 0,
      error: errMsg,
    };
  }

  if (monitoredMap.size === 0) {
    return {
      ok: false,
      totalProcessed: 0,
      newEntries: 0,
      fromDate: '',
      channelsChecked: 0,
      error: 'No monitored Telegram channels found. Ensure the account belongs to "BUK charges" and "BUK REIMBURSEMENTS".',
    };
  }

  // Determine starting date:
  // 1. Explicit fromDate in options
  // 2. Explicit days back in options
  // 3. Last recorded telegram entry date in Google Sheets (minus 1 day for timezone safety)
  // 4. Default: 7 days ago
  let targetStartDateStr = options?.fromDate;
  if (!targetStartDateStr && options?.days && options.days > 0) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - options.days);
    targetStartDateStr = d.toISOString().slice(0, 10);
  }

  if (!targetStartDateStr) {
    const lastDate = getLastTelegramEntryDate();
    if (lastDate) {
      // Go back 1 day before the last recorded date to account for timezone differences / late posts
      const d = new Date(lastDate + 'T00:00:00.000Z');
      d.setUTCDate(d.getUTCDate() - 1);
      targetStartDateStr = d.toISOString().slice(0, 10);
      console.log(`[Telegram Catch-Up] Last Telegram entry in sheet was on ${lastDate}. Catching up starting from ${targetStartDateStr}...`);
    } else {
      // No telegram entries yet in sheet: look back 7 days
      const d = new Date();
      d.setUTCDate(d.getUTCDate() - 7);
      targetStartDateStr = d.toISOString().slice(0, 10);
      console.log(`[Telegram Catch-Up] No prior Telegram entries found. Defaulting to 7 days lookback: starting from ${targetStartDateStr}...`);
    }
  }

  const targetDateObj = new Date(targetStartDateStr + 'T00:00:00.000Z');
  const sinceTimestamp = Math.floor(targetDateObj.getTime() / 1000);

  const syncState = loadSyncState();
  let newEntries = 0;
  let totalProcessed = 0;

  for (const [idKey, target] of monitoredMap.entries()) {
    try {
      console.log(`[Telegram Catch-Up] Scanning channel "${target.title}" for messages since ${targetStartDateStr}...`);
      const msgsToProcess: any[] = [];
      let offsetId = 0;
      const MAX_CHUNKS = 15; // Up to 1,500 messages per channel

      for (let chunkIdx = 0; chunkIdx < MAX_CHUNKS; chunkIdx++) {
        const getParams: any = { limit: 100 };
        if (offsetId > 0) {
          getParams.offsetId = offsetId;
        }
        const chunk: any = await tgClient.getMessages(target.entity, getParams);
        if (!chunk || chunk.length === 0) break;

        let reachedOlder = false;
        for (const m of chunk) {
          if (!m || !m.date) continue;
          if (m.date >= sinceTimestamp) {
            msgsToProcess.push(m);
          } else {
            reachedOlder = true;
            break;
          }
        }

        if (reachedOlder || chunk.length < 100) {
          break;
        }

        offsetId = chunk[chunk.length - 1].id;
      }

      if (msgsToProcess.length === 0) {
        console.log(`[Telegram Catch-Up] No messages found in "${target.title}" since ${targetStartDateStr}.`);
        continue;
      }

      // Sort strictly in chronological order (oldest first, newest last)
      msgsToProcess.sort((a, b) => a.id - b.id);
      console.log(`[Telegram Catch-Up] Found ${msgsToProcess.length} messages in "${target.title}" since ${targetStartDateStr}. Ingesting one by one...`);

      for (const msg of msgsToProcess) {
        try {
          totalProcessed++;
          const saved = await processMessage(msg, target, 'sync', idKey);
          if (saved) {
            newEntries++;
          }
          if (msg.id > (syncState.lastSeenIds[idKey] ?? 0)) {
            syncState.lastSeenIds[idKey] = msg.id;
          }
          // Small pause to prevent hitting rate limits during bulk backfill
          await new Promise((r) => setTimeout(r, 150));
        } catch (msgErr) {
          console.error(`[Telegram Catch-Up] Error processing message ${msg.id} in "${target.title}":`, msgErr);
        }
      }
    } catch (err: any) {
      console.error(`[Telegram Catch-Up Error on "${target.title}"]:`, err);
    }
  }

  saveSyncState(syncState);
  console.log(`[Telegram Catch-Up Finished] Checked ${totalProcessed} messages since ${targetStartDateStr}. Backfilled ${newEntries} new entries.`);
  return {
    ok: true,
    totalProcessed,
    newEntries,
    fromDate: targetStartDateStr,
    channelsChecked: monitoredMap.size,
  };
}

/**
 * Starts the Telegram MTProto listener in the background with automatic startup catch-up.
 */
export async function startTelegramListener() {
  if (isStartingListener || isDisconnecting) return;
  isStartingListener = true;

  try {
    const wait = process.env.RENDER ? 120 - process.uptime() : 0;
    if (wait > 0) {
      console.log(`[Telegram] Waiting ${Math.ceil(wait)}s on Render before connecting to avoid deploy overlap...`);
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
    if (isDisconnecting) return;

    const apiId = Number(process.env.API_ID);
    const apiHash = String(process.env.API_HASH ?? '');
    const sessionStr = String(process.env.TELEGRAM_SESSION ?? '');

    if (!apiId || !apiHash || !sessionStr) {
      lastTelegramError = 'API_ID, API_HASH or TELEGRAM_SESSION is missing in environment variables.';
      console.warn(`[Telegram] ${lastTelegramError}`);
      return;
    }

    if (tgClient) {
      try {
        await tgClient.destroy();
      } catch {}
      tgClient = null;
    }

    tgClient = new TelegramClient(new StringSession(sessionStr), apiId, apiHash, {
      connectionRetries: 5,
    });

    console.log('[Telegram] Connecting MTProto client...');
    await tgClient.connect();
    lastTelegramError = null;

    const dialogs = await tgClient.getDialogs({ limit: 200 });
    const chargesDialog = dialogs.find((d) => /buk\s*charges/i.test(d.title || d.name || ''));
    const reimbDialog = dialogs.find((d) => /buk\s*reimbursements/i.test(d.title || d.name || ''));
    const notesDialog = dialogs.find((d) => /^(notes|test)$/i.test((d.title || d.name || '').trim()));
    const chargesTestDialog = dialogs.find((d) => /^charges\s*test$/i.test((d.title || d.name || '').trim()));
    const reimbTestDialog = dialogs.find((d) => /^reimbursements?\s*test$/i.test((d.title || d.name || '').trim()));

    for (const d of dialogs) {
      if ((d.isGroup || d.isChannel) && d.id && d.entity) {
        allGroupDialogs.set(d.id.toString(), { title: d.title || d.name || `Group ${d.id}`, entity: d.entity });
      }
    }

    if (!chargesDialog && !reimbDialog && !notesDialog && !chargesTestDialog && !reimbTestDialog) {
      console.warn('[Telegram] No Recon channels found; continuing with Pinned Messages Tracker across all groups.');
    }

    monitoredMap.clear();

    if (chargesDialog && chargesDialog.id) {
      const idKey = chargesDialog.id.toString();
      const title = chargesDialog.title || 'BUK charges';
      monitoredMap.set(idKey, { kind: 'chargeback', title, entity: chargesDialog.entity, isTest: false });
      console.log(`[Telegram] Monitored: "${title}" (ID: ${idKey}) → Charges`);
    }

    if (reimbDialog && reimbDialog.id) {
      const idKey = reimbDialog.id.toString();
      const title = reimbDialog.title || 'BUK REIMBURSEMENTS';
      monitoredMap.set(idKey, { kind: 'reimbursement', title, entity: reimbDialog.entity, isTest: false });
      console.log(`[Telegram] Monitored: "${title}" (ID: ${idKey}) → Reimbursements`);
    }

    if (chargesTestDialog && chargesTestDialog.id) {
      const idKey = chargesTestDialog.id.toString();
      const title = chargesTestDialog.title || 'charges test';
      monitoredMap.set(idKey, { kind: 'chargeback', title, entity: chargesTestDialog.entity, isTest: true });
      console.log(`[Telegram] Monitored: "${title}" (ID: ${idKey}) → Charges Test Channel`);
    }

    if (reimbTestDialog && reimbTestDialog.id) {
      const idKey = reimbTestDialog.id.toString();
      const title = reimbTestDialog.title || 'reimbursements test';
      monitoredMap.set(idKey, { kind: 'reimbursement', title, entity: reimbTestDialog.entity, isTest: true });
      console.log(`[Telegram] Monitored: "${title}" (ID: ${idKey}) → Reimbursements Test Channel`);
    }

    if (notesDialog && notesDialog.id) {
      const idKey = notesDialog.id.toString();
      const title = notesDialog.title || 'notes';
      monitoredMap.set(idKey, { kind: 'test', title, entity: notesDialog.entity, isTest: true });
      console.log(`[Telegram] Monitored: "${title}" (ID: ${idKey}) → Testing Channel (Charges & Reimbursements)`);
    }

    // 1. Scan pinned messages across all groups & schedule periodic re-scans (every 5 min)
    await scanPinnedMessages().catch((e) => console.error('[PinnedTracker] Initial scan failed:', e));
    if (pinnedInterval) clearInterval(pinnedInterval);
    pinnedInterval = setInterval(() => {
      scanPinnedMessages().catch((e) => console.error('[PinnedTracker] Periodic scan failed:', e));
    }, 15 * 60_000);

    // 2. Run automatic catch-up for Recon channels if configured
    if (monitoredMap.size > 0) {
      await catchUpMissedMessages().catch((e) => console.error('[Telegram Catch-Up Failed on startup]', e));
    }

    // 2. Add real-time event listener for live incoming messages
    tgClient.addEventHandler(async (event: any) => {
      const message = event.message;
      if (!message || !message.text) return;

      const peerIdStr = message.peerId?.channelId?.toString()
        ? `-100${message.peerId.channelId}`
        : message.peerId?.chatId?.toString()
        ? `-${message.peerId.chatId}`
        : message.peerId?.userId?.toString() ?? '';

      // Match against monitored chats
      let targetInfo: MonitoredTarget | undefined;
      let matchedIdKey: string | undefined;
      for (const [key, val] of monitoredMap.entries()) {
        if (key === peerIdStr || key.endsWith(message.peerId?.channelId?.toString() || 'NOMATCH') || key.endsWith(message.peerId?.chatId?.toString() || 'NOMATCH')) {
          targetInfo = val;
          matchedIdKey = key;
          break;
        }
      }

      if (!targetInfo || !matchedIdKey) return;

      const text = message.text.trim();
      console.log(`\n[Telegram Incoming from "${targetInfo.title}"]:`, text.replace(/\n/g, ' '));

      try {
        await processMessage(message, targetInfo, 'live', matchedIdKey);

        // Update sync state with latest ID
        const syncState = loadSyncState();
        syncState.lastSeenIds[matchedIdKey] = Math.max(syncState.lastSeenIds[matchedIdKey] ?? 0, message.id);
        saveSyncState(syncState);
      } catch (ingestErr) {
        console.error('[Telegram Ingestion Failed]:', ingestErr);
      }
    }, new NewMessage({}));

    // 3. Real-time listener for edited & newly pinned messages across all groups/channels
    const resolveGroupMeta = async (peer: any) => {
      const chatId = peerIdFromMessage({ peerId: peer });
      if (!chatId) return null;
      let meta = allGroupDialogs.get(chatId);
      let matchedChatId = chatId;
      if (!meta) {
        const rawId = peer?.channelId?.toString() || peer?.chatId?.toString() || '';
        for (const [k, v] of allGroupDialogs.entries()) {
          if (rawId && k.endsWith(rawId)) {
            meta = v;
            matchedChatId = k;
            break;
          }
        }
      }
      if (!meta && tgClient && peer) {
        try {
          const ent: any = await tgClient.getEntity(peer);
          if (ent && (ent.title || ent.className === 'Channel' || ent.className === 'Chat')) {
            meta = { title: ent.title || `Group ${chatId}`, entity: ent };
            allGroupDialogs.set(chatId, meta);
            matchedChatId = chatId;
          }
        } catch {}
      }
      return meta ? { chatId: matchedChatId, meta } : null;
    };

    tgClient.addEventHandler(async (update: any) => {
      try {
        // A. Newly pinned message in a group or channel
        if (
          (update instanceof Api.UpdatePinnedMessages || update instanceof Api.UpdatePinnedChannelMessages) &&
          update.pinned &&
          Array.isArray(update.messages) &&
          update.messages.length > 0
        ) {
          const peer =
            update instanceof Api.UpdatePinnedChannelMessages
              ? new Api.PeerChannel({ channelId: update.channelId })
              : update.peer;
          const resolved = await resolveGroupMeta(peer);
          if (!resolved || !tgClient) return;
          const msgs: any = await tgClient.getMessages(resolved.meta.entity, { ids: update.messages });
          for (const msg of msgs ?? []) {
            if (!msg || !msg.id) continue;
            const text = String(msg.message ?? msg.text ?? '').trim();
            if (!text) continue;
            const senderName = await resolveSenderName(msg, resolved.meta.title);
            const evt = upsertPinnedMessage({
              chatId: resolved.chatId,
              chatTitle: resolved.meta.title,
              messageId: msg.id,
              text,
              editDate: Number(msg.editDate ?? 0),
              msgDate: Number(msg.date ?? Math.floor(Date.now() / 1000)),
              senderName,
              messageUrl: buildTelegramMessageUrl(resolved.meta.entity, resolved.chatId, msg.id),
              allowNewPinEvent: true,
            });
            if (evt) {
              console.log(`[PinnedTracker] New pinned message in "${resolved.meta.title}" by ${senderName} (msg #${msg.id})`);
            }
          }
          return;
        }

        // B. Edited pinned message
        if (
          !(update instanceof Api.UpdateEditMessage) &&
          !(update instanceof Api.UpdateEditChannelMessage)
        ) {
          return;
        }
        const message: any = update.message;
        if (!message || !message.id) return;
        const text = String(message.message ?? message.text ?? '').trim();
        if (!text) return;

        const resolved = await resolveGroupMeta(message.peerId);
        if (!resolved) return;

        // Only track if the message is currently pinned or already in our pinned snapshots
        if (!message.pinned && !hasPinnedSnapshot(resolved.chatId, message.id)) return;

        const senderName = await resolveSenderName(message, resolved.meta.title);
        const evt = upsertPinnedMessage({
          chatId: resolved.chatId,
          chatTitle: resolved.meta.title,
          messageId: message.id,
          text,
          editDate: Number(message.editDate ?? Math.floor(Date.now() / 1000)),
          msgDate: Number(message.date ?? 0),
          senderName,
          messageUrl: buildTelegramMessageUrl(resolved.meta.entity, resolved.chatId, message.id),
        });
        if (evt) {
          console.log(`[PinnedTracker] Real-time edit in "${resolved.meta.title}" (msg #${message.id}): ${evt.summary}`);
        }
      } catch (err) {
        console.error('[PinnedTracker] Update handler error:', err);
      }
    });

    console.log('[Telegram] Live listener active (Recon + Pinned Messages Tracker)!');
  } catch (err: any) {
    const msg = err?.message || String(err);
    if (msg.includes('AUTH_KEY_DUPLICATED') || err?.code === 406) {
      lastTelegramError = 'AUTH_KEY_DUPLICATED: Session is revoked or used by another instance. Please generate a new session with npm run tg-auth.';
      console.error('CRITICAL [Telegram]:', lastTelegramError);
    } else {
      lastTelegramError = msg;
      console.error('[Telegram] Failed to start listener:', err);
    }
    if (tgClient) {
      try {
        await tgClient.disconnect();
      } catch {}
      tgClient = null;
    }
  } finally {
    isStartingListener = false;
  }
}

