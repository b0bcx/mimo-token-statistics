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
import csv
import gzip
import hmac
import io
import json
import os
import secrets
import sqlite3
import sys
import threading
import time
import urllib.parse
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
VERSION = "1.1.2"
AUTH_COOKIE = "mimo_stats_auth"
AUTH_ENABLED = True
AUTH_PASSWORD = DEFAULT_PASSWORD
_AUTH_TOKENS: set = set()
_AUTH_LOCK = threading.Lock()

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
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
        other = {"tokens": 0, "turns": 0, "input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0, "cost": 0.0}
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
                           "cost": 0, "cost_fmt": format_money(0), "tps": None,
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
    }
    models: Dict[str, Dict[str, Any]] = defaultdict(
        lambda: {
            "tokens": 0, "turns": 0, "input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0,
            "cost": 0.0,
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
        bump_speed(st, parsed)
        turns.append(
            {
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
        o_tok = o_in = o_out = o_cr = o_cw = o_turns = 0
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
        if o_tok or o_turns:
            stacks.append(pack_mstat("其他", {
                "tokens": o_tok, "turns": o_turns, "input": o_in, "output": o_out,
                "reasoning": 0, "cache_read": o_cr, "cache_write": o_cw, "cost": o_cost,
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
        o_tok = o_in = o_out = o_cr = o_cw = o_turns = 0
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
        if o_tok or o_turns:
            stacks.append(pack_mstat("其他", {
                "tokens": o_tok, "turns": o_turns, "input": o_in, "output": o_out,
                "reasoning": 0, "cache_read": o_cr, "cache_write": o_cw, "cost": o_cost,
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
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", "0")
        self.end_headers()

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
    args = parser.parse_args()

    global MIMO_DB_PATH, AUTH_ENABLED, AUTH_PASSWORD
    if args.db:
        MIMO_DB_PATH = Path(args.db).expanduser().resolve()

    AUTH_ENABLED = not args.no_auth
    AUTH_PASSWORD = str(args.password or DEFAULT_PASSWORD)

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
