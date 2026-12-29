// AI Pinned-Message Load & Gap Audit Module.
// Extracts PU (Pickup) and DEL (Delivery) dates & times from Telegram pinned messages
// stored in the Pinned Tracker, compares each load's DEL datetime to the next load's PU datetime,
// and produces a standalone Day-by-Day Matrix + Gap Report inside Off Days (read-only: never
// auto-writes to Off Days Weeks or Trucks).

import type { Express, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { UserError, natCompare, normUnit, todayET } from './domain.js';
import { getPinnedSnapshots, type PinnedSnapshot } from './pinned.js';
import {
  addDays,
  buildWorkbookXlsx,
  createApprovedOffdayBatch,
  daysInclusive,
  effectiveEndDate,
  incidentParties,
  isOffdayParty,
  isYmd,
  offdaysSnapshot,
  type OffdayIncident,
  type OffdayParty,
} from './offdays.js';
import {
  callLocalAiChat,
  checkLocalAiStatus,
  getLocalAiConfig,
  parseLooseJson,
  updateLocalAiConfig,
} from './localAi.js';
import {
  investigateTruckChatWithLocalAi,
  type OffdayProposal,
  type TruckChatStats,
} from './chatOffdayAnalyzer.js';

export type { OffdayProposal, TruckChatStats };

// ───────────────────────── Types ─────────────────────────

export interface ExtractedLoad {
  chatId: string;
  chatTitle: string;
  unit: string;
  messageId: number;
  messageUrl: string | null;
  editDate: number;
  lastScannedAt: string;
  isLoad: boolean;
  loadNumber: string;
  broker: string;
  origin: string;
  destination: string;
  puDate: string | null; // YYYY-MM-DD
  puTime: string | null; // HH:mm (24h)
  puDateTime: string | null; // YYYY-MM-DDTHH:mm
  delDate: string | null; // YYYY-MM-DD
  delTime: string | null; // HH:mm (24h)
  delDateTime: string | null; // YYYY-MM-DDTHH:mm
  statusNote: string;
  confidence: 'high' | 'medium' | 'low';
  rawText: string;
  extractedBy: 'groq' | 'local' | 'regex';
  actualDelDate?: string | null;
  actualDelTime?: string | null;
  actualDelSource?: string;
  deliveryDelayHours?: number | null;
}

export interface LoggedOffdayRef {
  id: string;
  version: number;
  unit: string;
  driver: string;
  party: OffdayParty;
  parties: OffdayParty[];
  reasonId: string;
  reasonName: string;
  startDate: string;
  endDate: string;
  ongoing: boolean;
  loadNo: string;
  note: string;
}

export type GapStatus = 'ok' | 'overnight' | 'flagged';
export type GapSeverity = 'none' | 'overnight' | 'minor' | 'major';

export interface LoadGapItem {
  id: string;
  unit: string;
  prevLoad: ExtractedLoad;
  nextLoad: ExtractedLoad;
  prevDelDate: string;
  prevDelTime: string | null;
  nextPuDate: string;
  nextPuTime: string | null;
  gapHours: number;
  gapDays: number;
  timeKnown: boolean;
  status: GapStatus;
  severity: GapSeverity;
  explanation: string;
  spanStartDate: string;
  spanEndDate: string;
  loggedOffdays: LoggedOffdayRef[];
}

export type AuditCellStatus =
  | 'flagged_major'
  | 'flagged_minor'
  | 'overnight'
  | 'ok_turnaround'
  | 'on_load'
  | 'empty';

export interface AuditDayCell {
  date: string;
  status: AuditCellStatus;
  loads: Array<{
    loadNumber: string;
    messageId: number;
    role: 'pu' | 'del' | 'pu_del' | 'transit';
    puTime: string | null;
    delTime: string | null;
  }>;
  gapIds: string[];
  maxGapHours: number | null;
  hasLoggedOffday: boolean;
  loggedOffdays: LoggedOffdayRef[];
}

export interface TruckAuditResult {
  unit: string;
  driver: string;
  chatId: string;
  chatTitle: string;
  pinnedTotal: number;
  loadsInRange: ExtractedLoad[];
  gaps: LoadGapItem[];
  flaggedCount: number;
  majorFlaggedCount: number;
  overnightCount: number;
  okCount: number;
  unloggedFlaggedCount: number;
  totalFlaggedHours: number;
  cells: AuditDayCell[];
  chatStats?: TruckChatStats;
  proposals?: OffdayProposal[];
}

export interface TruckGroupInfo {
  chatId: string;
  chatTitle: string;
  unit: string;
  driver: string;
  inactive: boolean;
  isTruckGroup: boolean;
  pinnedCount: number;
  lastScannedAt: string;
}

// ───────────────────────── Pure Helpers ─────────────────────────

const NON_TRUCK_CHAT_RE =
  /\b(buk\s*charges|buk\s*reimb|buk\s*demo|buk\s*fleet|charges\s*test|reimbursements?\s*test|accounting|billing|payroll|safety\s*dept|hr\s*dept|dispatch\s*team|general|announcements|updates|update\s*team|all\s*drivers|driver\s*chat\s*links)\b|^(notes|test|test\s*bot)$/i;

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const r1 = (n: number) => Math.round(n * 10) / 10;

function fmtShortDate(ymd: string): string {
  if (!isYmd(ymd)) return ymd;
  const m = MONTHS_SHORT[Number(ymd.slice(5, 7)) - 1] ?? '';
  const d = Number(ymd.slice(8, 10));
  return `${m} ${d}`;
}

function fmtGapDuration(hours: number, timeKnown: boolean): string {
  if (!timeKnown) {
    const d = Math.max(0, Math.round(hours / 24));
    return d === 1 ? '~1d (no time)' : `~${d}d (no time)`;
  }
  const h = Math.max(0, r1(hours));
  if (h >= 24) {
    const d = Math.floor(h / 24);
    const rem = r1(h - d * 24);
    return rem > 0 ? `${d}d ${rem}h` : `${d}d`;
  }
  return `${h}h`;
}

export const DEFAULT_MAX_GAP_HOURS = 8;
export const LATE_DELIVERY_CUTOFF_HOUR = 16; // 4:00 PM — deliveries at/after 4 PM with next-day PU are treated as OK/overnight

export function unixSecToETDateTime(sec: number | undefined): { date: string; time: string } | null {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return null;
  const d = new Date(sec * 1000);
  if (!Number.isFinite(d.getTime())) return null;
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
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const time = `${get('hour')}:${get('minute')}`;
  return isYmd(date) ? { date, time } : null;
}

export function hasAsapPickupInText(text: string): boolean {
  if (!text) return false;
  // Slice between the PICK UP section header and the DELIVERY section header (ignoring header lines like "Delivery Ref#")
  const puStart = text.search(/(?:^|\n)\s*(?:📍\s*)?(?:pick\s*up|pu\s*#?\s*\d)/i);
  const fromPu = puStart >= 0 ? text.slice(puStart) : text;
  const delSplit = fromPu.search(
    /(?:^|\n)\s*(?:🏁\s*)?(?:del(?:ivery)?(?:\s*#?\s*\d)?\b|d\/l\b|receiver\b|consignee\b)/i
  );
  const puSection = delSplit > 0 ? fromPu.slice(0, delSplit) : fromPu;
  return /\b(?:asap|ready(?:\s+now)?|available\s+now|pick\s*up\s+now)\b/i.test(puSection);
}

/**
 * If a pinned load has "ASAP" / "Ready" / "Ready now" pickup (so puTime is missing),
 * resolves the pickup date & time from the Telegram message's post timestamp in US Eastern Time.
 */
export function applyAsapPickupFromPostDate(
  load: ExtractedLoad,
  msgDateSec?: number
): ExtractedLoad {
  if (!load.isLoad || load.puTime) return load;
  if (!hasAsapPickupInText(load.rawText)) return load;
  const postET = unixSecToETDateTime(msgDateSec || load.editDate);
  if (!postET) return load;
  if (load.delDate && postET.date > load.delDate) return load;
  const nextPuDate = !load.puDate || load.puDate === load.delDate || load.puDate > postET.date ? postET.date : load.puDate;
  const nextPuTime = postET.time;
  const noteExtra = load.statusNote.toLowerCase().includes('asap') ? '' : 'PU ASAP (from post time)';
  return {
    ...load,
    puDate: nextPuDate,
    puTime: nextPuTime,
    puDateTime: `${nextPuDate}T${nextPuTime}`,
    statusNote: [load.statusNote, noteExtra].filter(Boolean).join(' · '),
  };
}

function toUtcMs(ymd: string, hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return Date.parse(`${ymd}T00:00:00Z`) + (h * 60 + m) * 60_000;
}

function parseHour(hhmm: string | null): number | null {
  if (!hhmm) return null;
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m) return null;
  return Number(m[1]) + Number(m[2]) / 60;
}

export function normalizeTime24(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;

  // 24h HH:mm or H:mm (with optional seconds)
  const m24 = /^([01]?\d|2[0-3]):([0-5]\d)(?::\d{2})?$/.exec(s);
  if (m24 && !/[ap]m/i.test(s)) {
    return `${m24[1].padStart(2, '0')}:${m24[2]}`;
  }

  // 12h with AM/PM (e.g. "10:00 PM", "10pm", "8:30 a.m.")
  const m12 = /^(1[0-2]|0?\d)(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)$/i.exec(s);
  if (m12) {
    let h = Number(m12[1]);
    const min = m12[2] ?? '00';
    const isPm = m12[3].toLowerCase().startsWith('p');
    if (isPm && h < 12) h += 12;
    if (!isPm && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${min}`;
  }

  // Military 4-digit time like 0800 or 2200
  const mMil = /^([01]\d|2[0-3])([0-5]\d)$/.exec(s);
  if (mMil) {
    return `${mMil[1]}:${mMil[2]}`;
  }

  return null;
}

export function normalizeDateYmd(raw: unknown, hintYear?: number): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;

  // Already YYYY-MM-DD (or ISO prefix)
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso && isYmd(iso[1])) return iso[1];

  const yFallback = hintYear || Number(todayET().slice(0, 4));

  // MM/DD/YYYY or MM/DD/YY or MM-DD-YYYY (tolerate minor typo like 077/25/2026 -> 07/25/2026)
  const mFull = /^(\d{1,3})[\/.-](\d{1,2})[\/.-](\d{2,4})$/.exec(s);
  if (mFull) {
    let moStr = mFull[1];
    if (moStr.length === 3 && moStr[1] === moStr[2]) moStr = moStr.slice(0, 2);
    else if (moStr.length === 3 && moStr[0] === '0') moStr = moStr.slice(1);
    const mo = Number(moStr);
    const dy = Number(mFull[2]);
    let yr = Number(mFull[3]);
    if (yr < 100) yr += 2000;
    const cand = `${yr}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
    return isYmd(cand) ? cand : null;
  }

  // MM/DD
  const mShort = /^(\d{1,2})[\/.-](\d{1,2})$/.exec(s);
  if (mShort) {
    const mo = Number(mShort[1]);
    const dy = Number(mShort[2]);
    const cand = `${yFallback}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
    return isYmd(cand) ? cand : null;
  }

  // "Dec 4", "Dec 4th, 2026", "4 Dec 2026"
  const mName1 = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(20\d{2}))?$/i.exec(s);
  if (mName1 && MONTH_MAP[mName1[1].toLowerCase()]) {
    const mo = MONTH_MAP[mName1[1].toLowerCase()];
    const dy = Number(mName1[2]);
    const yr = mName1[3] ? Number(mName1[3]) : yFallback;
    const cand = `${yr}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
    return isYmd(cand) ? cand : null;
  }

  const mName2 = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?(?:,?\s*(20\d{2}))?$/i.exec(s);
  if (mName2 && MONTH_MAP[mName2[2].toLowerCase()]) {
    const dy = Number(mName2[1]);
    const mo = MONTH_MAP[mName2[2].toLowerCase()];
    const yr = mName2[3] ? Number(mName2[3]) : yFallback;
    const cand = `${yr}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
    return isYmd(cand) ? cand : null;
  }

  return null;
}

/**
 * Extracts a truck/unit number from a Telegram group title, cross-checking known fleet units.
 */
export function extractUnitFromChatTitle(chatTitle: string, knownUnits?: ReadonlySet<string>): string | null {
  const t = String(chatTitle ?? '').trim();
  if (!t || NON_TRUCK_CHAT_RE.test(t)) return null;

  // 1. Explicit truck prefix: "TR 102", "BUK 102", "ALT 304", "Sirius 305", "Unit 126B", "ALTUM 304", "#102"
  const explicit =
    /(?:\b(?:TR|TRK|TRUCK|UNIT|ALTUM|ALT|BUK|SIRIUS)\s*[-#]?\s*|#)([A-Za-z0-9]*\d[A-Za-z0-9-]{0,10})\b/i.exec(t);
  if (explicit) {
    const u = normUnit(explicit[1]);
    if (u) return u;
  }

  // 2. Match against known fleet units as standalone token
  if (knownUnits && knownUnits.size > 0) {
    const tokens = t.toUpperCase().match(/[A-Z0-9][A-Z0-9-]{0,11}/g) ?? [];
    for (const tok of tokens) {
      const n = normUnit(tok);
      if (n && knownUnits.has(n)) return n;
    }
  }

  // 3. Leading numeric/alphanumeric unit at start of title: "102 - John Doe", "126B Alex"
  const leading = /^([A-Za-z]?\d{2,5}[A-Za-z]?)(?:\s*[-–:|/]\s*|\s+[A-Za-z])/.exec(t);
  if (leading) {
    const u = normUnit(leading[1]);
    if (u) return u;
  }

  return null;
}

export function discoverTruckGroups(
  snapshots: PinnedSnapshot[],
  knownUnits: ReadonlySet<string>,
  driverByUnit: ReadonlyMap<string, string>,
  activeUnits?: ReadonlySet<string>
): TruckGroupInfo[] {
  const byChat = new Map<string, PinnedSnapshot[]>();
  for (const s of snapshots) {
    const list = byChat.get(s.chatId) ?? [];
    list.push(s);
    byChat.set(s.chatId, list);
  }

  const out: TruckGroupInfo[] = [];
  for (const [chatId, snaps] of byChat) {
    const latest = snaps.reduce((a, b) => ((b.lastScannedAt || '') > (a.lastScannedAt || '') ? b : a), snaps[0]);
    const title = latest.chatTitle || `Group ${chatId}`;
    const extractedUnit = extractUnitFromChatTitle(title, knownUnits);
    const isTruckGroup = Boolean(extractedUnit);
    const titleMarkedInactive = /\binactive\b/i.test(title);
    const inactive =
      titleMarkedInactive ||
      Boolean(extractedUnit && activeUnits && activeUnits.size > 0 && !activeUnits.has(extractedUnit));
    out.push({
      chatId,
      chatTitle: title,
      unit: extractedUnit || '',
      driver: extractedUnit ? driverByUnit.get(extractedUnit) ?? '' : '',
      inactive,
      isTruckGroup,
      pinnedCount: snaps.length,
      lastScannedAt: latest.lastScannedAt || '',
    });
  }

  // Sort: Active truck groups -> Inactive truck groups -> Other Telegram groups
  const groupRank = (g: TruckGroupInfo) => (g.isTruckGroup ? (g.inactive ? 1 : 0) : 2);
  return out.sort(
    (a, b) =>
      groupRank(a) - groupRank(b) ||
      (a.unit && b.unit ? natCompare(a.unit, b.unit) : 0) ||
      a.chatTitle.localeCompare(b.chatTitle) ||
      b.pinnedCount - a.pinnedCount
  );
}

// ───────────────────────── Regex Fallback Load Extractor ─────────────────────────

function extractDateTimeFromSegment(
  seg: string,
  hintYear: number
): { date: string | null; time: string | null } {
  const cleanSeg = seg.replace(/\s+/g, ' ').trim();
  let date: string | null = null;
  let time: string | null = null;

  const datePatterns = [
    /\b(20\d{2}-\d{2}-\d{2})\b/g,
    /\b(\d{1,3}\/\d{1,2}\/(?:20)?\d{2})\b/g,
    /\b(\d{1,2}-\d{1,2}-(?:20)?\d{2})\b/g,
    /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*20\d{2})?)\b/gi,
    /\b(\d{1,2}(?:st|nd|rd|th)?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?(?:,?\s*20\d{2})?)\b/gi,
    /\b(\d{1,2}\/\d{1,2})\b/g,
  ];

  for (const re of datePatterns) {
    for (const m of cleanSeg.matchAll(re)) {
      const parsed = normalizeDateYmd(m[1], hintYear);
      if (parsed) {
        date = parsed;
        break;
      }
    }
    if (date) break;
  }

  // Time: handle ranges like "08:00-14:00" or single time "10:00 PM", "22:00", "8am"
  const timeMatch =
    /\b((?:1[0-2]|0?\d)(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?))\b/i.exec(cleanSeg) ||
    /\b((?:[01]?\d|2[0-3]):[0-5]\d)\b/.exec(cleanSeg);
  if (timeMatch) {
    time = normalizeTime24(timeMatch[1]);
  }

  return { date, time };
}

/**
 * Deterministic fallback parser for pinned load dispatch messages when Groq is unavailable
 * (also used in offline unit tests).
 */
export function extractLoadRegex(
  snap: Pick<PinnedSnapshot, 'chatId' | 'chatTitle' | 'messageId' | 'text' | 'editDate' | 'msgDate' | 'messageUrl' | 'lastScannedAt'>,
  unit: string,
  hintYear?: number
): ExtractedLoad {
  const postTs = snap.msgDate && snap.msgDate > 0 ? snap.msgDate : snap.editDate > 0 ? snap.editDate : 0;
  const postET = unixSecToETDateTime(postTs);
  const year =
    hintYear ||
    (postET ? Number(postET.date.slice(0, 4)) : 0) ||
    (snap.lastScannedAt && /^\d{4}/.test(snap.lastScannedAt) ? Number(snap.lastScannedAt.slice(0, 4)) : 0) ||
    Number(todayET().slice(0, 4));

  const text = snap.text || '';
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const loadMatch =
    /\b(?:load|ld|order|trip|ref|pro|bol)\s*[#:]?\s*([A-Za-z0-9-]{4,18})\b/i.exec(text) ||
    /^#?(\d{5,10})\b/.exec(text.trim());
  const loadNumber = loadMatch ? loadMatch[1] : '';

  const brokerMatch = /\b(?:broker|customer|shipper\s*broker)\s*[:#-]?\s*([^\n,;]{2,45})/i.exec(text);
  const broker = brokerMatch ? brokerMatch[1].trim() : '';

  const puCandidates: Array<{ date: string | null; time: string | null; line: string }> = [];
  const delCandidates: Array<{ date: string | null; time: string | null; line: string }> = [];

  // Track section-based blocks (e.g., BUK format: "PU# 1 📍 ... Date/Time: 07/28/2026 08:00 A.M." / "DEL# 2 📍 ... Date/Time: ...")
  let activeSection: 'none' | 'pu' | 'del' = 'none';

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (/^={3,}|^-{3,}|^—{3,}|^DRIVER\s+CHARGES/i.test(ln)) {
      if (/^DRIVER\s+CHARGES/i.test(ln)) activeSection = 'none';
      continue;
    }

    const isPuHeader = /\b(?:pu|p\/u|pick\s*up|pickup|shipper|origin)\b/i.test(ln) && !/^\s*pu\s*#?\s*\d{6,}/i.test(ln);
    const isDelHeader = /\b(?:del|d\/l|deliv(?:ery)?|drop|receiver|consignee|dest(?:ination)?)\b/i.test(ln);

    if (isPuHeader && isDelHeader) {
      const splitIdx = ln.search(/\b(?:del|d\/l|deliv(?:ery)?|drop|receiver|consignee|dest(?:ination)?)\b/i);
      const puPart = ln.slice(0, splitIdx);
      const delPart = ln.slice(splitIdx);
      const pRes = extractDateTimeFromSegment(puPart, year);
      const dRes = extractDateTimeFromSegment(delPart, year);
      if (pRes.date) puCandidates.push({ ...pRes, line: puPart });
      if (dRes.date) delCandidates.push({ ...dRes, line: delPart });
      activeSection = 'none';
      continue;
    }

    if (isPuHeader) {
      activeSection = 'pu';
      const res = extractDateTimeFromSegment(ln, year);
      if (res.date) puCandidates.push({ ...res, line: ln });
      continue;
    }

    if (isDelHeader) {
      activeSection = 'del';
      const res = extractDateTimeFromSegment(ln, year);
      if (res.date) delCandidates.push({ ...res, line: ln });
      continue;
    }

    // Inside a PU or DEL section: capture Date/Time line (including "ASAP" / "Ready" / "Ready now" -> ET post date/time)
    if (activeSection !== 'none') {
      if (/\b(?:date\/time|date|time|appt|appointment|asap|ready)\b/i.test(ln) || /\b\d{1,3}\/\d{1,2}\/\d{2,4}\b/.test(ln)) {
        let res = extractDateTimeFromSegment(ln, year);
        if (/\b(?:asap|ready(?:\s+now)?|available\s+now)\b/i.test(ln) && postET) {
          res = { date: res.date || postET.date, time: res.time || postET.time };
        }
        if (res.date) {
          if (activeSection === 'pu') puCandidates.push({ ...res, line: ln });
          else delCandidates.push({ ...res, line: ln });
        }
      }
    }
  }

  // First PU, last DEL (multi-stop safe)
  const firstPu = puCandidates[0] ?? null;
  const lastDel = delCandidates.length ? delCandidates[delCandidates.length - 1] : null;

  const puDate = firstPu?.date ?? null;
  const puTime = firstPu?.time ?? null;
  const delDate = lastDel?.date ?? null;
  const delTime = lastDel?.time ?? null;

  const isLoad = Boolean((puDate || delDate) && (puCandidates.length > 0 || delCandidates.length > 0 || loadNumber));

  const statusHints: string[] = [];
  if (/\bcancel(?:led|ed)?\b/i.test(text)) statusHints.push('Cancelled');
  if (/\breschedul(?:ed|e)\b/i.test(text)) statusHints.push('Rescheduled');
  if (/\blate\b/i.test(text)) statusHints.push('Late mentioned');
  if (/\bfcfs\b/i.test(text)) statusHints.push('FCFS');
  if (/\bdetention|layover\b/i.test(text)) statusHints.push('Detention/Layover');

  return {
    chatId: snap.chatId,
    chatTitle: snap.chatTitle,
    unit,
    messageId: snap.messageId,
    messageUrl: snap.messageUrl,
    editDate: snap.editDate,
    lastScannedAt: snap.lastScannedAt,
    isLoad,
    loadNumber,
    broker,
    origin: '',
    destination: '',
    puDate,
    puTime,
    puDateTime: puDate ? `${puDate}T${puTime ?? '00:00'}` : null,
    delDate,
    delTime,
    delDateTime: delDate ? `${delDate}T${delTime ?? '00:00'}` : null,
    statusNote: statusHints.join(' · '),
    confidence: puDate && delDate && puTime && delTime ? 'high' : puDate && delDate ? 'medium' : 'low',
    rawText: text,
    extractedBy: 'regex',
  };
}

// ───────────────────────── Persistent Google Sheets Tab (`ai_load_audit`) ─────────────────────────
// Every analyzed pinned message is saved in its own Google Sheet tab (`ai_load_audit`) with readable
// columns so the user can view it directly in Sheets AND future runs reuse saved rows with 0 AI tokens.

export const LOAD_AUDIT_TAB = 'ai_load_audit';
export const PROPOSALS_TAB = 'ai_offday_proposals';

export interface StoredProposal extends OffdayProposal {
  dismissed: boolean;
  updatedAt: string;
}

const MAX_PROPOSAL_ROWS = 2000;
const proposalStore = new Map<string, StoredProposal>();
let proposalsDirty = false;
let proposalsRowCount = 0;

export function storedProposalToRow(p: StoredProposal): unknown[] {
  let evJson = '[]';
  try {
    evJson = JSON.stringify((p.evidence || []).slice(0, 10)).slice(0, 45000);
  } catch {}
  return [
    p.id,
    p.chatId,
    p.unit,
    p.driver,
    p.chatTitle,
    p.triggerType,
    p.certainty,
    p.confidenceScore,
    p.startDate,
    p.endDate,
    p.hoursLost ?? '',
    p.parties.join(', '),
    p.reasonId,
    p.reasonName,
    p.loadNo,
    p.scheduledDel ?? '',
    p.actualDel ?? '',
    p.actualDelSource ?? '',
    p.deliveryDelayHours ?? '',
    p.nextPu ?? '',
    p.gapHours ?? '',
    p.whyLate,
    p.verifyWith,
    p.note,
    evJson,
    p.dismissed,
    p.updatedAt,
  ];
}

export function storedProposalFromRow(r: unknown[]): StoredProposal | null {
  const id = strCell(r[0]);
  const chatId = strCell(r[1]);
  const startDate = strCell(r[8]);
  if (!id || !chatId || !isYmd(startDate)) return null;
  const endDateRaw = strCell(r[9]);
  const endDate = isYmd(endDateRaw) ? endDateRaw : startDate;
  const rawHrs = strCell(r[10]);
  const hrsNum = rawHrs ? Number(rawHrs) : NaN;
  const hoursLost = Number.isFinite(hrsNum) && hrsNum > 0 && hrsNum < 24 ? hrsNum : null;
  const parties: OffdayParty[] = [];
  for (const tok of strCell(r[11]).split(/[,|]/)) {
    const t = tok.trim();
    if (isOffdayParty(t) && !parties.includes(t)) parties.push(t);
  }
  if (!parties.length) parties.push('Dispatch');
  const rawDelay = strCell(r[18]);
  const delayNum = rawDelay !== '' ? Number(rawDelay) : NaN;
  const rawGap = strCell(r[20]);
  const gapNum = rawGap !== '' ? Number(rawGap) : NaN;
  let evidence: OffdayProposal['evidence'] = [];
  try {
    const parsed = JSON.parse(strCell(r[24]) || '[]');
    if (Array.isArray(parsed)) evidence = parsed;
  } catch {}
  const trigRaw = strCell(r[5]);
  const triggerType: OffdayProposal['triggerType'] =
    trigRaw === 'late_delivery' || trigRaw === 'empty_days' || trigRaw === 'chat_incident' ? trigRaw : 'gap';
  const certainty: 'sure' | 'unsure' = strCell(r[6]) === 'sure' ? 'sure' : 'unsure';
  const conf = Number(r[7]);

  return {
    id,
    chatId,
    unit: strCell(r[2]),
    driver: strCell(r[3]),
    chatTitle: strCell(r[4]),
    triggerType,
    certainty,
    confidenceScore: Number.isFinite(conf) ? conf : certainty === 'sure' ? 85 : 45,
    status: 'pending',
    startDate,
    endDate,
    hoursLost,
    parties,
    reasonId: strCell(r[12]) || 'dsp_other',
    reasonName: strCell(r[13]) || strCell(r[12]) || 'Other',
    loadNo: strCell(r[14]),
    scheduledDel: strCell(r[15]) || null,
    actualDel: strCell(r[16]) || null,
    actualDelSource: strCell(r[17]),
    deliveryDelayHours: Number.isFinite(delayNum) ? delayNum : null,
    nextPu: strCell(r[19]) || null,
    gapHours: Number.isFinite(gapNum) ? gapNum : null,
    whyLate: strCell(r[21]),
    verifyWith: strCell(r[22]),
    note: strCell(r[23]),
    evidence,
    loggedOffdays: [],
    dismissed: boolCell(r[25]),
    updatedAt: strCell(r[26]),
  };
}

function hydrateStoredProposals(opts?: {
  chatIds?: string[];
  fromDate?: string;
  toDate?: string;
  includeDismissed?: boolean;
}): OffdayProposal[] {
  const od = offdaysSnapshot();
  const today = todayET();
  const allLive = [...od.latest.values()].filter((e) => !e.voided);
  const reasonMap = new Map(od.reasons.map((r) => [r.id, r.name]));
  const chatSet = opts?.chatIds?.length ? new Set(opts.chatIds) : null;

  const out: OffdayProposal[] = [];
  for (const p of proposalStore.values()) {
    if (!opts?.includeDismissed && p.dismissed) continue;
    if (chatSet && !chatSet.has(p.chatId)) continue;
    if (opts?.fromDate && p.endDate < opts.fromDate) continue;
    if (opts?.toDate && p.startDate > opts.toDate) continue;

    const loggedOffdays: LoggedOffdayRef[] = [];
    if (p.unit) {
      for (const inc of allLive) {
        if (inc.unit !== p.unit) continue;
        const iEnd = effectiveEndDate(inc, today);
        if (inc.startDate <= p.endDate && iEnd >= p.startDate) {
          const ps = incidentParties(inc);
          loggedOffdays.push({
            id: inc.id,
            version: inc.version,
            unit: inc.unit,
            driver: inc.driver,
            party: ps[0] ?? inc.party,
            parties: ps,
            reasonId: inc.reasonId,
            reasonName: reasonMap.get(inc.reasonId) ?? inc.reasonId,
            startDate: inc.startDate,
            endDate: inc.ongoing ? '' : inc.endDate || inc.startDate,
            ongoing: inc.ongoing,
            loadNo: inc.loadNo,
            note: inc.note,
          });
        }
      }
    }

    out.push({
      ...p,
      status: loggedOffdays.length > 0 ? 'already_logged' : 'pending',
      loggedOffdays,
    });
  }

  return out.sort(
    (a, b) =>
      (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) ||
      (a.certainty === 'unsure' ? 0 : 1) - (b.certainty === 'unsure' ? 0 : 1) ||
      b.startDate.localeCompare(a.startDate) ||
      natCompare(a.unit, b.unit)
  );
}

export interface CachedExtraction {
  cacheKey: string;
  unit: string;
  chatId: string;
  chatTitle: string;
  messageId: number;
  textHash: string;
  messageUrl: string | null;
  updatedAt: string;
  data: Omit<
    ExtractedLoad,
    'chatId' | 'chatTitle' | 'unit' | 'messageId' | 'messageUrl' | 'editDate' | 'lastScannedAt' | 'rawText'
  >;
}

const MAX_CACHE_ROWS = 5000;
const loadCache = new Map<string, CachedExtraction>();
// Separate in-memory store for deeper pinned messages fetched by AI Load Audit (never touches Pinned Tracker!)
const auditOnlySnapshots = new Map<string, PinnedSnapshot>();
let cacheLoaded = false;
let cacheDirty = false;
let cacheRowCount = 0;

function getMergedAuditSnapshots(): PinnedSnapshot[] {
  const merged = new Map<string, PinnedSnapshot>();
  // Read-only reference from Pinned Tracker snapshots
  for (const s of getPinnedSnapshots()) {
    merged.set(`${s.chatId}:${s.messageId}`, s);
  }
  // Overlay any deeper messages fetched privately by AI Load Audit
  for (const [k, s] of auditOnlySnapshots) {
    merged.set(k, s);
  }
  return [...merged.values()];
}

const strCell = (v: unknown) => String(v ?? '').trim();
const boolCell = (v: unknown) => v === true || strCell(v).toUpperCase() === 'TRUE';

function hashText(text: string): string {
  return createHash('sha256').update(text.trim()).digest('hex').slice(0, 16);
}

function makeCacheKey(chatId: string, messageId: number, textHash: string): string {
  return `${chatId}:${messageId}:${textHash}`;
}

/** Column order matches HEADERS.ai_load_audit in src/sheets.ts */
export function cachedLoadToRow(c: CachedExtraction): unknown[] {
  const d = c.data;
  return [
    c.unit,
    c.chatTitle,
    d.loadNumber,
    d.puDate ?? '',
    d.puTime ?? '',
    d.delDate ?? '',
    d.delTime ?? '',
    d.broker,
    d.origin,
    d.destination,
    d.statusNote,
    d.isLoad,
    d.confidence,
    d.extractedBy,
    c.messageUrl ?? '',
    c.updatedAt,
    c.cacheKey,
    c.chatId,
    c.messageId,
    c.textHash,
  ];
}

export function cachedLoadFromRow(r: unknown[]): CachedExtraction | null {
  const cacheKey = strCell(r[16]);
  const chatId = strCell(r[17]);
  const messageId = Number(r[18]);
  const textHash = strCell(r[19]);
  if (!cacheKey || !chatId || !Number.isFinite(messageId) || !textHash) return null;

  const puDate = normalizeDateYmd(strCell(r[3])) || null;
  const puTime = normalizeTime24(strCell(r[4])) || null;
  const delDate = normalizeDateYmd(strCell(r[5])) || null;
  const delTime = normalizeTime24(strCell(r[6])) || null;
  const confRaw = strCell(r[12]).toLowerCase();
  const confidence: ExtractedLoad['confidence'] =
    confRaw === 'high' || confRaw === 'medium' || confRaw === 'low' ? confRaw : 'medium';
  const rawExtractedBy = strCell(r[13]).toLowerCase();
  const extractedBy: ExtractedLoad['extractedBy'] =
    rawExtractedBy === 'groq' ? 'groq' : rawExtractedBy === 'local' ? 'local' : 'regex';

  return {
    cacheKey,
    unit: strCell(r[0]),
    chatTitle: strCell(r[1]),
    chatId,
    messageId,
    textHash,
    messageUrl: strCell(r[14]) || null,
    updatedAt: strCell(r[15]),
    data: {
      isLoad: boolCell(r[11]),
      loadNumber: strCell(r[2]),
      broker: strCell(r[7]),
      origin: strCell(r[8]),
      destination: strCell(r[9]),
      puDate,
      puTime,
      puDateTime: puDate ? `${puDate}T${puTime ?? '00:00'}` : null,
      delDate,
      delTime,
      delDateTime: delDate ? `${delDate}T${delTime ?? '00:00'}` : null,
      statusNote: strCell(r[10]),
      confidence,
      extractedBy,
    },
  };
}

/** Loads previously analyzed loads & stored AI off-day proposals from Google Sheets (call once at startup). */
export async function initLoadAuditCache(prefetched?: Record<string, unknown[][]>): Promise<void> {
  try {
    const sheetsMod = await import('./sheets.js');
    const rows = prefetched?.[LOAD_AUDIT_TAB] ?? (await sheetsMod.readTab(LOAD_AUDIT_TAB));
    loadCache.clear();
    cacheRowCount = rows.length;
    for (const r of rows) {
      const parsed = cachedLoadFromRow(r);
      if (parsed) loadCache.set(parsed.cacheKey, parsed);
    }
    cacheDirty = false;

    try {
      const propRows = prefetched?.[PROPOSALS_TAB] ?? (await sheetsMod.readTab(PROPOSALS_TAB));
      proposalStore.clear();
      proposalsRowCount = propRows.length;
      for (const r of propRows) {
        const parsed = storedProposalFromRow(r);
        if (parsed) proposalStore.set(parsed.id, parsed);
      }
      proposalsDirty = false;
    } catch (pErr) {
      console.warn(`[LoadAudit] Could not load "${PROPOSALS_TAB}":`, (pErr as any)?.message || pErr);
    }

    cacheLoaded = true;
    console.log(
      `[LoadAudit] Loaded ${loadCache.size} load(s) from "${LOAD_AUDIT_TAB}" and ${proposalStore.size} stored proposal(s) from "${PROPOSALS_TAB}".`
    );
  } catch (err) {
    cacheLoaded = true;
    console.warn(
      `[LoadAudit] Could not load "${LOAD_AUDIT_TAB}" from Google Sheets (using in-memory cache):`,
      (err as any)?.message || err
    );
  }
}

async function ensureCacheLoaded(): Promise<void> {
  if (cacheLoaded) return;
  await initLoadAuditCache();
}

/** Immediately writes cached load extractions & stored AI proposals to Google Sheets. */
export async function flushLoadAuditCache(): Promise<boolean> {
  if (!cacheDirty && !proposalsDirty) return true;
  try {
    const sheets = await import('./sheets.js');
    await sheets.runSerial(async () => {
      if (cacheDirty) {
        const items = [...loadCache.values()]
          .sort(
            (a, b) =>
              natCompare(a.unit, b.unit) ||
              (b.data.puDate ?? '').localeCompare(a.data.puDate ?? '') ||
              b.messageId - a.messageId
          )
          .slice(0, MAX_CACHE_ROWS);
        const rows = items.map(cachedLoadToRow);
        await sheets.replaceRows(LOAD_AUDIT_TAB, rows, cacheRowCount);
        cacheRowCount = rows.length;
        cacheDirty = false;
      }
      if (proposalsDirty) {
        const pItems = [...proposalStore.values()]
          .sort((a, b) => b.startDate.localeCompare(a.startDate) || natCompare(a.unit, b.unit))
          .slice(0, MAX_PROPOSAL_ROWS);
        const pRows = pItems.map(storedProposalToRow);
        await sheets.replaceRows(PROPOSALS_TAB, pRows, proposalsRowCount);
        proposalsRowCount = pRows.length;
        proposalsDirty = false;
      }
    });
    return true;
  } catch (err) {
    console.warn(`[LoadAudit] Failed to save to Google Sheets:`, (err as any)?.message || err);
    return false;
  }
}

export function getLoadAuditCacheStats(): { totalSaved: number; loadsSaved: number } {
  let loadsSaved = 0;
  for (const c of loadCache.values()) {
    if (c.data.isLoad) loadsSaved++;
  }
  return { totalSaved: loadCache.size, loadsSaved };
}

// ───────────────────────── Groq Batched AI Extractor ─────────────────────────

async function extractBatchWithGroq(
  items: Array<{ snap: PinnedSnapshot; unit: string; hintYear: number }>
): Promise<Map<number, ExtractedLoad>> {
  const groqKey = process.env.GROQ?.trim();
  const out = new Map<number, ExtractedLoad>();
  if (!groqKey || !items.length) return out;

  const payload = items.map((it, idx) => {
    const ts = it.snap.msgDate && it.snap.msgDate > 0 ? it.snap.msgDate : it.snap.editDate > 0 ? it.snap.editDate : 0;
    const postET = unixSecToETDateTime(ts);
    const postedAtET = postET ? `${postET.date} ${postET.time}` : '';
    return {
      idx,
      hintYear: it.hintYear,
      postedAtET,
      text: it.snap.text.slice(0, 1800),
    };
  });

  const prompt = `You are a trucking fleet dispatch auditor. Extract Pickup (PU) and Delivery (DEL) dates and times from these pinned Telegram messages for a truck group.

Rules:
1. If a message is NOT a freight load/trip (e.g., driver contact, ELD login, truck specs, fuel pin, company rules, trailer info), set "isLoad": false.
2. For freight loads, set "isLoad": true and extract:
   - "loadNumber": load/order/trip/ref number (string, "" if none)
   - "broker": broker/customer name (string, "" if none)
   - "origin": pickup city/state (string, "" if none)
   - "destination": final delivery city/state (string, "" if none)
   - "puDate": FIRST pickup date in "YYYY-MM-DD" (use hintYear if year is omitted; fix obvious typos like "077/25/2026" -> "2026-07-25"; if PU TIME says "ASAP", "Ready", or "Ready now", use postedAtET date), or null
   - "puTime": FIRST pickup appointment time in 24-hour "HH:mm" (e.g. "08:00", "14:30", "22:00"; if PU says "ASAP", "Ready", or "Ready now", use postedAtET time), or null if no time is stated. If a window like "08:00-14:00" or "FCFS 8am-4pm", use the start time ("08:00") and note the window in statusNote.
   - "delDate": FINAL delivery date in "YYYY-MM-DD" (if multi-stop, use the LAST delivery stop), or null
   - "delTime": FINAL delivery appointment time in 24-hour "HH:mm" (e.g. "22:00", "16:30"), or null if no time is stated. If a delivery window like "08:00-14:00" or "FCFS 08:00 A.M. - 14:00 P.M.", use the end time ("14:00") so we know when delivery finishes, and note the window in statusNote.
   - If the message shows a rescheduled / updated / actual PU or DEL date/time, prefer the UPDATED/ACTUAL date & time and mention it in statusNote.
   - "statusNote": brief note (<= 120 chars) for FCFS, rescheduled, cancelled, late PU, detention, or appointment window; "" if normal.
   - "confidence": "high", "medium", or "low".

Messages JSON:
${JSON.stringify(payload)}

Respond ONLY with a raw JSON array (no markdown, no backticks) matching each "idx":
[{"idx":0,"isLoad":true,"loadNumber":"","broker":"","origin":"","destination":"","puDate":"2026-12-04","puTime":"08:00","delDate":"2026-12-04","delTime":"22:00","statusNote":"","confidence":"high"}]`;

  const callGroq = async () =>
    fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.05,
      }),
    });

  try {
    let res = await callGroq();
    let data: any = await res.json();
    if (res.status === 429 || data?.error?.code === 'rate_limit_exceeded') {
      await new Promise((r) => setTimeout(r, 1800));
      res = await callGroq();
      data = await res.json();
    }
    if (data?.error) {
      console.error('[LoadAudit Groq Error]:', data.error);
      return out;
    }

    const raw = String(data?.choices?.[0]?.message?.content ?? '[]').trim();
    const cleaned = raw.replace(/^```json/i, '').replace(/^```/i, '').replace(/```$/i, '').trim();
    const startArr = cleaned.indexOf('[');
    const endArr = cleaned.lastIndexOf(']');
    const jsonSlice = startArr >= 0 && endArr > startArr ? cleaned.slice(startArr, endArr + 1) : cleaned;
    const parsed = JSON.parse(jsonSlice);
    if (!Array.isArray(parsed)) return out;

    for (const row of parsed) {
      const idx = Number(row?.idx);
      const item = items[idx];
      if (!item) continue;
      const puDate = normalizeDateYmd(row?.puDate, item.hintYear);
      const puTime = normalizeTime24(row?.puTime);
      const delDate = normalizeDateYmd(row?.delDate, item.hintYear);
      const delTime = normalizeTime24(row?.delTime);
      const isLoad = Boolean(row?.isLoad) && Boolean(puDate || delDate);
      const confRaw = String(row?.confidence ?? '').toLowerCase();
      const confidence: ExtractedLoad['confidence'] =
        confRaw === 'high' || confRaw === 'medium' || confRaw === 'low' ? confRaw : puDate && delDate ? 'medium' : 'low';

      out.set(idx, {
        chatId: item.snap.chatId,
        chatTitle: item.snap.chatTitle,
        unit: item.unit,
        messageId: item.snap.messageId,
        messageUrl: item.snap.messageUrl,
        editDate: item.snap.editDate,
        lastScannedAt: item.snap.lastScannedAt,
        isLoad,
        loadNumber: String(row?.loadNumber ?? '').trim().slice(0, 40),
        broker: String(row?.broker ?? '').trim().slice(0, 60),
        origin: String(row?.origin ?? '').trim().slice(0, 60),
        destination: String(row?.destination ?? '').trim().slice(0, 60),
        puDate,
        puTime,
        puDateTime: puDate ? `${puDate}T${puTime ?? '00:00'}` : null,
        delDate,
        delTime,
        delDateTime: delDate ? `${delDate}T${delTime ?? '00:00'}` : null,
        statusNote: String(row?.statusNote ?? '').trim().slice(0, 140),
        confidence,
        rawText: item.snap.text,
        extractedBy: 'groq',
      });
    }
  } catch (err) {
    console.error('[LoadAudit Groq Parse Exception]:', err);
  }

  return out;
}

// ───────────────────────── Local AI (Ollama) Batched PU/DEL Extractor ─────────────────────────

async function extractBatchWithLocalAi(
  items: Array<{ snap: PinnedSnapshot; unit: string; hintYear: number }>
): Promise<Map<number, ExtractedLoad>> {
  const out = new Map<number, ExtractedLoad>();
  if (!items.length) return out;

  const payload = items.map((it, idx) => {
    const ts = it.snap.msgDate && it.snap.msgDate > 0 ? it.snap.msgDate : it.snap.editDate > 0 ? it.snap.editDate : 0;
    const postET = unixSecToETDateTime(ts);
    const postedAtET = postET ? `${postET.date} ${postET.time}` : '';
    return {
      idx,
      hintYear: it.hintYear,
      postedAtET,
      text: it.snap.text.slice(0, 900),
    };
  });

  const prompt = `You are a trucking fleet dispatch auditor. Extract Pickup (PU) and Delivery (DEL) dates and times from these pinned Telegram messages.
Rules:
1. If NOT a freight load/trip (contact, ELD login, truck specs, rules), set "isLoad": false.
2. For freight loads, set "isLoad": true and extract:
   - "loadNumber", "broker", "origin", "destination" (strings, "" if none)
   - "puDate": FIRST pickup date "YYYY-MM-DD" (use hintYear if missing; if PU says ASAP/Ready, use postedAtET date) or null
   - "puTime": FIRST pickup time 24h "HH:mm" (if ASAP/Ready, use postedAtET time; for window use start time) or null
   - "delDate": FINAL delivery date "YYYY-MM-DD" (last stop) or null
   - "delTime": FINAL delivery time 24h "HH:mm" (for window use end time) or null
   - "statusNote": brief note (FCFS, rescheduled, cancelled, detention) or ""
   - "confidence": "high" | "medium" | "low"

Messages:
${JSON.stringify(payload)}

Respond ONLY with raw JSON object {"items":[...]} where each item has keys: idx,isLoad,loadNumber,broker,origin,destination,puDate,puTime,delDate,delTime,statusNote,confidence.`;

  try {
    const raw = await callLocalAiChat({
      prompt,
      temperature: 0.05,
      formatJson: true,
      timeoutMs: 120_000,
    });
    const parsed = parseLooseJson<any>(raw);
    const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
    for (const row of rows) {
      const idx = Number(row?.idx);
      const item = items[idx];
      if (!item) continue;
      const puDate = normalizeDateYmd(row?.puDate, item.hintYear);
      const puTime = normalizeTime24(row?.puTime);
      const delDate = normalizeDateYmd(row?.delDate, item.hintYear);
      const delTime = normalizeTime24(row?.delTime);
      const isLoad = Boolean(row?.isLoad) && Boolean(puDate || delDate);
      const confRaw = String(row?.confidence ?? '').toLowerCase();
      const confidence: ExtractedLoad['confidence'] =
        confRaw === 'high' || confRaw === 'medium' || confRaw === 'low' ? confRaw : puDate && delDate ? 'medium' : 'low';

      out.set(idx, {
        chatId: item.snap.chatId,
        chatTitle: item.snap.chatTitle,
        unit: item.unit,
        messageId: item.snap.messageId,
        messageUrl: item.snap.messageUrl,
        editDate: item.snap.editDate,
        lastScannedAt: item.snap.lastScannedAt,
        isLoad,
        loadNumber: String(row?.loadNumber ?? '').trim().slice(0, 40),
        broker: String(row?.broker ?? '').trim().slice(0, 60),
        origin: String(row?.origin ?? '').trim().slice(0, 60),
        destination: String(row?.destination ?? '').trim().slice(0, 60),
        puDate,
        puTime,
        puDateTime: puDate ? `${puDate}T${puTime ?? '00:00'}` : null,
        delDate,
        delTime,
        delDateTime: delDate ? `${delDate}T${delTime ?? '00:00'}` : null,
        statusNote: String(row?.statusNote ?? '').trim().slice(0, 140),
        confidence,
        rawText: item.snap.text,
        extractedBy: 'local',
      });
    }
  } catch (err) {
    console.warn('[LoadAudit LocalAI Extract Error]:', (err as any)?.message || err);
  }

  return out;
}

export async function extractLoadsForSnapshots(
  snapshots: PinnedSnapshot[],
  unit: string,
  hintYear: number,
  opts?: { forceReextract?: boolean; cacheOnly?: boolean; aiEngine?: 'local' | 'groq'; localAiOnline?: boolean }
): Promise<{
  loads: ExtractedLoad[];
  groqUsed: boolean;
  localAiUsed: boolean;
  cacheHits: number;
  newlyAnalyzed: number;
}> {
  await ensureCacheLoaded();

  const results: ExtractedLoad[] = [];
  const pending: Array<{ snap: PinnedSnapshot; unit: string; hintYear: number; cacheKey: string; textHash: string }> = [];
  let cacheHits = 0;

  for (const snap of snapshots) {
    const textHash = hashText(snap.text);
    const cacheKey = makeCacheKey(snap.chatId, snap.messageId, textHash);
    const cached = !opts?.forceReextract ? loadCache.get(cacheKey) : undefined;
    if (cached) {
      cacheHits++;
      const restored = applyAsapPickupFromPostDate(
        {
          chatId: snap.chatId,
          chatTitle: snap.chatTitle,
          unit,
          messageId: snap.messageId,
          messageUrl: snap.messageUrl,
          editDate: snap.editDate,
          lastScannedAt: snap.lastScannedAt,
          rawText: snap.text,
          ...cached.data,
        },
        snap.msgDate
      );
      results.push(restored);
      continue;
    }
    const editD = snap.editDate > 0 ? new Date(snap.editDate * 1000) : null;
    const editYear = editD && Number.isFinite(editD.getTime()) ? editD.getUTCFullYear() : 0;
    const y = editYear || hintYear || Number(todayET().slice(0, 4));
    if (opts?.cacheOnly) {
      // Export / read-only mode: never spend AI tokens
      results.push(extractLoadRegex(snap, unit, y));
      continue;
    }
    pending.push({ snap, unit, hintYear: y, cacheKey, textHash });
  }

  let groqUsed = false;
  let localAiUsed = false;
  let newlyAnalyzed = 0;
  const hasGroq = Boolean(process.env.GROQ?.trim());
  const useLocal = opts?.aiEngine === 'local' || (!opts?.aiEngine && Boolean(opts?.localAiOnline));
  const useGroq = !useLocal && hasGroq;
  const BATCH_SIZE = useLocal ? 4 : 10;

  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    if (i > 0 && useGroq) await new Promise((r) => setTimeout(r, 250));
    const slice = pending.slice(i, i + BATCH_SIZE);
    let aiMap = new Map<number, ExtractedLoad>();
    if (useLocal && opts?.localAiOnline !== false) {
      aiMap = await extractBatchWithLocalAi(slice);
      if (aiMap.size > 0) localAiUsed = true;
    } else if (useGroq) {
      aiMap = await extractBatchWithGroq(slice);
      if (aiMap.size > 0) groqUsed = true;
    }
    const nowIso = new Date().toISOString();
    slice.forEach((item, idx) => {
      const rawExtracted = aiMap.get(idx) ?? extractLoadRegex(item.snap, item.unit, item.hintYear);
      const extracted = applyAsapPickupFromPostDate(rawExtracted, item.snap.msgDate);
      results.push(extracted);
      loadCache.set(item.cacheKey, {
        cacheKey: item.cacheKey,
        unit: item.unit,
        chatId: item.snap.chatId,
        chatTitle: item.snap.chatTitle,
        messageId: item.snap.messageId,
        textHash: item.textHash,
        messageUrl: item.snap.messageUrl,
        updatedAt: nowIso,
        data: {
          isLoad: extracted.isLoad,
          loadNumber: extracted.loadNumber,
          broker: extracted.broker,
          origin: extracted.origin,
          destination: extracted.destination,
          puDate: extracted.puDate,
          puTime: extracted.puTime,
          puDateTime: extracted.puDateTime,
          delDate: extracted.delDate,
          delTime: extracted.delTime,
          delDateTime: extracted.delDateTime,
          statusNote: extracted.statusNote,
          confidence: extracted.confidence,
          extractedBy: extracted.extractedBy,
        },
      });
      cacheDirty = true;
      newlyAnalyzed++;
    });
  }

  return { loads: results, groqUsed, localAiUsed, cacheHits, newlyAnalyzed };
}

export function buildLoadAuditXlsx(params: {
  trucks: TruckAuditResult[];
  fromDate: string;
  toDate: string;
  maxGapHours: number;
}): Buffer {
  const loadRows: Array<Array<string | number | boolean | null>> = [
    [
      'Unit',
      'Driver',
      'TG Group',
      'Load #',
      'PU Date',
      'PU Time',
      'DEL Date',
      'DEL Time',
      'Broker',
      'Origin',
      'Destination',
      'Status Note',
      'Confidence',
      'Extracted By',
      'Telegram Link',
    ],
  ];

  const gapRows: Array<Array<string | number | boolean | null>> = [
    [
      'Unit',
      'Driver',
      'Prev Load #',
      'Prev DEL Date',
      'Prev DEL Time',
      'Next Load #',
      'Next PU Date',
      'Next PU Time',
      'Gap (Hours)',
      'Status',
      'Severity',
      'Explanation',
      'Logged in Off Days',
      'Prev TG Link',
      'Next TG Link',
    ],
  ];

  for (const t of params.trucks) {
    for (const l of t.loadsInRange) {
      loadRows.push([
        t.unit,
        t.driver,
        t.chatTitle,
        l.loadNumber,
        l.puDate ?? '',
        l.puTime ?? '',
        l.delDate ?? '',
        l.delTime ?? '',
        l.broker,
        l.origin,
        l.destination,
        l.statusNote,
        l.confidence,
        l.extractedBy,
        l.messageUrl ?? '',
      ]);
    }
    for (const g of t.gaps) {
      gapRows.push([
        t.unit,
        t.driver,
        g.prevLoad.loadNumber || `#${g.prevLoad.messageId}`,
        g.prevDelDate,
        g.prevDelTime ?? '',
        g.nextLoad.loadNumber || `#${g.nextLoad.messageId}`,
        g.nextPuDate,
        g.nextPuTime ?? '',
        g.gapHours,
        g.status.toUpperCase(),
        g.severity,
        g.explanation,
        g.loggedOffdays.length
          ? g.loggedOffdays.map((o) => `${o.parties.join(' + ')} (${o.reasonName})`).join('; ')
          : 'Not logged',
        g.prevLoad.messageUrl ?? '',
        g.nextLoad.messageUrl ?? '',
      ]);
    }
  }

  const sheetsList: Array<{ name: string; rows: Array<Array<string | number | boolean | null>> }> = [
    { name: 'AI Analyzed Loads', rows: loadRows },
    { name: `Load Gaps (${params.maxGapHours}h)`, rows: gapRows },
  ];

  const allProposals = params.trucks.flatMap((t) => t.proposals ?? []);
  if (allProposals.length > 0) {
    const propRows: Array<Array<string | number | boolean | null>> = [
      [
        'Unit',
        'Driver',
        'Certainty',
        'Status',
        'Start Date',
        'End Date',
        'Hours Lost',
        'Party',
        'Reason',
        'Load #',
        'Sched DEL',
        'Actual DEL',
        'Delay (h)',
        'Why Late / Reason',
        'Check With Email / Dispatchers',
        'Proposed Note',
      ],
    ];
    for (const p of allProposals) {
      propRows.push([
        p.unit,
        p.driver,
        p.certainty.toUpperCase(),
        p.status,
        p.startDate,
        p.endDate,
        p.hoursLost ?? '',
        p.parties.join(' + '),
        p.reasonName,
        p.loadNo,
        p.scheduledDel ?? '',
        p.actualDel ?? '',
        p.deliveryDelayHours ?? '',
        p.whyLate,
        p.verifyWith,
        p.note,
      ]);
    }
    sheetsList.push({ name: 'AI Off-Day Proposals', rows: propRows });
  }

  return buildWorkbookXlsx(sheetsList);
}

// ───────────────────────── Pure Gap & Matrix Engine ─────────────────────────

/**
 * Pure, deterministic gap analyzer & day-by-day matrix builder for one truck over [fromDate, toDate].
 * - Ideal: DEL -> next PU <= maxGapHours (default 6h)
 * - Overnight (amber): late-evening DEL (>= 18:00) -> next-morning PU (<= 10:00) with gap <= 15h
 * - Flagged (red): gap > maxGapHours (not overnight), or multi-day gap / missing times across days
 * Never mutates Off Days state; only reads logged incidents for read-only cross-reference badges.
 */
export function analyzeTruckLoads(params: {
  unit: string;
  driver: string;
  chatId: string;
  chatTitle: string;
  pinnedTotal: number;
  loads: ExtractedLoad[];
  fromDate: string;
  toDate: string;
  maxGapHours?: number;
  loggedIncidents?: OffdayIncident[];
  reasonMap?: Map<string, string>;
  today?: string;
}): TruckAuditResult {
  const { unit, driver, chatId, chatTitle, pinnedTotal, fromDate, toDate } = params;
  const maxGapHours = Math.max(1, Math.min(72, Number(params.maxGapHours) || DEFAULT_MAX_GAP_HOURS));
  const today = params.today || todayET();
  const reasonMap = params.reasonMap ?? new Map<string, string>();
  const unitOffdays = (params.loggedIncidents ?? []).filter((e) => !e.voided && e.unit === unit);

  const findLoggedInSpan = (start: string, end: string): LoggedOffdayRef[] => {
    const out: LoggedOffdayRef[] = [];
    for (const inc of unitOffdays) {
      const iEnd = effectiveEndDate(inc, today);
      if (inc.startDate <= end && iEnd >= start) {
        const ps = incidentParties(inc);
        out.push({
          id: inc.id,
          version: inc.version,
          unit: inc.unit,
          driver: inc.driver,
          party: ps[0] ?? inc.party,
          parties: ps,
          reasonId: inc.reasonId,
          reasonName: reasonMap.get(inc.reasonId) ?? inc.reasonId,
          startDate: inc.startDate,
          endDate: inc.ongoing ? '' : inc.endDate || inc.startDate,
          ongoing: inc.ongoing,
          loadNo: inc.loadNo,
          note: inc.note,
        });
      }
    }
    return out;
  };

  // 1. Keep valid loads sorted chronologically
  const validLoads = params.loads
    .filter((l) => l.isLoad)
    .map((l) => {
      const rawPu = l.puDate && isYmd(l.puDate) ? l.puDate : null;
      const rawDel = l.delDate && isYmd(l.delDate) ? l.delDate : null;
      if (!rawPu && !rawDel) return null;
      const puD = rawPu || rawDel!;
      const delD = rawDel || rawPu!;
      const safeDelD = delD >= puD ? delD : puD;
      // Sanity: if delDate < puDate due to typo/year wrap, keep original fields but sort safely
      return {
        ...l,
        puDate: puD,
        delDate: safeDelD,
        puDateTime: `${puD}T${l.puTime ?? '00:00'}`,
        delDateTime: `${safeDelD}T${l.delTime ?? '00:00'}`,
      };
    })
    .filter((l): l is NonNullable<typeof l> => l !== null)
    .sort(
      (a, b) =>
        (a.puDateTime ?? '').localeCompare(b.puDateTime ?? '') ||
        (a.delDateTime ?? '').localeCompare(b.delDateTime ?? '') ||
        a.messageId - b.messageId
    );

  // 2. Select loads overlapping [fromDate, toDate] + immediately preceding load (within 7 days)
  const lookbackStart = addDays(fromDate, -7);
  const inRangeIds = new Set<number>();
  for (const l of validLoads) {
    if (l.puDate! <= toDate && l.delDate! >= fromDate) {
      inRangeIds.add(l.messageId);
    }
  }
  const loadsInRange = validLoads.filter((l) => inRangeIds.has(l.messageId));

  // Include immediate predecessor load before the first in-range load (if within 7 days of fromDate)
  const precedingCandidates = validLoads.filter(
    (l) => !inRangeIds.has(l.messageId) && l.delDate! < fromDate && l.delDate! >= lookbackStart
  );
  const anchorPrev = precedingCandidates.length ? precedingCandidates[precedingCandidates.length - 1] : null;
  const sequence = anchorPrev ? [anchorPrev, ...loadsInRange] : [...loadsInRange];

  // 3. Compare consecutive loads: Prev DEL -> Next PU
  const gaps: LoadGapItem[] = [];
  for (let i = 0; i < sequence.length - 1; i++) {
    const prev = sequence[i];
    const next = sequence[i + 1];
    const prevDelDate = prev.delDate!;
    const nextPuDate = next.puDate!;

    // Skip if transition doesn't touch [fromDate, toDate]
    const spanStart = prevDelDate <= nextPuDate ? prevDelDate : nextPuDate;
    const spanEnd = nextPuDate >= prevDelDate ? nextPuDate : prevDelDate;
    if (spanEnd < fromDate || spanStart > toDate) continue;

    const dayDiff = Math.round((Date.parse(nextPuDate + 'T00:00:00Z') - Date.parse(prevDelDate + 'T00:00:00Z')) / 86_400_000);
    let gapHours = 0;
    let timeKnown = false;

    if (prev.delTime && next.puTime) {
      timeKnown = true;
      gapHours = r1((toUtcMs(nextPuDate, next.puTime) - toUtcMs(prevDelDate, prev.delTime)) / 3_600_000);
    } else {
      timeKnown = false;
      gapHours = dayDiff <= 0 ? 0 : dayDiff * 24;
    }

    const delHour = parseHour(prev.delTime);
    const puHour = parseHour(next.puTime);

    let status: GapStatus = 'ok';
    let severity: GapSeverity = 'none';
    let explanation = '';

    const prevLabel = `${fmtShortDate(prevDelDate)}${prev.delTime ? ` ${prev.delTime}` : ''}`;
    const nextLabel = `${fmtShortDate(nextPuDate)}${next.puTime ? ` ${next.puTime}` : ''}`;

    if (timeKnown) {
      if (gapHours <= maxGapHours) {
        status = 'ok';
        severity = 'none';
        explanation =
          gapHours < 0
            ? `Pre-booked / overlapping transition (${prevLabel} → ${nextLabel})`
            : `Turnaround ${fmtGapDuration(gapHours, true)} (${prevLabel} → ${nextLabel}) — within ${maxGapHours}h limit`;
      } else if (
        dayDiff === 1 &&
        delHour !== null &&
        delHour >= LATE_DELIVERY_CUTOFF_HOUR &&
        gapHours < 24
      ) {
        // Delivered at/after 4:00 PM -> next-day booking is normal/okay (NOT a red flag)
        status = 'overnight';
        severity = 'overnight';
        explanation = `Next-day after 4 PM DEL (${fmtGapDuration(gapHours, true)}: DEL ${prevLabel} → PU ${nextLabel}) — normal overnight booking`;
      } else {
        status = 'flagged';
        severity = gapHours >= 24 ? 'major' : 'minor';
        explanation = `Late PU / Gap of ${fmtGapDuration(gapHours, true)} exceeds ${maxGapHours}h limit (DEL ${prevLabel} → PU ${nextLabel})`;
      }
    } else {
      if (dayDiff <= 0) {
        status = 'ok';
        severity = 'none';
        explanation = `Same-day turnaround on ${fmtShortDate(prevDelDate)} (exact times not in pinned messages)`;
      } else if (dayDiff === 1 && delHour !== null && delHour >= LATE_DELIVERY_CUTOFF_HOUR) {
        status = 'overnight';
        severity = 'overnight';
        explanation = `Next-day after 4 PM DEL (${prevLabel} → ${nextLabel}) — normal overnight booking`;
      } else {
        status = 'flagged';
        severity = dayDiff >= 2 ? 'major' : 'minor';
        explanation =
          dayDiff === 1
            ? `Next-day pickup (${prevLabel} → ${nextLabel}) — exact times missing; check TG/Email for >${maxGapHours}h gap`
            : `${dayDiff}-day gap (${prevLabel} → ${nextLabel}, exact times missing) — check TG/Email`;
      }
    }

    // For logged off-day cross-reference: if gap spans multiple calendar days, check middle/end dates
    const logCheckStart = dayDiff >= 2 ? addDays(prevDelDate, 1) : spanStart;
    const logCheckEnd = dayDiff >= 2 ? addDays(nextPuDate, -1) : spanEnd;
    const loggedOffdays = findLoggedInSpan(
      logCheckStart <= logCheckEnd ? logCheckStart : spanStart,
      logCheckEnd >= logCheckStart ? logCheckEnd : spanEnd
    );

    gaps.push({
      id: `${chatId}:${prev.messageId}->${next.messageId}`,
      unit,
      prevLoad: prev,
      nextLoad: next,
      prevDelDate,
      prevDelTime: prev.delTime,
      nextPuDate,
      nextPuTime: next.puTime,
      gapHours: Math.max(0, gapHours),
      gapDays: r1(Math.max(0, gapHours) / 24),
      timeKnown,
      status,
      severity,
      explanation,
      spanStartDate: spanStart,
      spanEndDate: spanEnd,
      loggedOffdays,
    });
  }

  // 4. Build Day-by-Day Matrix Cells across [fromDate .. toDate]
  const totalDays = daysInclusive(fromDate, toDate);
  const cells: AuditDayCell[] = [];
  const rankStatus: Record<AuditCellStatus, number> = {
    empty: 0,
    on_load: 1,
    ok_turnaround: 2,
    overnight: 3,
    flagged_minor: 4,
    flagged_major: 5,
  };

  for (let i = 0; i < totalDays; i++) {
    const d = addDays(fromDate, i);
    const dayLoads: AuditDayCell['loads'] = [];
    for (const l of loadsInRange) {
      if (d < l.puDate! || d > l.delDate!) continue;
      const role =
        d === l.puDate && d === l.delDate
          ? 'pu_del'
          : d === l.puDate
          ? 'pu'
          : d === l.delDate
          ? 'del'
          : 'transit';
      dayLoads.push({
        loadNumber: l.loadNumber || `#${l.messageId}`,
        messageId: l.messageId,
        role,
        puTime: d === l.puDate ? l.puTime : null,
        delTime: d === l.delDate ? l.delTime : null,
      });
    }

    let cellStatus: AuditCellStatus = dayLoads.length ? 'on_load' : 'empty';
    const gapIds: string[] = [];
    let maxGapHoursForDay: number | null = null;

    for (const g of gaps) {
      // Which days should display this gap on the matrix?
      // Never paint the whole road red: for multi-day gaps, mark at most 2 days backwards from nextPuDate
      // (while showing the exact full gap duration inside the cell label & tooltip).
      const earliestMarkDay = addDays(g.nextPuDate, -1);
      const touchesDay =
        g.prevDelDate === g.nextPuDate
          ? d === g.nextPuDate
          : d > g.prevDelDate && d <= g.nextPuDate && d >= earliestMarkDay;
      if (!touchesDay) continue;

      gapIds.push(g.id);
      if (g.status !== 'ok') {
        maxGapHoursForDay =
          maxGapHoursForDay === null ? g.gapHours : Math.max(maxGapHoursForDay, g.gapHours);
      }

      const candidate: AuditCellStatus =
        g.status === 'flagged'
          ? g.severity === 'major'
            ? 'flagged_major'
            : 'flagged_minor'
          : g.status === 'overnight'
          ? 'overnight'
          : 'ok_turnaround';
      if (rankStatus[candidate] > rankStatus[cellStatus]) {
        cellStatus = candidate;
      }
    }

    const dayLogged = findLoggedInSpan(d, d);

    cells.push({
      date: d,
      status: cellStatus,
      loads: dayLoads,
      gapIds,
      maxGapHours: maxGapHoursForDay,
      hasLoggedOffday: dayLogged.length > 0,
      loggedOffdays: dayLogged,
    });
  }

  const flaggedGaps = gaps.filter((g) => g.status === 'flagged');
  const majorFlaggedCount = flaggedGaps.filter((g) => g.severity === 'major').length;
  const overnightCount = gaps.filter((g) => g.status === 'overnight').length;
  const okCount = gaps.filter((g) => g.status === 'ok').length;
  const unloggedFlaggedCount = flaggedGaps.filter((g) => g.loggedOffdays.length === 0).length;
  const totalFlaggedHours = r1(flaggedGaps.reduce((a, g) => a + g.gapHours, 0));

  return {
    unit,
    driver,
    chatId,
    chatTitle,
    pinnedTotal,
    loadsInRange,
    gaps,
    flaggedCount: flaggedGaps.length,
    majorFlaggedCount,
    overnightCount,
    okCount,
    unloggedFlaggedCount,
    totalFlaggedHours,
    cells,
  };
}

// ───────────────────────── Express Routes ─────────────────────────

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;
const h = (fn: Handler) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof UserError) {
      return void res.status(e.status).json({ error: e.message, errors: e.errors });
    }
    console.error('[LoadAudit]', e);
    res.status(502).json({ error: (e as Error)?.message || 'AI Load Audit failed' });
  }
};

async function getFleetLookup(): Promise<{
  knownUnits: Set<string>;
  activeUnits: Set<string>;
  driverByUnit: Map<string, string>;
}> {
  const sheets = await import('./sheets.js');
  const main = sheets.snapshot();
  const od = offdaysSnapshot();
  const knownUnits = new Set<string>();
  const activeUnits = new Set<string>();
  const driverByUnit = new Map<string, string>();

  for (const a of main.archived) {
    knownUnits.add(a.unit);
    if (a.driver) driverByUnit.set(a.unit, a.driver);
  }
  for (const u of main.units) {
    knownUnits.add(u.unit);
    activeUnits.add(u.unit);
    if (u.driver) driverByUnit.set(u.unit, u.driver);
  }
  for (const f of od.fleet) {
    knownUnits.add(f.unit);
    if (!f.activeTo) activeUnits.add(f.unit);
  }
  for (const inc of od.latest.values()) {
    knownUnits.add(inc.unit);
    if (inc.driver && !driverByUnit.has(inc.unit)) driverByUnit.set(inc.unit, inc.driver);
  }
  return { knownUnits, activeUnits, driverByUnit };
}

function parseChatIdsParam(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))];
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(',').map((x) => x.trim()).filter(Boolean))];
  }
  return [];
}

export function registerLoadAudit(app: Express): void {
  const buildSavedStatsByChat = () => {
    const byChat = new Map<
      string,
      { savedCount: number; savedLoadsCount: number; lastAuditedAt: string; unit: string; chatTitle: string }
    >();
    for (const c of loadCache.values()) {
      const cur = byChat.get(c.chatId) ?? {
        savedCount: 0,
        savedLoadsCount: 0,
        lastAuditedAt: '',
        unit: c.unit,
        chatTitle: c.chatTitle,
      };
      cur.savedCount++;
      if (c.data.isLoad) cur.savedLoadsCount++;
      if (c.updatedAt > cur.lastAuditedAt) cur.lastAuditedAt = c.updatedAt;
      byChat.set(c.chatId, cur);
    }
    return byChat;
  };

  // List ALL Telegram groups (active trucks, inactive trucks, new drivers, and all other groups)
  app.get(
    '/api/offdays/ai-audit/groups',
    h(async (_req, res) => {
      await ensureCacheLoaded();
      const { knownUnits, activeUnits, driverByUnit } = await getFleetLookup();
      const snapshots = getMergedAuditSnapshots();
      const baseGroups = discoverTruckGroups(snapshots, knownUnits, driverByUnit, activeUnits);
      const savedByChat = buildSavedStatsByChat();

      const groups = baseGroups.map((g) => {
        const st = savedByChat.get(g.chatId);
        return {
          ...g,
          savedCount: st?.savedCount ?? 0,
          savedLoadsCount: st?.savedLoadsCount ?? 0,
          lastAuditedAt: st?.lastAuditedAt ?? '',
        };
      });

      // Also include any saved group whose snapshots aren't currently in memory
      const groupChatIds = new Set(groups.map((g) => g.chatId));
      for (const [chatId, st] of savedByChat) {
        if (groupChatIds.has(chatId)) continue;
        const isTruckGroup = Boolean(st.unit);
        const inactive =
          /\binactive\b/i.test(st.chatTitle) ||
          Boolean(st.unit && activeUnits.size > 0 && !activeUnits.has(st.unit));
        groups.push({
          chatId,
          chatTitle: st.chatTitle || `Group ${chatId}`,
          unit: st.unit,
          driver: st.unit ? driverByUnit.get(st.unit) ?? '' : '',
          inactive,
          isTruckGroup,
          pinnedCount: st.savedCount,
          lastScannedAt: st.lastAuditedAt,
          savedCount: st.savedCount,
          savedLoadsCount: st.savedLoadsCount,
          lastAuditedAt: st.lastAuditedAt,
        });
      }
      const rank = (g: (typeof groups)[number]) => (g.isTruckGroup ? (g.inactive ? 1 : 0) : 2);
      groups.sort(
        (a, b) =>
          rank(a) - rank(b) ||
          (a.unit && b.unit ? natCompare(a.unit, b.unit) : 0) ||
          a.chatTitle.localeCompare(b.chatTitle)
      );

      const savedTrucks = groups
        .filter((g) => g.savedCount > 0)
        .map((g) => ({
          unit: g.unit,
          driver: g.driver,
          chatId: g.chatId,
          chatTitle: g.chatTitle,
          inactive: g.inactive,
          isTruckGroup: g.isTruckGroup,
          savedCount: g.savedCount,
          savedLoadsCount: g.savedLoadsCount,
          pinnedCount: g.pinnedCount,
          lastAuditedAt: g.lastAuditedAt,
        }));

      const localAi = await checkLocalAiStatus(2500);

      res.json({
        today: todayET(),
        groqConfigured: Boolean(process.env.GROQ?.trim()),
        localAi,
        totalSnapshots: snapshots.length,
        sheetTab: LOAD_AUDIT_TAB,
        groups,
        savedTrucks,
      });
    })
  );

  // Check Local AI (Ollama) live status & active bridge URL
  app.get(
    '/api/offdays/ai-audit/local-ai',
    h(async (_req, res) => {
      const status = await checkLocalAiStatus(4000);
      res.json(status);
    })
  );

  // Update runtime Local AI endpoint (URL, model, API key) so published Render app can connect to laptop GPU bridge
  app.post(
    '/api/offdays/ai-audit/local-ai',
    h(async (req, res) => {
      try {
        updateLocalAiConfig({
          url: req.body?.url !== undefined ? String(req.body.url) : undefined,
          model: req.body?.model !== undefined ? String(req.body.model) : undefined,
          numCtx: req.body?.numCtx !== undefined ? Number(req.body.numCtx) : undefined,
          apiKey: req.body?.apiKey !== undefined ? String(req.body.apiKey) : undefined,
          reset: Boolean(req.body?.reset),
        });
      } catch (err: any) {
        throw new UserError(err?.message || 'Invalid Local AI configuration');
      }
      const status = await checkLocalAiStatus(5000);
      res.json({ ok: true, localAi: status });
    })
  );

  // Instant 0-AI-token fetch of all stored Off-Day proposals from Google Sheets (`ai_offday_proposals`)
  app.get(
    '/api/offdays/ai-audit/proposals',
    h(async (req, res) => {
      await ensureCacheLoaded();
      const chatIds = parseChatIdsParam(req.query.chatIds);
      const fromDate = typeof req.query.fromDate === 'string' && isYmd(req.query.fromDate.trim()) ? req.query.fromDate.trim() : undefined;
      const toDate = typeof req.query.toDate === 'string' && isYmd(req.query.toDate.trim()) ? req.query.toDate.trim() : undefined;
      const proposals = hydrateStoredProposals({ chatIds, fromDate, toDate });
      res.json({ proposals, totalStored: proposalStore.size });
    })
  );

  // Permanently dismiss a stored proposal so it doesn't come back on page reload
  app.post(
    '/api/offdays/ai-audit/proposals/:id/dismiss',
    h(async (req, res) => {
      await ensureCacheLoaded();
      const id = decodeURIComponent(String(req.params.id || ''));
      const cur = proposalStore.get(id);
      if (cur) {
        cur.dismissed = true;
        cur.updatedAt = new Date().toISOString();
        proposalsDirty = true;
        await flushLoadAuditCache();
      }
      res.json({ ok: true });
    })
  );

  // Approve 1 or multiple AI-generated Off-Day proposals directly into Off Days (Google Sheets)
  app.post(
    '/api/offdays/ai-audit/approve',
    h(async (req, res) => {
      const rawItems = Array.isArray(req.body?.items)
        ? req.body.items
        : req.body?.item
        ? [req.body.item]
        : [];
      if (!rawItems.length) {
        throw new UserError('Select at least one off-day proposal to approve');
      }
      if (rawItems.length > 100) {
        throw new UserError('Approve up to 100 proposals per batch');
      }
      const actor = String(res.locals.user ?? 'user');
      const result = await createApprovedOffdayBatch(rawItems, actor);
      res.status(result.saved.length ? 201 : 400).json({
        ok: result.saved.length > 0 && result.failed.length === 0,
        savedCount: result.saved.length,
        failedCount: result.failed.length,
        saved: result.saved,
        failed: result.failed,
      });
    })
  );

  // Instant 0-AI-token view of previously analyzed group(s) directly from Google Sheets `ai_load_audit`
  app.get(
    '/api/offdays/ai-audit/saved',
    h(async (req, res) => {
      await ensureCacheLoaded();
      const reqChatIds = parseChatIdsParam(req.query.chatIds);
      const reqChatId = String(req.query.chatId ?? '').trim();
      const reqUnit = normUnit(req.query.unit);
      const scope = reqChatIds.length
        ? 'selected'
        : req.query.scope === 'single'
        ? 'single'
        : 'all';

      const today = todayET();
      const fromDate =
        typeof req.query.fromDate === 'string' && isYmd(req.query.fromDate.trim())
          ? req.query.fromDate.trim()
          : `${today.slice(0, 7)}-01`;
      const toDate =
        typeof req.query.toDate === 'string' && isYmd(req.query.toDate.trim())
          ? req.query.toDate.trim()
          : today;
      const maxGapHours = Math.max(1, Math.min(72, Number(req.query.maxGapHours) || DEFAULT_MAX_GAP_HOURS));

      if (toDate < fromDate) {
        throw new UserError('To date cannot be before From date');
      }
      const spanDays = daysInclusive(fromDate, toDate);
      if (spanDays > 185) {
        throw new UserError('Date range cannot exceed 185 days (6 months)');
      }

      const { driverByUnit } = await getFleetLookup();
      const snapshots = getMergedAuditSnapshots();
      const snapByChatMsg = new Map<string, PinnedSnapshot>();
      for (const s of snapshots) snapByChatMsg.set(`${s.chatId}:${s.messageId}`, s);

      // Group all saved extractions in `ai_load_audit` by chatId (keep latest entry per chatId:messageId)
      const savedByChatMsg = new Map<string, CachedExtraction>();
      for (const c of loadCache.values()) {
        const k = `${c.chatId}:${c.messageId}`;
        const prev = savedByChatMsg.get(k);
        if (!prev || c.updatedAt > prev.updatedAt) savedByChatMsg.set(k, c);
      }

      const chatIdSet = new Set(reqChatIds);
      const byChat = new Map<string, { unit: string; chatTitle: string; items: CachedExtraction[] }>();
      for (const c of savedByChatMsg.values()) {
        if (scope === 'selected') {
          if (!chatIdSet.has(c.chatId)) continue;
        } else if (scope === 'single') {
          const matchChat = reqChatId && c.chatId === reqChatId;
          const matchUnit = reqUnit && c.unit === reqUnit;
          if (!matchChat && !matchUnit) continue;
        }
        const cur = byChat.get(c.chatId) ?? { unit: c.unit, chatTitle: c.chatTitle, items: [] };
        cur.items.push(c);
        byChat.set(c.chatId, cur);
      }

      const od = offdaysSnapshot();
      const allLiveIncidents = [...od.latest.values()].filter((e) => !e.voided);
      const reasonMap = new Map(od.reasons.map((r) => [r.id, r.name]));

      const truckResults: TruckAuditResult[] = [];
      let totalSavedItems = 0;

      for (const [chatId, entry] of [...byChat.entries()].sort(
        (a, b) =>
          (a[1].unit && b[1].unit ? natCompare(a[1].unit, b[1].unit) : 0) ||
          a[1].chatTitle.localeCompare(b[1].chatTitle)
      )) {
        totalSavedItems += entry.items.length;
        const loads: ExtractedLoad[] = entry.items.map((c) => {
          const snap = snapByChatMsg.get(`${c.chatId}:${c.messageId}`);
          return applyAsapPickupFromPostDate(
            {
              chatId: c.chatId,
              chatTitle: snap?.chatTitle || c.chatTitle,
              unit: c.unit,
              messageId: c.messageId,
              messageUrl: snap?.messageUrl ?? c.messageUrl,
              editDate: snap?.editDate ?? 0,
              lastScannedAt: snap?.lastScannedAt ?? c.updatedAt,
              rawText: snap?.text ?? '(Saved in Google Sheet ai_load_audit)',
              ...c.data,
            },
            snap?.msgDate
          );
        });

        truckResults.push(
          analyzeTruckLoads({
            unit: entry.unit,
            driver: entry.unit ? driverByUnit.get(entry.unit) ?? '' : '',
            chatId,
            chatTitle: entry.chatTitle,
            pinnedTotal: entry.items.length,
            loads,
            fromDate,
            toDate,
            maxGapHours,
            loggedIncidents: allLiveIncidents,
            reasonMap,
            today,
          })
        );
      }

      const dates: string[] = [];
      for (let i = 0; i < spanDays; i++) dates.push(addDays(fromDate, i));

      const cacheStats = getLoadAuditCacheStats();
      const summary = {
        trucksAnalyzed: truckResults.length,
        pinnedMessagesScanned: totalSavedItems,
        loadsInRange: truckResults.reduce((a, t) => a + t.loadsInRange.length, 0),
        flaggedGaps: truckResults.reduce((a, t) => a + t.flaggedCount, 0),
        majorFlaggedGaps: truckResults.reduce((a, t) => a + t.majorFlaggedCount, 0),
        overnightTransitions: truckResults.reduce((a, t) => a + t.overnightCount, 0),
        okTransitions: truckResults.reduce((a, t) => a + t.okCount, 0),
        unloggedFlaggedGaps: truckResults.reduce((a, t) => a + t.unloggedFlaggedCount, 0),
        totalFlaggedHours: r1(truckResults.reduce((a, t) => a + t.totalFlaggedHours, 0)),
      };

      const storedProposals = hydrateStoredProposals({
        chatIds: scope === 'selected' ? reqChatIds : undefined,
        fromDate,
        toDate,
      });

      res.json({
        scope,
        chatIds: reqChatIds,
        fromDate,
        toDate,
        maxGapHours,
        today,
        dates,
        groqConfigured: Boolean(process.env.GROQ?.trim()),
        groqUsed: false,
        cacheHits: totalSavedItems,
        newlyAnalyzed: 0,
        savedToSheet: true,
        sheetTab: LOAD_AUDIT_TAB,
        totalSavedInSheet: cacheStats.totalSaved,
        telegramRefreshed: false,
        telegramRefreshNote: '',
        fromSavedOnly: true,
        proposals: storedProposals,
        summary,
        trucks: truckResults,
      });
    })
  );

  // Run AI Load & Gap Audit for 1, multiple selected, or ALL Telegram groups over [fromDate, toDate]
  app.post(
    '/api/offdays/ai-audit/analyze',
    h(async (req, res) => {
      const reqChatIds = parseChatIdsParam(req.body?.chatIds);
      const scope = reqChatIds.length
        ? 'selected'
        : req.body?.scope === 'all'
        ? 'all'
        : 'single';
      const fromDate = String(req.body?.fromDate ?? '').trim();
      const toDate = String(req.body?.toDate ?? '').trim();
      const maxGapHours = Math.max(1, Math.min(72, Number(req.body?.maxGapHours) || DEFAULT_MAX_GAP_HOURS));
      const refreshTelegram = Boolean(req.body?.refreshTelegram);
      const forceReextract = Boolean(req.body?.forceReextract);
      const scanFullChat = req.body?.scanFullChat !== false;
      const enableOcr = req.body?.enableOcr !== false;
      const maxOcrPerTruck = Math.max(0, Math.min(80, Number(req.body?.maxOcrPerTruck ?? 25)));
      const reqAiEngine =
        req.body?.aiEngine === 'groq' ? 'groq' : req.body?.aiEngine === 'local' ? 'local' : undefined;

      if (!isYmd(fromDate) || !isYmd(toDate)) {
        throw new UserError('Select valid From and To dates (YYYY-MM-DD)');
      }
      if (toDate < fromDate) {
        throw new UserError('To date cannot be before From date');
      }
      const spanDays = daysInclusive(fromDate, toDate);
      if (spanDays > 185) {
        throw new UserError('Date range cannot exceed 185 days (6 months) per audit');
      }

      const localAiStatus = await checkLocalAiStatus(3500);
      const localAiOnline = Boolean(localAiStatus.online && localAiStatus.modelReady);
      // STRICT GUARANTEE: Full Telegram chat reading NEVER uses Groq — ONLY Local AI!
      if (scanFullChat && !localAiOnline) {
        throw new UserError(
          'Local AI is offline. Turn on Ollama + Laptop Bridge first — Telegram chats are only read by Local AI (never Groq).',
          503
        );
      }
      const aiEngineUsed: 'local' | 'groq' =
        reqAiEngine === 'groq' && !scanFullChat ? 'groq' : 'local';

      const { knownUnits, activeUnits, driverByUnit } = await getFleetLookup();
      let snapshots = getMergedAuditSnapshots();
      let groups = discoverTruckGroups(snapshots, knownUnits, driverByUnit, activeUnits);

      let targetGroups: TruckGroupInfo[] = [];
      if (scope === 'all') {
        targetGroups = groups;
      } else if (scope === 'selected') {
        const idSet = new Set(reqChatIds);
        targetGroups = groups.filter((g) => idSet.has(g.chatId));
        if (!targetGroups.length) {
          throw new UserError('None of the selected Telegram groups have pinned messages available.');
        }
      } else {
        const reqChatId = String(req.body?.chatId ?? '').trim();
        const reqUnit = normUnit(req.body?.unit);
        if (!reqChatId && !reqUnit) {
          throw new UserError('Select at least one Telegram group to analyze');
        }
        const matched = groups.filter(
          (g) => (reqChatId && g.chatId === reqChatId) || (!reqChatId && reqUnit && g.unit === reqUnit)
        );
        if (!matched.length) {
          throw new UserError(
            reqUnit
              ? `No Telegram group found for Unit ${reqUnit}. Pick a group from the list.`
              : 'Selected Telegram group has no pinned messages available.'
          );
        }
        targetGroups = matched;
      }

      if (!targetGroups.length) {
        throw new UserError('No Telegram groups found yet. Make sure Telegram is connected.');
      }

      let telegramRefreshed = false;
      let telegramRefreshNote = '';
      if (refreshTelegram) {
        try {
          const tg = await import('./telegram.js');
          const syncRes = await tg.fetchAuditPinnedMessages(
            targetGroups.map((g) => g.chatId),
            { limit: targetGroups.length === 1 ? 250 : 120 }
          );
          if (syncRes.ok) {
            telegramRefreshed = true;
            for (const m of syncRes.messages) {
              auditOnlySnapshots.set(`${m.chatId}:${m.messageId}`, m);
            }
            telegramRefreshNote = `Read ${syncRes.pinnedFetched} pinned message(s) from Telegram across ${syncRes.chatsRefreshed} group(s) (isolated from Pinned Tracker)`;
            snapshots = getMergedAuditSnapshots();
            groups = discoverTruckGroups(snapshots, knownUnits, driverByUnit, activeUnits);
            const targetIds = new Set(targetGroups.map((g) => g.chatId));
            targetGroups = groups.filter((g) => targetIds.has(g.chatId));
          } else {
            telegramRefreshNote = syncRes.error || 'Telegram offline — used cached snapshots';
          }
        } catch (err: any) {
          telegramRefreshNote = err?.message || 'Telegram refresh skipped — used cached snapshots';
        }
      }

      const snapsByChat = new Map<string, PinnedSnapshot[]>();
      for (const s of snapshots) {
        const arr = snapsByChat.get(s.chatId) ?? [];
        arr.push(s);
        snapsByChat.set(s.chatId, arr);
      }

      const od = offdaysSnapshot();
      const allLiveIncidents = [...od.latest.values()].filter((e) => !e.voided);
      const reasonMap = new Map(od.reasons.map((r) => [r.id, r.name]));
      const hintYear = Number(toDate.slice(0, 4));
      const today = todayET();

      const truckResults: TruckAuditResult[] = [];
      let anyGroqUsed = false;
      let anyLocalAiUsed = false;
      let totalCacheHits = 0;
      let totalNewlyAnalyzed = 0;
      let totalPinnedScanned = 0;

      // Full-chat fetch (ALWAYS analyzed with Local AI — never sent to Groq)
      let chatMessagesByChat = new Map<string, import('./telegram.js').AuditChatMessage[]>();
      let fullChatNote = '';
      let downloadMediaFn: ((chatId: string, messageId: number) => Promise<Buffer | null>) | undefined;
      if (scanFullChat) {
        try {
          const tg = await import('./telegram.js');
          const chatRes = await tg.fetchAuditChatMessages(
            targetGroups.map((g) => g.chatId),
            {
              fromDate,
              toDate,
              limitPerChat: spanDays > 45 ? 3500 : 2200,
              forceRefresh: refreshTelegram,
            }
          );
          chatMessagesByChat = chatRes.messagesByChat;
          fullChatNote = chatRes.note;
          downloadMediaFn = tg.downloadAuditMessageMedia;
        } catch (err: any) {
          fullChatNote = `Full-chat fetch skipped: ${err?.message || err}`;
        }
      }

      for (const grp of targetGroups) {
        const chatSnaps = snapsByChat.get(grp.chatId) ?? [];
        totalPinnedScanned += chatSnaps.length;
        const { loads, groqUsed, localAiUsed, cacheHits, newlyAnalyzed } = await extractLoadsForSnapshots(
          chatSnaps,
          grp.unit,
          hintYear,
          { forceReextract, aiEngine: aiEngineUsed, localAiOnline }
        );
        if (groqUsed) anyGroqUsed = true;
        if (localAiUsed) anyLocalAiUsed = true;
        totalCacheHits += cacheHits;
        totalNewlyAnalyzed += newlyAnalyzed;

        const analyzed = analyzeTruckLoads({
          unit: grp.unit,
          driver: grp.driver,
          chatId: grp.chatId,
          chatTitle: grp.chatTitle,
          pinnedTotal: chatSnaps.length,
          loads,
          fromDate,
          toDate,
          maxGapHours,
          loggedIncidents: allLiveIncidents,
          reasonMap,
          today,
        });

        if (scanFullChat) {
          const chatMsgs = chatMessagesByChat.get(grp.chatId) ?? [];
          const investigation = await investigateTruckChatWithLocalAi({
            truck: analyzed,
            chatMessages: chatMsgs,
            fromDate,
            toDate,
            reasons: od.reasons,
            loggedIncidents: allLiveIncidents,
            reasonMap,
            today,
            localAiOnline,
            enableOcr,
            maxOcrItems: maxOcrPerTruck,
            downloadMedia: downloadMediaFn,
          });
          analyzed.proposals = investigation.proposals;
          analyzed.chatStats = investigation.chatStats;
          if (localAiOnline) anyLocalAiUsed = true;
        }

        truckResults.push(analyzed);
      }

      // Store newly generated proposals in Google Sheets (`ai_offday_proposals`) so results persist across reloads!
      if (scanFullChat) {
        const nowIso = new Date().toISOString();
        for (const t of truckResults) {
          for (const p of t.proposals ?? []) {
            const prev = proposalStore.get(p.id);
            proposalStore.set(p.id, {
              ...p,
              dismissed: prev?.dismissed ?? false,
              updatedAt: nowIso,
            });
            proposalsDirty = true;
          }
        }
      }

      // Immediately save newly analyzed loads & proposals to Google Sheets
      const savedToSheet = totalNewlyAnalyzed > 0 || proposalsDirty ? await flushLoadAuditCache() : true;
      const cacheStats = getLoadAuditCacheStats();

      // Build calendar header dates
      const dates: string[] = [];
      for (let i = 0; i < spanDays; i++) dates.push(addDays(fromDate, i));

      const allProposals = scanFullChat
        ? hydrateStoredProposals({
            chatIds: targetGroups.map((g) => g.chatId),
            fromDate,
            toDate,
          })
        : hydrateStoredProposals({
            chatIds: targetGroups.map((g) => g.chatId),
            fromDate,
            toDate,
          });

      const chatSummary = {
        scanned: scanFullChat,
        enableOcr,
        totalMessages: truckResults.reduce((a, t) => a + (t.chatStats?.totalMessages ?? 0), 0),
        bolPodCount: truckResults.reduce((a, t) => a + (t.chatStats?.bolPodCount ?? 0), 0),
        ocrScanned: truckResults.reduce((a, t) => a + (t.chatStats?.ocrScanned ?? 0), 0),
        ocrFromCache: truckResults.reduce((a, t) => a + (t.chatStats?.ocrFromCache ?? 0), 0),
        camScannerCount: truckResults.reduce((a, t) => a + (t.chatStats?.camScannerCount ?? 0), 0),
        camScannerManualCheck: truckResults.reduce((a, t) => a + (t.chatStats?.camScannerManualCheck ?? 0), 0),
        lateDeliveries: truckResults.reduce((a, t) => a + (t.chatStats?.lateDeliveries ?? 0), 0),
        proposalsTotal: allProposals.length,
        proposalsSure: allProposals.filter((p) => p.status === 'pending' && p.certainty === 'sure').length,
        proposalsUnsure: allProposals.filter((p) => p.status === 'pending' && p.certainty === 'unsure').length,
        proposalsAlreadyLogged: allProposals.filter((p) => p.status === 'already_logged').length,
        note: fullChatNote,
      };

      const summary = {
        trucksAnalyzed: truckResults.length,
        pinnedMessagesScanned: totalPinnedScanned,
        loadsInRange: truckResults.reduce((a, t) => a + t.loadsInRange.length, 0),
        flaggedGaps: truckResults.reduce((a, t) => a + t.flaggedCount, 0),
        majorFlaggedGaps: truckResults.reduce((a, t) => a + t.majorFlaggedCount, 0),
        overnightTransitions: truckResults.reduce((a, t) => a + t.overnightCount, 0),
        okTransitions: truckResults.reduce((a, t) => a + t.okCount, 0),
        unloggedFlaggedGaps: truckResults.reduce((a, t) => a + t.unloggedFlaggedCount, 0),
        totalFlaggedHours: r1(truckResults.reduce((a, t) => a + t.totalFlaggedHours, 0)),
      };

      res.json({
        scope,
        chatIds: targetGroups.map((g) => g.chatId),
        fromDate,
        toDate,
        maxGapHours,
        today,
        dates,
        groqConfigured: Boolean(process.env.GROQ?.trim()),
        groqUsed: anyGroqUsed,
        localAiUsed: anyLocalAiUsed,
        localAi: localAiStatus,
        aiEngineUsed,
        cacheHits: totalCacheHits,
        newlyAnalyzed: totalNewlyAnalyzed,
        savedToSheet,
        sheetTab: LOAD_AUDIT_TAB,
        totalSavedInSheet: cacheStats.totalSaved,
        telegramRefreshed,
        telegramRefreshNote: [telegramRefreshNote, fullChatNote].filter(Boolean).join(' · '),
        chatSummary,
        proposals: allProposals,
        summary,
        trucks: truckResults,
      });
    })
  );

  // Export analyzed loads + detected gaps as a multi-sheet .xlsx workbook (0 AI tokens — reads saved cache)
  app.get(
    '/api/offdays/ai-audit/export.xlsx',
    h(async (req, res) => {
      const reqChatIds = parseChatIdsParam(req.query.chatIds);
      const scope = reqChatIds.length
        ? 'selected'
        : req.query.scope === 'all'
        ? 'all'
        : 'single';
      const fromDate = String(req.query.fromDate ?? '').trim();
      const toDate = String(req.query.toDate ?? '').trim();
      const maxGapHours = Math.max(1, Math.min(72, Number(req.query.maxGapHours) || DEFAULT_MAX_GAP_HOURS));

      if (!isYmd(fromDate) || !isYmd(toDate) || toDate < fromDate) {
        throw new UserError('Provide valid fromDate and toDate (YYYY-MM-DD)');
      }

      const { knownUnits, activeUnits, driverByUnit } = await getFleetLookup();
      const snapshots = getMergedAuditSnapshots();
      const groups = discoverTruckGroups(snapshots, knownUnits, driverByUnit, activeUnits);

      let targetGroups: TruckGroupInfo[] = groups;
      if (scope === 'selected') {
        const idSet = new Set(reqChatIds);
        targetGroups = groups.filter((g) => idSet.has(g.chatId));
      } else if (scope === 'single') {
        const reqChatId = String(req.query.chatId ?? '').trim();
        const reqUnit = normUnit(req.query.unit);
        targetGroups = groups.filter(
          (g) => (reqChatId && g.chatId === reqChatId) || (!reqChatId && reqUnit && g.unit === reqUnit)
        );
      }

      const snapsByChat = new Map<string, PinnedSnapshot[]>();
      for (const s of snapshots) {
        const arr = snapsByChat.get(s.chatId) ?? [];
        arr.push(s);
        snapsByChat.set(s.chatId, arr);
      }

      const od = offdaysSnapshot();
      const allLiveIncidents = [...od.latest.values()].filter((e) => !e.voided);
      const reasonMap = new Map(od.reasons.map((r) => [r.id, r.name]));
      const hintYear = Number(toDate.slice(0, 4));
      const today = todayET();

      const truckResults: TruckAuditResult[] = [];
      for (const grp of targetGroups) {
        const chatSnaps = snapsByChat.get(grp.chatId) ?? [];
        const { loads } = await extractLoadsForSnapshots(chatSnaps, grp.unit, hintYear, { cacheOnly: true });
        truckResults.push(
          analyzeTruckLoads({
            unit: grp.unit,
            driver: grp.driver,
            chatId: grp.chatId,
            chatTitle: grp.chatTitle,
            pinnedTotal: chatSnaps.length,
            loads,
            fromDate,
            toDate,
            maxGapHours,
            loggedIncidents: allLiveIncidents,
            reasonMap,
            today,
          })
        );
      }

      const xlsxBuf = buildLoadAuditXlsx({ trucks: truckResults, fromDate, toDate, maxGapHours });
      const slug =
        targetGroups.length === 1
          ? targetGroups[0].unit
            ? `TR-${targetGroups[0].unit}`
            : targetGroups[0].chatTitle.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24)
          : `${targetGroups.length}-groups`;
      const fname = `ai-load-audit-${slug}-${fromDate}_to_${toDate}.xlsx`;
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
      res.send(xlsxBuf);
    })
  );
}
