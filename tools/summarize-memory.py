#!/usr/bin/env python3
"""Summarize memory samples from RUST_LOG=info,btc_data_memory=debug logs.
Retained memory and application reservations are estimates, not transient decoder peaks.
"""
import math
import re
import sys


def stats(values):
    values = sorted(values)
    if not values:
        return "no samples"
    return f"n={len(values)} max={values[-1]:.2f} p99.9={values[math.ceil(.999 * len(values)) - 1]:.2f}"


fields = {key: [] for key in ("retained_raw_ratio", "application_raw_ratio", "retained_bytes", "decoded_bytes", "undo_bytes", "window_bytes", "vm_hwm_bytes", "cache_usage_bytes", "memtable_bytes")}
for line in sys.stdin:
    line = re.sub(r"\x1b\[[0-9;]*m", "", line)
    values = {k: int(v) for k, v in re.findall(r"\b(\w+)=(\d+)\b", line)}
    if values.get("raw_bytes") and "decoded_bytes" in values:
        fields["application_raw_ratio"].append(values["decoded_bytes"] / values["raw_bytes"])
    if values.get("raw_bytes") and "retained_bytes" in values:
        fields["retained_raw_ratio"].append(values["retained_bytes"] / values["raw_bytes"])
    for field in fields:
        if field in values:
            fields[field].append(values[field])
for key, values in fields.items():
    print(f"{key}: {stats(values)}")
