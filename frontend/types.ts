// eBay-related TypeScript types — extract from the full app's types.ts.

export type EbayCondition =
  | 'new' | 'new_other' | 'mfr_refurb' | 'seller_refurb' | 'used' | 'parts';

// ── eBay Browse API: live-listings watchlist ────────────────────────────────

export interface EbayConfig {
  enabled: boolean;
  scheduleCron: string;
}

export interface EbayWatchItem {
  id: string;
  query: string;
  priceThreshold: number;
  minPrice?: number;
  filters: {
    condition: EbayCondition[];
    buyItNow: boolean;
    auction: boolean;
    freeShipping: boolean;
    usOnly: boolean;
    sort: 'newly_listed' | 'best_match' | 'ending_soonest';
  };
  alertState: 'idle' | 'alerted';
  enabled: boolean;
  alertedUrls?: Record<string, string>;
}

// ── Marketplace Insights: pricing reports ───────────────────────────────────

export interface PricingReport {
  id: string;
  name: string;
  category: string;          // grouping label (e.g. "GPU", "CPU")
  queries: string[];         // each query → one /item_sales/search call
  scheduleCron: string;      // default: '0 9 * * 1' (weekly Mondays 09:00 UTC)
  conditions: EbayCondition[];
  minPrice?: number;
  maxPrice?: number;
  lookbackDays: number;      // sold-date window (default 7)
  enabled: boolean;
}

export interface PricingListing {
  itemId: string;
  title: string;
  price: number;
  soldDate: string;          // ISO 8601
  condition: string;
  url: string;
  query: string;             // the query that surfaced this listing
  excluded: boolean;         // user-flagged outlier (excluded from stats)
}

export interface PricingStats {
  count: number;
  mean: number;
  median: number;
  min: number;
  max: number;
}

export interface PricingSnapshot {
  id: string;
  reportId: string;
  ts: string;                // ISO 8601 — when the report ran
  stats: PricingStats;
  listings: PricingListing[];
  errors?: string[];         // per-query errors, if any
}
