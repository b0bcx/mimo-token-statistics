/* MiMo Token Statistics — frontend app */
(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function systemTheme() {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function readStoredDays() {
    const raw = sessionStorage.getItem("mimo-ts-days") || "";
    return raw ? raw.split(",").filter(Boolean) : [];
  }

  function readStoredHours() {
    const raw = sessionStorage.getItem("mimo-ts-hours") || "";
    return raw
      ? raw
          .split(",")
          .map((x) => Number(x))
          .filter((x) => Number.isFinite(x))
      : [];
  }

  function readRefreshSec() {
    const n = Number(localStorage.getItem("mimo-ts-refresh") || 15);
    return [5, 10, 15, 30, 60].includes(n) ? n : 15;
  }

  function readShiftMulti() {
    return localStorage.getItem("mimo-ts-shift-multi") !== "0";
  }

  function readFollowSystem() {
    // 默认跟随系统；用户关闭后写 "0"
    return localStorage.getItem("mimo-ts-follow-system") !== "0";
  }

  function persistDaySelection() {
    if (state.selectedDayDates.length) {
      sessionStorage.setItem("mimo-ts-days", state.selectedDayDates.join(","));
    } else {
      sessionStorage.removeItem("mimo-ts-days");
    }
  }

  function persistHourSelection() {
    if (state.selectedHours.length) {
      sessionStorage.setItem("mimo-ts-hours", state.selectedHours.join(","));
    } else {
      sessionStorage.removeItem("mimo-ts-hours");
    }
  }

  const state = {
    range: localStorage.getItem("mimo-ts-range") || "7",
    data: null,
    sessions: [],
    autoRefresh: true,
    refreshSec: readRefreshSec(),
    shiftMulti: readShiftMulti(),
    followSystem: readFollowSystem(),
    timer: null,
    search: "",
    sort: localStorage.getItem("mimo-ts-sort") || "last",
    modelFilter: "",
    projectFilter: "",
    sessionLimit: Number(localStorage.getItem("mimo-ts-limit") || 5),
    modelLimit: Number(localStorage.getItem("mimo-ts-model-limit") || 5),
    projectLimit: Number(localStorage.getItem("mimo-ts-project-limit") || 5),
    modelSort: localStorage.getItem("mimo-ts-model-sort") || "tokens",
    projectSort: localStorage.getItem("mimo-ts-project-sort") || "tokens",
    theme: readFollowSystem() ? systemTheme() : (localStorage.getItem("mimo-ts-theme") || systemTheme()),
    selectedDayDates: readStoredDays(),
    selectedHours: readStoredHours(),
    heatmapWeeks: [],
    hourlyDay: null,
    hourlyReqId: 0,
    hourlySig: "",
    openModel: sessionStorage.getItem("mimo-ts-open-model") || null,
    openProject: sessionStorage.getItem("mimo-ts-open-project") || null,
    // 当前列表展示所用的数据源（区间 or 选中日期）
    rankModels: null,
    rankProjects: null,
  };

  function persistOpenRanks() {
    if (state.openModel) sessionStorage.setItem("mimo-ts-open-model", state.openModel);
    else sessionStorage.removeItem("mimo-ts-open-model");
    if (state.openProject) sessionStorage.setItem("mimo-ts-open-project", state.openProject);
    else sessionStorage.removeItem("mimo-ts-open-project");
  }

  function setOpenModel(name) {
    state.openModel = name;
    persistOpenRanks();
  }

  function setOpenProject(name) {
    state.openProject = name;
    persistOpenRanks();
  }

  function currentRankModels() {
    return state.rankModels || state.data?.by_model || [];
  }

  function currentRankProjects() {
    return state.rankProjects || state.data?.by_project || [];
  }

  // softer palette, closer to rank bars / not neon
  const MODEL_COLORS = ["#ff6a00", "#5b8def", "#3a9e9e", "#8b6fc7", "#4f9e6e", "#7a8798"];

  function animateHourly(fn, quick = false) {
    const el = $("#hourly-chart");
    if (!el) {
      fn?.();
      return;
    }
    el.classList.add("animate");
    el.classList.toggle("quick", quick);
    try {
      fn?.();
    } finally {
      setTimeout(() => {
        el.classList.remove("animate");
        el.classList.remove("quick");
      }, quick ? 240 : 620);
    }
  }

  // 内容换代统一走这个短过渡：时长压在一次交互之后，连续切换也不会互相追尾
  function swapIn(el) {
    if (!el) return;
    el.classList.remove("swap-in");
    void el.offsetWidth; // 强制重排，让动画在连续更新时能重放
    el.classList.add("swap-in");
  }

  // 返回是否真的换了内容：没换就不动 DOM，调用方也就不能重复绑监听器
  function setHtmlAnimated(el, html) {
    if (!el) return false;
    if (el.innerHTML === html) return false;
    el.innerHTML = html;
    swapIn(el);
    return true;
  }

  // ── utils ─────────────────────────────────────────────────
  const APP_VERSION = "1.1.1"; // 与 server.py 的 VERSION 对齐，用于发现「服务未重启」

  const settingsOpen = () =>
    !!document.querySelector("#settings-modal")?.classList.contains("open");
  const drawerOpen = () => !!document.querySelector("#drawer")?.classList.contains("open");

  function formatTok(n) {
    n = Number(n) || 0;
    if (!n) return "0";
    if (n >= 1e8) {
      let s = (n / 1e8).toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
      return s + "亿";
    }
    if (n >= 1e4) {
      let s = (n / 1e4).toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
      return s + "万";
    }
    return n.toLocaleString("zh-CN");
  }

  function exact(n) {
    return (Number(n) || 0).toLocaleString("zh-CN");
  }

  function moneySymbol() {
    return state.data?.money?.symbol || "¥";
  }

  // 与后端 format_money 保持一致的分档，避免同一个数字两种写法
  function money(v) {
    const n = Number(v) || 0;
    const sym = moneySymbol();
    if (n <= 0) return sym + "0";
    if (n < 0.01) return sym + n.toFixed(4);
    if (n < 1) return sym + n.toFixed(3);
    if (n < 1000) return sym + n.toFixed(2);
    return sym + n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatTps(v) {
    const n = Number(v);
    if (!n) return "—";
    return `${round1(n)} t/s`;
  }

  // 一条价目都没匹配上时显示「—」，避免把未配价读成免费
  function costLabel(obj) {
    if (!obj) return "—";
    if (obj.priced_n === 0 && !(Number(obj.cost) > 0)) return "—";
    return obj.cost_fmt || money(obj.cost);
  }

  function formatMs(ms) {
    const n = Number(ms);
    if (!n || n < 0) return "—";
    if (n < 1000) return `${Math.round(n)}ms`;
    return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}s`;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function debounce(fn, ms = 200) {
    let t;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  function shortPath(p) {
    if (!p) return "";
    const parts = String(p).replace(/[\\/]+$/, "").split(/[\\/]/);
    if (parts.length <= 2) return p;
    return "…/" + parts.slice(-2).join("/");
  }

  function heatLevel(pct) {
    if (!pct || pct <= 0) return 0;
    if (pct <= 15) return 1;
    if (pct <= 35) return 2;
    if (pct <= 65) return 3;
    return 4;
  }

  // ── theme ─────────────────────────────────────────────────
  function applyTheme() {
    document.documentElement.setAttribute("data-theme", state.theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute(
      "content",
      state.theme === "light" ? "#f3f5f8" : "#0b1017"
    );
  }

  function toggleTheme() {
    // 跟随系统开启时，手动切换会关闭跟随并记住手动主题
    if (state.followSystem) {
      state.followSystem = false;
      localStorage.setItem("mimo-ts-follow-system", "0");
      syncSettingsControls();
    }
    state.theme = state.theme === "light" ? "dark" : "light";
    localStorage.setItem("mimo-ts-theme", state.theme);
    applyTheme();
  }

  // 主题跟随系统变化
  try {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
      if (!state.followSystem) return;
      state.theme = e.matches ? "dark" : "light";
      applyTheme();
    });
  } catch (_) {}

  // 断点切换（手机横竖屏等）后，按实际格宽重排月份标签
  window.addEventListener(
    "resize",
    debounce(() => {
      if (state.heatmapWeeks?.length) layoutHeatmapMonths(state.heatmapWeeks);
    }, 120)
  );

  // ── API ───────────────────────────────────────────────────
  async function fetchJSON(url) {
    const res = await fetch(url, { cache: "no-store", credentials: "same-origin" });
    if (res.status === 401) {
      if (!location.pathname.startsWith("/login")) location.href = "/login";
      throw new Error("需要登录");
    }
    if (!res.ok) {
      let msg = "HTTP " + res.status;
      try {
        const j = await res.json();
        if (j.error) msg = j.error;
      } catch (_) {}
      throw new Error(msg);
    }
    return res.json();
  }

  async function loadOverview() {
    const btn = $("#btn-refresh");
    if (btn) btn.disabled = true;
    // 首次运行没有解析缓存时要扫一遍整个数据库，给个说明免得以为卡死
    const slowHint = setTimeout(() => {
      const cell = document.querySelector("#session-tbody .loading-row td");
      if (cell) cell.textContent = "首次运行要解析本机数据库，会慢一些…";
    }, 1200);
    try {
      const data = await fetchJSON(`/api/overview?range=${encodeURIComponent(state.range)}`);
      state.data = data;
      if (data.ok) {
        state.sessions = data.by_session || [];
        renderAll(data);
        // 页面从磁盘读、服务端代码要重启才更新：版本不一致时新配置会保存后丢失
        const stale = data.version && data.version !== APP_VERSION;
        if (stale) {
          showBanner(
            `统计服务运行的是 v${data.version}，页面是 v${APP_VERSION}。请重启统计服务（关闭命令行窗口后重新运行「启动统计服务.bat」），否则价格表、谷时字典等新配置保存后会丢失。`,
            true
          );
        } else {
          hideBanner();
        }
      } else {
        showBanner(data.error || "加载失败", true);
      }
    } catch (err) {
      showBanner("无法连接统计服务：" + err.message + "。请确认 server.py 正在运行。", true);
    } finally {
      clearTimeout(slowHint);
      if (btn) btn.disabled = false;
    }
  }

  // 预取其它时间范围，减少点击后的等待
  async function prefetchRanges() {
    // 先预热最重的 all，再其它轻量范围
    if (state.range !== "all") {
      try {
        await fetch(`/api/overview?range=all`, { cache: "no-store", credentials: "same-origin" });
      } catch (_) {}
    }
    const light = ["7", "14", "30", "today", "90"].filter((r) => r !== state.range);
    for (const r of light) {
      try {
        await fetch(`/api/overview?range=${r}`, { cache: "no-store", credentials: "same-origin" });
      } catch (_) {}
    }
  }

  async function loadHealth() {
    try {
      const h = await fetchJSON("/api/health");
      const dbEl = $("#footer-db");
      if (h.ok && dbEl) {
        dbEl.textContent = `DB ${exact(h.messages)} 条消息 · ${exact(h.sessions)} 个会话`;
      }
    } catch (_) {}
  }

  function showBanner(msg, isError = false) {
    const el = $("#status-banner");
    if (!el) return;
    el.hidden = false;
    el.classList.toggle("error", isError);
    el.textContent = msg;
  }

  function hideBanner() {
    const el = $("#status-banner");
    if (el) el.hidden = true;
  }

  // ── tooltip / hover card ──────────────────────────────────
  function showTooltip(ev, html) {
    const tip = $("#chart-tooltip");
    if (!tip) return;
    tip.hidden = false;
    tip.innerHTML = html;
    tip.style.transform = "none";

    const rect = tip.getBoundingClientRect();
    const pad = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // 默认在指针上方水平居中；靠边时向内收，避免被视口裁切
    let left = ev.clientX - rect.width / 2;
    if (left + rect.width > vw - pad) left = vw - pad - rect.width;
    if (left < pad) left = pad;

    let top = ev.clientY - rect.height - 10;
    if (top < pad) top = Math.min(ev.clientY + 16, vh - rect.height - pad);

    tip.style.left = Math.round(left) + "px";
    tip.style.top = Math.round(Math.max(pad, top)) + "px";
  }

  function hideTooltip() {
    const tip = $("#chart-tooltip");
    if (tip) tip.hidden = true;
  }

  function showHoverCard(ev, html) {
    const card = $("#hover-card");
    if (!card) return;
    card.hidden = false;
    card.innerHTML = html;
    const rect = card.getBoundingClientRect();
    let x = ev.clientX + 14;
    let y = ev.clientY + 10;
    if (x + rect.width > window.innerWidth - 8) x = ev.clientX - rect.width - 10;
    if (y + rect.height > window.innerHeight - 8) y = ev.clientY - rect.height - 10;
    card.style.left = Math.max(8, x) + "px";
    card.style.top = Math.max(8, y) + "px";
  }

  function hideHoverCard() {
    const card = $("#hover-card");
    if (card) card.hidden = true;
  }

  // ── render root ───────────────────────────────────────────
  function renderAll(data) {
    renderKPI(data);
    renderDailyChart(data);
    // 已选中日历时，时段活跃 / 排行由选中日期驱动，避免自动刷新时闪回区间汇总
    if (!state.selectedDayDates.length) {
      animateHourly(() => renderHourly(data));
      const hsub0 = $("#hourly-sub");
      if (hsub0) hsub0.textContent = `${data.range_label || ""} · 按小时`;
      renderModels(data.by_model || []);
      renderProjects(data.by_project || []);
      populateModelFilter(data);
      state.sessions = data.by_session || [];
      renderSessions();
      const msub0 = $("#models-sub");
      const psub0 = $("#projects-sub");
      const ssub0 = $("#sessions-sub");
      if (msub0) msub0.textContent = data.range_label || "";
      if (psub0) psub0.textContent = data.range_label || "";
      if (ssub0) ssub0.textContent = data.range_label || "";
    }
    renderInsights(data);

    const sub = $("#chart-sub");
    if (sub) sub.textContent = `最近 ${data.heat_days || data.chart_days} 天`;

    const ft = $("#footer-time");
    if (ft) {
      ft.textContent = "更新于 " + new Date(data.generated_at).toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    }
  }

  function renderKPI(data) {
    const t = data.totals || {};
    const touched = new Set();
    const set = (id, text) => {
      const el = $(id);
      if (!el || el.textContent === text) return;
      el.textContent = text;
      const card = el.closest(".kpi-card");
      if (card) touched.add(card);
    };
    set("#kpi-today", formatTok(t.today));
    set("#kpi-today-meta", `${exact(t.today)} tokens`);
    set("#kpi-total", t.fmt || formatTok(t.tokens));
    set("#kpi-total-meta", `${exact(t.tokens)} tokens · 日均 ${t.avg_daily_fmt}`);
    set("#kpi-turns", exact(t.turns));
    set("#kpi-turns-meta", `${t.sessions || 0} 会话 · 次均 ${t.avg_per_turn_fmt}`);
    set("#kpi-cache", (t.cache_hit ?? 0) + "%");
    set("#kpi-cache-meta", `入 ${formatTok(t.input)} · 出 ${formatTok(t.output)} · 缓存 ${formatTok(t.cache)}`);

    const configured = Number(data.money?.configured) || 0;
    set("#kpi-cost", configured ? t.cost_fmt || money(t.cost) : "—");
    if (!configured) {
      set("#kpi-cost-meta", "未配置价格 · 在设置里添加");
    } else if (t.cost > 0) {
      const avg = data.chart_days ? t.cost / data.chart_days : 0;
      set("#kpi-cost-meta", `日均 ${money(avg)} · ${configured} 条价目`);
    } else {
      set("#kpi-cost-meta", "本期无已配价模型的消耗");
    }

    set("#kpi-speed", formatTps(t.tps));
    set("#kpi-speed-meta", `首字 ${formatMs(t.ttft_ms)} · ${exact(t.speed_n)} 次采样`);

    touched.forEach((card) => swapIn(card));
  }

  // ── daily calendar heatmap ────────────────────────────────
  function layoutHeatmapMonths(weeks) {
    const el = $("#heatmap-grid");
    const monthsEl = $("#heatmap-months");
    if (!el || !monthsEl || !weeks?.length) return;
    const cs = getComputedStyle(el);
    const heatGap = parseFloat(cs.columnGap || cs.gap) || 0;
    const heatCellRaw = cs.gridAutoColumns;
    const heatCellW =
      parseFloat(heatCellRaw) ||
      el.querySelector(".hm-cell")?.getBoundingClientRect().width ||
      16;
    const cellPitch = heatCellW + heatGap;
    const monthNames = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"];
    let mHtml = "";
    let wi = 0;
    let lastMo = -1;
    weeks.forEach((week) => {
      const first = week.find((d) => d);
      if (first) {
        const mo = Number(first.date.slice(5, 7)) - 1;
        if (mo !== lastMo) {
          lastMo = mo;
          mHtml += `<span style="left:${wi * cellPitch}px">${monthNames[mo]}</span>`;
        }
      }
      wi += 1;
    });
    monthsEl.innerHTML = mHtml;
    monthsEl.style.width = `${Math.max(0, weeks.length * cellPitch - heatGap)}px`;
  }

  function renderDailyChart(data) {
    const el = $("#heatmap-grid");
    const empty = $("#chart-empty");
    if (!el) return;
    const weeks = data.heatmap_weeks || [];
    const hasAny = weeks.some((w) => w.some((d) => d && d.tokens > 0));
    if (!weeks.length || !hasAny) {
      el.innerHTML = "";
      state.heatmapWeeks = [];
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;
    state.heatmapWeeks = weeks;

    const heatDaysFlat = [];
    let html = "";
    let lastMonth = -1;

    weeks.forEach((week) => {
      week.forEach((d) => {
        if (!d) {
          html += `<div class="hm-cell blank" aria-hidden="true"></div>`;
          return;
        }
        heatDaysFlat.push(d);
        const lvl = heatLevel(d.pct);
        const cls = [
          "hm-cell",
          `hm-l${lvl}`,
          d.tokens > 0 ? "has-data" : "",
          d.is_today ? "today" : "",
          state.selectedDayDates.includes(d.date) ? "selected" : "",
        ]
          .filter(Boolean)
          .join(" ");
        const tip = `${d.date} · ${exact(d.tokens)} tokens · ${d.turns} 轮`;
        html += `<button type="button" class="${cls}" data-date="${d.date}" aria-label="${escapeHtml(tip)}"></button>`;
      });
    });
    el.innerHTML = html;
    layoutHeatmapMonths(weeks);

    // 窄屏时默认露出最近日期（今天）
    const scrollBox = el.closest(".heatmap-scroll");
    if (scrollBox) {
      scrollBox.scrollLeft = scrollBox.scrollWidth;
    }

    el.querySelectorAll(".hm-cell").forEach((cell) => {
      if (cell.classList.contains("blank")) return;
      const d = heatDaysFlat.find((x) => x.date === cell.dataset.date);
      const tipHtml = () => {
        if (!d) return "";
        const models = (d.models || []).slice(0, 3);
        return `
          <div class="tt-title">${escapeHtml(d.date)}${d.is_today ? " · 今天" : ""}</div>
          <div class="tt-row"><span>消耗</span><strong>${formatTok(d.tokens)}（${exact(d.tokens)}）</strong></div>
          <div class="tt-row"><span>预估费用</span><strong>${escapeHtml(d.cost_fmt || money(d.cost))}</strong></div>
          <div class="tt-row"><span>预估生成速度</span><strong>${formatTps(d.tps)}</strong></div>
          <div class="tt-row"><span>首 token</span><strong>${formatMs(d.ttft_ms)}</strong></div>
          <div class="tt-row"><span>请求 / 次均</span><strong>${exact(d.turns)} 次/${d.avg_fmt || formatTok(d.turns ? d.tokens / d.turns : 0)}</strong></div>
          <div class="tt-row"><span>入/出/缓存</span><strong>${formatTok(d.input)} / ${formatTok(d.output)} / ${formatTok(d.cache)}</strong></div>
          <div class="tt-row"><span>命中率</span><strong>${d.cache_hit ?? 0}%</strong></div>
          ${models.map((m) => `<div class="tt-row"><span>${escapeHtml(m.model)}</span><strong>${m.share}%</strong></div>`).join("")}`;
      };
      cell.addEventListener("mousemove", (ev) => showTooltip(ev, tipHtml()));
      cell.addEventListener("mouseenter", (ev) => showTooltip(ev, tipHtml()));
      cell.addEventListener("mouseleave", hideTooltip);
      cell.addEventListener("click", (ev) => {
        if (!d) return;
        ev.preventDefault();
        ev.stopPropagation();
        try { window.getSelection()?.removeAllRanges(); } catch (_) {}
        const list = state.selectedDayDates.slice();
        if (ev.shiftKey && state.shiftMulti) {
          const idx = list.indexOf(d.date);
          if (idx >= 0) list.splice(idx, 1);
          else list.push(d.date);
          list.sort();
          state.selectedDayDates = list;
          persistDaySelection();
          el.querySelectorAll(".hm-cell").forEach((c) =>
            c.classList.toggle("selected", state.selectedDayDates.includes(c.dataset.date))
          );
          if (!list.length) closeDayDetail();
          else applyDaySelection();
          return;
        }
        // 普通点击：单选 / 再点取消
        if (list.length === 1 && list[0] === d.date) {
          closeDayDetail();
          return;
        }
        state.selectedDayDates = [d.date];
        persistDaySelection();
        el.querySelectorAll(".hm-cell").forEach((c) =>
          c.classList.toggle("selected", c.dataset.date === d.date)
        );
        applyDaySelection();
      });
    });

    if (state.selectedDayDates.length) {
      applyDaySelection();
    }
  }

  function selectedDayObjects(heatDaysFlat) {
    return state.selectedDayDates
      .map((date) => heatDaysFlat.find((d) => d.date === date))
      .filter(Boolean);
  }

  function modelDetailHoverHtml(d) {
    const tokens = Number(d.tokens) || 0;
    const share = Number(d.share) || 0;
    const turns = Number(d.turns) || 0;
    const costFmt = costLabel({ cost_fmt: d.cost_fmt, priced_n: d.priced_n, cost: 0 });
    const tps = Number(d.tps) || 0;
    return `
      <div class="hc-title">${escapeHtml(d.model || "")}</div>
      <div class="hc-row"><span>消耗</span><strong>${formatTok(tokens)}（${exact(tokens)}）</strong></div>
      <div class="hc-row"><span>预估费用</span><strong>${escapeHtml(costFmt)}</strong></div>
      <div class="hc-row"><span>占比</span><strong>${share}%</strong></div>
      ${turns ? `<div class="hc-row"><span>请求 / 次均</span><strong>${exact(turns)} 次/${formatTok(tokens / turns)}</strong></div>` : ""}
      ${tps ? `<div class="hc-row"><span>速度 / 首字</span><strong>${formatTps(tps)} · ${formatMs(d.ttft_ms)}</strong></div>` : ""}
      <div class="hc-row"><span>入/出/缓存</span><strong>${formatTok(Number(d.input) || 0)} / ${formatTok(Number(d.output) || 0)} / ${formatTok(Number(d.cache) || 0)}</strong></div>
      <div class="hc-row"><span>命中率</span><strong>${Number(d.cache_hit) || 0}%</strong></div>`;
  }

  function modelHoverAttrs(m) {
    return `data-model="${escapeHtml(m.model)}" data-tokens="${m.tokens}" data-share="${m.share || 0}" data-turns="${m.turns || 0}" data-input="${m.input || 0}" data-output="${m.output || 0}" data-cache="${m.cache || 0}" data-cache-hit="${m.cache_hit || 0}" data-cost-fmt="${escapeHtml(m.cost_fmt || "")}" data-priced="${m.priced_n || 0}" data-tps="${m.tps || ""}" data-ttft="${m.ttft_ms ?? ""}"`;
  }

  function bindDayDetailHover(root) {
    root.querySelectorAll("[data-model]").forEach((row) => {
      const payload = {
        model: row.dataset.model,
        tokens: row.dataset.tokens,
        share: row.dataset.share,
        turns: row.dataset.turns,
        input: row.dataset.input,
        output: row.dataset.output,
        cache: row.dataset.cache,
        cache_hit: row.dataset.cacheHit,
        cost_fmt: row.dataset.costFmt,
        priced_n: Number(row.dataset.priced) || 0,
        tps: row.dataset.tps,
        ttft_ms: row.dataset.ttft,
      };
      const html = modelDetailHoverHtml(payload);
      row.addEventListener("mousemove", (ev) => showHoverCard(ev, html));
      row.addEventListener("mouseenter", (ev) => showHoverCard(ev, html));
      row.addEventListener("mouseleave", hideHoverCard);
    });
  }

  function renderDayDetailPanel(payload, title) {
    const box = $("#day-detail");
    if (!box) return;
    openDetailPanel(box);
    const dateEl = $("#day-detail-date");
    const statsEl = $("#day-detail-stats");
    if (dateEl) dateEl.textContent = title;
    if (statsEl) {
      const avg = payload.avg_fmt || formatTok(payload.turns ? payload.tokens / payload.turns : 0);
      setHtmlAnimated(
        statsEl,
        `
        <div class="ss-row">
          <div class="ss-item"><span class="ss-l">消耗</span><span class="ss-v">${escapeHtml(payload.fmt || formatTok(payload.tokens))}</span><span class="ss-x">${exact(payload.tokens)}</span></div>
          <div class="ss-item"><span class="ss-l">预估费用</span><span class="ss-v">${escapeHtml(payload.cost_fmt || money(payload.cost))}</span></div>
          <div class="ss-item"><span class="ss-l">预估生成速度</span><span class="ss-v">${formatTps(payload.tps)}</span></div>
          <div class="ss-item"><span class="ss-l">首 token</span><span class="ss-v">${formatMs(payload.ttft_ms)}</span></div>
          <div class="ss-item"><span class="ss-l">请求</span><span class="ss-v">${exact(payload.turns)}</span></div>
          <div class="ss-item"><span class="ss-l">次均</span><span class="ss-v">${escapeHtml(avg)}</span></div>
          <div class="ss-item"><span class="ss-l">命中率</span><span class="ss-v">${payload.cache_hit ?? 0}%</span></div>
        </div>
        <div class="ss-io"><span>入 ${formatTok(payload.input)}</span><span>出 ${formatTok(payload.output)}</span><span>缓存 ${formatTok(payload.cache)}</span></div>`
      );
      statsEl.dataset.filled = "1";
    }
    const modelsEl = $("#day-detail-models");
    if (!modelsEl) return;
    const models = payload.models || [];
    if (!models.length) {
      modelsEl.innerHTML = `<div style="color:var(--text-3);font-size:12px">无消耗</div>`;
      return;
    }
    const modelsHtml = models
      .map((m, i) =>
        rankRow({
          name: m.model,
          meta: `${formatTok(m.tokens)} · ${m.share}%`,
          pct: m.share,
          fillClass: `model-${i % 4}`,
          dataAttrs: modelHoverAttrs(m),
        })
      )
      .join("");
    if (setHtmlAnimated(modelsEl, modelsHtml)) bindDayDetailHover(modelsEl);
  }

  function applyDaySelection() {
    const dates = state.selectedDayDates.slice();
    if (!dates.length) {
      closeDayDetail();
      return;
    }
    syncDaysDetail(dates);
  }

  function selectionLabel(dates) {
    if (dates.length === 1) return dates[0];
    if (dates.length <= 3) return dates.join(", ");
    return `${dates[0]} … ${dates[dates.length - 1]} · ${dates.length} 天`;
  }

  function restoreRangeRanks() {
    const data = state.data;
    if (!data) return;
    renderModels(data.by_model || []);
    renderProjects(data.by_project || []);
    populateModelFilter(data);
    state.sessions = data.by_session || [];
    renderSessions();
    const msub = $("#models-sub");
    const psub = $("#projects-sub");
    const ssub = $("#sessions-sub");
    if (msub) msub.textContent = data.range_label || "";
    if (psub) psub.textContent = data.range_label || "";
    if (ssub) ssub.textContent = data.range_label || "";
  }

  function applySelectedDayRanks(d) {
    const days = state.selectedDayDates;
    const label = `${selectionLabel(days)} · 仅该区间`;
    renderModels(d.by_model || []);
    renderProjects(d.by_project || []);
    populateModelFilter({ by_model: d.by_model || [], by_project: d.by_project || [] });
    state.sessions = d.by_session || [];
    renderSessions();
    const msub = $("#models-sub");
    const psub = $("#projects-sub");
    const ssub = $("#sessions-sub");
    if (msub) msub.textContent = label;
    if (psub) psub.textContent = label;
    if (ssub) ssub.textContent = label;
  }

  async function syncDaysDetail(dates) {
    const box = $("#day-detail");
    openDetailPanel(box);
    const dateEl = $("#day-detail-date");
    const statsEl = $("#day-detail-stats");
    const modelsEl = $("#day-detail-models");
    const label = selectionLabel(dates);
    if (dateEl) dateEl.textContent = dates.length === 1 ? dates[0] : `${dates.join(", ")} · ${dates.length} 天`;
    // 只有面板还是空的时候才显示占位；已有内容就原地等新数据，切换时不再先清空再重填
    if (statsEl && !statsEl.dataset.filled) {
      statsEl.innerHTML = `<div style="color:var(--text-3);font-size:12px">汇总中…</div>`;
    }
    const reqId = ++state.hourlyReqId;
    try {
      const d = await fetchJSON(`/api/days-hourly?dates=${encodeURIComponent(dates.join(","))}`);
      if (reqId !== state.hourlyReqId || JSON.stringify(state.selectedDayDates) !== JSON.stringify(dates)) return;
      if (!d.ok) return;
      renderDayDetailPanel(
        {
          tokens: d.tokens || d.total,
          fmt: d.total_fmt,
          turns: d.turns,
          avg_fmt: d.avg_fmt,
          cache_hit: d.cache_hit,
          input: d.input,
          output: d.output,
          cache: d.cache,
          cost: d.cost,
          cost_fmt: d.cost_fmt,
          tps: d.tps,
          ttft_ms: d.ttft_ms,
          models: d.models,
        },
        dates.length === 1 ? dates[0] : `${dates.join(", ")} · ${dates.length} 天`
      );
      const hsub = $("#hourly-sub");
      if (hsub) hsub.textContent = `${label} · 按小时`;
      animateHourly(
        () =>
          renderHourly({
            hourly: d.hourly || [],
            hourly_models: d.hourly_models || [],
            insights: {
              peak_hour:
                d.peak_hour != null
                  ? { hour: d.peak_hour, fmt: formatTokenFromHour(d.hourly, d.peak_hour) }
                  : null,
            },
          }),
        true
      );
      // 模型 / 项目 / 会话跟随选中日期
      applySelectedDayRanks(d);
    } catch (_) {}
  }

  function openDetailPanel(box) {
    if (!box) return;
    box.hidden = false;
    box.classList.add("open");
  }

  function closeDetailPanel(box) {
    if (!box) return;
    box.classList.remove("open");
    box.hidden = true;
  }

  function closeDayDetail() {
    state.selectedDayDates = [];
    persistDaySelection();
    const box = $("#day-detail");
    closeDetailPanel(box);
    // 收起后清掉内容，下次打开重新显示「汇总中」，不会先闪一眼上一天的数
    const statsEl = $("#day-detail-stats");
    if (statsEl) {
      delete statsEl.dataset.filled;
      statsEl.innerHTML = "";
    }
    $$(".hm-cell.selected").forEach((c) => c.classList.remove("selected"));
    restoreRangeRanks();
    syncHourlyForDays(null);
  }

  async function syncHourlyForDays(dates) {
    const base = state.data;
    const hsub = $("#hourly-sub");
    const reqId = ++state.hourlyReqId;
    const el = $("#hourly-chart");
    if (el) el.classList.add("animate");
    const key = dates && dates.length ? dates.join(",") : "";
    state.hourlyDay = key || null;

    if (!key) {
      if (base) {
        animateHourly(() => renderHourly(base));
        if (hsub) hsub.textContent = `${base.range_label || ""} · 按小时`;
      }
      return;
    }
    if (hsub) {
      hsub.textContent =
        dates.length === 1 ? `${dates[0]} · 按小时` : `${dates.join(", ")} · 按小时`;
    }
    try {
      const url =
        dates.length === 1
          ? `/api/day-hourly?date=${encodeURIComponent(dates[0])}`
          : `/api/days-hourly?dates=${encodeURIComponent(dates.join(","))}`;
      const d = await fetchJSON(url);
      if (reqId !== state.hourlyReqId || (state.selectedDayDates.join(",") || "") !== key) return;
      if (!d.ok) {
        if (base) renderHourly(base);
        return;
      }
      animateHourly(() =>
        renderHourly({
          hourly: d.hourly || [],
          hourly_models: d.hourly_models || [],
          insights: {
            peak_hour:
              d.peak_hour != null
                ? {
                    hour: d.peak_hour,
                    fmt: formatTokenFromHour(d.hourly, d.peak_hour),
                  }
                : null,
          },
        })
      );
    } catch (_) {
      if (reqId === state.hourlyReqId && base) renderHourly(base);
    } finally {
      setTimeout(() => el?.classList.remove("animate"), 620);
    }
  }

  function formatTokenFromHour(hours, hour) {
    const h = (hours || []).find((x) => x.hour === hour);
    return h?.fmt || "0";
  }

  // ── hourly stacked bars by model ──────────────────────────
  let hourlyCache = { hours: [], models: [], peakHour: null };

  function buildHourlyShell(el, hours, modelNames, peakHour) {
    el.innerHTML = hours
      .map((h) => {
        const selected = state.selectedHours.includes(h.hour) ? " selected" : "";
        const peak = h.hour === peakHour ? " peak" : "";
        return `
          <div class="hour-col${peak}${selected}" tabindex="0" data-hour="${h.hour}" style="--i:${h.hour}">
            <div class="hour-bar-area">
              <div class="hour-bars" style="height:0%"></div>
            </div>
            <div class="hour-label">${h.hour}</div>
          </div>`;
      })
      .join("");

    const tipHtml = (h) => {
      const item = hourlyCache.hours.find((x) => x.hour === h);
      if (!item) return "";
      const stacks = (item.stacks || []).filter((s) => s.tokens > 0).slice(0, 5);
      const sum = stacks.reduce((a, s) => a + s.tokens, 0) || 1;
      const tin = stacks.reduce((a, s) => a + (s.input || 0), 0);
      const tout = stacks.reduce((a, s) => a + (s.output || 0), 0);
      const tcache = stacks.reduce((a, s) => a + (s.cache || 0), 0);
      return `
        <div class="tt-title">${String(h).padStart(2, "0")}:00</div>
        <div class="tt-row"><span>消耗</span><strong>${formatTok(item.tokens)}（${exact(item.tokens)}）</strong></div>
        <div class="tt-row"><span>预估费用</span><strong>${escapeHtml(item.cost_fmt || money(item.cost))}</strong></div>
        <div class="tt-row"><span>预估生成速度</span><strong>${formatTps(item.tps)}</strong></div>
        <div class="tt-row"><span>首 token</span><strong>${formatMs(item.ttft_ms)}</strong></div>
        <div class="tt-row"><span>请求 / 次均</span><strong>${exact(item.turns)} 次/${item.avg_fmt || formatTok(item.turns ? item.tokens / item.turns : 0)}</strong></div>
        <div class="tt-row"><span>入/出/缓存</span><strong>${formatTok(tin)} / ${formatTok(tout)} / ${formatTok(tcache)}</strong></div>
        <div class="tt-row"><span>命中率</span><strong>${item.cache_hit ?? 0}%</strong></div>
        ${stacks
          .map(
            (s) =>
              `<div class="tt-row"><span>${escapeHtml(s.model)}</span><strong>${round1((s.tokens / sum) * 100)}%</strong></div>`
          )
          .join("")}`;
    };

    el.querySelectorAll(".hour-col").forEach((col) => {
      const h = Number(col.dataset.hour);
      const show = (ev) => showTooltip(ev, tipHtml(h));
      col.addEventListener("mousemove", show);
      col.addEventListener("mouseenter", show);
      col.addEventListener("mouseleave", hideTooltip);
      const toggleHour = (ev) => {
        if (ev) {
          ev.preventDefault?.();
          try { window.getSelection()?.removeAllRanges(); } catch (_) {}
        }
        const list = state.selectedHours.slice();
        if (ev && ev.shiftKey && state.shiftMulti) {
          const idx = list.indexOf(h);
          if (idx >= 0) list.splice(idx, 1);
          else list.push(h);
          list.sort((a, b) => a - b);
          state.selectedHours = list;
          persistHourSelection();
          el.querySelectorAll(".hour-col").forEach((c) =>
            c.classList.toggle("selected", state.selectedHours.includes(Number(c.dataset.hour)))
          );
          if (!list.length) closeHourDetail();
          else applyHourSelection();
          return;
        }
        if (list.length === 1 && list[0] === h) {
          closeHourDetail();
          return;
        }
        state.selectedHours = [h];
        persistHourSelection();
        el.querySelectorAll(".hour-col").forEach((c) =>
          c.classList.toggle("selected", Number(c.dataset.hour) === h)
        );
        const item = hourlyCache.hours.find((x) => x.hour === h);
        showHourDetail(item, h);
      };
      col.addEventListener("click", (ev) => toggleHour(ev));
      col.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggleHour(e);
        }
      });
    });
  }

  function applyHourSelection() {
    const list = state.selectedHours;
    if (!list.length) {
      closeHourDetail();
      return;
    }
    if (list.length === 1) {
      const item = hourlyCache.hours.find((x) => x.hour === list[0]);
      showHourDetail(item, list[0]);
      return;
    }
    // 多选：合并所选小时
    const picked = list
      .map((h) => hourlyCache.hours.find((x) => x.hour === h))
      .filter(Boolean);
    if (!picked.length) {
      closeHourDetail();
      return;
    }
    const tokens = picked.reduce((a, x) => a + x.tokens, 0);
    const turns = picked.reduce((a, x) => a + x.turns, 0);
    const input = picked.reduce((a, x) => a + (x.input || 0), 0);
    const output = picked.reduce((a, x) => a + (x.output || 0), 0);
    const cache = picked.reduce((a, x) => a + (x.cache || 0), 0);
    const cr = picked.reduce((a, x) => a + (x.cache_read || 0), 0);
    const cw = picked.reduce((a, x) => a + (x.cache_write || 0), 0);
    const cost = picked.reduce((a, x) => a + (x.cost || 0), 0);
    const modelMap = new Map();
    picked.forEach((x) => {
      (x.stacks || []).forEach((s) => {
        if (!s.tokens) return;
        const cur = modelMap.get(s.model) || {
          model: s.model,
          tokens: 0,
          turns: 0,
          input: 0,
          output: 0,
          cache: 0,
          cache_read: 0,
          cache_write: 0,
        };
        cur.tokens += s.tokens;
        cur.turns += s.turns || 0;
        cur.input += s.input || 0;
        cur.output += s.output || 0;
        cur.cache += s.cache || 0;
        cur.cache_read += s.cache_read || 0;
        cur.cache_write += s.cache_write || 0;
        modelMap.set(s.model, cur);
      });
    });
    const models = [...modelMap.values()]
      .sort((a, b) => b.tokens - a.tokens)
      .map((m) => ({
        ...m,
        share: tokens ? round1((m.tokens / tokens) * 100) : 0,
        cache_hit: m.cache_read + m.cache_write + m.input > 0
          ? Math.round((m.cache_read / (m.cache_read + m.cache_write + m.input)) * 100)
          : 0,
      }));
    showHourDetail(
      {
        tokens,
        turns,
        input,
        output,
        cache,
        cost,
        cost_fmt: money(cost),
        cache_hit: cr + cw + input > 0 ? Math.round((cr / (cr + cw + input)) * 100) : 0,
        avg_fmt: formatTok(turns ? tokens / turns : 0),
        // 速度/首字都是逐请求中位数，跨小时无法合并，多选时不展示
        tps: null,
        ttft_ms: null,
        stacks: models,
      },
      list[0],
      list[list.length - 1],
      list.length
    );
  }

  function paintHourlyBars(el, hours, peakHour) {
    const max = Math.max(...hours.map((h) => h.tokens), 0);
    el.querySelectorAll(".hour-col").forEach((col) => {
      const h = Number(col.dataset.hour);
      const item = hours.find((x) => x.hour === h);
      if (!item) return;
      const bars = col.querySelector(".hour-bars");
      if (!bars) return;
      const hPct = max ? Math.max(item.tokens > 0 ? 3 : 0, (item.tokens / max) * 100) : 0;
      const stacks = (item.stacks || []).filter((s) => s.tokens > 0);
      const totalStack = stacks.reduce((a, s) => a + (s.tokens || 0), 0) || 1;
      const need = Math.max(stacks.length, bars.children.length);

      // 固定段槽位，高度用 0 过渡，避免 innerHTML 重建闪烁
      while (bars.children.length < need) {
        const div = document.createElement("div");
        div.className = "hour-seg";
        div.style.height = "0%";
        bars.appendChild(div);
      }
      for (let i = 0; i < bars.children.length; i++) {
        const node = bars.children[i];
        const s = stacks[i];
        const color = MODEL_COLORS[i % MODEL_COLORS.length];
        node.style.background = color;
        node.style.height = s ? `${((s.tokens || 0) / totalStack) * 100}%` : "0%";
      }
      bars.style.height = `${hPct}%`;
      col.classList.toggle("peak", item.hour === peakHour);
      col.classList.toggle("selected", state.selectedHours.includes(h));
    });
  }

  function renderHourly(data) {
    const el = $("#hourly-chart");
    if (!el) return;
    const hours = data.hourly || [];
    const modelNames = data.hourly_models || [];
    const peakHour = data.insights?.peak_hour?.hour ?? null;
    hourlyCache = { hours, models: modelNames, peakHour };

    const legend = $("#hour-legend");
    if (legend) {
      const sig = modelNames.join("|");
      if (legend.dataset.sig !== sig) {
        legend.innerHTML = modelNames
          .map((name, i) => {
            const color = MODEL_COLORS[i % MODEL_COLORS.length];
            return `<span class="leg"><i class="sw" style="background:${color}"></i>${escapeHtml(name)}</span>`;
          })
          .join("");
        legend.dataset.sig = sig;
      }
    }

    // 只在首次建 24 列骨架；之后永不重建，避免切范围/日期时整表闪烁
    if (el.children.length !== hours.length) {
      buildHourlyShell(el, hours, modelNames, peakHour);
      state.hourlySig = `shell:${hours.length}`;
    }
    paintHourlyBars(el, hours, peakHour);

    if (state.selectedHours.length) {
      applyHourSelection();
    } else {
      const box = $("#hour-detail");
      if (box && !box.hidden) closeHourDetail();
    }

    const chip = $("#peak-hour-chip");
    if (chip) {
      chip.textContent =
        peakHour != null
          ? `高峰 ${String(peakHour).padStart(2, "0")}:00 · ${formatTokenFromHour(hours, peakHour)}`
          : "暂无高峰";
    }
  }

  function showHourDetail(h, hour, hourEnd = null, count = 1) {
    const box = $("#hour-detail");
    if (!box || !h) return;
    openDetailPanel(box);
    const dateEl = $("#hour-detail-date");
    const statsEl = $("#hour-detail-stats");
    if (dateEl) {
      if (hourEnd != null && count > 1) {
        const hours = state.selectedHours.map((x) => String(x).padStart(2, "0"));
        dateEl.textContent = `${hours.join(", ")} 点 · ${count} 个时段`;
      } else {
        dateEl.textContent = `${String(hour).padStart(2, "0")}:00–${String(hour).padStart(2, "0")}:59`;
      }
    }
    if (statsEl) {
      const avg = h.avg_fmt || formatTok(h.turns ? h.tokens / h.turns : 0);
      setHtmlAnimated(
        statsEl,
        `
        <div class="ss-row">
          <div class="ss-item"><span class="ss-l">消耗</span><span class="ss-v">${formatTok(h.tokens)}</span><span class="ss-x">${exact(h.tokens)}</span></div>
          <div class="ss-item"><span class="ss-l">预估费用</span><span class="ss-v">${escapeHtml(h.cost_fmt || money(h.cost))}</span></div>
          <div class="ss-item"><span class="ss-l">预估生成速度</span><span class="ss-v">${formatTps(h.tps)}</span></div>
          <div class="ss-item"><span class="ss-l">首 token</span><span class="ss-v">${formatMs(h.ttft_ms)}</span></div>
          <div class="ss-item"><span class="ss-l">请求</span><span class="ss-v">${exact(h.turns)}</span></div>
          <div class="ss-item"><span class="ss-l">次均</span><span class="ss-v">${escapeHtml(avg)}</span></div>
          <div class="ss-item"><span class="ss-l">命中率</span><span class="ss-v">${h.cache_hit ?? 0}%</span></div>
        </div>
        <div class="ss-io"><span>入 ${formatTok(h.input || 0)}</span><span>出 ${formatTok(h.output || 0)}</span><span>缓存 ${formatTok(h.cache || 0)}</span></div>`
      );
    }
    const modelsEl = $("#hour-detail-models");
    if (!modelsEl) return;
    const stacks = (h.stacks || []).filter((s) => s.tokens > 0);
    if (!stacks.length) {
      modelsEl.innerHTML = `<div style="color:var(--text-3);font-size:12px">该时段无消耗</div>`;
      return;
    }
    const sum = stacks.reduce((a, s) => a + s.tokens, 0) || 1;
    const html = stacks
      .map((s, i) => {
        const share = round1((s.tokens / sum) * 100);
        return rankRow({
          name: s.model,
          meta: `${formatTok(s.tokens)} · ${share}%`,
          pct: share,
          fillClass: `model-${i % 4}`,
          dataAttrs: modelHoverAttrs({ ...s, share }),
        });
      })
      .join("");
    if (setHtmlAnimated(modelsEl, html)) bindDayDetailHover(modelsEl);
  }

  function closeHourDetail() {
    state.selectedHours = [];
    persistHourSelection();
    const box = $("#hour-detail");
    closeDetailPanel(box);
    $$(".hour-col.selected").forEach((c) => c.classList.remove("selected"));
  }

  function round1(n) {
    return Math.round(n * 10) / 10;
  }

  // ── rank rows ─────────────────────────────────────────────
  function rankRow({ name, meta, pct, sub, fillClass = "", id = "", kind = "", open = false, detail = "", dataAttrs = "" }) {
    // meta: "6.91亿 · 72.1%" → 消耗加粗、占比弱化
    let metaHtml = escapeHtml(meta || "");
    const m = (meta || "").match(/^(.*?)( · )([\d.]+%)(.*)$/);
    if (m) {
      metaHtml = `<strong>${escapeHtml(m[1])}</strong>${m[2]}${escapeHtml(m[3])}${escapeHtml(m[4] || "")}`;
    }
    return `
      <div class="rank-row${open ? " open" : ""}" data-id="${escapeHtml(id)}" data-kind="${kind}" data-name="${escapeHtml(name)}" ${dataAttrs} tabindex="0" role="button">
        <div class="rank-top">
          <div class="rank-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
          <div class="rank-meta">${metaHtml}</div>
        </div>
        <div class="rank-bar"><div class="rank-fill ${fillClass}" style="width:${Math.max(1, Math.min(100, pct || 0))}%"></div></div>
        ${sub ? `<div class="rank-sub" title="${escapeHtml(sub)}">${escapeHtml(sub)}</div>` : ""}
        ${detail}
      </div>`;
  }

  function formatShare(p) {
    const n = Number(p) || 0;
    return n >= 10 ? `${n.toFixed(1).replace(/\.0$/, "")}%` : `${n.toFixed(1)}%`;
  }

  function sortRankItems(list, mode, tokensKey = "tokens") {
    const arr = list.slice();
    const num = (x, k) => Number(x?.[k]) || 0;
    switch (mode) {
      case "last":
        arr.sort((a, b) => num(b, "last") - num(a, "last"));
        break;
      case "turns":
        arr.sort((a, b) => num(b, "turns") - num(a, "turns"));
        break;
      case "avg":
        arr.sort((a, b) => num(b, "avg") - num(a, "avg"));
        break;
      case "input":
        arr.sort((a, b) => num(b, "input") - num(a, "input"));
        break;
      case "output":
        arr.sort((a, b) => num(b, "output") - num(a, "output"));
        break;
      case "cache":
        arr.sort((a, b) => num(b, "cache") - num(a, "cache"));
        break;
      case "hit":
        arr.sort((a, b) => num(b, "cache_hit") - num(a, "cache_hit"));
        break;
      case "cost":
        arr.sort((a, b) => num(b, "cost") - num(a, "cost"));
        break;
      case "tps":
        arr.sort((a, b) => num(b, "tps") - num(a, "tps"));
        break;
      case "ttft":
        // 首字越小越好；无采样（0）排最后
        arr.sort((a, b) => {
          const x = num(a, "ttft_ms");
          const y = num(b, "ttft_ms");
          if (!x) return 1;
          if (!y) return -1;
          return x - y;
        });
        break;
      default:
        arr.sort((a, b) => num(b, tokensKey) - num(a, tokensKey));
    }
    return arr;
  }

  function renderModels(models) {
    const el = $("#model-list");
    if (!el) return;
    state.rankModels = models;
    if (!models.length) {
      setHtmlAnimated(el, `<div style="color:var(--text-3);font-size:12px;padding:16px 0">暂无数据</div>`);
      return;
    }
    const sorted = sortRankItems(models, state.modelSort);
    const limit = state.modelLimit > 0 ? state.modelLimit : sorted.length;
    const html = sorted
      .slice(0, limit)
      .map((m, i) => {
        const open = state.openModel === m.model;
        return rankRow({
          name: m.model,
          meta: `${m.fmt} · ${costLabel(m)} · ${formatShare(m.share)}`,
          pct: m.share,
          sub: `${m.turns} 次/${m.avg_fmt} · ${formatTps(m.tps)} · 首字 ${formatMs(m.ttft_ms)}`,
          fillClass: `model-${i % 4}`,
          id: m.model,
          kind: "model",
          open,
          detail: open ? renderModelDetail(m) : "",
        });
      })
      .join("");

    if (setHtmlAnimated(el, html)) bindRankEvents(el, "model", models);
  }

  function renderModelDetail(m) {
    const sessions = m.top_sessions || [];
    const turns = m.turns || 0;
    return `
      <div class="rank-detail">
        <div class="rank-detail-head">
          <span class="rank-detail-title">指标</span>
          <button type="button" class="rank-detail-close" data-collapse="1" aria-label="收起">×</button>
        </div>
        <div class="rank-detail-grid">
          <div class="mini-row"><span class="n">请求 / 次均</span><span class="v">${exact(turns)} 次/${m.avg_fmt || formatTok(turns ? m.tokens / turns : 0)}</span></div>
          <div class="mini-row"><span class="n">预估费用</span><span class="v">${escapeHtml(costLabel(m))}${m.priced_n && m.turns ? ` · 次均 ${money((m.cost || 0) / m.turns)}` : ""}</span></div>
          <div class="mini-row"><span class="n">预估生成速度</span><span class="v">${formatTps(m.tps)}${m.speed_n ? ` · ${exact(m.speed_n)} 次采样` : ""}</span></div>
          <div class="mini-row"><span class="n">首 token</span><span class="v">${formatMs(m.ttft_ms)}${m.ttft_n ? ` · ${exact(m.ttft_n)} 次采样` : ""}</span></div>
          <div class="mini-row"><span class="n">入/出/缓存</span><span class="v">${formatTok(m.input)} / ${formatTok(m.output)} / ${formatTok(m.cache)}</span></div>
          <div class="mini-row"><span class="n">会话</span><span class="v">${m.sessions || 0}</span></div>
          <div class="mini-row"><span class="n">命中率</span><span class="v">${m.cache_hit}%</span></div>
        </div>
        <div class="rank-detail-title">主要会话</div>
        <div class="rank-detail-list">
        ${
          sessions.length
            ? sessions
                .map(
                  (s) =>
                    `<div class="mini-row" data-session="${escapeHtml(s.id)}" style="cursor:pointer"><span class="n" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span><span class="v">${s.fmt}</span></div>`
                )
                .join("")
            : `<div class="mini-row"><span class="n">无</span></div>`
        }
        </div>
      </div>`;
  }

  function renderProjects(projects) {
    const el = $("#project-list");
    if (!el) return;
    state.rankProjects = projects;
    if (!projects.length) {
      setHtmlAnimated(el, `<div style="color:var(--text-3);font-size:12px;padding:16px 0">暂无数据</div>`);
      return;
    }
    const sorted = sortRankItems(projects, state.projectSort);
    const limit = state.projectLimit > 0 ? state.projectLimit : sorted.length;
    const html = sorted
      .slice(0, limit)
      .map((p) => {
        const open = state.openProject === p.name;
        return rankRow({
          name: p.name,
          meta: `${p.fmt} · ${costLabel(p)} · ${formatShare(p.share)}`,
          pct: p.share,
          sub: `${p.sessions} 会话 · ${p.turns} 轮 · ${formatTps(p.tps)}${p.path ? " · " + shortPath(p.path) : ""}`,
          id: p.name,
          kind: "project",
          open,
          detail: open ? renderProjectDetail(p) : "",
        });
      })
      .join("");

    if (setHtmlAnimated(el, html)) {
      bindRankEvents(el, "project", projects);
      bindDayDetailHover(el);
    }
  }

  function renderProjectDetail(p) {
    const models = p.models || [];
    const sessions = p.top_sessions || [];
    return `
      <div class="rank-detail">
        <div class="rank-detail-head">
          <span class="rank-detail-title">预估费用</span>
          <button type="button" class="rank-detail-close" data-collapse="1" aria-label="收起">×</button>
        </div>
        <div class="rank-detail-grid">
          <div class="mini-row"><span class="n">费用 / 次均</span><span class="v">${escapeHtml(costLabel(p))}${p.priced_n && p.turns ? ` · ${money((p.cost || 0) / p.turns)}` : ""}</span></div>
          <div class="mini-row"><span class="n">预估生成速度</span><span class="v">${formatTps(p.tps)}${p.speed_n ? ` · ${exact(p.speed_n)} 次采样` : ""}</span></div>
          <div class="mini-row"><span class="n">首 token</span><span class="v">${formatMs(p.ttft_ms)}</span></div>
          <div class="mini-row"><span class="n">命中率</span><span class="v">${p.cache_hit}%</span></div>
        </div>
        <div class="rank-detail-title">模型分布</div>
        <div class="rank-detail-grid">
        ${
          models.length
            ? models
                .slice(0, 8)
                .map(
                  (m) =>
                    `<div class="mini-row" ${modelHoverAttrs(m)} style="cursor:default"><span class="n">${escapeHtml(m.model)}</span><span class="v">${formatTok(m.tokens)} · ${costLabel(m)} · ${m.share}%</span></div>`
                )
                .join("")
            : `<div class="mini-row"><span class="n">无</span></div>`
        }
        </div>
        <div class="rank-detail-title">主要会话</div>
        <div class="rank-detail-list">
        ${
          sessions.length
            ? sessions
                .map(
                  (s) =>
                    `<div class="mini-row" data-session="${escapeHtml(s.id)}" style="cursor:pointer"><span class="n" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span><span class="v">${s.fmt} · ${s.turns} 轮</span></div>`
                )
                .join("")
            : `<div class="mini-row"><span class="n">无</span></div>`
        }
        </div>
      </div>`;
  }

  function bindRankEvents(el, kind, items) {
    el.querySelectorAll(".rank-row").forEach((row) => {
      const name = row.dataset.name;

      const toggle = () => {
        hideHoverCard();
        if (kind === "model") {
          setOpenModel(state.openModel === name ? null : name);
          renderModels(currentRankModels());
        } else {
          setOpenProject(state.openProject === name ? null : name);
          renderProjects(currentRankProjects());
        }
      };
      row.addEventListener("click", (e) => {
        if (e.target.closest("[data-collapse]")) {
          hideHoverCard();
          if (kind === "model") {
            setOpenModel(null);
            renderModels(currentRankModels());
          } else {
            setOpenProject(null);
            renderProjects(currentRankProjects());
          }
          return;
        }
        if (e.target.closest("[data-session]")) {
          openDrawer(e.target.closest("[data-session]").dataset.session);
          return;
        }
        toggle();
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggle();
        }
      });
    });

    el.querySelectorAll("[data-session]").forEach((n) => {
      n.addEventListener("click", (e) => {
        e.stopPropagation();
        openDrawer(n.dataset.session);
      });
    });
  }

  // ── sessions ──────────────────────────────────────────────
  function populateModelFilter(data) {
    const sel = $("#session-model-filter");
    if (sel) {
      const models = (data.by_model || []).map((m) => m.model);
      const cur = state.modelFilter;
      sel.innerHTML =
        `<option value="">全部模型</option>` +
        models.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join("");
      if (cur && models.includes(cur)) sel.value = cur;
      else {
        state.modelFilter = "";
        sel.value = "";
      }
    }
    const psel = $("#session-project-filter");
    if (psel) {
      const projects = (data.by_project || []).map((p) => p.name).filter(Boolean);
      const cur = state.projectFilter;
      psel.innerHTML =
        `<option value="">全部项目</option>` +
        projects.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join("");
      if (cur && projects.includes(cur)) psel.value = cur;
      else {
        state.projectFilter = "";
        psel.value = "";
      }
    }
    const sortSel = $("#session-sort");
    if (sortSel) sortSel.value = state.sort || "last";
  }

  function filteredSessions() {
    let list = state.sessions.slice();
    const q = state.search.trim().toLowerCase();
    if (q) {
      list = list.filter((s) =>
        [s.title, s.project_name, s.directory, s.id, (s.models || []).map((m) => m.model).join(" ")]
          .join(" ")
          .toLowerCase()
          .includes(q)
      );
    }
    if (state.modelFilter) {
      list = list.filter((s) => (s.models || []).some((m) => m.model === state.modelFilter));
    }
    if (state.projectFilter) {
      list = list.filter((s) => s.project_name === state.projectFilter);
    }
    list = sortRankItems(list, state.sort);
    return list;
  }

  function renderSessions() {
    const tbody = $("#session-tbody");
    const empty = $("#session-empty");
    const foot = $("#table-foot");
    const moreBtn = $("#btn-more");
    if (!tbody) return;
    const all = filteredSessions();
    const limit = state.sessionLimit;
    const list = limit > 0 ? all.slice(0, limit) : all;

    if (!all.length) {
      tbody.innerHTML = "";
      if (empty) empty.hidden = false;
      if (foot) foot.hidden = true;
      return;
    }
    if (empty) empty.hidden = true;

    const html = list
      .map((s) => {
        const models = (s.models || []).map((m) => m.model).join(" · ");
        return `
        <tr tabindex="0" data-id="${escapeHtml(s.id)}">
          <td>
            <div class="title-cell" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</div>
            <span class="sub-line">${escapeHtml(models)}</span>
          </td>
          <td class="proj-col" title="${escapeHtml(s.directory || "")}">${escapeHtml(s.project_name || "—")}</td>
          <td class="num">${exact(s.turns)}</td>
          <td class="num hit-col">${s.cache_hit ?? 0}%</td>
          <td class="num tok-col" style="color:var(--text);font-weight:600">${s.fmt}</td>
          <td class="num cost-col cost-cell">${escapeHtml(costLabel(s))}</td>
          <td class="bar-col">
            <div class="share-cell">
              <div class="mini-bar"><i style="width:${Math.min(100, Math.max(s.share > 0 ? 2 : 0, s.share || 0))}%"></i></div>
              <span class="share-num">${s.share ?? 0}%</span>
            </div>
          </td>
          <td class="num last-col">${escapeHtml(s.last_label || "—")}</td>
        </tr>`;
      })
      .join("");

    if (setHtmlAnimated(tbody, html)) {
      tbody.querySelectorAll("tr").forEach((tr) => {
        const open = () => openDrawer(tr.dataset.id);
        tr.addEventListener("click", open);
        tr.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            open();
          }
        });
      });
    }

    if (foot && moreBtn) {
      if (limit > 0 && all.length > limit) {
        foot.hidden = false;
        moreBtn.textContent = `显示更多（还有 ${all.length - limit} 条）`;
        moreBtn.onclick = () => {
          state.sessionLimit = 0;
          localStorage.setItem("mimo-ts-limit", "0");
          const sel = $("#session-limit");
          if (sel) sel.value = "0";
          renderSessions();
        };
      } else {
        foot.hidden = true;
      }
    }
  }

  // ── drawer ────────────────────────────────────────────────
  async function openDrawer(id) {
    if (!id) return;
    const drawer = $("#drawer");
    const backdrop = $("#drawer-backdrop");
    drawer?.classList.add("open");
    drawer?.setAttribute("aria-hidden", "false");
    if (backdrop) backdrop.hidden = false;
    document.documentElement.classList.add("scroll-locked");
    document.body.classList.add("scroll-locked");
    document.body.style.overflow = "hidden";
    document.documentElement.style.overflow = "hidden";

    const title = $("#drawer-title");
    const sub = $("#drawer-sub");
    const scope = $("#drawer-scope");
    const kpis = $("#drawer-kpis");
    const models = $("#drawer-models");
    const turns = $("#drawer-turns");
    if (title) title.textContent = "加载中…";
    if (sub) sub.textContent = "";
    if (scope) scope.innerHTML = "";
    if (kpis) kpis.innerHTML = "";
    if (models) models.innerHTML = "";
    if (turns) turns.innerHTML = `<div class="turn-item"><div class="t-model">加载中…</div></div>`;

    // 会话用量表在选中日期时只统计那一天，而抽屉永远是整个会话，这里把口径写明白
    const dayRow = (state.sessions || []).find((s) => s.id === id);
    const scopeDay = state.selectedDayDates.length === 1 ? state.selectedDayDates[0] : null;

    try {
      const d = await fetchJSON(`/api/session?id=${encodeURIComponent(id)}`);
      if (!d.ok) throw new Error(d.error || "加载失败");
      if (title) title.textContent = d.title || id;
      if (sub) sub.textContent = d.directory || id;
      if (scope) {
        const created = d.first_req_label || "";
        const latest = d.last_req_label || "";
        const sentences = [
          created && latest
            ? created === latest
              ? `创建于 ${created}，至今`
              : `创建于 ${created}，至今 ${latest}`
            : "自创建至今的累计",
          scopeDay && dayRow
            ? `你点进来的那一天 ${scopeDay}：${formatTok(dayRow.tokens)} · ${exact(dayRow.turns)} 次 · ${escapeHtml(costLabel(dayRow))}`
            : "",
        ];
        scope.innerHTML = sentences
          .filter(Boolean)
          .map((s, i) => `<span class="${i ? "scope-day" : ""}">${escapeHtml(s)}</span>`)
          .join(`<span class="scope-sep">·</span>`);
      }
      if (kpis) {
        const t = d.totals;
        const nTurns = t.turns || 0;
        const avgFmt = formatTok(nTurns ? t.tokens / nTurns : 0);
        const cache = t.cache_read + t.cache_write;
        kpis.innerHTML = `
          <div class="dk"><div class="l">消耗</div><div class="v">${t.fmt}</div></div>
          <div class="dk"><div class="l">预估费用</div><div class="v v-sm">${escapeHtml(t.cost_fmt || money(t.cost))}</div></div>
          <div class="dk"><div class="l">请求 / 次均</div><div class="v v-sm">${exact(nTurns)} 次/${avgFmt}</div></div>
          <div class="dk dk-speed"><div class="l">速度 / 首字</div><div class="v v-sm">${formatTps(t.tps)} · ${formatMs(t.ttft_ms)}</div></div>
          <div class="dk dk-io-desktop"><div class="l">入 / 出 / 缓存</div>
            <div class="v v-io">
              <span class="io-item"><em>入</em>${formatTok(t.input)}</span>
              <span class="io-item"><em>出</em>${formatTok(t.output)}</span>
              <span class="io-item"><em>缓存</em>${formatTok(cache)}</span>
            </div>
          </div>
          <div class="dk dk-hit-desktop"><div class="l">命中率</div><div class="v">${t.cache_hit}%</div></div>
          <div class="dk dk-io-mobile"><div class="l">入 / 出 / 缓存 · 命中率</div>
            <div class="v v-io">
              <span class="io-item"><em>入</em>${formatTok(t.input)}</span>
              <span class="io-item"><em>出</em>${formatTok(t.output)}</span>
              <span class="io-item"><em>缓存</em>${formatTok(cache)}</span>
              <span class="io-item"><em>命中</em>${t.cache_hit}%</span>
            </div>
          </div>`;
      }
      if (models) {
        const ms = d.models || [];
        models.innerHTML =
          ms
            .map((m, i) => {
              const color = MODEL_COLORS[i % MODEL_COLORS.length];
              return `
              <div class="drawer-model-row" ${modelHoverAttrs(m)}>
                <div class="drawer-model-top">
                  <span class="n">${escapeHtml(m.model)}</span>
                  <span class="v">${m.fmt} · ${costLabel(m)} · ${m.share}% · ${m.avg_fmt || "—"} · 命中 ${m.cache_hit ?? 0}%</span>
                </div>
                <div class="drawer-model-bar"><i style="width:${Math.min(100, Math.max(m.share > 0 ? 2 : 0, m.share || 0))}%;background:${color}"></i></div>
              </div>`;
            })
            .join("") || `<div style="color:var(--text-3);font-size:12px">无</div>`;
        bindDayDetailHover(models);
      }
      if (turns) {
        const all = d.turns || [];
        const hint = $("#drawer-turns-hint");
        const totalTurns = d.totals?.turns || all.length;
        if (hint) hint.textContent = all.length ? `显示最近 ${Math.min(50, all.length)} / ${exact(totalTurns)} 条` : "";
        const rows = all.slice().reverse().slice(0, 50);
        const legend = `
          <div class="turn-legend">
            <span class="leg"><i class="sw" style="background:var(--blue)"></i>入</span>
            <span class="leg"><i class="sw" style="background:var(--violet)"></i>出</span>
            <span class="leg"><i class="sw" style="background:var(--cyan)"></i>缓存</span>
          </div>`;
        turns.innerHTML =
          legend +
          (rows
            .map((t) => {
              const cache = (t.cache_read || 0) + (t.cache_write || 0);
              const sum = (t.total || 1) || 1;
              const pIn = ((t.input || 0) / sum) * 100;
              const pOut = (((t.output || 0) + (t.reasoning || 0)) / sum) * 100;
              const pCache = (cache / sum) * 100;
              const cr = t.cache_read || 0;
              const cw = t.cache_write || 0;
              const hit = cr + cw + (t.input || 0) > 0 ? Math.round((cr / (cr + cw + (t.input || 0))) * 100) : 0;
              return `
          <div class="turn-item">
            <div class="t-model">${escapeHtml(t.model)}</div>
            <div class="t-tok">${formatTok(t.total)} · 命中 ${hit}% · ${escapeHtml(t.priced ? t.cost_fmt : "—")}</div>
            <div class="t-bar" title="入/出/缓存 ${formatTok(t.input)} / ${formatTok(t.output)} / ${formatTok(cache)}">
              <i style="width:${pIn}%;background:var(--blue)"></i>
              <i style="width:${pOut}%;background:var(--violet)"></i>
              <i style="width:${pCache}%;background:var(--cyan)"></i>
            </div>
            <div class="t-io">入/出/缓存 ${formatTok(t.input)} / ${formatTok(t.output)} / ${formatTok(cache)}</div>
            <div class="t-io t-speed">${formatTps(t.tps)} · 首字 ${formatMs(t.ttft_ms)} · 总耗时 ${formatMs(t.elapsed_ms)}</div>
            <div class="t-time">${escapeHtml(t.time_label)}</div>
          </div>`;
            })
            .join("") || `<div class="turn-item"><div class="t-model">无请求记录</div></div>`);
      }
    } catch (err) {
      if (turns) turns.innerHTML = `<div class="turn-item"><div class="t-model">加载失败：${escapeHtml(err.message)}</div></div>`;
    }
  }

  function closeDrawer() {
    const drawer = $("#drawer");
    const backdrop = $("#drawer-backdrop");
    drawer?.classList.remove("open");
    drawer?.setAttribute("aria-hidden", "true");
    if (backdrop) backdrop.hidden = true;
    document.documentElement.classList.remove("scroll-locked");
    document.body.classList.remove("scroll-locked");
    document.body.style.overflow = "";
    document.documentElement.style.overflow = "";
  }

  // ── insights ──────────────────────────────────────────────
  function renderInsights(data) {
    const el = $("#insight-grid");
    if (!el) return;
    const ins = data.insights || {};
    const t = data.totals || {};
    const cards = [
      {
        lbl: "峰值日",
        val: ins.peak_day ? ins.peak_day.fmt : "—",
        hint: ins.peak_day ? `${ins.peak_day.date} · ${costLabel({ cost_fmt: ins.peak_day.cost_fmt, cost: ins.peak_day.cost, priced_n: 1 })}` : "该区间无消耗",
      },
      { lbl: "日均消耗", val: t.avg_daily_fmt || "—", hint: `${data.chart_days} 天平均 · 日均 ${money(data.chart_days ? t.cost / data.chart_days : 0)}` },
      {
        lbl: "最耗模型",
        val: ins.busiest_model?.model || "—",
        hint: ins.busiest_model ? `${ins.busiest_model.fmt} · ${costLabel(ins.busiest_model)}` : "—",
      },
      {
        lbl: "最耗项目",
        val: ins.busiest_project?.name || "—",
        hint: ins.busiest_project ? `${ins.busiest_project.fmt} · ${costLabel(ins.busiest_project)}` : "—",
      },
    ];
    setHtmlAnimated(
      el,
      cards
        .map(
          (c) => `
      <div class="insight-card">
        <div class="lbl">${escapeHtml(c.lbl)}</div>
        <div class="val" title="${escapeHtml(c.val)}">${escapeHtml(c.val)}</div>
        <div class="hint" title="${escapeHtml(c.hint)}">${escapeHtml(c.hint)}</div>
      </div>`
        )
        .join("")
    );
  }

  // ── price editor ──────────────────────────────────────────
  // 渠道用下拉选择，避免手打错别名；同名模型跨渠道价格不同，所以 provider 是键的一部分。
  const PROVIDER_LABELS = {
    "": "全部渠道（通用）",
    mimo: "mimo（旧版 CLI）",
    xiaomi: "xiaomi（小米官方）",
    "mimo-desktop": "mimo-desktop（桌面端）",
    a6api: "a6api（第三方中转）",
    "a6api-com": "a6api-com（第三方中转）",
    deepseek: "deepseek（官方）",
    anthropic: "anthropic（官方）",
    openai: "openai（官方）",
    google: "google（官方）",
  };
  const CUSTOM_OPT = "__custom__";

  // 官方价目预设（元 / 百万 tokens）。基础价一律填「高峰 / 标准价」，
  // 有空闲折扣的模型通过谷时字典打 5 折，这样非折扣时段就是官方原价。
  const PRICE_PRESETS = [
    {
      id: "mimo",
      name: "MiMo 官方价",
      note: "3 个模型 · 不含谷时",
      profiles: [],
      entries: [
        { model: "mimo-v2.6-pro", cache_read: 0.025, input: 3, output: 6, off_peak: "" },
        { model: "mimo-v2.6-flash", cache_read: 0.02, input: 1, output: 2, off_peak: "" },
        { model: "mimo-v2.6-pro-ultraspeed", cache_read: 0.25, input: 30, output: 60, off_peak: "" },
      ],
    },
    {
      id: "deepseek",
      name: "DeepSeek 官方价（含谷时 5 折）",
      note: "高峰价作基础价；工作日 9–12、14–18 点以外与周末全天 5 折",
      profiles: [
        {
          id: "deepseek-offpeak",
          name: "DeepSeek 谷时（5 折）",
          rules: [
            { days: "weekday", start: "00:00", end: "09:00", multiplier: 0.5 },
            { days: "weekday", start: "12:00", end: "14:00", multiplier: 0.5 },
            { days: "weekday", start: "18:00", end: "24:00", multiplier: 0.5 },
            { days: "weekend", start: "00:00", end: "24:00", multiplier: 0.5 },
          ],
        },
      ],
      entries: [
        { model: "deepseek-flash", cache_read: 0.04, input: 2, output: 8, off_peak: "deepseek-offpeak" },
        { model: "deepseek-v4.1-flash", cache_read: 0.04, input: 2, output: 8, off_peak: "deepseek-offpeak" },
        { model: "deepseek-v4-pro", cache_read: 0.3, input: 9, output: 27, off_peak: "deepseek-offpeak" },
      ],
    },
  ];

  const priceState = {
    entries: [],
    profiles: [],
    currency: "CNY",
    available: [],
    unpriced: [],
    loaded: false,
    dirty: false, // 用户是否已在编辑区改过东西：改过就不再拿服务端数据覆盖 DOM
  };

  function providerLabel(p) {
    const raw = String(p || "");
    return PROVIDER_LABELS[raw.toLowerCase()] || (raw ? `${raw}（未识别渠道）` : PROVIDER_LABELS[""]);
  }

  function knownProviders() {
    const seen = new Set();
    const out = [];
    priceState.available.forEach((a) => {
      const p = a.provider || "";
      const k = p.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push(p);
    });
    return out;
  }

  function knownModels() {
    const seen = new Set();
    const out = [];
    priceState.available.forEach((a) => {
      if (seen.has(a.model)) return;
      seen.add(a.model);
      out.push(a.model);
    });
    return out;
  }

  function providerTurns(provider) {
    const p = String(provider || "").toLowerCase();
    return priceState.available
      .filter((x) => (x.provider || "").toLowerCase() === p)
      .reduce((a, x) => a + (x.turns || 0), 0);
  }

  function optionsHtml(cls, list, selected, render, emptyLabel) {
    const cur = String(selected ?? "");
    const inList = list.some((o) => o === cur);
    const parts = [`<option value=""${cur === "" ? " selected" : ""}>${escapeHtml(emptyLabel)}</option>`];
    list.forEach((o) => {
      parts.push(
        `<option value="${escapeHtml(o)}"${o === cur ? " selected" : ""}>${escapeHtml(render(o))}</option>`
      );
    });
    parts.push(`<option value="${CUSTOM_OPT}"${inList || cur === "" ? "" : " selected"}>自定义…</option>`);
    return `<select class="price-input ${cls}">${parts.join("")}</select>`;
  }

  function priceRowHtml(e, idx) {
    // 0 一律渲染成空（占位符提示 0）：预填 "0" 会让光标停在 0 前面，用户一敲就变成 10、120
    const num = (x) => (Number(x) ? String(x) : "");
    const provSel = String(e.provider ?? "");
    const provCustom = provSel !== "" && !knownProviders().some((p) => p.toLowerCase() === provSel.toLowerCase());
    const modelCustom = !!e.model && !knownModels().includes(e.model);
    const offPeak = String(e.off_peak || "");
    const offOpts = ['<option value="">不套用</option>'].concat(
      priceState.profiles.map(
        (p) =>
          `<option value="${escapeHtml(p.id)}"${p.id === offPeak ? " selected" : ""}>${escapeHtml(p.name)}</option>`
      )
    );
    return `
      <tr data-idx="${idx}">
        <td>
          <div class="price-cell">
            ${optionsHtml(
              "price-prov-sel",
              knownProviders(),
              provCustom ? CUSTOM_OPT : provSel,
              (p) => {
                const n = providerTurns(p);
                return n ? `${providerLabel(p)} · ${formatTok(n)} 次` : providerLabel(p);
              },
              "全部渠道（通用）"
            )}
            <input class="price-input price-prov" value="${escapeHtml(provCustom ? provSel : "")}" placeholder="渠道 ID" aria-label="渠道 ID" ${provCustom ? "" : "hidden"} />
          </div>
        </td>
        <td>
          <div class="price-cell">
            ${optionsHtml("price-model-sel", knownModels(), modelCustom ? CUSTOM_OPT : e.model || "", (m) => m, "选择模型")}
            <input class="price-input price-model" value="${escapeHtml(modelCustom ? e.model : "")}" placeholder="模型 ID" aria-label="模型 ID" ${modelCustom ? "" : "hidden"} />
          </div>
        </td>
        <td><input class="price-input price-num price-cr" type="text" inputmode="decimal" value="${escapeHtml(num(e.cache_read))}" placeholder="0" aria-label="输入（命中缓存）单价" /></td>
        <td><input class="price-input price-num price-in" type="text" inputmode="decimal" value="${escapeHtml(num(e.input))}" placeholder="0" aria-label="输入（未命中缓存）单价" /></td>
        <td><input class="price-input price-num price-out" type="text" inputmode="decimal" value="${escapeHtml(num(e.output))}" placeholder="0" aria-label="输出单价" /></td>
        <td><input class="price-input price-num price-cw" type="text" inputmode="decimal" value="${escapeHtml(num(e.cache_write))}" placeholder="0" aria-label="缓存写入单价" /></td>
        <td><select class="price-input price-offpeak">${offOpts.join("")}</select></td>
        <td><button type="button" class="price-del" aria-label="删除该行" title="删除">×</button></td>
      </tr>`;
  }

  function ruleRowHtml(r, ri) {
    const days = String(r.days || "all");
    const opt = (v, t) => `<option value="${v}"${days === v ? " selected" : ""}>${t}</option>`;
    return `
      <div class="pp-rule" data-ri="${ri}">
        <select class="price-input pp-days">${opt("all", "每天")}${opt("weekday", "工作日")}${opt("weekend", "周末")}</select>
        <input class="price-input pp-time pp-start" value="${escapeHtml(r.start || "")}" placeholder="00:30" aria-label="开始时间" />
        <span class="pp-dash">–</span>
        <input class="price-input pp-time pp-end" value="${escapeHtml(r.end || "")}" placeholder="08:30" aria-label="结束时间" />
        <span class="pp-dash">×</span>
        <input class="price-input pp-mult" value="${escapeHtml(r.multiplier ?? "")}" placeholder="0.5" aria-label="折扣系数" />
        <button type="button" class="pp-del-rule" title="删除该时段">×</button>
      </div>`;
  }

  function ruleRowSummary(r) {
    const day = { all: "每天", weekday: "工作日", weekend: "周末" }[r.days] || "每天";
    return `${day} ${r.start || "--"}–${r.end || "--"} ×${r.multiplier ?? "—"}`;
  }

  function profileHtml(p, pi) {
    const collapsed = !!p.collapsed;
    const summary = (p.rules || []).length
      ? (p.rules || []).map(ruleRowSummary).join("，")
      : "无时段";
    return `
      <div class="price-profile${collapsed ? " collapsed" : ""}" data-pi="${pi}" data-pid="${escapeHtml(p.id)}">
        <div class="pp-head">
          <button type="button" class="pp-toggle" aria-expanded="${collapsed ? "false" : "true"}" aria-label="展开/收起该字典" title="展开 / 收起">›</button>
          <input class="price-input pp-name" value="${escapeHtml(p.name || "")}" placeholder="字典名，如 夜间谷时" aria-label="字典名" />
          <button type="button" class="pp-del" title="删除该字典">删除字典</button>
        </div>
        <div class="pp-summary" title="${escapeHtml(summary)}">${escapeHtml(summary)}</div>
        <div class="pp-body">
          <div class="pp-rules">${(p.rules || []).map(ruleRowHtml).join("")}</div>
          <button type="button" class="pp-add-rule">+ 时段</button>
          <p class="pp-hint">时段可写 <code>0030</code> 或 <code>00:30</code>；折扣 <code>0.5</code> 或 <code>5</code> 都表示五折；<code>00:00–24:00</code> 为全天</p>
        </div>
      </div>`;
  }

  function renderProfiles() {
    const box = $("#price-profiles");
    if (!box) return;
    box.innerHTML = priceState.profiles.length
      ? priceState.profiles.map(profileHtml).join("")
      : `<p class="price-hint">还没谷时字典。需要夜间/周末折扣时点「添加谷时字典」，再在价目行的「谷时」列选用。</p>`;
    bindProfileInputs(box);
  }

  // 时段/折扣都是「默认值 + 整段重填」的短字段，聚焦全选比让光标停在默认值前面更好用；
  // 价格框是逐位录入的真实数据，就不做全选，免得点进去微调时把原值覆盖掉。
  function bindProfileInputs(box) {
    box.querySelectorAll(".pp-time").forEach((inp) => {
      inp.addEventListener("focus", () => inp.select());
      inp.addEventListener("input", (ev) => {
        if (ev.isComposing) return;
        const half = toHalfWidth(inp.value).replace(/[^\d:]/g, "");
        // 只保留第一个冒号
        const i = half.indexOf(":");
        const clean = i >= 0 ? half.slice(0, i + 1) + half.slice(i + 1).replace(/:/g, "") : half;
        if (clean !== inp.value) inp.value = clean;
      });
    });
    box.querySelectorAll(".pp-mult").forEach((inp) => {
      inp.addEventListener("focus", () => inp.select());
      inp.addEventListener("input", (ev) => {
        if (!ev.isComposing) sanitizeNum(inp);
      });
      inp.addEventListener("compositionend", () => sanitizeNum(inp));
    });
  }

  function renderPriceRows() {
    const tbody = $("#price-tbody");
    const empty = $("#price-empty");
    if (!tbody) return;
    tbody.innerHTML = priceState.entries.map(priceRowHtml).join("");
    if (empty) empty.hidden = priceState.entries.length > 0;
    bindPriceRowEvents(tbody);
  }

  function bindPriceRowEvents(tbody) {
    tbody.querySelectorAll(".price-del").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const tr = e.target.closest("tr");
        priceState.entries = collectEntries();
        priceState.entries.splice(Number(tr?.dataset.idx), 1);
        renderPriceRows();
      });
    });
    tbody.querySelectorAll("tr").forEach((tr) => {
      const idx = Number(tr.dataset.idx);
      const provSel = tr.querySelector(".price-prov-sel");
      const provInput = tr.querySelector(".price-prov");
      provSel?.addEventListener("change", () => {
        const custom = provSel.value === CUSTOM_OPT;
        if (provInput) {
          provInput.hidden = !custom;
          if (custom) provInput.focus();
          else provInput.value = "";
        }
      });
      const modelSel = tr.querySelector(".price-model-sel");
      const modelInput = tr.querySelector(".price-model");
      modelSel?.addEventListener("change", () => {
        const custom = modelSel.value === CUSTOM_OPT;
        if (modelInput) {
          modelInput.hidden = !custom;
          if (custom) modelInput.focus();
          else modelInput.value = provInput ? "" : "";
        }
        // 渠道下拉里带用量，模型换了就刷新计数
        void idx;
      });
    });
    // 数字框：整格可点，点在哪都能进焦点；再只保留半角数字和一个小数点。
    tbody.querySelectorAll(".price-num").forEach((inp) => {
      // 单元格内边距区域原本是「死区」：点上去焦点落在 body，接着按数字会触发全局时间范围快捷键
      inp.closest("td")?.addEventListener("mousedown", (e) => {
        if (e.target === inp) return;
        e.preventDefault();
        inp.focus();
        // 点在格子上多半是想接在后面改，把光标放到末尾
        const v = inp.value;
        try {
          inp.setSelectionRange(v.length, v.length);
        } catch (_) {}
      });
      inp.addEventListener("input", (ev) => {
        // 输入法组合期间改写 value 会打断组合，等 compositionend 再规整
        if (!ev.isComposing) sanitizeNum(inp);
      });
      inp.addEventListener("compositionend", () => sanitizeNum(inp));
      inp.addEventListener("blur", () => {
        let v = sanitizeNum(inp);
        if (v === ".") v = "";
        else if (v.startsWith(".")) v = `0${v}`;
        v = v.replace(/\.$/, "");
        if (v !== inp.value) inp.value = v;
      });
    });
  }

  function collectEntries() {
    const tbody = $("#price-tbody");
    if (!tbody) return [];
    return [...tbody.querySelectorAll("tr")].map((tr) => {
      const provSel = tr.querySelector(".price-prov-sel");
      const provInput = tr.querySelector(".price-prov");
      const modelSel = tr.querySelector(".price-model-sel");
      const modelInput = tr.querySelector(".price-model");
      const provider =
        provSel?.value === CUSTOM_OPT
          ? (provInput?.value || "").trim()
          : (provSel?.value || "").trim();
      const model =
        modelSel?.value === CUSTOM_OPT
          ? (modelInput?.value || "").trim()
          : (modelSel?.value || "").trim();
      return {
        provider,
        model,
        input: Number(tr.querySelector(".price-in")?.value) || 0,
        output: Number(tr.querySelector(".price-out")?.value) || 0,
        cache_read: Number(tr.querySelector(".price-cr")?.value) || 0,
        cache_write: Number(tr.querySelector(".price-cw")?.value) || 0,
        off_peak: tr.querySelector(".price-offpeak")?.value || "",
      };
    });
  }

  // 中文输入法全角状态下打出的是 ０-９、．、：，直接按半角规则过滤会把它们全吃掉
  function toHalfWidth(s) {
    return String(s ?? "")
      .replace(/[\uFF10-\uFF19]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/[\uFF0E\u3002]/g, ".")
      .replace(/[\uFF1A]/g, ":")
      .replace(/[\uFF0C\u3001,]/g, "");
  }

  // 只保留数字与一个小数点；返回规整后的值
  function sanitizeNum(inp) {
    const raw = toHalfWidth(inp.value).replace(/[^\d.]/g, "");
    const i = raw.indexOf(".");
    const clean = i >= 0 ? raw.slice(0, i + 1) + raw.slice(i + 1).replace(/\./g, "") : raw;
    if (clean !== inp.value) inp.value = clean;
    return clean;
  }

  function normTime(v) {
    const s = toHalfWidth(v).trim();
    if (!s) return "";
    const m = s.match(/^(\d{1,2}):(\d{1,2})$/);
    if (m) {
      const h = Number(m[1]);
      const mi = Number(m[2]);
      if (h > 24 || mi > 59) return "";
      return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
    }
    const d = s.replace(/[^\d]/g, "");
    if (d.length === 3 || d.length === 4) {
      const h = Number(d.slice(0, d.length - 2));
      const mi = Number(d.slice(-2));
      if (h > 24 || mi > 59) return "";
      return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
    }
    if (d.length <= 2 && d !== "") {
      const h = Number(d);
      return h > 24 ? "" : `${String(h).padStart(2, "0")}:00`;
    }
    return "";
  }

  function normMultiplier(v) {
    const s = toHalfWidth(v).trim().replace(/折$/, "");
    const n = Number(s);
    if (!isFinite(n) || n <= 0) return 0;
    if (n > 1 && n <= 10) return Math.round((n / 10) * 10000) / 10000; // 5 → 0.5（按「折」理解）
    if (n > 1) return 0;
    return Math.round(n * 10000) / 10000;
  }

  function collectProfiles() {
    const box = $("#price-profiles");
    if (!box) return [];
    return [...box.querySelectorAll(".price-profile")].map((el) => ({
      id: el.dataset.pid || "",
      name: (el.querySelector(".pp-name")?.value || "").trim(),
      // 折叠状态只在前端用，随 DOM 走，避免重渲染后被重置
      collapsed: el.classList.contains("collapsed"),
      rules: [...el.querySelectorAll(".pp-rule")].map((r) => ({
        days: r.querySelector(".pp-days")?.value || "all",
        start: normTime(r.querySelector(".pp-start")?.value),
        end: normTime(r.querySelector(".pp-end")?.value),
        multiplier: normMultiplier(r.querySelector(".pp-mult")?.value),
      })),
    }));
  }

  function syncEditorState() {
    priceState.entries = collectEntries();
    priceState.profiles = collectProfiles();
  }

  function setPriceMsg(text, cls) {
    const msg = $("#price-msg");
    if (!msg) return;
    msg.textContent = text || "";
    msg.className = "settings-msg" + (cls ? " " + cls : "");
  }

  function renderPricePresetMenu() {
    const box = $("#price-preset-menu");
    if (!box) return;
    box.innerHTML = PRICE_PRESETS.map(
      (p) => `
      <button type="button" class="preset-item" data-preset="${escapeHtml(p.id)}">
        <span class="preset-name">${escapeHtml(p.name)}</span>
        <span class="preset-note">${escapeHtml(p.note)}</span>
      </button>`
    ).join("");
  }

  // 填入预设：已有的同渠道+同模型价目一律保留，不覆盖用户手填的值
  function applyPreset(presetId) {
    const preset = PRICE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    syncEditorState();

    let addedProfile = 0;
    for (const prof of preset.profiles) {
      if (priceState.profiles.some((p) => p.id === prof.id)) continue;
      priceState.profiles.push({
        id: prof.id,
        name: prof.name,
        collapsed: true,
        rules: prof.rules.map((r) => ({ ...r })),
      });
      addedProfile += 1;
    }

    const have = new Set(
      priceState.entries.map((e) => `${(e.provider || "").toLowerCase()}::${(e.model || "").toLowerCase()}`)
    );
    let added = 0;
    let skipped = 0;
    for (const e of preset.entries) {
      const key = `::${e.model.toLowerCase()}`; // 预设一律走「全部渠道（通用）」
      if (have.has(key)) {
        skipped += 1;
        continue;
      }
      have.add(key);
      priceState.entries.push({
        provider: "",
        model: e.model,
        input: e.input,
        cache_read: e.cache_read,
        output: e.output,
        cache_write: 0,
        off_peak: e.off_peak || "",
        collapsed: false,
      });
      added += 1;
    }

    renderProfiles();
    renderPriceRows();
    const parts = [`已填入「${preset.name}」${added} 条`];
    if (skipped) parts.push(`跳过 ${skipped} 条已存在`);
    if (addedProfile) parts.push(`新增谷时字典 ${addedProfile} 个`);
    setPriceMsg(`${parts.join("，")}；点「保存价格」后生效`, added ? "ok" : "");
  }

  async function loadPrices() {
    try {
      const d = await fetchJSON("/api/prices");
      if (!d.ok) throw new Error(d.error || "加载失败");
      // 旧版服务进程不认识 off_peak_profiles，保存会把字典丢掉，这里直接说明白
      if (!Array.isArray(d.off_peak_profiles)) {
        setPriceMsg("统计服务还是旧版本（不返回谷时字典），保存会丢配置，请重启统计服务后再保存", "err");
      }
      const interrupted = priceState.dirty;
      priceState.entries = (d.entries || []).map((e) => ({ ...e }));
      priceState.profiles = (d.off_peak_profiles || []).map((p) => ({
        ...p,
        rules: (p.rules || []).map((r) => ({ ...r })),
        collapsed: true, // 服务端版本一律先收起，面板更清爽
      }));
      priceState.currency = d.currency || "CNY";
      priceState.available = d.available || [];
      priceState.unpriced = d.unpriced || [];
      priceState.loaded = true;
      const cur = $("#price-currency");
      if (cur && d.currency) {
        if (![...cur.options].some((o) => o.value === d.currency)) {
          cur.insertAdjacentHTML("beforeend", `<option value="${escapeHtml(d.currency)}">${escapeHtml(d.currency)}</option>`);
        }
        cur.value = d.currency;
      }
      const hint = $("#price-unpriced-hint");
      if (hint) hint.textContent = priceState.unpriced.length ? `本机还有 ${priceState.unpriced.length} 个模型未配价` : "";
      // 用户已经开始编辑了：只更新内存里的可用清单，不动正在编辑的行
      if (interrupted) {
        setPriceMsg("已重新拉取到最新价目，但你正在编辑的内容已保留；重开设置可加载服务端版本", "");
        return;
      }
      renderProfiles();
      renderPriceRows();
      renderPriceSavedAt(d.updated_at);
    } catch (err) {
      setPriceMsg("价格加载失败：" + err.message, "err");
    }
  }

  // 让「存哪了、什么时候存的」直接可见，省得怀疑关掉窗口就没了
  function renderPriceSavedAt(ts) {
    const el = $("#price-saved-at");
    if (!el) return;
    const n = priceState.entries.length;
    const profs = priceState.profiles.length;
    if (!ts) {
      el.textContent = n ? "尚未保存到 prices.json" : "";
      return;
    }
    const d = new Date(ts);
    const pad = (x) => String(x).padStart(2, "0");
    el.textContent = `已存 prices.json · ${n} 条价目${profs ? ` / ${profs} 个字典` : ""} · ${pad(d.getMonth() + 1)}-${pad(
      d.getDate()
    )} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function addPriceRow(entry) {
    syncEditorState();
    // 新行的谷时下拉要在重渲染时带上，所以先渲染 profile 再渲染行
    priceState.entries.push({
      provider: entry?.provider || "",
      model: entry?.model || "",
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      off_peak: "",
    });
    renderPriceRows();
    setPriceMsg("");
  }

  function addProfile() {
    syncEditorState();
    const n = priceState.profiles.length + 1;
    priceState.profiles.push({
      id: `p${Date.now().toString(36)}${n}`,
      name: `谷时字典 ${n}`,
      collapsed: false, // 新建的直接展开，好马上填时段
      rules: [{ days: "all", start: "00:30", end: "08:30", multiplier: 0.5 }],
    });
    renderProfiles();
    renderPriceRows(); // 谷时下拉要能立刻选到新字典
    setPriceMsg("");
  }

  async function savePrices() {
    const btn = $("#price-save");
    syncEditorState();
    const cleaned = priceState.entries.filter((e) => e.model);
    const skipped = priceState.entries.length - cleaned.length;
    const badProfiles = priceState.profiles
      .filter((p) => p.rules.some((r) => !r.start || !r.end || r.start === r.end || !r.multiplier))
      .map((p) => p.name || p.id);
    if (btn) btn.disabled = true;
    setPriceMsg("保存中…");
    try {
      const res = await fetch("/api/prices", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          currency: $("#price-currency")?.value || "CNY",
          entries: cleaned,
          off_peak_profiles: priceState.profiles,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || "保存失败");
      priceState.dirty = false;
      let note = `已保存 ${data.saved} 条价目`;
      if (skipped > 0) note += `（${skipped} 行缺模型已跳过）`;
      if (badProfiles.length) note += `；字典「${badProfiles.join("、")}」有无效时段已被忽略`;
      setPriceMsg(note, badProfiles.length ? "" : "ok");
      priceState.loaded = false;
      await loadOverview();
      await loadPrices();
    } catch (err) {
      setPriceMsg("保存失败：" + err.message, "err");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ── range / refresh ───────────────────────────────────────
  function setRange(range) {
    state.range = range;
    localStorage.setItem("mimo-ts-range", range);
    setOpenModel(null);
    setOpenProject(null);
    // 切范围时清掉日历选中，避免时段活跃在「区间汇总 / 单日」之间来回闪
    state.selectedDayDates = [];
    state.selectedHours = [];
    persistDaySelection();
    persistHourSelection();
    state.hourlyDay = null;
    state.hourlyReqId += 1;
    const dayBox = $("#day-detail");
    if (dayBox) {
      dayBox.classList.remove("open");
      dayBox.hidden = true;
    }
    const hourBox = $("#hour-detail");
    if (hourBox) {
      hourBox.classList.remove("open");
      hourBox.hidden = true;
    }
    $$(".hm-cell.selected").forEach((c) => c.classList.remove("selected"));
    $$(".hour-col.selected").forEach((c) => c.classList.remove("selected"));
    $$(".range-tab").forEach((b) => {
      const on = b.dataset.range === range;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    // 点击瞬间就进入动画态，数据到达后直接从旧高度过渡
    const chartEl = $("#hourly-chart");
    chartEl?.classList.add("animate");
    loadOverview().finally(() => {
      prefetchRanges();
    });
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    if (!state.autoRefresh) return;
    const ms = Math.max(5, Number(state.refreshSec) || 15) * 1000;
    state.timer = setInterval(() => {
      if (document.hidden) return;
      // 面板/抽屉开着时不后台刷新，避免在填价格时被重渲染打断
      if (settingsOpen() || drawerOpen()) return;
      loadOverview();
    }, ms);
  }

  function stopAutoRefresh() {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  function setRefreshInterval(sec) {
    const n = Number(sec);
    if (![5, 10, 15, 30, 60].includes(n)) return;
    state.refreshSec = n;
    localStorage.setItem("mimo-ts-refresh", String(n));
    if (state.autoRefresh) startAutoRefresh();
    const foot = $("#footer-meta");
    if (foot) foot.textContent = `数据来自本机 mimocode.db · 自动刷新 ${n}s`;
    const pill = $("#live-pill");
    if (pill) pill.title = state.autoRefresh ? `在线 · ${n} 秒自动刷新` : "已暂停";
  }

  function setShiftMulti(on) {
    state.shiftMulti = !!on;
    localStorage.setItem("mimo-ts-shift-multi", on ? "1" : "0");
  }

  function setFollowSystem(on) {
    state.followSystem = !!on;
    localStorage.setItem("mimo-ts-follow-system", on ? "1" : "0");
    if (on) {
      localStorage.removeItem("mimo-ts-theme");
      state.theme = systemTheme();
    } else if (!localStorage.getItem("mimo-ts-theme")) {
      localStorage.setItem("mimo-ts-theme", state.theme);
    }
    applyTheme();
  }

  function syncSettingsControls() {
    const refresh = $("#set-refresh");
    if (refresh) refresh.value = String(state.refreshSec);
    const shift = $("#set-shift-multi");
    if (shift) shift.checked = state.shiftMulti;
    const follow = $("#set-follow-system");
    if (follow) follow.checked = state.followSystem;
  }

  function toggleAutoRefresh() {
    state.autoRefresh = !state.autoRefresh;
    const pill = $("#live-pill");
    const label = $("#live-label");
    if (pill) pill.classList.toggle("paused", !state.autoRefresh);
    if (label) label.textContent = state.autoRefresh ? "在线" : "已暂停";
    if (state.autoRefresh) startAutoRefresh();
    else stopAutoRefresh();
  }

  // ── events ────────────────────────────────────────────────
  function bindEvents() {
    // Shift 多选时禁止浏览器文本选择 / 拖选
    const blockSelect = (e) => {
      if (e.shiftKey) e.preventDefault();
    };
    const heatEl = $("#heatmap-grid");
    const hourEl = $("#hourly-chart");
    heatEl?.addEventListener("mousedown", blockSelect);
    hourEl?.addEventListener("mousedown", blockSelect);
    // 点击柱子时不要抢焦点，避免 outline 闪一下像变粗
    hourEl?.addEventListener("mousedown", (e) => {
      if (e.target.closest(".hour-col")) e.preventDefault();
    });
    heatEl?.addEventListener("mousedown", (e) => {
      if (e.target.closest(".hm-cell")) e.preventDefault();
    });
    heatEl?.addEventListener("selectstart", (e) => e.preventDefault());
    hourEl?.addEventListener("selectstart", (e) => e.preventDefault());
    // 清拖选只在图表区域做。之前是无差别监听整页 mouseup，会干扰设置面板里输入框的
    // 光标与选区（表现为点进价格框后敲字没反应 / 得按住鼠标才生效）
    document.addEventListener("mouseup", (e) => {
      if (settingsOpen() || drawerOpen()) return;
      const t = e.target;
      if (!t || typeof t.closest !== "function") return;
      if (t.closest("input, textarea, select, [contenteditable]")) return;
      if (!t.closest("#heatmap-grid, #hourly-chart")) return;
      try {
        window.getSelection()?.removeAllRanges();
      } catch (_) {}
    });

    $$(".range-tab").forEach((btn) => {
      btn.addEventListener("click", () => setRange(btn.dataset.range));
    });

    $("#btn-refresh")?.addEventListener("click", async () => {
      try {
        await fetch("/api/refresh", { credentials: "same-origin" });
      } catch (_) {}
      loadOverview();
    });

    $("#btn-export")?.addEventListener("click", () => {
      window.open(`/api/export.csv?range=${encodeURIComponent(state.range)}`, "_blank");
    });

    $("#btn-theme")?.addEventListener("click", toggleTheme);

    const settingsModal = $("#settings-modal");
    const settingsBackdrop = $("#settings-backdrop");
    const openSettings = () => {
      if (!settingsModal || !settingsBackdrop) return;
      settingsModal.classList.add("open");
      settingsModal.setAttribute("aria-hidden", "false");
      settingsBackdrop.hidden = false;
      const msg = $("#password-msg");
      if (msg) {
        msg.textContent = "";
        msg.className = "settings-msg";
      }
      // 默认收起改密区
      const card = $("#password-card");
      if (card) card.hidden = true;
      syncSettingsControls();
      setPriceMsg("");
      priceState.dirty = false;
      // 首次打开要等服务端算完可用模型列表，先给个占位，别让用户对着空表格点
      if (!priceState.loaded) {
        const tbody = $("#price-tbody");
        if (tbody) tbody.innerHTML = `<tr><td colspan="8" class="price-loading">价格表加载中…</td></tr>`;
        const empty = $("#price-empty");
        if (empty) empty.hidden = true;
      }
      loadPrices();
    };
    const closeSettings = () => {
      if (!settingsModal || !settingsBackdrop) return;
      settingsModal.classList.remove("open");
      settingsModal.setAttribute("aria-hidden", "true");
      settingsBackdrop.hidden = true;
      // 关掉面板视为放弃未保存的编辑，下次打开重新从服务端加载
      priceState.dirty = false;
    };

    $("#btn-settings")?.addEventListener("click", openSettings);
    $("#settings-close")?.addEventListener("click", closeSettings);
    settingsBackdrop?.addEventListener("click", closeSettings);

    $("#set-refresh")?.addEventListener("change", (e) => {
      setRefreshInterval(e.target.value);
    });
    $("#set-shift-multi")?.addEventListener("change", (e) => {
      setShiftMulti(e.target.checked);
    });
    $("#set-follow-system")?.addEventListener("change", (e) => {
      setFollowSystem(e.target.checked);
    });
    syncSettingsControls();
    setRefreshInterval(state.refreshSec); // 同步页脚/标题文案

    $("#price-save")?.addEventListener("click", savePrices);

    // 预设下拉：点条目立即填入并收起
    renderPricePresetMenu();
    $("#price-preset-menu")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-preset]");
      if (!btn) return;
      applyPreset(btn.dataset.preset);
      const box = $("#price-preset");
      if (box) box.open = false;
    });
    document.addEventListener("click", (e) => {
      const box = $("#price-preset");
      if (box?.open && !e.target.closest("#price-preset")) box.open = false;
    });

    // 数据说明：默认收起，点标题展开
    const infoToggle = $("#info-toggle");
    const infoBody = $("#info-body");
    const toggleInfo = () => {
      if (!infoToggle || !infoBody) return;
      const open = infoToggle.getAttribute("aria-expanded") === "true";
      infoToggle.setAttribute("aria-expanded", String(!open));
      infoBody.hidden = open;
    };
    infoToggle?.addEventListener("click", toggleInfo);
    infoToggle?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleInfo();
      }
    });

    // 编辑区任何改动都记一笔，避免异步加载回来时把正在输入的内容覆盖掉
    $("#price-card")?.addEventListener(
      "input",
      () => {
        priceState.dirty = true;
      },
      true
    );
    $("#price-card")?.addEventListener(
      "change",
      () => {
        priceState.dirty = true;
      },
      true
    );

    $("#price-currency")?.addEventListener("change", () => {
      setPriceMsg("币种改动需点「保存价格」后生效", "");
    });

    $("#price-add-row")?.addEventListener("click", () => {
      addPriceRow();
      const rows = $$("#price-tbody tr");
      rows[rows.length - 1]?.querySelector(".price-model-sel")?.focus();
    });

    $("#price-add-profile")?.addEventListener("click", () => {
      addProfile();
      const cards = $$("#price-profiles .price-profile");
      cards[cards.length - 1]?.querySelector(".pp-name")?.focus();
    });

    // 谷时字典的结构性操作走事件委托，避免每次重渲染重复绑定
    $("#price-profiles")?.addEventListener("click", (e) => {
      const card = e.target.closest(".price-profile");
      if (!card) return;
      const pi = Number(card.dataset.pi);
      if (e.target.closest(".pp-toggle")) {
        // 折叠只动 class，不重渲染，避免打断正在输入的字段
        syncEditorState();
        const prof = priceState.profiles[pi];
        if (!prof) return;
        prof.collapsed = !prof.collapsed;
        card.classList.toggle("collapsed", prof.collapsed);
        card.querySelector(".pp-toggle")?.setAttribute("aria-expanded", String(!prof.collapsed));
        const sum = card.querySelector(".pp-summary");
        if (sum) {
          const text = (prof.rules || []).length ? prof.rules.map(ruleRowSummary).join("，") : "无时段";
          sum.textContent = text;
          sum.title = text;
        }
        return;
      }
      if (e.target.closest(".pp-del")) {
        syncEditorState();
        priceState.profiles.splice(pi, 1);
        renderProfiles();
        renderPriceRows();
        setPriceMsg("");
        return;
      }
      if (e.target.closest(".pp-add-rule")) {
        syncEditorState();
        priceState.profiles[pi].rules.push({ days: "all", start: "00:30", end: "08:30", multiplier: 0.5 });
        renderProfiles();
        return;
      }
      if (e.target.closest(".pp-del-rule")) {
        const ri = Number(e.target.closest(".pp-rule")?.dataset.ri);
        syncEditorState();
        priceState.profiles[pi].rules.splice(ri, 1);
        renderProfiles();
        return;
      }
    });

    // 时段/折扣失焦时归一化，省得用户对着 0030、5 猜自己填得对不对
    $("#price-profiles")?.addEventListener(
      "blur",
      (e) => {
        const el = e.target;
        if (el.classList?.contains("pp-time")) {
          const t = normTime(el.value);
          el.value = t || el.value;
          if (!t) el.classList.add("price-invalid");
          else el.classList.remove("price-invalid");
        } else if (el.classList?.contains("pp-mult")) {
          const m = normMultiplier(el.value);
          el.value = m ? String(m) : el.value;
          if (!m) el.classList.add("price-invalid");
          else el.classList.remove("price-invalid");
        }
      },
      true
    );

    $("#price-add-unpriced")?.addEventListener("click", () => {
      syncEditorState();
      const have = new Set(
        priceState.entries.map((e) => `${(e.provider || "").toLowerCase()}::${(e.model || "").toLowerCase()}`)
      );
      let added = 0;
      for (const a of priceState.unpriced) {
        const key = `${(a.provider || "").toLowerCase()}::${a.model.toLowerCase()}`;
        if (have.has(key)) continue;
        have.add(key);
        priceState.entries.push({
          provider: a.provider || "",
          model: a.model,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          off_peak: "",
        });
        added += 1;
      }
      renderPriceRows();
      setPriceMsg(added ? `已补 ${added} 行，填好单价后点「保存价格」` : "没有需要补齐的模型", "");
    });

    $("#password-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const current = $("#pwd-current")?.value || "";
      const next = $("#pwd-next")?.value || "";
      const confirm = $("#pwd-confirm")?.value || "";
      const msg = $("#password-msg");
      const btn = $("#password-submit");
      const setMsg = (text, cls) => {
        if (!msg) return;
        msg.textContent = text;
        msg.className = "settings-msg" + (cls ? " " + cls : "");
      };

      if (next.length < 4) {
        setMsg("新密码至少 4 位", "err");
        return;
      }
      if (next !== confirm) {
        setMsg("两次输入的新密码不一致", "err");
        return;
      }

      if (btn) btn.disabled = true;
      setMsg("保存中…");
      try {
        const res = await fetch("/api/password", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ current, next }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) {
          setMsg(data.error || "当前密码错误", "err");
        } else if (!res.ok || !data.ok) {
          setMsg(data.error || "保存失败", "err");
        } else {
          setMsg("密码已更新", "ok");
          $("#pwd-current").value = "";
          $("#pwd-next").value = "";
          $("#pwd-confirm").value = "";
        }
      } catch (err) {
        setMsg("保存失败：" + err.message, "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    $("#btn-logout")?.addEventListener("click", async () => {
      const btn = $("#btn-logout");
      if (btn) btn.disabled = true;
      try {
        await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
      } catch (_) {}
      location.href = "/login";
    });

    $("#btn-goto-password")?.addEventListener("click", () => {
      const card = $("#password-card");
      if (card) card.hidden = false;
      $("#pwd-current")?.focus();
      card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });

    $("#btn-cancel-password")?.addEventListener("click", () => {
      const card = $("#password-card");
      if (card) card.hidden = true;
      const form = $("#password-form");
      form?.reset();
      const msg = $("#password-msg");
      if (msg) {
        msg.textContent = "";
        msg.className = "settings-msg";
      }
    });

    $("#live-pill")?.addEventListener("click", toggleAutoRefresh);
    $("#drawer-close")?.addEventListener("click", closeDrawer);
    $("#drawer-backdrop")?.addEventListener("click", closeDrawer);
    // 遮罩上的滚轮/触摸不带动底层页面
    const backdrop = $("#drawer-backdrop");
    const blockScroll = (e) => {
      if ($("#drawer")?.classList.contains("open")) {
        e.preventDefault();
      }
    };
    backdrop?.addEventListener("wheel", blockScroll, { passive: false });
    backdrop?.addEventListener("touchmove", blockScroll, { passive: false });
    $("#drawer")?.addEventListener(
      "wheel",
      (e) => {
        e.stopPropagation();
      },
      { passive: true }
    );
    $("#day-detail-close")?.addEventListener("click", closeDayDetail);
    $("#hour-detail-close")?.addEventListener("click", closeHourDetail);

    $("#session-search")?.addEventListener(
      "input",
      debounce((e) => {
        state.search = e.target.value || "";
        renderSessions();
      }, 150)
    );

    $("#session-sort")?.addEventListener("change", (e) => {
      state.sort = e.target.value;
      localStorage.setItem("mimo-ts-sort", state.sort);
      renderSessions();
    });

    $("#session-model-filter")?.addEventListener("change", (e) => {
      state.modelFilter = e.target.value || "";
      renderSessions();
    });

    $("#session-project-filter")?.addEventListener("change", (e) => {
      state.projectFilter = e.target.value || "";
      renderSessions();
    });

    $("#session-limit")?.addEventListener("change", (e) => {
      state.sessionLimit = Number(e.target.value) || 0;
      localStorage.setItem("mimo-ts-limit", String(state.sessionLimit));
      renderSessions();
    });

    $("#model-limit")?.addEventListener("change", (e) => {
      state.modelLimit = Number(e.target.value) || 0;
      localStorage.setItem("mimo-ts-model-limit", String(state.modelLimit));
      renderModels(state.data?.by_model || []);
    });

    $("#model-sort")?.addEventListener("change", (e) => {
      state.modelSort = e.target.value;
      localStorage.setItem("mimo-ts-model-sort", state.modelSort);
      renderModels(state.data?.by_model || []);
    });

    $("#project-limit")?.addEventListener("change", (e) => {
      state.projectLimit = Number(e.target.value) || 0;
      localStorage.setItem("mimo-ts-project-limit", String(state.projectLimit));
      renderProjects(state.data?.by_project || []);
    });

    $("#project-sort")?.addEventListener("change", (e) => {
      state.projectSort = e.target.value;
      localStorage.setItem("mimo-ts-project-sort", state.projectSort);
      renderProjects(state.data?.by_project || []);
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if ($("#settings-modal")?.classList.contains("open")) {
          closeSettings();
          return;
        }
        if ($("#drawer")?.classList.contains("open")) {
          closeDrawer();
          return;
        }
      }
      if (e.target.matches("input, textarea, select")) return;
      // 面板/抽屉打开时不再响应全局快捷键：焦点没落在输入框时按数字键，原本会悄悄切换时间范围
      if ($("#settings-modal")?.classList.contains("open")) return;
      if ($("#drawer")?.classList.contains("open")) return;
      if (e.key === "Escape") {
        if (state.openModel || state.openProject) {
          setOpenModel(null);
          setOpenProject(null);
          renderModels(currentRankModels());
          renderProjects(currentRankProjects());
        } else closeDayDetail();
      }
      if (e.key === "r" || e.key === "R") {
        fetch("/api/refresh", { credentials: "same-origin" }).then(() => loadOverview()).catch(() => loadOverview());
      }
      const map = { "1": "today", "2": "7", "3": "14", "4": "30", "5": "90", "6": "all" };
      if (map[e.key]) setRange(map[e.key]);
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) loadOverview();
    });
  }

  // ── boot ──────────────────────────────────────────────────
  function boot() {
    applyTheme();
    bindEvents();
    $$(".range-tab").forEach((b) => {
      const on = b.dataset.range === state.range;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    const limitSel = $("#session-limit");
    if (limitSel) limitSel.value = String(state.sessionLimit || 0);
    const mSel = $("#model-limit");
    if (mSel) mSel.value = String(state.modelLimit || 0);
    const mSort = $("#model-sort");
    if (mSort) mSort.value = state.modelSort || "tokens";
    const pSel = $("#project-limit");
    if (pSel) pSel.value = String(state.projectLimit || 0);
    const pSort = $("#project-sort");
    if (pSort) pSort.value = state.projectSort || "tokens";
    if (!state.autoRefresh) {
      $("#live-pill")?.classList.add("paused");
      const label = $("#live-label");
      if (label) label.textContent = "已暂停";
    }
    loadOverview().finally(() => {
      prefetchRanges();
    });
    loadHealth();
    startAutoRefresh();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
