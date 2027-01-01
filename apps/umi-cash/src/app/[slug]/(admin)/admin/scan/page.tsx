'use client';

import { useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import jsQR from 'jsqr';
import { centavosFromPesos, formatMXN, COMMON_TOPUP_AMOUNTS } from '@/lib/currency';
import { useTenant } from '@/context/TenantContext';
import { authedFetch } from '@/lib/authed-fetch';
import { extractApiError } from '@/lib/client-safety';
import { describeReadFailure, handleWriteFailure } from '@/lib/request-failure';
import {
  LoyaltyOperation,
  defaultActionsFromServer,
  toggleServerAction,
  selectedRequiresReceipt,
  selectedMaxRedeemQuantity,
  rewardExpiryLabel,
  loyaltyResponseMessage,
  rewardVisitCostLabel,
  defaultLoyaltyActions,
} from '@/lib/loyalty-operation';
import type { AvailableScanAction, RewardPolicyFields, RedemptionConfirmation } from '@/types/api';
import { VISIT_CAP_HINT, visitCapNotice } from '@/lib/visit-cap';

interface CardPreview {
  cardId: string;
  cardNumber: string;
  customer: { id?: string; name: string | null };
  card: RewardPolicyFields & {
    visitsThisCycle: number;
    visitsRequired: number;
    pendingRewards: number;
    balanceMXN: string;
    balanceCentavos: number;
    rewardName: string;
    /** Two-tier ladder: the lower tier and whether it can be cashed out right now. */
    baseReward: { visitsRequired: number; rewardName: string; ready: boolean; canRedeem?: boolean } | null;
    /** What a banked redemption hands over (ladder-aware). */
    pendingRewardName: string;
    visitLimitReached: boolean;
    lastVisitAt: string | null;
  };
  birthdayReward: { id: string; rewardName: string } | null;
  availableActions?: AvailableScanAction[];
}

interface ActionResult {
  success: boolean;
  message: string;
  detail?: string;
  redemption?: RedemptionConfirmation;
  history?: { id: string; redeemedAt: string; note: string | null }[];
  newBalanceMXN?: string;
}

export default function ScanPage() {
  const { slug } = useParams<{ slug: string }>();
  const tenant = useTenant();
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastScannedRef = useRef<string>('');
  const lastPayloadRef = useRef<string>('');

  const [manualInput, setManualInput] = useState('');
  const [scanning, setScanning] = useState(false);
  const [cameraError, setCameraError] = useState('');
  const [processing, setProcessing] = useState(false);

  // Step 2: preview loaded
  const [preview, setPreview] = useState<CardPreview | null>(null);

  // Selected loyalty actions to perform in one confirmation (visit / redeem / birthday redeem)
  const loyaltyOperation = useRef(new LoyaltyOperation());
  const loyaltyBusy = useRef(false);
  const [receipt, setReceipt] = useState('');
  const [redeemQuantity, setRedeemQuantity] = useState('1');
  const [selectedActions, setSelectedActions] = useState<Set<string>>(new Set());

  // Step 3: action result
  const [result, setResult] = useState<ActionResult | null>(null);

  // Cobrar saldo flow
  const [chargeAmount, setChargeAmount] = useState('');
  const [chargeNote, setChargeNote] = useState('');
  const [showCharge, setShowCharge] = useState(false);

  // Recargar saldo flow
  const [topupAmount, setTopupAmount] = useState('');
  const [topupNote, setTopupNote] = useState('');
  const [showTopup, setShowTopup] = useState(false);

  // Agregar sellos flow (multi-seal catch-up — only shown when tenant.multiSealEnabled)
  const [sealsCount, setSealsCount] = useState('1');
  const [showSeals, setShowSeals] = useState(false);

  // Stable per-operation idempotency tokens: reused if the operator re-taps after a
  // lost response (server dedups instead of double-charging/crediting), reset on
  // success or whenever the target card / amount / note changes.
  const chargeKeyRef = useRef<string>('');
  const topupKeyRef = useRef<string>('');
  const sealsKeyRef = useRef<string>('');
  useEffect(() => { chargeKeyRef.current = ''; }, [preview, chargeAmount, chargeNote]);
  useEffect(() => { topupKeyRef.current = ''; }, [preview, topupAmount, topupNote]);
  useEffect(() => { sealsKeyRef.current = ''; }, [preview, sealsCount]);

  // ── Camera ──────────────────────────────────────────────────────────────

  async function startCamera() {
    setCameraError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        videoRef.current.play();
      }
      setScanning(true);
      startQRDetection();
    } catch {
      setCameraError('No se pudo acceder a la cámara. Usa el campo manual.');
    }
  }

  function stopCamera() {
    if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setScanning(false);
  }

  function startQRDetection() {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const useBarcodeDetector = 'BarcodeDetector' in window;
    const detector = useBarcodeDetector
      ? new (window as any).BarcodeDetector({ formats: ['qr_code'] })
      : null;

    async function detect() {
      if (!videoRef.current || !streamRef.current) return;
      if (videoRef.current.readyState === videoRef.current.HAVE_ENOUGH_DATA) {
        canvas.width = videoRef.current.videoWidth;
        canvas.height = videoRef.current.videoHeight;
        ctx?.drawImage(videoRef.current, 0, 0);

        let value: string | null = null;
        try {
          if (detector) {
            const barcodes = await detector.detect(canvas);
            if (barcodes.length > 0) value = barcodes[0].rawValue;
          } else if (ctx) {
            const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(imageData.data, canvas.width, canvas.height);
            if (code) value = code.data;
          }
        } catch {}

        if (value && value !== lastScannedRef.current) {
          lastScannedRef.current = value;
          await loadPreview(value);
          setTimeout(() => { lastScannedRef.current = ''; }, 3000);
        }
      }
      if (streamRef.current) rafRef.current = requestAnimationFrame(detect);
    }
    rafRef.current = requestAnimationFrame(detect);
  }

  useEffect(() => { return () => stopCamera(); }, []);

  // ── Preview ──────────────────────────────────────────────────────────────

  async function loadPreview(payload: string) {
    if (processing || loyaltyOperation.current.pending) return;
    setProcessing(true);
    setResult(null);
    setShowCharge(false);
    setChargeAmount('');
    setShowTopup(false);
    setTopupAmount('');
    setShowSeals(false);
    setSealsCount('1');

    try {
      const res = await authedFetch(slug, `/api/${slug}/admin/scan/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ qrPayload: payload }),
      });

      const data = await res.json();
      if (res.ok) {
        lastPayloadRef.current = payload;
        setPreview(data);
        // Only the visit is pre-selected. Redemptions must be an explicit staff tap:
        // pre-checking REDEEM turned a routine confirm into an accidental canje when
        // the daily visit cap left it as the only armed action (a second scan of the
        // same card redeemed the customer's reward without anyone noticing).
        const defaults = defaultActionsFromServer(data.availableActions, data.card);
        setReceipt('');
        setRedeemQuantity('1');
        setSelectedActions(defaults);
        stopCamera();
      } else {
        setResult({ success: false, message: extractApiError(data, 'Error al leer la tarjeta') });
      }
    } catch (err) {
      // Preview only reads — nothing to have half-happened, so this one can say so.
      setResult({ success: false, ...describeReadFailure(err) });
    } finally {
      setProcessing(false);
    }
  }

  async function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!manualInput.trim()) return;
    await loadPreview(manualInput.trim());
    setManualInput('');
  }

  // ── Actions ──────────────────────────────────────────────────────────────

  async function doActions() {
    if (!preview || processing || loyaltyBusy.current || selectedActions.size === 0) return;
    const redeem = selectedActions.has('REDEEM') || selectedActions.has('REDEEM_BASE');
    const blockAtCap =
      preview.card.accumulationPolicy === 'block_at_cap' ||
      (preview.card.accumulationPolicy === undefined && preview.card.rewardPolicy === 'single_cycle');
    const requireReceipt = selectedRequiresReceipt(
      selectedActions,
      preview.availableActions,
      preview.card.requireReceiptOnRedeem ?? preview.card.rewardPolicy === 'single_cycle',
    );
    const maxRedeemQty = selectedMaxRedeemQuantity(
      selectedActions,
      preview.availableActions,
      blockAtCap ? preview.card.legacyPendingRewards || 1 : preview.card.pendingRewards || 1,
    );
    if (!loyaltyOperation.current.pending && requireReceipt && !receipt.trim()) return;
    const trimmedReceipt = receipt.trim();
    const request = loyaltyOperation.current.begin({
      qrPayload: lastPayloadRef.current,
      actions: Array.from(selectedActions),
      ...(redeem
        ? {
            redeemQuantity: selectedActions.has('REDEEM_BASE')
              ? 1
              : Math.min(maxRedeemQty, Math.max(1, Number(redeemQuantity) || 1)),
            ...(trimmedReceipt ? { externalReceiptNumber: trimmedReceipt } : {}),
          }
        : {}),
    });
    loyaltyBusy.current = true;
    setProcessing(true);
    setResult(null);

    try {
      const res = await authedFetch(slug, `/api/${slug}/admin/scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      const data = await res.json();
      if (res.ok && requireReceipt && redeem && !data.redemption) {
        throw new Error('La respuesta no confirma el canje.');
      }
      loyaltyOperation.current.finish(res.status);
      setResult({ success: res.ok, message: loyaltyResponseMessage(data), redemption: data.redemption });
      if (res.ok) {
        if (data.card) setPreview((previous) => previous ? { ...previous, card: { ...previous.card, ...data.card } } : previous);
        const refreshed = await authedFetch(slug, `/api/${slug}/admin/scan/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ qrPayload: lastPayloadRef.current }) }).catch(() => null);
        if (refreshed?.ok) {
          const freshPreview = await refreshed.json().catch(() => null);
          if (freshPreview) setPreview(freshPreview);
        }
        if (preview.customer.id) {
          const historyResponse = await authedFetch(slug, `/api/${slug}/admin/customers/${preview.customer.id}`).catch(() => null);
          const history = historyResponse?.ok ? await historyResponse.json().catch(() => null) : null;
          if (history) setResult((current) => current ? { ...current, history: history.recentRedemptions } : current);
        }
        setSelectedActions(new Set());
      }
    } catch (err) {
      setResult({
        success: false,
        ...handleWriteFailure(err, {
          slug,
          action: 'scan:actions',
          verifyHint: 'Vuelve a escanear la tarjeta para ver si ya se aplicó.',
        }),
      });
    } finally {
      loyaltyBusy.current = false;
      setProcessing(false);
    }
  }

  function toggleAction(key: string) {
    if (processing || loyaltyOperation.current.pending) return;
    const fallbackBlockAtCap =
      preview?.card.accumulationPolicy === 'block_at_cap' ||
      (preview?.card.accumulationPolicy === undefined && preview?.card.rewardPolicy === 'single_cycle');
    setSelectedActions((prev) => toggleServerAction(prev, key, preview?.availableActions, fallbackBlockAtCap));
  }

  async function doCharge(e: React.FormEvent) {
    e.preventDefault();
    if (!preview) return;
    setProcessing(true);
    setResult(null);

    let amountCentavos: number;
    try { amountCentavos = centavosFromPesos(chargeAmount); } catch {
      setResult({ success: false, message: 'Monto inválido' });
      setProcessing(false);
      return;
    }

    try {
      if (!chargeKeyRef.current) chargeKeyRef.current = crypto.randomUUID();
      const res = await authedFetch(slug, `/api/${slug}/admin/purchase`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: preview.cardId, amountCentavos, note: chargeNote, idempotencyKey: chargeKeyRef.current }),
      });
      const data = await res.json();
      if (res.ok) {
        chargeKeyRef.current = '';
        setResult({ success: true, message: `Cobrado: ${data.amountMXN}`, detail: `Nuevo saldo: ${data.newBalanceMXN}` });
        setPreview(null);
        setShowCharge(false);
        setChargeAmount('');
        setChargeNote('');
      } else {
        setResult({ success: false, message: extractApiError(data, 'Error al cobrar') });
      }
    } catch (err) {
      setResult({
        success: false,
        ...handleWriteFailure(err, {
          slug,
          action: 'scan:charge',
          verifyHint: 'Verifica el saldo del cliente antes de volver a cobrar.',
        }),
      });
    } finally {
      setProcessing(false);
    }
  }

  async function doTopup(e: React.FormEvent) {
    e.preventDefault();
    if (!preview) return;
    setProcessing(true);
    setResult(null);

    let amountCentavos: number;
    try { amountCentavos = centavosFromPesos(topupAmount); } catch {
      setResult({ success: false, message: 'Monto inválido' });
      setProcessing(false);
      return;
    }

    try {
      if (!topupKeyRef.current) topupKeyRef.current = crypto.randomUUID();
      const res = await authedFetch(slug, `/api/${slug}/admin/topup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: preview.cardId, amountCentavos, note: topupNote, idempotencyKey: topupKeyRef.current }),
      });
      const data = await res.json();
      if (res.ok) {
        topupKeyRef.current = '';
        setResult({ success: true, message: `Recarga exitosa: ${data.amountMXN}`, detail: `Nuevo saldo: ${data.newBalanceMXN}` });
        setPreview(null);
        setShowTopup(false);
        setTopupAmount('');
        setTopupNote('');
      } else {
        setResult({ success: false, message: extractApiError(data, 'Error al recargar') });
      }
    } catch (err) {
      setResult({
        success: false,
        ...handleWriteFailure(err, {
          slug,
          action: 'scan:topup',
          verifyHint: 'Verifica el saldo del cliente antes de volver a recargar.',
        }),
      });
    } finally {
      setProcessing(false);
    }
  }

  function reset() {
    if (processing || loyaltyOperation.current.pending) return;
    setPreview(null);
    setResult(null);
    setShowCharge(false);
    setChargeAmount('');
    setChargeNote('');
    setShowTopup(false);
    setTopupAmount('');
    setTopupNote('');
    setShowSeals(false);
    setSealsCount('1');
    setManualInput('');
  }

  async function doSeals(e: React.FormEvent) {
    e.preventDefault();
    if (!preview) return;
    const count = parseInt(sealsCount, 10);
    if (!Number.isInteger(count) || count < 1) {
      setResult({ success: false, message: 'Cantidad inválida' });
      return;
    }
    setProcessing(true);
    setResult(null);

    try {
      if (!sealsKeyRef.current) sealsKeyRef.current = crypto.randomUUID();
      const res = await authedFetch(slug, `/api/${slug}/admin/scan/seals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: preview.cardId, seals: count, idempotencyKey: sealsKeyRef.current }),
      });
      const data = await res.json();
      if (res.ok) {
        sealsKeyRef.current = '';
        setResult({ success: true, message: data.message ?? 'Sellos agregados' });
        setPreview(null);
        setShowSeals(false);
        setSealsCount('1');
      } else {
        setResult({ success: false, message: extractApiError(data, 'Error al agregar sellos') });
      }
    } catch (err) {
      setResult({
        success: false,
        ...handleWriteFailure(err, {
          slug,
          action: 'scan:seals',
          verifyHint: 'Vuelve a escanear la tarjeta para ver los sellos antes de reintentar.',
        }),
      });
    } finally {
      setProcessing(false);
    }
  }

  // ── Render ────────────────────────────────────────────────────────────────

  const progressPct = preview
    ? Math.round((preview.card.visitsThisCycle / preview.card.visitsRequired) * 100)
    : 0;

  return (
    <div className="px-5 py-5 max-w-lg mx-auto">
      <div className="u-fade-up mb-5">
        <div className="u-eyebrow mb-1.5">Escanear</div>
        <h1 className="u-display" style={{ fontSize: 32, fontWeight: 600, letterSpacing: '-0.02em', color: 'var(--color-ink)', margin: 0 }}>
          Apunta al QR del cliente
        </h1>
      </div>

      {/* ── Step 1: scan input (hidden once preview is loaded) ── */}
      {!preview && !result && (
        <>
          {/* Manual input */}
          <div className="u-surface p-5 mb-4">
            <div className="u-eyebrow mb-2">O ingresa manualmente</div>
            <form onSubmit={handleManualSubmit} className="flex gap-2">
              <input
                type="text"
                value={manualInput}
                onChange={(e) => setManualInput(e.target.value)}
                placeholder="Tarjeta o teléfono"
                className="u-input flex-1"
                autoFocus
                autoComplete="off"
                autoCapitalize="characters"
                disabled={processing}
              />
              <button type="submit" disabled={!manualInput || processing} className="u-btn u-btn-primary px-4">
                {processing ? '...' : 'Buscar'}
              </button>
            </form>
          </div>

          {/* Camera */}
          <div className="u-surface p-5 mb-4">
            <div className="relative bg-black rounded-xl overflow-hidden aspect-[4/3] mb-3">
              <video ref={videoRef} className="w-full h-full object-cover" playsInline muted />
              {!scanning && (
                <div className="absolute inset-0 flex items-center justify-center bg-coffee-dark/80">
                  <div className="text-center text-white">
                    <svg className="w-10 h-10 mx-auto mb-2 opacity-60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z" />
                      <circle cx="12" cy="13" r="4" />
                    </svg>
                    <p className="text-sm">Cámara apagada</p>
                  </div>
                </div>
              )}
              {scanning && (
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                  <div className="w-44 h-44 border-2 border-white/60 rounded-xl">
                    <div className="absolute top-0 left-0 w-6 h-6 border-t-4 border-l-4 border-white rounded-tl-lg" />
                    <div className="absolute top-0 right-0 w-6 h-6 border-t-4 border-r-4 border-white rounded-tr-lg" />
                    <div className="absolute bottom-0 left-0 w-6 h-6 border-b-4 border-l-4 border-white rounded-bl-lg" />
                    <div className="absolute bottom-0 right-0 w-6 h-6 border-b-4 border-r-4 border-white rounded-br-lg" />
                  </div>
                </div>
              )}
              {processing && (
                <div className="absolute inset-0 bg-coffee-dark/60 flex items-center justify-center">
                  <div className="text-white text-center">
                    <svg className="w-8 h-8 mx-auto mb-2 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                      <path d="M12 2a10 10 0 0110 10" strokeLinecap="round" />
                    </svg>
                    <p className="text-sm">Leyendo tarjeta...</p>
                  </div>
                </div>
              )}
            </div>
            {cameraError && <p className="text-amber-700 text-sm text-center mb-3 bg-amber-50 rounded-lg px-3 py-2">{cameraError}</p>}
            <button onClick={scanning ? stopCamera : startCamera} className={`u-btn ${scanning ? 'u-btn-secondary' : 'u-btn-primary'}`} style={{ width: '100%' }}>
              {scanning ? 'Detener cámara' : 'Activar cámara'}
            </button>
          </div>
        </>
      )}

      {/* ── Step 2: customer card + actions ── */}
      {preview && (!result || !result.success) && (
        <div className="space-y-4 animate-slide-up">
          {/* Customer info card */}
          <div className="u-surface p-5">
            <div className="flex items-start gap-3 mb-4">
              <div
                className="flex items-center justify-center"
                style={{
                  width: 52, height: 52, borderRadius: 16,
                  background: 'color-mix(in oklab, var(--color-brand) 15%, white)',
                  color: 'var(--color-brand-dark)',
                  fontFamily: '"Domus", serif', fontWeight: 600, fontSize: 20,
                }}
              >
                {(preview.customer.name ?? 'C').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase()}
              </div>
              <div className="flex-1 min-w-0">
                <p className="u-display truncate" style={{ fontSize: 20, fontWeight: 600, color: 'var(--color-ink)', margin: 0 }}>
                  {preview.customer.name ?? 'Cliente'}
                </p>
                <p className="text-xs font-mono mt-0.5" style={{ color: 'var(--color-ink-light)', letterSpacing: '0.08em' }}>{preview.cardNumber}</p>
              </div>
              <button disabled={processing || loyaltyOperation.current.pending} onClick={reset} className="p-1" style={{ color: 'var(--color-ink-light)' }}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>

            {/* Stats row */}
            <div className="grid grid-cols-3 gap-2 mb-4">
              {[
                { label: 'Visitas', value: <>{preview.card.visitsThisCycle}<span style={{ color: 'var(--color-ink-light)', fontSize: 14, fontWeight: 400 }}>/{preview.card.visitsRequired}</span></> },
                { label: 'Recompensas', value: preview.card.pendingRewards },
                { label: 'Saldo', value: preview.card.balanceMXN },
              ].map((s, i) => (
                <div key={i} className="rounded-xl p-3 text-center" style={{ background: 'var(--color-surface)' }}>
                  <p className="leading-none" style={{ fontFamily: '"Domus", serif', fontWeight: 600, fontSize: 20, color: 'var(--color-ink)' }}>{s.value}</p>
                  <p className="u-eyebrow mt-1.5" style={{ fontSize: 9 }}>{s.label}</p>
                </div>
              ))}
            </div>

            {/* Visit progress */}
            <div className="flex items-baseline justify-between mb-2">
              <span className="u-eyebrow" style={{ fontSize: 10 }}>Próxima recompensa</span>
              <span className="text-xs font-semibold" style={{ color: 'var(--color-brand)' }}>
                {preview.card.visitsThisCycle}/{preview.card.visitsRequired} · {preview.card.rewardName}
                {preview.card.baseReward && ` · ${preview.card.baseReward.rewardName} a las ${preview.card.baseReward.visitsRequired}`}
              </span>
            </div>
            <div className="u-progress-track">
              <div className="u-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
          </div>

          {(preview.card.accumulationPolicy === 'block_at_cap' ||
            preview.card.rewardPolicy === 'single_cycle' ||
            preview.card.nextRewardExpiresAt) && (
            <div className="u-surface p-4 text-sm space-y-1">
              {preview.card.visitBlockedReason && <p>Canjea la recompensa antes de registrar otra visita.</p>}
              {!!preview.card.legacyPendingRewards &&
                (preview.card.accumulationPolicy === 'block_at_cap' ||
                  preview.card.rewardPolicy === 'single_cycle') && (
                  <p>Saldo anterior: {preview.card.legacyPendingRewards} recompensas.</p>
                )}
              {preview.card.nextRewardExpiresAt && (
                <p>
                  Vence: {rewardExpiryLabel(preview.card.nextRewardExpiresAt, preview.card.merchantTimezone)} ({preview.card.merchantTimezone}).
                </p>
              )}
              {preview.card.availableRewards?.map((item, index) => (
                <p key={index}>
                  {item.quantity} × {item.rewardName}
                  {item.expiresAt ? ` · Vence: ${rewardExpiryLabel(item.expiresAt, preview.card.merchantTimezone)}` : ''}
                </p>
              ))}
              {(preview.card.accumulationPolicy === 'block_at_cap' ||
                preview.card.rewardPolicy === 'single_cycle') && (
                <>
                  <p>Elige una recompensa.</p>
                  <p>
                    {preview.card.baseReward
                      ? `Usa ${preview.card.baseReward.visitsRequired} visitas para ${preview.card.baseReward.rewardName} o ${preview.card.visitsRequired} para ${preview.card.rewardName}. Conserva las que sobren.`
                      : `Al llegar a ${preview.card.visitsRequired} visitas puedes canjear ${preview.card.rewardName}. Conserva las que sobren.`}
                  </p>
                </>
              )}
            </div>
          )}
          {/* Daily visit cap notice — without this the only trace was the greyed-out
              checkbox hint, and baristas read the silent stall as a broken scan. */}
          {preview.card.visitLimitReached && !preview.card.visitBlockedReason && (
            <div className="flex items-start gap-3 rounded-xl px-4 py-3 bg-amber-50 border border-amber-200">
              <svg className="flex-shrink-0 mt-0.5" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#b45309" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
              <div className="text-sm text-amber-800">
                {visitCapNotice(preview.card.lastVisitAt)}
              </div>
            </div>
          )}

          {/* Cobrar saldo form (inline) */}
          {showCharge ? (
            <div className="u-surface p-5 border-2 border-coffee-brand/20 bg-coffee-brand/5">
              <p className="text-sm font-semibold text-coffee-dark mb-3">Cobrar saldo</p>
              <form onSubmit={doCharge} className="space-y-3">
                <div className="grid grid-cols-4 gap-2">
                  {COMMON_TOPUP_AMOUNTS.map(({ label, centavos }) => (
                    <button
                      key={centavos}
                      type="button"
                      onClick={() => setChargeAmount(String(centavos / 100))}
                      disabled={centavos > preview.card.balanceCentavos}
                      className={`py-2 rounded-xl text-sm font-medium transition-colors disabled:opacity-30 ${
                        chargeAmount === String(centavos / 100) ? 'bg-coffee-dark text-white' : 'bg-white text-coffee-medium hover:bg-coffee-pale'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <input
                  type="number"
                  value={chargeAmount}
                  onChange={(e) => setChargeAmount(e.target.value)}
                  placeholder="Otro monto"
                  className="u-input"
                  min="0.01"
                  max={preview.card.balanceCentavos / 100}
                  step="0.01"
                  autoFocus
                />
                {chargeAmount && !isNaN(parseFloat(chargeAmount)) && (
                  <p className="text-sm text-coffee-medium -mt-1">= {formatMXN(Math.round(parseFloat(chargeAmount) * 100))}</p>
                )}
                <input
                  type="text"
                  value={chargeNote}
                  onChange={(e) => setChargeNote(e.target.value)}
                  placeholder="Nota (opcional)"
                  className="u-input"
                  maxLength={200}
                />
                <div className="flex gap-2">
                  <button type="button" onClick={() => { setShowCharge(false); setChargeAmount(''); }} className="u-btn u-btn-secondary flex-1">
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={!chargeAmount || processing || parseFloat(chargeAmount) <= 0}
                    className="u-btn u-btn-primary flex-1"
                  >
                    {processing ? 'Procesando...' : 'Confirmar cobro'}
                  </button>
                </div>
              </form>
            </div>

          /* Recargar saldo form (inline) */
          ) : showTopup ? (
            <div className="u-surface p-5 border-2 border-green-200 bg-green-50/50">
              <p className="text-sm font-semibold text-coffee-dark mb-3">Recargar saldo</p>
              <form onSubmit={doTopup} className="space-y-3">
                <div className="grid grid-cols-4 gap-2">
                  {COMMON_TOPUP_AMOUNTS.map(({ label, centavos }) => (
                    <button
                      key={centavos}
                      type="button"
                      onClick={() => setTopupAmount(String(centavos / 100))}
                      className={`py-2 rounded-xl text-sm font-medium transition-colors ${
                        topupAmount === String(centavos / 100) ? 'bg-coffee-dark text-white' : 'bg-white text-coffee-medium hover:bg-coffee-pale'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <input
                  type="number"
                  value={topupAmount}
                  onChange={(e) => setTopupAmount(e.target.value)}
                  placeholder="Otro monto"
                  className="u-input"
                  min="1"
                  max="10000"
                  step="0.01"
                  autoFocus
                />
                {topupAmount && !isNaN(parseFloat(topupAmount)) && (
                  <p className="text-sm text-coffee-medium -mt-1">= {formatMXN(Math.round(parseFloat(topupAmount) * 100))}</p>
                )}
                <input
                  type="text"
                  value={topupNote}
                  onChange={(e) => setTopupNote(e.target.value)}
                  placeholder="Nota (opcional)"
                  className="u-input"
                  maxLength={200}
                />
                <div className="flex gap-2">
                  <button type="button" onClick={() => { setShowTopup(false); setTopupAmount(''); }} className="u-btn u-btn-secondary flex-1">
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={!topupAmount || processing || parseFloat(topupAmount) <= 0}
                    className="w-full flex-1 bg-green-600 text-white px-6 py-3 rounded-xl font-semibold hover:bg-green-700 transition-colors active:scale-95 transform disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {processing ? 'Procesando...' : 'Confirmar recarga'}
                  </button>
                </div>
              </form>
            </div>

          /* Agregar sellos form (inline) */
          ) : showSeals ? (
            <div className="u-surface p-5 border-2 border-coffee-brand/20 bg-coffee-brand/5">
              <p className="text-sm font-semibold text-coffee-dark mb-1">Agregar sellos</p>
              <p className="text-xs mb-3" style={{ color: 'var(--color-ink-light)' }}>
                Para clientes que migraron de otro sistema. Se suman a su tarjeta actual.
              </p>
              <form onSubmit={doSeals} className="space-y-3">
                <input
                  type="number"
                  value={sealsCount}
                  onChange={(e) => setSealsCount(e.target.value)}
                  placeholder="Número de sellos"
                  className="u-input"
                  min="1"
                  max={preview.card.rewardPolicy === 'single_cycle' ? preview.card.visitsRequired - preview.card.visitsThisCycle : 50}
                  step="1"
                  autoFocus
                />
                {(() => {
                  const n = parseInt(sealsCount, 10);
                  if (!Number.isInteger(n) || n < 1) return null;
                  const req = preview.card.visitsRequired;
                  const total = preview.card.visitsThisCycle + n;
                  const single = preview.card.rewardPolicy === 'single_cycle';
                  const rewards = single ? 0 : Math.floor(total / req);
                  const cycle = single ? total : total % req;
                  return (
                    <p className="text-sm -mt-1" style={{ color: 'var(--color-ink-light)' }}>
                      Quedará en {cycle}/{req}
                      {rewards > 0 ? ` · +${rewards} recompensa${rewards === 1 ? '' : 's'}` : ''}
                    </p>
                  );
                })()}
                <div className="flex gap-2">
                  <button type="button" onClick={() => { setShowSeals(false); setSealsCount('1'); }} className="u-btn u-btn-secondary flex-1">
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={processing || !!preview.card.visitBlockedReason || !(parseInt(sealsCount, 10) >= 1) || (preview.card.rewardPolicy === 'single_cycle' && preview.card.visitsThisCycle + Number(sealsCount) > preview.card.visitsRequired)}
                    className="u-btn u-btn-primary flex-1"
                  >
                    {processing ? 'Procesando...' : 'Confirmar sellos'}
                  </button>
                </div>
              </form>
            </div>

          ) : (
            /* Action checklist + Confirmar */
            <div className="space-y-3">
              {(() => {
                type Choice = { key: string; label: string; sublabel: string; disabled: boolean; disabledHint?: string; tint?: 'brand' | 'amber' };
                const blockAtCap =
                  preview.card.accumulationPolicy === 'block_at_cap' ||
                  (preview.card.accumulationPolicy === undefined && preview.card.rewardPolicy === 'single_cycle');

                let choices: Choice[];
                if (Array.isArray(preview.availableActions) && preview.availableActions.length > 0) {
                  choices = preview.availableActions.map((item) => ({
                    key: item.action,
                    label: item.label,
                    sublabel: item.sublabel ?? '',
                    disabled: !item.enabled,
                    disabledHint: item.disabledReason ?? undefined,
                    tint:
                      item.tint === 'reward' || item.tint === 'base'
                        ? 'amber'
                        : item.tint === 'birthday'
                          ? 'brand'
                          : undefined,
                  }));
                } else {
                  const visitDisabled = defaultLoyaltyActions(preview.card).size === 0;
                  const redeemDisabled =
                    preview.card.pendingRewards === 0 ||
                    (blockAtCap && !preview.card.legacyPendingRewards && preview.card.visitsThisCycle < preview.card.visitsRequired);
                  const visitWaitLabel = preview.card.visitBlockedReason
                    ? 'Elige una recompensa antes de registrar otra visita'
                    : preview.card.visitLimitReached
                      ? VISIT_CAP_HINT
                      : null;
                  const base = preview.card.baseReward;
                  const nextVisit = preview.card.visitsThisCycle + 1;
                  const visitSublabel =
                    base && nextVisit <= base.visitsRequired
                      ? `${nextVisit}/${base.visitsRequired} hacia ${base.rewardName}`
                      : `${nextVisit}/${preview.card.visitsRequired} hacia ${preview.card.rewardName}`;
                  choices = [
                    {
                      key: 'VISIT',
                      label: 'Registrar visita',
                      sublabel: visitSublabel,
                      disabled: visitDisabled,
                      disabledHint: visitWaitLabel ?? undefined,
                    },
                    {
                      key: 'REDEEM',
                      label: 'Canjear recompensa',
                      sublabel:
                        blockAtCap && !preview.card.legacyPendingRewards
                          ? `${preview.card.rewardName} · ${rewardVisitCostLabel(preview.card.visitsThisCycle, preview.card.visitsRequired)}`
                          : (preview.card.pendingRewardName ?? preview.card.rewardName),
                      disabled: redeemDisabled,
                      disabledHint: redeemDisabled
                        ? blockAtCap && !preview.card.legacyPendingRewards && preview.card.visitsThisCycle < preview.card.visitsRequired
                          ? `Disponible a las ${preview.card.visitsRequired} visitas`
                          : 'Sin recompensas pendientes'
                        : undefined,
                      tint: 'amber',
                    },
                  ];
                  if (base && (base.canRedeem ?? base.ready)) {
                    const toTop = Math.max(1, preview.card.visitsRequired - preview.card.visitsThisCycle);
                    choices.push({
                      key: 'REDEEM_BASE',
                      label: `Canjear ${base.rewardName}`,
                      sublabel: `${rewardVisitCostLabel(preview.card.visitsThisCycle, base.visitsRequired)}${preview.card.visitsThisCycle < preview.card.visitsRequired ? ` · o continúa ${toTop} visita${toTop === 1 ? '' : 's'} para ${preview.card.rewardName}` : ''}`,
                      disabled: false,
                      tint: 'amber',
                    });
                  }
                  if (preview.birthdayReward) {
                    choices.push({
                      key: 'BIRTHDAY_REDEEM',
                      label: 'Canjear regalo de cumpleaños',
                      sublabel: preview.birthdayReward.rewardName,
                      disabled: false,
                      tint: 'brand',
                    });
                  }
                }

                const needsReceipt = selectedRequiresReceipt(
                  selectedActions,
                  preview.availableActions,
                  preview.card.requireReceiptOnRedeem ?? preview.card.rewardPolicy === 'single_cycle',
                );
                const maxRedeemQty = selectedMaxRedeemQuantity(
                  selectedActions,
                  preview.availableActions,
                  blockAtCap ? preview.card.legacyPendingRewards || 1 : preview.card.pendingRewards || 1,
                );
                const showQuantity = selectedActions.has('REDEEM') && maxRedeemQty > 1;
                const confirmCount = selectedActions.size;
                const confirmLabel = confirmCount === 0
                  ? 'Selecciona una acción'
                  : confirmCount === 1
                    ? 'Confirmar'
                    : `Confirmar (${confirmCount})`;

                return (
                  <>
                    <div className="u-surface p-3 space-y-1.5">
                      {choices.map((c) => {
                        const checked = selectedActions.has(c.key);
                        return (
                          <label
                            key={c.key}
                            className={`flex items-center gap-3 px-2 py-2.5 rounded-lg ${c.disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer hover:bg-coffee-pale/40'}`}
                          >
                            <input
                              type="checkbox"
                              checked={checked && !c.disabled}
                              disabled={c.disabled || processing || loyaltyOperation.current.pending}
                              onChange={() => !c.disabled && toggleAction(c.key)}
                              className="w-5 h-5 rounded accent-coffee-dark flex-shrink-0"
                            />
                            <div className="flex-1 min-w-0">
                              <div className="text-sm font-medium" style={{
                                color: c.tint === 'amber' ? '#92400e' : c.tint === 'brand' ? 'var(--color-brand-dark)' : 'var(--color-ink)',
                              }}>
                                {c.label}
                              </div>
                              <div className="text-xs mt-0.5 truncate" style={{ color: 'var(--color-ink-light)' }}>
                                {c.disabled && c.disabledHint ? c.disabledHint : c.sublabel}
                              </div>
                            </div>
                          </label>
                        );
                      })}
                    </div>

                    {(needsReceipt || showQuantity || (loyaltyOperation.current.pending && !processing)) && (
                      <div className="u-surface p-3 space-y-2">
                        {needsReceipt && (
                          <label className="block text-sm">Número de recibo
                            <input className="u-input" value={receipt} onChange={(e) => setReceipt(e.target.value)} disabled={processing || loyaltyOperation.current.pending} maxLength={200} />
                          </label>
                        )}
                        {showQuantity && (
                          <label className="block text-sm">Cantidad a canjear
                            <input className="u-input" type="number" min="1" max={maxRedeemQty} value={redeemQuantity} onChange={(e) => setRedeemQuantity(e.target.value)} disabled={processing || loyaltyOperation.current.pending} />
                          </label>
                        )}
                        {loyaltyOperation.current.pending && !processing && <p className="text-sm">La respuesta es incierta. Reintenta la misma operación para obtener el resultado.</p>}
                      </div>
                    )}
                    <button
                      onClick={doActions}
                      disabled={processing || confirmCount === 0 || (needsReceipt && !receipt.trim())}
                      className="w-full flex items-center justify-center gap-2 px-4 py-3.5 rounded-xl bg-coffee-dark text-white font-semibold text-sm disabled:opacity-40 hover:bg-coffee-medium transition-colors"
                    >
                      {processing ? 'Procesando...' : confirmLabel}
                    </button>
                  </>
                );
              })()}

              {/* Agregar sellos (multi-seal catch-up, gated per tenant) */}
              {tenant.multiSealEnabled && (
                <button
                  onClick={() => setShowSeals(true)}
                  disabled={processing || loyaltyOperation.current.pending || !!preview.card.visitBlockedReason || (preview.card.rewardPolicy === 'single_cycle' && preview.card.visitsThisCycle >= preview.card.visitsRequired)}
                  className="w-full flex items-center gap-3 px-4 py-3.5 rounded-xl bg-coffee-brand text-white font-semibold text-sm disabled:opacity-40 hover:opacity-90 transition-opacity"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="9" />
                    <line x1="12" y1="8" x2="12" y2="16" />
                    <line x1="8" y1="12" x2="16" y2="12" />
                  </svg>
                  <span className="flex-1 text-left">Agregar sellos</span>
                </button>
              )}

              {/* Top up balance */}
              {tenant.topupEnabled && (
                <button
                  onClick={() => setShowTopup(true)}
                  disabled={processing}
                  className="w-full flex items-center gap-3 px-4 py-3.5 rounded-xl bg-green-600 text-white font-semibold text-sm disabled:opacity-40 hover:bg-green-700 transition-colors"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                  <span className="flex-1 text-left">Recargar saldo</span>
                  <span className="text-white/70 text-xs">{preview.card.balanceMXN} actual</span>
                </button>
              )}

              {/* Charge balance */}
              {tenant.topupEnabled && (
                <button
                  onClick={() => setShowCharge(true)}
                  disabled={processing || preview.card.balanceCentavos === 0}
                  className="w-full flex items-center gap-3 px-4 py-3.5 rounded-xl bg-coffee-brand text-white font-semibold text-sm disabled:opacity-40 hover:opacity-90 transition-opacity"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="1" y="4" width="22" height="16" rx="2" ry="2" />
                    <line x1="1" y1="10" x2="23" y2="10" />
                  </svg>
                  <span className="flex-1 text-left">
                    {preview.card.balanceCentavos === 0 ? 'Sin saldo disponible' : 'Cobrar saldo'}
                  </span>
                  {preview.card.balanceCentavos > 0 && (
                    <span className="text-white/70 text-xs">{preview.card.balanceMXN} disp.</span>
                  )}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── Step 3: result ── */}
      {result && (
        <div className="u-fade-up space-y-4">
          <div className={`u-result-hero ${result.success ? 'ok' : 'err'}`}>
            <div className="flex items-center gap-3">
              <div
                className="flex items-center justify-center"
                style={{ width: 52, height: 52, borderRadius: 16, background: 'rgba(255,255,255,0.18)' }}
              >
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  {result.success
                    ? <polyline points="20 6 9 17 4 12" />
                    : <><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></>}
                </svg>
              </div>
              <div className="u-eyebrow" style={{ color: 'rgba(255,255,255,0.85)', fontSize: 10 }}>
                {result.success ? 'Éxito' : 'Error'}
              </div>
            </div>
            <div className="u-display" style={{ fontSize: 28, fontWeight: 600, marginTop: 16, letterSpacing: '-0.015em', lineHeight: 1.1 }}>
              {result.message}
            </div>
            {result.success && preview && <p className="mt-3">Visitas: {preview.card.visitsThisCycle}/{preview.card.visitsRequired}</p>}
            {result.redemption && (
              <div className="mt-3 text-sm space-y-1">
                <p>Canje: {result.redemption.quantity} · {result.redemption.items.map((item) => `${item.quantity} × ${item.rewardName}`).join(', ')}</p>
                <p>Recompensas restantes: {result.redemption.remainingRewards}</p>
                <p>Visitas restantes: {preview?.card.visitsThisCycle}</p>
                <p>
                  {result.redemption.externalReceiptNumber ? `Recibo: ${result.redemption.externalReceiptNumber} · ` : ''}
                  Operador: {result.redemption.operator.name}
                </p>
                <p>{rewardExpiryLabel(result.redemption.redeemedAt, preview?.card.merchantTimezone)}</p>
              </div>
            )}
            {result.history && result.history.length > 0 && <div className="mt-3 text-sm">
              <p>Historial actualizado</p>
              {result.history.map((entry) => <p key={entry.id}>{rewardExpiryLabel(entry.redeemedAt, preview?.card.merchantTimezone)} · {entry.note}</p>)}
            </div>}
            {result.detail && (
              <div style={{ marginTop: 8, fontSize: 14, opacity: 0.9, lineHeight: 1.5 }}>{result.detail}</div>
            )}
          </div>
          <button disabled={processing || loyaltyOperation.current.pending} onClick={reset} className="u-btn u-btn-primary" style={{ width: '100%' }}>
            Siguiente cliente
          </button>
        </div>
      )}
    </div>
  );
}
