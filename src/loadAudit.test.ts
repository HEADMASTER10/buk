import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeTruckLoads,
  buildLoadAuditXlsx,
  cachedLoadFromRow,
  cachedLoadToRow,
  extractLoadRegex,
  extractUnitFromChatTitle,
  normalizeDateYmd,
  normalizeTime24,
  type CachedExtraction,
  type ExtractedLoad,
} from './loadAudit.js';
import { readXlsxSheets, type OffdayIncident } from './offdays.js';
import { getMaxPinnedMessageId, getPinnedSnapshots, getPinnedState, initPinnedStore, markChatSeeded, upsertPinnedMessage, type PinnedBackend } from './pinned.js';

function makeSnap(messageId: number, text: string) {
  return {
    chatId: '-100123456',
    chatTitle: 'TR 102 - Alex',
    messageId,
    text,
    editDate: 0,
    messageUrl: `https://t.me/c/123456/${messageId}`,
    lastScannedAt: '2026-12-25T12:00:00.000Z',
  };
}

function makeLoad(overrides: Partial<ExtractedLoad> & { messageId: number }): ExtractedLoad {
  const puDate = overrides.puDate ?? '2026-12-01';
  const delDate = overrides.delDate ?? puDate;
  const puTime = overrides.puTime !== undefined ? overrides.puTime : '08:00';
  const delTime = overrides.delTime !== undefined ? overrides.delTime : '14:00';
  return {
    chatId: '-100123456',
    chatTitle: 'TR 102 - Alex',
    unit: '102',
    messageUrl: `https://t.me/c/123456/${overrides.messageId}`,
    editDate: 0,
    lastScannedAt: '2026-12-25T12:00:00.000Z',
    isLoad: true,
    loadNumber: `LD${overrides.messageId}`,
    broker: 'TQL',
    origin: 'Chicago, IL',
    destination: 'Dallas, TX',
    puDate,
    puTime,
    puDateTime: puDate ? `${puDate}T${puTime ?? '00:00'}` : null,
    delDate,
    delTime,
    delDateTime: delDate ? `${delDate}T${delTime ?? '00:00'}` : null,
    statusNote: '',
    confidence: 'high',
    rawText: 'Load details',
    extractedBy: 'regex',
    ...overrides,
  };
}

describe('AI Load Audit — Chat Matching & Normalization', () => {
  it('matches truck Telegram chat titles to unit numbers and ignores non-truck channels', () => {
    const known = new Set(['102', '126B', '304', 'S009']);
    assert.equal(extractUnitFromChatTitle('TR 102 - Alex', known), '102');
    assert.equal(extractUnitFromChatTitle('TR-102 Dispatch', known), '102');
    assert.equal(extractUnitFromChatTitle('Unit 126B Mike', known), '126B');
    assert.equal(extractUnitFromChatTitle('ALTUM 304 Byron', known), '304');
    assert.equal(extractUnitFromChatTitle('S009 Team', known), 'S009');
    assert.equal(extractUnitFromChatTitle('BUK charges', known), null);
    assert.equal(extractUnitFromChatTitle('BUK REIMBURSEMENTS', known), null);
    assert.equal(extractUnitFromChatTitle('General', known), null);
  });

  it('normalizes 12h/24h times and date strings cleanly', () => {
    assert.equal(normalizeTime24('10:00 PM'), '22:00');
    assert.equal(normalizeTime24('8:30 am'), '08:30');
    assert.equal(normalizeTime24('12:00 AM'), '00:00');
    assert.equal(normalizeTime24('14:15'), '14:15');
    assert.equal(normalizeDateYmd('12/04', 2026), '2026-12-04');
    assert.equal(normalizeDateYmd('Dec 4th, 2026', 2026), '2026-12-04');
    assert.equal(normalizeDateYmd('2026-12-05'), '2026-12-05');
  });

  it('extracts PU/DEL dates & times via regex fallback and ignores non-load pins', () => {
    const loadPin = makeSnap(
      10,
      `Load #6596682
Broker: CH Robinson
PU: 12/04 08:00 AM Chicago, IL
DEL: 12/04 10:00 PM Memphis, TN`
    );
    const parsed = extractLoadRegex(loadPin, '102', 2026);
    assert.equal(parsed.isLoad, true);
    assert.equal(parsed.loadNumber, '6596682');
    assert.equal(parsed.puDate, '2026-12-04');
    assert.equal(parsed.puTime, '08:00');
    assert.equal(parsed.delDate, '2026-12-04');
    assert.equal(parsed.delTime, '22:00');

    const infoPin = makeSnap(
      11,
      `Truck 102 Info:
VIN: 1FUJHHDR1LL123456
ELD login: alex102 / pass123`
    );
    const parsedInfo = extractLoadRegex(infoPin, '102', 2026);
    assert.equal(parsedInfo.isLoad, false);

    // Real BUK multi-line format with typo month (077/25/2026) and ASAP pickup
    const bukPin = makeSnap(
      49,
      `Load# 23648211
PU 4507152242
=============
PU# 1 📍

Amcor Rigid Plastics*
6974 SCHANTZ ROAD
Allentown, PA 18106

Date/Time: 077/25/2026 8pm
=============
DEL# 2📍

Pepsi Bottling Company
4930 SOUTH WATER
Wichita, KS 67217

Date/Time: 07/28/26 8am`
    );
    const parsedBuk = extractLoadRegex(bukPin, '102', 2026);
    assert.equal(parsedBuk.isLoad, true);
    assert.equal(parsedBuk.loadNumber, '23648211');
    assert.equal(parsedBuk.puDate, '2026-07-25');
    assert.equal(parsedBuk.puTime, '20:00');
    assert.equal(parsedBuk.delDate, '2026-07-28');
    assert.equal(parsedBuk.delTime, '08:00');

    const asapPin = {
      ...makeSnap(
        267,
        `Load# 2444860
PU# 1 📍
RADICI PLASTICS
Date/Time: ASAP
=============
DEL# 2📍
HENGST
Date/Time: 07/30/2026 8am`
      ),
      msgDate: Math.floor(Date.parse('2026-07-29T14:30:00Z') / 1000),
    };
    const parsedAsap = extractLoadRegex(asapPin, '102', 2026);
    assert.equal(parsedAsap.isLoad, true);
    assert.equal(parsedAsap.puDate, '2026-07-29');
    assert.equal(parsedAsap.puTime, '14:30');
    assert.equal(parsedAsap.delDate, '2026-07-30');
    assert.equal(parsedAsap.delTime, '08:00');
  });
});

describe('AI Load Audit — 6-Hour Gap, Overnight & Matrix Rules', () => {
  it('marks <=6h same-day turnaround OK, late-night DEL->morning PU Overnight, and >6h or late next-day Flagged', () => {
    const loads: ExtractedLoad[] = [
      // Load 1: Dec 2 07:00 -> Dec 2 11:00
      makeLoad({ messageId: 1, loadNumber: 'L1', puDate: '2026-12-02', puTime: '07:00', delDate: '2026-12-02', delTime: '11:00' }),
      // Load 2: Dec 2 15:00 -> Dec 4 22:00 (4h gap after L1 => OK!)
      makeLoad({ messageId: 2, loadNumber: 'L2', puDate: '2026-12-02', puTime: '15:00', delDate: '2026-12-04', delTime: '22:00' }),
      // Load 3: Dec 5 08:00 -> Dec 5 11:00 (10h overnight after Dec 4 22:00 DEL => OVERNIGHT!)
      makeLoad({ messageId: 3, loadNumber: 'L3', puDate: '2026-12-05', puTime: '08:00', delDate: '2026-12-05', delTime: '11:00' }),
      // Load 4: Dec 5 19:00 -> Dec 6 10:00 (8h daytime gap after Dec 5 11:00 DEL => FLAGGED minor!)
      makeLoad({ messageId: 4, loadNumber: 'L4', puDate: '2026-12-05', puTime: '19:00', delDate: '2026-12-06', delTime: '10:00' }),
      // Load 5: Dec 8 10:00 -> Dec 9 14:00 (48h multi-day gap after Dec 6 10:00 DEL => FLAGGED major!)
      makeLoad({ messageId: 5, loadNumber: 'L5', puDate: '2026-12-08', puTime: '10:00', delDate: '2026-12-09', delTime: '14:00' }),
    ];

    const loggedOffdays: OffdayIncident[] = [
      {
        id: 'od-1',
        version: 1,
        unit: '102',
        driver: 'Alex',
        startDate: '2026-12-07',
        endDate: '2026-12-07',
        ongoing: false,
        hoursLost: null,
        party: 'Shop/Truck',
        parties: ['Shop/Truck', 'Dispatch'],
        reasonId: 'shp_tires_brakes',
        loadNo: 'L5',
        note: 'Tire blowout + re-dispatch',
        source: 'manual',
        createdAt: '2026-12-07T12:00:00Z',
        createdBy: 'tester',
        savedAt: '2026-12-07T12:00:00Z',
        voided: false,
        voidReason: '',
      },
    ];

    const res = analyzeTruckLoads({
      unit: '102',
      driver: 'Alex',
      chatId: '-100123456',
      chatTitle: 'TR 102 - Alex',
      pinnedTotal: 5,
      loads,
      fromDate: '2026-12-01',
      toDate: '2026-12-10',
      maxGapHours: 6,
      loggedIncidents: loggedOffdays,
      reasonMap: new Map([['shp_tires_brakes', 'Tires / Brakes']]),
      today: '2026-12-10',
    });

    assert.equal(res.cells.length, 10);
    assert.equal(res.gaps.length, 4);

    // L1 -> L2: 4h => OK
    assert.equal(res.gaps[0].status, 'ok');
    assert.equal(res.gaps[0].gapHours, 4);

    // L2 -> L3: Dec 4 22:00 -> Dec 5 08:00 (10h) => overnight
    assert.equal(res.gaps[1].status, 'overnight');
    assert.equal(res.gaps[1].gapHours, 10);

    // L3 -> L4: Dec 5 11:00 -> Dec 5 19:00 (8h > 6h) => flagged minor, unlogged
    assert.equal(res.gaps[2].status, 'flagged');
    assert.equal(res.gaps[2].severity, 'minor');
    assert.equal(res.gaps[2].gapHours, 8);
    assert.equal(res.gaps[2].loggedOffdays.length, 0);

    // L4 -> L5: Dec 6 10:00 -> Dec 8 10:00 (48h) => flagged major, cross-referenced as logged on Dec 7!
    assert.equal(res.gaps[3].status, 'flagged');
    assert.equal(res.gaps[3].severity, 'major');
    assert.equal(res.gaps[3].gapHours, 48);
    assert.equal(res.gaps[3].loggedOffdays.length, 1);
    assert.deepEqual(res.gaps[3].loggedOffdays[0].parties, ['Shop/Truck', 'Dispatch']);

    assert.equal(res.okCount, 1);
    assert.equal(res.overnightCount, 1);
    assert.equal(res.flaggedCount, 2);
    assert.equal(res.majorFlaggedCount, 1);
    assert.equal(res.unloggedFlaggedCount, 1);

    // Check matrix cells
    const cellDec2 = res.cells.find((c) => c.date === '2026-12-02');
    const cellDec5 = res.cells.find((c) => c.date === '2026-12-05');
    const cellDec7 = res.cells.find((c) => c.date === '2026-12-07');
    assert.equal(cellDec2?.status, 'ok_turnaround');
    assert.equal(cellDec5?.status, 'flagged_minor'); // minor flag outranks overnight on same day
    assert.equal(cellDec7?.status, 'flagged_major');
    assert.equal(cellDec7?.hasLoggedOffday, true);
  });

  it('flags late-night DEL on 4th when next PU on 5th is late afternoon (exceeds overnight window)', () => {
    const loads: ExtractedLoad[] = [
      makeLoad({ messageId: 20, loadNumber: 'A1', puDate: '2026-12-04', puTime: '08:00', delDate: '2026-12-04', delTime: '22:00' }),
      makeLoad({ messageId: 21, loadNumber: 'A2', puDate: '2026-12-05', puTime: '15:00', delDate: '2026-12-06', delTime: '10:00' }),
    ];
    const res = analyzeTruckLoads({
      unit: '102',
      driver: 'Alex',
      chatId: '-100123456',
      chatTitle: 'TR 102',
      pinnedTotal: 2,
      loads,
      fromDate: '2026-12-01',
      toDate: '2026-12-10',
      maxGapHours: 6,
    });
    assert.equal(res.gaps.length, 1);
    assert.equal(res.gaps[0].gapHours, 17);
    assert.equal(res.gaps[0].status, 'flagged');
    assert.equal(res.gaps[0].severity, 'minor');
  });

  it('round-trips saved AI load rows for the ai_load_audit Google Sheets tab and builds a valid 2-sheet .xlsx export', () => {
    const cached: CachedExtraction = {
      cacheKey: '-100123456:20:abc123def4567890',
      unit: '102',
      chatId: '-100123456',
      chatTitle: 'TR 102 - Alex',
      messageId: 20,
      textHash: 'abc123def4567890',
      messageUrl: 'https://t.me/c/123456/20',
      updatedAt: '2026-12-25T18:00:00.000Z',
      data: {
        isLoad: true,
        loadNumber: '6596682',
        broker: 'TQL',
        origin: 'Chicago, IL',
        destination: 'Dallas, TX',
        puDate: '2026-12-04',
        puTime: '08:00',
        puDateTime: '2026-12-04T08:00',
        delDate: '2026-12-04',
        delTime: '22:00',
        delDateTime: '2026-12-04T22:00',
        statusNote: 'FCFS',
        confidence: 'high',
        extractedBy: 'groq',
      },
    };

    const row = cachedLoadToRow(cached);
    assert.equal(row.length, 20);
    const restored = cachedLoadFromRow(row);
    assert.deepEqual(restored, cached);

    const loads: ExtractedLoad[] = [
      makeLoad({ messageId: 20, loadNumber: '6596682', puDate: '2026-12-04', puTime: '08:00', delDate: '2026-12-04', delTime: '22:00' }),
      makeLoad({ messageId: 21, loadNumber: '6596999', puDate: '2026-12-05', puTime: '15:00', delDate: '2026-12-06', delTime: '10:00' }),
    ];
    const audit = analyzeTruckLoads({
      unit: '102',
      driver: 'Alex',
      chatId: '-100123456',
      chatTitle: 'TR 102 - Alex',
      pinnedTotal: 2,
      loads,
      fromDate: '2026-12-01',
      toDate: '2026-12-10',
      maxGapHours: 6,
    });

    const buf = buildLoadAuditXlsx({ trucks: [audit], fromDate: '2026-12-01', toDate: '2026-12-10', maxGapHours: 6 });
    const sheets = readXlsxSheets(buf);
    assert.equal(sheets.length, 2);
    assert.equal(sheets[0].name, 'AI Analyzed Loads');
    assert.equal(sheets[1].name, 'Load Gaps (6h)');
    assert.equal(sheets[0].rows[1].cells.D, '6596682');
    assert.equal(sheets[1].rows[1].cells.I, '17');
    assert.equal(sheets[1].rows[1].cells.J, 'FLAGGED');
  });
});

describe('Pinned Tracker — Isolation & Backfill Alert Guard', () => {
  it('purges historical backfill new_pin alerts on startup while preserving recent new_pin and edit alerts', async () => {
    const saved: Record<string, unknown[][]> = {};
    const mockBe: PinnedBackend = {
      async read() {
        return [];
      },
      async readMany() {
        return {
          pinned_snapshots: [],
          pinned_events: [
            // Historical backfill alert: message from 10 days ago detected today -> MUST BE PURGED
            ['old-backfill', 'new_pin', '-1001', 'TR 102', 'Disp', 10, '', '2026-12-10T10:00:00.000Z', '2026-12-25T18:00:00.000Z', 'New pinned message', 'Old load', '[]', false],
            // Real recent new_pin: pinned 5 min before detection -> MUST BE KEPT
            ['real-new', 'new_pin', '-1001', 'TR 102', 'Disp', 50, '', '2026-12-25T17:55:00.000Z', '2026-12-25T18:00:00.000Z', 'New pinned message', 'Fresh load', '[]', false],
            // Real edit on an old message -> MUST BE KEPT
            ['real-edit', 'edit', '-1001', 'TR 102', 'Disp', 10, '', '2026-12-25T17:50:00.000Z', '2026-12-25T18:00:00.000Z', '1 added', '', '[]', false],
          ],
          pinned_state: [['seeded_chat', '-1001']],
        };
      },
      async replace(tab, rows) {
        saved[tab] = rows;
      },
    };

    await initPinnedStore(mockBe);
    const st = getPinnedState();
    assert.deepEqual(
      st.edits.map((e) => e.id).sort(),
      ['real-edit', 'real-new']
    );
    assert.equal(saved.pinned_events?.length, 2);

    // Periodic scan seeing an old historical message (5 days old) on a seeded chat MUST NOT emit an alert
    markChatSeeded('-1001');
    const fiveDaysAgoSec = Math.floor((Date.now() - 5 * 86_400_000) / 1000);
    const evtOld = upsertPinnedMessage({
      chatId: '-1001',
      chatTitle: 'TR 102',
      messageId: 9,
      text: 'Old historical load from 5 days ago',
      editDate: 0,
      msgDate: fiveDaysAgoSec,
      messageUrl: null,
    });
    assert.equal(evtOld, null);

    // Recent real pin (2 minutes ago) with higher messageId MUST still emit an alert
    const twoMinAgoSec = Math.floor((Date.now() - 120_000) / 1000);
    const prevMax = getMaxPinnedMessageId('-1001');
    const evtFresh = upsertPinnedMessage({
      chatId: '-1001',
      chatTitle: 'TR 102',
      messageId: 51,
      text: 'Brand new load just pinned',
      editDate: 0,
      msgDate: twoMinAgoSec,
      messageUrl: null,
      prevMaxMessageId: prevMax,
    });
    assert.ok(evtFresh);
    assert.equal(evtFresh.kind, 'new_pin');

    // Backfilling an older historical pin (messageId <= prevMax, even if recent) MUST save in snapshots silently with NO alert
    const watermark = getMaxPinnedMessageId('-1001');
    assert.equal(watermark, 51);
    const evtOlderBackfill = upsertPinnedMessage({
      chatId: '-1001',
      chatTitle: 'TR 102',
      messageId: 40,
      text: 'Older historical pin #40 backfilled during deep scan',
      editDate: 0,
      msgDate: twoMinAgoSec,
      messageUrl: null,
      prevMaxMessageId: watermark,
    });
    assert.equal(evtOlderBackfill, null);
    assert.ok(
      getPinnedSnapshots().some((s) => s.chatId === '-1001' && s.messageId === 40),
      'Historical pin must still be stored in snapshots so Active Pins & AI Audit see all pins'
    );
  });
});
