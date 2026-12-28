// Google-Sheets-style Off Days Report (.xlsx) generator.
// Reproduces the exact layout, styling, colors, borders, conditional formatting,
// data validation dropdowns, frozen headers, autofilters, formulas, Dashboard tables,
// and embedded clustered column chart from `OFF DAYS REPORT - Harvey .xlsx`.

import { deflateRawSync } from 'node:zlib';
import { natCompare } from './domain.js';
import type { OffdayFleetRow, OffdayIncident, OffdayParty, OffdayReason } from './offdays.js';

const MONTH_NAMES = [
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

const MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const DAY_MS = 86_400_000;

// ───────────────────────── Pure Date & XML Helpers ─────────────────────────

function encodeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function numToCol(n: number): string {
  let c = n;
  let out = '';
  while (c > 0) {
    const rem = (c - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    c = Math.floor((c - 1) / 26);
  }
  return out;
}

function isYmd(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function ymdToMs(ymd: string): number {
  return Date.parse(ymd + 'T00:00:00Z');
}

function daysInclusive(start: string, end: string): number {
  if (!isYmd(start) || !isYmd(end) || end < start) return 0;
  return Math.round((ymdToMs(end) - ymdToMs(start)) / DAY_MS) + 1;
}

function daysInMonth(ym: string): number {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function monthStart(ym: string): string {
  return `${ym}-01`;
}

function monthEnd(ym: string): string {
  return `${ym}-${String(daysInMonth(ym)).padStart(2, '0')}`;
}

function nextMonth(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

function fmtUsDate(ymd: string): string {
  const [y, m, d] = ymd.split('-');
  return `${m}/${d}/${y}`;
}

function quoteSheet(name: string): string {
  return /^[A-Za-z0-9_]+$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}

function effectiveEnd(inc: OffdayIncident, today: string): string {
  if (inc.hoursLost !== null) return inc.startDate;
  if (inc.ongoing) return today >= inc.startDate ? today : inc.startDate;
  return inc.endDate || inc.startDate;
}

function incidentPartiesLocal(inc: OffdayIncident): OffdayParty[] {
  if (Array.isArray(inc.parties) && inc.parties.length) return inc.parties;
  return [inc.party];
}

// ───────────────────────── Minimal ZIP Builder ─────────────────────────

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
    lh.writeUInt16LE(8, 8);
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

// ───────────────────────── Shared Strings Table ─────────────────────────

class SharedStrings {
  private map = new Map<string, number>();
  private list: string[] = [];

  add(s: string): number {
    const existing = this.map.get(s);
    if (existing !== undefined) return existing;
    const idx = this.list.length;
    this.map.set(s, idx);
    this.list.push(s);
    return idx;
  }

  toXml(): string {
    const items = this.list
      .map((s) => {
        const needsPreserve = /^\s|\s$|\n|\r|\t|  /.test(s);
        const attr = needsPreserve ? ' xml:space="preserve"' : '';
        return `<si><t${attr}>${encodeXml(s)}</t></si>`;
      })
      .join('');
    return (
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${this.list.length}" uniqueCount="${this.list.length}">${items}</sst>`
    );
  }
}

// ───────────────────────── Exact Harvey Google Sheets Theme & Styles ─────────────────────────

const THEME_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" name="Sheets">` +
  `<a:themeElements>` +
  `<a:clrScheme name="Sheets">` +
  `<a:dk1><a:srgbClr val="000000"/></a:dk1>` +
  `<a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>` +
  `<a:dk2><a:srgbClr val="000000"/></a:dk2>` +
  `<a:lt2><a:srgbClr val="FFFFFF"/></a:lt2>` +
  `<a:accent1><a:srgbClr val="4285F4"/></a:accent1>` +
  `<a:accent2><a:srgbClr val="EA4335"/></a:accent2>` +
  `<a:accent3><a:srgbClr val="FBBC04"/></a:accent3>` +
  `<a:accent4><a:srgbClr val="34A853"/></a:accent4>` +
  `<a:accent5><a:srgbClr val="FF6D01"/></a:accent5>` +
  `<a:accent6><a:srgbClr val="46BDC6"/></a:accent6>` +
  `<a:hlink><a:srgbClr val="1155CC"/></a:hlink>` +
  `<a:folHlink><a:srgbClr val="1155CC"/></a:folHlink>` +
  `</a:clrScheme>` +
  `<a:fontScheme name="Sheets">` +
  `<a:majorFont><a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/></a:majorFont>` +
  `<a:minorFont><a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/></a:minorFont>` +
  `</a:fontScheme>` +
  `<a:fmtScheme name="Office">` +
  `<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
  `<a:lnStyleLst><a:ln w="6350" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
  `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
  `</a:fmtScheme>` +
  `</a:themeElements>` +
  `</a:theme>`;

type SheetTypeKind =
  | 'home'
  | 'shop'
  | 'transit'
  | 'dispatch'
  | 'accident'
  | 'hr'
  | 'active'
  | 'driver'
  | 'blank';

function partyToSheetType(party: OffdayParty): { label: string; kind: SheetTypeKind } {
  switch (party) {
    case 'Home time':
      return { label: 'Home', kind: 'home' };
    case 'Shop/Truck':
      return { label: 'Shop/truck issue', kind: 'shop' };
    case 'Weather/ELD/Transit':
      return { label: 'Transit issue', kind: 'transit' };
    case 'Dispatch':
    case 'Broker':
      return { label: 'Dispatch/broker fault', kind: 'dispatch' };
    case 'Accident':
      return { label: 'Accident', kind: 'accident' };
    case 'HR/No driver':
      return { label: 'HR / No driver', kind: 'hr' };
    case 'Driver':
      return { label: 'Driver Fault', kind: 'driver' };
  }
}

// Style indices (cellXfs) — exact palette from `OFF DAYS REPORT - Harvey .xlsx`:
// Fonts:
//  0: Arial 10pt #000000 (default)
//  1: Calibri 10pt bold #FFFFFF (header)
//  2: Calibri 14pt bold #FFFFFF (Dashboard title banner)
//  3: Arial 13pt bold #FFFFFF (Col G "Notes" header)
//  4: Calibri 10pt bold #1E293B (Truck #, Total Non-Working)
//  5: Calibri 10pt bold #0F172A (Dashboard month/pct/totals, summary numbers)
//  6: Calibri 10pt regular #0F172A (Notes, Dates, Days, Dashboard numbers)
//  7: Calibri 9pt bold #1E40AF (Home badge)
//  8: Calibri 9pt bold #9A3412 (Shop badge)
//  9: Calibri 9pt bold #92400E (Transit badge)
// 10: Calibri 9pt bold #6B21A8 (Dispatch/Broker badge)
// 11: Calibri 9pt bold #991B1B (Accident badge)
// 12: Calibri 9pt bold #334155 (HR / No driver badge)
// 13: Calibri 9pt bold #166534 (No Issue / Active badge)
// 14: Calibri 9pt bold #0369A1 (Driver Fault badge)
// 15: Calibri 10pt bold #991B1B (Total Non-Working >= 7 red highlight)
// 16: Calibri 9pt bold #64748B (Footer label row)
// 17: Calibri 13pt bold #B91C1C (Footer Downtime % red)
// 18: Calibri 13pt bold #15803D (Footer Availability % green)
// 19: Calibri 10pt regular #334155 (Col G "Need to update" note)
//
// Fills:
//  0: none
//  1: gray125
//  2: #1E293B (header dark slate)
//  3: #334155 (Dashboard Table 2 header slate)
//  4: #FFFFFF (white)
//  5: #F8FAFC (zebra soft slate)
//  6: #F1F5F9 (Total Non-Working / footer label / Dashboard total / HR badge)
//  7: #E0E7FF (Home fill)
//  8: #FFEDD5 (Shop fill)
//  9: #FEF3C7 (Transit fill)
// 10: #F3E8FF (Dispatch fill)
// 11: #FEE2E2 (Accident & >=7 red fill)
// 12: #DCFCE7 (Active green fill)
// 13: #E0F2FE (Driver Fault sky fill)
//
// Borders:
//  0: none
//  1: header — thin #E2E8F0 L/R, medium #1E293B T/B
//  2: grid — thin #E2E8F0 L/R/T/B
//  3: groupEnd — thin #E2E8F0 L/R/T, thin #94A3B8 B (separates truck groups)
//  4: footerTop — thin #E2E8F0 L/R/B, medium #1E293B T
//  5: footerBottom — thin #E2E8F0 L/R/T, medium #1E293B B
//
// NumFmts:
//  0: General
//  1: 0
//  3: #,##0
// 49: @ (Text)
// 165: 0.0
// 167: 0.0%

interface StyleRegistry {
  xml: string;
  // Static styles
  DASH_TITLE: number;
  HDR_CENTER: number;
  HDR_LEFT: number;
  HDR_COL_G: number;
  T2_HDR_LEFT: number;
  T2_HDR_CENTER: number;
  // Dashboard Table 1 (even=white, odd=zebra)
  D1_MONTH: [number, number];
  D1_INT: [number, number];
  D1_THOUSAND: [number, number];
  D1_DEC1: [number, number];
  D1_PCT: [number, number];
  // Dashboard Table 2
  D2_MONTH: [number, number];
  D2_NUM: [number, number];
  D2_TOTAL_LBL: number;
  D2_TOTAL_NUM: number;
  // Monthly Sheet Data Rows [zebra 0|1][groupEnd 0|1]
  M_TRUCK: [[number, number], [number, number]];
  M_NOTES: [[number, number], [number, number]];
  M_DATES: [[number, number], [number, number]];
  M_DAYS: [[number, number], [number, number]];
  M_TOTAL_NORMAL: [number, number]; // [groupEnd 0|1]
  M_TOTAL_ALERT: [number, number]; // [groupEnd 0|1]
  M_COL_G: [number, number]; // [groupEnd 0|1]
  M_TYPE: Record<SheetTypeKind, [number, number]>; // [groupEnd 0|1]
  // Monthly Sheet Blank Buffer Rows
  M_BUF_TRUCK: number;
  M_BUF_TYPE: number;
  M_BUF_NOTES: number;
  M_BUF_DATES: number;
  M_BUF_DAYS: number;
  M_BUF_TOTAL: number;
  // Monthly Footer
  FTR_LABEL: number;
  FTR_INT: number;
  FTR_THOUSAND: number;
  FTR_DOWNTIME: number;
  FTR_DAYS_OFF: number;
  FTR_AVAIL: number;
}

function buildStylesRegistry(): StyleRegistry {
  const xfs: string[] = [];
  const addXf = (opts: {
    nf?: number;
    f?: number;
    fl?: number;
    bd?: number;
    h?: 'left' | 'center' | 'right';
    v?: 'center' | 'top' | 'bottom';
    wrap?: boolean;
  }): number => {
    const idx = xfs.length;
    const nf = opts.nf ?? 0;
    const f = opts.f ?? 0;
    const fl = opts.fl ?? 0;
    const bd = opts.bd ?? 0;
    const attrs = [
      `numFmtId="${nf}"`,
      `fontId="${f}"`,
      `fillId="${fl}"`,
      `borderId="${bd}"`,
      `xfId="0"`,
    ];
    if (nf !== 0) attrs.push(`applyNumberFormat="1"`);
    if (f !== 0) attrs.push(`applyFont="1"`);
    if (fl !== 0) attrs.push(`applyFill="1"`);
    if (bd !== 0) attrs.push(`applyBorder="1"`);
    const alAttrs: string[] = [];
    if (opts.h) alAttrs.push(`horizontal="${opts.h}"`);
    if (opts.v) alAttrs.push(`vertical="${opts.v}"`);
    if (opts.wrap) alAttrs.push(`wrapText="1"`);
    if (alAttrs.length) {
      attrs.push(`applyAlignment="1"`);
      xfs.push(`<xf ${attrs.join(' ')}><alignment ${alAttrs.join(' ')}/></xf>`);
    } else {
      xfs.push(`<xf ${attrs.join(' ')}/>`);
    }
    return idx;
  };

  // Index 0: default
  addXf({});

  const DASH_TITLE = addXf({ f: 2, fl: 2, bd: 0, h: 'left', v: 'center' });
  const HDR_CENTER = addXf({ f: 1, fl: 2, bd: 1, h: 'center', v: 'center' });
  const HDR_LEFT = addXf({ f: 1, fl: 2, bd: 1, h: 'left', v: 'center' });
  const HDR_COL_G = addXf({ f: 3, fl: 2, bd: 0, h: 'left', v: 'center' });
  const T2_HDR_LEFT = addXf({ f: 1, fl: 3, bd: 1, h: 'left', v: 'center', wrap: true });
  const T2_HDR_CENTER = addXf({ f: 1, fl: 3, bd: 1, h: 'center', v: 'center', wrap: true });

  const D1_MONTH: [number, number] = [
    addXf({ nf: 49, f: 5, fl: 4, bd: 2, h: 'left', v: 'center' }),
    addXf({ nf: 49, f: 5, fl: 5, bd: 2, h: 'left', v: 'center' }),
  ];
  const D1_INT: [number, number] = [
    addXf({ nf: 1, f: 6, fl: 4, bd: 2, h: 'center', v: 'center' }),
    addXf({ nf: 1, f: 6, fl: 5, bd: 2, h: 'center', v: 'center' }),
  ];
  const D1_THOUSAND: [number, number] = [
    addXf({ nf: 3, f: 6, fl: 4, bd: 2, h: 'center', v: 'center' }),
    addXf({ nf: 3, f: 6, fl: 5, bd: 2, h: 'center', v: 'center' }),
  ];
  const D1_DEC1: [number, number] = [
    addXf({ nf: 165, f: 6, fl: 4, bd: 2, h: 'center', v: 'center' }),
    addXf({ nf: 165, f: 6, fl: 5, bd: 2, h: 'center', v: 'center' }),
  ];
  const D1_PCT: [number, number] = [
    addXf({ nf: 167, f: 5, fl: 4, bd: 2, h: 'center', v: 'center' }),
    addXf({ nf: 167, f: 5, fl: 5, bd: 2, h: 'center', v: 'center' }),
  ];

  const D2_MONTH: [number, number] = [
    addXf({ f: 5, fl: 4, bd: 2, h: 'left', v: 'center' }),
    addXf({ f: 5, fl: 5, bd: 2, h: 'left', v: 'center' }),
  ];
  const D2_NUM: [number, number] = [
    addXf({ f: 6, fl: 4, bd: 2, h: 'center', v: 'center' }),
    addXf({ f: 6, fl: 5, bd: 2, h: 'center', v: 'center' }),
  ];
  const D2_TOTAL_LBL = addXf({ f: 5, fl: 6, bd: 5, h: 'left', v: 'center' });
  const D2_TOTAL_NUM = addXf({ f: 5, fl: 6, bd: 5, h: 'center', v: 'center' });

  const pair2x2 = (f: number, h: 'left' | 'center', wrap = false): [[number, number], [number, number]] => [
    [
      addXf({ f, fl: 4, bd: 2, h, v: 'center', wrap }),
      addXf({ f, fl: 4, bd: 3, h, v: 'center', wrap }),
    ],
    [
      addXf({ f, fl: 5, bd: 2, h, v: 'center', wrap }),
      addXf({ f, fl: 5, bd: 3, h, v: 'center', wrap }),
    ],
  ];

  const M_TRUCK = pair2x2(4, 'center', false);
  const M_NOTES = pair2x2(6, 'left', true);
  const M_DATES = pair2x2(6, 'center', false);
  const M_DAYS = pair2x2(6, 'center', false);

  const M_TOTAL_NORMAL: [number, number] = [
    addXf({ f: 4, fl: 6, bd: 2, h: 'center', v: 'center' }),
    addXf({ f: 4, fl: 6, bd: 3, h: 'center', v: 'center' }),
  ];
  const M_TOTAL_ALERT: [number, number] = [
    addXf({ f: 15, fl: 11, bd: 2, h: 'center', v: 'center' }),
    addXf({ f: 15, fl: 11, bd: 3, h: 'center', v: 'center' }),
  ];
  const M_COL_G: [number, number] = [
    addXf({ f: 19, fl: 4, bd: 2, h: 'left', v: 'center' }),
    addXf({ f: 19, fl: 4, bd: 3, h: 'left', v: 'center' }),
  ];

  const typePair = (f: number, fl: number): [number, number] => [
    addXf({ f, fl, bd: 2, h: 'left', v: 'center' }),
    addXf({ f, fl, bd: 3, h: 'left', v: 'center' }),
  ];

  const M_TYPE: Record<SheetTypeKind, [number, number]> = {
    home: typePair(7, 7),
    shop: typePair(8, 8),
    transit: typePair(9, 9),
    dispatch: typePair(10, 10),
    accident: typePair(11, 11),
    hr: typePair(12, 6),
    active: typePair(13, 12),
    driver: typePair(14, 13),
    blank: typePair(5, 4),
  };

  const M_BUF_TRUCK = addXf({ f: 4, fl: 4, bd: 2, h: 'center', v: 'center' });
  const M_BUF_TYPE = addXf({ f: 5, fl: 4, bd: 2, h: 'left', v: 'center' });
  const M_BUF_NOTES = addXf({ f: 6, fl: 4, bd: 2, h: 'left', v: 'center', wrap: true });
  const M_BUF_DATES = addXf({ f: 6, fl: 4, bd: 2, h: 'center', v: 'center' });
  const M_BUF_DAYS = addXf({ nf: 165, f: 6, fl: 4, bd: 2, h: 'center', v: 'center' });
  const M_BUF_TOTAL = addXf({ nf: 165, f: 4, fl: 4, bd: 2, h: 'center', v: 'center' });

  const FTR_LABEL = addXf({ f: 16, fl: 6, bd: 4, h: 'center', v: 'center' });
  const FTR_INT = addXf({ nf: 1, f: 5, fl: 4, bd: 5, h: 'center', v: 'center' });
  const FTR_THOUSAND = addXf({ nf: 3, f: 5, fl: 4, bd: 5, h: 'center', v: 'center' });
  const FTR_DOWNTIME = addXf({ nf: 167, f: 17, fl: 4, bd: 5, h: 'center', v: 'center' });
  const FTR_DAYS_OFF = addXf({ nf: 165, f: 5, fl: 4, bd: 5, h: 'center', v: 'center' });
  const FTR_AVAIL = addXf({ nf: 167, f: 18, fl: 4, bd: 5, h: 'center', v: 'center' });

  const solidFill = (rgb: string) =>
    `<fill><patternFill patternType="solid"><fgColor rgb="${rgb}"/><bgColor rgb="${rgb}"/></patternFill></fill>`;

  const fontsXml = [
    `<font><sz val="10"/><color rgb="FF000000"/><name val="Arial"/></font>`,
    `<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="13"/><color rgb="FFFFFFFF"/><name val="Arial"/></font>`,
    `<font><b/><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>`,
    `<font><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="9"/><color rgb="FF1E40AF"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="9"/><color rgb="FF9A3412"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="9"/><color rgb="FF92400E"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="9"/><color rgb="FF6B21A8"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="9"/><color rgb="FF991B1B"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="9"/><color rgb="FF334155"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="9"/><color rgb="FF166534"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="9"/><color rgb="FF0369A1"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="10"/><color rgb="FF991B1B"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="9"/><color rgb="FF64748B"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="13"/><color rgb="FFB91C1C"/><name val="Calibri"/></font>`,
    `<font><b/><sz val="13"/><color rgb="FF15803D"/><name val="Calibri"/></font>`,
    `<font><sz val="10"/><color rgb="FF334155"/><name val="Calibri"/></font>`,
  ];

  const fillsXml = [
    `<fill><patternFill patternType="none"/></fill>`,
    `<fill><patternFill patternType="gray125"/></fill>`,
    solidFill('FF1E293B'),
    solidFill('FF334155'),
    solidFill('FFFFFFFF'),
    solidFill('FFF8FAFC'),
    solidFill('FFF1F5F9'),
    solidFill('FFE0E7FF'),
    solidFill('FFFFEDD5'),
    solidFill('FFFEF3C7'),
    solidFill('FFF3E8FF'),
    solidFill('FFFEE2E2'),
    solidFill('FFDCFCE7'),
    solidFill('FFE0F2FE'),
  ];

  const bordersXml = [
    `<border><left/><right/><top/><bottom/><diagonal/></border>`,
    `<border><left style="thin"><color rgb="FFE2E8F0"/></left><right style="thin"><color rgb="FFE2E8F0"/></right><top style="medium"><color rgb="FF1E293B"/></top><bottom style="medium"><color rgb="FF1E293B"/></bottom></border>`,
    `<border><left style="thin"><color rgb="FFE2E8F0"/></left><right style="thin"><color rgb="FFE2E8F0"/></right><top style="thin"><color rgb="FFE2E8F0"/></top><bottom style="thin"><color rgb="FFE2E8F0"/></bottom></border>`,
    `<border><left style="thin"><color rgb="FFE2E8F0"/></left><right style="thin"><color rgb="FFE2E8F0"/></right><top style="thin"><color rgb="FFE2E8F0"/></top><bottom style="thin"><color rgb="FF94A3B8"/></bottom></border>`,
    `<border><left style="thin"><color rgb="FFE2E8F0"/></left><right style="thin"><color rgb="FFE2E8F0"/></right><top style="medium"><color rgb="FF1E293B"/></top><bottom style="thin"><color rgb="FFE2E8F0"/></bottom></border>`,
    `<border><left style="thin"><color rgb="FFE2E8F0"/></left><right style="thin"><color rgb="FFE2E8F0"/></right><top style="thin"><color rgb="FFE2E8F0"/></top><bottom style="medium"><color rgb="FF1E293B"/></bottom></border>`,
  ];

  // Differential formatting rules (dxfs) for live Conditional Formatting in Google Sheets & Excel:
  // 0: Home, 1: Shop, 2: Transit, 3: Dispatch, 4: Accident, 5: HR, 6: No Issue, 7: >=7 red, 8: Driver Fault
  const dxf = (sz: number, textRgb: string, fillRgb: string) =>
    `<dxf><font><b/><sz val="${sz}"/><color rgb="${textRgb}"/><name val="Calibri"/></font><fill><patternFill patternType="solid"><fgColor rgb="${fillRgb}"/><bgColor rgb="${fillRgb}"/></patternFill></fill><border/></dxf>`;

  const dxfsXml = [
    dxf(9, 'FF1E40AF', 'FFE0E7FF'), // 0: Home
    dxf(9, 'FF9A3412', 'FFFFEDD5'), // 1: Shop
    dxf(9, 'FF92400E', 'FFFEF3C7'), // 2: Transit issue
    dxf(9, 'FF6B21A8', 'FFF3E8FF'), // 3: Dispatch
    dxf(9, 'FF991B1B', 'FFFEE2E2'), // 4: Accident
    dxf(9, 'FF334155', 'FFF1F5F9'), // 5: HR
    dxf(9, 'FF166534', 'FFDCFCE7'), // 6: No Issue
    dxf(10, 'FF991B1B', 'FFFEE2E2'), // 7: Total Non-Working >= 7
    dxf(9, 'FF0369A1', 'FFE0F2FE'), // 8: Driver Fault
  ];

  const xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<numFmts count="2">` +
    `<numFmt numFmtId="165" formatCode="0.0"/>` +
    `<numFmt numFmtId="167" formatCode="0.0%"/>` +
    `</numFmts>` +
    `<fonts count="${fontsXml.length}">${fontsXml.join('')}</fonts>` +
    `<fills count="${fillsXml.length}">${fillsXml.join('')}</fills>` +
    `<borders count="${bordersXml.length}">${bordersXml.join('')}</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `<dxfs count="${dxfsXml.length}">${dxfsXml.join('')}</dxfs>` +
    `</styleSheet>`;

  return {
    xml,
    DASH_TITLE,
    HDR_CENTER,
    HDR_LEFT,
    HDR_COL_G,
    T2_HDR_LEFT,
    T2_HDR_CENTER,
    D1_MONTH,
    D1_INT,
    D1_THOUSAND,
    D1_DEC1,
    D1_PCT,
    D2_MONTH,
    D2_NUM,
    D2_TOTAL_LBL,
    D2_TOTAL_NUM,
    M_TRUCK,
    M_NOTES,
    M_DATES,
    M_DAYS,
    M_TOTAL_NORMAL,
    M_TOTAL_ALERT,
    M_COL_G,
    M_TYPE,
    M_BUF_TRUCK,
    M_BUF_TYPE,
    M_BUF_NOTES,
    M_BUF_DATES,
    M_BUF_DAYS,
    M_BUF_TOTAL,
    FTR_LABEL,
    FTR_INT,
    FTR_THOUSAND,
    FTR_DOWNTIME,
    FTR_DAYS_OFF,
    FTR_AVAIL,
  };
}

// ───────────────────────── Cell XML Helpers ─────────────────────────

function strCell(ref: string, style: number, val: string, ss: SharedStrings): string {
  if (!val) return `<c r="${ref}" s="${style}"/>`;
  return `<c r="${ref}" s="${style}" t="s"><v>${ss.add(val)}</v></c>`;
}

function unitCell(ref: string, style: number, unit: string, ss: SharedStrings): string {
  if (/^\d+$/.test(unit)) {
    return `<c r="${ref}" s="${style}"><v>${Number(unit)}</v></c>`;
  }
  return strCell(ref, style, unit, ss);
}

function numCell(ref: string, style: number, val: number): string {
  return `<c r="${ref}" s="${style}"><v>${val}</v></c>`;
}

function formulaNumCell(ref: string, style: number, formula: string, cachedVal: number): string {
  return `<c r="${ref}" s="${style}"><f>${encodeXml(formula)}</f><v>${cachedVal}</v></c>`;
}

function formulaStrCell(ref: string, style: number, formula: string, cachedVal: string): string {
  const vTag = cachedVal ? `<v>${encodeXml(cachedVal)}</v>` : `<v/>`;
  return `<c r="${ref}" s="${style}" t="str"><f>${encodeXml(formula)}</f>${vTag}</c>`;
}

// ───────────────────────── Month Data Assembly ─────────────────────────

interface SheetEntryRow {
  unit: string;
  typeLabel: string;
  typeKind: SheetTypeKind;
  notes: string;
  dates: string;
  days: number;
  statusNote: string;
  truckGroupIndex: number;
  isFirstOfTruck: boolean;
  isLastOfTruck: boolean;
  truckTotalDays: number;
}

interface MonthSheetPlan {
  ym: string; // YYYY-MM
  year: number;
  monthNum: number; // 1..12
  monthLabel: string; // "November 2026"
  shortLabel: string; // "Nov"
  sheetName: string; // "November" or "November 2026" if colliding across years
  rows: SheetEntryRow[];
  lastDataRow: number; // includes blank buffer rows
  labelRow: number;
  valRow: number;
  activeTrucks: number;
  daysInMonthVal: number;
  totalFleetDays: number;
  totalDaysOff: number;
  downtimePct: number;
  availabilityPct: number;
  byCategory: {
    home: number;
    shop: number;
    transit: number;
    dispatch: number;
    accident: number;
    hr: number;
    driver: number;
  };
}

function splitNoteAndStatus(
  inc: OffdayIncident,
  reasonMap: Map<string, string>,
  splitCount: number
): { notes: string; statusNote: string } {
  let rawNote = (inc.note || '').trim();
  let statusNote = '';

  const sheetTagRe = /\s*\[Sheet:\s*([^\]]+)\]\s*$/i;
  const tagMatch = sheetTagRe.exec(rawNote);
  if (tagMatch) {
    statusNote = tagMatch[1].trim();
    rawNote = rawNote.replace(sheetTagRe, '').trim();
  }
  if (!statusNote && inc.ongoing) {
    statusNote = 'Need to update';
  }

  const reasonName = (reasonMap.get(inc.reasonId) ?? '').trim();
  const loadNo = (inc.loadNo || '').trim();

  let text = rawNote || reasonName;
  if (loadNo && !text.toLowerCase().includes(loadNo.toLowerCase())) {
    text = text ? `Load #${loadNo}: ${text}` : `Load #${loadNo}`;
  }
  if (inc.hoursLost !== null && !/\b\d+(\.\d+)?\s*(h|hr|hrs|hour|hours)\b/i.test(text)) {
    text = text ? `${text} (${inc.hoursLost}h)` : `${inc.hoursLost}h`;
  }
  if (splitCount > 1) {
    const partiesLabel = incidentPartiesLocal(inc).join(' + ');
    text = text ? `${text} [Split: ${partiesLabel}]` : `[Split: ${partiesLabel}]`;
  }
  return { notes: text, statusNote };
}

function estimateRowHeight(note: string): number {
  if (!note) return 21;
  const paragraphs = note.split(/\r?\n/);
  let lines = 0;
  for (const p of paragraphs) {
    lines += Math.max(1, Math.ceil(p.length / 56));
  }
  if (lines <= 1) return 21;
  return Math.min(180, Math.round((lines * 14.5 + 8) * 4) / 4);
}

function collectOrderedMonths(
  incidents: OffdayIncident[],
  fleet: OffdayFleetRow[],
  today: string,
  explicitMonths?: string[]
): string[] {
  if (explicitMonths && explicitMonths.length) {
    return [...new Set(explicitMonths)].sort();
  }

  let earliest = '';
  let latest = '';

  const consider = (ym: string) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return;
    if (!earliest || ym < earliest) earliest = ym;
    if (!latest || ym > latest) latest = ym;
  };

  for (const inc of incidents) {
    if (inc.voided || !isYmd(inc.startDate)) continue;
    consider(inc.startDate.slice(0, 7));
    const end = effectiveEnd(inc, today);
    if (isYmd(end)) consider(end.slice(0, 7));
  }

  const todayYm = today.slice(0, 7);
  if (!earliest) {
    // Fall back to earliest active fleet month or current month
    for (const f of fleet) {
      if (isYmd(f.activeFrom)) consider(f.activeFrom.slice(0, 7));
    }
    consider(todayYm);
  } else {
    if (todayYm > latest) latest = todayYm;
  }

  const out: string[] = [];
  let cur = earliest;
  let guard = 0;
  while (cur <= latest && guard < 120) {
    out.push(cur);
    cur = nextMonth(cur);
    guard++;
  }
  return out.length ? out : [todayYm];
}

function buildMonthSheetPlans(params: {
  incidents: OffdayIncident[];
  fleet: OffdayFleetRow[];
  reasonMap: Map<string, string>;
  today: string;
  months?: string[];
}): { plans: MonthSheetPlan[]; hasDriverFault: boolean } {
  const { incidents, fleet, reasonMap, today } = params;
  const liveIncidents = incidents.filter((inc) => !inc.voided && isYmd(inc.startDate));
  const months = collectOrderedMonths(liveIncidents, fleet, today, params.months);

  // Check if any calendar month name repeats across multiple years
  const monthNameCounts = new Map<number, number>();
  for (const ym of months) {
    const mNum = Number(ym.slice(5, 7));
    monthNameCounts.set(mNum, (monthNameCounts.get(mNum) ?? 0) + 1);
  }
  const hasCollision = [...monthNameCounts.values()].some((c) => c > 1);

  let hasDriverFault = false;
  const BUFFER_ROWS = 5;

  const plans: MonthSheetPlan[] = months.map((ym) => {
    const [year, monthNum] = ym.split('-').map(Number);
    const mStart = monthStart(ym);
    const mEnd = monthEnd(ym);
    const dim = daysInMonth(ym);
    const mName = MONTH_NAMES[monthNum - 1];
    const sheetName = hasCollision ? `${mName} ${year}` : mName;

    // Gather all active fleet units during this month + any unit with an incident in this month
    const unitSet = new Set<string>();
    for (const f of fleet) {
      if (!f.activeFrom || f.activeFrom > mEnd) continue;
      if (f.activeTo && f.activeTo < mStart) continue;
      unitSet.add(f.unit);
    }

    interface RawRow {
      unit: string;
      sortDate: string;
      createdAt: string;
      typeLabel: string;
      typeKind: SheetTypeKind;
      notes: string;
      dates: string;
      days: number;
      statusNote: string;
    }

    const perUnit = new Map<string, RawRow[]>();
    for (const inc of liveIncidents) {
      const end = effectiveEnd(inc, today);
      if (inc.startDate > mEnd || end < mStart) continue;

      unitSet.add(inc.unit);

      const segStart = inc.startDate < mStart ? mStart : inc.startDate;
      const segEnd = end > mEnd ? mEnd : end;
      const fullDays = inc.hoursLost !== null ? inc.hoursLost / 24 : daysInclusive(segStart, segEnd);
      const parties = incidentPartiesLocal(inc);
      const shareDays = r2(fullDays / parties.length);
      const datesStr =
        segStart === segEnd ? fmtUsDate(segStart) : `${fmtUsDate(segStart)} -- ${fmtUsDate(segEnd)}`;
      const { notes: notesStr, statusNote } = splitNoteAndStatus(inc, reasonMap, parties.length);

      const list = perUnit.get(inc.unit) ?? [];
      for (const p of parties) {
        const mapped = partyToSheetType(p);
        if (mapped.kind === 'driver') hasDriverFault = true;
        list.push({
          unit: inc.unit,
          sortDate: segStart,
          createdAt: inc.createdAt || '',
          typeLabel: mapped.label,
          typeKind: mapped.kind,
          notes: notesStr,
          dates: datesStr,
          days: shareDays,
          statusNote,
        });
      }
      perUnit.set(inc.unit, list);
    }

    const sortedUnits = [...unitSet].sort(natCompare);
    const rows: SheetEntryRow[] = [];
    const byCategory = {
      home: 0,
      shop: 0,
      transit: 0,
      dispatch: 0,
      accident: 0,
      hr: 0,
      driver: 0,
    };

    sortedUnits.forEach((unit, groupIdx) => {
      const unitRows = perUnit.get(unit);
      if (!unitRows || !unitRows.length) {
        // Active truck with zero off-days in this month (keeps COUNT(F2:F{N}) = exact active trucks!)
        rows.push({
          unit,
          typeLabel: 'No Issue / Active',
          typeKind: 'active',
          notes: 'No major issues',
          dates: '',
          days: 0,
          statusNote: '',
          truckGroupIndex: groupIdx,
          isFirstOfTruck: true,
          isLastOfTruck: true,
          truckTotalDays: 0,
        });
        return;
      }

      unitRows.sort((a, b) => a.sortDate.localeCompare(b.sortDate) || a.createdAt.localeCompare(b.createdAt));
      const truckTotal = r2(unitRows.reduce((acc, r) => acc + r.days, 0));

      unitRows.forEach((r, idx) => {
        if (r.typeKind === 'home') byCategory.home = r2(byCategory.home + r.days);
        else if (r.typeKind === 'shop') byCategory.shop = r2(byCategory.shop + r.days);
        else if (r.typeKind === 'transit') byCategory.transit = r2(byCategory.transit + r.days);
        else if (r.typeKind === 'dispatch') byCategory.dispatch = r2(byCategory.dispatch + r.days);
        else if (r.typeKind === 'accident') byCategory.accident = r2(byCategory.accident + r.days);
        else if (r.typeKind === 'hr') byCategory.hr = r2(byCategory.hr + r.days);
        else if (r.typeKind === 'driver') byCategory.driver = r2(byCategory.driver + r.days);

        rows.push({
          unit: r.unit,
          typeLabel: r.typeLabel,
          typeKind: r.typeKind,
          notes: r.notes,
          dates: r.dates,
          days: r.days,
          statusNote: r.statusNote,
          truckGroupIndex: groupIdx,
          isFirstOfTruck: idx === 0,
          isLastOfTruck: idx === unitRows.length - 1,
          truckTotalDays: truckTotal,
        });
      });
    });

    const dataRowCount = Math.max(rows.length + BUFFER_ROWS, 25);
    const lastDataRow = 1 + dataRowCount;
    const labelRow = lastDataRow + 1;
    const valRow = lastDataRow + 2;

    const activeTrucks = sortedUnits.length;
    const totalFleetDays = activeTrucks * dim;
    const totalDaysOff = r2(rows.reduce((acc, r) => acc + r.days, 0));
    const downtimePct = totalFleetDays > 0 ? totalDaysOff / totalFleetDays : 0;
    const availabilityPct = totalFleetDays > 0 ? 1 - downtimePct : 0;

    return {
      ym,
      year,
      monthNum,
      monthLabel: `${mName} ${year}`,
      shortLabel: MONTH_SHORT[monthNum - 1],
      sheetName,
      rows,
      lastDataRow,
      labelRow,
      valRow,
      activeTrucks,
      daysInMonthVal: dim,
      totalFleetDays,
      totalDaysOff,
      downtimePct,
      availabilityPct,
      byCategory,
    };
  });

  return { plans, hasDriverFault };
}

// ───────────────────────── Worksheet XML Builders ─────────────────────────

function buildMonthSheetXml(
  plan: MonthSheetPlan,
  styles: StyleRegistry,
  ss: SharedStrings,
  hasDriverFault: boolean
): string {
  const ldr = plan.lastDataRow;
  const rowsXml: string[] = [];

  // Row 1: Header (frozen, dark slate #1E293B)
  rowsXml.push(
    `<row r="1" ht="24" customHeight="1">` +
      strCell('A1', styles.HDR_CENTER, 'TRUCK #', ss) +
      strCell('B1', styles.HDR_LEFT, 'TYPE', ss) +
      strCell('C1', styles.HDR_LEFT, 'NOTES', ss) +
      strCell('D1', styles.HDR_CENTER, 'DATES', ss) +
      strCell('E1', styles.HDR_CENTER, 'DAYS', ss) +
      strCell('F1', styles.HDR_CENTER, 'TOTAL NON-WORKING', ss) +
      strCell('G1', styles.HDR_COL_G, 'Notes', ss) +
      `</row>`
  );

  // Data rows (2 .. 1 + plan.rows.length)
  plan.rows.forEach((row, idx) => {
    const r = idx + 2;
    const zebra = (row.truckGroupIndex % 2) as 0 | 1;
    const gEnd = (row.isLastOfTruck ? 1 : 0) as 0 | 1;
    const ht = estimateRowHeight(row.notes);

    const fFormula =
      r === 2
        ? `IF(A2="","",SUMIF($A$2:$A$${ldr},A2,$E$2:$E$${ldr}))`
        : `IF(A${r}="","",IF(A${r}=A${r - 1},"",SUMIF($A$2:$A$${ldr},A${r},$E$2:$E$${ldr})))`;

    const fStyle =
      row.isFirstOfTruck && row.truckTotalDays >= 7
        ? styles.M_TOTAL_ALERT[gEnd]
        : styles.M_TOTAL_NORMAL[gEnd];

    const fCell = row.isFirstOfTruck
      ? formulaNumCell(`F${r}`, fStyle, fFormula, row.truckTotalDays)
      : formulaStrCell(`F${r}`, styles.M_TOTAL_NORMAL[gEnd], fFormula, '');

    const gCell = row.statusNote ? strCell(`G${r}`, styles.M_COL_G[gEnd], row.statusNote, ss) : '';

    rowsXml.push(
      `<row r="${r}" ht="${ht}" customHeight="1">` +
        unitCell(`A${r}`, styles.M_TRUCK[zebra][gEnd], row.unit, ss) +
        strCell(`B${r}`, styles.M_TYPE[row.typeKind][gEnd], row.typeLabel, ss) +
        strCell(`C${r}`, styles.M_NOTES[zebra][gEnd], row.notes, ss) +
        strCell(`D${r}`, styles.M_DATES[zebra][gEnd], row.dates, ss) +
        numCell(`E${r}`, styles.M_DAYS[zebra][gEnd], row.days) +
        fCell +
        gCell +
        `</row>`
    );
  });

  // Blank editable buffer rows with live Col F formulas (matching Harvey's template)
  for (let r = plan.rows.length + 2; r <= ldr; r++) {
    const fFormula =
      r === 2
        ? `IF(A2="","",SUMIF($A$2:$A$${ldr},A2,$E$2:$E$${ldr}))`
        : `IF(A${r}="","",IF(A${r}=A${r - 1},"",SUMIF($A$2:$A$${ldr},A${r},$E$2:$E$${ldr})))`;

    rowsXml.push(
      `<row r="${r}" ht="21" customHeight="1">` +
        `<c r="A${r}" s="${styles.M_BUF_TRUCK}"/>` +
        `<c r="B${r}" s="${styles.M_BUF_TYPE}"/>` +
        `<c r="C${r}" s="${styles.M_BUF_NOTES}"/>` +
        `<c r="D${r}" s="${styles.M_BUF_DATES}"/>` +
        `<c r="E${r}" s="${styles.M_BUF_DAYS}"/>` +
        formulaStrCell(`F${r}`, styles.M_BUF_TOTAL, fFormula, '') +
        `</row>`
    );
  }

  // Summary Footer Label Row
  const lr = plan.labelRow;
  rowsXml.push(
    `<row r="${lr}" ht="18" customHeight="1">` +
      strCell(`A${lr}`, styles.FTR_LABEL, 'ACTIVE TRUCKS', ss) +
      strCell(`B${lr}`, styles.FTR_LABEL, 'DAYS IN MONTH', ss) +
      strCell(`C${lr}`, styles.FTR_LABEL, 'TOTAL FLEET DAYS', ss) +
      strCell(`D${lr}`, styles.FTR_LABEL, 'DOWNTIME %', ss) +
      strCell(`E${lr}`, styles.FTR_LABEL, 'TOTAL DAYS OFF', ss) +
      strCell(`F${lr}`, styles.FTR_LABEL, 'AVAILABILITY %', ss) +
      `</row>`
  );

  // Summary Footer Values Row (exact same formulas as Harvey's workbook)
  const vr = plan.valRow;
  rowsXml.push(
    `<row r="${vr}" ht="21.75" customHeight="1">` +
      formulaNumCell(`A${vr}`, styles.FTR_INT, `COUNT(F2:F${ldr})`, plan.activeTrucks) +
      formulaNumCell(
        `B${vr}`,
        styles.FTR_INT,
        `DAY(EOMONTH(DATE(${plan.year},${plan.monthNum},1),0))`,
        plan.daysInMonthVal
      ) +
      formulaNumCell(`C${vr}`, styles.FTR_THOUSAND, `IFERROR(A${vr}*B${vr}, 0)`, plan.totalFleetDays) +
      formulaNumCell(
        `D${vr}`,
        styles.FTR_DOWNTIME,
        `IFERROR(IF(C${vr}>0, E${vr}/C${vr}, 0), 0)`,
        plan.downtimePct
      ) +
      formulaNumCell(`E${vr}`, styles.FTR_DAYS_OFF, `SUM(E2:E${ldr})`, plan.totalDaysOff) +
      formulaNumCell(
        `F${vr}`,
        styles.FTR_AVAIL,
        `IFERROR(IF(C${vr}>0, 1-(E${vr}/C${vr}), 0), 0)`,
        plan.availabilityPct
      ) +
      `</row>`
  );

  // Conditional Formatting rules (exact match to Harvey's workbook)
  const cfRules = [
    `<conditionalFormatting sqref="B2:B${ldr}"><cfRule type="expression" dxfId="0" priority="1"><formula>ISNUMBER(SEARCH("Home", B2))</formula></cfRule></conditionalFormatting>`,
    `<conditionalFormatting sqref="B2:B${ldr}"><cfRule type="expression" dxfId="1" priority="2"><formula>ISNUMBER(SEARCH("Shop", B2))</formula></cfRule></conditionalFormatting>`,
    `<conditionalFormatting sqref="B2:B${ldr}"><cfRule type="expression" dxfId="2" priority="3"><formula>ISNUMBER(SEARCH("Transit issue", B2))</formula></cfRule></conditionalFormatting>`,
    `<conditionalFormatting sqref="B2:B${ldr}"><cfRule type="expression" dxfId="3" priority="4"><formula>ISNUMBER(SEARCH("Dispatch", B2))</formula></cfRule></conditionalFormatting>`,
    `<conditionalFormatting sqref="B2:B${ldr}"><cfRule type="expression" dxfId="4" priority="5"><formula>ISNUMBER(SEARCH("Accident", B2))</formula></cfRule></conditionalFormatting>`,
    `<conditionalFormatting sqref="B2:B${ldr}"><cfRule type="expression" dxfId="5" priority="6"><formula>ISNUMBER(SEARCH("HR", B2))</formula></cfRule></conditionalFormatting>`,
    `<conditionalFormatting sqref="B2:B${ldr}"><cfRule type="expression" dxfId="6" priority="7"><formula>ISNUMBER(SEARCH("No Issue", B2))</formula></cfRule></conditionalFormatting>`,
    ...(hasDriverFault
      ? [
          `<conditionalFormatting sqref="B2:B${ldr}"><cfRule type="expression" dxfId="8" priority="8"><formula>ISNUMBER(SEARCH("Driver Fault", B2))</formula></cfRule></conditionalFormatting>`,
        ]
      : []),
    `<conditionalFormatting sqref="F2:F${ldr}"><cfRule type="cellIs" dxfId="7" priority="${hasDriverFault ? 9 : 8}" operator="greaterThanOrEqual"><formula>7</formula></cfRule></conditionalFormatting>`,
  ].join('');

  const dvList = hasDriverFault
    ? '"Home,Shop/truck issue,Transit issue,Dispatch/broker fault,Accident,HR / No driver,Driver Fault,No Issue / Active"'
    : '"Home,Shop/truck issue,Transit issue,Dispatch/broker fault,Accident,HR / No driver,No Issue / Active"';

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheetPr><pageSetUpPr/></sheetPr>` +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultColWidth="12.63" defaultRowHeight="15.75" customHeight="1"/>` +
    `<cols>` +
    `<col min="1" max="1" width="12.25" customWidth="1"/>` +
    `<col min="2" max="2" width="21.88" customWidth="1"/>` +
    `<col min="3" max="3" width="58" customWidth="1"/>` +
    `<col min="4" max="4" width="24" customWidth="1"/>` +
    `<col min="5" max="5" width="12.25" customWidth="1"/>` +
    `<col min="6" max="6" width="20.13" customWidth="1"/>` +
    `<col min="7" max="7" width="28" customWidth="1"/>` +
    `</cols>` +
    `<sheetData>${rowsXml.join('')}</sheetData>` +
    `<autoFilter ref="A1:F${ldr}"/>` +
    cfRules +
    `<dataValidations count="1"><dataValidation type="list" allowBlank="1" sqref="B2:B${Math.max(500, ldr)}"><formula1>${encodeXml(dvList)}</formula1></dataValidation></dataValidations>` +
    `<pageMargins left="0.5" right="0.5" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>` +
    `<pageSetup orientation="landscape"/>` +
    `</worksheet>`
  );
}

interface DashboardMeta {
  xml: string;
  t2HeaderRow: number;
  t2FirstRow: number;
  t2LastRow: number;
  chartAnchorCol: number;
}

function buildDashboardXml(
  plans: MonthSheetPlan[],
  styles: StyleRegistry,
  ss: SharedStrings,
  hasDriverFault: boolean
): DashboardMeta {
  const rowsXml: string[] = [];
  const lastDashCol = hasDriverFault ? 'H' : 'G';
  const lastDashColNum = hasDriverFault ? 8 : 7;

  // Row 1: DASHBOARD merged title banner
  let r1Cells = strCell('A1', styles.DASH_TITLE, 'DASHBOARD', ss);
  for (let c = 2; c <= lastDashColNum; c++) {
    r1Cells += `<c r="${numToCol(c)}1" s="${styles.DASH_TITLE}"/>`;
  }
  rowsXml.push(`<row r="1" ht="27.75" customHeight="1">${r1Cells}</row>`);

  // Row 2: spacer
  rowsXml.push(`<row r="2" ht="15.75" customHeight="1"/>`);

  // Row 3: Table 1 header
  rowsXml.push(
    `<row r="3" ht="22.5" customHeight="1">` +
      strCell('A3', styles.HDR_CENTER, 'MONTH', ss) +
      strCell('B3', styles.HDR_CENTER, 'ACTIVE TRUCKS', ss) +
      strCell('C3', styles.HDR_CENTER, 'DAYS IN MONTH', ss) +
      strCell('D3', styles.HDR_CENTER, 'TOTAL WORKING DAYS', ss) +
      strCell('E3', styles.HDR_CENTER, 'NON-WORKING DAYS', ss) +
      strCell('F3', styles.HDR_CENTER, 'DOWNTIME %', ss) +
      strCell('G3', styles.HDR_CENTER, 'AVAILABILITY %', ss) +
      `</row>`
  );

  // Table 1 data rows (4 .. 4 + plans.length - 1)
  plans.forEach((p, i) => {
    const r = 4 + i;
    const z = (i % 2) as 0 | 1;
    const sRef = quoteSheet(p.sheetName);
    const vr = p.valRow;

    rowsXml.push(
      `<row r="${r}" ht="21" customHeight="1">` +
        strCell(`A${r}`, styles.D1_MONTH[z], p.monthLabel, ss) +
        formulaNumCell(`B${r}`, styles.D1_INT[z], `IFERROR(${sRef}!A${vr}, 0)`, p.activeTrucks) +
        formulaNumCell(`C${r}`, styles.D1_INT[z], `IFERROR(${sRef}!B${vr}, 0)`, p.daysInMonthVal) +
        formulaNumCell(`D${r}`, styles.D1_THOUSAND[z], `IFERROR(${sRef}!C${vr}, 0)`, p.totalFleetDays) +
        formulaNumCell(`E${r}`, styles.D1_DEC1[z], `IFERROR(${sRef}!E${vr}, 0)`, p.totalDaysOff) +
        formulaNumCell(`F${r}`, styles.D1_PCT[z], `IFERROR(${sRef}!D${vr}, 0)`, p.downtimePct) +
        formulaNumCell(`G${r}`, styles.D1_PCT[z], `IFERROR(${sRef}!F${vr}, 0)`, p.availabilityPct) +
        `</row>`
    );
  });

  // Spacer row between Table 1 and Table 2
  const spacerRow = 4 + plans.length;
  rowsXml.push(`<row r="${spacerRow}" ht="15.75" customHeight="1"/>`);

  // Table 2 Header Row
  const t2HeaderRow = spacerRow + 1;
  rowsXml.push(
    `<row r="${t2HeaderRow}" ht="24" customHeight="1">` +
      strCell(`A${t2HeaderRow}`, styles.T2_HDR_LEFT, 'MONTH', ss) +
      strCell(`B${t2HeaderRow}`, styles.T2_HDR_CENTER, 'Home Time', ss) +
      strCell(`C${t2HeaderRow}`, styles.T2_HDR_CENTER, 'Shop / Truck Issue', ss) +
      strCell(`D${t2HeaderRow}`, styles.T2_HDR_CENTER, 'Transit / ELD / Weather', ss) +
      strCell(`E${t2HeaderRow}`, styles.T2_HDR_CENTER, 'Dispatch / Broker Fault', ss) +
      strCell(`F${t2HeaderRow}`, styles.T2_HDR_CENTER, 'Accident', ss) +
      strCell(`G${t2HeaderRow}`, styles.T2_HDR_CENTER, 'HR / No Driver', ss) +
      (hasDriverFault ? strCell(`H${t2HeaderRow}`, styles.T2_HDR_CENTER, 'Driver Fault', ss) : '') +
      `</row>`
  );

  // Table 2 Data Rows (SUMIF by category across each monthly sheet)
  const t2FirstRow = t2HeaderRow + 1;
  const t2LastRow = t2FirstRow + plans.length - 1;
  const totals = { home: 0, shop: 0, transit: 0, dispatch: 0, accident: 0, hr: 0, driver: 0 };

  plans.forEach((p, i) => {
    const r = t2FirstRow + i;
    const z = (i % 2) as 0 | 1;
    const sRef = quoteSheet(p.sheetName);
    const ldr = p.lastDataRow;
    const hrPattern = hasDriverFault ? '*No driver*' : '*driver*';

    totals.home = r2(totals.home + p.byCategory.home);
    totals.shop = r2(totals.shop + p.byCategory.shop);
    totals.transit = r2(totals.transit + p.byCategory.transit);
    totals.dispatch = r2(totals.dispatch + p.byCategory.dispatch);
    totals.accident = r2(totals.accident + p.byCategory.accident);
    totals.hr = r2(totals.hr + p.byCategory.hr);
    totals.driver = r2(totals.driver + p.byCategory.driver);

    rowsXml.push(
      `<row r="${r}" ht="21" customHeight="1">` +
        strCell(`A${r}`, styles.D2_MONTH[z], p.monthLabel, ss) +
        formulaNumCell(
          `B${r}`,
          styles.D2_NUM[z],
          `SUMIF(${sRef}!$B$2:$B$${ldr}, "*Home*", ${sRef}!$E$2:$E$${ldr})`,
          p.byCategory.home
        ) +
        formulaNumCell(
          `C${r}`,
          styles.D2_NUM[z],
          `SUMIF(${sRef}!$B$2:$B$${ldr}, "*Shop*", ${sRef}!$E$2:$E$${ldr})`,
          p.byCategory.shop
        ) +
        formulaNumCell(
          `D${r}`,
          styles.D2_NUM[z],
          `SUMIF(${sRef}!$B$2:$B$${ldr}, "*Transit*", ${sRef}!$E$2:$E$${ldr})`,
          p.byCategory.transit
        ) +
        formulaNumCell(
          `E${r}`,
          styles.D2_NUM[z],
          `SUMIF(${sRef}!$B$2:$B$${ldr}, "*Dispatch*", ${sRef}!$E$2:$E$${ldr})`,
          p.byCategory.dispatch
        ) +
        formulaNumCell(
          `F${r}`,
          styles.D2_NUM[z],
          `SUMIF(${sRef}!$B$2:$B$${ldr}, "*Accident*", ${sRef}!$E$2:$E$${ldr})`,
          p.byCategory.accident
        ) +
        formulaNumCell(
          `G${r}`,
          styles.D2_NUM[z],
          `SUMIF(${sRef}!$B$2:$B$${ldr}, "${hrPattern}", ${sRef}!$E$2:$E$${ldr})`,
          p.byCategory.hr
        ) +
        (hasDriverFault
          ? formulaNumCell(
              `H${r}`,
              styles.D2_NUM[z],
              `SUMIF(${sRef}!$B$2:$B$${ldr}, "*Driver Fault*", ${sRef}!$E$2:$E$${ldr})`,
              p.byCategory.driver
            )
          : '') +
        `</row>`
    );
  });

  // Table 2 Total Row
  const t2TotalRow = t2LastRow + 1;
  rowsXml.push(
    `<row r="${t2TotalRow}" ht="21.75" customHeight="1">` +
      strCell(`A${t2TotalRow}`, styles.D2_TOTAL_LBL, 'Total', ss) +
      formulaNumCell(`B${t2TotalRow}`, styles.D2_TOTAL_NUM, `SUM(B${t2FirstRow}:B${t2LastRow})`, totals.home) +
      formulaNumCell(`C${t2TotalRow}`, styles.D2_TOTAL_NUM, `SUM(C${t2FirstRow}:C${t2LastRow})`, totals.shop) +
      formulaNumCell(`D${t2TotalRow}`, styles.D2_TOTAL_NUM, `SUM(D${t2FirstRow}:D${t2LastRow})`, totals.transit) +
      formulaNumCell(`E${t2TotalRow}`, styles.D2_TOTAL_NUM, `SUM(E${t2FirstRow}:E${t2LastRow})`, totals.dispatch) +
      formulaNumCell(`F${t2TotalRow}`, styles.D2_TOTAL_NUM, `SUM(F${t2FirstRow}:F${t2LastRow})`, totals.accident) +
      formulaNumCell(`G${t2TotalRow}`, styles.D2_TOTAL_NUM, `SUM(G${t2FirstRow}:G${t2LastRow})`, totals.hr) +
      (hasDriverFault
        ? formulaNumCell(`H${t2TotalRow}`, styles.D2_TOTAL_NUM, `SUM(H${t2FirstRow}:H${t2LastRow})`, totals.driver)
        : '') +
      `</row>`
  );

  const colsXml =
    `<cols>` +
    `<col min="1" max="1" width="17.5" customWidth="1"/>` +
    `<col min="2" max="2" width="15.75" customWidth="1"/>` +
    `<col min="3" max="3" width="17.5" customWidth="1"/>` +
    `<col min="4" max="5" width="19.25" customWidth="1"/>` +
    `<col min="6" max="7" width="14" customWidth="1"/>` +
    (hasDriverFault
      ? `<col min="8" max="8" width="14" customWidth="1"/><col min="9" max="28" width="7.63" customWidth="1"/>`
      : `<col min="8" max="28" width="7.63" customWidth="1"/>`) +
    `</cols>`;

  const xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheetPr><pageSetUpPr/></sheetPr>` +
    `<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>` +
    `<sheetFormatPr defaultColWidth="12.63" defaultRowHeight="15.75" customHeight="1"/>` +
    colsXml +
    `<sheetData>${rowsXml.join('')}</sheetData>` +
    `<mergeCells count="1"><mergeCell ref="A1:${lastDashCol}1"/></mergeCells>` +
    `<printOptions/>` +
    `<pageMargins left="0.5" right="0.5" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>` +
    `<pageSetup orientation="landscape"/>` +
    `<drawing r:id="rId1"/>` +
    `</worksheet>`;

  return {
    xml,
    t2HeaderRow,
    t2FirstRow,
    t2LastRow,
    chartAnchorCol: hasDriverFault ? 9 : 8, // Column J if H used, else Column I (exact match!)
  };
}

// ───────────────────────── Embedded Clustered Column Chart XML ─────────────────────────

function buildChartXml(
  plans: MonthSheetPlan[],
  meta: DashboardMeta,
  hasDriverFault: boolean
): string {
  const firstShort = plans[0]?.shortLabel ?? '';
  const lastShort = plans[plans.length - 1]?.shortLabel ?? '';
  const titleText =
    plans.length > 1
      ? `Days Off by Reason Across Months (${firstShort} – ${lastShort})`
      : `Days Off by Reason (${plans[0]?.monthLabel ?? ''})`;

  const seriesSpecs: Array<{
    col: string;
    name: string;
    hex: string;
    vals: number[];
  }> = [
    {
      col: 'B',
      name: 'Home Time',
      hex: '4285F4',
      vals: plans.map((p) => p.byCategory.home),
    },
    {
      col: 'C',
      name: 'Shop / Truck Issue',
      hex: 'EA4335',
      vals: plans.map((p) => p.byCategory.shop),
    },
    {
      col: 'D',
      name: 'Transit / ELD / Weather',
      hex: 'FBBC04',
      vals: plans.map((p) => p.byCategory.transit),
    },
    {
      col: 'E',
      name: 'Dispatch / Broker Fault',
      hex: '34A853',
      vals: plans.map((p) => p.byCategory.dispatch),
    },
    {
      col: 'F',
      name: 'Accident',
      hex: 'FF6D01',
      vals: plans.map((p) => p.byCategory.accident),
    },
    {
      col: 'G',
      name: 'HR / No Driver',
      hex: '46BDC6',
      vals: plans.map((p) => p.byCategory.hr),
    },
  ];

  if (hasDriverFault) {
    seriesSpecs.push({
      col: 'H',
      name: 'Driver Fault',
      hex: '0284C7',
      vals: plans.map((p) => p.byCategory.driver),
    });
  }

  const catCache =
    `<c:strCache><c:ptCount val="${plans.length}"/>` +
    plans.map((p, i) => `<c:pt idx="${i}"><c:v>${encodeXml(p.monthLabel)}</c:v></c:pt>`).join('') +
    `</c:strCache>`;

  const seriesXml = seriesSpecs
    .map((s, idx) => {
      const numCache =
        `<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${s.vals.length}"/>` +
        s.vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('') +
        `</c:numCache>`;

      return (
        `<c:ser>` +
        `<c:idx val="${idx}"/><c:order val="${idx}"/>` +
        `<c:tx><c:strRef><c:f>Dashboard!$${s.col}$${meta.t2HeaderRow}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${encodeXml(s.name)}</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
        `<c:spPr><a:solidFill><a:srgbClr val="${s.hex}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>` +
        `<c:invertIfNegative val="0"/>` +
        `<c:cat><c:strRef><c:f>Dashboard!$A$${meta.t2FirstRow}:$A$${meta.t2LastRow}</c:f>${catCache}</c:strRef></c:cat>` +
        `<c:val><c:numRef><c:f>Dashboard!$${s.col}$${meta.t2FirstRow}:$${s.col}$${meta.t2LastRow}</c:f>${numCache}</c:numRef></c:val>` +
        `</c:ser>`
      );
    })
    .join('');

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<c:date1904 val="0"/>` +
    `<c:lang val="en-US"/>` +
    `<c:roundedCorners val="0"/>` +
    `<c:chart>` +
    `<c:title>` +
    `<c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1600" b="1" i="0"><a:solidFill><a:srgbClr val="757575"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1600" b="1" i="0"><a:solidFill><a:srgbClr val="757575"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>${encodeXml(titleText)}</a:t></a:r></a:p></c:rich></c:tx>` +
    `<c:layout/>` +
    `<c:overlay val="0"/>` +
    `</c:title>` +
    `<c:autoTitleDeleted val="0"/>` +
    `<c:plotArea><c:layout/>` +
    `<c:barChart>` +
    `<c:barDir val="col"/>` +
    `<c:grouping val="clustered"/>` +
    `<c:varyColors val="0"/>` +
    seriesXml +
    `<c:dLbls><c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>` +
    `<c:gapWidth val="150"/>` +
    `<c:overlap val="0"/>` +
    `<c:axId val="1840681129"/><c:axId val="1439383605"/>` +
    `</c:barChart>` +
    `<c:catAx>` +
    `<c:axId val="1840681129"/>` +
    `<c:scaling><c:orientation val="minMax"/></c:scaling>` +
    `<c:delete val="0"/>` +
    `<c:axPos val="b"/>` +
    `<c:numFmt formatCode="General" sourceLinked="1"/>` +
    `<c:majorTickMark val="none"/>` +
    `<c:minorTickMark val="none"/>` +
    `<c:tickLblPos val="nextTo"/>` +
    `<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>` +
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000" b="0"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>` +
    `<c:crossAx val="1439383605"/>` +
    `<c:crosses val="autoZero"/>` +
    `<c:auto val="1"/>` +
    `<c:lblAlgn val="ctr"/>` +
    `<c:lblOffset val="100"/>` +
    `<c:noMultiLvlLbl val="0"/>` +
    `</c:catAx>` +
    `<c:valAx>` +
    `<c:axId val="1439383605"/>` +
    `<c:scaling><c:orientation val="minMax"/></c:scaling>` +
    `<c:delete val="0"/>` +
    `<c:axPos val="l"/>` +
    `<c:majorGridlines><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>` +
    `<c:title><c:tx><c:rich><a:bodyPr rot="-5400000" vert="horz"/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000" b="1" i="0"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1000" b="1" i="0"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:latin typeface="Arial"/></a:rPr><a:t>Days</a:t></a:r></a:p></c:rich></c:tx><c:layout/><c:overlay val="0"/></c:title>` +
    `<c:numFmt formatCode="General" sourceLinked="1"/>` +
    `<c:majorTickMark val="none"/>` +
    `<c:minorTickMark val="none"/>` +
    `<c:tickLblPos val="nextTo"/>` +
    `<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>` +
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000" b="0"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>` +
    `<c:crossAx val="1840681129"/>` +
    `<c:crosses val="autoZero"/>` +
    `<c:crossBetween val="between"/>` +
    `</c:valAx>` +
    `<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>` +
    `</c:plotArea>` +
    `<c:legend><c:legendPos val="r"/><c:layout/><c:overlay val="0"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000" b="0"><a:solidFill><a:srgbClr val="1A1A1A"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr></c:legend>` +
    `<c:plotVisOnly val="1"/>` +
    `<c:dispBlanksAs val="gap"/>` +
    `</c:chart>` +
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></a:ln></c:spPr>` +
    `</c:chartSpace>`
  );
}

function buildDrawingXml(anchorCol: number): string {
  const endCol = anchorCol + 16;
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<xdr:twoCellAnchor>` +
    `<xdr:from><xdr:col>${anchorCol}</xdr:col><xdr:colOff>190500</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>66675</xdr:rowOff></xdr:from>` +
    `<xdr:to><xdr:col>${endCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>19</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
    `<xdr:graphicFrame macro="">` +
    `<xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
    `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/></a:graphicData></a:graphic>` +
    `</xdr:graphicFrame>` +
    `<xdr:clientData/>` +
    `</xdr:twoCellAnchor>` +
    `</xdr:wsDr>`
  );
}

// ───────────────────────── Public Entry Point ─────────────────────────

export function buildGoogleSheetsOffdaysXlsx(params: {
  incidents: OffdayIncident[];
  fleet: OffdayFleetRow[];
  reasons: OffdayReason[];
  today: string;
  months?: string[];
}): Buffer {
  const reasonMap = new Map(params.reasons.map((r) => [r.id, r.name]));
  const styles = buildStylesRegistry();
  const ss = new SharedStrings();

  const { plans, hasDriverFault } = buildMonthSheetPlans({
    incidents: params.incidents,
    fleet: params.fleet,
    reasonMap,
    today: params.today,
    months: params.months,
  });

  const dashboard = buildDashboardXml(plans, styles, ss, hasDriverFault);
  const monthXmls = plans.map((p) => buildMonthSheetXml(p, styles, ss, hasDriverFault));
  const chartXml = buildChartXml(plans, dashboard, hasDriverFault);
  const drawingXml = buildDrawingXml(dashboard.chartAnchorCol);

  const totalSheets = 1 + plans.length; // Sheet 1 = Dashboard, 2..N = Months

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
    `<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>` +
    `<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>` +
    Array.from(
      { length: totalSheets },
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    ).join('') +
    `</Types>`;

  const rootRels =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const sheetEntriesXml = [
    `<sheet state="visible" name="Dashboard" sheetId="1" r:id="rId1"/>`,
    ...plans.map(
      (p, i) =>
        `<sheet state="visible" name="${encodeXml(p.sheetName)}" sheetId="${i + 2}" r:id="rId${i + 2}"/>`
    ),
  ].join('');

  const definedNamesXml = plans
    .map(
      (p, i) =>
        `<definedName hidden="1" localSheetId="${i + 1}" name="_xlnm._FilterDatabase">${encodeXml(quoteSheet(p.sheetName))}!$A$1:$F$${p.lastDataRow}</definedName>`
    )
    .join('');

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<workbookPr/>` +
    `<sheets>${sheetEntriesXml}</sheets>` +
    `<definedNames>${definedNamesXml}</definedNames>` +
    `<calcPr calcId="191029" fullCalcOnLoad="1"/>` +
    `</workbook>`;

  const wbRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    Array.from(
      { length: totalSheets },
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
    ).join('') +
    `<Relationship Id="rId${totalSheets + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${totalSheets + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>` +
    `<Relationship Id="rId${totalSheets + 3}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    `</Relationships>`;

  const sheet1RelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>` +
    `</Relationships>`;

  const drawing1RelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>` +
    `</Relationships>`;

  const zipEntries: Array<{ name: string; data: Buffer }> = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(wbRelsXml, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(styles.xml, 'utf8') },
    { name: 'xl/theme/theme1.xml', data: Buffer.from(THEME_XML, 'utf8') },
    { name: 'xl/sharedStrings.xml', data: Buffer.from(ss.toXml(), 'utf8') },
    { name: 'xl/charts/chart1.xml', data: Buffer.from(chartXml, 'utf8') },
    { name: 'xl/drawings/drawing1.xml', data: Buffer.from(drawingXml, 'utf8') },
    { name: 'xl/drawings/_rels/drawing1.xml.rels', data: Buffer.from(drawing1RelsXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(dashboard.xml, 'utf8') },
    { name: 'xl/worksheets/_rels/sheet1.xml.rels', data: Buffer.from(sheet1RelsXml, 'utf8') },
    ...monthXmls.map((xml, i) => ({
      name: `xl/worksheets/sheet${i + 2}.xml`,
      data: Buffer.from(xml, 'utf8'),
    })),
  ];

  return buildZip(zipEntries);
}
