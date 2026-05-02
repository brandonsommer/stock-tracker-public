import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Plus, Trash2, Pencil } from 'lucide-react';
import { useStock } from '../context/StockContext';
import { scraperApi } from '../scraperApi';
import { getSection } from '../dataService';
import type {
  EbayCondition, PricingListing, PricingReport, PricingSnapshot, PricingStats,
} from '../types';

const CONDITIONS: { value: EbayCondition; label: string }[] = [
  { value: 'new', label: 'New' },
  { value: 'new_other', label: 'New Other' },
  { value: 'mfr_refurb', label: 'Mfr Refurb' },
  { value: 'seller_refurb', label: 'Seller Refurb' },
  { value: 'used', label: 'Used' },
  { value: 'parts', label: 'For Parts' },
];

const fmt$ = (n: number) => `$${n.toFixed(2)}`;

function pctDelta(curr: number, prev: number): number | null {
  if (!prev) return null;
  return ((curr - prev) / prev) * 100;
}

function DeltaBadge({ delta }: { delta: number | null }) {
  if (delta === null || !isFinite(delta)) return <span className="text-gray-500 text-xs">—</span>;
  const cls = delta > 0 ? 'text-red-400' : delta < 0 ? 'text-green-400' : 'text-gray-400';
  const sign = delta > 0 ? '+' : '';
  return <span className={`text-xs ${cls}`}>{sign}{delta.toFixed(1)}%</span>;
}

function MeanTrend({ snapshots }: { snapshots: PricingSnapshot[] }) {
  const points = snapshots
    .slice()
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .map(s => s.stats.mean)
    .filter(v => v > 0);
  if (points.length < 2) return <span className="text-gray-600 text-xs">no trend</span>;
  const min = Math.min(...points), max = Math.max(...points);
  const range = max - min || 1;
  const w = 120, h = 28;
  const stepX = w / (points.length - 1);
  const path = points.map((v, i) => {
    const x = i * stepX;
    const y = h - ((v - min) / range) * h;
    return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return (
    <svg width={w} height={h} className="inline-block">
      <path d={path} fill="none" stroke="#60a5fa" strokeWidth="1.5" />
    </svg>
  );
}

export default function PricingTab() {
  const {
    pricingReports, pricingSnapshots,
    addPricingReport, updatePricingReport, removePricingReport,
    refreshPricingSnapshots, applySnapshotPatch,
  } = useStock();
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState('');

  const snapshotsByReport = useMemo(() => {
    const m = new Map<string, PricingSnapshot[]>();
    for (const s of pricingSnapshots) {
      const arr = m.get(s.reportId) ?? [];
      arr.push(s);
      m.set(s.reportId, arr);
    }
    for (const arr of m.values()) arr.sort((a, b) => b.ts.localeCompare(a.ts));
    return m;
  }, [pricingSnapshots]);

  const grouped = useMemo(() => {
    const m = new Map<string, PricingReport[]>();
    for (const r of pricingReports) {
      const arr = m.get(r.category || 'Uncategorized') ?? [];
      arr.push(r);
      m.set(r.category || 'Uncategorized', arr);
    }
    return Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [pricingReports]);

  const wrap = async (k: string, fn: () => Promise<unknown>) => {
    setBusy(k); setStatusMsg('');
    try { await fn(); setStatusMsg(`${k} ✓`); }
    catch (e) { setStatusMsg(`${k} failed: ${(e as Error).message}`); }
    finally { setBusy(null); }
  };

  const runReport = (id: string) => wrap(`run:${id}`, async () => {
    await scraperApi.pricing.runReport(id);
    await refreshPricingSnapshots();
  });
  const startReport = (id: string) => wrap(`start:${id}`, async () => {
    await scraperApi.pricing.startReport(id);
    updatePricingReport(id, { enabled: true });
  });
  const stopReport = (id: string) => wrap(`stop:${id}`, async () => {
    await scraperApi.pricing.stopReport(id);
    updatePricingReport(id, { enabled: false });
  });

  return (
    <div className="space-y-6">
      <div className="bg-gray-800 rounded-lg p-4 flex items-center justify-between">
        <div>
          <h2 className="font-semibold">Pricing reports</h2>
          <div className="text-xs text-gray-400 mt-1">
            Weekly sold-listing stats from eBay Marketplace Insights. Each report has its own cron schedule.
          </div>
        </div>
        <button
          onClick={() => { setEditingId(null); setAdding(a => !a); }}
          className="flex items-center gap-1 bg-blue-600 hover:bg-blue-700 text-white text-sm px-3 py-1.5 rounded">
          <Plus size={14} /> Add report
        </button>
      </div>

      {adding && (
        <div className="bg-gray-800 rounded-lg p-4">
          <ReportForm
            initial={null}
            onCancel={() => setAdding(false)}
            onSubmit={r => { addPricingReport(r); setAdding(false); }}
          />
        </div>
      )}

      {statusMsg && <div className="bg-gray-800 rounded p-2 text-sm text-gray-300">{statusMsg}</div>}

      {grouped.length === 0 && !adding && (
        <div className="bg-gray-800 rounded-lg p-6 text-center text-gray-500 text-sm">
          No reports yet. Click "Add report" to create one.
        </div>
      )}

      {grouped.map(([cat, reports]) => (
        <div key={cat} className="bg-gray-800 rounded-lg p-4 space-y-3">
          <h3 className="font-semibold text-gray-300">{cat}</h3>
          {reports.map(r => (
            <ReportRow
              key={r.id}
              report={r}
              snapshots={snapshotsByReport.get(r.id) ?? []}
              busy={busy}
              editing={editingId === r.id}
              onEdit={() => setEditingId(editingId === r.id ? null : r.id)}
              onSave={patch => { updatePricingReport(r.id, patch); setEditingId(null); }}
              onDelete={() => {
                if (confirm(`Delete report "${r.name}"?`)) removePricingReport(r.id);
              }}
              onRun={() => runReport(r.id)}
              onStart={() => startReport(r.id)}
              onStop={() => stopReport(r.id)}
              onSnapshotPatch={applySnapshotPatch}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

function ReportRow({
  report, snapshots, busy, editing,
  onEdit, onSave, onDelete, onRun, onStart, onStop, onSnapshotPatch,
}: {
  report: PricingReport;
  snapshots: PricingSnapshot[];
  busy: string | null;
  editing: boolean;
  onEdit: () => void;
  onSave: (patch: Partial<PricingReport>) => void;
  onDelete: () => void;
  onRun: () => void;
  onStart: () => void;
  onStop: () => void;
  onSnapshotPatch: (s: PricingSnapshot) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const latest = snapshots[0];
  const previous = snapshots[1];
  const stats = latest?.stats;
  const prevStats = previous?.stats;

  return (
    <div className="bg-gray-900 rounded p-3">
      <div className="flex items-center gap-3 flex-wrap">
        <button onClick={() => setExpanded(e => !e)} className="text-gray-400 hover:text-gray-200">
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
        <div className="flex-1 min-w-[200px]">
          <div className="font-medium">{report.name}</div>
          <div className="text-xs text-gray-500">
            {report.queries.join(' · ')} · cron: <code>{report.scheduleCron}</code>
            {' · '}lookback {report.lookbackDays}d
          </div>
        </div>
        {stats ? (
          <div className="flex gap-x-4 text-xs">
            <Stat label="count" value={String(stats.count)} />
            <Stat label="median" value={fmt$(stats.median)} delta={prevStats ? pctDelta(stats.median, prevStats.median) : null} />
            <Stat label="mean"   value={fmt$(stats.mean)}   delta={prevStats ? pctDelta(stats.mean, prevStats.mean) : null} />
            <Stat label="min"    value={fmt$(stats.min)} />
            <Stat label="max"    value={fmt$(stats.max)} />
          </div>
        ) : (
          <span className="text-xs text-gray-500">no runs yet</span>
        )}
        <MeanTrend snapshots={snapshots} />
        <div className="flex gap-1 ml-auto">
          <button disabled={!!busy} onClick={onRun}
            className="text-xs bg-blue-600 hover:bg-blue-700 disabled:opacity-50 px-2 py-1 rounded">Run</button>
          {report.enabled ? (
            <button disabled={!!busy} onClick={onStop}
              className="text-xs bg-red-600 hover:bg-red-700 disabled:opacity-50 px-2 py-1 rounded">Stop</button>
          ) : (
            <button disabled={!!busy} onClick={onStart}
              className="text-xs bg-green-600 hover:bg-green-700 disabled:opacity-50 px-2 py-1 rounded">Start</button>
          )}
          <button onClick={onEdit} className="text-gray-400 hover:text-gray-200 px-1"><Pencil size={14} /></button>
          <button onClick={onDelete} className="text-red-400 hover:text-red-300 px-1"><Trash2 size={14} /></button>
        </div>
      </div>

      {editing && (
        <div className="mt-3 pt-3 border-t border-gray-700">
          <ReportForm initial={report} onCancel={onEdit} onSubmit={patch => onSave(patch)} />
        </div>
      )}

      {expanded && latest && (
        <div className="mt-3 pt-3 border-t border-gray-700">
          <SnapshotListings snapshot={latest} onSnapshotPatch={onSnapshotPatch} />
          {snapshots.length > 1 && (
            <details className="mt-3">
              <summary className="text-xs text-gray-400 cursor-pointer hover:text-gray-200">
                History ({snapshots.length} snapshots)
              </summary>
              <div className="mt-2 space-y-1">
                {snapshots.map((sn, i) => {
                  const prev = snapshots[i + 1];
                  return (
                    <div key={sn.id} className="flex gap-x-4 text-xs text-gray-400">
                      <span className="text-gray-500 w-40">{new Date(sn.ts).toLocaleString()}</span>
                      <span>n={sn.stats.count}</span>
                      <span>med {fmt$(sn.stats.median)}
                        {' '}<DeltaBadge delta={prev ? pctDelta(sn.stats.median, prev.stats.median) : null} /></span>
                      <span>mean {fmt$(sn.stats.mean)}</span>
                      <span>{fmt$(sn.stats.min)}–{fmt$(sn.stats.max)}</span>
                    </div>
                  );
                })}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, delta }: { label: string; value: string; delta?: number | null }) {
  return (
    <div className="text-center">
      <div className="text-gray-500 uppercase text-[10px]">{label}</div>
      <div className="text-sm">{value}</div>
      {delta !== undefined && <DeltaBadge delta={delta ?? null} />}
    </div>
  );
}

function SnapshotListings({
  snapshot, onSnapshotPatch,
}: { snapshot: PricingSnapshot; onSnapshotPatch: (s: PricingSnapshot) => void }) {
  const [busy, setBusy] = useState<string | null>(null);

  const toggle = async (li: PricingListing) => {
    const itemId = li.itemId || li.url;
    setBusy(itemId);
    try {
      await scraperApi.pricing.setExcluded(snapshot.id, itemId, !li.excluded);
      // refresh just this snapshot
      const all = await getSection<PricingSnapshot[]>('pricing_snapshots', []);
      const fresh = all.find(s => s.id === snapshot.id);
      if (fresh) onSnapshotPatch(fresh);
    } catch (e) {
      alert(`Failed: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  const sorted = snapshot.listings.slice().sort((a, b) => a.price - b.price);
  return (
    <div>
      <div className="text-xs text-gray-400 mb-2">
        {snapshot.listings.length} listings · {snapshot.listings.filter(l => l.excluded).length} excluded
        {snapshot.errors && snapshot.errors.length > 0 && (
          <span className="text-yellow-400 ml-2">errors: {snapshot.errors.join('; ')}</span>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="min-w-full text-xs">
          <thead className="text-gray-500 uppercase text-[10px]">
            <tr>
              <th className="px-2 py-1 text-left">Title</th>
              <th className="px-2 py-1 text-right">Price</th>
              <th className="px-2 py-1 text-left">Sold</th>
              <th className="px-2 py-1 text-left">Cond</th>
              <th className="px-2 py-1"></th>
              <th className="px-2 py-1"></th>
            </tr>
          </thead>
          <tbody>
            {sorted.map(li => {
              const itemId = li.itemId || li.url;
              return (
                <tr key={itemId}
                    className={`border-t border-gray-800 ${li.excluded ? 'opacity-40 line-through' : ''}`}>
                  <td className="px-2 py-1">{li.title}</td>
                  <td className="px-2 py-1 text-right">{fmt$(li.price)}</td>
                  <td className="px-2 py-1 text-gray-500">
                    {li.soldDate ? new Date(li.soldDate).toLocaleDateString() : '—'}
                  </td>
                  <td className="px-2 py-1 text-gray-500">{li.condition}</td>
                  <td className="px-2 py-1">
                    {li.url && (
                      <a href={li.url} target="_blank" rel="noreferrer" className="text-blue-400 underline">view</a>
                    )}
                  </td>
                  <td className="px-2 py-1 text-right">
                    <button
                      disabled={busy === itemId}
                      onClick={() => toggle(li)}
                      className="text-xs px-2 py-0.5 rounded bg-gray-700 hover:bg-gray-600">
                      {li.excluded ? 'Restore' : 'Exclude'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ReportForm({
  initial, onCancel, onSubmit,
}: {
  initial: PricingReport | null;
  onCancel: () => void;
  onSubmit: (r: Omit<PricingReport, 'id'>) => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [category, setCategory] = useState(initial?.category ?? '');
  const [queriesText, setQueriesText] = useState((initial?.queries ?? []).join('\n'));
  const [scheduleCron, setScheduleCron] = useState(initial?.scheduleCron ?? '0 9 * * 1');
  const [conditions, setConditions] = useState<EbayCondition[]>(initial?.conditions ?? ['new', 'new_other', 'used']);
  const [minPrice, setMinPrice] = useState(initial?.minPrice != null ? String(initial.minPrice) : '');
  const [maxPrice, setMaxPrice] = useState(initial?.maxPrice != null ? String(initial.maxPrice) : '');
  const [lookbackDays, setLookbackDays] = useState(String(initial?.lookbackDays ?? 7));

  const toggleCondition = (c: EbayCondition) =>
    setConditions(cs => cs.includes(c) ? cs.filter(x => x !== c) : [...cs, c]);

  return (
    <form onSubmit={e => {
      e.preventDefault();
      const queries = queriesText.split('\n').map(s => s.trim()).filter(Boolean);
      if (!name.trim() || !category.trim() || queries.length === 0 || !scheduleCron.trim()) return;
      const minP = parseFloat(minPrice);
      const maxP = parseFloat(maxPrice);
      onSubmit({
        name: name.trim(),
        category: category.trim(),
        queries,
        scheduleCron: scheduleCron.trim(),
        conditions,
        ...(isFinite(minP) ? { minPrice: minP } : {}),
        ...(isFinite(maxP) ? { maxPrice: maxP } : {}),
        lookbackDays: Math.max(1, parseInt(lookbackDays, 10) || 7),
        enabled: initial?.enabled ?? true,
      });
    }} className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <label className="flex flex-col text-xs text-gray-400 gap-1">Name
          <input value={name} onChange={e => setName(e.target.value)} className="input w-64" /></label>
        <label className="flex flex-col text-xs text-gray-400 gap-1">Category
          <input value={category} onChange={e => setCategory(e.target.value)} className="input w-40" /></label>
        <label className="flex flex-col text-xs text-gray-400 gap-1">Cron
          <input value={scheduleCron} onChange={e => setScheduleCron(e.target.value)} className="input w-40" /></label>
        <label className="flex flex-col text-xs text-gray-400 gap-1">Lookback (days)
          <input value={lookbackDays} onChange={e => setLookbackDays(e.target.value)} className="input w-20" /></label>
      </div>
      <label className="flex flex-col text-xs text-gray-400 gap-1">Queries (one per line)
        <textarea value={queriesText} onChange={e => setQueriesText(e.target.value)} rows={3} className="input w-full" />
      </label>
      <div className="flex flex-wrap gap-2 items-end">
        <label className="flex flex-col text-xs text-gray-400 gap-1">Min price ($)
          <input value={minPrice} onChange={e => setMinPrice(e.target.value)} placeholder="optional" className="input w-24" /></label>
        <label className="flex flex-col text-xs text-gray-400 gap-1">Max price ($)
          <input value={maxPrice} onChange={e => setMaxPrice(e.target.value)} placeholder="optional" className="input w-24" /></label>
      </div>
      <div className="flex flex-wrap gap-3 text-sm">
        <span className="text-gray-400 text-xs self-center">Conditions:</span>
        {CONDITIONS.map(c => (
          <label key={c.value} className="flex items-center gap-1">
            <input type="checkbox" checked={conditions.includes(c.value)} onChange={() => toggleCondition(c.value)} />
            {c.label}
          </label>
        ))}
      </div>
      <div className="flex gap-2">
        <button type="submit" className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded">
          {initial ? 'Save' : 'Add'}
        </button>
        <button type="button" onClick={onCancel} className="bg-gray-700 hover:bg-gray-600 text-white px-4 py-2 rounded">
          Cancel
        </button>
      </div>
      <style>{`.input { background:#0a0a0a; border:1px solid #333; border-radius:.25rem; padding:.25rem .5rem; color:#fff; }`}</style>
    </form>
  );
}
