import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeTruckLoads,
  buildLoadAuditXlsx,
  cachedLoadFromRow,
  cachedLoadToRow,
  discoverTruckGroups,
  extractLoadRegex,
  extractUnitFromChatTitle,
  normalizeDateYmd,
  normalizeTime24,
  storedProposalFromRow,
  storedProposalToRow,
  type CachedExtraction,
  type ExtractedLoad,
} from './loadAudit.js';
import { DEFAULT_REASONS, isYmd, readXlsxSheets, type OffdayIncident, type OffdayReason } from './offdays.js';
import { extractCamScannerUrls, parseLooseJson, type DocumentOcrResult } from './localAi.js';
import {
  classifyChatMessageKind,
  enrichLoadsWithActualDelivery,
  identifyCandidateWindows,
  investigateTruckChatWithLocalAi,
  selectMediaForOcr,
} from './chatOffdayAnalyzer.js';
import type { AuditChatMessage } from './telegram.js';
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
    assert.equal(extractUnitFromChatTitle('Inactive ALT 306 Shawndrae Guidry', known), '306');
    assert.equal(extractUnitFromChatTitle('Sirius 305 Alberto Gonzalez Altum', known), '305');
    assert.equal(extractUnitFromChatTitle('S009 Team', known), 'S009');
    assert.equal(extractUnitFromChatTitle('BUK charges', known), null);
    assert.equal(extractUnitFromChatTitle('BUK REIMBURSEMENTS', known), null);
    assert.equal(extractUnitFromChatTitle('General', known), null);
  });

  it('discovers ALL Telegram groups (active trucks, inactive trucks, new drivers, and non-truck groups) sorted cleanly', () => {
    const snaps = [
      {
        chatId: '-1001',
        chatTitle: 'BUK charges',
        messageId: 1,
        text: 'charge',
        editDate: 0,
        messageUrl: null,
        lastScannedAt: '2026-12-25T10:00:00Z',
      },
      {
        chatId: '-1002',
        chatTitle: 'Inactive ALT 306 Shawndrae Guidry',
        messageId: 2,
        text: 'load',
        editDate: 0,
        messageUrl: null,
        lastScannedAt: '2026-12-25T10:00:00Z',
      },
      {
        chatId: '-1003',
        chatTitle: 'BUK 102 EDWARD MOORE',
        messageId: 3,
        text: 'load',
        editDate: 0,
        messageUrl: null,
        lastScannedAt: '2026-12-25T10:00:00Z',
      },
      {
        chatId: '-1004',
        chatTitle: 'Sirius 306 New Driver',
        messageId: 4,
        text: 'load',
        editDate: 0,
        messageUrl: null,
        lastScannedAt: '2026-12-25T10:00:00Z',
      },
    ];
    const groups = discoverTruckGroups(
      snaps,
      new Set(['102', '306']),
      new Map([['102', 'Edward Moore']]),
      new Set(['102']) // only 102 is currently active in fleet sheet
    );
    assert.equal(groups.length, 4);
    // Order: Active truck (102) -> Inactive trucks (306 inactive title & 306 not in activeUnits) -> Other group (BUK charges)
    assert.equal(groups[0].chatId, '-1003');
    assert.equal(groups[0].unit, '102');
    assert.equal(groups[0].isTruckGroup, true);
    assert.equal(groups[0].inactive, false);

    assert.equal(groups[1].unit, '306');
    assert.equal(groups[1].isTruckGroup, true);
    assert.equal(groups[1].inactive, true);

    assert.equal(groups[2].unit, '306');
    assert.equal(groups[2].isTruckGroup, true);
    assert.equal(groups[2].inactive, true);

    assert.equal(groups[3].chatId, '-1001');
    assert.equal(groups[3].unit, '');
    assert.equal(groups[3].isTruckGroup, false);

    // Distinct chatIds sharing unit 306 must produce distinct gap IDs
    const loadsA = [
      makeLoad({ chatId: '-1002', unit: '306', messageId: 10, puDate: '2026-12-01', puTime: '08:00', delDate: '2026-12-01', delTime: '12:00' }),
      makeLoad({ chatId: '-1002', unit: '306', messageId: 11, puDate: '2026-12-03', puTime: '08:00', delDate: '2026-12-03', delTime: '14:00' }),
    ];
    const loadsB = [
      makeLoad({ chatId: '-1004', unit: '306', messageId: 10, puDate: '2026-12-01', puTime: '08:00', delDate: '2026-12-01', delTime: '12:00' }),
      makeLoad({ chatId: '-1004', unit: '306', messageId: 11, puDate: '2026-12-03', puTime: '08:00', delDate: '2026-12-03', delTime: '14:00' }),
    ];
    const resA = analyzeTruckLoads({ unit: '306', driver: '', chatId: '-1002', chatTitle: 'Inactive ALT 306', pinnedTotal: 2, loads: loadsA, fromDate: '2026-12-01', toDate: '2026-12-10' });
    const resB = analyzeTruckLoads({ unit: '306', driver: '', chatId: '-1004', chatTitle: 'Sirius 306 New Driver', pinnedTotal: 2, loads: loadsB, fromDate: '2026-12-01', toDate: '2026-12-10' });
    assert.notEqual(resA.gaps[0].id, resB.gaps[0].id);
  });

  it('normalizes 12h/24h times and date strings cleanly', () => {
    assert.equal(normalizeTime24('10:00 PM'), '22:00');
    assert.equal(normalizeTime24('8:30 am'), '08:30');
    assert.equal(normalizeTime24('12:00 AM'), '00:00');
    assert.equal(normalizeTime24('14:15'), '14:15');
    assert.equal(normalizeDateYmd('12/04', 2026), '2026-12-04');
    assert.equal(normalizeDateYmd('Dec 4th, 2026', 2026), '2026-12-04');
    assert.equal(normalizeDateYmd('2026-12-05'), '2026-12-05');

    // Out-of-range dates & non-date ratios (e.g. 24/7, 30/01/2026) must return false/null, never throw RangeError: Invalid time value
    assert.equal(isYmd('2026-30-01'), false);
    assert.equal(isYmd('2026-24-07'), false);
    assert.equal(isYmd('2026-00-01'), false);
    assert.equal(isYmd('2026-02-30'), false);
    assert.equal(normalizeDateYmd('30/01/2026', 2026), null);
    assert.equal(normalizeDateYmd('24/7', 2026), null);
    assert.equal(normalizeDateYmd('2026-30-01', 2026), null);
    assert.equal(normalizeDateYmd('41.00-41', 2026), null);
  });

  it('handles typo dates (30/01/2026) and 24/7 facility strings without throwing Invalid time value', () => {
    const unit112Pin = makeSnap(
      1859,
      `Load# 9711651
=============
PICK UP
TIME: 09/29/2026 19:00
Bay Baby Produce
=============
DELIVERY
TIME : 30/01/2026 00:30 AM
Legacy Farms`
    );
    const parsed112 = extractLoadRegex(unit112Pin, '112', 2026);
    assert.equal(parsed112.isLoad, true);
    assert.equal(parsed112.puDate, '2026-09-29');
    assert.equal(parsed112.puTime, '19:00');
    assert.equal(parsed112.delDate, null);

    const straight247Pin = makeSnap(
      747,
      `Load# 25039569
=============
PICK UP
TIME: 12/18/2026 @ 4:00 PM
=============
DELIVERY
TIME: STRAIGHT 24/7`
    );
    const parsed247 = extractLoadRegex(straight247Pin, '997', 2026);
    assert.equal(parsed247.isLoad, true);
    assert.equal(parsed247.puDate, '2026-12-18');
    assert.equal(parsed247.delDate, null);

    const fcfsWithDatePin = makeSnap(
      748,
      `Load# 25039570
PICK UP: 12/18/2026 08:00 AM
DELIVERY: FCFS 24/7 12/19`
    );
    const parsedFcfs = extractLoadRegex(fcfsWithDatePin, '997', 2026);
    assert.equal(parsedFcfs.puDate, '2026-12-18');
    assert.equal(parsedFcfs.delDate, '2026-12-19');

    // Malformed dates in cached rows or passed directly to analyzeTruckLoads must not throw
    const badRow = [
      '112', 'Inactive BUK 112 SCOTT HUDSON', '9711651',
      '2026-09-29', '19:00', '2026-30-01', '00:30',
      '', '', '', '', true, 'medium', 'groq', '', '2026-12-28T00:00:00Z',
      '-1004467355525:1859:abc', '-1004467355525', 1859, 'abc',
    ];
    const restoredBad = cachedLoadFromRow(badRow);
    assert.ok(restoredBad);
    assert.equal(restoredBad.data.puDate, '2026-09-29');
    assert.equal(restoredBad.data.delDate, null);

    const analyzed = analyzeTruckLoads({
      unit: '112',
      driver: 'Scott Hudson',
      chatId: '-1004467355525',
      chatTitle: 'Inactive BUK 112 SCOTT HUDSON',
      pinnedTotal: 2,
      loads: [
        makeLoad({ messageId: 1859, puDate: '2026-12-01', delDate: '2026-30-01' }),
        makeLoad({ messageId: 1860, puDate: '2026-12-03', delDate: '2026-12-04' }),
      ],
      fromDate: '2026-12-01',
      toDate: '2026-12-10',
    });
    assert.equal(analyzed.loadsInRange.length, 2);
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
      msgDate: Math.floor(Date.parse('2026-07-29T14:30:00Z') / 1000), // 10:30 AM EDT
    };
    const parsedAsap = extractLoadRegex(asapPin, '102', 2026);
    assert.equal(parsedAsap.isLoad, true);
    assert.equal(parsedAsap.puDate, '2026-07-29');
    assert.equal(parsedAsap.puTime, '10:30');
    assert.equal(parsedAsap.delDate, '2026-07-30');
    assert.equal(parsedAsap.delTime, '08:00');
  });
});

describe('AI Load Audit — 8-Hour Gap, After-4PM Overnight & 2-Day Backwards Matrix Rules', () => {
  it('defaults to 8h, treats DEL >= 4 PM -> next-day PU as OK/overnight, and caps multi-day red marks to 2 days backwards from next PU', () => {
    const loads: ExtractedLoad[] = [
      // Load 1: Dec 2 07:00 -> Dec 2 11:00
      makeLoad({ messageId: 1, loadNumber: 'L1', puDate: '2026-12-02', puTime: '07:00', delDate: '2026-12-02', delTime: '11:00' }),
      // Load 2: Dec 2 18:30 -> Dec 4 16:30 (7.5h gap after L1 => OK under 8h default!)
      makeLoad({ messageId: 2, loadNumber: 'L2', puDate: '2026-12-02', puTime: '18:30', delDate: '2026-12-04', delTime: '16:30' }),
      // Load 3: Dec 5 11:00 -> Dec 5 13:00 (18.5h next-day after 4:30 PM DEL => OVERNIGHT OK, not flagged!)
      makeLoad({ messageId: 3, loadNumber: 'L3', puDate: '2026-12-05', puTime: '11:00', delDate: '2026-12-05', delTime: '13:00' }),
      // Load 4: Dec 5 22:00 -> Dec 6 09:00 (9h daytime gap after 1 PM DEL => FLAGGED minor!)
      makeLoad({ messageId: 4, loadNumber: 'L4', puDate: '2026-12-05', puTime: '22:00', delDate: '2026-12-06', delTime: '09:00' }),
      // Load 5: Dec 10 09:00 -> Dec 10 14:00 (96h 4-day gap after Dec 6 09:00 => FLAGGED major, ONLY Dec 9 & Dec 10 marked red!)
      makeLoad({ messageId: 5, loadNumber: 'L5', puDate: '2026-12-10', puTime: '09:00', delDate: '2026-12-10', delTime: '14:00' }),
    ];

    const loggedOffdays: OffdayIncident[] = [
      {
        id: 'od-1',
        version: 1,
        unit: '102',
        driver: 'Alex',
        startDate: '2026-12-09',
        endDate: '2026-12-09',
        ongoing: false,
        hoursLost: null,
        party: 'Shop/Truck',
        parties: ['Shop/Truck', 'Dispatch'],
        reasonId: 'shp_tires_brakes',
        loadNo: 'L5',
        note: 'Tire blowout + re-dispatch',
        source: 'manual',
        createdAt: '2026-12-09T12:00:00Z',
        createdBy: 'tester',
        savedAt: '2026-12-09T12:00:00Z',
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
      loggedIncidents: loggedOffdays,
      reasonMap: new Map([['shp_tires_brakes', 'Tires / Brakes']]),
      today: '2026-12-10',
    });

    assert.equal(res.cells.length, 10);
    assert.equal(res.gaps.length, 4);

    // L1 -> L2: 7.5h <= 8h default => OK
    assert.equal(res.gaps[0].status, 'ok');
    assert.equal(res.gaps[0].gapHours, 7.5);

    // L2 -> L3: Dec 4 16:30 (>= 4 PM) -> Dec 5 11:00 (18.5h < 24h) => overnight (NOT red-flagged!)
    assert.equal(res.gaps[1].status, 'overnight');
    assert.equal(res.gaps[1].gapHours, 18.5);

    // L3 -> L4: Dec 5 13:00 (< 4 PM) -> Dec 5 22:00 (9h > 8h) => flagged minor
    assert.equal(res.gaps[2].status, 'flagged');
    assert.equal(res.gaps[2].severity, 'minor');
    assert.equal(res.gaps[2].gapHours, 9);

    // L4 -> L5: Dec 6 09:00 -> Dec 10 09:00 (96h) => flagged major, ONLY 2 days backwards (Dec 9 & Dec 10) marked red!
    assert.equal(res.gaps[3].status, 'flagged');
    assert.equal(res.gaps[3].severity, 'major');
    assert.equal(res.gaps[3].gapHours, 96);
    assert.equal(res.gaps[3].loggedOffdays.length, 1);

    assert.equal(res.okCount, 1);
    assert.equal(res.overnightCount, 1);
    assert.equal(res.flaggedCount, 2);
    assert.equal(res.majorFlaggedCount, 1);

    // Matrix check: Dec 7 & Dec 8 are NOT painted red; ONLY Dec 9 & Dec 10 (2 days backwards from next PU) are red!
    assert.equal(res.cells.find((c) => c.date === '2026-12-02')?.status, 'ok_turnaround');
    assert.equal(res.cells.find((c) => c.date === '2026-12-07')?.status, 'empty');
    assert.equal(res.cells.find((c) => c.date === '2026-12-08')?.status, 'empty');
    assert.equal(res.cells.find((c) => c.date === '2026-12-09')?.status, 'flagged_major');
    assert.equal(res.cells.find((c) => c.date === '2026-12-10')?.status, 'flagged_major');
    assert.equal(res.cells.find((c) => c.date === '2026-12-09')?.hasLoggedOffday, true);
    const loggedRef = res.cells.find((c) => c.date === '2026-12-09')?.loggedOffdays[0];
    assert.equal(loggedRef?.id, 'od-1');
    assert.equal(loggedRef?.version, 1);
    assert.equal(loggedRef?.unit, '102');
    assert.equal(loggedRef?.reasonId, 'shp_tires_brakes');
    assert.equal(loggedRef?.loadNo, 'L5');
    assert.deepEqual(loggedRef?.parties, ['Shop/Truck', 'Dispatch']);
  });

  it('flags next-day pickup after 4 PM DEL only when gap reaches >= 24 hours', () => {
    const loads: ExtractedLoad[] = [
      makeLoad({ messageId: 20, loadNumber: 'A1', puDate: '2026-12-04', puTime: '08:00', delDate: '2026-12-04', delTime: '16:30' }),
      makeLoad({ messageId: 21, loadNumber: 'A2', puDate: '2026-12-05', puTime: '18:00', delDate: '2026-12-06', delTime: '10:00' }),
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
    });
    assert.equal(res.gaps.length, 1);
    assert.equal(res.gaps[0].gapHours, 25.5);
    assert.equal(res.gaps[0].status, 'flagged');
    assert.equal(res.gaps[0].severity, 'major');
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
      makeLoad({ messageId: 20, loadNumber: '6596682', puDate: '2026-12-04', puTime: '08:00', delDate: '2026-12-04', delTime: '14:00' }),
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
      maxGapHours: 8,
    });

    const buf = buildLoadAuditXlsx({ trucks: [audit], fromDate: '2026-12-01', toDate: '2026-12-10', maxGapHours: 8 });
    const sheets = readXlsxSheets(buf);
    assert.equal(sheets.length, 2);
    assert.equal(sheets[0].name, 'AI Analyzed Loads');
    assert.equal(sheets[1].name, 'Load Gaps (8h)');
    assert.equal(sheets[0].rows[1].cells.D, '6596682');
    assert.equal(sheets[1].rows[1].cells.I, '25');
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

describe('Local AI Full-Chat BOL/POD Evidence & Off-Day Proposals', () => {
  const activeReasons: OffdayReason[] = DEFAULT_REASONS.map((r) => ({ ...r, active: true }));

  function makeChatMsg(overrides: Partial<AuditChatMessage> & { messageId: number; dateET: string; timeET: string }): AuditChatMessage {
    const dateSec = Math.floor(Date.parse(`${overrides.dateET}T${overrides.timeET}:00Z`) / 1000);
    return {
      chatId: '-100123456',
      chatTitle: 'TR 102 - Alex',
      dateSec,
      senderName: 'Alex Driver',
      text: '',
      replyToMsgId: null,
      isPinned: false,
      mediaType: 'none',
      fileName: '',
      mimeType: '',
      messageUrl: `https://t.me/c/123456/${overrides.messageId}`,
      urls: [],
      ...overrides,
    };
  }

  it('extracts CamScanner links and parses loose LLM JSON responses cleanly', () => {
    const urls = extractCamScannerUrls(
      'Here is POD https://www.camscanner.com/share/show?encrypt_id=abc123. Also https://cc.co/16xyz!'
    );
    assert.deepEqual(urls, [
      'https://www.camscanner.com/share/show?encrypt_id=abc123',
      'https://cc.co/16xyz',
    ]);

    const parsed = parseLooseJson<{ ok: boolean }>('Sure! Here is JSON:\n```json\n{"ok":true}\n```');
    assert.deepEqual(parsed, { ok: true });
  });

  it('matches POD OCR & chat timestamps to compute actual delivery delay and classifies BOL/POD/CamScanner media', () => {
    const loads: ExtractedLoad[] = [
      makeLoad({
        messageId: 100,
        loadNumber: '6596682',
        puDate: '2026-12-04',
        puTime: '08:00',
        delDate: '2026-12-04',
        delTime: '12:00',
      }),
      makeLoad({
        messageId: 101,
        loadNumber: '6597001',
        puDate: '2026-12-06',
        puTime: '09:00',
        delDate: '2026-12-06',
        delTime: '15:00',
      }),
    ];

    const msgs: AuditChatMessage[] = [
      makeChatMsg({
        messageId: 201,
        dateET: '2026-12-04',
        timeET: '19:35',
        text: 'POD signed load 6596682, receiver held me 7 hours for detention',
        mediaType: 'photo',
        fileName: 'photo.jpg',
      }),
      makeChatMsg({
        messageId: 202,
        dateET: '2026-12-05',
        timeET: '10:00',
        text: 'Flat tire on trailer, waiting at tire shop for replacement',
      }),
    ];

    assert.equal(classifyChatMessageKind(msgs[0]), 'pod');
    assert.equal(classifyChatMessageKind(msgs[1]), 'shop');

    const ocrMap = new Map<number, DocumentOcrResult[]>([
      [
        201,
        [
          {
            cacheKey: 'tg:-100123456:201',
            sourceType: 'photo',
            status: 'ok',
            docType: 'POD',
            loadNumber: '6596682',
            actualDate: '2026-12-04',
            timeIn: '12:15',
            timeOut: '19:30',
            signed: true,
            lateOrIssueNote: '7h unloading detention',
            summary: 'Signed POD delivered 2026-12-04, IN 12:15 OUT 19:30',
            rawTextSnippet: 'IN 12:15 OUT 19:30',
            processedAt: '2026-12-29T00:00:00Z',
          },
        ],
      ],
    ]);

    const { actualByLoadMsgId, lateDeliveriesCount } = enrichLoadsWithActualDelivery(loads, msgs, ocrMap);
    const act = actualByLoadMsgId.get(100);
    assert.ok(act);
    assert.equal(act.actualDelDate, '2026-12-04');
    assert.equal(act.actualDelTime, '19:30');
    assert.equal(act.deliveryDelayHours, 7.5);
    assert.equal(lateDeliveriesCount, 1);

    const mediaPick = selectMediaForOcr(msgs, loads, [], 10);
    assert.equal(mediaPick.length, 1);
    assert.equal(mediaPick[0].msg.messageId, 201);
  });

  it('generates SURE proposals when chat explains downtime, UNSURE proposals with email/dispatcher check when silent, and marks already-logged overlaps', async () => {
    const loads: ExtractedLoad[] = [
      // Gap 1: Dec 2 12:00 -> Dec 4 10:00 (46h gap) — chat clearly explains flat tire in shop => SURE!
      makeLoad({ messageId: 1, loadNumber: 'L1', puDate: '2026-12-02', puTime: '07:00', delDate: '2026-12-02', delTime: '12:00' }),
      makeLoad({ messageId: 2, loadNumber: 'L2', puDate: '2026-12-04', puTime: '10:00', delDate: '2026-12-04', delTime: '14:00' }),
      // Gap 2: Dec 4 14:00 -> Dec 7 09:00 (67h gap) — NO chat messages => UNSURE (check email & dispatchers)!
      makeLoad({ messageId: 3, loadNumber: 'L3', puDate: '2026-12-07', puTime: '09:00', delDate: '2026-12-07', delTime: '13:00' }),
      // Gap 3: Dec 7 13:00 -> Dec 9 10:00 (45h gap) — already logged in Off Days => already_logged!
      makeLoad({ messageId: 4, loadNumber: 'L4', puDate: '2026-12-09', puTime: '10:00', delDate: '2026-12-09', delTime: '15:00' }),
    ];

    const logged: OffdayIncident[] = [
      {
        id: 'od-existing',
        version: 1,
        unit: '102',
        driver: 'Alex',
        startDate: '2026-12-08',
        endDate: '2026-12-08',
        ongoing: false,
        hoursLost: null,
        party: 'Home time',
        parties: ['Home time'],
        reasonId: 'hom_scheduled',
        loadNo: '',
        note: 'Home time',
        source: 'manual',
        createdAt: '2026-12-08T10:00:00Z',
        createdBy: 'mgr',
        savedAt: '2026-12-08T10:00:00Z',
        voided: false,
        voidReason: '',
      },
    ];

    const reasonMap = new Map(activeReasons.map((r) => [r.id, r.name]));
    const truck = analyzeTruckLoads({
      unit: '102',
      driver: 'Alex',
      chatId: '-100123456',
      chatTitle: 'TR 102 - Alex',
      pinnedTotal: 4,
      loads,
      fromDate: '2026-12-02',
      toDate: '2026-12-09',
      loggedIncidents: logged,
      reasonMap,
      today: '2026-12-10',
    });

    const chatMsgs: AuditChatMessage[] = [
      makeChatMsg({
        messageId: 301,
        dateET: '2026-12-02',
        timeET: '12:30',
        text: 'Empty, delivered L1 on time',
      }),
      makeChatMsg({
        messageId: 302,
        dateET: '2026-12-03',
        timeET: '09:15',
        text: 'Truck broke down, blowout flat tire, in shop waiting on repair',
      }),
    ];

    const windows = identifyCandidateWindows(truck, new Map(), chatMsgs, '2026-12-02', '2026-12-09');
    assert.equal(windows.length, 3);

    const inv = await investigateTruckChatWithLocalAi({
      truck,
      chatMessages: chatMsgs,
      fromDate: '2026-12-02',
      toDate: '2026-12-09',
      reasons: activeReasons,
      loggedIncidents: logged,
      reasonMap,
      today: '2026-12-10',
      localAiOnline: false, // deterministic heuristic test mode
      enableOcr: false,
    });

    assert.equal(inv.proposals.length, 3);

    // Proposal 1 (Dec 3): Shop/Truck blowout => SURE
    const p1 = inv.proposals[0];
    assert.equal(p1.status, 'pending');
    assert.equal(p1.certainty, 'sure');
    assert.deepEqual(p1.parties, ['Shop/Truck']);
    assert.equal(p1.reasonId, 'shp_tires_brakes');
    assert.equal(p1.actualDel, '2026-12-02 12:30');

    // Proposal 2 (Dec 5-6): Silent chat => UNSURE with email/dispatcher verification note!
    const p2 = inv.proposals[1];
    assert.equal(p2.status, 'pending');
    assert.equal(p2.certainty, 'unsure');
    assert.ok(p2.verifyWith.toLowerCase().includes('email') && p2.verifyWith.toLowerCase().includes('dispatcher'));

    // Proposal 3 (Dec 8): Overlaps existing off-day => already_logged
    const p3 = inv.proposals[2];
    assert.equal(p3.status, 'already_logged');
    assert.equal(p3.loggedOffdays.length, 1);

    // Excel export includes 3rd sheet "AI Off-Day Proposals" when proposals are attached
    truck.proposals = inv.proposals;
    const xlsxBuf = buildLoadAuditXlsx({
      trucks: [truck],
      fromDate: '2026-12-02',
      toDate: '2026-12-09',
      maxGapHours: 8,
    });
    const sheets = readXlsxSheets(xlsxBuf);
    assert.equal(sheets.length, 3);
    assert.equal(sheets[2].name, 'AI Off-Day Proposals');
    assert.equal(sheets[2].rows[1].cells.C, 'SURE');
    assert.equal(sheets[2].rows[2].cells.C, 'UNSURE');

    // Stored proposal Google Sheets row round-trip (preserves chats/evidence & dismissed state)
    const row = storedProposalToRow({ ...p1, dismissed: false, updatedAt: '2026-12-29T01:00:00Z' });
    assert.equal(row.length, 27);
    const restored = storedProposalFromRow(row);
    assert.ok(restored);
    assert.equal(restored.id, p1.id);
    assert.equal(restored.certainty, 'sure');
    assert.equal(restored.whyLate, p1.whyLate);
    assert.equal(restored.actualDel, p1.actualDel);
    assert.equal(restored.evidence.length, p1.evidence.length);
  });
});
