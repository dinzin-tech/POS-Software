import toast from 'react-hot-toast';
import api from '@/lib/api';
import type { Order } from '@/lib/types';
import { usePrinterStore } from '@/hooks/usePrinter';
import { usePosSettingsStore } from '@/store/pos-settings';

export interface OnlineOrderReceivedPayload {
  id: number;
  orderNumber: string;
  kotPrinted?: boolean;
  kotSkipped?: boolean;
  kotError?: string;
}

const handledOrderIds = new Set<number>();

function rememberHandledOrder(id: number): boolean {
  if (handledOrderIds.has(id)) return false;
  if (handledOrderIds.size >= 200) {
    const oldest = handledOrderIds.values().next().value;
    if (oldest !== undefined) handledOrderIds.delete(oldest);
  }
  handledOrderIds.add(id);
  return true;
}

/**
 * Surfaces online-order arrival notifications and dispatches WebUSB KOT
 * printing when the backend has no hardware printer for an active WebUSB setup.
 */
export async function handleOnlineOrderNotification(data: OnlineOrderReceivedPayload): Promise<void> {
  if (!rememberHandledOrder(data.id)) return;

  if (data.kotPrinted !== false || data.kotSkipped) {
    toast.success(`Online Order #${data.orderNumber} arrived!`, { duration: 6000 });
    return;
  }

  const printerState = usePrinterStore.getState();
  const { kotPrintingEnabled, autoPrintKot } = usePosSettingsStore.getState();

  if (
    kotPrintingEnabled &&
    autoPrintKot &&
    printerState.printMethod === 'escpos' &&
    !printerState.hardwarePrinter &&
    (printerState.status === 'connected' || Boolean(printerState.webusbPrinter))
  ) {
    try {
      const response = await api.get<{ order: Order }>(`/orders/${data.id}`);
      if (response.data?.order) {
        await printerState.printKot(
          response.data.order,
          response.data.order.items ? { items: response.data.order.items } : undefined,
        );
        toast.success(`Online Order #${data.orderNumber} arrived & KOT printed!`, { duration: 6000 });
        return;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'WebUSB KOT print failed';
      toast.error(`Online Order #${data.orderNumber} arrived, but KOT failed: ${msg}`, { duration: 8000 });
      return;
    }
  }

  toast.error(
    `Online Order #${data.orderNumber} arrived, but KOT print failed: ${data.kotError || 'Check printer connection'}`,
    { duration: 8000 },
  );
}
