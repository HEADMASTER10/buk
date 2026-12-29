// Off Days & Downtime module.
// Pure domain rules, calculations, Excel import/export, Google Sheets persistence, and Express routes.
// Reuses existing auth, America/New_York dates, append-only versioned rows, and soft-void patterns.

import type { Express, Request, Response } from 'express';
import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { UserError, clean, natCompare, normUnit, todayET, weekStartOf } from './domain.js';
import { buildGoogleSheetsOffdaysXlsx } from './offdaysReportXlsx.js';

export { buildGoogleSheetsOffdaysXlsx };

// ───────────────────────── Constants & Types ─────────────────────────

export const OFFDAY_PARTIES = [
  'Driver',
  'Dispatch',
  'Broker',
  'Shop/Truck',
  'HR/No driver',
  'Weather/ELD/Transit',
  'Accident',
  'Home time',
] as const;

export type OffdayParty = (typeof OFFDAY_PARTIES)[number];

export interface OffdayIncident {
  id: string;
  version: number;
  unit: string;
  driver: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD, or '' when ongoing === true
  ongoing: boolean;
  hoursLost: number | null; // null = full-day range; (0, 24) = partial day counted as hoursLost / 24
  party: OffdayParty;
  parties?: OffdayParty[]; // When >1 tag, lost time is split equally across all parties (zero double-counting)
  reasonId: string;
  loadNo: string;
  note: string;
  source: string;
  createdAt: string;
  createdBy: string;
  savedAt: string;
  voided: boolean;
  voidReason: string;
}

export interface OffdayReason {
  id: string;
  party: OffdayParty;
  name: string;
  active: boolean;
}

export interface OffdayFleetRow {
  unit: string;
  activeFrom: string; // YYYY-MM-DD
  activeTo: string; // YYYY-MM-DD or '' if still active
}

export interface OffdaySettings {
  freeHomeDaysPerMonth: number;
}

export interface OffdayInput {
  unit: unknown;
  driver?: unknown;
  startDate: unknown;
  endDate?: unknown;
  ongoing?: unknown;
  hoursLost?: unknown;
  party?: unknown;
  parties?: unknown;
  reasonId: unknown;
  loadNo?: unknown;
  note?: unknown;
  source?: unknown;
}

export interface ValidatedOffdayFields {
  unit: string;
  driver: string;
  startDate: string;
  endDate: string;
  ongoing: boolean;
  hoursLost: number | null;
  party: OffdayParty;
  parties: OffdayParty[];
  reasonId: string;
  loadNo: string;
  note: string;
  source: string;
}

export const DEFAULT_FREE_HOME_DAYS = 4;
export const MAX_NOTE_WORDS = 400;

export type UptimeBand = 'Excellent' | 'Good' | 'Weak' | 'Critical';

export interface DayPartyWeight {
  party: OffdayParty;
  raw: number;
  free: number;
  billable: number;
}

export interface DaySlice {
  date: string;
  month: string;
  weight: number;
  freeWeight: number;
  billableWeight: number;
  partyWeights: DayPartyWeight[];
  incident: OffdayIncident;
}

export interface WeekDailyItem {
  date: string;
  activeTrucks: number;
  offTrucks: number;
  adjustedLost: number;
  rawLost: number;
  downtimePct: number | null;
  availabilityPct: number | null;
  future: boolean;
}

export interface WeekPredictionPoint {
  date: string;
  activeTrucks: number;
  actualDowntimePct: number | null;
  actualMa7: number | null;
  actualLost: number | null;
  forecastDowntimePct: number | null;
  forecastLost: number | null;
  forecastScheduledLost: number | null;
  forecastOngoingLost: number | null;
  forecastUnplannedLost: number | null;
  momentumDowntimePct: number | null;
  future: boolean;
}

export interface WeekPrediction {
  mode: 'backtest' | 'live' | 'upcoming';
  anchorDate: string;
  slopePerDay: number | null;
  actualUptimePct: number | null;
  forecastUptimePct: number | null;
  forecastRemainingUptimePct: number | null;
  momentumUptimePct: number | null;
  forecastErrorPct: number | null;
  momentumErrorPct: number | null;
  points: WeekPredictionPoint[];
}

export interface WeekMetrics {
  index: number;
  label: string;
  month: string;
  startDate: string;
  endDate: string;
  status: 'completed' | 'in_progress' | 'upcoming';
  elapsedDays: number;
  capacity: number;
  trucksAffected: number;
  incidentCount: number;
  rawLostDays: number;
  freeHomeDays: number;
  adjustedLostDays: number;
  downtimePct: number | null;
  availabilityPct: number | null;
  band: UptimeBand | null;
  rank: number | null;
  rankOutOf: number;
  deltaUptimeVsPrior: number | null;
  byParty: Record<OffdayParty, number>;
  dailyBreakdown: WeekDailyItem[];
  prediction: WeekPrediction;
  topCause: { party: OffdayParty; days: number } | null;
  biggestSingleLoss: {
    id: string;
    unit: string;
    driver: string;
    party: OffdayParty;
    parties: OffdayParty[];
    reasonName: string;
    days: number;
    note: string;
  } | null;
  summary: string;
  copyReportText: string;
}

export interface MonthForecastDailyPoint {
  date: string;
  activeTrucks: number;
  scheduledBillableLost: number;
  ongoingBillableLost: number;
  unplannedExpectedLost: number;
  projectedLost: number;
  projectedDowntimePct: number | null;
  projectedUptimePct: number | null;
}

export interface MonthForecast {
  status: 'ok' | 'insufficient_data' | 'completed' | 'upcoming';
  message: string;
  elapsedDays: number;
  daysLeft: number;
  projectedCapacity: number;
  projectedLost: number | null;
  lowLost: number | null;
  highLost: number | null;
  projectedDowntimePct: number | null;
  lowDowntimePct: number | null;
  highDowntimePct: number | null;
  projectedUptimePct: number | null;
  lowUptimePct: number | null;
  highUptimePct: number | null;
  avgDailyLost: number | null;
  remainingCapacity: number;
  remainingProjectedLost: number | null;
  remainingLowLost: number | null;
  remainingHighLost: number | null;
  remainingDowntimePct: number | null;
  remainingUptimePct: number | null;
  remainingLowUptimePct: number | null;
  remainingHighUptimePct: number | null;
  scheduledFutureBillableDays: number;
  ongoingProjectedBillableDays: number;
  unplannedExpectedDays: number;
  dailyForecast: MonthForecastDailyPoint[];
}

export interface FixFirstItem {
  party: OffdayParty;
  daysLost: number;
  uptimeGainIfHalved: number;
  topReason: string;
  topUnit: string;
  action: string;
}

export interface MonthSummaryRow {
  month: string;
  activeTrucks: number;
  elapsedDays: number;
  totalDays: number; // capacity
  rawOffDays: number;
  freeHomeDays: number;
  offDays: number; // adjusted off days
  downtimePct: number | null;
  availabilityPct: number | null;
  band: UptimeBand | null;
  byParty: Record<OffdayParty, number>;
}

export interface OverviewAnalytics {
  month: string;
  today: string;
  freeHomeDaysPerMonth: number;
  current: MonthSummaryRow;
  previousMonth: MonthSummaryRow | null;
  deltaUptimeVsLastMonth: number | null;
  deltaDowntimeVsLastMonth: number | null;
  momentum: {
    slopePerDay: number | null;
    acceleration: number | null;
    direction: 'improving' | 'worsening' | 'steady' | 'insufficient';
    meaning: string;
    projectedEomDowntimePct: number | null;
    projectedEomUptimePct: number | null;
    projectedEndDayDowntimePct: number | null;
  };
  forecast: MonthForecast;
  dailySeries: Array<{
    date: string;
    day: number;
    activeTrucks: number;
    adjustedLost: number;
    rawLost: number;
    downtimePct: number | null;
    ma7: number | null;
    momentumPct: number | null;
    scheduledLost: number | null;
    ongoingLost: number | null;
    unplannedLost: number | null;
    isForecast: boolean;
  }>;
  causes: Array<{
    party: OffdayParty;
    adjustedDays: number;
    rawDays: number;
    freeHomeDays: number;
    sharePct: number;
    incidentCount: number;
  }>;
  monthlyHistory: MonthSummaryRow[];
  fixFirst: FixFirstItem[];
  stillOffNow: Array<{
    id: string;
    unit: string;
    driver: string;
    party: OffdayParty;
    parties: OffdayParty[];
    reasonName: string;
    startDate: string;
    daysSoFar: number;
    note: string;
    version: number;
  }>;
  topRepeatDrivers: Array<{
    key: string;
    driver: string;
    units: string[];
    incidentCount: number;
    adjustedDays: number;
    rawDays: number;
    topParty: OffdayParty;
  }>;
  weeks: WeekMetrics[];
}

export const DEFAULT_REASONS: Array<{ id: string; party: OffdayParty; name: string }> = [
  // Driver
  { id: 'drv_late_appt', party: 'Driver', name: 'Late / Missed Appointment' },
  { id: 'drv_no_show', party: 'Driver', name: 'No-Show / Unresponsive' },
  { id: 'drv_refused', party: 'Driver', name: 'Refused Load' },
  { id: 'drv_medical', party: 'Driver', name: 'Personal / Medical (On Road)' },
  { id: 'drv_violation', party: 'Driver', name: 'Violation / Citation' },
  { id: 'drv_other', party: 'Driver', name: 'Other (Driver)' },
  // Dispatch
  { id: 'dsp_planning', party: 'Dispatch', name: 'Planning / Scheduling Error' },
  { id: 'dsp_appt_err', party: 'Dispatch', name: 'Appointment / Timing Mistake' },
  { id: 'dsp_no_load', party: 'Dispatch', name: 'Long Deadhead / No Load' },
  { id: 'dsp_delay', party: 'Dispatch', name: 'Dispatch Delay' },
  { id: 'dsp_other', party: 'Dispatch', name: 'Other (Dispatch)' },
  // Broker
  { id: 'brk_cancelled', party: 'Broker', name: 'Load Cancelled' },
  { id: 'brk_not_ready', party: 'Broker', name: 'Trailer / Shipper Not Ready' },
  { id: 'brk_detention', party: 'Broker', name: 'Detention / Rescheduled Appt' },
  { id: 'brk_rejected', party: 'Broker', name: 'Load Rejected' },
  { id: 'brk_wrong_bol', party: 'Broker', name: 'Wrong BOL / Info' },
  { id: 'brk_other', party: 'Broker', name: 'Other (Broker)' },
  // Shop/Truck
  { id: 'shp_engine', party: 'Shop/Truck', name: 'Engine / Drivetrain' },
  { id: 'shp_tires_brakes', party: 'Shop/Truck', name: 'Tires / Brakes' },
  { id: 'shp_leaks', party: 'Shop/Truck', name: 'Air / Coolant / Oil Leak' },
  { id: 'shp_electrical', party: 'Shop/Truck', name: 'Electrical / Sensors / Battery' },
  { id: 'shp_pm_insp', party: 'Shop/Truck', name: 'PM Service / State Inspection' },
  { id: 'shp_trailer', party: 'Shop/Truck', name: 'Trailer Repair' },
  { id: 'shp_parts', party: 'Shop/Truck', name: 'Waiting for Parts / Shop' },
  { id: 'shp_other', party: 'Shop/Truck', name: 'Other (Shop/Truck)' },
  // HR/No driver
  { id: 'hr_open_truck', party: 'HR/No driver', name: 'Open Truck / No Driver' },
  { id: 'hr_left', party: 'HR/No driver', name: 'Driver Resigned / Terminated' },
  { id: 'hr_reassigned', party: 'HR/No driver', name: 'Driver Reassigned' },
  { id: 'hr_orientation', party: 'HR/No driver', name: 'Orientation / Onboarding' },
  { id: 'hr_other', party: 'HR/No driver', name: 'Other (HR/No driver)' },
  // Weather/ELD/Transit
  { id: 'wet_weather', party: 'Weather/ELD/Transit', name: 'Severe Weather / Snow' },
  { id: 'wet_eld_reset', party: 'Weather/ELD/Transit', name: 'ELD / 34-hr Reset / HOS' },
  { id: 'wet_dot', party: 'Weather/ELD/Transit', name: 'DOT Inspection / OOS' },
  { id: 'wet_transit', party: 'Weather/ELD/Transit', name: 'Transit / Traffic Delay' },
  { id: 'wet_other', party: 'Weather/ELD/Transit', name: 'Other (Weather/ELD/Transit)' },
  // Accident
  { id: 'acc_animal', party: 'Accident', name: 'Animal Strike' },
  { id: 'acc_collision', party: 'Accident', name: 'Collision / Road Incident' },
  { id: 'acc_yard', party: 'Accident', name: 'Yard / Backing Damage' },
  { id: 'acc_bodyshop', party: 'Accident', name: 'Body Shop / Insurance' },
  { id: 'acc_other', party: 'Accident', name: 'Other (Accident)' },
  // Home time
  { id: 'hom_scheduled', party: 'Home time', name: 'Scheduled Home Time' },
  { id: 'hom_vacation', party: 'Home time', name: 'Vacation' },
  { id: 'hom_family', party: 'Home time', name: 'Family / Bereavement' },
  { id: 'hom_health', party: 'Home time', name: 'Medical / Health at Home' },
  { id: 'hom_extended', party: 'Home time', name: 'Extended Home Time' },
  { id: 'hom_other', party: 'Home time', name: 'Other (Home time)' },
];

// ───────────────────────── Pure Date & Text Helpers ─────────────────────────

const DAY_MS = 86_400_000;

export const isYmd = (s: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

export const isYm = (s: string): boolean => /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

export const ymdToMs = (ymd: string): number => Date.parse(ymd + 'T00:00:00Z');

export const msToYmd = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export const addDays = (ymd: string, n: number): string => msToYmd(ymdToMs(ymd) + n * DAY_MS);

export const daysInclusive = (start: string, end: string): number => {
  if (!isYmd(start) || !isYmd(end) || end < start) return 0;
  return Math.round((ymdToMs(end) - ymdToMs(start)) / DAY_MS) + 1;
};

export const daysInMonth = (ym: string): number => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};

export const monthStart = (ym: string): string => `${ym}-01`;

export const monthEnd = (ym: string): string => `${ym}-${String(daysInMonth(ym)).padStart(2, '0')}`;

export const prevMonth = (ym: string): string => {
  const [y, m] = ym.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};

export const nextMonth = (ym: string): string => {
  const [y, m] = ym.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};

export const countWords = (text: string): number => {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
};

export const isOffdayParty = (v: unknown): v is OffdayParty =>
  (OFFDAY_PARTIES as readonly string[]).includes(String(v ?? ''));

/** Normalized, deduplicated party tags for an incident (always length >= 1). */
export function incidentParties(inc: Pick<OffdayIncident, 'party' | 'parties'>): OffdayParty[] {
  const out: OffdayParty[] = [];
  if (Array.isArray(inc.parties)) {
    for (const p of inc.parties) {
      if (isOffdayParty(p) && !out.includes(p)) out.push(p);
    }
  }
  if (!out.length && isOffdayParty(inc.party)) out.push(inc.party);
  return out.length ? out : ['Driver'];
}

export function formatPartiesLabel(parties: readonly OffdayParty[]): string {
  return parties.join(' + ');
}

function parsePartiesList(partiesRaw: unknown, partyRaw?: unknown): { parties: OffdayParty[]; invalid: string[] } {
  const tokens: string[] = [];
  if (Array.isArray(partiesRaw)) {
    for (const item of partiesRaw) {
      const s = String(item ?? '').trim();
      if (s) tokens.push(s);
    }
  } else if (typeof partiesRaw === 'string' && partiesRaw.trim()) {
    for (const part of partiesRaw.split(/[,|]/)) {
      const s = part.trim();
      if (s) tokens.push(s);
    }
  }
  if (!tokens.length && partyRaw !== undefined && partyRaw !== null) {
    const s = String(partyRaw).trim();
    if (s) {
      for (const part of s.split(/[,|]/)) {
        const p = part.trim();
        if (p) tokens.push(p);
      }
    }
  }
  const parties: OffdayParty[] = [];
  const invalid: string[] = [];
  for (const t of tokens) {
    if (isOffdayParty(t)) {
      if (!parties.includes(t)) parties.push(t);
    } else {
      invalid.push(t);
    }
  }
  return { parties, invalid };
}

/** Effective inclusive end date of an incident, given `today` in America/New_York. */
export function effectiveEndDate(
  inc: Pick<OffdayIncident, 'startDate' | 'endDate' | 'ongoing' | 'hoursLost'>,
  today: string
): string {
  if (inc.hoursLost !== null) return inc.startDate;
  if (inc.ongoing) return today >= inc.startDate ? today : inc.startDate;
  return inc.endDate || inc.startDate;
}

/** Total lost days of an incident up to `today` (or full range if ended). */
export function incidentTotalDays(
  inc: Pick<OffdayIncident, 'startDate' | 'endDate' | 'ongoing' | 'hoursLost'>,
  today: string
): number {
  if (inc.hoursLost !== null) return inc.hoursLost / 24;
  const end = effectiveEndDate(inc, today);
  return daysInclusive(inc.startDate, end);
}

// ───────────────────────── Pure Calculation Engine ─────────────────────────

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const fmtD = (n: number) => {
  const v = Math.round(n * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
};

export function uptimeBand(availabilityPct: number): UptimeBand {
  if (availabilityPct >= 88) return 'Excellent';
  if (availabilityPct >= 82) return 'Good';
  if (availabilityPct >= 76) return 'Weak';
  return 'Critical';
}

export function isUnitInFleetOnDate(fleet: OffdayFleetRow[], unit: string, date: string): boolean {
  for (const f of fleet) {
    if (f.unit !== unit) continue;
    if (!f.activeFrom || f.activeFrom > date) continue;
    if (f.activeTo && date > f.activeTo) continue;
    return true;
  }
  return false;
}

export function activeTrucksOnDate(fleet: OffdayFleetRow[], date: string): Set<string> {
  const out = new Set<string>();
  for (const f of fleet) {
    if (!f.activeFrom || f.activeFrom > date) continue;
    if (f.activeTo && date > f.activeTo) continue;
    out.add(f.unit);
  }
  return out;
}

/**
 * Reactivates a unit starting on `activeFrom` WITHOUT clearing any prior closed `activeTo`.
 * - If the unit has no rows, adds `{ unit, activeFrom, activeTo: '' }`.
 * - If the latest period is closed (`activeTo` set), keeps it closed and adds a new open period
 *   starting on `activeFrom` so days the truck was gone are never counted again.
 * - If the latest period is already open (`activeTo === ''`) and starts after `activeFrom`,
 *   extends it back to `activeFrom` only as far as it does not overlap a prior closed period's gap.
 */
export function applyTruckReactivate(
  fleet: OffdayFleetRow[],
  unit: string,
  activeFrom: string
): OffdayFleetRow[] {
  const out = fleet.map((f) => ({ ...f }));
  const unitRows = out
    .filter((f) => f.unit === unit)
    .sort((a, b) => a.activeFrom.localeCompare(b.activeFrom));

  if (!unitRows.length) {
    out.push({ unit, activeFrom, activeTo: '' });
  } else {
    const latest = unitRows[unitRows.length - 1];
    if (latest.activeTo) {
      // Keep the old period closed and add a new open period starting on activeFrom
      const alreadyExists = unitRows.some((r) => r.activeFrom === activeFrom && r.activeTo === '');
      if (!alreadyExists) {
        out.push({ unit, activeFrom, activeTo: '' });
      }
    } else if (latest.activeFrom > activeFrom) {
      // Already open, starting later than activeFrom: pull back only if it won't bridge a prior closed gap
      const prev = unitRows.length >= 2 ? unitRows[unitRows.length - 2] : null;
      if (!prev || !prev.activeTo || activeFrom > prev.activeTo) {
        latest.activeFrom = activeFrom;
      }
    }
  }

  out.sort((a, b) => natCompare(a.unit, b.unit) || a.activeFrom.localeCompare(b.activeFrom));
  return out;
}

/**
 * Removes a truck starting ON `leaveDate` (the day the driver left) so it stays active & visible
 * on all previous days (`<= leaveDate - 1`) and is excluded from `leaveDate` onward.
 * Drops rows whose activeFrom >= leaveDate so activeFrom <= activeTo always holds.
 */
export function applyTruckLeaveDate(
  fleet: OffdayFleetRow[],
  unit: string,
  leaveDate: string,
  fallbackActiveFrom?: string
): OffdayFleetRow[] {
  const lastActive = addDays(leaveDate, -1);
  let matched = false;
  const out: OffdayFleetRow[] = [];

  for (const f of fleet) {
    if (f.unit !== unit) {
      out.push({ ...f });
      continue;
    }
    matched = true;
    if (f.activeFrom > lastActive) {
      // Never active on any day before the driver left — omit row cleanly
      continue;
    }
    if (f.activeTo && f.activeTo <= lastActive) {
      out.push({ ...f });
    } else {
      out.push({ ...f, activeTo: lastActive });
    }
  }

  if (!matched && fallbackActiveFrom && isYmd(fallbackActiveFrom) && fallbackActiveFrom <= lastActive) {
    out.push({ unit, activeFrom: fallbackActiveFrom, activeTo: lastActive });
  }

  return out;
}

/** Capacity = sum of active truck-days in [startDate, min(endDate, today)], elapsed days only. */
export function calcPeriodCapacity(
  fleet: OffdayFleetRow[],
  startDate: string,
  endDate: string,
  today: string
): { capacity: number; elapsedDays: number; activeUnits: Set<string> } {
  const capEnd = endDate <= today ? endDate : today;
  if (!isYmd(startDate) || !isYmd(capEnd) || capEnd < startDate) {
    return { capacity: 0, elapsedDays: 0, activeUnits: new Set() };
  }
  const activeUnits = new Set<string>();
  let capacity = 0;
  let elapsedDays = 0;
  for (let d = startDate; d <= capEnd; d = addDays(d, 1)) {
    elapsedDays++;
    const on = activeTrucksOnDate(fleet, d);
    capacity += on.size;
    for (const u of on) activeUnits.add(u);
  }
  return { capacity, elapsedDays, activeUnits };
}

/**
 * Splits every non-voided incident into per-day slices (clipped to <= today) and applies the
 * per-driver per-calendar-month free Home time allowance strictly in chronological date order.
 * When `fleet` is provided, days where the truck was not in the fleet are excluded.
 */
export function expandIncidentsByDay(
  incidents: Iterable<OffdayIncident>,
  today: string,
  freeHomeDaysPerMonth: number,
  fleet?: OffdayFleetRow[]
): DaySlice[] {
  const makePartyWeights = (inc: OffdayIncident, weight: number): DayPartyWeight[] => {
    const ps = incidentParties(inc);
    const share = weight / ps.length;
    return ps.map((party) => ({ party, raw: share, free: 0, billable: share }));
  };

  let fleetByUnit: Map<string, OffdayFleetRow[]> | null = null;
  if (fleet) {
    fleetByUnit = new Map();
    for (const f of fleet) {
      const list = fleetByUnit.get(f.unit) ?? [];
      list.push(f);
      fleetByUnit.set(f.unit, list);
    }
  }
  const inFleet = (unit: string, date: string): boolean => {
    if (!fleetByUnit) return true;
    const rows = fleetByUnit.get(unit);
    if (!rows?.length) return false;
    for (const f of rows) {
      if (!f.activeFrom || f.activeFrom > date) continue;
      if (f.activeTo && date > f.activeTo) continue;
      return true;
    }
    return false;
  };

  const slices: DaySlice[] = [];
  for (const inc of incidents) {
    if (inc.voided || !isYmd(inc.startDate)) continue;
    if (inc.startDate > today) continue;
    if (inc.hoursLost !== null) {
      if (!inFleet(inc.unit, inc.startDate)) continue;
      const w = inc.hoursLost / 24;
      slices.push({
        date: inc.startDate,
        month: inc.startDate.slice(0, 7),
        weight: w,
        freeWeight: 0,
        billableWeight: w,
        partyWeights: makePartyWeights(inc, w),
        incident: inc,
      });
    } else {
      const rawEnd = effectiveEndDate(inc, today);
      const end = rawEnd <= today ? rawEnd : today;
      for (let d = inc.startDate; d <= end; d = addDays(d, 1)) {
        if (!inFleet(inc.unit, d)) continue;
        slices.push({
          date: d,
          month: d.slice(0, 7),
          weight: 1,
          freeWeight: 0,
          billableWeight: 1,
          partyWeights: makePartyWeights(inc, 1),
          incident: inc,
        });
      }
    }
  }

  // Apply free Home time allowance per (month, driver) in chronological date order
  // When Home time is combined with other tags, the free allowance applies ONLY to the Home time share.
  const homeGroups = new Map<string, DaySlice[]>();
  for (const s of slices) {
    if (!s.partyWeights.some((pw) => pw.party === 'Home time')) continue;
    const drvKey = s.incident.driver.trim().toLowerCase() || `unit:${s.incident.unit}`;
    const k = `${s.month}|${drvKey}`;
    const list = homeGroups.get(k) ?? [];
    list.push(s);
    homeGroups.set(k, list);
  }

  const allowance = Math.max(0, freeHomeDaysPerMonth);
  for (const list of homeGroups.values()) {
    list.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.incident.createdAt.localeCompare(b.incident.createdAt) ||
        a.incident.id.localeCompare(b.incident.id)
    );
    let rem = allowance;
    for (const s of list) {
      if (rem <= 0) break;
      const homePw = s.partyWeights.find((pw) => pw.party === 'Home time');
      if (!homePw) continue;
      const free = Math.min(homePw.raw, rem);
      homePw.free = free;
      homePw.billable = homePw.raw - free;
      s.freeWeight = free;
      s.billableWeight = s.weight - free;
      rem -= free;
    }
  }

  return slices;
}

/** Ordinary least-squares slope of evenly spaced points x = 0, 1, ..., n-1. */
export function calcOlsSlope(values: number[]): number | null {
  const n = values.length;
  if (n < 2) return null;
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - meanX;
    num += dx * (values[i] - meanY);
    den += dx * dx;
  }
  return den === 0 ? 0 : num / den;
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function fmtShortDateRange(start: string, end: string): string {
  const sm = MONTHS_SHORT[Number(start.slice(5, 7)) - 1] ?? '';
  const sd = Number(start.slice(8, 10));
  const em = MONTHS_SHORT[Number(end.slice(5, 7)) - 1] ?? '';
  const ed = Number(end.slice(8, 10));
  return sm === em ? `${sm} ${sd}–${ed}` : `${sm} ${sd}–${em} ${ed}`;
}

/**
 * Full 7-day Monday–Sunday calendar weeks assigned to `ym` by Sunday (week-ending month):
 * a Mon–Sun week belongs to the month its Sunday falls in, so a week crossing into next month
 * (e.g. Mon Dec 28 – Sun Jan 3) rolls cleanly into next month's Week 1.
 */
export function monthWeekRanges(
  ym: string
): Array<{ index: number; label: string; startDate: string; endDate: string }> {
  const mStart = monthStart(ym);
  const mEnd = monthEnd(ym);
  const out: Array<{ index: number; label: string; startDate: string; endDate: string }> = [];
  let idx = 1;
  for (let ws = weekStartOf(mStart); ws <= mEnd; ws = addDays(ws, 7)) {
    const we = addDays(ws, 6);
    if (we.slice(0, 7) !== ym) continue;
    out.push({
      index: idx,
      label: `Week ${idx} (${fmtShortDateRange(ws, we)})`,
      startDate: ws,
      endDate: we,
    });
    idx++;
  }
  return out;
}

function emptyByParty(): Record<OffdayParty, number> {
  return {
    Driver: 0,
    Dispatch: 0,
    Broker: 0,
    'Shop/Truck': 0,
    'HR/No driver': 0,
    'Weather/ELD/Transit': 0,
    Accident: 0,
    'Home time': 0,
  };
}

export function calcMonthSummary(
  ym: string,
  fleet: OffdayFleetRow[],
  slices: DaySlice[],
  today: string
): MonthSummaryRow {
  const mStart = monthStart(ym);
  const mEnd = monthEnd(ym);
  const { capacity, elapsedDays, activeUnits } = calcPeriodCapacity(fleet, mStart, mEnd, today);
  const mSlices = slices.filter((s) => s.month === ym);

  let raw = 0;
  let free = 0;
  let adj = 0;
  const byParty = emptyByParty();
  for (const s of mSlices) {
    raw += s.weight;
    free += s.freeWeight;
    adj += s.billableWeight;
    for (const pw of s.partyWeights) {
      byParty[pw.party] += pw.billable;
    }
  }
  for (const p of OFFDAY_PARTIES) byParty[p] = r2(byParty[p]);

  const downtimePct = capacity > 0 ? r2((adj / capacity) * 100) : null;
  const availabilityPct = downtimePct !== null ? r2(Math.max(0, 100 - downtimePct)) : null;
  const band = availabilityPct !== null ? uptimeBand(availabilityPct) : null;

  return {
    month: ym,
    activeTrucks: activeUnits.size,
    elapsedDays,
    totalDays: capacity,
    rawOffDays: r2(raw),
    freeHomeDays: r2(free),
    offDays: r2(adj),
    downtimePct,
    availabilityPct,
    band,
    byParty,
  };
}

function suggestedActionFor(
  party: OffdayParty,
  topReason: string,
  topUnit: string,
  freeHomeDays: number
): string {
  const rText = topReason ? ` (${topReason})` : '';
  const uText = topUnit ? ` — start with Unit ${topUnit}` : '';
  switch (party) {
    case 'Shop/Truck':
      return `Prevent repeat breakdowns${rText} by moving overdue PMs ahead of trips and expediting parts approvals${uText}.`;
    case 'HR/No driver':
      return `Fill open seats faster${uText} by pre-screening replacements before resignations or truck releases.`;
    case 'Home time':
      return `Enforce the ${freeHomeDays}-day monthly home-time policy and confirm exact return-to-load dates 48 hours early${uText}.`;
    case 'Dispatch':
      return `Tighten pre-planning and appointment checks${rText} so the next load is booked before delivery${uText}.`;
    case 'Broker':
      return `Flag brokers causing cancellations or shipper delays${rText} and set a 2-hour backup-load trigger.`;
    case 'Weather/ELD/Transit':
      return `Schedule 34-hour HOS resets around low-freight windows and adjust ETAs early when storms hit${rText}.`;
    case 'Accident':
      return `Review root causes${rText} with safety coaching and chase insurance/body-shop ETAs daily${uText}.`;
    case 'Driver':
      return `Coach repeat late or unresponsive drivers${rText} with mandatory pre-pickup check-in milestones${uText}.`;
  }
}

export function calcMomentumAndAccel(
  dailyDowntimeByDate: Map<string, number | null>,
  anchorDate: string
): {
  slopePerDay: number | null;
  acceleration: number | null;
  direction: 'improving' | 'worsening' | 'steady' | 'insufficient';
  meaning: string;
} {
  const ma7At = (d: string): number | null => {
    const vals: number[] = [];
    for (let i = 6; i >= 0; i--) {
      const v = dailyDowntimeByDate.get(addDays(d, -i));
      if (v !== null && v !== undefined) vals.push(v);
    }
    return vals.length >= 4 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };

  const slopeAt = (endDay: string): number | null => {
    const pts: number[] = [];
    for (let i = 6; i >= 0; i--) {
      const m = ma7At(addDays(endDay, -i));
      if (m === null) return null;
      pts.push(m);
    }
    return calcOlsSlope(pts);
  };

  const slopeNow = slopeAt(anchorDate);
  if (slopeNow === null) {
    return {
      slopePerDay: null,
      acceleration: null,
      direction: 'insufficient',
      meaning: 'Need at least 13 elapsed days of fleet data to measure trend.',
    };
  }
  const slopePrev = slopeAt(addDays(anchorDate, -7));
  const accel = slopePrev !== null ? r2(slopeNow - slopePrev) : null;
  const roundedSlope = r2(slopeNow);

  let direction: 'improving' | 'worsening' | 'steady' = 'steady';
  let meaning = '7-day downtime trend is holding flat.';
  if (roundedSlope <= -0.15) {
    direction = 'improving';
    meaning = `Downtime is dropping ${Math.abs(roundedSlope).toFixed(2)}%/day${
      accel !== null ? (accel < -0.05 ? ' and speeding up.' : accel > 0.05 ? ' but slowing down.' : '.') : '.'
    }`;
  } else if (roundedSlope >= 0.15) {
    direction = 'worsening';
    meaning = `Downtime is rising +${roundedSlope.toFixed(2)}%/day${
      accel !== null ? (accel > 0.05 ? ' and accelerating.' : accel < -0.05 ? ' though easing.' : '.') : '.'
    }`;
  }

  return { slopePerDay: roundedSlope, acceleration: accel, direction, meaning };
}

const ONGOING_SHORT_HORIZON_DAYS = 3;
const LONG_HORIZON_PARTIES = new Set<OffdayParty>(['HR/No driver', 'Accident']);

export function calcMonthForecast(
  ym: string,
  today: string,
  fleet: OffdayFleetRow[],
  dailyAdjLostByDate: Map<string, number>,
  currentSummary: MonthSummaryRow,
  opts?: {
    incidents?: Iterable<OffdayIncident>;
    freeHomeDaysPerMonth?: number;
  }
): MonthForecast {
  const curYm = today.slice(0, 7);
  const totalDaysInMo = daysInMonth(ym);
  const emptyRemaining = {
    remainingCapacity: 0,
    remainingProjectedLost: null as number | null,
    remainingLowLost: null as number | null,
    remainingHighLost: null as number | null,
    remainingDowntimePct: null as number | null,
    remainingUptimePct: null as number | null,
    remainingLowUptimePct: null as number | null,
    remainingHighUptimePct: null as number | null,
    scheduledFutureBillableDays: 0,
    ongoingProjectedBillableDays: 0,
    unplannedExpectedDays: 0,
    dailyForecast: [] as MonthForecastDailyPoint[],
  };

  if (ym < curYm) {
    return {
      status: 'completed',
      message: 'Month completed — showing final results.',
      elapsedDays: totalDaysInMo,
      daysLeft: 0,
      projectedCapacity: currentSummary.totalDays,
      projectedLost: currentSummary.offDays,
      lowLost: currentSummary.offDays,
      highLost: currentSummary.offDays,
      projectedDowntimePct: currentSummary.downtimePct,
      lowDowntimePct: currentSummary.downtimePct,
      highDowntimePct: currentSummary.downtimePct,
      projectedUptimePct: currentSummary.availabilityPct,
      lowUptimePct: currentSummary.availabilityPct,
      highUptimePct: currentSummary.availabilityPct,
      avgDailyLost: currentSummary.elapsedDays > 0 ? r2(currentSummary.offDays / currentSummary.elapsedDays) : null,
      ...emptyRemaining,
    };
  }
  if (ym > curYm) {
    return {
      status: 'upcoming',
      message: 'Month has not started yet.',
      elapsedDays: 0,
      daysLeft: totalDaysInMo,
      projectedCapacity: 0,
      projectedLost: null,
      lowLost: null,
      highLost: null,
      projectedDowntimePct: null,
      lowDowntimePct: null,
      highDowntimePct: null,
      projectedUptimePct: null,
      lowUptimePct: null,
      highUptimePct: null,
      avgDailyLost: null,
      ...emptyRemaining,
    };
  }

  const elapsedDays = Number(today.slice(8, 10));
  const daysLeft = Math.max(0, totalDaysInMo - elapsedDays);
  if (elapsedDays < 14) {
    return {
      status: 'insufficient_data',
      message: `Not enough data (${elapsedDays} of 14 required days elapsed).`,
      elapsedDays,
      daysLeft,
      projectedCapacity: currentSummary.totalDays,
      projectedLost: null,
      lowLost: null,
      highLost: null,
      projectedDowntimePct: null,
      lowDowntimePct: null,
      highDowntimePct: null,
      projectedUptimePct: null,
      lowUptimePct: null,
      highUptimePct: null,
      avgDailyLost: null,
      ...emptyRemaining,
    };
  }

  const mStart = monthStart(ym);
  const mEnd = monthEnd(ym);
  const freeHomeAllowance = Math.max(0, opts?.freeHomeDaysPerMonth ?? DEFAULT_FREE_HOME_DAYS);

  // Baseline unplanned downtime rate from the last 7 COMPLETED days (today-7 .. today-1)
  // so an unfinished `today` does not artificially pull the run-rate down.
  const prior7Dates: string[] = [];
  const recentRates: number[] = [];
  for (let i = 7; i >= 1; i--) {
    const d = addDays(today, -i);
    prior7Dates.push(d);
    const tr = activeTrucksOnDate(fleet, d).size;
    if (tr > 0) {
      const adj = dailyAdjLostByDate.get(d) ?? 0;
      recentRates.push(Math.min(1, Math.max(0, adj / tr)));
    }
  }
  const baseRate = recentRates.length
    ? recentRates.reduce((a, b) => a + b, 0) / recentRates.length
    : 0;
  const rateVariance = recentRates.length
    ? recentRates.reduce((a, v) => a + (v - baseRate) ** 2, 0) / recentRates.length
    : 0;
  const sdRate = Math.sqrt(rateVariance);

  // Track elapsed billable & raw weight per (incidentId, date) in prior7Dates so carrying an
  // already-long-running ongoing incident forward does not double-count it in the baseline rate.
  const prior7Set = new Set(prior7Dates);
  const incPriorBillable = new Map<string, Map<string, number>>();
  const incPriorRaw = new Map<string, Map<string, number>>();

  // Expand elapsed + known future (scheduled + carried-forward ongoing) slices within `ym`
  // so the per-driver monthly free Home time allowance carries accurately across today -> month-end.
  interface ForecastSlice {
    date: string;
    weight: number;
    billableWeight: number;
    kind: 'elapsed' | 'scheduled' | 'ongoing';
    incident: OffdayIncident;
  }

  const monthSlices: ForecastSlice[] = [];
  const scheduledUnitDayWeight = new Map<string, number>();

  if (opts?.incidents) {
    const incList = Array.from(opts.incidents);

    // 1. Elapsed slices (in ym, <= today) + explicit future scheduled slices (in ym, > today)
    for (const inc of incList) {
      if (inc.voided || !isYmd(inc.startDate)) continue;
      if (inc.hoursLost !== null) {
        if (inc.startDate < mStart || inc.startDate > mEnd) continue;
        if (!isUnitInFleetOnDate(fleet, inc.unit, inc.startDate)) continue;
        const w = inc.hoursLost / 24;
        const kind: ForecastSlice['kind'] = inc.startDate <= today ? 'elapsed' : 'scheduled';
        monthSlices.push({ date: inc.startDate, weight: w, billableWeight: w, kind, incident: inc });
        if (kind === 'scheduled') {
          const uk = `${inc.unit}|${inc.startDate}`;
          scheduledUnitDayWeight.set(uk, Math.min(1, (scheduledUnitDayWeight.get(uk) ?? 0) + w));
        }
        continue;
      }

      if (inc.ongoing) {
        // Elapsed part of ongoing incident (<= today)
        if (inc.startDate <= today) {
          const sFrom = inc.startDate > mStart ? inc.startDate : mStart;
          const sTo = today < mEnd ? today : mEnd;
          for (let d = sFrom; d <= sTo; d = addDays(d, 1)) {
            if (!isUnitInFleetOnDate(fleet, inc.unit, d)) continue;
            monthSlices.push({ date: d, weight: 1, billableWeight: 1, kind: 'elapsed', incident: inc });
          }
        }
        continue;
      }

      // Non-ongoing full-day incident: include both elapsed (<= today) and future scheduled (> today)
      const incEnd = inc.endDate || inc.startDate;
      if (incEnd < mStart || inc.startDate > mEnd) continue;
      const sFrom = inc.startDate > mStart ? inc.startDate : mStart;
      const sTo = incEnd < mEnd ? incEnd : mEnd;
      for (let d = sFrom; d <= sTo; d = addDays(d, 1)) {
        if (!isUnitInFleetOnDate(fleet, inc.unit, d)) continue;
        const kind: ForecastSlice['kind'] = d <= today ? 'elapsed' : 'scheduled';
        monthSlices.push({ date: d, weight: 1, billableWeight: 1, kind, incident: inc });
        if (kind === 'scheduled') {
          const uk = `${inc.unit}|${d}`;
          scheduledUnitDayWeight.set(uk, 1);
        }
      }
    }

    // 2. Carry forward active ongoing ("Still off") incidents into future days (> today)
    //    without double-counting any truck already scheduled off on that day.
    if (daysLeft > 0) {
      const ongoingUnitDayUsed = new Set<string>();
      for (const inc of incList) {
        if (inc.voided || !inc.ongoing || !isYmd(inc.startDate) || inc.startDate > today) continue;
        const horizonEnd = incidentParties(inc).some((p) => LONG_HORIZON_PARTIES.has(p))
          ? mEnd
          : (() => {
              const h = addDays(today, ONGOING_SHORT_HORIZON_DAYS);
              return h < mEnd ? h : mEnd;
            })();
        const fStart = addDays(today, 1);
        for (let d = fStart; d <= horizonEnd; d = addDays(d, 1)) {
          if (!isUnitInFleetOnDate(fleet, inc.unit, d)) continue;
          const uk = `${inc.unit}|${d}`;
          const alreadySched = scheduledUnitDayWeight.get(uk) ?? 0;
          if (alreadySched >= 1 || ongoingUnitDayUsed.has(uk)) continue;
          const remW = Math.max(0, 1 - alreadySched);
          ongoingUnitDayUsed.add(uk);
          monthSlices.push({ date: d, weight: remW, billableWeight: remW, kind: 'ongoing', incident: inc });
        }
      }
    }

    // 3. Apply per-driver monthly free Home time allowance strictly chronologically across the full month
    const homeByDriver = new Map<string, ForecastSlice[]>();
    for (const s of monthSlices) {
      if (!incidentParties(s.incident).includes('Home time')) continue;
      const drvKey = s.incident.driver.trim().toLowerCase() || `unit:${s.incident.unit}`;
      const list = homeByDriver.get(drvKey) ?? [];
      list.push(s);
      homeByDriver.set(drvKey, list);
    }
    for (const list of homeByDriver.values()) {
      list.sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          a.incident.createdAt.localeCompare(b.incident.createdAt) ||
          a.incident.id.localeCompare(b.incident.id)
      );
      let rem = freeHomeAllowance;
      for (const s of list) {
        if (rem <= 0) break;
        const homeShare = s.weight / incidentParties(s.incident).length;
        const free = Math.min(homeShare, rem);
        s.billableWeight = s.weight - free;
        rem -= free;
      }
    }
  }

  // Group known future slices by date (and record elapsed prior-7 weights for long-term ongoing dedup)
  const futureKnownByDate = new Map<
    string,
    {
      schedRaw: number;
      schedBillable: number;
      longOngoingRaw: number;
      longOngoingBillable: number;
      longOngoingIds: Set<string>;
      shortOngoingBillable: number;
    }
  >();
  for (const s of monthSlices) {
    if (s.kind === 'elapsed') {
      if (prior7Set.has(s.date)) {
        const bm = incPriorBillable.get(s.incident.id) ?? new Map<string, number>();
        bm.set(s.date, (bm.get(s.date) ?? 0) + s.billableWeight);
        incPriorBillable.set(s.incident.id, bm);
        const rm = incPriorRaw.get(s.incident.id) ?? new Map<string, number>();
        rm.set(s.date, (rm.get(s.date) ?? 0) + s.weight);
        incPriorRaw.set(s.incident.id, rm);
      }
      continue;
    }
    const cur = futureKnownByDate.get(s.date) ?? {
      schedRaw: 0,
      schedBillable: 0,
      longOngoingRaw: 0,
      longOngoingBillable: 0,
      longOngoingIds: new Set<string>(),
      shortOngoingBillable: 0,
    };
    if (s.kind === 'scheduled') {
      cur.schedRaw += s.weight;
      cur.schedBillable += s.billableWeight;
    } else if (incidentParties(s.incident).some((p) => LONG_HORIZON_PARTIES.has(p))) {
      cur.longOngoingRaw += s.weight;
      cur.longOngoingBillable += s.billableWeight;
      cur.longOngoingIds.add(s.incident.id);
    } else {
      cur.shortOngoingBillable += s.billableWeight;
    }
    futureKnownByDate.set(s.date, cur);
  }

  const effectiveRateExcluding = (excludeIds: Set<string>): number => {
    if (!excludeIds.size) return baseRate;
    const rates: number[] = [];
    for (const rd of prior7Dates) {
      let tr = activeTrucksOnDate(fleet, rd).size;
      let adj = dailyAdjLostByDate.get(rd) ?? 0;
      for (const id of excludeIds) {
        tr -= incPriorRaw.get(id)?.get(rd) ?? 0;
        adj -= incPriorBillable.get(id)?.get(rd) ?? 0;
      }
      if (tr > 0) rates.push(Math.min(1, Math.max(0, adj / tr)));
    }
    return rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
  };

  // Project each remaining day (today + 1 .. mEnd)
  const dailyForecast: MonthForecastDailyPoint[] = [];
  let remainingCapacity = 0;
  let remainingLostRaw = 0;
  let remainingLowRaw = 0;
  let remainingHighRaw = 0;
  let scheduledFutureBillableDays = 0;
  let ongoingProjectedBillableDays = 0;
  let unplannedExpectedDays = 0;

  for (let dayNum = elapsedDays + 1; dayNum <= totalDaysInMo; dayNum++) {
    const d = `${ym}-${String(dayNum).padStart(2, '0')}`;
    const dayCap = activeTrucksOnDate(fleet, d).size;
    const known = futureKnownByDate.get(d) ?? {
      schedRaw: 0,
      schedBillable: 0,
      longOngoingRaw: 0,
      longOngoingBillable: 0,
      longOngoingIds: new Set<string>(),
      shortOngoingBillable: 0,
    };

    const pinnedRaw = known.schedRaw + known.longOngoingRaw;
    const pinnedBillable = known.schedBillable + known.longOngoingBillable;
    const openTrucks = Math.max(0, dayCap - pinnedRaw);
    const dayBaseRate = effectiveRateExcluding(known.longOngoingIds);
    const shortBaseline = openTrucks * dayBaseRate;
    const shortTotal = Math.max(known.shortOngoingBillable, shortBaseline);
    const dayProjected = dayCap > 0 ? Math.min(dayCap, pinnedBillable + shortTotal) : pinnedBillable + shortTotal;

    const shortLow = Math.max(known.shortOngoingBillable, Math.max(0, dayBaseRate - sdRate) * openTrucks);
    const shortHigh = Math.max(known.shortOngoingBillable, Math.min(1, dayBaseRate + sdRate) * openTrucks);
    const dayLow = Math.max(0, pinnedBillable + shortLow);
    const dayHigh = dayCap > 0 ? Math.min(dayCap, pinnedBillable + shortHigh) : pinnedBillable + shortHigh;

    const dayOngoingTotal = known.longOngoingBillable + known.shortOngoingBillable;
    const dayUnplannedExtra = Math.max(0, dayProjected - known.schedBillable - dayOngoingTotal);

    const dayDt = dayCap > 0 ? r2((dayProjected / dayCap) * 100) : null;
    const dayUp = dayDt !== null ? r2(Math.max(0, 100 - dayDt)) : null;

    remainingCapacity += dayCap;
    remainingLostRaw += dayProjected;
    remainingLowRaw += Math.min(dayProjected, dayLow);
    remainingHighRaw += Math.max(dayProjected, dayHigh);
    scheduledFutureBillableDays += known.schedBillable;
    ongoingProjectedBillableDays += dayOngoingTotal;
    unplannedExpectedDays += dayUnplannedExtra;

    dailyForecast.push({
      date: d,
      activeTrucks: dayCap,
      scheduledBillableLost: r2(known.schedBillable),
      ongoingBillableLost: r2(dayOngoingTotal),
      unplannedExpectedLost: r2(dayUnplannedExtra),
      projectedLost: r2(dayProjected),
      projectedDowntimePct: dayDt,
      projectedUptimePct: dayUp,
    });
  }

  const projectedCapacity = currentSummary.totalDays + remainingCapacity;
  const lostSoFar = currentSummary.offDays;

  const projectedLost = r2(lostSoFar + remainingLostRaw);
  const lowLost = r2(Math.max(lostSoFar, lostSoFar + remainingLowRaw));
  const highLost = r2(
    projectedCapacity > 0
      ? Math.min(projectedCapacity, lostSoFar + remainingHighRaw)
      : lostSoFar + remainingHighRaw
  );

  const projectedDowntimePct = projectedCapacity > 0 ? r2((projectedLost / projectedCapacity) * 100) : null;
  const lowDowntimePct = projectedCapacity > 0 ? r2((lowLost / projectedCapacity) * 100) : null;
  const highDowntimePct = projectedCapacity > 0 ? r2((highLost / projectedCapacity) * 100) : null;

  const projectedUptimePct = projectedDowntimePct !== null ? r2(Math.max(0, 100 - projectedDowntimePct)) : null;
  // Higher lost days => lower uptime; lower lost days => higher uptime
  const lowUptimePct = highDowntimePct !== null ? r2(Math.max(0, 100 - highDowntimePct)) : null;
  const highUptimePct = lowDowntimePct !== null ? r2(Math.max(0, 100 - lowDowntimePct)) : null;

  const remainingProjectedLost = daysLeft > 0 ? r2(remainingLostRaw) : 0;
  const remainingLowLost = daysLeft > 0 ? r2(remainingLowRaw) : 0;
  const remainingHighLost = daysLeft > 0 ? r2(remainingHighRaw) : 0;
  const remainingDowntimePct =
    daysLeft > 0 && remainingCapacity > 0 ? r2((remainingProjectedLost / remainingCapacity) * 100) : null;
  const remainingUptimePct =
    remainingDowntimePct !== null ? r2(Math.max(0, 100 - remainingDowntimePct)) : null;
  const remainingLowDt =
    daysLeft > 0 && remainingCapacity > 0 ? r2((remainingLowLost / remainingCapacity) * 100) : null;
  const remainingHighDt =
    daysLeft > 0 && remainingCapacity > 0 ? r2((remainingHighLost / remainingCapacity) * 100) : null;
  const remainingLowUptimePct =
    remainingHighDt !== null ? r2(Math.max(0, 100 - remainingHighDt)) : null;
  const remainingHighUptimePct =
    remainingLowDt !== null ? r2(Math.max(0, 100 - remainingLowDt)) : null;

  const avgDailyLost =
    daysLeft > 0
      ? r2(remainingLostRaw / daysLeft)
      : currentSummary.elapsedDays > 0
      ? r2(currentSummary.offDays / currentSummary.elapsedDays)
      : null;

  return {
    status: 'ok',
    message:
      daysLeft === 0
        ? 'Final day of the month.'
        : `On pace for ${fmtD(projectedLost)}d lost (${fmtD(lowLost)}–${fmtD(highLost)}d) with ${daysLeft}d left.`,
    elapsedDays,
    daysLeft,
    projectedCapacity,
    projectedLost,
    lowLost,
    highLost,
    projectedDowntimePct,
    lowDowntimePct,
    highDowntimePct,
    projectedUptimePct,
    lowUptimePct,
    highUptimePct,
    avgDailyLost,
    remainingCapacity,
    remainingProjectedLost,
    remainingLowLost,
    remainingHighLost,
    remainingDowntimePct,
    remainingUptimePct,
    remainingLowUptimePct,
    remainingHighUptimePct,
    scheduledFutureBillableDays: r2(scheduledFutureBillableDays),
    ongoingProjectedBillableDays: r2(ongoingProjectedBillableDays),
    unplannedExpectedDays: r2(unplannedExpectedDays),
    dailyForecast,
  };
}

/** Master pure analytics computation for any selected month `ym` (YYYY-MM). */
export function computeOffdaysAnalytics(params: {
  month: string;
  today: string;
  incidents: OffdayIncident[];
  fleet: OffdayFleetRow[];
  reasons: OffdayReason[];
  freeHomeDaysPerMonth: number;
}): OverviewAnalytics {
  const { month, today, incidents, fleet, reasons, freeHomeDaysPerMonth } = params;
  const reasonMap = new Map(reasons.map((r) => [r.id, r.name]));
  const slices = expandIncidentsByDay(incidents, today, freeHomeDaysPerMonth, fleet);

  // Discover all relevant months from fleet, slices, and selected month
  const monthSet = new Set<string>([month, today.slice(0, 7)]);
  for (const s of slices) monthSet.add(s.month);
  for (const f of fleet) {
    if (isYmd(f.activeFrom)) {
      const m = f.activeFrom.slice(0, 7);
      if (m <= today.slice(0, 7)) monthSet.add(m);
    }
  }
  // Fill contiguous months between earliest slice/selected month and today (capped to 24 months back)
  const sortedFound = [...monthSet].sort();
  const minMo = sortedFound[0];
  const maxMo = sortedFound[sortedFound.length - 1];
  const allMonths: string[] = [];
  for (let m = minMo; m <= maxMo && allMonths.length < 36; m = nextMonth(m)) {
    allMonths.push(m);
  }

  const monthlyHistory = allMonths
    .map((m) => calcMonthSummary(m, fleet, slices, today))
    .filter((row) => row.totalDays > 0 || row.rawOffDays > 0 || row.month === month);

  const current =
    monthlyHistory.find((r) => r.month === month) ?? calcMonthSummary(month, fleet, slices, today);
  const prevYm = prevMonth(month);
  const previousMonth =
    monthlyHistory.find((r) => r.month === prevYm) ??
    (() => {
      const p = calcMonthSummary(prevYm, fleet, slices, today);
      return p.totalDays > 0 || p.rawOffDays > 0 ? p : null;
    })();

  const deltaUptimeVsLastMonth =
    current.availabilityPct !== null && previousMonth?.availabilityPct !== null && previousMonth !== null
      ? r2(current.availabilityPct - previousMonth.availabilityPct)
      : null;
  const deltaDowntimeVsLastMonth =
    current.downtimePct !== null && previousMonth?.downtimePct !== null && previousMonth !== null
      ? r2(current.downtimePct - previousMonth.downtimePct)
      : null;

  // Build daily maps for momentum/acceleration (cover 35 days before anchorDate through anchorDate)
  const mStart = monthStart(month);
  const mEnd = monthEnd(month);
  const anchorDate = mEnd <= today ? mEnd : today;
  const dailyAdjLostByDate = new Map<string, number>();
  const dailyRawLostByDate = new Map<string, number>();
  for (const s of slices) {
    dailyAdjLostByDate.set(s.date, (dailyAdjLostByDate.get(s.date) ?? 0) + s.billableWeight);
    dailyRawLostByDate.set(s.date, (dailyRawLostByDate.get(s.date) ?? 0) + s.weight);
  }

  const seriesStart = addDays(mStart, -28);
  const dailyDowntimeByDate = new Map<string, number | null>();
  if (anchorDate >= seriesStart) {
    for (let d = seriesStart; d <= anchorDate; d = addDays(d, 1)) {
      const tr = activeTrucksOnDate(fleet, d).size;
      const adj = dailyAdjLostByDate.get(d) ?? 0;
      dailyDowntimeByDate.set(d, tr > 0 ? (adj / tr) * 100 : null);
    }
  }

  const ma7OnDate = (d: string): number | null => {
    const win: number[] = [];
    for (let k = 6; k >= 0; k--) {
      const v = dailyDowntimeByDate.get(addDays(d, -k));
      if (v !== null && v !== undefined) win.push(v);
    }
    return win.length >= 4 ? r2(win.reduce((a, b) => a + b, 0) / win.length) : null;
  };

  const momentumBase = calcMomentumAndAccel(dailyDowntimeByDate, anchorDate);
  const forecast = calcMonthForecast(month, today, fleet, dailyAdjLostByDate, current, {
    incidents,
    freeHomeDaysPerMonth,
  });

  // Daily series for the selected month (actual days + future forecast & momentum projection through month end)
  const totalDaysMo = daysInMonth(month);
  const isCurrentMonth = month === today.slice(0, 7);
  const elapsedDayNum = isCurrentMonth ? Number(today.slice(8, 10)) : 0;
  const dailySeries: OverviewAnalytics['dailySeries'] = [];
  let anchorMa7: number | null = null;

  for (let dayNum = 1; dayNum <= totalDaysMo; dayNum++) {
    const d = `${month}-${String(dayNum).padStart(2, '0')}`;
    if (d <= today) {
      const tr = activeTrucksOnDate(fleet, d).size;
      const adj = r2(dailyAdjLostByDate.get(d) ?? 0);
      const raw = r2(dailyRawLostByDate.get(d) ?? 0);
      const dt = tr > 0 ? r2((adj / tr) * 100) : null;
      // 7-day moving average
      const win: number[] = [];
      for (let k = 6; k >= 0; k--) {
        const v = dailyDowntimeByDate.get(addDays(d, -k));
        if (v !== null && v !== undefined) win.push(v);
      }
      const ma7 = win.length ? r2(win.reduce((a, b) => a + b, 0) / win.length) : null;
      if (d === today) anchorMa7 = ma7;
      dailySeries.push({
        date: d,
        day: dayNum,
        activeTrucks: tr,
        adjustedLost: adj,
        rawLost: raw,
        downtimePct: dt,
        ma7,
        momentumPct: null,
        scheduledLost: null,
        ongoingLost: null,
        unplannedLost: null,
        isForecast: false,
      });
    }
  }

  const forecastByDate = new Map(forecast.dailyForecast.map((f) => [f.date, f]));
  const hasForecastFuture = forecast.status === 'ok' && forecast.dailyForecast.length > 0;
  const hasMomentumProjection =
    isCurrentMonth && momentumBase.slopePerDay !== null && anchorMa7 !== null && elapsedDayNum < totalDaysMo;

  let momProjCap = current.totalDays;
  let momProjLost = current.offDays;
  let projectedEndDayDowntimePct: number | null = null;

  if (isCurrentMonth && (hasForecastFuture || hasMomentumProjection)) {
    for (let dayNum = elapsedDayNum + 1; dayNum <= totalDaysMo; dayNum++) {
      const d = `${month}-${String(dayNum).padStart(2, '0')}`;
      const offset = dayNum - elapsedDayNum;
      const trFuture = activeTrucksOnDate(fleet, d).size;
      const fDay = forecastByDate.get(d) ?? null;
      const forecastDt = fDay?.projectedDowntimePct ?? null;
      const momentumPct = hasMomentumProjection
        ? r2(Math.min(100, Math.max(0, anchorMa7! + momentumBase.slopePerDay! * offset)))
        : null;

      if (momentumPct !== null) {
        momProjCap += trFuture;
        momProjLost += (momentumPct / 100) * trFuture;
        projectedEndDayDowntimePct = momentumPct;
      }

      const dayLost =
        fDay !== null
          ? fDay.projectedLost
          : momentumPct !== null
          ? r2((momentumPct / 100) * trFuture)
          : 0;

      dailySeries.push({
        date: d,
        day: dayNum,
        activeTrucks: fDay ? fDay.activeTrucks : trFuture,
        adjustedLost: dayLost,
        rawLost: dayLost,
        downtimePct: forecastDt,
        ma7: forecastDt,
        momentumPct,
        scheduledLost: fDay ? fDay.scheduledBillableLost : null,
        ongoingLost: fDay ? fDay.ongoingBillableLost : null,
        unplannedLost: fDay ? fDay.unplannedExpectedLost : null,
        isForecast: true,
      });
    }
  }

  const projectedEomDowntimePct =
    hasMomentumProjection && momProjCap > 0 ? r2((momProjLost / momProjCap) * 100) : null;
  const projectedEomUptimePct =
    projectedEomDowntimePct !== null ? r2(Math.max(0, 100 - projectedEomDowntimePct)) : null;

  const momentum = {
    ...momentumBase,
    projectedEomDowntimePct,
    projectedEomUptimePct,
    projectedEndDayDowntimePct,
  };

  // Causes (Pareto) for the selected month
  const mSlices = slices.filter((s) => s.month === month);
  const causeStats = new Map<
    OffdayParty,
    {
      adj: number;
      raw: number;
      free: number;
      incIds: Set<string>;
      byReason: Map<string, number>;
      byUnit: Map<string, number>;
    }
  >();
  for (const p of OFFDAY_PARTIES) {
    causeStats.set(p, {
      adj: 0,
      raw: 0,
      free: 0,
      incIds: new Set(),
      byReason: new Map(),
      byUnit: new Map(),
    });
  }
  for (const s of mSlices) {
    const rName = reasonMap.get(s.incident.reasonId) ?? s.incident.reasonId;
    for (const pw of s.partyWeights) {
      const st = causeStats.get(pw.party)!;
      st.adj += pw.billable;
      st.raw += pw.raw;
      st.free += pw.free;
      st.incIds.add(s.incident.id);
      st.byReason.set(rName, (st.byReason.get(rName) ?? 0) + pw.billable);
      st.byUnit.set(s.incident.unit, (st.byUnit.get(s.incident.unit) ?? 0) + pw.billable);
    }
  }

  const totalAdj = current.offDays;
  const causes = OFFDAY_PARTIES.map((party) => {
    const st = causeStats.get(party)!;
    const adj = r2(st.adj);
    return {
      party,
      adjustedDays: adj,
      rawDays: r2(st.raw),
      freeHomeDays: r2(st.free),
      sharePct: totalAdj > 0 ? r1((adj / totalAdj) * 100) : 0,
      incidentCount: st.incIds.size,
    };
  })
    .filter((c) => c.rawDays > 0 || c.adjustedDays > 0)
    .sort((a, b) => b.adjustedDays - a.adjustedDays || b.rawDays - a.rawDays);

  // Fix First (Top 3 causes by adjusted days)
  const fixFirst: FixFirstItem[] = causes
    .filter((c) => c.adjustedDays > 0)
    .slice(0, 3)
    .map((c) => {
      const st = causeStats.get(c.party)!;
      const topReason = [...st.byReason.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
      const topUnit = [...st.byUnit.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
      let uptimeGainIfHalved = 0;
      if (current.totalDays > 0 && current.availabilityPct !== null) {
        const halvedDowntime = ((current.offDays - c.adjustedDays / 2) / current.totalDays) * 100;
        const halvedUptime = Math.max(0, 100 - halvedDowntime);
        uptimeGainIfHalved = r2(Math.max(0, halvedUptime - current.availabilityPct));
      }
      return {
        party: c.party,
        daysLost: c.adjustedDays,
        uptimeGainIfHalved,
        topReason,
        topUnit,
        action: suggestedActionFor(c.party, topReason, topUnit, freeHomeDaysPerMonth),
      };
    });

  // Still off now (ongoing live incidents)
  const stillOffNow = incidents
    .filter((e) => !e.voided && e.ongoing)
    .map((e) => {
      const ps = incidentParties(e);
      return {
        id: e.id,
        unit: e.unit,
        driver: e.driver,
        party: ps[0],
        parties: ps,
        reasonName: reasonMap.get(e.reasonId) ?? e.reasonId,
        startDate: e.startDate,
        daysSoFar: daysInclusive(e.startDate, today >= e.startDate ? today : e.startDate),
        note: e.note,
        version: e.version,
      };
    })
    .sort((a, b) => b.daysSoFar - a.daysSoFar || natCompare(a.unit, b.unit));

  // Top 5 repeat drivers in selected month
  const driverAgg = new Map<
    string,
    {
      driver: string;
      units: Set<string>;
      incIds: Set<string>;
      adj: number;
      raw: number;
      byParty: Map<OffdayParty, number>;
    }
  >();
  for (const s of mSlices) {
    const label = s.incident.driver.trim() || `Unit ${s.incident.unit}`;
    const key = label.toLowerCase();
    const cur = driverAgg.get(key) ?? {
      driver: label,
      units: new Set<string>(),
      incIds: new Set<string>(),
      adj: 0,
      raw: 0,
      byParty: new Map<OffdayParty, number>(),
    };
    cur.units.add(s.incident.unit);
    cur.incIds.add(s.incident.id);
    cur.adj += s.billableWeight;
    cur.raw += s.weight;
    for (const pw of s.partyWeights) {
      cur.byParty.set(pw.party, (cur.byParty.get(pw.party) ?? 0) + pw.raw);
    }
    driverAgg.set(key, cur);
  }
  const topRepeatDrivers = [...driverAgg.entries()]
    .map(([key, v]) => ({
      key,
      driver: v.driver,
      units: [...v.units].sort(natCompare),
      incidentCount: v.incIds.size,
      adjustedDays: r2(v.adj),
      rawDays: r2(v.raw),
      topParty: ([...v.byParty.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'Driver') as OffdayParty,
    }))
    .sort((a, b) => b.incidentCount - a.incidentCount || b.rawDays - a.rawDays)
    .slice(0, 5);

  // Compute ALL weeks across history so we can rank every completed week against all previous completed weeks
  interface RawWeek {
    month: string;
    index: number;
    label: string;
    startDate: string;
    endDate: string;
    status: 'completed' | 'in_progress' | 'upcoming';
    elapsedDays: number;
    capacity: number;
    rawLostDays: number;
    freeHomeDays: number;
    adjustedLostDays: number;
    downtimePct: number | null;
    availabilityPct: number | null;
    band: UptimeBand | null;
    slices: DaySlice[];
  }

  const allWeeks: RawWeek[] = [];
  for (const ym of allMonths) {
    for (const w of monthWeekRanges(ym)) {
      const status: RawWeek['status'] =
        w.endDate < today ? 'completed' : w.startDate <= today && today <= w.endDate ? 'in_progress' : 'upcoming';
      const { capacity, elapsedDays } = calcPeriodCapacity(fleet, w.startDate, w.endDate, today);
      const wSlices = slices.filter((s) => s.date >= w.startDate && s.date <= w.endDate);
      let raw = 0;
      let free = 0;
      let adj = 0;
      for (const s of wSlices) {
        raw += s.weight;
        free += s.freeWeight;
        adj += s.billableWeight;
      }
      const downtimePct = capacity > 0 ? r2((adj / capacity) * 100) : null;
      const availabilityPct = downtimePct !== null ? r2(Math.max(0, 100 - downtimePct)) : null;
      allWeeks.push({
        month: ym,
        ...w,
        status,
        elapsedDays,
        capacity,
        rawLostDays: r2(raw),
        freeHomeDays: r2(free),
        adjustedLostDays: r2(adj),
        downtimePct,
        availabilityPct,
        band: availabilityPct !== null ? uptimeBand(availabilityPct) : null,
        slices: wSlices,
      });
    }
  }
  allWeeks.sort((a, b) => a.startDate.localeCompare(b.startDate));

  const completedHistory = allWeeks.filter((w) => w.status === 'completed' && w.availabilityPct !== null);

  const selectedWeeksRaw = allWeeks.filter((w) => w.month === month);
  const weeks: WeekMetrics[] = selectedWeeksRaw.map((w) => {
    const idxInAll = allWeeks.indexOf(w);
    const prior = idxInAll > 0 ? allWeeks[idxInAll - 1] : null;
    const deltaUptimeVsPrior =
      w.availabilityPct !== null && prior?.availabilityPct !== null && prior !== null
        ? r2(w.availabilityPct - prior.availabilityPct)
        : null;

    // Rank completed week against itself + all previous completed weeks by highest uptime %
    let rank: number | null = null;
    let rankOutOf = 0;
    if (w.status === 'completed' && w.availabilityPct !== null) {
      const pool = completedHistory
        .filter((cw) => cw.startDate <= w.startDate)
        .sort(
          (a, b) =>
            (b.availabilityPct ?? -1) - (a.availabilityPct ?? -1) ||
            (a.downtimePct ?? 999) - (b.downtimePct ?? 999) ||
            b.startDate.localeCompare(a.startDate)
        );
      rankOutOf = pool.length;
      rank = pool.findIndex((cw) => cw.startDate === w.startDate) + 1;
    }

    // Per-party & per-incident stats in week
    const byParty = emptyByParty();
    const affectedUnits = new Set<string>();
    const byInc = new Map<string, { inc: OffdayIncident; days: number }>();
    const slicesByDate = new Map<string, DaySlice[]>();
    for (const s of w.slices) {
      for (const pw of s.partyWeights) {
        byParty[pw.party] += pw.billable;
      }
      affectedUnits.add(s.incident.unit);
      const prevI = byInc.get(s.incident.id) ?? { inc: s.incident, days: 0 };
      prevI.days += s.weight;
      byInc.set(s.incident.id, prevI);
      const dList = slicesByDate.get(s.date) ?? [];
      dList.push(s);
      slicesByDate.set(s.date, dList);
    }
    for (const p of OFFDAY_PARTIES) byParty[p] = r2(byParty[p]);

    const dailyBreakdown: WeekDailyItem[] = [];
    for (let d = w.startDate; d <= w.endDate; d = addDays(d, 1)) {
      const future = d > today;
      const activeTrucks = activeTrucksOnDate(fleet, d).size;
      const dSlices = slicesByDate.get(d) ?? [];
      const offUnits = new Set(dSlices.map((s) => s.incident.unit));
      const dAdj = r2(dSlices.reduce((a, s) => a + s.billableWeight, 0));
      const dRaw = r2(dSlices.reduce((a, s) => a + s.weight, 0));
      const dDt = !future && activeTrucks > 0 ? r2((dAdj / activeTrucks) * 100) : null;
      const dUp = dDt !== null ? r2(Math.max(0, 100 - dDt)) : null;
      dailyBreakdown.push({
        date: d,
        activeTrucks,
        offTrucks: offUnits.size,
        adjustedLost: dAdj,
        rawLost: dRaw,
        downtimePct: dDt,
        availabilityPct: dUp,
        future,
      });
    }

    const topPEntry = (Object.entries(byParty) as Array<[OffdayParty, number]>)
      .filter(([, d]) => d > 0)
      .sort((a, b) => b[1] - a[1])[0];
    const topCause = topPEntry ? { party: topPEntry[0], days: r2(topPEntry[1]) } : null;

    const biggestEntry = [...byInc.values()].sort((a, b) => b.days - a.days)[0];
    const biggestSingleLoss = biggestEntry
      ? (() => {
          const ps = incidentParties(biggestEntry.inc);
          return {
            id: biggestEntry.inc.id,
            unit: biggestEntry.inc.unit,
            driver: biggestEntry.inc.driver,
            party: ps[0],
            parties: ps,
            reasonName: reasonMap.get(biggestEntry.inc.reasonId) ?? biggestEntry.inc.reasonId,
            days: r2(biggestEntry.days),
            note: biggestEntry.inc.note,
          };
        })()
      : null;

    // Plain-English summary
    let summary = 'No elapsed days in this week yet.';
    if (w.status !== 'upcoming' && w.availabilityPct !== null && w.band !== null) {
      const statusPrefix = w.status === 'in_progress' ? 'So far this week: ' : '';
      const deltaTxt =
        deltaUptimeVsPrior === null
          ? ''
          : deltaUptimeVsPrior > 0
          ? `, up +${deltaUptimeVsPrior.toFixed(1)}% vs prior week`
          : deltaUptimeVsPrior < 0
          ? `, down ${deltaUptimeVsPrior.toFixed(1)}% vs prior week`
          : ', unchanged vs prior week';
      const causeTxt = topCause
        ? ` Top cause: ${topCause.party} (${fmtD(topCause.days)}d).`
        : ' Zero billable off days.';
      const bigTxt = biggestSingleLoss
        ? ` Biggest single loss: Unit ${biggestSingleLoss.unit} (${fmtD(biggestSingleLoss.days)}d, ${formatPartiesLabel(biggestSingleLoss.parties)}).`
        : '';
      summary = `${statusPrefix}${w.availabilityPct.toFixed(1)}% uptime (${w.band}, ${w.downtimePct?.toFixed(1)}% downtime)${deltaTxt}.${causeTxt}${bigTxt}`;
    } else if (w.status !== 'upcoming') {
      summary = 'No active fleet capacity recorded for this week.';
    }

    const rankLine =
      w.status === 'in_progress'
        ? 'Status: In progress'
        : rank !== null
        ? `Rank: #${rank} of ${rankOutOf} completed weeks`
        : 'Status: Upcoming';

    const copyReportText = [
      `OFF DAYS REPORT — ${w.label} (${w.startDate} to ${w.endDate})`,
      `Uptime: ${w.availabilityPct !== null ? `${w.availabilityPct.toFixed(1)}% (${w.band})` : 'N/A'} | Downtime: ${
        w.downtimePct !== null ? `${w.downtimePct.toFixed(1)}%` : 'N/A'
      } | ${rankLine}`,
      `Lost Days: ${fmtD(w.adjustedLostDays)}d billable (${fmtD(w.rawLostDays)}d total, ${fmtD(w.freeHomeDays)}d free home time) / ${w.capacity} truck-days`,
      topCause ? `Top Cause: ${topCause.party} (${fmtD(topCause.days)}d)` : 'Top Cause: None',
      biggestSingleLoss
        ? `Biggest Loss: Unit ${biggestSingleLoss.unit}${biggestSingleLoss.driver ? ` (${biggestSingleLoss.driver})` : ''} — ${fmtD(biggestSingleLoss.days)}d (${formatPartiesLabel(biggestSingleLoss.parties)}: ${biggestSingleLoss.reasonName})`
        : 'Biggest Loss: None',
      `Summary: ${summary}`,
    ].join('\n');

    // Build per-week Actual vs Forecast & Momentum prediction series
    const buildWeekPrediction = (): WeekPrediction => {
      const mode: WeekPrediction['mode'] =
        w.status === 'completed' ? 'backtest' : w.status === 'in_progress' ? 'live' : 'upcoming';
      const predAnchor = mode === 'backtest' ? addDays(w.startDate, -1) : today;
      const predStart = mode === 'live' ? addDays(today, 1) : w.startDate;
      const predEnd = w.endDate;

      // Baseline daily billable downtime rate from the 7 completed days prior to prediction window:
      // - backtest: anchor-6 .. anchor (prior Mon-Sun)
      // - live/upcoming: today-7 .. today-1 (excluding incomplete today)
      const rateEnd = mode === 'backtest' ? predAnchor : addDays(today, -1);
      const prior7Dates: string[] = [];
      const priorRates: number[] = [];
      for (let i = 6; i >= 0; i--) {
        const rd = addDays(rateEnd, -i);
        prior7Dates.push(rd);
        const tr = activeTrucksOnDate(fleet, rd).size;
        if (tr > 0) {
          const adj = dailyAdjLostByDate.get(rd) ?? 0;
          priorRates.push(Math.min(1, Math.max(0, adj / tr)));
        }
      }
      const prior7Set = new Set(prior7Dates);
      const hasBaseline = priorRates.length >= 4;
      const baseRate = hasBaseline ? priorRates.reduce((a, b) => a + b, 0) / priorRates.length : 0;

      // Momentum trend as of predAnchor
      const anchorMom = calcMomentumAndAccel(dailyDowntimeByDate, predAnchor);
      const anchorMa7Val = ma7OnDate(predAnchor);
      const hasMom = anchorMom.slopePerDay !== null && anchorMa7Val !== null;

      // Expand known off-days (pre-scheduled + carried-forward ongoing/active) across [predStart..predEnd]
      // applying monthly per-driver free Home time allowance chronologically across touched months.
      const futureKnownByDate = new Map<
        string,
        {
          schedRaw: number;
          schedBillable: number;
          longOngoingRaw: number;
          longOngoingBillable: number;
          longOngoingIds: Set<string>;
          shortOngoingBillable: number;
        }
      >();
      const incPriorBillable = new Map<string, Map<string, number>>();
      const incPriorRaw = new Map<string, Map<string, number>>();

      // Index actual elapsed slices in prior7Dates per incident (for ongoing dedup against baseline)
      for (const s of slices) {
        if (!prior7Set.has(s.date)) continue;
        const bm = incPriorBillable.get(s.incident.id) ?? new Map<string, number>();
        bm.set(s.date, (bm.get(s.date) ?? 0) + s.billableWeight);
        incPriorBillable.set(s.incident.id, bm);
        const rm = incPriorRaw.get(s.incident.id) ?? new Map<string, number>();
        rm.set(s.date, (rm.get(s.date) ?? 0) + s.weight);
        incPriorRaw.set(s.incident.id, rm);
      }

      if (predStart <= predEnd) {
        const touchedMonths = new Set<string>();
        for (let d = predStart; d <= predEnd; d = addDays(d, 1)) touchedMonths.add(d.slice(0, 7));

        interface WSlice {
          date: string;
          month: string;
          weight: number;
          billableWeight: number;
          kind: 'elapsed' | 'scheduled' | 'ongoing';
          incident: OffdayIncident;
        }
        const wSlices: WSlice[] = [];
        const schedUnitDay = new Map<string, number>();

        for (const inc of incidents) {
          if (inc.voided || !isYmd(inc.startDate)) continue;
          const incCreatedDay = (inc.createdAt || '').slice(0, 10);
          // In backtest mode, only treat Home time logged in advance (created before the week) as pre-scheduled
          const isBacktestPreScheduled =
            incidentParties(inc).includes('Home time') && isYmd(incCreatedDay) && incCreatedDay <= predAnchor;

          if (inc.hoursLost !== null) {
            const mo = inc.startDate.slice(0, 7);
            if (!touchedMonths.has(mo)) continue;
            if (!isUnitInFleetOnDate(fleet, inc.unit, inc.startDate)) continue;
            const wt = inc.hoursLost / 24;
            if (inc.startDate <= predAnchor) {
              wSlices.push({ date: inc.startDate, month: mo, weight: wt, billableWeight: wt, kind: 'elapsed', incident: inc });
            } else if (inc.startDate >= predStart && inc.startDate <= predEnd) {
              if (mode !== 'backtest' || isBacktestPreScheduled) {
                wSlices.push({ date: inc.startDate, month: mo, weight: wt, billableWeight: wt, kind: 'scheduled', incident: inc });
                const uk = `${inc.unit}|${inc.startDate}`;
                schedUnitDay.set(uk, Math.min(1, (schedUnitDay.get(uk) ?? 0) + wt));
              }
            }
            continue;
          }

          const effEnd = effectiveEndDate(inc, today);
          // Elapsed days up to predAnchor within touched months (for accurate Home time allowance consumption)
          if (inc.startDate <= predAnchor) {
            const eEnd = effEnd < predAnchor ? effEnd : predAnchor;
            for (const mo of touchedMonths) {
              const ms = monthStart(mo);
              const me = monthEnd(mo);
              const from = inc.startDate > ms ? inc.startDate : ms;
              const to = eEnd < me ? eEnd : me;
              for (let d = from; d <= to; d = addDays(d, 1)) {
                if (!isUnitInFleetOnDate(fleet, inc.unit, d)) continue;
                wSlices.push({ date: d, month: mo, weight: 1, billableWeight: 1, kind: 'elapsed', incident: inc });
              }
            }
          }

          // Scheduled future days inside [predStart .. predEnd]
          if (!inc.ongoing) {
            const incEnd = inc.endDate || inc.startDate;
            if (incEnd >= predStart && inc.startDate <= predEnd) {
              const allowScheduled = mode !== 'backtest' || isBacktestPreScheduled;
              if (allowScheduled) {
                const from = inc.startDate > predStart ? inc.startDate : predStart;
                const to = incEnd < predEnd ? incEnd : predEnd;
                for (let d = from; d <= to; d = addDays(d, 1)) {
                  if (!isUnitInFleetOnDate(fleet, inc.unit, d)) continue;
                  wSlices.push({ date: d, month: d.slice(0, 7), weight: 1, billableWeight: 1, kind: 'scheduled', incident: inc });
                  schedUnitDay.set(`${inc.unit}|${d}`, 1);
                }
              }
            }
          }
        }

        // Carry-forward ongoing (live/upcoming) or already-off entering the week (backtest)
        const ongoingUnitDay = new Set<string>();
        for (const inc of incidents) {
          if (inc.voided || inc.hoursLost !== null || !isYmd(inc.startDate) || inc.startDate > predAnchor) continue;
          const carriesIn =
            mode === 'backtest'
              ? effectiveEndDate(inc, today) >= w.startDate
              : inc.ongoing;
          if (!carriesIn) continue;

          const horizonEnd = incidentParties(inc).some((p) => LONG_HORIZON_PARTIES.has(p))
            ? predEnd
            : (() => {
                const h = addDays(predAnchor, ONGOING_SHORT_HORIZON_DAYS);
                return h < predEnd ? h : predEnd;
              })();
          const from = predStart > addDays(predAnchor, 1) ? predStart : addDays(predAnchor, 1);
          for (let d = from; d <= horizonEnd; d = addDays(d, 1)) {
            if (!isUnitInFleetOnDate(fleet, inc.unit, d)) continue;
            const uk = `${inc.unit}|${d}`;
            const already = schedUnitDay.get(uk) ?? 0;
            if (already >= 1 || ongoingUnitDay.has(uk)) continue;
            const remW = Math.max(0, 1 - already);
            ongoingUnitDay.add(uk);
            wSlices.push({ date: d, month: d.slice(0, 7), weight: remW, billableWeight: remW, kind: 'ongoing', incident: inc });
          }
        }

        // Apply per-driver per-month free Home time allowance strictly chronologically
        const homeGroups = new Map<string, WSlice[]>();
        for (const s of wSlices) {
          if (!incidentParties(s.incident).includes('Home time')) continue;
          const drvKey = s.incident.driver.trim().toLowerCase() || `unit:${s.incident.unit}`;
          const k = `${s.month}|${drvKey}`;
          const list = homeGroups.get(k) ?? [];
          list.push(s);
          homeGroups.set(k, list);
        }
        const allowance = Math.max(0, freeHomeDaysPerMonth);
        for (const list of homeGroups.values()) {
          list.sort(
            (a, b) =>
              a.date.localeCompare(b.date) ||
              a.incident.createdAt.localeCompare(b.incident.createdAt) ||
              a.incident.id.localeCompare(b.incident.id)
          );
          let rem = allowance;
          for (const s of list) {
            if (rem <= 0) break;
            const homeShare = s.weight / incidentParties(s.incident).length;
            const free = Math.min(homeShare, rem);
            s.billableWeight = s.weight - free;
            rem -= free;
          }
        }

        for (const s of wSlices) {
          if (s.kind === 'elapsed') continue;
          const cur = futureKnownByDate.get(s.date) ?? {
            schedRaw: 0,
            schedBillable: 0,
            longOngoingRaw: 0,
            longOngoingBillable: 0,
            longOngoingIds: new Set<string>(),
            shortOngoingBillable: 0,
          };
          if (s.kind === 'scheduled') {
            cur.schedRaw += s.weight;
            cur.schedBillable += s.billableWeight;
          } else if (incidentParties(s.incident).some((p) => LONG_HORIZON_PARTIES.has(p))) {
            cur.longOngoingRaw += s.weight;
            cur.longOngoingBillable += s.billableWeight;
            cur.longOngoingIds.add(s.incident.id);
          } else {
            cur.shortOngoingBillable += s.billableWeight;
          }
          futureKnownByDate.set(s.date, cur);
        }
      }

      const effectiveRateExcl = (excludeIds: Set<string>): number => {
        if (!hasBaseline) return 0;
        if (!excludeIds.size) return baseRate;
        const rates: number[] = [];
        for (const rd of prior7Dates) {
          let tr = activeTrucksOnDate(fleet, rd).size;
          let adj = dailyAdjLostByDate.get(rd) ?? 0;
          for (const id of excludeIds) {
            tr -= incPriorRaw.get(id)?.get(rd) ?? 0;
            adj -= incPriorBillable.get(id)?.get(rd) ?? 0;
          }
          if (tr > 0) rates.push(Math.min(1, Math.max(0, adj / tr)));
        }
        return rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
      };

      const points: WeekPredictionPoint[] = [];
      let fullForecastCap = 0;
      let fullForecastLost = 0;
      let remForecastCap = 0;
      let remForecastLost = 0;
      let fullMomCap = 0;
      let fullMomLost = 0;
      let hasAnyForecast = false;
      let hasAnyMom = false;

      for (const day of dailyBreakdown) {
        const d = day.date;
        const isPredDay = mode === 'backtest' || day.future;
        const actualDt = !day.future ? day.downtimePct : null;
        const actualMa7 = !day.future ? ma7OnDate(d) : null;
        const actualLost = !day.future ? day.adjustedLost : null;

        let forecastDt: number | null = null;
        let forecastLost: number | null = null;
        let fSched: number | null = null;
        let fOng: number | null = null;
        let fUnp: number | null = null;
        let momDt: number | null = null;

        if (isPredDay) {
          const known = futureKnownByDate.get(d) ?? {
            schedRaw: 0,
            schedBillable: 0,
            longOngoingRaw: 0,
            longOngoingBillable: 0,
            longOngoingIds: new Set<string>(),
            shortOngoingBillable: 0,
          };
          const dayOngoingTotal = known.longOngoingBillable + known.shortOngoingBillable;
          if (hasBaseline || known.schedBillable > 0 || dayOngoingTotal > 0) {
            const tr = day.activeTrucks;
            const pinnedRaw = known.schedRaw + known.longOngoingRaw;
            const pinnedBillable = known.schedBillable + known.longOngoingBillable;
            const openTr = Math.max(0, tr - pinnedRaw);
            const shortBaseline = hasBaseline ? openTr * effectiveRateExcl(known.longOngoingIds) : 0;
            const shortTotal = Math.max(known.shortOngoingBillable, shortBaseline);
            const projLost = tr > 0 ? Math.min(tr, pinnedBillable + shortTotal) : pinnedBillable + shortTotal;
            forecastLost = r2(projLost);
            forecastDt = tr > 0 ? r2((projLost / tr) * 100) : null;
            fSched = r2(known.schedBillable);
            fOng = r2(dayOngoingTotal);
            fUnp = r2(Math.max(0, projLost - known.schedBillable - dayOngoingTotal));
            hasAnyForecast = true;
          }

          if (hasMom) {
            const offset = Math.round((ymdToMs(d) - ymdToMs(predAnchor)) / DAY_MS);
            if (offset >= 1) {
              momDt = r2(Math.min(100, Math.max(0, anchorMa7Val! + anchorMom.slopePerDay! * offset)));
              hasAnyMom = true;
            }
          }
        }

        // Accumulate full-week totals (for live: actual elapsed + predicted remaining; for backtest/upcoming: all 7 predicted days)
        if (mode === 'live' && !day.future) {
          fullForecastCap += day.activeTrucks;
          fullForecastLost += day.adjustedLost;
          fullMomCap += day.activeTrucks;
          fullMomLost += day.adjustedLost;
        } else {
          if (forecastLost !== null && day.activeTrucks > 0) {
            fullForecastCap += day.activeTrucks;
            fullForecastLost += forecastLost;
            if (mode === 'live' && day.future) {
              remForecastCap += day.activeTrucks;
              remForecastLost += forecastLost;
            }
          }
          if (momDt !== null && day.activeTrucks > 0) {
            fullMomCap += day.activeTrucks;
            fullMomLost += (momDt / 100) * day.activeTrucks;
          }
        }

        points.push({
          date: d,
          activeTrucks: day.activeTrucks,
          actualDowntimePct: actualDt,
          actualMa7,
          actualLost,
          forecastDowntimePct: forecastDt,
          forecastLost,
          forecastScheduledLost: fSched,
          forecastOngoingLost: fOng,
          forecastUnplannedLost: fUnp,
          momentumDowntimePct: momDt,
          future: day.future,
        });
      }

      const forecastUptimePct =
        hasAnyForecast && fullForecastCap > 0
          ? r2(Math.max(0, 100 - (fullForecastLost / fullForecastCap) * 100))
          : null;
      const forecastRemainingUptimePct =
        mode === 'live' && hasAnyForecast && remForecastCap > 0
          ? r2(Math.max(0, 100 - (remForecastLost / remForecastCap) * 100))
          : null;
      const momentumUptimePct =
        hasAnyMom && fullMomCap > 0
          ? r2(Math.max(0, 100 - (fullMomLost / fullMomCap) * 100))
          : null;
      const forecastErrorPct =
        mode === 'backtest' && forecastUptimePct !== null && w.availabilityPct !== null
          ? r2(forecastUptimePct - w.availabilityPct)
          : null;
      const momentumErrorPct =
        mode === 'backtest' && momentumUptimePct !== null && w.availabilityPct !== null
          ? r2(momentumUptimePct - w.availabilityPct)
          : null;

      return {
        mode,
        anchorDate: predAnchor,
        slopePerDay: anchorMom.slopePerDay,
        actualUptimePct: w.availabilityPct,
        forecastUptimePct,
        forecastRemainingUptimePct,
        momentumUptimePct,
        forecastErrorPct,
        momentumErrorPct,
        points,
      };
    };

    const prediction = buildWeekPrediction();

    return {
      index: w.index,
      label: w.label,
      month: w.month,
      startDate: w.startDate,
      endDate: w.endDate,
      status: w.status,
      elapsedDays: w.elapsedDays,
      capacity: w.capacity,
      trucksAffected: affectedUnits.size,
      incidentCount: byInc.size,
      rawLostDays: w.rawLostDays,
      freeHomeDays: w.freeHomeDays,
      adjustedLostDays: w.adjustedLostDays,
      downtimePct: w.downtimePct,
      availabilityPct: w.availabilityPct,
      band: w.band,
      rank,
      rankOutOf,
      deltaUptimeVsPrior,
      byParty,
      dailyBreakdown,
      prediction,
      topCause,
      biggestSingleLoss,
      summary,
      copyReportText,
    };
  });

  return {
    month,
    today,
    freeHomeDaysPerMonth,
    current,
    previousMonth,
    deltaUptimeVsLastMonth,
    deltaDowntimeVsLastMonth,
    momentum,
    forecast,
    dailySeries,
    causes,
    monthlyHistory,
    fixFirst,
    stillOffNow,
    topRepeatDrivers,
    weeks,
  };
}

// ───────────────────────── Fleet Status Calculation & Excel Export ─────────────────────────

export type FleetTruckStatus = 'active' | 'inactive' | 'left';
export type FleetStatusFilter = 'all' | 'active' | 'inactive' | 'was_inactive' | 'left';
export type FleetStatusSortKey =
  | 'unit'
  | 'owner'
  | 'driver'
  | 'status'
  | 'supposed'
  | 'worked'
  | 'inactive'
  | 'otherOff'
  | 'inactiveRanges';

export interface FleetStatusInactiveRange {
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  days: number;
}

export interface FleetStatusDayIncident {
  id: string;
  parties: OffdayParty[];
  reasonName: string;
  hoursLost: number | null;
  ongoing: boolean;
  note: string;
  loadNo: string;
}

export interface FleetStatusDayItem {
  date: string;
  inFleet: boolean;
  future: boolean;
  kind: 'worked' | 'inactive' | 'other_off' | 'partial' | 'not_in_fleet' | 'future';
  supposed: number;
  worked: number;
  inactive: number;
  otherOff: number;
  incidents: FleetStatusDayIncident[];
  ignoredIncidents: FleetStatusDayIncident[];
}

export interface FleetStatusTruckRow {
  unit: string;
  owner: string;
  driver: string;
  status: FleetTruckStatus;
  statusLabel: 'Active' | 'Inactive' | 'Left';
  leftDate: string;
  fleetPeriods: Array<{ activeFrom: string; activeTo: string }>;
  supposed: number;
  worked: number;
  inactive: number;
  otherOff: number;
  wasInactive: boolean;
  inactiveRanges: FleetStatusInactiveRange[];
  inactiveRangesText: string;
  timeline: FleetStatusDayItem[];
}

export interface FleetStatusTotals {
  trucks: number;
  supposed: number;
  worked: number;
  inactive: number;
  otherOff: number;
}

export interface FleetStatusReport {
  startDate: string;
  endDate: string;
  effectiveEndDate: string;
  today: string;
  rows: FleetStatusTruckRow[];
  totals: FleetStatusTotals;
  groupTotals: {
    active: FleetStatusTotals;
    inactive: FleetStatusTotals;
    left: FleetStatusTotals;
  };
  counts: {
    all: number;
    active: number;
    inactive: number;
    was_inactive: number;
    left: number;
  };
}

function fmtFleetDateShort(ymd: string, includeYear: boolean): string {
  const y = ymd.slice(0, 4);
  const m = MONTHS_SHORT[Number(ymd.slice(5, 7)) - 1] ?? '';
  const d = Number(ymd.slice(8, 10));
  return includeYear ? `${m} ${d}, ${y}` : `${m} ${d}`;
}

export function formatInactiveRangesText(ranges: FleetStatusInactiveRange[], includeYear = false): string {
  if (!ranges.length) return '';
  return ranges
    .map((rg) => {
      if (rg.startDate === rg.endDate) return fmtFleetDateShort(rg.startDate, includeYear);
      const sameYear = rg.startDate.slice(0, 4) === rg.endDate.slice(0, 4);
      const sameMonth = rg.startDate.slice(0, 7) === rg.endDate.slice(0, 7);
      if (sameMonth && !includeYear) {
        return `${fmtFleetDateShort(rg.startDate, false)}–${Number(rg.endDate.slice(8, 10))}`;
      }
      if (sameMonth && includeYear) {
        return `${fmtFleetDateShort(rg.startDate, false)}–${Number(rg.endDate.slice(8, 10))}, ${rg.endDate.slice(0, 4)}`;
      }
      if (sameYear && !includeYear) {
        return `${fmtFleetDateShort(rg.startDate, false)} – ${fmtFleetDateShort(rg.endDate, false)}`;
      }
      return `${fmtFleetDateShort(rg.startDate, true)} – ${fmtFleetDateShort(rg.endDate, true)}`;
    })
    .join(', ');
}

export function summarizeFleetStatusRows(rows: FleetStatusTruckRow[]): {
  totals: FleetStatusTotals;
  groupTotals: {
    active: FleetStatusTotals;
    inactive: FleetStatusTotals;
    left: FleetStatusTotals;
  };
} {
  const sumGroup = (list: FleetStatusTruckRow[]): FleetStatusTotals => {
    const supposed = r2(list.reduce((a, r) => a + r.supposed, 0));
    const inactive = r2(list.reduce((a, r) => a + r.inactive, 0));
    const otherOff = r2(list.reduce((a, r) => a + r.otherOff, 0));
    const worked = r2(Math.max(0, supposed - inactive - otherOff));
    return { trucks: list.length, supposed, worked, inactive, otherOff };
  };

  return {
    totals: sumGroup(rows),
    groupTotals: {
      active: sumGroup(rows.filter((r) => r.status === 'active')),
      inactive: sumGroup(rows.filter((r) => r.status === 'inactive')),
      left: sumGroup(rows.filter((r) => r.status === 'left')),
    },
  };
}

export function filterAndSortFleetStatusRows(
  rows: FleetStatusTruckRow[],
  opts?: {
    filter?: FleetStatusFilter;
    q?: string;
    sortBy?: FleetStatusSortKey;
    sortDir?: 'asc' | 'desc';
  }
): FleetStatusTruckRow[] {
  const filter = opts?.filter ?? 'all';
  const q = (opts?.q ?? '').trim().toLowerCase();
  const sortBy = opts?.sortBy ?? 'unit';
  const sortDir = opts?.sortDir === 'desc' ? 'desc' : 'asc';

  const filtered = rows.filter((r) => {
    if (filter === 'active' && r.status !== 'active') return false;
    if (filter === 'inactive' && r.status !== 'inactive') return false;
    if (filter === 'was_inactive' && !r.wasInactive) return false;
    if (filter === 'left' && r.status !== 'left') return false;
    if (q) {
      const hay = `${r.unit} ${r.owner} ${r.driver}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const statusOrder: Record<FleetTruckStatus, number> = { active: 0, inactive: 1, left: 2 };
  const dir = sortDir === 'desc' ? -1 : 1;

  return filtered.sort((a, b) => {
    let cmp = 0;
    switch (sortBy) {
      case 'owner':
        cmp = (a.owner || '').localeCompare(b.owner || '', undefined, { sensitivity: 'base' });
        break;
      case 'driver':
        cmp = (a.driver || '').localeCompare(b.driver || '', undefined, { sensitivity: 'base' });
        break;
      case 'status':
        cmp = statusOrder[a.status] - statusOrder[b.status];
        break;
      case 'supposed':
        cmp = a.supposed - b.supposed;
        break;
      case 'worked':
        cmp = a.worked - b.worked;
        break;
      case 'inactive':
        cmp = a.inactive - b.inactive;
        break;
      case 'otherOff':
        cmp = a.otherOff - b.otherOff;
        break;
      case 'inactiveRanges': {
        const aKey = a.inactiveRanges[0]?.startDate || '9999-99-99';
        const bKey = b.inactiveRanges[0]?.startDate || '9999-99-99';
        cmp = aKey.localeCompare(bKey);
        break;
      }
      case 'unit':
      default:
        cmp = natCompare(a.unit, b.unit);
        break;
    }
    return cmp !== 0 ? cmp * dir : natCompare(a.unit, b.unit);
  });
}

/**
 * Pure Fleet Status computation for any date range [startDate, endDate] clipped to <= today.
 * Rules per truck, per fleet day:
 * - Supposed = days truck was in the fleet.
 * - Inactive = fleet days tagged "HR/No driver" (even if co-tagged with other parties, counts as 1 inactive day).
 * - Other off = fleet days off for any other reason (all Home time counts as off, including free allowance).
 * - Worked = Supposed - Inactive - Other off.
 * - Never count the same day twice; partial day = hours / 24.
 */
export function computeFleetStatus(params: {
  startDate: string;
  endDate: string;
  today: string;
  fleet: OffdayFleetRow[];
  incidents: OffdayIncident[];
  reasons: OffdayReason[];
  unitMeta?: Map<string, { owner?: string; driver?: string }>;
}): FleetStatusReport {
  const { startDate, endDate, today, fleet, incidents, reasons, unitMeta } = params;
  if (!isYmd(startDate) || !isYmd(endDate) || endDate < startDate) {
    throw new UserError('Select a valid date range (start date must be on or before end date)');
  }

  const effectiveEnd = endDate <= today ? endDate : today;
  const multiYear = startDate.slice(0, 4) !== endDate.slice(0, 4) || startDate.slice(0, 4) !== today.slice(0, 4);
  const reasonMap = new Map(reasons.map((r) => [r.id, r.name]));

  // Index fleet periods by unit
  const fleetByUnit = new Map<string, OffdayFleetRow[]>();
  for (const f of fleet) {
    if (!f.unit || !isYmd(f.activeFrom)) continue;
    const list = fleetByUnit.get(f.unit) ?? [];
    list.push({ unit: f.unit, activeFrom: f.activeFrom, activeTo: f.activeTo || '' });
    fleetByUnit.set(f.unit, list);
  }
  for (const list of fleetByUnit.values()) {
    list.sort((a, b) => a.activeFrom.localeCompare(b.activeFrom));
  }

  // Index live incidents by unit
  const liveIncidentsByUnit = new Map<string, OffdayIncident[]>();
  const lastDriverByUnit = new Map<string, string>();
  const sortedLive = incidents
    .filter((e) => !e.voided && isYmd(e.startDate))
    .sort((a, b) => b.startDate.localeCompare(a.startDate));
  for (const inc of sortedLive) {
    const list = liveIncidentsByUnit.get(inc.unit) ?? [];
    list.push(inc);
    liveIncidentsByUnit.set(inc.unit, list);
    if (inc.driver && !lastDriverByUnit.has(inc.unit)) {
      lastDriverByUnit.set(inc.unit, inc.driver);
    }
  }

  const unitInFleet = (unit: string, date: string): boolean => {
    const periods = fleetByUnit.get(unit);
    if (!periods?.length) return false;
    for (const p of periods) {
      if (p.activeFrom > date) continue;
      if (p.activeTo && date > p.activeTo) continue;
      return true;
    }
    return false;
  };

  const incidentCoversDate = (inc: OffdayIncident, date: string): boolean => {
    if (inc.hoursLost !== null) return inc.startDate === date;
    const end = effectiveEndDate(inc, today);
    return inc.startDate <= date && date <= end;
  };

  const toDayIncident = (inc: OffdayIncident): FleetStatusDayIncident => ({
    id: inc.id,
    parties: incidentParties(inc),
    reasonName: reasonMap.get(inc.reasonId) ?? inc.reasonId,
    hoursLost: inc.hoursLost,
    ongoing: inc.ongoing,
    note: inc.note,
    loadNo: inc.loadNo,
  });

  const allUnits = [...fleetByUnit.keys()].sort(natCompare);
  const rows: FleetStatusTruckRow[] = [];

  for (const unit of allUnits) {
    const periods = fleetByUnit.get(unit) ?? [];
    const unitIncs = liveIncidentsByUnit.get(unit) ?? [];
    const meta = unitMeta?.get(unit);
    const owner = (meta?.owner ?? '').trim();
    const driver = (meta?.driver ?? '').trim() || lastDriverByUnit.get(unit) || '';

    // Current status as of `today`
    const inFleetToday = unitInFleet(unit, today);
    let status: FleetTruckStatus;
    let statusLabel: 'Active' | 'Inactive' | 'Left';
    let leftDate = '';

    if (!inFleetToday) {
      status = 'left';
      statusLabel = 'Left';
      const closed = periods.filter((p) => Boolean(p.activeTo)).sort((a, b) => a.activeTo.localeCompare(b.activeTo));
      const latestClosed = closed[closed.length - 1];
      if (latestClosed && isYmd(latestClosed.activeTo)) {
        leftDate = addDays(latestClosed.activeTo, 1);
      }
    } else {
      const hrToday = unitIncs.some(
        (inc) => incidentCoversDate(inc, today) && incidentParties(inc).includes('HR/No driver')
      );
      if (hrToday) {
        status = 'inactive';
        statusLabel = 'Inactive';
      } else {
        status = 'active';
        statusLabel = 'Active';
      }
    }

    let supposed = 0;
    let inactiveRaw = 0;
    let otherOffRaw = 0;
    const inactiveDates: string[] = [];
    const timeline: FleetStatusDayItem[] = [];

    for (let d = startDate; d <= endDate; d = addDays(d, 1)) {
      const inFleet = unitInFleet(unit, d);
      if (d > today) {
        timeline.push({
          date: d,
          inFleet,
          future: true,
          kind: 'future',
          supposed: 0,
          worked: 0,
          inactive: 0,
          otherOff: 0,
          incidents: [],
          ignoredIncidents: [],
        });
        continue;
      }

      const covering = unitIncs.filter((inc) => incidentCoversDate(inc, d));
      const mappedIncs = covering.map(toDayIncident);

      if (!inFleet) {
        timeline.push({
          date: d,
          inFleet: false,
          future: false,
          kind: 'not_in_fleet',
          supposed: 0,
          worked: 0,
          inactive: 0,
          otherOff: 0,
          incidents: [],
          ignoredIncidents: mappedIncs,
        });
        continue;
      }

      // Fleet day: calculate weights without ever counting the same day twice.
      // "HR/No driver" takes precedence; any co-tagged day still counts as 1 inactive day.
      let hrWeight = 0;
      let otherWeight = 0;
      for (const inc of covering) {
        const w = inc.hoursLost !== null ? Math.min(1, Math.max(0, inc.hoursLost / 24)) : 1;
        if (incidentParties(inc).includes('HR/No driver')) {
          hrWeight += w;
        } else {
          otherWeight += w;
        }
      }

      const dayInactive = Math.min(1, hrWeight);
      const dayOtherOff = Math.min(Math.max(0, 1 - dayInactive), otherWeight);
      const dayWorked = Math.max(0, 1 - dayInactive - dayOtherOff);

      supposed += 1;
      inactiveRaw += dayInactive;
      otherOffRaw += dayOtherOff;
      if (dayInactive > 0) inactiveDates.push(d);

      let kind: FleetStatusDayItem['kind'] = 'worked';
      if (dayInactive >= 1) kind = 'inactive';
      else if (dayOtherOff >= 1) kind = 'other_off';
      else if (dayInactive > 0 || dayOtherOff > 0) kind = 'partial';

      timeline.push({
        date: d,
        inFleet: true,
        future: false,
        kind,
        supposed: 1,
        worked: r2(dayWorked),
        inactive: r2(dayInactive),
        otherOff: r2(dayOtherOff),
        incidents: mappedIncs,
        ignoredIncidents: [],
      });
    }

    const inactive = r2(inactiveRaw);
    const otherOff = r2(otherOffRaw);
    const worked = r2(Math.max(0, supposed - inactive - otherOff));

    // Merge back-to-back inactive dates into contiguous ranges
    const inactiveRanges: FleetStatusInactiveRange[] = [];
    for (const d of inactiveDates) {
      const prev = inactiveRanges[inactiveRanges.length - 1];
      if (prev && addDays(prev.endDate, 1) === d) {
        prev.endDate = d;
        prev.days++;
      } else {
        inactiveRanges.push({ startDate: d, endDate: d, days: 1 });
      }
    }

    rows.push({
      unit,
      owner,
      driver,
      status,
      statusLabel,
      leftDate,
      fleetPeriods: periods.map((p) => ({ activeFrom: p.activeFrom, activeTo: p.activeTo })),
      supposed: r2(supposed),
      worked,
      inactive,
      otherOff,
      wasInactive: inactive > 0,
      inactiveRanges,
      inactiveRangesText: formatInactiveRangesText(inactiveRanges, multiYear),
      timeline,
    });
  }

  const { totals, groupTotals } = summarizeFleetStatusRows(rows);

  return {
    startDate,
    endDate,
    effectiveEndDate: startDate <= today ? effectiveEnd : '',
    today,
    rows,
    totals,
    groupTotals,
    counts: {
      all: rows.length,
      active: rows.filter((r) => r.status === 'active').length,
      inactive: rows.filter((r) => r.status === 'inactive').length,
      was_inactive: rows.filter((r) => r.wasInactive).length,
      left: rows.filter((r) => r.status === 'left').length,
    },
  };
}

export function buildFleetStatusXlsx(params: {
  report: FleetStatusReport;
  filter?: FleetStatusFilter;
  q?: string;
  sortBy?: FleetStatusSortKey;
  sortDir?: 'asc' | 'desc';
}): Buffer {
  const filter = params.filter ?? 'all';
  const q = (params.q ?? '').trim();
  const sortBy = params.sortBy ?? 'unit';
  const sortDir = params.sortDir ?? 'asc';

  const visible = filterAndSortFleetStatusRows(params.report.rows, { filter, q, sortBy, sortDir });
  const { totals, groupTotals } = summarizeFleetStatusRows(visible);

  const filterLabels: Record<FleetStatusFilter, string> = {
    all: 'All',
    active: 'Active now',
    inactive: 'Inactive now',
    was_inactive: 'Was inactive',
    left: 'Left',
  };

  const mainRows: Array<Array<string | number | boolean | null>> = [
    ['Unit', 'Owner', 'Driver', 'Status', 'Supposed', 'Worked', 'Inactive', 'Other Off', 'Inactive Date Ranges'],
    ...visible.map((r) => [
      r.unit,
      r.owner,
      r.driver,
      r.statusLabel,
      r.supposed,
      r.worked,
      r.inactive,
      r.otherOff,
      r.inactiveRangesText,
    ]),
    [],
    ['TOTAL', `${totals.trucks} truck${totals.trucks === 1 ? '' : 's'}`, '', '', totals.supposed, totals.worked, totals.inactive, totals.otherOff, ''],
    ['Active now', `${groupTotals.active.trucks} truck${groupTotals.active.trucks === 1 ? '' : 's'}`, '', 'Active', groupTotals.active.supposed, groupTotals.active.worked, groupTotals.active.inactive, groupTotals.active.otherOff, ''],
    ['Inactive now', `${groupTotals.inactive.trucks} truck${groupTotals.inactive.trucks === 1 ? '' : 's'}`, '', 'Inactive', groupTotals.inactive.supposed, groupTotals.inactive.worked, groupTotals.inactive.inactive, groupTotals.inactive.otherOff, ''],
    ['Left', `${groupTotals.left.trucks} truck${groupTotals.left.trucks === 1 ? '' : 's'}`, '', 'Left', groupTotals.left.supposed, groupTotals.left.worked, groupTotals.left.inactive, groupTotals.left.otherOff, ''],
  ];

  const summaryRows: Array<Array<string | number | boolean | null>> = [
    ['Field', 'Value'],
    ['Date Range', `${params.report.startDate} to ${params.report.endDate}`],
    ['Counted Through', params.report.effectiveEndDate || 'No elapsed days'],
    ['Filter', filterLabels[filter] ?? filter],
    ['Search', q || '(none)'],
    ['Trucks Shown', totals.trucks],
    ['Supposed Days', totals.supposed],
    ['Worked Days', totals.worked],
    ['Inactive Days', totals.inactive],
    ['Other Off Days', totals.otherOff],
  ];

  return buildWorkbookXlsx([
    { name: 'Fleet Status', rows: mainRows },
    { name: 'Summary', rows: summaryRows },
  ]);
}

// ───────────────────────── Fleet Performance Dashboard (Monthly Overview & Breakdown) ─────────────────────────

const MONTHS_FULL = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export const FLEET_PERF_CATEGORIES = [
  { key: 'homeTime', label: 'Home Time' },
  { key: 'shopTruckIssue', label: 'Shop / Truck Issue' },
  { key: 'transitEldWeather', label: 'Transit / ELD / Weather' },
  { key: 'dispatchBrokerFault', label: 'Dispatch / Broker Fault' },
  { key: 'accident', label: 'Accident' },
  { key: 'hrNoDriver', label: 'HR / No Driver' },
  { key: 'driverFault', label: 'Driver Fault' },
] as const;

export type FleetPerformanceCategoryKey = (typeof FLEET_PERF_CATEGORIES)[number]['key'];
export type FleetPerformanceBasis = 'actual' | 'formula';

export interface FleetPerformanceBreakdown {
  homeTime: number;
  shopTruckIssue: number;
  transitEldWeather: number;
  dispatchBrokerFault: number;
  accident: number;
  hrNoDriver: number;
  driverFault: number;
}

export interface FleetPerformanceOverride {
  month: string; // YYYY-MM
  activeTrucks: number | null;
  daysInMonth: number | null;
  homeTime: number | null;
  shopTruckIssue: number | null;
  transitEldWeather: number | null;
  dispatchBrokerFault: number | null;
  accident: number | null;
  hrNoDriver: number | null;
  driverFault: number | null;
  updatedAt: string;
  updatedBy: string;
}

export interface FleetPerformanceMonthRow {
  month: string; // YYYY-MM
  year: number;
  monthNum: number; // 1..12
  monthLabel: string; // e.g. "December 2026"
  activeTrucks: number;
  daysInMonth: number;
  elapsedDays: number;
  totalWorkingDays: number;
  formulaWorkingDays: number;
  actualFleetWorkingDays: number;
  workedDays: number;
  nonWorkingDays: number;
  downtimePct: number;
  availabilityPct: number;
  breakdown: FleetPerformanceBreakdown;
  fleetCounts: {
    totalInMonth: number;
    activeDrivers: number;
    inactiveDrivers: number;
    leftFleet: number;
  };
  live: {
    activeTrucks: number;
    daysInMonth: number;
    actualFleetWorkingDays: number;
    formulaWorkingDays: number;
    nonWorkingDays: number;
    breakdown: FleetPerformanceBreakdown;
  };
  hasOverride: boolean;
  overriddenFields: string[];
  updatedAt: string;
  updatedBy: string;
}

export interface FleetPerformanceDashboard {
  today: string;
  basis: FleetPerformanceBasis;
  yearFilter: number | null;
  rows: FleetPerformanceMonthRow[];
  breakdownTotals: FleetPerformanceBreakdown;
  overviewTotals: {
    totalWorkingDays: number;
    workedDays: number;
    nonWorkingDays: number;
    downtimePct: number;
    availabilityPct: number;
  };
  availableYears: number[];
}

function emptyFleetPerformanceBreakdown(): FleetPerformanceBreakdown {
  return {
    homeTime: 0,
    shopTruckIssue: 0,
    transitEldWeather: 0,
    dispatchBrokerFault: 0,
    accident: 0,
    hrNoDriver: 0,
    driverFault: 0,
  };
}

function partyToBreakdownKey(party: OffdayParty): FleetPerformanceCategoryKey {
  switch (party) {
    case 'Home time':
      return 'homeTime';
    case 'Shop/Truck':
      return 'shopTruckIssue';
    case 'Weather/ELD/Transit':
      return 'transitEldWeather';
    case 'Dispatch':
    case 'Broker':
      return 'dispatchBrokerFault';
    case 'Accident':
      return 'accident';
    case 'HR/No driver':
      return 'hrNoDriver';
    case 'Driver':
      return 'driverFault';
  }
}

export function formatMonthFull(ym: string): string {
  if (!isYm(ym)) return ym;
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS_FULL[m - 1] ?? ''} ${y}`;
}

export function validateFleetPerformanceOverrideInput(
  month: string,
  body: Record<string, unknown>,
  actor: string
): FleetPerformanceOverride {
  if (!isYm(month)) {
    throw new UserError('Month must be in YYYY-MM format');
  }

  const parseOptNum = (
    val: unknown,
    label: string,
    opts: { min: number; max: number; integer?: boolean }
  ): number | null => {
    if (val === undefined || val === null || String(val).trim() === '') return null;
    const n = Number(val);
    if (!Number.isFinite(n)) {
      throw new UserError(`${label} must be a valid number`);
    }
    if (opts.integer && !Number.isInteger(n)) {
      throw new UserError(`${label} must be a whole number`);
    }
    if (n < opts.min || n > opts.max) {
      throw new UserError(`${label} must be between ${opts.min} and ${opts.max}`);
    }
    return opts.integer ? n : r2(n);
  };

  return {
    month,
    activeTrucks: parseOptNum(body.activeTrucks, 'Active Trucks', { min: 0, max: 10000, integer: true }),
    daysInMonth: parseOptNum(body.daysInMonth, 'Days in Month', { min: 1, max: 31, integer: true }),
    homeTime: parseOptNum(body.homeTime, 'Home Time', { min: 0, max: 100000 }),
    shopTruckIssue: parseOptNum(body.shopTruckIssue, 'Shop / Truck Issue', { min: 0, max: 100000 }),
    transitEldWeather: parseOptNum(body.transitEldWeather, 'Transit / ELD / Weather', { min: 0, max: 100000 }),
    dispatchBrokerFault: parseOptNum(body.dispatchBrokerFault, 'Dispatch / Broker Fault', { min: 0, max: 100000 }),
    accident: parseOptNum(body.accident, 'Accident', { min: 0, max: 100000 }),
    hrNoDriver: parseOptNum(body.hrNoDriver, 'HR / No Driver', { min: 0, max: 100000 }),
    driverFault: parseOptNum(body.driverFault, 'Driver Fault', { min: 0, max: 100000 }),
    updatedAt: new Date().toISOString(),
    updatedBy: actor,
  };
}

/**
 * Pure Fleet Performance Dashboard computation combining fixed fleet-period data
 * (active/inactive/left drivers, clipped working & non-working days, zero double-counting)
 * with persisted manual monthly overrides.
 */
export function computeFleetPerformanceDashboard(params: {
  today: string;
  fleet: OffdayFleetRow[];
  incidents: OffdayIncident[];
  overrides?: Iterable<FleetPerformanceOverride>;
  basis?: FleetPerformanceBasis;
  yearFilter?: number | null;
  includeMonths?: string[];
}): FleetPerformanceDashboard {
  const { today, fleet, incidents } = params;
  const basis: FleetPerformanceBasis = params.basis === 'formula' ? 'formula' : 'actual';
  const yearFilter =
    params.yearFilter !== undefined && params.yearFilter !== null && Number.isInteger(params.yearFilter)
      ? params.yearFilter
      : null;

  const overrideMap = new Map<string, FleetPerformanceOverride>();
  if (params.overrides) {
    for (const ov of params.overrides) {
      if (isYm(ov.month)) overrideMap.set(ov.month, ov);
    }
  }

  // Index fleet periods by unit (same fixed logic as computeFleetStatus)
  const fleetByUnit = new Map<string, OffdayFleetRow[]>();
  for (const f of fleet) {
    if (!f.unit || !isYmd(f.activeFrom)) continue;
    const list = fleetByUnit.get(f.unit) ?? [];
    list.push({ unit: f.unit, activeFrom: f.activeFrom, activeTo: f.activeTo || '' });
    fleetByUnit.set(f.unit, list);
  }
  const unitInFleet = (unit: string, date: string): boolean => {
    const periods = fleetByUnit.get(unit);
    if (!periods?.length) return false;
    for (const p of periods) {
      if (p.activeFrom > date) continue;
      if (p.activeTo && date > p.activeTo) continue;
      return true;
    }
    return false;
  };

  const liveIncidents = incidents.filter((inc) => !inc.voided && isYmd(inc.startDate));
  const incidentCoversDate = (inc: OffdayIncident, date: string): boolean => {
    if (inc.hoursLost !== null) return inc.startDate === date;
    const end = effectiveEndDate(inc, today);
    return inc.startDate <= date && date <= end;
  };

  // Discover all relevant months from fleet, incidents, overrides, and explicit includeMonths
  const todayYm = today.slice(0, 7);
  const discovered = new Set<string>([todayYm]);
  for (const f of fleet) {
    if (isYmd(f.activeFrom)) {
      const m = f.activeFrom.slice(0, 7);
      if (m <= todayYm) discovered.add(m);
    }
  }
  for (const inc of liveIncidents) {
    if (inc.startDate <= today) discovered.add(inc.startDate.slice(0, 7));
    const end = effectiveEndDate(inc, today);
    const clippedEnd = end <= today ? end : today;
    if (isYmd(clippedEnd) && clippedEnd >= inc.startDate) {
      discovered.add(clippedEnd.slice(0, 7));
    }
  }

  // Contiguous months between earliest discovered operational month and todayYm (up to 36 months)
  const opSorted = [...discovered].filter((m) => m <= todayYm).sort();
  const monthSet = new Set<string>();
  if (opSorted.length) {
    let cur = opSorted[0];
    let guard = 0;
    while (cur <= todayYm && guard < 36) {
      monthSet.add(cur);
      cur = nextMonth(cur);
      guard++;
    }
  } else {
    monthSet.add(todayYm);
  }
  for (const m of overrideMap.keys()) monthSet.add(m);
  if (params.includeMonths) {
    for (const m of params.includeMonths) {
      if (isYm(m)) monthSet.add(m);
    }
  }

  const orderedMonths = [...monthSet].sort();
  const allRows: FleetPerformanceMonthRow[] = [];

  for (const ym of orderedMonths) {
    const [year, monthNum] = ym.split('-').map(Number);
    const mStart = monthStart(ym);
    const mEnd = monthEnd(ym);
    const dim = daysInMonth(ym);
    const effEnd = mEnd <= today ? mEnd : today;
    const elapsedDays = effEnd >= mStart ? daysInclusive(mStart, effEnd) : 0;

    // 1. Exact fixed fleet capacity & units active in month
    const inMonthUnits = new Set<string>();
    let actualFleetWorkingDays = 0;
    if (elapsedDays > 0) {
      for (let d = mStart; d <= effEnd; d = addDays(d, 1)) {
        const on = activeTrucksOnDate(fleet, d);
        actualFleetWorkingDays += on.size;
        for (const u of on) inMonthUnits.add(u);
      }
    }

    // 2. Exact fixed clipped non-working breakdown by (unit, date), capped at 1.0/day (zero double-counting)
    const unitDayBuckets = new Map<string, FleetPerformanceBreakdown>();
    if (elapsedDays > 0) {
      for (const inc of liveIncidents) {
        if (inc.startDate > effEnd) continue;
        const incEnd = effectiveEndDate(inc, today);
        const clippedEnd = incEnd <= effEnd ? incEnd : effEnd;
        if (clippedEnd < mStart) continue;

        const segStart = inc.startDate < mStart ? mStart : inc.startDate;
        const segEnd = clippedEnd;
        const parties = incidentParties(inc);
        const dayWeight = inc.hoursLost !== null ? Math.min(1, Math.max(0, inc.hoursLost / 24)) : 1;
        const share = dayWeight / parties.length;

        const applyDate = (d: string) => {
          if (!unitInFleet(inc.unit, d)) return;
          const key = `${inc.unit}|${d}`;
          const b = unitDayBuckets.get(key) ?? emptyFleetPerformanceBreakdown();
          for (const p of parties) {
            const catKey = partyToBreakdownKey(p);
            b[catKey] += share;
          }
          unitDayBuckets.set(key, b);
        };

        if (inc.hoursLost !== null) {
          if (inc.startDate >= mStart && inc.startDate <= effEnd) applyDate(inc.startDate);
        } else {
          for (let d = segStart; d <= segEnd; d = addDays(d, 1)) {
            applyDate(d);
          }
        }
      }
    }

    const liveBreakdownRaw = emptyFleetPerformanceBreakdown();
    for (const b of unitDayBuckets.values()) {
      const dayTotal =
        b.homeTime +
        b.shopTruckIssue +
        b.transitEldWeather +
        b.dispatchBrokerFault +
        b.accident +
        b.hrNoDriver +
        b.driverFault;
      const scale = dayTotal > 1 ? 1 / dayTotal : 1;
      for (const cat of FLEET_PERF_CATEGORIES) {
        liveBreakdownRaw[cat.key] += b[cat.key] * scale;
      }
    }

    const liveBreakdown: FleetPerformanceBreakdown = {
      homeTime: r2(liveBreakdownRaw.homeTime),
      shopTruckIssue: r2(liveBreakdownRaw.shopTruckIssue),
      transitEldWeather: r2(liveBreakdownRaw.transitEldWeather),
      dispatchBrokerFault: r2(liveBreakdownRaw.dispatchBrokerFault),
      accident: r2(liveBreakdownRaw.accident),
      hrNoDriver: r2(liveBreakdownRaw.hrNoDriver),
      driverFault: r2(liveBreakdownRaw.driverFault),
    };
    const liveNonWorkingDays = r2(
      liveBreakdown.homeTime +
        liveBreakdown.shopTruckIssue +
        liveBreakdown.transitEldWeather +
        liveBreakdown.dispatchBrokerFault +
        liveBreakdown.accident +
        liveBreakdown.hrNoDriver +
        liveBreakdown.driverFault
    );

    // 3. Exact active / inactive (HR/No driver) / left counts as of effEnd
    let activeDrivers = 0;
    let inactiveDrivers = 0;
    let leftFleet = 0;
    if (elapsedDays > 0 && inMonthUnits.size > 0) {
      for (const unit of inMonthUnits) {
        if (!unitInFleet(unit, effEnd)) {
          leftFleet++;
        } else {
          const isHrAtEnd = liveIncidents.some(
            (inc) =>
              inc.unit === unit &&
              incidentCoversDate(inc, effEnd) &&
              incidentParties(inc).includes('HR/No driver')
          );
          if (isHrAtEnd) inactiveDrivers++;
          else activeDrivers++;
        }
      }
    }

    const liveActiveTrucks = inMonthUnits.size;
    const liveFormulaWorkingDays = r2(liveActiveTrucks * dim);
    const ov = overrideMap.get(ym);

    // Skip empty operational months that have neither fleet data nor saved overrides nor explicit inclusion
    const explicitlyIncluded = Boolean(params.includeMonths?.includes(ym));
    if (!ov && !explicitlyIncluded && actualFleetWorkingDays === 0 && liveNonWorkingDays === 0 && ym !== todayYm) {
      continue;
    }

    const overriddenFields: string[] = [];
    const pick = <T extends number>(field: string, ovVal: T | null | undefined, liveVal: number): number => {
      if (ovVal !== null && ovVal !== undefined) {
        overriddenFields.push(field);
        return ovVal;
      }
      return liveVal;
    };

    const activeTrucks = pick('activeTrucks', ov?.activeTrucks, liveActiveTrucks);
    const daysInMo = pick('daysInMonth', ov?.daysInMonth, dim);
    const breakdown: FleetPerformanceBreakdown = {
      homeTime: pick('homeTime', ov?.homeTime, liveBreakdown.homeTime),
      shopTruckIssue: pick('shopTruckIssue', ov?.shopTruckIssue, liveBreakdown.shopTruckIssue),
      transitEldWeather: pick('transitEldWeather', ov?.transitEldWeather, liveBreakdown.transitEldWeather),
      dispatchBrokerFault: pick('dispatchBrokerFault', ov?.dispatchBrokerFault, liveBreakdown.dispatchBrokerFault),
      accident: pick('accident', ov?.accident, liveBreakdown.accident),
      hrNoDriver: pick('hrNoDriver', ov?.hrNoDriver, liveBreakdown.hrNoDriver),
      driverFault: pick('driverFault', ov?.driverFault, liveBreakdown.driverFault),
    };

    const nonWorkingDays = r2(
      breakdown.homeTime +
        breakdown.shopTruckIssue +
        breakdown.transitEldWeather +
        breakdown.dispatchBrokerFault +
        breakdown.accident +
        breakdown.hrNoDriver +
        breakdown.driverFault
    );

    const formulaWorkingDays = r2(activeTrucks * daysInMo);
    const hasCapacityOverride =
      (ov?.activeTrucks !== null && ov?.activeTrucks !== undefined) ||
      (ov?.daysInMonth !== null && ov?.daysInMonth !== undefined);

    const totalWorkingDays =
      basis === 'formula' || hasCapacityOverride || (actualFleetWorkingDays === 0 && formulaWorkingDays > 0)
        ? formulaWorkingDays
        : r2(actualFleetWorkingDays);

    const workedDays = r2(Math.max(0, totalWorkingDays - nonWorkingDays));
    const downtimePct =
      totalWorkingDays > 0 ? r1(Math.min(100, Math.max(0, (nonWorkingDays / totalWorkingDays) * 100))) : 0;
    const availabilityPct = totalWorkingDays > 0 ? r1(Math.max(0, 100 - downtimePct)) : 0;

    allRows.push({
      month: ym,
      year,
      monthNum,
      monthLabel: formatMonthFull(ym),
      activeTrucks,
      daysInMonth: daysInMo,
      elapsedDays,
      totalWorkingDays,
      formulaWorkingDays,
      actualFleetWorkingDays: r2(actualFleetWorkingDays),
      workedDays,
      nonWorkingDays,
      downtimePct,
      availabilityPct,
      breakdown,
      fleetCounts: {
        totalInMonth: liveActiveTrucks,
        activeDrivers,
        inactiveDrivers,
        leftFleet,
      },
      live: {
        activeTrucks: liveActiveTrucks,
        daysInMonth: dim,
        actualFleetWorkingDays: r2(actualFleetWorkingDays),
        formulaWorkingDays: liveFormulaWorkingDays,
        nonWorkingDays: liveNonWorkingDays,
        breakdown: liveBreakdown,
      },
      hasOverride: Boolean(ov),
      overriddenFields,
      updatedAt: ov?.updatedAt ?? '',
      updatedBy: ov?.updatedBy ?? '',
    });
  }

  const availableYears = [...new Set([...allRows.map((r) => r.year), Number(today.slice(0, 4))])].sort((a, b) => a - b);
  const rows = yearFilter !== null ? allRows.filter((r) => r.year === yearFilter) : allRows;

  const breakdownTotals = emptyFleetPerformanceBreakdown();
  let sumWorking = 0;
  let sumNonWorking = 0;
  let sumWorked = 0;

  for (const row of rows) {
    for (const cat of FLEET_PERF_CATEGORIES) {
      breakdownTotals[cat.key] = r2(breakdownTotals[cat.key] + row.breakdown[cat.key]);
    }
    sumWorking = r2(sumWorking + row.totalWorkingDays);
    sumNonWorking = r2(sumNonWorking + row.nonWorkingDays);
    sumWorked = r2(sumWorked + row.workedDays);
  }

  const totDowntimePct =
    sumWorking > 0 ? r1(Math.min(100, Math.max(0, (sumNonWorking / sumWorking) * 100))) : 0;
  const totAvailabilityPct = sumWorking > 0 ? r1(Math.max(0, 100 - totDowntimePct)) : 0;

  return {
    today,
    basis,
    yearFilter,
    rows,
    breakdownTotals,
    overviewTotals: {
      totalWorkingDays: sumWorking,
      workedDays: sumWorked,
      nonWorkingDays: sumNonWorking,
      downtimePct: totDowntimePct,
      availabilityPct: totAvailabilityPct,
    },
    availableYears,
  };
}

// ───────────────────────── Pure Validation & Overlap Detection ─────────────────────────

export function findOverlappingIncidents(
  candidate: { unit: string; startDate: string; endDate: string; ongoing: boolean; hoursLost: number | null },
  existing: Iterable<OffdayIncident>,
  today: string,
  excludeId?: string
): OffdayIncident[] {
  const cStart = candidate.startDate;
  const cEnd = effectiveEndDate(candidate, today);
  const hits: OffdayIncident[] = [];
  for (const inc of existing) {
    if (inc.voided) continue;
    if (excludeId && inc.id === excludeId) continue;
    if (inc.unit !== candidate.unit) continue;
    const eStart = inc.startDate;
    const eEnd = effectiveEndDate(inc, today);
    if (cStart <= eEnd && eStart <= cEnd) {
      hits.push(inc);
    }
  }
  return hits.sort((a, b) => a.startDate.localeCompare(b.startDate));
}

export function validateOffdayInput(
  raw: OffdayInput,
  opts: {
    reasons: OffdayReason[];
    existing: Iterable<OffdayIncident>;
    today: string;
    excludeId?: string;
    allowHiddenReasonId?: string;
  }
): { ok: true; value: ValidatedOffdayFields } | { ok: false; errors: string[] } {
  const errors: string[] = [];

  const unit = normUnit(raw?.unit);
  if (!unit) errors.push('Select a valid truck / unit number');

  const driver = clean(raw?.driver, 80);

  const startDate = String(raw?.startDate ?? '').trim();
  if (!isYmd(startDate)) errors.push('Start date must be a valid YYYY-MM-DD date');

  const ongoing = raw?.ongoing === true || raw?.ongoing === 'true' || raw?.ongoing === 'TRUE';
  const rawHours = raw?.hoursLost;
  const hasHours = rawHours !== undefined && rawHours !== null && String(rawHours).trim() !== '';

  let hoursLost: number | null = null;
  let endDate = String(raw?.endDate ?? '').trim();

  if (ongoing && hasHours) {
    errors.push('An incident cannot be both "Still off" and "Less than a day"');
  } else if (hasHours) {
    const h = Number(rawHours);
    if (!Number.isFinite(h) || h <= 0 || h >= 24) {
      errors.push('Hours lost must be greater than 0 and less than 24');
    } else {
      hoursLost = Math.round(h * 100) / 100;
      endDate = startDate;
    }
  } else if (ongoing) {
    endDate = '';
  } else {
    if (!endDate) endDate = startDate;
    if (!isYmd(endDate)) {
      errors.push('End date must be a valid YYYY-MM-DD date');
    } else if (isYmd(startDate) && endDate < startDate) {
      errors.push('End date cannot be before start date');
    }
  }

  const { parties, invalid: invalidParties } = parsePartiesList(raw?.parties, raw?.party);
  if (invalidParties.length) {
    errors.push(`Unknown party tag(s): ${invalidParties.join(', ')}. Allowed: ${OFFDAY_PARTIES.join(', ')}`);
  } else if (!parties.length) {
    errors.push(`Select at least one party (${OFFDAY_PARTIES.join(', ')})`);
  }

  const reasonId = String(raw?.reasonId ?? '').trim();
  const reason = opts.reasons.find((r) => r.id === reasonId);
  if (!reasonId || !reason) {
    errors.push('Select a valid reason');
  } else {
    if (parties.length && !parties.includes(reason.party)) {
      errors.push(`Reason "${reason.name}" does not belong to selected party tag(s): ${parties.join(', ')}`);
    }
    if (!reason.active && reason.id !== opts.allowHiddenReasonId) {
      errors.push(`Reason "${reason.name}" is hidden. Pick an active reason.`);
    }
  }

  const loadNo = clean(raw?.loadNo, 40);
  const note = String(raw?.note ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, 4000);
  if (countWords(note) > MAX_NOTE_WORDS) {
    errors.push(`Note cannot exceed ${MAX_NOTE_WORDS} words (currently ${countWords(note)})`);
  }

  const source = clean(raw?.source || 'manual', 80) || 'manual';

  if (unit && isYmd(startDate) && (ongoing || hoursLost !== null || (isYmd(endDate) && endDate >= startDate))) {
    const overlaps = findOverlappingIncidents(
      { unit, startDate, endDate, ongoing, hoursLost },
      opts.existing,
      opts.today,
      opts.excludeId
    );
    if (overlaps.length) {
      const o = overlaps[0];
      const oSpan = o.ongoing
        ? `${o.startDate} – present (Still off)`
        : o.hoursLost !== null
        ? `${o.startDate} (${o.hoursLost}h)`
        : o.startDate === o.endDate
        ? o.startDate
        : `${o.startDate} – ${o.endDate}`;
      errors.push(`Truck ${unit} already has an overlapping ${formatPartiesLabel(incidentParties(o))} entry on ${oSpan}`);
    }
  }

  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    value: {
      unit: unit!,
      driver,
      startDate,
      endDate,
      ongoing,
      hoursLost,
      party: parties[0],
      parties,
      reasonId,
      loadNo,
      note,
      source,
    },
  };
}

// ───────────────────────── Zero-Dependency OOXML (.xlsx) Reader & Writer ─────────────────────────

const XML_UNESC: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, k: string) => {
    if (k.startsWith('#x')) return String.fromCodePoint(parseInt(k.slice(2), 16));
    if (k.startsWith('#')) return String.fromCodePoint(parseInt(k.slice(1), 10));
    return XML_UNESC[k] ?? _m;
  });
}

function encodeXml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unzipEntries(buf: Buffer): Map<string, Buffer> {
  // Locate End of Central Directory (signature 0x06054b50)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new UserError('Invalid .xlsx file (not a valid ZIP archive)');

  const cdCount = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const files = new Map<string, Buffer>();
  let pos = cdOffset;

  for (let i = 0; i < cdCount; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    if (method === 0) files.set(name, raw);
    else if (method === 8) files.set(name, inflateRawSync(raw));
  }
  return files;
}

function colToNum(col: string): number {
  let n = 0;
  for (let i = 0; i < col.length; i++) n = n * 26 + (col.charCodeAt(i) - 64);
  return n;
}

function numToCol(n: number): string {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export interface ParsedSheet {
  name: string;
  rows: Array<{ rowNum: number; cells: Record<string, string> }>;
}

export function readXlsxSheets(buf: Buffer): ParsedSheet[] {
  const files = unzipEntries(buf);
  const wbXml = files.get('xl/workbook.xml')?.toString('utf8');
  const relsXml = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8');
  if (!wbXml || !relsXml) throw new UserError('Invalid .xlsx workbook structure');

  // Parse sharedStrings.xml
  const sharedStrings: string[] = [];
  const ssXml = files.get('xl/sharedStrings.xml')?.toString('utf8');
  if (ssXml) {
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m: RegExpExecArray | null;
    while ((m = siRe.exec(ssXml)) !== null) {
      let text = '';
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(m[1])) !== null) text += decodeXml(tm[1]);
      sharedStrings.push(text);
    }
  }

  // Map rId -> target worksheet path
  const relMap = new Map<string, string>();
  const relRe = /<Relationship\b([^>]+)\/>/g;
  let rm: RegExpExecArray | null;
  while ((rm = relRe.exec(relsXml)) !== null) {
    const id = /\bId="([^"]+)"/.exec(rm[1])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(rm[1])?.[1];
    if (id && target) {
      const cleanTarget = target.replace(/^\/+/, '');
      relMap.set(id, cleanTarget.startsWith('xl/') ? cleanTarget : `xl/${cleanTarget}`);
    }
  }

  const sheets: ParsedSheet[] = [];
  const shRe = /<sheet\b([^>]+)\/>/g;
  let sm: RegExpExecArray | null;
  while ((sm = shRe.exec(wbXml)) !== null) {
    const name = decodeXml(/\bname="([^"]+)"/.exec(sm[1])?.[1] ?? '');
    const rid = /\br:id="([^"]+)"/.exec(sm[1])?.[1] ?? '';
    const target = relMap.get(rid);
    if (!name || !target) continue;
    const wsXml = files.get(target)?.toString('utf8');
    if (!wsXml) continue;

    const rowMap = new Map<number, Record<string, string>>();
    const rowRe = /<row\b[^>]*\br="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
    let rowM: RegExpExecArray | null;
    while ((rowM = rowRe.exec(wsXml)) !== null) {
      const rowNum = Number(rowM[1]);
      const cells: Record<string, string> = {};
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rowM[2])) !== null) {
        const attrs = cm[1];
        const body = cm[2] ?? '';
        const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1];
        if (!ref) continue;
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? '';
        let val = '';
        if (type === 's') {
          const idx = Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
          val = Number.isInteger(idx) ? (sharedStrings[idx] ?? '') : '';
        } else if (type === 'inlineStr') {
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(body)) !== null) val += decodeXml(tm[1]);
        } else {
          const rawV = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
          if (rawV !== undefined) val = decodeXml(rawV);
        }
        if (val.trim() !== '') cells[ref] = val.trim();
      }
      if (Object.keys(cells).length) rowMap.set(rowNum, cells);
    }

    // Propagate merged cell values (especially merged TRUCK # column cells)
    const mergeRe = /<mergeCell\b[^>]*\bref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/g;
    let mm: RegExpExecArray | null;
    while ((mm = mergeRe.exec(wsXml)) !== null) {
      const c1 = colToNum(mm[1]);
      const r1Num = Number(mm[2]);
      const c2 = colToNum(mm[3]);
      const r2Num = Number(mm[4]);
      const topVal = rowMap.get(r1Num)?.[mm[1]];
      if (!topVal) continue;
      for (let r = r1Num; r <= r2Num; r++) {
        const existing = rowMap.get(r);
        if (!existing) continue;
        for (let c = c1; c <= c2; c++) {
          const col = numToCol(c);
          if (!existing[col]) existing[col] = topVal;
        }
      }
    }

    const rows = [...rowMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([rowNum, cells]) => ({ rowNum, cells }));
    sheets.push({ name, rows });
  }

  return sheets;
}

// Minimal CRC32 + ZIP builder for native .xlsx export
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const compressed = deflateRawSync(e.data);
    const crc = crc32(e.data);

    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    nameBuf.copy(lh, 30);

    localParts.push(lh, compressed);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);

    offset += lh.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildWorksheetXml(rows: Array<Array<string | number | boolean | null>>): string {
  const xmlRows = rows
    .map((row, rIdx) => {
      const rNum = rIdx + 1;
      const cells = row
        .map((val, cIdx) => {
          if (val === null || val === undefined || val === '') return '';
          const ref = `${numToCol(cIdx + 1)}${rNum}`;
          const styleAttr = rIdx === 0 ? ' s="1"' : '';
          if (typeof val === 'number' && Number.isFinite(val)) {
            return `<c r="${ref}"${styleAttr}><v>${val}</v></c>`;
          }
          if (typeof val === 'boolean') {
            return `<c r="${ref}" t="b"${styleAttr}><v>${val ? 1 : 0}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t>${encodeXml(String(val))}</t></is></c>`;
        })
        .filter(Boolean)
        .join('');
      return `<row r="${rNum}">${cells}</row>`;
    })
    .join('');

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetData>${xmlRows}</sheetData></worksheet>`
  );
}

export function buildWorkbookXlsx(
  sheets: Array<{ name: string; rows: Array<Array<string | number | boolean | null>> }>
): Buffer {
  const safeSheets = sheets.map((s, idx) => ({
    name: s.name.replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || `Sheet${idx + 1}`,
    rows: s.rows,
  }));

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    safeSheets
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join('') +
    `</Types>`;

  const rootRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbook =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    safeSheets
      .map((s, i) => `<sheet name="${encodeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join('') +
    `</sheets></workbook>`;

  const wbRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    safeSheets
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
      )
      .join('') +
    `<Relationship Id="rId${safeSheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  const styles =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
    `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>` +
    `</styleSheet>`;

  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbook, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(wbRels, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(styles, 'utf8') },
    ...safeSheets.map((s, i) => ({
      name: `xl/worksheets/sheet${i + 1}.xml`,
      data: Buffer.from(buildWorksheetXml(s.rows), 'utf8'),
    })),
  ]);
}

export function buildOffdaysXlsx(params: {
  incidents: OffdayIncident[];
  reasonMap: Map<string, string>;
  monthlySummary: MonthSummaryRow[];
  today: string;
}): Buffer {
  const incRows: Array<Array<string | number | boolean | null>> = [
    [
      'Unit',
      'Driver',
      'Start Date',
      'End Date',
      'Still Off',
      'Hours Lost',
      'Days Lost',
      'Party',
      'Reason',
      'Load #',
      'Note',
      'Source',
      'Created By',
      'Saved At',
      'Voided',
      'Void Reason',
    ],
    ...params.incidents.map((e) => [
      e.unit,
      e.driver,
      e.startDate,
      e.ongoing ? '' : e.endDate,
      e.ongoing ? 'Yes' : 'No',
      e.hoursLost,
      r2(incidentTotalDays(e, params.today)),
      formatPartiesLabel(incidentParties(e)),
      params.reasonMap.get(e.reasonId) ?? e.reasonId,
      e.loadNo,
      e.note,
      e.source,
      e.createdBy,
      e.savedAt,
      e.voided ? 'Yes' : 'No',
      e.voidReason,
    ]),
  ];

  const sumRows: Array<Array<string | number | boolean | null>> = [
    ['Month', 'Active Trucks', 'Total Fleet Days', 'Billable Off Days', 'Free Home Days', 'Downtime %', 'Uptime %', 'Status'],
    ...params.monthlySummary.map((m) => [
      m.month,
      m.activeTrucks,
      m.totalDays,
      m.offDays,
      m.freeHomeDays,
      m.downtimePct,
      m.availabilityPct,
      m.band ?? '',
    ]),
  ];

  return buildWorkbookXlsx([
    { name: 'Incidents', rows: incRows },
    { name: 'Monthly Summary', rows: sumRows },
  ]);
}

// ───────────────────────── Messy Excel Off-Days Importer ─────────────────────────

export type ImportFlagCode =
  | 'missing_date'
  | 'missing_year'
  | 'unclear_range'
  | 'choose_dispatch_or_broker'
  | 'duplicate'
  | 'overlap';

export interface ImportPreviewRow {
  rowKey: string;
  sheet: string;
  rowNum: number;
  unit: string;
  driver: string;
  rawType: string;
  rawDates: string;
  rawDays: string;
  rawStatusNote: string;
  party: OffdayParty | '';
  suggestedParty: OffdayParty | '';
  reasonId: string;
  startDate: string;
  endDate: string;
  ongoing: boolean;
  hoursLost: number | null;
  loadNo: string;
  note: string;
  flags: Array<{ code: ImportFlagCode; message: string }>;
  fingerprint: string;
  isDuplicate: boolean;
  include: boolean;
}

export interface ImportPreviewResult {
  sheetsScanned: string[];
  rows: ImportPreviewRow[];
  skippedActiveRows: number;
  skippedTotalRows: number;
  discoveredUnits: Array<{ unit: string; earliestMonth: string }>;
  summary: {
    totalParsed: number;
    ready: number;
    needsReview: number;
    duplicates: number;
  };
}

const MONTH_NAME_MAP: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

function excelSerialToYmd(n: number): string {
  // Excel epoch is 1899-12-30 (accounts for 1900 leap-year bug)
  const base = Date.UTC(1899, 11, 30);
  return msToYmd(base + Math.round(n) * DAY_MS);
}

function parseSingleDateToken(
  token: string,
  fallbackYear: number
): { ymd: string; missingYear: boolean; swappedDm: boolean; unclear: boolean } {
  const s = token.trim().replace(/\/+$/, '');
  if (!s) return { ymd: '', missingYear: false, swappedDm: false, unclear: true };

  // Excel serial number
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n >= 40000 && n <= 60000) {
      return { ymd: excelSerialToYmd(n), missingYear: false, swappedDm: false, unclear: false };
    }
  }

  // ISO YYYY-MM-DD
  if (isYmd(s)) return { ymd: s, missingYear: false, swappedDm: false, unclear: false };

  // M/D/YYYY or M/D/YY or D/M/YYYY
  const mFull = /^(\d{1,3})\/(\d{1,3})\/(\d{2,4})$/.exec(s);
  if (mFull) {
    let a = Number(mFull[1]);
    let b = Number(mFull[2]);
    let y = Number(mFull[3]);
    if (y < 100) y += 2000;
    let swapped = false;
    if (a > 12 && b >= 1 && b <= 12) {
      [a, b] = [b, a];
      swapped = true;
    }
    if (a >= 1 && a <= 12 && b >= 1 && b <= 31) {
      const candidate = `${y}-${String(a).padStart(2, '0')}-${String(b).padStart(2, '0')}`;
      if (isYmd(candidate)) {
        return { ymd: candidate, missingYear: false, swappedDm: swapped, unclear: swapped };
      }
    }
    return { ymd: '', missingYear: false, swappedDm: false, unclear: true };
  }

  // M/D (missing year)
  const mShort = /^(\d{1,2})\/(\d{1,2})$/.exec(s);
  if (mShort) {
    let a = Number(mShort[1]);
    let b = Number(mShort[2]);
    let swapped = false;
    if (a > 12 && b >= 1 && b <= 12) {
      [a, b] = [b, a];
      swapped = true;
    }
    const candidate = `${fallbackYear}-${String(a).padStart(2, '0')}-${String(b).padStart(2, '0')}`;
    if (isYmd(candidate)) {
      return { ymd: candidate, missingYear: true, swappedDm: swapped, unclear: swapped };
    }
  }

  return { ymd: '', missingYear: false, swappedDm: false, unclear: true };
}

function guessReasonId(party: OffdayParty, note: string, reasons: OffdayReason[]): string {
  const active = reasons.filter((r) => r.party === party && r.active);
  const pick = (id: string) => active.find((r) => r.id === id)?.id ?? active[0]?.id ?? '';
  const lo = note.toLowerCase();

  switch (party) {
    case 'Home time':
      if (/vacation/.test(lo)) return pick('hom_vacation');
      if (/funeral|family|mother|child|surgery|bereavement/.test(lo)) return pick('hom_family');
      if (/health|doctor|injury|prostate|fever|sick|hospital/.test(lo)) return pick('hom_health');
      return pick('hom_scheduled');
    case 'Shop/Truck':
      if (/tire|brake|rotor/.test(lo)) return pick('shp_tires_brakes');
      if (/leak|coolant|oil|air|def|gasket/.test(lo)) return pick('shp_leaks');
      if (/battery|batteries|starter|ignition|sensor|wiring|switch|electrical/.test(lo)) return pick('shp_electrical');
      if (/inspection|pm service|state/.test(lo)) return pick('shp_pm_insp');
      if (/trailer/.test(lo)) return pick('shp_trailer');
      if (/parts|waiting/.test(lo)) return pick('shp_parts');
      if (/engine|transmission|injector/.test(lo)) return pick('shp_engine');
      return pick('shp_other');
    case 'HR/No driver':
      if (/resign|left|fired|jail|terminated/.test(lo)) return pick('hr_left');
      if (/moved|reassigned/.test(lo)) return pick('hr_reassigned');
      if (/orientation/.test(lo)) return pick('hr_orientation');
      return pick('hr_open_truck');
    case 'Weather/ELD/Transit':
      if (/snow|rain|weather|storm/.test(lo)) return pick('wet_weather');
      if (/eld|hos|cycle|reset|34/.test(lo)) return pick('wet_eld_reset');
      if (/dot|inspection|violation|speeding/.test(lo)) return pick('wet_dot');
      return pick('wet_transit');
    case 'Accident':
      if (/deer|goat|animal/.test(lo)) return pick('acc_animal');
      if (/shop|bumper|fender/.test(lo)) return pick('acc_bodyshop');
      return pick('acc_collision');
    case 'Broker':
      if (/cancel/.test(lo)) return pick('brk_cancelled');
      if (/not ready|preloaded|waiting/.test(lo)) return pick('brk_not_ready');
      if (/reject|odor|insect|glass/.test(lo)) return pick('brk_rejected');
      if (/bol/.test(lo)) return pick('brk_wrong_bol');
      return pick('brk_detention');
    case 'Dispatch':
      if (/dh|deadhead|booked/.test(lo)) return pick('dsp_no_load');
      if (/appt|appointment/.test(lo)) return pick('dsp_appt_err');
      return pick('dsp_planning');
    case 'Driver':
      if (/phone|pick up/.test(lo)) return pick('drv_no_show');
      if (/late|missed/.test(lo)) return pick('drv_late_appt');
      if (/health|fever|hospital/.test(lo)) return pick('drv_medical');
      return pick('drv_other');
  }
}

function suggestDispatchOrBroker(note: string): OffdayParty {
  const lo = note.toLowerCase();
  if (/broker|cancel|shipper|not ready|reject|odor|insect|glass|foodplant|plant shutdown|unloaded/.test(lo)) {
    return 'Broker';
  }
  return 'Dispatch';
}

function extractLoadNo(note: string): string {
  const m =
    /\b(?:load\s*#?\s*)([A-Za-z0-9-]{4,16})\b/i.exec(note) ||
    /^\s*(\d{6,10})(?:\s*[:\-]|\s+)/.exec(note);
  return m ? m[1] : '';
}

export function parseOffdaysWorkbook(
  buf: Buffer,
  opts: {
    existing: Iterable<OffdayIncident>;
    reasons: OffdayReason[];
    driverByUnit: Map<string, string>;
    today: string;
  }
): ImportPreviewResult {
  const sheets = readXlsxSheets(buf);
  const existingList = [...opts.existing].filter((e) => !e.voided);
  const existingSources = new Set(existingList.map((e) => e.source).filter(Boolean));

  // Detect year per month name from Dashboard sheet (e.g. "November 2026")
  const monthYearMap = new Map<number, number>();
  const dash = sheets.find((s) => s.name.toLowerCase() === 'dashboard');
  if (dash) {
    for (const r of dash.rows) {
      const a = r.cells.A ?? '';
      const m = /^([A-Za-z]+)\s+(20\d{2})$/.exec(a.trim());
      if (m && MONTH_NAME_MAP[m[1].toLowerCase()]) {
        monthYearMap.set(MONTH_NAME_MAP[m[1].toLowerCase()], Number(m[2]));
      }
    }
  }
  const defaultYear = Number(opts.today.slice(0, 4));

  const sheetsScanned: string[] = [];
  const rows: ImportPreviewRow[] = [];
  let skippedActiveRows = 0;
  let skippedTotalRows = 0;
  const unitEarliestMonth = new Map<string, string>();

  for (const sheet of sheets) {
    if (sheet.name.toLowerCase() === 'dashboard') continue;
    const headerRow = sheet.rows.find(
      (r) => r.rowNum <= 3 && /truck/i.test(r.cells.A ?? '') && /type/i.test(r.cells.B ?? '')
    );
    if (!headerRow) continue;

    sheetsScanned.push(sheet.name);
    const sheetMonthNum = MONTH_NAME_MAP[sheet.name.trim().toLowerCase()] ?? 0;

    // Infer sheet year from Dashboard, or 4-digit year found in dates, or today's year
    let sheetYear = (sheetMonthNum && monthYearMap.get(sheetMonthNum)) || 0;
    if (!sheetYear) {
      for (const r of sheet.rows) {
        const yMatch = /\b(20\d{2})\b/.exec(r.cells.D ?? '');
        if (yMatch) {
          sheetYear = Number(yMatch[1]);
          break;
        }
      }
    }
    if (!sheetYear) sheetYear = defaultYear;
    const sheetYm = sheetMonthNum ? `${sheetYear}-${String(sheetMonthNum).padStart(2, '0')}` : '';

    let lastTruck = '';
    let inSummaryFooter = false;

    for (const r of sheet.rows) {
      if (r.rowNum <= headerRow.rowNum) continue;
      const rawA = (r.cells.A ?? '').trim();
      const rawB = (r.cells.B ?? '').trim();
      const rawC = (r.cells.C ?? '').trim();
      const rawD = (r.cells.D ?? '').trim();
      const rawE = (r.cells.E ?? '').trim();
      const rawG = (r.cells.G ?? '').trim();

      // Detect summary / totals block at bottom of sheet
      if (
        /active\s*trucks|days\s*in\s*month|total\s*fleet|downtime\s*%|availability\s*%|grand\s*total|^total$/i.test(
          `${rawA} ${rawB} ${rawC} ${rawD}`
        )
      ) {
        inSummaryFooter = true;
        skippedTotalRows++;
        continue;
      }
      if (inSummaryFooter) {
        skippedTotalRows++;
        continue;
      }

      // Parse truck unit (strip trailing .0 from numeric Excel cells like 18.0 -> 18)
      let unit = '';
      if (rawA) {
        const cleanedA = rawA.replace(/\.0+$/, '');
        unit = normUnit(cleanedA) ?? '';
        if (unit) lastTruck = unit;
      } else if (lastTruck && (rawB || rawC || rawD)) {
        unit = lastTruck;
      }

      if (!unit) continue;

      // Track discovered active fleet unit for this month
      if (sheetYm) {
        const prevM = unitEarliestMonth.get(unit);
        if (!prevM || sheetYm < prevM) unitEarliestMonth.set(unit, sheetYm);
      }

      // Skip blank-type fleet rows and "No Issue / Active" rows
      if (!rawB || /no\s*issue|^\s*active\s*$/i.test(rawB)) {
        if (rawB) skippedActiveRows++;
        continue;
      }

      const flags: Array<{ code: ImportFlagCode; message: string }> = [];

      // Map TYPE to Party
      const typeLo = rawB.toLowerCase();
      let party: OffdayParty | '' = '';
      let suggestedParty: OffdayParty | '' = '';

      if (typeLo.includes('dispatch') && typeLo.includes('broker')) {
        party = '';
        suggestedParty = suggestDispatchOrBroker(rawC);
        flags.push({
          code: 'choose_dispatch_or_broker',
          message: `Old type "${rawB}" — choose Dispatch or Broker`,
        });
      } else if (typeLo.includes('home')) {
        party = 'Home time';
      } else if (typeLo.includes('shop') || typeLo.includes('truck')) {
        party = 'Shop/Truck';
      } else if (typeLo.includes('hr') || typeLo.includes('no driver')) {
        party = 'HR/No driver';
      } else if (typeLo.includes('transit') || typeLo.includes('weather') || typeLo.includes('eld')) {
        party = 'Weather/ELD/Transit';
      } else if (typeLo.includes('accident')) {
        party = 'Accident';
      } else if (typeLo.includes('driver')) {
        party = 'Driver';
      } else if (typeLo.includes('dispatch')) {
        party = 'Dispatch';
      } else if (typeLo.includes('broker')) {
        party = 'Broker';
      } else {
        suggestedParty = 'Shop/Truck';
        flags.push({
          code: 'unclear_range',
          message: `Unknown type "${rawB}" — pick a party`,
        });
      }

      // Parse DATES + DAYS + "Need to update"
      let startDate = '';
      let endDate = '';
      let ongoing = false;
      let hoursLost: number | null = null;
      const daysNum = rawE !== '' && Number.isFinite(Number(rawE)) ? Number(rawE) : null;
      const needsUpdate = /need\s*t[op]\s*update/i.test(rawG) || /need\s*to\s*update/i.test(rawC);

      if (!rawD) {
        flags.push({ code: 'missing_date', message: 'Missing date in spreadsheet' });
      } else {
        const rangeParts = rawD
          .split(/\s*(?:--+|–|—|\s-\s|\bto\b)\s*/i)
          .map((x) => x.trim())
          .filter(Boolean);

        if (rangeParts.length >= 2) {
          const p1 = parseSingleDateToken(rangeParts[0], sheetYear);
          const p2 = parseSingleDateToken(rangeParts[1], sheetYear);
          startDate = p1.ymd;
          endDate = p2.ymd;
          if (p1.missingYear || p2.missingYear) {
            flags.push({
              code: 'missing_year',
              message: `Year missing in "${rawD}" — inferred ${sheetYear}`,
            });
          }
          if (!startDate || !endDate || p1.unclear || p2.unclear) {
            flags.push({
              code: 'unclear_range',
              message: `Unclear date range "${rawD}" — verify start & end`,
            });
          } else if (endDate < startDate) {
            flags.push({
              code: 'unclear_range',
              message: `End date ${endDate} is before start date ${startDate}`,
            });
          }
        } else {
          const p1 = parseSingleDateToken(rangeParts[0] ?? rawD, sheetYear);
          startDate = p1.ymd;
          if (p1.missingYear) {
            flags.push({
              code: 'missing_year',
              message: `Year missing in "${rawD}" — inferred ${sheetYear}`,
            });
          }
          if (!startDate || p1.unclear) {
            flags.push({
              code: 'unclear_range',
              message: `Could not parse date "${rawD}"`,
            });
          } else if (needsUpdate && (daysNum === null || daysNum === 0)) {
            ongoing = true;
            endDate = '';
            flags.push({
              code: 'unclear_range',
              message: `Marked "${rawG || 'Need to update'}" with no end date — set as Still off or enter end date`,
            });
          } else if (daysNum !== null && daysNum > 1) {
            endDate = addDays(startDate, Math.round(daysNum) - 1);
            flags.push({
              code: 'unclear_range',
              message: `Single date ${startDate} with ${daysNum} days listed — verify end date ${endDate}${
                needsUpdate ? ' (marked Need to update)' : ''
              }`,
            });
          } else if (daysNum === 0) {
            const hrsMatch = /(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/i.exec(rawC);
            if (hrsMatch && Number(hrsMatch[1]) > 0 && Number(hrsMatch[1]) < 24) {
              hoursLost = Number(hrsMatch[1]);
              endDate = startDate;
              flags.push({
                code: 'unclear_range',
                message: `0 days listed with "${hrsMatch[0]}" in note — verify partial day`,
              });
            } else {
              endDate = startDate;
              flags.push({
                code: 'unclear_range',
                message: '0 days listed in spreadsheet — verify duration or skip',
              });
            }
          } else {
            endDate = startDate;
            if (daysNum === null) {
              flags.push({
                code: 'unclear_range',
                message: 'Single date with blank DAYS column — verify 1 day vs multi-day',
              });
            }
          }
        }
      }

      // Warn if parsed date is in a completely different month than the sheet tab (likely typo, e.g. 12/13 in November)
      if (sheetYm && startDate && startDate.slice(0, 7) !== sheetYm) {
        const diffMonths =
          Math.abs(
            (Number(startDate.slice(0, 4)) - sheetYear) * 12 +
              (Number(startDate.slice(5, 7)) - sheetMonthNum)
          );
        if (diffMonths >= 1 && (!endDate || endDate.slice(0, 7) !== sheetYm)) {
          flags.push({
            code: 'unclear_range',
            message: `Date ${startDate} is outside ${sheet.name} (${sheetYm}) — check for typo`,
          });
        }
      }

      const combinedNote = [rawC, rawG ? `[Sheet: ${rawG}]` : ''].filter(Boolean).join(' ').trim();
      const loadNo = extractLoadNo(rawC);
      const effectiveParty = (party || suggestedParty || 'Shop/Truck') as OffdayParty;
      const reasonId = guessReasonId(effectiveParty, combinedNote, opts.reasons);

      const fingerprint = createHash('sha256')
        .update(`${sheet.name}|${unit}|${rawB}|${rawD}|${rawC.slice(0, 120)}`)
        .digest('hex')
        .slice(0, 14);
      const sourceKey = `import:${fingerprint}`;

      const isDuplicate =
        existingSources.has(sourceKey) ||
        (Boolean(startDate) &&
          existingList.some(
            (e) =>
              e.unit === unit &&
              e.startDate === startDate &&
              e.endDate === (ongoing ? '' : endDate) &&
              e.ongoing === ongoing
          ));

      if (isDuplicate) {
        flags.push({ code: 'duplicate', message: 'Already imported (duplicate skipped)' });
      }

      const hasBlockingFlag =
        !party ||
        !startDate ||
        (!ongoing && (!endDate || endDate < startDate)) ||
        isDuplicate;

      rows.push({
        rowKey: `${sheet.name}:${r.rowNum}`,
        sheet: sheet.name,
        rowNum: r.rowNum,
        unit,
        driver: opts.driverByUnit.get(unit) ?? '',
        rawType: rawB,
        rawDates: rawD,
        rawDays: rawE,
        rawStatusNote: rawG,
        party,
        suggestedParty,
        reasonId,
        startDate,
        endDate,
        ongoing,
        hoursLost,
        loadNo,
        note: combinedNote,
        flags,
        fingerprint,
        isDuplicate,
        include: !hasBlockingFlag && flags.length === 0,
      });
    }
  }

  const duplicates = rows.filter((r) => r.isDuplicate).length;
  const ready = rows.filter((r) => !r.isDuplicate && r.flags.length === 0).length;
  const needsReview = rows.length - duplicates - ready;

  const discoveredUnits = [...unitEarliestMonth.entries()]
    .map(([unit, earliestMonth]) => ({ unit, earliestMonth }))
    .sort((a, b) => natCompare(a.unit, b.unit));

  return {
    sheetsScanned,
    rows,
    skippedActiveRows,
    skippedTotalRows,
    discoveredUnits,
    summary: {
      totalParsed: rows.length,
      ready,
      needsReview,
      duplicates,
    },
  };
}

// ───────────────────────── Google Sheets Storage Layer ─────────────────────────

const str = (v: unknown) => String(v ?? '');
const bool = (v: unknown) => v === true || str(v).toUpperCase() === 'TRUE';

interface OffdaysState {
  latest: Map<string, OffdayIncident>;
  versions: Map<string, OffdayIncident[]>;
  reasons: OffdayReason[];
  fleet: OffdayFleetRow[];
  settings: OffdaySettings;
  fleetPerformanceOverrides: Map<string, FleetPerformanceOverride>;
  rowCounts: { reasons: number; fleet: number; settings: number; fleetPerformance: number };
  loaded: boolean;
}

let odState: OffdaysState = {
  latest: new Map(),
  versions: new Map(),
  reasons: [],
  fleet: [],
  settings: { freeHomeDaysPerMonth: DEFAULT_FREE_HOME_DAYS },
  fleetPerformanceOverrides: new Map(),
  rowCounts: { reasons: 0, fleet: 0, settings: 0, fleetPerformance: 0 },
  loaded: false,
};

export const offdaysSnapshot = () => odState;

const incidentToRow = (e: OffdayIncident): unknown[] => {
  const ps = incidentParties(e);
  return [
    e.id,
    e.version,
    e.unit,
    e.driver,
    e.startDate,
    e.endDate,
    e.ongoing,
    e.hoursLost === null ? '' : e.hoursLost,
    ps[0],
    e.reasonId,
    e.loadNo,
    e.note,
    e.source,
    e.createdAt,
    e.createdBy,
    e.savedAt,
    e.voided,
    e.voidReason,
    ps.length > 1 ? ps.join(', ') : '',
  ];
};

const reasonToRow = (r: OffdayReason): unknown[] => [r.id, r.party, r.name, r.active];
const fleetToRow = (f: OffdayFleetRow): unknown[] => [f.unit, f.activeFrom, f.activeTo];
const settingsToRows = (s: OffdaySettings): unknown[][] => [
  ['free_home_days_per_month', String(s.freeHomeDaysPerMonth)],
];
const fleetPerfOverrideToRow = (o: FleetPerformanceOverride): unknown[] => [
  o.month,
  o.activeTrucks === null ? '' : o.activeTrucks,
  o.daysInMonth === null ? '' : o.daysInMonth,
  o.homeTime === null ? '' : o.homeTime,
  o.shopTruckIssue === null ? '' : o.shopTruckIssue,
  o.transitEldWeather === null ? '' : o.transitEldWeather,
  o.dispatchBrokerFault === null ? '' : o.dispatchBrokerFault,
  o.accident === null ? '' : o.accident,
  o.hrNoDriver === null ? '' : o.hrNoDriver,
  o.driverFault === null ? '' : o.driverFault,
  o.updatedAt,
  o.updatedBy,
];

function parseFleetPerfOverrideRow(r: unknown[]): FleetPerformanceOverride | null {
  const month = str(r[0]).trim();
  if (!isYm(month)) return null;
  const numOrNull = (v: unknown): number | null => {
    const s = str(v).trim();
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  return {
    month,
    activeTrucks: numOrNull(r[1]),
    daysInMonth: numOrNull(r[2]),
    homeTime: numOrNull(r[3]),
    shopTruckIssue: numOrNull(r[4]),
    transitEldWeather: numOrNull(r[5]),
    dispatchBrokerFault: numOrNull(r[6]),
    accident: numOrNull(r[7]),
    hrNoDriver: numOrNull(r[8]),
    driverFault: numOrNull(r[9]),
    updatedAt: str(r[10]).trim(),
    updatedBy: str(r[11]).trim(),
  };
}

function parseIncidentRow(r: unknown[]): OffdayIncident | null {
  const id = str(r[0]).trim();
  const version = Number(r[1]);
  if (!id || !Number.isInteger(version)) return null;
  const partyRaw = str(r[8]).trim();
  const partiesCol = str(r[18]).trim();
  const parsedP = parsePartiesList(partiesCol, partyRaw);
  const parties: OffdayParty[] = parsedP.parties.length ? parsedP.parties : ['Driver'];
  const party: OffdayParty = parties[0];
  const rawHours = str(r[7]).trim();
  const parsedHours = rawHours === '' ? null : Number(rawHours);
  return {
    id,
    version,
    unit: str(r[2]).trim(),
    driver: str(r[3]).trim(),
    startDate: str(r[4]).trim(),
    endDate: str(r[5]).trim(),
    ongoing: bool(r[6]),
    hoursLost: parsedHours !== null && Number.isFinite(parsedHours) && parsedHours > 0 ? parsedHours : null,
    party,
    parties,
    reasonId: str(r[9]).trim(),
    loadNo: str(r[10]).trim(),
    note: str(r[11]),
    source: str(r[12]).trim() || 'manual',
    createdAt: str(r[13]).trim(),
    createdBy: str(r[14]).trim(),
    savedAt: str(r[15]).trim(),
    voided: bool(r[16]),
    voidReason: str(r[17]).trim(),
  };
}

async function getSheets() {
  return import('./sheets.js');
}

export const OFFDAY_TABS = [
  'offdays',
  'offday_reasons',
  'offday_fleet',
  'offday_settings',
  'fleet_performance_monthly',
] as const;

export async function refreshOffdays(prefetched?: Record<string, unknown[][]>): Promise<void> {
  const data = prefetched ?? (await (await getSheets()).readTabs(OFFDAY_TABS));
  const incRows = data.offdays ?? [];
  const reasonRows = data.offday_reasons ?? [];
  const fleetRows = data.offday_fleet ?? [];
  const settingRows = data.offday_settings ?? [];
  const fleetPerfRows = data.fleet_performance_monthly ?? [];

  const versions = new Map<string, OffdayIncident[]>();
  for (const r of incRows) {
    const item = parseIncidentRow(r);
    if (!item) continue;
    const list = versions.get(item.id) ?? [];
    list.push(item);
    versions.set(item.id, list);
  }
  const latest = new Map<string, OffdayIncident>();
  for (const [id, list] of versions) {
    list.sort((a, b) => a.version - b.version);
    latest.set(id, list[list.length - 1]);
  }

  const reasons: OffdayReason[] = [];
  for (const r of reasonRows) {
    const id = str(r[0]).trim();
    const partyRaw = str(r[1]).trim();
    const name = str(r[2]).trim();
    if (!id || !name || !isOffdayParty(partyRaw)) continue;
    reasons.push({
      id,
      party: partyRaw,
      name,
      active: r[3] === undefined || str(r[3]).trim() === '' ? true : bool(r[3]),
    });
  }

  const fleet: OffdayFleetRow[] = [];
  for (const r of fleetRows) {
    const unit = normUnit(r[0]);
    if (!unit) continue;
    fleet.push({
      unit,
      activeFrom: str(r[1]).trim(),
      activeTo: str(r[2]).trim(),
    });
  }
  fleet.sort((a, b) => natCompare(a.unit, b.unit) || a.activeFrom.localeCompare(b.activeFrom));

  let freeHomeDaysPerMonth = DEFAULT_FREE_HOME_DAYS;
  for (const r of settingRows) {
    const k = str(r[0]).trim();
    const v = str(r[1]).trim();
    if (k === 'free_home_days_per_month') {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0 && n <= 31) freeHomeDaysPerMonth = Math.round(n * 10) / 10;
    }
  }

  const fleetPerformanceOverrides = new Map<string, FleetPerformanceOverride>();
  for (const r of fleetPerfRows) {
    const ov = parseFleetPerfOverrideRow(r);
    if (ov) fleetPerformanceOverrides.set(ov.month, ov);
  }

  odState = {
    latest,
    versions,
    reasons,
    fleet,
    settings: { freeHomeDaysPerMonth },
    fleetPerformanceOverrides,
    rowCounts: {
      reasons: reasonRows.length,
      fleet: fleetRows.length,
      settings: settingRows.length,
      fleetPerformance: fleetPerfRows.length,
    },
    loaded: true,
  };
}

/** Seeds default reasons, settings, and initial fleet rows on first startup if tabs are empty. */
export async function initOffdays(prefetched?: Record<string, unknown[][]>): Promise<void> {
  await refreshOffdays(prefetched);
  const sheets = await getSheets();

  await sheets.runSerial(async () => {
    let changed = false;

    if (!odState.reasons.length) {
      const seeded: OffdayReason[] = DEFAULT_REASONS.map((r) => ({ ...r, active: true }));
      await sheets.replaceRows('offday_reasons', seeded.map(reasonToRow), odState.rowCounts.reasons);
      changed = true;
      console.log(`[OffDays] Seeded ${seeded.length} default reasons.`);
    }

    if (!odState.rowCounts.settings) {
      await sheets.replaceRows(
        'offday_settings',
        settingsToRows({ freeHomeDaysPerMonth: DEFAULT_FREE_HOME_DAYS }),
        0
      );
      changed = true;
    }

    if (!odState.fleet.length) {
      const mainSnap = sheets.snapshot();
      const today = todayET();
      const defaultFrom = `${today.slice(0, 7)}-01`;
      const seededFleet: OffdayFleetRow[] = [];
      const seen = new Set<string>();
      for (const u of mainSnap.units) {
        if (seen.has(u.unit)) continue;
        seen.add(u.unit);
        const created = u.createdAt && isYmd(u.createdAt.slice(0, 10)) ? u.createdAt.slice(0, 10) : defaultFrom;
        seededFleet.push({ unit: u.unit, activeFrom: created, activeTo: '' });
      }
      for (const a of mainSnap.archived) {
        if (seen.has(a.unit)) continue;
        seen.add(a.unit);
        const created = a.createdAt && isYmd(a.createdAt.slice(0, 10)) ? a.createdAt.slice(0, 10) : defaultFrom;
        const termDate = a.terminatedAt && isYmd(a.terminatedAt.slice(0, 10)) ? a.terminatedAt.slice(0, 10) : '';
        if (termDate) {
          const lastActive = addDays(termDate, -1);
          if (lastActive >= created) {
            seededFleet.push({ unit: a.unit, activeFrom: created, activeTo: lastActive });
          }
        } else {
          seededFleet.push({ unit: a.unit, activeFrom: created, activeTo: '' });
        }
      }
      if (seededFleet.length) {
        seededFleet.sort((a, b) => natCompare(a.unit, b.unit));
        await sheets.replaceRows('offday_fleet', seededFleet.map(fleetToRow), 0);
        changed = true;
        console.log(`[OffDays] Seeded ${seededFleet.length} fleet unit(s) from active & archived units.`);
      }
    }

    if (changed) await refreshOffdays();
  });
}

async function appendIncidents(rows: OffdayIncident[]): Promise<void> {
  const sheets = await getSheets();
  await sheets.appendRows('offdays', rows.map(incidentToRow));
  await refreshOffdays();
}

async function saveReasons(next: OffdayReason[]): Promise<void> {
  const sheets = await getSheets();
  await sheets.replaceRows('offday_reasons', next.map(reasonToRow), odState.rowCounts.reasons);
  await refreshOffdays();
}

async function saveFleet(next: OffdayFleetRow[]): Promise<void> {
  const sheets = await getSheets();
  const sorted = [...next].sort((a, b) => natCompare(a.unit, b.unit) || a.activeFrom.localeCompare(b.activeFrom));
  await sheets.replaceRows('offday_fleet', sorted.map(fleetToRow), odState.rowCounts.fleet);
  await refreshOffdays();
}

async function saveSettings(next: OffdaySettings): Promise<void> {
  const sheets = await getSheets();
  await sheets.replaceRows('offday_settings', settingsToRows(next), odState.rowCounts.settings);
  await refreshOffdays();
}

async function saveFleetPerformanceOverrides(next: Map<string, FleetPerformanceOverride>): Promise<void> {
  const sheets = await getSheets();
  const sorted = [...next.values()].sort((a, b) => a.month.localeCompare(b.month));
  await sheets.replaceRows(
    'fleet_performance_monthly',
    sorted.map(fleetPerfOverrideToRow),
    odState.rowCounts.fleetPerformance
  );
  await refreshOffdays();
}

/**
 * Marks a truck as standing open with an ongoing HR/No driver entry (e.g. after a driver is terminated/resigns).
 * Automatically finishes any earlier ongoing entry on the day prior and ensures the truck stays active in offday_fleet.
 */
export async function markTruckStandingHR(params: {
  unit: string;
  startDate?: string;
  reasonId?: string;
  note?: string;
  driverName?: string;
  actor: string;
}): Promise<OffdayIncident> {
  const unit = normUnit(params.unit);
  if (!unit) throw new UserError('Invalid unit number');
  const today = todayET();
  const startDate = params.startDate && isYmd(params.startDate) ? params.startDate : today;
  const sheets = await getSheets();

  return sheets.runSerial(async () => {
    const now = new Date().toISOString();

    // Ensure truck is active in offday_fleet starting on startDate without reopening prior closed periods
    const nextFleet = applyTruckReactivate(odState.fleet, unit, startDate);
    if (
      nextFleet.length !== odState.fleet.length ||
      nextFleet.some(
        (f, idx) =>
          f.unit !== odState.fleet[idx]?.unit ||
          f.activeFrom !== odState.fleet[idx]?.activeFrom ||
          f.activeTo !== odState.fleet[idx]?.activeTo
      )
    ) {
      await saveFleet(nextFleet);
    }

    // Pick valid active HR/No driver reason
    const hrReasons = odState.reasons.filter((r) => r.party === 'HR/No driver' && r.active);
    const reasonId =
      (params.reasonId && hrReasons.some((r) => r.id === params.reasonId) ? params.reasonId : null) ||
      hrReasons.find((r) => r.id === 'hr_left')?.id ||
      hrReasons.find((r) => r.id === 'hr_open_truck')?.id ||
      hrReasons[0]?.id;
    if (!reasonId) throw new UserError('No active HR/No driver reason configured');

    // Close any overlapping ongoing incident on this unit before startDate, or update if already HR ongoing
    const overlaps = findOverlappingIncidents(
      { unit, startDate, endDate: '', ongoing: true, hoursLost: null },
      odState.latest.values(),
      today
    );

    const toAppend: OffdayIncident[] = [];
    for (const o of overlaps) {
      if (o.party === 'HR/No driver' && o.ongoing) {
        // Already standing under HR/No driver — just return it cleanly
        return o;
      }
      if (o.startDate < startDate) {
        toAppend.push({
          ...o,
          endDate: addDays(startDate, -1),
          ongoing: false,
          version: o.version + 1,
          savedAt: now,
        });
      } else {
        throw new UserError(
          `Truck ${unit} already has an off-day entry starting ${o.startDate} (${o.party}). Void or adjust it first.`,
          409
        );
      }
    }

    const noteText =
      clean(params.note, 500) ||
      (params.driverName ? `Driver ${clean(params.driverName, 80)} terminated — truck standing open (HR)` : 'Driver terminated — truck standing open (HR)');

    const hrInc: OffdayIncident = {
      id: randomUUID(),
      version: 1,
      unit,
      driver: '',
      startDate,
      endDate: '',
      ongoing: true,
      hoursLost: null,
      party: 'HR/No driver',
      parties: ['HR/No driver'],
      reasonId,
      loadNo: '',
      note: noteText,
      source: 'terminate',
      createdAt: now,
      createdBy: params.actor,
      savedAt: now,
      voided: false,
      voidReason: '',
    };

    toAppend.push(hrInc);
    await appendIncidents(toAppend);
    return hrInc;
  });
}

/**
 * Deactivates a truck from `leaveDate` (the day the driver left — stays active/visible on all previous
 * days `<= leaveDate - 1` and keeps all historical records) or deletes a truck from Off Days.
 */
export async function removeOrDeactivateOffdayTruck(params: {
  unit: string;
  mode: 'deactivate' | 'delete';
  leaveDate?: string;
  endDate?: string;
  reason?: string;
  voidIncidents?: boolean;
  actor: string;
}): Promise<{ removedFleetRows: number; closedIncidents: number; voidedIncidents: number; lastActiveDate: string }> {
  const unit = normUnit(params.unit);
  if (!unit) throw new UserError('Invalid unit number');
  const today = todayET();
  const hasLeaveDate = Boolean(params.leaveDate && isYmd(params.leaveDate));
  const leaveDate = hasLeaveDate ? params.leaveDate! : '';
  const lastActiveDate = hasLeaveDate
    ? addDays(leaveDate, -1)
    : params.endDate && isYmd(params.endDate)
    ? params.endDate
    : addDays(today, -1);
  const sheets = await getSheets();

  return sheets.runSerial(async () => {
    const now = new Date().toISOString();
    let removedFleetRows = 0;
    let closedIncidents = 0;
    let voidedIncidents = 0;

    if (params.mode === 'delete') {
      const nextFleet = odState.fleet.filter((f) => f.unit !== unit);
      removedFleetRows = odState.fleet.length - nextFleet.length;
      if (removedFleetRows > 0) await saveFleet(nextFleet);
    } else {
      const mainSnap = sheets.snapshot();
      const mainRec =
        mainSnap.units.find((u) => u.unit === unit) ?? mainSnap.archived.find((a) => a.unit === unit);
      let fallbackFrom =
        mainRec?.createdAt && isYmd(mainRec.createdAt.slice(0, 10)) ? mainRec.createdAt.slice(0, 10) : '';
      // Also check earliest live incident on this unit so past days aren't lost if unit wasn't in offday_fleet yet
      for (const inc of odState.latest.values()) {
        if (inc.voided || inc.unit !== unit || !isYmd(inc.startDate)) continue;
        if (!fallbackFrom || inc.startDate < fallbackFrom) fallbackFrom = inc.startDate;
      }

      const nextFleet = applyTruckLeaveDate(
        odState.fleet,
        unit,
        addDays(lastActiveDate, 1),
        fallbackFrom || undefined
      );
      removedFleetRows = Math.max(0, odState.fleet.length - nextFleet.length);
      await saveFleet(nextFleet);
    }

    const toAppend: OffdayIncident[] = [];
    for (const inc of odState.latest.values()) {
      if (inc.voided || inc.unit !== unit) continue;
      if (params.mode === 'delete' && params.voidIncidents) {
        toAppend.push({
          ...inc,
          version: inc.version + 1,
          savedAt: now,
          voided: true,
          voidReason: clean(params.reason, 200) || 'Truck deleted from Off Days',
        });
        voidedIncidents++;
      } else if (inc.ongoing) {
        if (lastActiveDate >= inc.startDate) {
          toAppend.push({
            ...inc,
            endDate: lastActiveDate,
            ongoing: false,
            version: inc.version + 1,
            savedAt: now,
          });
          closedIncidents++;
        } else {
          // Ongoing entry started on or after leaveDate: void so the truck doesn't stay visible after leaving
          toAppend.push({
            ...inc,
            version: inc.version + 1,
            savedAt: now,
            voided: true,
            voidReason: clean(params.reason, 200) || `Truck removed on ${addDays(lastActiveDate, 1)}`,
          });
          voidedIncidents++;
        }
      }
    }

    if (toAppend.length) await appendIncidents(toAppend);
    return { removedFleetRows, closedIncidents, voidedIncidents, lastActiveDate };
  });
}

/**
 * Reactivates a previously deactivated truck in Off Days fleet by keeping prior closed
 * periods intact and adding a new open period starting on `activeFrom`.
 */
export async function reactivateOffdayTruck(params: {
  unit: string;
  activeFrom?: string;
}): Promise<OffdayFleetRow[]> {
  const unit = normUnit(params.unit);
  if (!unit) throw new UserError('Invalid unit number');
  const today = todayET();
  const fromDate = params.activeFrom && isYmd(params.activeFrom) ? params.activeFrom : today;
  const sheets = await getSheets();

  return sheets.runSerial(async () => {
    const nextFleet = applyTruckReactivate(odState.fleet, unit, fromDate);
    await saveFleet(nextFleet);
    return odState.fleet;
  });
}

export interface BatchApproveOffdayItem extends OffdayInput {
  proposalId?: string;
}

export interface BatchApproveOffdayResult {
  saved: OffdayIncident[];
  failed: Array<{ proposalId: string; unit: string; error: string; errors: string[] }>;
}

/**
 * Validates and saves 1 or more approved off-day proposals in a single serialized Google Sheets append.
 * Uses the exact same deterministic validateOffdayInput() gate & overlap checks as manual entry.
 */
export async function createApprovedOffdayBatch(
  items: BatchApproveOffdayItem[],
  actor: string
): Promise<BatchApproveOffdayResult> {
  if (!Array.isArray(items) || !items.length) {
    throw new UserError('Select at least one off-day proposal to approve');
  }
  const sheets = await getSheets();
  return sheets.runSerial(async () => {
    const today = todayET();
    const now = new Date().toISOString();
    const runningPool: OffdayIncident[] = [...odState.latest.values()];
    const toSave: OffdayIncident[] = [];
    const failed: BatchApproveOffdayResult['failed'] = [];

    items.forEach((raw, idx) => {
      const proposalId = clean(raw?.proposalId, 120) || `item-${idx + 1}`;
      const check = validateOffdayInput(
        {
          unit: raw?.unit,
          driver: raw?.driver,
          startDate: raw?.startDate,
          endDate: raw?.endDate,
          ongoing: Boolean(raw?.ongoing),
          hoursLost: raw?.hoursLost,
          party: raw?.party,
          parties: raw?.parties,
          reasonId: raw?.reasonId,
          loadNo: raw?.loadNo,
          note: raw?.note,
          source: clean(raw?.source, 40) || 'ai_local_approved',
        },
        {
          reasons: odState.reasons,
          existing: runningPool,
          today,
        }
      );

      if (!check.ok) {
        failed.push({
          proposalId,
          unit: String(raw?.unit ?? '').trim(),
          error: check.errors[0] || 'Invalid off-day entry',
          errors: check.errors,
        });
        return;
      }

      const row: OffdayIncident = {
        id: randomUUID(),
        version: 1,
        ...check.value,
        createdAt: now,
        createdBy: actor,
        savedAt: now,
        voided: false,
        voidReason: '',
      };
      runningPool.push(row);
      toSave.push(row);
    });

    if (toSave.length) {
      await appendIncidents(toSave);
    }

    return { saved: toSave, failed };
  });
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
    console.error('[OffDays]', e);
    res.status(502).json({ error: 'Could not reach Google Sheets. Nothing was changed.' });
  }
};

const actorOf = (res: Response) => String(res.locals.user ?? 'user');

async function buildTruckCatalog() {
  const sheets = await getSheets();
  const main = sheets.snapshot();
  const map = new Map<
    string,
    { unit: string; owner: string; driver: string; archived: boolean; activeFrom: string; activeTo: string }
  >();

  for (const a of main.archived) {
    map.set(a.unit, {
      unit: a.unit,
      owner: a.owner ?? '',
      driver: a.driver,
      archived: true,
      activeFrom: a.createdAt ? a.createdAt.slice(0, 10) : '',
      activeTo: a.terminatedAt ? a.terminatedAt.slice(0, 10) : '',
    });
  }
  for (const u of main.units) {
    map.set(u.unit, {
      unit: u.unit,
      owner: u.owner ?? '',
      driver: u.driver,
      archived: false,
      activeFrom: u.createdAt ? u.createdAt.slice(0, 10) : '',
      activeTo: '',
    });
  }
  for (const f of odState.fleet) {
    const cur = map.get(f.unit);
    if (cur) {
      cur.activeFrom = f.activeFrom;
      cur.activeTo = f.activeTo;
      cur.archived = Boolean(f.activeTo);
    } else {
      map.set(f.unit, {
        unit: f.unit,
        owner: '',
        driver: '',
        archived: Boolean(f.activeTo),
        activeFrom: f.activeFrom,
        activeTo: f.activeTo,
      });
    }
  }
  // Fill last known driver name from incidents if unit has no driver in units tab
  for (const inc of [...odState.latest.values()].sort((a, b) => b.startDate.localeCompare(a.startDate))) {
    if (!inc.driver) continue;
    const cur = map.get(inc.unit);
    if (cur && !cur.driver) cur.driver = inc.driver;
  }

  return [...map.values()].sort((a, b) => natCompare(a.unit, b.unit));
}

export function registerOffdays(app: Express): void {
  // Bootstrap payload: metadata, reasons, settings, fleet, truck picker catalog
  app.get(
    '/api/offdays/bootstrap',
    h(async (_req, res) => {
      const today = todayET();
      const live = [...odState.latest.values()].filter((e) => !e.voided);
      const trucks = await buildTruckCatalog();
      const months = new Set<string>([today.slice(0, 7)]);
      for (const e of live) {
        if (isYmd(e.startDate)) months.add(e.startDate.slice(0, 7));
        const end = effectiveEndDate(e, today);
        if (isYmd(end)) months.add(end.slice(0, 7));
      }
      res.json({
        today,
        parties: OFFDAY_PARTIES,
        reasons: odState.reasons,
        settings: odState.settings,
        fleet: odState.fleet,
        trucks,
        ongoingCount: live.filter((e) => e.ongoing).length,
        availableMonths: [...months].sort(),
      });
    })
  );

  // List incidents with optional filters
  app.get(
    '/api/offdays/incidents',
    h((req, res) => {
      const today = todayET();
      const includeVoided = req.query.includeVoided === '1' || req.query.includeVoided === 'true';
      const month = typeof req.query.month === 'string' && isYm(req.query.month) ? req.query.month : '';
      const party = typeof req.query.party === 'string' ? req.query.party.trim() : '';
      const reasonId = typeof req.query.reasonId === 'string' ? req.query.reasonId.trim() : '';
      const unit = typeof req.query.unit === 'string' ? normUnit(req.query.unit) ?? '' : '';
      const ongoingOnly = req.query.ongoing === '1' || req.query.ongoing === 'true';
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

      const reasonMap = new Map(odState.reasons.map((r) => [r.id, r]));
      const mStart = month ? monthStart(month) : '';
      const mEnd = month ? monthEnd(month) : '';

      let items = [...odState.latest.values()].filter((e) => {
        if (!includeVoided && e.voided) return false;
        const ps = incidentParties(e);
        if (party && !ps.includes(party as OffdayParty)) return false;
        if (reasonId && e.reasonId !== reasonId) return false;
        if (unit && e.unit !== unit) return false;
        if (ongoingOnly && !e.ongoing) return false;
        if (month) {
          const end = effectiveEndDate(e, today);
          if (e.startDate > mEnd || end < mStart) return false;
        }
        if (q) {
          const rName = reasonMap.get(e.reasonId)?.name ?? '';
          const hay = `${e.unit} ${e.driver} ${ps.join(' ')} ${rName} ${e.loadNo} ${e.note}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      items.sort((a, b) => b.startDate.localeCompare(a.startDate) || b.savedAt.localeCompare(a.savedAt));

      res.json({
        today,
        items: items.map((e) => {
          const ps = incidentParties(e);
          return {
            ...e,
            party: ps[0],
            parties: ps,
            reasonName: reasonMap.get(e.reasonId)?.name ?? e.reasonId,
            reasonActive: reasonMap.get(e.reasonId)?.active ?? false,
            totalDays: Number(incidentTotalDays(e, today).toFixed(2)),
            effectiveEndDate: effectiveEndDate(e, today),
          };
        }),
      });
    })
  );

  // Create incident
  app.post(
    '/api/offdays/incidents',
    h(async (req, res) => {
      const sheets = await getSheets();
      const actor = actorOf(res);
      const created = await sheets.runSerial(async () => {
        const today = todayET();
        const check = validateOffdayInput(req.body, {
          reasons: odState.reasons,
          existing: odState.latest.values(),
          today,
        });
        if (!check.ok) throw new UserError(check.errors[0], 400, check.errors);
        const now = new Date().toISOString();
        const row: OffdayIncident = {
          id: randomUUID(),
          version: 1,
          ...check.value,
          createdAt: now,
          createdBy: actor,
          savedAt: now,
          voided: false,
          voidReason: '',
        };
        await appendIncidents([row]);
        return row;
      });
      res.status(201).json({ ok: true, incident: created });
    })
  );

  // Edit incident (append new version with optimistic locking)
  app.patch(
    '/api/offdays/incidents/:id',
    h(async (req, res) => {
      const sheets = await getSheets();
      const id = req.params.id;
      const expected = Number(req.body.expectedVersion);
      if (!Number.isInteger(expected)) throw new UserError('expectedVersion is required');

      const updated = await sheets.runSerial(async () => {
        const cur = odState.latest.get(id);
        if (!cur || cur.voided) throw new UserError('Incident not found or already voided', 404);
        if (cur.version !== expected) {
          throw new UserError('Someone else edited this incident. Refresh and try again.', 409);
        }
        const today = todayET();
        const merged: OffdayInput = {
          unit: req.body.unit !== undefined ? req.body.unit : cur.unit,
          driver: req.body.driver !== undefined ? req.body.driver : cur.driver,
          startDate: req.body.startDate !== undefined ? req.body.startDate : cur.startDate,
          endDate: req.body.endDate !== undefined ? req.body.endDate : cur.endDate,
          ongoing: req.body.ongoing !== undefined ? req.body.ongoing : cur.ongoing,
          hoursLost: req.body.hoursLost !== undefined ? req.body.hoursLost : cur.hoursLost,
          party: req.body.party !== undefined ? req.body.party : cur.party,
          parties:
            req.body.parties !== undefined
              ? req.body.parties
              : req.body.party !== undefined
              ? undefined
              : incidentParties(cur),
          reasonId: req.body.reasonId !== undefined ? req.body.reasonId : cur.reasonId,
          loadNo: req.body.loadNo !== undefined ? req.body.loadNo : cur.loadNo,
          note: req.body.note !== undefined ? req.body.note : cur.note,
          source: cur.source,
        };
        const check = validateOffdayInput(merged, {
          reasons: odState.reasons,
          existing: odState.latest.values(),
          today,
          excludeId: cur.id,
          allowHiddenReasonId: cur.reasonId,
        });
        if (!check.ok) throw new UserError(check.errors[0], 400, check.errors);

        const next: OffdayIncident = {
          ...cur,
          ...check.value,
          version: cur.version + 1,
          savedAt: new Date().toISOString(),
        };
        await appendIncidents([next]);
        return next;
      });

      res.json({ ok: true, incident: updated });
    })
  );

  // Soft void incident with required reason
  app.post(
    '/api/offdays/incidents/:id/void',
    h(async (req, res) => {
      const sheets = await getSheets();
      const id = req.params.id;
      const reason = clean(req.body.reason, 240);
      const expected = Number(req.body.expectedVersion);
      if (!reason) throw new UserError('Please enter a reason for voiding this incident');
      if (!Number.isInteger(expected)) throw new UserError('expectedVersion is required');

      await sheets.runSerial(async () => {
        const cur = odState.latest.get(id);
        if (!cur || cur.voided) throw new UserError('Incident not found or already voided', 404);
        if (cur.version !== expected) {
          throw new UserError('Someone else edited this incident. Refresh and try again.', 409);
        }
        const voided: OffdayIncident = {
          ...cur,
          version: cur.version + 1,
          savedAt: new Date().toISOString(),
          voided: true,
          voidReason: reason,
        };
        await appendIncidents([voided]);
      });

      res.json({ ok: true });
    })
  );

  // Version history for an incident
  app.get(
    '/api/offdays/incidents/:id/history',
    h((req, res) => {
      const vs = odState.versions.get(req.params.id);
      if (!vs?.length) throw new UserError('Incident not found', 404);
      const reasonMap = new Map(odState.reasons.map((r) => [r.id, r.name]));
      res.json(
        vs.map((v) => {
          const ps = incidentParties(v);
          return {
            ...v,
            party: ps[0],
            parties: ps,
            reasonName: reasonMap.get(v.reasonId) ?? v.reasonId,
          };
        })
      );
    })
  );

  // Add reason (inline in logger or in Settings)
  app.post(
    '/api/offdays/reasons',
    h(async (req, res) => {
      const partyRaw = String(req.body.party ?? '').trim();
      const name = clean(req.body.name, 80);
      if (!isOffdayParty(partyRaw)) throw new UserError('Select a valid party');
      if (!name) throw new UserError('Reason name is required');

      const sheets = await getSheets();
      const created = await sheets.runSerial(async () => {
        const dup = odState.reasons.find(
          (r) => r.party === partyRaw && r.name.toLowerCase() === name.toLowerCase()
        );
        if (dup) {
          if (!dup.active) {
            const updated = odState.reasons.map((r) => (r.id === dup.id ? { ...r, active: true } : r));
            await saveReasons(updated);
            return { ...dup, active: true };
          }
          throw new UserError(`Reason "${name}" already exists under ${partyRaw}`, 409);
        }
        const slug = name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_|_$/g, '')
          .slice(0, 24);
        const item: OffdayReason = {
          id: `r_${slug || 'custom'}_${randomUUID().slice(0, 6)}`,
          party: partyRaw,
          name,
          active: true,
        };
        await saveReasons([...odState.reasons, item]);
        return item;
      });
      res.status(201).json({ ok: true, reason: created, reasons: odState.reasons });
    })
  );

  // Rename or hide/unhide a reason (hidden reasons remain preserved on old records)
  app.patch(
    '/api/offdays/reasons/:id',
    h(async (req, res) => {
      const id = req.params.id;
      const name = req.body.name !== undefined ? clean(req.body.name, 80) : undefined;
      const active = req.body.active !== undefined ? Boolean(req.body.active) : undefined;
      if (name !== undefined && !name) throw new UserError('Reason name cannot be empty');

      const sheets = await getSheets();
      await sheets.runSerial(async () => {
        const cur = odState.reasons.find((r) => r.id === id);
        if (!cur) throw new UserError('Reason not found', 404);
        if (name && name.toLowerCase() !== cur.name.toLowerCase()) {
          const dup = odState.reasons.find(
            (r) => r.id !== id && r.party === cur.party && r.name.toLowerCase() === name.toLowerCase()
          );
          if (dup) throw new UserError(`Reason "${name}" already exists under ${cur.party}`, 409);
        }
        const next = odState.reasons.map((r) =>
          r.id === id ? { ...r, name: name ?? r.name, active: active ?? r.active } : r
        );
        await saveReasons(next);
      });

      res.json({ ok: true, reasons: odState.reasons });
    })
  );

  // Update settings (e.g. freeHomeDaysPerMonth)
  app.patch(
    '/api/offdays/settings',
    h(async (req, res) => {
      const raw = Number(req.body.freeHomeDaysPerMonth);
      if (!Number.isFinite(raw) || raw < 0 || raw > 31) {
        throw new UserError('Free home time days must be a number between 0 and 31');
      }
      const val = Math.round(raw * 10) / 10;
      const sheets = await getSheets();
      await sheets.runSerial(async () => {
        await saveSettings({ freeHomeDaysPerMonth: val });
      });
      res.json({ ok: true, settings: odState.settings });
    })
  );

  // Upsert / delete / replace fleet active periods
  app.put(
    '/api/offdays/fleet',
    h(async (req, res) => {
      const rows = Array.isArray(req.body.fleet) ? req.body.fleet : null;
      if (!rows) throw new UserError('Expected fleet array');
      const errors: string[] = [];
      const parsed: OffdayFleetRow[] = [];
      const seen = new Set<string>();
      rows.forEach((raw: any, i: number) => {
        const unit = normUnit(raw?.unit);
        const activeFrom = String(raw?.activeFrom ?? '').trim();
        const activeTo = String(raw?.activeTo ?? '').trim();
        if (!unit) {
          errors.push(`Row ${i + 1}: invalid unit`);
          return;
        }
        if (!isYmd(activeFrom)) {
          errors.push(`Unit ${unit}: active_from must be YYYY-MM-DD`);
          return;
        }
        if (activeTo && !isYmd(activeTo)) {
          errors.push(`Unit ${unit}: active_to must be YYYY-MM-DD or blank`);
          return;
        }
        if (activeTo && activeTo < activeFrom) {
          errors.push(`Unit ${unit}: active_to cannot be before active_from`);
          return;
        }
        const key = `${unit}|${activeFrom}|${activeTo}`;
        if (seen.has(key)) return;
        seen.add(key);
        parsed.push({ unit, activeFrom, activeTo });
      });
      if (errors.length) throw new UserError(errors[0], 400, errors);

      const sheets = await getSheets();
      await sheets.runSerial(async () => {
        await saveFleet(parsed);
      });
      res.json({ ok: true, fleet: odState.fleet });
    })
  );

  // Sync missing active/archived trucks from main units tabs into offday_fleet
  app.post(
    '/api/offdays/fleet/sync',
    h(async (_req, res) => {
      const sheets = await getSheets();
      const added = await sheets.runSerial(async () => {
        const main = sheets.snapshot();
        const have = new Set(odState.fleet.map((f) => f.unit));
        const today = todayET();
        const fallbackFrom = `${today.slice(0, 7)}-01`;
        const extra: OffdayFleetRow[] = [];
        for (const u of main.units) {
          if (have.has(u.unit)) continue;
          have.add(u.unit);
          const created = u.createdAt && isYmd(u.createdAt.slice(0, 10)) ? u.createdAt.slice(0, 10) : fallbackFrom;
          extra.push({ unit: u.unit, activeFrom: created, activeTo: '' });
        }
        for (const a of main.archived) {
          if (have.has(a.unit)) continue;
          have.add(a.unit);
          const created = a.createdAt && isYmd(a.createdAt.slice(0, 10)) ? a.createdAt.slice(0, 10) : fallbackFrom;
          const termDate = a.terminatedAt && isYmd(a.terminatedAt.slice(0, 10)) ? a.terminatedAt.slice(0, 10) : '';
          if (termDate) {
            const lastActive = addDays(termDate, -1);
            if (lastActive >= created) {
              extra.push({ unit: a.unit, activeFrom: created, activeTo: lastActive });
            }
          } else {
            extra.push({ unit: a.unit, activeFrom: created, activeTo: '' });
          }
        }
        if (extra.length) {
          await saveFleet([...odState.fleet, ...extra]);
        }
        return extra.length;
      });
      res.json({ ok: true, added, fleet: odState.fleet });
    })
  );

  // Terminate driver & keep truck standing open with ongoing HR/No driver tag
  app.post(
    '/api/offdays/fleet/:unit/terminate-driver',
    h(async (req, res) => {
      const unit = normUnit(req.params.unit);
      if (!unit) throw new UserError('Invalid unit number');
      const startDate = typeof req.body.startDate === 'string' && req.body.startDate.trim() ? req.body.startDate.trim() : todayET();
      const reasonId = typeof req.body.reasonId === 'string' ? req.body.reasonId.trim() : 'hr_left';
      const note = typeof req.body.note === 'string' ? req.body.note : '';
      const driverName = typeof req.body.driverName === 'string' ? req.body.driverName : '';
      const clearMainDriver = Boolean(req.body.clearDriver);

      const incident = await markTruckStandingHR({
        unit,
        startDate,
        reasonId,
        note,
        driverName,
        actor: actorOf(res),
      });

      if (clearMainDriver) {
        const sheets = await getSheets();
        const existsInUnits = sheets.snapshot().units.some((u) => u.unit === unit);
        if (existsInUnits) {
          await sheets.changeUnits((units) => ({
            units: units.map((u) => (u.unit === unit ? { ...u, driver: 'No Driver (HR)' } : u)),
          }));
        }
      }

      res.status(201).json({ ok: true, incident });
    })
  );

  // Deactivate (removed from leaveDate, keeps previous days & all records) or delete truck from Off Days fleet
  app.post(
    '/api/offdays/fleet/:unit/remove',
    h(async (req, res) => {
      const unit = normUnit(req.params.unit);
      if (!unit) throw new UserError('Invalid unit number');
      const mode = req.body.mode === 'delete' ? 'delete' : 'deactivate';
      const leaveDate =
        typeof req.body.leaveDate === 'string' && req.body.leaveDate.trim()
          ? req.body.leaveDate.trim()
          : undefined;
      const endDate =
        typeof req.body.endDate === 'string' && req.body.endDate.trim()
          ? req.body.endDate.trim()
          : undefined;
      const reason = typeof req.body.reason === 'string' ? req.body.reason : '';
      const voidIncidents = Boolean(req.body.voidIncidents);

      const out = await removeOrDeactivateOffdayTruck({
        unit,
        mode,
        leaveDate: leaveDate ?? (endDate ? undefined : todayET()),
        endDate,
        reason,
        voidIncidents,
        actor: actorOf(res),
      });

      res.json({ ok: true, ...out });
    })
  );

  // Reactivate a previously deactivated truck in Off Days fleet
  app.post(
    '/api/offdays/fleet/:unit/reactivate',
    h(async (req, res) => {
      const unit = normUnit(req.params.unit);
      if (!unit) throw new UserError('Invalid unit number');
      const activeFrom =
        typeof req.body.activeFrom === 'string' && req.body.activeFrom.trim()
          ? req.body.activeFrom.trim()
          : todayET();
      const fleet = await reactivateOffdayTruck({ unit, activeFrom });
      res.json({ ok: true, fleet });
    })
  );

  // Fleet Status report endpoint (date range clipped to today, per-truck metrics & day-by-day timeline)
  app.get(
    '/api/offdays/fleet-status',
    h(async (req, res) => {
      const today = todayET();
      const defaultStart = monthStart(today.slice(0, 7));
      const defaultEnd = monthEnd(today.slice(0, 7));
      const startDate =
        typeof req.query.startDate === 'string' && req.query.startDate.trim()
          ? req.query.startDate.trim()
          : defaultStart;
      const endDate =
        typeof req.query.endDate === 'string' && req.query.endDate.trim()
          ? req.query.endDate.trim()
          : defaultEnd;

      const catalog = await buildTruckCatalog();
      const unitMeta = new Map(catalog.map((t) => [t.unit, { owner: t.owner, driver: t.driver }]));

      const report = computeFleetStatus({
        startDate,
        endDate,
        today,
        fleet: odState.fleet,
        incidents: [...odState.latest.values()],
        reasons: odState.reasons,
        unitMeta,
      });

      res.json(report);
    })
  );

  // Fleet Status Excel export (exports EXACTLY what is filtered & sorted on screen)
  app.get(
    '/api/offdays/fleet-status/export.xlsx',
    h(async (req, res) => {
      const today = todayET();
      const defaultStart = monthStart(today.slice(0, 7));
      const defaultEnd = monthEnd(today.slice(0, 7));
      const startDate =
        typeof req.query.startDate === 'string' && req.query.startDate.trim()
          ? req.query.startDate.trim()
          : defaultStart;
      const endDate =
        typeof req.query.endDate === 'string' && req.query.endDate.trim()
          ? req.query.endDate.trim()
          : defaultEnd;

      const rawFilter = typeof req.query.filter === 'string' ? req.query.filter.trim() : 'all';
      const validFilters: FleetStatusFilter[] = ['all', 'active', 'inactive', 'was_inactive', 'left'];
      const filter: FleetStatusFilter = validFilters.includes(rawFilter as FleetStatusFilter)
        ? (rawFilter as FleetStatusFilter)
        : 'all';

      const rawSort = typeof req.query.sortBy === 'string' ? req.query.sortBy.trim() : 'unit';
      const validSorts: FleetStatusSortKey[] = [
        'unit',
        'owner',
        'driver',
        'status',
        'supposed',
        'worked',
        'inactive',
        'otherOff',
        'inactiveRanges',
      ];
      const sortBy: FleetStatusSortKey = validSorts.includes(rawSort as FleetStatusSortKey)
        ? (rawSort as FleetStatusSortKey)
        : 'unit';
      const sortDir: 'asc' | 'desc' = req.query.sortDir === 'desc' ? 'desc' : 'asc';
      const q = typeof req.query.q === 'string' ? req.query.q : '';

      const catalog = await buildTruckCatalog();
      const unitMeta = new Map(catalog.map((t) => [t.unit, { owner: t.owner, driver: t.driver }]));

      const report = computeFleetStatus({
        startDate,
        endDate,
        today,
        fleet: odState.fleet,
        incidents: [...odState.latest.values()],
        reasons: odState.reasons,
        unitMeta,
      });

      const xlsxBuf = buildFleetStatusXlsx({ report, filter, q, sortBy, sortDir });
      const fname = `fleet-status-${startDate}-to-${endDate}.xlsx`;
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
      res.send(xlsxBuf);
    })
  );

  // Fleet Performance Dashboard (monthly overview & downtime breakdown with live fixed fleet data + persisted overrides)
  app.get(
    '/api/offdays/fleet-performance',
    h((req, res) => {
      const today = todayET();
      const basis: FleetPerformanceBasis = req.query.basis === 'formula' ? 'formula' : 'actual';
      const rawYear = typeof req.query.year === 'string' ? req.query.year.trim() : '';
      const yearNum = rawYear && /^\d{4}$/.test(rawYear) ? Number(rawYear) : null;
      const includeMonth =
        typeof req.query.month === 'string' && isYm(req.query.month.trim()) ? [req.query.month.trim()] : undefined;

      const data = computeFleetPerformanceDashboard({
        today,
        fleet: odState.fleet,
        incidents: [...odState.latest.values()],
        overrides: odState.fleetPerformanceOverrides.values(),
        basis,
        yearFilter: yearNum,
        includeMonths: includeMonth,
      });
      res.json(data);
    })
  );

  // Upsert editable monthly Fleet Performance figures (persisted in Google Sheets tab fleet_performance_monthly)
  app.put(
    '/api/offdays/fleet-performance/:month',
    h(async (req, res) => {
      const month = String(req.params.month ?? '').trim();
      const actor = actorOf(res);
      const override = validateFleetPerformanceOverrideInput(month, req.body ?? {}, actor);
      const basis: FleetPerformanceBasis = req.body?.basis === 'formula' ? 'formula' : 'actual';
      const rawYear = req.body?.yearFilter;
      const yearFilter =
        rawYear !== undefined && rawYear !== null && String(rawYear).trim() !== '' && /^\d{4}$/.test(String(rawYear))
          ? Number(rawYear)
          : null;

      const sheets = await getSheets();
      await sheets.runSerial(async () => {
        const next = new Map(odState.fleetPerformanceOverrides);
        next.set(month, override);
        await saveFleetPerformanceOverrides(next);
      });

      const dashboard = computeFleetPerformanceDashboard({
        today: todayET(),
        fleet: odState.fleet,
        incidents: [...odState.latest.values()],
        overrides: odState.fleetPerformanceOverrides.values(),
        basis,
        yearFilter,
      });
      res.json({ ok: true, dashboard });
    })
  );

  // Reset a month back to pure live fixed fleet data (removes manual override)
  app.delete(
    '/api/offdays/fleet-performance/:month',
    h(async (req, res) => {
      const month = String(req.params.month ?? '').trim();
      if (!isYm(month)) throw new UserError('Month must be in YYYY-MM format');
      const basis: FleetPerformanceBasis = req.query.basis === 'formula' ? 'formula' : 'actual';
      const rawYear = typeof req.query.year === 'string' ? req.query.year.trim() : '';
      const yearFilter = rawYear && /^\d{4}$/.test(rawYear) ? Number(rawYear) : null;

      const sheets = await getSheets();
      await sheets.runSerial(async () => {
        if (!odState.fleetPerformanceOverrides.has(month)) return;
        const next = new Map(odState.fleetPerformanceOverrides);
        next.delete(month);
        await saveFleetPerformanceOverrides(next);
      });

      const dashboard = computeFleetPerformanceDashboard({
        today: todayET(),
        fleet: odState.fleet,
        incidents: [...odState.latest.values()],
        overrides: odState.fleetPerformanceOverrides.values(),
        basis,
        yearFilter,
      });
      res.json({ ok: true, dashboard });
    })
  );

  // Overview & Weeks analytics endpoint
  app.get(
    '/api/offdays/analytics',
    h((req, res) => {
      const today = todayET();
      const month =
        typeof req.query.month === 'string' && isYm(req.query.month) ? req.query.month : today.slice(0, 7);
      const data = computeOffdaysAnalytics({
        month,
        today,
        incidents: [...odState.latest.values()],
        fleet: odState.fleet,
        reasons: odState.reasons,
        freeHomeDaysPerMonth: odState.settings.freeHomeDaysPerMonth,
      });
      res.json(data);
    })
  );

  // Truck x Day heatmap & timeline endpoint
  app.get(
    '/api/offdays/trucks',
    h(async (req, res) => {
      const today = todayET();
      const month =
        typeof req.query.month === 'string' && isYm(req.query.month) ? req.query.month : today.slice(0, 7);
      const totalDays = daysInMonth(month);
      const mStart = monthStart(month);
      const mEnd = monthEnd(month);
      const mWeeks = monthWeekRanges(month);
      const wRangeStart = mWeeks.length && mWeeks[0].startDate < mStart ? mWeeks[0].startDate : mStart;
      const wRangeEnd = mWeeks.length && mWeeks[mWeeks.length - 1].endDate > mEnd ? mWeeks[mWeeks.length - 1].endDate : mEnd;
      const reasonMap = new Map(odState.reasons.map((r) => [r.id, r.name]));
      const catalog = await buildTruckCatalog();
      const driverByUnit = new Map(catalog.map((t) => [t.unit, t.driver]));

      const allLive = [...odState.latest.values()].filter((e) => !e.voided);
      const slices = expandIncidentsByDay(allLive, today, odState.settings.freeHomeDaysPerMonth, odState.fleet);
      const slicesByUnitDate = new Map<string, DaySlice[]>();
      for (const s of slices) {
        if (s.date < wRangeStart || s.date > wRangeEnd) continue;
        const k = `${s.incident.unit}|${s.date}`;
        const arr = slicesByUnitDate.get(k) ?? [];
        arr.push(s);
        slicesByUnitDate.set(k, arr);
      }

      // Collect all units active OR having incidents in this month or its Mon–Sun weeks
      const unitSet = new Set<string>();
      for (let d = wRangeStart; d <= wRangeEnd; d = addDays(d, 1)) {
        for (const u of activeTrucksOnDate(odState.fleet, d)) unitSet.add(u);
      }
      for (const e of allLive) {
        const end = effectiveEndDate(e, today);
        if (e.startDate <= wRangeEnd && end >= wRangeStart) unitSet.add(e.unit);
      }

      const buildCell = (unit: string, date: string, dayNum: number) => {
        const future = date > today;
        const active = activeTrucksOnDate(odState.fleet, date).has(unit);
        const hits = slicesByUnitDate.get(`${unit}|${date}`) ?? [];
        const top = hits[0];
        const topParties = top ? incidentParties(top.incident) : [];
        return {
          hits,
          cell: {
            day: dayNum,
            date,
            active,
            future,
            party: topParties[0] ?? null,
            parties: topParties,
            freeHome: Boolean(top && top.freeWeight > 0 && top.billableWeight === 0),
            hoursLost: top ? top.incident.hoursLost : null,
            incidentId: top ? top.incident.id : null,
            reasonName: top ? reasonMap.get(top.incident.reasonId) ?? top.incident.reasonId : '',
          },
        };
      };

      const trucks = [...unitSet]
        .sort(natCompare)
        .map((unit) => {
          const cells: Array<{
            day: number;
            date: string;
            active: boolean;
            future: boolean;
            party: OffdayParty | null;
            parties: OffdayParty[];
            freeHome: boolean;
            hoursLost: number | null;
            incidentId: string | null;
            reasonName: string;
          }> = [];
          let totalLost = 0;
          let adjustedLost = 0;
          let activeDays = 0;

          for (let day = 1; day <= totalDays; day++) {
            const date = `${month}-${String(day).padStart(2, '0')}`;
            const { hits, cell } = buildCell(unit, date, day);
            if (cell.active && !cell.future) activeDays++;
            for (const x of hits) {
              totalLost += x.weight;
              adjustedLost += x.billableWeight;
            }
            cells.push(cell);
          }

          const weekCells: typeof cells = [];
          for (let d = wRangeStart; d <= wRangeEnd; d = addDays(d, 1)) {
            const { cell } = buildCell(unit, d, Number(d.slice(8, 10)));
            weekCells.push(cell);
          }

          const mapInc = (e: OffdayIncident) => {
            const ps = incidentParties(e);
            return {
              ...e,
              party: ps[0],
              parties: ps,
              reasonName: reasonMap.get(e.reasonId) ?? e.reasonId,
              totalDays: r2(incidentTotalDays(e, today)),
              effectiveEndDate: effectiveEndDate(e, today),
            };
          };

          const unitIncidents = allLive
            .filter((e) => {
              const end = effectiveEndDate(e, today);
              return e.unit === unit && e.startDate <= mEnd && end >= mStart;
            })
            .sort((a, b) => b.startDate.localeCompare(a.startDate))
            .map(mapInc);

          const weekIncidents = allLive
            .filter((e) => {
              const end = effectiveEndDate(e, today);
              return e.unit === unit && e.startDate <= wRangeEnd && end >= wRangeStart;
            })
            .sort((a, b) => b.startDate.localeCompare(a.startDate))
            .map(mapInc);

          const fleetRows = odState.fleet.filter((f) => f.unit === unit);
          const latestFleet = fleetRows[fleetRows.length - 1];
          const activeFrom = latestFleet?.activeFrom ?? '';
          const activeTo = latestFleet?.activeTo ?? '';
          const leftDate = activeTo && isYmd(activeTo) ? addDays(activeTo, 1) : '';

          return {
            unit,
            driver: driverByUnit.get(unit) || unitIncidents[0]?.driver || weekIncidents[0]?.driver || '',
            activeFrom,
            activeTo,
            leftDate,
            activeDays,
            totalLost: r2(totalLost),
            adjustedLost: r2(adjustedLost),
            ongoing: weekIncidents.some((i) => i.ongoing),
            cells,
            weekCells,
            incidents: unitIncidents,
            weekIncidents,
          };
        });

      res.json({ month, today, totalDays, trucks });
    })
  );

  // Export filtered incidents + monthly summary as native .xlsx
  app.get(
    '/api/offdays/export.xlsx',
    h((req, res) => {
      const today = todayET();
      const includeVoided = req.query.includeVoided === '1' || req.query.includeVoided === 'true';
      const month = typeof req.query.month === 'string' && isYm(req.query.month) ? req.query.month : '';
      const party = typeof req.query.party === 'string' ? req.query.party.trim() : '';
      const reasonId = typeof req.query.reasonId === 'string' ? req.query.reasonId.trim() : '';
      const unit = typeof req.query.unit === 'string' ? normUnit(req.query.unit) ?? '' : '';
      const ongoingOnly = req.query.ongoing === '1' || req.query.ongoing === 'true';
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

      const reasonMap = new Map(odState.reasons.map((r) => [r.id, r.name]));
      const mStart = month ? monthStart(month) : '';
      const mEnd = month ? monthEnd(month) : '';

      const filtered = [...odState.latest.values()]
        .filter((e) => {
          if (!includeVoided && e.voided) return false;
          const ps = incidentParties(e);
          if (party && !ps.includes(party as OffdayParty)) return false;
          if (reasonId && e.reasonId !== reasonId) return false;
          if (unit && e.unit !== unit) return false;
          if (ongoingOnly && !e.ongoing) return false;
          if (month) {
            const end = effectiveEndDate(e, today);
            if (e.startDate > mEnd || end < mStart) return false;
          }
          if (q) {
            const rName = reasonMap.get(e.reasonId) ?? '';
            const hay = `${e.unit} ${e.driver} ${ps.join(' ')} ${rName} ${e.loadNo} ${e.note}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        })
        .sort((a, b) => b.startDate.localeCompare(a.startDate) || natCompare(a.unit, b.unit));

      const analytics = computeOffdaysAnalytics({
        month: month || today.slice(0, 7),
        today,
        incidents: [...odState.latest.values()],
        fleet: odState.fleet,
        reasons: odState.reasons,
        freeHomeDaysPerMonth: odState.settings.freeHomeDaysPerMonth,
      });

      const xlsxBuf = buildOffdaysXlsx({
        incidents: filtered,
        reasonMap,
        monthlySummary: analytics.monthlyHistory,
        today,
      });

      const fname = `offdays-report-${month || today}.xlsx`;
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
      res.send(xlsxBuf);
    })
  );

  // Export ALL months in exact Google Sheets report style (Dashboard, chart, monthly tabs, formulas, notes)
  app.get(
    '/api/offdays/report.xlsx',
    h((req, res) => {
      const today = todayET();
      const monthsParam = typeof req.query.months === 'string' ? req.query.months.trim() : '';
      const months = monthsParam
        ? monthsParam
            .split(',')
            .map((m) => m.trim())
            .filter((m) => isYm(m))
        : undefined;

      const xlsxBuf = buildGoogleSheetsOffdaysXlsx({
        incidents: [...odState.latest.values()],
        fleet: odState.fleet,
        reasons: odState.reasons,
        today,
        months: months && months.length ? months : undefined,
      });

      const fname = `OFF DAYS REPORT - ${today}.xlsx`;
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
      res.send(xlsxBuf);
    })
  );

  // Import Preview: accepts raw .xlsx binary upload OR { useAttachedSample: true }
  app.post(
    '/api/offdays/import/preview',
    express.raw({ type: 'application/octet-stream', limit: '8mb' }),
    h(async (req, res) => {
      let buf: Buffer;
      if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        buf = req.body;
      } else if (req.body?.useAttachedSample) {
        const sampleDir = path.resolve('offdays-googlesheets');
        const files = fs.existsSync(sampleDir)
          ? fs.readdirSync(sampleDir).filter((f) => f.toLowerCase().endsWith('.xlsx'))
          : [];
        if (!files.length) throw new UserError('No sample .xlsx file found in offdays-googlesheets folder', 404);
        buf = fs.readFileSync(path.join(sampleDir, files[0]));
      } else {
        throw new UserError('Upload an .xlsx file to preview');
      }

      const catalog = await buildTruckCatalog();
      const driverByUnit = new Map(catalog.map((t) => [t.unit, t.driver]));
      const preview = parseOffdaysWorkbook(buf, {
        existing: odState.latest.values(),
        reasons: odState.reasons,
        driverByUnit,
        today: todayET(),
      });
      res.json(preview);
    })
  );

  // Import Commit: saves ONLY user-confirmed rows after full validation & deduplication
  app.post(
    '/api/offdays/import/commit',
    express.text({ type: 'text/plain', limit: '4mb' }),
    h(async (req, res) => {
      const payload = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      const inputRows: any[] = Array.isArray(payload?.rows) ? payload.rows : [];
      const discoveredUnits: Array<{ unit: string; earliestMonth: string }> = Array.isArray(
        payload?.discoveredUnits
      )
        ? payload.discoveredUnits
        : [];
      const allowOverlapsInImport = Boolean(payload?.skipOverlaps);

      if (!inputRows.length) throw new UserError('Select at least one row to import');

      const sheets = await getSheets();
      const actor = actorOf(res);

      const out = await sheets.runSerial(async () => {
        const today = todayET();
        const now = new Date().toISOString();
        const existingLive = [...odState.latest.values()].filter((e) => !e.voided);
        const existingSources = new Set(existingLive.map((e) => e.source).filter(Boolean));
        const runningPool: OffdayIncident[] = [...existingLive];

        const toSave: OffdayIncident[] = [];
        const skippedDuplicates: string[] = [];
        const errors: string[] = [];

        inputRows.forEach((raw, idx) => {
          const fp = clean(raw?.fingerprint, 40);
          const source = fp ? `import:${fp}` : `import:${randomUUID().slice(0, 12)}`;
          if (fp && existingSources.has(source)) {
            skippedDuplicates.push(String(raw?.rowKey || idx + 1));
            return;
          }

          const check = validateOffdayInput(
            {
              unit: raw?.unit,
              driver: raw?.driver,
              startDate: raw?.startDate,
              endDate: raw?.endDate,
              ongoing: raw?.ongoing,
              hoursLost: raw?.hoursLost,
              party: raw?.party,
              reasonId: raw?.reasonId,
              loadNo: raw?.loadNo,
              note: raw?.note,
              source,
            },
            {
              reasons: odState.reasons,
              existing: runningPool,
              today,
            }
          );

          if (!check.ok) {
            if (allowOverlapsInImport && check.errors.every((m) => m.includes('overlapping'))) {
              skippedDuplicates.push(`${raw?.rowKey || idx + 1} (overlap)`);
              return;
            }
            errors.push(`Row ${raw?.rowKey || idx + 1} (Unit ${raw?.unit || '?'}): ${check.errors.join('; ')}`);
            return;
          }

          const inc: OffdayIncident = {
            id: randomUUID(),
            version: 1,
            ...check.value,
            createdAt: now,
            createdBy: actor,
            savedAt: now,
            voided: false,
            voidReason: '',
          };
          runningPool.push(inc);
          existingSources.add(source);
          toSave.push(inc);
        });

        if (errors.length) {
          throw new UserError(`Fix ${errors.length} row(s) before importing`, 400, errors.slice(0, 15));
        }

        // Also update offday_fleet so every imported truck is active from at least its earliest imported month
        let fleetAdded = 0;
        const nextFleet = [...odState.fleet];
        const fleetByUnit = new Map(nextFleet.map((f) => [f.unit, f]));
        const unitMonths = new Map<string, string>();
        for (const d of discoveredUnits) {
          const u = normUnit(d?.unit);
          if (u && isYm(String(d?.earliestMonth ?? ''))) unitMonths.set(u, d.earliestMonth);
        }
        for (const inc of toSave) {
          const ym = inc.startDate.slice(0, 7);
          const cur = unitMonths.get(inc.unit);
          if (!cur || ym < cur) unitMonths.set(inc.unit, ym);
        }
        let fleetChanged = false;
        for (const [u, ym] of unitMonths) {
          const firstDay = `${ym}-01`;
          const cur = fleetByUnit.get(u);
          if (!cur) {
            nextFleet.push({ unit: u, activeFrom: firstDay, activeTo: '' });
            fleetAdded++;
            fleetChanged = true;
          } else if (cur.activeFrom > firstDay) {
            cur.activeFrom = firstDay;
            fleetChanged = true;
          }
        }
        if (fleetChanged) {
          await saveFleet(nextFleet);
        }

        if (toSave.length) {
          await appendIncidents(toSave);
        }

        return {
          saved: toSave.length,
          skippedDuplicates: skippedDuplicates.length,
          fleetAdded,
        };
      });

      res.json({ ok: true, ...out });
    })
  );
}
