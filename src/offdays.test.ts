import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_REASONS,
  activeTrucksOnDate,
  applyTruckLeaveDate,
  buildOffdaysXlsx,
  calcMonthForecast,
  calcOlsSlope,
  calcPeriodCapacity,
  computeOffdaysAnalytics,
  expandIncidentsByDay,
  monthWeekRanges,
  parseOffdaysWorkbook,
  readXlsxSheets,
  uptimeBand,
  validateOffdayInput,
  type OffdayFleetRow,
  type OffdayIncident,
  type OffdayReason,
} from './offdays.js';

const REASONS: OffdayReason[] = DEFAULT_REASONS.map((r) => ({ ...r, active: true }));

function makeFleet(count: number, activeFrom = '2026-10-01', activeTo = ''): OffdayFleetRow[] {
  return Array.from({ length: count }, (_, i) => ({
    unit: String(101 + i),
    activeFrom,
    activeTo,
  }));
}

function makeIncident(overrides: Partial<OffdayIncident> & { id: string; unit: string; startDate: string }): OffdayIncident {
  return {
    version: 1,
    driver: `Driver ${overrides.unit}`,
    endDate: overrides.startDate,
    ongoing: false,
    hoursLost: null,
    party: 'Shop/Truck',
    reasonId: 'shp_engine',
    loadNo: '',
    note: '',
    source: 'manual',
    createdAt: '2026-11-01T12:00:00Z',
    createdBy: 'tester',
    savedAt: '2026-11-01T12:00:00Z',
    voided: false,
    voidReason: '',
    ...overrides,
  };
}

describe('Off Days — Core Uptime % & Bands', () => {
  it('aligns every week strictly Monday to Sunday and rolls cross-month end weeks into next month Week 1', () => {
    const decWeeks = monthWeekRanges('2026-12');
    assert.equal(decWeeks.length, 4);
    assert.deepEqual(
      decWeeks.map((w) => [w.startDate, w.endDate]),
      [
        ['2026-11-30', '2026-12-06'],
        ['2026-12-07', '2026-12-13'],
        ['2026-12-14', '2026-12-20'],
        ['2026-12-21', '2026-12-27'],
      ]
    );
    for (const w of decWeeks) {
      assert.equal(new Date(w.startDate + 'T00:00:00Z').getUTCDay(), 1); // Monday
      assert.equal(new Date(w.endDate + 'T00:00:00Z').getUTCDay(), 0);   // Sunday
    }

    const janWeeks = monthWeekRanges('2027-01');
    assert.deepEqual([janWeeks[0].startDate, janWeeks[0].endDate], ['2026-12-28', '2027-01-03']);
    assert.equal(janWeeks[0].index, 1);
  });

  it('matches exact benchmark: 10 trucks, 7 days (Mon–Sun), 7 non-home lost days = 10% downtime = 90% uptime', () => {
    const fleet = makeFleet(10, '2026-11-30');
    // Dec 2026 W1 is Mon Nov 30 – Sun Dec 6 (7 days)
    const incidents = [
      makeIncident({
        id: 'inc-1',
        unit: '101',
        startDate: '2026-11-30',
        endDate: '2026-12-06',
        party: 'Shop/Truck',
        reasonId: 'shp_engine',
      }),
    ];
    const res = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-06',
      incidents,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });

    const w1 = res.weeks[0];
    assert.equal(w1.startDate, '2026-11-30');
    assert.equal(w1.endDate, '2026-12-06');
    assert.equal(w1.capacity, 70);
    assert.equal(w1.adjustedLostDays, 7);
    assert.equal(w1.downtimePct, 10);
    assert.equal(w1.availabilityPct, 90);
    assert.equal(w1.band, 'Excellent');
    assert.equal(w1.trucksAffected, 1);
    assert.equal(w1.incidentCount, 1);
    assert.equal(w1.byParty['Shop/Truck'], 7);
    assert.equal(w1.dailyBreakdown.length, 7);
    assert.equal(w1.dailyBreakdown[0].availabilityPct, 90);
    assert.equal(w1.dailyBreakdown[0].offTrucks, 1);

    // Month total for Dec 1–6 = 6 elapsed days * 10 trucks = 60 truck-days, 6 lost = 10% downtime = 90% uptime
    assert.equal(res.current.totalDays, 60);
    assert.equal(res.current.offDays, 6);
    assert.equal(res.current.availabilityPct, 90);
  });

  it('assigns exact uptime bands from percentage availability', () => {
    assert.equal(uptimeBand(100), 'Excellent');
    assert.equal(uptimeBand(92), 'Excellent');
    assert.equal(uptimeBand(88), 'Excellent');
    assert.equal(uptimeBand(87.9), 'Good');
    assert.equal(uptimeBand(82), 'Good');
    assert.equal(uptimeBand(81.9), 'Weak');
    assert.equal(uptimeBand(76), 'Weak');
    assert.equal(uptimeBand(75.9), 'Critical');
    assert.equal(uptimeBand(0), 'Critical');
  });
});

describe('Off Days — Free Home Time, Splitting & Capacity', () => {
  it('excludes first N Home time days per driver per calendar month in date order and resets on new month', () => {
    // Driver A takes Home time Nov 28 - Dec 03 (6 days: 3 in Nov + 3 in Dec) AND earlier Nov 05 - Nov 07 (3 days)
    // Nov total for Driver A = 6 Home days -> first 4 free (Nov 5,6,7 + Nov 28), last 2 billable (Nov 29, 30)
    // Dec total for Driver A = 3 Home days -> all 3 free (Dec 1,2,3)
    const incidents = [
      makeIncident({
        id: 'h1',
        unit: '101',
        driver: 'Alice',
        startDate: '2026-11-05',
        endDate: '2026-11-07',
        party: 'Home time',
        reasonId: 'hom_scheduled',
      }),
      makeIncident({
        id: 'h2',
        unit: '101',
        driver: 'Alice',
        startDate: '2026-11-28',
        endDate: '2026-12-03',
        party: 'Home time',
        reasonId: 'hom_scheduled',
      }),
    ];

    const slices = expandIncidentsByDay(incidents, '2026-12-31', 4);
    const nov = slices.filter((s) => s.month === '2026-11');
    const dec = slices.filter((s) => s.month === '2026-12');

    assert.equal(nov.length, 6);
    assert.equal(
      nov.reduce((a, s) => a + s.freeWeight, 0),
      4
    );
    assert.equal(
      nov.reduce((a, s) => a + s.billableWeight, 0),
      2
    );
    // Verify chronological consumption: Nov 28 is free, Nov 29 & 30 are billable
    assert.equal(nov.find((s) => s.date === '2026-11-28')?.freeWeight, 1);
    assert.equal(nov.find((s) => s.date === '2026-11-29')?.billableWeight, 1);
    assert.equal(nov.find((s) => s.date === '2026-11-30')?.billableWeight, 1);

    // December resets allowance to 4 -> all 3 days free
    assert.equal(dec.length, 3);
    assert.equal(
      dec.reduce((a, s) => a + s.freeWeight, 0),
      3
    );
    assert.equal(
      dec.reduce((a, s) => a + s.billableWeight, 0),
      0
    );
  });

  it('removes a truck starting on the day the driver left while keeping previous days active and all records intact', () => {
    const fleet: OffdayFleetRow[] = [
      { unit: '101', activeFrom: '2026-11-30', activeTo: '' },
      { unit: '102', activeFrom: '2026-11-30', activeTo: '' },
      { unit: '103', activeFrom: '2026-12-16', activeTo: '' },
    ];
    // Driver 102 leaves on Wed Dec 16 -> visible through Tue Dec 15, removed from Wed Dec 16 onward
    const afterLeave = applyTruckLeaveDate(fleet, '102', '2026-12-16');
    assert.equal(activeTrucksOnDate(afterLeave, '2026-12-15').has('102'), true);
    assert.equal(activeTrucksOnDate(afterLeave, '2026-12-16').has('102'), false);
    assert.equal(activeTrucksOnDate(afterLeave, '2026-12-21').has('102'), false);

    // Driver 103 started Dec 16 and left Dec 16 -> never active on prior days, row dropped cleanly
    const afterSameDay = applyTruckLeaveDate(afterLeave, '103', '2026-12-16');
    assert.equal(afterSameDay.some((f) => f.unit === '103'), false);

    // Past record on unit 102 (Dec 8–9) remains intact in analytics; Week 3 gets 2 active days, Week 4 gets 0
    const incidents = [
      makeIncident({
        id: 'past-102',
        unit: '102',
        startDate: '2026-12-08',
        endDate: '2026-12-09',
        party: 'Shop/Truck',
        reasonId: 'shp_engine',
      }),
    ];
    const res = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-27',
      incidents,
      fleet: afterSameDay,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });
    // W1 (Nov 30–Dec 6): 101 & 102 both active all 7 days = 14 truck-days
    assert.equal(res.weeks[0].capacity, 14);
    // W2 (Dec 7–13): 14 truck-days, 2 lost days preserved from Unit 102
    assert.equal(res.weeks[1].capacity, 14);
    assert.equal(res.weeks[1].adjustedLostDays, 2);
    // W3 (Dec 14–20): 101 active 7d + 102 active Mon–Tue 2d = 9 truck-days
    assert.equal(res.weeks[2].capacity, 9);
    // W4 (Dec 21–27): only 101 active 7d (102 removed) = 7 truck-days
    assert.equal(res.weeks[3].capacity, 7);
    // Month total preserves Unit 102's 2 lost days
    assert.equal(res.current.offDays, 2);

    // Cross-month boundary: driver leaves on Dec 1 -> active Nov 30, ZERO active days in Dec 1..31
    const dec1Leave = applyTruckLeaveDate(fleet, '102', '2026-12-01');
    assert.equal(activeTrucksOnDate(dec1Leave, '2026-11-30').has('102'), true);
    assert.equal(activeTrucksOnDate(dec1Leave, '2026-12-01').has('102'), false);
    const decCap = calcPeriodCapacity(dec1Leave, '2026-12-01', '2026-12-31', '2026-12-31');
    assert.equal(decCap.activeUnits.has('102'), false);
  });

  it('computes capacity for elapsed days only and respects active_from / active_to dates', () => {
    const fleet: OffdayFleetRow[] = [
      { unit: '101', activeFrom: '2026-11-01', activeTo: '' },
      { unit: '102', activeFrom: '2026-11-06', activeTo: '2026-11-10' },
    ];
    // Today = Nov 10 -> 10 elapsed days for 101 + 5 elapsed days for 102 = 15 truck-days
    const cap = calcPeriodCapacity(fleet, '2026-11-01', '2026-11-30', '2026-11-10');
    assert.equal(cap.elapsedDays, 10);
    assert.equal(cap.capacity, 15);
    assert.equal(cap.activeUnits.size, 2);
  });

  it('counts partial-day hours as hours/24 and ongoing incidents through today', () => {
    const fleet = makeFleet(2, '2026-12-01');
    const incidents = [
      makeIncident({
        id: 'p1',
        unit: '101',
        startDate: '2026-12-02',
        endDate: '2026-12-02',
        hoursLost: 6, // 0.25 days
        party: 'Broker',
        reasonId: 'brk_detention',
      }),
      makeIncident({
        id: 'o1',
        unit: '102',
        startDate: '2026-12-05',
        endDate: '',
        ongoing: true, // Dec 5, 6, 7 = 3 days when today = Dec 7
        party: 'Shop/Truck',
        reasonId: 'shp_engine',
      }),
    ];
    const slices = expandIncidentsByDay(incidents, '2026-12-07', 4);
    const total = slices.reduce((a, s) => a + s.billableWeight, 0);
    assert.equal(total, 3.25);

    const res = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-07',
      incidents,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });
    assert.equal(res.stillOffNow.length, 1);
    assert.equal(res.stillOffNow[0].daysSoFar, 3);
    assert.equal(res.current.offDays, 3.25);
  });

  it('computes month uptime from month totals (not average of week uptimes) and ranks completed weeks', () => {
    const fleet = makeFleet(10, '2026-11-30');
    // Dec 2026 has 31 days = 310 truck-days capacity and 4 Mon–Sun weeks:
    // W1 (Nov 30–Dec 6, cap 70): 0 lost -> uptime 100%
    // W2 (Dec 7–13, cap 70): 0 lost -> uptime 100%
    // W3 (Dec 14–20, cap 70): 0 lost -> uptime 100%
    // W4 (Dec 21–27, cap 70): 35 lost -> downtime 50% -> uptime 50%
    // Average of week uptimes = (100+100+100+50)/4 = 87.5%
    // Month totals (35 lost / 310 cap) -> 11.29% downtime -> 88.71% uptime
    const incidents: OffdayIncident[] = [];
    for (let u = 0; u < 5; u++) {
      incidents.push(
        makeIncident({
          id: `w4-${u}`,
          unit: String(101 + u),
          startDate: '2026-12-21',
          endDate: '2026-12-27', // 7 days * 5 trucks = 35 lost days
          party: 'Shop/Truck',
          reasonId: 'shp_parts',
        })
      );
    }

    const res = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2027-01-10',
      incidents,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });

    assert.equal(res.weeks.length, 4);
    assert.equal(res.weeks[0].availabilityPct, 100);
    assert.equal(res.weeks[3].availabilityPct, 50);
    assert.equal(res.weeks[3].deltaUptimeVsPrior, -50);
    assert.equal(res.current.downtimePct, 11.29);
    assert.equal(res.current.availabilityPct, 88.71);
    assert.notEqual(res.current.availabilityPct, 87.5);

    // Check completed week ranking
    assert.equal(res.weeks[3].status, 'completed');
    assert.equal(res.weeks[3].rank, 4);
    assert.equal(res.weeks[3].rankOutOf, 4);

    // Check in-progress marking for current week in December (today = Dec 10 -> W2 Dec 7–13 is in progress)
    const midDec = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-10',
      incidents,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });
    assert.equal(midDec.weeks[0].status, 'completed');
    assert.equal(midDec.weeks[1].status, 'in_progress');
    assert.equal(midDec.weeks[1].rank, null);
    assert.equal(midDec.weeks[2].status, 'upcoming');
  });
});

describe('Off Days — Momentum, Forecast & Fix First', () => {
  it('computes exact OLS slope on linear series', () => {
    const slope = calcOlsSlope([2, 4, 6, 8, 10, 12, 14]);
    assert.ok(slope !== null && Math.abs(slope - 2) < 1e-9);
    const neg = calcOlsSlope([14, 12, 10, 8, 6, 4, 2]);
    assert.ok(neg !== null && Math.abs(neg + 2) < 1e-9);
  });

  it('returns "Not enough data" forecast under 14 elapsed days and projects at 14+ days', () => {
    const fleet = makeFleet(10, '2026-12-01');
    const inc = [
      makeIncident({
        id: 'f1',
        unit: '101',
        startDate: '2026-12-01',
        endDate: '2026-12-15',
        party: 'Shop/Truck',
        reasonId: 'shp_engine',
      }),
    ];

    const early = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-13',
      incidents: inc,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });
    assert.equal(early.forecast.status, 'insufficient_data');
    assert.match(early.forecast.message, /Not enough data/i);

    const ready = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-15',
      incidents: inc,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });
    assert.equal(ready.forecast.status, 'ok');
    // 15 days elapsed, 16 days left, 1 lost day per day over last 7 days -> 15 + 1*16 = 31 lost days
    // Projected capacity = 10 * 31 = 310 -> 10% downtime -> projected uptime 90%
    assert.equal(ready.forecast.projectedLost, 31);
    assert.equal(ready.forecast.projectedDowntimePct, 10);
    assert.equal(ready.forecast.projectedUptimePct, 90);
    assert.ok(ready.forecast.lowLost !== null && ready.forecast.highLost !== null);
  });

  it('computes Fix First uptime % gained if top cause is halved', () => {
    const fleet = makeFleet(10, '2026-11-01');
    // 10 trucks * 10 days = 100 capacity. 20 lost days (Shop/Truck) -> 20% downtime -> 80% uptime.
    // Halving Shop/Truck -> 10 lost days -> 10% downtime -> 90% uptime -> +10% uptime gained!
    const incidents = [
      makeIncident({ id: 'a', unit: '101', startDate: '2026-11-01', endDate: '2026-11-10', party: 'Shop/Truck', reasonId: 'shp_engine' }),
      makeIncident({ id: 'b', unit: '102', startDate: '2026-11-01', endDate: '2026-11-10', party: 'Shop/Truck', reasonId: 'shp_engine' }),
    ];
    const res = computeOffdaysAnalytics({
      month: '2026-11',
      today: '2026-11-10',
      incidents,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });
    assert.equal(res.current.availabilityPct, 80);
    assert.equal(res.fixFirst.length, 1);
    assert.equal(res.fixFirst[0].party, 'Shop/Truck');
    assert.equal(res.fixFirst[0].uptimeGainIfHalved, 10);
  });
});

describe('Off Days — Input Validation & Overlap Blocking', () => {
  it('blocks end-before-start, overlapping truck entries, >400 word notes, and hidden reasons on create', () => {
    const existing = [
      makeIncident({ id: 'e1', unit: '105', startDate: '2026-12-10', endDate: '2026-12-14', party: 'Shop/Truck', reasonId: 'shp_engine' }),
      makeIncident({ id: 'e2', unit: '105', startDate: '2026-12-01', endDate: '2026-12-03', party: 'Home time', reasonId: 'hom_scheduled', voided: true }),
    ];
    const reasonsWithHidden: OffdayReason[] = [
      ...REASONS,
      { id: 'hidden_r', party: 'Driver', name: 'Legacy Driver', active: false },
    ];

    // End before start
    const r1 = validateOffdayInput(
      { unit: '105', startDate: '2026-12-20', endDate: '2026-12-18', party: 'Driver', reasonId: 'drv_late_appt' },
      { reasons: reasonsWithHidden, existing, today: '2026-12-23' }
    );
    assert.equal(r1.ok, false);

    // Overlapping same truck
    const r2 = validateOffdayInput(
      { unit: '105', startDate: '2026-12-14', endDate: '2026-12-16', party: 'Driver', reasonId: 'drv_late_appt' },
      { reasons: reasonsWithHidden, existing, today: '2026-12-23' }
    );
    assert.equal(r2.ok, false);

    // Same dates as VOIDED entry -> allowed!
    const r3 = validateOffdayInput(
      { unit: '105', startDate: '2026-12-01', endDate: '2026-12-03', party: 'Driver', reasonId: 'drv_late_appt' },
      { reasons: reasonsWithHidden, existing, today: '2026-12-23' }
    );
    assert.equal(r3.ok, true);

    // >400 words blocked
    const longNote = Array(401).fill('word').join(' ');
    const r4 = validateOffdayInput(
      { unit: '106', startDate: '2026-12-10', endDate: '2026-12-10', party: 'Driver', reasonId: 'drv_late_appt', note: longNote },
      { reasons: reasonsWithHidden, existing, today: '2026-12-23' }
    );
    assert.equal(r4.ok, false);

    // Hidden reason blocked on create, allowed on edit when preserving existing reasonId
    const r5 = validateOffdayInput(
      { unit: '106', startDate: '2026-12-10', endDate: '2026-12-10', party: 'Driver', reasonId: 'hidden_r' },
      { reasons: reasonsWithHidden, existing, today: '2026-12-23' }
    );
    assert.equal(r5.ok, false);
    const r6 = validateOffdayInput(
      { unit: '106', startDate: '2026-12-10', endDate: '2026-12-10', party: 'Driver', reasonId: 'hidden_r' },
      { reasons: reasonsWithHidden, existing, today: '2026-12-23', allowHiddenReasonId: 'hidden_r' }
    );
    assert.equal(r6.ok, true);
  });
});

describe('Off Days — Real Excel Import & Native .xlsx Export', () => {
  it('parses the attached messy Nov/Dec 2026 workbook, skips Active/Total rows, and flags ambiguous rows', () => {
    const samplePath = path.resolve('offdays-googlesheets/OFF DAYS REPORT  Update dep (1).xlsx');
    if (!fs.existsSync(samplePath)) return;
    const buf = fs.readFileSync(samplePath);
    const preview = parseOffdaysWorkbook(buf, {
      existing: [],
      reasons: REASONS,
      driverByUnit: new Map(),
      today: '2026-12-23',
    });

    assert.ok(preview.sheetsScanned.includes('November'));
    assert.ok(preview.sheetsScanned.includes('December'));
    assert.ok(preview.rows.length > 100, `Expected >100 parsed rows, got ${preview.rows.length}`);
    assert.ok(preview.skippedActiveRows >= 5, 'Should skip No Issue / Active rows');
    assert.ok(preview.skippedTotalRows >= 2, 'Should skip summary/total footer rows');
    assert.ok(preview.discoveredUnits.length >= 38, 'Should discover fleet trucks from both months');

    // Every Dispatch/broker fault row must be flagged and require user choice (party === '')
    const dispBroker = preview.rows.filter((r) => /dispatch.*broker/i.test(r.rawType));
    assert.ok(dispBroker.length > 0);
    for (const r of dispBroker) {
      assert.equal(r.party, '');
      assert.ok(r.flags.some((f) => f.code === 'choose_dispatch_or_broker'));
    }

    // Missing dates and missing years are flagged
    assert.ok(preview.rows.some((r) => r.flags.some((f) => f.code === 'missing_date')));
    assert.ok(preview.rows.some((r) => r.flags.some((f) => f.code === 'missing_year')));
    assert.ok(preview.rows.some((r) => r.flags.some((f) => f.code === 'unclear_range')));

    // Re-parsing with an already-imported row marks it duplicate
    const firstClean = preview.rows.find((r) => r.party && r.startDate && r.endDate);
    assert.ok(firstClean);
    const dupPreview = parseOffdaysWorkbook(buf, {
      existing: [
        makeIncident({
          id: 'already-1',
          unit: firstClean.unit,
          startDate: firstClean.startDate,
          endDate: firstClean.endDate,
          party: firstClean.party as OffdayIncident['party'],
          source: `import:${firstClean.fingerprint}`,
        }),
      ],
      reasons: REASONS,
      driverByUnit: new Map(),
      today: '2026-12-23',
    });
    assert.equal(dupPreview.summary.duplicates, 1);
  });

  it('builds a valid multi-sheet .xlsx export that parses back cleanly', () => {
    const inc = makeIncident({
      id: 'exp-1',
      unit: '104',
      driver: 'John Doe',
      startDate: '2026-12-10',
      endDate: '2026-12-12',
      party: 'Shop/Truck',
      reasonId: 'shp_engine',
      loadNo: 'LD-991',
      note: 'Transmission & cooler fix <urgent>',
    });
    const buf = buildOffdaysXlsx({
      incidents: [inc],
      reasonMap: new Map(REASONS.map((r) => [r.id, r.name])),
      monthlySummary: [],
      today: '2026-12-23',
    });
    const sheets = readXlsxSheets(buf);
    assert.equal(sheets.length, 2);
    assert.equal(sheets[0].name, 'Incidents');
    assert.equal(sheets[1].name, 'Monthly Summary');
    assert.equal(sheets[1].rows[0].cells.G, 'Uptime %');
    assert.equal(sheets[1].rows[0].cells.H, 'Status');
    assert.equal(sheets[0].rows[1].cells.A, '104');
    assert.equal(sheets[0].rows[1].cells.B, 'John Doe');
    assert.equal(sheets[0].rows[1].cells.K, 'Transmission & cooler fix <urgent>');
  });
});
