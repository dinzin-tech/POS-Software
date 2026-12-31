import {
  getDatabase,
  getSettingValue,
  generateOrderNumber,
  generateBillNumber,
  dateStampInTimezone,
  dayBoundsInTimezone,
  localDateInTimezone,
  tenantBusinessDayStartTime,
  now,
  withTxn,
  isKotPrintingEnabled,
} from '../db';
import { resolveRegionalSnapshot } from '../countries';
import { printKOTDetailed, type PrintResult } from '../printers/thermal';
import { routeItemsToStations, getEffectiveOrderItems, resolveTenantKotLanguage } from '../routes/printers';
import { isKotItemPending } from '../../shared/print';
import { notifyOrderUpdated } from './kds';
import * as whatsapp from './whatsapp';
import * as whatypie from './whatypie';
import { issueCouponForBill, pushCampaignCouponsToProduction, type CampaignCouponRow } from './campaign';
import { parsePhoneE164 } from '../lib/phone';

export interface OnlineOrderCustomer {
  name: string;
  phone: string;
  address?: string;
}

export interface OnlineOrderItem {
  id?: string;
  name: string;
  price: number;
  quantity: number;
  total?: number;
  notes?: string;
}

export interface RawOnlineOrder {
  order_id: string;
  order_number?: string;
  source?: string;
  order_type: 'dine-in' | 'pickup' | 'delivery' | string;
  table_number?: string;
  special_instructions?: string;
  customer: OnlineOrderCustomer;
  items: OnlineOrderItem[];
  subtotal?: number;
  tax_amount?: number;
  delivery_fee?: number;
  convenience_fee?: number;
  service_charge?: number;
  total: number;
  payment_status?: 'paid' | 'unpaid' | string;
  payment_method?: string;
  payment_id?: string;
  paid_amount?: number;
  razorpay_order_id?: string;
  razorpay_signature?: string;
  coupon_code?: string;
  created_at?: string;
}

export type OrderIngestedListener = (event: {
  id: number;
  orderNumber: string;
  order: RawOnlineOrder;
  kotPrinted: boolean;
  kotSkipped: boolean;
  kotError?: string;
}) => void;
const orderIngestedListeners: OrderIngestedListener[] = [];
export function addOrderIngestedListener(fn: OrderIngestedListener): () => void {
  orderIngestedListeners.push(fn);
  return () => {
    const idx = orderIngestedListeners.indexOf(fn);
    if (idx !== -1) orderIngestedListeners.splice(idx, 1);
  };
}

function sanitizeCatalogImageUrl(imageUrl: string | null | undefined): string {
  const trimmed = typeof imageUrl === 'string' ? imageUrl.trim() : '';
  if (!trimmed || /^data:/i.test(trimmed)) return '';
  return trimmed;
}

/** Build live dynamic menu catalog and categories for website sync */
export function buildMenuCatalog(db: ReturnType<typeof getDatabase>) {
  const rawCategories = db.prepare(`
    SELECT id, name, slug, description, image_url, sort_order
    FROM categories
    WHERE deleted_at IS NULL AND is_active = 1
    ORDER BY sort_order ASC, name ASC
  `).all() as { id: string; name: string; slug: string; description?: string; image_url?: string | null; sort_order: number }[];

  const categories = rawCategories.map((c) => ({
    ...c,
    image_url: sanitizeCatalogImageUrl(c.image_url) || null,
  }));

  const products = db.prepare(`
    SELECT p.id, p.category_id, p.name, p.description, p.price, p.image_url,
           p.tags, p.track_inventory, p.stock_quantity, p.low_stock_threshold,
           p.is_active, p.sort_order, c.name as category_name, c.slug as category_slug
    FROM products p
    LEFT JOIN categories c ON p.category_id = c.id
    WHERE p.deleted_at IS NULL
    ORDER BY p.sort_order ASC, p.name ASC
  `).all() as any[];

  const items = products.map((p) => {
    const rawTags = (p.tags || '').toLowerCase();
    const tagList = rawTags.split(/[,\s]+/).filter(Boolean);
    const isVeg = tagList.includes('veg') || tagList.includes('pure-veg') || tagList.includes('vegetarian');

    let spiceLevel = 'mild';
    if (tagList.includes('peri-peri') || tagList.includes('periperi')) spiceLevel = 'peri-peri';
    else if (tagList.includes('hot') || tagList.includes('spicy')) spiceLevel = 'hot';
    else if (tagList.includes('medium')) spiceLevel = 'medium';

    const isBestseller = tagList.includes('bestseller') || tagList.includes('popular') || tagList.includes('star');
    const isHalalChicken = !isVeg && (
      tagList.includes('halal') ||
      p.name.toLowerCase().includes('chicken') ||
      (p.description || '').toLowerCase().includes('chicken')
    );

    let stockStatus: 'in_stock' | 'low_stock' | 'out_of_stock' = 'in_stock';
    if (p.is_active === 0) {
      stockStatus = 'out_of_stock';
    } else if (p.track_inventory === 1) {
      const stockQty = Number(p.stock_quantity || 0);
      const threshold = Number(p.low_stock_threshold || 5);
      if (stockQty <= 0) {
        stockStatus = 'out_of_stock';
      } else if (stockQty <= threshold) {
        stockStatus = 'low_stock';
      }
    }

    const catSlug = p.category_slug || (p.category_name ? p.category_name.toLowerCase().replace(/[^a-z0-9]+/g, '-') : 'all');

    return {
      id: String(p.id),
      name: p.name,
      description: p.description || '',
      price: Number(p.price || 0),
      category: catSlug,
      category_name: p.category_name || 'Specialties',
      category_id: p.category_id || '',
      image: sanitizeCatalogImageUrl(p.image_url),
      tags: tagList,
      spiceLevel,
      isBestseller,
      isVeg,
      isHalalChicken,
      stock_status: stockStatus,
      stock_quantity: p.track_inventory === 1 ? Number(p.stock_quantity || 0) : null,
      low_stock_threshold: p.track_inventory === 1 ? Number(p.low_stock_threshold || 5) : null,
      track_inventory: p.track_inventory === 1,
      is_active: p.is_active === 1,
    };
  });

  return { categories, items };
}

/** Compute store open/closed status for website display */
export function getStoreStatus(_db: ReturnType<typeof getDatabase>) {
  const manualOpen = getSettingValue('store_online_orders_enabled') !== 'false';
  const openHour = parseInt(getSettingValue('store_open_hour') || '11', 10);
  const closeHour = parseInt(getSettingValue('store_close_hour') || '23', 10);
  const respectHours = getSettingValue('store_enforce_operating_hours') === 'true';

  const now = new Date();
  const currentHour = now.getHours();

  let isOpenByHours = true;
  if (respectHours && !isNaN(openHour) && !isNaN(closeHour) && openHour !== closeHour) {
    if (openHour < closeHour) {
      isOpenByHours = currentHour >= openHour && currentHour < closeHour;
    } else {
      isOpenByHours = currentHour >= openHour || currentHour < closeHour;
    }
  }

  // The POS is actively running. Store is open unless manually paused or hours strictly enforced.
  const isOpen = manualOpen && isOpenByHours;
  const statusText = isOpen ? 'Open Now' : 'Currently Closed';
  const message = !manualOpen
    ? 'Online ordering paused temporarily by the restaurant'
    : (!isOpenByHours ? `Kitchen opens at ${openHour % 12 || 12}:00 ${openHour >= 12 ? 'PM' : 'AM'}` : 'Kitchen Active & Accepting Orders');

  return {
    is_open: isOpen,
    is_pos_running: true,
    last_heartbeat: Math.floor(Date.now() / 1000),
    status_text: statusText,
    message,
    opening_hours: {
      display: `${openHour % 12 || 12}:00 ${openHour >= 12 ? 'PM' : 'AM'} – ${closeHour % 12 || 12}:00 ${closeHour >= 12 ? 'PM' : 'AM'}`,
      openHour,
      closeHour,
      days: 'Monday – Sunday',
    },
  };
}

/** Format and send automatic WhatsApp order confirmation and bill to customer */
export async function sendOrderWhatsAppMessage(params: {
  phone: string;
  message: string;
  billId?: number | null;
  customerId?: string | number | null;
  templateName?: string;
  templateContext?: whatypie.TemplateVariableContext;
  templateVariables?: unknown[];
}): Promise<{ ok: boolean; error?: string }> {
  const defaultCountry = getSettingValue('country') || 'IN';
  const parsed = parsePhoneE164(params.phone, defaultCountry);
  if (!parsed) {
    console.warn('[OnlineOrders] Invalid customer phone format:', params.phone);
    return { ok: false, error: 'Invalid phone format' };
  }

  const wpConfig = whatypie.getWhatyPieConfig();
  if (wpConfig.provider === 'whatypie' && wpConfig.enabled) {
    const templateName = params.templateName || wpConfig.templateBill || undefined;
    const res = await whatypie.sendWhatyPieMessage({
      phone: parsed.e164,
      message: params.message,
      messageType: templateName ? 'template' : 'text',
      templateName,
      templateVariables: templateName ? (params.templateVariables ?? undefined) : undefined,
      templateContext: params.templateContext,
      billId: params.billId ?? null,
      customerId: params.customerId ?? null,
      kind: 'bill_receipt',
    });
    console.log('[OnlineOrders] Sent WhatsApp via WhatyPie:', {
      ok: res.ok,
      messageId: res.messageId,
      error: res.error,
      template: templateName || 'text',
    });
    return { ok: res.ok, error: res.error };
  }

  try {
    const res = await whatsapp.sendMessage({
      phoneE164: parsed.e164,
      body: params.message,
      billId: params.billId ?? null,
      customerId: params.customerId != null ? Number(params.customerId) : null,
      kind: 'bill_receipt',
      userId: 'system',
    });
    console.log('[OnlineOrders] Sent WhatsApp via Baileys:', { ok: res.ok, messageId: res.messageId });
    return { ok: res.ok, error: res.error };
  } catch (err: unknown) {
    console.error('[OnlineOrders] Failed to dispatch WhatsApp:', (err as Error)?.message);
    return { ok: false, error: (err as Error)?.message || 'Failed to send WhatsApp message' };
  }
}

function currentBusinessDayStartUtc(): string {
  let timezone = 'Asia/Kolkata';
  try {
    timezone = resolveRegionalSnapshot({
      country: getSettingValue('country') ?? undefined,
      currency: getSettingValue('currency') ?? undefined,
      timezone: getSettingValue('timezone') ?? undefined,
    }).timezone;
  } catch {
    // fallback to Asia/Kolkata
  }
  const startTime = tenantBusinessDayStartTime();
  const today = localDateInTimezone(new Date(), timezone, startTime);
  return dayBoundsInTimezone(today, timezone, startTime)[0];
}

const TRANSIENT_KOT_RETRY_DELAY_MS = 500;
const NON_RETRYABLE_KOT_FAILURES = new Set(['not_configured', 'unsupported']);

async function printStationKotWithRetry(
  orderData: Record<string, unknown>,
  items: any[],
  stationName: string,
  useUnicode: boolean,
  printer: any,
  arabicShapingOverride: boolean | undefined,
  kotLanguage: string,
): Promise<PrintResult> {
  let res = await printKOTDetailed(
    orderData,
    items,
    stationName,
    useUnicode,
    printer || undefined,
    undefined,
    arabicShapingOverride,
    kotLanguage,
  );
  if (!res.ok && !NON_RETRYABLE_KOT_FAILURES.has(res.failureClass || '')) {
    await new Promise((resolve) => setTimeout(resolve, TRANSIENT_KOT_RETRY_DELAY_MS));
    res = await printKOTDetailed(
      orderData,
      items,
      stationName,
      useUnicode,
      printer || undefined,
      undefined,
      arabicShapingOverride,
      kotLanguage,
    );
  }
  return res;
}

/** Ingest a single online order transactionally into SQLite, trigger auto KOT and WhatsApp bill */
export async function ingestOnlineOrder(raw: RawOnlineOrder): Promise<{
  ok: boolean;
  orderId?: number;
  orderNumber?: string;
  kotPrinted?: boolean;
  kotSkipped?: boolean;
  kotError?: string;
  error?: string;
}> {
  const db = getDatabase();
  const businessDayStartUtc = currentBusinessDayStartUtc();

  // 1. Idempotency check: Don't process the same order twice
  // A unique external_order_id (e.g. WEB-261120-110509-0002) is matched directly.
  // If external_order_id is a short token (e.g. TOK-0002) or when checking special_instructions,
  // restrict the check to the current business day to avoid collisions with historical orders.
  const isShortToken = (raw.order_id || '').startsWith('TOK-');
  const existingOrder = db.prepare(`
    SELECT id, order_number FROM orders
    WHERE (
      external_order_id = ?
      ${isShortToken ? 'AND created_at >= ?' : ''}
    )
    OR (
      special_instructions LIKE ?
      AND created_at >= ?
    )
    LIMIT 1
  `).get(
    ...(isShortToken
      ? [raw.order_id, businessDayStartUtc, `%[Online: ${raw.order_id}]%`, businessDayStartUtc]
      : [raw.order_id, `%[Online: ${raw.order_id}]%`, businessDayStartUtc]),
  ) as { id: number; order_number: string } | undefined;

  if (existingOrder) {
    console.log(`[OnlineOrders] Order ${raw.order_id} already ingested as ${existingOrder.order_number}`);
    return { ok: true, orderId: existingOrder.id, orderNumber: existingOrder.order_number };
  }

  let createdOrderId: number | null = null;
  let createdOrderNumber: string | null = null;
  let createdCustomerId: string | null = null;
  let billId: number | null = null;
  let billNumber: string = '';
  const couponHolder: { value: CampaignCouponRow | null } = { value: null };
  const subtotal = Number(raw.subtotal || raw.total || 0);
  const taxAmount = Number(raw.tax_amount || 0);
  const delCharge = Number(raw.delivery_fee || 0);
  const convenienceFee = Number(raw.convenience_fee || raw.service_charge || 0);
  const grandTotal = Number(raw.total || (subtotal + taxAmount + delCharge + convenienceFee));
  const isPrepaid = (raw.payment_status || '').toLowerCase() === 'paid' || !!raw.payment_id;
  const paidAmount = isPrepaid ? grandTotal : Math.min(grandTotal, Number(raw.paid_amount || 0));
  const balance = Math.max(0, grandTotal - paidAmount);
  const paymentStatus = isPrepaid ? 'paid' : (paidAmount > 0 ? 'partially_paid' : 'unpaid');

  try {
    withTxn(() => {
      // 2. Resolve Customer
      let customerId: string | null = null;
      const cleanPhone = (raw.customer.phone || '').replace(/\D/g, '');
      if (cleanPhone) {
        const found = db.prepare('SELECT id FROM customers WHERE phone LIKE ? LIMIT 1').get(`%${cleanPhone.slice(-10)}`) as { id: string } | undefined;
        if (found) {
          customerId = found.id;
        } else {
          customerId = `cust-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
          db.prepare(`
            INSERT INTO customers (id, name, phone, address, notes, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'Registered via Website Online Order', ?, ?)
          `).run(customerId, raw.customer.name, raw.customer.phone, raw.customer.address || '', now(), now());
        }
      }
      createdCustomerId = customerId;

      // 3. Resolve Table (if dine-in)
      let tableId: string | null = null;
      const cleanType = raw.order_type.toLowerCase();
      const posType = cleanType === 'dine-in' ? 'dine_in' : (cleanType === 'delivery' ? 'delivery' : 'takeaway');

      if (posType === 'dine_in' && raw.table_number) {
        const cleanTableNum = raw.table_number.replace(/^table\s*/i, '').trim();
        const tableNum = cleanTableNum || raw.table_number.trim();
        const foundTable = db.prepare('SELECT id FROM tables WHERE number = ? OR id = ? LIMIT 1').get(tableNum, tableNum) as { id: string } | undefined;
        if (foundTable) {
          tableId = foundTable.id;
          db.prepare("UPDATE tables SET status = 'occupied', updated_at = ? WHERE id = ?").run(now(), tableId);
        } else {
          const newTableId = `tbl-${tableNum.toLowerCase().replace(/[^a-z0-9]/g, '-') || Date.now()}`;
          try {
            db.prepare(`
              INSERT INTO tables (id, number, capacity, status, is_active, created_at, updated_at)
              VALUES (?, ?, 4, 'occupied', 1, ?, ?)
            `).run(newTableId, tableNum, now(), now());
            tableId = newTableId;
          } catch {
            tableId = null;
          }
        }
      }

      // 4. Insert Order - Align order number with website token number if provided (e.g. TOK-0009)
      let orderNumber: string;
      const candidateNumber = (raw.order_number || (raw.order_id && raw.order_id.startsWith('TOK-') ? raw.order_id : '')).trim();
      if (candidateNumber.startsWith('TOK-')) {
        const existingWithNumberToday = db.prepare(`
          SELECT id FROM orders
          WHERE order_number = ?
            AND created_at >= ?
          LIMIT 1
        `).get(candidateNumber, businessDayStartUtc);

        if (!existingWithNumberToday) {
          orderNumber = candidateNumber;
          // Synchronize POS sequences table so subsequent counter orders won't collide
          try {
            const numPart = parseInt(candidateNumber.replace(/\D/g, ''), 10);
            if (!isNaN(numPart) && numPart > 0) {
              const tz = getSettingValue('timezone') || 'Asia/Kolkata';
              const bucket = dateStampInTimezone(tz);
              db.prepare(`
                INSERT INTO sequences (name, date, current_value)
                VALUES ('orders', ?, ?)
                ON CONFLICT(name, date) DO UPDATE SET current_value = MAX(current_value, excluded.current_value)
              `).run(bucket, numPart);
            }
          } catch {
            // ignore
          }
        } else {
          orderNumber = generateOrderNumber();
        }
      } else {
        orderNumber = generateOrderNumber();
      }
      const typeLabel = posType === 'dine_in' ? `Dine-In (${raw.table_number || 'No Table'})` : (posType === 'delivery' ? 'Delivery' : 'Takeaway');
      const payTag = isPrepaid ? ` [PAID: ${raw.payment_method || 'Online'} - Ref: ${raw.payment_id || 'Razorpay'}]` : ' [PAYMENT DUE: Cash/Counter]';
      const tokenTag = raw.order_number ? ` [Token: ${raw.order_number}]` : '';
      const notes = `[Online: ${raw.order_id}]${tokenTag} ${typeLabel}${payTag}${raw.special_instructions ? ' | ' + raw.special_instructions : ''}`.trim();

      const defaultUser = db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
      const userId = defaultUser?.id || null;

      const insertOrderStmt = db.prepare(`
        INSERT INTO orders (
          order_number, table_id, customer_id, user_id, type,
          delivery_address, special_instructions, status,
          subtotal, tax_amount, delivery_charge, service_charge, total,
          online_platform, external_order_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, 'website', ?, ?, ?)
      `);

      const res = insertOrderStmt.run(
        orderNumber,
        tableId,
        customerId,
        userId,
        posType,
        raw.customer.address || null,
        notes,
        subtotal,
        taxAmount,
        delCharge,
        convenienceFee,
        grandTotal,
        raw.order_id,
        now(),
        now(),
      );

      const orderId = Number(res.lastInsertRowid);
      createdOrderId = orderId;
      createdOrderNumber = orderNumber;

      // 5. Insert Order Items & Deduct Stock
      const insertItemStmt = db.prepare(`
        INSERT INTO order_items (
          order_id, product_id, product_name, product_sku, unit_price,
          quantity, subtotal, total, special_instructions, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `);

      for (const it of raw.items) {
        // Match product in local DB
        let matchedProduct: any = null;
        if (it.id) {
          matchedProduct = db.prepare('SELECT * FROM products WHERE id = ?').get(it.id);
        }
        if (!matchedProduct && it.name) {
          matchedProduct = db.prepare('SELECT * FROM products WHERE LOWER(name) = ? LIMIT 1').get(it.name.toLowerCase().trim());
        }

        const productId = matchedProduct?.id || `ext-${Date.now()}`;
        const productName = matchedProduct?.name || it.name;
        const sku = matchedProduct?.sku || null;
        const unitPrice = Number(it.price || 0);
        const qty = Math.max(1, Number(it.quantity || 1));
        const lineTotal = Number(it.total || (unitPrice * qty));

        insertItemStmt.run(
          orderId,
          productId,
          productName,
          sku,
          unitPrice,
          qty,
          lineTotal,
          lineTotal,
          it.notes || null,
          now(),
          now(),
        );

        // Deduct inventory if tracked
        if (matchedProduct && matchedProduct.track_inventory === 1) {
          db.prepare(`
            UPDATE products
            SET stock_quantity = MAX(0, stock_quantity - ?),
                updated_at = ?
            WHERE id = ?
          `).run(qty, now(), matchedProduct.id);
        }
      }

      // 6. Generate Bill Entry
      billNumber = generateBillNumber();
      const paidAt = isPrepaid ? now() : null;

      let paymentDetails: string | null = null;
      if (isPrepaid) {
        const rawMethod = (raw.payment_method || 'online').toLowerCase();
        let methodTag = 'UPI';
        if (rawMethod.includes('card')) methodTag = 'Card';
        else if (rawMethod.includes('cash')) methodTag = 'Cash';
        else if (rawMethod.includes('netbanking')) methodTag = 'Net Banking';
        else if (rawMethod.includes('wallet')) methodTag = 'Wallet';
        else methodTag = 'UPI';

        paymentDetails = JSON.stringify([
          {
            method: methodTag,
            payment_method: methodTag,
            amount: paidAmount,
            reference: raw.payment_id || `Razorpay: ${raw.order_id}`,
            paid_at: paidAt,
          },
        ]);
      }

      const insertBillStmt = db.prepare(`
        INSERT INTO bills (
          bill_number, order_id, customer_id, subtotal, tax_amount,
          delivery_charge, service_charge, total, paid_amount, balance, payment_status,
          payment_details, paid_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const billRes = insertBillStmt.run(
        billNumber,
        orderId,
        customerId,
        subtotal,
        taxAmount,
        delCharge,
        convenienceFee,
        grandTotal,
        paidAmount,
        balance,
        paymentStatus,
        paymentDetails,
        paidAt,
        now(),
        now(),
      );
      billId = Number(billRes.lastInsertRowid);
      if (isPrepaid && billId && raw.customer?.phone) {
        try {
          couponHolder.value = issueCouponForBill({
            billId,
            orderId,
            billNumber,
            orderNumber,
            source: 'website',
            customerId,
            customerName: raw.customer.name,
            customerPhone: raw.customer.phone,
            billTotal: grandTotal,
            preassignedCouponCode: raw.coupon_code || null,
          });
        } catch { /* non-fatal */ }
      }
    });
  } catch (err: unknown) {
    console.error('[OnlineOrders] Transaction failure while saving order:', err);
    return { ok: false, error: (err as Error)?.message || 'Database transaction error' };
  }

  if (!createdOrderId || !createdOrderNumber) {
    return { ok: false, error: 'Failed to record order' };
  }

  console.log(`[OnlineOrders] Successfully created local order #${createdOrderNumber} (ID: ${createdOrderId}) from ${raw.order_id}`);

  // Broadcast to connected KDS screens
  try {
    notifyOrderUpdated();
  } catch (err: unknown) {
    console.warn('[OnlineOrders] Failed to broadcast KDS update:', (err as Error)?.message);
  }

  // 7. Auto Print KOT sequentially per station (serialized by printer queue in thermal.ts)
  let kotPrinted = false;
  let kotSkipped = false;
  let kotError: string | undefined;

  try {
    if (isKotPrintingEnabled()) {
      const orderData = db.prepare('SELECT * FROM orders WHERE id = ?').get(createdOrderId) as Record<string, unknown> | undefined;
      if (orderData) {
        if (orderData.table_id) {
          const t = db.prepare('SELECT number FROM tables WHERE id = ?').get(orderData.table_id as string) as { number?: string } | undefined;
          if (t?.number) orderData.table = { name: t.number };
        }
        if (orderData.customer_id) {
          const c = db.prepare('SELECT name FROM customers WHERE id = ?').get(orderData.customer_id as string) as { name?: string } | undefined;
          if (c?.name) orderData.customer = { name: c.name };
        }

        const effectiveItems = getEffectiveOrderItems(db, String(createdOrderId))
          .filter((item: any) => isKotItemPending(item?.status));
        let groups = routeItemsToStations(db, effectiveItems).filter((g) => g.items.length > 0);
        if (groups.length === 0 && effectiveItems.length > 0) {
          groups = [{ stationName: 'Kitchen', printer: null, items: effectiveItems }];
        }

        if (groups.length === 0) {
          kotSkipped = true;
        } else {
          const kotLanguage = resolveTenantKotLanguage(db);
          const useUnicode = getSettingValue('printer_use_unicode') === 'true';
          const arabicSetting = getSettingValue('printer_arabic_shaping');
          const arabicShapingOverride = arabicSetting === 'true' ? true : (arabicSetting === 'false' ? false : undefined);

          const stationErrors: string[] = [];
          let anyPrinted = false;
          for (const g of groups) {
            try {
              const res = await printStationKotWithRetry(
                orderData,
                g.items,
                g.stationName,
                useUnicode,
                g.printer,
                arabicShapingOverride,
                kotLanguage,
              );
              if (res.ok) {
                anyPrinted = true;
                console.log(`[OnlineOrders] KOT auto-printed successfully for station "${g.stationName}" (Order #${createdOrderNumber})`);
              } else {
                const detail = res.detail || 'KOT print failed';
                stationErrors.push(`${g.stationName}: ${detail}`);
                console.warn(`[OnlineOrders] KOT auto-print not dispatched for "${g.stationName}":`, detail);
              }
            } catch (e: unknown) {
              const msg = (e as Error)?.message || String(e);
              stationErrors.push(`${g.stationName}: ${msg}`);
              console.error(`[OnlineOrders] KOT print error for "${g.stationName}":`, msg);
            }
          }
          kotPrinted = anyPrinted && stationErrors.length === 0;
          if (stationErrors.length > 0) {
            kotError = stationErrors.join('; ');
          }
        }
      }
    } else {
      kotSkipped = true;
      console.log('[OnlineOrders] KOT printing skipped (disabled in store settings)');
    }
  } catch (printErr: unknown) {
    kotError = (printErr as Error)?.message || 'Automatic KOT trigger failed';
    console.error('[OnlineOrders] Automatic KOT trigger failed:', kotError);
  }

  for (const listener of orderIngestedListeners) {
    try {
      listener({
        id: createdOrderId,
        orderNumber: createdOrderNumber,
        order: raw,
        kotPrinted,
        kotSkipped,
        ...(kotError ? { kotError } : {}),
      });
    } catch (listenerErr: unknown) {
      console.warn('[OnlineOrders] Listener callback error:', (listenerErr as Error)?.message);
    }
  }

  // 8. Auto Send Bill Receipt via WhatsApp with Digital Receipt Link
  try {
    const storeName = getSettingValue('restaurant_name') || getSettingValue('business_name') || 'Five Star';
    const storePhone = getSettingValue('phone') || '+919886426278';
    const storeAddress = getSettingValue('address') || 'BH Rd, Binnamangala, Nelmangala.';
    const syncUrl = getSettingValue('live_sync_url') || 'https://fivestarnelamangala.in/dashboard/sync.php';
    const apiKey = getSettingValue('live_sync_key') || 'fivestar_pos_2026';

    let baseDomain = 'https://fivestarnelamangala.in';
    try {
      const parsed = new URL(syncUrl);
      baseDomain = `${parsed.protocol}//${parsed.host}`;
    } catch {
      // fallback
    }

    const receiptId = raw.order_id || `REC-${createdOrderNumber}`;
    const receiptUrl = `${baseDomain}/bill.php?id=${encodeURIComponent(createdOrderNumber || receiptId)}`;

    // Publish official thermal bill snapshot to web server for 4-day retention
    const receiptPayload = {
      receipt_id: receiptId,
      order_number: createdOrderNumber,
      original_token: raw.order_number || '',
      bill_number: billNumber,
      online_order_id: raw.order_id,
      customer_name: raw.customer.name,
      customer_phone: raw.customer.phone,
      order_type: raw.order_type === 'dine-in' ? 'Dine-In' : 'Takeaway',
      table_number: raw.table_number || '',
      created_date_formatted: new Date().toLocaleString('en-IN', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: 'numeric', minute: '2-digit', second: '2-digit',
        hour12: true,
      }),
      items: raw.items.map((it) => ({
        name: it.name,
        quantity: Math.max(1, Number(it.quantity || 1)),
        price: Number(it.price || 0),
        total: Number(it.total || (Number(it.price || 0) * Math.max(1, Number(it.quantity || 1)))),
      })),
      subtotal,
      tax_amount: taxAmount,
      delivery_charge: 0.0,
      service_charge: convenienceFee,
      convenience_fee: convenienceFee,
      total: grandTotal,
      paid_amount: paidAmount,
      balance,
      payment_status: paymentStatus.toUpperCase(),
      payment_method: (raw.payment_method || (isPrepaid ? 'ONLINE' : 'CASH')).toUpperCase(),
      payment_id: raw.payment_id || '',
      ...(couponHolder.value ? { coupon_code: couponHolder.value.coupon_code, coupon_points: couponHolder.value.points } : {}),
      store_name: storeName,
      store_address: storeAddress,
      store_phone: storePhone,
    };

    let publishEndpoint = syncUrl;
    if (!publishEndpoint.includes('action=')) {
      publishEndpoint += (publishEndpoint.includes('?') ? '&' : '?') + 'action=publish_receipt';
    }

    fetch(publishEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey,
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(receiptPayload),
      signal: AbortSignal.timeout(4000),
    }).catch((pubErr) => {
      console.warn('[OnlineOrders] Failed to push receipt to cloud (non-fatal):', pubErr?.message);
    });

    const itemsSummary = raw.items.map((it, idx) => `${idx + 1}. ${it.name} x ${it.quantity} = ₹${it.total || (it.price * it.quantity)}`).join('\n');

    let typeStr = raw.order_type === 'dine-in' ? 'Dine-In' : 'Takeaway';
    if (raw.table_number) {
      typeStr += ` (Table ${raw.table_number})`;
    }

    let waText = `🍗 *${storeName.toUpperCase()}* 🍗\n`;
    waText += `*Thank You for Your Order!* 🙏\n\n`;
    waText += `*Order No:* #${createdOrderNumber}\n`;
    waText += `*Invoice No:* ${billNumber}\n`;
    waText += `*Customer:* ${raw.customer.name}\n`;
    waText += `*Fulfillment:* ${typeStr}\n`;
    if (isPrepaid) {
      waText += `*Payment:* ✅ PAID ONLINE via Razorpay (${raw.payment_method || 'UPI'} - Ref: ${raw.payment_id || 'Instant'})\n`;
    } else {
      waText += `*Payment:* 💵 Pay at Counter / UPI\n`;
    }
    waText += `*Kitchen Status:* Preparing Freshly 👨‍🍳\n\n`;
    waText += `*─── ORDERED ITEMS ───*\n${itemsSummary}\n\n`;
    waText += `*─── BILLING BREAKDOWN ───*\n`;
    waText += `Food Subtotal: ₹${subtotal}\n`;
    if (convenienceFee > 0) waText += `Online Convenience Fee (2%): ₹${convenienceFee}\n`;
    if (taxAmount > 0) waText += `GST (5% Included): ₹${taxAmount}\n`;
    waText += `*TOTAL AMOUNT: ₹${grandTotal}*\n`;
    if (isPrepaid) {
      waText += `*Amount Paid:* ₹${paidAmount} (Paid in Full)\n`;
      waText += `*Balance Due:* ₹0.00\n\n`;
    } else {
      waText += `*Balance Due:* ₹${balance}\n\n`;
    }
    waText += `📄 *VIEW / DOWNLOAD OFFICIAL BILL RECEIPT:*\n`;
    waText += `👉 ${receiptUrl}\n`;
    waText += `_(Secure digital receipt link active for 4 days)_\n\n`;
    waText += `------------------------------------------\n`;
    waText += `${storeAddress}\n`;
    if (storePhone) waText += `Ph: ${storePhone}\n\n`;
    waText += `Thank you for visiting ${storeName}! ✨\n`;
    waText += `Powered by DinZin (dinzin.in)`;

    const cleanGrandTotal = String(grandTotal).replace(/^[₹$\s]+/, '');
    const payStatus = isPrepaid
      ? `PAID ONLINE (${raw.payment_method || 'UPI'})`
      : 'Pay at Counter';
    const resolvedStorePhone = getSettingValue('phone') || getSettingValue('business_phone') || getSettingValue('whatypie_sender_phone') || storePhone || '+91 93533 33945';

    const wpCfg = whatypie.getWhatyPieConfig();
    const tplContext: whatypie.TemplateVariableContext = {
      businessName: storeName,
      orderNumber: createdOrderNumber ?? undefined,
      billNumber: billNumber ?? undefined,
      totalAmount: cleanGrandTotal,
      currency: getSettingValue('currency') || 'INR',
      currencySymbol: getSettingValue('currency_symbol') || '₹',
      customerName: raw.customer.name || 'Valued Customer',
      stageLabel: isPrepaid ? 'PAID' : 'Pay at Counter',
      orderType: typeStr,
      itemsSummary,
      paymentStatus: payStatus,
      receiptUrl,
      storePhone: resolvedStorePhone,
    };
    // Build ordered variable list matching approved fivestar_bill_receipt template slots:
    // {{1}}: storeName, {{2}}: orderNumber, {{3}}: billNumber, {{4}}: customerName, {{5}}: type,
    // {{6}}: total, {{7}}: paymentStatus, {{8}}: receiptUrl, {{9}}: storePhone, {{10}}: itemsSummary
    const tplVars: string[] = wpCfg.templateBill
      ? [
        storeName,                                      // {{1}} Business Name
        createdOrderNumber ?? '',                       // {{2}} Order No
        billNumber ?? '',                               // {{3}} Invoice No
        raw.customer.name || 'Valued Customer',         // {{4}} Customer Name
        typeStr,                                        // {{5}} Order Type
        cleanGrandTotal,                                // {{6}} Total Amount
        payStatus,                                      // {{7}} Payment Status
        receiptUrl,                                     // {{8}} Digital Bill Receipt URL
        resolvedStorePhone,                             // {{9}} Store Phone
        itemsSummary,                                   // {{10}} Items Ordered list
      ]
      : [];
    void sendOrderWhatsAppMessage({
      phone: raw.customer.phone,
      message: waText,
      billId,
      customerId: createdCustomerId,
      templateContext: tplContext,
      templateVariables: tplVars.length > 0 ? tplVars : undefined,
    }).finally(() => {
      const issuedCoupon = couponHolder.value;
      if (issuedCoupon && !issuedCoupon.whatsapp_sent) {
        whatypie.sendCampaignCouponWhatsApp({
          phone: issuedCoupon.customer_phone_raw || raw.customer.phone,
          couponCode: issuedCoupon.coupon_code,
          billNumber: issuedCoupon.bill_number,
          billTotal: issuedCoupon.bill_total,
          points: issuedCoupon.points,
          customerName: issuedCoupon.customer_name,
          billId,
          customerId: createdCustomerId,
          userId: 'system',
        }).catch((couponWaErr) => {
          console.error('[OnlineOrders] Coupon WhatsApp trigger failed:', couponWaErr?.message);
        });
      }
    });
    if (couponHolder.value) {
      void pushCampaignCouponsToProduction().catch(() => {});
    }
  } catch (waErr: unknown) {
    console.error('[OnlineOrders] Automatic WhatsApp trigger failed:', (waErr as Error)?.message);
  }

  return {
    ok: true,
    orderId: createdOrderId,
    orderNumber: createdOrderNumber,
    kotPrinted,
    kotSkipped,
    ...(kotError ? { kotError } : {}),
  };
}

let lastOrdersEtag: string | null = null;
let lastOrdersModified: string | null = null;
let lastOrdersSyncUrl: string | null = null;
let lastPollState: { ok: boolean; status?: number; error?: string } = { ok: true };

export function getLastOnlineOrderPollState(): { ok: boolean; status?: number; error?: string } {
  return lastPollState;
}

export function resetOnlineOrdersPollingCaches(): void {
  lastOrdersEtag = null;
  lastOrdersModified = null;
  lastOrdersSyncUrl = null;
  lastPollState = { ok: true };
}

/** Poll pending online orders from shared host, process them, and send back acknowledgment */
export async function pollOnlineOrders(syncUrl: string, apiKey: string): Promise<number> {
  if (!syncUrl || !apiKey) return 0;

  if (lastOrdersSyncUrl !== syncUrl) {
    lastOrdersSyncUrl = syncUrl;
    lastOrdersEtag = null;
    lastOrdersModified = null;
  }

  try {
    const fetchUrl = syncUrl.includes('?')
      ? `${syncUrl}&action=get_orders`
      : `${syncUrl}?action=get_orders`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    const headers: Record<string, string> = {
      'X-API-Key': apiKey,
      'Authorization': `Bearer ${apiKey}`,
    };
    if (lastOrdersEtag) headers['If-None-Match'] = lastOrdersEtag;
    if (lastOrdersModified) headers['If-Modified-Since'] = lastOrdersModified;

    const res = await fetch(fetchUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (res.status === 304) {
      lastPollState = { ok: true, status: 304 };
      return 0;
    }

    if (!res.ok) {
      lastPollState = { ok: false, status: res.status, error: `HTTP ${res.status}` };
      console.warn(`[OnlineOrders] Polling failed with HTTP ${res.status}: ${res.statusText}`);
      return 0;
    }

    lastPollState = { ok: true, status: res.status };

    const etag = res.headers.get('etag');
    const lastMod = res.headers.get('last-modified');
    if (etag) lastOrdersEtag = etag;
    if (lastMod) lastOrdersModified = lastMod;

    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; orders?: RawOnlineOrder[] };
    const orders = data?.orders;
    if (!Array.isArray(orders) || orders.length === 0) {
      return 0;
    }

    console.log(`[OnlineOrders] Found ${orders.length} pending online order(s) on shared host`);
    const ackIds: string[] = [];
    let allIngested = true;

    for (const ord of orders) {
      if (!ord || !ord.order_id) continue;
      const result = await ingestOnlineOrder(ord);
      if (result.ok) {
        if (ord.order_id) ackIds.push(ord.order_id);
      } else {
        allIngested = false;
        console.error(`[OnlineOrders] Failed to ingest order ${ord.order_id}:`, result.error);
      }
    }

    // Acknowledge processed orders with shared host
    if (ackIds.length > 0) {
      const ackUrl = syncUrl.includes('?')
        ? `${syncUrl}&action=ack_orders`
        : `${syncUrl}?action=ack_orders`;

      try {
        const ackRes = await fetch(ackUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-API-Key': apiKey,
            'Authorization': `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ order_ids: ackIds, api_key: apiKey }),
          signal: AbortSignal.timeout(10000),
        });
        if (!ackRes.ok) {
          console.warn(`[OnlineOrders] Ack failed with HTTP ${ackRes.status}`);
        } else {
          console.log(`[OnlineOrders] Acknowledged ${ackIds.length} processed order(s)`);
        }
      } catch (e: unknown) {
        console.warn('[OnlineOrders] Ack failed:', (e as Error)?.message || e);
      }

      lastOrdersEtag = null;
      lastOrdersModified = null;
    } else if (!allIngested) {
      // Clear conditional cache so failed orders are retried instead of receiving 304.
      lastOrdersEtag = null;
      lastOrdersModified = null;
    }

    return ackIds.length;
  } catch (err: unknown) {
    const errMsg = (err as Error)?.message || String(err);
    lastPollState = { ok: false, error: errMsg };
    if ((err as { name?: string })?.name !== 'AbortError') {
      console.warn('[OnlineOrders] Polling error:', errMsg);
    }
    return 0;
  }
}
