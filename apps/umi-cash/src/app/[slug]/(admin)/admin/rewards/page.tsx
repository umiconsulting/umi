'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import type { RewardConfig, RewardConfigResponse, RewardPolicyConfig } from '@/types/api';
import { formatFullDateMX } from '@/lib/intl';
import { Button, Input, Label, Surface, Eyebrow } from '@/components/ui';
import { authedFetch } from '@/lib/authed-fetch';
import { extractApiError, safeStorageGet } from '@/lib/client-safety';

type TierForm = { visitsRequired: number; rewardName: string; rewardDescription: string; rewardCostMXN: string };

const EMPTY_TIER: TierForm = { visitsRequired: 10, rewardName: '', rewardDescription: '', rewardCostMXN: '' };

function tierFormFrom(c: RewardConfig): TierForm {
  return {
    visitsRequired: c.visitsRequired,
    rewardName: c.rewardName,
    rewardDescription: c.rewardDescription || '',
    rewardCostMXN: c.rewardCostCentavos > 0 ? String(c.rewardCostCentavos / 100) : '',
  };
}

function tierPayload(t: TierForm) {
  return {
    visitsRequired: t.visitsRequired,
    rewardName: t.rewardName,
    rewardDescription: t.rewardDescription,
    rewardCostCentavos: t.rewardCostMXN ? Math.round(parseFloat(t.rewardCostMXN) * 100) : 0,
  };
}

export default function RewardsPage() {
  const { slug } = useParams<{ slug: string }>();
  const [active, setActive] = useState<RewardConfig | null>(null);
  const [upgrade, setUpgrade] = useState<RewardConfig | null>(null);
  const [history, setHistory] = useState<RewardConfig[]>([]);
  const [policy, setPolicy] = useState<RewardPolicyConfig>({
    mode: 'accumulate',
    accumulationPolicy: 'accumulate',
    expiryDays: null,
    requireReceiptOnRedeem: false,
    startedAt: null,
  });
  const [accumulationPolicy, setAccumulationPolicy] = useState<'accumulate' | 'block_at_cap'>('accumulate');
  const [policyExpiryEnabled, setPolicyExpiryEnabled] = useState(false);
  const [policyExpiryDays, setPolicyExpiryDays] = useState<number>(30);
  const [requireReceiptOnRedeem, setRequireReceiptOnRedeem] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<TierForm>(EMPTY_TIER);
  // Optional upper tier of a two-tier ladder (e.g. 7 = capuccino, 9 = bebida rocas).
  const [upgradeOn, setUpgradeOn] = useState(false);
  const [upgradeForm, setUpgradeForm] = useState<TierForm>({ ...EMPTY_TIER, visitsRequired: 12 });
  const [message, setMessage] = useState('');
  const [messageIsSuccess, setMessageIsSuccess] = useState(false);
  const [role, setRole] = useState<string | null>(null);
  const [resyncing, setResyncing] = useState(false);
  const [resyncMessage, setResyncMessage] = useState('');

  useEffect(() => { setRole(safeStorageGet('userRole')); loadConfig(); }, [slug]);

  async function loadConfig() {
    const res = await authedFetch(slug, `/api/${slug}/admin/reward-config`);
    const data: RewardConfigResponse = await res.json();
    setActive(data.active);
    setUpgrade(data.upgrade ?? null);
    setHistory(data.history || []);
    const loadedPolicy: RewardPolicyConfig = data.policy ?? {
      mode: 'accumulate',
      accumulationPolicy: 'accumulate',
      expiryDays: null,
      requireReceiptOnRedeem: false,
      startedAt: null,
    };
    const resolvedAccumulation =
      loadedPolicy.accumulationPolicy ??
      (loadedPolicy.mode === 'single_cycle' ? 'block_at_cap' : 'accumulate');
    setPolicy(loadedPolicy);
    setAccumulationPolicy(resolvedAccumulation);
    setPolicyExpiryEnabled(loadedPolicy.expiryDays !== null);
    setPolicyExpiryDays(loadedPolicy.expiryDays ?? 30);
    setRequireReceiptOnRedeem(
      loadedPolicy.requireReceiptOnRedeem ?? loadedPolicy.mode === 'single_cycle',
    );
    if (data.active) setForm(tierFormFrom(data.active));
    if (data.upgrade) {
      setUpgradeOn(true);
      setUpgradeForm(tierFormFrom(data.upgrade));
    } else {
      setUpgradeOn(false);
      setUpgradeForm({ ...EMPTY_TIER, visitsRequired: (data.active?.visitsRequired ?? 10) + 2 });
    }
    setLoading(false);
  }

  const upgradeInvalid = upgradeOn && upgradeForm.visitsRequired <= form.visitsRequired;
  const expiryInvalid =
    policyExpiryEnabled && (!Number.isInteger(policyExpiryDays) || policyExpiryDays < 1 || policyExpiryDays > 365);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (role !== 'ADMIN') { setMessage('Solo los administradores pueden cambiar las recompensas.'); return; }
    if (upgradeInvalid) { setMessage('El segundo nivel debe requerir más visitas que el primero.'); setMessageIsSuccess(false); return; }
    if (expiryInvalid) { setMessage('La vigencia debe ser entre 1 y 365 días.'); setMessageIsSuccess(false); return; }
    const summary = upgradeOn
      ? `¿Cambiar a "${form.rewardName}" a las ${form.visitsRequired} visitas y "${upgradeForm.rewardName}" a las ${upgradeForm.visitsRequired}?`
      : `¿Cambiar la recompensa a "${form.rewardName}"?`;
    const accLabel =
      accumulationPolicy === 'block_at_cap'
        ? 'frenar visitas al completar el ciclo'
        : 'acumular recompensas';
    const expiryLabel = policyExpiryEnabled
      ? `vencen a los ${policyExpiryDays} días`
      : 'sin vencimiento';
    const receiptLabel = requireReceiptOnRedeem
      ? 'recibo obligatorio al canjear'
      : 'sin recibo obligatorio';
    const policySummary = `\nPolítica: ${accLabel} · ${expiryLabel} · ${receiptLabel} (aplica solo a recompensas nuevas).`;
    if (!confirm(`${summary}${policySummary}\n\nEl progreso de los clientes se conserva.`)) return;
    setSaving(true);
    setMessage('');

    const res = await authedFetch(slug, `/api/${slug}/admin/reward-config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...tierPayload(form),
        upgrade: upgradeOn ? tierPayload(upgradeForm) : null,
        policy: {
          accumulationPolicy,
          expiryDays: policyExpiryEnabled ? policyExpiryDays : null,
          requireReceiptOnRedeem,
        },
      }),
    });
    const data = await res.json();
    if (res.ok) { setMessage('Recompensa actualizada'); setMessageIsSuccess(true); await loadConfig(); }
    else { setMessage(extractApiError(data, 'No se pudo actualizar la recompensa')); setMessageIsSuccess(false); }
    setSaving(false);
  }

  // Re-render every customer's pass from current state, without changing anything.
  // The escape hatch for a pass that didn't pick up a settings change.
  async function handleResync() {
    if (role !== 'ADMIN') return;
    if (!confirm('¿Actualizar los pases de todos los clientes con la configuración actual?\n\nNo envía notificaciones; solo refresca lo que ven en su Wallet.')) return;
    setResyncing(true);
    setResyncMessage('');
    try {
      const res = await authedFetch(slug, `/api/${slug}/admin/reward-config/resync`, { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        const g = data.google ?? { total: 0, refreshed: 0, failed: 0 };
        setResyncMessage(`Pases actualizados · Apple: ${data.apple?.total ?? 0} · Google: ${g.refreshed}/${g.total}${g.failed ? ` (${g.failed} con error)` : ''}`);
      } else {
        setResyncMessage(extractApiError(data, 'No se pudieron actualizar los pases'));
      }
    } catch {
      setResyncMessage('Error de conexión al actualizar los pases');
    } finally {
      setResyncing(false);
    }
  }

  const PRESETS = ['Cookie de temporada', 'Americano helado', 'Latte helado', 'Café de la casa', 'Croissant', 'Pan de temporada'];
  const UPGRADE_PRESETS = ['Bebida rocas, frappé o caliente', 'Frappé grande', 'Bebida de especialidad', 'Postre + café'];

  if (loading) {
    return (
      <div className="p-4 max-w-lg mx-auto">
        <div className="animate-pulse space-y-4 mt-8">
          <div className="h-8 rounded-xl w-1/2" style={{ background: 'var(--color-surface-dark)' }} />
          <div className="h-40 rounded-2xl" style={{ background: 'var(--color-surface-dark)' }} />
        </div>
      </div>
    );
  }

  return (
    <div className="px-5 py-6 max-w-lg mx-auto">
      <h1 className="u-display text-[28px] font-semibold tracking-tight mb-1" style={{ color: 'var(--color-ink)' }}>Recompensas</h1>
      <p className="text-sm mb-6" style={{ color: 'var(--color-ink-light)' }}>
        Configura qué reciben los clientes al completar su ciclo de visitas
      </p>

      {active && (
        <div className="loyalty-card rounded-2xl p-6 text-white mb-6 relative z-10">
          <Eyebrow style={{ color: 'rgba(255,255,255,0.8)' }}>{upgrade ? 'Recompensas activas' : 'Recompensa activa'}</Eyebrow>
          <div className="u-display text-2xl font-semibold mt-2">{active.rewardName}</div>
          <div className="text-sm mt-1" style={{ color: 'rgba(255,255,255,0.85)' }}>
            {upgrade ? `A las ${active.visitsRequired} visitas` : `Cada ${active.visitsRequired} visitas`}
          </div>
          {active.rewardDescription && (
            <div className="text-xs mt-3" style={{ color: 'rgba(255,255,255,0.7)' }}>
              {active.rewardDescription}
            </div>
          )}
          {upgrade && (
            <div className="mt-4 pt-4" style={{ borderTop: '1px solid rgba(255,255,255,0.25)' }}>
              <div className="u-display text-xl font-semibold">{upgrade.rewardName}</div>
              <div className="text-sm mt-1" style={{ color: 'rgba(255,255,255,0.85)' }}>
                O sigue hasta las {upgrade.visitsRequired} visitas
              </div>
              {upgrade.rewardDescription && (
                <div className="text-xs mt-2" style={{ color: 'rgba(255,255,255,0.7)' }}>
                  {upgrade.rewardDescription}
                </div>
              )}
            </div>
          )}
          <div className="mt-4 pt-3 text-xs" style={{ borderTop: '1px solid rgba(255,255,255,0.2)', color: 'rgba(255,255,255,0.8)' }}>
            Política:{' '}
            {(policy.accumulationPolicy ?? (policy.mode === 'single_cycle' ? 'block_at_cap' : 'accumulate')) === 'block_at_cap'
              ? 'Frenar visitas al completar el ciclo'
              : 'Acumular recompensas'}
            {' · '}
            {policy.expiryDays != null ? `vencen en ${policy.expiryDays} días` : 'sin vencimiento'}
            {(policy.requireReceiptOnRedeem ?? policy.mode === 'single_cycle') ? ' · recibo obligatorio' : ''}
          </div>
        </div>
      )}

      {role === 'ADMIN' && active && (
        <Surface className="p-4 mb-4">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-semibold" style={{ color: 'var(--color-ink)' }}>Pases de clientes</div>
              <p className="text-xs mt-1" style={{ color: 'var(--color-ink-light)' }}>
                Los pases se actualizan solos al guardar. Si alguno no cambió, vuelve a enviarlos a todos.
              </p>
            </div>
            <button
              type="button"
              onClick={handleResync}
              disabled={resyncing}
              className="u-btn u-btn-secondary px-3 flex-shrink-0"
            >
              {resyncing ? 'Actualizando...' : 'Actualizar pases'}
            </button>
          </div>
          {resyncMessage && (
            <p className="text-xs mt-2" style={{ color: 'var(--color-ink)' }}>{resyncMessage}</p>
          )}
        </Surface>
      )}

      {role === 'ADMIN' ? (
        <form onSubmit={handleSave} className="space-y-4">
          <Surface className="p-4">
            <Label>Visitas para ganar recompensa</Label>
            <Input
              type="number"
              value={form.visitsRequired}
              onChange={(e) => setForm({ ...form, visitsRequired: parseInt(e.target.value) })}
              min={1}
              max={100}
              required
            />
          </Surface>

          <Surface className="p-4">
            <Label>Nombre de la recompensa</Label>
            <div className="flex flex-wrap gap-2 mb-3">
              {PRESETS.map((p) => {
                const on = form.rewardName === p;
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setForm({ ...form, rewardName: p })}
                    className="px-3 py-1.5 rounded-full text-xs font-medium transition-colors"
                    style={{
                      background: on ? 'var(--color-ink)' : 'var(--color-surface-dark)',
                      color: on ? '#fff' : 'var(--color-ink-light)',
                    }}
                  >
                    {p}
                  </button>
                );
              })}
            </div>
            <Input
              type="text"
              value={form.rewardName}
              onChange={(e) => setForm({ ...form, rewardName: e.target.value })}
              placeholder="Cookie de temporada"
              required
              maxLength={100}
            />
          </Surface>

          <Surface className="p-4">
            <Label>Costo del regalo (MXN)</Label>
            <p className="text-xs mb-2" style={{ color: 'var(--color-ink-light)' }}>
              Usado para calcular la rentabilidad del programa
            </p>
            <Input
              type="number"
              value={form.rewardCostMXN}
              onChange={(e) => setForm({ ...form, rewardCostMXN: e.target.value })}
              placeholder="Ej. 85"
              min="0"
              max="10000"
              step="0.01"
            />
          </Surface>

          <Surface className="p-4">
            <Label>Descripción (opcional)</Label>
            <textarea
              value={form.rewardDescription}
              onChange={(e) => setForm({ ...form, rewardDescription: e.target.value })}
              placeholder="Descripción para los clientes..."
              className="u-input"
              style={{ height: 'auto', padding: '14px 16px', resize: 'vertical' }}
              rows={3}
              maxLength={300}
            />
          </Surface>

          {/* Second tier — optional ladder above the standard reward */}
          <Surface className="p-4">
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={upgradeOn}
                onChange={(e) => setUpgradeOn(e.target.checked)}
                className="w-5 h-5 mt-0.5 rounded accent-coffee-dark flex-shrink-0"
              />
              <div>
                <div className="text-sm font-semibold" style={{ color: 'var(--color-ink)' }}>Segundo nivel (opcional)</div>
                <p className="text-xs mt-1" style={{ color: 'var(--color-ink-light)' }}>
                  Al llegar a {form.visitsRequired || '…'} visitas el cliente puede canjear {form.rewardName || 'la recompensa'} o seguir
                  acumulando hasta el segundo nivel por una recompensa mayor. Los sellos extra se ven de otro color en su tarjeta.
                </p>
              </div>
            </label>

            {upgradeOn && (
              <div className="mt-4 space-y-4">
                <div>
                  <Label>Visitas para el segundo nivel</Label>
                  <Input
                    type="number"
                    value={upgradeForm.visitsRequired}
                    onChange={(e) => setUpgradeForm({ ...upgradeForm, visitsRequired: parseInt(e.target.value) })}
                    min={form.visitsRequired + 1}
                    max={100}
                    required
                  />
                  {upgradeInvalid && (
                    <p className="text-xs mt-1" style={{ color: 'var(--color-danger)' }}>
                      Debe ser mayor que {form.visitsRequired}.
                    </p>
                  )}
                </div>
                <div>
                  <Label>Recompensa del segundo nivel</Label>
                  <div className="flex flex-wrap gap-2 mb-3">
                    {UPGRADE_PRESETS.map((p) => {
                      const on = upgradeForm.rewardName === p;
                      return (
                        <button
                          key={p}
                          type="button"
                          onClick={() => setUpgradeForm({ ...upgradeForm, rewardName: p })}
                          className="px-3 py-1.5 rounded-full text-xs font-medium transition-colors"
                          style={{
                            background: on ? 'var(--color-ink)' : 'var(--color-surface-dark)',
                            color: on ? '#fff' : 'var(--color-ink-light)',
                          }}
                        >
                          {p}
                        </button>
                      );
                    })}
                  </div>
                  <Input
                    type="text"
                    value={upgradeForm.rewardName}
                    onChange={(e) => setUpgradeForm({ ...upgradeForm, rewardName: e.target.value })}
                    placeholder="Bebida rocas, frappé o caliente"
                    required={upgradeOn}
                    maxLength={100}
                  />
                </div>
                <div>
                  <Label>Costo del regalo (MXN)</Label>
                  <Input
                    type="number"
                    value={upgradeForm.rewardCostMXN}
                    onChange={(e) => setUpgradeForm({ ...upgradeForm, rewardCostMXN: e.target.value })}
                    placeholder="Ej. 110"
                    min="0"
                    max="10000"
                    step="0.01"
                  />
                </div>
                <div>
                  <Label>Descripción (opcional)</Label>
                  <textarea
                    value={upgradeForm.rewardDescription}
                    onChange={(e) => setUpgradeForm({ ...upgradeForm, rewardDescription: e.target.value })}
                    placeholder="Ej. Cualquier bebida en las rocas, frappé o caliente del menú"
                    className="u-input"
                    style={{ height: 'auto', padding: '14px 16px', resize: 'vertical' }}
                    rows={2}
                    maxLength={300}
                  />
                </div>
              </div>
            )}
          </Surface>

          {/* Reward policy: 3 independent rules */}
          <Surface className="p-4 space-y-4">
            <div>
              <Label>Política de recompensas</Label>
              <p className="text-xs mt-1" style={{ color: 'var(--color-ink-light)' }}>
                Cada regla funciona de forma independiente y solo aplica a recompensas ganadas a partir de este cambio.
              </p>
            </div>
            <div className="space-y-2">
              <label
                className="flex items-start gap-3 p-3 rounded-xl cursor-pointer border transition-colors"
                style={{
                  borderColor: accumulationPolicy === 'accumulate' ? 'var(--color-ink)' : 'var(--color-surface-dark)',
                  background: accumulationPolicy === 'accumulate' ? 'var(--color-surface-dark)' : 'transparent',
                }}
              >
                <input
                  type="radio"
                  name="accumulationPolicy"
                  value="accumulate"
                  checked={accumulationPolicy === 'accumulate'}
                  onChange={() => setAccumulationPolicy('accumulate')}
                  className="mt-0.5 accent-coffee-dark"
                />
                <div>
                  <div className="text-sm font-semibold" style={{ color: 'var(--color-ink)' }}>Acumular recompensas</div>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--color-ink-light)' }}>
                    Los clientes pueden seguir sumando visitas y acumulando premios en su tarjeta.
                  </p>
                </div>
              </label>
              <label
                className="flex items-start gap-3 p-3 rounded-xl cursor-pointer border transition-colors"
                style={{
                  borderColor: accumulationPolicy === 'block_at_cap' ? 'var(--color-ink)' : 'var(--color-surface-dark)',
                  background: accumulationPolicy === 'block_at_cap' ? 'var(--color-surface-dark)' : 'transparent',
                }}
              >
                <input
                  type="radio"
                  name="accumulationPolicy"
                  value="block_at_cap"
                  checked={accumulationPolicy === 'block_at_cap'}
                  onChange={() => setAccumulationPolicy('block_at_cap')}
                  className="mt-0.5 accent-coffee-dark"
                />
                <div>
                  <div className="text-sm font-semibold" style={{ color: 'var(--color-ink)' }}>Frenar visitas al completar el ciclo</div>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--color-ink-light)' }}>
                    Al llegar a {upgradeOn ? upgradeForm.visitsRequired : form.visitsRequired} visitas, el cliente debe canjear su premio antes de sumar nuevas visitas.
                  </p>
                </div>
              </label>
            </div>

            <label className="flex items-start gap-3 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={policyExpiryEnabled}
                onChange={(e) => setPolicyExpiryEnabled(e.target.checked)}
                className="w-4 h-4 mt-0.5 rounded accent-coffee-dark flex-shrink-0"
              />
              <div>
                <div className="text-sm font-medium" style={{ color: 'var(--color-ink)' }}>
                  Poner límite de días para reclamar
                </div>
                <p className="text-xs mt-0.5" style={{ color: 'var(--color-ink-light)' }}>
                  El plazo empieza al desbloquear la recompensa. Solo aplica a recompensas ganadas a partir de este cambio.
                </p>
              </div>
            </label>
            {policyExpiryEnabled && (
              <div>
                <Label>Días para reclamar la recompensa</Label>
                <Input
                  type="number"
                  value={policyExpiryDays}
                  onChange={(e) => setPolicyExpiryDays(parseInt(e.target.value, 10) || 0)}
                  min={1}
                  max={365}
                  required
                />
                {expiryInvalid && (
                  <p className="text-xs mt-1" style={{ color: 'var(--color-danger)' }}>
                    Debe ser entre 1 y 365 días.
                  </p>
                )}
              </div>
            )}

            <label className="flex items-start gap-3 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={requireReceiptOnRedeem}
                onChange={(e) => setRequireReceiptOnRedeem(e.target.checked)}
                className="w-4 h-4 mt-0.5 rounded accent-coffee-dark flex-shrink-0"
              />
              <div>
                <div className="text-sm font-medium" style={{ color: 'var(--color-ink)' }}>
                  Exigir número de recibo al canjear
                </div>
                <p className="text-xs mt-0.5" style={{ color: 'var(--color-ink-light)' }}>
                  Pide al cajero capturar un folio de recibo obligatorio antes de entregar la recompensa.
                </p>
              </div>
            </label>
          </Surface>

          {message && (
            <div
              className="text-center text-sm font-medium"
              style={{ color: messageIsSuccess ? 'var(--color-success-ink)' : 'var(--color-danger)' }}
            >
              {message}
            </div>
          )}

          <Button type="submit" disabled={saving || !form.rewardName || (upgradeOn && !upgradeForm.rewardName) || upgradeInvalid || expiryInvalid} fullWidth>
            {saving ? 'Guardando...' : upgradeOn ? 'Guardar recompensas' : 'Guardar recompensa'}
          </Button>
        </form>
      ) : (
        <Surface className="p-4">
          <p className="text-sm" style={{ color: 'var(--color-ink-light)' }}>
            Solo los administradores pueden cambiar la configuración de recompensas.
          </p>
        </Surface>
      )}

      {history.length > 0 && (
        <div className="mt-8">
          <Eyebrow className="mb-3">Recompensas anteriores</Eyebrow>
          <Surface className="divide-y" style={{ borderColor: 'var(--color-surface-dark)' }}>
            {history.map((h) => (
              <div key={h.id} className="flex justify-between items-center px-4 py-3 text-sm">
                <div>
                  <div className="font-medium" style={{ color: 'var(--color-ink)' }}>{h.rewardName}</div>
                  <div className="text-xs mt-0.5" style={{ color: 'var(--color-ink-light)' }}>
                    Cada {h.visitsRequired} visitas
                  </div>
                </div>
                <div className="text-right text-xs" style={{ color: 'var(--color-ink-light)' }}>
                  {formatFullDateMX(new Date(h.activatedAt))}
                </div>
              </div>
            ))}
          </Surface>
        </div>
      )}
    </div>
  );
}
