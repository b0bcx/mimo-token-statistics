(() => {
  "use strict";

  const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

  const RANGES = {
    today: {
      label: "今天",
      short: "今天",
      pillLabel: "今日",
      group: "hour",
      days: "today",
      listTitle: "今日活跃时段速度",
      prevLabel: "较昨日",
    },
    "3": {
      label: "近3天",
      short: "近3天",
      pillLabel: "近3天",
      group: "day",
      days: 3,
      listTitle: "每日速度明细",
      prevLabel: "较前3天",
    },
    "7": {
      label: "近7天",
      short: "近7天",
      pillLabel: "近7天",
      group: "day",
      days: 7,
      listTitle: "每日速度明细",
      prevLabel: "较前7天",
    },
    "30": {
      label: "近30天",
      short: "近30天",
      pillLabel: "近30天",
      group: "day",
      days: 30,
      listTitle: "每日速度明细",
      prevLabel: "较前30天",
    },
  };

  const RANGE_ORDER = ["today", "3", "7", "30"];

  const METRICS = {
    tps: {
      label: "速度",
      fullLabel: "生成速度",
      unit: "tok/s",
      higherBetter: true,
    },
    ttft_ms: {
      label: "首字",
      fullLabel: "首字延迟",
      unit: "",
      higherBetter: false,
    },
  };

  const COLOR_PRIMARY = "var(--accent)";
  const COLOR_COMPARE = "var(--blue)";

  const root = document.getElementById("root");

  // ── Runtime state ──────────────────────────────────────────
  let expanded = false;
  let inPip = false;
  let range = "7";
  let metric = "tps";
  let selectedModel = "";
  let pinnedModel = false;
  let compareModel = "";
  let sortOrder = "desc"; // "desc" (newest first) | "asc" (oldest first)
  let onlyActive30 = true;

  let selectedBucketKey = "";
  let hoverBucketKey = "";

  let catalogLoaded = false;
  let catalogModels = []; // [{ model, turns }] from lightweight 30d rank + prices
  let catalogSpeedMap = new Map(); // model -> { tps, ttft_ms, turns }

  let currentTs = null;
  let prevTs = null;
  let dataVersion = 0;
  let availModels = []; // active in current range, sorted for dropdown
  let loading = false;
  let loadError = false;
  let reqSeq = 0;
  let loadedSig = "";

  let resizeObserver = null;
  let roFrame = 0;
  let lastMeasuredW = 0;
  let lastMeasuredH = 0;

  let pendingAutoRender = false;
  let flushTimer = 0;
  let lastRenderSig = "";

  // ── Utilities ──────────────────────────────────────────────
  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }

  function fmtLocalDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function prevWindowParams(rk) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const shift = (daysAgo) => {
      const d = new Date(today);
      d.setDate(d.getDate() - daysAgo);
      return d;
    };
    if (rk === "today") {
      const y = fmtLocalDate(shift(1));
      return { start_date: y, end_date: y, label: "较昨日" };
    }
    if (rk === "3") {
      return { start_date: fmtLocalDate(shift(5)), end_date: fmtLocalDate(shift(3)), label: "较前3天" };
    }
    if (rk === "7") {
      return { start_date: fmtLocalDate(shift(13)), end_date: fmtLocalDate(shift(7)), label: "较前7天" };
    }
    return { start_date: fmtLocalDate(shift(59)), end_date: fmtLocalDate(shift(30)), label: "较前30天" };
  }

  function fmtTokens(n) {
    const num = Number(n) || 0;
    if (!num) return "0";
    if (window.MimoPlugin?.utils?.formatTokens) {
      return MimoPlugin.utils.formatTokens(num);
    }
    if (num >= 1e8) return (num / 1e8).toFixed(2).replace(/\.?0+$/, "") + "亿";
    if (num >= 1e4) return (num / 1e4).toFixed(1).replace(/\.?0+$/, "") + "万";
    return Math.round(num).toLocaleString("zh-CN");
  }

  function fmtMs(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return "—";
    if (n < 1000) return `${Math.round(n)}ms`;
    return `${(n / 1000).toFixed(1)}s`;
  }

  function fmtMetricVal(v, m = metric) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "—";
    const n = Number(v);
    if (m === "ttft_ms") return fmtMs(n);
    return `${n.toFixed(1)} tok/s`;
  }

  function fmtMetricAxis(v, m = metric) {
    const n = Number(v) || 0;
    if (m === "ttft_ms") {
      if (n <= 0) return "0";
      if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}s`;
      return `${Math.round(n)}ms`;
    }
    if (n <= 0) return "0";
    if (n >= 100) return String(Math.round(n));
    if (n >= 10) return n % 1 === 0 ? String(n) : n.toFixed(0);
    return n.toFixed(1);
  }

  function fmtCompactModel(name, maxLen = 15) {
    const s = String(name || "");
    if (s.length <= maxLen) return s;
    return s.slice(0, maxLen - 1) + "…";
  }

  function isTodayDate(dateKey) {
    return dateKey === fmtLocalDate(new Date());
  }

  function fmtBucketDateShort(bucket, forAxis = false) {
    if (!bucket) return "";
    if (range === "today") return bucket.label || `${bucket.key}:00`;
    const base = bucket.label || (bucket.key ? bucket.key.slice(5) : "");
    if (!forAxis && isTodayDate(bucket.key)) return `${base} 今天`;
    return base;
  }

  function fmtBucketDateFull(bucket) {
    if (!bucket) return "";
    if (range === "today") {
      const h = Number(bucket.key);
      const curH = new Date().getHours();
      const lbl = Number.isFinite(h) ? `${String(h).padStart(2, "0")}:00` : bucket.label;
      return h === curH ? `${lbl} · 当前` : lbl;
    }
    const parts = String(bucket.key || "").split("-");
    if (parts.length === 3) {
      const dt = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
      const wd = WEEKDAYS[dt.getDay()] || "";
      const suffix = isTodayDate(bucket.key) ? "今天" : wd;
      return `${parts[1]}-${parts[2]} ${suffix}`;
    }
    return bucket.label || bucket.key;
  }

  function computeDelta(cur, prev) {
    if (
      cur === null ||
      cur === undefined ||
      prev === null ||
      prev === undefined ||
      !Number.isFinite(Number(cur)) ||
      !Number.isFinite(Number(prev)) ||
      Number(prev) <= 0
    ) {
      return null;
    }
    const diffPct = ((Number(cur) - Number(prev)) / Number(prev)) * 100;
    const absPct = Math.abs(diffPct);
    if (absPct < 0.6) {
      return { pct: diffPct, text: "持平", shortText: "持平", cls: "flat", arrow: "→", dirWord: "持平" };
    }
    // 红涨绿跌：涨（数值上升）标红，跌（数值下降）标绿
    const isUp = diffPct > 0;
    return {
      pct: diffPct,
      text: `${absPct >= 100 ? Math.round(absPct) : absPct.toFixed(1).replace(/\.0$/, "")}%`,
      shortText: `${Math.round(absPct)}%`,
      cls: isUp ? "up" : "down",
      arrow: isUp ? "↑" : "↓",
      dirWord: isUp ? "涨" : "跌",
    };
  }

  function smoothPath(points) {
    if (!points.length) return "";
    if (points.length === 1) {
      return `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)}`;
    }
    if (points.length === 2) {
      return `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)} L ${points[1][0].toFixed(1)} ${points[1][1].toFixed(1)}`;
    }
    let d = `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i === 0 ? 0 : i - 1];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2 < points.length ? i + 2 : i + 1];
      const minY = Math.min(p1[1], p2[1]);
      const maxY = Math.max(p1[1], p2[1]);
      const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
      const cp1y = Math.max(minY, Math.min(maxY, p1[1] + (p2[1] - p0[1]) / 6));
      const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
      const cp2y = Math.max(minY, Math.min(maxY, p2[1] - (p3[1] - p1[1]) / 6));
      d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
    }
    return d;
  }

  function buildSparkSvg(values) {
    const nums = (values || []).map((v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v)));
    const finite = nums.filter((v) => v !== null);
    if (!finite.length) return "";
    const w = 54;
    const h = 18;
    const padY = 2.5;
    let minV = Math.min(...finite);
    let maxV = Math.max(...finite);
    if (minV === maxV) {
      minV = Math.max(0, minV * 0.85);
      maxV = maxV > 0 ? maxV * 1.15 : 1;
    } else if (minV >= maxV * 0.52) {
      const span = maxV - minV;
      minV = Math.max(0, minV - span * 0.2);
      maxV = maxV + span * 0.2;
    } else {
      minV = 0;
      maxV = maxV * 1.1;
    }
    const n = nums.length;
    const xFor = (i) => (n <= 1 ? w / 2 : (i / (n - 1)) * w);
    const yFor = (v) => padY + (h - padY * 2) * (1 - (v - minV) / Math.max(1e-6, maxV - minV));

    const segments = [];
    let cur = [];
    nums.forEach((v, i) => {
      if (v !== null) {
        cur.push([xFor(i), yFor(v)]);
      } else if (cur.length) {
        segments.push(cur);
        cur = [];
      }
    });
    if (cur.length) segments.push(cur);

    const stroke = COLOR_PRIMARY;
    const fill = "var(--accent-soft)";
    let paths = "";
    for (const seg of segments) {
      if (seg.length >= 2) {
        const d = smoothPath(seg);
        const area = `${d} L ${seg[seg.length - 1][0].toFixed(1)} ${h} L ${seg[0][0].toFixed(1)} ${h} Z`;
        paths += `<path d="${area}" fill="${fill}" />`;
        paths += `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />`;
      } else if (seg.length === 1) {
        paths += `<circle cx="${seg[0][0].toFixed(1)}" cy="${seg[0][1].toFixed(1)}" r="2.2" fill="${stroke}" />`;
      }
    }
    return `<svg class="pill-spark" viewBox="0 0 ${w} ${h}" aria-hidden="true">${paths}</svg>`;
  }

  // ── Data Extraction Helpers ────────────────────────────────
  function getSeriesByModel(ts, modelName) {
    if (!ts || !Array.isArray(ts.series) || !modelName) return null;
    const low = modelName.toLowerCase();
    return ts.series.find((s) => String(s.model || "").toLowerCase() === low) || null;
  }

  function extractRowsData() {
    const buckets = currentTs?.buckets || [];
    const primSeries = getSeriesByModel(currentTs, selectedModel);
    const compSeries = compareModel ? getSeriesByModel(currentTs, compareModel) : null;
    const m = currentTs?.metric || metric;
    const midLow = String(selectedModel || "").toLowerCase();
    const cidLow = String(compareModel || "").toLowerCase();

    let raw = buckets.map((b, idx) => {
      const modelsObj = b.models || {};
      const findModelObj = (lowName) => {
        if (!lowName) return null;
        if (modelsObj[lowName]) return modelsObj[lowName];
        for (const k of Object.keys(modelsObj)) {
          if (k.toLowerCase() === lowName) return modelsObj[k];
        }
        return null;
      };
      const pObj = findModelObj(midLow);
      const cObj = findModelObj(cidLow);
      const pVal = primSeries ? primSeries.values[idx] : pObj?.[m];
      const cVal = compSeries ? compSeries.values[idx] : cObj?.[m];
      const pNum = pVal === null || pVal === undefined || !Number.isFinite(Number(pVal)) ? null : Number(pVal);
      const cNum = cVal === null || cVal === undefined || !Number.isFinite(Number(cVal)) ? null : Number(cVal);
      const pTurns = Number(pObj?.turns || 0);
      const pTokens = Number(pObj?.tokens || 0);
      const cTurns = Number(cObj?.turns || 0);
      const cTokens = Number(cObj?.tokens || 0);

      return {
        idx,
        key: b.key,
        label: b.label,
        value: pNum,
        valueFmt: pNum !== null ? fmtMetricVal(pNum, m) : "—",
        turns: pTurns,
        tokens: pTokens,
        compValue: cNum,
        compValueFmt: cNum !== null ? fmtMetricVal(cNum, m) : "—",
        compTurns: cTurns,
        compTokens: cTokens,
      };
    });

    // For "today" hourly view, trim empty dead hours (e.g. 00:00..13:00 and future hours)
    let trimmedForToday = false;
    if (range === "today" && raw.length > 0) {
      const curH = new Date().getHours();
      const activeIndices = [];
      raw.forEach((r, i) => {
        if (r.value !== null || r.compValue !== null || r.turns > 0 || r.compTurns > 0) {
          activeIndices.push(i);
        }
      });
      if (activeIndices.length > 0) {
        const firstAct = activeIndices[0];
        const lastAct = activeIndices[activeIndices.length - 1];
        const startIdx = Math.max(0, firstAct - 1);
        const endIdx = Math.min(
          raw.length - 1,
          Math.max(lastAct + 1, Math.min(curH, lastAct + 3))
        );
        if (endIdx - startIdx >= 1) {
          raw = raw.slice(startIdx, endIdx + 1).map((r, i) => ({ ...r, idx: i }));
          trimmedForToday = true;
        } else {
          // Single active hour
          const s0 = Math.max(0, firstAct - 1);
          const e0 = Math.min(raw.length - 1, Math.max(firstAct + 1, Math.min(curH, firstAct + 2)));
          raw = raw.slice(s0, e0 + 1).map((r, i) => ({ ...r, idx: i }));
          trimmedForToday = true;
        }
      } else {
        // No data today yet -> keep a compact window up to current hour
        const endIdx = Math.min(raw.length - 1, Math.max(3, curH));
        raw = raw.slice(0, endIdx + 1).map((r, i) => ({ ...r, idx: i }));
        trimmedForToday = true;
      }
    }

    // Compute day-over-day (or previous active bucket) delta & best/worst markers
    const validVals = raw.map((r) => r.value).filter((v) => v !== null);
    let bestKey = null;
    let worstKey = null;
    if (validVals.length >= 2) {
      const higherBetter = METRICS[m]?.higherBetter !== false;
      const bestV = higherBetter ? Math.max(...validVals) : Math.min(...validVals);
      const worstV = higherBetter ? Math.min(...validVals) : Math.max(...validVals);
      if (bestV !== worstV) {
        bestKey = raw.find((r) => r.value === bestV)?.key || null;
        worstKey = raw.find((r) => r.value === worstV)?.key || null;
      }
    }

    let lastValid = null;
    let activeDaysCount = 0;
    let activeHoursCount = 0;
    let sumTurns = 0;
    let sumTokens = 0;

    for (const row of raw) {
      if (row.turns > 0 || row.value !== null) {
        activeDaysCount++;
        activeHoursCount++;
      }
      sumTurns += row.turns;
      sumTokens += row.tokens;
      if (row.value !== null) {
        if (lastValid) {
          row.delta = computeDelta(row.value, lastValid.value);
          row.prevRefLabel = fmtBucketDateShort(lastValid);
        } else {
          row.delta = null;
          row.prevRefLabel = "";
        }
        lastValid = row;
      } else {
        row.delta = null;
        row.prevRefLabel = "";
      }
      row.isBest = bestKey !== null && row.key === bestKey;
      row.isWorst = worstKey !== null && row.key === worstKey;
    }

    return {
      rows: raw,
      primSeries,
      compSeries,
      validCount: validVals.length,
      totalBuckets: buckets.length,
      activeDaysCount,
      activeHoursCount,
      sumTurns,
      sumTokens,
      trimmedForToday,
      bestRow: raw.find((r) => r.isBest) || null,
      worstRow: raw.find((r) => r.isWorst) || null,
    };
  }

  // ── Model Catalog Loading ──────────────────────────────────
  async function loadCatalog(force = false) {
    if (catalogLoaded && !force) return;
    const [rankRes, pricesRes] = await Promise.all([
      MimoPlugin.getModelRank
        ? MimoPlugin.getModelRank({ range: "30" }).catch(() => null)
        : Promise.resolve(null),
      MimoPlugin.getPrices
        ? MimoPlugin.getPrices().catch(() => null)
        : Promise.resolve(null),
    ]);

    const map = new Map();
    if (rankRes?.ok && Array.isArray(rankRes.by_model)) {
      for (const m of rankRes.by_model) {
        if (!m?.model) continue;
        map.set(m.model, {
          model: m.model,
          turns: Number(m.turns) || 0,
          tps: m.tps != null ? Number(m.tps) : null,
          ttft_ms: m.ttft_ms != null ? Number(m.ttft_ms) : null,
        });
      }
    }
    if (pricesRes?.ok && Array.isArray(pricesRes.available)) {
      for (const item of pricesRes.available) {
        if (!item?.model) continue;
        const prev = map.get(item.model);
        if (!prev) {
          map.set(item.model, { model: item.model, turns: Number(item.turns) || 0, tps: null, ttft_ms: null });
        } else if (!prev.turns && item.turns) {
          prev.turns = Number(item.turns) || 0;
        }
      }
    }

    catalogModels = [...map.values()].sort((a, b) => (b.turns || 0) - (a.turns || 0));
    catalogSpeedMap = map;
    catalogLoaded = true;
  }

  function buildDropdownModels(rawAvail) {
    const m = currentTs?.metric || metric;
    const byName = new Map();

    // 1. Active models in current range
    for (const item of rawAvail || []) {
      if (!item?.model) continue;
      byName.set(item.model, {
        model: item.model,
        activeInRange: true,
        metricTotal: item.metric_total !== null && item.metric_total !== undefined && Number(item.metric_total) > 0
          ? Number(item.metric_total)
          : null,
        metricFmt: item.metric_fmt || "—",
        turns: Number(item.turns) || 0,
        tokens: Number(item.tokens) || 0,
      });
    }

    // Ensure currently selected models appear even if not active in range
    const ensurePresent = (name) => {
      if (!name) return;
      if (!byName.has(name)) {
        const cat = catalogSpeedMap.get(name);
        byName.set(name, {
          model: name,
          activeInRange: false,
          metricTotal: null,
          metricFmt: "无记录",
          turns: 0,
          tokens: 0,
          catalogTurns: cat?.turns || 0,
        });
      }
    };
    ensurePresent(selectedModel);
    ensurePresent(compareModel);

    // 2. Append catalog models that weren't active in this range (so user can always pick them)
    for (const cat of catalogModels) {
      if (!byName.has(cat.model)) {
        byName.set(cat.model, {
          model: cat.model,
          activeInRange: false,
          metricTotal: null,
          metricFmt: "无记录",
          turns: 0,
          tokens: 0,
          catalogTurns: cat.turns || 0,
        });
      }
    }

    const list = [...byName.values()];
    list.sort((a, b) => {
      // 1) Active with valid speed/ttft first
      const aHas = a.activeInRange && a.metricTotal !== null;
      const bHas = b.activeInRange && b.metricTotal !== null;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && bHas) {
        if (m === "ttft_ms") return a.metricTotal - b.metricTotal;
        return b.metricTotal - a.metricTotal;
      }
      // 2) Active in range with turns (no speed samples) next
      if (a.activeInRange !== b.activeInRange) return a.activeInRange ? -1 : 1;
      if (a.activeInRange && b.activeInRange) return b.turns - a.turns;
      // 3) Inactive catalog models by historical turns
      return (b.catalogTurns || 0) - (a.catalogTurns || 0);
    });
    return list;
  }

  function pickDefaultModel(rawAvail) {
    const m = metric;
    const valid = (rawAvail || []).filter(
      (x) => x?.model && x.metric_total !== null && x.metric_total !== undefined && Number(x.metric_total) > 0
    );
    if (valid.length) {
      // Prefer the model with the most turns among valid speed models in this range
      const sorted = [...valid].sort((a, b) => (Number(b.turns) || 0) - (Number(a.turns) || 0));
      return sorted[0].model;
    }
    const withTurns = (rawAvail || []).filter((x) => x?.model && Number(x.turns) > 0);
    if (withTurns.length) {
      const sorted = [...withTurns].sort((a, b) => (Number(b.turns) || 0) - (Number(a.turns) || 0));
      return sorted[0].model;
    }
    // Fallback to 30d catalog
    if (catalogModels.length) {
      const bestCat = catalogModels.find((c) => (m === "ttft_ms" ? c.ttft_ms != null : c.tps != null)) || catalogModels[0];
      return bestCat.model;
    }
    return "";
  }

  // ── Data Fetching ──────────────────────────────────────────
  async function loadData(manual = false) {
    const mySeq = ++reqSeq;
    loading = true;
    loadError = false;

    if (expanded) {
      paintLoading();
      if (manual) render(true);
    } else if (manual) {
      render(true);
    }

    try {
      if (!catalogLoaded) {
        await loadCatalog(manual);
      }
      if (mySeq !== reqSeq) return;

      const preset = RANGES[range] || RANGES["7"];

      // Step 1: If we don't have a model yet (or not pinned and first load), discover available models first
      let targetModel = selectedModel;
      if (!targetModel || !pinnedModel) {
        const disc = await MimoPlugin.getTimeseries({
          metric,
          group: preset.group,
          days: preset.days,
          models: [],
          limit: 0,
          fill: true,
        });
        if (mySeq !== reqSeq) return;
        if (disc?.ok) {
          const picked = !pinnedModel ? pickDefaultModel(disc.available_models) : targetModel;
          targetModel = picked || selectedModel;
          if (targetModel !== selectedModel) {
            selectedModel = targetModel;
            persistPrefs({ model: selectedModel, pinnedModel });
          }
          // If compareModel wasn't set, we already have the complete data if we didn't need compare!
          if (!compareModel && targetModel) {
            currentTs = disc;
            dataVersion++;
            availModels = buildDropdownModels(disc.available_models);
          } else if (!targetModel) {
            currentTs = disc;
            dataVersion++;
            availModels = buildDropdownModels(disc.available_models);
          } else {
            // Fetch exact selected + compare series cleanly
            const want = [selectedModel];
            if (compareModel && compareModel !== selectedModel) want.push(compareModel);
            const ts = await MimoPlugin.getTimeseries({
              metric,
              group: preset.group,
              days: preset.days,
              models: want,
              limit: want.length,
              fill: true,
            });
            if (mySeq !== reqSeq) return;
            if (ts?.ok) {
              currentTs = ts;
              dataVersion++;
              availModels = buildDropdownModels(ts.available_models);
            }
          }
        } else {
          loadError = true;
        }
      } else {
        // User has a selected model: query directly (lightweight 2-6KB!)
        const want = [selectedModel];
        if (compareModel && compareModel !== selectedModel) want.push(compareModel);
        const ts = await MimoPlugin.getTimeseries({
          metric,
          group: preset.group,
          days: preset.days,
          models: want,
          limit: want.length,
          fill: true,
        });
        if (mySeq !== reqSeq) return;
        if (ts?.ok) {
          currentTs = ts;
          dataVersion++;
          availModels = buildDropdownModels(ts.available_models);
          // If compareModel equals selectedModel, clear it
          if (compareModel && compareModel === selectedModel) {
            compareModel = "";
            persistPrefs({ compareModel: "" });
          }
        } else {
          loadError = true;
        }
      }

      // Step 2: Fetch previous period for period-over-period delta (non-blocking on failure)
      if (mySeq !== reqSeq) return;
      if (!loadError && selectedModel) {
        const pw = prevWindowParams(range);
        const pRes = await MimoPlugin.getTimeseries({
          metric,
          group: "day",
          days: "all",
          start_date: pw.start_date,
          end_date: pw.end_date,
          models: [selectedModel],
          limit: 1,
          fill: false,
        }).catch(() => null);
        if (mySeq !== reqSeq) return;
        prevTs = pRes?.ok ? pRes : null;
      } else {
        prevTs = null;
      }

      // Clear selectedBucketKey if it no longer exists in current buckets
      if (selectedBucketKey && currentTs?.buckets) {
        if (!currentTs.buckets.some((b) => b.key === selectedBucketKey)) {
          selectedBucketKey = "";
        }
      }

      loadedSig = `${range}|${metric}|${selectedModel}|${compareModel}`;
    } catch (err) {
      if (mySeq === reqSeq) {
        loadError = true;
        if (manual) {
          MimoPlugin.ui.notify("速度数据加载失败：" + (err?.message || err), "error");
        }
      }
    } finally {
      if (mySeq === reqSeq) {
        loading = false;
        render(manual, !manual);
        paintLoading();
      }
    }
  }

  function persistPrefs(patch) {
    for (const [k, v] of Object.entries(patch)) {
      MimoPlugin.storage.set(k, v).catch(() => {});
    }
  }

  // ── Rendering: Collapsed Capsule ───────────────────────────
  function renderPill() {
    const preset = RANGES[range] || RANGES["7"];
    const isTtft = metric === "ttft_ms";
    let valText = "…";
    let valCls = "pill-val";
    let dotCls = "pill-dot";

    if (loadError) {
      valText = "加载失败";
      valCls = "pill-val muted";
      dotCls = "pill-dot err";
    } else if (currentTs && selectedModel) {
      const s = getSeriesByModel(currentTs, selectedModel);
      const total = s?.total;
      if (total !== null && total !== undefined && Number.isFinite(Number(total))) {
        valText = fmtMetricVal(total, metric);
        valCls = isTtft ? "pill-val" : "pill-val accent";
        dotCls = range === "today" ? "pill-dot live" : "pill-dot";
      } else {
        valText = "无采样";
        valCls = "pill-val muted";
        dotCls = "pill-dot";
      }
    }

    const sparkVals = (() => {
      const s = getSeriesByModel(currentTs, selectedModel);
      if (!s) return [];
      if (range === "today") {
        const all = s.values || [];
        const curH = new Date().getHours();
        let first = all.findIndex((v) => v !== null && v !== undefined);
        let last = -1;
        for (let i = all.length - 1; i >= 0; i--) {
          if (all[i] !== null && all[i] !== undefined) { last = i; break; }
        }
        if (first >= 0 && last >= first) {
          return all.slice(Math.max(0, first - 1), Math.min(all.length, Math.max(last + 1, Math.min(curH + 1, last + 3))));
        }
        return all.slice(0, Math.min(all.length, Math.max(4, curH + 1)));
      }
      return s.values || [];
    })();

    const spark = currentTs ? buildSparkSvg(sparkVals) : "";
    const modelDisplay = selectedModel ? fmtCompactModel(selectedModel, 22) : "模型速度";
    const tipTitle = selectedModel
      ? `${selectedModel} · ${preset.short}${METRICS[metric].fullLabel} · ${valText}（点击展开分析）`
      : "点击展开模型速度分析";

    root.innerHTML = `
      <div class="pill" title="${esc(tipTitle)}">
        <span class="${dotCls}"></span>
        <span class="pill-model">${esc(modelDisplay)}</span>
        <span class="pill-sep">·</span>
        <span class="${valCls}">${esc(valText)}</span>
        ${spark}
        <span class="pill-range">${esc(preset.pillLabel)}</span>
        <button type="button" class="pill-btn" id="btn-exp">分析 ↗</button>
      </div>
    `;
    document.getElementById("btn-exp")?.addEventListener("click", (e) => {
      e.stopPropagation();
      MimoPlugin.ui.expand();
    });
  }

  // ── Rendering: SVG Trend Chart ─────────────────────────────
  function renderTrendSvg(data, W, H) {
    const { rows, primSeries, compSeries } = data;
    const padL = 42;
    const padR = 14;
    const padT = 16;
    const padB = 21;
    const plotW = Math.max(40, W - padL - padR);
    const plotH = Math.max(40, H - padT - padB);

    if (!rows.length) {
      return { svg: "", padL, padR, padT, padB, plotW, plotH, yFor: () => padT, xFor: () => padL };
    }

    const allNums = [];
    for (const r of rows) {
      if (r.value !== null) allNums.push(r.value);
      if (compareModel && r.compValue !== null) allNums.push(r.compValue);
    }

    let yMin = 0;
    let yMax = 100;
    if (allNums.length > 0) {
      const dMin = Math.min(...allNums);
      const dMax = Math.max(...allNums);
      if (dMin === dMax) {
        if (dMin <= 0) {
          yMin = 0;
          yMax = metric === "ttft_ms" ? 1000 : 100;
        } else {
          yMin = 0;
          const rawMax = dMax * 1.15;
          yMax = niceScale(rawMax);
        }
      } else if (dMin >= dMax * 0.54) {
        // Steady speed band: zoom slightly so small variations read clearly
        const span = dMax - dMin;
        const lo = Math.max(0, dMin - span * 0.28);
        const hi = dMax + span * 0.22;
        const step = niceStep((hi - lo) / 3);
        yMin = Math.max(0, Math.floor(lo / step) * step);
        yMax = Math.ceil(hi / step) * step;
        if (yMax <= yMin) yMax = yMin + step * 3;
      } else {
        yMin = 0;
        yMax = niceScale(dMax * 1.14);
      }
    } else {
      yMax = metric === "ttft_ms" ? 5000 : 100;
    }

    const n = rows.length;
    const xFor = (idx) => (n <= 1 ? padL + plotW / 2 : padL + (idx / (n - 1)) * plotW);
    const yFor = (v) => padT + plotH * (1 - (Math.max(yMin, Math.min(yMax, Number(v))) - yMin) / Math.max(1e-6, yMax - yMin));

    let gridSvg = "";
    const gridLines = 3;
    for (let i = 0; i <= gridLines; i++) {
      const frac = i / gridLines;
      const y = padT + plotH * frac;
      const val = yMax - (yMax - yMin) * frac;
      gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border-subtle)" stroke-dasharray="3 3" stroke-width="1" opacity="0.72" />`;
      gridSvg += `<text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="9" style="font-variant-numeric:tabular-nums">${esc(fmtMetricAxis(val, metric))}</text>`;
    }

    // X-axis labels (evenly spaced, always first and last cleanly rendered)
    let xLabelsSvg = "";
    const maxLabels = Math.max(3, Math.floor(plotW / (n > 10 ? 42 : 46)));
    const step = Math.max(1, Math.ceil(n / maxLabels));
    const drawnIdx = new Set();
    for (let i = 0; i < n; i += step) {
      drawnIdx.add(i);
    }
    if (n > 1) drawnIdx.add(n - 1);
    if (n > 2 && drawnIdx.has(n - 2) && drawnIdx.has(n - 1) && !drawnIdx.has(n - 3)) {
      // Avoid crowding the last two labels
      const prevLabelIdx = [...drawnIdx].sort((a, b) => a - b).slice(-2)[0];
      if (xFor(n - 1) - xFor(prevLabelIdx) < 32) {
        drawnIdx.delete(prevLabelIdx);
      }
    }
    for (const i of [...drawnIdx].sort((a, b) => a - b)) {
      const x = xFor(i);
      const anchor = n === 1 ? "middle" : i === 0 ? "start" : i === n - 1 ? "end" : "middle";
      const dx = i === 0 ? Math.max(0, padL - 4) : i === n - 1 ? Math.min(W - padR + 4, W) : x;
      const tx = i === 0 && n > 1 ? padL : i === n - 1 && n > 1 ? W - padR : x;
      void dx;
      const isTodayTick = range !== "today" && isTodayDate(rows[i].key);
      xLabelsSvg += `<text x="${tx.toFixed(1)}" y="${H - 4}" text-anchor="${anchor}" fill="${isTodayTick ? COLOR_PRIMARY : "var(--text-3)"}" font-weight="${isTodayTick ? "650" : "400"}" font-size="9" style="font-variant-numeric:tabular-nums">${esc(fmtBucketDateShort(rows[i], true))}${isTodayTick ? "今" : ""}</text>`;
    }

    // Period median reference line (single model mode, clean and non-intrusive)
    let medianSvg = "";
    const primMed = primSeries?.total !== null && primSeries?.total !== undefined && Number.isFinite(Number(primSeries?.total))
      ? Number(primSeries.total)
      : null;
    if (!compareModel && primMed !== null && allNums.length > 0) {
      const my = yFor(primMed);
      medianSvg = `<line x1="${padL}" y1="${my.toFixed(1)}" x2="${W - padR}" y2="${my.toFixed(1)}" stroke="${COLOR_PRIMARY}" stroke-width="1" stroke-dasharray="2.5 3.5" opacity="0.34" />`;
    }

    // Build primary & compare series geometry with honest null-gap handling
    const buildSeriesSvg = (keyName, color, isCompare) => {
      const pts = rows.map((r, i) => {
        const val = isCompare ? r.compValue : r.value;
        return val !== null ? { idx: i, x: xFor(i), y: yFor(val), val } : null;
      });
      const segments = [];
      let cur = [];
      pts.forEach((p) => {
        if (p) {
          cur.push(p);
        } else if (cur.length) {
          segments.push(cur);
          cur = [];
        }
      });
      if (cur.length) segments.push(cur);

      if (!segments.length) return "";

      let out = "";
      const gradId = isCompare ? "msa-grad-comp" : "msa-grad-prim";

      // Soft area fill only for single model and strictly over contiguous segments of length >= 2
      if (!isCompare && !compareModel) {
        for (const seg of segments) {
          if (seg.length >= 2) {
            const d = smoothPath(seg.map((p) => [p.x, p.y]));
            const baseY = padT + plotH;
            const areaD = `${d} L ${seg[seg.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${seg[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`;
            out += `<path d="${areaD}" fill="url(#${gradId})" />`;
          }
        }
      }

      // Faint dashed bridge across missing (null) gaps so eye can trace trend without false zeros
      for (let s = 0; s < segments.length - 1; s++) {
        const a = segments[s][segments[s].length - 1];
        const b = segments[s + 1][0];
        out += `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${color}" stroke-width="1.4" stroke-dasharray="3 3.5" opacity="0.34" />`;
      }

      // Solid smooth curve per contiguous segment
      for (const seg of segments) {
        if (seg.length >= 2) {
          const d = smoothPath(seg.map((p) => [p.x, p.y]));
          out += `<path d="${d}" fill="none" stroke="${color}" stroke-width="${isCompare ? "1.8" : "2.15"}" ${isCompare ? 'stroke-dasharray="4 2.5"' : ""} stroke-linecap="round" stroke-linejoin="round" />`;
        }
      }

      // Data point markers
      const showDots = n <= 14 || isCompare;
      if (showDots) {
        for (const seg of segments) {
          for (const p of seg) {
            if (seg.length === 1) {
              // Emphasize isolated single data point
              out += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="6.2" fill="${color}" opacity="0.2" />`;
              out += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.6" fill="${color}" stroke="var(--bg-elevated)" stroke-width="1.6" />`;
            } else if (!isCompare) {
              out += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.8" fill="var(--bg-elevated)" stroke="${color}" stroke-width="1.8" />`;
            } else {
              out += `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.3" fill="${color}" stroke="var(--bg-elevated)" stroke-width="1.3" />`;
            }
          }
        }
      }

      // Subtle hollow tick marker on baseline for missing buckets (honest "no sample")
      if (!isCompare && n <= 14) {
        for (let i = 0; i < n; i++) {
          if (pts[i] === null) {
            const x = xFor(i);
            const y = padT + plotH - 2.5;
            out += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.4" fill="var(--bg-elevated)" stroke="var(--text-3)" stroke-width="1.1" opacity="0.65" />`;
          }
        }
      }

      return `<g data-series="${esc(keyName)}">${out}</g>`;
    };

    // 主模型恒定使用橙色实线，对比模型恒定使用蓝色虚线（速度与首字延迟口径完全一致）
    const primColor = COLOR_PRIMARY;
    const defsSvg = `
      <defs>
        <linearGradient id="msa-grad-prim" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${primColor}" stop-opacity="0.24" />
          <stop offset="100%" stop-color="${primColor}" stop-opacity="0.01" />
        </linearGradient>
      </defs>
    `;

    const compSvg = compareModel ? buildSeriesSvg(compareModel, COLOR_COMPARE, true) : "";
    const primSvg = buildSeriesSvg(selectedModel, primColor, false);

    // Active selection highlight indicator (when user clicked a day/hour in chart or list)
    let pinnedMarkerSvg = "";
    const focusKey = hoverBucketKey || selectedBucketKey;
    if (focusKey) {
      const fIdx = rows.findIndex((r) => r.key === focusKey);
      if (fIdx >= 0) {
        const fx = xFor(fIdx);
        const fr = rows[fIdx];
        pinnedMarkerSvg += `<line x1="${fx.toFixed(1)}" y1="${padT}" x2="${fx.toFixed(1)}" y2="${(padT + plotH).toFixed(1)}" stroke="var(--text-3)" stroke-width="1" stroke-dasharray="2.5 2.5" opacity="${hoverBucketKey ? "0.72" : "0.5"}" />`;
        if (fr.value !== null) {
          const fy = yFor(fr.value);
          pinnedMarkerSvg += `<circle cx="${fx.toFixed(1)}" cy="${fy.toFixed(1)}" r="6.5" fill="${primColor}" opacity="0.22" />`;
          pinnedMarkerSvg += `<circle cx="${fx.toFixed(1)}" cy="${fy.toFixed(1)}" r="3.8" fill="${primColor}" stroke="var(--bg-elevated)" stroke-width="1.6" />`;
        }
        if (compareModel && fr.compValue !== null) {
          const cy = yFor(fr.compValue);
          pinnedMarkerSvg += `<circle cx="${fx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5.5" fill="${COLOR_COMPARE}" opacity="0.22" />`;
          pinnedMarkerSvg += `<circle cx="${fx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.4" fill="${COLOR_COMPARE}" stroke="var(--bg-elevated)" stroke-width="1.5" />`;
        }
      }
    }

    const svg = `
      <svg class="chart-svg" id="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        ${defsSvg}
        ${gridSvg}
        ${medianSvg}
        ${xLabelsSvg}
        ${compSvg}
        ${primSvg}
        ${pinnedMarkerSvg}
        <g id="hover-dots"></g>
        <line id="xhair" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="var(--text-3)" stroke-width="1" stroke-dasharray="2 2" opacity="0.6" visibility="hidden" />
      </svg>
    `;

    return { svg, padL, padR, padT, padB, plotW, plotH, yMin, yMax, xFor, yFor, primColor };
  }

  function niceStep(rawStep) {
    if (!Number.isFinite(rawStep) || rawStep <= 0) return 1;
    const exp = Math.floor(Math.log10(rawStep));
    const base = Math.pow(10, exp);
    const frac = rawStep / base;
    const candidates = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    for (const c of candidates) {
      if (c >= frac) return c * base;
    }
    return 10 * base;
  }

  function niceScale(rawMax) {
    if (!Number.isFinite(rawMax) || rawMax <= 0) return 100;
    const padded = rawMax * 1.08;
    const step = niceStep(padded / 3);
    return step * 3;
  }

  // ── Rendering: Expanded Window ─────────────────────────────
  function renderWindow() {
    const preset = RANGES[range] || RANGES["7"];
    const mCfg = METRICS[metric] || METRICS.tps;
    const isTtft = metric === "ttft_ms";
    const data = extractRowsData();
    const { rows, primSeries, validCount, totalBuckets, sumTurns } = data;

    const W = Math.max(280, Math.round(lastMeasuredW || 446));
    const H = Math.max(92, Math.round(lastMeasuredH || 120));

    // Model dropdown options
    const optionsHtml = availModels.length
      ? availModels
          .map((m) => {
            const isSel = m.model === selectedModel;
            let suffix = "";
            if (m.activeInRange) {
              if (m.metricTotal !== null) suffix = ` · ${m.metricFmt}`;
              else suffix = ` · 无${mCfg.label}采样`;
            } else {
              suffix = " · 无记录";
            }
            return `<option value="${esc(m.model)}" ${isSel ? "selected" : ""}>${esc(m.model + suffix)}</option>`;
          })
          .join("")
      : `<option value="">暂无可用模型</option>`;

    const compareOptionsHtml = availModels
      .filter((m) => m.model !== selectedModel)
      .map((m) => {
        const isSel = m.model === compareModel;
        const suffix = m.activeInRange && m.metricTotal !== null ? ` · ${m.metricFmt}` : " · 无记录";
        return `<option value="${esc(m.model)}" ${isSel ? "selected" : ""}>${esc(m.model + suffix)}</option>`;
      })
      .join("");

    // Range segmented buttons (explicit order so numeric keys never reorder today)
    const rangeBtns = RANGE_ORDER.map(
      (k) => `<button type="button" data-range="${k}" class="${range === k ? "active" : ""}">${RANGES[k].label}</button>`
    ).join("");

    // Metric segmented buttons
    const metricBtns = Object.entries(METRICS)
      .map(([k, cfg]) => `<button type="button" data-metric="${k}" class="${metric === k ? "active" : ""}">${cfg.label}</button>`)
      .join("");

    // Hero KPI & period-over-period delta
    const primTotal = primSeries?.total !== null && primSeries?.total !== undefined && Number.isFinite(Number(primSeries?.total))
      ? Number(primSeries.total)
      : null;
    const prevSeries = getSeriesByModel(prevTs, selectedModel);
    const prevTotal = prevSeries?.total !== null && prevSeries?.total !== undefined && Number.isFinite(Number(prevSeries?.total))
      ? Number(prevSeries.total)
      : null;
    const periodDelta = primTotal !== null && prevTotal !== null ? computeDelta(primTotal, prevTotal, metric) : null;

    let heroNumText = "—";
    let heroNumCls = isTtft ? "kpi-num ttft" : "kpi-num";
    if (loadError && !currentTs) {
      heroNumText = "加载失败";
      heroNumCls = "kpi-num muted";
    } else if (primTotal !== null) {
      heroNumText = fmtMetricVal(primTotal, metric);
    } else {
      heroNumText = "暂无采样";
      heroNumCls = "kpi-num muted";
    }

    const deltaBadgeHtml = periodDelta
      ? `<span class="kpi-delta ${periodDelta.cls}" title="${esc(preset.prevLabel)} ${esc(periodDelta.dirWord)} ${esc(periodDelta.text)}（${esc(fmtMetricVal(prevTotal, metric))}）">${esc(periodDelta.arrow)} ${esc(periodDelta.text)}</span>`
      : "";

    let subMetaHtml = "";
    if (compareModel) {
      const compTotal = data.compSeries?.total;
      const compTxt = compTotal !== null && compTotal !== undefined && Number.isFinite(Number(compTotal))
        ? fmtMetricVal(compTotal, metric)
        : "无采样";
      subMetaHtml = `对比 <strong>${esc(fmtCompactModel(compareModel, 12))}</strong> ${esc(compTxt)}`;
    } else if (data.bestRow && range !== "today") {
      const bestVal = fmtMetricVal(data.bestRow.value, metric);
      const bestLbl = fmtBucketDateShort(data.bestRow);
      const bestWord = isTtft ? "最快" : "最高";
      subMetaHtml = `${bestWord} <strong>${esc(bestLbl)} · ${esc(bestVal)}</strong>${prevTotal !== null ? `（${esc(preset.prevLabel)} ${esc(fmtMetricVal(prevTotal, metric))}）` : ""}`;
    } else if (prevTotal !== null) {
      subMetaHtml = `${esc(preset.prevLabel)} <strong>${esc(fmtMetricVal(prevTotal, metric))}</strong>`;
    } else if (data.bestRow && range === "today") {
      subMetaHtml = `最快时段 <strong>${esc(fmtBucketDateShort(data.bestRow))} · ${esc(fmtMetricVal(data.bestRow.value, metric))}</strong>`;
    } else {
      subMetaHtml = `${esc(preset.short)}${esc(mCfg.fullLabel)}中位数`;
    }

    const sampleMetaText = range === "today"
      ? `今日 ${data.activeHoursCount} 个时段有采样 · ${sumTurns.toLocaleString("zh-CN")} 轮`
      : `${validCount}/${totalBuckets || rows.length} 天有采样 · ${sumTurns.toLocaleString("zh-CN")} 轮`;

    // Chart rendering
    const chartGeom = renderTrendSvg(data, W, H);
    const hasAnyChartVal = validCount > 0 || (compareModel && rows.some((r) => r.compValue !== null));

    let emptyOverlayHtml = "";
    if (loadError && !currentTs) {
      emptyOverlayHtml = `
        <div class="chart-empty">
          <span>速度数据加载失败</span>
          <div class="chart-empty-actions">
            <button type="button" class="chart-empty-btn" id="btn-empty-retry">重新加载</button>
          </div>
        </div>`;
    } else if (!loading && !hasAnyChartVal) {
      const hasOtherRange = range !== "30" && catalogModels.length > 0;
      emptyOverlayHtml = `
        <div class="chart-empty">
          <span><strong>${esc(selectedModel || "所选模型")}</strong> 在「${esc(preset.label)}」暂无${esc(mCfg.fullLabel)}采样</span>
          <span style="font-size:10px;opacity:0.85">仅统计有效流式解码请求（剔除异常挂起样本）</span>
          <div class="chart-empty-actions">
            ${range !== "7" ? `<button type="button" class="chart-empty-btn" data-jump-range="7">看近7天</button>` : ""}
            ${range !== "30" ? `<button type="button" class="chart-empty-btn" data-jump-range="30">看近30天</button>` : ""}
            ${!hasOtherRange ? "" : `<button type="button" class="chart-empty-btn" id="btn-clear-pin">换活跃模型</button>`}
          </div>
        </div>`;
    }

    const legendInlineHtml = compareModel
      ? `<div class="chart-inline-legend">
           <span><i class="leg-line solid" style="background:${COLOR_PRIMARY}"></i>${esc(fmtCompactModel(selectedModel, 14))}</span>
           <span><i class="leg-line dashed" style="border-top-color:${COLOR_COMPARE}"></i>${esc(fmtCompactModel(compareModel, 14))}</span>
         </div>`
      : "";

    // Breakdown list rows
    let listRows = [...rows];
    if (range === "today") {
      // Today: only list active hours (never spam empty midnight rows)
      listRows = listRows.filter((r) => r.value !== null || r.compValue !== null || r.turns > 0 || r.compTurns > 0);
    } else if (range === "30" && onlyActive30) {
      listRows = listRows.filter((r) => r.value !== null || r.compValue !== null || r.turns > 0 || r.compTurns > 0);
    }

    if (sortOrder === "desc") {
      listRows.reverse();
    }

    // Scale max for list micro-bars
    const maxBarVal = Math.max(
      1e-6,
      ...rows.map((r) => r.value || 0),
      ...(compareModel ? rows.map((r) => r.compValue || 0) : [])
    );

    const listHtml = listRows.length
      ? listRows
          .map((r) => {
            const isSel = selectedBucketKey === r.key;
            const hasVal = r.value !== null;
            const isEmpty = !hasVal && r.compValue === null;
            const pct = hasVal ? Math.max(6, Math.round((r.value / maxBarVal) * 100)) : 0;
            const compPct = compareModel && r.compValue !== null ? Math.max(6, Math.round((r.compValue / maxBarVal) * 100)) : 0;

            let tagHtml = "";
            if (r.isBest) tagHtml = `<span class="day-tag best">${isTtft ? "最快" : "最高"}</span>`;
            else if (r.isWorst) tagHtml = `<span class="day-tag worst">${isTtft ? "最慢" : "最低"}</span>`;
            else if (!hasVal && r.turns > 0) tagHtml = `<span class="day-tag miss">无测速</span>`;
            else if (isEmpty) tagHtml = `<span class="day-tag miss">无采样</span>`;

            let deltaHtml = `<span class="day-delta flat">—</span>`;
            if (r.delta) {
              const tipRef = r.prevRefLabel ? `较 ${r.prevRefLabel}` : "";
              deltaHtml = `<span class="day-delta ${r.delta.cls}" title="${esc(tipRef)} ${esc(r.delta.dirWord)} ${esc(r.delta.text)}">${esc(r.delta.arrow)}${esc(r.delta.shortText)}</span>`;
            }

            const turnsTxt = r.turns > 0
              ? `${r.turns >= 10000 ? fmtTokens(r.turns) : r.turns.toLocaleString("zh-CN")}轮`
              : "—";
            const rowTitle = `${fmtBucketDateFull(r)} · ${selectedModel}: ${r.valueFmt}${compareModel ? ` / ${compareModel}: ${r.compValueFmt}` : ""}${r.turns > 0 ? ` · ${r.turns}轮 · ${fmtTokens(r.tokens)} tok` : ""}`;

            return `
              <div class="day-row${isSel ? " active" : ""}${isEmpty ? " empty-day" : ""}" data-bkey="${esc(r.key)}" title="${esc(rowTitle)}">
                <div class="day-col-date">
                  <span class="day-date-txt${isTodayDate(r.key) ? " is-today" : ""}">${esc(fmtBucketDateShort(r))}</span>
                  ${tagHtml}
                </div>
                <div class="day-col-bar">
                  <div class="bar-track"><div class="bar-fill${hasVal ? "" : " empty"}" style="width:${pct}%"></div></div>
                  ${compareModel ? `<div class="bar-track sub"><div class="bar-fill sub${r.compValue !== null ? "" : " empty"}" style="width:${compPct}%"></div></div>` : ""}
                </div>
                <div class="day-col-vals">
                  <span class="day-speed${hasVal ? "" : " empty"}">${esc(r.valueFmt)}</span>
                  ${compareModel ? `<span class="day-speed-sub">${esc(r.compValueFmt)}</span>` : ""}
                  ${deltaHtml}
                  <span class="day-turns">${esc(turnsTxt)}</span>
                </div>
              </div>
            `;
          })
          .join("")
      : `<div class="list-empty">${loading ? "正在加载明细…" : range === "today" ? "今天该模型暂无速度采样记录" : "当前筛选下暂无明细记录"}</div>`;

    const closeLbl = inPip ? "收回" : "收起";
    const hasOtherModels = availModels.filter((m) => m.model !== selectedModel).length > 0;

    root.innerHTML = `
      <div class="win${compareModel ? " is-comparing" : ""}" data-no-drag>
        <div class="win-head">
          <div class="win-title-wrap">
            <span class="win-title">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
              模型速度分析
            </span>
            <span class="win-sub-badge">${esc(preset.short)} · ${esc(mCfg.fullLabel)}</span>
          </div>
          <div class="head-acts">
            <button type="button" class="btn-icon${loading ? " spinning" : ""}" id="btn-ref" title="刷新速度数据" aria-label="刷新">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
            </button>
            <button type="button" class="btn-flat" id="btn-col">${closeLbl}</button>
          </div>
        </div>

        <div class="ctrl-row">
          <div class="select-wrap">
            <i class="select-swatch primary"></i>
            <select id="sel-model" aria-label="选择模型" title="选择要分析的模型">${optionsHtml}</select>
            <span class="select-arrow"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></span>
          </div>
          <button type="button" class="btn-compare${compareModel ? " active" : ""}" id="btn-compare" title="${compareModel ? "取消模型对比" : "增加一个模型同屏对比"}">
            ${compareModel ? "对比中" : "+ 对比"}
          </button>
          <div class="seg alt" id="seg-metric">${metricBtns}</div>
        </div>
        ${
          compareModel
            ? `<div class="compare-bar">
                 <i class="select-swatch primary" style="position:static;flex-shrink:0"></i>
                 <span class="compare-prim-name" title="${esc(selectedModel)}">${esc(selectedModel)}</span>
                 <span class="compare-vs">vs</span>
                 <div class="select-wrap">
                   <i class="select-swatch compare"></i>
                   <select id="sel-compare" aria-label="选择对比模型" title="选择对比模型">${compareOptionsHtml}</select>
                   <span class="select-arrow"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></span>
                 </div>
                 <button type="button" class="compare-x" id="btn-compare-x" title="关闭对比" aria-label="关闭对比">×</button>
               </div>`
            : ""
        }

        <div class="kpi-row">
          <div class="kpi-left">
            <div class="seg" id="seg-range">${rangeBtns}</div>
            <div class="kpi-meta">${esc(sampleMetaText)}</div>
          </div>
          <div class="kpi-right">
            <div class="kpi-main">
              <span class="${heroNumCls}">${esc(heroNumText)}</span>
              ${deltaBadgeHtml}
            </div>
            <div class="kpi-sub">${subMetaHtml}</div>
          </div>
        </div>

        <div class="chart-card${loading && currentTs ? " is-loading" : ""}" id="chart-card">
          ${loading && currentTs ? `<span class="loading-pill">更新中…</span>` : ""}
          ${legendInlineHtml}
          <div class="chart-body" id="chart-body">
            ${chartGeom.svg || `<div class="chart-empty">暂无趋势数据</div>`}
            ${emptyOverlayHtml}
            <div class="chart-tip" id="chart-tip" hidden></div>
          </div>
        </div>

        <div class="list-card">
          <div class="list-head">
            <span class="list-title">
              ${esc(range === "today" ? "今日各时段速度" : preset.listTitle)}
              <span class="list-hint">点击行定位曲线</span>
            </span>
            <div class="list-tools">
              ${
                range === "30"
                  ? `<button type="button" class="mini-toggle${onlyActive30 ? " on" : ""}" id="btn-filter30" title="${onlyActive30 ? "切换显示全部30天" : "仅显示有采样的日期"}">${onlyActive30 ? `有数据 (${validCount})` : `全部 (${rows.length})`}</button>`
                  : ""
              }
              <button type="button" class="mini-toggle" id="btn-sort" title="切换时间排序">${sortOrder === "desc" ? "最新在前 ↓" : "最早在前 ↑"}</button>
            </div>
          </div>
          <div class="list-body" id="list-body">${listHtml}</div>
        </div>
      </div>
    `;

    bindWindowEvents(data, chartGeom, W, H);
    void hasOtherModels;
  }

  function bindWindowEvents(data, geom, W, H) {
    const preset = RANGES[range] || RANGES["7"];

    // ResizeObserver on chart-card to redraw SVG sharply when resized or PiP
    const cardEl = document.getElementById("chart-card");
    if (cardEl) {
      const measure = () => {
        if (roFrame) return;
        roFrame = requestAnimationFrame(() => {
          roFrame = 0;
          if (!expanded) return;
          const body = document.getElementById("chart-body");
          if (!body) return;
          const cw = Math.round(body.clientWidth);
          const ch = Math.round(body.clientHeight);
          if (cw > 200 && ch > 70 && (Math.abs(cw - lastMeasuredW) > 6 || Math.abs(ch - lastMeasuredH) > 6)) {
            lastMeasuredW = cw;
            lastMeasuredH = ch;
            renderWindow();
          }
        });
      };
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver?.disconnect();
        resizeObserver = new ResizeObserver(measure);
        resizeObserver.observe(cardEl);
      } else {
        requestAnimationFrame(measure);
      }
    } else if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }

    // Header buttons
    document.getElementById("btn-col")?.addEventListener("click", (e) => {
      e.stopPropagation();
      MimoPlugin.ui.collapse();
    });
    document.getElementById("btn-ref")?.addEventListener("click", async (e) => {
      e.stopPropagation();
      loading = true;
      paintLoading();
      try {
        if (typeof MimoPlugin.refresh === "function") {
          await MimoPlugin.refresh().catch(() => {});
        }
        await loadCatalog(true);
      } finally {
        await loadData(true);
      }
    });

    // Model selector
    document.getElementById("sel-model")?.addEventListener("change", (e) => {
      const next = e.target.value;
      if (!next || next === selectedModel) return;
      selectedModel = next;
      pinnedModel = true;
      selectedBucketKey = "";
      if (compareModel === selectedModel) {
        const alt = availModels.find((m) => m.model !== selectedModel);
        compareModel = alt ? alt.model : "";
      }
      persistPrefs({ model: selectedModel, pinnedModel: true, compareModel });
      render(true);
      loadData(false);
    });

    // Compare model selector
    document.getElementById("sel-compare")?.addEventListener("change", (e) => {
      const next = e.target.value;
      if (!next || next === compareModel) return;
      compareModel = next;
      selectedBucketKey = "";
      persistPrefs({ compareModel });
      render(true);
      loadData(false);
    });

    // Toggle compare mode
    const closeCompare = () => {
      compareModel = "";
      persistPrefs({ compareModel: "" });
      render(true);
      loadData(false);
    };
    document.getElementById("btn-compare-x")?.addEventListener("click", (e) => {
      e.stopPropagation();
      closeCompare();
    });
    document.getElementById("btn-compare")?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (compareModel) {
        closeCompare();
      } else {
        const others = availModels.filter((m) => m.model !== selectedModel);
        if (!others.length) {
          MimoPlugin.ui.notify("暂无其他可对比模型", "info");
          return;
        }
        const nextComp = (others.find((m) => m.activeInRange && m.metricTotal !== null) || others[0]).model;
        compareModel = nextComp;
        persistPrefs({ compareModel });
        render(true);
        loadData(false);
      }
    });

    // Range segmented buttons
    root.querySelectorAll("#seg-range [data-range]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const next = btn.dataset.range;
        if (range === next) return;
        range = next;
        selectedBucketKey = "";
        hoverBucketKey = "";
        persistPrefs({ range });
        render(true);
        loadData(false);
      });
    });

    // Metric segmented buttons
    root.querySelectorAll("#seg-metric [data-metric]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const next = btn.dataset.metric;
        if (metric === next) return;
        metric = next;
        selectedBucketKey = "";
        hoverBucketKey = "";
        persistPrefs({ metric });
        render(true);
        loadData(false);
      });
    });

    // Empty-state quick actions
    document.getElementById("btn-empty-retry")?.addEventListener("click", () => loadData(true));
    root.querySelectorAll("[data-jump-range]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const next = btn.dataset.jumpRange;
        if (!RANGES[next]) return;
        range = next;
        selectedBucketKey = "";
        persistPrefs({ range });
        render(true);
        loadData(false);
      });
    });
    document.getElementById("btn-clear-pin")?.addEventListener("click", () => {
      pinnedModel = false;
      selectedModel = "";
      selectedBucketKey = "";
      persistPrefs({ model: "", pinnedModel: false });
      loadData(true);
    });

    // List tools
    document.getElementById("btn-sort")?.addEventListener("click", (e) => {
      e.stopPropagation();
      sortOrder = sortOrder === "desc" ? "asc" : "desc";
      persistPrefs({ sortOrder });
      render(true);
    });
    document.getElementById("btn-filter30")?.addEventListener("click", (e) => {
      e.stopPropagation();
      onlyActive30 = !onlyActive30;
      persistPrefs({ onlyActive30 });
      render(true);
    });

    // List row click & hover -> sync with chart
    const listBody = document.getElementById("list-body");
    listBody?.querySelectorAll(".day-row[data-bkey]").forEach((rowEl) => {
      rowEl.addEventListener("mouseenter", () => {
        hoverBucketKey = rowEl.dataset.bkey || "";
        updateChartFocusOnly(data, geom);
      });
      rowEl.addEventListener("mouseleave", () => {
        hoverBucketKey = "";
        updateChartFocusOnly(data, geom);
      });
      rowEl.addEventListener("click", (e) => {
        e.stopPropagation();
        const k = rowEl.dataset.bkey || "";
        selectedBucketKey = selectedBucketKey === k ? "" : k;
        render(true);
      });
    });

    // Chart mousemove / click -> crosshair, tooltip, and click-to-pin list row
    const svg = document.getElementById("chart-svg");
    const xhair = document.getElementById("xhair");
    const hoverDots = document.getElementById("hover-dots");
    const tip = document.getElementById("chart-tip");
    const body = document.getElementById("chart-body");
    const rows = data.rows;

    if (svg && xhair && tip && body && rows.length > 0 && hasFiniteRows(rows)) {
      const showBucketAt = (idx, clientX, clientY) => {
        const clampedIdx = Math.max(0, Math.min(rows.length - 1, idx));
        const r = rows[clampedIdx];
        const xi = geom.xFor(clampedIdx);
        xhair.setAttribute("x1", xi.toFixed(1));
        xhair.setAttribute("x2", xi.toFixed(1));
        xhair.setAttribute("visibility", "visible");

        if (hoverDots) {
          let dots = "";
          if (r.value !== null) {
            const cy = geom.yFor(r.value);
            dots += `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="6.8" fill="${geom.primColor}" opacity="0.22" />`;
            dots += `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.8" fill="${geom.primColor}" stroke="var(--bg-elevated)" stroke-width="1.6" />`;
          }
          if (compareModel && r.compValue !== null) {
            const cy = geom.yFor(r.compValue);
            dots += `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="6" fill="${COLOR_COMPARE}" opacity="0.22" />`;
            dots += `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.4" fill="${COLOR_COMPARE}" stroke="var(--bg-elevated)" stroke-width="1.5" />`;
          }
          if (r.value === null && (!compareModel || r.compValue === null)) {
            dots += `<circle cx="${xi.toFixed(1)}" cy="${(geom.padT + geom.plotH - 2.5).toFixed(1)}" r="3.4" fill="var(--bg-elevated)" stroke="var(--text-2)" stroke-width="1.4" />`;
          }
          hoverDots.innerHTML = dots;
        }

        const deltaTag = r.delta
          ? `<span class="chart-tip-tag ${r.delta.cls === "up" ? "up" : r.delta.cls === "down" ? "down" : ""}">${esc(r.delta.arrow)} ${esc(r.delta.text)}</span>`
          : "";
        const primRow = `<div class="chart-tip-row"><span>${esc(fmtCompactModel(selectedModel, 15))}</span><strong>${esc(r.valueFmt)}</strong></div>`;
        const compRow = compareModel
          ? `<div class="chart-tip-row"><span>${esc(fmtCompactModel(compareModel, 15))}</span><strong>${esc(r.compValueFmt)}</strong></div>`
          : "";
        const metaRow = `<div class="chart-tip-meta"><span>${r.turns > 0 ? `${r.turns.toLocaleString("zh-CN")} 轮 · ${fmtTokens(r.tokens)} tok` : "无调用"}</span>${r.prevRefLabel && r.delta ? `<span>较${esc(r.prevRefLabel)}</span>` : ""}</div>`;

        tip.innerHTML = `<div class="chart-tip-head"><span>${esc(fmtBucketDateFull(r))}</span>${deltaTag}</div>${primRow}${compRow}${metaRow}`;
        tip.hidden = false;

        const bodyRect = body.getBoundingClientRect();
        const tipW = tip.offsetWidth;
        const tipH = tip.offsetHeight;
        let left = clientX - bodyRect.left + 11;
        if (left + tipW > bodyRect.width - 4) {
          left = clientX - bodyRect.left - tipW - 11;
        }
        left = Math.max(4, Math.min(bodyRect.width - tipW - 4, left));
        const top = Math.max(4, Math.min(bodyRect.height - tipH - 4, clientY - bodyRect.top - tipH / 2));
        tip.style.left = left + "px";
        tip.style.top = top + "px";
      };

      let lastHoverIdx = -1;
      svg.addEventListener("mousemove", (ev) => {
        const rect = svg.getBoundingClientRect();
        const relX = ((ev.clientX - rect.left) / rect.width) * W;
        const clamped = Math.max(geom.padL, Math.min(W - geom.padR, relX));
        const idx = rows.length <= 1
          ? 0
          : Math.round(((clamped - geom.padL) / Math.max(1, geom.plotW)) * (rows.length - 1));
        showBucketAt(idx, ev.clientX, ev.clientY);
        const bounded = Math.max(0, Math.min(rows.length - 1, idx));
        if (bounded !== lastHoverIdx) {
          lastHoverIdx = bounded;
          hoverBucketKey = rows[bounded]?.key || "";
          syncListHoverHighlight(hoverBucketKey);
        }
      });

      svg.addEventListener("click", (ev) => {
        const rect = svg.getBoundingClientRect();
        const relX = ((ev.clientX - rect.left) / rect.width) * W;
        const clamped = Math.max(geom.padL, Math.min(W - geom.padR, relX));
        const idx = rows.length <= 1
          ? 0
          : Math.round(((clamped - geom.padL) / Math.max(1, geom.plotW)) * (rows.length - 1));
        const r = rows[Math.max(0, Math.min(rows.length - 1, idx))];
        if (!r) return;
        selectedBucketKey = selectedBucketKey === r.key ? "" : r.key;
        render(true);
        // Scroll corresponding row into view inside the list
        if (selectedBucketKey) {
          requestAnimationFrame(() => {
            const target = listBody?.querySelector(`.day-row[data-bkey="${CSS.escape(selectedBucketKey)}"]`);
            target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
          });
        }
      });

      svg.addEventListener("mouseleave", () => {
        xhair.setAttribute("visibility", "hidden");
        if (hoverDots) hoverDots.innerHTML = "";
        tip.hidden = true;
        hoverBucketKey = "";
        lastHoverIdx = -1;
        syncListHoverHighlight("");
        updateChartFocusOnly(data, geom);
      });
    }

    void preset;
  }

  function hasFiniteRows(rows) {
    return (rows || []).some((r) => r.value !== null || (compareModel && r.compValue !== null));
  }

  // Lightweight highlight update when hovering list rows (avoids tearing down SVG DOM)
  function updateChartFocusOnly(data, geom) {
    const svg = document.getElementById("chart-svg");
    const xhair = document.getElementById("xhair");
    const hoverDots = document.getElementById("hover-dots");
    if (!svg || !xhair || !hoverDots || !data?.rows?.length) return;
    const key = hoverBucketKey || selectedBucketKey;
    if (!key) {
      xhair.setAttribute("visibility", "hidden");
      hoverDots.innerHTML = "";
      return;
    }
    const idx = data.rows.findIndex((r) => r.key === key);
    if (idx < 0) return;
    const r = data.rows[idx];
    const xi = geom.xFor(idx);
    xhair.setAttribute("x1", xi.toFixed(1));
    xhair.setAttribute("x2", xi.toFixed(1));
    xhair.setAttribute("visibility", "visible");
    let dots = "";
    if (r.value !== null) {
      const cy = geom.yFor(r.value);
      dots += `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="6.5" fill="${geom.primColor}" opacity="0.22" />`;
      dots += `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.6" fill="${geom.primColor}" stroke="var(--bg-elevated)" stroke-width="1.5" />`;
    }
    if (compareModel && r.compValue !== null) {
      const cy = geom.yFor(r.compValue);
      dots += `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="5.5" fill="${COLOR_COMPARE}" opacity="0.22" />`;
      dots += `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.2" fill="${COLOR_COMPARE}" stroke="var(--bg-elevated)" stroke-width="1.4" />`;
    }
    hoverDots.innerHTML = dots;
  }

  function syncListHoverHighlight(key) {
    const listBody = document.getElementById("list-body");
    if (!listBody) return;
    listBody.querySelectorAll(".day-row[data-bkey]").forEach((el) => {
      el.classList.toggle("hover-sync", !!key && el.dataset.bkey === key);
    });
  }

  // ── Render Controller & Hover Guard ────────────────────────
  function hoveringList() {
    for (const el of document.querySelectorAll(":hover")) {
      if (el.closest && el.closest(".list-body, .chart-card")) return true;
    }
    return false;
  }

  function flushPendingAutoRender() {
    clearTimeout(flushTimer);
    flushTimer = 0;
    if (!pendingAutoRender) return;
    pendingAutoRender = false;
    render(false, true);
  }

  document.addEventListener("mouseleave", flushPendingAutoRender);

  function render(force = false, isAuto = false) {
    const sig =
      (expanded ? "1|" : "0|") +
      (inPip ? "p|" : "") +
      (loading ? "l|" : "") +
      (loadError ? "e|" : "") +
      `${range}|${metric}|${selectedModel}|${compareModel}|${selectedBucketKey}|${sortOrder}|${onlyActive30}|${dataVersion}|` +
      (prevTs ? String(prevTs.generated_at || "") : "");


    if (!force && sig === lastRenderSig) return;
    if (!force && isAuto && expanded && hoveringList()) {
      pendingAutoRender = true;
      if (!flushTimer) flushTimer = setTimeout(flushPendingAutoRender, 1500);
      return;
    }
    lastRenderSig = sig;
    if (expanded) renderWindow();
    else renderPill();
  }

  function paintLoading() {
    document.getElementById("btn-ref")?.classList.toggle("spinning", loading);
    document.getElementById("chart-card")?.classList.toggle("is-loading", loading && !!currentTs);
  }

  // ── Boot ───────────────────────────────────────────────────
  async function boot() {
    const ctx = await MimoPlugin.ready();
    expanded = !!ctx?.expanded;
    inPip = !!ctx?.inPip;

    try {
      const [sRange, sMetric, sModel, sPinned, sCompare, sSort, sOnly30] = await Promise.all([
        MimoPlugin.storage.get("range", "7"),
        MimoPlugin.storage.get("metric", "tps"),
        MimoPlugin.storage.get("model", ""),
        MimoPlugin.storage.get("pinnedModel", false),
        MimoPlugin.storage.get("compareModel", ""),
        MimoPlugin.storage.get("sortOrder", "desc"),
        MimoPlugin.storage.get("onlyActive30", true),
      ]);
      if (RANGES[sRange]) range = sRange;
      if (METRICS[sMetric]) metric = sMetric;
      if (typeof sModel === "string") selectedModel = sModel;
      pinnedModel = !!sPinned && !!selectedModel;
      if (typeof sCompare === "string" && sCompare !== selectedModel) compareModel = sCompare;
      if (sSort === "desc" || sSort === "asc") sortOrder = sSort;
      if (typeof sOnly30 === "boolean") onlyActive30 = sOnly30;
    } catch (_) {}

    if (expanded) MimoPlugin.ui.autoResize(false);
    else MimoPlugin.ui.autoResize(true);

    render(true);
    await loadData(false);

    MimoPlugin.on("expand", ({ expanded: ex }) => {
      expanded = !!ex;
      hoverBucketKey = "";
      if (expanded) {
        MimoPlugin.ui.autoResize(false);
      } else {
        MimoPlugin.ui.autoResize(true);
        if (resizeObserver) {
          resizeObserver.disconnect();
          resizeObserver = null;
        }
      }
      render(true);
    });

    MimoPlugin.on("theme:change", () => {
      document.documentElement.style.background = "transparent";
      document.body.style.background = "transparent";
      render(true);
    });

    MimoPlugin.on("data:update", () => {
      if (!document.hidden) loadData(false);
    });

    // Periodic gentle refresh when visible
    setInterval(() => {
      if (!document.hidden && !loading && loadedSig) {
        loadData(false);
      }
    }, 25000);
  }

  boot();
})();
