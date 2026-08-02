#!/usr/bin/env python3
"""Opt-in real-Core acceptance. Uses fresh directories; mutates only explicit disposable regtest."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import time
import urllib.error
import urllib.request


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def wait_for(probe, process, timeout, description):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        require(process.poll() is None, f"indexer exited ({process.returncode}): {description}")
        value = probe()
        if value is not None:
            return value
        time.sleep(0.1)
    raise RuntimeError(f"timed out: {description}")


def manifest(directory):
    try:
        return json.loads((directory / "archive/manifest.json").read_text())
    except FileNotFoundError:
        return None


def block_digest(directory, height):
    return hashlib.sha256((directory / "archive/blocks" / f"{height:010}.capnp").read_bytes()).digest()


def http_json(port, path):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=2) as response:
            return json.load(response)
    except (OSError, urllib.error.URLError):
        return None


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", required=True, type=Path)
    parser.add_argument("--bitcoin-cli", default="bitcoin-cli")
    parser.add_argument("--rpc-arg", action="append", default=[], help="repeat using --rpc-arg=-regtest etc.")
    parser.add_argument("--rest", required=True)
    parser.add_argument("--network", required=True, choices=["mainnet", "testnet3", "testnet4", "signet", "regtest"])
    parser.add_argument("--origin", required=True, type=int)
    parser.add_argument("--work-dir", required=True, type=Path, help="must not exist")
    parser.add_argument("--memory", default="2GiB")
    parser.add_argument("--window-days", default=3, type=int, choices=range(1, 29))
    parser.add_argument("--timeout", type=int, default=3600, help="per phase, seconds")
    parser.add_argument("--pruned-unavailable-origin", type=int, help="explicit missing block/undo height for negative test")
    parser.add_argument("--disposable-regtest-mining-address", help="opt in to invalidate and mine blocks on a disposable regtest node")
    args = parser.parse_args()
    require(args.origin >= 0 and args.timeout > 0, "invalid origin or timeout")
    require(not args.disposable_regtest_mining_address or args.network == "regtest", "reorg test requires regtest")
    server = args.server.resolve(strict=True)
    root = args.work_dir.resolve()
    root.mkdir(parents=True, exist_ok=False)
    env = {key: value for key, value in os.environ.items() if not key.startswith("LIGHT_")}
    env["RUST_LOG"] = "btc_data_archive::spentness=info,btc_data_memory=info,btc_data_indexer=info,warn"

    def rpc(method, *params):
        return subprocess.check_output([args.bitcoin_cli, *args.rpc_arg, method, *map(str, params)], text=True, timeout=60).strip()

    info = json.loads(rpc("getblockchaininfo"))
    expected_chain = {"mainnet": "main", "testnet3": "test"}.get(args.network, args.network)
    require(info["chain"] == expected_chain, "RPC network does not match requested network")
    require(args.origin <= info["blocks"] - args.window_days * 144 + 1, "origin must have an archivable block")

    def command(mode, directory, origin=args.origin, port=None):
        cmd = [str(server), "--mode", mode, "--network", args.network, "--bitcoin-rest", args.rest,
               "--start-height", str(origin), "--data-dir", str(directory), "--memory", args.memory,
               "--reorg-window", f"{args.window_days}d", "--max-connections", "4"]
        if port is not None:
            cmd += ["--bind", f"127.0.0.1:{port}"]
        return cmd

    def run(mode, directory, label, origin=args.origin, expected_success=True):
        started = time.monotonic()
        log = root / f"{label}.log"
        with log.open("wb") as output:
            result = subprocess.run(command(mode, directory, origin), env=env, stdout=output, stderr=subprocess.STDOUT, timeout=args.timeout)
        require((result.returncode == 0) == expected_success, f"unexpected exit {result.returncode}; see {log}")
        print(f"{label}: {time.monotonic() - started:.2f}s (exit {result.returncode})", flush=True)
        return log

    def verify(directory):
        data = manifest(directory)
        require(data is not None and data["tip"] is not None, "no committed manifest")
        require(data["network"] == args.network and data["start_height"] == args.origin, "wrong archive identity")
        tip = data["tip"]
        require(tip["block_hash"] == rpc("getblockhash", tip["height"]), "committed tip does not match Core")
        epoch = directory / "archive/recovery.epoch"
        require(not epoch.exists() or int.from_bytes(epoch.read_bytes(), "big") % 2 == 0, "publication epoch still odd")
        files = list((directory / "archive/blocks").glob("*.capnp"))
        require(sorted(int(path.stem) for path in files) == list(range(args.origin, tip["height"] + 1)), "archive missing or contains unpublished block files")
        print(f"{directory.name}: {len(files)} committed blocks, {sum(p.stat().st_size for p in files)} archive bytes", flush=True)
        return tip

    baseline = root / "baseline"
    recovered = root / "recovered"
    run("check", root / "check", "readiness")
    require(not (root / "check").exists(), "readiness check wrote storage")
    if args.pruned_unavailable_origin is not None:
        require(info["pruned"], "negative pruned check requires a pruned Core node")
        bad = args.pruned_unavailable_origin
        require(0 <= bad < info["pruneheight"] and args.origin >= info["pruneheight"], "origins must straddle the prune boundary")
        log = run("check", root / "pruned-check", "pruned-negative", bad, False)
        require("block/undo unavailable or invalid" in log.read_text(), "negative check did not fail for missing block/undo")
        require(not (root / "pruned-check").exists(), "failed readiness check wrote storage")
    run("once", baseline, "clean-sync")
    clean_tip = verify(baseline)
    port = free_port()
    with (root / "interrupted-sync.log").open("wb") as output:
        process = subprocess.Popen(command("live", recovered, port=port), env=env, stdout=output, stderr=subprocess.STDOUT)
        try:
            def checkpoint():
                data = manifest(recovered)
                return data["tip"] if data else None
            checkpoint_tip = wait_for(checkpoint, process, args.timeout, "first committed checkpoint")
            print(f"terminating live process after observing checkpoint {checkpoint_tip['height']}", flush=True)
            process.kill()
        finally:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=30)
    run("once", recovered, "restart-sync")
    restart_tip = verify(recovered)
    common_tip = min(clean_tip["height"], restart_tip["height"])
    for height in range(args.origin, common_tip + 1):
        require(block_digest(baseline, height) == block_digest(recovered, height), f"clean/restarted archive differs at {height}")
    print(f"clean/restarted archive parity through {common_tip}", flush=True)

    if args.disposable_regtest_mining_address:
        old_height = int(rpc("getblockcount"))
        require(old_height >= 15, "regtest chain too short")
        fork_height = old_height - 7
        require(restart_tip["height"] < fork_height, "fork would touch durable history")
        old_served_hash = rpc("getblockhash", old_height)
        orphan = rpc("getblockhash", fork_height)
        port = free_port()
        with (root / "live-reorg.log").open("wb") as output:
            process = subprocess.Popen(command("live", recovered, port=port), env=env, stdout=output, stderr=subprocess.STDOUT)
            try:
                def matching_tip(height, block_hash):
                    def probe():
                        tip = http_json(port, "/tip")
                        return tip if tip and tip["height"] == height and tip["block_hash"] == block_hash else None
                    return probe
                wait_for(matching_tip(old_height, old_served_hash), process, args.timeout, "original live tip")
                rpc("invalidateblock", orphan)
                shorter = int(rpc("getblockcount"))
                wait_for(matching_tip(shorter, rpc("getblockhash", shorter)), process, args.timeout, "rolled-back live tip")
                rpc("generatetoaddress", 9, args.disposable_regtest_mining_address)
                new_height = int(rpc("getblockcount"))
                new_hash = rpc("getblockhash", new_height)
                require(rpc("getblockhash", fork_height) != orphan, "replacement did not change branch")
                wait_for(matching_tip(new_height, new_hash), process, args.timeout, "replacement live tip")
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/blocks/{new_height}/light", timeout=10) as response:
                    require(bool(response.read()), "empty replacement block response")
                for height in range(args.origin, common_tip + 1):
                    require(block_digest(baseline, height) == block_digest(recovered, height), f"reorg rewrote archived block {height}")
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=30)
        require(process.returncode == 0, f"live shutdown failed: {process.returncode}")
        print("volatile regtest reorg: passed (replacement branch retained on disposable node)", flush=True)
        # A fork touching durable history is deliberately not recoverable in place.
        durable_tip = verify(recovered)
        require(durable_tip["height"] > 0, "deep reorg test needs a non-genesis committed block")
        durable_hash = durable_tip["block_hash"]
        port = free_port()
        deep_log = root / "deep-reorg.log"
        invalidated = False
        with deep_log.open("wb") as output:
            process = subprocess.Popen(command("live", recovered, port=port), env=env, stdout=output, stderr=subprocess.STDOUT)
            try:
                wait_for(matching_tip(new_height, new_hash), process, args.timeout, "live tip before deep reorg")
                rpc("invalidateblock", durable_hash)
                invalidated = True
                require(process.wait(timeout=args.timeout) != 0, "indexer accepted a durable fork")
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=30)
                if invalidated:
                    rpc("reconsiderblock", durable_hash)
        require("differs from source hash" in deep_log.read_text(), "deep fork did not produce the expected resync error")
        for height in range(args.origin, common_tip + 1):
            require(block_digest(baseline, height) == block_digest(recovered, height), f"deep reorg rewrote archived block {height}")
        run("once", recovered, "restored-regtest-sync")
        verify(recovered)
        print("durable regtest fork: rejected without rewriting committed blocks", flush=True)
    print("Requested acceptance phases completed; process-kill smoke test is not a power-loss test.")


if __name__ == "__main__":
    main()
