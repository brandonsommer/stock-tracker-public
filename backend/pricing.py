"""Pricing-report runner.

Excerpted from the full scheduler so reviewers can see the end-to-end
flow for one Marketplace Insights report:

    fetch_report() → compute_stats() → snapshot persisted to local JSON

Each report has its own cron trigger (APScheduler). On fire, this module
calls ebay_insights.fetch_report() with the configured queries, computes
summary stats, and appends a snapshot to local storage. The UI renders
the snapshot history (mean trend chart, % delta vs previous snapshot)
and lets the user mark individual sold listings as outliers — which
recomputes that snapshot's stats locally without any new eBay calls.

Snapshot shape:
    {
      "id": "sn<timestamp>",
      "reportId": "<report id>",
      "ts": "<iso8601 utc>",
      "stats": { count, mean, median, min, max },
      "listings": [
        { itemId, title, price, soldDate, condition, url, query, excluded }
      ],
      "errors": [...]   # per-query errors, if any
    }
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger

import ebay_insights

log = logging.getLogger(__name__)

PRICING_SNAPSHOTS_CAP = 1000


class PricingRunner:
    """Owns the per-report APScheduler jobs and the snapshot store.

    `data` is any async key/value section store with .get_section /
    .put_section / .mutate_section — in the full app this is a thin
    client over a local JSON-file data server.
    """

    def __init__(self, scheduler: AsyncIOScheduler, data) -> None:
        self.scheduler = scheduler
        self.data = data

    # ── schedule lifecycle ──────────────────────────────────────────────────

    async def reschedule_all(self) -> None:
        """One APScheduler job per enabled pricing report."""
        reports = await self.data.get_section("pricing_reports", []) or []
        for rep in reports:
            if not rep.get("enabled", True):
                continue
            cron = (rep.get("scheduleCron") or "").strip()
            if not cron:
                continue
            try:
                trigger = CronTrigger.from_crontab(cron, timezone="UTC")
            except Exception as e:  # noqa: BLE001
                log.warning("report %s has invalid cron %r: %s", rep["id"], cron, e)
                continue
            self.scheduler.add_job(
                self._fire_job, trigger,
                id=f"pricing:{rep['id']}", replace_existing=True, args=[rep["id"]],
            )

    async def start_report(self, report_id: str) -> None:
        rep = await self._get_report(report_id)
        cron = (rep.get("scheduleCron") or "").strip()
        if not cron:
            raise ValueError("report has no scheduleCron")
        self.scheduler.add_job(
            self._fire_job, CronTrigger.from_crontab(cron, timezone="UTC"),
            id=f"pricing:{report_id}", replace_existing=True, args=[report_id],
        )

    async def stop_report(self, report_id: str) -> None:
        jid = f"pricing:{report_id}"
        if self.scheduler.get_job(jid):
            self.scheduler.remove_job(jid)

    async def _fire_job(self, report_id: str) -> None:
        try:
            await self.run_report(report_id, trigger="scheduled")
        except Exception:  # noqa: BLE001
            log.exception("pricing report %s failed", report_id)

    # ── one report run = one Marketplace Insights call cycle ─────────────────

    async def run_report(self, report_id: str, *, trigger: str = "manual") -> dict:
        """Fetch sold listings via Marketplace Insights, compute stats, append snapshot."""
        rep = await self._get_report(report_id)
        t0 = datetime.now(timezone.utc)
        queries = [q for q in (rep.get("queries") or []) if isinstance(q, str) and q.strip()]
        listings, errors = await asyncio.to_thread(
            ebay_insights.fetch_report,
            queries=queries,
            conditions=rep.get("conditions") or [],
            min_price=rep.get("minPrice"),
            max_price=rep.get("maxPrice"),
            lookback_days=int(rep.get("lookbackDays", 7)),
        )
        prices = [li["price"] for li in listings]
        stats = ebay_insights.compute_stats(prices)
        snapshot = {
            "id": f"sn{datetime.now().timestamp()}",
            "reportId": report_id,
            "ts": t0.isoformat(),
            "stats": stats,
            "listings": [{**li, "excluded": False} for li in listings],
            "errors": errors,
        }
        existing = await self.data.get_section("pricing_snapshots", []) or []
        merged = ([snapshot] + existing)[:PRICING_SNAPSHOTS_CAP]
        await self.data.put_section("pricing_snapshots", merged)
        log.info("report %s (%s): %d listings, mean=%s median=%s",
                 report_id, trigger, stats["count"], stats["mean"], stats["median"])
        return snapshot

    # ── outlier handling: local-only stat recomputation ─────────────────────

    async def set_listing_excluded(self, snapshot_id: str, item_id: str,
                                   excluded: bool) -> dict | None:
        """Mark one listing in a snapshot as excluded (or restore it).

        Recomputes the snapshot's stats from the remaining non-excluded
        listings. NO eBay API calls are made — purely local recomputation
        on already-fetched data.
        """
        def _mut(snaps: list[dict]) -> dict | None:
            for sn in snaps:
                if sn.get("id") != snapshot_id:
                    continue
                for li in sn.get("listings", []):
                    if (li.get("itemId") or li.get("url")) == item_id:
                        li["excluded"] = bool(excluded)
                        prices = [x["price"] for x in sn["listings"] if not x.get("excluded")]
                        sn["stats"] = ebay_insights.compute_stats(prices)
                        return sn
            return None
        return await self.data.mutate_section("pricing_snapshots", _mut, [])

    # ── helpers ──────────────────────────────────────────────────────────────

    async def _get_report(self, report_id: str) -> dict:
        reports = await self.data.get_section("pricing_reports", []) or []
        rep = next((r for r in reports if r["id"] == report_id), None)
        if not rep:
            raise ValueError(f"unknown pricing report: {report_id}")
        return rep
