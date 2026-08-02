#!/usr/bin/env python3
"""Summarize BTC_DATA_PROFILE=1 tracing output (stdlib only)."""
import collections
import math
import re
import sys

ANSI = re.compile(r"\x1b\[[0-9;]*m")
DURATION = r"([\d.]+)(ns|µs|μs|us|ms|s)"
CLOSE = re.compile(r"btc_data_profile:\s+close\s+time\.busy=" + DURATION + r"\s+time\.idle=" + DURATION)
SPAN = re.compile(r"(\w+)(?:\{[^{}]*\})?:\s*$")
FIELD = re.compile(r"\b(\w+)=([\d.]+)\b")
TO_MS = {"ns": 1e-6, "µs": .001, "μs": .001, "us": .001, "ms": 1., "s": 1000.}


def summarize(lines):
    spans = collections.defaultdict(list)
    chunks = []
    last_commit = {}
    complete = {}
    for raw in lines:
        line = ANSI.sub("", raw)
        match = CLOSE.search(line)
        if match:
            span = SPAN.search(line[:match.start()])
            if span:
                busy, bu, idle, iu = match.groups()
                spans[span[1]].append((float(busy) * TO_MS[bu], float(idle) * TO_MS[iu]))
        elif "fetch/decode chunk" in line:
            chunks.append(dict(FIELD.findall(line)))
        elif "indexed finalized range" in line:
            last_commit = dict(FIELD.findall(line))
        elif "initial synchronization completed" in line:
            complete = dict(FIELD.findall(line))
    print("Span durations (ms; nested/concurrent totals overlap, not CPU time)")
    print(f"{'span':28} {'count':>8} {'busy sum':>12} {'idle sum':>12} {'mean':>10} {'p95':>10} {'max':>10}")
    for name, samples in sorted(spans.items(), key=lambda row: -sum(a+b for a,b in row[1])):
        elapsed = sorted(a+b for a,b in samples)
        n = len(samples)
        print(f"{name:28} {n:8d} {sum(a for a,b in samples):12.2f} {sum(b for a,b in samples):12.2f} {sum(elapsed)/n:10.2f} {elapsed[math.ceil(.95*n)-1]:10.2f} {elapsed[-1]:10.2f}")
    if not spans:
        print("No span-close records found; check BTC_DATA_PROFILE=1.")
    if chunks:
        print(f"\nFetch/decode chunks: {len(chunks)}")
        for field in ("blocks", "reused_fetches", "admission_wait_ms"):
            print(f"  {field} sum: {sum(int(c.get(field, 0)) for c in chunks)}")
        for field in ("peak_fetches", "peak_decodes", "buffered_fetches", "retained_decode_bytes", "application_reservation_bytes"):
            print(f"  {field} max: {max(int(c.get(field, 0)) for c in chunks)}")
    if last_commit:
        print("\nLast durable progress:")
        for field in ("last_height", "sync_committed_blocks", "sync_committed_blocks_per_sec", "sync_applied_blocks", "sync_blocks_per_sec", "sync_elapsed_ms"):
            if field in last_commit:
                print(f"  {field}: {last_commit[field]}")
    if complete:
        print("\nInitial synchronization completed:")
        for field in ("height", "applied_blocks", "committed_blocks", "elapsed_ms", "blocks_per_sec"):
            if field in complete:
                print(f"  {field}: {complete[field]}")


if __name__ == "__main__":
    summarize(sys.stdin)
