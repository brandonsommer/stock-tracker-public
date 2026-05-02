// HTTP client for the FastAPI backend — eBay-related endpoints only.
import type { PricingStats } from './types';

const BASE = '/api/scraper';

async function jpost<T = void>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${path} failed: ${r.status}`);
  const text = await r.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const scraperApi = {
  // Browse API: manual run of the live-listings watchlist scraper.
  ebayRunNow: () => jpost<{ items_checked: number; matches: number; errors: number; error: string | null }>(
    '/ebay/run-now'),

  // Marketplace Insights: pricing reports.
  pricing: {
    runReport: (reportId: string) =>
      jpost<{ snapshotId: string; stats: PricingStats; errors: string[] }>(
        `/pricing/reports/${encodeURIComponent(reportId)}/run-now`),
    startReport: (reportId: string) =>
      jpost(`/pricing/reports/${encodeURIComponent(reportId)}/start`),
    stopReport: (reportId: string) =>
      jpost(`/pricing/reports/${encodeURIComponent(reportId)}/stop`),
    setExcluded: (snapshotId: string, itemId: string, excluded: boolean) =>
      jpost<{ snapshotId: string; stats: PricingStats }>(
        `/pricing/snapshots/${encodeURIComponent(snapshotId)}/listings/${encodeURIComponent(itemId)}/exclude`,
        { excluded }),
  },
};
