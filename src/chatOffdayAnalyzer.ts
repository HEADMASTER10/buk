// Full-Chat BOL/POD Evidence & Local AI Off-Day Proposal Engine.
// ALWAYS powered by Local AI (Ollama) for reading Telegram chat messages, OCR'ing BOL/POD photos/PDFs
// & CamScanner links, comparing scheduled vs actual delivery times, and generating Sure / Unsure
// Off-Day proposals for user approval (never auto-writes to Off Days).

import {
  addDays,
  daysInclusive,
  effectiveEndDate,
  incidentParties,
  isOffdayParty,
  isYmd,
  OFFDAY_PARTIES,
  type OffdayIncident,
  type OffdayParty,
  type OffdayReason,
} from './offdays.js';
import {
  callLocalAiChat,
  extractCamScannerUrls,
  fetchAndOcrCamScannerUrl,
  getCachedOcr,
  ocrTruckingImage,
  ocrTruckingPdf,
  parseLooseJson,
  type DocumentOcrResult,
} from './localAi.js';
import type { AuditChatMessage } from './telegram.js';
import type { ExtractedLoad, LoadGapItem, LoggedOffdayRef, TruckAuditResult } from './loadAudit.js';

// ───────────────────────── Types ─────────────────────────

export type EvidenceKind = 'chat' | 'pod' | 'bol' | 'camscanner' | 'shop' | 'pinned';

export interface ChatEvidenceItem {
  messageId: number;
  dateET: string;
  timeET: string;
  senderName: string;
  text: string;
  kind: EvidenceKind;
  mediaType?: string;
  fileName?: string;
  ocrSummary?: string;
  ocrStatus?: 'ok' | 'manual_check' | 'error';
  url?: string;
  messageUrl?: string | null;
}

export interface ActualDeliveryInfo {
  loadMessageId: number;
  loadNumber: string;
  scheduledDelDate: string | null;
  scheduledDelTime: string | null;
  actualDelDate: string;
  actualDelTime: string | null;
  actualDelSource: string;
  deliveryDelayHours: number | null; // actual - scheduled (positive = late)
  evidence: ChatEvidenceItem[];
}

export interface OffdayProposal {
  id: string;
  unit: string;
  driver: string;
  chatId: string;
  chatTitle: string;
  triggerType: 'gap' | 'late_delivery' | 'empty_days' | 'chat_incident';
  gapId?: string;
  certainty: 'sure' | 'unsure';
  confidenceScore: number; // 0-100
  status: 'pending' | 'already_logged';
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  hoursLost: number | null;
  parties: OffdayParty[];
  reasonId: string;
  reasonName: string;
  loadNo: string;
  scheduledDel: string | null;
  actualDel: string | null;
  actualDelSource: string;
  deliveryDelayHours: number | null;
  nextPu: string | null;
  gapHours: number | null;
  whyLate: string;
  verifyWith: string;
  note: string;
  evidence: ChatEvidenceItem[];
  loggedOffdays: LoggedOffdayRef[];
}

export interface TruckChatStats {
  totalMessages: number;
  bolPodCount: number;
  ocrScanned: number;
  ocrFromCache: number;
  camScannerCount: number;
  camScannerManualCheck: number;
  lateDeliveries: number;
  proposalsSure: number;
  proposalsUnsure: number;
  proposalsAlreadyLogged: number;
}

// ───────────────────────── Pure Message & Keyword Classifiers ─────────────────────────

const POD_RE = /\b(p\.?o\.?d\.?|proof\s+of\s+del|signed\s+bol|signed\s+pod|del(?:ivered)?\s+bol|unloaded|empty|emptied|\bmt\b|finished\s+del|done\s+unloading|out\s+of\s+(?:receiver|consignee|del)|dropped\s+trailer)\b/i;
const BOL_RE = /\b(b\.?o\.?l\.?|bill\s+of\s+lading|loaded|picked\s*up|pick\s*up\s+done|left\s+shipper|scale\s+ticket|cat\s+scale)\b/i;
const SHOP_RE = /\b(shop|repair|mechanic|breakdown|broke\s*down|towing|tow\s+truck|flat\s+tire|blowout|coolant|oil\s+leak|air\s+leak|brake|alternator|battery|starter|check\s+engine|pm\s+service|inspection|oos|out\s+of\s+service|waiting\s+for\s+parts|dealer|freightliner|volvo|peterbilt|kenworth|trailer\s+repair)\b/i;
const HOME_RE = /\b(home\s*time|going\s+home|at\s+home|off\s+home|vacation|family\s+emergency|days?\s+off|taking\s+off|back\s+on\s+the\s+road|ready\s+from\s+home)\b/i;
const BROKER_RE = /\b(detention|layover|tonu|cancel(?:led|ed)|reschedul(?:ed|e)|work[\s-]*in|not\s+ready|freight\s+not\s+ready|receiver\s+closed|rejected|refused\s+freight|wrong\s+bol|lumper|waiting\s+at\s+(?:shipper|receiver|dock|door))\b/i;
const WEATHER_ELD_RE = /\b(weather|snow|ice|storm|blizzard|road\s+closed|wind\s+ban|34\s*h(?:r|our)?\s*reset|resetting|eld|hos|out\s+of\s+hours|dot\s+inspection|traffic\s+delay|highway\s+closed)\b/i;
const ACCIDENT_RE = /\b(accident|crash|collision|deer|animal\s+strike|hit\s+(?:a|another|dock|pole|trailer)|backing\s+damage|body\s+shop|insurance\s+claim|police\s+report)\b/i;
const DISPATCH_RE = /\b(no\s+load|no\s+freight|looking\s+for\s+(?:a\s+)?load|nothing\s+yet|deadhead|waiting\s+for\s+(?:dispatch|load|rate\s*con)|market\s+is\s+slow|book(?:ed|ing)\s+late|appt\s+mistake)\b/i;
const DRIVER_ISSUE_RE = /\b(overslept|late\s+to\s+(?:pu|del|appt)|missed\s+appt|no[\s-]*show|unresponsive|not\s+answering|refused\s+load|driver\s+sick|medical|hospital|ticket|citation)\b/i;
const PINNED_TEMPLATE_RE = /(?:={4,}|PU#\s*1|DEL#\s*2|PICK\s*UP\s*\n.*DELIVERY)/i;

const r1 = (n: number) => Math.round(n * 10) / 10;

function toUtcMs(ymd: string, hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return Date.parse(`${ymd}T00:00:00Z`) + (h * 60 + m) * 60_000;
}

export function classifyChatMessageKind(msg: Pick<AuditChatMessage, 'text' | 'fileName' | 'mediaType' | 'urls' | 'isPinned'>): EvidenceKind {
  const hay = `${msg.text || ''} ${msg.fileName || ''}`;
  const csUrls = extractCamScannerUrls(`${msg.text || ''} ${(msg.urls || []).join(' ')}`);
  if (csUrls.length > 0) return 'camscanner';
  if (msg.isPinned && PINNED_TEMPLATE_RE.test(msg.text || '')) return 'pinned';
  if (POD_RE.test(hay)) return 'pod';
  if (BOL_RE.test(hay)) return 'bol';
  if (SHOP_RE.test(hay)) return 'shop';
  return 'chat';
}

function isDowntimeRelevantMessage(msg: AuditChatMessage): boolean {
  const hay = `${msg.text || ''} ${msg.fileName || ''}`;
  if (msg.mediaType === 'photo' || msg.mediaType === 'pdf' || msg.mediaType === 'image_doc') return true;
  if (extractCamScannerUrls(`${msg.text || ''} ${(msg.urls || []).join(' ')}`).length > 0) return true;
  return (
    POD_RE.test(hay) ||
    BOL_RE.test(hay) ||
    SHOP_RE.test(hay) ||
    HOME_RE.test(hay) ||
    BROKER_RE.test(hay) ||
    WEATHER_ELD_RE.test(hay) ||
    ACCIDENT_RE.test(hay) ||
    DISPATCH_RE.test(hay) ||
    DRIVER_ISSUE_RE.test(hay) ||
    /\b(late|delay|wait(?:ing)?|stuck|problem|issue|cancel|off|standing|empty|done|delivered|arrived|check\s*in|check\s*out|in\s+dock|door\s+\d)\b/i.test(
      hay
    )
  );
}

// ───────────────────────── Smart OCR Candidate Selector ─────────────────────────

export interface OcrCandidate {
  msg: AuditChatMessage;
  priority: number;
  kind: 'photo' | 'pdf' | 'camscanner';
  camScannerUrl?: string;
  cacheKey: string;
}

/**
 * Selects photos, PDFs, and CamScanner links to OCR, prioritizing BOL/POD/repair items
 * and media near delivery dates or flagged gaps so GTX 1650 stays fast over 1-3+ months.
 */
export function selectMediaForOcr(
  messages: AuditChatMessage[],
  loads: ExtractedLoad[],
  gaps: LoadGapItem[],
  maxUncached = 25
): OcrCandidate[] {
  const delDates = new Set<string>();
  for (const l of loads) {
    if (l.delDate && isYmd(l.delDate)) {
      delDates.add(l.delDate);
      delDates.add(addDays(l.delDate, 1));
    }
  }
  const flaggedDates = new Set<string>();
  for (const g of gaps) {
    if (g.status !== 'flagged') continue;
    for (let d = g.prevDelDate; d <= g.nextPuDate; d = addDays(d, 1)) {
      flaggedDates.add(d);
    }
  }

  const candidates: OcrCandidate[] = [];

  for (const msg of messages) {
    const csUrls = extractCamScannerUrls(`${msg.text || ''} ${(msg.urls || []).join(' ')}`);
    const hay = `${msg.text || ''} ${msg.fileName || ''}`;
    const isNearDel = delDates.has(msg.dateET);
    const isNearGap = flaggedDates.has(msg.dateET);
    const hasPodBolWord = POD_RE.test(hay) || BOL_RE.test(hay);
    const hasShopWord = SHOP_RE.test(hay) || BROKER_RE.test(hay);

    let basePriority = 0;
    if (hasPodBolWord) basePriority += 50;
    if (hasShopWord) basePriority += 35;
    if (isNearGap) basePriority += 30;
    if (isNearDel) basePriority += 25;

    for (const url of csUrls) {
      candidates.push({
        msg,
        priority: basePriority + 60,
        kind: 'camscanner',
        camScannerUrl: url,
        cacheKey: `camscanner:${url}`,
      });
    }

    if (msg.mediaType === 'pdf') {
      candidates.push({
        msg,
        priority: basePriority + 45,
        kind: 'pdf',
        cacheKey: `tg:${msg.chatId}:${msg.messageId}`,
      });
    } else if (msg.mediaType === 'photo' || msg.mediaType === 'image_doc') {
      // Only include photos with some relevance signal OR inside/near loads/gaps
      if (basePriority > 0 || !loads.length) {
        candidates.push({
          msg,
          priority: basePriority + 20,
          kind: 'photo',
          cacheKey: `tg:${msg.chatId}:${msg.messageId}`,
        });
      }
    }
  }

  candidates.sort((a, b) => b.priority - a.priority || a.msg.dateSec - b.msg.dateSec);

  // Always include already-cached items (free!), and cap new uncached OCR jobs to maxUncached
  const out: OcrCandidate[] = [];
  let uncachedCount = 0;
  for (const c of candidates) {
    const isCached = c.kind !== 'camscanner' && Boolean(getCachedOcr(c.cacheKey));
    if (isCached) {
      out.push(c);
    } else if (uncachedCount < maxUncached) {
      out.push(c);
      uncachedCount++;
    }
  }
  return out;
}

// ───────────────────────── Scheduled vs Actual Delivery Matcher ─────────────────────────

/**
 * Matches BOL/POD OCR results, CamScanner links, and driver "empty/delivered/POD" chat messages
 * to each extracted load to find WHEN it actually delivered and how late it was.
 */
export function enrichLoadsWithActualDelivery(
  loads: ExtractedLoad[],
  chatMessages: AuditChatMessage[],
  ocrByMsgId: ReadonlyMap<number, DocumentOcrResult[]>
): {
  actualByLoadMsgId: Map<number, ActualDeliveryInfo>;
  lateDeliveriesCount: number;
} {
  const actualByLoadMsgId = new Map<number, ActualDeliveryInfo>();
  const sortedLoads = [...loads]
    .filter((l) => l.isLoad && (l.puDate || l.delDate))
    .sort((a, b) => (a.puDateTime || '').localeCompare(b.puDateTime || '') || a.messageId - b.messageId);

  let lateDeliveriesCount = 0;

  for (let i = 0; i < sortedLoads.length; i++) {
    const load = sortedLoads[i];
    const nextLoad = sortedLoads[i + 1] ?? null;
    const puDate = load.puDate || load.delDate!;
    const delDate = load.delDate || load.puDate!;
    const windowStart = delDate >= puDate ? puDate : delDate;
    // Cap upper search window to min(delDate + 3d, nextLoad.puDate) so we don't steal next load's POD
    let windowEnd = addDays(delDate, 3);
    if (nextLoad?.puDate && nextLoad.puDate < windowEnd) {
      windowEnd = nextLoad.puDate;
    }

    const loadNumClean = (load.loadNumber || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

    const matches: Array<{
      rank: number;
      date: string;
      time: string | null;
      source: string;
      evidence: ChatEvidenceItem;
    }> = [];

    for (const msg of chatMessages) {
      if (msg.dateET < windowStart || msg.dateET > windowEnd) continue;
      if (msg.isPinned && PINNED_TEMPLATE_RE.test(msg.text || '')) continue;
      // Don't match messages sent BEFORE pickup time on same day
      if (msg.dateET === puDate && load.puTime && msg.timeET && msg.timeET < load.puTime) continue;
      // Don't match messages sent AFTER next load's pickup time on next load's PU date
      if (nextLoad?.puDate && msg.dateET === nextLoad.puDate && nextLoad.puTime && msg.timeET && msg.timeET > nextLoad.puTime) {
        continue;
      }

      const kind = classifyChatMessageKind(msg);
      const ocrs = ocrByMsgId.get(msg.messageId) ?? [];
      const hay = `${msg.text || ''} ${msg.fileName || ''}`.toLowerCase();
      const mentionsLoadNum = Boolean(loadNumClean.length >= 4 && hay.replace(/[^a-z0-9]/g, '').includes(loadNumClean));

      // 1. Check OCR results on this message (POD photo / PDF / CamScanner)
      for (const ocr of ocrs) {
        const ocrLoadClean = (ocr.loadNumber || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
        const ocrMatchesLoad = Boolean(loadNumClean.length >= 4 && ocrLoadClean && ocrLoadClean.includes(loadNumClean));
        if (ocr.docType === 'POD' || (kind === 'pod' && ocr.status === 'ok')) {
          const actDate = ocr.actualDate || msg.dateET;
          const actTime = ocr.timeOut || msg.timeET || null;
          const hasExplicitOut = Boolean(ocr.timeOut);
          const rank =
            (ocrMatchesLoad || mentionsLoadNum ? 100 : 60) +
            (hasExplicitOut ? 35 : 20) +
            (ocr.signed ? 10 : 0);
          matches.push({
            rank,
            date: actDate,
            time: actTime,
            source: hasExplicitOut
              ? `POD OCR (OUT ${actTime}${ocr.timeIn ? `, IN ${ocr.timeIn}` : ''})`
              : `POD ${ocr.sourceType.toUpperCase()} sent ${msg.dateET} ${msg.timeET} ET`,
            evidence: {
              messageId: msg.messageId,
              dateET: msg.dateET,
              timeET: msg.timeET,
              senderName: msg.senderName,
              text: msg.text || `[${ocr.sourceType.toUpperCase()} ${msg.fileName}]`,
              kind: ocr.sourceType === 'camscanner' ? 'camscanner' : 'pod',
              mediaType: msg.mediaType,
              fileName: msg.fileName,
              ocrSummary: ocr.summary,
              ocrStatus: ocr.status,
              url: ocr.url,
              messageUrl: msg.messageUrl,
            },
          });
        } else if (ocr.sourceType === 'camscanner' && ocr.status === 'manual_check' && (mentionsLoadNum || msg.dateET >= delDate)) {
          matches.push({
            rank: mentionsLoadNum ? 75 : 42,
            date: msg.dateET,
            time: msg.timeET || null,
            source: `CamScanner link sent ${msg.dateET} ${msg.timeET} ET (needs manual check)`,
            evidence: {
              messageId: msg.messageId,
              dateET: msg.dateET,
              timeET: msg.timeET,
              senderName: msg.senderName,
              text: msg.text,
              kind: 'camscanner',
              mediaType: msg.mediaType,
              ocrSummary: ocr.summary,
              ocrStatus: 'manual_check',
              url: ocr.url,
              messageUrl: msg.messageUrl,
            },
          });
        }
      }

      // 2. Plain POD / delivery confirmation chat messages & un-OCR'd POD photos/PDFs
      if (kind === 'pod' || (kind === 'camscanner' && !ocrs.length)) {
        const isAttachment = msg.mediaType === 'photo' || msg.mediaType === 'pdf' || msg.mediaType === 'image_doc' || kind === 'camscanner';
        const rank = (mentionsLoadNum ? 80 : 40) + (isAttachment ? 18 : 10) + (msg.dateET >= delDate ? 8 : 0);
        matches.push({
          rank,
          date: msg.dateET,
          time: msg.timeET || null,
          source: isAttachment
            ? `POD message timestamp (${msg.dateET} ${msg.timeET} ET)`
            : `Driver/chat "${(msg.text || '').slice(0, 32)}" (${msg.dateET} ${msg.timeET} ET)`,
          evidence: {
            messageId: msg.messageId,
            dateET: msg.dateET,
            timeET: msg.timeET,
            senderName: msg.senderName,
            text: msg.text || `[${msg.mediaType} ${msg.fileName}]`,
            kind,
            mediaType: msg.mediaType,
            fileName: msg.fileName,
            url: extractCamScannerUrls(`${msg.text} ${msg.urls.join(' ')}`)[0],
            messageUrl: msg.messageUrl,
          },
        });
      }
    }

    if (!matches.length) continue;

    // Pick highest-rank match; tie-break by latest message on/after delDate (final unload/POD)
    matches.sort((a, b) => b.rank - a.rank || `${b.date}T${b.time || '00:00'}`.localeCompare(`${a.date}T${a.time || '00:00'}`));
    const best = matches[0];

    let deliveryDelayHours: number | null = null;
    if (load.delDate && load.delTime && best.date && best.time) {
      deliveryDelayHours = r1((toUtcMs(best.date, best.time) - toUtcMs(load.delDate, load.delTime)) / 3_600_000);
    } else if (load.delDate && best.date && best.date !== load.delDate) {
      const dd = Math.round((Date.parse(`${best.date}T00:00:00Z`) - Date.parse(`${load.delDate}T00:00:00Z`)) / 86_400_000);
      deliveryDelayHours = dd * 24;
    }

    if (deliveryDelayHours !== null && deliveryDelayHours >= 3) {
      lateDeliveriesCount++;
    }

    // Deduplicate evidence items by messageId
    const evMap = new Map<number, ChatEvidenceItem>();
    for (const m of matches) {
      if (!evMap.has(m.evidence.messageId)) evMap.set(m.evidence.messageId, m.evidence);
      if (evMap.size >= 4) break;
    }

    actualByLoadMsgId.set(load.messageId, {
      loadMessageId: load.messageId,
      loadNumber: load.loadNumber,
      scheduledDelDate: load.delDate,
      scheduledDelTime: load.delTime,
      actualDelDate: best.date,
      actualDelTime: best.time,
      actualDelSource: best.source,
      deliveryDelayHours,
      evidence: [...evMap.values()],
    });
  }

  return { actualByLoadMsgId, lateDeliveriesCount };
}

// ───────────────────────── Candidate Downtime Windows ─────────────────────────

export interface CandidateWindow {
  id: string;
  triggerType: 'gap' | 'late_delivery' | 'empty_days' | 'chat_incident';
  gap?: LoadGapItem;
  lateLoad?: ExtractedLoad;
  actualDel?: ActualDeliveryInfo;
  windowStart: string; // YYYY-MM-DD (chat search & proposed start)
  windowEnd: string; // YYYY-MM-DD (proposed end)
  loadNo: string;
  gapHours: number | null;
  scheduledDel: string | null;
  actualDelStr: string | null;
  actualDelSource: string;
  deliveryDelayHours: number | null;
  nextPu: string | null;
}

function fmtStamp(d: string | null | undefined, t: string | null | undefined): string | null {
  if (!d) return null;
  return t ? `${d} ${t}` : d;
}

/**
 * Identifies every candidate off-day window for a truck:
 * 1. Flagged PU/DEL gaps (from the established gap engine)
 * 2. Significant actual-vs-scheduled late deliveries (>= 4h late on POD/chat) not already covered by a flagged gap
 * 3. Multi-day empty stretches (>= 2 consecutive days with no load inside [fromDate, toDate])
 * 4. Explicit chat downtime clusters (shop, home time, accident, weather, no load) on uncovered days
 */
export function identifyCandidateWindows(
  truck: TruckAuditResult,
  actualByLoadMsgId: ReadonlyMap<number, ActualDeliveryInfo>,
  chatMessages: AuditChatMessage[],
  fromDate: string,
  toDate: string
): CandidateWindow[] {
  const windows: CandidateWindow[] = [];
  const coveredDates = new Set<string>();

  const markCovered = (s: string, e: string) => {
    for (let d = s; d <= e; d = addDays(d, 1)) coveredDates.add(d);
  };

  // 1. Flagged gaps from PU/DEL comparison
  for (const gap of truck.gaps) {
    if (gap.status !== 'flagged') continue;
    const act = actualByLoadMsgId.get(gap.prevLoad.messageId);
    const propStart =
      gap.prevDelDate === gap.nextPuDate
        ? gap.nextPuDate
        : gap.prevDelDate < gap.nextPuDate
        ? addDays(gap.prevDelDate, 1)
        : gap.nextPuDate;
    // If multi-day gap where next load starts early morning (e.g. 08:00), don't count nextPuDate as a full off day unless same-day
    const propEnd =
      gap.prevDelDate < gap.nextPuDate && daysInclusive(propStart, gap.nextPuDate) >= 2 && gap.nextPuTime && gap.nextPuTime <= '11:00'
        ? addDays(gap.nextPuDate, -1)
        : gap.nextPuDate >= propStart
        ? gap.nextPuDate
        : propStart;

    const clampedStart = propStart < fromDate ? fromDate : propStart;
    const clampedEnd = propEnd > toDate ? toDate : propEnd;
    if (clampedEnd < clampedStart) continue;

    windows.push({
      id: `gap:${gap.id}`,
      triggerType: 'gap',
      gap,
      actualDel: act,
      windowStart: clampedStart,
      windowEnd: clampedEnd,
      loadNo: gap.nextLoad.loadNumber || gap.prevLoad.loadNumber || '',
      gapHours: gap.gapHours,
      scheduledDel: fmtStamp(gap.prevDelDate, gap.prevDelTime),
      actualDelStr: act ? fmtStamp(act.actualDelDate, act.actualDelTime) : null,
      actualDelSource: act?.actualDelSource || '',
      deliveryDelayHours: act?.deliveryDelayHours ?? null,
      nextPu: fmtStamp(gap.nextPuDate, gap.nextPuTime),
    });
    markCovered(gap.prevDelDate, gap.nextPuDate);
  }

  // 2. Major actual-vs-scheduled late deliveries (>= 4h late from POD/chat) not already inside a flagged gap
  for (const load of truck.loadsInRange) {
    const act = actualByLoadMsgId.get(load.messageId);
    if (!act || act.deliveryDelayHours === null || act.deliveryDelayHours < 4) continue;
    if (coveredDates.has(act.actualDelDate)) continue;
    if (act.actualDelDate < fromDate || act.actualDelDate > toDate) continue;

    const sDate = load.delDate && load.delDate >= fromDate && load.delDate <= act.actualDelDate ? load.delDate : act.actualDelDate;
    windows.push({
      id: `late:${truck.chatId}:${load.messageId}`,
      triggerType: 'late_delivery',
      lateLoad: load,
      actualDel: act,
      windowStart: sDate,
      windowEnd: act.actualDelDate,
      loadNo: load.loadNumber || '',
      gapHours: act.deliveryDelayHours,
      scheduledDel: fmtStamp(load.delDate, load.delTime),
      actualDelStr: fmtStamp(act.actualDelDate, act.actualDelTime),
      actualDelSource: act.actualDelSource,
      deliveryDelayHours: act.deliveryDelayHours,
      nextPu: null,
    });
    markCovered(sDate, act.actualDelDate);
  }

  // 3. Multi-day empty stretches (>= 2 consecutive empty days in [fromDate, toDate])
  let runStart: string | null = null;
  let runEnd: string | null = null;
  const flushEmptyRun = () => {
    if (runStart && runEnd && daysInclusive(runStart, runEnd) >= 2) {
      // Only create an empty-stretch window if the truck actually had loads OR chat messages in the range
      if (truck.loadsInRange.length > 0 || chatMessages.length > 0) {
        windows.push({
          id: `empty:${truck.chatId}:${runStart}..${runEnd}`,
          triggerType: 'empty_days',
          windowStart: runStart,
          windowEnd: runEnd,
          loadNo: '',
          gapHours: daysInclusive(runStart, runEnd) * 24,
          scheduledDel: null,
          actualDelStr: null,
          actualDelSource: '',
          deliveryDelayHours: null,
          nextPu: null,
        });
        markCovered(runStart, runEnd);
      }
    }
    runStart = null;
    runEnd = null;
  };

  for (const cell of truck.cells) {
    if (cell.status === 'empty' && !coveredDates.has(cell.date)) {
      if (!runStart) runStart = cell.date;
      runEnd = cell.date;
    } else {
      flushEmptyRun();
    }
  }
  flushEmptyRun();

  // 4. Explicit chat downtime alerts (shop/breakdown/home time/accident) on uncovered single empty days
  const emptyDateSet = new Set(truck.cells.filter((c) => c.status === 'empty').map((c) => c.date));
  for (const msg of chatMessages) {
    if (msg.dateET < fromDate || msg.dateET > toDate) continue;
    if (coveredDates.has(msg.dateET) || !emptyDateSet.has(msg.dateET)) continue;
    const hay = msg.text || '';
    if (SHOP_RE.test(hay) || HOME_RE.test(hay) || ACCIDENT_RE.test(hay)) {
      windows.push({
        id: `chat:${truck.chatId}:${msg.dateET}`,
        triggerType: 'chat_incident',
        windowStart: msg.dateET,
        windowEnd: msg.dateET,
        loadNo: '',
        gapHours: 24,
        scheduledDel: null,
        actualDelStr: null,
        actualDelSource: '',
        deliveryDelayHours: null,
        nextPu: null,
      });
      markCovered(msg.dateET, msg.dateET);
    }
  }

  return windows.sort((a, b) => a.windowStart.localeCompare(b.windowStart));
}

// ───────────────────────── Party & Reason Resolver ─────────────────────────

function pickBestReasonId(parties: OffdayParty[], candidateId: string, reasons: OffdayReason[]): { id: string; name: string } {
  const active = reasons.filter((r) => r.active);
  const byId = active.find((r) => r.id === candidateId && parties.includes(r.party));
  if (byId) return { id: byId.id, name: byId.name };

  // Try matching by partial name or exact id regardless of active party ordering
  const byAnyId = active.find((r) => r.id === candidateId);
  if (byAnyId && parties.includes(byAnyId.party)) return { id: byAnyId.id, name: byAnyId.name };

  // Fallback to first sensible reason for the primary party
  const primary = parties[0] || 'Dispatch';
  const partyReasons = active.filter((r) => r.party === primary);
  const other = partyReasons.find((r) => r.name.toLowerCase().includes('other')) ?? partyReasons[0] ?? active[0];
  return other ? { id: other.id, name: other.name } : { id: 'dsp_other', name: 'Other (Dispatch)' };
}

// ───────────────────────── Heuristic Fallback Classifier (Offline / Unit Tests) ─────────────────────────

function heuristicClassifyWindow(params: {
  win: CandidateWindow;
  evidence: ChatEvidenceItem[];
  reasons: OffdayReason[];
}): {
  isOffDay: boolean;
  certainty: 'sure' | 'unsure';
  confidenceScore: number;
  parties: OffdayParty[];
  reasonId: string;
  whyLate: string;
  verifyWith: string;
  note: string;
} {
  const { win, evidence, reasons } = params;
  const combined = evidence.map((e) => `${e.text} ${e.ocrSummary || ''}`).join('\n');
  const hasManualCamScanner = evidence.some((e) => e.ocrStatus === 'manual_check');

  // If actual POD shows delivery happened at/after 4 PM and next PU is next morning (< 16h actual gap), might not be an off day!
  if (win.triggerType === 'gap' && win.actualDel && win.gap && win.actualDel.actualDelTime && win.gap.nextPuTime) {
    const actualGapHrs = r1(
      (toUtcMs(win.gap.nextPuDate, win.gap.nextPuTime) - toUtcMs(win.actualDel.actualDelDate, win.actualDel.actualDelTime)) /
        3_600_000
    );
    const delayHrs = win.actualDel.deliveryDelayHours ?? 0;
    if (actualGapHrs <= 8 && delayHrs < 4) {
      return {
        isOffDay: false,
        certainty: 'sure',
        confidenceScore: 85,
        parties: ['Broker'],
        reasonId: pickBestReasonId(['Broker'], 'brk_detention', reasons).id,
        whyLate: `POD shows actual delivery at ${win.actualDelStr}; true turnaround to next PU was ${actualGapHrs}h (within limit).`,
        verifyWith: '',
        note: '',
      };
    }
  }

  let party: OffdayParty = 'Dispatch';
  let reasonId = 'dsp_no_load';
  let matchedClearReason = false;
  let whyLate = '';

  if (ACCIDENT_RE.test(combined)) {
    party = 'Accident';
    reasonId = /animal|deer/i.test(combined) ? 'acc_animal' : /yard|backing/i.test(combined) ? 'acc_yard' : 'acc_collision';
    matchedClearReason = true;
    whyLate = 'Chat/documents mention an accident or truck damage incident during this window.';
  } else if (SHOP_RE.test(combined)) {
    party = 'Shop/Truck';
    reasonId = /tire|brake/i.test(combined)
      ? 'shp_tires_brakes'
      : /leak|coolant|oil|air/i.test(combined)
      ? 'shp_leaks'
      : /part|waiting/i.test(combined)
      ? 'shp_parts'
      : /pm|insp/i.test(combined)
      ? 'shp_pm_insp'
      : /trailer/i.test(combined)
      ? 'shp_trailer'
      : 'shp_engine';
    matchedClearReason = true;
    whyLate = 'Chat/documents show truck or trailer shop repair / mechanical breakdown.';
  } else if (HOME_RE.test(combined)) {
    party = 'Home time';
    reasonId = /vacation/i.test(combined) ? 'hom_vacation' : /family/i.test(combined) ? 'hom_family' : 'hom_scheduled';
    matchedClearReason = true;
    whyLate = 'Chat confirms driver was on home time / days off.';
  } else if (WEATHER_ELD_RE.test(combined)) {
    party = 'Weather/ELD/Transit';
    reasonId = /34|reset|eld|hos/i.test(combined) ? 'wet_eld_reset' : /dot|oos/i.test(combined) ? 'wet_dot' : 'wet_weather';
    matchedClearReason = true;
    whyLate = 'Chat indicates weather, ELD/34-hr reset, or DOT inspection delay.';
  } else if (BROKER_RE.test(combined) || (win.deliveryDelayHours !== null && win.deliveryDelayHours >= 4)) {
    party = 'Broker';
    reasonId = /cancel|tonu/i.test(combined)
      ? 'brk_cancelled'
      : /not\s+ready/i.test(combined)
      ? 'brk_not_ready'
      : /reject/i.test(combined)
      ? 'brk_rejected'
      : 'brk_detention';
    matchedClearReason = Boolean(BROKER_RE.test(combined));
    whyLate =
      win.deliveryDelayHours !== null && win.deliveryDelayHours >= 4
        ? `Actual delivery (${win.actualDelStr}) was ${win.deliveryDelayHours}h after scheduled DEL (${win.scheduledDel}); receiver/broker detention or reschedule.`
        : 'Chat indicates broker/receiver detention, cancellation, or rescheduled appointment.';
  } else if (DRIVER_ISSUE_RE.test(combined)) {
    party = 'Driver';
    reasonId = /sick|medical|hospital/i.test(combined)
      ? 'drv_medical'
      : /refus/i.test(combined)
      ? 'drv_refused'
      : /no[\s-]*show|unresponsive/i.test(combined)
      ? 'drv_no_show'
      : 'drv_late_appt';
    matchedClearReason = true;
    whyLate = 'Chat indicates driver late arrival, missed appointment, or personal/medical issue.';
  } else if (DISPATCH_RE.test(combined)) {
    party = 'Dispatch';
    reasonId = 'dsp_no_load';
    matchedClearReason = true;
    whyLate = 'Chat indicates dispatch was searching for a load / no freight available.';
  } else {
    whyLate =
      win.triggerType === 'empty_days'
        ? `No pinned loads and no clear downtime explanation in Telegram chat from ${win.windowStart} to ${win.windowEnd}.`
        : `Detected ${win.gapHours ?? '?'}h gap (${win.scheduledDel || '?'} → ${win.nextPu || '?'}) without clear root cause in chat.`;
  }

  const certainty: 'sure' | 'unsure' = matchedClearReason && !hasManualCamScanner ? 'sure' : 'unsure';
  const verifyParts: string[] = [];
  if (certainty === 'unsure') {
    if (!evidence.length) {
      verifyParts.push(`No Telegram messages found between ${win.windowStart} and ${win.windowEnd} — check email & ask dispatcher what happened.`);
    } else {
      verifyParts.push(`Confirm responsible party (Broker vs Dispatch vs Driver vs Home time) with email & dispatcher for ${win.windowStart}${win.windowEnd !== win.windowStart ? `–${win.windowEnd}` : ''}.`);
    }
    if (hasManualCamScanner) {
      verifyParts.push('Open the CamScanner link manually to verify stamped POD IN/OUT times.');
    }
    if (!win.actualDelStr && win.scheduledDel) {
      verifyParts.push('Verify actual POD delivery time in email (no signed POD found in chat).');
    }
  }

  const picked = pickBestReasonId([party], reasonId, reasons);
  const noteParts = [
    whyLate,
    win.actualDelStr ? `Actual DEL: ${win.actualDelStr} (${win.actualDelSource}).` : '',
    win.scheduledDel && win.nextPu ? `Sched DEL ${win.scheduledDel} → Next PU ${win.nextPu}.` : '',
  ].filter(Boolean);

  return {
    isOffDay: true,
    certainty,
    confidenceScore: certainty === 'sure' ? 82 : 45,
    parties: [party],
    reasonId: picked.id,
    whyLate,
    verifyWith: verifyParts.join(' '),
    note: noteParts.join(' ').slice(0, 380),
  };
}

// ───────────────────────── Local AI Window Analyzer (ALWAYS Local Ollama) ─────────────────────────

async function analyzeWindowWithLocalAi(params: {
  truck: TruckAuditResult;
  win: CandidateWindow;
  contextMessages: AuditChatMessage[];
  ocrByMsgId: ReadonlyMap<number, DocumentOcrResult[]>;
  reasons: OffdayReason[];
  localAiOnline: boolean;
  loggedOffdays: LoggedOffdayRef[];
}): Promise<OffdayProposal | null> {
  const { truck, win, contextMessages, ocrByMsgId, reasons, localAiOnline, loggedOffdays } = params;

  // Build evidence items from context messages (prioritize BOL/POD/OCR/downtime-relevant messages)
  const relevant = contextMessages.filter((m) => isDowntimeRelevantMessage(m) || ocrByMsgId.has(m.messageId));
  const selectedMsgs = (relevant.length ? relevant : contextMessages).slice(0, 18);

  const evidence: ChatEvidenceItem[] = [];
  // Include actual delivery evidence first if present
  const seenMsgIds = new Set<number>();
  for (const ev of win.actualDel?.evidence ?? []) {
    if (!seenMsgIds.has(ev.messageId)) {
      seenMsgIds.add(ev.messageId);
      evidence.push(ev);
    }
  }
  for (const m of selectedMsgs) {
    if (seenMsgIds.has(m.messageId)) continue;
    seenMsgIds.add(m.messageId);
    const ocrs = ocrByMsgId.get(m.messageId) ?? [];
    const firstOcr = ocrs[0];
    const kind = classifyChatMessageKind(m);
    evidence.push({
      messageId: m.messageId,
      dateET: m.dateET,
      timeET: m.timeET,
      senderName: m.senderName,
      text: (m.text || (m.mediaType !== 'none' ? `[${m.mediaType.toUpperCase()} ${m.fileName}]` : '')).slice(0, 260),
      kind,
      mediaType: m.mediaType,
      fileName: m.fileName,
      ocrSummary: firstOcr?.summary,
      ocrStatus: firstOcr?.status,
      url: firstOcr?.url || extractCamScannerUrls(`${m.text} ${m.urls.join(' ')}`)[0],
      messageUrl: m.messageUrl,
    });
  }

  let decision = heuristicClassifyWindow({ win, evidence, reasons });
  let startDate = win.windowStart;
  let endDate = win.windowEnd;
  let hoursLost: number | null = null;
  let loadNo = win.loadNo;

  if (localAiOnline && (evidence.length > 0 || win.triggerType === 'gap')) {
    // Keep transcript compact (~2200 chars) so gemma3:4b (4096 ctx) stays sharp & accurate
    const transcriptLines = evidence
      .slice(0, 14)
      .map((e) => {
        const ocrTag = e.ocrSummary ? ` | OCR: ${e.ocrSummary}` : '';
        return `[${e.dateET} ${e.timeET}] ${e.senderName} (${e.kind}): ${e.text.replace(/\s+/g, ' ').slice(0, 160)}${ocrTag}`;
      })
      .join('\n')
      .slice(0, 2200);

    const activeReasonsCompact = reasons
      .filter((r) => r.active)
      .map((r) => `${r.id}=${r.party}:${r.name}`)
      .join(', ');

    const prompt = `You are a trucking fleet off-days auditor. Analyze this potential downtime/late-delivery window using the Telegram chat & BOL/POD evidence.

Truck: ${truck.unit || truck.chatTitle} (Driver: ${truck.driver || 'unknown'})
Window: ${win.windowStart} to ${win.windowEnd} (trigger: ${win.triggerType})
Scheduled prev DEL: ${win.scheduledDel || 'none'}
Actual DEL (from POD/chat): ${win.actualDelStr || 'not found'}${win.actualDelSource ? ` [${win.actualDelSource}]` : ''}
Delivery delay vs scheduled: ${win.deliveryDelayHours !== null ? `${win.deliveryDelayHours}h` : 'unknown'}
Next load PU: ${win.nextPu || 'none'} | Gap: ${win.gapHours !== null ? `${win.gapHours}h` : 'unknown'} | Load #: ${win.loadNo || 'none'}

Chat & BOL/POD evidence (ET timestamps):
${transcriptLines || '(No chat messages found in this window)'}

Valid Parties: ${OFFDAY_PARTIES.join(', ')}
Valid Reason IDs: ${activeReasonsCompact}

Rules:
- Set "isOffDay": false ONLY if evidence clearly proves the truck was actively working/delivering with normal turnaround (no lost day or significant delay).
- Set "certainty": "sure" ONLY if chat/POD/OCR clearly explains WHY the truck was late/standing AND which party is responsible.
- Set "certainty": "unsure" if chat is silent, ambiguous, conflicting, POD/CamScanner is unreadable, or you cannot tell who was at fault — and write a specific "verifyWith" checklist telling the manager what to check in email or ask the dispatcher!
- Use "hoursLost": null for full day(s), or a number 1-23 ONLY if it was a partial-day delay on a single date (startDate == endDate).

Respond ONLY with raw JSON:
{"isOffDay":true,"certainty":"sure"|"unsure","confidenceScore":80,"startDate":"${win.windowStart}","endDate":"${win.windowEnd}","hoursLost":null,"parties":["Broker"],"reasonId":"brk_detention","loadNo":"${win.loadNo}","whyLate":"1-2 concise sentences explaining actual delivery & why late","verifyWith":"what to check with email/dispatchers if unsure, else empty string","note":"concise Off Day note ready to save"}`;

    try {
      const raw = await callLocalAiChat({
        prompt,
        temperature: 0.1,
        formatJson: true,
        timeoutMs: 90_000,
      });
      const parsed = parseLooseJson<Record<string, any>>(raw);
      if (parsed && typeof parsed === 'object') {
        const isOffDay = parsed.isOffDay !== false;
        const rawParties: OffdayParty[] = [];
        const pInput = Array.isArray(parsed.parties) ? parsed.parties : parsed.party ? [parsed.party] : [];
        for (const p of pInput) {
          if (isOffdayParty(p) && !rawParties.includes(p)) rawParties.push(p);
        }
        const finalParties: OffdayParty[] = rawParties.length ? rawParties : decision.parties;
        const pickedReason = pickBestReasonId(finalParties, String(parsed.reasonId || decision.reasonId), reasons);

        const aiStart = typeof parsed.startDate === 'string' && isYmd(parsed.startDate.trim()) ? parsed.startDate.trim() : win.windowStart;
        const aiEnd = typeof parsed.endDate === 'string' && isYmd(parsed.endDate.trim()) ? parsed.endDate.trim() : win.windowEnd;
        if (aiStart <= aiEnd) {
          startDate = aiStart;
          endDate = aiEnd;
        }

        const rawHrs = parsed.hoursLost;
        if (rawHrs !== null && rawHrs !== undefined && rawHrs !== '' && startDate === endDate) {
          const n = Number(rawHrs);
          if (Number.isFinite(n) && n > 0 && n < 24) hoursLost = Math.round(n * 10) / 10;
        }

        const certainty: 'sure' | 'unsure' =
          parsed.certainty === 'sure' && evidence.length > 0 && !evidence.some((e) => e.ocrStatus === 'manual_check')
            ? 'sure'
            : parsed.certainty === 'unsure'
            ? 'unsure'
            : decision.certainty;

        const confNum = Number(parsed.confidenceScore);
        const confidenceScore = Number.isFinite(confNum)
          ? Math.max(5, Math.min(100, Math.round(confNum)))
          : certainty === 'sure'
          ? 85
          : 45;

        const whyLate = String(parsed.whyLate || '').trim().slice(0, 320) || decision.whyLate;
        const verifyWith =
          certainty === 'unsure'
            ? String(parsed.verifyWith || '').trim().slice(0, 300) ||
              decision.verifyWith ||
              'Verify with email & dispatchers to confirm exact delivery time and responsible party.'
            : '';
        const note = String(parsed.note || '').trim().slice(0, 400) || decision.note;
        if (typeof parsed.loadNo === 'string' && parsed.loadNo.trim()) {
          loadNo = parsed.loadNo.trim().slice(0, 40);
        }

        decision = {
          isOffDay,
          certainty,
          confidenceScore,
          parties: finalParties,
          reasonId: pickedReason.id,
          whyLate,
          verifyWith,
          note,
        };
      }
    } catch (err) {
      console.warn(`[LocalAI] Window analysis fallback for ${truck.unit || truck.chatId} (${win.id}):`, (err as any)?.message || err);
    }
  }

  if (!decision.isOffDay) return null;

  const picked = pickBestReasonId(decision.parties, decision.reasonId, reasons);
  const status: 'pending' | 'already_logged' = loggedOffdays.length > 0 ? 'already_logged' : 'pending';

  return {
    id: win.id,
    unit: truck.unit,
    driver: truck.driver,
    chatId: truck.chatId,
    chatTitle: truck.chatTitle,
    triggerType: win.triggerType,
    gapId: win.gap?.id,
    certainty: decision.certainty,
    confidenceScore: decision.confidenceScore,
    status,
    startDate,
    endDate,
    hoursLost,
    parties: decision.parties,
    reasonId: picked.id,
    reasonName: picked.name,
    loadNo,
    scheduledDel: win.scheduledDel,
    actualDel: win.actualDelStr,
    actualDelSource: win.actualDelSource,
    deliveryDelayHours: win.deliveryDelayHours,
    nextPu: win.nextPu,
    gapHours: win.gapHours,
    whyLate: decision.whyLate,
    verifyWith: decision.verifyWith,
    note: decision.note,
    evidence: evidence.slice(0, 10),
    loggedOffdays,
  };
}

// ───────────────────────── Truck Full-Chat Investigation Orchestrator ─────────────────────────

export async function investigateTruckChatWithLocalAi(params: {
  truck: TruckAuditResult;
  chatMessages: AuditChatMessage[];
  fromDate: string;
  toDate: string;
  reasons: OffdayReason[];
  loggedIncidents: OffdayIncident[];
  reasonMap: Map<string, string>;
  today: string;
  localAiOnline: boolean;
  enableOcr: boolean;
  maxOcrItems?: number;
  downloadMedia?: (chatId: string, messageId: number) => Promise<Buffer | null>;
}): Promise<{
  proposals: OffdayProposal[];
  actualByLoadMsgId: Map<number, ActualDeliveryInfo>;
  chatStats: TruckChatStats;
}> {
  const {
    truck,
    chatMessages,
    fromDate,
    toDate,
    reasons,
    loggedIncidents,
    reasonMap,
    today,
    localAiOnline,
    enableOcr,
  } = params;

  const ocrByMsgId = new Map<number, DocumentOcrResult[]>();
  let ocrScanned = 0;
  let ocrFromCache = 0;
  let camScannerCount = 0;
  let camScannerManualCheck = 0;
  let bolPodCount = 0;

  for (const m of chatMessages) {
    const k = classifyChatMessageKind(m);
    if (k === 'pod' || k === 'bol') bolPodCount++;
    if (k === 'camscanner') camScannerCount++;
  }

  // 1. Run Local OCR on prioritized BOL/POD photos, PDFs, and CamScanner links
  if (enableOcr && chatMessages.length > 0) {
    const candidates = selectMediaForOcr(chatMessages, truck.loadsInRange, truck.gaps, params.maxOcrItems ?? 25);

    for (const cand of candidates) {
      const msgDateET = `${cand.msg.dateET} ${cand.msg.timeET}`;
      let ocrRes: DocumentOcrResult | null = null;

      if (cand.kind === 'camscanner' && cand.camScannerUrl) {
        const beforeCached = Boolean(getCachedOcr(cand.cacheKey));
        ocrRes = await fetchAndOcrCamScannerUrl({
          url: cand.camScannerUrl,
          caption: cand.msg.text,
          msgDateET,
        });
        if (beforeCached) ocrFromCache++;
        else ocrScanned++;
        if (ocrRes.status === 'manual_check') camScannerManualCheck++;
      } else {
        const cached = getCachedOcr(cand.cacheKey);
        if (cached) {
          ocrRes = cached;
          ocrFromCache++;
        } else if (params.downloadMedia && localAiOnline) {
          const buf = await params.downloadMedia(cand.msg.chatId, cand.msg.messageId);
          if (buf) {
            if (cand.kind === 'pdf') {
              ocrRes = await ocrTruckingPdf({
                cacheKey: cand.cacheKey,
                pdfBuffer: buf,
                caption: cand.msg.text,
                msgDateET,
              });
            } else {
              ocrRes = await ocrTruckingImage({
                cacheKey: cand.cacheKey,
                sourceType: 'photo',
                imageBuffers: [buf],
                caption: cand.msg.text,
                msgDateET,
              });
            }
            ocrScanned++;
          }
        }
      }

      if (ocrRes) {
        const arr = ocrByMsgId.get(cand.msg.messageId) ?? [];
        arr.push(ocrRes);
        ocrByMsgId.set(cand.msg.messageId, arr);
      }
    }
  }

  // 2. Match BOL/POD & driver messages to loads to determine ACTUAL delivery dates/times
  const { actualByLoadMsgId, lateDeliveriesCount } = enrichLoadsWithActualDelivery(
    truck.loadsInRange,
    chatMessages,
    ocrByMsgId
  );

  // Attach actual delivery info onto each load object for UI display
  for (const load of truck.loadsInRange) {
    const act = actualByLoadMsgId.get(load.messageId);
    if (act) {
      load.actualDelDate = act.actualDelDate;
      load.actualDelTime = act.actualDelTime;
      load.actualDelSource = act.actualDelSource;
      load.deliveryDelayHours = act.deliveryDelayHours;
    }
  }

  // 3. Identify candidate downtime windows (gaps + late deliveries + empty stretches + explicit chat incidents)
  const windows = identifyCandidateWindows(truck, actualByLoadMsgId, chatMessages, fromDate, toDate);

  // Lookup existing logged off days for this truck
  const unitOffdays = loggedIncidents.filter((e) => !e.voided && truck.unit && e.unit === truck.unit);
  const findLogged = (start: string, end: string): LoggedOffdayRef[] => {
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

  // 4. Analyze each candidate window with Local AI (ALWAYS local!)
  const proposals: OffdayProposal[] = [];
  for (const win of windows) {
    const searchStart = win.gap?.prevDelDate || win.windowStart;
    const searchEnd = win.gap?.nextPuDate || win.windowEnd;
    const ctxMsgs = chatMessages.filter((m) => {
      if (m.dateET < searchStart || m.dateET > searchEnd) return false;
      if (win.gap?.prevDelTime && m.dateET === win.gap.prevDelDate && m.timeET) {
        // Ignore messages sent well before previous delivery on the same day
        const prevStartMs = toUtcMs(win.gap.prevDelDate, win.gap.prevDelTime) - 2 * 3_600_000;
        const msgMs = toUtcMs(m.dateET, m.timeET);
        if (msgMs < prevStartMs) return false;
      }
      if (win.gap?.nextPuTime && m.dateET === win.gap.nextPuDate && m.timeET) {
        const nextEndMs = toUtcMs(win.gap.nextPuDate, win.gap.nextPuTime) + 2 * 3_600_000;
        const msgMs = toUtcMs(m.dateET, m.timeET);
        if (msgMs > nextEndMs) return false;
      }
      return true;
    });
    const logged = findLogged(win.windowStart, win.windowEnd);

    const proposal = await analyzeWindowWithLocalAi({
      truck,
      win,
      contextMessages: ctxMsgs,
      ocrByMsgId,
      reasons,
      localAiOnline,
      loggedOffdays: logged,
    });
    if (proposal) proposals.push(proposal);
  }

  const chatStats: TruckChatStats = {
    totalMessages: chatMessages.length,
    bolPodCount,
    ocrScanned,
    ocrFromCache,
    camScannerCount,
    camScannerManualCheck,
    lateDeliveries: lateDeliveriesCount,
    proposalsSure: proposals.filter((p) => p.status === 'pending' && p.certainty === 'sure').length,
    proposalsUnsure: proposals.filter((p) => p.status === 'pending' && p.certainty === 'unsure').length,
    proposalsAlreadyLogged: proposals.filter((p) => p.status === 'already_logged').length,
  };

  return { proposals, actualByLoadMsgId, chatStats };
}
