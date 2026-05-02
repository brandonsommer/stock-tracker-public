"""FastAPI control surface — eBay-related endpoints only.

This is a curated extract of the full app's server. It shows the HTTP
surface the frontend uses to drive eBay Browse scraping and the new
Marketplace Insights "Pricing Report" feature.

Persistent state (report configs, snapshots, watchlists) lives in a
local data store accessed via `runner.data`. No data leaves the host;
the only outbound calls are to api.ebay.com.
"""
from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

import ebay_browse
import ebay_insights  # noqa: F401  (used via PricingRunner)
from pricing import PricingRunner

load_dotenv()
logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("stock-tracker")


class Runner:
    """Stand-in for the full app's runner — owns the scheduler + data client."""
    def __init__(self) -> None:
        self.scheduler = AsyncIOScheduler(timezone="UTC")
        self.data = ...  # type: ignore  # local JSON data-server client (omitted)
        self.pricing = PricingRunner(self.scheduler, self.data)

    async def start(self) -> None:
        self.scheduler.start()
        await self.pricing.reschedule_all()

    async def shutdown(self) -> None:
        self.scheduler.shutdown(wait=False)


runner: Runner | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global runner
    runner = Runner()
    await runner.start()
    yield
    await runner.shutdown()


app = FastAPI(lifespan=lifespan)


# ── eBay Browse API: live-listings watchlist (already approved usage) ───────

@app.post("/api/scraper/ebay/run-now")
async def ebay_run_now():
    """Manual trigger for the existing Browse-API watchlist scraper."""
    assert runner is not None
    watchlist = await runner.data.get_section("ebay_watchlist", []) or []
    rr = await ebay_browse.run(watchlist=watchlist)
    return {
        "items_checked": rr.items_checked,
        "matches": len(rr.matches),
        "errors": rr.antibot_events,
        "error": rr.error,
    }


# ── Marketplace Insights: pricing reports ───────────────────────────────────

class ExcludeBody(BaseModel):
    excluded: bool


@app.post("/api/scraper/pricing/reports/{report_id}/run-now")
async def pricing_run_report(report_id: str):
    """Run one report immediately (manual trigger). Calls Marketplace Insights once
    per query in the report, computes stats, persists a snapshot."""
    assert runner is not None
    try:
        snap = await runner.pricing.run_report(report_id, trigger="manual")
    except ValueError as e:
        raise HTTPException(404, str(e))
    return {"snapshotId": snap["id"], "stats": snap["stats"], "errors": snap.get("errors", [])}


@app.post("/api/scraper/pricing/reports/{report_id}/start")
async def pricing_start_report(report_id: str):
    """Activate the cron schedule for a report (default: weekly)."""
    assert runner is not None
    try:
        await runner.pricing.start_report(report_id)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"reportId": report_id, "status": "running"}


@app.post("/api/scraper/pricing/reports/{report_id}/stop")
async def pricing_stop_report(report_id: str):
    assert runner is not None
    await runner.pricing.stop_report(report_id)
    return {"reportId": report_id, "status": "stopped"}


@app.post("/api/scraper/pricing/snapshots/{snapshot_id}/listings/{item_id:path}/exclude")
async def pricing_set_excluded(snapshot_id: str, item_id: str, body: ExcludeBody):
    """Toggle a listing's excluded flag and recompute the snapshot's stats locally.
    Makes NO eBay API calls — pure local recomputation."""
    assert runner is not None
    snap = await runner.pricing.set_listing_excluded(snapshot_id, item_id, body.excluded)
    if snap is None:
        raise HTTPException(404, "snapshot or listing not found")
    return {"snapshotId": snap["id"], "stats": snap["stats"]}
