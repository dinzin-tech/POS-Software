import { getDatabase, getSettingValue, now, upsertSettings } from '../db';
import { getCouponForBill, markCouponWhatsAppSent } from './campaign';
import * as whatsapp from './whatsapp';
import { parsePhoneE164 } from '../lib/phone';

export interface WhatyPieConfig {
  enabled: boolean;
  provider: 'whatypie' | 'baileys';
  apiUrl: string;
  apiKey: string;
  senderPhone: string;
  sendOnBill: boolean;
  sendOnOrderStatus: boolean;
  templateOrderStatus: string;
  templateBill: string;
  templateCoupon: string;
}

export interface TemplateVariableContext {
  businessName?: string;
  orderNumber?: string;
  billNumber?: string;
  totalAmount?: string;
  currency?: string;
  currencySymbol?: string;
  customerName?: string;
  stageLabel?: string;
  orderType?: string;
  itemsSummary?: string;
  paymentStatus?: string;
  receiptUrl?: string;
  storePhone?: string;
}

export interface SendWhatyPieParams {
  phone: string;
  message: string;
  messageType?: 'text' | 'template' | 'document';
  templateName?: string;
  languageCode?: string;
  templateVariables?: unknown[];
  templateContext?: TemplateVariableContext;
  mediaUrl?: string;
  billId?: number | null;
  customerId?: string | number | null;
  userId?: string | null;
  kind?: 'bill_receipt' | 'manual_reply' | 'auto_followup' | 'z_report';
}

export interface SendWhatyPieResult {
  ok: boolean;
  messageId?: number;
  externalId?: string | null;
  error?: string;
}

/** Retrieve current WhatyPie configuration from database settings. */
export function getWhatyPieConfig(): WhatyPieConfig {
  const providerRaw = getSettingValue('whatsapp_provider');
  const provider = providerRaw === 'baileys' ? 'baileys' : 'whatypie';
  const enabled = getSettingValue('whatypie_enabled') === 'true';
  const apiUrl = (getSettingValue('whatypie_api_url') || 'https://api.whatypie.in').trim().replace(/\/+$/, '');
  const apiKey = (getSettingValue('whatypie_api_key') || '').trim();
  const senderPhone = (getSettingValue('whatypie_sender_phone') || '').trim();
  const sendOnBill = getSettingValue('whatypie_send_on_bill') !== 'false';
  const sendOnOrderStatus = getSettingValue('whatypie_send_on_order_status') !== 'false';
  const templateOrderStatus = (getSettingValue('whatypie_template_order_status') || '').trim();
  const templateBill = (getSettingValue('whatypie_template_bill') || '').trim();
  const templateCoupon = (getSettingValue('whatypie_template_coupon') || '').trim();

  return {
    enabled,
    provider,
    apiUrl,
    apiKey,
    senderPhone,
    sendOnBill,
    sendOnOrderStatus,
    templateOrderStatus,
    templateBill,
    templateCoupon,
  };
}

/** Update WhatyPie settings in local database. */
export function updateWhatyPieConfig(patch: Partial<WhatyPieConfig>): WhatyPieConfig {
  const updates: Record<string, string> = {};

  if (patch.enabled !== undefined) {
    updates['whatypie_enabled'] = patch.enabled ? 'true' : 'false';
    if (patch.enabled) {
      updates['whatsapp_enabled'] = 'true';
    }
  }
  if (patch.provider !== undefined) updates['whatsapp_provider'] = patch.provider;
  if (patch.apiUrl !== undefined) updates['whatypie_api_url'] = patch.apiUrl.trim().replace(/\/+$/, '');
  if (patch.apiKey !== undefined) updates['whatypie_api_key'] = patch.apiKey.trim();
  if (patch.senderPhone !== undefined) updates['whatypie_sender_phone'] = patch.senderPhone.trim();
  if (patch.sendOnBill !== undefined) updates['whatypie_send_on_bill'] = patch.sendOnBill ? 'true' : 'false';
  if (patch.sendOnOrderStatus !== undefined) updates['whatypie_send_on_order_status'] = patch.sendOnOrderStatus ? 'true' : 'false';
  if (patch.templateOrderStatus !== undefined) updates['whatypie_template_order_status'] = patch.templateOrderStatus.trim();
  if (patch.templateBill !== undefined) updates['whatypie_template_bill'] = patch.templateBill.trim();
  if (patch.templateCoupon !== undefined) updates['whatypie_template_coupon'] = patch.templateCoupon.trim();

  upsertSettings(updates);
  return getWhatyPieConfig();
}

/** Sanitize phone number to standard digits format (e.g. 919876543210). */
export function cleanPhoneNumber(rawPhone: string): string {
  let cleaned = rawPhone.replace(/\D/g, '');
  // If 10 digits (common in India), prefix 91 if no country code provided
  if (cleaned.length === 10) {
    cleaned = `91${cleaned}`;
  }
  return cleaned;
}

export interface WhatyPiePhoneNumber {
  id: string;
  display_phone_number: string;
  is_primary?: boolean;
}

let cachedPhoneNumbers: { fetchedAt: number; numbers: WhatyPiePhoneNumber[] } | null = null;

/** Fetch list of connected WhatsApp phone numbers from WhatyPie. */
export async function fetchWhatyPiePhoneNumbers(
  apiUrl?: string,
  apiKey?: string,
): Promise<WhatyPiePhoneNumber[]> {
  const config = getWhatyPieConfig();
  const cleanUrl = (apiUrl || config.apiUrl || 'https://api.whatypie.in').trim().replace(/\/+$/, '');
  const cleanKey = (apiKey || config.apiKey || '').trim();
  if (!cleanKey) return [];

  if (cachedPhoneNumbers && Date.now() - cachedPhoneNumbers.fetchedAt < 5 * 60 * 1000) {
    return cachedPhoneNumbers.numbers;
  }

  try {
    const res = await fetch(`${cleanUrl}/api/whatsapp/phone-numbers`, {
      method: 'GET',
      headers: {
        'x-api-key': cleanKey,
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) return cachedPhoneNumbers?.numbers || [];
    const json = (await res.json()) as { success?: boolean; data?: WhatyPiePhoneNumber[] };
    if (json?.success && Array.isArray(json.data)) {
      cachedPhoneNumbers = { fetchedAt: Date.now(), numbers: json.data };
      return json.data;
    }
  } catch (err) {
    console.warn('[WhatyPie] Failed to fetch phone numbers:', err);
  }
  return cachedPhoneNumbers?.numbers || [];
}

export interface WhatyPieTemplateInfo {
  name: string;
  language: string;
  category: string;
  status: string;
  bodyVariables: Array<{ key: string; example?: string }>;
  body: string;
}

let cachedTemplates: { fetchedAt: number; templates: WhatyPieTemplateInfo[] } | null = null;

/** Fetch list of approved WhatsApp templates from WhatyPie across connected accounts. */
export async function fetchWhatyPieTemplates(
  apiUrl?: string,
  apiKey?: string,
): Promise<WhatyPieTemplateInfo[]> {
  const config = getWhatyPieConfig();
  const cleanUrl = (apiUrl || config.apiUrl || 'https://api.whatypie.in').trim().replace(/\/+$/, '');
  const cleanKey = (apiKey || config.apiKey || '').trim();
  if (!cleanKey) return [];

  if (cachedTemplates && Date.now() - cachedTemplates.fetchedAt < 5 * 60 * 1000) {
    return cachedTemplates.templates;
  }

  try {
    const connsRes = await fetch(`${cleanUrl}/api/whatsapp/connections`, {
      method: 'GET',
      headers: { 'x-api-key': cleanKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!connsRes.ok) return cachedTemplates?.templates || [];
    const connsJson = (await connsRes.json()) as {
      data?: Array<{ id: string; whatsapp_business_account_id?: string }>;
    };
    const wabas = connsJson.data?.filter((c) => Boolean(c.whatsapp_business_account_id)) || [];
    const targets = wabas.length > 0 ? wabas : (connsJson.data || []);
    if (targets.length === 0) return cachedTemplates?.templates || [];

    const fetchedTemplates: WhatyPieTemplateInfo[] = [];
    const seenNames = new Set<string>();

    for (const waba of targets) {
      try {
        const tmplRes = await fetch(`${cleanUrl}/api/template?waba_id=${waba.id}`, {
          method: 'GET',
          headers: { 'x-api-key': cleanKey, Accept: 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        if (!tmplRes.ok) continue;
        const tmplJson = (await tmplRes.json()) as {
          data?: { templates?: Record<string, unknown>[] } | Record<string, unknown>[];
        };
        const rawList = Array.isArray(tmplJson.data)
          ? tmplJson.data
          : Array.isArray(tmplJson.data?.templates)
            ? tmplJson.data.templates
            : [];

        for (const t of rawList) {
          const name = String(t.template_name || '');
          if (!name || seenNames.has(name)) continue;
          seenNames.add(name);
          fetchedTemplates.push({
            name,
            language: String(t.language || 'en'),
            category: String(t.category || ''),
            status: String(t.status || ''),
            bodyVariables: Array.isArray(t.body_variables)
              ? (t.body_variables as Array<{ key: string; example?: string }>)
              : [],
            body: String(t.message_body || ''),
          });
        }
      } catch {
        // continue to next waba
      }
    }

    if (fetchedTemplates.length > 0) {
      cachedTemplates = { fetchedAt: Date.now(), templates: fetchedTemplates };
      return fetchedTemplates;
    }
  } catch (err) {
    console.warn('[WhatyPie] Failed to fetch templates:', err);
  }
  return cachedTemplates?.templates || [];
}

export function isFivestar10VarTemplate(name?: string | null): boolean {
  if (!name) return false;
  const n = String(name).toLowerCase().trim();
  return (
    n === 'fivestar_bill_v1' ||
    n === 'fivestar_bill_receipt' ||
    n.includes('fivestar_bill_v1') ||
    n.includes('fivestar_bill_receipt') ||
    n === 'fivestar_bill'
  );
}

export function isFivestarBillTemplate(name?: string | null): boolean {
  if (!name) return false;
  const n = String(name).toLowerCase().trim();
  return (
    isFivestar10VarTemplate(n) ||
    n === 'five_start_bill_receipt' ||
    n.includes('fivestar') ||
    n.includes('five_star') ||
    n.includes('bill_receipt') ||
    n.includes('bill_v')
  );
}

/** Resolves and pads template variables according to approved template body structure. */
export function resolveTemplateVariables(
  template: WhatyPieTemplateInfo,
  ctx: TemplateVariableContext,
  providedVariables?: unknown[],
): string[] {
  const expectedCount = template.bodyVariables.length;
  if (expectedCount === 0) return [];

  // Coupon templates (e.g. fivestar_lucky_draw_coupon) pass positional {{1}}..{{6}}
  // directly from sendCampaignCouponWhatsApp; preserve exact slot order without regex guessing.
  const lowerName = template.name.toLowerCase();
  if ((lowerName.includes('lucky_draw') || lowerName.includes('coupon')) && providedVariables && providedVariables.length > 0) {
    return Array.from({ length: expectedCount }, (_, idx) => {
      const val = providedVariables[idx];
      return val != null && String(val).trim() !== '' ? String(val).trim() : '-';
    });
  }

  const body = template.body || '';
  const parts = body.split(/\{\{(?:\d+|[a-zA-Z0-9_]+)\}\}/);
  const result: string[] = [];

  const businessName = ctx.businessName || 'Five Star Chicken Restaurant';
  const billOrOrder = ctx.billNumber || ctx.orderNumber || '-';
  const totalAmount = ctx.totalAmount || '0.00';
  const currency = ctx.currency || ctx.currencySymbol || 'INR';
  const customerName = ctx.customerName || 'Valued Customer';
  const stageLabel = ctx.stageLabel || 'Confirmed';
  const orderType = ctx.orderType || 'Takeaway';
  const itemsSummary = ctx.itemsSummary || 'Order Items';
  const paymentStatus = ctx.paymentStatus || 'PAID';
  const receiptUrl = ctx.receiptUrl || 'https://fivestarnelamangala.in';
  const storePhone = ctx.storePhone || '+91 98864 38778';

  // Fast-track: Exact positional mapping for approved 10-variable fivestar bill receipt template
  // Variables in Meta positional order:
  // {{1}}: businessName, {{2}}: orderNumber, {{3}}: billNumber, {{4}}: customerName, {{5}}: orderType,
  // {{6}}: totalAmount, {{7}}: paymentStatus, {{8}}: receiptUrl, {{9}}: storePhone, {{10}}: itemsSummary
  if (isFivestar10VarTemplate(template.name) || expectedCount === 10) {
    const cleanTotal = totalAmount ? String(totalAmount).replace(/^[₹$\s]+/, '') : '0.00';
    const fivestarDefaults = [
      businessName,                   // {{1}} Business / Store Name
      ctx.orderNumber || billOrOrder, // {{2}} Order No
      ctx.billNumber || billOrOrder,  // {{3}} Invoice No
      customerName,                   // {{4}} Customer Name
      orderType,                      // {{5}} Order Type (Dine-in / Takeaway / Online)
      cleanTotal,                     // {{6}} Total Amount
      paymentStatus,                  // {{7}} Payment Status (PAID / Pay at Counter)
      receiptUrl,                     // {{8}} Digital Bill Receipt URL
      storePhone,                     // {{9}} Store Phone Number
      itemsSummary,                   // {{10}} Items Ordered list
    ];
    const count = expectedCount > 0 ? expectedCount : 10;
    return fivestarDefaults.slice(0, count).map((defVal, idx) => {
      const explicitVal =
        providedVariables?.[idx] != null && String(providedVariables[idx]).trim() !== ''
          ? String(providedVariables[idx]).trim()
          : null;
      return explicitVal || defVal || '-';
    });
  }

  for (let i = 0; i < expectedCount; i++) {
    const explicitVal =
      providedVariables &&
        providedVariables[i] !== undefined &&
        providedVariables[i] !== null &&
        String(providedVariables[i]).trim() !== ''
        ? String(providedVariables[i]).trim()
        : null;

    if (parts.length > 1) {
      const prefix = (parts[i] || '').toLowerCase();
      const suffix = (parts[i + 1] || '').toLowerCase();

      if (/receipt\s*-|restaurant|cafe|brand|\bfrom\b|store|shop/.test(prefix)) {
        result.push(businessName);
      } else if (/bill\s*#|bill\s*no|order\s*#|order\s*no|ticket|token/.test(prefix)) {
        result.push(billOrOrder);
      } else if (/total\s*paid|total|amount|sum|price/.test(prefix)) {
        result.push(totalAmount);
      } else if (
        i > 0 &&
        (/total\s*paid|total|amount/.test((parts[i - 1] || '').toLowerCase()) ||
          /currency|inr|usd|eur|\$/.test(prefix))
      ) {
        result.push(currency);
      } else if (/hi|hello|dear|customer|name/.test(prefix) || /hi|hello/.test(suffix)) {
        result.push(customerName);
      } else if (/status|stage|update|ready|kitchen|\snow\b|\sis\b/.test(prefix)) {
        result.push(stageLabel);
      } else if (explicitVal) {
        result.push(explicitVal);
      } else {
        const fallbackList = [businessName, billOrOrder, totalAmount, currency, stageLabel, customerName];
        result.push(fallbackList[i] || businessName);
      }
    } else if (explicitVal) {
      result.push(explicitVal);
    } else {
      const fallbackList = [businessName, billOrOrder, totalAmount, currency, stageLabel, customerName];
      result.push(fallbackList[i] || businessName);
    }
  }

  return result.slice(0, expectedCount).map((v) => String(v || '').trim() || '-');
}

/** Probe WhatyPie endpoint and verify API key. */
export async function testWhatyPieConnection(
  apiUrl: string,
  apiKey: string,
): Promise<{ ok: boolean; message?: string; error?: string }> {
  const cleanUrl = (apiUrl || 'https://api.whatypie.in').trim().replace(/\/+$/, '');
  const cleanKey = (apiKey || '').trim();

  if (!cleanKey) {
    return { ok: false, error: 'WhatyPie API Key is required.' };
  }

  try {
    const response = await fetch(`${cleanUrl}/api/whatsapp/status`, {
      method: 'GET',
      headers: {
        'x-api-key': cleanKey,
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (response.ok) {
      // Invalidate cache so fresh numbers are retrieved
      cachedPhoneNumbers = null;
      return { ok: true, message: 'Successfully connected to WhatyPie WhatsApp API!' };
    }

    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: 'Authentication failed. Please verify your WhatyPie API Key.' };
    }

    let errorDetail = '';
    try {
      const data = (await response.json()) as { message?: string };
      if (data?.message) errorDetail = data.message;
    } catch {
      // ignore json parse error
    }

    return {
      ok: false,
      error: errorDetail || `WhatyPie responded with HTTP status ${response.status}.`,
    };
  } catch (err: unknown) {
    const e = err as Error;
    if (e.name === 'TimeoutError') {
      return { ok: false, error: 'Connection to WhatyPie timed out after 10 seconds.' };
    }
    return { ok: false, error: e.message || 'Connection test failed.' };
  }
}

/** Send WhatsApp message via WhatyPie REST API and record in SQLite. */
export async function sendWhatyPieMessage(params: SendWhatyPieParams): Promise<SendWhatyPieResult> {
  const config = getWhatyPieConfig();
  const phone = cleanPhoneNumber(params.phone);

  if (!phone) {
    return { ok: false, error: 'Invalid phone number.' };
  }
  if (!config.apiKey) {
    return { ok: false, error: 'WhatyPie API key is not configured.' };
  }

  const db = getDatabase();
  const baseTs = now();
  const kind = params.kind || 'manual_reply';

  // 1. Record queued message in local SQLite (with FK safety validation)
  let safeCustomerId: string | null = null;
  if (params.customerId != null) {
    const custStr = String(params.customerId).trim();
    if (custStr) {
      try {
        const found = db.prepare('SELECT id FROM customers WHERE id = ? LIMIT 1').get(custStr) as { id: string } | undefined;
        if (found) {
          safeCustomerId = found.id;
        }
      } catch {
        safeCustomerId = null;
      }
    }
  }

  let safeBillId: number | null = null;
  if (params.billId != null) {
    try {
      const found = db.prepare('SELECT id FROM bills WHERE id = ? LIMIT 1').get(Number(params.billId)) as { id: number } | undefined;
      if (found) {
        safeBillId = found.id;
      }
    } catch {
      safeBillId = null;
    }
  }

  let messageRowId: number;
  try {
    const insertResult = db.prepare(`
      INSERT INTO whatsapp_messages (
        bill_id, customer_id, phone_e164, direction, kind, status,
        body, queued_at, created_by_user_id
      ) VALUES (?, ?, ?, 'outbound', ?, 'queued', ?, ?, ?)
    `).run(
      safeBillId,
      safeCustomerId,
      `+${phone}`,
      kind,
      params.message,
      baseTs,
      params.userId ?? null,
    );
    messageRowId = Number(insertResult.lastInsertRowid);
  } catch (err: unknown) {
    const e = err as Error;
    return { ok: false, error: e.message || 'Failed to record local message queue row.' };
  }

  // 2. Resolve sender WhatsApp phone number ID from WhatyPie
  let resolvedPhoneId: string | null = null;
  let resolvedPhoneNumber: string | null = config.senderPhone || null;

  try {
    const phoneList = await fetchWhatyPiePhoneNumbers(config.apiUrl, config.apiKey);
    if (phoneList.length > 0) {
      if (config.senderPhone) {
        const targetDigits = config.senderPhone.replace(/\D/g, '');
        const matched = phoneList.find((p) => p.display_phone_number.replace(/\D/g, '') === targetDigits);
        if (matched) {
          resolvedPhoneId = matched.id;
          resolvedPhoneNumber = matched.display_phone_number;
        }
      }
      if (!resolvedPhoneId) {
        const primary = phoneList.find((p) => p.is_primary) || phoneList[0];
        if (primary) {
          resolvedPhoneId = primary.id;
          resolvedPhoneNumber = primary.display_phone_number;
        }
      }
    }
  } catch (resolveErr) {
    console.warn('[WhatyPie] Could not resolve phone numbers list:', resolveErr);
  }

  // 3. Resolve template details (language code and variable counts)
  let resolvedLanguage = params.languageCode;
  let resolvedVariables: unknown[] | undefined = params.templateVariables
    ? [...params.templateVariables]
    : undefined;

  if (params.templateName) {
    try {
      const templates = await fetchWhatyPieTemplates(config.apiUrl, config.apiKey);
      const matched = templates.find((t) => t.name === params.templateName);
      if (matched) {
        if (!resolvedLanguage) {
          resolvedLanguage = matched.language;
        }
        const expectedCount = matched.bodyVariables.length;
        if (expectedCount === 0) {
          resolvedVariables = undefined;
        } else {
          const ctx = params.templateContext || {};
          resolvedVariables = resolveTemplateVariables(matched, ctx, resolvedVariables);
        }
      } else if (isFivestar10VarTemplate(params.templateName)) {
        if (!resolvedLanguage) resolvedLanguage = 'en_US';
        const ctx = params.templateContext || {};
        const bName = ctx.businessName || 'Five Star Chicken Restaurant';
        const oNum = ctx.orderNumber || 'TOK-0001';
        const bNum = ctx.billNumber || oNum;
        const cName = ctx.customerName || 'Valued Customer';
        const oType = ctx.orderType || 'Takeaway';
        const tot = ctx.totalAmount ? String(ctx.totalAmount).replace(/^[₹$\s]+/, '') : '0.00';
        const pStatus = ctx.paymentStatus || 'PAID';
        const rUrl = ctx.receiptUrl || 'https://fivestarnelamangala.in';
        const sPhone = ctx.storePhone || getSettingValue('phone') || getSettingValue('business_phone') || getSettingValue('whatypie_sender_phone') || '+91 93533 33945';
        const itms = ctx.itemsSummary || 'Order Items';
        // Meta parameter mapping:
        // {{1}}: businessName, {{2}}: orderNumber, {{3}}: billNumber, {{4}}: customerName, {{5}}: orderType,
        // {{6}}: totalAmount, {{7}}: paymentStatus, {{8}}: receiptUrl, {{9}}: storePhone, {{10}}: itemsSummary
        resolvedVariables = [
          (resolvedVariables?.[0] as string) || bName,
          (resolvedVariables?.[1] as string) || oNum,
          (resolvedVariables?.[2] as string) || bNum,
          (resolvedVariables?.[3] as string) || cName,
          (resolvedVariables?.[4] as string) || oType,
          (resolvedVariables?.[5] as string) || tot,
          (resolvedVariables?.[6] as string) || pStatus,
          (resolvedVariables?.[7] as string) || rUrl,
          (resolvedVariables?.[8] as string) || sPhone,
          (resolvedVariables?.[9] as string) || itms,
        ];
      }
    } catch (tmplErr) {
      console.warn('[WhatyPie] Template auto-resolution warning:', tmplErr);
    }
  }

  // 4. Build WhatyPie payload
  const endpoint = `${config.apiUrl}/api/whatsapp/send`;
  const isTemplate = params.messageType === 'template' || Boolean(params.templateName);
  const payload: Record<string, unknown> = {
    contact_no: phone,
    message: params.message,
    messageType: isTemplate ? 'template' : (params.messageType || 'text'),
  };

  if (resolvedPhoneId) {
    payload.whatsapp_phone_number_id = resolvedPhoneId;
  }
  if (resolvedPhoneNumber) {
    payload.whatsapp_phone_number = resolvedPhoneNumber;
  }
  if (params.templateName) {
    payload.templateName = params.templateName;
  }
  if (isTemplate) {
    payload.languageCode = resolvedLanguage || 'en_US';
  }
  if (resolvedVariables && resolvedVariables.length > 0) {
    payload.templateVariables = resolvedVariables;
  }
  if (params.mediaUrl) {
    payload.mediaUrl = params.mediaUrl;
  }

  // 4. Dispatch to WhatyPie API (with automatic text fallback if template fails)
  try {
    let response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'x-api-key': config.apiKey,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });

    // If template send failed (e.g. template does not exist or mismatched params),
    // automatically fallback to sending the rich formatted text message directly.
    if (!response.ok && isTemplate) {
      let templateErr = `HTTP ${response.status}`;
      try {
        const errJson = (await response.json()) as { message?: string; error?: string; details?: string };
        templateErr = errJson.details || errJson.error || errJson.message || templateErr;
      } catch {
        // ignore
      }
      console.warn(`[WhatyPie] Template dispatch failed (${templateErr}). Falling back to text message...`);

      const textPayload: Record<string, unknown> = {
        ...payload,
        messageType: 'text',
      };
      delete textPayload.templateName;
      delete textPayload.templateVariables;

      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'x-api-key': config.apiKey,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify(textPayload),
        signal: AbortSignal.timeout(15000),
      });
    }

    if (!response.ok) {
      let errorMsg = `HTTP ${response.status}`;
      try {
        const errJson = (await response.json()) as { message?: string; error?: string; details?: string };
        errorMsg = errJson.details || errJson.message || errJson.error || errorMsg;
      } catch {
        // ignore
      }
      throw new Error(errorMsg);
    }

    let respData: { success?: boolean; messageId?: string; data?: { _id?: string; external_id?: string; wa_message_id?: string } } = {};
    try {
      respData = (await response.json()) as typeof respData;
    } catch {
      // ignore
    }

    const externalId = respData?.messageId || respData?.data?.wa_message_id || respData?.data?._id || respData?.data?.external_id || null;

    db.prepare(`
      UPDATE whatsapp_messages
      SET status = 'sent', sent_at = ?, external_message_id = ?
      WHERE id = ?
    `).run(now(), externalId, messageRowId);

    return { ok: true, messageId: messageRowId, externalId };
  } catch (err: unknown) {
    const e = err as Error;
    const errorMessage = e.message || 'WhatyPie request failed';
    console.error(`[WhatyPie] Message #${messageRowId} to ${phone} failed:`, errorMessage);

    db.prepare(`
      UPDATE whatsapp_messages
      SET status = 'failed', failed_at = ?, error = ?
      WHERE id = ?
    `).run(now(), errorMessage, messageRowId);

    return { ok: false, messageId: messageRowId, error: errorMessage };
  }
}

/** Formats and sends a digital bill receipt to the customer via WhatyPie. */
export async function sendWhatyPieBillReceipt(
  billId: number,
  customerPhoneOverride?: string,
  userId?: string,
): Promise<SendWhatyPieResult> {
  const config = getWhatyPieConfig();
  if (!config.enabled || !config.sendOnBill) {
    return { ok: false, error: 'WhatyPie bill receipt sending is disabled in settings.' };
  }

  const db = getDatabase();
  const bill = db.prepare(`
    SELECT b.id, b.bill_number, b.total, b.order_id, b.customer_id, b.created_at,
           b.payment_status,
           c.name AS customer_name, c.phone AS customer_phone,
           o.order_number, o.type AS order_type
    FROM bills b
    LEFT JOIN customers c ON c.id = b.customer_id
    LEFT JOIN orders o ON o.id = b.order_id
    WHERE b.id = ?
  `).get(billId) as {
    id: number;
    bill_number: string;
    total: number;
    order_id: number;
    customer_id: number | null;
    created_at: string;
    payment_status: string | null;
    customer_name: string | null;
    customer_phone: string | null;
    order_number: string | null;
    order_type: string | null;
  } | undefined;

  if (!bill) {
    return { ok: false, error: `Bill #${billId} not found.` };
  }

  const recipientPhone = customerPhoneOverride || bill.customer_phone;
  if (!recipientPhone) {
    return { ok: false, error: 'No customer phone number associated with this bill.' };
  }

  // Fetch ordered items
  const items = db.prepare(`
    SELECT oi.product_name, oi.quantity, oi.total
    FROM order_items oi
    WHERE oi.order_id = ? AND oi.status != 'cancelled'
  `).all(bill.order_id) as { product_name: string; quantity: number; total: number }[];

  const businessName = getSettingValue('business_name') || 'DinZin Restaurant';
  const currency = getSettingValue('currency') || 'INR';
  const currencySymbol = getSettingValue('currency_symbol') || '₹';
  const totalAmount = Number(bill.total || 0).toFixed(2);

  const itemLines = items.map(
    (item) => `• ${item.quantity}x ${item.product_name} - ${currencySymbol}${Number(item.total).toFixed(2)}`,
  );

  const syncUrl = getSettingValue('live_sync_url') || 'https://fivestarnelamangala.in/dashboard/sync.php';
  const apiKey = getSettingValue('live_sync_key') || 'fivestar_pos_2026';
  let baseDomain = 'https://fivestarnelamangala.in';
  try {
    const parsed = new URL(syncUrl);
    baseDomain = `${parsed.protocol}//${parsed.host}`;
  } catch {
    // fallback
  }

  const receiptUrl = `${baseDomain}/bill.php?id=${encodeURIComponent(bill.bill_number)}`;
  const billCoupon = getCouponForBill(bill.id);

  // Asynchronously publish receipt to cloud (4-day retention)
  try {
    const receiptPayload = {
      receipt_id: bill.bill_number,
      order_number: bill.order_id ? `ORD-${bill.order_id}` : bill.bill_number,
      bill_number: bill.bill_number,
      customer_name: bill.customer_name || 'Valued Customer',
      customer_phone: recipientPhone,
      order_type: 'Takeaway',
      created_date_formatted: bill.created_at ? bill.created_at.replace('T', ' ').slice(0, 19) : new Date().toLocaleString('en-IN'),
      items: items.map((it) => ({
        name: it.product_name,
        quantity: it.quantity,
        price: it.quantity > 0 ? Number((it.total / it.quantity).toFixed(2)) : Number(it.total),
        total: Number(it.total),
      })),
      subtotal: Number(bill.total || 0),
      tax_amount: 0,
      total: Number(bill.total || 0),
      paid_amount: Number(bill.total || 0),
      balance: 0,
      payment_status: 'PAID',
      payment_method: 'CASH',
      ...(billCoupon ? { coupon_code: billCoupon.coupon_code, coupon_points: billCoupon.points } : {}),
      store_name: businessName,
      store_address: getSettingValue('address') || 'BH Rd, Binnamangala, Nelmangala.',
      store_phone: getSettingValue('phone') || '+919886426278',
    };

    let publishEndpoint = syncUrl;
    if (!publishEndpoint.includes('action=')) {
      publishEndpoint += (publishEndpoint.includes('?') ? '&' : '?') + 'action=publish_receipt';
    }
    fetch(publishEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify(receiptPayload),
      signal: AbortSignal.timeout(4000),
    }).catch(() => { });
  } catch { }

  const formattedMessage = [
    `🧾 *BILL RECEIPT - ${businessName}*`,
    `*Bill #:* ${bill.bill_number}`,
    `*Date:* ${bill.created_at.replace('T', ' ').slice(0, 16)}`,
    ...(itemLines.length > 0 ? ['', '*Ordered Items:*', ...itemLines] : []),
    '',
    `*Total Paid:* ${currencySymbol}${totalAmount} ${currency}`,
    '',
    '📄 *VIEW / DOWNLOAD DIGITAL RECEIPT:*',
    `👉 ${receiptUrl}`,
    '_(Secure digital receipt link active for 4 days)_',
    '',
    'Thank you for your visit! 🙏',
  ].join('\n');

  const formattedItemsSummary = items.length > 0
    ? items.map((it, idx) => `${idx + 1}. ${it.product_name} x ${it.quantity} = ${currencySymbol}${Number(it.total).toFixed(0)}`).join('\n')
    : '1. Order Items';

  const orderType = bill.order_type === 'dine-in' ? 'Dine-In' : bill.order_type === 'delivery' ? 'Delivery' : bill.order_type === 'online' ? 'Online' : 'Takeaway';
  const paymentStatus = bill.payment_status ? bill.payment_status.toUpperCase() : 'PAID';
  const cleanTotal = totalAmount.replace(/^[₹$\s]+/, '');
  const resolvedStorePhone = getSettingValue('phone') || getSettingValue('business_phone') || getSettingValue('whatypie_sender_phone') || '+91 93533 33945';

  const templateContext: TemplateVariableContext = {
    businessName,
    billNumber: bill.bill_number,
    orderNumber: bill.order_number || bill.bill_number,
    totalAmount: cleanTotal,
    currency,
    currencySymbol,
    customerName: bill.customer_name || 'Valued Customer',
    stageLabel: 'Completed',
    orderType,
    itemsSummary: formattedItemsSummary,
    paymentStatus,
    receiptUrl,
    storePhone: resolvedStorePhone,
  };

  const isFivestarReceipt = isFivestar10VarTemplate(config.templateBill);
  const isReceiptTemplate =
    config.templateBill.toLowerCase().includes('receipt') ||
    config.templateBill.toLowerCase().includes('bill');
  // WhatsApp Cloud API positional parameter alignment:
  // {{1}}: businessName, {{2}}: orderNumber, {{3}}: billNumber, {{4}}: customerName, {{5}}: orderType,
  // {{6}}: totalAmount, {{7}}: paymentStatus, {{8}}: receiptUrl, {{9}}: storePhone, {{10}}: itemsSummary
  const candidateVariables = isFivestarReceipt
    ? [
      businessName,                                     // {{1}} Business Name
      bill.order_number || bill.bill_number,            // {{2}} Order No
      bill.bill_number,                                 // {{3}} Invoice No
      bill.customer_name || 'Valued Customer',          // {{4}} Customer Name
      orderType,                                        // {{5}} Type
      cleanTotal,                                       // {{6}} Total Amount (e.g. 170.00)
      paymentStatus,                                    // {{7}} Payment Status (e.g. PAID)
      receiptUrl,                                       // {{8}} Digital Bill Receipt URL
      resolvedStorePhone,                               // {{9}} Store Phone
      formattedItemsSummary,                            // {{10}} Items Ordered list
    ]
    : isReceiptTemplate
      ? [businessName, bill.bill_number, totalAmount, currency]
      : [bill.bill_number, `${currencySymbol}${totalAmount}`, businessName, currency];

  return sendWhatyPieMessage({
    phone: recipientPhone,
    message: formattedMessage,
    messageType: config.templateBill ? 'template' : 'text',
    templateName: config.templateBill || undefined,
    templateVariables: config.templateBill ? candidateVariables : undefined,
    templateContext,
    billId: bill.id,
    customerId: bill.customer_id,
    userId,
    kind: 'bill_receipt',
  });
}

/** Formats and sends an order status update to the customer via WhatyPie. */
export async function sendWhatyPieOrderStatus(
  orderId: number,
  stage: string,
  customerPhoneOverride?: string,
  userId?: string,
): Promise<SendWhatyPieResult> {
  const config = getWhatyPieConfig();
  if (!config.enabled || !config.sendOnOrderStatus) {
    return { ok: false, error: 'WhatyPie order status notifications are disabled in settings.' };
  }

  const db = getDatabase();
  const order = db.prepare(`
    SELECT o.id, o.order_number, o.status, o.type, o.total, o.customer_id,
           c.name AS customer_name, c.phone AS customer_phone
    FROM orders o
    LEFT JOIN customers c ON c.id = o.customer_id
    WHERE o.id = ?
  `).get(orderId) as {
    id: number;
    order_number: string;
    status: string;
    type: string;
    total: number;
    customer_id: number | null;
    customer_name: string | null;
    customer_phone: string | null;
  } | undefined;

  if (!order) {
    return { ok: false, error: `Order #${orderId} not found.` };
  }

  const recipientPhone = customerPhoneOverride || order.customer_phone;
  if (!recipientPhone) {
    return { ok: false, error: 'No customer phone number associated with this order.' };
  }

  const businessName = getSettingValue('business_name') || 'DinZin Restaurant';
  const currency = getSettingValue('currency') || 'INR';
  const currencySymbol = getSettingValue('currency_symbol') || '₹';
  const totalAmount = Number(order.total || 0).toFixed(2);

  let stageLabel = stage;
  let statusText = '';
  if (stage === 'in_preparation' || stage === 'preparing') {
    stageLabel = 'Preparing in Kitchen';
    statusText = `👨‍🍳 *Order Update* from *${businessName}*\nYour Order *#${order.order_number}* is now being prepared in the kitchen!`;
  } else if (stage === 'ready') {
    stageLabel = 'Ready for Pickup';
    statusText = `🥡 *Order Ready!* from *${businessName}*\nYour Order *#${order.order_number}* is freshly prepared and ready for pickup/delivery!`;
  } else if (stage === 'out_for_delivery') {
    stageLabel = 'Out for Delivery';
    statusText = `🚚 *Out for Delivery!* from *${businessName}*\nYour Order *#${order.order_number}* is out for delivery and will arrive soon!`;
  } else if (stage === 'completed' || stage === 'delivered') {
    stageLabel = order.type === 'delivery' || stage === 'delivered' ? 'Delivered' : 'Completed';
    statusText = `✅ *Order ${stageLabel}* from *${businessName}*\nYour Order *#${order.order_number}* has been ${stageLabel === 'Delivered' ? 'delivered' : 'completed'}. Thank you for choosing us! 🙏`;
  } else if (stage === 'confirmed' || stage === 'placed') {
    stageLabel = 'Confirmed';
    statusText = `🛎️ *Order Confirmed* from *${businessName}*\nWe have received your Order *#${order.order_number}*. We're on it!`;
  } else {
    // Other intermediate stages
    stageLabel = stage.toUpperCase();
    statusText = `📢 *Order Update* from *${businessName}*\nYour Order *#${order.order_number}* status is now: *${stage.toUpperCase()}*.`;
  }

  const templateContext: TemplateVariableContext = {
    businessName,
    orderNumber: order.order_number,
    billNumber: order.order_number,
    totalAmount,
    currency,
    currencySymbol,
    customerName: order.customer_name || 'Valued Customer',
    stageLabel,
  };

  const isReceiptTemplate =
    config.templateOrderStatus.toLowerCase().includes('receipt') ||
    config.templateOrderStatus.toLowerCase().includes('bill');
  const candidateVariables = isReceiptTemplate
    ? [businessName, order.order_number, totalAmount, currency]
    : [order.order_number, stageLabel, businessName, totalAmount];

  return sendWhatyPieMessage({
    phone: recipientPhone,
    message: statusText,
    messageType: config.templateOrderStatus ? 'template' : 'text',
    templateName: config.templateOrderStatus || undefined,
    templateVariables: config.templateOrderStatus ? candidateVariables : undefined,
    templateContext,
    customerId: order.customer_id,
    userId,
    kind: 'auto_followup',
  });
}

/** Sends a second separate WhatsApp message containing the Lucky Draw coupon code. */
export async function sendCampaignCouponWhatsApp(params: {
  phone: string;
  couponCode: string;
  billNumber?: string | null;
  billTotal: number;
  points: number;
  customerName?: string | null;
  billId?: number | null;
  customerId?: string | number | null;
  userId?: string | null;
}): Promise<SendWhatyPieResult> {
  const businessName = getSettingValue('restaurant_name') || getSettingValue('business_name') || 'Five Star Chicken';
  const currencySymbol = getSettingValue('currency_symbol') || '₹';
  const customerName = (params.customerName || '').trim() || 'Valued Customer';
  const billRef = params.billNumber ? `Bill #${params.billNumber}` : 'your order';
  const totalText = `${currencySymbol}${Number(params.billTotal || 0).toFixed(2)}`;

  const message = [
    `🎟️ *LUCKY DRAW COUPON - ${businessName}*`,
    '',
    `Hi ${customerName}, congratulations! Your ${billRef} (${totalText}) is eligible for our Lucky Draw!`,
    '',
    `*Your Coupon Code:* \`${params.couponCode}\``,
    `*Points Earned:* ${params.points} pts`,
    '',
    'Save this coupon code for the live lucky draw. Best of luck! 🎉',
  ].join('\n');

  const config = getWhatyPieConfig();
  const couponTemplate = config.templateCoupon;
  let res: SendWhatyPieResult;

  if (config.provider === 'whatypie' && config.enabled) {
    res = await sendWhatyPieMessage({
      phone: params.phone,
      message,
      messageType: couponTemplate ? 'template' : 'text',
      templateName: couponTemplate || undefined,
      templateVariables: couponTemplate
        ? [customerName, params.couponCode, params.billNumber || '-', totalText, String(params.points), businessName]
        : undefined,
      templateContext: {
        businessName,
        billNumber: params.billNumber || '-',
        totalAmount: totalText,
        customerName,
      },
      billId: params.billId ?? null,
      customerId: params.customerId ?? null,
      userId: params.userId ?? null,
      kind: 'auto_followup',
    });
  } else {
    const defaultCountry = getSettingValue('country') || 'IN';
    const parsed = parsePhoneE164(params.phone, defaultCountry);
    if (!parsed) {
      res = { ok: false, error: 'Invalid customer phone format' };
    } else {
      try {
        const waRes = await whatsapp.sendMessage({
          phoneE164: parsed.e164,
          body: message,
          billId: params.billId ?? null,
          customerId: params.customerId != null ? Number(params.customerId) : null,
          kind: 'auto_followup',
          userId: params.userId || 'system',
        });
        res = { ok: waRes.ok, messageId: waRes.messageId, error: waRes.error };
      } catch (err: unknown) {
        res = { ok: false, error: (err as Error)?.message || 'WhatsApp coupon dispatch failed' };
      }
    }
  }

  try {
    markCouponWhatsAppSent(params.couponCode, res.ok, res.error || null);
  } catch { /* non-fatal */ }

  return res;
}
