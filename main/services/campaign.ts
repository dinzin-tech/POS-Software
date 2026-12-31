import * as crypto from 'crypto';
import ExcelJS from 'exceljs';
import {
  getDatabase,
  getSettingValue,
  localDateInTimezone,
  now,
  parseDbTimestamp,
  upsertSettings,
  withTxn,
} from '../db';
import { resolveRegionalSnapshot } from '../countries';

export interface CampaignConfig {
  id: string;
  name: string;
  is_active: boolean;
  min_amount: number;
  start_date: string;
  end_date: string;
  ended_at: string | null;
  prize_1_label: string;
  prize_2_label: string;
  prize_3_label: string;
  default_coupon_1: string;
  default_coupon_2: string;
  default_coupon_3: string;
  updated_at: string;
  currently_running: boolean;
}

export interface CampaignCouponRow {
  id: number;
  campaign_id: string;
  coupon_code: string;
  bill_id: number | null;
  order_id: number | null;
  bill_number: string | null;
  order_number: string | null;
  source: string;
  customer_id: string | null;
  customer_name: string;
  customer_phone: string;
  customer_phone_raw: string;
  bill_total: number;
  points: number;
  status: 'active' | 'disqualified' | 'won';
  prize_rank: number | null;
  whatsapp_sent: number;
  whatsapp_error: string | null;
  issued_at: string;
  synced_to_cloud: number;
  created_at: string;
}

export interface EligibleMemberSummary {
  customerPhone: string;
  customerPhoneMasked: string;
  customerName: string;
  totalVisits: number;
  totalOrderValue: number;
  totalPoints: number;
  couponCodes: string[];
  latestIssuedAt: string;
  coupons: Array<{
    couponCode: string;
    billNumber: string | null;
    orderNumber: string | null;
    source: string;
    billTotal: number;
    points: number;
    issuedAt: string;
    status: string;
    prizeRank: number | null;
  }>;
}

export interface DrawPrizeWinner {
  slot: 1 | 2 | 3;
  prizeLabel: string;
  couponCode: string;
  customerName: string;
  customerPhoneMasked: string;
  billNumber: string | null;
  billTotal: number;
  couponPoints: number;
  memberTotalPoints: number;
  memberTotalVisits: number;
  selectionMode: 'preset' | 'weighted_random';
}

export interface LiveDrawState {
  drawId: number;
  campaignId: string;
  status: 'in_progress' | 'finalized';
  excludedCoupons: string[];
  warnings: string[];
  prizes: {
    1: DrawPrizeWinner | null;
    2: DrawPrizeWinner | null;
    3: DrawPrizeWinner | null;
  };
  eligiblePool: {
    totalCoupons: number;
    totalMembers: number;
    totalPoints: number;
  };
  createdAt: string;
  updatedAt: string;
}

const DEFAULT_CAMPAIGN_ID = 'default';
const COUPON_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function resolveCampaignTimezone(): string {
  try {
    return resolveRegionalSnapshot({
      country: getSettingValue('country') ?? undefined,
      currency: getSettingValue('currency') ?? undefined,
      timezone: getSettingValue('timezone') ?? undefined,
    }).timezone;
  } catch {
    return getSettingValue('timezone') || 'Asia/Kolkata';
  }
}

/** Canonical phone key for merging multiple visits by the same customer. */
export function normalizeCampaignPhone(rawPhone: string | null | undefined): string | null {
  if (!rawPhone) return null;
  const digits = String(rawPhone).replace(/\D/g, '');
  if (digits.length < 7) return null;
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits;
}

/** Mask phone number for public YouTube Live Stream display (e.g. ******6278). */
export function maskPhoneForLiveDraw(phone: string | null | undefined): string {
  const clean = String(phone || '').replace(/\s+/g, '');
  if (!clean) return '******';
  if (clean.length <= 4) return '*'.repeat(clean.length);
  return `${'*'.repeat(Math.max(6, clean.length - 4))}${clean.slice(-4)}`;
}

function getLocalDateStr(iso?: string): string {
  const tz = resolveCampaignTimezone();
  const instant = iso ? parseDbTimestamp(iso) : new Date();
  return localDateInTimezone(Number.isNaN(instant.getTime()) ? new Date() : instant, tz);
}

/** Check whether a campaign is actively issuing coupons at the given timestamp. */
export function isCampaignCurrentlyActive(
  config: Pick<CampaignConfig, 'is_active' | 'ended_at' | 'start_date' | 'end_date'>,
  atIso?: string,
): boolean {
  if (!config.is_active || config.ended_at) return false;
  const currentDate = getLocalDateStr(atIso);
  if (config.start_date && currentDate < config.start_date) return false;
  if (config.end_date && currentDate > config.end_date) return false;
  return true;
}

function mapCampaignRow(row: any): CampaignConfig {
  const base: Omit<CampaignConfig, 'currently_running'> = {
    id: String(row?.id || DEFAULT_CAMPAIGN_ID),
    name: String(row?.name || 'Lucky Draw Campaign'),
    is_active: Boolean(row?.is_active),
    min_amount: Number.isFinite(Number(row?.min_amount)) ? Number(row.min_amount) : 699,
    start_date: String(row?.start_date || ''),
    end_date: String(row?.end_date || ''),
    ended_at: row?.ended_at ? String(row.ended_at) : null,
    prize_1_label: String(row?.prize_1_label || '1st Prize'),
    prize_2_label: String(row?.prize_2_label || '2nd Prize'),
    prize_3_label: String(row?.prize_3_label || '3rd Prize'),
    default_coupon_1: String(row?.default_coupon_1 || '').trim().toUpperCase(),
    default_coupon_2: String(row?.default_coupon_2 || '').trim().toUpperCase(),
    default_coupon_3: String(row?.default_coupon_3 || '').trim().toUpperCase(),
    updated_at: String(row?.updated_at || ''),
  };
  return {
    ...base,
    currently_running: isCampaignCurrentlyActive(base),
  };
}

/** Retrieve the stored campaign configuration (always returns a valid object). */
export function getCampaignConfig(campaignId: string = DEFAULT_CAMPAIGN_ID): CampaignConfig {
  const db = getDatabase();
  let row = db.prepare('SELECT * FROM coupon_campaigns WHERE id = ?').get(campaignId) as any;
  if (!row) {
    db.prepare(`
      INSERT OR IGNORE INTO coupon_campaigns (id) VALUES (?)
    `).run(campaignId);
    row = db.prepare('SELECT * FROM coupon_campaigns WHERE id = ?').get(campaignId) as any;
  }
  return mapCampaignRow(row);
}

/** Update local campaign configuration in SQLite. */
export function updateCampaignConfig(
  patch: Partial<Omit<CampaignConfig, 'id' | 'currently_running'>>,
  campaignId: string = DEFAULT_CAMPAIGN_ID,
): CampaignConfig {
  const db = getDatabase();
  const current = getCampaignConfig(campaignId);

  const isActive = patch.is_active !== undefined ? (patch.is_active ? 1 : 0) : (current.is_active ? 1 : 0);
  const endedAt = patch.ended_at !== undefined
    ? patch.ended_at
    : (patch.is_active === true ? null : current.ended_at);
  const minAmount = patch.min_amount !== undefined && Number.isFinite(Number(patch.min_amount))
    ? Math.max(0, Number(patch.min_amount))
    : current.min_amount;

  const updatedAt = patch.updated_at || now();

  db.prepare(`
    INSERT INTO coupon_campaigns (
      id, name, is_active, min_amount, start_date, end_date, ended_at,
      prize_1_label, prize_2_label, prize_3_label,
      default_coupon_1, default_coupon_2, default_coupon_3, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      is_active = excluded.is_active,
      min_amount = excluded.min_amount,
      start_date = excluded.start_date,
      end_date = excluded.end_date,
      ended_at = excluded.ended_at,
      prize_1_label = excluded.prize_1_label,
      prize_2_label = excluded.prize_2_label,
      prize_3_label = excluded.prize_3_label,
      default_coupon_1 = excluded.default_coupon_1,
      default_coupon_2 = excluded.default_coupon_2,
      default_coupon_3 = excluded.default_coupon_3,
      updated_at = excluded.updated_at
  `).run(
    campaignId,
    (patch.name ?? current.name).trim() || 'Lucky Draw Campaign',
    isActive,
    minAmount,
    (patch.start_date ?? current.start_date).trim(),
    (patch.end_date ?? current.end_date).trim(),
    endedAt,
    (patch.prize_1_label ?? current.prize_1_label).trim() || '1st Prize',
    (patch.prize_2_label ?? current.prize_2_label).trim() || '2nd Prize',
    (patch.prize_3_label ?? current.prize_3_label).trim() || '3rd Prize',
    (patch.default_coupon_1 ?? current.default_coupon_1).trim().toUpperCase(),
    (patch.default_coupon_2 ?? current.default_coupon_2).trim().toUpperCase(),
    (patch.default_coupon_3 ?? current.default_coupon_3).trim().toUpperCase(),
    updatedAt,
  );

  return getCampaignConfig(campaignId);
}

/** Apply remote campaign config fetched from production website admin panel. */
export function applyRemoteCampaignConfig(remote: Record<string, unknown> | null | undefined): CampaignConfig | null {
  if (!remote || typeof remote !== 'object') return null;
  const campaignId = typeof remote.id === 'string' && remote.id.trim() ? remote.id.trim() : DEFAULT_CAMPAIGN_ID;
  const hasEndedAt = Object.prototype.hasOwnProperty.call(remote, 'ended_at');
  return updateCampaignConfig({
    ...(remote.name !== undefined ? { name: String(remote.name) } : {}),
    ...(remote.is_active !== undefined ? { is_active: Boolean(remote.is_active) } : {}),
    ...(remote.min_amount !== undefined ? { min_amount: Number(remote.min_amount) } : {}),
    ...(remote.start_date !== undefined ? { start_date: String(remote.start_date || '') } : {}),
    ...(remote.end_date !== undefined ? { end_date: String(remote.end_date || '') } : {}),
    ...(hasEndedAt ? { ended_at: remote.ended_at ? String(remote.ended_at) : null } : {}),
    ...(remote.prize_1_label !== undefined ? { prize_1_label: String(remote.prize_1_label || '1st Prize') } : {}),
    ...(remote.prize_2_label !== undefined ? { prize_2_label: String(remote.prize_2_label || '2nd Prize') } : {}),
    ...(remote.prize_3_label !== undefined ? { prize_3_label: String(remote.prize_3_label || '3rd Prize') } : {}),
    ...(remote.default_coupon_1 !== undefined ? { default_coupon_1: String(remote.default_coupon_1 || '') } : {}),
    ...(remote.default_coupon_2 !== undefined ? { default_coupon_2: String(remote.default_coupon_2 || '') } : {}),
    ...(remote.default_coupon_3 !== undefined ? { default_coupon_3: String(remote.default_coupon_3 || '') } : {}),
    ...(remote.updated_at !== undefined ? { updated_at: String(remote.updated_at) } : {}),
  }, campaignId);
}

/** Generate a unique FS-XXXXXX coupon code. */
export function generateCouponCode(db: ReturnType<typeof getDatabase> = getDatabase()): string {
  const checkStmt = db.prepare('SELECT 1 FROM campaign_coupons WHERE coupon_code = ?');
  for (let attempt = 0; attempt < 30; attempt++) {
    let suffix = '';
    for (let i = 0; i < 6; i++) {
      suffix += COUPON_ALPHABET[crypto.randomInt(0, COUPON_ALPHABET.length)];
    }
    const candidate = `FS-${suffix}`;
    if (!checkStmt.get(candidate)) {
      return candidate;
    }
  }
  throw new Error('Failed to generate unique coupon code');
}

export interface IssueCouponParams {
  billId: number;
  orderId: number;
  billNumber?: string | null;
  orderNumber?: string | null;
  source?: 'pos' | 'website' | string;
  customerId?: string | number | null;
  customerName?: string | null;
  customerPhone?: string | null;
  billTotal: number;
  issuedAt?: string;
  preassignedCouponCode?: string | null;
  campaignId?: string;
}

/**
 * Idempotently issue 1 coupon per eligible paid bill.
 * Requirements:
 * - Campaign is active and current date is within [start_date, end_date]
 * - Customer phone number is present and valid (walk-ins without phone are NOT eligible)
 * - Final payable bill total >= min_amount
 * - 1 point per ₹1 of bill total
 */
export function issueCouponForBill(params: IssueCouponParams): CampaignCouponRow | null {
  const db = getDatabase();
  const campaignId = params.campaignId || DEFAULT_CAMPAIGN_ID;

  // Idempotent return if this bill already has a coupon.
  const existing = db.prepare('SELECT * FROM campaign_coupons WHERE bill_id = ?').get(params.billId) as CampaignCouponRow | undefined;
  if (existing) {
    return existing;
  }

  const config = getCampaignConfig(campaignId);
  const issuedAt = params.issuedAt || now();

  // Preserve preassigned website coupon if it was already issued by production server while campaign was active,
  // otherwise require local campaign active check.
  const normalizedPreassigned = params.preassignedCouponCode
    ? String(params.preassignedCouponCode).trim().toUpperCase()
    : '';
  const hasValidPreassigned = /^FS-[A-Z0-9]{6}$/.test(normalizedPreassigned);

  if (!hasValidPreassigned && !isCampaignCurrentlyActive(config, issuedAt)) {
    return null;
  }

  const canonicalPhone = normalizeCampaignPhone(params.customerPhone);
  if (!canonicalPhone) {
    // Walk-in customers without phone number are not eligible.
    return null;
  }

  const billTotal = Number(params.billTotal || 0);
  if (!Number.isFinite(billTotal) || billTotal < config.min_amount) {
    return null;
  }

  const points = Math.max(1, Math.floor(billTotal));
  const customerName = String(params.customerName || '').trim() || 'Valued Customer';
  const rawPhone = String(params.customerPhone || '').trim();

  let couponCode = hasValidPreassigned ? normalizedPreassigned : generateCouponCode(db);
  if (hasValidPreassigned) {
    const conflict = db.prepare('SELECT 1 FROM campaign_coupons WHERE coupon_code = ?').get(couponCode);
    if (conflict) {
      couponCode = generateCouponCode(db);
    }
  }

  const insertResult = db.prepare(`
    INSERT INTO campaign_coupons (
      campaign_id, coupon_code, bill_id, order_id, bill_number, order_number,
      source, customer_id, customer_name, customer_phone, customer_phone_raw,
      bill_total, points, status, issued_at, synced_to_cloud, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, ?)
  `).run(
    campaignId,
    couponCode,
    params.billId,
    params.orderId,
    params.billNumber || null,
    params.orderNumber || null,
    params.source || 'pos',
    params.customerId !== undefined && params.customerId !== null ? String(params.customerId) : null,
    customerName,
    canonicalPhone,
    rawPhone,
    billTotal,
    points,
    issuedAt,
    now(),
  );

  return db.prepare('SELECT * FROM campaign_coupons WHERE id = ?').get(insertResult.lastInsertRowid) as CampaignCouponRow;
}

/** Look up coupon attached to a bill, if any. */
export function getCouponForBill(billId: number | string): CampaignCouponRow | null {
  const numericId = Number(billId);
  if (!Number.isFinite(numericId) || numericId <= 0) return null;
  const row = getDatabase().prepare('SELECT * FROM campaign_coupons WHERE bill_id = ?').get(numericId) as CampaignCouponRow | undefined;
  return row || null;
}

/** Mark WhatsApp delivery state for a coupon row. */
export function markCouponWhatsAppSent(couponCode: string, ok: boolean, error?: string | null): void {
  getDatabase().prepare(`
    UPDATE campaign_coupons
    SET whatsapp_sent = ?, whatsapp_error = ?
    WHERE coupon_code = ?
  `).run(ok ? 1 : 0, ok ? null : (error || null), couponCode);
}

/** Return coupons matching campaign dates. */
export function listCampaignCoupons(opts?: {
  campaignId?: string;
  search?: string;
  respectCampaignDates?: boolean;
}): CampaignCouponRow[] {
  const db = getDatabase();
  const campaignId = opts?.campaignId || DEFAULT_CAMPAIGN_ID;
  const config = getCampaignConfig(campaignId);
  const rows = db.prepare(`
    SELECT * FROM campaign_coupons
    WHERE campaign_id = ?
    ORDER BY issued_at DESC, id DESC
  `).all(campaignId) as CampaignCouponRow[];

  const respectDates = opts?.respectCampaignDates !== false;
  const filtered = rows.filter((row) => {
    if (respectDates && (config.start_date || config.end_date)) {
      const localDay = getLocalDateStr(row.issued_at);
      if (config.start_date && localDay < config.start_date) return false;
      if (config.end_date && localDay > config.end_date) return false;
    }
    if (opts?.search) {
      const q = opts.search.trim().toLowerCase();
      if (q) {
        const hay = `${row.coupon_code} ${row.customer_name} ${row.customer_phone} ${row.bill_number || ''} ${row.order_number || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
    }
    return true;
  });

  return filtered;
}

/** Aggregate eligible members (1 row per customer phone number). */
export function getEligibleMembers(opts?: {
  campaignId?: string;
  search?: string;
}): EligibleMemberSummary[] {
  const coupons = listCampaignCoupons({
    campaignId: opts?.campaignId,
    respectCampaignDates: true,
  });

  const byPhone = new Map<string, EligibleMemberSummary>();
  for (const c of coupons) {
    const existing = byPhone.get(c.customer_phone);
    const couponEntry = {
      couponCode: c.coupon_code,
      billNumber: c.bill_number,
      orderNumber: c.order_number,
      source: c.source,
      billTotal: Number(c.bill_total) || 0,
      points: Number(c.points) || 0,
      issuedAt: c.issued_at,
      status: c.status,
      prizeRank: c.prize_rank,
    };

    if (!existing) {
      byPhone.set(c.customer_phone, {
        customerPhone: c.customer_phone,
        customerPhoneMasked: maskPhoneForLiveDraw(c.customer_phone),
        customerName: c.customer_name || 'Valued Customer',
        totalVisits: 1,
        totalOrderValue: Number(c.bill_total) || 0,
        totalPoints: Number(c.points) || 0,
        couponCodes: [c.coupon_code],
        latestIssuedAt: c.issued_at,
        coupons: [couponEntry],
      });
    } else {
      existing.totalVisits += 1;
      existing.totalOrderValue = Number((existing.totalOrderValue + (Number(c.bill_total) || 0)).toFixed(2));
      existing.totalPoints += Number(c.points) || 0;
      existing.couponCodes.push(c.coupon_code);
      existing.coupons.push(couponEntry);
      if (c.issued_at > existing.latestIssuedAt) {
        existing.latestIssuedAt = c.issued_at;
        if (c.customer_name && c.customer_name !== 'Valued Customer') {
          existing.customerName = c.customer_name;
        }
      }
    }
  }

  let members = Array.from(byPhone.values()).sort((a, b) => b.totalPoints - a.totalPoints || b.totalOrderValue - a.totalOrderValue);

  if (opts?.search) {
    const q = opts.search.trim().toLowerCase();
    if (q) {
      members = members.filter((m) => {
        const hay = `${m.customerName} ${m.customerPhone} ${m.couponCodes.join(' ')}`.toLowerCase();
        return hay.includes(q);
      });
    }
  }

  return members;
}

function neutralizeCsvCell(value: unknown): string {
  const str = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/** Export aggregated eligible members as RFC-4180 CSV with formula neutralization. */
export function buildEligibleMembersCsv(members: EligibleMemberSummary[]): string {
  const headers = [
    'Customer Name',
    'Phone Number',
    'Total Visits',
    'Total Order Value',
    'Total Points',
    'Coupon Codes',
    'Latest Eligible Bill',
  ];
  const lines = [headers.map(neutralizeCsvCell).join(',')];
  for (const m of members) {
    lines.push([
      m.customerName,
      m.customerPhone,
      m.totalVisits,
      m.totalOrderValue.toFixed(2),
      m.totalPoints,
      m.couponCodes.join(' | '),
      m.latestIssuedAt,
    ].map(neutralizeCsvCell).join(','));
  }
  return lines.join('\r\n');
}

/** Export aggregated eligible members as an Excel (.xlsx) workbook buffer. */
export async function buildEligibleMembersXlsx(members: EligibleMemberSummary[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'FloCafe POS';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Eligible Coupon Members');
  sheet.columns = [
    { header: 'Customer Name', key: 'customerName', width: 26 },
    { header: 'Phone Number', key: 'customerPhone', width: 18 },
    { header: 'Total Visits', key: 'totalVisits', width: 14 },
    { header: 'Total Order Value (INR)', key: 'totalOrderValue', width: 22 },
    { header: 'Total Points', key: 'totalPoints', width: 16 },
    { header: 'Coupon Codes', key: 'couponCodes', width: 42 },
    { header: 'Latest Eligible Bill', key: 'latestIssuedAt', width: 24 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1E293B' },
  };

  for (const m of members) {
    sheet.addRow({
      customerName: m.customerName,
      customerPhone: m.customerPhone,
      totalVisits: m.totalVisits,
      totalOrderValue: Number(m.totalOrderValue.toFixed(2)),
      totalPoints: m.totalPoints,
      couponCodes: m.couponCodes.join(', '),
      latestIssuedAt: m.latestIssuedAt,
    });
  }

  const out = await workbook.xlsx.writeBuffer();
  return Buffer.from(out);
}

/** Pick one coupon from pool using weighted random selection by points (1 pt per ₹1). */
export function pickWeightedCoupon(pool: CampaignCouponRow[]): CampaignCouponRow | null {
  if (pool.length === 0) return null;
  let totalWeight = 0;
  const weights = pool.map((c) => {
    const w = Math.max(1, Math.floor(Number(c.points) || Number(c.bill_total) || 1));
    totalWeight += w;
    return w;
  });
  if (totalWeight <= 0) return pool[0];

  const target = crypto.randomInt(0, totalWeight);
  let cumulative = 0;
  for (let i = 0; i < pool.length; i++) {
    cumulative += weights[i];
    if (target < cumulative) {
      return pool[i];
    }
  }
  return pool[pool.length - 1];
}

function buildDrawPrizeWinner(
  slot: 1 | 2 | 3,
  coupon: CampaignCouponRow | undefined,
  config: CampaignConfig,
  membersByPhone: Map<string, EligibleMemberSummary>,
  selectionMode: 'preset' | 'weighted_random',
): DrawPrizeWinner | null {
  if (!coupon) return null;
  const member = membersByPhone.get(coupon.customer_phone);
  const prizeLabel = slot === 1 ? config.prize_1_label : slot === 2 ? config.prize_2_label : config.prize_3_label;
  return {
    slot,
    prizeLabel,
    couponCode: coupon.coupon_code,
    customerName: member?.customerName || coupon.customer_name || 'Valued Customer',
    customerPhoneMasked: maskPhoneForLiveDraw(coupon.customer_phone),
    billNumber: coupon.bill_number,
    billTotal: Number(coupon.bill_total) || 0,
    couponPoints: Number(coupon.points) || 0,
    memberTotalPoints: member?.totalPoints || Number(coupon.points) || 0,
    memberTotalVisits: member?.totalVisits || 1,
    selectionMode,
  };
}

function hydrateLiveDraw(drawRow: any, warnings: string[] = []): LiveDrawState {
  const campaignId = String(drawRow.campaign_id || DEFAULT_CAMPAIGN_ID);
  const config = getCampaignConfig(campaignId);
  const allCoupons = listCampaignCoupons({ campaignId, respectCampaignDates: true });
  const couponByCode = new Map(allCoupons.map((c) => [c.coupon_code.toUpperCase(), c]));
  const members = getEligibleMembers({ campaignId });
  const membersByPhone = new Map(members.map((m) => [m.customerPhone, m]));

  let excludedCoupons: string[] = [];
  try {
    const parsed = JSON.parse(String(drawRow.excluded_coupons || '[]'));
    if (Array.isArray(parsed)) excludedCoupons = parsed.map((s) => String(s));
  } catch {
    excludedCoupons = [];
  }

  const p1Code = drawRow.prize_1_coupon ? String(drawRow.prize_1_coupon).toUpperCase() : null;
  const p2Code = drawRow.prize_2_coupon ? String(drawRow.prize_2_coupon).toUpperCase() : null;
  const p3Code = drawRow.prize_3_coupon ? String(drawRow.prize_3_coupon).toUpperCase() : null;

  const p1Mode = p1Code && config.default_coupon_1 === p1Code ? 'preset' : 'weighted_random';
  const p2Mode = p2Code && config.default_coupon_2 === p2Code ? 'preset' : 'weighted_random';
  const p3Mode = p3Code && config.default_coupon_3 === p3Code ? 'preset' : 'weighted_random';

  const activePool = allCoupons.filter((c) => c.status !== 'disqualified');
  const totalPoints = activePool.reduce((sum, c) => sum + (Number(c.points) || 0), 0);
  const activePhones = new Set(activePool.map((c) => c.customer_phone));

  return {
    drawId: Number(drawRow.id),
    campaignId,
    status: drawRow.status === 'finalized' ? 'finalized' : 'in_progress',
    excludedCoupons,
    warnings,
    prizes: {
      1: p1Code ? buildDrawPrizeWinner(1, couponByCode.get(p1Code), config, membersByPhone, p1Mode) : null,
      2: p2Code ? buildDrawPrizeWinner(2, couponByCode.get(p2Code), config, membersByPhone, p2Mode) : null,
      3: p3Code ? buildDrawPrizeWinner(3, couponByCode.get(p3Code), config, membersByPhone, p3Mode) : null,
    },
    eligiblePool: {
      totalCoupons: activePool.length,
      totalMembers: activePhones.size,
      totalPoints,
    },
    createdAt: String(drawRow.created_at || ''),
    updatedAt: String(drawRow.updated_at || ''),
  };
}

/** Get the most recent live draw session, if any. */
export function getLatestDraw(campaignId: string = DEFAULT_CAMPAIGN_ID): LiveDrawState | null {
  const db = getDatabase();
  const row = db.prepare(`
    SELECT * FROM campaign_draws
    WHERE campaign_id = ?
    ORDER BY id DESC
    LIMIT 1
  `).get(campaignId) as any;
  if (!row) return null;
  return hydrateLiveDraw(row);
}

/** Run automatic weighted draw for 1st, 2nd, and 3rd prize, honoring any preset default coupons from admin panel. */
export function runLiveDraw(opts?: { campaignId?: string; drawnByUserId?: string | null }): LiveDrawState {
  const db = getDatabase();
  const campaignId = opts?.campaignId || DEFAULT_CAMPAIGN_ID;
  const config = getCampaignConfig(campaignId);
  const allCoupons = listCampaignCoupons({ campaignId, respectCampaignDates: true });
  const activeCoupons = allCoupons.filter((c) => c.status !== 'disqualified');

  if (activeCoupons.length === 0) {
    throw Object.assign(new Error('No eligible coupons found for this campaign.'), { statusCode: 400 });
  }

  const couponByCode = new Map(activeCoupons.map((c) => [c.coupon_code.toUpperCase(), c]));
  const usedCoupons = new Set<string>();
  const usedPhones = new Set<string>();
  const warnings: string[] = [];
  const selected: Record<1 | 2 | 3, CampaignCouponRow | null> = { 1: null, 2: null, 3: null };

  // 1. Honor preset default coupons from production Admin Panel first.
  const presets: Record<1 | 2 | 3, string> = {
    1: config.default_coupon_1,
    2: config.default_coupon_2,
    3: config.default_coupon_3,
  };

  for (const slot of [1, 2, 3] as const) {
    const presetCode = presets[slot];
    if (!presetCode) continue;
    const matched = couponByCode.get(presetCode.toUpperCase());
    if (!matched) {
      warnings.push(`Preset coupon "${presetCode}" for ${slot === 1 ? '1st' : slot === 2 ? '2nd' : '3rd'} prize was not found in active campaign coupons; selected automatically instead.`);
      continue;
    }
    if (usedCoupons.has(matched.coupon_code) || usedPhones.has(matched.customer_phone)) {
      warnings.push(`Preset coupon "${presetCode}" belongs to a customer already selected for another prize; selected automatically instead.`);
      continue;
    }
    selected[slot] = matched;
    usedCoupons.add(matched.coupon_code);
    usedPhones.add(matched.customer_phone);
  }

  // 2. Fill remaining prize slots using weighted random draw (1 pt per ₹1),
  // guaranteeing the same coupon/person cannot win two prizes.
  for (const slot of [1, 2, 3] as const) {
    if (selected[slot]) continue;
    const remainingPool = activeCoupons.filter(
      (c) => !usedCoupons.has(c.coupon_code) && !usedPhones.has(c.customer_phone),
    );
    const picked = pickWeightedCoupon(remainingPool);
    if (picked) {
      selected[slot] = picked;
      usedCoupons.add(picked.coupon_code);
      usedPhones.add(picked.customer_phone);
    }
  }

  const ts = now();
  const drawRow = withTxn(() => {
    const insert = db.prepare(`
      INSERT INTO campaign_draws (
        campaign_id, prize_1_coupon, prize_2_coupon, prize_3_coupon,
        excluded_coupons, status, drawn_by_user_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, '[]', 'in_progress', ?, ?, ?)
    `).run(
      campaignId,
      selected[1]?.coupon_code || null,
      selected[2]?.coupon_code || null,
      selected[3]?.coupon_code || null,
      opts?.drawnByUserId || null,
      ts,
      ts,
    );
    return db.prepare('SELECT * FROM campaign_draws WHERE id = ?').get(insert.lastInsertRowid) as any;
  });

  return hydrateLiveDraw(drawRow, warnings);
}

/**
 * Retry only the specified prize slot (1, 2, or 3).
 * Excludes the skipped coupon from future retries in this draw session and leaves the other prizes unchanged.
 */
export function retryDrawSlot(opts: {
  drawId: number;
  slot: 1 | 2 | 3;
  drawnByUserId?: string | null;
}): LiveDrawState {
  const db = getDatabase();
  const drawRow = db.prepare('SELECT * FROM campaign_draws WHERE id = ?').get(opts.drawId) as any;
  if (!drawRow) {
    throw Object.assign(new Error('Draw session not found.'), { statusCode: 404 });
  }

  const campaignId = String(drawRow.campaign_id || DEFAULT_CAMPAIGN_ID);
  const allCoupons = listCampaignCoupons({ campaignId, respectCampaignDates: true });
  const couponByCode = new Map(allCoupons.map((c) => [c.coupon_code.toUpperCase(), c]));

  let excluded: string[] = [];
  try {
    const parsed = JSON.parse(String(drawRow.excluded_coupons || '[]'));
    if (Array.isArray(parsed)) excluded = parsed.map((s) => String(s).toUpperCase());
  } catch {
    excluded = [];
  }

  const slotColumn = opts.slot === 1 ? 'prize_1_coupon' : opts.slot === 2 ? 'prize_2_coupon' : 'prize_3_coupon';
  const currentCode = drawRow[slotColumn] ? String(drawRow[slotColumn]).toUpperCase() : null;
  if (currentCode && !excluded.includes(currentCode)) {
    excluded.push(currentCode);
  }

  const otherWinningCodes = new Set<string>();
  const otherWinningPhones = new Set<string>();
  for (const s of [1, 2, 3] as const) {
    if (s === opts.slot) continue;
    const col = s === 1 ? 'prize_1_coupon' : s === 2 ? 'prize_2_coupon' : 'prize_3_coupon';
    const code = drawRow[col] ? String(drawRow[col]).toUpperCase() : null;
    if (code) {
      otherWinningCodes.add(code);
      const matched = couponByCode.get(code);
      if (matched) otherWinningPhones.add(matched.customer_phone);
    }
  }

  const excludedSet = new Set(excluded);
  const eligiblePool = allCoupons.filter((c) =>
    c.status !== 'disqualified'
    && !excludedSet.has(c.coupon_code.toUpperCase())
    && !otherWinningCodes.has(c.coupon_code.toUpperCase())
    && !otherWinningPhones.has(c.customer_phone),
  );

  const replacement = pickWeightedCoupon(eligiblePool);
  if (!replacement) {
    throw Object.assign(
      new Error('No more eligible coupons remaining to retry this prize.'),
      { statusCode: 400 },
    );
  }

  const ts = now();
  db.prepare(`
    UPDATE campaign_draws
    SET ${slotColumn} = ?, excluded_coupons = ?, status = 'in_progress', updated_at = ?
    WHERE id = ?
  `).run(replacement.coupon_code, JSON.stringify(excluded), ts, opts.drawId);

  const updated = db.prepare('SELECT * FROM campaign_draws WHERE id = ?').get(opts.drawId) as any;
  return hydrateLiveDraw(updated);
}

/** Finalize a draw session and mark winning coupons in campaign_coupons. */
export function finalizeLiveDraw(drawId: number): LiveDrawState {
  const db = getDatabase();
  const drawRow = db.prepare('SELECT * FROM campaign_draws WHERE id = ?').get(drawId) as any;
  if (!drawRow) {
    throw Object.assign(new Error('Draw session not found.'), { statusCode: 404 });
  }

  const ts = now();
  withTxn(() => {
    db.prepare(`UPDATE campaign_coupons SET status = 'active', prize_rank = NULL, synced_to_cloud = 0 WHERE campaign_id = ? AND status = 'won'`).run(drawRow.campaign_id);
    for (const [slot, col] of [[1, 'prize_1_coupon'], [2, 'prize_2_coupon'], [3, 'prize_3_coupon']] as const) {
      const code = drawRow[col];
      if (code) {
        db.prepare(`UPDATE campaign_coupons SET status = 'won', prize_rank = ?, synced_to_cloud = 0 WHERE coupon_code = ?`).run(slot, code);
      }
    }
    db.prepare(`UPDATE campaign_draws SET status = 'finalized', updated_at = ? WHERE id = ?`).run(ts, drawId);
  });

  const updated = db.prepare('SELECT * FROM campaign_draws WHERE id = ?').get(drawId) as any;
  return hydrateLiveDraw(updated);
}

/** Clear active draw state to prepare for a fresh run. */
export function resetLiveDraw(campaignId: string = DEFAULT_CAMPAIGN_ID): void {
  const db = getDatabase();
  db.prepare(`DELETE FROM campaign_draws WHERE campaign_id = ? AND status = 'in_progress'`).run(campaignId);
}

function resolveProductionSyncEndpoint(): { syncUrl: string; apiKey: string } | null {
  const rawUrl = (getSettingValue('live_sync_url') || '').trim();
  const apiKey = (getSettingValue('live_sync_key') || '').trim();
  if (!rawUrl || !apiKey) return null;
  let syncUrl = rawUrl;
  if (syncUrl.endsWith('/')) syncUrl += 'sync.php';
  else if (!syncUrl.endsWith('.php')) syncUrl += '/sync.php';
  return { syncUrl, apiKey };
}

/** Fetch campaign config + preset default coupons from production website admin panel. */
export async function syncCampaignFromProduction(): Promise<{ ok: boolean; config: CampaignConfig; error?: string }> {
  const local = getCampaignConfig();
  const endpoint = resolveProductionSyncEndpoint();
  if (!endpoint) {
    return { ok: false, config: local, error: 'Live sync URL or API key not configured' };
  }

  try {
    const fetchUrl = endpoint.syncUrl.includes('?')
      ? `${endpoint.syncUrl}&action=get_campaign_config`
      : `${endpoint.syncUrl}?action=get_campaign_config`;

    const res = await fetch(fetchUrl, {
      method: 'GET',
      headers: {
        'X-API-Key': endpoint.apiKey,
        'Authorization': `Bearer ${endpoint.apiKey}`,
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      return { ok: false, config: local, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as { ok?: boolean; campaign_config?: Record<string, unknown> };
    if (data?.ok && data.campaign_config) {
      const updated = applyRemoteCampaignConfig(data.campaign_config) || local;
      return { ok: true, config: updated };
    }
    return { ok: false, config: local, error: 'No campaign config returned by server' };
  } catch (err: unknown) {
    return { ok: false, config: local, error: (err as Error)?.message || 'Failed to sync campaign config' };
  }
}

/**
 * Incrementally push unsynced coupons and draw updates to production server in small batches.
 * Keeps shared-host bandwidth minimal (~250 bytes/bill) even on 90-day / 18,000+ coupon campaigns.
 */
export async function pushCampaignCouponsToProduction(opts?: {
  forceAll?: boolean;
}): Promise<{ ok: boolean; pushedCount: number; config?: CampaignConfig; error?: string }> {
  const local = getCampaignConfig();
  const endpoint = resolveProductionSyncEndpoint();
  if (!endpoint) {
    return { ok: false, pushedCount: 0, config: local, error: 'Live sync URL or API key not configured' };
  }

  const db = getDatabase();
  const coupons = opts?.forceAll
    ? (db.prepare(`SELECT * FROM campaign_coupons WHERE campaign_id = ? ORDER BY issued_at ASC, id ASC`).all(DEFAULT_CAMPAIGN_ID) as CampaignCouponRow[])
    : (db.prepare(`SELECT * FROM campaign_coupons WHERE campaign_id = ? AND synced_to_cloud = 0 ORDER BY issued_at ASC, id ASC`).all(DEFAULT_CAMPAIGN_ID) as CampaignCouponRow[]);

  const latestDraw = getLatestDraw(DEFAULT_CAMPAIGN_ID);
  const drawSig = latestDraw
    ? `${latestDraw.drawId}:${latestDraw.status}:${latestDraw.updatedAt}:${latestDraw.prizes[1]?.couponCode || ''}:${latestDraw.prizes[2]?.couponCode || ''}:${latestDraw.prizes[3]?.couponCode || ''}`
    : '';
  const lastDrawSig = getSettingValue('campaign_last_synced_draw_sig') || '';
  const drawChanged = Boolean(latestDraw && (opts?.forceAll || drawSig !== lastDrawSig));

  if (coupons.length === 0 && !drawChanged) {
    return { ok: true, pushedCount: 0, config: local };
  }

  const pushUrl = endpoint.syncUrl.includes('?')
    ? `${endpoint.syncUrl}&action=sync_campaign_coupons`
    : `${endpoint.syncUrl}?action=sync_campaign_coupons`;

  const BATCH_SIZE = 200;
  const batches: CampaignCouponRow[][] = [];
  for (let i = 0; i < coupons.length; i += BATCH_SIZE) {
    batches.push(coupons.slice(i, i + BATCH_SIZE));
  }
  if (batches.length === 0) {
    batches.push([]);
  }

  let pushedCount = 0;
  let updatedConfig: CampaignConfig = local;
  const markSyncedStmt = db.prepare('UPDATE campaign_coupons SET synced_to_cloud = 1 WHERE id = ?');

  try {
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      const includeDraw = drawChanged && i === batches.length - 1;

      const res = await fetch(pushUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': endpoint.apiKey,
          'Authorization': `Bearer ${endpoint.apiKey}`,
        },
        body: JSON.stringify({
          api_key: endpoint.apiKey,
          coupons: batch.map((c) => ({
            coupon_code: c.coupon_code,
            bill_number: c.bill_number,
            order_number: c.order_number,
            source: c.source,
            customer_name: c.customer_name,
            customer_phone: c.customer_phone,
            bill_total: c.bill_total,
            points: c.points,
            status: c.status,
            prize_rank: c.prize_rank,
            issued_at: c.issued_at,
          })),
          ...(includeDraw ? { latest_draw: latestDraw } : {}),
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!res.ok) {
        return { ok: false, pushedCount, config: updatedConfig, error: `HTTP ${res.status}` };
      }

      const data = (await res.json()) as {
        ok?: boolean;
        campaign_config?: Record<string, unknown>;
      };

      if (!data?.ok) {
        return { ok: false, pushedCount, config: updatedConfig, error: 'Sync rejected by server' };
      }

      if (batch.length > 0) {
        withTxn(() => {
          for (const row of batch) {
            markSyncedStmt.run(row.id);
          }
        });
        pushedCount += batch.length;
      }

      if (includeDraw && drawSig) {
        upsertSettings({ campaign_last_synced_draw_sig: drawSig });
      }

      if (data.campaign_config) {
        updatedConfig = applyRemoteCampaignConfig(data.campaign_config) || updatedConfig;
      }
    }

    return { ok: true, pushedCount, config: updatedConfig };
  } catch (err: unknown) {
    return { ok: false, pushedCount, config: updatedConfig, error: (err as Error)?.message || 'Sync error' };
  }
}
