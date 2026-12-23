(() => {
  "use strict";

  const PALETTE = [
    "var(--accent)",
    "var(--blue)",
    "var(--violet)",
    "var(--cyan)",
    "var(--green)",
    "var(--yellow)",
    "#ec4899",
    "#60a5fa",
  ];

  const GROUP_PRESETS = {
    day: { label: "按日", days: 14, pillLabel: "近14天", winRange: "近 14 天" },
    week: { label: "按周", days: 90, pillLabel: "近90天", winRange: "近 90 天" },
    month: { label: "按月", days: "all", pillLabel: "累计", winRange: "全部月份" },
    hour: { label: "按时", days: 7, pillLabel: "7日分时", winRange: "近 7 天按小时" },
  };

  const METRIC_LABELS = {
    cost: "费用",
    tokens: "Token",
    turns: "轮次",
  };

  const root = document.getElementById("root");
  let expanded = false;
  let inPip = false;
  let group = "day";
  let metric = "cost";
  let enabledModels = null;
  const cachedSeriesColor = new Map();
  let currentTs = null;
  let loading = false;
  let resizeObserver = null;
  let roFrame = 0;
  let lastMeasuredW = 0;
  let lastMeasuredH = 0;

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function currencySymbol(ts) {
    return ts?.money?.symbol || MimoPlugin.utils.getContext()?.money?.symbol || "¥";
  }

  function modelColor(name) {
    if (!cachedSeriesColor.has(name)) {
      cachedSeriesColor.set(name, PALETTE[cachedSeriesColor.size % PALETTE.length]);
    }
    return cachedSeriesColor.get(name);
  }

  function niceScaleMax(rawMax) {
    if (!Number.isFinite(rawMax) || rawMax <= 0) return 3;
    const padded = rawMax * 1.12;
    const exp = Math.floor(Math.log10(padded));
    const base = Math.pow(10, exp);
    const frac = padded / base;
    // 选择能被 3 整除的干净步长，使 4 条网格线刻度（0, 1/3, 2/3, 1）都是整洁整数
    const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    let step = base;
    for (const s of steps) {
      if (s * base * 3 >= padded) {
        step = s * base;
        break;
      }
    }
    return step * 3;
  }

  function smoothPath(points) {
    if (!points.length) return "";
    if (points.length === 1) return `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)}`;
    if (points.length === 2) return `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)} L ${points[1][0].toFixed(1)} ${points[1][1].toFixed(1)}`;
    let d = `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i === 0 ? 0 : i - 1];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2 < points.length ? i + 2 : i + 1];
      // 防止过冲到基线下方或上方极值之外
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

  function buildSparkSvg(buckets) {
    const vals = (buckets || []).map((b) => Number(b.value) || 0);
    if (vals.length < 2) return "";
    const w = 60;
    const h = 18;
    const maxV = Math.max(0.0001, ...vals);
    const pts = vals.map((v, i) => [(i / (vals.length - 1)) * w, h - 2 - (v / maxV) * (h - 4)]);
    const line = smoothPath(pts);
    const area = `${line} L ${w} ${h} L 0 ${h} Z`;
    return `<svg class="pill-spark" viewBox="0 0 ${w} ${h}" aria-hidden="true">
      <path d="${area}" fill="var(--accent-soft)" />
      <path d="${line}" fill="none" stroke="var(--accent)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>`;
  }

  function formatYAxis(v, ts) {
    const m = ts?.metric || metric;
    if (m === "cost") {
      const sym = currencySymbol(ts);
      if (v <= 0) return `${sym}0`;
      if (v >= 100) return `${sym}${v.toFixed(0)}`;
      if (v >= 10) return `${sym}${v.toFixed(v % 1 === 0 ? 0 : 1)}`;
      if (v >= 1) return `${sym}${v.toFixed(v % 1 === 0 ? 0 : 1)}`;
      return `${sym}${v.toFixed(2)}`;
    }
    if (m === "turns") {
      return v >= 10000 ? MimoPlugin.utils.formatTokens(v) : String(Math.round(v));
    }
    return MimoPlugin.utils.formatTokens(v);
  }

  function formatMetricVal(v, fmtFallback, ts) {
    const m = ts?.metric || metric;
    if (m === "cost") {
      if (fmtFallback && fmtFallback !== "—") return fmtFallback;
      const n = Number(v) || 0;
      const sym = currencySymbol(ts);
      return `${sym}${n.toFixed(2)}`;
    }
    if (m === "turns") {
      return `${Math.round(Number(v) || 0)} 轮`;
    }
    return fmtFallback && fmtFallback !== "—" ? fmtFallback : MimoPlugin.utils.formatTokens(v);
  }

  function seriesChipValue(s, ts) {
    const m = ts?.metric || metric;
    if (m === "cost") {
      if (s.priced || (Number(s.cost) || 0) > 0) {
        return { text: s.cost_fmt || MimoPlugin.utils.formatMoney(s.cost, currencySymbol(ts)), muted: false };
      }
      return { text: "未配价", muted: true };
    }
    if (m === "turns") {
      return { text: `${Number(s.turns || 0).toLocaleString("zh-CN")}轮`, muted: false };
    }
    return { text: s.tokens_fmt || MimoPlugin.utils.formatTokens(s.tokens), muted: false };
  }

  function visibleSeries(ts) {
    const all = ts?.series || [];
    const filtered = !enabledModels ? all : all.filter((s) => enabledModels.has(s.model));
    // 费用口径下跳过未配价且费用为 0 的模型，避免在 0 轴画误导线
    if ((ts?.metric || metric) === "cost") {
      return filtered.filter((s) => s.priced || (Number(s.cost) || 0) > 0);
    }
    return filtered;
  }

  function renderPill(ts) {
    const label = GROUP_PRESETS[group]?.pillLabel || "趋势";
    let valText = "…";
    if (ts) {
      if (metric === "cost") {
        const hasPriced = (ts.series || []).some((s) => s.priced || (Number(s.cost) || 0) > 0);
        valText = hasPriced ? (ts.total_cost_fmt || ts.total_fmt) : "未配价";
      } else if (metric === "tokens") {
        valText = ts.total_tokens_fmt || ts.total_fmt;
      } else if (metric === "turns") {
        valText = `${Number(ts.total_turns || 0).toLocaleString("zh-CN")}轮`;
      } else {
        valText = ts.total_fmt;
      }
    }
    const spark = ts ? buildSparkSvg(ts.buckets) : "";
    root.innerHTML = `
      <div class="pill" title="点击展开多模型趋势对比">
        <span class="pill-dot"></span>
        <span class="pill-label">${esc(label)}</span>
        <span class="pill-val">${esc(valText)}</span>
        ${spark}
        <button type="button" class="pill-btn" id="btn-exp">多曲线 ↗</button>
      </div>
    `;
    document.getElementById("btn-exp")?.addEventListener("click", (e) => {
      e.stopPropagation();
      MimoPlugin.ui.expand();
    });
  }

  function renderWindow(ts) {
    const buckets = ts?.buckets || [];
    const allSeries = ts?.series || [];
    const active = visibleSeries(ts);
    const activeMetric = ts?.metric || metric;
    const activeGroup = ts?.group || group;
    const preset = GROUP_PRESETS[activeGroup] || GROUP_PRESETS[day];
    const hasUnpricedOnly = activeMetric === "cost" && allSeries.length > 0 && active.length === 0;

    const groupBtns = Object.entries(GROUP_PRESETS)
      .map(([k, cfg]) => `<button type="button" data-group="${k}" class="${group === k ? "active" : ""}">${cfg.label}</button>`)
      .join("");

    const metricBtns = Object.entries(METRIC_LABELS)
      .map(([k, lbl]) => `<button type="button" data-metric="${k}" class="${metric === k ? "active" : ""}">${lbl}</button>`)
      .join("");

    const W = Math.max(280, Math.round(lastMeasuredW || 404));
    const H = Math.max(110, Math.round(lastMeasuredH || 146));
    const padL = 46;
    const padR = 12;
    const padT = 10;
    const padB = 22;
    const plotW = Math.max(40, W - padL - padR);
    const plotH = Math.max(40, H - padT - padB);

    const allNums = active.flatMap((s) => s.values.map((v) => (v === null || v === undefined ? 0 : Number(v))));
    const rawMax = Math.max(0, ...allNums);
    const niceMax = rawMax > 0 ? niceScaleMax(rawMax) : 1;

    let gridSvg = "";
    for (let i = 0; i <= 3; i++) {
      const frac = i / 3;
      const y = padT + plotH * frac;
      const val = niceMax * (1 - frac);
      gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border-subtle)" stroke-dasharray="3 3" stroke-width="1" opacity="0.72" />`;
      gridSvg += `<text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="9">${esc(formatYAxis(val, ts))}</text>`;
    }

    const xCount = buckets.length;
    let xLabelsSvg = "";
    if (xCount > 0) {
      const maxLabels = Math.max(3, Math.floor(plotW / 52));
      const step = Math.max(1, Math.ceil(xCount / maxLabels));
      for (let i = 0; i < xCount; i += step) {
        const x = xCount === 1 ? padL + plotW / 2 : padL + (i / (xCount - 1)) * plotW;
        xLabelsSvg += `<text x="${x.toFixed(1)}" y="${H - 4}" text-anchor="middle" fill="var(--text-3)" font-size="9">${esc(buckets[i].label)}</text>`;
      }
      if (xCount > 1 && (xCount - 1) % step !== 0) {
        xLabelsSvg += `<text x="${W - padR}" y="${H - 4}" text-anchor="end" fill="var(--text-3)" font-size="9">${esc(buckets[xCount - 1].label)}</text>`;
      }
    }

    const xFor = (idx) => (xCount <= 1 ? padL + plotW / 2 : padL + (idx / (xCount - 1)) * plotW);
    const yFor = (v) => padT + plotH * (1 - Math.max(0, Number(v) || 0) / niceMax);

    let linesSvg = "";
    const showArea = active.length === 1;
    for (const s of active) {
      const col = modelColor(s.model);
      const pts = [];
      s.values.forEach((v, idx) => {
        if (v === null || v === undefined) return;
        pts.push([xFor(idx), yFor(v)]);
      });
      if (pts.length) {
        const d = smoothPath(pts);
        if (showArea && pts.length >= 2) {
          const areaD = `${d} L ${pts[pts.length - 1][0].toFixed(1)} ${padT + plotH} L ${pts[0][0].toFixed(1)} ${padT + plotH} Z`;
          linesSvg += `<path d="${areaD}" fill="${col}" opacity="0.13" data-area="${encodeURIComponent(s.model)}" />`;
        }
        linesSvg += `<path class="series-path" data-series="${encodeURIComponent(s.model)}" d="${d}" fill="none" stroke="${col}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" />`;
        if (pts.length <= 14) {
          for (const [px, py] of pts) {
            linesSvg += `<circle class="series-dot" data-series="${encodeURIComponent(s.model)}" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="2.3" fill="${col}" />`;
          }
        }
      }
    }

    let headerTotal = "…";
    if (ts) {
      if (hasUnpricedOnly) headerTotal = "未配价";
      else if (activeMetric === "cost") headerTotal = ts.total_cost_fmt || ts.total_fmt;
      else if (activeMetric === "tokens") headerTotal = ts.total_tokens_fmt || ts.total_fmt;
      else headerTotal = `${Number(ts.total_turns || 0).toLocaleString("zh-CN")} 轮`;
    }

    const legendHtml = allSeries
      .map((s) => {
        const on = !enabledModels || enabledModels.has(s.model);
        const col = modelColor(s.model);
        const chipVal = seriesChipValue(s, ts);
        const shortName = s.model.length > 18 ? s.model.slice(0, 17) + "…" : s.model;
        const cls = ["leg-chip", on ? "" : "off", chipVal.muted ? "unpriced" : ""].filter(Boolean).join(" ");
        return `<button type="button" class="${cls}" data-model="${encodeURIComponent(s.model)}" title="${esc(s.model)} · ${esc(chipVal.text)}（点击切换显隐）">
          <span class="leg-dot" style="background:${col}"></span>
          <span>${esc(shortName)}</span>
          <span class="leg-val${chipVal.muted ? " muted" : ""}">${esc(chipVal.text)}</span>
        </button>`;
      })
      .join("");

    const closeLbl = inPip ? "收回" : "收起";
    const showResetBtn = !!enabledModels && allSeries.length > 1;

    root.innerHTML = `
      <div class="win">
        <div class="win-head">
          <div class="win-title-wrap">
            <span class="win-title">消费趋势</span>
            <span class="win-range">${esc(preset.winRange)}</span>
            <span class="win-total">${esc(headerTotal)}</span>
          </div>
          <div class="head-acts">
            <button type="button" class="btn-icon${loading ? " spinning" : ""}" id="btn-ref" title="刷新趋势数据" aria-label="刷新">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
            </button>
            <button type="button" class="btn-flat" id="btn-col">${closeLbl}</button>
          </div>
        </div>
        <div class="toolbar">
          <div class="seg" id="seg-group">${groupBtns}</div>
          <div class="seg alt" id="seg-metric">${metricBtns}</div>
        </div>
        <div class="chart-area${loading ? " is-loading" : ""}" id="chart-area">
          ${loading && ts ? `<span class="loading-pill">更新中…</span>` : ""}
          <div class="chart-body" id="chart-body">
            ${
              !ts && loading
                ? `<div class="chart-hint-overlay">正在加载趋势曲线…</div>`
                : `<svg class="chart-svg" id="chart-svg" viewBox="0 0 ${W} ${H}">
                    ${gridSvg}
                    ${xLabelsSvg}
                    ${linesSvg}
                    <g id="hover-dots"></g>
                    <line id="xhair" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="var(--text-3)" stroke-width="1" stroke-dasharray="2 2" opacity="0.6" visibility="hidden" />
                  </svg>
                  ${
                    hasUnpricedOnly
                      ? `<div class="chart-hint-overlay">当前周期模型尚未配置价格<br>可切换上方 Token / 轮次，或到「设置 → 模型价格」填写单价</div>`
                      : !buckets.length
                        ? `<div class="chart-hint-overlay">当前周期暂无消费数据</div>`
                        : ""
                  }
                  <div class="chart-tip" id="chart-tip" hidden></div>`
            }
          </div>
        </div>
        <div class="legend-wrap">
          <div class="legend" id="legend">${legendHtml || `<span style="font-size:11px;color:var(--text-3)">暂无模型数据</span>`}</div>
          ${showResetBtn ? `<button type="button" class="leg-reset" id="btn-reset-leg" title="显示全部模型">全部</button>` : ""}
        </div>
      </div>
    `;

    const areaEl = document.getElementById("chart-area");
    if (areaEl) {
      const measure = () => {
        if (roFrame) return;
        roFrame = requestAnimationFrame(() => {
          roFrame = 0;
          if (!expanded || loading) return;
          const el = document.getElementById("chart-area");
          if (!el) return;
          const cw = Math.round(el.clientWidth - 16);
          const ch = Math.round(el.clientHeight - 10);
          if (cw > 200 && ch > 90 && (Math.abs(cw - lastMeasuredW) > 8 || Math.abs(ch - lastMeasuredH) > 8)) {
            lastMeasuredW = cw;
            lastMeasuredH = ch;
            renderWindow(currentTs);
          }
        });
      };
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver?.disconnect();
        resizeObserver = new ResizeObserver(measure);
        resizeObserver.observe(areaEl);
      } else {
        requestAnimationFrame(measure);
      }
    } else if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }

    document.getElementById("btn-col")?.addEventListener("click", (e) => {
      e.stopPropagation();
      MimoPlugin.ui.collapse();
    });
    document.getElementById("btn-ref")?.addEventListener("click", (e) => {
      e.stopPropagation();
      loadData(true);
    });
    document.getElementById("btn-reset-leg")?.addEventListener("click", (e) => {
      e.stopPropagation();
      enabledModels = null;
      MimoPlugin.storage.set("enabledModels", null).catch(() => {});
      renderWindow(currentTs);
    });

    root.querySelectorAll("#seg-group [data-group]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (group === btn.dataset.group) return;
        group = btn.dataset.group;
        MimoPlugin.storage.set("group", group).catch(() => {});
        loadData();
      });
    });

    root.querySelectorAll("#seg-metric [data-metric]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (metric === btn.dataset.metric) return;
        metric = btn.dataset.metric;
        MimoPlugin.storage.set("metric", metric).catch(() => {});
        loadData();
      });
    });

    const applyHighlight = (modelName) => {
      const enc = modelName ? encodeURIComponent(modelName) : null;
      root.querySelectorAll(".series-path, .series-dot, [data-area]").forEach((el) => {
        el.style.opacity = !enc || el.dataset.series === enc || el.dataset.area === enc ? "1" : "0.16";
      });
    };

    root.querySelectorAll("#legend [data-model]").forEach((btn) => {
      btn.addEventListener("mouseenter", () => applyHighlight(decodeURIComponent(btn.dataset.model)));
      btn.addEventListener("mouseleave", () => applyHighlight(null));
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const m = decodeURIComponent(btn.dataset.model);
        if (!enabledModels) {
          enabledModels = new Set([m]);
        } else if (enabledModels.size === 1 && enabledModels.has(m)) {
          enabledModels = null;
        } else if (enabledModels.has(m)) {
          enabledModels.delete(m);
          if (enabledModels.size === 0) enabledModels = null;
        } else {
          enabledModels.add(m);
        }
        MimoPlugin.storage.set("enabledModels", enabledModels ? [...enabledModels] : null).catch(() => {});
        renderWindow(currentTs);
      });
    });

    const svg = document.getElementById("chart-svg");
    const xhair = document.getElementById("xhair");
    const hoverDots = document.getElementById("hover-dots");
    const tip = document.getElementById("chart-tip");
    const body = document.getElementById("chart-body");
    if (svg && xhair && tip && body && buckets.length && active.length) {
      svg.addEventListener("mousemove", (ev) => {
        const rect = svg.getBoundingClientRect();
        const relX = ((ev.clientX - rect.left) / rect.width) * W;
        const clamped = Math.max(padL, Math.min(W - padR, relX));
        const idx = Math.max(0, Math.min(buckets.length - 1, Math.round(((clamped - padL) / plotW) * Math.max(1, buckets.length - 1))));
        const xi = xFor(idx);
        xhair.setAttribute("x1", xi.toFixed(1));
        xhair.setAttribute("x2", xi.toFixed(1));
        xhair.setAttribute("visibility", "visible");

        const b = buckets[idx];
        const sorted = [...active].sort((a, b2) => (Number(b2.values[idx]) || 0) - (Number(a.values[idx]) || 0));
        if (hoverDots) {
          hoverDots.innerHTML = sorted
            .map((s) => {
              const v = s.values[idx];
              if (v === null || v === undefined) return "";
              const cy = yFor(v);
              const col = modelColor(s.model);
              return `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="6.5" fill="${col}" opacity="0.2" />` +
                `<circle cx="${xi.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.5" fill="${col}" stroke="var(--bg-elevated)" stroke-width="1.5" />`;
            })
            .join("");
        }

        const totalFmt = formatMetricVal(b.value, b.value_fmt, ts);
        const rows = sorted
          .map((s) => {
            const col = modelColor(s.model);
            const v = s.values[idx];
            const txt = v === null || v === undefined ? "—" : formatMetricVal(v, s.values_fmt?.[idx], ts);
            return `<div class="chart-tip-row"><span class="chart-tip-name"><i style="width:6px;height:6px;border-radius:50%;background:${col};flex-shrink:0"></i>${esc(s.model)}</span><strong>${esc(txt)}</strong></div>`;
          })
          .join("");

        tip.innerHTML = `<div class="chart-tip-date"><span>${esc(b.key)}</span><span class="chart-tip-total">${esc(totalFmt)}</span></div>${rows}`;
        tip.hidden = false;
        const bodyRect = body.getBoundingClientRect();
        const tipW = tip.offsetWidth;
        const tipH = tip.offsetHeight;
        let left = ev.clientX - bodyRect.left + 12;
        if (left + tipW > bodyRect.width - 4) {
          left = ev.clientX - bodyRect.left - tipW - 12;
        }
        left = Math.max(4, Math.min(bodyRect.width - tipW - 4, left));
        const top = Math.max(4, Math.min(bodyRect.height - tipH - 4, ev.clientY - bodyRect.top - tipH / 2));
        tip.style.left = left + "px";
        tip.style.top = top + "px";
      });
      svg.addEventListener("mouseleave", () => {
        xhair.setAttribute("visibility", "hidden");
        if (hoverDots) hoverDots.innerHTML = "";
        tip.hidden = true;
      });
    }
  }

  let lastSig = "";
  function render(ts, force = false) {
    const sig =
      (expanded ? "1|" : "0|") + (inPip ? "p|" : "") + (loading ? "l|" : "") + group + "|" + metric + "|" +
      (enabledModels ? [...enabledModels].sort().join(",") : "*") + "|" +
      (ts ? JSON.stringify(ts) : "null");
    if (!force && sig === lastSig) return;
    lastSig = sig;
    if (expanded) renderWindow(ts);
    else renderPill(ts);
  }

  // 加载态单独维护：render() 会按签名跳过重绘，只靠它收尾会把转圈/灰罩永久留在卡上
  function paintLoading() {
    document.getElementById("btn-ref")?.classList.toggle("spinning", loading);
    document.getElementById("chart-area")?.classList.toggle("is-loading", loading && !!currentTs);
  }

  async function loadData(manual = false) {
    if (loading) return;
    loading = true;
    if (expanded) {
      if (!currentTs) renderWindow(null);
      paintLoading();
    }
    try {
      const preset = GROUP_PRESETS[group] || GROUP_PRESETS.day;
      const ts = await MimoPlugin.getTimeseries({
        metric,
        group,
        days: preset.days,
        limit: 6,
        fill: true,
      });
      if (ts?.ok) {
        currentTs = ts;
        ts.series.forEach((s) => modelColor(s.model));
      }
    } catch (err) {
      MimoPlugin.ui.notify("曲线数据加载失败：" + (err?.message || err), "error");
    } finally {
      loading = false;
      render(currentTs, manual);
      paintLoading();
    }
  }

  async function boot() {
    const ctx = await MimoPlugin.ready();
    expanded = !!ctx?.expanded;
    inPip = !!ctx?.inPip;

    const [savedGroup, savedMetric, savedModels] = await Promise.all([
      MimoPlugin.storage.get("group", "day"),
      MimoPlugin.storage.get("metric", "cost"),
      MimoPlugin.storage.get("enabledModels", null),
    ]);
    if (GROUP_PRESETS[savedGroup]) group = savedGroup;
    if (METRIC_LABELS[savedMetric]) metric = savedMetric;
    if (Array.isArray(savedModels) && savedModels.length) enabledModels = new Set(savedModels);

    if (!expanded) {
      MimoPlugin.ui.autoResize(true);
    } else {
      MimoPlugin.ui.autoResize(false);
    }
    render(null, true);

    await loadData();

    MimoPlugin.on("expand", ({ expanded: ex }) => {
      expanded = !!ex;
      if (expanded) MimoPlugin.ui.autoResize(false);
      else MimoPlugin.ui.autoResize(true);
      render(currentTs, true);
    });

    MimoPlugin.on("data:update", () => loadData());
  }

  boot();
})();
