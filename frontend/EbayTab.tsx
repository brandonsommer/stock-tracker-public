import { useState } from 'react';
import { useStock } from '../context/StockContext';
import WatchlistTable, { type Column } from '../components/WatchlistTable';
import AlertsLog from '../components/AlertsLog';
import PriceSparkline from '../components/PriceSparkline';
import { scraperApi } from '../scraperApi';
import type { EbayCondition, EbayWatchItem, RunNowResult } from '../types';

const CONDITIONS: { value: EbayCondition; label: string }[] = [
  { value: 'new', label: 'New' },
  { value: 'new_other', label: 'New Other' },
  { value: 'mfr_refurb', label: 'Mfr Refurb' },
  { value: 'seller_refurb', label: 'Seller Refurb' },
  { value: 'used', label: 'Used' },
  { value: 'parts', label: 'For Parts' },
];

export default function EbayTab() {
  const {
    ebayConfig, setEbayConfig, ebayWatchlist, ebayAlerts, priceHistory,
    addEbayItem, updateEbayItem, removeEbayItem,
  } = useStock();
  const [busy, setBusy] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<RunNowResult | null>(null);
  const [statusMsg, setStatusMsg] = useState<string>('');

  const wrap = async (k: string, fn: () => Promise<unknown>) => {
    setBusy(k); setStatusMsg('');
    try {
      const result = await fn();
      if (k === 'run' && result) setLastRun(result as RunNowResult);
      else setStatusMsg(`${k} ✓`);
    } catch (e) { setStatusMsg(`${k} failed: ${(e as Error).message}`); }
    finally { setBusy(null); }
  };

  const columns: Column<EbayWatchItem>[] = [
    { key: 'query', label: 'Query' },
    { key: 'minPrice', label: 'Min $', render: r => r.minPrice != null ? `$${r.minPrice.toFixed(2)}` : '—' },
    { key: 'priceThreshold', label: 'Max $', render: r => `$${r.priceThreshold.toFixed(2)}` },
    { key: 'filters', label: 'Filters', render: r => {
      const parts = [
        r.filters.condition.length ? r.filters.condition.join(',') : 'any',
        r.filters.buyItNow ? 'BIN' : null,
        r.filters.auction ? 'Auc' : null,
        r.filters.freeShipping ? 'FreeShip' : null,
        r.filters.usOnly ? 'US' : null,
      ].filter(Boolean);
      return <span className="text-xs text-gray-400">{parts.join(' · ')}</span>;
    }},
    { key: 'alertState', label: 'State' },
    { key: 'history', label: 'Trend',
      render: r => <PriceSparkline history={priceHistory} source="ebay" matchKey={r.query} /> },
  ];

  return (
    <div className="space-y-6">
      <div className="bg-gray-800 rounded-lg p-4 flex flex-wrap items-center gap-3">
        <button disabled={!!busy} onClick={() => wrap('start', async () => {
          setEbayConfig({ ...ebayConfig, enabled: true });
          await scraperApi.start('ebay');
        })} className="bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white px-4 py-2 rounded">Start</button>
        <button disabled={!!busy} onClick={() => wrap('stop', async () => {
          setEbayConfig({ ...ebayConfig, enabled: false });
          await scraperApi.stop('ebay');
        })} className="bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white px-4 py-2 rounded">Stop</button>
        <button disabled={!!busy} onClick={() => wrap('run', () => scraperApi.runNow('ebay'))}
          className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white px-4 py-2 rounded">Run Now</button>
        <div className="text-sm text-gray-400 ml-2">
          Status: <span className={ebayConfig.enabled ? 'text-green-400' : 'text-gray-500'}>
            {ebayConfig.enabled ? 'enabled' : 'stopped'}
          </span>
        </div>
        <div className="ml-auto flex items-center gap-2 text-sm">
          <label className="text-gray-400">Schedule (cron):</label>
          <input value={ebayConfig.scheduleCron}
            onChange={e => setEbayConfig({ ...ebayConfig, scheduleCron: e.target.value })}
            className="bg-gray-900 border border-gray-700 rounded px-2 py-1 w-40" />
        </div>
      </div>

      {(lastRun || statusMsg) && (
        <div className="bg-gray-800 rounded-lg p-3 text-sm">
          {statusMsg && <div className="text-gray-300">{statusMsg}</div>}
          {lastRun && (
            <div className="flex flex-wrap gap-x-6 gap-y-1">
              <span>checked: <b>{lastRun.items_checked}</b></span>
              <span>matches: <b>{lastRun.matches}</b></span>
              <span className={lastRun.antibot_events ? 'text-yellow-400' : ''}>
                api errors: <b>{lastRun.antibot_events}</b>
              </span>
              {lastRun.error && <span className="text-red-400">error: {lastRun.error}</span>}
              {!lastRun.error && lastRun.matches === 0 && lastRun.items_checked > 0 && (
                <span className="text-gray-400">(API call ok but no listings matched the query)</span>
              )}
              {lastRun.antibot_events > 0 && (
                <span className="text-yellow-400">(check EBAY_CLIENT_ID/SECRET in .env)</span>
              )}
            </div>
          )}
        </div>
      )}

      <WatchlistTable<EbayWatchItem>
        rows={ebayWatchlist}
        columns={columns}
        onToggle={(id, enabled) => updateEbayItem(id, { enabled })}
        onDelete={removeEbayItem}
        addForm={close => <EbayAddForm onSubmit={i => { addEbayItem(i); close(); }} />}
      />

      <div className="bg-gray-800 rounded-lg p-4">
        <h3 className="font-semibold mb-3">Recent alerts</h3>
        <AlertsLog alerts={ebayAlerts} />
      </div>
    </div>
  );
}

function EbayAddForm({ onSubmit }: { onSubmit: (i: Omit<EbayWatchItem, 'id' | 'alertState'>) => void }) {
  const [query, setQuery] = useState('');
  const [threshold, setThreshold] = useState('');
  const [minPrice, setMinPrice] = useState('');
  const [conditions, setConditions] = useState<EbayCondition[]>(['new', 'new_other']);
  const [buyItNow, setBuyItNow] = useState(true);
  const [auction, setAuction] = useState(false);
  const [freeShipping, setFreeShipping] = useState(false);
  const [usOnly, setUsOnly] = useState(true);
  const [sort, setSort] = useState<'newly_listed' | 'best_match' | 'ending_soonest'>('newly_listed');

  const toggleCondition = (c: EbayCondition) =>
    setConditions(cs => cs.includes(c) ? cs.filter(x => x !== c) : [...cs, c]);

  return (
    <form
      onSubmit={e => {
        e.preventDefault();
        const t = parseFloat(threshold);
        if (!query.trim() || !isFinite(t)) return;
        const minP = parseFloat(minPrice);
        onSubmit({
          query: query.trim(),
          priceThreshold: t,
          ...(isFinite(minP) ? { minPrice: minP } : {}),
          filters: { condition: conditions, buyItNow, auction, freeShipping, usOnly, sort },
          enabled: true,
        });
        setQuery(''); setThreshold(''); setMinPrice('');
      }}
      className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2 items-end">
        <label className="flex flex-col text-xs text-gray-400 gap-1">Query
          <input value={query} onChange={e => setQuery(e.target.value)} className="input w-64" /></label>
        <label className="flex flex-col text-xs text-gray-400 gap-1">Min price ($)
          <input value={minPrice} onChange={e => setMinPrice(e.target.value)} placeholder="optional" className="input w-24" /></label>
        <label className="flex flex-col text-xs text-gray-400 gap-1">Max price ($)
          <input value={threshold} onChange={e => setThreshold(e.target.value)} className="input w-24" /></label>
        <label className="flex flex-col text-xs text-gray-400 gap-1">Sort
          <select value={sort} onChange={e => setSort(e.target.value as typeof sort)} className="input">
            <option value="newly_listed">Newly Listed</option>
            <option value="best_match">Best Match</option>
            <option value="ending_soonest">Ending Soonest</option>
          </select>
        </label>
      </div>
      <div className="flex flex-wrap gap-3 text-sm">
        <span className="text-gray-400 text-xs">Conditions:</span>
        {CONDITIONS.map(c => (
          <label key={c.value} className="flex items-center gap-1">
            <input type="checkbox" checked={conditions.includes(c.value)} onChange={() => toggleCondition(c.value)} />
            {c.label}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-3 text-sm">
        <label className="flex items-center gap-1"><input type="checkbox" checked={buyItNow} onChange={e => setBuyItNow(e.target.checked)} /> Buy It Now</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={auction} onChange={e => setAuction(e.target.checked)} /> Auction</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={freeShipping} onChange={e => setFreeShipping(e.target.checked)} /> Free Shipping</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={usOnly} onChange={e => setUsOnly(e.target.checked)} /> US Only</label>
      </div>
      <div>
        <button className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded">Add</button>
      </div>
      <style>{`.input { background:#0a0a0a; border:1px solid #333; border-radius:.25rem; padding:.25rem .5rem; }`}</style>
    </form>
  );
}
