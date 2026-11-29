#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Flow Load Test GUI

Standalone Tkinter GUI for Flow / Google Apps Script load testing.
Standard library only; no pip install required.

Outputs per run:
  *_summary.csv
  *_raw.csv
  *_report.json
  *_run.log
"""
from __future__ import annotations

import concurrent.futures as cf
import csv
import json
import math
import os
import queue
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

APP_TITLE = "Flow Load Test GUI"
APP_VERSION = "2.0"

DEFAULTS = {
    "url": "",
    "key": "",
    "mode": "auto",
    "scenario": "mixed",
    "users": 20,
    "levels": [1, 5, 10, 20, 30, 50],
    "rounds": 2,
    "write_ratio": 30,
    "p95_limit_ms": 1500,
    "error_limit_pct": 1.0,
    "think_ms": 500,
    "stop_on_fail": True,
    "timeout_s": 60,
    "output_dir": "loadtest_results",
}


@dataclass
class Result:
    level: int
    vu: int
    round: int
    kind: str
    status: int
    client_ms: float
    server_ms: float = 0.0
    lock_wait_ms: float = 0.0
    read_state_ms: float = 0.0
    write_state_ms: float = 0.0
    route_ms: float = 0.0
    gateway_ms: float = 0.0
    http_key_ms: float = 0.0
    admin_lookup_ms: float = 0.0
    lock_hold_ms: float = 0.0
    db_open_ms: float = 0.0
    sheet_lookup_ms: float = 0.0
    sheet_meta_ms: float = 0.0
    sheet_read_ms: float = 0.0
    parse_state_ms: float = 0.0
    apply_patch_ms: float = 0.0
    authorize_ms: float = 0.0
    validate_ms: float = 0.0
    recurrence_ms: float = 0.0
    record_changes_ms: float = 0.0
    notify_ms: float = 0.0
    versioning_ms: float = 0.0
    stringify_state_ms: float = 0.0
    sheet_write_ms: float = 0.0
    flush_ms: float = 0.0
    property_write_ms: float = 0.0
    response_build_ms: float = 0.0
    other_server_ms: float = 0.0
    error: str = ""


def percentile(values, p):
    if not values:
        return 0.0
    a = sorted(values)
    i = max(0, min(len(a) - 1, math.ceil(p * len(a)) - 1))
    return a[i]


def mean(values):
    return statistics.fmean(values) if values else 0.0


def parse_levels(text):
    vals = []
    for part in str(text).replace(";", ",").split(","):
        part = part.strip()
        if not part:
            continue
        n = int(part)
        if n < 1 or n > 200:
            raise ValueError("Mỗi mức user phải nằm trong khoảng 1–200.")
        vals.append(n)
    vals = sorted(set(vals))
    if not vals:
        raise ValueError("Hãy nhập ít nhất một mức user, ví dụ 1,5,10,20,50.")
    return vals


def post_rpc(url, key, path, method="GET", body=None, timeout=60):
    payload = json.dumps(
        {
            "kind": "flow-load-test",
            "key": key,
            "path": path,
            "method": method,
            "body": body or {},
        },
        separators=(",", ":"),
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "User-Agent": f"Flow-LoadTest-GUI/{APP_VERSION}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                return data
        except Exception:
            pass
        raise RuntimeError(f"HTTP {e.code}: {raw[:300]}") from e


def setup_tasks(url, key, count, timeout):
    r = post_rpc(
        url,
        key,
        "/load-test/setup",
        "POST",
        {"count": max(1, min(200, int(count)))},
        timeout,
    )
    if int(r.get("status", 0)) != 200:
        raise RuntimeError((r.get("data") or {}).get("error", "load-test setup failed"))
    return r["data"]


def run_one(url, key, req, vu, round_no, kind, level, barrier, timeout):
    try:
        barrier.wait(timeout=20)
    except threading.BrokenBarrierError:
        pass
    t = time.perf_counter()
    try:
        r = post_rpc(
            url,
            key,
            req["path"],
            req.get("method", "GET"),
            req.get("body", {}),
            timeout,
        )
        ms = (time.perf_counter() - t) * 1000
        meta = r.get("meta") or {}
        data = r.get("data") or {}
        return Result(
            level=level,
            vu=vu,
            round=round_no,
            kind=kind,
            status=int(r.get("status", 0)),
            client_ms=ms,
            server_ms=float(meta.get("serverMs", 0) or 0),
            lock_wait_ms=float(meta.get("lockWaitMs", 0) or 0),
            read_state_ms=float(meta.get("readStateMs", 0) or 0),
            write_state_ms=float(meta.get("writeStateMs", 0) or 0),
            route_ms=float(meta.get("routeTotalMs", meta.get("routeMs", 0)) or 0),
            gateway_ms=max(0.0, ms-float(meta.get("serverMs", 0) or 0)),
            http_key_ms=float(meta.get("httpKeyMs", 0) or 0),
            admin_lookup_ms=float(meta.get("adminLookupMs", 0) or 0),
            lock_hold_ms=float(meta.get("lockHoldMs", 0) or 0),
            db_open_ms=float(meta.get("dbOpenMs", 0) or 0),
            sheet_lookup_ms=float(meta.get("sheetLookupMs", 0) or 0),
            sheet_meta_ms=float(meta.get("sheetMetaMs", 0) or 0),
            sheet_read_ms=float(meta.get("sheetReadMs", 0) or 0),
            parse_state_ms=float(meta.get("parseStateMs", 0) or 0),
            apply_patch_ms=float(meta.get("applyPatchMs", 0) or 0),
            authorize_ms=float(meta.get("authorizeMs", 0) or 0),
            validate_ms=float(meta.get("validateMs", 0) or 0),
            recurrence_ms=float(meta.get("recurrenceMs", 0) or 0),
            record_changes_ms=float(meta.get("recordChangesMs", 0) or 0),
            notify_ms=float(meta.get("notifyMs", 0) or 0),
            versioning_ms=float(meta.get("versioningMs", 0) or 0),
            stringify_state_ms=float(meta.get("stringifyStateMs", 0) or 0),
            sheet_write_ms=float(meta.get("sheetWriteMs", 0) or 0),
            flush_ms=float(meta.get("flushMs", 0) or 0),
            property_write_ms=float(meta.get("propertyWriteMs", 0) or 0),
            response_build_ms=float(meta.get("responseBuildMs", 0) or 0),
            other_server_ms=float(meta.get("otherServerMs", 0) or 0),
            error=str(data.get("error", "") or ""),
        )
    except Exception as e:
        return Result(
            level=level,
            vu=vu,
            round=round_no,
            kind=kind,
            status=0,
            client_ms=(time.perf_counter() - t) * 1000,
            error=str(e),
        )


def build_requests(url, key, users, round_no, scenario, write_ratio, timeout):
    setup = None
    if scenario == "write":
        write_count = users
    elif scenario == "conflict":
        write_count = 1
    elif scenario == "mixed":
        write_count = max(0, min(users, round(users * write_ratio / 100)))
    else:
        write_count = 0

    if write_count:
        setup = setup_tasks(
            url,
            key,
            1 if scenario == "conflict" else max(1, write_count),
            timeout,
        )

    requests = []
    wi = 0
    for i in range(users):
        if scenario == "read":
            requests.append(("READ", {"path": "/state", "method": "GET", "body": {}}))
        elif scenario == "write":
            before = setup["tasks"][i]
            after = dict(before)
            after.update(status="doing", progress=min(99, 10 + round_no))
            requests.append(
                (
                    "WRITE",
                    {
                        "path": "/state",
                        "method": "PATCH",
                        "body": {
                            "revision": setup["revision"],
                            "changes": [
                                {
                                    "collection": "tasks",
                                    "id": before["id"],
                                    "before": before,
                                    "after": after,
                                    "index": i,
                                    "nextIndex": i,
                                }
                            ],
                        },
                    },
                )
            )
        elif scenario == "conflict":
            before = setup["tasks"][0]
            after = dict(before)
            after.update(status="doing", progress=min(99, 10 + (i % 80)))
            requests.append(
                (
                    "SAME_TASK",
                    {
                        "path": "/state",
                        "method": "PATCH",
                        "body": {
                            "revision": setup["revision"],
                            "changes": [
                                {
                                    "collection": "tasks",
                                    "id": before["id"],
                                    "before": before,
                                    "after": after,
                                    "index": 0,
                                    "nextIndex": 0,
                                }
                            ],
                        },
                    },
                )
            )
        else:  # mixed
            is_write = i < write_count
            if is_write:
                before = setup["tasks"][wi]
                after = dict(before)
                after.update(status="doing", progress=min(99, 10 + round_no))
                idx = wi
                wi += 1
                requests.append(
                    (
                        "WRITE",
                        {
                            "path": "/state",
                            "method": "PATCH",
                            "body": {
                                "revision": setup["revision"],
                                "changes": [
                                    {
                                        "collection": "tasks",
                                        "id": before["id"],
                                        "before": before,
                                        "after": after,
                                        "index": idx,
                                        "nextIndex": idx,
                                    }
                                ],
                            },
                        },
                    )
                )
            else:
                requests.append(("READ", {"path": "/state", "method": "GET", "body": {}}))
    return requests


def summarize(rows, wall_s, users, scenario, p95_limit, error_limit):
    lat = [r.client_ms for r in rows]

    def expected(r):
        return scenario == "conflict" and r.status == 409

    errors = sum(1 for r in rows if r.status != 200 and not expected(r))
    ok = sum(1 for r in rows if r.status == 200)
    conflicts = sum(1 for r in rows if r.status == 409)
    d = {
        "users": users,
        "scenario": scenario,
        "requests": len(rows),
        "pass": ok,
        "conflict409": conflicts,
        "errors": errors,
        "error_pct": errors / len(rows) * 100 if rows else 0.0,
        "rps": len(rows) / wall_s if wall_s else 0.0,
        "avg_ms": mean(lat),
        "p50_ms": percentile(lat, 0.50),
        "p90_ms": percentile(lat, 0.90),
        "p95_ms": percentile(lat, 0.95),
        "p99_ms": percentile(lat, 0.99),
        "max_ms": max(lat, default=0.0),
        "server_avg_ms": mean([r.server_ms for r in rows]),
        "lock_avg_ms": mean([r.lock_wait_ms for r in rows]),
        "read_avg_ms": mean([r.read_state_ms for r in rows]),
        "write_avg_ms": mean([r.write_state_ms for r in rows]),
        "route_avg_ms": mean([r.route_ms for r in rows]),
        "gateway_avg_ms": mean([r.gateway_ms for r in rows]),
        "http_key_avg_ms": mean([r.http_key_ms for r in rows]),
        "admin_avg_ms": mean([r.admin_lookup_ms for r in rows]),
        "lock_hold_avg_ms": mean([r.lock_hold_ms for r in rows]),
        "db_open_avg_ms": mean([r.db_open_ms for r in rows]),
        "sheet_read_avg_ms": mean([r.sheet_read_ms for r in rows]),
        "parse_avg_ms": mean([r.parse_state_ms for r in rows]),
        "apply_avg_ms": mean([r.apply_patch_ms for r in rows]),
        "authorize_avg_ms": mean([r.authorize_ms for r in rows]),
        "validate_avg_ms": mean([r.validate_ms for r in rows]),
        "sheet_write_avg_ms": mean([r.sheet_write_ms for r in rows]),
        "flush_avg_ms": mean([r.flush_ms for r in rows]),
        "response_avg_ms": mean([r.response_build_ms for r in rows]),
        "other_server_avg_ms": mean([r.other_server_ms for r in rows]),
    }
    d["verdict"] = (
        "PASS"
        if d["p95_ms"] <= p95_limit and d["error_pct"] <= error_limit
        else "FAIL"
    )
    if d["verdict"] == "PASS" and (
        d["p95_ms"] > p95_limit * 0.8 or d["error_pct"] > error_limit * 0.5
    ):
        d["verdict"] = "WARN"
    return d


class FlowLoadTestGUI(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title(f"{APP_TITLE} v{APP_VERSION}")
        self.geometry("1320x850")
        self.minsize(1050, 700)

        self.msg_queue = queue.Queue()
        self.stop_event = threading.Event()
        self.worker = None
        self.current_log_path = None
        self.last_output_dir = Path.cwd()

        self._make_vars()
        self._build_ui()
        self.after(100, self._drain_queue)
        self.protocol("WM_DELETE_WINDOW", self._on_close)

    def _make_vars(self):
        d = DEFAULTS
        self.url_var = tk.StringVar(value=d["url"])
        self.key_var = tk.StringVar(value=d["key"])
        self.mode_var = tk.StringVar(value=d["mode"])
        self.scenario_var = tk.StringVar(value=d["scenario"])
        self.users_var = tk.StringVar(value=str(d["users"]))
        self.levels_var = tk.StringVar(value=",".join(map(str, d["levels"])))
        self.rounds_var = tk.StringVar(value=str(d["rounds"]))
        self.write_ratio_var = tk.StringVar(value=str(d["write_ratio"]))
        self.p95_var = tk.StringVar(value=str(d["p95_limit_ms"]))
        self.error_var = tk.StringVar(value=str(d["error_limit_pct"]))
        self.think_var = tk.StringVar(value=str(d["think_ms"]))
        self.timeout_var = tk.StringVar(value=str(d["timeout_s"]))
        self.output_var = tk.StringVar(value=d["output_dir"])
        self.stop_on_fail_var = tk.BooleanVar(value=d["stop_on_fail"])
        self.show_key_var = tk.BooleanVar(value=False)
        self.status_var = tk.StringVar(value="Sẵn sàng")
        self.capacity_var = tk.StringVar(value="Recommended capacity: —")

    def _build_ui(self):
        style = ttk.Style(self)
        if "vista" in style.theme_names():
            style.theme_use("vista")

        outer = ttk.Frame(self, padding=10)
        outer.pack(fill="both", expand=True)

        title = ttk.Frame(outer)
        title.pack(fill="x", pady=(0, 8))
        ttk.Label(title, text="FLOW LOAD TEST", font=("Segoe UI", 18, "bold")).pack(side="left")
        ttk.Label(title, text="True concurrent HTTP load generator", foreground="#667085").pack(side="left", padx=12)
        ttk.Label(title, textvariable=self.status_var, foreground="#175CD3").pack(side="right")

        cfg = ttk.LabelFrame(outer, text="Cấu hình test", padding=10)
        cfg.pack(fill="x")
        for c in range(6):
            cfg.columnconfigure(c, weight=1 if c in (1, 3, 5) else 0)

        ttk.Label(cfg, text="Web App URL").grid(row=0, column=0, sticky="w", padx=(0, 6), pady=4)
        ttk.Entry(cfg, textvariable=self.url_var).grid(row=0, column=1, columnspan=5, sticky="ew", pady=4)

        ttk.Label(cfg, text="HTTP test key").grid(row=1, column=0, sticky="w", padx=(0, 6), pady=4)
        self.key_entry = ttk.Entry(cfg, textvariable=self.key_var, show="•")
        self.key_entry.grid(row=1, column=1, columnspan=4, sticky="ew", pady=4)
        ttk.Checkbutton(cfg, text="Hiện key", variable=self.show_key_var, command=self._toggle_key).grid(row=1, column=5, sticky="w", padx=8)

        ttk.Label(cfg, text="Chế độ").grid(row=2, column=0, sticky="w", pady=4)
        mode_box = ttk.Frame(cfg)
        mode_box.grid(row=2, column=1, sticky="w")
        ttk.Radiobutton(mode_box, text="Auto capacity", variable=self.mode_var, value="auto", command=self._mode_changed).pack(side="left")
        ttk.Radiobutton(mode_box, text="Fixed load", variable=self.mode_var, value="fixed", command=self._mode_changed).pack(side="left", padx=10)

        ttk.Label(cfg, text="Scenario").grid(row=2, column=2, sticky="e", padx=(8, 6))
        ttk.Combobox(cfg, textvariable=self.scenario_var, state="readonly", values=["read", "write", "mixed", "conflict"], width=16).grid(row=2, column=3, sticky="ew")
        ttk.Label(cfg, text="Rounds").grid(row=2, column=4, sticky="e", padx=(8, 6))
        ttk.Spinbox(cfg, from_=1, to=20, textvariable=self.rounds_var, width=8).grid(row=2, column=5, sticky="ew")

        ttk.Label(cfg, text="Fixed users").grid(row=3, column=0, sticky="w", pady=4)
        self.users_entry = ttk.Entry(cfg, textvariable=self.users_var)
        self.users_entry.grid(row=3, column=1, sticky="ew")
        ttk.Label(cfg, text="Ramp levels").grid(row=3, column=2, sticky="e", padx=(8, 6))
        self.levels_entry = ttk.Entry(cfg, textvariable=self.levels_var)
        self.levels_entry.grid(row=3, column=3, sticky="ew")
        ttk.Label(cfg, text="Write ratio %").grid(row=3, column=4, sticky="e", padx=(8, 6))
        ttk.Entry(cfg, textvariable=self.write_ratio_var, width=8).grid(row=3, column=5, sticky="ew")

        ttk.Label(cfg, text="P95 limit (ms)").grid(row=4, column=0, sticky="w", pady=4)
        ttk.Entry(cfg, textvariable=self.p95_var).grid(row=4, column=1, sticky="ew")
        ttk.Label(cfg, text="Error limit %").grid(row=4, column=2, sticky="e", padx=(8, 6))
        ttk.Entry(cfg, textvariable=self.error_var).grid(row=4, column=3, sticky="ew")
        ttk.Label(cfg, text="Think time (ms)").grid(row=4, column=4, sticky="e", padx=(8, 6))
        ttk.Entry(cfg, textvariable=self.think_var).grid(row=4, column=5, sticky="ew")

        ttk.Label(cfg, text="Timeout (s)").grid(row=5, column=0, sticky="w", pady=4)
        ttk.Entry(cfg, textvariable=self.timeout_var).grid(row=5, column=1, sticky="ew")
        ttk.Label(cfg, text="Output folder").grid(row=5, column=2, sticky="e", padx=(8, 6))
        ttk.Entry(cfg, textvariable=self.output_var).grid(row=5, column=3, columnspan=2, sticky="ew")
        ttk.Button(cfg, text="Chọn…", command=self._choose_output).grid(row=5, column=5, sticky="ew", padx=(6, 0))

        options = ttk.Frame(cfg)
        options.grid(row=6, column=0, columnspan=6, sticky="ew", pady=(6, 0))
        ttk.Checkbutton(options, text="Dừng Auto Capacity khi FAIL", variable=self.stop_on_fail_var).pack(side="left")
        ttk.Label(options, text="WRITE chỉ dùng project [LOAD TEST] Flow; không sửa task thật.", foreground="#667085").pack(side="left", padx=18)

        buttons = ttk.Frame(outer)
        buttons.pack(fill="x", pady=8)
        self.start_btn = ttk.Button(buttons, text="▶ START TEST", command=self.start_test)
        self.start_btn.pack(side="left")
        self.stop_btn = ttk.Button(buttons, text="■ STOP", command=self.stop_test, state="disabled")
        self.stop_btn.pack(side="left", padx=6)
        ttk.Separator(buttons, orient="vertical").pack(side="left", fill="y", padx=8)
        ttk.Button(buttons, text="Load Config", command=self.load_config).pack(side="left")
        ttk.Button(buttons, text="Save Config", command=self.save_config).pack(side="left", padx=6)
        ttk.Button(buttons, text="Open Results", command=self.open_results).pack(side="left")
        ttk.Button(buttons, text="Clear Log", command=self.clear_log).pack(side="left", padx=6)
        ttk.Label(buttons, textvariable=self.capacity_var, font=("Segoe UI", 10, "bold"), foreground="#067647").pack(side="right")

        self.progress = ttk.Progressbar(outer, mode="indeterminate")
        self.progress.pack(fill="x", pady=(0, 8))

        paned = ttk.Panedwindow(outer, orient="vertical")
        paned.pack(fill="both", expand=True)

        result_frame = ttk.LabelFrame(paned, text="Kết quả theo mức tải", padding=5)
        log_frame = ttk.LabelFrame(paned, text="Realtime log", padding=5)
        paned.add(result_frame, weight=3)
        paned.add(log_frame, weight=2)

        cols = (
            "users", "scenario", "requests", "pass", "409", "err", "rps",
            "avg", "p50", "p90", "p95", "p99", "max", "gateway", "server", "key", "lock", "hold", "read", "sheetread", "parse", "apply", "valid", "write", "sheetwrite", "flush", "other", "verdict"
        )
        self.tree = ttk.Treeview(result_frame, columns=cols, show="headings", height=10)
        headings = {
            "users":"VU", "scenario":"Scenario", "requests":"Req", "pass":"Pass", "409":"409",
            "err":"Err %", "rps":"Req/s", "avg":"Avg ms", "p50":"P50", "p90":"P90",
            "p95":"P95", "p99":"P99", "max":"Max", "gateway":"Gateway", "server":"Server", "key":"Key/Auth", "lock":"Lock wait", "hold":"Lock hold",
            "read":"Read", "sheetread":"Sheet read", "parse":"Parse", "apply":"Apply", "valid":"Validate", "write":"Write", "sheetwrite":"Sheet write", "flush":"Flush", "other":"Other", "verdict":"Result"
        }
        widths = {c:72 for c in cols}
        widths.update({"scenario":86, "verdict":70})
        for c in cols:
            self.tree.heading(c, text=headings[c])
            self.tree.column(c, width=widths[c], minwidth=55, anchor="center", stretch=False)
        ysb = ttk.Scrollbar(result_frame, orient="vertical", command=self.tree.yview)
        xsb = ttk.Scrollbar(result_frame, orient="horizontal", command=self.tree.xview)
        self.tree.configure(yscrollcommand=ysb.set, xscrollcommand=xsb.set)
        self.tree.grid(row=0, column=0, sticky="nsew")
        ysb.grid(row=0, column=1, sticky="ns")
        xsb.grid(row=1, column=0, sticky="ew")
        result_frame.rowconfigure(0, weight=1)
        result_frame.columnconfigure(0, weight=1)
        self.tree.tag_configure("PASS", foreground="#067647")
        self.tree.tag_configure("WARN", foreground="#B54708")
        self.tree.tag_configure("FAIL", foreground="#B42318")

        self.log_text = tk.Text(log_frame, wrap="none", font=("Consolas", 10), background="#101828", foreground="#EAECF0", insertbackground="white")
        log_y = ttk.Scrollbar(log_frame, orient="vertical", command=self.log_text.yview)
        log_x = ttk.Scrollbar(log_frame, orient="horizontal", command=self.log_text.xview)
        self.log_text.configure(yscrollcommand=log_y.set, xscrollcommand=log_x.set)
        self.log_text.grid(row=0, column=0, sticky="nsew")
        log_y.grid(row=0, column=1, sticky="ns")
        log_x.grid(row=1, column=0, sticky="ew")
        log_frame.rowconfigure(0, weight=1)
        log_frame.columnconfigure(0, weight=1)

        self._mode_changed()
        self._log("Flow Load Test GUI sẵn sàng.")
        self._log("Tạo HTTP test key trong Flow > Load test, sau đó điền URL và key ở trên.")

    def _toggle_key(self):
        self.key_entry.configure(show="" if self.show_key_var.get() else "•")

    def _mode_changed(self):
        auto = self.mode_var.get() == "auto"
        self.levels_entry.configure(state="normal" if auto else "disabled")
        self.users_entry.configure(state="disabled" if auto else "normal")

    def _choose_output(self):
        path = filedialog.askdirectory(title="Chọn thư mục lưu kết quả")
        if path:
            self.output_var.set(path)

    def _collect_config(self):
        url = self.url_var.get().strip()
        key = self.key_var.get().strip()
        if not url:
            raise ValueError("Chưa nhập Web App URL.")
        if not key:
            raise ValueError("Chưa nhập HTTP test key.")
        if not (url.startswith("http://") or url.startswith("https://")):
            raise ValueError("Web App URL phải bắt đầu bằng http:// hoặc https://")

        mode = self.mode_var.get()
        users = int(self.users_var.get())
        if users < 1 or users > 200:
            raise ValueError("Fixed users phải nằm trong khoảng 1–200.")
        levels = parse_levels(self.levels_var.get())
        rounds = int(self.rounds_var.get())
        if rounds < 1 or rounds > 20:
            raise ValueError("Rounds phải nằm trong khoảng 1–20.")
        ratio = float(self.write_ratio_var.get())
        if ratio < 0 or ratio > 100:
            raise ValueError("Write ratio phải nằm trong khoảng 0–100%.")
        p95 = float(self.p95_var.get())
        err = float(self.error_var.get())
        think = int(self.think_var.get())
        timeout = int(self.timeout_var.get())
        if p95 <= 0 or err < 0 or think < 0 or timeout < 5:
            raise ValueError("P95/Think time/Timeout có giá trị không hợp lệ.")
        out = self.output_var.get().strip() or "loadtest_results"
        return {
            "url": url,
            "key": key,
            "mode": mode,
            "scenario": self.scenario_var.get(),
            "users": users,
            "levels": levels,
            "rounds": rounds,
            "write_ratio": ratio,
            "p95_limit_ms": p95,
            "error_limit_pct": err,
            "think_ms": think,
            "stop_on_fail": bool(self.stop_on_fail_var.get()),
            "timeout_s": timeout,
            "output_dir": out,
        }

    def start_test(self):
        if self.worker and self.worker.is_alive():
            return
        try:
            cfg = self._collect_config()
        except Exception as e:
            messagebox.showerror("Cấu hình chưa đúng", str(e), parent=self)
            return

        self.stop_event.clear()
        for item in self.tree.get_children():
            self.tree.delete(item)
        self.capacity_var.set("Recommended capacity: —")
        self.start_btn.configure(state="disabled")
        self.stop_btn.configure(state="normal")
        self.progress.start(12)
        self.status_var.set("Đang chạy test…")
        self.worker = threading.Thread(target=self._run_test_thread, args=(cfg,), daemon=True)
        self.worker.start()

    def stop_test(self):
        self.stop_event.set()
        self.status_var.set("Đang yêu cầu dừng…")
        self._log("STOP requested: sẽ dừng sau batch request đang chạy.")

    def _run_test_thread(self, cfg):
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        out_dir = Path(cfg["output_dir"]).expanduser()
        if not out_dir.is_absolute():
            out_dir = Path.cwd() / out_dir
        out_dir.mkdir(parents=True, exist_ok=True)
        self.last_output_dir = out_dir
        base = out_dir / f"flow_loadtest_{stamp}"
        self.current_log_path = Path(str(base) + "_run.log")

        def log(msg):
            self.msg_queue.put(("log", msg))

        all_rows = []
        summaries = []
        levels = cfg["levels"] if cfg["mode"] == "auto" else [cfg["users"]]

        try:
            log("=" * 88)
            log(f"Flow LOAD TEST GUI v{APP_VERSION}")
            log(f"Mode={cfg['mode']} | Scenario={cfg['scenario']} | Levels={levels} | Rounds={cfg['rounds']}")
            log(f"Criteria: P95 <= {cfg['p95_limit_ms']:.0f} ms | Error <= {cfg['error_limit_pct']:.2f}%")
            log(f"Output: {out_dir}")
            log("=" * 88)

            for users in levels:
                if self.stop_event.is_set():
                    break
                level_rows = []
                wall_total = 0.0
                log(f"\n>>> START LEVEL: {users} concurrent users")

                for rnd in range(1, cfg["rounds"] + 1):
                    if self.stop_event.is_set():
                        break
                    log(f"  Preparing round {rnd}/{cfg['rounds']} …")
                    reqs = build_requests(
                        cfg["url"], cfg["key"], users, rnd, cfg["scenario"],
                        cfg["write_ratio"], cfg["timeout_s"]
                    )
                    barrier = threading.Barrier(users)
                    t0 = time.perf_counter()
                    with cf.ThreadPoolExecutor(max_workers=users, thread_name_prefix="flow-vu") as ex:
                        futs = [
                            ex.submit(
                                run_one, cfg["url"], cfg["key"], req, idx + 1, rnd,
                                kind, users, barrier, cfg["timeout_s"]
                            )
                            for idx, (kind, req) in enumerate(reqs)
                        ]
                        rows = []
                        for f in cf.as_completed(futs):
                            rows.append(f.result())
                    wall = time.perf_counter() - t0
                    wall_total += wall
                    level_rows.extend(rows)
                    all_rows.extend(rows)
                    p95_round = percentile([r.client_ms for r in rows], .95)
                    ok = sum(r.status == 200 for r in rows)
                    conflicts = sum(r.status == 409 for r in rows)
                    log(
                        f"  Round {rnd}/{cfg['rounds']}: HTTP200={ok}/{len(rows)} | "
                        f"409={conflicts} | P95={p95_round:.0f} ms | wall={wall:.2f}s"
                    )
                    if cfg["think_ms"] and rnd < cfg["rounds"]:
                        time.sleep(cfg["think_ms"] / 1000)

                if not level_rows:
                    break
                s = summarize(
                    level_rows, wall_total, users, cfg["scenario"],
                    cfg["p95_limit_ms"], cfg["error_limit_pct"]
                )
                summaries.append(s)
                log(
                    f"<<< LEVEL {users}: req={s['requests']} pass={s['pass']} 409={s['conflict409']} "
                    f"err={s['error_pct']:.2f}% rps={s['rps']:.2f} "
                    f"Avg={s['avg_ms']:.0f} P95={s['p95_ms']:.0f} P99={s['p99_ms']:.0f} "
                    f"Lock={s['lock_avg_ms']:.0f} Write={s['write_avg_ms']:.0f} => {s['verdict']}"
                )
                self.msg_queue.put(("summary", s))
                parts = {
                    "Gateway/network": s.get("gateway_avg_ms",0),
                    "Lock wait": s.get("lock_avg_ms",0),
                    "Read state": s.get("read_avg_ms",0),
                    "Apply patch": s.get("apply_avg_ms",0),
                    "Validate": s.get("validate_avg_ms",0),
                    "Write state": s.get("write_avg_ms",0),
                    "Other server": s.get("other_server_avg_ms",0),
                }
                top = sorted(parts.items(), key=lambda kv: kv[1], reverse=True)[:3]
                log("Bottleneck avg: " + " | ".join(f"{k}={v:.0f}ms" for k,v in top))

                if cfg["mode"] == "auto" and cfg["stop_on_fail"] and s["verdict"] == "FAIL":
                    log("Auto-stop: mức tải đã vượt tiêu chí FAIL.")
                    break
                if self.stop_event.is_set():
                    break
                time.sleep(0.4)

            self._write_outputs(base, cfg, summaries, all_rows)
            strict_pass = [s for s in summaries if s["verdict"] == "PASS"]
            pass_or_warn = [s for s in summaries if s["verdict"] in ("PASS", "WARN")]
            if strict_pass:
                cap = f"{strict_pass[-1]['users']} concurrent users (PASS)"
            elif pass_or_warn:
                cap = f"{pass_or_warn[-1]['users']} concurrent users (WARN only)"
            else:
                cap = "Không có mức nào đạt PASS"
            log(f"\nRecommended capacity: {cap}")
            log(f"Saved: {base}_summary.csv")
            log(f"Saved: {base}_raw.csv")
            log(f"Saved: {base}_report.json")
            log(f"Saved: {base}_run.log")
            self.msg_queue.put(("capacity", cap))
            self.msg_queue.put(("done", "Đã dừng theo yêu cầu." if self.stop_event.is_set() else "Hoàn thành"))
        except Exception as e:
            log(f"FATAL: {type(e).__name__}: {e}")
            try:
                self._write_outputs(base, cfg, summaries, all_rows)
            except Exception as save_e:
                log(f"Không thể lưu kết quả lỗi: {save_e}")
            self.msg_queue.put(("error", str(e)))

    def _write_outputs(self, base, cfg, summaries, all_rows):
        summary_path = Path(str(base) + "_summary.csv")
        raw_path = Path(str(base) + "_raw.csv")
        report_path = Path(str(base) + "_report.json")

        with summary_path.open("w", newline="", encoding="utf-8-sig") as f:
            fields = list(summaries[0].keys()) if summaries else ["users"]
            w = csv.DictWriter(f, fieldnames=fields)
            w.writeheader()
            w.writerows(summaries)

        with raw_path.open("w", newline="", encoding="utf-8-sig") as f:
            fields = list(asdict(all_rows[0]).keys()) if all_rows else ["level"]
            w = csv.DictWriter(f, fieldnames=fields)
            w.writeheader()
            w.writerows(asdict(r) for r in all_rows)

        safe_cfg = dict(cfg)
        safe_cfg["key"] = "***"
        report = {
            "generated_at": datetime.now().isoformat(),
            "app": f"{APP_TITLE} {APP_VERSION}",
            "config": safe_cfg,
            "summaries": summaries,
        }
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    def _drain_queue(self):
        try:
            while True:
                kind, data = self.msg_queue.get_nowait()
                if kind == "log":
                    self._log(data)
                elif kind == "summary":
                    self._add_summary(data)
                elif kind == "capacity":
                    self.capacity_var.set(f"Recommended capacity: {data}")
                elif kind == "done":
                    self._finish_run(data)
                elif kind == "error":
                    self._finish_run("Lỗi")
                    messagebox.showerror("Load test error", data, parent=self)
        except queue.Empty:
            pass
        self.after(100, self._drain_queue)

    def _add_summary(self, s):
        vals = (
            s["users"], s["scenario"], s["requests"], s["pass"], s["conflict409"],
            f"{s['error_pct']:.2f}", f"{s['rps']:.2f}", f"{s['avg_ms']:.0f}",
            f"{s['p50_ms']:.0f}", f"{s['p90_ms']:.0f}", f"{s['p95_ms']:.0f}",
            f"{s['p99_ms']:.0f}", f"{s['max_ms']:.0f}", f"{s['gateway_avg_ms']:.0f}", f"{s['server_avg_ms']:.0f}",
            f"{(s['http_key_avg_ms']+s['admin_avg_ms']):.0f}", f"{s['lock_avg_ms']:.0f}", f"{s['lock_hold_avg_ms']:.0f}",
            f"{s['read_avg_ms']:.0f}", f"{s['sheet_read_avg_ms']:.0f}", f"{s['parse_avg_ms']:.0f}", f"{s['apply_avg_ms']:.0f}",
            f"{s['validate_avg_ms']:.0f}", f"{s['write_avg_ms']:.0f}", f"{s['sheet_write_avg_ms']:.0f}", f"{s['flush_avg_ms']:.0f}", f"{s['other_server_avg_ms']:.0f}",
            s["verdict"],
        )
        self.tree.insert("", "end", values=vals, tags=(s["verdict"],))
        self.tree.yview_moveto(1)

    def _finish_run(self, status):
        self.progress.stop()
        self.start_btn.configure(state="normal")
        self.stop_btn.configure(state="disabled")
        self.status_var.set(status)

    def _log(self, text):
        line = f"[{datetime.now().strftime('%H:%M:%S')}] {text}\n"
        self.log_text.insert("end", line)
        self.log_text.see("end")
        if self.current_log_path:
            try:
                self.current_log_path.parent.mkdir(parents=True, exist_ok=True)
                with self.current_log_path.open("a", encoding="utf-8") as f:
                    f.write(line)
            except Exception:
                pass

    def clear_log(self):
        self.log_text.delete("1.0", "end")

    def save_config(self):
        try:
            cfg = self._collect_config()
        except Exception as e:
            messagebox.showerror("Cấu hình chưa đúng", str(e), parent=self)
            return
        path = filedialog.asksaveasfilename(
            title="Lưu cấu hình",
            defaultextension=".json",
            filetypes=[("JSON config", "*.json"), ("All files", "*.*")],
            initialfile="flow_load_test_config.json",
        )
        if not path:
            return
        Path(path).write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        self._log(f"Đã lưu config: {path}")

    def load_config(self):
        path = filedialog.askopenfilename(
            title="Mở cấu hình",
            filetypes=[("JSON config", "*.json"), ("All files", "*.*")],
        )
        if not path:
            return
        try:
            cfg = dict(DEFAULTS)
            cfg.update(json.loads(Path(path).read_text(encoding="utf-8")))
            self.url_var.set(str(cfg.get("url", "")))
            self.key_var.set(str(cfg.get("key", "")))
            self.mode_var.set(str(cfg.get("mode", "auto")))
            self.scenario_var.set(str(cfg.get("scenario", "mixed")))
            self.users_var.set(str(cfg.get("users", 20)))
            levels = cfg.get("levels", DEFAULTS["levels"])
            self.levels_var.set(",".join(map(str, levels)))
            self.rounds_var.set(str(cfg.get("rounds", 2)))
            self.write_ratio_var.set(str(cfg.get("write_ratio", 30)))
            self.p95_var.set(str(cfg.get("p95_limit_ms", 1500)))
            self.error_var.set(str(cfg.get("error_limit_pct", 1)))
            self.think_var.set(str(cfg.get("think_ms", 500)))
            self.timeout_var.set(str(cfg.get("timeout_s", 60)))
            self.output_var.set(str(cfg.get("output_dir", "loadtest_results")))
            self.stop_on_fail_var.set(bool(cfg.get("stop_on_fail", True)))
            self._mode_changed()
            self._log(f"Đã mở config: {path}")
        except Exception as e:
            messagebox.showerror("Không mở được config", str(e), parent=self)

    def open_results(self):
        path = self.last_output_dir
        try:
            path.mkdir(parents=True, exist_ok=True)
            if sys.platform.startswith("win"):
                os.startfile(str(path))
            elif sys.platform == "darwin":
                subprocess.Popen(["open", str(path)])
            else:
                subprocess.Popen(["xdg-open", str(path)])
        except Exception as e:
            messagebox.showerror("Không mở được thư mục", str(e), parent=self)

    def _on_close(self):
        if self.worker and self.worker.is_alive():
            if not messagebox.askyesno("Đang chạy test", "Test vẫn đang chạy. Yêu cầu dừng và đóng ứng dụng?", parent=self):
                return
            self.stop_event.set()
        self.destroy()


def main():
    app = FlowLoadTestGUI()
    app.mainloop()


if __name__ == "__main__":
    main()