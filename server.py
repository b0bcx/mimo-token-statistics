#!/usr/bin/env python3
"""
Xiaomi MiMo Token Statistics
============================
本地 Token 用量统计服务（纯标准库，零第三方依赖）。

数据源：~/.local/share/mimocode/mimocode.db
算法对齐 MiMo Desktop：assistant 消息 tokens =
  input + output + reasoning + cache.read + cache.write
  （优先使用 tokens.total 字段）

用法:
  python server.py
  python server.py --port 8765 --host 0.0.0.0 --password root
  python server.py --no-auth
"""

from __future__ import annotations

import argparse
import base64
import csv
import gzip
import hashlib
import hmac
import io
import json
import mimetypes
import os
import posixpath
import re
import secrets
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import urllib.parse
import zipfile
from collections import defaultdict
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

# ── paths ────────────────────────────────────────────────────────────────────

IS_WINDOWS = sys.platform.startswith("win")
if IS_WINDOWS:
    APP_DATA_DIR = Path(os.environ.get("APPDATA", Path.home())) / "Xiaomi MiMo"
else:
    APP_DATA_DIR = Path.home() / "Library" / "Application Support" / "Xiaomi MiMo"

MIMO_DB_PATH = Path.home() / ".local" / "share" / "mimocode" / "mimocode.db"
COOKIE_CANDIDATES = [
    APP_DATA_DIR / "Partitions" / "xiaomi-account" / "Network" / "Cookies",
    APP_DATA_DIR / "Partitions" / "xiaomi-account" / "Cookies",
]
FRONTEND_ROOT = Path(__file__).resolve().parent
DEFAULT_PORT = 8765
DEFAULT_PASSWORD = "root"
VERSION = "1.2.1"
AUTH_COOKIE = "mimo_stats_auth"
AUTH_ENABLED = True
AUTH_PASSWORD = DEFAULT_PASSWORD
_AUTH_TOKENS: set = set()
_AUTH_LOCK = threading.Lock()

MIME = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".zip": "application/zip",
}

# ── cache ────────────────────────────────────────────────────────────────────

_CACHE: Dict[str, Tuple[float, Any, float]] = {}
_CACHE_LOCK = threading.Lock()
CACHE_TTL = 180.0  # seconds — 与内存 items 缓存一致，范围切换可秒回


def cache_get(key: str) -> Optional[Any]:
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if not hit:
            return None
        ts, val, ttl = hit
        if time.time() - ts > ttl:
            _CACHE.pop(key, None)
            return None
        return val


def cache_set(key: str, val: Any, ttl: Optional[float] = None) -> None:
    with _CACHE_LOCK:
        _CACHE[key] = (time.time(), val, ttl or CACHE_TTL)


def cache_clear() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()


# ── pricing ──────────────────────────────────────────────────────────────────
# 价格表存在 server.py 同目录的 prices.json，按 mtime 热更新。
# 单价单位：每 1,000,000 tokens 的价格，币种由 currency 决定。

CONFIG_PATH = FRONTEND_ROOT / "prices.json"
PRICE_UNIT = 1_000_000
CURRENCY_SYMBOLS = {"CNY": "¥", "RMB": "¥", "USD": "$", "EUR": "€", "JPY": "JP¥", "HKD": "HK$"}

_PRICE_LOCK = threading.Lock()
_PRICE_STATE: Dict[str, Any] = {
    "mtime": None,
    "currency": "CNY",
    "symbol": "¥",
    "entries": [],
    "table": {},
    "profiles": [],
    "profile_map": {},
    "updated_at": 0,
}

# 谷时价字典：每个字典是一组时段规则，价目行通过 off_peak 字段引用字典 id。
# 规则 days: all | weekday（周一~周五）| weekend（周六周日）
OFF_PEAK_DAYS = ("all", "weekday", "weekend")
MAX_OFF_PEAK_PROFILES = 20
MAX_OFF_PEAK_RULES = 12


def _norm_price_key(s: Any) -> str:
    return str(s or "").strip().lower()


def price_key(provider: str, model: str) -> str:
    return f"{_norm_price_key(provider)}::{_norm_price_key(model)}"


def _clean_price(v: Any) -> float:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return 0.0
    if f != f or f < 0:  # NaN / 负数一律按 0
        return 0.0
    return round(f, 6)


def _parse_hhmm(v: Any) -> Optional[int]:
    """'00:30' / '8:30' → 距零点分钟数；非法返回 None。"""
    s = str(v or "").strip()
    if not s:
        return None
    if ":" in s:
        hh, _, mm = s.partition(":")
    else:
        hh, mm = s, "0"
    try:
        h, m = int(hh), int(mm)
    except ValueError:
        return None
    if not (0 <= h <= 24) or not (0 <= m <= 59):
        return None
    total = h * 60 + m
    if total > 24 * 60:
        return None
    return total


def _fmt_hhmm(minutes: int) -> str:
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def _clean_multiplier(v: Any) -> float:
    """折扣系数：0.5 = 五折。超出 (0, 1] 一律收敛到 1。"""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return 1.0
    if f != f or f <= 0 or f > 1:
        return 1.0
    return round(f, 4)


def _normalize_profiles(raw: Any) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    if not isinstance(raw, list):
        return out
    seen_ids = set()
    for p in raw[:MAX_OFF_PEAK_PROFILES]:
        if not isinstance(p, dict):
            continue
        name = str(p.get("name") or "").strip()
        pid = _norm_price_key(p.get("id") or name).replace(" ", "-")
        if not pid or pid in seen_ids:
            continue
        seen_ids.add(pid)
        rules: List[Dict[str, Any]] = []
        for r in (p.get("rules") or [])[:MAX_OFF_PEAK_RULES]:
            if not isinstance(r, dict):
                continue
            start = _parse_hhmm(r.get("start"))
            end = _parse_hhmm(r.get("end"))
            if start is None or end is None or start == end:
                continue
            days = str(r.get("days") or "all").strip().lower()
            if days not in OFF_PEAK_DAYS:
                days = "all"
            rules.append(
                {
                    "start": _fmt_hhmm(start),
                    "end": _fmt_hhmm(end),
                    "multiplier": _clean_multiplier(r.get("multiplier")),
                    "days": days,
                }
            )
        out.append({"id": pid, "name": name or pid, "rules": rules})
    return out


def _normalize_entries(entries: Any, profile_ids: Optional[set] = None) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    if not isinstance(entries, list):
        return out
    for e in entries:
        if not isinstance(e, dict):
            continue
        model = str(e.get("model") or "").strip()
        if not model:
            continue
        off_peak = _norm_price_key(e.get("off_peak"))
        if profile_ids is not None and off_peak not in profile_ids:
            off_peak = ""
        out.append(
            {
                "provider": str(e.get("provider") or "").strip(),
                "model": model,
                "input": _clean_price(e.get("input")),
                "output": _clean_price(e.get("output")),
                "cache_read": _clean_price(e.get("cache_read")),
                "cache_write": _clean_price(e.get("cache_write")),
                "off_peak": off_peak,
            }
        )
    return out


def _profile_multiplier(profile_id: str, when_ms: int) -> float:
    """命中的折扣系数；没配谷时字典或不在时段内返回 1。"""
    if not profile_id or not when_ms:
        return 1.0
    prof = _PRICE_STATE["profile_map"].get(profile_id)
    if not prof:
        return 1.0
    try:
        dt = datetime.fromtimestamp(when_ms / 1000)
    except (ValueError, OSError, OverflowError):
        return 1.0
    minute = dt.hour * 60 + dt.minute
    is_weekend = dt.weekday() >= 5
    for r in prof["rules"]:
        if r["days"] == "weekday" and is_weekend:
            continue
        if r["days"] == "weekend" and not is_weekend:
            continue
        start = _parse_hhmm(r["start"]) or 0
        end = _parse_hhmm(r["end"]) or 0
        inside = (start <= minute < end) if start < end else (minute >= start or minute < end)
        if inside:
            return r["multiplier"]
    return 1.0


def load_prices(force: bool = False) -> Dict[str, Any]:
    """读取 prices.json；mtime 未变则复用内存结果。"""
    with _PRICE_LOCK:
        try:
            mtime = CONFIG_PATH.stat().st_mtime if CONFIG_PATH.exists() else None
        except OSError:
            mtime = None
        if not force and mtime == _PRICE_STATE["mtime"]:
            return _PRICE_STATE

        entries: List[Dict[str, Any]] = []
        profiles: List[Dict[str, Any]] = []
        currency = "CNY"
        updated_at = 0
        if mtime is not None:
            try:
                raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    profiles = _normalize_profiles(raw.get("off_peak_profiles"))
                    entries = _normalize_entries(
                        raw.get("entries"), {p["id"] for p in profiles}
                    )
                    currency = str(raw.get("currency") or "CNY").strip().upper() or "CNY"
                    updated_at = int(raw.get("updated_at") or 0)
            except Exception:
                entries = []
                profiles = []

        table: Dict[str, Dict[str, Any]] = {}
        for e in entries:
            table[price_key(e["provider"], e["model"])] = e
        _PRICE_STATE.update(
            {
                "mtime": mtime,
                "currency": currency,
                "symbol": CURRENCY_SYMBOLS.get(currency, currency + " "),
                "entries": entries,
                "table": table,
                "profiles": profiles,
                "profile_map": {p["id"]: p for p in profiles},
                "updated_at": updated_at,
            }
        )
        return _PRICE_STATE


def save_prices(payload: Dict[str, Any]) -> Dict[str, Any]:
    currency = str(payload.get("currency") or "CNY").strip().upper() or "CNY"
    profiles = _normalize_profiles(payload.get("off_peak_profiles"))
    entries = _normalize_entries(payload.get("entries"), {p["id"] for p in profiles})
    doc = {
        "currency": currency,
        "unit": PRICE_UNIT,
        "off_peak_profiles": profiles,
        "entries": entries,
        "updated_at": int(time.time() * 1000),
    }
    tmp = CONFIG_PATH.with_name(CONFIG_PATH.name + ".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, CONFIG_PATH)
    load_prices(force=True)
    # 价格变了只需按已有 token 重算费用，不用重扫数据库
    if _FULL_ITEMS:
        _reprice_items(_FULL_ITEMS)
    cache_clear()
    _save_items_cache()
    return {"currency": currency, "entries": entries, "profiles": profiles}


def price_for(provider: str, model: str) -> Optional[Dict[str, Any]]:
    """精确匹配 provider+model；未命中时回落到「所有渠道」的通配行。"""
    table = _PRICE_STATE["table"]
    if not table:
        return None
    hit = table.get(price_key(provider, model))
    if hit:
        return hit
    if provider:
        return table.get(price_key("", model))
    return None


def calc_cost(
    provider: str, model: str, inp: int, outp: int, cr: int, cw: int, when_ms: int = 0
) -> Tuple[float, bool]:
    """按价格表估算单次请求费用。outp 需已包含 reasoning；when_ms 用于匹配谷时时段。"""
    pr = price_for(provider, model)
    if not pr:
        return 0.0, False
    amount = (
        inp * pr["input"] + outp * pr["output"] + cr * pr["cache_read"] + cw * pr["cache_write"]
    ) / PRICE_UNIT
    if pr.get("off_peak"):
        amount *= _profile_multiplier(pr["off_peak"], when_ms)
    return amount, True


def format_money(v: Any) -> str:
    sym = _PRICE_STATE["symbol"]
    try:
        n = float(v or 0)
    except (TypeError, ValueError):
        n = 0.0
    if n <= 0:
        return f"{sym}0"
    if n < 0.01:
        return f"{sym}{n:.4f}"
    if n < 1:
        return f"{sym}{n:.3f}"
    if n < 1000:
        return f"{sym}{n:.2f}"
    return f"{sym}{n:,.2f}"


def money_meta() -> Dict[str, Any]:
    return {"currency": _PRICE_STATE["currency"], "symbol": _PRICE_STATE["symbol"]}


# ── helpers ──────────────────────────────────────────────────────────────────

def format_token_lx(val: float) -> str:
    """中文单位缩写：万 / 亿"""
    n = int(val or 0)
    if n >= 100_000_000:
        s = f"{n / 100_000_000:.3f}".rstrip("0").rstrip(".")
        return f"{s}亿"
    if n >= 10_000:
        s = f"{n / 10_000:.2f}".rstrip("0").rstrip(".")
        return f"{s}万"
    return f"{n:,}"


def cache_hit_rate(cr: int, cw: int, inp: int) -> int:
    denom = cr + cw + inp
    return round((cr / denom) * 100) if denom > 0 else 0


def open_db() -> sqlite3.Connection:
    if not MIMO_DB_PATH.exists():
        raise FileNotFoundError(f"未找到 mimocode.db: {MIMO_DB_PATH}")
    uri = MIMO_DB_PATH.resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=8)
    conn.row_factory = sqlite3.Row
    return conn


def parse_tokens(raw: Optional[str], fallback_time: int = 0) -> Optional[Dict[str, int]]:
    """从 message.data 中提取 token 统计；无效消息返回 None。"""
    if not raw:
        return None
    try:
        d = json.loads(raw)
    except Exception:
        return None
    if not isinstance(d, dict) or d.get("role") != "assistant":
        return None
    tok = d.get("tokens") or {}
    if not isinstance(tok, dict):
        return None

    inp = int(tok.get("input") or 0)
    outp = int(tok.get("output") or 0)
    reasoning = int(tok.get("reasoning") or 0)
    cache = tok.get("cache") or {}
    if not isinstance(cache, dict):
        cache = {}
    cr = int(cache.get("read") or 0)
    cw = int(cache.get("write") or 0)
    total = int(tok.get("total") or 0)
    if total <= 0:
        total = inp + outp + reasoning + cr + cw
    if total <= 0 and inp == 0 and outp == 0 and cr == 0 and cw == 0 and reasoning == 0:
        return None

    model = d.get("modelID") or d.get("model") or "unknown"
    provider = d.get("providerID") or d.get("provider") or ""
    tinfo = d.get("time") or {}
    if not isinstance(tinfo, dict):
        tinfo = {}

    # reasoning 与 output 合并计价（主流厂商口径）
    when = int(tinfo.get("created") or 0) or int(fallback_time or 0)
    cost, priced = calc_cost(provider, model, inp, outp + reasoning, cr, cw, when)

    return {
        "input": inp,
        "output": outp,
        "reasoning": reasoning,
        "cache_read": cr,
        "cache_write": cw,
        "total": total,
        "model": model,
        "provider": provider,
        "cost": cost,
        "priced": priced,
        "msg_time": int(tinfo.get("created") or 0),
        "completed": int(tinfo.get("completed") or 0),
    }


def range_days(range_key: str) -> Optional[int]:
    """返回要纳入统计的天数；None = 全部历史。"""
    k = (range_key or "7").lower()
    if k in ("all", "0", "*"):
        return None
    if k == "today":
        return 1
    try:
        n = int(k)
    except ValueError:
        return 7
    if n <= 0:
        return None
    return n


def range_label(range_key: str) -> str:
    k = (range_key or "7").lower()
    mapping = {
        "all": "全部历史",
        "today": "今天",
        "1": "今天",
        "7": "近 7 天",
        "14": "近 14 天",
        "30": "近 30 天",
        "90": "近 90 天",
    }
    if k in mapping:
        return mapping[k]
    days = range_days(k)
    return f"近 {days} 天" if days else "全部历史"


def day_key(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000).strftime("%Y-%m-%d")


def day_label(ms_or_key) -> str:
    if isinstance(ms_or_key, str):
        return ms_or_key[5:]  # MM-DD
    return datetime.fromtimestamp(ms_or_key / 1000).strftime("%m-%d")


def new_mstat() -> Dict[str, Any]:
    return {
        "tokens": 0, "turns": 0, "input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0,
        "cost": 0.0,
    }


def bump_mstat(st: Dict[str, Any], it: Dict[str, Any], t: int) -> None:
    st["tokens"] += t
    st["turns"] += 1
    st["input"] += it["input"]
    st["output"] += it["output"]
    st["reasoning"] += it["reasoning"]
    st["cache_read"] += it["cache_read"]
    st["cache_write"] += it["cache_write"]
    if "cost" not in st:
        st["cost"] = 0.0
    st["cost"] += it.get("cost") or 0.0
    if it.get("priced"):
        st["priced"] = st.get("priced", 0) + 1


# ── speed ────────────────────────────────────────────────────────────────────
# 首 token 延迟 = 首个 part 落库时间 − 消息创建时间；
# 解码速度 = (output + reasoning) / (完成时间 − 首个 part 时间)，即剔除首字等待后的生成速度。
# 只统计有 part 记录、且耗时在合理区间内的请求，避免挂起/中断把指标拉坏。

SPEED_MAX_ELAPSED_MS = 300_000  # 超过 5 分钟视为挂起或中断，不采样
SPEED_MIN_DECODE_MS = 200  # 解码窗口过短的请求噪声太大
SPEED_MAX_TTFT_MS = 60_000
SPEED_MIN_TPS = 5  # 低于这个值几乎都是本地挂起/睡眠/断流，不是真的在生成


def first_part_times(
    conn: sqlite3.Connection,
    session_id: Optional[str] = None,
    start_ms: int = 0,
    end_ms: int = 0,
) -> Dict[str, int]:
    """每条消息首个 part 的落库时间（毫秒）。缺表/缺字段时静默降级为空。"""
    try:
        c = conn.cursor()
        if session_id:
            c.execute(
                "SELECT message_id, MIN(time_created) FROM part WHERE session_id = ? GROUP BY message_id",
                (session_id,),
            )
        elif start_ms or end_ms:
            # part 表只在 message_id 上有索引，按 time_created 过滤会退化成全表扫描（31 万行约 0.8~1.2s）；
            # 改成先用 message 的索引挑出候选 id，再走 part_message_id_id_idx 取值（约 0.1s）
            c.execute(
                "SELECT message_id, MIN(time_created) FROM part WHERE message_id IN "
                "(SELECT id FROM message WHERE time_created >= ? AND time_created < ?) "
                "GROUP BY message_id",
                (start_ms or 0, end_ms or 9_999_999_999_999),
            )
        else:
            c.execute("SELECT message_id, MIN(time_created) FROM part GROUP BY message_id")
        return {r[0]: int(r[1]) for r in c.fetchall() if r[0] and r[1]}
    except sqlite3.Error:
        return {}


def part_kinds(conn: sqlite3.Connection, session_id: str) -> Dict[str, Dict[str, Any]]:
    """每条消息里都有哪几类 part：思考、正文、以及各工具被调了几次。

    抽屉的请求列表靠它在不展开的情况下标出「这条里头有什么」，所以口径要和
    turn_detail 一致——空白正文不算正文，避免标了「正文」点开却是空的。
    只扫单个会话的 part，和 first_part_times 同一量级。
    """
    out: Dict[str, Dict[str, Any]] = {}
    try:
        c = conn.cursor()
        c.execute(
            """
            SELECT message_id,
                   SUM(CASE WHEN json_extract(data, '$.type') = 'reasoning'
                             AND json_extract(data, '$.text') <> '' THEN 1 ELSE 0 END) AS n_reason,
                   SUM(CASE WHEN json_extract(data, '$.type') = 'text'
                             AND trim(json_extract(data, '$.text')) <> '' THEN 1 ELSE 0 END) AS n_text,
                   GROUP_CONCAT(CASE WHEN json_extract(data, '$.type') = 'tool'
                                     THEN json_extract(data, '$.tool') END) AS tools
            FROM part
            WHERE session_id = ?
            GROUP BY message_id
            """,
            (session_id,),
        )
        for mid, n_reason, n_text, tools in c.fetchall():
            counts: Dict[str, int] = {}
            for name in (tools or "").split(","):
                if name:
                    counts[name] = counts.get(name, 0) + 1
            out[mid] = {
                "reasoning": int(n_reason or 0),
                "text": int(n_text or 0),
                "tools": [{"name": k, "n": v} for k, v in counts.items()],
            }
    except sqlite3.Error:
        return {}
    return out


def fill_speed(it: Dict[str, Any], first_part: Optional[int]) -> None:
    """在 item 上补充 elapsed_ms / ttft_ms / decode_ms / tps（不可测时置 None）。"""
    it["elapsed_ms"] = None
    it["ttft_ms"] = None
    it["decode_ms"] = None
    it["tps"] = None

    outp = it["output"] + it["reasoning"]
    started = it.get("msg_time") or 0
    completed = it.get("completed") or 0
    if outp <= 0 or started <= 0 or completed <= started:
        return
    elapsed = completed - started
    if elapsed > SPEED_MAX_ELAPSED_MS:
        return
    it["elapsed_ms"] = elapsed
    if not first_part or not (started <= first_part <= completed):
        return
    ttft = first_part - started
    if ttft > SPEED_MAX_TTFT_MS or ttft >= elapsed:
        return
    it["ttft_ms"] = ttft
    decode = elapsed - ttft
    it["decode_ms"] = decode
    if decode >= SPEED_MIN_DECODE_MS:
        tps = outp / (decode / 1000.0)
        # 低于阈值的多半是本地挂起/睡眠，计入会把聚合值拖垮
        it["tps"] = tps if tps >= SPEED_MIN_TPS else None


def bump_speed(st: Dict[str, Any], it: Dict[str, Any]) -> None:
    # 速度取逐请求中位数：少数挂起样本按 token 加权会把整体均值拖低一倍（实测 72 vs 132 tok/s）
    if it.get("tps") is not None:
        st.setdefault("tps_vals", []).append(it["tps"])
    if it.get("ttft_ms") is not None:
        st.setdefault("ttft_vals", []).append(it["ttft_ms"])


def _median(vals: List[float]) -> Optional[float]:
    if not vals:
        return None
    s = sorted(vals)
    n = len(s)
    mid = n // 2
    return s[mid] if n % 2 else (s[mid - 1] + s[mid]) / 2


def pack_speed(st: Dict[str, Any]) -> Dict[str, Any]:
    vals = st.get("ttft_vals") or []
    tps_vals = st.get("tps_vals") or []
    med_ttft = _median(vals)
    med_tps = _median(tps_vals)
    return {
        "tps": round(med_tps, 1) if med_tps is not None else None,
        "speed_n": len(tps_vals),
        "ttft_ms": round(med_ttft) if med_ttft is not None else None,
        "ttft_n": len(vals),
    }


def _hour_io(hm: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    """一小时内各模型的入/出/缓存/费用合计（供时段详情面板）。"""
    h_in = h_out = h_cr = h_cw = 0
    h_cost = 0.0
    for st in hm.values():
        h_in += st.get("input", 0)
        h_out += st.get("output", 0) + st.get("reasoning", 0)
        h_cr += st.get("cache_read", 0)
        h_cw += st.get("cache_write", 0)
        h_cost += st.get("cost", 0.0) or 0.0
    return {
        "input": h_in,
        "output": h_out,
        "cache": h_cr + h_cw,
        "cache_read": h_cr,
        "cache_write": h_cw,
        "cache_hit": cache_hit_rate(h_cr, h_cw, h_in),
        "cost": round(h_cost, 6),
        "cost_fmt": format_money(h_cost),
    }


def pack_mstat(mid: str, st: Dict[str, Any], denom_tokens: int = 0) -> Dict[str, Any]:
    cache = st.get("cache_read", 0) + st.get("cache_write", 0)
    outp = st.get("output", 0) + st.get("reasoning", 0)
    turns = st.get("turns", 0) or 0
    cost = st.get("cost", 0.0) or 0.0
    return {
        "model": mid,
        "tokens": st.get("tokens", 0),
        "fmt": format_token_lx(st.get("tokens", 0)),
        "share": round(st.get("tokens", 0) / denom_tokens * 100, 1) if denom_tokens else 0,
        "turns": turns,
        "input": st.get("input", 0),
        "output": outp,
        "reasoning": st.get("reasoning", 0),
        "cache": cache,
        "cache_read": st.get("cache_read", 0),
        "cache_write": st.get("cache_write", 0),
        "cache_hit": cache_hit_rate(st.get("cache_read", 0), st.get("cache_write", 0), st.get("input", 0)),
        "avg": round(st.get("tokens", 0) / turns) if turns else 0,
        "avg_fmt": format_token_lx(st.get("tokens", 0) / turns) if turns else "0",
        "cost": round(cost, 6),
        "cost_fmt": format_money(cost),
        "priced_n": st.get("priced", 0) or 0,
        **pack_speed(st),
    }


# ── aggregation core ─────────────────────────────────────────────────────────
# 首屏慢的根因：重启后内存里的解析结果全部丢弃，第一个请求要从头扫一遍 2.1 GB 的库
# （message 全表 json_extract + part 全表 GROUP BY，冷盘实测 10s 以上）。
# 现在把解析结果落到 .cache/，重启后只按 id 增量补新消息——这两条查询都走索引。

_FULL_ITEMS: Optional[List[Dict[str, Any]]] = None
_FULL_META: Optional[Dict[str, Any]] = None
_FULL_ITEMS_AT = 0.0
_FULL_ITEMS_TTL = 180.0  # 一次全量扫描后，各时间范围共用内存结果
_FULL_INDEX: Dict[str, int] = {}  # message id → _FULL_ITEMS 下标，增量刷新时用来原地覆盖
_FULL_LAST_ID = ""  # 已加载消息里最大的 id（增量水位，id 基本按写入顺序递增）
_FULL_MSG_COUNT = 0  # 上次加载时 message 表总行数，用来发现历史删除
_FULL_TAIL_N = 60  # 每次刷新重读最新 N 条，兜住流式消息的原地更新
_FULL_LOAD_LOCK = threading.Lock()
# 实时速度卡要好秒级新鲜，但 _FULL_ITEMS_TTL 是 180s：这里单独节流做增量补新消息
_LIVE_ITEMS_AT = 0.0
_LIVE_ITEMS_MIN_GAP = 5.0
_CACHE_SIG: Optional[Tuple[int, str, Any]] = None  # 缓存里存的状态；一致就不用重写

CACHE_DIR = FRONTEND_ROOT / ".cache"
ITEMS_CACHE_PATH = CACHE_DIR / "items-v1.json.gz"
ITEMS_CACHE_VER = 1


def reset_full_items() -> None:
    global _FULL_ITEMS, _FULL_META, _FULL_ITEMS_AT, _FULL_INDEX
    global _FULL_LAST_ID, _FULL_MSG_COUNT, _CACHE_SIG
    _FULL_ITEMS = None
    _FULL_META = None
    _FULL_ITEMS_AT = 0.0
    _FULL_INDEX = {}
    _FULL_LAST_ID = ""
    _FULL_MSG_COUNT = 0
    _CACHE_SIG = None
    try:
        ITEMS_CACHE_PATH.unlink()
    except OSError:
        pass


def _reprice_items(items: List[Dict[str, Any]]) -> None:
    """价格表变了只需按已有 token 重算费用，不必重扫数据库。"""
    load_prices()
    for it in items:
        cost, priced = calc_cost(
            it.get("provider") or "",
            it.get("model") or "",
            int(it.get("input") or 0),
            int(it.get("output") or 0) + int(it.get("reasoning") or 0),
            int(it.get("cache_read") or 0),
            int(it.get("cache_write") or 0),
            int(it.get("msg_time") or 0),
        )
        it["cost"] = cost
        it["priced"] = priced


def _cache_sig() -> Tuple[int, str, Any]:
    return (_FULL_MSG_COUNT, _FULL_LAST_ID, _PRICE_STATE.get("mtime"))


def _save_items_cache() -> None:
    global _CACHE_SIG
    if _FULL_ITEMS is None or _FULL_META is None:
        return
    payload = {
        "ver": ITEMS_CACHE_VER,
        "server": VERSION,  # 仅用于排查，不参与有效性判断
        "db": str(MIMO_DB_PATH),
        "prices_mtime": _PRICE_STATE.get("mtime"),
        "msg_count": _FULL_MSG_COUNT,
        "last_id": _FULL_LAST_ID,
        "saved_at": int(time.time() * 1000),
        "meta": _FULL_META,
        "items": _FULL_ITEMS,
    }
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        # 一次性序列化再压：直接 json.dump 进 gzip 会写上千次小分片，慢 5 倍
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        tmp = ITEMS_CACHE_PATH.with_name(ITEMS_CACHE_PATH.name + ".tmp")
        tmp.write_bytes(gzip.compress(raw, 1))
        os.replace(tmp, ITEMS_CACHE_PATH)
        _CACHE_SIG = _cache_sig()
    except (OSError, TypeError, ValueError):
        pass  # 缓存写不进去不影响统计，只是下次仍要全量扫


def _load_items_cache() -> bool:
    """从磁盘读回上次的解析结果。

    有效性只看缓存格式版本和库路径：换了 server 版本不该让用户白等一次整库重扫，
    只有 items 的字段或解析口径变了才需要提高 ITEMS_CACHE_VER。
    """
    global _FULL_ITEMS, _FULL_META, _FULL_INDEX, _FULL_LAST_ID, _FULL_MSG_COUNT, _CACHE_SIG
    load_prices()
    try:
        doc = json.loads(gzip.decompress(ITEMS_CACHE_PATH.read_bytes()))
    except (OSError, ValueError, EOFError):
        return False
    if (
        not isinstance(doc, dict)
        or doc.get("ver") != ITEMS_CACHE_VER
        or doc.get("db") != str(MIMO_DB_PATH)
    ):
        return False
    items = doc.get("items")
    meta = doc.get("meta")
    if not isinstance(items, list) or not items or not isinstance(meta, dict):
        return False

    _FULL_ITEMS = items
    _FULL_META = meta
    _FULL_INDEX = {it["_id"]: i for i, it in enumerate(items)}
    _FULL_LAST_ID = str(doc.get("last_id") or "")
    _FULL_MSG_COUNT = int(doc.get("msg_count") or 0)
    if doc.get("prices_mtime") != _PRICE_STATE.get("mtime"):
        _reprice_items(items)
        _CACHE_SIG = None  # 费用按新价格重算过，落盘时要写成新的
    else:
        _CACHE_SIG = _cache_sig()
    return True


def _load_session_meta() -> Dict[str, Any]:
    conn = open_db()
    try:
        c = conn.cursor()
        c.execute("SELECT id, title, directory, project_id FROM session")
        sessions = {
            r["id"]: {
                "title": (r["title"] or "").strip(),
                "directory": r["directory"] or "",
                "project_id": r["project_id"] or "",
            }
            for r in c.fetchall()
        }
        c.execute("SELECT id, worktree, name FROM project")
        projects = {
            r["id"]: {"worktree": r["worktree"] or "", "name": (r["name"] or "").strip()}
            for r in c.fetchall()
        }
        return {"sessions": sessions, "projects": projects}
    finally:
        conn.close()


def _session_meta_cached() -> Dict[str, Any]:
    hit = cache_get("sessmeta")
    if hit is not None:
        return hit
    meta = _load_session_meta()
    cache_set("sessmeta", meta, ttl=60.0)
    return meta


def _parse_message_rows(rows) -> List[Dict[str, Any]]:
    items: List[Dict[str, Any]] = []
    for r in rows:
        parsed = parse_tokens(r["data"], int(r["time_created"] or 0))
        if not parsed:
            continue
        tc = parsed["msg_time"] or int(r["time_created"] or 0)
        sid = r["session_id"] or ""
        items.append(
            {
                "session_id": sid,
                "title": "",
                "directory": "",
                "project_name": "",
                "time": tc,
                **parsed,
            }
        )
    return items


def _meta_view(sessions: Dict[str, Dict[str, str]]) -> Dict[str, Tuple[str, str, str]]:
    """session_id → (标题, 目录, 项目名)，避免逐条消息重复算 basename。"""
    view: Dict[str, Tuple[str, str, str]] = {}
    for sid, smeta in sessions.items():
        directory = smeta.get("directory") or ""
        if directory:
            pname = os.path.basename(directory.rstrip("/\\")) or directory
        else:
            pname = "(未分配目录)"
        view[sid] = (smeta.get("title") or sid[:16], directory, pname)
    return view


def _item_from_row(r, view, first_parts: Dict[str, int]) -> Optional[Dict[str, Any]]:
    parsed = parse_tokens(r["data"], int(r["time_created"] or 0))
    if not parsed:
        return None
    sid = r["session_id"] or ""
    title, directory, pname = view.get(sid) or ("", "", "(未分配目录)")
    item = {
        "_id": r["id"],
        "session_id": sid,
        "title": title or sid[:16],
        "directory": directory,
        "project_name": pname,
        "time": parsed["msg_time"] or int(r["time_created"] or 0),
        **parsed,
    }
    fill_speed(item, first_parts.get(r["id"]))
    return item


def first_part_times_for_ids(conn: sqlite3.Connection, ids: List[str]) -> Dict[str, int]:
    """按 message id 取首个 part 时间。走 part_message_id_id_idx，比全表 GROUP BY 快两个数量级。"""
    out: Dict[str, int] = {}
    if not ids:
        return out
    c = conn.cursor()
    for i in range(0, len(ids), 400):
        chunk = ids[i : i + 400]
        marks = ",".join("?" * len(chunk))
        try:
            rows = c.execute(
                "SELECT message_id, MIN(time_created) FROM part "
                f"WHERE message_id IN ({marks}) GROUP BY message_id",
                chunk,
            ).fetchall()
        except sqlite3.Error:
            return out
        for mid, first in rows:
            if mid and first:
                out[mid] = int(first)
    return out


def _refresh_full_items_incremental() -> bool:
    """只补 id 水位之后的新消息 + 最新几十条（覆盖流式中被改写的那条）。

    返回 False 表示缓存不可信（水位缺失或有消息被删），需要整库重扫。
    """
    global _FULL_ITEMS, _FULL_META, _FULL_INDEX, _FULL_LAST_ID, _FULL_MSG_COUNT

    if not _FULL_LAST_ID:
        return False

    conn = open_db()
    try:
        c = conn.cursor()
        count = int(c.execute("SELECT COUNT(*) FROM message").fetchone()[0])
        if _FULL_MSG_COUNT and count < _FULL_MSG_COUNT:
            return False  # 有历史消息被删掉，增量补不回来，交给整库重扫
        tail = [
            r[0]
            for r in c.execute(
                "SELECT id FROM message ORDER BY id DESC LIMIT ?", (_FULL_TAIL_N,)
            )
        ]
        rows: Dict[str, Any] = {}
        # id 走 sqlite_autoindex_message_1；不用 time_created 是因为那列没有单列索引
        for r in c.execute(
            "SELECT id, session_id, data, time_created FROM message "
            "WHERE id > ? AND json_extract(data, '$.role') = 'assistant'",
            (_FULL_LAST_ID,),
        ):
            rows[r["id"]] = r
        if tail:
            marks = ",".join("?" * len(tail))
            for r in c.execute(
                "SELECT id, session_id, data, time_created FROM message "
                f"WHERE id IN ({marks})",
                tail,
            ):
                rows[r["id"]] = r
        first_parts = first_part_times_for_ids(conn, list(rows))
        meta = _load_session_meta()
    finally:
        conn.close()

    load_prices()
    view = _meta_view(meta["sessions"])
    added = 0
    for mid, r in rows.items():
        item = _item_from_row(r, view, first_parts)
        if item is None:
            continue
        pos = _FULL_INDEX.get(mid)
        if pos is None:
            _FULL_INDEX[mid] = len(_FULL_ITEMS)
            _FULL_ITEMS.append(item)
            added += 1
        else:
            _FULL_ITEMS[pos] = item
    if added:
        _FULL_ITEMS.sort(key=lambda x: x["time"])
        _FULL_INDEX = {it["_id"]: i for i, it in enumerate(_FULL_ITEMS)}
    _FULL_META = meta
    _FULL_LAST_ID = tail[0] if tail else _FULL_LAST_ID
    _FULL_MSG_COUNT = count
    return True


def rebuild_full_items() -> List[Dict[str, Any]]:
    """整库重扫。只在新装、缓存失效、或发现消息被删时走这里（冷盘 10s 级）。"""
    global _FULL_ITEMS, _FULL_META, _FULL_ITEMS_AT, _FULL_INDEX
    global _FULL_LAST_ID, _FULL_MSG_COUNT, _CACHE_SIG

    conn = open_db()
    try:
        c = conn.cursor()
        # SQL 预过滤：只取 assistant，显著减少 JSON 解析量
        try:
            rows = c.execute(
                """
                SELECT id, session_id, data, time_created
                FROM message
                WHERE json_extract(data, '$.role') = 'assistant'
                """
            ).fetchall()
            if not rows:
                raise sqlite3.OperationalError("empty json_extract")
        except Exception:
            rows = c.execute("SELECT id, session_id, data, time_created FROM message").fetchall()
        first_parts = first_part_times(conn)
        meta = _load_session_meta()
        count = int(c.execute("SELECT COUNT(*) FROM message").fetchone()[0])
        tail = [
            r[0]
            for r in c.execute("SELECT id FROM message ORDER BY id DESC LIMIT ?", (_FULL_TAIL_N,))
        ]
    finally:
        conn.close()

    load_prices()
    view = _meta_view(meta["sessions"])
    items: List[Dict[str, Any]] = []
    for r in rows:
        item = _item_from_row(r, view, first_parts)
        if item is None:
            continue
        items.append(item)
    items.sort(key=lambda x: x["time"])
    _FULL_ITEMS = items
    _FULL_META = meta
    _FULL_INDEX = {it["_id"]: i for i, it in enumerate(items)}
    _FULL_LAST_ID = tail[0] if tail else ""
    _FULL_MSG_COUNT = count
    _CACHE_SIG = None  # 整库重扫的结果一定要落盘
    _FULL_ITEMS_AT = time.time()
    return items


def load_full_items(force: bool = False) -> List[Dict[str, Any]]:
    """全部 assistant token 行（内存 + 磁盘缓存，供各 range 复用）。

    启动时先读 .cache/ 里上次的解析结果，再按 id 增量补新消息；
    只有缓存失效、版本/价格口径变化、或发现消息被删时才整库重扫。
    """
    global _FULL_ITEMS_AT
    if (
        not force
        and _FULL_ITEMS is not None
        and _FULL_META is not None
        and time.time() - _FULL_ITEMS_AT < _FULL_ITEMS_TTL
    ):
        return _FULL_ITEMS

    with _FULL_LOAD_LOCK:
        # 等锁期间可能已被别的线程加载好
        if (
            not force
            and _FULL_ITEMS is not None
            and _FULL_META is not None
            and time.time() - _FULL_ITEMS_AT < _FULL_ITEMS_TTL
        ):
            return _FULL_ITEMS

        if force:
            reset_full_items()
        if _FULL_ITEMS is None:
            _load_items_cache()

        if _FULL_ITEMS is not None:
            try:
                ok = _refresh_full_items_incremental()
            except (sqlite3.Error, KeyError):
                ok = False
            if not ok:
                rebuild_full_items()
        else:
            rebuild_full_items()

        _FULL_ITEMS_AT = time.time()
        if _CACHE_SIG != _cache_sig():
            _save_items_cache()
        return _FULL_ITEMS or []


def refresh_items_now() -> List[Dict[str, Any]]:
    """手动刷新：跳过 TTL 走一次增量，不再整库重扫。"""
    global _FULL_ITEMS_AT
    _FULL_ITEMS_AT = 0.0
    return load_full_items()


def collect_rows(range_key: str, min_days: int = 0) -> List[Dict[str, Any]]:
    """读取范围内所有有效 assistant token 消耗。min_days 会放宽窗口（用于日历热力图）。"""
    days = range_days(range_key)
    now_ms = int(time.time() * 1000)
    if days is None:
        since_ms = 0
    else:
        effective = max(days, min_days) if min_days > 0 else days
        if (range_key or "").lower() in ("today", "1") and min_days <= 0:
            local = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0)
            since_ms = int(local.timestamp() * 1000)
        else:
            since_ms = now_ms - effective * 86400 * 1000

    all_items = load_full_items()
    if since_ms <= 0:
        return all_items
    return [it for it in all_items if it["time"] >= since_ms]


def aggregate(range_key: str) -> Dict[str, Any]:
    """主统计：KPI + 每日序列 + 模型/项目/会话/小时。"""
    cache_key = f"agg:{range_key}"
    hit = cache_get(cache_key)
    if hit is not None:
        return hit

    load_prices()

    # 热力图至少铺 26 周，观感接近 GitHub contribution graph
    HEATMAP_MIN_DAYS = 182
    items_all = collect_rows(range_key, min_days=HEATMAP_MIN_DAYS)
    days = range_days(range_key)
    now = datetime.now()
    today_str = now.strftime("%Y-%m-%d")

    # range cutoff for KPI / tables / hourly
    if days is None:
        range_since = 0
    elif (range_key or "").lower() in ("today", "1"):
        local = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0)
        range_since = int(local.timestamp() * 1000)
    else:
        range_since = int((time.time() - days * 86400) * 1000)

    items = [it for it in items_all if it["time"] >= range_since] if range_since else list(items_all)

    # chart / heatmap day list
    # 日历热力图始终铺满 HEATMAP_MIN_DAYS，与顶部时间范围解耦（副标题保持「最近 N 天」）
    heat_days = HEATMAP_MIN_DAYS
    if days is None:
        if items_all:
            first = datetime.fromtimestamp(items_all[0]["time"] / 1000)
            span = (now - first).days + 1
            chart_days = max(1, span)
        else:
            chart_days = 7
    elif (range_key or "").lower() in ("today", "1"):
        chart_days = 1
    else:
        chart_days = days

    # heatmap day slots (always wide enough for calendar)
    heat_map: Dict[str, Dict[str, Any]] = {}
    for i in range(heat_days - 1, -1, -1):
        d = (now - timedelta(days=i)).strftime("%Y-%m-%d")
        heat_map[d] = {
            "date": d,
            "label": d[5:],
            "weekday": (now - timedelta(days=i)).weekday(),
            "tokens": 0,
            "turns": 0,
            "input": 0,
            "output": 0,
            "reasoning": 0,
            "cache": 0,
            "cache_read": 0,
            "cache_write": 0,
            "cost": 0.0,
            "is_today": d == today_str,
            "models": defaultdict(int),
        }

    day_map: Dict[str, Dict[str, Any]] = {}
    for i in range(chart_days - 1, -1, -1):
        d = (now - timedelta(days=i)).strftime("%Y-%m-%d")
        day_map[d] = {
            "date": d,
            "label": d[5:],
            "weekday": (now - timedelta(days=i)).weekday(),  # Mon=0
            "tokens": 0,
            "turns": 0,
            "input": 0,
            "output": 0,
            "reasoning": 0,
            "cache": 0,
            "cost": 0.0,
            "is_today": d == today_str,
            "models": defaultdict(int),
        }

    model_agg: Dict[str, Dict[str, Any]] = defaultdict(
        lambda: {
            "tokens": 0,
            "turns": 0,
            "input": 0,
            "output": 0,
            "reasoning": 0,
            "cache_read": 0,
            "cache_write": 0,
            "cost": 0.0,
        }
    )
    sess_agg: Dict[str, Dict[str, Any]] = {}
    proj_agg: Dict[str, Dict[str, Any]] = {}
    hour_tokens = [0] * 24
    hour_turns = [0] * 24
    hour_cost = [0.0] * 24
    hour_models: List[Dict[str, Dict[str, int]]] = [defaultdict(new_mstat) for _ in range(24)]
    # weekday(0=Mon) × hour
    wd_hour: List[List[int]] = [[0] * 24 for _ in range(7)]
    wd_hour_turns: List[List[int]] = [[0] * 24 for _ in range(7)]
    wd_hour_models: List[List[Dict[str, int]]] = [[defaultdict(int) for _ in range(24)] for _ in range(7)]
    heat_model_stats: Dict[str, Dict[str, Dict[str, int]]] = defaultdict(lambda: defaultdict(new_mstat))
    heat_spd: Dict[str, Dict[str, Any]] = defaultdict(dict)
    day_spd: Dict[str, Dict[str, Any]] = defaultdict(dict)
    hour_spd: List[Dict[str, Any]] = [{} for _ in range(24)]

    total = 0
    total_today = 0
    total_turns = 0
    sum_in = sum_out = sum_reason = sum_cr = sum_cw = 0
    sum_cost = 0.0
    gstat: Dict[str, Any] = {}

    # heatmap: always fill from wider window
    for it in items_all:
        t = it["total"]
        dk = day_key(it["time"])
        if dk in heat_map:
            slot = heat_map[dk]
            slot["tokens"] += t
            slot["turns"] += 1
            slot["input"] += it["input"]
            slot["output"] += it["output"] + it["reasoning"]
            slot["cache"] += it["cache_read"] + it["cache_write"]
            slot["cache_read"] += it["cache_read"]
            slot["cache_write"] += it["cache_write"]
            slot["cost"] += it.get("cost") or 0.0
            slot["models"][it["model"]] += t
            bump_mstat(heat_model_stats[dk][it["model"]], it, t)
            bump_speed(heat_spd[dk], it)

    for it in items:
        t = it["total"]
        total += t
        total_turns += 1
        sum_in += it["input"]
        sum_out += it["output"]
        sum_reason += it["reasoning"]
        sum_cr += it["cache_read"]
        sum_cw += it["cache_write"]
        sum_cost += it.get("cost") or 0.0
        bump_speed(gstat, it)

        mid = it["model"]
        dk = day_key(it["time"])
        if dk in day_map:
            slot = day_map[dk]
            slot["tokens"] += t
            slot["turns"] += 1
            slot["input"] += it["input"]
            slot["output"] += it["output"] + it["reasoning"]
            slot["cache"] += it["cache_read"] + it["cache_write"]
            slot["cost"] += it.get("cost") or 0.0
            slot["models"][mid] += t
        if dk == today_str:
            total_today += t
        bump_speed(day_spd[dk], it)

        hour = datetime.fromtimestamp(it["time"] / 1000).hour
        hour_tokens[hour] += t
        hour_turns[hour] += 1
        hour_cost[hour] += it.get("cost") or 0.0
        bump_mstat(hour_models[hour][mid], it, t)
        bump_speed(hour_models[hour][mid], it)
        bump_speed(hour_spd[hour], it)
        wd = datetime.fromtimestamp(it["time"] / 1000).weekday()
        wd_hour[wd][hour] += t
        wd_hour_turns[wd][hour] += 1
        wd_hour_models[wd][hour][mid] += t

        m = model_agg[mid]
        m["tokens"] += t
        m["turns"] += 1
        m["input"] += it["input"]
        m["output"] += it["output"]
        m["reasoning"] += it["reasoning"]
        m["cache_read"] += it["cache_read"]
        m["cache_write"] += it["cache_write"]
        m["cost"] += it.get("cost") or 0.0
        if it.get("priced"):
            m["priced"] = m.get("priced", 0) + 1
        bump_speed(m, it)
        if it["time"] > m.get("last", 0):
            m["last"] = it["time"]

        sid = it["session_id"]
        if sid:
            s = sess_agg.setdefault(
                sid,
                {
                    "id": sid,
                    "title": it["title"],
                    "directory": it["directory"],
                    "project_name": it["project_name"],
                    "tokens": 0,
                    "turns": 0,
                    "input": 0,
                    "output": 0,
                    "reasoning": 0,
                    "cache_read": 0,
                    "cache_write": 0,
                    "cost": 0.0,
                    "last": 0,
                    "models": defaultdict(int),
                },
            )
            s["tokens"] += t
            s["turns"] += 1
            s["input"] += it["input"]
            s["output"] += it["output"]
            s["reasoning"] += it["reasoning"]
            s["cache_read"] += it["cache_read"]
            s["cache_write"] += it["cache_write"]
            s["cost"] += it.get("cost") or 0.0
            if it.get("priced"):
                s["priced"] = s.get("priced", 0) + 1
            bump_speed(s, it)
            s["last"] = max(s["last"], it["time"])
            s["models"][it["model"]] += t
            if it["title"] and (not s["title"] or len(it["title"]) > len(s["title"])):
                pass

        pkey = it["project_name"] or "(未分配目录)"
        p = proj_agg.setdefault(
            pkey,
            {
                "name": pkey,
                "path": it["directory"] if pkey != "(未分配目录)" else "",
                "tokens": 0,
                "turns": 0,
                "input": 0,
                "output": 0,
                "cache_read": 0,
                "cache_write": 0,
                "cost": 0.0,
                "sessions": set(),
                "model_stats": defaultdict(lambda: {
                    "tokens": 0, "turns": 0, "input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0,
                    "cost": 0.0,
                }),
            },
        )
        p["tokens"] += t
        p["turns"] += 1
        p["input"] += it["input"]
        p["output"] += it["output"] + it["reasoning"]
        p["cache_read"] += it["cache_read"]
        p["cache_write"] += it["cache_write"]
        p["cost"] += it.get("cost") or 0.0
        if it.get("priced"):
            p["priced"] = p.get("priced", 0) + 1
        bump_speed(p, it)
        if it["time"] > p.get("last", 0):
            p["last"] = it["time"]
        if sid:
            p["sessions"].add(sid)
        bump_mstat(p["model_stats"][it["model"]], it, t)

    days_list = []
    max_day = max((d["tokens"] for d in day_map.values()), default=0) or 1
    for d in day_map.values():
        models = [
            {"model": mid, "tokens": mt, "share": round(mt / d["tokens"] * 100, 1) if d["tokens"] else 0}
            for mid, mt in sorted(d["models"].items(), key=lambda x: -x[1])
        ][:6]
        days_list.append(
            {
                "date": d["date"],
                "label": d["label"],
                "weekday": d["weekday"],
                "tokens": d["tokens"],
                "turns": d["turns"],
                "input": d["input"],
                "output": d["output"],
                "cache": d["cache"],
                "cost": round(d["cost"], 6),
                "cost_fmt": format_money(d["cost"]),
                "is_today": d["is_today"],
                "pct": round(d["tokens"] / max_day * 100),
                "fmt": format_token_lx(d["tokens"]),
                "models": models,
                **pack_speed(day_spd.get(d["date"]) or {}),
            }
        )
    days_list.sort(key=lambda x: x["date"])

    by_model = []
    for mid, m in sorted(model_agg.items(), key=lambda x: -x[1]["tokens"]):
        top_sess = []
        for sid, s in sess_agg.items():
            mt = s["models"].get(mid, 0)
            if mt > 0:
                top_sess.append(
                    {
                        "id": sid,
                        "title": (s["title"] or sid)[:60],
                        "tokens": mt,
                        "fmt": format_token_lx(mt),
                        "project_name": s["project_name"],
                        "share": round(mt / s["tokens"] * 100, 1) if s["tokens"] else 0,
                    }
                )
        top_sess.sort(key=lambda x: -x["tokens"])
        by_model.append(
            {
                "model": mid,
                "tokens": m["tokens"],
                "fmt": format_token_lx(m["tokens"]),
                "share": round(m["tokens"] / total * 100, 1) if total else 0,
                "turns": m["turns"],
                "avg": round(m["tokens"] / m["turns"]) if m["turns"] else 0,
                "avg_fmt": format_token_lx(m["tokens"] / m["turns"]) if m["turns"] else "0",
                "input": m["input"],
                "output": m["output"],
                "reasoning": m["reasoning"],
                "cache": m["cache_read"] + m["cache_write"],
                "cache_hit": cache_hit_rate(m["cache_read"], m["cache_write"], m["input"]),
                "cost": round(m["cost"], 6),
                "cost_fmt": format_money(m["cost"]),
                "priced_n": m.get("priced", 0),
                **pack_speed(m),
                "sessions": len(top_sess),
                "last": m.get("last", 0),
                "last_label": datetime.fromtimestamp(m.get("last", 0) / 1000).strftime("%m-%d %H:%M") if m.get("last") else "",
                "top_sessions": top_sess[:8],
            }
        )

    by_session = []
    for sid, s in sorted(sess_agg.items(), key=lambda x: -x[1]["tokens"])[:50]:
        models = [
            {"model": mid, "tokens": mt, "share": round(mt / s["tokens"] * 100, 1) if s["tokens"] else 0}
            for mid, mt in sorted(s["models"].items(), key=lambda x: -x[1])
        ]
        by_session.append(
            {
                "id": sid,
                "title": (s["title"] or sid)[:80],
                "directory": s["directory"],
                "project_name": s["project_name"],
                "tokens": s["tokens"],
                "fmt": format_token_lx(s["tokens"]),
                "share": round(s["tokens"] / total * 100, 1) if total else 0,
                "turns": s["turns"],
                "last": s["last"],
                "last_label": datetime.fromtimestamp(s["last"] / 1000).strftime("%m-%d %H:%M") if s["last"] else "",
                "input": s.get("input", 0),
                "output": s.get("output", 0) + s.get("reasoning", 0),
                "cache": s.get("cache_read", 0) + s.get("cache_write", 0),
                "avg": round(s["tokens"] / s["turns"]) if s["turns"] else 0,
                "avg_fmt": format_token_lx(s["tokens"] / s["turns"]) if s["turns"] else "0",
                "cache_hit": cache_hit_rate(s["cache_read"], s["cache_write"], s["input"]),
                "cost": round(s.get("cost", 0.0), 6),
                "cost_fmt": format_money(s.get("cost", 0.0)),
                "priced_n": s.get("priced", 0),
                **pack_speed(s),
                "models": models[:4],
            }
        )
    max_sess = by_session[0]["tokens"] if by_session else 1
    for s in by_session:
        s["pct"] = round(s["tokens"] / max_sess * 100) if max_sess else 0

    by_project = []
    for pkey, p in sorted(proj_agg.items(), key=lambda x: -x[1]["tokens"])[:30]:
        models = [
            pack_mstat(mid, st, p["tokens"])
            for mid, st in sorted(p["model_stats"].items(), key=lambda x: -x[1]["tokens"])
        ]
        top_sess = []
        for sid, s in sess_agg.items():
            if s["project_name"] == p["name"] or (p["path"] and s["directory"] == p["path"]):
                top_sess.append(
                    {
                        "id": sid,
                        "title": (s["title"] or sid)[:60],
                        "tokens": s["tokens"],
                        "fmt": format_token_lx(s["tokens"]),
                        "turns": s["turns"],
                        "models": [
                            {"model": mid, "tokens": mt, "share": round(mt / s["tokens"] * 100, 1) if s["tokens"] else 0}
                            for mid, mt in sorted(s["models"].items(), key=lambda x: -x[1])[:3]
                        ],
                    }
                )
        top_sess.sort(key=lambda x: -x["tokens"])
        by_project.append(
            {
                "name": p["name"],
                "path": p["path"],
                "tokens": p["tokens"],
                "fmt": format_token_lx(p["tokens"]),
                "share": round(p["tokens"] / total * 100, 1) if total else 0,
                "turns": p["turns"],
                "sessions": len(p["sessions"]),
                "input": p.get("input", 0),
                "output": p.get("output", 0),
                "cache": p.get("cache_read", 0) + p.get("cache_write", 0),
                "avg": round(p["tokens"] / p["turns"]) if p["turns"] else 0,
                "avg_fmt": format_token_lx(p["tokens"] / p["turns"]) if p["turns"] else "0",
                "cache_hit": cache_hit_rate(p["cache_read"], p["cache_write"], p["input"]),
                "cost": round(p.get("cost", 0.0), 6),
                "cost_fmt": format_money(p.get("cost", 0.0)),
                "priced_n": p.get("priced", 0),
                **pack_speed(p),
                "last": p.get("last", 0),
                "last_label": datetime.fromtimestamp(p.get("last", 0) / 1000).strftime("%m-%d %H:%M") if p.get("last") else "",
                "models": models,
                "top_sessions": top_sess[:8],
            }
        )
    max_proj = by_project[0]["tokens"] if by_project else 1
    for p in by_project:
        p["pct"] = round(p["tokens"] / max_proj * 100) if max_proj else 0

    max_hour = max(hour_tokens) if hour_tokens else 0
    # top overall models for hourly stacking
    top_models = [m["model"] for m in by_model[:5]]
    hourly = []
    for h in range(24):
        hm = hour_models[h]
        stacks = []
        other = {"tokens": 0, "turns": 0, "input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0, "cost": 0.0, "priced": 0}
        for mid in top_models:
            st = hm.get(mid)
            if st:
                stacks.append(pack_mstat(mid, st, hour_tokens[h]))
        for mid, st in hm.items():
            if mid not in top_models:
                for k in other:
                    other[k] += st.get(k, 0)
        if other["tokens"] > 0 or other["turns"] > 0:
            stacks.append(pack_mstat("其他", other, hour_tokens[h]))
        else:
            stacks.append({"model": "其他", "tokens": 0, "fmt": "0", "share": 0, "turns": 0,
                           "input": 0, "output": 0, "reasoning": 0, "cache": 0, "cache_read": 0,
                           "cache_write": 0, "cache_hit": 0, "avg": 0, "avg_fmt": "0",
                           "cost": 0, "cost_fmt": format_money(0), "priced_n": 0, "tps": None,
                           "speed_n": 0, "ttft_ms": None, "ttft_n": 0})
        # hour-level cache/io aggregate
        h_in = h_out = h_cr = h_cw = 0
        for mid, st in hm.items():
            h_in += st.get("input", 0)
            h_out += st.get("output", 0) + st.get("reasoning", 0)
            h_cr += st.get("cache_read", 0)
            h_cw += st.get("cache_write", 0)
        hourly.append(
            {
                "hour": h,
                "tokens": hour_tokens[h],
                "turns": hour_turns[h],
                "fmt": format_token_lx(hour_tokens[h]),
                "pct": round(hour_tokens[h] / max_hour * 100) if max_hour else 0,
                "input": h_in,
                "output": h_out,
                "cache": h_cr + h_cw,
                "cache_read": h_cr,
                "cache_write": h_cw,
                "cache_hit": cache_hit_rate(h_cr, h_cw, h_in),
                "cost": round(hour_cost[h], 6),
                "cost_fmt": format_money(hour_cost[h]),
                "avg": round(hour_tokens[h] / hour_turns[h]) if hour_turns[h] else 0,
                "avg_fmt": format_token_lx(hour_tokens[h] / hour_turns[h]) if hour_turns[h] else "0",
                "stacks": stacks,
                **pack_speed(hour_spd[h]),
            }
        )

    peak_day = max(days_list, key=lambda d: d["tokens"], default=None)
    peak_hour = max(hourly, key=lambda h: h["tokens"], default=None)
    avg_daily = round(total / chart_days) if chart_days else 0

    # calendar weeks for GitHub-style heatmap (pad to full weeks, Mon start)
    heat_list = []
    max_heat = max((d["tokens"] for d in heat_map.values()), default=0) or 1
    for d in heat_map.values():
        hms = heat_model_stats.get(d["date"]) or {}
        models = [pack_mstat(mid, st, d["tokens"]) for mid, st in sorted(hms.items(), key=lambda x: -x[1]["tokens"])][:6]
        heat_list.append(
            {
                "date": d["date"],
                "label": d["label"],
                "weekday": d["weekday"],
                "tokens": d["tokens"],
                "turns": d["turns"],
                "input": d["input"],
                "output": d["output"],
                "cache": d["cache"],
                "cache_read": d.get("cache_read", 0),
                "cache_write": d.get("cache_write", 0),
                "cache_hit": cache_hit_rate(d.get("cache_read", 0), d.get("cache_write", 0), d.get("input", 0)),
                "cost": round(d.get("cost", 0.0), 6),
                "cost_fmt": format_money(d.get("cost", 0.0)),
                "avg": round(d["tokens"] / d["turns"]) if d["turns"] else 0,
                "avg_fmt": format_token_lx(d["tokens"] / d["turns"]) if d["turns"] else "0",
                "is_today": d["is_today"],
                "pct": round(d["tokens"] / max_heat * 100),
                "fmt": format_token_lx(d["tokens"]),
                "models": models,
                **pack_speed(heat_spd.get(d["date"]) or {}),
            }
        )
    heat_list.sort(key=lambda x: x["date"])

    heatmap_weeks = []
    if heat_list:
        first = datetime.strptime(heat_list[0]["date"], "%Y-%m-%d")
        pad_start = first.weekday()  # Mon=0
        week: List[Optional[Dict[str, Any]]] = [None] * pad_start
        for d in heat_list:
            week.append(d)
            if len(week) == 7:
                heatmap_weeks.append(week)
                week = []
        if week:
            while len(week) < 7:
                week.append(None)
            heatmap_weeks.append(week)

    result = {
        "ok": True,
        "version": VERSION,
        "range": range_key or "7",
        "range_label": range_label(range_key),
        "generated_at": int(time.time() * 1000),
        "db_path": str(MIMO_DB_PATH),
        "db_exists": MIMO_DB_PATH.exists(),
        "chart_days": chart_days,
        "heat_days": heat_days,
        "totals": {
            "tokens": total,
            "fmt": format_token_lx(total),
            "today": total_today,
            "today_fmt": format_token_lx(total_today),
            "turns": total_turns,
            "input": sum_in,
            "output": sum_out,
            "reasoning": sum_reason,
            "cache_read": sum_cr,
            "cache_write": sum_cw,
            "cache": sum_cr + sum_cw,
            "cache_hit": cache_hit_rate(sum_cr, sum_cw, sum_in),
            "cost": round(sum_cost, 6),
            "cost_fmt": format_money(sum_cost),
            "avg_daily": avg_daily,
            "avg_daily_fmt": format_token_lx(avg_daily),
            "avg_per_turn": round(total / total_turns) if total_turns else 0,
            "avg_per_turn_fmt": format_token_lx(total / total_turns) if total_turns else "0",
            "sessions": len(sess_agg),
            "projects": len(proj_agg),
            "models": len(model_agg),
            **pack_speed(gstat),
        },
        "money": {**money_meta(), "unit": PRICE_UNIT, "configured": len(_PRICE_STATE["entries"])},
        "insights": {
            "peak_day": {
                "date": peak_day["date"],
                "label": peak_day["label"],
                "tokens": peak_day["tokens"],
                "fmt": peak_day["fmt"],
                "cost": peak_day.get("cost", 0),
                "cost_fmt": peak_day.get("cost_fmt", format_money(0)),
            }
            if peak_day and peak_day["tokens"] > 0
            else None,
            "peak_hour": {
                "hour": peak_hour["hour"],
                "tokens": peak_hour["tokens"],
                "fmt": peak_hour["fmt"],
            }
            if peak_hour and peak_hour["tokens"] > 0
            else None,
            "busiest_model": by_model[0] if by_model else None,
            "busiest_project": by_project[0] if by_project else None,
            "busiest_session": by_session[0] if by_session else None,
        },
        "days": days_list,
        "heatmap_weeks": heatmap_weeks,
        "hourly": hourly,
        "hourly_models": top_models + ["其他"],
        "weekday_hour": {
            "labels": ["一", "二", "三", "四", "五", "六", "日"],
            "tokens": wd_hour,
            "turns": wd_hour_turns,
            "max": max(max(row) for row in wd_hour) if wd_hour else 0,
            "models": [
                [
                    [
                        {"model": mid, "tokens": mt}
                        for mid, mt in sorted(wd_hour_models[w][h].items(), key=lambda x: -x[1])
                    ][:6]
                    for h in range(24)
                ]
                for w in range(7)
            ],
        },
        "by_model": by_model,
        "by_project": by_project,
        "by_session": by_session,
        "composition": {
            "input": sum_in,
            "output": sum_out,
            "reasoning": sum_reason,
            "cache": sum_cr + sum_cw,
            "total": total or 1,
            "input_pct": round(sum_in / total * 100, 1) if total else 0,
            "output_pct": round(sum_out / total * 100, 1) if total else 0,
            "reasoning_pct": round(sum_reason / total * 100, 1) if total else 0,
            "cache_pct": round((sum_cr + sum_cw) / total * 100, 1) if total else 0,
        },
    }
    cache_set(cache_key, result)
    return result


def session_detail(session_id: str) -> Dict[str, Any]:
    cache_key = f"sess:{session_id}"
    hit = cache_get(cache_key)
    if hit is not None:
        return hit

    conn = open_db()
    try:
        c = conn.cursor()
        c.execute(
            "SELECT title, directory, time_created, time_updated FROM session WHERE id = ?",
            (session_id,),
        )
        meta = c.fetchone()
        c.execute(
            "SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created ASC",
            (session_id,),
        )
        rows = c.fetchall()
        first_parts = first_part_times(conn, session_id)
        kinds = part_kinds(conn, session_id)
    finally:
        conn.close()

    load_prices()
    turns = []
    totals: Dict[str, Any] = {
        "tokens": 0,
        "input": 0,
        "output": 0,
        "reasoning": 0,
        "cache_read": 0,
        "cache_write": 0,
        "turns": 0,
        "cost": 0.0,
        "priced": 0,
    }
    models: Dict[str, Dict[str, Any]] = defaultdict(
        lambda: {
            "tokens": 0, "turns": 0, "input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0,
            "cost": 0.0, "priced": 0,
        }
    )
    gstat: Dict[str, Any] = {}

    for mid, raw, tcreated in rows:
        parsed = parse_tokens(raw["data"] if isinstance(raw, sqlite3.Row) else raw, int(tcreated or 0))
        if not parsed:
            continue
        tc = parsed["msg_time"] or int(tcreated or 0)
        fill_speed(parsed, first_parts.get(mid))
        totals["tokens"] += parsed["total"]
        totals["input"] += parsed["input"]
        totals["output"] += parsed["output"]
        totals["reasoning"] += parsed["reasoning"]
        totals["cache_read"] += parsed["cache_read"]
        totals["cache_write"] += parsed["cache_write"]
        totals["turns"] += 1
        totals["cost"] += parsed.get("cost") or 0.0
        if parsed.get("priced"):
            totals["priced"] += 1
        bump_speed(gstat, parsed)
        st = models[parsed["model"]]
        st["tokens"] += parsed["total"]
        st["turns"] += 1
        st["input"] += parsed["input"]
        st["output"] += parsed["output"]
        st["reasoning"] += parsed["reasoning"]
        st["cache_read"] += parsed["cache_read"]
        st["cache_write"] += parsed["cache_write"]
        st["cost"] += parsed.get("cost") or 0.0
        if parsed.get("priced"):
            st["priced"] += 1
        bump_speed(st, parsed)
        turns.append(
            {
                "id": mid,
                "kinds": kinds.get(mid, {}),
                "time": tc,
                "time_label": datetime.fromtimestamp(tc / 1000).strftime("%m-%d %H:%M:%S") if tc else "",
                "model": parsed["model"],
                "provider": parsed["provider"],
                "cost": round(parsed.get("cost") or 0.0, 6),
                "cost_fmt": format_money(parsed.get("cost") or 0.0),
                "priced": parsed.get("priced", False),
                "ttft_ms": parsed["ttft_ms"],
                "elapsed_ms": parsed["elapsed_ms"],
                "tps": round(parsed["tps"], 1) if parsed["tps"] is not None else None,
                **{k: parsed[k] for k in ("input", "output", "reasoning", "cache_read", "cache_write", "total")},
            }
        )

    result = {
        "ok": True,
        "id": session_id,
        "title": (meta["title"] if meta else "") or session_id,
        "directory": meta["directory"] if meta else "",
        "project_name": os.path.basename((meta["directory"] if meta else "").rstrip("/\\")) or "(未分配目录)",
        "created": int(meta["time_created"]) if meta else 0,
        "updated": int(meta["time_updated"]) if meta else 0,
        "money": {**money_meta(), "unit": PRICE_UNIT, "configured": len(_PRICE_STATE["entries"])},
        "totals": {
            **totals,
            "fmt": format_token_lx(totals["tokens"]),
            "cache_hit": cache_hit_rate(totals["cache_read"], totals["cache_write"], totals["input"]),
            "cost": round(totals["cost"], 6),
            "cost_fmt": format_money(totals["cost"]),
            "priced_n": totals["priced"],
            **pack_speed(gstat),
        },
        "models": [
            pack_mstat(mid, st, totals["tokens"])
            for mid, st in sorted(models.items(), key=lambda x: -x[1]["tokens"])
        ],
        "first_req": turns[0]["time"] if turns else 0,
        "last_req": turns[-1]["time"] if turns else 0,
        "first_req_label": turns[0]["time_label"][:11] if turns else "",
        "last_req_label": turns[-1]["time_label"][:11] if turns else "",
        "turns": turns[-200:],
    }
    cache_set(cache_key, result)
    return result


# 单段思考/正文的返回上限。全库思考文本中位数约 760 字符、90 分位约 4.3k，
# 但存在 17 万字符的极端样本——超出部分只回开头，前端据 truncated 提示原文长度。
TURN_BLOCK_CAP = 20000

_TOOL_ARG_KEYS = ("description", "command", "file_path", "path", "pattern", "query", "url")


def _clip_block(text: str) -> Tuple[str, bool]:
    if len(text) <= TURN_BLOCK_CAP:
        return text, False
    return text[:TURN_BLOCK_CAP], True


def _span_ms(span: Any) -> int:
    if not isinstance(span, dict):
        return 0
    start = int(span.get("start") or 0)
    end = int(span.get("end") or 0)
    return max(0, end - start) if start and end else 0


def _tool_arg_line(state: Dict[str, Any]) -> str:
    """工具块的一行说明：优先用参数里最有信息量的那个字段。"""
    args = state.get("input")
    if not isinstance(args, dict):
        return ""
    for k in _TOOL_ARG_KEYS:
        v = args.get(k)
        if isinstance(v, str) and v.strip():
            v = " ".join(v.split())
            return v if len(v) <= 120 else v[:120] + "…"
    return ""


def turn_detail(message_id: str) -> Dict[str, Any]:
    """单次请求的内部结构：思考 / 正文 / 工具调用，按发生顺序排成时间线。

    抽屉里的「每次请求」只是汇总数字，点开某一条才走这里。
    不能并进 session_detail——思考文本体积差三个数量级，会把整包拖崩。
    """
    cache_key = f"turn:{message_id}"
    hit = cache_get(cache_key)
    if hit is not None:
        return hit

    conn = open_db()
    try:
        c = conn.cursor()
        meta = c.execute(
            "SELECT session_id, data, time_created FROM message WHERE id = ?",
            (message_id,),
        ).fetchone()
        if not meta:
            return {"ok": False, "error": "请求不存在"}
        # 同一条消息的 part 常在同一毫秒落库，time_created 打平时靠 rowid 还原生成顺序
        rows = c.execute(
            "SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC, rowid ASC",
            (message_id,),
        ).fetchall()
    finally:
        conn.close()

    load_prices()
    created = int(meta["time_created"] or 0)
    parsed = parse_tokens(meta["data"], created)
    if not parsed:
        return {"ok": False, "error": "这条消息没有 token 记录"}

    blocks: List[Dict[str, Any]] = []
    think_chars = 0
    think_ms = 0
    finish_reason = ""
    timing: Dict[str, Any] = {}
    tool_n = 0

    for row in rows:
        try:
            p = json.loads(row["data"])
        except Exception:
            continue
        if not isinstance(p, dict):
            continue
        kind = p.get("type")

        if kind == "reasoning":
            text = p.get("text") or ""
            if not text:
                continue
            ms = _span_ms(p.get("time"))
            clipped, cut = _clip_block(text)
            think_chars += len(text)
            think_ms += ms
            blocks.append(
                {"kind": "thinking", "text": clipped, "chars": len(text), "ms": ms, "truncated": cut}
            )
        elif kind == "text":
            text = p.get("text") or ""
            if not text.strip():
                continue
            clipped, cut = _clip_block(text)
            blocks.append({"kind": "text", "text": clipped, "chars": len(text), "truncated": cut})
        elif kind == "tool":
            state = p.get("state")
            if not isinstance(state, dict):
                state = {}
            tool_n += 1
            blocks.append(
                {
                    "kind": "tool",
                    "tool": p.get("tool") or "tool",
                    "label": state.get("title") or _tool_arg_line(state),
                    "status": state.get("status") or "",
                    "ms": _span_ms(state.get("time")),
                }
            )
        elif kind == "step-finish":
            finish_reason = p.get("reason") or finish_reason
            if isinstance(p.get("timing"), dict):
                timing = p["timing"]

    result = {
        "ok": True,
        "id": message_id,
        "session_id": meta["session_id"],
        "model": parsed["model"],
        "provider": parsed["provider"],
        "time_label": datetime.fromtimestamp((parsed["msg_time"] or created) / 1000).strftime("%m-%d %H:%M:%S"),
        "tokens": {
            "input": parsed["input"],
            "output": parsed["output"],
            "reasoning": parsed["reasoning"],
            "cache_read": parsed["cache_read"],
            "cache_write": parsed["cache_write"],
            "total": parsed["total"],
        },
        "cost_fmt": format_money(parsed.get("cost") or 0.0),
        "priced": bool(parsed.get("priced")),
        "ttft_ms": timing.get("ttftMs"),
        "decode_ms": timing.get("decodeMs"),
        "finish_reason": finish_reason,
        "thinking": {"chars": think_chars, "ms": think_ms, "blocks": sum(1 for b in blocks if b["kind"] == "thinking")},
        "tool_count": tool_n,
        "blocks": blocks,
    }
    cache_set(cache_key, result)
    return result


def get_day_hourly(date_str: str) -> Dict[str, Any]:
    """某一天的 24 小时分模型用量（供点选日历后联动时段活跃）。"""
    cache_key = f"dayh:{date_str}"
    hit = cache_get(cache_key)
    if hit is not None:
        return hit
    try:
        day = datetime.strptime(date_str, "%Y-%m-%d")
    except ValueError:
        return {"ok": False, "error": "bad date"}
    load_prices()
    start = int(day.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
    end = start + 86400 * 1000
    # 只查当天消息，避免每次全库扫描
    items: List[Dict[str, Any]] = []
    conn = open_db()
    try:
        c = conn.cursor()
        c.execute(
            "SELECT id, data, time_created FROM message WHERE time_created >= ? AND time_created < ?",
            (start, end),
        )
        rows = c.fetchall()
        first_parts = first_part_times(conn, start_ms=start, end_ms=end)
    finally:
        conn.close()

    for mid, raw, tcreated in rows:
        parsed = parse_tokens(raw, int(tcreated or 0))
        if not parsed:
            continue
        tc = parsed["msg_time"] or int(tcreated or 0)
        if tc < start or tc >= end:
            continue
        item = {
            "session_id": "",
            "title": "",
            "directory": "",
            "project_name": "",
            "time": tc,
            **parsed,
        }
        fill_speed(item, first_parts.get(mid))
        items.append(item)

    hour_tokens = [0] * 24
    hour_turns = [0] * 24
    hour_models: List[Dict[str, Dict[str, int]]] = [defaultdict(new_mstat) for _ in range(24)]
    hour_spd: List[Dict[str, Any]] = [{} for _ in range(24)]
    gstat: Dict[str, Any] = {}
    for it in items:
        h = datetime.fromtimestamp(it["time"] / 1000).hour
        hour_tokens[h] += it["total"]
        hour_turns[h] += 1
        bump_mstat(hour_models[h][it["model"]], it, it["total"])
        bump_speed(hour_models[h][it["model"]], it)
        bump_speed(hour_spd[h], it)
        bump_speed(gstat, it)

    # rank models for this day
    model_tot: Dict[str, int] = defaultdict(int)
    for st_list in hour_models:
        for mid, st in st_list.items():
            model_tot[mid] += st.get("tokens", 0)
    top_models = [mid for mid, _ in sorted(model_tot.items(), key=lambda x: -x[1])[:5]]

    max_hour = max(hour_tokens) if hour_tokens else 0
    hourly = []
    total = sum(hour_tokens)
    for h in range(24):
        hm = hour_models[h]
        stacks = []
        for mid in top_models:
            st = hm.get(mid)
            if st:
                stacks.append(pack_mstat(mid, st, hour_tokens[h]))
        o_tok = o_in = o_out = o_cr = o_cw = o_turns = o_priced = 0
        o_cost = 0.0
        for mid, st in hm.items():
            if mid not in top_models:
                o_tok += st.get("tokens", 0)
                o_in += st.get("input", 0)
                o_out += st.get("output", 0) + st.get("reasoning", 0)
                o_cr += st.get("cache_read", 0)
                o_cw += st.get("cache_write", 0)
                o_turns += st.get("turns", 0)
                o_cost += st.get("cost", 0.0) or 0.0
                o_priced += st.get("priced", 0) or 0
        if o_tok or o_turns:
            stacks.append(pack_mstat("其他", {
                "tokens": o_tok, "turns": o_turns, "input": o_in, "output": o_out,
                "reasoning": 0, "cache_read": o_cr, "cache_write": o_cw, "cost": o_cost,
                "priced": o_priced,
            }, hour_tokens[h]))
        hourly.append({
            "hour": h,
            "tokens": hour_tokens[h],
            "turns": hour_turns[h],
            "fmt": format_token_lx(hour_tokens[h]),
            "pct": round(hour_tokens[h] / max_hour * 100) if max_hour else 0,
            "stacks": stacks,
            **_hour_io(hm),
            **pack_speed(hour_spd[h]),
        })

    result = {
        "ok": True,
        "date": date_str,
        "total": total,
        "total_fmt": format_token_lx(total),
        "turns": sum(hour_turns),
        "input": 0,
        "output": 0,
        "cache": 0,
        "cache_hit": 0,
        "avg": 0,
        "avg_fmt": "0",
        "models": [],
        "hourly": hourly,
        "hourly_models": top_models + ["其他"],
        "peak_hour": max(hourly, key=lambda x: x["tokens"])["hour"] if any(h["tokens"] for h in hourly) else None,
    }
    # 当日合计 IO / 命中
    t_in = t_out = t_cr = t_cw = 0
    t_cost = 0.0
    day_model_tot: Dict[str, Dict[str, int]] = defaultdict(new_mstat)
    for it in items:
        t_in += it["input"]
        t_out += it["output"] + it["reasoning"]
        t_cr += it["cache_read"]
        t_cw += it["cache_write"]
        t_cost += it.get("cost") or 0.0
        bump_mstat(day_model_tot[it["model"]], it, it["total"])
        bump_speed(day_model_tot[it["model"]], it)
    result.update(pack_speed(gstat))
    result["input"] = t_in
    result["output"] = t_out
    result["cache"] = t_cr + t_cw
    result["cache_hit"] = cache_hit_rate(t_cr, t_cw, t_in)
    result["cost"] = round(t_cost, 6)
    result["cost_fmt"] = format_money(t_cost)
    result["money"] = {**money_meta(), "unit": PRICE_UNIT, "configured": len(_PRICE_STATE["entries"])}
    turns_n = result["turns"]
    result["avg"] = round(total / turns_n) if turns_n else 0
    result["avg_fmt"] = format_token_lx(total / turns_n) if turns_n else "0"
    result["models"] = [
        pack_mstat(mid, st, total)
        for mid, st in sorted(day_model_tot.items(), key=lambda x: -x[1]["tokens"])[:8]
    ]
    cache_set(cache_key, result)
    return result


def aggregate_ranks_from_items(items: List[Dict[str, Any]]) -> Dict[str, Any]:
    """按传入的（选中日期内的）记录聚合模型 / 项目 / 会话排行（热力图联动）。"""
    if not items:
        return {"by_model": [], "by_project": [], "by_session": []}

    model_agg: Dict[str, Dict[str, int]] = defaultdict(new_mstat)
    model_last: Dict[str, int] = {}
    sess_agg: Dict[str, Dict[str, Any]] = {}
    proj_agg: Dict[str, Dict[str, Any]] = {}
    total = 0

    for it in items:
        t = it["total"]
        total += t
        mid = it["model"]
        bump_mstat(model_agg[mid], it, t)
        bump_speed(model_agg[mid], it)
        model_last[mid] = max(model_last.get(mid, 0), it["time"])

        sid = it["session_id"]
        if sid:
            s = sess_agg.setdefault(
                sid,
                {
                    "id": sid,
                    "title": it["title"],
                    "directory": it["directory"],
                    "project_name": it["project_name"],
                    **new_mstat(),
                    "last": 0,
                    "models": defaultdict(int),
                },
            )
            bump_mstat(s, it, t)
            bump_speed(s, it)
            s["last"] = max(s["last"], it["time"])
            s["models"][mid] += t
            if it["title"] and len(it["title"]) > len(s["title"] or ""):
                s["title"] = it["title"]

        pkey = it["project_name"] or "(未分配目录)"
        p = proj_agg.setdefault(
            pkey,
            {
                "name": pkey,
                "path": it["directory"] if pkey != "(未分配目录)" else "",
                **new_mstat(),
                "last": 0,
                "sessions": set(),
                "model_stats": defaultdict(new_mstat),
            },
        )
        bump_mstat(p, it, t)
        bump_speed(p, it)
        p["output"] += it.get("reasoning", 0)
        p["last"] = max(p["last"], it["time"])
        if sid:
            p["sessions"].add(sid)
        bump_mstat(p["model_stats"][mid], it, t)
        bump_speed(p["model_stats"][mid], it)

    by_model = []
    for mid, st in sorted(model_agg.items(), key=lambda x: -x[1]["tokens"]):
        top_sess = []
        for sid, s in sess_agg.items():
            mt = s["models"].get(mid, 0)
            if mt > 0:
                top_sess.append(
                    {
                        "id": sid,
                        "title": (s["title"] or sid)[:60],
                        "tokens": mt,
                        "fmt": format_token_lx(mt),
                        "project_name": s["project_name"],
                        "share": round(mt / s["tokens"] * 100, 1) if s["tokens"] else 0,
                    }
                )
        top_sess.sort(key=lambda x: -x["tokens"])
        turns = st["turns"] or 0
        by_model.append(
            {
                "model": mid,
                "tokens": st["tokens"],
                "fmt": format_token_lx(st["tokens"]),
                "share": round(st["tokens"] / total * 100, 1) if total else 0,
                "turns": turns,
                "avg": round(st["tokens"] / turns) if turns else 0,
                "avg_fmt": format_token_lx(st["tokens"] / turns) if turns else "0",
                "input": st["input"],
                "output": st["output"] + st["reasoning"],
                "reasoning": st["reasoning"],
                "cache": st["cache_read"] + st["cache_write"],
                "cache_hit": cache_hit_rate(st["cache_read"], st["cache_write"], st["input"]),
                "cost": round(st.get("cost", 0.0), 6),
                "cost_fmt": format_money(st.get("cost", 0.0)),
                "priced_n": st.get("priced", 0),
                **pack_speed(st),
                "sessions": len(top_sess),
                "last": model_last.get(mid, 0),
                "last_label": datetime.fromtimestamp(model_last.get(mid, 0) / 1000).strftime("%m-%d %H:%M")
                if model_last.get(mid)
                else "",
                "top_sessions": top_sess[:8],
            }
        )

    by_session = []
    for sid, s in sorted(sess_agg.items(), key=lambda x: -x[1]["tokens"])[:50]:
        turns = s["turns"] or 0
        models = [
            {"model": mid, "tokens": mt, "share": round(mt / s["tokens"] * 100, 1) if s["tokens"] else 0}
            for mid, mt in sorted(s["models"].items(), key=lambda x: -x[1])
        ]
        by_session.append(
            {
                "id": sid,
                "title": (s["title"] or sid)[:80],
                "directory": s["directory"],
                "project_name": s["project_name"],
                "tokens": s["tokens"],
                "fmt": format_token_lx(s["tokens"]),
                "share": round(s["tokens"] / total * 100, 1) if total else 0,
                "turns": turns,
                "last": s["last"],
                "last_label": datetime.fromtimestamp(s["last"] / 1000).strftime("%m-%d %H:%M") if s["last"] else "",
                "input": s["input"],
                "output": s["output"] + s["reasoning"],
                "cache": s["cache_read"] + s["cache_write"],
                "avg": round(s["tokens"] / turns) if turns else 0,
                "avg_fmt": format_token_lx(s["tokens"] / turns) if turns else "0",
                "cache_hit": cache_hit_rate(s["cache_read"], s["cache_write"], s["input"]),
                "cost": round(s.get("cost", 0.0), 6),
                "cost_fmt": format_money(s.get("cost", 0.0)),
                "priced_n": s.get("priced", 0),
                **pack_speed(s),
                "models": models[:4],
            }
        )
    max_sess = by_session[0]["tokens"] if by_session else 1
    for s in by_session:
        s["pct"] = round(s["tokens"] / max_sess * 100) if max_sess else 0

    by_project = []
    for pkey, p in sorted(proj_agg.items(), key=lambda x: -x[1]["tokens"])[:30]:
        turns = p["turns"] or 0
        models = [pack_mstat(mid, st, p["tokens"]) for mid, st in sorted(p["model_stats"].items(), key=lambda x: -x[1]["tokens"])]
        top_sess = []
        for sid, s in sess_agg.items():
            if s["project_name"] == p["name"] or (p["path"] and s["directory"] == p["path"]):
                top_sess.append(
                    {
                        "id": sid,
                        "title": (s["title"] or sid)[:60],
                        "tokens": s["tokens"],
                        "fmt": format_token_lx(s["tokens"]),
                        "turns": s["turns"],
                        "models": [
                            {"model": mid, "tokens": mt, "share": round(mt / s["tokens"] * 100, 1) if s["tokens"] else 0}
                            for mid, mt in sorted(s["models"].items(), key=lambda x: -x[1])[:3]
                        ],
                    }
                )
        top_sess.sort(key=lambda x: -x["tokens"])
        by_project.append(
            {
                "name": p["name"],
                "path": p["path"],
                "tokens": p["tokens"],
                "fmt": format_token_lx(p["tokens"]),
                "share": round(p["tokens"] / total * 100, 1) if total else 0,
                "turns": turns,
                "sessions": len(p["sessions"]),
                "input": p["input"],
                "output": p["output"],
                "cache": p["cache_read"] + p["cache_write"],
                "avg": round(p["tokens"] / turns) if turns else 0,
                "avg_fmt": format_token_lx(p["tokens"] / turns) if turns else "0",
                "cache_hit": cache_hit_rate(p["cache_read"], p["cache_write"], p["input"]),
                "cost": round(p.get("cost", 0.0), 6),
                "cost_fmt": format_money(p.get("cost", 0.0)),
                **pack_speed(p),
                "last": p["last"],
                "last_label": datetime.fromtimestamp(p["last"] / 1000).strftime("%m-%d %H:%M") if p["last"] else "",
                "models": models,
                "top_sessions": top_sess[:8],
            }
        )
    max_proj = by_project[0]["tokens"] if by_project else 1
    for p in by_project:
        p["pct"] = round(p["tokens"] / max_proj * 100) if max_proj else 0

    return {"by_model": by_model, "by_project": by_project, "by_session": by_session}


def get_days_hourly(dates: List[str]) -> Dict[str, Any]:
    """多天合并后的 24 小时分模型用量（Shift 多选日历）。"""
    dates = [d for d in dates if d]
    if not dates:
        return {"ok": False, "error": "no dates"}
    single = len(set(dates)) == 1
    # 单日单独一套键：历史日期算完就不会变，可以长期留着，来回点同一批日期不再重算
    cache_key = f"day1:{dates[0]}" if single else f"days:{','.join(sorted(set(dates)))}"
    hit = cache_get(cache_key)
    if hit is not None:
        return hit
    load_prices()

    # 合并各日 hourly / models
    hour_tokens = [0] * 24
    hour_turns = [0] * 24
    hour_models: List[Dict[str, Dict[str, int]]] = [defaultdict(new_mstat) for _ in range(24)]
    hour_spd: List[Dict[str, Any]] = [{} for _ in range(24)]
    day_model_tot: Dict[str, Dict[str, int]] = defaultdict(new_mstat)
    total = turns_n = t_in = t_out = t_cr = t_cw = 0
    t_cost = 0.0
    gstat: Dict[str, Any] = {}

    spans = []
    for ds in dates[:32]:  # 防过多
        try:
            day = datetime.strptime(ds, "%Y-%m-%d")
        except ValueError:
            continue
        start = int(day.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
        spans.append((start, start + 86400 * 1000))

    conn = open_db()
    try:
        # 多天共用一次查询：跨度取首尾，避免按天重复扫 part 表
        first_parts = (
            first_part_times(
                conn,
                start_ms=min(s for s, _ in spans),
                end_ms=max(e for _, e in spans),
            )
            if spans
            else {}
        )
        sessions = _session_meta_cached()["sessions"]
        items: List[Dict[str, Any]] = []
        for start, end in spans:
            c = conn.cursor()
            c.execute(
                "SELECT id, session_id, data, time_created FROM message "
                "WHERE time_created >= ? AND time_created < ?",
                (start, end),
            )
            rows = c.fetchall()
            for mid, sid, raw, tcreated in rows:
                parsed = parse_tokens(raw, int(tcreated or 0))
                if not parsed:
                    continue
                tc = parsed["msg_time"] or int(tcreated or 0)
                if tc < start or tc >= end:
                    continue
                sid = sid or ""
                smeta = sessions.get(sid) or {}
                directory = smeta.get("directory") or ""
                if directory:
                    pname = os.path.basename(directory.rstrip("/\\")) or directory
                else:
                    pname = "(未分配目录)"
                it = {
                    "session_id": sid,
                    "title": smeta.get("title") or sid[:16],
                    "directory": directory,
                    "project_name": pname,
                    "time": tc,
                    **parsed,
                }
                fill_speed(it, first_parts.get(mid))
                items.append(it)
                h = datetime.fromtimestamp(tc / 1000).hour
                hour_tokens[h] += it["total"]
                hour_turns[h] += 1
                bump_mstat(hour_models[h][it["model"]], it, it["total"])
                bump_speed(hour_models[h][it["model"]], it)
                bump_speed(hour_spd[h], it)
                bump_mstat(day_model_tot[it["model"]], it, it["total"])
                bump_speed(day_model_tot[it["model"]], it)
                bump_speed(gstat, it)
                total += it["total"]
                turns_n += 1
                t_in += it["input"]
                t_out += it["output"] + it["reasoning"]
                t_cr += it["cache_read"]
                t_cw += it["cache_write"]
                t_cost += it.get("cost") or 0.0
    finally:
        conn.close()

    model_tot: Dict[str, int] = defaultdict(int)
    for st_list in hour_models:
        for mid, st in st_list.items():
            model_tot[mid] += st.get("tokens", 0)
    top_models = [mid for mid, _ in sorted(model_tot.items(), key=lambda x: -x[1])[:5]]
    max_hour = max(hour_tokens) if hour_tokens else 0
    hourly = []
    for h in range(24):
        hm = hour_models[h]
        stacks = []
        for mid in top_models:
            st = hm.get(mid)
            if st:
                stacks.append(pack_mstat(mid, st, hour_tokens[h]))
        o_tok = o_in = o_out = o_cr = o_cw = o_turns = o_priced = 0
        o_cost = 0.0
        for mid, st in hm.items():
            if mid not in top_models:
                o_tok += st.get("tokens", 0)
                o_in += st.get("input", 0)
                o_out += st.get("output", 0) + st.get("reasoning", 0)
                o_cr += st.get("cache_read", 0)
                o_cw += st.get("cache_write", 0)
                o_turns += st.get("turns", 0)
                o_cost += st.get("cost", 0.0) or 0.0
                o_priced += st.get("priced", 0) or 0
        if o_tok or o_turns:
            stacks.append(pack_mstat("其他", {
                "tokens": o_tok, "turns": o_turns, "input": o_in, "output": o_out,
                "reasoning": 0, "cache_read": o_cr, "cache_write": o_cw, "cost": o_cost,
                "priced": o_priced,
            }, hour_tokens[h]))
        hourly.append({
            "hour": h,
            "tokens": hour_tokens[h],
            "turns": hour_turns[h],
            "fmt": format_token_lx(hour_tokens[h]),
            "pct": round(hour_tokens[h] / max_hour * 100) if max_hour else 0,
            "stacks": stacks,
            **_hour_io(hm),
            **pack_speed(hour_spd[h]),
        })

    result = {
        "ok": True,
        "dates": dates[:32],
        "day_count": len(dates[:32]),
        "total": total,
        "total_fmt": format_token_lx(total),
        "turns": turns_n,
        "input": t_in,
        "output": t_out,
        "cache": t_cr + t_cw,
        "cache_hit": cache_hit_rate(t_cr, t_cw, t_in),
        "cost": round(t_cost, 6),
        "cost_fmt": format_money(t_cost),
        "money": {**money_meta(), "unit": PRICE_UNIT, "configured": len(_PRICE_STATE["entries"])},
        "avg": round(total / turns_n) if turns_n else 0,
        "avg_fmt": format_token_lx(total / turns_n) if turns_n else "0",
        "models": [
            pack_mstat(mid, st, total)
            for mid, st in sorted(day_model_tot.items(), key=lambda x: -x[1]["tokens"])[:8]
        ],
        "hourly": hourly,
        "hourly_models": top_models + ["其他"],
        "peak_hour": max(hourly, key=lambda x: x["tokens"])["hour"] if any(h["tokens"] for h in hourly) else None,
        **pack_speed(gstat),
    }
    result.update(aggregate_ranks_from_items(items))
    today_key = datetime.now().strftime("%Y-%m-%d")
    cache_set(cache_key, result, ttl=CACHE_TTL if today_key in set(dates) else 3600.0)
    return result


def export_csv(range_key: str) -> str:
    items = collect_rows(range_key)
    load_prices()
    money = money_meta()
    price_unit = PRICE_UNIT
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(
        [
            "time",
            "session_id",
            "title",
            "project",
            "directory",
            "provider",
            "model",
            "input",
            "output",
            "reasoning",
            "cache_read",
            "cache_write",
            "total",
            f"est_cost_{money['currency']}",
            "elapsed_ms",
            "ttft_ms",
            "tps",
        ]
    )
    for it in items:
        ts = datetime.fromtimestamp(it["time"] / 1000).isoformat(sep=" ", timespec="seconds")
        w.writerow(
            [
                ts,
                it["session_id"],
                it["title"],
                it["project_name"],
                it["directory"],
                it.get("provider", ""),
                it["model"],
                it["input"],
                it["output"],
                it["reasoning"],
                it["cache_read"],
                it["cache_write"],
                it["total"],
                round(it.get("cost") or 0.0, 6) if it.get("priced") else "",
                it.get("elapsed_ms") if it.get("elapsed_ms") is not None else "",
                it.get("ttft_ms") if it.get("ttft_ms") is not None else "",
                round(it["tps"], 1) if it.get("tps") is not None else "",
            ]
        )
    buf.write(f"# price_unit=tokens:{price_unit}; unpriced rows leave est_cost empty\n")
    return buf.getvalue()


def _available_models() -> List[Dict[str, Any]]:
    """本机出现过的 provider/model 组合（只统计请求数），走聚合缓存。

    价格面板每次打开都要用它填下拉，不能走 load_full_items()——那要扫全库 + join part，
    冷启动 2 秒以上，用户等不及就会开始在还没渲染完的表格里点。
    """
    hit = cache_get("prices:available")
    if hit is not None:
        return hit
    out: List[Dict[str, Any]] = []
    try:
        conn = open_db()
        try:
            c = conn.cursor()
            c.execute(
                """
                SELECT COALESCE(json_extract(data, '$.providerID'), '') AS prov,
                       COALESCE(json_extract(data, '$.modelID'),
                                json_extract(data, '$.model'), 'unknown') AS mid,
                       COUNT(*) AS n,
                       SUM(COALESCE(CAST(json_extract(data, '$.tokens.total') AS INTEGER), 0)
                           + COALESCE(CAST(json_extract(data, '$.tokens.input') AS INTEGER), 0)
                           + COALESCE(CAST(json_extract(data, '$.tokens.output') AS INTEGER), 0)
                           + COALESCE(CAST(json_extract(data, '$.tokens.reasoning') AS INTEGER), 0)
                           + COALESCE(CAST(json_extract(data, '$.tokens.cache.read') AS INTEGER), 0)
                           + COALESCE(CAST(json_extract(data, '$.tokens.cache.write') AS INTEGER), 0)) AS tok
                FROM message
                WHERE json_extract(data, '$.role') = 'assistant'
                GROUP BY prov, mid
                """
            )
            for r in c.fetchall():
                # 只有空壳 assistant 消息（没有 token）的模型不进清单，免得「补齐未配置」凭空多出行
                if int(r["tok"] or 0) <= 0:
                    continue
                out.append({"provider": r["prov"] or "", "model": r["mid"] or "unknown", "turns": int(r["n"] or 0)})
        finally:
            conn.close()
    except Exception:
        pass
    out.sort(key=lambda x: -x["turns"])
    cache_set("prices:available", out)
    return out


def prices_payload() -> Dict[str, Any]:
    """价格表 + 本机实际出现的 provider/model 组合（供前端一键补齐价格）。"""
    st = load_prices()
    available: List[Dict[str, Any]] = []
    for cur in _available_models():
        item = dict(cur)
        price = price_for(item["provider"], item["model"])
        item["configured"] = price is not None
        item["off_peak"] = (price or {}).get("off_peak", "")
        if price is not None:
            item["unit_price"] = {
                "input": price["input"],
                "output": price["output"],
                "cache_read": price["cache_read"],
                "cache_write": price["cache_write"],
            }
        available.append(item)

    return {
        "ok": True,
        "version": VERSION,
        "currency": st["currency"],
        "symbol": st["symbol"],
        "unit": PRICE_UNIT,
        "entries": st["entries"],
        "off_peak_profiles": st["profiles"],
        "available": available,
        "unpriced": [a for a in available if not a["configured"]][:50],
        "file": str(CONFIG_PATH),
        "updated_at": st.get("updated_at", 0),
    }


# ── plugin platform & timeseries ─────────────────────────────────────────────

PLUGINS_ROOT = FRONTEND_ROOT / "plugins"
PLUGINS_INSTALLED_DIR = PLUGINS_ROOT / "installed"
PLUGINS_STORAGE_DIR = PLUGINS_ROOT / "storage"
PLUGINS_REGISTRY_PATH = PLUGINS_ROOT / "registry.json"
PLUGIN_EXAMPLES_DIR = FRONTEND_ROOT / "plugin-examples"
PLUGIN_SKILL_PATH = FRONTEND_ROOT / "skills" / "mimo-plugin" / "SKILL.md"

MAX_PLUGIN_ZIP_BYTES = 10 * 1024 * 1024  # 10 MB compressed
MAX_PLUGIN_UNCOMPRESSED_BYTES = 20 * 1024 * 1024  # 20 MB uncompressed
MAX_PLUGIN_FILES = 200
MAX_PLUGIN_COUNT = 40
MAX_STORAGE_KEYS = 200
MAX_STORAGE_VALUE_BYTES = 64 * 1024

PLUGIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-_]{1,63}$")
PLUGIN_MODES = ("capsule", "orb", "window")
PLUGIN_ANCHORS = ("bottom-right", "bottom-left", "top-right", "top-left", "kpi-right")
# 内置插件展示与默认挂载顺序：模型速度分析第 1，实时速度悬浮球第 2
BUILTIN_PLUGIN_ORDER = (
    "model-speed-analysis",
    "speed-monitor-orb",
    "price-radar",
    "cost-trend-curve",
    "today-cost",
)
PLUGIN_PERMISSIONS = (
    "stats:read",
    "timeseries:read",
    "prices:read",
    "session:read",
    "quota:read",
    "storage:read",
    "storage:write",
)
PLUGIN_DEFAULT_PERMISSIONS = (
    "stats:read",
    "timeseries:read",
    "prices:read",
    "session:read",
    "storage:read",
    "storage:write",
)
PLUGIN_ALLOWED_EXTS = {
    ".md",
    ".txt",
    ".json",
    ".html",
    ".htm",
    ".css",
    ".js",
    ".mjs",
    ".svg",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".ico",
    ".woff",
    ".woff2",
    ".csv",
}
PLUGIN_IGNORE_NAMES = {".ds_store", "thumbs.db", "desktop.ini", "__macosx"}
PLUGIN_TIMESERIES_METRICS = (
    "cost",
    "tokens",
    "turns",
    "input",
    "output",
    "reasoning",
    "cache_read",
    "cache_write",
    "tps",
    "ttft_ms",
)
PLUGIN_TIMESERIES_GROUPS = ("day", "week", "month", "hour")

_PLUGIN_LOCK = threading.Lock()


def _ensure_plugin_dirs() -> None:
    PLUGINS_INSTALLED_DIR.mkdir(parents=True, exist_ok=True)
    PLUGINS_STORAGE_DIR.mkdir(parents=True, exist_ok=True)


def _read_registry() -> Dict[str, Any]:
    if not PLUGINS_REGISTRY_PATH.is_file():
        return {"plugins": {}}
    try:
        raw = json.loads(PLUGINS_REGISTRY_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and isinstance(raw.get("plugins"), dict):
            return raw
    except Exception:
        pass
    return {"plugins": {}}


def _write_registry(reg: Dict[str, Any]) -> None:
    _ensure_plugin_dirs()
    tmp = PLUGINS_REGISTRY_PATH.with_name(PLUGINS_REGISTRY_PATH.name + ".tmp")
    tmp.write_text(json.dumps(reg, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, PLUGINS_REGISTRY_PATH)


def _strip_yaml_comment(line: str) -> str:
    in_single = False
    in_double = False
    for i, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if i == 0 or line[i - 1].isspace():
                return line[:i]
    return line


def _parse_yaml_scalar(raw: str) -> Any:
    s = raw.strip()
    if not s:
        return ""
    if (s.startswith('"') and s.endswith('"')) or (s.startswith("'") and s.endswith("'")):
        return s[1:-1]
    if s.startswith("[") and s.endswith("]"):
        inner = s[1:-1].strip()
        if not inner:
            return []
        return [_parse_yaml_scalar(x) for x in inner.split(",")]
    low = s.lower()
    if low == "true":
        return True
    if low == "false":
        return False
    if low in ("null", "~"):
        return None
    try:
        if re.fullmatch(r"-?\d+", s):
            return int(s)
        if re.fullmatch(r"-?\d+\.\d+", s):
            return float(s)
    except ValueError:
        pass
    return s


def parse_skill_frontmatter(text: str) -> Tuple[Dict[str, Any], str]:
    """零依赖解析 SKILL.md 的 YAML frontmatter（支持嵌套 map、列表、行内数组、基础标量）。"""
    clean = text.lstrip("\ufeff")
    lines = clean.splitlines()
    if not lines or lines[0].strip() != "---":
        raise ValueError("SKILL.md 缺少 YAML frontmatter（文件开头必须为 ---）")
    end_idx = -1
    for i in range(1, len(lines)):
        if lines[i].strip() in ("---", "..."):
            end_idx = i
            break
    if end_idx < 0:
        raise ValueError("SKILL.md 的 YAML frontmatter 未正确闭合（缺少结尾 ---）")

    raw_lines = lines[1:end_idx]
    body = "\n".join(lines[end_idx + 1 :]).lstrip("\n")

    # 预处理：去注释与空行，保留缩进
    tokens: List[Tuple[int, str]] = []
    for ln in raw_lines:
        no_cmt = _strip_yaml_comment(ln).rstrip()
        if not no_cmt.strip():
            continue
        indent = len(no_cmt) - len(no_cmt.lstrip(" "))
        tokens.append((indent, no_cmt.strip()))

    def _parse_block(idx: int, min_indent: int) -> Tuple[Any, int]:
        if idx >= len(tokens):
            return {}, idx
        cur_indent, content = tokens[idx]
        if cur_indent < min_indent:
            return {}, idx

        # 列表块
        if content.startswith("- ") or content == "-":
            arr: List[Any] = []
            while idx < len(tokens):
                ind, txt = tokens[idx]
                if ind < cur_indent:
                    break
                if ind > cur_indent or not (txt.startswith("- ") or txt == "-"):
                    break
                item_raw = txt[1:].strip()
                if not item_raw:
                    idx += 1
                    if idx < len(tokens) and tokens[idx][0] > ind:
                        sub, idx = _parse_block(idx, ind + 1)
                        arr.append(sub)
                    else:
                        arr.append(None)
                elif re.match(r"^[^:\s][^:]*:(\s|$)", item_raw) and not (
                    item_raw.startswith('"') or item_raw.startswith("'")
                ):
                    # 简易内联 map 项
                    k, _, v = item_raw.partition(":")
                    k = k.strip()
                    v = v.strip()
                    item_dict: Dict[str, Any] = {}
                    if v:
                        item_dict[k] = _parse_yaml_scalar(v)
                        idx += 1
                    else:
                        idx += 1
                        if idx < len(tokens) and tokens[idx][0] > ind + 2:
                            sub, idx = _parse_block(idx, ind + 3)
                            item_dict[k] = sub
                        else:
                            item_dict[k] = ""
                    arr.append(item_dict)
                else:
                    arr.append(_parse_yaml_scalar(item_raw))
                    idx += 1
            return arr, idx

        # 映射块
        obj: Dict[str, Any] = {}
        while idx < len(tokens):
            ind, txt = tokens[idx]
            if ind < cur_indent:
                break
            if ind > cur_indent:
                # 容错跳过异常多余缩进
                idx += 1
                continue
            if txt.startswith("- "):
                break
            if ":" not in txt:
                idx += 1
                continue
            k, _, v = txt.partition(":")
            key = k.strip().strip('"').strip("'")
            val_raw = v.strip()
            if val_raw in ("|", ">", "|-", ">-", "|+", ">+"):
                # 简单折叠为单行字符串
                idx += 1
                collected: List[str] = []
                while idx < len(tokens) and tokens[idx][0] > ind:
                    collected.append(tokens[idx][1])
                    idx += 1
                obj[key] = ("\n" if val_raw.startswith("|") else " ").join(collected)
            elif val_raw:
                obj[key] = _parse_yaml_scalar(val_raw)
                idx += 1
            else:
                idx += 1
                if idx < len(tokens) and tokens[idx][0] > ind:
                    sub, idx = _parse_block(idx, ind + 1)
                    obj[key] = sub
                else:
                    obj[key] = {}
        return obj, idx

    data, _ = _parse_block(0, 0)
    if not isinstance(data, dict):
        raise ValueError("SKILL.md 的 YAML frontmatter 必须是键值对结构")
    return data, body


def _clamp_size_val(val: Any, default: Any, lo: int, hi: int, allow_auto: bool) -> Any:
    if val is None or val == "":
        return default
    if allow_auto and isinstance(val, str) and val.strip().lower() == "auto":
        return "auto"
    try:
        n = int(round(float(val)))
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def _normalize_permissions(raw: Any) -> List[str]:
    if not isinstance(raw, list) or not raw:
        return list(PLUGIN_DEFAULT_PERMISSIONS)
    out: List[str] = []
    for item in raw:
        p = str(item or "").strip()
        if p in PLUGIN_PERMISSIONS and p not in out:
            out.append(p)
    return out or list(PLUGIN_DEFAULT_PERMISSIONS)


def _normalize_default_position(raw: Any) -> Dict[str, Any]:
    pos = raw if isinstance(raw, dict) else {}
    anchor = str(pos.get("anchor") or "bottom-right").strip().lower()
    if anchor not in PLUGIN_ANCHORS:
        anchor = "bottom-right"
    try:
        ox = int(pos.get("offsetX", pos.get("offset_x", 18)))
    except (TypeError, ValueError):
        ox = 18
    try:
        oy = int(pos.get("offsetY", pos.get("offset_y", 20)))
    except (TypeError, ValueError):
        oy = 20
    return {
        "anchor": anchor,
        "offsetX": max(0, min(400, ox)),
        "offsetY": max(0, min(400, oy)),
    }


def parse_plugin_manifest(plugin_dir: Path) -> Dict[str, Any]:
    """解析并校验插件目录：推荐使用 manifest.json（简洁标准 JSON 配置），同时兼容仅含 SKILL.md 的包。"""
    mf: Dict[str, Any] = {}
    mf_path = plugin_dir / "manifest.json"
    if mf_path.is_file():
        try:
            loaded = json.loads(mf_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                mf = loaded
        except Exception as e:
            raise ValueError(f"manifest.json 格式错误：{e}")

    fm: Dict[str, Any] = {}
    skill_body = ""
    skill_path = plugin_dir / "SKILL.md"
    if skill_path.is_file():
        try:
            skill_text = skill_path.read_text(encoding="utf-8")
            fm, skill_body = parse_skill_frontmatter(skill_text)
        except Exception as e:
            if not mf:
                raise ValueError(f"SKILL.md frontmatter 解析失败：{e}")

    if not mf and not fm:
        raise ValueError("插件包缺少 manifest.json 配置文件")

    meta = fm.get("metadata") if isinstance(fm.get("metadata"), dict) else {}
    mp = meta.get("mimo-plugin") if isinstance(meta.get("mimo-plugin"), dict) else {}

    # manifest.json 优先，缺省时回落到 SKILL.md 的 metadata.mimo-plugin 与顶层 frontmatter
    def _pick(key: str, default: Any = None) -> Any:
        if key in mf and mf[key] not in (None, ""):
            return mf[key]
        if key in mp and mp[key] not in (None, ""):
            return mp[key]
        if key in fm and fm[key] not in (None, ""):
            return fm[key]
        return default

    pid = str(mf.get("name") or mf.get("id") or fm.get("name") or "").strip().lower()
    if not pid or not PLUGIN_ID_RE.match(pid):
        raise ValueError(
            f"插件 name 无效（收到「{pid}」）：必须为 2–64 位小写字母/数字/短横线，如 cost-trend-curve"
        )

    description = str(mf.get("description") or fm.get("description") or "").strip()
    if not description:
        raise ValueError("manifest.json 缺少 description 描述字段")

    version = str(_pick("version", "1.0.0")).strip()[:32] or "1.0.0"
    author = str(_pick("author", "")).strip()[:80]
    license_str = str(mf.get("license") or fm.get("license") or "").strip()[:40]
    display_name = str(_pick("display_name", _pick("title", pid))).strip()[:60] or pid
    icon = str(_pick("icon", "🧩")).strip()[:16] or "🧩"

    mode = str(_pick("mode", "capsule")).strip().lower()
    if mode not in PLUGIN_MODES:
        mode = "capsule"

    entry = str(_pick("entry", "index.html")).strip().replace("\\", "/")
    if not entry or entry.startswith("/") or ".." in entry.split("/") or ":" in entry:
        raise ValueError(f"插件 entry 路径非法：{entry}")
    entry_file = (plugin_dir / entry).resolve()
    if not str(entry_file).startswith(str(plugin_dir.resolve())) or not entry_file.is_file():
        raise ValueError(f"找不到插件入口文件：{entry}")

    raw_size = _pick("size", {})
    if not isinstance(raw_size, dict):
        raw_size = {}
    default_w = "auto" if mode in ("capsule", "orb") else 320
    default_h = "auto" if mode == "capsule" else (64 if mode == "orb" else 200)
    size = {
        "width": _clamp_size_val(raw_size.get("width"), default_w, 44, 900, allow_auto=(mode != "window")),
        "height": _clamp_size_val(raw_size.get("height"), default_h, 32, 720, allow_auto=(mode == "capsule")),
    }

    raw_exp = _pick("expanded_size", None)
    expanded_size: Optional[Dict[str, int]] = None
    if isinstance(raw_exp, dict) and raw_exp.get("width") and raw_exp.get("height"):
        ew = _clamp_size_val(raw_exp.get("width"), 380, 220, 900, allow_auto=False)
        eh = _clamp_size_val(raw_exp.get("height"), 240, 120, 720, allow_auto=False)
        if isinstance(ew, int) and isinstance(eh, int):
            expanded_size = {"width": ew, "height": eh}

    # 收起尺寸：窗口类插件的迷你态（如预算卡片收成小圆环）
    raw_col = _pick("collapsed_size", None)
    collapsed_size: Optional[Dict[str, int]] = None
    if isinstance(raw_col, dict) and raw_col.get("width") and raw_col.get("height"):
        cw = _clamp_size_val(raw_col.get("width"), 88, 44, 900, allow_auto=False)
        ch = _clamp_size_val(raw_col.get("height"), cw if isinstance(cw, int) else 88, 32, 720, allow_auto=False)
        if isinstance(cw, int) and isinstance(ch, int):
            collapsed_size = {"width": cw, "height": ch}

    permissions = _normalize_permissions(_pick("permissions", None))
    default_position = _normalize_default_position(_pick("default_position", None))
    expand_on_click = bool(_pick("expand_on_click", False)) and expanded_size is not None
    collapse_anchor = str(_pick("collapse_anchor", "restore")).strip().lower()
    if collapse_anchor not in ("pointer", "corner", "restore"):
        collapse_anchor = "pointer"
    try:
        refresh_interval = int(_pick("refresh_interval", 15))
    except (TypeError, ValueError):
        refresh_interval = 15
    refresh_interval = max(5, min(3600, refresh_interval))

    # 统计包内文件列表与热重载签名（源文件修改后自动触发重载）
    root_res = plugin_dir.resolve()
    files: List[str] = []
    total_bytes = 0
    sig_h = hashlib.sha1()
    for p in sorted(plugin_dir.rglob("*")):
        if p.is_file():
            rel = p.relative_to(plugin_dir).as_posix()
            files.append(rel)
            try:
                st_info = p.stat()
                total_bytes += st_info.st_size
                sig_h.update(f"{rel}:{st_info.st_mtime_ns}:{st_info.st_size}\n".encode("utf-8"))
            except OSError:
                pass

    return {
        "id": pid,
        "name": pid,
        "display_name": display_name,
        "description": description,
        "version": version,
        "author": author,
        "license": license_str,
        "icon": icon,
        "mode": mode,
        "entry": entry,
        "size": size,
        "expanded_size": expanded_size,
        "collapsed_size": collapsed_size,
        "expand_on_click": expand_on_click,
        "collapse_anchor": collapse_anchor,
        "default_position": default_position,
        "refresh_interval": refresh_interval,
        "permissions": permissions,
        "bundle_sig": sig_h.hexdigest()[:12],
        "has_manifest_json": mf_path.is_file(),
        "has_skill_md": skill_path.is_file(),
        "skill_body": skill_body[:20000],
        "file_count": len(files),
        "files": files[:100],
        "total_bytes": total_bytes,
        "dir": str(root_res),
    }


def _default_runtime_state(manifest: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "enabled": True,
        "visible": True,
        "collapsed": True,
        "pinned": False,
        "z_index": 10,
        "position": None,  # None = 使用 default_position 自动避让摆放
        "settings": {},
        "installed_at": int(time.time() * 1000),
        "updated_at": int(time.time() * 1000),
    }


def _safe_resolve_plugin_file(plugin_id: str, rel_path: str) -> Optional[Path]:
    if not PLUGIN_ID_RE.match(plugin_id):
        return None
    plugin_dir = (PLUGINS_INSTALLED_DIR / plugin_id).resolve()
    if not plugin_dir.is_dir():
        return None
    rel_clean = urllib.parse.unquote(rel_path or "").replace("\\", "/").lstrip("/")
    if not rel_clean or "\x00" in rel_clean:
        return None
    parts = [p for p in rel_clean.split("/") if p and p != "."]
    if not parts or any(p == ".." or p.startswith(".") or ":" in p for p in parts):
        return None
    target = (plugin_dir / Path(*parts)).resolve()
    try:
        target.relative_to(plugin_dir)
    except ValueError:
        return None
    if not target.is_file():
        return None
    return target


def _bundle_plugin_html(plugin_id: str, manifest: Dict[str, Any]) -> str:
    """把入口 HTML 与本地相对 CSS/JS/小图片打包成可直接放进 sandbox iframe 的自包含 HTML。"""
    plugin_dir = (PLUGINS_INSTALLED_DIR / plugin_id).resolve()
    entry_path = (plugin_dir / manifest["entry"]).resolve()
    html = entry_path.read_text(encoding="utf-8", errors="replace")
    entry_dir = entry_path.parent

    def _resolve_local_ref(ref: str) -> Optional[Path]:
        ref_clean = ref.strip().split("?", 1)[0].split("#", 1)[0]
        if not ref_clean or ref_clean.startswith(("http://", "https://", "//", "data:", "blob:", "/")):
            return None
        joined = (entry_dir / ref_clean).resolve()
        try:
            joined.relative_to(plugin_dir)
        except ValueError:
            return None
        return joined if joined.is_file() else None

    # 1. 内联本地相对 <link rel="stylesheet" href="...">
    link_re = re.compile(
        r'<link\b[^>]*rel=["\']stylesheet["\'][^>]*href=["\']([^"\']+)["\'][^>]*/?>|'
        r'<link\b[^>]*href=["\']([^"\']+)["\'][^>]*rel=["\']stylesheet["\'][^>]*/?>',
        re.IGNORECASE,
    )

    def _replace_link(m: re.Match) -> str:
        href = m.group(1) or m.group(2) or ""
        local = _resolve_local_ref(href)
        if not local:
            return m.group(0)
        css_text = local.read_text(encoding="utf-8", errors="replace")
        rel_label = local.relative_to(plugin_dir).as_posix()
        return f'<style data-plugin-src="{rel_label}">\n{css_text}\n</style>'

    html = link_re.sub(_replace_link, html)

    # 2. 内联本地相对 <script src="..."></script>
    script_re = re.compile(
        r'<script\b([^>]*)src=["\']([^"\']+)["\']([^>]*)>\s*</script>',
        re.IGNORECASE,
    )

    def _replace_script(m: re.Match) -> str:
        before, src, after = m.group(1), m.group(2), m.group(3)
        local = _resolve_local_ref(src)
        if not local:
            return m.group(0)
        js_text = local.read_text(encoding="utf-8", errors="replace")
        rel_label = local.relative_to(plugin_dir).as_posix()
        attrs = f"{before}{after}"
        type_m = re.search(r'type=["\']([^"\']+)["\']', attrs, re.IGNORECASE)
        type_attr = f' type="{type_m.group(1)}"' if type_m else ""
        return f'<script{type_attr} data-plugin-src="{rel_label}">\n{js_text}\n</script>'

    html = script_re.sub(_replace_script, html)

    # 3. 相对路径图片（<= 256KB）内联为 data URI，其余改写为 /plugin-assets/<id>/...
    img_re = re.compile(r'(<img\b[^>]*\bsrc=["\'])([^"\']+)(["\'])', re.IGNORECASE)

    def _replace_img(m: re.Match) -> str:
        prefix, src, suffix = m.group(1), m.group(2), m.group(3)
        local = _resolve_local_ref(src)
        if not local:
            return m.group(0)
        data = local.read_bytes()
        mime = MIME.get(local.suffix.lower()) or mimetypes.guess_type(local.name)[0] or "application/octet-stream"
        if len(data) <= 256 * 1024 and mime.startswith("image/"):
            b64 = base64.b64encode(data).decode("ascii")
            return f"{prefix}data:{mime};base64,{b64}{suffix}"
        rel_posix = local.relative_to(plugin_dir).as_posix()
        quoted = "/".join(urllib.parse.quote(seg) for seg in rel_posix.split("/"))
        return f"{prefix}/plugin-assets/{plugin_id}/{quoted}{suffix}"

    html = img_re.sub(_replace_img, html)

    # 4. 注入运行时桥 script + base href
    base_tag = f'<base href="/plugin-assets/{plugin_id}/">'
    sdk_tag = '<script src="/js/plugin-sdk.js"></script>'
    inject = f"{base_tag}\n{sdk_tag}"

    head_m = re.search(r"<head\b[^>]*>", html, re.IGNORECASE)
    if head_m:
        pos = head_m.end()
        html = html[:pos] + "\n" + inject + "\n" + html[pos:]
    else:
        html = f'<!DOCTYPE html><html><head><meta charset="utf-8">{inject}</head><body>{html}</body></html>'

    return html


def _sanitize_zip_entries(zf: zipfile.ZipFile) -> List[Tuple[zipfile.ZipInfo, str]]:
    """校验 ZIP 条目安全性（防 Zip-Slip / 符号链接 / 非法后缀 / 炸弹）并自动剥离单层顶层目录。"""
    valid_raw: List[Tuple[zipfile.ZipInfo, str]] = []
    total_uncompressed = 0

    for info in zf.infolist():
        name = info.filename.replace("\\", "/")
        if not name or name.endswith("/"):
            continue
        parts = [p for p in name.split("/") if p and p != "."]
        if not parts:
            continue
        # 忽略 macOS 打包杂物
        if parts[0].lower() == "__macosx" or parts[-1].lower() in PLUGIN_IGNORE_NAMES:
            continue
        # 拒绝路径穿越、绝对路径、盘符、空字节、隐藏文件
        if (
            "\x00" in name
            or name.startswith("/")
            or name.startswith("\\")
            or ":" in parts[0]
            or any(p == ".." for p in parts)
            or any(p.startswith(".") for p in parts)
        ):
            raise ValueError(f"插件压缩包包含不安全路径：{info.filename}")
        # 拒绝符号链接
        unix_mode = (info.external_attr >> 16) & 0o170000
        if unix_mode == 0o120000:
            raise ValueError(f"插件压缩包不允许包含符号链接：{info.filename}")
        ext = Path(parts[-1]).suffix.lower()
        if ext and ext not in PLUGIN_ALLOWED_EXTS:
            raise ValueError(f"插件包含不支持的文件类型（{ext}）：{info.filename}")
        total_uncompressed += int(info.file_size or 0)
        if total_uncompressed > MAX_PLUGIN_UNCOMPRESSED_BYTES:
            raise ValueError("插件解压后总大小超过 20 MB 上限")
        if len(valid_raw) >= MAX_PLUGIN_FILES:
            raise ValueError(f"插件文件数超过上限（最多 {MAX_PLUGIN_FILES} 个）")
        valid_raw.append((info, "/".join(parts)))

    if not valid_raw:
        raise ValueError("压缩包为空")

    # 检测是否所有文件都在同一个顶层目录里（如 cost-trend-curve/SKILL.md）
    top_dirs = {rel.split("/", 1)[0] for _, rel in valid_raw if "/" in rel}
    has_root_files = any("/" not in rel for _, rel in valid_raw)
    if not has_root_files and len(top_dirs) == 1:
        prefix = next(iter(top_dirs)) + "/"
        valid_raw = [(info, rel[len(prefix) :]) for info, rel in valid_raw]

    if not any(rel in ("manifest.json", "SKILL.md") for _, rel in valid_raw):
        raise ValueError("插件压缩包根目录缺少 manifest.json 配置文件")

    return valid_raw


def _install_from_dir(src_dir: Path, overwrite: bool = False, source: str = "zip") -> Tuple[Dict[str, Any], bool]:
    """校验临时插件目录并原子安装到 plugins/installed/<id>。返回 (plugin_payload, created_new)。"""
    manifest = parse_plugin_manifest(src_dir)
    pid = manifest["id"]

    with _PLUGIN_LOCK:
        _ensure_plugin_dirs()
        reg = _read_registry()
        existing_dir = PLUGINS_INSTALLED_DIR / pid
        exists = existing_dir.exists() or pid in reg["plugins"]
        if exists and not overwrite:
            raise FileExistsError(f"插件「{manifest['display_name']}」（{pid}）已存在")

        installed_count = len([p for p in PLUGINS_INSTALLED_DIR.iterdir() if p.is_dir()])
        if not exists and installed_count >= MAX_PLUGIN_COUNT:
            raise ValueError(f"已安装插件数达到上限（{MAX_PLUGIN_COUNT} 个），请先卸载部分插件")

        dest = PLUGINS_INSTALLED_DIR / pid
        if dest.exists():
            shutil.rmtree(dest)
        shutil.copytree(src_dir, dest)

        prev_state = reg["plugins"].get(pid) if isinstance(reg["plugins"].get(pid), dict) else None
        state = prev_state if prev_state else _default_runtime_state(manifest)
        state["source"] = source
        state["updated_at"] = int(time.time() * 1000)
        reg["plugins"][pid] = state
        _write_registry(reg)

    return _merge_plugin_payload(pid, manifest, state), (not exists)


def _merge_plugin_payload(pid: str, manifest: Dict[str, Any], state: Dict[str, Any]) -> Dict[str, Any]:
    merged = dict(manifest)
    merged["state"] = {
        "enabled": bool(state.get("enabled", True)),
        "visible": bool(state.get("visible", True)),
        "collapsed": bool(state.get("collapsed", True)),
        "pinned": bool(state.get("pinned", False)),
        "z_index": int(state.get("z_index", 10)),
        "position": state.get("position") if isinstance(state.get("position"), dict) else None,
        "settings": state.get("settings") if isinstance(state.get("settings"), dict) else {},
        "source": str(state.get("source", "zip")),
        "installed_at": int(state.get("installed_at", 0)),
        "updated_at": int(state.get("updated_at", 0)),
    }
    return merged


def import_plugin_zip(
    raw_bytes: bytes, filename: str = "", overwrite: bool = False
) -> Tuple[Dict[str, Any], bool]:
    if not raw_bytes:
        raise ValueError("上传的插件压缩包为空")
    if len(raw_bytes) > MAX_PLUGIN_ZIP_BYTES:
        raise ValueError("插件压缩包超过 10 MB 上限")

    _ensure_plugin_dirs()
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw_bytes))
    except zipfile.BadZipFile:
        raise ValueError("不是有效的 ZIP 压缩包文件")

    with zf:
        entries = _sanitize_zip_entries(zf)
        tmp_dir = Path(tempfile.mkdtemp(prefix=".import_", dir=str(PLUGINS_ROOT)))
        try:
            for info, rel in entries:
                out_path = (tmp_dir / Path(*rel.split("/"))).resolve()
                try:
                    out_path.relative_to(tmp_dir.resolve())
                except ValueError:
                    raise ValueError(f"解压目标越界：{rel}")
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(zf.read(info))
            return _install_from_dir(tmp_dir, overwrite=overwrite, source="zip")
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)


def _plugin_order_key(pid: str) -> Tuple[int, str]:
    try:
        return (BUILTIN_PLUGIN_ORDER.index(pid), pid)
    except ValueError:
        return (len(BUILTIN_PLUGIN_ORDER), pid)


def list_installed_plugins() -> List[Dict[str, Any]]:
    with _PLUGIN_LOCK:
        _ensure_plugin_dirs()
        reg = _read_registry()
        items: List[Dict[str, Any]] = []
        dirs = sorted(
            (p for p in PLUGINS_INSTALLED_DIR.iterdir() if p.is_dir() and not p.name.startswith(".")),
            key=lambda p: _plugin_order_key(p.name),
        )
        for child in dirs:
            try:
                manifest = parse_plugin_manifest(child)
            except Exception as e:
                items.append(
                    {
                        "id": child.name,
                        "name": child.name,
                        "display_name": child.name,
                        "description": f"插件解析异常：{e}",
                        "version": "0.0.0",
                        "author": "",
                        "icon": "⚠️",
                        "mode": "window",
                        "entry": "index.html",
                        "size": {"width": 300, "height": 160},
                        "expanded_size": None,
                        "expand_on_click": False,
                        "default_position": _normalize_default_position(None),
                        "permissions": [],
                        "error": str(e),
                        "state": reg["plugins"].get(child.name) or _default_runtime_state({"id": child.name}),
                    }
                )
                continue
            pid = manifest["id"]
            st = reg["plugins"].get(pid)
            if not isinstance(st, dict):
                st = _default_runtime_state(manifest)
                reg["plugins"][pid] = st
                _write_registry(reg)
            items.append(_merge_plugin_payload(pid, manifest, st))
        return items


def get_plugin_detail(plugin_id: str) -> Optional[Dict[str, Any]]:
    if not PLUGIN_ID_RE.match(plugin_id):
        return None
    pdir = PLUGINS_INSTALLED_DIR / plugin_id
    if not pdir.is_dir():
        return None
    manifest = parse_plugin_manifest(pdir)
    with _PLUGIN_LOCK:
        reg = _read_registry()
        st = reg["plugins"].get(plugin_id) or _default_runtime_state(manifest)
    return _merge_plugin_payload(plugin_id, manifest, st)


def update_plugin_state(plugin_id: str, patch: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if not PLUGIN_ID_RE.match(plugin_id):
        return None
    pdir = PLUGINS_INSTALLED_DIR / plugin_id
    if not pdir.is_dir():
        return None
    manifest = parse_plugin_manifest(pdir)
    with _PLUGIN_LOCK:
        reg = _read_registry()
        st = reg["plugins"].get(plugin_id)
        if not isinstance(st, dict):
            st = _default_runtime_state(manifest)
            reg["plugins"][plugin_id] = st
        for bool_k in ("enabled", "visible", "collapsed", "pinned"):
            if bool_k in patch:
                st[bool_k] = bool(patch[bool_k])
        if "z_index" in patch:
            try:
                st["z_index"] = max(1, min(9999, int(patch["z_index"])))
            except (TypeError, ValueError):
                pass
        if "position" in patch:
            pos = patch["position"]
            if pos is None:
                st["position"] = None
            elif isinstance(pos, dict):
                clean_pos: Dict[str, Any] = {}
                for k in ("x", "y", "right", "bottom"):
                    if k in pos:
                        try:
                            clean_pos[k] = round(float(pos[k]), 1)
                        except (TypeError, ValueError):
                            pass
                if clean_pos:
                    st["position"] = clean_pos
        if "settings" in patch and isinstance(patch["settings"], dict):
            st["settings"] = patch["settings"]
        st["updated_at"] = int(time.time() * 1000)
        _write_registry(reg)
        return _merge_plugin_payload(plugin_id, manifest, st)


def uninstall_plugin(plugin_id: str) -> bool:
    if not PLUGIN_ID_RE.match(plugin_id):
        return False
    pdir = PLUGINS_INSTALLED_DIR / plugin_id
    sfile = PLUGINS_STORAGE_DIR / f"{plugin_id}.json"
    if not pdir.exists():
        return False
    with _PLUGIN_LOCK:
        if pdir.exists():
            shutil.rmtree(pdir)
        if sfile.exists():
            try:
                sfile.unlink()
            except OSError:
                pass
        reg = _read_registry()
        reg["plugins"].pop(plugin_id, None)
        _write_registry(reg)
    return True


def plugin_storage_op(plugin_id: str, permissions: List[str], action: str, key: Any = None, value: Any = None) -> Dict[str, Any]:
    if not PLUGIN_ID_RE.match(plugin_id) or not (PLUGINS_INSTALLED_DIR / plugin_id).is_dir():
        return {"ok": False, "error": "插件不存在"}
    _ensure_plugin_dirs()
    sfile = PLUGINS_STORAGE_DIR / f"{plugin_id}.json"

    def _load() -> Dict[str, Any]:
        if not sfile.is_file():
            return {}
        try:
            d = json.loads(sfile.read_text(encoding="utf-8"))
            return d if isinstance(d, dict) else {}
        except Exception:
            return {}

    def _save(data: Dict[str, Any]) -> None:
        tmp = sfile.with_name(sfile.name + ".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, sfile)

    if action in ("get", "all") and "storage:read" not in permissions:
        return {"ok": False, "error": "missing permission: storage:read"}
    if action in ("set", "delete", "clear") and "storage:write" not in permissions:
        return {"ok": False, "error": "missing permission: storage:write"}

    with _PLUGIN_LOCK:
        store = _load()
        if action == "all":
            return {"ok": True, "data": store}
        if action == "get":
            k = str(key or "")
            return {"ok": True, "value": store.get(k, value)}
        if action == "set":
            k = str(key or "").strip()
            if not k or len(k) > 80:
                return {"ok": False, "error": "非法存储键名"}
            if k not in store and len(store) >= MAX_STORAGE_KEYS:
                return {"ok": False, "error": "存储键数量达到上限"}
            encoded = json.dumps(value, ensure_ascii=False).encode("utf-8")
            if len(encoded) > MAX_STORAGE_VALUE_BYTES:
                return {"ok": False, "error": "存储值过大（上限 64KB）"}
            store[k] = value
            _save(store)
            return {"ok": True}
        if action == "delete":
            k = str(key or "")
            store.pop(k, None)
            _save(store)
            return {"ok": True}
        if action == "clear":
            _save({})
            return {"ok": True}
        return {"ok": False, "error": "不支持的存储操作"}


def export_plugin_dir_to_zip(dir_path: Path) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for p in sorted(dir_path.rglob("*")):
            if not p.is_file():
                continue
            if p.name.startswith("."):
                continue
            rel = p.relative_to(dir_path).as_posix()
            zf.write(p, arcname=f"{dir_path.name}/{rel}")
    return buf.getvalue()


def list_example_plugins() -> List[Dict[str, Any]]:
    if not PLUGIN_EXAMPLES_DIR.is_dir():
        return []
    installed_ids = {p["id"] for p in list_installed_plugins()}
    out: List[Dict[str, Any]] = []
    dirs = sorted(
        (p for p in PLUGIN_EXAMPLES_DIR.iterdir() if p.is_dir() and not p.name.startswith(".")),
        key=lambda p: _plugin_order_key(p.name),
    )
    for child in dirs:
        try:
            mf = parse_plugin_manifest(child)
        except Exception:
            continue
        mf["installed"] = mf["id"] in installed_ids
        out.append(mf)
    return out


def get_plugin_skill_doc() -> Dict[str, Any]:
    if not PLUGIN_SKILL_PATH.is_file():
        return {"ok": False, "error": "未找到内置 SKILL.md 规范文件"}
    text = PLUGIN_SKILL_PATH.read_text(encoding="utf-8")
    meta: Dict[str, Any] = {}
    body = text
    try:
        meta, body = parse_skill_frontmatter(text)
    except Exception:
        pass
    return {
        "ok": True,
        "name": str(meta.get("name") or "mimo-token-plugin"),
        "description": str(meta.get("description") or ""),
        "content": text,
        "updated_at": int(PLUGIN_SKILL_PATH.stat().st_mtime * 1000),
    }


def _parse_multipart_upload(content_type: str, raw_body: bytes) -> Tuple[bytes, Dict[str, str]]:
    """纯标准库解析 multipart/form-data，提取 zip 文件与文本字段。"""
    m = re.search(r'boundary=(?:"([^"]+)"|([^\s;]+))', content_type, re.IGNORECASE)
    if not m:
        raise ValueError("multipart/form-data 缺少 boundary")
    boundary = (m.group(1) or m.group(2)).encode("utf-8")
    delim = b"--" + boundary
    chunks = raw_body.split(delim)
    file_bytes = b""
    fields: Dict[str, str] = {}

    for chunk in chunks[1:]:
        if chunk.startswith(b"--"):
            break
        if chunk.startswith(b"\r\n"):
            chunk = chunk[2:]
        if chunk.endswith(b"\r\n"):
            chunk = chunk[:-2]
        sep = chunk.find(b"\r\n\r\n")
        if sep < 0:
            continue
        hdr_raw = chunk[:sep].decode("utf-8", errors="replace")
        payload = chunk[sep + 4 :]
        disp_m = re.search(r'Content-Disposition:[^\r\n]*', hdr_raw, re.IGNORECASE)
        if not disp_m:
            continue
        disp = disp_m.group(0)
        name_m = re.search(r'name="([^"]+)"', disp)
        fname_m = re.search(r'filename="([^"]*)"', disp)
        field_name = name_m.group(1) if name_m else ""
        if fname_m or field_name in ("file", "zip", "plugin"):
            file_bytes = payload
        elif field_name:
            fields[field_name] = payload.decode("utf-8", errors="replace").strip()

    return file_bytes, fields


def plugin_timeseries(qs: Dict[str, str]) -> Dict[str, Any]:
    """供插件调用的高性能时间序列接口：支持按日/周/月/小时与多模型多曲线对比。"""
    metric = (qs.get("metric") or "cost").strip().lower()
    if metric not in PLUGIN_TIMESERIES_METRICS:
        metric = "cost"
    group = (qs.get("group") or "day").strip().lower()
    if group not in PLUGIN_TIMESERIES_GROUPS:
        group = "day"

    days_raw = (qs.get("days") or ("30" if group != "month" else "180")).strip().lower()
    days = range_days(days_raw)  # None = all
    if days is None and days_raw not in ("all", "0", "*"):
        days = 30

    fill = (qs.get("fill", "1")).strip() not in ("0", "false", "no")
    try:
        limit = int(qs.get("limit", "8"))
    except ValueError:
        limit = 8
    limit = max(0, min(50, limit))

    model_filter_raw = (qs.get("models") or "").strip()
    wanted_models = [x.strip() for x in model_filter_raw.split(",") if x.strip()] if model_filter_raw else []

    start_date_s = (qs.get("start_date") or "").strip()
    end_date_s = (qs.get("end_date") or "").strip()
    now = datetime.now()

    # 确定起止时间窗口
    end_dt = now
    if end_date_s:
        try:
            end_dt = datetime.strptime(end_date_s, "%Y-%m-%d").replace(hour=23, minute=59, second=59)
        except ValueError:
            pass
    end_ms = int(end_dt.timestamp() * 1000) + 1000

    if start_date_s:
        try:
            start_dt = datetime.strptime(start_date_s, "%Y-%m-%d")
            since_ms = int(start_dt.timestamp() * 1000)
        except ValueError:
            since_ms = int((now - timedelta(days=days or 30)).timestamp() * 1000)
    elif days is None:
        since_ms = 0
    elif days_raw in ("today", "1") and group == "hour":
        start_dt = now.replace(hour=0, minute=0, second=0, microsecond=0)
        since_ms = int(start_dt.timestamp() * 1000)
    else:
        start_dt = (now - timedelta(days=max(1, days) - 1)).replace(hour=0, minute=0, second=0, microsecond=0)
        since_ms = int(start_dt.timestamp() * 1000)

    cache_key = f"pts:{metric}:{group}:{days_raw}:{limit}:{int(fill)}:{model_filter_raw}:{start_date_s}:{end_date_s}"
    hit = cache_get(cache_key)
    if hit is not None:
        return hit

    load_prices()
    all_items = load_full_items()
    filtered = [
        it
        for it in all_items
        if (since_ms <= 0 or it["time"] >= since_ms) and it["time"] < end_ms
    ]

    # 构建桶键函数
    def _bucket_of(dt: datetime) -> Tuple[str, str]:
        if group == "hour":
            return f"{dt.hour:02d}", f"{dt.hour:02d}:00"
        if group == "day":
            return dt.strftime("%Y-%m-%d"), dt.strftime("%m-%d")
        if group == "week":
            mon = dt - timedelta(days=dt.weekday())
            sun = mon + timedelta(days=6)
            return mon.strftime("%Y-%m-%d"), f"{mon.month}/{mon.day:02d}–{sun.month}/{sun.day:02d}"
        # month
        return dt.strftime("%Y-%m"), f"{dt.year % 100:02d}/{dt.month:02d}"

    def _new_slot() -> Dict[str, Any]:
        return {
            "tokens": 0,
            "turns": 0,
            "input": 0,
            "output": 0,
            "reasoning": 0,
            "cache_read": 0,
            "cache_write": 0,
            "cost": 0.0,
            "priced_n": 0,
            "tps_vals": [],
            "ttft_vals": [],
        }

    def _acc(slot: Dict[str, Any], it: Dict[str, Any]) -> None:
        slot["tokens"] += it["total"]
        slot["turns"] += 1
        slot["input"] += it["input"]
        slot["output"] += it["output"]
        slot["reasoning"] += it["reasoning"]
        slot["cache_read"] += it["cache_read"]
        slot["cache_write"] += it["cache_write"]
        slot["cost"] += it.get("cost") or 0.0
        if it.get("priced"):
            slot["priced_n"] += 1
        bump_speed(slot, it)

    def _extract(slot: Dict[str, Any], m: str) -> Optional[float]:
        if m == "cost":
            return round(slot["cost"], 6)
        if m == "tokens":
            return float(slot["tokens"])
        if m == "turns":
            return float(slot["turns"])
        if m == "input":
            return float(slot["input"])
        if m == "output":
            return float(slot["output"] + slot["reasoning"])
        if m == "reasoning":
            return float(slot["reasoning"])
        if m == "cache_read":
            return float(slot["cache_read"])
        if m == "cache_write":
            return float(slot["cache_write"])
        if m == "tps":
            med = _median(slot["tps_vals"])
            return round(med, 1) if med is not None else None
        if m == "ttft_ms":
            med = _median(slot["ttft_vals"])
            return round(med) if med is not None else None
        return 0.0

    def _fmt_metric(val: Optional[float], m: str, priced: bool = True) -> str:
        if val is None:
            return "—"
        if m == "cost":
            return format_money(val) if (priced or val > 0) else "—"
        if m in ("tps",):
            return f"{val:.1f} tok/s"
        if m == "ttft_ms":
            return f"{int(round(val))}ms" if val < 1000 else f"{val / 1000:.1f}s"
        return format_token_lx(val)

    # 构建桶骨架（补零）
    bucket_keys: List[Tuple[str, str]] = []
    bucket_totals: Dict[str, Dict[str, Any]] = {}
    bucket_models: Dict[str, Dict[str, Dict[str, Any]]] = defaultdict(dict)

    if group == "hour":
        for h in range(24):
            k, lbl = f"{h:02d}", f"{h:02d}:00"
            bucket_keys.append((k, lbl))
            bucket_totals[k] = _new_slot()
    elif fill:
        ref_end = end_dt
        if since_ms > 0:
            ref_start = datetime.fromtimestamp(since_ms / 1000)
        elif all_items:
            ref_start = datetime.fromtimestamp(all_items[0]["time"] / 1000)
        else:
            ref_start = ref_end - timedelta(days=6)
        # 防止跨度失控
        if group == "day":
            span = min(730, max(1, (ref_end.date() - ref_start.date()).days + 1))
            s0 = ref_end - timedelta(days=span - 1)
            for i in range(span):
                d = s0 + timedelta(days=i)
                k, lbl = _bucket_of(d)
                bucket_keys.append((k, lbl))
                bucket_totals[k] = _new_slot()
        elif group == "week":
            cur = ref_start - timedelta(days=ref_start.weekday())
            end_mon = ref_end - timedelta(days=ref_end.weekday())
            steps = 0
            while cur <= end_mon and steps < 260:
                k, lbl = _bucket_of(cur)
                bucket_keys.append((k, lbl))
                bucket_totals[k] = _new_slot()
                cur += timedelta(days=7)
                steps += 1
        elif group == "month":
            y, m = ref_start.year, ref_start.month
            steps = 0
            while (y, m) <= (ref_end.year, ref_end.month) and steps < 120:
                k, lbl = _bucket_of(datetime(y, m, 1))
                bucket_keys.append((k, lbl))
                bucket_totals[k] = _new_slot()
                m += 1
                if m > 12:
                    m = 1
                    y += 1
                steps += 1

    model_totals: Dict[str, Dict[str, Any]] = {}
    for it in filtered:
        dt = datetime.fromtimestamp(it["time"] / 1000)
        k, lbl = _bucket_of(dt)
        if k not in bucket_totals:
            bucket_keys.append((k, lbl))
            bucket_totals[k] = _new_slot()
        _acc(bucket_totals[k], it)
        mid = it["model"] or "unknown"
        mslot = bucket_models[k].setdefault(mid, _new_slot())
        _acc(mslot, it)
        mtot = model_totals.setdefault(mid, _new_slot())
        _acc(mtot, it)

    bucket_keys.sort(key=lambda x: x[0])

    # 模型候选清单（按所选指标降序）
    available_models: List[Dict[str, Any]] = []
    for mid, st in model_totals.items():
        pr = price_for("", mid)
        available_models.append(
            {
                "model": mid,
                "metric_total": _extract(st, metric) or 0.0,
                "metric_fmt": _fmt_metric(_extract(st, metric), metric, bool(st["priced_n"])),
                "cost": round(st["cost"], 6),
                "cost_fmt": format_money(st["cost"]),
                "tokens": st["tokens"],
                "tokens_fmt": format_token_lx(st["tokens"]),
                "turns": st["turns"],
                "priced": pr is not None,
                "unit_price": {
                    "input": pr["input"],
                    "output": pr["output"],
                    "cache_read": pr["cache_read"],
                    "cache_write": pr["cache_write"],
                }
                if pr
                else None,
            }
        )
    available_models.sort(key=lambda x: (-(x["metric_total"] or 0.0), -x["tokens"]))

    # 确定返回的多模型序列
    if wanted_models:
        avail_map = {m["model"].lower(): m["model"] for m in available_models}
        selected_models = [avail_map.get(w.lower(), w) for w in wanted_models]
    elif limit == 0:
        selected_models = [m["model"] for m in available_models]
    else:
        selected_models = [m["model"] for m in available_models[:limit]]

    # 序列化 buckets
    buckets_out: List[Dict[str, Any]] = []
    for k, lbl in bucket_keys:
        btot = bucket_totals[k]
        bmodels: Dict[str, Any] = {}
        for mid, ms in bucket_models[k].items():
            if wanted_models and mid not in selected_models:
                continue
            bmodels[mid] = {
                metric: _extract(ms, metric),
                "cost": round(ms["cost"], 6),
                "cost_fmt": format_money(ms["cost"]),
                "tokens": ms["tokens"],
                "turns": ms["turns"],
                "priced": bool(ms["priced_n"]),
            }
        mv = _extract(btot, metric)
        buckets_out.append(
            {
                "key": k,
                "label": lbl,
                "value": mv,
                "value_fmt": _fmt_metric(mv, metric, bool(btot["priced_n"])),
                "cost": round(btot["cost"], 6),
                "cost_fmt": format_money(btot["cost"]),
                "tokens": btot["tokens"],
                "tokens_fmt": format_token_lx(btot["tokens"]),
                "turns": btot["turns"],
                "priced": bool(btot["priced_n"]),
                "models": bmodels,
            }
        )

    grand = _new_slot()
    for btot in bucket_totals.values():
        grand["tokens"] += btot["tokens"]
        grand["turns"] += btot["turns"]
        grand["input"] += btot["input"]
        grand["output"] += btot["output"]
        grand["reasoning"] += btot["reasoning"]
        grand["cache_read"] += btot["cache_read"]
        grand["cache_write"] += btot["cache_write"]
        grand["cost"] += btot["cost"]
        grand["priced_n"] += btot["priced_n"]
        grand["tps_vals"].extend(btot["tps_vals"])
        grand["ttft_vals"].extend(btot["ttft_vals"])

    grand_val = _extract(grand, metric)

    series_out: List[Dict[str, Any]] = []
    for mid in selected_models:
        mt = model_totals.get(mid) or _new_slot()
        vals = []
        vals_fmt = []
        for b in buckets_out:
            bm = b["models"].get(mid)
            v = bm.get(metric) if bm else (None if metric in ("tps", "ttft_ms") else 0.0)
            vals.append(v)
            vals_fmt.append(_fmt_metric(v, metric, bool(mt["priced_n"])))
        st_val = _extract(mt, metric)
        series_out.append(
            {
                "model": mid,
                "total": st_val,
                "total_fmt": _fmt_metric(st_val, metric, bool(mt["priced_n"])),
                "cost": round(mt["cost"], 6),
                "cost_fmt": format_money(mt["cost"]),
                "tokens": mt["tokens"],
                "tokens_fmt": format_token_lx(mt["tokens"]),
                "turns": mt["turns"],
                "priced": bool(mt["priced_n"]),
                "values": vals,
                "values_fmt": vals_fmt,
            }
        )

    result = {
        "ok": True,
        "metric": metric,
        "group": group,
        "days": days_raw,
        "money": {**money_meta(), "unit": PRICE_UNIT, "configured": len(_PRICE_STATE["entries"])},
        "total": grand_val,
        "total_fmt": _fmt_metric(grand_val, metric, bool(grand["priced_n"])),
        "total_cost": round(grand["cost"], 6),
        "total_cost_fmt": format_money(grand["cost"]),
        "total_tokens": grand["tokens"],
        "total_tokens_fmt": format_token_lx(grand["tokens"]),
        "total_turns": grand["turns"],
        "buckets": buckets_out,
        "series": series_out,
        "available_models": available_models,
        "generated_at": int(time.time() * 1000),
    }
    cache_set(cache_key, result)
    return result


def plugin_model_rank(qs: Dict[str, str]) -> Dict[str, Any]:
    """模型价格雷达专用：复用 aggregate 的缓存，只投影榜单需要的字段。

    整份 overview 有 230–450 KB（含会话表、热力图、按小时分布），
    而雷达只读 by_model + money，切一次区间却要把整包搬进沙箱 iframe，
    所以这里单独给一条几 KB 的瘦接口。
    """
    rk = (qs.get("range") or "7").strip()
    agg = aggregate(rk)
    rows = [
        {
            "model": m.get("model"),
            "cost": m.get("cost", 0),
            "cost_fmt": m.get("cost_fmt", ""),
            "tokens": m.get("tokens", 0),
            "turns": m.get("turns", 0),
            "tps": m.get("tps"),
            "ttft_ms": m.get("ttft_ms"),
            "cache_hit": m.get("cache_hit", 0),
        }
        for m in (agg.get("by_model") or [])
    ]
    return {
        "ok": True,
        "range": agg.get("range") or rk,
        "range_label": agg.get("range_label"),
        "money": agg.get("money"),
        "by_model": rows,
        "generated_at": agg.get("generated_at"),
    }


def plugin_live_speed() -> Dict[str, Any]:
    """实时 / 近期解码速度摘要（按最近活跃请求统计，多项目并发时取各活跃项目均值，并附带今日基线）。"""
    global _LIVE_ITEMS_AT
    load_prices()
    # 增量补新消息（走 id 索引 + 最新 60 条，成本很低），最多 5 秒一次，
    # 否则这份「实时」数据会被 180 秒的整库缓存拖成三分钟前
    now_s = time.time()
    if now_s - _LIVE_ITEMS_AT >= _LIVE_ITEMS_MIN_GAP:
        _LIVE_ITEMS_AT = now_s
        try:
            refresh_items_now()
        except sqlite3.Error:
            pass
    items = load_full_items()
    now_ms = int(time.time() * 1000)
    today_start = int(datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)

    today_items = [it for it in items if it["time"] >= today_start]
    today_tps_vals: List[float] = []
    today_ttft_vals: List[float] = []
    t_in = t_cr = t_cw = 0
    t_tok = 0
    t_cost = 0.0
    today_by_model: Dict[str, List[float]] = defaultdict(list)

    for it in today_items:
        t_in += it["input"]
        t_cr += it["cache_read"]
        t_cw += it["cache_write"]
        t_tok += it["total"]
        t_cost += it.get("cost") or 0.0
        if it.get("tps") is not None:
            today_tps_vals.append(it["tps"])
            today_by_model[it["model"]].append(it["tps"])
        if it.get("ttft_ms") is not None:
            today_ttft_vals.append(it["ttft_ms"])

    today_med_tps = _median(today_tps_vals)
    today_med_ttft = _median(today_ttft_vals)

    # 最近有效速度请求（按时间倒序）
    valid_all = [it for it in reversed(items) if it.get("tps") is not None]
    latest_req = valid_all[0] if valid_all else None

    def _summarize_window(window_items: List[Dict[str, Any]], status: str) -> Dict[str, Any]:
        by_proj: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        for it in window_items:
            by_proj[it.get("project_name") or "(未分配目录)"].append(it)

        projects_out: List[Dict[str, Any]] = []
        proj_medians: List[float] = []
        all_tps: List[float] = []
        all_ttft: List[float] = []
        for pname, pitems in sorted(by_proj.items(), key=lambda kv: -kv[1][0]["time"])[:4]:
            ptps = [x["tps"] for x in pitems if x.get("tps") is not None]
            pttft = [x["ttft_ms"] for x in pitems if x.get("ttft_ms") is not None]
            med = _median(ptps)
            if med is not None:
                proj_medians.append(med)
                all_tps.extend(ptps)
            all_ttft.extend(pttft)
            top_model = pitems[0].get("model") or ""
            projects_out.append(
                {
                    "project": pname,
                    "model": top_model,
                    "tps": round(med, 1) if med is not None else None,
                    "ttft_ms": round(_median(pttft)) if pttft else None,
                    "turns": len(pitems),
                    "age_ms": max(0, now_ms - pitems[0]["time"]),
                }
            )

        if len(proj_medians) == 1:
            live_tps = proj_medians[0]
        elif len(proj_medians) > 1:
            live_tps = sum(proj_medians) / len(proj_medians)
        else:
            live_tps = today_med_tps

        med_ttft = _median(all_ttft) if all_ttft else today_med_ttft
        return {
            "live_tps": round(live_tps, 1) if live_tps is not None else None,
            "live_ttft_ms": round(med_ttft) if med_ttft is not None else None,
            "status": status,  # "live" | "recent" | "idle"
            # 窗口内没有可测速度样本时回退到今日中位，前端据此改标题口径
            "tps_basis": "window" if proj_medians else "today",
            "active_count": len(projects_out),
            "sample_n": len(all_tps),
            "age_ms": max(0, now_ms - window_items[0]["time"]) if window_items else (max(0, now_ms - latest_req["time"]) if latest_req else None),
            "latest_model": window_items[0]["model"] if window_items else (latest_req["model"] if latest_req else ""),
            "projects": projects_out,
        }

    recent_5m = [it for it in valid_all if now_ms - it["time"] <= 5 * 60 * 1000]
    recent_15m = [it for it in valid_all if now_ms - it["time"] <= 15 * 60 * 1000]
    recent_60m = [it for it in valid_all if now_ms - it["time"] <= 60 * 60 * 1000]

    if recent_5m:
        live_info = _summarize_window(recent_5m, "live")
    elif recent_15m:
        live_info = _summarize_window(recent_15m, "recent")
    elif recent_60m:
        live_info = _summarize_window(recent_60m, "idle")
    else:
        live_info = {
            "live_tps": round(today_med_tps, 1) if today_med_tps is not None else (round(latest_req["tps"], 1) if latest_req else None),
            "live_ttft_ms": round(today_med_ttft) if today_med_ttft is not None else (latest_req["ttft_ms"] if latest_req else None),
            "status": "idle",
            "tps_basis": "today",
            "active_count": 0,
            "sample_n": 0,
            "age_ms": max(0, now_ms - latest_req["time"]) if latest_req else None,
            "latest_model": latest_req["model"] if latest_req else "",
            "projects": [],
        }

    fast_models = [
        {"model": mid, "tps": round(_median(vals), 1), "n": len(vals)}
        for mid, vals in today_by_model.items()
        if vals
    ]
    fast_models.sort(key=lambda x: -x["tps"])

    return {
        "ok": True,
        "generated_at": now_ms,
        **live_info,
        "today": {
            "tps": round(today_med_tps, 1) if today_med_tps is not None else None,
            "ttft_ms": round(today_med_ttft) if today_med_ttft is not None else None,
            "speed_n": len(today_tps_vals),
            "turns": len(today_items),
            "tokens": t_tok,
            "tokens_fmt": format_token_lx(t_tok),
            "cache_hit": cache_hit_rate(t_cr, t_cw, t_in),
            "cost": round(t_cost, 6),
            "cost_fmt": format_money(t_cost),
            "money": {**money_meta(), "unit": PRICE_UNIT, "configured": len(_PRICE_STATE["entries"])},
        },
        "top_models": fast_models[:3],
    }


def get_user_quota() -> Dict[str, Any]:
    """通过小米 SSO cookie 查询官方周配额（可选能力）。"""
    import shutil
    import tempfile
    import urllib.error
    import urllib.request

    cookie_path = next((p for p in COOKIE_CANDIDATES if p.exists()), None)
    if not cookie_path:
        return {"ok": False, "reason": "no-cookie-db", "percent": None, "resetDate": None}

    pass_token = user_id = None
    try:
        tmp = tempfile.mktemp(suffix=".db")
        shutil.copy2(str(cookie_path), tmp)
        conn = sqlite3.connect(tmp, timeout=3)
        c = conn.cursor()
        try:
            c.execute("SELECT name, value FROM cookies WHERE name IN ('passToken','userId','cUserId')")
            for name, val in c.fetchall():
                if name == "passToken":
                    pass_token = val
                elif name == "userId":
                    user_id = val
        except Exception:
            pass
        conn.close()
        os.unlink(tmp)
    except Exception:
        return {"ok": False, "reason": "cookie-read-failed", "percent": None, "resetDate": None}

    if not pass_token or not user_id:
        return {"ok": False, "reason": "no-sso", "percent": None, "resetDate": None}

    for url in (
        "https://api.xiaomimimo.com/user/usage",
        "https://api.xiaomimimo.com/v1/user/usage",
    ):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "Cookie": f"passToken={pass_token}; userId={user_id}",
                    "User-Agent": "MiMo Token Stats/1.0",
                    "Accept": "application/json",
                },
            )
            resp = urllib.request.urlopen(req, timeout=6)
            data = json.loads(resp.read().decode())
            if isinstance(data, dict) and data.get("code") == 0:
                d = data.get("data") or {}
                return {
                    "ok": True,
                    "percent": d.get("percent"),
                    "resetDate": d.get("resetDate"),
                    "period": "1 周",
                }
        except urllib.error.HTTPError as e:
            if e.code == 401:
                return {"ok": False, "reason": "auth-expired", "percent": None, "resetDate": None}
        except Exception:
            continue

    return {"ok": False, "reason": "failed", "percent": None, "resetDate": None}


def health_status() -> Dict[str, Any]:
    exists = MIMO_DB_PATH.exists()
    size = MIMO_DB_PATH.stat().st_size if exists else 0
    msg_count = None
    sess_count = None
    err = None
    if exists:
        try:
            conn = open_db()
            try:
                c = conn.cursor()
                c.execute("SELECT COUNT(*) FROM message")
                msg_count = c.fetchone()[0]
                c.execute("SELECT COUNT(*) FROM session")
                sess_count = c.fetchone()[0]
            finally:
                conn.close()
        except Exception as e:
            err = str(e)
    return {
        "ok": exists and err is None,
        "version": VERSION,
        "db_path": str(MIMO_DB_PATH),
        "db_exists": exists,
        "db_size": size,
        "db_size_fmt": format_token_lx(size) if size else "0",
        "messages": msg_count,
        "sessions": sess_count,
        "error": err,
        "time": int(time.time() * 1000),
    }


# ── auth ─────────────────────────────────────────────────────────────────────

def _password_ok(candidate: str) -> bool:
    return hmac.compare_digest(str(candidate or "").encode("utf-8"), AUTH_PASSWORD.encode("utf-8"))


def issue_token() -> str:
    tok = secrets.token_urlsafe(32)
    with _AUTH_LOCK:
        _AUTH_TOKENS.add(tok)
    return tok


def revoke_token(tok: str) -> None:
    with _AUTH_LOCK:
        _AUTH_TOKENS.discard(tok)


def cookie_token(header: str) -> Optional[str]:
    if not header:
        return None
    for part in header.split(";"):
        k, _, v = part.strip().partition("=")
        if k == AUTH_COOKIE and v:
            return v
    return None


LOGIN_PAGE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#f3f5f8" />
  <title>登录 · MiMo Token Statistics</title>
  <script>
    (function () {
      var t = localStorage.getItem("mimo-ts-theme");
      if (!t) t = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
      document.documentElement.setAttribute("data-theme", t);
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "light" ? "#f3f5f8" : "#0b1017");
    })();
  </script>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f3f5f8; --panel: #fff; --ink: #152033; --muted: #667085;
      --line: #e6ebf2; --accent: #ff6a00; --danger: #c0392b;
    }
    [data-theme="dark"] {
      --bg: #0b1017; --panel: #121a24; --ink: #e8eef7; --muted: #8b97a8;
      --line: #1e2a3a; --accent: #ff8a3d; --danger: #ff7b72;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
        "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--ink); padding: 24px;
    }
    .card {
      width: min(380px, 100%); background: var(--panel); border: 1px solid var(--line);
      border-radius: 16px; padding: 28px 24px; box-shadow: 0 10px 40px rgba(15, 23, 42, 0.06);
    }
    .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; }
    .mark {
      width: 36px; height: 36px; border-radius: 10px; background: var(--accent);
      display: grid; place-items: center; color: #fff; font-weight: 700;
    }
    h1 { font-size: 18px; margin: 0; font-weight: 650; }
    .sub { color: var(--muted); font-size: 13px; margin: 2px 0 0; }
    label { display: block; font-size: 13px; color: var(--muted); margin: 16px 0 6px; }
    input[type="password"] {
      width: 100%; height: 42px; border-radius: 10px; border: 1px solid var(--line);
      background: transparent; color: var(--ink); padding: 0 12px; outline: none; font-size: 15px;
    }
    input[type="password"]:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(255,106,0,0.15); }
    button {
      width: 100%; margin-top: 18px; height: 42px; border: 0; border-radius: 10px;
      background: var(--accent); color: #fff; font-size: 15px; font-weight: 600; cursor: pointer;
    }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .err { color: var(--danger); font-size: 13px; min-height: 1.2em; margin-top: 10px; }
    .hint { margin-top: 16px; color: var(--muted); font-size: 12px; line-height: 1.5; }
  </style>
</head>
<body>
  <form class="card" id="f" autocomplete="current-password">
    <div class="brand">
      <div class="mark">M</div>
      <div>
        <h1>MiMo Token Statistics</h1>
        <p class="sub">请输入访问密码</p>
      </div>
    </div>
    <label for="p">密码</label>
    <input id="p" name="password" type="password" required autofocus />
    <div class="err" id="e" role="alert"></div>
    <button type="submit" id="b">进入看板</button>
    <div class="hint">默认密码为 <code>root</code>，可用 <code>--password</code> 修改。公网部署请务必改掉默认密码。</div>
  </form>
  <script>
    document.getElementById("f").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("b");
      const err = document.getElementById("e");
      btn.disabled = true; err.textContent = "";
      try {
        const res = await fetch("/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: document.getElementById("p").value }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
          location.replace("/");
          return;
        }
        err.textContent = data.error || "密码错误";
      } catch (_) {
        err.textContent = "登录失败，请重试";
      } finally {
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>
"""


# ── HTTP ─────────────────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = f"MiMoTokenStats/{VERSION}"

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    def _cookie_header(self, token: str, max_age: int = 60 * 60 * 24 * 30) -> str:
        parts = [
            f"{AUTH_COOKIE}={token}",
            "Path=/",
            "HttpOnly",
            "SameSite=Lax",
            f"Max-Age={max_age}",
        ]
        # 公网/HTTPS 场景下更安全；本地 http 会被忽略
        if self.headers.get("X-Forwarded-Proto", "").lower() == "https":
            parts.append("Secure")
        return "; ".join(parts)

    def _require_auth(self) -> bool:
        if not AUTH_ENABLED:
            return True
        tok = cookie_token(self.headers.get("Cookie", ""))
        if tok:
            with _AUTH_LOCK:
                if tok in _AUTH_TOKENS:
                    return True
        return False

    def _redirect_login(self) -> None:
        if self.path.startswith("/api/"):
            self._json({"ok": False, "error": "unauthorized", "login": "/login"}, 401)
            return
        self.send_response(302)
        self.send_header("Location", "/login")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _read_body_json(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 64 * 1024:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = dict(urllib.parse.parse_qsl(parsed.query))
        try:
            if path == "/api/login":
                if not AUTH_ENABLED:
                    self._json({"ok": True, "enabled": False})
                    return
                body = self._read_body_json()
                pwd = body.get("password")
                if pwd is None and self.headers.get("Content-Type", "").startswith("application/x-www-form-urlencoded"):
                    form = dict(urllib.parse.parse_qsl(self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode("utf-8", "replace")))
                    pwd = form.get("password")
                if not _password_ok(str(pwd or "")):
                    self._json({"ok": False, "error": "密码错误"}, 401)
                    return
                tok = issue_token()
                body_b = json.dumps({"ok": True}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body_b)))
                self.send_header("Set-Cookie", self._cookie_header(tok))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body_b)
                return

            if path == "/api/logout":
                tok = cookie_token(self.headers.get("Cookie", ""))
                if tok:
                    revoke_token(tok)
                body_b = json.dumps({"ok": True}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body_b)))
                self.send_header("Set-Cookie", f"{AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body_b)
                return

            if path == "/api/password":
                if not AUTH_ENABLED:
                    self._json({"ok": False, "error": "鉴权已关闭，无需修改密码"}, 400)
                    return
                if not self._require_auth():
                    self._json({"ok": False, "error": "unauthorized", "login": "/login"}, 401)
                    return
                body = self._read_body_json()
                current = str(body.get("current") or "")
                nxt = str(body.get("next") or "")
                if not _password_ok(current):
                    self._json({"ok": False, "error": "当前密码错误"}, 401)
                    return
                if len(nxt) < 4:
                    self._json({"ok": False, "error": "新密码至少 4 位"}, 400)
                    return
                if nxt == current:
                    self._json({"ok": False, "error": "新密码不能与当前密码相同"}, 400)
                    return

                global AUTH_PASSWORD
                AUTH_PASSWORD = nxt
                # 换发新会话，旧 token 全部失效
                with _AUTH_LOCK:
                    _AUTH_TOKENS.clear()
                tok = issue_token()
                body_b = json.dumps({"ok": True}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body_b)))
                self.send_header("Set-Cookie", self._cookie_header(tok))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body_b)
                return

            if path == "/api/prices":
                if not self._require_auth():
                    self._json({"ok": False, "error": "unauthorized", "login": "/login"}, 401)
                    return
                body = self._read_body_json()
                entries = body.get("entries")
                if not isinstance(entries, list):
                    self._json({"ok": False, "error": "entries 必须是数组"}, 400)
                    return
                if len(entries) > 500:
                    self._json({"ok": False, "error": "价格条目过多（上限 500）"}, 400)
                    return
                try:
                    save_prices(
                        {
                            "currency": body.get("currency"),
                            "entries": entries,
                            "off_peak_profiles": body.get("off_peak_profiles"),
                        }
                    )
                except OSError as e:
                    self._json({"ok": False, "error": f"写入失败：{e}"}, 500)
                    return
                self._json({"ok": True, "saved": len(_PRICE_STATE["entries"])})
                return

            if path == "/api/plugins/import":
                if not self._require_auth():
                    self._json({"ok": False, "error": "unauthorized", "login": "/login"}, 401)
                    return
                length = int(self.headers.get("Content-Length") or 0)
                if length <= 0 or length > MAX_PLUGIN_ZIP_BYTES + 1024 * 1024:
                    self._json({"ok": False, "error": "上传文件为空或过大（上限 10 MB）"}, 400)
                    return
                raw_bytes = self.rfile.read(length)
                ctype = (self.headers.get("Content-Type") or "").strip().lower()
                overwrite = qs.get("overwrite", "0").lower() in ("1", "true", "yes")
                filename = qs.get("filename", "")
                try:
                    if ctype.startswith("multipart/form-data"):
                        file_bytes, fields = _parse_multipart_upload(self.headers.get("Content-Type") or "", raw_bytes)
                        if fields.get("overwrite", "").lower() in ("1", "true", "yes"):
                            overwrite = True
                        plugin_obj, created = import_plugin_zip(file_bytes, filename=filename, overwrite=overwrite)
                    elif ctype.startswith("application/json"):
                        body = json.loads(raw_bytes.decode("utf-8"))
                        if not isinstance(body, dict) or not body.get("zip_base64"):
                            self._json({"ok": False, "error": "缺少 zip_base64 字段"}, 400)
                            return
                        overwrite = bool(body.get("overwrite", overwrite))
                        file_bytes = base64.b64decode(body["zip_base64"])
                        plugin_obj, created = import_plugin_zip(
                            file_bytes, filename=str(body.get("filename") or ""), overwrite=overwrite
                        )
                    else:
                        plugin_obj, created = import_plugin_zip(raw_bytes, filename=filename, overwrite=overwrite)
                    self._json({"ok": True, "created": created, "plugin": plugin_obj})
                except FileExistsError as e:
                    self._json({"ok": False, "error": "already_exists", "message": str(e)}, 409)
                except ValueError as e:
                    self._json({"ok": False, "error": str(e)}, 400)
                except Exception as e:
                    self._json({"ok": False, "error": f"导入插件失败：{e}"}, 500)
                return

            if path.startswith("/api/plugins/examples/") and path.endswith("/install"):
                if not self._require_auth():
                    self._json({"ok": False, "error": "unauthorized", "login": "/login"}, 401)
                    return
                parts = path.strip("/").split("/")
                if len(parts) != 5:
                    self._json({"ok": False, "error": "not found"}, 404)
                    return
                ex_id = parts[3]
                if not PLUGIN_ID_RE.match(ex_id):
                    self._json({"ok": False, "error": "非法示例 ID"}, 400)
                    return
                ex_dir = (PLUGIN_EXAMPLES_DIR / ex_id).resolve()
                if not str(ex_dir).startswith(str(PLUGIN_EXAMPLES_DIR.resolve())) or not ex_dir.is_dir():
                    self._json({"ok": False, "error": "示例插件不存在"}, 404)
                    return
                overwrite = qs.get("overwrite", "0").lower() in ("1", "true", "yes")
                try:
                    plugin_obj, created = _install_from_dir(ex_dir, overwrite=overwrite, source="example")
                    self._json({"ok": True, "created": created, "plugin": plugin_obj})
                except FileExistsError as e:
                    self._json({"ok": False, "error": "already_exists", "message": str(e)}, 409)
                except ValueError as e:
                    self._json({"ok": False, "error": str(e)}, 400)
                return

            if path.startswith("/api/plugins/"):
                if not self._require_auth():
                    self._json({"ok": False, "error": "unauthorized", "login": "/login"}, 401)
                    return
                parts = path.strip("/").split("/")
                # /api/plugins/<id>/state
                if len(parts) == 4 and parts[3] == "state":
                    pid = parts[2]
                    body = self._read_body_json()
                    try:
                        updated = update_plugin_state(pid, body)
                    except ValueError as e:
                        self._json({"ok": False, "error": str(e)}, 400)
                        return
                    if not updated:
                        self._json({"ok": False, "error": "插件不存在"}, 404)
                        return
                    self._json({"ok": True, "plugin": updated})
                    return
                # /api/plugins/<id>/storage
                if len(parts) == 4 and parts[3] == "storage":
                    pid = parts[2]
                    detail = get_plugin_detail(pid)
                    if not detail:
                        self._json({"ok": False, "error": "插件不存在"}, 404)
                        return
                    body = self._read_body_json()
                    res = plugin_storage_op(
                        pid,
                        detail.get("permissions") or [],
                        str(body.get("action") or ""),
                        body.get("key"),
                        body.get("value"),
                    )
                    self._json(res, 200 if res.get("ok") else 400)
                    return

            self._json({"ok": False, "error": "not found", "path": path}, 404)
        except BrokenPipeError:
            pass
        except ConnectionResetError:
            pass

    def do_DELETE(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            if not self._require_auth():
                self._json({"ok": False, "error": "unauthorized", "login": "/login"}, 401)
                return
            if path.startswith("/api/plugins/"):
                parts = path.strip("/").split("/")
                if len(parts) == 3:
                    pid = parts[2]
                    if uninstall_plugin(pid):
                        self._json({"ok": True, "id": pid})
                    else:
                        self._json({"ok": False, "error": "插件不存在"}, 404)
                    return
            self._json({"ok": False, "error": "not found", "path": path}, 404)
        except BrokenPipeError:
            pass
        except ConnectionResetError:
            pass

    def _json(self, obj: Any, status: int = 200) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _text(self, text: str, content_type: str = "text/plain; charset=utf-8", status: int = 200) -> None:
        body = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path: Path) -> None:
        if not path.is_file():
            self._json({"ok": False, "error": "not found"}, 404)
            return
        data = path.read_bytes()
        ext = path.suffix.lower()
        ctype = MIME.get(ext, "application/octet-stream")
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _bytes_download(self, data: bytes, filename: str, content_type: str = "application/zip") -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = dict(urllib.parse.parse_qsl(parsed.query))

        try:
            if path == "/login":
                self._text(LOGIN_PAGE, "text/html; charset=utf-8")
                return

            if path == "/api/auth":
                self._json({"ok": True, "enabled": AUTH_ENABLED, "authed": self._require_auth()})
                return

            if path.startswith("/assets/") or path.startswith("/css/") or path.startswith("/js/"):
                rel = path.lstrip("/")
                # prevent path traversal
                target = (FRONTEND_ROOT / rel).resolve()
                if not str(target).startswith(str(FRONTEND_ROOT.resolve())):
                    self._json({"ok": False, "error": "forbidden"}, 403)
                    return
                self._file(target)
                return

            if not self._require_auth():
                self._redirect_login()
                return

            if path in ("/", "/index.html"):
                self._file(FRONTEND_ROOT / "index.html")
                return

            if path.startswith("/plugin-assets/"):
                rest = path[len("/plugin-assets/") :]
                pid, _, rel_asset = rest.partition("/")
                target = _safe_resolve_plugin_file(pid, rel_asset)
                if not target:
                    self._json({"ok": False, "error": "not found"}, 404)
                    return
                self._file(target)
                return

            if path == "/api/health" or path == "/api/status":
                self._json(health_status())
                return

            if path == "/api/overview" or path == "/api/usage":
                rk = qs.get("range", "7")
                try:
                    self._json(aggregate(rk))
                except FileNotFoundError as e:
                    self._json({"ok": False, "error": str(e)}, 503)
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            if path == "/api/plugin/model-rank":
                try:
                    self._json(plugin_model_rank(qs))
                except FileNotFoundError as e:
                    self._json({"ok": False, "error": str(e)}, 503)
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            if path == "/api/plugin/live-speed":
                try:
                    self._json(plugin_live_speed())
                except FileNotFoundError as e:
                    self._json({"ok": False, "error": str(e)}, 503)
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            if path == "/api/plugin/timeseries":
                try:
                    self._json(plugin_timeseries(qs))
                except FileNotFoundError as e:
                    self._json({"ok": False, "error": str(e)}, 503)
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            if path == "/api/plugins" or path == "/api/plugins/":
                self._json(
                    {
                        "ok": True,
                        "version": VERSION,
                        "plugins": list_installed_plugins(),
                        "examples": list_example_plugins(),
                        "permissions": list(PLUGIN_PERMISSIONS),
                    }
                )
                return

            if path == "/api/plugins/skill":
                self._json(get_plugin_skill_doc())
                return

            if path == "/api/plugins/examples":
                self._json({"ok": True, "examples": list_example_plugins()})
                return

            if path.startswith("/api/plugins/examples/") and path.endswith("/export.zip"):
                parts = path.strip("/").split("/")
                if len(parts) != 5 or not PLUGIN_ID_RE.match(parts[3]):
                    self._json({"ok": False, "error": "not found"}, 404)
                    return
                ex_dir = (PLUGIN_EXAMPLES_DIR / parts[3]).resolve()
                if not str(ex_dir).startswith(str(PLUGIN_EXAMPLES_DIR.resolve())) or not ex_dir.is_dir():
                    self._json({"ok": False, "error": "not found"}, 404)
                    return
                data = export_plugin_dir_to_zip(ex_dir)
                self._bytes_download(data, f"{parts[3]}.zip")
                return

            if path.startswith("/api/plugins/"):
                parts = path.strip("/").split("/")
                if len(parts) == 3:
                    detail = get_plugin_detail(parts[2])
                    if not detail:
                        self._json({"ok": False, "error": "插件不存在"}, 404)
                        return
                    self._json({"ok": True, "plugin": detail})
                    return
                if len(parts) == 4 and parts[3] == "bundle":
                    detail = get_plugin_detail(parts[2])
                    if not detail:
                        self._json({"ok": False, "error": "插件不存在"}, 404)
                        return
                    try:
                        html = _bundle_plugin_html(parts[2], detail)
                        detail.pop("dir", None)
                        self._json({"ok": True, "plugin": detail, "html": html})
                    except Exception as e:
                        self._json({"ok": False, "error": f"打包插件失败：{e}"}, 500)
                    return
                if len(parts) == 4 and parts[3] == "export.zip":
                    pdir = PLUGINS_INSTALLED_DIR / parts[2]
                    if not PLUGIN_ID_RE.match(parts[2]) or not pdir.is_dir():
                        self._json({"ok": False, "error": "插件不存在"}, 404)
                        return
                    data = export_plugin_dir_to_zip(pdir)
                    self._bytes_download(data, f"{parts[2]}.zip")
                    return

            if path == "/api/session":
                sid = qs.get("id", "")
                if not sid:
                    self._json({"ok": False, "error": "missing id"}, 400)
                    return
                try:
                    self._json(session_detail(sid))
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            if path == "/api/turn":
                mid = qs.get("id", "")
                if not mid:
                    self._json({"ok": False, "error": "missing id"}, 400)
                    return
                try:
                    self._json(turn_detail(mid))
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            if path == "/api/day-hourly":
                date_s = qs.get("date", "")
                if not date_s:
                    self._json({"ok": False, "error": "missing date"}, 400)
                    return
                try:
                    self._json(get_day_hourly(date_s))
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            if path == "/api/days-hourly":
                dates = qs.get("dates", "")
                date_list = [x.strip() for x in dates.split(",") if x.strip()]
                if not date_list:
                    self._json({"ok": False, "error": "missing dates"}, 400)
                    return
                try:
                    self._json(get_days_hourly(date_list))
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            if path == "/api/prices":
                if not self._require_auth():
                    self._json({"ok": False, "error": "unauthorized", "login": "/login"}, 401)
                    return
                try:
                    self._json(prices_payload())
                except FileNotFoundError as e:
                    self._json({"ok": False, "error": str(e)}, 503)
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            if path == "/api/quota":
                self._json(get_user_quota())
                return

            if path == "/api/export.csv":
                rk = qs.get("range", "7")
                try:
                    csv_text = export_csv(rk)
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                    return
                fname = f"mimo-token-{rk}-{datetime.now().strftime('%Y%m%d-%H%M')}.csv"
                body = csv_text.encode("utf-8-sig")
                self.send_response(200)
                self.send_header("Content-Type", "text/csv; charset=utf-8")
                self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if path == "/api/refresh":
                cache_clear()
                try:
                    items = refresh_items_now()
                    self._json({"ok": True, "cleared": True, "messages": len(items)})
                except Exception as e:
                    self._json({"ok": False, "error": str(e)}, 500)
                return

            self._json({"ok": False, "error": "not found", "path": path}, 404)
        except BrokenPipeError:
            pass
        except ConnectionResetError:
            pass


def _warm_up() -> None:
    """后台预热：服务起来就先把数据读好，别让第一个请求卡在首屏。"""
    t = time.perf_counter()
    try:
        items = load_full_items()
        print(f"  预热   : {len(items)} 条记录，用时 {time.perf_counter() - t:.2f}s", flush=True)
    except Exception as e:
        print(f"  预热   : 失败（{e}），首个请求时再重试", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Xiaomi MiMo Token Statistics")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", type=str, default="0.0.0.0")
    parser.add_argument("--db", type=str, default=None, help="自定义 mimocode.db 路径")
    parser.add_argument(
        "--password",
        type=str,
        default=os.environ.get("MIMO_STATS_PASSWORD", DEFAULT_PASSWORD),
        help=f"访问密码（默认 {DEFAULT_PASSWORD}，可用环境变量 MIMO_STATS_PASSWORD）",
    )
    parser.add_argument("--no-auth", action="store_true", help="关闭访问密码（仅建议本机使用）")
    parser.add_argument(
        "--log-file",
        type=str,
        default=None,
        help="把启动信息和错误写入该文件（无窗口运行时用，追加写）",
    )
    args = parser.parse_args()

    global MIMO_DB_PATH, AUTH_ENABLED, AUTH_PASSWORD
    if args.db:
        MIMO_DB_PATH = Path(args.db).expanduser().resolve()

    AUTH_ENABLED = not args.no_auth
    AUTH_PASSWORD = str(args.password or DEFAULT_PASSWORD)
    _ensure_plugin_dirs()

    # 无窗口运行时 stdout 根本不存在，启动横幅和报错都无处可去，所以给它一个文件
    if args.log_file:
        try:
            log_path = Path(args.log_file).expanduser()
            log_path.parent.mkdir(parents=True, exist_ok=True)
            log_fp = open(log_path, "a", encoding="utf-8", buffering=1)
            sys.stdout = log_fp
            sys.stderr = log_fp
            print(f"\n=== {datetime.now().strftime('%Y-%m-%d %H:%M:%S')} 启动 ===")
        except Exception:
            pass

    print("=" * 56)
    print("  Xiaomi MiMo Token Statistics")
    print("=" * 56)
    print(f"  数据库 : {MIMO_DB_PATH}")
    print(f"  状态   : {'已找到' if MIMO_DB_PATH.exists() else '未找到（请确认 MiMo Desktop 已使用过）'}")
    print(f"  前端   : {FRONTEND_ROOT / 'index.html'}")
    print(f"  地址   : http://{args.host}:{args.port}/")
    if AUTH_ENABLED:
        print(f"  密码   : 已启用（{os.environ.get('MIMO_STATS_PASSWORD') and '环境变量' or '--password/默认'}）")
        if AUTH_PASSWORD == DEFAULT_PASSWORD and args.host in ("0.0.0.0", "::"):
            print("  警告   : 正在使用默认密码 root 且监听所有网卡，公网暴露前请务必改密码")
    else:
        print("  密码   : 已关闭（--no-auth）")
    if args.host in ("0.0.0.0", "::"):
        try:
            import socket

            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            s.close()
            print(f"  局域网 : http://{ip}:{args.port}/")
        except Exception:
            pass
    print("  按 Ctrl+C 停止")
    print("=" * 56)

    threading.Thread(target=_warm_up, name="warm-up", daemon=True).start()

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
