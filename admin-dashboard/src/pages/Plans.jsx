import { useState, useEffect, useCallback } from 'react'
import { api } from '../api/client'
import { useToast } from '../components/Toast'
import { NETWORK_LOGOS } from '../lib/networkLogos'
import { Loader2, Save, Wifi, ToggleLeft, ToggleRight, RefreshCw, AlertTriangle, CheckCircle2 } from 'lucide-react'

// Registry order used everywhere by the app/web/DB (data_plans.network_id):
// 1=MTN, 2=Airtel, 3=Glo, 4=9mobile. This used to be reversed (2=Glo/3=Airtel),
// which made the dashboard show Airtel bundles under "Glo" and vice-versa.
const networkNames = { 1: 'MTN', 2: 'Airtel', 3: 'Glo', 4: '9mobile' }

function EditRow({ plan, onSave, onCancel, provider }) {
  const [price, setPrice] = useState(plan.retail_price || '')
  const [active, setActive] = useState(plan.is_active)
  const [saving, setSaving] = useState(false)
  const toast = useToast()

  const handleSave = async () => {
    const numPrice = Number(price)
    if (isNaN(numPrice) || numPrice <= 0) return toast.error('Enter a valid retail price')
    const buys = [Number(plan.buy_price || 0), Number(plan.alrahuz_buy_price || 0)]
    const maxBuy = Math.max(...buys)
    if (numPrice < maxBuy) return toast.error('Retail price must be ≥ highest buy price')

    setSaving(true)
    try {
      await api.post('/admin/plans/update-price', { plan_id: plan.row_id || plan.id, retail_price: numPrice, is_active: active })
      toast.success('Plan updated successfully')
      onSave()
    } catch (err) {
      toast.error(err.message)
    } finally {
      setSaving(false)
    }
  }

  if (provider === 'bigisub') {
    return (
      <tr className="table-row bg-brand-900/20">
        <td className="px-5 py-3">
          <p className="font-bold text-slate-100">{plan.volume}</p>
          <p className="text-xs font-medium text-slate-400">{plan.validity}</p>
        </td>
        <td className="px-5 py-3 text-xs font-semibold text-slate-300 font-mono">{plan.bigi_plan_id ? `#${plan.bigi_plan_id}` : '—'}</td>
        <td className="px-5 py-3 font-mono text-xs font-semibold text-slate-300">₦{Number(plan.buy_price || 0).toLocaleString()}</td>
        <td className="px-5 py-3">
          <div className="flex items-center gap-2">
          <span className="text-slate-400 text-sm">₦</span>
            <input type="number" value={price} onChange={e => setPrice(e.target.value)} className="input !w-28 !py-1.5" autoFocus />
          </div>
        </td>
        <td className="px-5 py-3">
          <button onClick={() => setActive(!active)} className="transition-colors">
            {active ? <ToggleRight size={24} className="text-emerald-500" /> : <ToggleLeft size={24} className="text-gray-300" />}
          </button>
        </td>
        <td className="px-5 py-3 text-right">
          <div className="flex gap-2 justify-end">
            <button onClick={onCancel} className="btn-secondary !px-3 !py-1.5 !text-xs">Cancel</button>
            <button onClick={handleSave} disabled={saving} className="btn-primary !px-3 !py-1.5 !text-xs">
              {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} Save
            </button>
          </div>
        </td>
      </tr>
    )
  }

  return (
    <tr className="table-row bg-purple-900/20">
      <td className="px-5 py-3">
        <p className="font-bold text-slate-100">{plan.volume}</p>
        <p className="text-xs font-medium text-slate-400">{plan.validity}</p>
      </td>
      <td className="px-5 py-3 text-xs font-semibold text-slate-300 font-mono">{plan.alrahuz_plan_id ? `#${plan.alrahuz_plan_id}` : '—'}</td>
      <td className="px-5 py-3 font-mono text-xs font-semibold text-slate-300">
        {plan.alrahuz_buy_price != null ? `₦${Number(plan.alrahuz_buy_price).toLocaleString()}` : '—'}
      </td>
      <td className="px-5 py-3">
        <div className="flex items-center gap-2">
          <span className="text-slate-400 text-sm">₦</span>
          <input type="number" value={price} onChange={e => setPrice(e.target.value)} className="input !w-28 !py-1.5" autoFocus />
        </div>
      </td>
      <td className="px-5 py-3">
        <button onClick={() => setActive(!active)} className="transition-colors">
          {active ? <ToggleRight size={24} className="text-emerald-500" /> : <ToggleLeft size={24} className="text-gray-300" />}
        </button>
      </td>
      <td className="px-5 py-3 text-right">
        <div className="flex gap-2 justify-end">
          <button onClick={onCancel} className="btn-secondary !px-3 !py-1.5 !text-xs">Cancel</button>
          <button onClick={handleSave} disabled={saving} className="btn-primary !px-3 !py-1.5 !text-xs">
            {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} Save
          </button>
        </div>
      </td>
    </tr>
  )
}

function ProviderTable({ plans, provider, editingId, setEditingId, onSave, loading }) {
  const isBigi = provider === 'bigisub'
  const providerLabel = isBigi ? 'Bigisub' : 'Alrahuz'
  const headerColor = isBigi ? 'text-brand-800' : 'text-purple-800'
  const colCount = 6

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 px-1">
        <div className={`w-2 h-6 rounded-full ${isBigi ? 'bg-brand-600' : 'bg-purple-600'}`} />
        <h3 className={`text-base font-bold ${headerColor}`}>{providerLabel} Plans</h3>
        <span className="text-sm font-semibold text-slate-400">— {plans.length} plans from {providerLabel} API</span>
      </div>

      <div className="bg-slate-800 border-2 border-slate-700 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b-2 border-slate-700 bg-slate-700/50 text-left text-slate-300 text-xs uppercase tracking-wider">
                <th className="px-5 py-3 font-bold">Plan</th>
                <th className="px-5 py-3 font-bold">{providerLabel} Plan ID</th>
                <th className="px-5 py-3 font-bold">{providerLabel} Buy Price</th>
                <th className="px-5 py-3 font-bold">Retail Price</th>
                <th className="px-5 py-3 font-bold">Active</th>
                <th className="px-5 py-3 text-right font-bold">Action</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={colCount} className="px-5 py-12 text-center text-slate-400">
                  <Loader2 size={20} className="animate-spin mx-auto mb-2 text-brand-400" /> Loading {providerLabel} plans…
                </td></tr>
              ) : plans.length === 0 ? (
                <tr><td colSpan={colCount} className="px-5 py-12 text-center text-slate-400">
                  <Wifi size={24} className="mx-auto mb-2 text-slate-500" /> No {providerLabel} plans available for this network
                </td></tr>
              ) : (
                plans.map(plan => {
                  const key = plan.row_id || plan.bigi_plan_id || plan.alrahuz_plan_id
                  if (editingId === key) {
                    return <EditRow key={key} plan={plan} provider={provider} onSave={() => { setEditingId(null); onSave() }} onCancel={() => setEditingId(null)} />
                  }
                  return (
                    <tr key={key} className="table-row">
                      <td className="px-5 py-3">
                        <p className="font-bold text-slate-100">{plan.volume}</p>
                        <p className="text-xs font-medium text-slate-400">{plan.validity}</p>
                      </td>
                      {isBigi ? (
                        <>
                          <td className="px-5 py-3 text-xs font-semibold text-slate-300 font-mono">{plan.bigi_plan_id ? `#${plan.bigi_plan_id}` : '—'}</td>
                          <td className="px-5 py-3 font-mono text-xs font-semibold text-slate-300">₦{Number(plan.buy_price || 0).toLocaleString()}</td>
                        </>
                      ) : (
                        <>
                          <td className="px-5 py-3 text-xs font-semibold text-slate-300 font-mono">{plan.alrahuz_plan_id ? `#${plan.alrahuz_plan_id}` : '—'}</td>
                          <td className="px-5 py-3 font-mono text-xs font-semibold text-slate-300">
                            {plan.alrahuz_buy_price != null ? `₦${Number(plan.alrahuz_buy_price).toLocaleString()}` : '—'}
                          </td>
                        </>
                      )}
                      <td className="px-5 py-3 font-mono text-sm font-bold text-slate-100">₦{Number(plan.retail_price || 0).toLocaleString()}</td>
                      <td className="px-5 py-3">
                        {plan.is_active ? (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-400">
                            <ToggleRight size={16} /> Active
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-400">
                            <ToggleLeft size={16} /> Inactive
                          </span>
                        )}
                      </td>
                      <td className="px-5 py-3 text-right">
                        <button onClick={() => setEditingId(key)} className="btn-secondary !px-3 !py-1.5 !text-xs">Edit</button>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

export default function Plans() {
  const [bigiPlans, setBigiPlans] = useState([])
  const [alrPlans, setAlrPlans] = useState([])
  const [network, setNetwork] = useState(1)
  const [bigiLoading, setBigiLoading] = useState(true)
  const [alrLoading, setAlrLoading] = useState(true)
  const [editingId, setEditingId] = useState(null)
  const [provider, setProvider] = useState('bigisub')
  const [syncStatus, setSyncStatus] = useState(null)
  const [syncing, setSyncing] = useState(false)
  const toast = useToast()

  const fetchBigiPlans = useCallback(async () => {
    setBigiLoading(true)
    setEditingId(null)
    try {
      const res = await api.get(`/admin/plans/bigisub?network=${network}`)
      setBigiPlans((res.data.data || [])
        .sort((a, b) => (b.is_active ? 1 : 0) - (a.is_active ? 1 : 0) || Number(a.retail_price || 0) - Number(b.retail_price || 0)))
    } catch (err) {
      toast.error(err.message)
    } finally {
      setBigiLoading(false)
    }
  }, [network])

  const fetchAlrPlans = useCallback(async () => {
    setAlrLoading(true)
    setEditingId(null)
    try {
      const res = await api.get(`/admin/plans/alrahuz?network=${network}`)
      setAlrPlans((res.data.data || [])
        .sort((a, b) => (b.is_active ? 1 : 0) - (a.is_active ? 1 : 0) || Number(a.retail_price || 0) - Number(b.retail_price || 0)))
    } catch (err) {
      toast.error(err.message)
    } finally {
      setAlrLoading(false)
    }
  }, [network])

  const fetchActiveProvider = useCallback(async () => {
    try {
      const res = await api.get('/admin/providers')
      const routes = res.data.data || {}
      setProvider(routes.data || 'bigisub')
    } catch {}
  }, [])

  const fetchSyncStatus = useCallback(async () => {
    try {
      const res = await api.get('/admin/plans/sync-status')
      setSyncStatus(res.data.data || null)
    } catch {
      // Non-fatal: plan list still works even if sync status can't be read.
    }
  }, [])

  const handleSyncNow = async () => {
    if (syncing) return
    setSyncing(true)
    try {
      const res = await api.post('/admin/plans/sync', {})
      toast.success(res.data?.message || 'Catalog synced successfully')
      await Promise.all([fetchBigiPlans(), fetchAlrPlans(), fetchSyncStatus()])
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Catalog sync failed'
      toast.error(msg)
      await fetchSyncStatus()
    } finally {
      setSyncing(false)
    }
  }

  useEffect(() => {
    fetchBigiPlans()
    fetchAlrPlans()
    fetchActiveProvider()
    fetchSyncStatus()
  }, [network, fetchBigiPlans, fetchAlrPlans, fetchActiveProvider, fetchSyncStatus])

  const syncStale = syncStatus && (syncStatus.stale === true || syncStatus.last_status === 'never')
  const syncFailed = syncStatus?.last_status === 'error'
  const syncSummary = syncStatus?.last_summary
  const lastSyncLabel = syncStatus?.last_success_at
    ? new Date(syncStatus.last_success_at).toLocaleString()
    : 'Never'

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-100">Data Plans</h1>
          <p className="text-sm text-slate-400 mt-1">Manage retail pricing and availability — each provider's plans shown separately</p>
        </div>
        <div className="flex gap-2 bg-slate-700 p-1 rounded-xl border-2 border-slate-600">
          {Object.entries(networkNames).map(([id, name]) => (
            <button
              key={id}
              onClick={() => setNetwork(Number(id))}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-bold transition-all ${
                network === Number(id)
                  ? 'bg-brand-600 text-white shadow-sm'
                  : 'text-slate-300 hover:text-slate-100 hover:bg-slate-600'
              }`}
            >
              <img
                src={NETWORK_LOGOS[Number(id)]}
                alt={`${name} logo`}
                className="w-4 h-4 rounded-[3px] object-contain shrink-0"
                draggable={false}
              />
              {name}
            </button>
          ))}
        </div>
      </div>

      <div className="flex items-center gap-2 text-sm">
        <span className="font-semibold text-slate-300">Active route:</span>
        <span className={`font-bold ${provider === 'alrahuz' ? 'text-purple-800' : 'text-brand-800'}`}>
          {provider === 'alrahuz' ? 'Alrahuzdata' : 'Bigisub'}
        </span>
        <span className="text-slate-500">(change in Provider Routing)</span>
      </div>

      <div className={`rounded-xl border-2 p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 ${
        syncFailed ? 'bg-red-950/30 border-red-700/60' : syncStale ? 'bg-amber-950/30 border-amber-700/60' : 'bg-slate-800 border-slate-700'
      }`}>
        <div className="flex items-start gap-3">
          {syncFailed ? (
            <AlertTriangle size={20} className="text-red-400 mt-0.5 shrink-0" />
          ) : syncStale ? (
            <AlertTriangle size={20} className="text-amber-400 mt-0.5 shrink-0" />
          ) : (
            <CheckCircle2 size={20} className="text-emerald-400 mt-0.5 shrink-0" />
          )}
          <div className="space-y-1">
            <h2 className="text-sm font-bold text-slate-100">Provider catalog auto-sync</h2>
            {!syncStatus ? (
              <p className="text-xs text-slate-400">Loading sync status…</p>
            ) : (
              <>
                <p className="text-xs text-slate-300">
                  Last successful sync: <span className="font-semibold text-slate-100">{lastSyncLabel}</span>
                  {syncStatus.last_duration_ms != null ? <span className="text-slate-500"> ({Math.round(Number(syncStatus.last_duration_ms) / 100) / 10}s)</span> : null}
                </p>
                {syncSummary ? (
                  <p className="text-xs text-slate-400">
                    Active plans: <span className="font-semibold text-slate-200">{syncSummary.activeFinal}</span>
                    {' '}(Alrahuz {syncSummary.activeAlr}, Bigisub {syncSummary.activeBigi})
                    {' · '}Changed this run: {syncSummary.updates} updated, {syncSummary.inserts} new, {syncSummary.retirements} retired
                  </p>
                ) : null}
                {syncFailed && syncStatus.last_error ? (
                  <p className="text-xs font-medium text-red-300">Last sync failed: {syncStatus.last_error}</p>
                ) : syncStale ? (
                  <p className="text-xs font-medium text-amber-300">Catalog is stale (scheduled sync has not succeeded in the last {syncStatus.stale_after_minutes || 90} minutes). Run a sync now.</p>
                ) : (
                  <p className="text-xs text-slate-400">Auto-sync runs every 30 minutes. Use “Sync now” after a provider changes prices or plans.</p>
                )}
              </>
            )}
          </div>
        </div>
        <button
          onClick={handleSyncNow}
          disabled={syncing}
          className="btn-primary !px-4 !py-2 !text-xs shrink-0 disabled:opacity-60"
        >
          {syncing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          {syncing ? 'Syncing providers…' : 'Sync now'}
        </button>
      </div>

      <ProviderTable plans={bigiPlans} provider="bigisub" editingId={editingId} setEditingId={setEditingId} onSave={fetchBigiPlans} loading={bigiLoading} />
      <ProviderTable plans={alrPlans} provider="alrahuz" editingId={editingId} setEditingId={setEditingId} onSave={fetchAlrPlans} loading={alrLoading} />
    </div>
  )
}
