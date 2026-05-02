"""eBay Browse API scraper.

Replaces the SERP-scraping approach (Akamai blocks the IP at the edge —
SeleniumBase UC can't help when fingerprinting isn't the variable).

Auth: OAuth2 client-credentials. EBAY_CLIENT_ID / EBAY_CLIENT_SECRET come
from the .env. Token is cached in-process for ~2 hours per response.

Free tier: 5,000 calls/day. At 15-min cadence with N watchlist items,
that's N*96/day — plenty of headroom.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import logging
import os
import re
import time
from typing import Iterable

import httpx

from base import ScrapeMatch, ScrapeRun, dump_probe, now_iso

log = logging.getLogger(__name__)
SOURCE = "ebay"

TOKEN_URL = "https://api.ebay.com/identity/v1/oauth2/token"
SEARCH_URL = "https://api.ebay.com/buy/browse/v1/item_summary/search"
SCOPE = "https://api.ebay.com/oauth/api_scope"

_CONDITION_MAP = {
    "new": "1000",
    "new_other": "1500",
    "mfr_refurb": "2000",
    "seller_refurb": "2500",
    "used": "3000",
    "parts": "7000",
}
_SORT_MAP = {
    "newly_listed": "newlyListed",
    "best_match": None,  # API default
    "ending_soonest": "endingSoonest",
}

# Process-level token cache: (token, expires_at_epoch).
_token_cache: tuple[str, float] | None = None

# Phrases that indicate the listing is for an accessory/empty packaging,
# not the actual item. Matched case-insensitively against the title.
_EXCLUDE_PHRASES = ("box only", "empty box", "case only", "manual only")

_TOKEN_RE = re.compile(r"[A-Za-z0-9]+")


def _title_matches_query(title: str, query: str) -> bool:
    """True if every alphanumeric token in the query (len >= 2) appears in the
    title. Filters out results that only matched on description content."""
    title_l = title.lower()
    tokens = [t.lower() for t in _TOKEN_RE.findall(query) if len(t) >= 2]
    if not tokens:
        return True
    return all(t in title_l for t in tokens)


def _get_token() -> str:
    """Return a valid Bearer token, refreshing if cached one is near expiry."""
    global _token_cache
    if _token_cache and _token_cache[1] > time.time() + 60:
        return _token_cache[0]

    client_id = os.environ.get("EBAY_CLIENT_ID", "").strip()
    client_secret = os.environ.get("EBAY_CLIENT_SECRET", "").strip()
    if not client_id or not client_secret:
        raise RuntimeError("EBAY_CLIENT_ID / EBAY_CLIENT_SECRET not set in .env")

    auth = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode()
    r = httpx.post(
        TOKEN_URL,
        headers={"Authorization": f"Basic {auth}",
                 "Content-Type": "application/x-www-form-urlencoded"},
        data={"grant_type": "client_credentials", "scope": SCOPE},
        timeout=15.0,
    )
    if r.status_code != 200:
        raise RuntimeError(f"eBay token exchange failed: {r.status_code} {r.text[:200]}")
    body = r.json()
    token = body["access_token"]
    expires_in = int(body.get("expires_in", 7200))
    _token_cache = (token, time.time() + expires_in)
    log.info("refreshed eBay OAuth token (expires in %ds)", expires_in)
    return token


def _build_filter(*, max_price: float | None, min_price: float | None,
                  condition: list[str] | None,
                  buy_it_now: bool, auction: bool, free_shipping: bool,
                  us_only: bool) -> str:
    parts: list[str] = []
    if min_price is not None or max_price is not None:
        lo = f"{min_price:.2f}" if min_price is not None else ""
        hi = f"{max_price:.2f}" if max_price is not None else ""
        parts.append(f"price:[{lo}..{hi}]")
        parts.append("priceCurrency:USD")
    if condition:
        codes = "|".join(_CONDITION_MAP[c] for c in condition if c in _CONDITION_MAP)
        if codes:
            parts.append(f"conditionIds:{{{codes}}}")
    buying: list[str] = []
    if buy_it_now:
        buying.append("FIXED_PRICE")
    if auction:
        buying.append("AUCTION")
    if buying:
        parts.append(f"buyingOptions:{{{'|'.join(buying)}}}")
    if free_shipping:
        parts.append("deliveryOptions:{FREE_SHIPPING}")
    if us_only:
        parts.append("itemLocationCountry:US")
    return ",".join(parts)


def _search(item: dict, *, limit: int = 50) -> list[dict]:
    """Call Browse API for one watchlist item, return list of result dicts."""
    f = item.get("filters") or {}
    params: dict[str, str] = {
        "q": item["query"],
        "limit": str(limit),
    }
    flt = _build_filter(
        max_price=item.get("priceThreshold"),
        min_price=item.get("minPrice"),
        condition=f.get("condition") or [],
        buy_it_now=f.get("buyItNow", True),
        auction=f.get("auction", False),
        free_shipping=f.get("freeShipping", False),
        us_only=f.get("usOnly", True),
    )
    if flt:
        params["filter"] = flt
    sort = _SORT_MAP.get(f.get("sort", "newly_listed"))
    if sort:
        params["sort"] = sort

    min_price = item.get("minPrice")
    token = _get_token()
    headers = {
        "Authorization": f"Bearer {token}",
        "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
        "Content-Type": "application/json",
    }
    r = httpx.get(SEARCH_URL, headers=headers, params=params, timeout=20.0)
    if r.status_code == 401:
        # Token may have been revoked — clear cache and retry once.
        global _token_cache
        _token_cache = None
        token = _get_token()
        headers["Authorization"] = f"Bearer {token}"
        r = httpx.get(SEARCH_URL, headers=headers, params=params, timeout=20.0)
    if r.status_code != 200:
        raise RuntimeError(f"eBay search failed: {r.status_code} {r.text[:200]}")
    body = r.json()
    out: list[dict] = []
    for it in body.get("itemSummaries", []) or []:
        price_obj = it.get("price") or {}
        try:
            price = float(price_obj.get("value"))
        except (TypeError, ValueError):
            continue
        # Defensive floor: drop sub-min-price results even if the API filter
        # let them through (parts/accessories that share the search keywords).
        if min_price is not None and price < min_price:
            continue
        title = it.get("title") or "(untitled)"
        title_l = title.lower()

        # Filter: exclude "box only" / accessory listings.
        if any(p in title_l for p in _EXCLUDE_PHRASES):
            continue

        # Filter: title must contain the query terms (drops description-only
        # matches where unrelated items just mention the keyword).
        if not _title_matches_query(title, item["query"]):
            continue

        # Filter: drop multi-variation listings where the cheapest SKU
        # (what `price` reflects) is below the threshold but other SKUs
        # aren't — title says "RTX 5090" but cart offers lower-end variants.
        pr = it.get("priceRange") or {}
        try:
            pr_from = float(pr.get("from", {}).get("value")) if pr.get("from") else None
            pr_to = float(pr.get("to", {}).get("value")) if pr.get("to") else None
        except (TypeError, ValueError):
            pr_from = pr_to = None
        if pr_from is not None and pr_to is not None and pr_to > pr_from:
            continue

        # Filter: drop sellers with 0 feedback (common scam pattern).
        seller = it.get("seller") or {}
        try:
            fb_score = int(seller.get("feedbackScore") or 0)
        except (TypeError, ValueError):
            fb_score = 0
        if fb_score <= 0:
            continue

        out.append({
            "title": title,
            "price": price,
            "url": it.get("itemWebUrl") or "",
            "in_stock": True,  # search results are always live listings
        })
    return out


def _match_watchlist(items: Iterable[dict], probe: bool = False) -> tuple[list[ScrapeMatch], int, int]:
    """Returns (matches, items_checked, errors). antibot is unused for the API."""
    matches: list[ScrapeMatch] = []
    checked = 0
    errors = 0
    for item in items:
        if not item.get("enabled", True):
            continue
        checked += 1
        try:
            results = _search(item)
        except Exception as e:  # noqa: BLE001
            log.warning("search failed for %s: %s", item.get("query"), e)
            errors += 1
            if probe:
                dump_probe(SOURCE, "api-error",
                           meta={"query": item.get("query"), "error": str(e)})
            continue
        if probe:
            dump_probe(SOURCE, "ok",
                       meta={"query": item.get("query"), "result_count": len(results),
                             "first_three": results[:3]})
        if not results:
            continue
        top = results[0]
        matches.append(ScrapeMatch(
            item_id=item["id"], item_key=item["query"],
            name=top["title"], url=top["url"],
            price=top["price"], in_stock=True,
        ))
    return matches, checked, errors


async def run(*, watchlist: list[dict], probe: bool = False) -> ScrapeRun:
    rr = ScrapeRun(source=SOURCE, started_ts=now_iso())
    try:
        matches, checked, errors = await asyncio.to_thread(_match_watchlist, watchlist, probe)
        rr.matches = matches
        rr.items_checked = checked
        # Reuse antibot_events as the API-error counter so the existing UI
        # surface (run-now panel, scraper_health) shows non-zero when the API
        # is misconfigured or rate-limited.
        rr.antibot_events = errors
        if errors and not matches:
            rr.error = f"all {errors} searches failed — check EBAY_CLIENT_ID/SECRET in .env"
    except Exception as e:  # noqa: BLE001
        rr.error = f"{type(e).__name__}: {e}"
        log.exception("eBay run failed")
    return rr


def _cli() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--probe", action="store_true")
    p.add_argument("--query", required=True)
    p.add_argument("--max", type=float, default=None)
    args = p.parse_args()
    logging.basicConfig(level=logging.INFO)
    from dotenv import load_dotenv
    load_dotenv()
    fake = {"id": "probe", "query": args.query, "priceThreshold": args.max,
            "enabled": True, "filters": {}}
    rr = asyncio.run(run(watchlist=[fake], probe=args.probe))
    for m in rr.matches:
        print(f"  top: {m.name!r:60} ${m.price}")
    print(f"items_checked={rr.items_checked} errors={rr.antibot_events} error={rr.error}")


if __name__ == "__main__":
    _cli()
