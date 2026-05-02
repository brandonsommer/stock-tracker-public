"""Common scrape-result types shared by the scraper modules."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

PROBES_DIR = Path(__file__).resolve().parent / "probes"


@dataclass
class ScrapeMatch:
    item_id: str
    item_key: str
    name: str
    url: str
    price: float | None
    in_stock: bool


@dataclass
class ScrapeRun:
    source: str
    started_ts: str
    matches: list[ScrapeMatch] = field(default_factory=list)
    items_checked: int = 0
    antibot_events: int = 0
    error: str | None = None


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def dump_probe(source: str, label: str, *, meta: dict[str, Any] | None = None,
               **_kw) -> Path:
    ts = datetime.now().strftime("%Y%m%dT%H%M%S")
    out = PROBES_DIR / f"{source}-{ts}-{label}"
    out.mkdir(parents=True, exist_ok=True)
    if meta is not None:
        (out / "meta.json").write_text(json.dumps(meta, indent=2, default=str))
    return out
