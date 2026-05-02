"""eBay Marketplace Insights API client — sold listings for pricing reports.

Separate from scrapers/ebay.py because:
  - Different OAuth scope (`buy.marketplace.insights`)
  - Different endpoint (`item_sales/search`)
  - Different return shape — we need the full listing list, not a single
    top match, so this doesn't fit the ScrapeRun/ScrapeMatch model.

Marketplace Insights returns sold listings; we filter by `lastSoldDate` to
the configured lookback window (default = last 7 days).
"""
from __future__ import annotations

import base64
import logging
import os
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx

log = logging.getLogger(__name__)

TOKEN_URL = "https://api.ebay.com/identity/v1/oauth2/token"
SEARCH_URL = "https://api.ebay.com/buy/marketplace_insights/v1_beta/item_sales/search"
SCOPE = "https://api.ebay.com/oauth/api_scope/buy.marketplace.insights"

_CONDITION_MAP = {
    "new": "1000",
    "new_other": "1500",
    "mfr_refurb": "2000",
    "seller_refurb": "2500",
    "used": "3000",
    "parts": "7000",
}

_TOKEN_RE = re.compile(r"[A-Za-z0-9]+")
_token_cache: tuple[str, float] | None = None


def _title_matches_query(title: str, query: str) -> bool:
    title_l = title.lower()
    tokens = [t.lower() for t in _TOKEN_RE.findall(query) if len(t) >= 2]
    if not tokens:
        return True
    return all(t in title_l for t in tokens)


def _get_token() -> str:
    global _token_cache
    if _token_cache and _token_cache[1] > time.time() + 60:
        return _token_cache[0]
    cid = os.environ.get("EBAY_CLIENT_ID", "").strip()
    cs = os.environ.get("EBAY_CLIENT_SECRET", "").strip()
    if not cid or not cs:
        raise RuntimeError("EBAY_CLIENT_ID / EBAY_CLIENT_SECRET not set in .env")
    auth = base64.b64encode(f"{cid}:{cs}".encode()).decode()
    r = httpx.post(
        TOKEN_URL,
        headers={"Authorization": f"Basic {auth}",
                 "Content-Type": "application/x-www-form-urlencoded"},
        data={"grant_type": "client_credentials", "scope": SCOPE},
        timeout=15.0,
    )
    if r.status_code != 200:
        raise RuntimeError(f"insights token exchange failed: {r.status_code} {r.text[:200]}")
    body = r.json()
    token = body["access_token"]
    _token_cache = (token, time.time() + int(body.get("expires_in", 7200)))
    return token


def _build_filter(*, sold_since: datetime, sold_until: datetime,
                  conditions: list[str], min_price: float | None,
                  max_price: float | None) -> str:
    parts: list[str] = []
    parts.append(
        "lastSoldDate:["
        f"{sold_since.strftime('%Y-%m-%dT%H:%M:%S.000Z')}.."
        f"{sold_until.strftime('%Y-%m-%dT%H:%M:%S.000Z')}]"
    )
    if conditions:
        codes = "|".join(_CONDITION_MAP[c] for c in conditions if c in _CONDITION_MAP)
        if codes:
            parts.append(f"conditionIds:{{{codes}}}")
    if min_price is not None or max_price is not None:
        lo = f"{min_price:.2f}" if min_price is not None else ""
        hi = f"{max_price:.2f}" if max_price is not None else ""
        parts.append(f"price:[{lo}..{hi}]")
        parts.append("priceCurrency:USD")
    return ",".join(parts)


def _search_one(query: str, *, conditions: list[str], min_price: float | None,
                max_price: float | None, lookback_days: int,
                limit: int = 200) -> list[dict[str, Any]]:
    until = datetime.now(timezone.utc)
    since = until - timedelta(days=lookback_days)
    flt = _build_filter(sold_since=since, sold_until=until, conditions=conditions,
                        min_price=min_price, max_price=max_price)
    token = _get_token()
    headers = {
        "Authorization": f"Bearer {token}",
        "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
        "Content-Type": "application/json",
    }
    out: list[dict[str, Any]] = []
    offset = 0
    page_size = min(200, limit)
    while len(out) < limit:
        params: dict[str, str] = {
            "q": query,
            "filter": flt,
            "limit": str(min(page_size, limit - len(out))),
            "offset": str(offset),
        }
        r = httpx.get(SEARCH_URL, headers=headers, params=params, timeout=30.0)
        if r.status_code == 401:
            global _token_cache
            _token_cache = None
            token = _get_token()
            headers["Authorization"] = f"Bearer {token}"
            r = httpx.get(SEARCH_URL, headers=headers, params=params, timeout=30.0)
        if r.status_code != 200:
            raise RuntimeError(f"insights search failed: {r.status_code} {r.text[:200]}")
        body = r.json()
        sales = body.get("itemSales") or []
        if not sales:
            break
        for it in sales:
            price_obj = it.get("price") or {}
            try:
                price = float(price_obj.get("value"))
            except (TypeError, ValueError):
                continue
            title = it.get("title") or "(untitled)"
            if not _title_matches_query(title, query):
                continue
            out.append({
                "itemId": it.get("itemId") or "",
                "title": title,
                "price": price,
                "soldDate": it.get("lastSoldDate") or "",
                "condition": it.get("condition") or "",
                "url": it.get("itemWebUrl") or "",
                "query": query,
            })
        total = int(body.get("total", 0))
        offset += len(sales)
        if offset >= total:
            break
    return out


def fetch_report(*, queries: list[str], conditions: list[str],
                 min_price: float | None, max_price: float | None,
                 lookback_days: int = 7,
                 per_query_limit: int = 200) -> tuple[list[dict[str, Any]], list[str]]:
    """Run all queries for one report. Returns (listings, errors).

    Listings are deduped by itemId across queries (an item sold under
    multiple matching keywords would otherwise be double-counted).
    """
    listings: list[dict[str, Any]] = []
    seen: set[str] = set()
    errors: list[str] = []
    for q in queries:
        try:
            results = _search_one(
                q, conditions=conditions,
                min_price=min_price, max_price=max_price,
                lookback_days=lookback_days, limit=per_query_limit,
            )
        except Exception as e:  # noqa: BLE001
            log.warning("insights query %r failed: %s", q, e)
            errors.append(f"{q}: {e}")
            continue
        for it in results:
            iid = it["itemId"] or it["url"]
            if iid in seen:
                continue
            seen.add(iid)
            listings.append(it)
    return listings, errors


def compute_stats(prices: list[float]) -> dict[str, float | int]:
    if not prices:
        return {"count": 0, "mean": 0.0, "median": 0.0, "min": 0.0, "max": 0.0}
    s = sorted(prices)
    n = len(s)
    median = s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2
    return {
        "count": n,
        "mean": round(sum(s) / n, 2),
        "median": round(median, 2),
        "min": round(s[0], 2),
        "max": round(s[-1], 2),
    }
