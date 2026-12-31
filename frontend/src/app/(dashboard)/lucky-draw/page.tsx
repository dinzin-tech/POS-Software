'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import api from '@/lib/api';
import toast from 'react-hot-toast';
import {
  Trophy,
  Download,
  RefreshCw,
  Search,
  Play,
  RotateCcw,
  Maximize2,
  Minimize2,
  Ticket,
  Users,
  Coins,
  Calendar,
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  Sparkles,
  Tv,
  FileSpreadsheet,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';

interface CampaignConfig {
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

interface MemberCouponDetail {
  couponCode: string;
  billNumber: string | null;
  orderNumber: string | null;
  source: string;
  billTotal: number;
  points: number;
  issuedAt: string;
  status: string;
  prizeRank: number | null;
}

interface EligibleMember {
  customerPhone: string;
  customerPhoneMasked: string;
  customerName: string;
  totalVisits: number;
  totalOrderValue: number;
  totalPoints: number;
  couponCodes: string[];
  latestIssuedAt: string;
  coupons: MemberCouponDetail[];
}

interface DrawPrizeWinner {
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

interface LiveDrawState {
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

function getCampaignBadge(config: CampaignConfig | null): { label: string; className: string } {
  if (!config) return { label: 'Loading', className: 'bg-muted text-muted-foreground' };
  if (config.ended_at) return { label: 'Campaign Ended', className: 'bg-rose-500/15 text-rose-500 border-rose-500/30' };
  if (!config.is_active) return { label: 'Paused / Inactive', className: 'bg-slate-500/15 text-slate-400 border-slate-500/30' };
  if (config.currently_running) return { label: 'Active & Issuing', className: 'bg-emerald-500/15 text-emerald-500 border-emerald-500/30' };
  return { label: 'Scheduled / Outside Dates', className: 'bg-amber-500/15 text-amber-500 border-amber-500/30' };
}

function randomPreviewCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = 'FS-';
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

export default function LuckyDrawPage() {
  const currencyFmt = useFormatCurrency();
  const { formatDate } = useFormatDate();

  const [activeTab, setActiveTab] = useState<'members' | 'live-draw'>('members');
  const [config, setConfig] = useState<CampaignConfig | null>(null);
  const [members, setMembers] = useState<EligibleMember[]>([]);
  const [summary, setSummary] = useState({ totalMembers: 0, totalCoupons: 0, totalOrderValue: 0, totalPoints: 0 });
  const [draw, setDraw] = useState<LiveDrawState | null>(null);
  const [eligiblePool, setEligiblePool] = useState({ totalCoupons: 0, totalMembers: 0, totalPoints: 0 });

  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [exporting, setExporting] = useState<'csv' | 'xlsx' | null>(null);
  const [expandedPhones, setExpandedPhones] = useState<Record<string, boolean>>({});

  // Live stream state
  const [streamMode, setStreamMode] = useState(false);
  const [runningDraw, setRunningDraw] = useState(false);
  const [retryingSlot, setRetryingSlot] = useState<1 | 2 | 3 | null>(null);
  const [finalizing, setFinalizing] = useState(false);
  const [spinningSlots, setSpinningSlots] = useState<Record<1 | 2 | 3, string | null>>({ 1: null, 2: null, 3: null });
  const stageRef = useRef<HTMLDivElement | null>(null);

  const fetchData = useCallback(async (searchTerm: string = search) => {
    try {
      const [membersRes, drawRes] = await Promise.all([
        api.get('/campaign/members', { params: searchTerm ? { search: searchTerm } : undefined }),
        api.get('/campaign/draw'),
      ]);
      if (membersRes.data?.ok) {
        setConfig(membersRes.data.config);
        setMembers(membersRes.data.members || []);
        setSummary(membersRes.data.summary || { totalMembers: 0, totalCoupons: 0, totalOrderValue: 0, totalPoints: 0 });
      }
      if (drawRes.data?.ok) {
        setDraw(drawRes.data.draw || null);
        if (drawRes.data.eligiblePool) setEligiblePool(drawRes.data.eligiblePool);
      }
    } catch {
      toast.error('Failed to load Lucky Draw campaign data');
    } finally {
      setLoading(false);
    }
  }, [search]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchData(search);
    }, search === '' ? 0 : 220);
    return () => clearTimeout(timer);
  }, [search, fetchData]);

  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) {
        setStreamMode(false);
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const handleSyncProduction = async () => {
    setSyncing(true);
    try {
      const res = await api.post('/campaign/sync');
      if (res.data?.config) setConfig(res.data.config);
      await fetchData(search);
      if (res.data?.ok) {
        toast.success(`Synced with production (${res.data.pushedCount || 0} coupons synced)`);
      } else {
        toast.error(res.data?.error || 'Could not reach production server (offline cache active)');
      }
    } catch {
      toast.error('Failed to sync with production server');
    } finally {
      setSyncing(false);
    }
  };

  const handleExport = async (format: 'csv' | 'xlsx') => {
    setExporting(format);
    try {
      const res = await api.get('/campaign/export', {
        params: { format, ...(search ? { search } : {}) },
        responseType: 'blob',
      });
      const blob = new Blob([res.data]);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `eligible-coupon-members-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      toast.success(`Exported ${format.toUpperCase()} successfully`);
    } catch {
      toast.error(`Failed to export ${format.toUpperCase()}`);
    } finally {
      setExporting(null);
    }
  };

  const animateSlots = async (slots: Array<1 | 2 | 3>, durationMs = 1200) => {
    const couponPool = members.flatMap((m) => m.couponCodes);
    const pickDisplay = () =>
      couponPool.length > 0 ? couponPool[Math.floor(Math.random() * couponPool.length)] : randomPreviewCode();

    const maxTicks = Math.max(1, Math.ceil(durationMs / 75));
    let tick = 0;
    await new Promise<void>((resolve) => {
      const interval = setInterval(() => {
        tick += 1;
        const next: Record<1 | 2 | 3, string | null> = { 1: null, 2: null, 3: null };
        for (const s of slots) next[s] = pickDisplay();
        setSpinningSlots((prev) => ({
          1: slots.includes(1) ? next[1] : prev[1],
          2: slots.includes(2) ? next[2] : prev[2],
          3: slots.includes(3) ? next[3] : prev[3],
        }));
        if (tick >= maxTicks) {
          clearInterval(interval);
          setSpinningSlots({ 1: null, 2: null, 3: null });
          resolve();
        }
      }, 75);
    });
  };

  const handleRunDraw = async () => {
    setRunningDraw(true);
    try {
      const [res] = await Promise.all([
        api.post('/campaign/draw/run'),
        animateSlots([1, 2, 3], 1350),
      ]);
      if (res.data?.config) setConfig(res.data.config);
      if (res.data?.draw) {
        setDraw(res.data.draw);
        setEligiblePool(res.data.draw.eligiblePool);
        if (Array.isArray(res.data.draw.warnings) && res.data.draw.warnings.length > 0) {
          for (const w of res.data.draw.warnings) toast(w, { icon: '⚠️' });
        }
        toast.success('Winners selected for 1st, 2nd & 3rd prize!');
      }
      void fetchData(search);
    } catch (err: unknown) {
      setSpinningSlots({ 1: null, 2: null, 3: null });
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not run draw';
      toast.error(msg);
    } finally {
      setRunningDraw(false);
    }
  };

  const handleRetrySlot = async (slot: 1 | 2 | 3) => {
    if (!draw) return;
    setRetryingSlot(slot);
    try {
      const [res] = await Promise.all([
        api.post('/campaign/draw/retry', { drawId: draw.drawId, slot }),
        animateSlots([slot], 1100),
      ]);
      if (res.data?.draw) {
        setDraw(res.data.draw);
        toast.success(`Retried ${slot === 1 ? '1st' : slot === 2 ? '2nd' : '3rd'} Prize!`);
      }
      void fetchData(search);
    } catch (err: unknown) {
      setSpinningSlots({ 1: null, 2: null, 3: null });
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error || 'No more eligible coupons to retry';
      toast.error(msg);
    } finally {
      setRetryingSlot(null);
    }
  };

  const handleFinalizeDraw = async () => {
    if (!draw) return;
    setFinalizing(true);
    try {
      const res = await api.post('/campaign/draw/finalize', { drawId: draw.drawId });
      if (res.data?.draw) setDraw(res.data.draw);
      await fetchData(search);
      toast.success('Draw winners finalized & synced!');
    } catch {
      toast.error('Failed to finalize draw');
    } finally {
      setFinalizing(false);
    }
  };

  const handleResetDraw = async () => {
    try {
      const res = await api.post('/campaign/draw/reset');
      setDraw(res.data?.draw || null);
      toast.success('Draw stage reset');
    } catch {
      toast.error('Failed to reset draw');
    }
  };

  const toggleStreamFullscreen = async () => {
    if (!streamMode) {
      setActiveTab('live-draw');
      setStreamMode(true);
      try {
        if (stageRef.current?.requestFullscreen) {
          await stageRef.current.requestFullscreen();
        }
      } catch {
        // Fallback: overlay fullscreen inside viewport works even if browser denies requestFullscreen
      }
    } else {
      setStreamMode(false);
      if (document.fullscreenElement) {
        try {
          await document.exitFullscreen();
        } catch { /* ignore */ }
      }
    }
  };

  const statusBadge = useMemo(() => getCampaignBadge(config), [config]);

  const prizeSlots: Array<{
    slot: 1 | 2 | 3;
    rankTitle: string;
    accent: string;
    border: string;
    glow: string;
    crown: string;
  }> = [
    {
      slot: 1,
      rankTitle: config?.prize_1_label || '1st Prize',
      accent: 'from-amber-400 via-yellow-500 to-amber-600',
      border: 'border-amber-400/60',
      glow: 'shadow-[0_0_40px_-10px_rgba(245,158,11,0.45)]',
      crown: '🥇 1ST PRIZE',
    },
    {
      slot: 2,
      rankTitle: config?.prize_2_label || '2nd Prize',
      accent: 'from-slate-200 via-slate-300 to-slate-400',
      border: 'border-slate-300/45',
      glow: 'shadow-[0_0_30px_-12px_rgba(203,213,225,0.35)]',
      crown: '🥈 2ND PRIZE',
    },
    {
      slot: 3,
      rankTitle: config?.prize_3_label || '3rd Prize',
      accent: 'from-orange-400 via-amber-600 to-orange-700',
      border: 'border-orange-500/45',
      glow: 'shadow-[0_0_30px_-12px_rgba(234,88,12,0.35)]',
      crown: '🥉 3RD PRIZE',
    },
  ];

  const liveStageContent = (
    <div
      ref={stageRef}
      className={
        streamMode
          ? 'fixed inset-0 z-50 flex flex-col justify-between overflow-y-auto bg-gradient-to-br from-slate-950 via-[#0d111d] to-[#170f07] p-6 sm:p-10 text-white'
          : 'space-y-6 rounded-2xl border border-amber-500/20 bg-gradient-to-br from-slate-950 via-[#0f1524] to-[#1a1308] p-6 text-white shadow-xl'
      }
    >
      {/* Top Broadcast Banner */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-5">
        <div className="flex items-center gap-4">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-amber-400 to-orange-600 text-2xl font-black text-slate-950 shadow-lg">
            5★
          </div>
          <div>
            <div className="flex items-center gap-2.5">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-red-600/90 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-white">
                <span className="h-2 w-2 rounded-full bg-white animate-pulse" />
                Live Draw
              </span>
              <span className="text-xs font-medium uppercase tracking-widest text-amber-300/90">
                Weighted by Points (1 Pt = ₹1)
              </span>
            </div>
            <h2 className="mt-1 text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
              {config?.name || 'Five Star Lucky Draw'}
            </h2>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="rounded-xl border border-white/10 bg-white/5 px-3.5 py-2 text-xs">
            <span className="text-slate-400">Pool: </span>
            <strong className="font-mono text-white">{eligiblePool.totalMembers}</strong> members •{' '}
            <strong className="font-mono text-amber-300">{eligiblePool.totalCoupons}</strong> coupons •{' '}
            <strong className="font-mono text-emerald-400">{eligiblePool.totalPoints.toLocaleString()}</strong> pts
          </div>

          <Button
            onClick={handleRunDraw}
            disabled={runningDraw || retryingSlot !== null || eligiblePool.totalCoupons === 0}
            className="bg-gradient-to-r from-amber-400 to-orange-500 text-slate-950 font-extrabold hover:from-amber-300 hover:to-orange-400 shadow-lg px-6"
            size="lg"
          >
            <Play className="me-2 h-4 w-4 fill-current" />
            {runningDraw ? 'Drawing Winners...' : draw ? 'Re-Run Full Draw' : 'Run Lucky Draw'}
          </Button>

          <Button
            onClick={toggleStreamFullscreen}
            variant="outline"
            className="border-white/20 bg-white/10 text-white hover:bg-white/20"
            size="lg"
          >
            {streamMode ? (
              <>
                <Minimize2 className="me-2 h-4 w-4" />
                Exit Cast Mode
              </>
            ) : (
              <>
                <Maximize2 className="me-2 h-4 w-4" />
                YouTube Cast Mode
              </>
            )}
          </Button>
        </div>
      </div>

      {/* 3 Prize Cards Stage */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3 my-auto py-4">
        {prizeSlots.map(({ slot, rankTitle, accent, border, glow, crown }) => {
          const winner = draw?.prizes?.[slot] ?? null;
          const spinningCode = spinningSlots[slot];
          const isSpinningThis = spinningCode !== null;

          return (
            <div
              key={slot}
              className={`relative flex flex-col justify-between rounded-2xl border ${border} bg-slate-900/85 p-6 ${glow} transition-all`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className={`inline-block rounded-full bg-gradient-to-r ${accent} px-3 py-1 text-xs font-extrabold uppercase tracking-wider text-slate-950`}>
                    {crown}
                  </span>
                  {winner && !isSpinningThis && (
                    <span className="rounded-full border border-white/15 bg-white/5 px-2.5 py-0.5 text-[11px] font-medium text-slate-300">
                      {winner.selectionMode === 'preset' ? 'Admin Preset' : 'Weighted Auto'}
                    </span>
                  )}
                </div>

                <div className="mt-3 text-lg font-bold text-slate-200">{rankTitle}</div>

                <div className="my-5 rounded-xl border border-dashed border-amber-400/40 bg-black/40 px-4 py-6 text-center">
                  {isSpinningThis ? (
                    <div className="font-mono text-3xl sm:text-4xl font-black tracking-[0.18em] text-amber-300 animate-pulse">
                      {spinningCode}
                    </div>
                  ) : winner ? (
                    <>
                      <div className="text-[11px] font-semibold uppercase tracking-widest text-amber-300/80">
                        Winning Coupon
                      </div>
                      <div className="mt-1 font-mono text-3xl sm:text-4xl font-black tracking-[0.14em] text-amber-400">
                        {winner.couponCode}
                      </div>
                      <div className="mt-4 text-xl font-bold text-white">
                        {winner.customerName}
                      </div>
                      <div className="mt-1 font-mono text-sm text-slate-300">
                        {winner.customerPhoneMasked}
                      </div>
                      <div className="mt-3 flex items-center justify-center gap-3 text-xs text-slate-400">
                        <span className="rounded-md bg-emerald-500/15 px-2.5 py-1 font-semibold text-emerald-300">
                          {winner.memberTotalPoints.toLocaleString()} pts
                        </span>
                        <span>{winner.memberTotalVisits} visit(s)</span>
                      </div>
                    </>
                  ) : (
                    <div className="py-4 text-sm text-slate-400">
                      Ready for draw — click <strong className="text-amber-300">Run Lucky Draw</strong>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-2">
                <Button
                  onClick={() => handleRetrySlot(slot)}
                  disabled={!draw || !winner || runningDraw || retryingSlot !== null}
                  variant="outline"
                  className="w-full border-white/20 bg-white/5 text-white hover:bg-white/15 hover:text-white"
                >
                  <RotateCcw className={`me-2 h-4 w-4 ${retryingSlot === slot ? 'animate-spin' : ''}`} />
                  {retryingSlot === slot ? 'Retrying...' : `Retry ${slot === 1 ? '1st' : slot === 2 ? '2nd' : '3rd'} Prize`}
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Stage Footer Controls */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-white/10 pt-4 text-xs text-slate-400">
        <div className="flex flex-wrap items-center gap-2">
          {draw && draw.excludedCoupons.length > 0 && (
            <>
              <span>Skipped / Retried Coupons:</span>
              {draw.excludedCoupons.map((code) => (
                <span key={code} className="rounded bg-rose-500/20 px-2 py-0.5 font-mono text-rose-300 line-through">
                  {code}
                </span>
              ))}
            </>
          )}
          {(!draw || draw.excludedCoupons.length === 0) && (
            <span>If a winner is absent on stream, click Retry on that prize slot only — other prizes stay locked.</span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {draw && (
            <>
              <Button
                onClick={handleResetDraw}
                disabled={runningDraw || retryingSlot !== null}
                variant="ghost"
                size="sm"
                className="text-slate-300 hover:bg-white/10 hover:text-white"
              >
                Reset
              </Button>
              <Button
                onClick={handleFinalizeDraw}
                disabled={finalizing || draw.status === 'finalized'}
                size="sm"
                className="bg-emerald-500 text-slate-950 font-bold hover:bg-emerald-400"
              >
                <CheckCircle2 className="me-1.5 h-4 w-4" />
                {draw.status === 'finalized' ? 'Winners Saved' : finalizing ? 'Saving...' : 'Save & Finalize Winners'}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex-1 space-y-6 p-4 sm:p-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight">Lucky Draw &amp; Coupon Campaign</h1>
            <Badge variant="outline" className={statusBadge.className}>
              {statusBadge.label}
            </Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Minimum bill {currencyFmt(config?.min_amount ?? 699)} • 1 point per ₹1 spent
            {config?.start_date || config?.end_date
              ? ` • Campaign Dates: ${config.start_date || 'Any'} → ${config.end_date || 'Open'}`
              : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={handleSyncProduction} disabled={syncing}>
            <RefreshCw className={`me-2 h-4 w-4 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Syncing...' : 'Sync Production Rules'}
          </Button>
          <Button
            onClick={() => {
              setActiveTab('live-draw');
              void toggleStreamFullscreen();
            }}
            className="bg-amber-500 text-slate-950 font-semibold hover:bg-amber-400"
          >
            <Tv className="me-2 h-4 w-4" />
            YouTube Live Draw
          </Button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">Eligible Members</CardTitle>
            <Users className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold font-mono">{summary.totalMembers}</div>
            <p className="text-xs text-muted-foreground">Unique customers by phone</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">Issued Coupons</CardTitle>
            <Ticket className="h-4 w-4 text-amber-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold font-mono">{summary.totalCoupons}</div>
            <p className="text-xs text-muted-foreground">1 coupon per eligible bill</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">Eligible Order Value</CardTitle>
            <Coins className="h-4 w-4 text-emerald-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold font-mono">{currencyFmt(summary.totalOrderValue)}</div>
            <p className="text-xs text-muted-foreground">Combined qualifying spend</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">Total Campaign Points</CardTitle>
            <Sparkles className="h-4 w-4 text-amber-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold font-mono">{summary.totalPoints.toLocaleString()}</div>
            <p className="text-xs text-muted-foreground">
              {config?.default_coupon_1 || config?.default_coupon_2 || config?.default_coupon_3
                ? 'Preset coupon(s) synced from Admin'
                : 'Weighted draw active (1 pt = ₹1)'}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Main Tabs */}
      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as 'members' | 'live-draw')}>
        <TabsList>
          <TabsTrigger value="members" className="gap-2">
            <Users className="h-4 w-4" />
            Eligible Members ({members.length})
          </TabsTrigger>
          <TabsTrigger value="live-draw" className="gap-2">
            <Trophy className="h-4 w-4" />
            Live Draw Screen (YouTube Cast)
          </TabsTrigger>
        </TabsList>

        <TabsContent value="members" className="mt-4 space-y-4">
          <Card>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <CardTitle>Eligible Coupon Members</CardTitle>
                  <CardDescription>
                    Repeat visits by the same phone number are merged into one row showing combined order value, points, and all coupon codes.
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative w-64">
                    <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Search name, phone, FS-..."
                      className="pl-9"
                    />
                  </div>
                  <Button
                    variant="outline"
                    onClick={() => handleExport('csv')}
                    disabled={exporting !== null || members.length === 0}
                  >
                    <Download className="me-2 h-4 w-4" />
                    {exporting === 'csv' ? 'Exporting...' : 'Export CSV'}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => handleExport('xlsx')}
                    disabled={exporting !== null || members.length === 0}
                  >
                    <FileSpreadsheet className="me-2 h-4 w-4" />
                    {exporting === 'xlsx' ? 'Exporting...' : 'Export Excel'}
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {loading ? (
                <div className="py-12 text-center text-sm text-muted-foreground">Loading eligible members...</div>
              ) : members.length === 0 ? (
                <div className="py-12 text-center text-sm text-muted-foreground">
                  No eligible coupon members found for the current campaign window.
                </div>
              ) : (
                <div className="rounded-xl border overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-10" />
                        <TableHead>Customer Name</TableHead>
                        <TableHead>Phone Number</TableHead>
                        <TableHead className="text-right">Visits</TableHead>
                        <TableHead className="text-right">Total Order Value</TableHead>
                        <TableHead className="text-right">Total Points</TableHead>
                        <TableHead>Coupon Codes</TableHead>
                        <TableHead>Latest Bill</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {members.map((m) => {
                        const isExpanded = Boolean(expandedPhones[m.customerPhone]);
                        return (
                          <React.Fragment key={m.customerPhone}>
                            <TableRow
                              className="cursor-pointer hover:bg-muted/40"
                              onClick={() =>
                                setExpandedPhones((prev) => ({
                                  ...prev,
                                  [m.customerPhone]: !prev[m.customerPhone],
                                }))
                              }
                            >
                              <TableCell>
                                {isExpanded ? (
                                  <ChevronDown className="h-4 w-4 text-muted-foreground" />
                                ) : (
                                  <ChevronRight className="h-4 w-4 text-muted-foreground" />
                                )}
                              </TableCell>
                              <TableCell className="font-semibold">{m.customerName}</TableCell>
                              <TableCell className="font-mono text-sm">{m.customerPhone}</TableCell>
                              <TableCell className="text-right font-mono">{m.totalVisits}</TableCell>
                              <TableCell className="text-right font-mono font-semibold">
                                {currencyFmt(m.totalOrderValue)}
                              </TableCell>
                              <TableCell className="text-right font-mono font-bold text-emerald-600 dark:text-emerald-400">
                                {m.totalPoints.toLocaleString()} pts
                              </TableCell>
                              <TableCell>
                                <div className="flex flex-wrap gap-1.5">
                                  {m.coupons.map((c) => (
                                    <Badge
                                      key={c.couponCode}
                                      variant="outline"
                                      className={
                                        c.status === 'won'
                                          ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 font-mono'
                                          : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300 font-mono'
                                      }
                                    >
                                      {c.couponCode}
                                      {c.prizeRank ? ` (#${c.prizeRank})` : ''}
                                    </Badge>
                                  ))}
                                </div>
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                                <span className="inline-flex items-center gap-1">
                                  <Calendar className="h-3.5 w-3.5" />
                                  {formatDate(m.latestIssuedAt)}
                                </span>
                              </TableCell>
                            </TableRow>
                            {isExpanded && (
                              <TableRow className="bg-muted/20">
                                <TableCell colSpan={8} className="p-4">
                                  <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                                    Bill-by-Bill Breakdown ({m.coupons.length} eligible bills)
                                  </div>
                                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                                    {m.coupons.map((c) => (
                                      <div
                                        key={c.couponCode}
                                        className="flex items-center justify-between rounded-lg border bg-card px-3 py-2 text-xs"
                                      >
                                        <div>
                                          <div className="font-mono font-bold text-amber-600 dark:text-amber-400">
                                            {c.couponCode}
                                          </div>
                                          <div className="text-muted-foreground">
                                            {c.billNumber || c.orderNumber || '-'} • {c.source.toUpperCase()}
                                          </div>
                                          <div className="text-[11px] text-muted-foreground">
                                            {formatDate(c.issuedAt)}
                                          </div>
                                        </div>
                                        <div className="text-right">
                                          <div className="font-mono font-semibold">{currencyFmt(c.billTotal)}</div>
                                          <div className="font-mono text-emerald-600 dark:text-emerald-400">
                                            +{c.points} pts
                                          </div>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </TableCell>
                              </TableRow>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="live-draw" className="mt-4">
          {liveStageContent}
        </TabsContent>
      </Tabs>
    </div>
  );
}
