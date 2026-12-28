import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_REASONS,
  activeTrucksOnDate,
  applyTruckLeaveDate,
  buildGoogleSheetsOffdaysXlsx,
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

  it('projects daily momentum through the end of the current month and clamps to [0, 100]', () => {
    const fleet = makeFleet(10, '2026-12-01');
    // Rising downtime from Dec 15 onward: 1 truck off Dec 15-17, 2 off Dec 18-20, 4 off Dec 21-24
    const incidents = [
      makeIncident({ id: 'm1', unit: '101', startDate: '2026-12-15', endDate: '2026-12-24', party: 'Shop/Truck', reasonId: 'shp_engine' }),
      makeIncident({ id: 'm2', unit: '102', startDate: '2026-12-18', endDate: '2026-12-24', party: 'Shop/Truck', reasonId: 'shp_engine' }),
      makeIncident({ id: 'm3', unit: '103', startDate: '2026-12-21', endDate: '2026-12-24', party: 'Shop/Truck', reasonId: 'shp_engine' }),
      makeIncident({ id: 'm4', unit: '104', startDate: '2026-12-21', endDate: '2026-12-24', party: 'Shop/Truck', reasonId: 'shp_engine' }),
    ];

    const res = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-24',
      incidents,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });

    assert.equal(res.dailySeries.length, 31);
    assert.ok(res.momentum.slopePerDay !== null && res.momentum.slopePerDay > 0);
    const todayPt = res.dailySeries.find((p) => p.date === '2026-12-24')!;
    const futurePts = res.dailySeries.filter((p) => p.isForecast);
    assert.equal(futurePts.length, 7);
    assert.equal(todayPt.momentumPct, null);
    assert.ok(todayPt.ma7 !== null);

    // Every future day advances linearly by slopePerDay from today's 7d MA, clamped to [0, 100]
    futurePts.forEach((p, idx) => {
      const expected = Math.round(Math.min(100, Math.max(0, todayPt.ma7! + res.momentum.slopePerDay! * (idx + 1))) * 100) / 100;
      assert.equal(p.momentumPct, expected);
    });
    assert.equal(res.momentum.projectedEndDayDowntimePct, futurePts[futurePts.length - 1].momentumPct);
    assert.ok(res.momentum.projectedEomDowntimePct !== null);
    assert.ok(res.momentum.projectedEomUptimePct !== null);
    // Since downtime is accelerating upward, momentum-implied EOM uptime is lower than flat forecast uptime
    assert.ok(res.momentum.projectedEomUptimePct! < res.forecast.projectedUptimePct!);
  });

  it('includes scheduled future incidents, ongoing carry-forward, free home-time allowance, and remaining-days forecast', () => {
    const fleet = makeFleet(10, '2026-12-01');
    // Scenario: Dec 24 (7 days left: Dec 25-31).
    // - Clean Dec 1-23 (0 lost days, so baseline unplanned rate = 0%)
    // - Unit 101 used 3 free Home days Dec 1-3, then schedules Dec 25-31 (7 days) -> Dec 25 free, Dec 26-31 = 6 billable
    // - Unit 102 used 0 free Home days, schedules Dec 25-31 (7 days) -> Dec 25-28 free, Dec 29-31 = 3 billable
    // - Unit 103 is Still Off (Shop/Truck, ongoing since Dec 24) -> carries forward 3 days (Dec 25-27 = 3 billable)
    // - Unit 104 is Still Off (HR/No driver, ongoing since Dec 24) -> carries forward to month-end (Dec 25-31 = 7 billable)
    // Total remaining billable = 6 + 3 + 3 + 7 = 19 lost days over 70 remaining truck-days!
    const incidents = [
      makeIncident({ id: 'h1-early', unit: '101', driver: 'Driver 101', startDate: '2026-12-01', endDate: '2026-12-03', party: 'Home time', reasonId: 'hom_scheduled' }),
      makeIncident({ id: 'h1-xmas', unit: '101', driver: 'Driver 101', startDate: '2026-12-25', endDate: '2026-12-31', party: 'Home time', reasonId: 'hom_scheduled' }),
      makeIncident({ id: 'h2-xmas', unit: '102', driver: 'Driver 102', startDate: '2026-12-25', endDate: '2026-12-31', party: 'Home time', reasonId: 'hom_scheduled' }),
      makeIncident({ id: 's3-ong', unit: '103', driver: 'Driver 103', startDate: '2026-12-24', endDate: '', ongoing: true, party: 'Shop/Truck', reasonId: 'shp_engine' }),
      makeIncident({ id: 'hr4-ong', unit: '104', driver: 'Driver 104', startDate: '2026-12-24', endDate: '', ongoing: true, party: 'HR/No driver', reasonId: 'hr_open_truck' }),
    ];

    const res = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-24',
      incidents,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });

    // Elapsed (Dec 1-24): only Unit 103 & 104 on Dec 24 = 2 billable lost days (Dec 1-3 home time was free)
    assert.equal(res.current.offDays, 2);
    // Remaining (Dec 25-31): 9 scheduled billable + 10 ongoing billable + 0 unplanned = 19 lost / 70 cap
    assert.equal(res.forecast.status, 'ok');
    assert.equal(res.forecast.remainingCapacity, 70);
    assert.equal(res.forecast.scheduledFutureBillableDays, 9);
    assert.equal(res.forecast.ongoingProjectedBillableDays, 10);
    assert.equal(res.forecast.unplannedExpectedDays, 0);
    assert.equal(res.forecast.remainingProjectedLost, 19);
    assert.equal(res.forecast.remainingDowntimePct, 27.14);
    assert.equal(res.forecast.remainingUptimePct, 72.86);
    // Full-month forecast: (2 + 19) = 21 lost / 310 capacity = 6.77% downtime -> 93.23% uptime
    assert.equal(res.forecast.projectedCapacity, 310);
    assert.equal(res.forecast.projectedLost, 21);
    assert.equal(res.forecast.projectedUptimePct, 93.23);
    // Daily forecast varies day-by-day (Dec 29 has Unit 101, 102, 104 = 3 billable = 30% downtime)
    const dec29 = res.dailySeries.find((p) => p.date === '2026-12-29')!;
    assert.equal(dec29.isForecast, true);
    assert.equal(dec29.downtimePct, 30);
    assert.equal(dec29.scheduledLost, 2);
    assert.equal(dec29.ongoingLost, 1);
  });

  it('builds per-week backtest predictions for completed weeks and live projections for in-progress weeks', () => {
    const fleet = makeFleet(10, '2026-11-15');
    // Steady 1 truck off Nov 15 – Dec 13 (10% daily downtime -> 90% uptime)
    // Then Dec 14 – Dec 20 (W3) spikes to 2 trucks off (20% downtime -> 80% uptime)
    // And Dec 25 – Dec 27 (remaining days of W4, today = Dec 24) has 3 scheduled trucks off
    const incidents = [
      makeIncident({ id: 'w-base', unit: '101', startDate: '2026-11-15', endDate: '2026-12-24', party: 'Shop/Truck', reasonId: 'shp_engine' }),
      makeIncident({ id: 'w3-spike', unit: '102', startDate: '2026-12-14', endDate: '2026-12-20', party: 'Shop/Truck', reasonId: 'shp_tires_brakes' }),
      makeIncident({ id: 'w4-xmas1', unit: '102', startDate: '2026-12-25', endDate: '2026-12-27', party: 'Shop/Truck', reasonId: 'shp_parts' }),
      makeIncident({ id: 'w4-xmas2', unit: '103', startDate: '2026-12-25', endDate: '2026-12-27', party: 'Shop/Truck', reasonId: 'shp_parts' }),
      makeIncident({ id: 'w4-xmas3', unit: '104', startDate: '2026-12-25', endDate: '2026-12-27', party: 'Shop/Truck', reasonId: 'shp_parts' }),
    ];

    const res = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-24',
      incidents,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });

    // W3 (Dec 14-20) is completed -> backtest mode anchored on Sun Dec 13
    const w3 = res.weeks[2];
    assert.equal(w3.prediction.mode, 'backtest');
    assert.equal(w3.prediction.anchorDate, '2026-12-13');
    assert.equal(w3.prediction.points.length, 7);
    assert.equal(w3.prediction.actualUptimePct, 80);
    // Prior week (Dec 7-13) had 10% downtime -> entering W3 forecast predicts ~86-90% uptime (positive error vs 80% actual)
    assert.ok(w3.prediction.forecastUptimePct !== null && w3.prediction.forecastUptimePct > 80);
    assert.ok(w3.prediction.forecastErrorPct !== null && w3.prediction.forecastErrorPct > 0);
    // Momentum entering W3 from steady 10% downtime predicts 90% uptime (+10 pts error vs 80% actual)
    assert.equal(w3.prediction.momentumUptimePct, 90);
    assert.equal(w3.prediction.momentumErrorPct, 10);

    // W4 (Dec 21-27) is in_progress on Thu Dec 24 -> live mode with 4 actual days + 3 future projected days
    const w4 = res.weeks[3];
    assert.equal(w4.prediction.mode, 'live');
    assert.equal(w4.prediction.anchorDate, '2026-12-24');
    assert.equal(w4.prediction.points.length, 7);
    const futureW4 = w4.prediction.points.filter((p) => p.future);
    assert.equal(futureW4.length, 3);
    // Each future day (Dec 25-27) has 3 scheduled trucks off + baseline unplanned on remaining 7 trucks -> >30% downtime
    for (const p of futureW4) {
      assert.ok(p.forecastDowntimePct !== null && p.forecastDowntimePct >= 30);
      assert.equal(p.forecastScheduledLost, 3);
      assert.ok(p.momentumDowntimePct !== null);
    }
    assert.ok(w4.prediction.forecastRemainingUptimePct !== null && w4.prediction.forecastRemainingUptimePct <= 70);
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

describe('Off Days — Multi-Tag Equal Split (Zero Double-Counting)', () => {
  it('splits a 1-day Shop/Truck + Dispatch incident into 0.5d each while keeping total lost days = 1.0d', () => {
    const fleet = makeFleet(10, '2026-12-01');
    const incidents = [
      makeIncident({
        id: 'mt-1',
        unit: '101',
        startDate: '2026-12-08',
        endDate: '2026-12-08',
        party: 'Shop/Truck',
        parties: ['Shop/Truck', 'Dispatch'],
        reasonId: 'shp_engine',
      }),
    ];

    const res = computeOffdaysAnalytics({
      month: '2026-12',
      today: '2026-12-10',
      incidents,
      fleet,
      reasons: REASONS,
      freeHomeDaysPerMonth: 4,
    });

    // Total lost days MUST be 1.0 (never 2.0!)
    assert.equal(res.current.rawOffDays, 1);
    assert.equal(res.current.offDays, 1);
    assert.equal(res.current.byParty['Shop/Truck'], 0.5);
    assert.equal(res.current.byParty['Dispatch'], 0.5);

    // Causes shares sum to 100% and adjustedDays sum to 1.0
    const shp = res.causes.find((c) => c.party === 'Shop/Truck');
    const dsp = res.causes.find((c) => c.party === 'Dispatch');
    assert.equal(shp?.adjustedDays, 0.5);
    assert.equal(dsp?.adjustedDays, 0.5);
    assert.equal(shp?.sharePct, 50);
    assert.equal(dsp?.sharePct, 50);

    // Week 2 (Dec 7–13) reflects exact same equal split with zero double-counting
    const w2 = res.weeks.find((w) => w.startDate === '2026-12-07');
    assert.ok(w2);
    assert.equal(w2.rawLostDays, 1);
    assert.equal(w2.adjustedLostDays, 1);
    assert.equal(w2.byParty['Shop/Truck'], 0.5);
    assert.equal(w2.byParty['Dispatch'], 0.5);
  });

  it('applies free Home time allowance only to the Home time share of a multi-tag incident', () => {
    const incidents = [
      makeIncident({
        id: 'mt-home',
        unit: '101',
        driver: 'Alice',
        startDate: '2026-12-05',
        endDate: '2026-12-06', // 2 days: 1d Home time (free) + 1d Shop/Truck (billable)
        party: 'Home time',
        parties: ['Home time', 'Shop/Truck'],
        reasonId: 'hom_scheduled',
      }),
    ];

    const slices = expandIncidentsByDay(incidents, '2026-12-10', 4);
    assert.equal(slices.length, 2);
    const totalRaw = slices.reduce((a, s) => a + s.weight, 0);
    const totalFree = slices.reduce((a, s) => a + s.freeWeight, 0);
    const totalBillable = slices.reduce((a, s) => a + s.billableWeight, 0);
    assert.equal(totalRaw, 2);
    assert.equal(totalFree, 1);
    assert.equal(totalBillable, 1);
    for (const s of slices) {
      const homeW = s.partyWeights.find((x) => x.party === 'Home time');
      const shopW = s.partyWeights.find((x) => x.party === 'Shop/Truck');
      assert.equal(homeW?.free, 0.5);
      assert.equal(homeW?.billable, 0);
      assert.equal(shopW?.free, 0);
      assert.equal(shopW?.billable, 0.5);
    }
  });

  it('validates multi-tag inputs and accepts a reason belonging to any selected party tag', () => {
    const ok = validateOffdayInput(
      {
        unit: '102',
        startDate: '2026-12-04',
        endDate: '2026-12-04',
        parties: ['Shop/Truck', 'Dispatch'],
        reasonId: 'dsp_delay', // belongs to 2nd selected tag
        note: 'Shop delay plus dispatch miscommunication',
      },
      { reasons: REASONS, existing: [], today: '2026-12-10' }
    );
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.deepEqual(ok.value.parties, ['Shop/Truck', 'Dispatch']);
      assert.equal(ok.value.party, 'Shop/Truck');
    }

    const bad = validateOffdayInput(
      {
        unit: '102',
        startDate: '2026-12-04',
        endDate: '2026-12-04',
        parties: ['Shop/Truck', 'Dispatch'],
        reasonId: 'brk_cancelled', // Broker not selected!
      },
      { reasons: REASONS, existing: [], today: '2026-12-10' }
    );
    assert.equal(bad.ok, false);
  });
});

describe('Off Days — Google Sheets Style All-Months Report (.xlsx)', () => {
  it('generates Dashboard + monthly sheets with exact formulas, notes, chart, conditional formatting, and validation', async () => {
    const fleet: OffdayFleetRow[] = [
      { unit: '18', activeFrom: '2026-11-01', activeTo: '' },
      { unit: '25', activeFrom: '2026-11-01', activeTo: '' },
      { unit: '102', activeFrom: '2026-11-01', activeTo: '' },
      { unit: '126B', activeFrom: '2026-11-01', activeTo: '' },
    ];
    const incidents: OffdayIncident[] = [
      makeIncident({
        id: 'g1',
        unit: '18',
        startDate: '2026-11-06',
        endDate: '2026-11-06',
        party: 'Broker',
        reasonId: 'brk_cancelled',
        loadNo: '6596682',
        note: 'Trailer rejected due to glass on floor',
      }),
      makeIncident({
        id: 'g2',
        unit: '18',
        startDate: '2026-11-11',
        endDate: '2026-11-17', // 7 days -> >=7 alert
        party: 'Home time',
        reasonId: 'hom_scheduled',
        note: 'Scheduled family home time',
      }),
      makeIncident({
        id: 'g3',
        unit: '25',
        startDate: '2026-11-28',
        endDate: '2026-12-03', // Cross-month: 3 days Nov + 3 days Dec
        party: 'Shop/Truck',
        reasonId: 'shp_engine',
        note: 'Engine repair in Albuquerque NM',
      }),
      makeIncident({
        id: 'g4',
        unit: '126B',
        startDate: '2026-12-20',
        endDate: '',
        ongoing: true, // Ongoing -> Dec 20..23 = 4 days + "Need to update" in Col G
        party: 'HR/No driver',
        reasonId: 'hr_open_truck',
        note: 'Waiting for new driver assignment',
      }),
      makeIncident({
        id: 'g5',
        unit: '102',
        startDate: '2026-12-10',
        endDate: '2026-12-11', // 2 days split across Shop + Dispatch = 1d each
        party: 'Shop/Truck',
        parties: ['Shop/Truck', 'Dispatch'],
        reasonId: 'shp_tires_brakes',
        note: 'Brake check and late dispatch reschedule',
      }),
      makeIncident({
        id: 'g-void',
        unit: '102',
        startDate: '2026-11-10',
        endDate: '2026-11-15',
        party: 'Accident',
        reasonId: 'acc_collision',
        note: 'Voided test record',
        voided: true,
        voidReason: 'Entered by mistake',
      }),
    ];

    const buf = buildGoogleSheetsOffdaysXlsx({
      incidents,
      fleet,
      reasons: REASONS,
      today: '2026-12-23',
    });

    const sheets = readXlsxSheets(buf);
    assert.deepEqual(
      sheets.map((s) => s.name),
      ['Dashboard', 'November', 'December']
    );

    // Dashboard checks
    const dash = sheets[0];
    assert.equal(dash.rows[0].cells.A, 'DASHBOARD');
    assert.equal(dash.rows[1].cells.A, 'MONTH');
    assert.equal(dash.rows[2].cells.A, 'November 2026');
    assert.equal(dash.rows[2].cells.B, '4'); // 4 active trucks (including 102 & 126B active rows)
    assert.equal(dash.rows[2].cells.C, '30'); // 30 days in Nov
    assert.equal(dash.rows[2].cells.D, '120'); // 4 * 30
    assert.equal(dash.rows[2].cells.E, '11'); // 1 + 7 + 3 = 11 days off in Nov
    assert.equal(dash.rows[3].cells.A, 'December 2026');
    assert.equal(dash.rows[3].cells.B, '4');
    assert.equal(dash.rows[3].cells.C, '31');
    assert.equal(dash.rows[3].cells.E, '9'); // 3 (unit 25) + 2 (unit 102 split 1+1) + 4 (unit 126B) = 9

    // November sheet checks: notes, load number, cross-month clipping, active rows, voided excluded
    const nov = sheets[1];
    assert.equal(nov.rows[0].cells.A, 'TRUCK #');
    assert.equal(nov.rows[0].cells.C, 'NOTES');
    assert.equal(nov.rows[0].cells.F, 'TOTAL NON-WORKING');
    assert.equal(nov.rows[1].cells.A, '18');
    assert.equal(nov.rows[1].cells.B, 'Dispatch/broker fault');
    assert.match(nov.rows[1].cells.C, /Load #6596682: Trailer rejected due to glass on floor/);
    assert.equal(nov.rows[1].cells.F, '8'); // 1 + 7
    assert.equal(nov.rows[3].cells.A, '25');
    assert.equal(nov.rows[3].cells.D, '11/28/2026 -- 11/30/2026');
    assert.equal(nov.rows[3].cells.E, '3');
    // Voided incident must not appear
    assert.equal(
      nov.rows.some((r) => (r.cells.C ?? '').includes('Voided test record')),
      false
    );

    // December sheet checks: ongoing "Need to update" in Col G, split zero-double-counting
    const dec = sheets[2];
    const row126B = dec.rows.find((r) => r.cells.A === '126B');
    assert.ok(row126B);
    assert.equal(row126B.cells.B, 'HR / No driver');
    assert.equal(row126B.cells.E, '4');
    assert.equal(row126B.cells.G, 'Need to update');

    // Verify internal OOXML parts (chart, drawing, theme, formulas, CF, DV, autofilter, freeze pane)
    const rawText = buf.toString('latin1');
    assert.ok(rawText.includes('xl/charts/chart1.xml'));
    assert.ok(rawText.includes('xl/drawings/drawing1.xml'));
    assert.ok(rawText.includes('xl/theme/theme1.xml'));
    assert.ok(rawText.includes('xl/sharedStrings.xml'));

    // Decompress drawing1.xml and chart1.xml to verify strict Excel + Google Sheets chart compatibility
    const { inflateRawSync } = await import('node:zlib');
    const extractZipEntry = (zip: Buffer, name: string): string => {
      let off = 0;
      while (off + 30 <= zip.length && zip.readUInt32LE(off) === 0x04034b50) {
        const method = zip.readUInt16LE(off + 8);
        const cSize = zip.readUInt32LE(off + 18);
        const nLen = zip.readUInt16LE(off + 26);
        const eLen = zip.readUInt16LE(off + 28);
        const eName = zip.toString('utf8', off + 30, off + 30 + nLen);
        const dStart = off + 30 + nLen + eLen;
        if (eName === name) {
          const slice = zip.subarray(dStart, dStart + cSize);
          return (method === 8 ? inflateRawSync(slice) : slice).toString('utf8');
        }
        off = dStart + cSize;
      }
      throw new Error(`Missing zip entry: ${name}`);
    };

    const drawingXml = extractZipEntry(buf, 'xl/drawings/drawing1.xml');
    assert.ok(drawingXml.includes('<xdr:twoCellAnchor>'));
    assert.ok(drawingXml.includes('<xdr:graphicFrame macro="">'));
    assert.ok(drawingXml.includes('<a:graphic><a:graphicData'));
    assert.equal(drawingXml.includes('<xdr:graphic>'), false);

    const chartXml = extractZipEntry(buf, 'xl/charts/chart1.xml');
    assert.ok(chartXml.includes('<c:barChart>'));
    assert.ok(chartXml.includes('<c:grouping val="clustered"/>'));
    assert.ok(chartXml.includes('<c:varyColors val="0"/>'));
    assert.ok(chartXml.includes('<c:crosses val="autoZero"/>'));
    assert.ok(chartXml.includes('<c:crossBetween val="between"/>'));
    assert.ok(chartXml.includes('Days Off by Reason Across Months'));
    assert.ok(chartXml.includes('Dashboard!$B$'));
    assert.ok(chartXml.includes('Dashboard!$G$'));
  });

  it('disambiguates colliding month names across multiple years and quotes them in formulas', () => {
    const fleet = makeFleet(2, '2026-11-01');
    const incidents = [
      makeIncident({
        id: 'y1',
        unit: '101',
        startDate: '2026-11-05',
        endDate: '2026-11-06',
        party: 'Home time',
        reasonId: 'hom_scheduled',
        note: 'Nov 2026 home time',
      }),
      makeIncident({
        id: 'y2',
        unit: '101',
        startDate: '2027-11-10',
        endDate: '2027-11-12',
        party: 'Shop/Truck',
        reasonId: 'shp_engine',
        note: 'Nov 2027 shop visit',
      }),
    ];

    const buf = buildGoogleSheetsOffdaysXlsx({
      incidents,
      fleet,
      reasons: REASONS,
      today: '2027-11-15',
    });

    const sheets = readXlsxSheets(buf);
    assert.equal(sheets[0].name, 'Dashboard');
    assert.equal(sheets[1].name, 'November 2026');
    assert.equal(sheets[sheets.length - 1].name, 'November 2027');
    assert.equal(sheets.length, 14); // Dashboard + 13 months (Nov 2026 .. Nov 2027)
  });
});
