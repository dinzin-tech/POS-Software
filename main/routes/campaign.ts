import { Router, Request, Response } from 'express';
import { requireAnyPermission, requirePermission } from '../services/authorization';
import { asyncHandler } from '../middleware/async-handler';
import {
  buildEligibleMembersCsv,
  buildEligibleMembersXlsx,
  finalizeLiveDraw,
  getCampaignConfig,
  getEligibleMembers,
  getLatestDraw,
  listCampaignCoupons,
  pushCampaignCouponsToProduction,
  resetLiveDraw,
  retryDrawSlot,
  runLiveDraw,
  syncCampaignFromProduction,
  updateCampaignConfig,
} from '../services/campaign';

const router = Router();

router.get('/config', requireAnyPermission('reports.view', 'customers.view', 'pos.use'), asyncHandler(async (req: Request, res: Response) => {
  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  if (refresh) {
    const syncRes = await syncCampaignFromProduction();
    return res.json({ ok: true, config: syncRes.config, synced: syncRes.ok, syncError: syncRes.error });
  }
  return res.json({ ok: true, config: getCampaignConfig() });
}));

router.put('/config', requirePermission('settings.manage'), (req: Request, res: Response) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const config = updateCampaignConfig(body);
  res.json({ ok: true, config });
});

router.post('/sync', requireAnyPermission('reports.view', 'customers.view', 'settings.manage'), asyncHandler(async (req: Request, res: Response) => {
  const forceAll = req.body?.forceAll === true;
  const pullRes = await syncCampaignFromProduction();
  const pushRes = await pushCampaignCouponsToProduction({ forceAll });
  res.json({
    ok: pullRes.ok || pushRes.ok,
    config: pushRes.config || pullRes.config,
    pulled: pullRes.ok,
    pushed: pushRes.ok,
    pushedCount: pushRes.pushedCount,
    error: pushRes.error || pullRes.error || null,
  });
}));

router.get('/members', requireAnyPermission('reports.view', 'customers.view'), (req: Request, res: Response) => {
  const search = typeof req.query.search === 'string' ? req.query.search : undefined;
  const members = getEligibleMembers({ search });
  const totalCoupons = members.reduce((sum, m) => sum + m.totalVisits, 0);
  const totalOrderValue = members.reduce((sum, m) => sum + m.totalOrderValue, 0);
  const totalPoints = members.reduce((sum, m) => sum + m.totalPoints, 0);

  res.json({
    ok: true,
    config: getCampaignConfig(),
    summary: {
      totalMembers: members.length,
      totalCoupons,
      totalOrderValue: Number(totalOrderValue.toFixed(2)),
      totalPoints,
    },
    members,
  });
});

router.get('/coupons', requireAnyPermission('reports.view', 'customers.view'), (req: Request, res: Response) => {
  const search = typeof req.query.search === 'string' ? req.query.search : undefined;
  const coupons = listCampaignCoupons({ search, respectCampaignDates: true });
  res.json({ ok: true, coupons });
});

router.get('/export', requireAnyPermission('reports.view', 'customers.view'), asyncHandler(async (req: Request, res: Response) => {
  const format = String(req.query.format || 'csv').toLowerCase();
  const search = typeof req.query.search === 'string' ? req.query.search : undefined;
  const members = getEligibleMembers({ search });
  const stamp = new Date().toISOString().slice(0, 10);

  if (format === 'xlsx') {
    const buffer = await buildEligibleMembersXlsx(members);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="eligible-coupon-members-${stamp}.xlsx"`);
    return res.send(buffer);
  }

  const csv = buildEligibleMembersCsv(members);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="eligible-coupon-members-${stamp}.csv"`);
  return res.send('\uFEFF' + csv);
}));

router.get('/draw', requireAnyPermission('reports.view', 'customers.view'), (_req: Request, res: Response) => {
  const draw = getLatestDraw();
  const members = getEligibleMembers();
  const totalCoupons = members.reduce((sum, m) => sum + m.totalVisits, 0);
  const totalPoints = members.reduce((sum, m) => sum + m.totalPoints, 0);
  res.json({
    ok: true,
    config: getCampaignConfig(),
    draw,
    eligiblePool: {
      totalCoupons,
      totalMembers: members.length,
      totalPoints,
    },
  });
});

router.post('/draw/run', requireAnyPermission('reports.view', 'customers.view'), asyncHandler(async (req: Request, res: Response) => {
  // Best-effort refresh from production admin panel so preset default coupons are always latest.
  await syncCampaignFromProduction().catch(() => {});
  const userId = (req as Request & { user?: { userId?: string } }).user?.userId || null;
  const draw = runLiveDraw({ drawnByUserId: userId });
  void pushCampaignCouponsToProduction().catch(() => {});
  res.json({ ok: true, config: getCampaignConfig(), draw });
}));

router.post('/draw/retry', requireAnyPermission('reports.view', 'customers.view'), asyncHandler(async (req: Request, res: Response) => {
  const drawId = Number(req.body?.drawId);
  const slot = Number(req.body?.slot);
  if (!Number.isFinite(drawId) || ![1, 2, 3].includes(slot)) {
    return res.status(400).json({ ok: false, error: 'Valid drawId and slot (1, 2, or 3) are required.' });
  }
  const userId = (req as Request & { user?: { userId?: string } }).user?.userId || null;
  const draw = retryDrawSlot({ drawId, slot: slot as 1 | 2 | 3, drawnByUserId: userId });
  void pushCampaignCouponsToProduction().catch(() => {});
  return res.json({ ok: true, config: getCampaignConfig(), draw });
}));

router.post('/draw/finalize', requireAnyPermission('reports.view', 'customers.view'), asyncHandler(async (req: Request, res: Response) => {
  const drawId = Number(req.body?.drawId);
  if (!Number.isFinite(drawId)) {
    return res.status(400).json({ ok: false, error: 'Valid drawId is required.' });
  }
  const draw = finalizeLiveDraw(drawId);
  void pushCampaignCouponsToProduction().catch(() => {});
  return res.json({ ok: true, config: getCampaignConfig(), draw });
}));

router.post('/draw/reset', requireAnyPermission('reports.view', 'customers.view'), (_req: Request, res: Response) => {
  resetLiveDraw();
  res.json({ ok: true, draw: getLatestDraw() });
});

export { router as campaignRoutes };
