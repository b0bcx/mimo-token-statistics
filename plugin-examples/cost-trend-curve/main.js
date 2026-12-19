(() => {
  "use strict";

  const PALETTE = [
    "var(--accent)",
    "var(--blue)",
    "var(--violet)",
    "var(--cyan)",
    "var(--green)",
    "var(--yellow)",
    "#f472b6",
    "#60a5fa",
  ];

  const GROUP_PRESETS = {
    day: { label: "按日", days: 14, pillLabel: "近14天" },
    week: { label: "按周", days: 90, pillLabel: "近90天" },
    month: { label: "按月", days: "all", pillLabel: "累计" },
    hour: { label: "按时", days: 7, pillLabel: "7日分时" },
  };

  const root = document.getElementById("root");
  let expanded = false;
  let group = "day";
  let metric = "cost";
  let enabledModels = null; // null = 全部选中的系列；Set<string> = 用户手动勾选
  let cachedSeriesColor = new Map();
  let currentTs = null;
  let loading = false;

  function modelColor(name) {
    if (!cachedSeriesColor.has(name)) {
      cachedSeriesColor.set(name, PALETTE[cachedSeriesColor.size % PALETTE.length]);
    }
    return cachedSeriesColor.get(name);
  }

  function smoothPath(points) {
    if (!points.length) return "";
    if (points.length === 1) return `M ${points[0][0]} ${points[0][1]}`;
    if (points.length === 2) return `M ${points[0][0]} ${points[0][1]} L ${points[1][0]} ${points[1][1]}`;
    let d = `M ${points[0][0].toFixed(1)} ${points[0][1].toFixed(1)}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i === 0 ? 0 : i - 1];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2 < points.length ? i + 2 : i + 1];
      const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
      const cp1y = p1[1] + (p2[1] - p0[1]) / 6;
      const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
      const cp2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
    }
    return d;
  }

  function buildSparkSvg(buckets) {
    const vals = (buckets || []).map((b) => Number(b.value) || 0);
    if (vals.length < 2) return "";
    const w = 62;
    const h = 20;
    const maxV = Math.max(0.0001, ...vals);
    const pts = vals.map((v, i) => [
      (i / (vals.length - 1)) * w,
      h - 2 - (v / maxV) * (h - 4),
    ]);
    const line = smoothPath(pts);
    const area = `${line} L ${w} ${h} L 0 ${h} Z`;
    return `<svg class="pill-spark" viewBox="0 0 ${w} ${h}" aria-hidden="true">
      <path d="${area}" fill="var(--accent-soft)" />
      <path d="${line}" fill="none" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    </svg>`;
  }

  function formatYAxis(v) {
    if (metric === "cost") {
      return v >= 10 ? `¥${v.toFixed(0)}` : v >= 1 ? `¥${v.toFixed(1)}` : `¥${v.toFixed(2)}`;
    }
    return MimoPlugin.utils.formatTokens(v);
  }

  function visibleSeries(ts) {
    const all = ts?.series || [];
    if (!enabledModels) return all;
    return all.filter((s) => enabledModels.has(s.model));
  }

  function renderPill(ts) {
    const label = GROUP_PRESETS[group]?.pillLabel || "趋势";
    const valText = ts ? ts.total_fmt : "…";
    const spark = ts ? buildSparkSvg(ts.buckets) : "";
    root.innerHTML = `
      <div class="pill" data-drag-handle>
        <span class="pill-dot"></span>
        <span class="pill-label">${label}</span>
        <span class="pill-val">${valText}</span>
        ${spark}
        <button type="button" class="pill-btn" id="btn-exp">多曲线 ↗</button>
      </div>
    `;
    document.getElementById("btn-exp").addEventListener("click", () => {
      MimoPlugin.ui.expand();
    });
  }

  function renderWindow(ts) {
    const buckets = ts?.buckets || [];
    const allSeries = ts?.series || [];
    const active = visibleSeries(ts);

    const groupBtns = Object.entries(GROUP_PRESETS)
      .map(([k, cfg]) => `<button type="button" data-group="${k}" class="${group === k ? "active" : ""}">${cfg.label}</button>`)
      .join("");

    const metricBtns = `
      <button type="button" data-metric="cost" class="${metric === "cost" ? "active" : ""}">费用</button>
      <button type="button" data-metric="tokens" class="${metric === "tokens" ? "active" : ""}">Token</button>
    `;

    // SVG 图表尺寸
    const W = 388;
    const H = 126;
    const padL = 44;
    const padR = 8;
    const padT = 8;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const allNums = active.flatMap((s) => s.values.map((v) => (v === null || v === undefined ? 0 : Number(v))));
    const rawMax = Math.max(0.0001, ...allNums);
    const niceMax = rawMax * 1.12;

    let gridSvg = "";
    for (let i = 0; i <= 3; i++) {
      const frac = i / 3;
      const y = padT + plotH * frac;
      const val = niceMax * (1 - frac);
      gridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border-subtle)" stroke-dasharray="3 3" stroke-width="1" />`;
      gridSvg += `<text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="9">${formatYAxis(val)}</text>`;
    }

    // X 轴标签（均匀抽稀，最多 6 个）
    const xCount = buckets.length;
    let xLabelsSvg = "";
    if (xCount > 0) {
      const step = Math.max(1, Math.ceil(xCount / 6));
      for (let i = 0; i < xCount; i += step) {
        const x = xCount === 1 ? padL + plotW / 2 : padL + (i / (xCount - 1)) * plotW;
        xLabelsSvg += `<text x="${x.toFixed(1)}" y="${H - 4}" text-anchor="middle" fill="var(--text-3)" font-size="9">${buckets[i].label}</text>`;
      }
      if (xCount > 1 && (xCount - 1) % step !== 0) {
        const x = padL + plotW;
        xLabelsSvg += `<text x="${x.toFixed(1)}" y="${H - 4}" text-anchor="end" fill="var(--text-3)" font-size="9">${buckets[xCount - 1].label}</text>`;
      }
    }

    const xFor = (idx) => (xCount <= 1 ? padL + plotW / 2 : padL + (idx / (xCount - 1)) * plotW);
    const yFor = (v) => padT + plotH * (1 - (Number(v) || 0) / niceMax);

    let linesSvg = "";
    for (const s of active) {
      const col = modelColor(s.model);
      const pts = [];
      s.values.forEach((v, idx) => {
        if (v === null || v === undefined) return;
        pts.push([xFor(idx), yFor(v)]);
      });
      if (pts.length) {
        linesSvg += `<path d="${smoothPath(pts)}" fill="none" stroke="${col}" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" />`;
        if (pts.length <= 14) {
          for (const [px, py] of pts) {
            linesSvg += `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="2.4" fill="${col}" />`;
          }
        }
      }
    }

    const legendHtml = allSeries
      .map((s) => {
        const on = !enabledModels || enabledModels.has(s.model);
        const col = modelColor(s.model);
        const shortName = s.model.length > 18 ? s.model.slice(0, 17) + "…" : s.model;
        return `<button type="button" class="leg-chip ${on ? "" : "off"}" data-model="${encodeURIComponent(s.model)}" title="${s.model} · ${s.total_fmt}">
          <span class="leg-dot" style="background:${col}"></span>
          <span>${shortName}</span>
          <span style="color:var(--text-3)">${s.total_fmt}</span>
        </button>`;
      })
      .join("");

    root.innerHTML = `
      <div class="win">
        <div class="win-head" data-drag-handle>
          <div class="win-title-wrap">
            <span class="win-title">消费趋势</span>
            <span class="win-total">${ts ? ts.total_fmt : "…"}</span>
          </div>
          <button type="button" class="icon-pill" id="btn-col">收起</button>
        </div>
        <div class="toolbar">
          <div class="seg" id="seg-group">${groupBtns}</div>
          <div class="seg" id="seg-metric">${metricBtns}</div>
        </div>
        <div class="chart-area" id="chart-area">
          ${
            loading
              ? `<div class="loading-box">加载中…</div>`
              : `<svg class="chart-svg" id="chart-svg" viewBox="0 0 ${W} ${H}">
                  ${gridSvg}
                  ${xLabelsSvg}
                  ${linesSvg}
                  <line id="xhair" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="var(--text-3)" stroke-width="1" stroke-dasharray="2 2" visibility="hidden" />
                </svg>
                <div class="chart-tip" id="chart-tip" hidden></div>`
          }
        </div>
        <div class="legend" id="legend">${legendHtml || `<span style="font-size:11px;color:var(--text-3)">暂无模型数据</span>`}</div>
      </div>
    `;

    document.getElementById("btn-col")?.addEventListener("click", () => MimoPlugin.ui.collapse());

    root.querySelectorAll("#seg-group [data-group]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        group = btn.dataset.group;
        await MimoPlugin.storage.set("group", group);
        await loadData();
      });
    });

    root.querySelectorAll("#seg-metric [data-metric]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        metric = btn.dataset.metric;
        await MimoPlugin.storage.set("metric", metric);
        await loadData();
      });
    });

    root.querySelectorAll("#legend [data-model]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const m = decodeURIComponent(btn.dataset.model);
        if (!enabledModels) {
          // 第一次点某个模型：只高亮该模型（切换单模型查看）
          enabledModels = new Set([m]);
        } else if (enabledModels.size === 1 && enabledModels.has(m)) {
          // 再点同一个：恢复全部多曲线
          enabledModels = null;
        } else if (enabledModels.has(m)) {
          enabledModels.delete(m);
          if (enabledModels.size === 0) enabledModels = null;
        } else {
          enabledModels.add(m);
        }
        await MimoPlugin.storage.set("enabledModels", enabledModels ? [...enabledModels] : null);
        renderWindow(currentTs);
      });
    });

    // Hover 十字准线提示
    const svg = document.getElementById("chart-svg");
    const xhair = document.getElementById("xhair");
    const tip = document.getElementById("chart-tip");
    const area = document.getElementById("chart-area");
    if (svg && xhair && tip && area && buckets.length) {
      svg.addEventListener("mousemove", (ev) => {
        const rect = svg.getBoundingClientRect();
        const relX = ((ev.clientX - rect.left) / rect.width) * W;
        const clamped = Math.max(padL, Math.min(W - padR, relX));
        const idx = Math.round(((clamped - padL) / plotW) * Math.max(1, buckets.length - 1));
        const xi = xFor(idx);
        xhair.setAttribute("x1", xi.toFixed(1));
        xhair.setAttribute("x2", xi.toFixed(1));
        xhair.setAttribute("visibility", "visible");

        const b = buckets[idx];
        const rows = active
          .map((s) => {
            const val = s.values_fmt[idx] || "—";
            return `<div class="chart-tip-row"><span style="display:inline-flex;align-items:center;gap:4px"><i style="width:6px;height:6px;border-radius:50%;background:${modelColor(s.model)}"></i>${s.model}</span><strong>${val}</strong></div>`;
          })
          .join("");
        tip.innerHTML = `<div class="chart-tip-date">${b.key} · 合计 ${b.value_fmt}</div>${rows}`;
        tip.hidden = false;
        const left = Math.min(area.clientWidth - tip.offsetWidth - 4, Math.max(4, ev.clientX - area.getBoundingClientRect().left + 10));
        const top = Math.min(area.clientHeight - tip.offsetHeight - 4, Math.max(4, ev.clientY - area.getBoundingClientRect().top - 12));
        tip.style.left = left + "px";
        tip.style.top = top + "px";
      });
      svg.addEventListener("mouseleave", () => {
        xhair.setAttribute("visibility", "hidden");
        tip.hidden = true;
      });
    }
  }

  async function loadData() {
    if (loading) return;
    loading = true;
    if (expanded && !currentTs) renderWindow(null);
    try {
      const preset = GROUP_PRESETS[group] || GROUP_PRESETS.day;
      const ts = await MimoPlugin.getTimeseries({
        metric,
        group,
        days: preset.days,
        limit: 5,
        fill: true,
      });
      if (ts?.ok) {
        currentTs = ts;
        ts.series.forEach((s) => modelColor(s.model));
      }
    } catch (err) {
      MimoPlugin.ui.notify("曲线数据加载失败：" + err.message, "error");
    } finally {
      loading = false;
      if (expanded) renderWindow(currentTs);
      else renderPill(currentTs);
    }
  }

  async function boot() {
    const ctx = await MimoPlugin.ready();
    expanded = !!ctx.expanded;

    const [savedGroup, savedMetric, savedModels] = await Promise.all([
      MimoPlugin.storage.get("group", "day"),
      MimoPlugin.storage.get("metric", "cost"),
      MimoPlugin.storage.get("enabledModels", null),
    ]);
    if (GROUP_PRESETS[savedGroup]) group = savedGroup;
    if (savedMetric === "cost" || savedMetric === "tokens") metric = savedMetric;
    if (Array.isArray(savedModels) && savedModels.length) enabledModels = new Set(savedModels);

    if (!expanded) {
      MimoPlugin.ui.autoResize(true);
      renderPill(null);
    } else {
      MimoPlugin.ui.autoResize(false);
      renderWindow(null);
    }

    await loadData();

    MimoPlugin.on("expand", ({ expanded: ex }) => {
      expanded = !!ex;
      if (expanded) {
        MimoPlugin.ui.autoResize(false);
        renderWindow(currentTs);
      } else {
        MimoPlugin.ui.autoResize(true);
        renderPill(currentTs);
      }
    });

    MimoPlugin.on("data:update", () => loadData());
  }

  boot();
})();
