from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

from app import db
from app.services import rate_limit


def test_rate_limit_survives_transaction_that_rolls_back():
    db.init_db()
    with db.connect() as conn:
        first = rate_limit.allow("test", limit=1, window=60)
        conn.commit()

    with db.connect() as conn:
        conn.execute("BEGIN")
        second = rate_limit.allow("test", limit=1, window=60)
        conn.rollback()

    with db.connect() as conn:
        third = rate_limit.allow("test", limit=1, window=60)

    assert first is True
    assert second is False
    assert third is False


def test_rate_limit_concurrent_cold_window_allows_at_most_limit():
    db.init_db()
    workers = 20
    limit = 5
    for run in range(5):
        key = f"concurrent-cold-{run}-{time.monotonic_ns()}"
        barrier = threading.Barrier(workers)

        def _hit() -> bool:
            barrier.wait()
            return rate_limit.allow(key, limit=limit, window=60)

        with ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(lambda _: _hit(), range(workers)))

        assert sum(results) == limit


def test_rate_limit_concurrent_near_limit_allows_at_most_remaining():
    db.init_db()
    workers = 20
    limit = 5
    for run in range(5):
        key = f"concurrent-near-{run}-{time.monotonic_ns()}"
        for _ in range(limit - 1):
            assert rate_limit.allow(key, limit=limit, window=60) is True
        barrier = threading.Barrier(workers)

        def _hit() -> bool:
            barrier.wait()
            return rate_limit.allow(key, limit=limit, window=60)

        with ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(lambda _: _hit(), range(workers)))

        assert sum(results) == 1


def test_rate_limit_resets_after_window_expires(monkeypatch):
    db.init_db()
    now = 1_000_000.0
    monkeypatch.setattr(rate_limit.time, "time", lambda: now)
    key = f"expiry-{time.monotonic_ns()}"

    assert rate_limit.allow(key, limit=1, window=10.0) is True
    assert rate_limit.allow(key, limit=1, window=10.0) is False

    now += 10.0
    assert rate_limit.allow(key, limit=1, window=10.0) is True
    assert rate_limit.allow(key, limit=1, window=10.0) is False
