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
    // 会话弹窗当前展示的会话，用于跟随主页自动刷新
    drawerId: null,
    drawerLoading: false,
    drawerQueued: false,
    // 抽屉里展开了思考过程的请求；自动刷新会重绘整个列表，靠这两个集合把展开状态续上
    turnOpen: new Set(),
    turnData: new Map(),
    // 请求列表的内容筛选："" / "reasoning" / "text" / "tool:<名字>"
    turnFilter: "",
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
  const APP_VERSION = "1.2.1"; // 与 server.py 的 VERSION 对齐，用于发现「服务未重启」

  const settingsOpen = () =>
    !!document.querySelector("#settings-modal")?.classList.contains("open");
  const drawerOpen = () => !!document.querySelector("#drawer")?.classList.contains("open");

  // 抽屉和设置弹窗会先后打开，用引用计数保证最后一个关掉时才恢复页面滚动
  let scrollLockCount = 0;
  function lockScroll(on) {
    scrollLockCount = Math.max(0, scrollLockCount + (on ? 1 : -1));
    const locked = scrollLockCount > 0;
    document.documentElement.classList.toggle("scroll-locked", locked);
    document.body.classList.toggle("scroll-locked", locked);
    document.body.style.overflow = locked ? "hidden" : "";
    document.documentElement.style.overflow = locked ? "hidden" : "";
  }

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
    return `${round1(n)} tok/s`;
  }

  // 一条价目都没匹配上时显示「—」，避免把未配价读成免费
  function costLabel(obj) {
    if (!obj) return "—";
    if (obj.priced_n === 0 && !(Number(obj.cost) > 0)) return "—";
    return obj.cost_fmt || money(obj.cost);
  }

  // 「预估速度 / 首字」的值：`130.4 tok/s · 2.9s`，和悬浮卡片保持同一写法
  function speedPair(obj) {
    return `${formatTps(obj?.tps)} · ${formatMs(obj?.ttft_ms)}`;
  }

  // 进度条行里只放速度，首字留给详情
  function speedInline(obj) {
    const tps = Number(obj?.tps) || 0;
    return tps > 0 ? formatTps(tps) : "";
  }

  // 进度条行的一行摘要：消耗 · 费用/次均 · 速度 · 占比（费用加粗、占比弱化）
  function rankMetaHtml(fmt, share, obj) {
    const parts = [escapeHtml(fmt), escapeHtml(costLabel(obj)) + avgSpan(obj)];
    const speed = speedInline(obj);
    if (speed) parts.push(escapeHtml(speed));
    return `<strong>${parts.filter(Boolean).join(" · ")}</strong> · ${escapeHtml(formatShare(share))}`;
  }

  // 悬浮卡片/详情面板里的费用：说清「未配价」，而不是甩一个横杠让人猜
  function costText(obj) {
    if (!obj) return "—";
    const cost = Number(obj.cost) || 0;
    if (cost > 0) return obj.cost_fmt || money(cost);
    if ((Number(obj.priced_n) || 0) > 0) return obj.cost_fmt || money(0);
    return "未配价";
  }

  // 次均费用 = 费用 / 请求次数；没配价或没请求时返回 null，由调用方决定怎么省略
  function avgCost(obj) {
    const cost = Number(obj?.cost) || 0;
    const turns = Number(obj?.turns) || 0;
    if (!(cost > 0) || !turns) return null;
    return money(cost / turns);
  }

  // 「¥14.39 / ¥0.12」的统一写法：两个价格同字号，只靠斜杠配对
  function costWithAvg(obj) {
    return escapeHtml(costText(obj)) + avgSpan(obj);
  }

  // 次均那半个片段（含斜杠），供各类模板复用
  function avgSpan(obj) {
    const avg = avgCost(obj);
    return avg ? ` / ${avg}` : "";
  }

  // 速度/首字是逐请求中位数，跨时段/跨天合并时按采样数加权，得到整体近似值
  function poolSpeed(items) {
    let tpsSum = 0;
    let tpsN = 0;
    let ttftSum = 0;
    let ttftN = 0;
    for (const it of items || []) {
      const n1 = Number(it?.speed_n) || 0;
      const v1 = Number(it?.tps);
      if (n1 > 0 && v1 > 0) {
        tpsSum += v1 * n1;
        tpsN += n1;
      }
      const n2 = Number(it?.ttft_n) || 0;
      const v2 = Number(it?.ttft_ms);
      if (n2 > 0 && v2 > 0) {
        ttftSum += v2 * n2;
        ttftN += n2;
      }
    }
    return {
      tps: tpsN ? round1(tpsSum / tpsN) : null,
      speed_n: tpsN,
      ttft_ms: ttftN ? Math.round(ttftSum / ttftN) : null,
      ttft_n: ttftN,
    };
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
    window.MimoPluginHost?.broadcastTheme();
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

  // 强制刷新：先让服务端丢弃缓存重扫库，再拉一次概览（刷新按钮 / R 键 / 回到前台共用）
  async function refreshAll() {
    try {
      await fetch("/api/refresh", { credentials: "same-origin" });
    } catch (_) {}
    return loadOverview();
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

    window.MimoPluginHost?.broadcastData(data);

    // 弹窗（会话详情）也跟随刷新，避免主页更新了而弹窗还是旧数据
    if (state.drawerId && drawerOpen()) scheduleDrawerRefresh();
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
    // 次均费用单独一行，跟在日均下面
    const perTurn = configured && t.turns ? (Number(t.cost) || 0) / t.turns : 0;
    set("#kpi-cost-avg", perTurn > 0 ? `次均 ${money(perTurn)}` : "");
    const avgEl = $("#kpi-cost-avg");
    if (avgEl) avgEl.hidden = !avgEl.textContent;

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
          <div class="tt-row"><span>预估费用 / 次均</span><strong>${costWithAvg(d)}</strong></div>
          <div class="tt-row"><span>预估速度 / 首字</span><strong>${formatTps(d.tps)} · ${formatMs(d.ttft_ms)}</strong></div>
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
    const tps = Number(d.tps) || 0;
    return `
      <div class="hc-title">${escapeHtml(d.model || "")}</div>
      <div class="hc-row"><span>消耗</span><strong>${formatTok(tokens)}（${exact(tokens)}）</strong></div>
      <div class="hc-row"><span>预估费用 / 次均</span><strong>${costWithAvg(d)}</strong></div>
      ${tps ? `<div class="hc-row"><span>预估速度 / 首字</span><strong>${formatTps(tps)} · ${formatMs(d.ttft_ms)}</strong></div>` : ""}
      ${turns ? `<div class="hc-row"><span>请求 / 次均</span><strong>${exact(turns)} 次/${formatTok(tokens / turns)}</strong></div>` : ""}
      <div class="hc-row"><span>入/出/缓存</span><strong>${formatTok(Number(d.input) || 0)} / ${formatTok(Number(d.output) || 0)} / ${formatTok(Number(d.cache) || 0)}</strong></div>
      <div class="hc-row"><span>命中率</span><strong>${Number(d.cache_hit) || 0}%</strong></div>
      <div class="hc-row"><span>占比</span><strong>${share}%</strong></div>`;
  }

  function modelHoverAttrs(m) {
    return `data-model="${escapeHtml(m.model)}" data-tokens="${m.tokens}" data-share="${m.share || 0}" data-turns="${m.turns || 0}" data-input="${m.input || 0}" data-output="${m.output || 0}" data-cache="${m.cache || 0}" data-cache-hit="${m.cache_hit || 0}" data-cost="${m.cost || 0}" data-cost-fmt="${escapeHtml(m.cost_fmt || "")}" data-priced="${m.priced_n || 0}" data-tps="${m.tps || ""}" data-ttft="${m.ttft_ms ?? ""}"`;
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
        cost: Number(row.dataset.cost) || 0,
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
      setHtmlAnimated(
        statsEl,
        `
        <div class="ss-row">
          <div class="ss-item"><span class="ss-l">消耗</span><span class="ss-v">${escapeHtml(payload.fmt || formatTok(payload.tokens))}</span><span class="ss-x">${exact(payload.tokens)}</span></div>
          <div class="ss-item"><span class="ss-l">预估费用 / 次均</span><span class="ss-v">${costWithAvg(payload)}</span></div>
          <div class="ss-item"><span class="ss-l">预估速度 / 首字</span><span class="ss-v">${speedPair(payload)}</span></div>
          <div class="ss-item"><span class="ss-l">请求 / 次均</span><span class="ss-v">${exact(payload.turns)} 次/${payload.avg_fmt || formatTok(payload.turns ? payload.tokens / payload.turns : 0)}</span></div>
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
          metaHtml: rankMetaHtml(m.fmt || formatTok(m.tokens), m.share, m),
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
        <div class="tt-row"><span>预估费用 / 次均</span><strong>${costWithAvg(item)}</strong></div>
        <div class="tt-row"><span>预估速度 / 首字</span><strong>${formatTps(item.tps)} · ${formatMs(item.ttft_ms)}</strong></div>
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
          cost: 0,
          priced_n: 0,
          parts: [],
        };
        cur.tokens += s.tokens;
        cur.turns += s.turns || 0;
        cur.input += s.input || 0;
        cur.output += s.output || 0;
        cur.cache += s.cache || 0;
        cur.cache_read += s.cache_read || 0;
        cur.cache_write += s.cache_write || 0;
        // 费用和已配价次数也要跟着合并，否则悬浮卡片会把已配价的模型当成未配价
        cur.cost += s.cost || 0;
        cur.priced_n += s.priced_n || 0;
        cur.parts.push(s);
        modelMap.set(s.model, cur);
      });
    });
    const models = [...modelMap.values()]
      .sort((a, b) => b.tokens - a.tokens)
      .map(({ parts, ...m }) => ({
        ...m,
        cost_fmt: money(m.cost),
        share: tokens ? round1((m.tokens / tokens) * 100) : 0,
        cache_hit: m.cache_read + m.cache_write + m.input > 0
          ? Math.round((m.cache_read / (m.cache_read + m.cache_write + m.input)) * 100)
          : 0,
        // 速度/首字按各时段采样数加权，多选时也能给出每个模型的值
        ...poolSpeed(parts),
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
        // 逐请求中位数无法直接相加，按各时段采样数加权得出整体近似值
        ...poolSpeed(picked),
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
        // 颜色按模型在全局序（与图例同源）取：某时段缺席的模型不能把后面模型的颜色顶掉
        const gi = s ? hourlyCache.models.indexOf(s.model) : -1;
        const color = MODEL_COLORS[(gi >= 0 ? gi : i) % MODEL_COLORS.length];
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
      setHtmlAnimated(
        statsEl,
        `
        <div class="ss-row">
          <div class="ss-item"><span class="ss-l">消耗</span><span class="ss-v">${formatTok(h.tokens)}</span><span class="ss-x">${exact(h.tokens)}</span></div>
          <div class="ss-item"><span class="ss-l">预估费用 / 次均</span><span class="ss-v">${costWithAvg(h)}</span></div>
          <div class="ss-item"><span class="ss-l">预估速度 / 首字</span><span class="ss-v">${speedPair(h)}</span></div>
          <div class="ss-item"><span class="ss-l">请求 / 次均</span><span class="ss-v">${exact(h.turns)} 次/${h.avg_fmt || formatTok(h.turns ? h.tokens / h.turns : 0)}</span></div>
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
        const gi = hourlyCache.models.indexOf(s.model);
        return rankRow({
          name: s.model,
          metaHtml: rankMetaHtml(s.fmt || formatTok(s.tokens), share, s),
          pct: share,
          fillClass: `model-${(gi >= 0 ? gi : i) % 4}`,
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
  function rankRow({ name, meta, metaHtml: metaHtmlIn, pct, sub, fillClass = "", id = "", kind = "", open = false, detail = "", dataAttrs = "" }) {
    // meta: "6.91亿 · 72.1%" → 消耗加粗、占比弱化；metaHtml 由调用方自行拼好并转义
    let metaHtml = typeof metaHtmlIn === "string" ? metaHtmlIn : escapeHtml(meta || "");
    const m = !metaHtmlIn && (meta || "").match(/^(.*?)( · )([\d.]+%)(.*)$/);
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
          metaHtml: rankMetaHtml(m.fmt, m.share, m),
          pct: m.share,
          sub: `${m.turns} 次/${m.avg_fmt} · 首字 ${formatMs(m.ttft_ms)}`,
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
          <div class="mini-row"><span class="n">入/出/缓存</span><span class="v">${formatTok(m.input)} / ${formatTok(m.output)} / ${formatTok(m.cache)}</span></div>
          <div class="mini-row"><span class="n">预估费用 / 次均</span><span class="v">${costWithAvg(m)}</span></div>
          <div class="mini-row"><span class="n">预估速度 / 首字</span><span class="v">${speedPair(m)}</span></div>
          <div class="mini-row"><span class="n">命中率</span><span class="v">${m.cache_hit}%</span></div>
          <div class="mini-row"><span class="n">会话</span><span class="v">${m.sessions || 0}</span></div>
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
          metaHtml: rankMetaHtml(p.fmt, p.share, p),
          pct: p.share,
          sub: `${p.sessions} 会话 · ${p.turns} 轮${p.path ? " · " + shortPath(p.path) : ""}`,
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
    const turns = p.turns || 0;
    return `
      <div class="rank-detail">
        <div class="rank-detail-head">
          <span class="rank-detail-title">指标</span>
          <button type="button" class="rank-detail-close" data-collapse="1" aria-label="收起">×</button>
        </div>
        <div class="rank-detail-grid">
          <div class="mini-row"><span class="n">请求 / 次均</span><span class="v">${exact(turns)} 次/${p.avg_fmt || formatTok(turns ? p.tokens / turns : 0)}</span></div>
          <div class="mini-row"><span class="n">入/出/缓存</span><span class="v">${formatTok(p.input)} / ${formatTok(p.output)} / ${formatTok(p.cache)}</span></div>
          <div class="mini-row"><span class="n">预估费用 / 次均</span><span class="v">${costWithAvg(p)}</span></div>
          <div class="mini-row"><span class="n">预估速度 / 首字</span><span class="v">${speedPair(p)}</span></div>
          <div class="mini-row"><span class="n">命中率</span><span class="v">${p.cache_hit}%</span></div>
          <div class="mini-row"><span class="n">会话</span><span class="v">${p.sessions || 0}</span></div>
        </div>
        <div class="rank-detail-title">模型分布</div>
        <div class="rank-detail-grid">
        ${
          models.length
            ? models
                .slice(0, 8)
                .map(
                  (m) =>
                    `<div class="mini-row" ${modelHoverAttrs(m)} style="cursor:default"><span class="n">${escapeHtml(m.model)}</span><span class="v">${formatTok(m.tokens)} · ${escapeHtml(costText(m))} · ${m.share}%</span></div>`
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
          <td class="num tok-col" style="color:var(--text);font-weight:600">${s.fmt}</td>
          <td class="num tps-col">${escapeHtml(formatTps(s.tps))}</td>
          <td class="num hit-col">${s.cache_hit ?? 0}%</td>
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
  async function openDrawer(id, opts = {}) {
    if (!id) return;
    const silent = !!opts.silent;
    // 静默刷新排队即可；用户主动点开新会话时直接重开，旧请求回来按 id 丢弃
    if (silent && state.drawerLoading) {
      state.drawerQueued = true;
      return;
    }
    state.drawerLoading = true;
    // 换会话就丢掉上一条会话的展开状态，避免 message_id 万一撞上时张冠李戴
    if (state.drawerId !== id) {
      state.turnOpen.clear();
      state.turnData.clear();
    }
    state.drawerId = id;
    const drawer = $("#drawer");
    const backdrop = $("#drawer-backdrop");
    const drawerWasOpen = !!drawer?.classList.contains("open");
    drawer?.classList.add("open");
    drawer?.setAttribute("aria-hidden", "false");
    if (backdrop) backdrop.hidden = false;
    if (!drawerWasOpen) lockScroll(true);

    const title = $("#drawer-title");
    const sub = $("#drawer-sub");
    const scope = $("#drawer-scope");
    const kpis = $("#drawer-kpis");
    const models = $("#drawer-models");
    const turns = $("#drawer-turns");
    const turnsScroll = turns ? turns.scrollTop : 0;
    // 静默刷新（主页数据更新时）不清空内容，避免闪一下「加载中」
    if (!silent) {
      if (title) title.textContent = "加载中…";
      if (sub) sub.textContent = "";
      if (scope) scope.innerHTML = "";
      if (kpis) kpis.innerHTML = "";
      if (models) models.innerHTML = "";
      if (turns) turns.innerHTML = `<div class="turn-item"><div class="t-model">加载中…</div></div>`;
    }

    try {
      const d = await fetchJSON(`/api/session?id=${encodeURIComponent(id)}`);
      if (!d.ok) throw new Error(d.error || "加载失败");
      if (state.drawerId !== id) return;
      if (title) title.textContent = d.title || id;
      if (sub) sub.textContent = d.directory || id;
      if (scope) {
        const created = d.first_req_label || "";
        const latest = d.last_req_label || "";
        // 抽屉永远是整个会话的累计，这里把口径写明白
        const text =
          created && latest
            ? created === latest
              ? `创建于 ${created}，至今`
              : `创建于 ${created}，至今 ${latest}`
            : "自创建至今的累计";
        scope.innerHTML = `<span>${escapeHtml(text)}</span>`;
      }
      if (kpis) {
        const t = d.totals;
        const nTurns = t.turns || 0;
        const avgFmt = formatTok(nTurns ? t.tokens / nTurns : 0);
        const cache = t.cache_read + t.cache_write;
        const perTurnCost = avgCost(t);
        kpis.innerHTML = `
          <div class="dk"><div class="l">消耗</div><div class="v">${t.fmt}</div></div>
          <div class="dk"><div class="l">费用 / 次均</div><div class="v v-sm">${escapeHtml(costText(t))}${
            perTurnCost ? ` / ${perTurnCost}` : ""
          }</div></div>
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
                  <span class="v">${m.fmt} · ${escapeHtml(costLabel(m))}${avgSpan(m)} · ${formatTps(m.tps)} · 命中 ${m.cache_hit ?? 0}% · ${m.share}%</span>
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
        fillTurnFilter(all);
        const matched = all.filter(turnMatchesFilter);
        const rows = matched.slice(-50).reverse();
        if (hint) {
          hint.textContent = all.length
            ? state.turnFilter
              ? `匹配 ${exact(matched.length)} 条，显示最近 ${rows.length} 条`
              : `显示最近 ${rows.length} / ${exact(totalTurns)} 条`
            : "";
        }
        turns.innerHTML =
          rows
            .map((t) => {
              const cache = (t.cache_read || 0) + (t.cache_write || 0);
              const sum = (t.total || 1) || 1;
              const pIn = ((t.input || 0) / sum) * 100;
              const pOut = (((t.output || 0) + (t.reasoning || 0)) / sum) * 100;
              const pCache = (cache / sum) * 100;
              const cr = t.cache_read || 0;
              const cw = t.cache_write || 0;
              const hit = cr + cw + (t.input || 0) > 0 ? Math.round((cr / (cr + cw + (t.input || 0))) * 100) : 0;
              const open = !!t.id && state.turnOpen.has(t.id);
              return `
          <div class="turn-item${open ? " open" : ""}" data-mid="${escapeHtml(t.id || "")}"
               ${t.id ? `role="button" tabindex="0" aria-expanded="${open}"` : ""}>
            <div class="t-model">${escapeHtml(t.model)}</div>
            <div class="t-tok">${formatTok(t.total)} · 命中 ${hit}% · ${escapeHtml(t.priced ? t.cost_fmt : "—")}</div>
            <div class="t-bar" title="入/出/缓存 ${formatTok(t.input)} / ${formatTok(t.output)} / ${formatTok(cache)}">
              <i style="width:${pIn}%;background:var(--blue)"></i>
              <i style="width:${pOut}%;background:var(--violet)"></i>
              <i style="width:${pCache}%;background:var(--cyan)"></i>
            </div>
            <div class="t-io">入/出/缓存 ${formatTok(t.input)} / ${formatTok(t.output)} / ${formatTok(cache)} · ${formatTps(t.tps)} · 首字 ${formatMs(t.ttft_ms)} · 总耗时 ${formatMs(t.elapsed_ms)}</div>
            <div class="t-time">
              <span class="t-ts">${escapeHtml(t.time_label)}</span>
              ${turnKindsHtml(t.kinds)}
              ${t.id ? `<span class="t-caret" aria-hidden="true"></span>` : ""}
            </div>
          </div>${turnDetailHtml(t.id)}`;
            })
            .join("") ||
          `<div class="turn-item"><div class="t-model">${
            state.turnFilter ? "没有符合筛选的请求" : "无请求记录"
          }</div></div>`;
        if (silent) turns.scrollTop = turnsScroll;
      }
    } catch (err) {
      if (turns) turns.innerHTML = `<div class="turn-item"><div class="t-model">加载失败：${escapeHtml(err.message)}</div></div>`;
    } finally {
      state.drawerLoading = false;
      if (state.drawerQueued) {
        state.drawerQueued = false;
        scheduleDrawerRefresh();
      }
    }
  }

  // 主页数据刷新时同步刷新弹窗内容（保持滚动位置，不闪「加载中」）
  function scheduleDrawerRefresh() {
    if (!state.drawerId || !drawerOpen()) return;
    // 只留还展开着的那几份：收起后再点开要重新取，免得看到上一轮的旧快照
    for (const id of state.turnData.keys()) {
      if (!state.turnOpen.has(id)) state.turnData.delete(id);
    }
    openDrawer(state.drawerId, { silent: true });
  }

  function closeDrawer() {
    state.drawerId = null;
    state.drawerQueued = false;
    const drawer = $("#drawer");
    const backdrop = $("#drawer-backdrop");
    const drawerWasOpen = !!drawer?.classList.contains("open");
    drawer?.classList.remove("open");
    drawer?.setAttribute("aria-hidden", "true");
    if (backdrop) backdrop.hidden = true;
    if (drawerWasOpen) lockScroll(false);
    state.turnOpen.clear();
    state.turnData.clear();
  }

  // ── turn detail（点开一条请求看它内部怎么想的）──────────────
  // 一次请求 = 一次模型调用，内部按发生顺序排着思考 / 正文 / 工具调用。
  // 思考长度从 0 到十几万字符都有，单块用自己的滚动容器兜住，不撑破抽屉。

  // 折叠状态下先把「这条里头有什么」标出来，省得逐条点开找。
  // 只回标签本身，位置交给调用方——它贴着时间那行排，不额外占一行高度。
  const TURN_TOOL_BADGES = 4;

  function turnKindsHtml(kinds) {
    if (!kinds) return "";
    const chips = [];
    if (kinds.reasoning) chips.push(`<span class="tk tk-think">思考</span>`);
    if (kinds.text) chips.push(`<span class="tk tk-say">正文</span>`);
    const tools = kinds.tools || [];
    tools.slice(0, TURN_TOOL_BADGES).forEach((x) => {
      chips.push(`<span class="tk tk-tool">${escapeHtml(x.name)}${x.n > 1 ? ` ×${x.n}` : ""}</span>`);
    });
    if (tools.length > TURN_TOOL_BADGES) {
      chips.push(`<span class="tk tk-more">+${tools.length - TURN_TOOL_BADGES}</span>`);
    }
    return chips.join("");
  }

  // 请求列表的内容筛选：只看有思考的、有正文的，或某一种工具
  function turnMatchesFilter(t) {
    const f = state.turnFilter;
    if (!f) return true;
    const k = t.kinds || {};
    if (f === "reasoning") return !!k.reasoning;
    if (f === "text") return !!k.text;
    if (f.indexOf("tool:") === 0) {
      const name = f.slice(5);
      return (k.tools || []).some((x) => x.name === name);
    }
    return true;
  }

  // 下拉里只列这个会话真出现过的内容，空选项不占位
  function fillTurnFilter(list) {
    const sel = $("#turn-filter");
    if (!sel) return;
    const tools = new Set();
    let hasThink = false;
    let hasText = false;
    for (const t of list) {
      const k = t.kinds || {};
      if (k.reasoning) hasThink = true;
      if (k.text) hasText = true;
      for (const x of k.tools || []) tools.add(x.name);
    }
    const opts = [`<option value="">全部内容</option>`];
    if (hasThink) opts.push(`<option value="reasoning">含思考</option>`);
    if (hasText) opts.push(`<option value="text">含正文</option>`);
    [...tools].sort().forEach((name) => {
      opts.push(`<option value="tool:${escapeHtml(name)}">含 ${escapeHtml(name)}</option>`);
    });
    const html = opts.join("");
    if (sel.dataset.sig !== html) {
      sel.innerHTML = html;
      sel.dataset.sig = html;
    }
    // 换了会话、原来的筛选值已经不存在，就退回全部
    if (state.turnFilter && ![...sel.options].some((o) => o.value === state.turnFilter)) {
      state.turnFilter = "";
    }
    sel.value = state.turnFilter;
  }

  function turnDetailHtml(id) {
    if (!id || !state.turnOpen.has(id)) return "";
    const d = state.turnData.get(id);
    return `<div class="turn-detail" data-detail="${escapeHtml(id)}">${
      d ? renderTurnDetail(d) : `<div class="td-loading">正在读取这次请求…</div>`
    }</div>`;
  }

  function renderTurnDetail(d) {
    const t = d.tokens || {};
    const th = d.thinking || {};
    // 只写这次真有的东西：没有思考就不提思考，别用「没有留下…」占位
    const io = [`入 ${exact(t.input)}`, `出 ${exact(t.output)}`];
    if (t.reasoning) io.push(`思考 ${exact(t.reasoning)}`);

    const bits = [];
    if (th.blocks) bits.push(`思考 ${th.blocks} 段 · ${exact(th.chars)} 字 · ${formatMs(th.ms)}`);
    if (d.tool_count) bits.push(`工具 ${d.tool_count} 次`);
    if (d.finish_reason) bits.push(`结束于 ${d.finish_reason}`);

    const blocks = mergeToolRuns(d.blocks || []).map(renderTurnBlock).join("");
    return `
      <div class="td-head">
        <span class="td-io">${io.join(" · ")}</span>
        ${bits.length ? `<span class="td-sub">${escapeHtml(bits.join(" · "))}</span>` : ""}
      </div>
      ${blocks ? `<div class="td-blocks">${blocks}</div>` : ""}`;
  }

  // 相邻的同一工具（连着读三个文件、连跑两条命令）收成一条，避免一屏全是卡片。
  // 只有彼此紧挨着才合并，中间夹着思考或正文就各算各的。
  function mergeToolRuns(blocks) {
    const out = [];
    for (const b of blocks) {
      const last = out[out.length - 1];
      if (b.kind === "tool" && last && last.kind === "tool-run" && last.tool === b.tool) {
        last.items.push(b);
        last.ms += b.ms || 0;
        continue;
      }
      if (b.kind === "tool") {
        out.push({ kind: "tool-run", tool: b.tool, items: [b], ms: b.ms || 0 });
        continue;
      }
      out.push(b);
    }
    return out;
  }

  function renderTurnBlock(b) {
    if (b.kind === "thinking" || b.kind === "text") {
      const thinking = b.kind === "thinking";
      const meta = thinking ? `${exact(b.chars)} 字 · ${formatMs(b.ms)}` : `${exact(b.chars)} 字`;
      // 截断提示放在滚动容器外面，免得被一起复制走
      const cut = b.truncated
        ? `<div class="td-cut">原文 ${exact(b.chars)} 字，这里只显示前 ${exact(b.text.length)} 字</div>`
        : "";
      return `
        <div class="td-block ${thinking ? "td-thinking" : "td-say"}">
          <div class="td-block-head">
            <span class="td-tag ${thinking ? "" : "td-tag-say"}">${thinking ? "思考" : "正文"}</span>
            <span class="td-mini">${meta}</span>
            <button type="button" class="td-copy">复制</button>
          </div>
          <div class="td-text">${escapeHtml(b.text)}</div>${cut}
        </div>`;
    }
    if (b.kind === "tool-run") return renderToolRun(b);
    return "";
  }

  function renderToolRun(run) {
    const items = run.items || [];
    if (items.length === 1) {
      const b = items[0];
      return `
        <div class="td-block td-tool">
          <div class="td-block-head">
            <span class="td-tag td-tag-tool">${escapeHtml(b.tool)}</span>
            <span class="td-mini">${escapeHtml(b.status || "")}${b.ms ? ` · ${formatMs(b.ms)}` : ""}</span>
          </div>
          ${b.label ? `<div class="td-tool-label">${escapeHtml(b.label)}</div>` : ""}
        </div>`;
    }
    const calls = items
      .map(
        (b) => `
        <div class="td-tool-call">
          <span class="td-tool-label">${escapeHtml(b.label || "—")}</span>
          <span class="td-mini">${escapeHtml(b.status || "")}${b.ms ? ` · ${formatMs(b.ms)}` : ""}</span>
        </div>`
      )
      .join("");
    return `
      <details class="td-block td-tool td-tool-run">
        <summary>
          <span class="td-tag td-tag-tool">${escapeHtml(run.tool)}</span>
          <span class="td-mini">×${items.length}${run.ms ? ` · 累计 ${formatMs(run.ms)}` : ""}</span>
        </summary>
        <div class="td-tool-list">${calls}</div>
      </details>`;
  }

  // 剪贴板 API 只在安全上下文可用，而这个服务常被局域网 http 地址打开，
  // 那里 navigator.clipboard 是空的，所以留一条 textarea + execCommand 的旧路。
  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;top:-1000px;left:0;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  function turnDetailNode(id) {
    return [...document.querySelectorAll("#drawer-turns .turn-detail")].find((el) => el.dataset.detail === id);
  }

  async function toggleTurn(id, item) {
    if (!id || !item) return;
    if (state.turnOpen.has(id)) {
      state.turnOpen.delete(id);
      item.classList.remove("open");
      item.setAttribute("aria-expanded", "false");
      turnDetailNode(id)?.remove();
      return;
    }

    state.turnOpen.add(id);
    item.classList.add("open");
    item.setAttribute("aria-expanded", "true");

    const box = document.createElement("div");
    box.className = "turn-detail";
    box.dataset.detail = id;
    const cached = state.turnData.get(id);
    box.innerHTML = cached ? renderTurnDetail(cached) : `<div class="td-loading">正在读取这次请求…</div>`;
    item.after(box);
    if (cached) return;

    try {
      const d = await fetchJSON(`/api/turn?id=${encodeURIComponent(id)}`);
      if (!d.ok) throw new Error(d.error || "加载失败");
      state.turnData.set(id, d);
      // 读回来的时候用户可能已经收起、或者抽屉里已经换成别的会话
      if (!state.turnOpen.has(id)) return;
      const live = turnDetailNode(id);
      if (live) live.innerHTML = renderTurnDetail(d);
    } catch (err) {
      const live = turnDetailNode(id);
      if (live) live.innerHTML = `<div class="td-empty">读取失败：${escapeHtml(err.message)}</div>`;
    }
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

  const CURRENCY_SYMBOLS = { CNY: "¥", RMB: "¥", USD: "$", EUR: "€", JPY: "JP¥", HKD: "HK$" };
  let priceView = "entries";
  let priceSearchQuery = "";

  function priceCurrencySymbol() {
    const code = ($("#price-currency")?.value || priceState.currency || "CNY").toUpperCase();
    return CURRENCY_SYMBOLS[code] || priceState.symbol || "¥";
  }

  function syncPriceCurrencySymbols() {
    const sym = priceCurrencySymbol();
    $$("#price-tbody .pi-sym").forEach((el) => {
      el.textContent = sym;
    });
  }

  function discountBadgeText(rawMult) {
    const m = normMultiplier(rawMult);
    if (!m || m >= 1) return "原价";
    const zhe = Math.round(m * 100) / 10;
    const save = Math.round((1 - m) * 100);
    return `${zhe}折 · 省${save}%`;
  }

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
    const sym = priceCurrencySymbol();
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
      <tr data-idx="${idx}" data-search="${escapeHtml(`${e.model || ""} ${provSel || ""}`.toLowerCase())}">
        <td>
          <div class="price-cell">
            <div class="price-model-row">
              ${optionsHtml("price-model-sel", knownModels(), modelCustom ? CUSTOM_OPT : e.model || "", (m) => m, "选择模型")}
              <input class="price-input price-model" value="${escapeHtml(modelCustom ? e.model : "")}" placeholder="模型 ID" aria-label="模型 ID" ${modelCustom ? "" : "hidden"} />
            </div>
            <div class="price-prov-row">
              <span class="price-prov-lbl">渠道</span>
              ${optionsHtml(
                "price-prov-sel",
                knownProviders(),
                provCustom ? CUSTOM_OPT : provSel,
                (p) => {
                  const n = providerTurns(p);
                  const short = p || "全部渠道";
                  return n ? `${short} · ${formatTok(n)}` : short;
                },
                "全部渠道（通用）"
              )}
              <input class="price-input price-prov" value="${escapeHtml(provCustom ? provSel : "")}" placeholder="自定义渠道 ID" aria-label="渠道 ID" ${provCustom ? "" : "hidden"} />
            </div>
          </div>
        </td>
        <td>
          <div class="price-num-box tone-in">
            <span class="pi-sym">${escapeHtml(sym)}</span>
            <input class="price-input price-num price-in" type="text" inputmode="decimal" value="${escapeHtml(num(e.input))}" placeholder="0" aria-label="输入单价" />
          </div>
        </td>
        <td>
          <div class="price-num-box tone-cr">
            <span class="pi-sym">${escapeHtml(sym)}</span>
            <input class="price-input price-num price-cr" type="text" inputmode="decimal" value="${escapeHtml(num(e.cache_read))}" placeholder="0" aria-label="输入（命中缓存）单价" />
          </div>
        </td>
        <td>
          <div class="price-num-box tone-out">
            <span class="pi-sym">${escapeHtml(sym)}</span>
            <input class="price-input price-num price-out" type="text" inputmode="decimal" value="${escapeHtml(num(e.output))}" placeholder="0" aria-label="输出单价" />
          </div>
        </td>
        <td>
          <div class="price-num-box tone-cw">
            <span class="pi-sym">${escapeHtml(sym)}</span>
            <input class="price-input price-num price-cw" type="text" inputmode="decimal" value="${escapeHtml(num(e.cache_write))}" placeholder="0" aria-label="缓存写入单价" />
          </div>
        </td>
        <td>
          <select class="price-input price-offpeak${offPeak ? " is-active" : ""}">${offOpts.join("")}</select>
        </td>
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
        <span class="pp-dash">→</span>
        <input class="price-input pp-time pp-end" value="${escapeHtml(r.end || "")}" placeholder="08:30" aria-label="结束时间" />
        <span class="pp-dash">×</span>
        <input class="price-input pp-mult" value="${escapeHtml(r.multiplier ?? "")}" placeholder="0.5" aria-label="折扣系数" />
        <span class="pp-save-tag">${escapeHtml(discountBadgeText(r.multiplier))}</span>
        <button type="button" class="pp-del-rule" title="删除该时段" aria-label="删除该时段">×</button>
      </div>`;
  }

  function ruleRowSummary(r) {
    const day = { all: "每天", weekday: "工作日", weekend: "周末" }[r.days] || "每天";
    return `${day} ${r.start || "--"}–${r.end || "--"}（${discountBadgeText(r.multiplier)}）`;
  }

  function profileHtml(p, pi) {
    const collapsed = !!p.collapsed;
    const rules = p.rules || [];
    const summary = rules.length ? rules.map(ruleRowSummary).join("，") : "无时段";
    return `
      <div class="price-profile${collapsed ? " collapsed" : ""}" data-pi="${pi}" data-pid="${escapeHtml(p.id)}">
        <div class="pp-head">
          <button type="button" class="pp-toggle" aria-expanded="${collapsed ? "false" : "true"}" aria-label="展开/收起该字典" title="展开 / 收起"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg></button>
          <input class="price-input pp-name" value="${escapeHtml(p.name || "")}" placeholder="规则名，如 DeepSeek 谷时" aria-label="字典名" />
          <span class="pp-badge">${rules.length} 个时段</span>
          <button type="button" class="pp-del" title="删除该规则">删除</button>
        </div>
        <div class="pp-summary" title="${escapeHtml(summary)}">${escapeHtml(summary)}</div>
        <div class="pp-body">
          <div class="pp-rules">${rules.map(ruleRowHtml).join("")}</div>
          <button type="button" class="pp-add-rule">+ 添加时段</button>
          <p class="pp-hint">时段支持 <code>0030</code> 或 <code>00:30</code>；折扣填 <code>0.5</code> 或 <code>5</code> 均表示五折；<code>00:00–24:00</code> 为全天</p>
        </div>
      </div>`;
  }

  function renderProfiles() {
    const box = $("#price-profiles");
    if (!box) return;
    box.innerHTML = priceState.profiles.length
      ? priceState.profiles.map(profileHtml).join("")
      : `<div class="price-empty">还没有谷时折扣规则。点击右上角「+ 新建谷时规则」或到「模型价目 → 一键预设」添加官方谷时方案。</div>`;
    bindProfileInputs(box);
    renderPriceOverview();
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
      const syncTag = () => {
        const tag = inp.closest(".pp-rule")?.querySelector(".pp-save-tag");
        if (tag) tag.textContent = discountBadgeText(inp.value);
      };
      inp.addEventListener("input", (ev) => {
        if (!ev.isComposing) sanitizeNum(inp);
        syncTag();
      });
      inp.addEventListener("compositionend", () => {
        sanitizeNum(inp);
        syncTag();
      });
    });
  }

  function applyPriceSearch() {
    const q = (priceSearchQuery || "").trim().toLowerCase();
    const rows = $$("#price-tbody tr");
    rows.forEach((tr) => {
      if (!q) {
        tr.classList.remove("row-hidden");
        return;
      }
      const hay = [
        tr.dataset.search || "",
        tr.querySelector(".price-model")?.value || "",
        tr.querySelector(".price-prov")?.value || "",
      ]
        .join(" ")
        .toLowerCase();
      tr.classList.toggle("row-hidden", !hay.includes(q));
    });
  }

  function renderUnpricedList() {
    const listEl = $("#price-unpriced-list");
    if (!listEl) return;
    const have = new Set(
      priceState.entries.map((e) => `${(e.provider || "").toLowerCase()}::${(e.model || "").toLowerCase()}`)
    );
    if (!priceState.unpriced.length) {
      listEl.innerHTML = `<div style="padding:10px;font-size:11.5px;color:var(--text-3);text-align:center">本机模型均已配价</div>`;
      return;
    }
    listEl.innerHTML = priceState.unpriced
      .map((a, idx) => {
        const key = `${(a.provider || "").toLowerCase()}::${a.model.toLowerCase()}`;
        const added = have.has(key);
        const provTag = a.provider ? `<span class="pup-prov">${escapeHtml(a.provider)}</span>` : "";
        return `
          <div class="pup-row">
            <div style="min-width:0;display:flex;align-items:baseline;overflow:hidden">
              <span class="pup-model" title="${escapeHtml(a.model)}">${escapeHtml(a.model)}</span>${provTag}
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-shrink:0">
              <span class="pup-meta">${formatTok(a.turns || 0)} 次</span>
              <button type="button" class="pup-add-one" data-unpriced-idx="${idx}" ${added ? "disabled" : ""}>
                ${added ? "已加入" : "加入"}
              </button>
            </div>
          </div>`;
      })
      .join("");
  }

  function setUnpricedPanelOpen(open) {
    const btn = $("#price-toggle-unpriced");
    const panel = $("#price-unpriced-panel");
    if (!btn || !panel) return;
    const show = !!open && priceState.unpriced.length > 0;
    btn.setAttribute("aria-expanded", show ? "true" : "false");
    panel.hidden = !show;
    if (show) renderUnpricedList();
  }

  function renderPriceOverview() {
    const nEntries = priceState.entries.length;
    const nProfiles = priceState.profiles.length;
    const cntE = $("#price-cnt-entries");
    const cntP = $("#price-cnt-profiles");
    if (cntE) cntE.textContent = String(nEntries);
    if (cntP) cntP.textContent = String(nProfiles);

    const statCnt = $("#price-stat-count");
    if (statCnt) statCnt.textContent = String(nEntries);

    const un = priceState.unpriced.length;
    const trigger = $("#price-toggle-unpriced");
    const label = $("#price-unpriced-label");
    const panel = $("#price-unpriced-panel");
    if (trigger && label) {
      if (un > 0) {
        trigger.hidden = false;
        label.textContent = `未配 ${un} 个`;
      } else {
        trigger.hidden = true;
        setUnpricedPanelOpen(false);
      }
    }
    if (panel && !panel.hidden) {
      if (!un) setUnpricedPanelOpen(false);
      else renderUnpricedList();
    }
  }

  function setPriceView(view) {
    priceView = view === "profiles" ? "profiles" : "entries";
    $$(".price-sub-btn").forEach((b) => {
      const on = b.dataset.priceView === priceView;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    const vE = $("#price-view-entries");
    const vP = $("#price-view-profiles");
    const aE = $("#price-actions-entries");
    const aP = $("#price-actions-profiles");
    if (vE) vE.hidden = priceView !== "entries";
    if (vP) vP.hidden = priceView !== "profiles";
    if (aE) aE.hidden = priceView !== "entries";
    if (aP) aP.hidden = priceView !== "profiles";
  }

  function renderPriceRows() {
    const tbody = $("#price-tbody");
    const empty = $("#price-empty");
    if (!tbody) return;
    tbody.innerHTML = priceState.entries.map(priceRowHtml).join("");
    if (empty) empty.hidden = priceState.entries.length > 0;
    bindPriceRowEvents(tbody);
    applyPriceSearch();
    renderPriceOverview();
  }

  function bindPriceRowEvents(tbody) {
    tbody.querySelectorAll(".price-del").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const tr = e.target.closest("tr");
        priceState.entries = collectEntries();
        priceState.entries.splice(Number(tr?.dataset.idx), 1);
        renderPriceRows();
        priceState.dirty = true;
        renderPriceSavedAt(priceState.updatedAt);
      });
    });
    tbody.querySelectorAll("tr").forEach((tr) => {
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
          else modelInput.value = "";
        }
      });
      const offSel = tr.querySelector(".price-offpeak");
      offSel?.addEventListener("change", () => {
        offSel.classList.toggle("is-active", !!offSel.value);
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
      priceState.symbol = d.symbol || CURRENCY_SYMBOLS[priceState.currency] || "¥";
      priceState.updatedAt = d.updated_at || 0;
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
      // 用户已经开始编辑了：只更新内存里的可用清单，不动正在编辑的行
      if (interrupted) {
        renderPriceOverview();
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
    let base = "";
    if (ts) {
      const d = new Date(ts);
      const pad = (x) => String(x).padStart(2, "0");
      base = `已存 prices.json · ${n} 条价目${profs ? ` / ${profs} 个谷时规则` : ""} · ${pad(d.getMonth() + 1)}-${pad(
        d.getDate()
      )} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } else if (n) {
      base = "尚未保存到 prices.json";
    }
    if (priceState.dirty) {
      el.innerHTML = `<span class="price-dirty-dot"></span><span>${escapeHtml(base ? "有未保存修改 · " + base : "有未保存修改")}</span>`;
    } else {
      el.textContent = base;
    }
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
    priceState.dirty = true;
    renderPriceRows();
    renderPriceSavedAt(priceState.updatedAt);
    setPriceMsg("");
  }

  function addProfile() {
    syncEditorState();
    const n = priceState.profiles.length + 1;
    priceState.profiles.push({
      id: `p${Date.now().toString(36)}${n}`,
      name: `谷时规则 ${n}`,
      collapsed: false, // 新建的直接展开，好马上填时段
      rules: [{ days: "all", start: "00:30", end: "08:30", multiplier: 0.5 }],
    });
    priceState.dirty = true;
    setPriceView("profiles");
    renderProfiles();
    renderPriceRows(); // 谷时下拉要能立刻选到新字典
    renderPriceSavedAt(priceState.updatedAt);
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

  // ── plugin hub (Settings → 插件平台) ──────────────────────
  const pluginState = {
    installed: [],
    examples: [],
    skillDoc: null,
    loading: false,
    lastFile: null,
  };

  function setPluginMsg(text, cls = "") {
    const el = $("#plug-msg");
    if (!el) return;
    el.textContent = text || "";
    el.className = "plug-msg" + (cls ? " " + cls : "");
  }

  const SVG_DOWNLOAD = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
  const SVG_TRASH = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
  const SVG_RELOAD = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`;
  const SVG_PIP = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5"/><polyline points="15 4 20 4 20 9"/><line x1="20" y1="4" x2="13" y2="11"/></svg>`;
  const CAN_DOC_PIP = typeof window !== "undefined" && "documentPictureInPicture" in window;
  const PLUG_DEFAULT_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><line x1="3" y1="9" x2="21" y2="9"/></svg>`;
  const PLUG_EX_ICONS = {
    "model-speed-analysis": `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`,
    "speed-monitor-orb": `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>`,
    "price-radar": `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/></svg>`,
    "cost-trend-curve": `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>`,
    "today-cost": `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="3"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`,
    "budget-tracker": `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>`,
  };

  function renderPluginInstalled() {
    const box = $("#plug-installed-list");
    const cnt = $("#plug-installed-count");
    if (cnt) cnt.textContent = String(pluginState.installed.length);
    if (!box) return;

    if (!pluginState.installed.length) {
      box.innerHTML = `<div class="plug-empty">还没有安装插件。拖入一个 <code>.zip</code> 插件包，或点击下方内置插件「一键安装」体验。</div>`;
      return;
    }

    box.innerHTML = pluginState.installed
      .map((p) => {
        const st = p.state || {};
        const enabled = !p.error && st.enabled !== false;
        const icSvg = PLUG_EX_ICONS[p.id] || PLUG_DEFAULT_SVG;
        const metaParts = [`v${p.version || "1.0.0"}`];
        if (p.error) metaParts.push("解析异常");
        const pipBtn =
          enabled && CAN_DOC_PIP
            ? `<button type="button" class="plug-icon-btn" data-act="pip" title="弹出桌面置顶（画中画悬浮窗）" aria-label="桌面置顶">${SVG_PIP}</button>`
            : "";
        return `
          <div class="plug-item${enabled ? "" : " is-disabled"}" data-pid="${escapeHtml(p.id)}">
            <div class="plug-item-icon">${icSvg}</div>
            <div class="plug-item-body">
              <div class="plug-item-top">
                <span class="plug-item-name">${escapeHtml(p.display_name || p.id)}</span>
                <span class="plug-item-meta">${escapeHtml(metaParts.join(" · "))}</span>
              </div>
              <p class="plug-item-desc" title="${escapeHtml(p.description || "")}">${escapeHtml(p.description || p.id)}</p>
            </div>
            <div class="plug-item-actions">
              ${
                enabled
                  ? `<button type="button" class="plug-icon-btn" data-act="reload" title="重新加载插件（源文件更新后立即生效）" aria-label="重新加载">${SVG_RELOAD}</button>`
                  : ""
              }
              ${pipBtn}
              <button type="button" class="plug-icon-btn" data-act="export" title="导出 .zip" aria-label="导出">${SVG_DOWNLOAD}</button>
              <button type="button" class="plug-icon-btn danger" data-act="uninstall" title="卸载插件" aria-label="卸载">${SVG_TRASH}</button>
              <span class="plug-sep" aria-hidden="true"></span>
              <label class="switch" title="${enabled ? "已启用" : "已停用"}">
                <input type="checkbox" data-act="toggle-enable" ${enabled ? "checked" : ""} ${p.error ? "disabled" : ""} />
                <span class="switch-ui" aria-hidden="true"></span>
              </label>
            </div>
          </div>`;
      })
      .join("");
  }

  function renderPluginExamples() {
    const box = $("#plug-examples-grid");
    if (!box) return;
    if (!pluginState.examples.length) {
      box.innerHTML = "";
      return;
    }
    box.innerHTML = pluginState.examples
      .map((ex) => {
        const icSvg = PLUG_EX_ICONS[ex.id] || `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="18" height="18" rx="3"/></svg>`;
        return `
      <div class="plug-ex-card" data-ex-id="${escapeHtml(ex.id)}">
        <div>
          <div class="plug-ex-head">
            <div class="plug-ex-icon">${icSvg}</div>
            <div style="min-width:0">
              <div class="plug-ex-title">${escapeHtml(ex.display_name || ex.id)}</div>
            </div>
          </div>
          <p class="plug-ex-desc" style="margin-top:6px">${escapeHtml(ex.description || "")}</p>
        </div>
        <div class="plug-ex-actions">
          <button type="button" class="btn ${ex.installed ? "ghost" : "primary"}" data-ex-act="install">
            ${ex.installed ? "更新 / 重装" : "一键安装"}
          </button>
          <button type="button" class="btn ghost" data-ex-act="download" title="下载示例 ZIP">下载 ZIP</button>
        </div>
      </div>`;
      })
      .join("");
  }

  async function loadPluginsHub(syncStage = false) {
    if (pluginState.loading) return;
    pluginState.loading = true;
    try {
      const d = await fetchJSON("/api/plugins");
      pluginState.installed = d.plugins || [];
      pluginState.examples = d.examples || [];
      renderPluginInstalled();
      renderPluginExamples();
      if (syncStage) {
        await window.MimoPluginHost?.sync();
      }
    } catch (err) {
      setPluginMsg("插件列表加载失败：" + err.message, "err");
    } finally {
      pluginState.loading = false;
    }
  }

  async function fetchOfficialSkill() {
    if (pluginState.skillDoc) return pluginState.skillDoc;
    const d = await fetchJSON("/api/plugins/skill");
    if (!d.ok) throw new Error(d.error || "获取 SKILL.md 失败");
    pluginState.skillDoc = d;
    return d;
  }

  async function importPluginFile(file, overwrite = false) {
    if (!file) return;
    setPluginMsg(`正在导入「${file.name}」…`);
    try {
      const res = await fetch(
        `/api/plugins/import?overwrite=${overwrite ? "1" : "0"}&filename=${encodeURIComponent(file.name)}`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/zip" },
          body: file,
        }
      );
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data.error === "already_exists" && !overwrite) {
        const ok = window.confirm(`${data.message || "该插件已安装"}。\n\n是否覆盖升级并保留原位置与设置？`);
        if (ok) return importPluginFile(file, true);
        setPluginMsg("已取消导入同名插件");
        return;
      }
      if (!res.ok || !data.ok) throw new Error(data.message || data.error || "导入失败");
      const p = data.plugin;
      setPluginMsg(`${data.created ? "导入成功" : "升级成功"}：「${p.display_name}」已适配并显示在看板上`, "ok");
      window.MimoPluginHost?.toast(`插件「${p.display_name}」已就绪`, "success");
      await loadPluginsHub(true);
    } catch (err) {
      setPluginMsg("导入失败：" + err.message, "err");
    }
  }

  async function installExamplePlugin(exId, overwrite = false) {
    setPluginMsg("正在安装示例插件…");
    try {
      const res = await fetch(
        `/api/plugins/examples/${encodeURIComponent(exId)}/install?overwrite=${overwrite ? "1" : "0"}`,
        { method: "POST", credentials: "same-origin" }
      );
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data.error === "already_exists" && !overwrite) {
        const ok = window.confirm(`${data.message || "该示例插件已安装"}，是否重新安装最新版？`);
        if (ok) return installExamplePlugin(exId, true);
        setPluginMsg("已取消重装");
        return;
      }
      if (!res.ok || !data.ok) throw new Error(data.message || data.error || "安装失败");
      const p = data.plugin;
      setPluginMsg(`已安装「${p.display_name}」，现在就能在界面上拖动它`, "ok");
      window.MimoPluginHost?.toast(`已安装「${p.display_name}」`, "success");
      await loadPluginsHub(true);
    } catch (err) {
      setPluginMsg("安装示例失败：" + err.message, "err");
    }
  }

  function setSettingsTab(tabName) {
    const valid = ["plugins", "pricing", "general"].includes(tabName) ? tabName : "plugins";
    $$(".set-tab").forEach((b) => {
      const on = b.dataset.setTab === valid;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    $$("[data-set-pane]").forEach((pane) => {
      pane.hidden = pane.dataset.setPane !== valid;
    });
    if (valid === "plugins") {
      loadPluginsHub(false);
    } else if (valid === "pricing") {
      loadPrices();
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
      // 设置弹窗/抽屉是独立 DOM，重绘主页不会打断弹窗里的输入；
      // 抽屉内容由 renderAll 里的 scheduleDrawerRefresh 静默跟随（保滚动、不闪加载）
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

    $("#btn-refresh")?.addEventListener("click", () => refreshAll());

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
      setPluginMsg("");
      priceState.dirty = false;
      // 首次打开要等服务端算完可用模型列表，先给个占位，别让用户对着空表格点
      if (!priceState.loaded) {
        const tbody = $("#price-tbody");
        if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="price-loading">价格表加载中…</td></tr>`;
        const empty = $("#price-empty");
        if (empty) empty.hidden = true;
      }
      setSettingsTab("plugins");
      loadPrices();
    };
    const closeSettings = () => {
      if (!settingsModal || !settingsBackdrop) return;
      if (settingsModal.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      settingsModal.classList.remove("open");
      settingsModal.setAttribute("aria-hidden", "true");
      settingsBackdrop.hidden = true;
      // 关掉面板视为放弃未保存的编辑，下次打开重新从服务端加载
      priceState.dirty = false;
    };

    $("#btn-settings")?.addEventListener("click", openSettings);
    $("#settings-close")?.addEventListener("click", closeSettings);
    settingsBackdrop?.addEventListener("click", closeSettings);
    // 设置开着时，只有在弹窗里还能滚的前提下才放行滚轮；否则拦掉，
    // 免得滚动传导到背后的页面（内层的价目表、规则列表照样滚）
    const canScrollBy = (el, dy) => {
      if (!el || el.nodeType !== 1) return false;
      const cs = getComputedStyle(el);
      if (!/(auto|scroll)/.test(cs.overflowY)) return false;
      if (el.scrollHeight <= el.clientHeight + 1) return false;
      return dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    };
    document.addEventListener(
      "wheel",
      (e) => {
        if (!settingsOpen() || !e.deltaY) return;
        if (e.target instanceof Element) {
          for (let el = e.target; el && el !== document.body; el = el.parentElement) {
            if (canScrollBy(el, e.deltaY)) return;
          }
        }
        e.preventDefault();
      },
      { passive: false }
    );

    // 设置顶部标签切换
    $$(".set-tab").forEach((btn) => {
      btn.addEventListener("click", () => setSettingsTab(btn.dataset.setTab));
    });

    // 插件中心：ZIP 拖拽与点击导入
    const dropzone = $("#plug-dropzone");
    const fileInput = $("#plug-file-input");
    dropzone?.addEventListener("click", () => fileInput?.click());
    dropzone?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        fileInput?.click();
      }
    });
    fileInput?.addEventListener("change", () => {
      const f = fileInput.files?.[0];
      if (f) importPluginFile(f, false);
      fileInput.value = "";
    });
    ["dragenter", "dragover"].forEach((evName) => {
      dropzone?.addEventListener(evName, (e) => {
        e.preventDefault();
        dropzone.classList.add("drag-over");
      });
    });
    ["dragleave", "drop"].forEach((evName) => {
      dropzone?.addEventListener(evName, (e) => {
        e.preventDefault();
        dropzone.classList.remove("drag-over");
      });
    });
    dropzone?.addEventListener("drop", (e) => {
      const f = e.dataTransfer?.files?.[0];
      if (f) importPluginFile(f, false);
    });

    // 官方 SKILL 复制 / 下载 / 预览
    $("#plug-copy-skill")?.addEventListener("click", async () => {
      try {
        const doc = await fetchOfficialSkill();
        const prefix =
          "请参考以下 MiMo Token Statistics 插件开发规范（SKILL.md），帮我设计并生成一个可直接导入的 .zip 插件包。如果你的环境可以创建文件，请按规范生成目录并打包 zip；否则给出完整目录结构与所有文件内容：\n\n";
        const fullText = prefix + doc.content;
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(fullText);
        } else {
          const ta = document.createElement("textarea");
          ta.value = fullText;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
        }
        setPluginMsg("已复制官方 SKILL 规范到剪贴板，直接粘贴给任意 AI 即可生成插件", "ok");
      } catch (err) {
        setPluginMsg("复制失败：" + err.message, "err");
      }
    });

    $("#plug-dl-skill")?.addEventListener("click", async () => {
      try {
        const doc = await fetchOfficialSkill();
        const blob = new Blob([doc.content], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "SKILL.md";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setPluginMsg("已下载官方 SKILL.md", "ok");
      } catch (err) {
        setPluginMsg("下载失败：" + err.message, "err");
      }
    });

    const toggleSkillPreview = async () => {
      const box = $("#plug-skill-preview");
      const code = $("#plug-skill-code");
      const title = $("#plug-skill-preview-title");
      if (!box || !code) return;
      if (!box.hidden && box.dataset.mode === "official") {
        box.hidden = true;
        return;
      }
      box.hidden = false;
      box.dataset.mode = "official";
      if (title) title.textContent = "skills/mimo-plugin/SKILL.md";
      if (!pluginState.skillDoc) code.textContent = "加载规范中…";
      try {
        const doc = await fetchOfficialSkill();
        code.textContent = doc.content;
      } catch (err) {
        code.textContent = "加载失败：" + err.message;
      }
    };
    $("#plug-toggle-skill")?.addEventListener("click", toggleSkillPreview);
    $("#plug-close-skill")?.addEventListener("click", () => {
      const box = $("#plug-skill-preview");
      if (box) box.hidden = true;
    });

    // 已安装插件操作（事件委托）
    $("#plug-installed-list")?.addEventListener("click", async (e) => {
      const row = e.target.closest(".plug-item");
      if (!row) return;
      const pid = row.dataset.pid;
      const p = pluginState.installed.find((x) => x.id === pid);
      if (!p) return;

      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "reload") {
        window.MimoPluginHost?.clearCache();
        await window.MimoPluginHost?.reloadPlugin(pid);
        setPluginMsg(`已重新加载「${p.display_name}」`, "ok");
        window.MimoPluginHost?.toast(`已重新加载「${p.display_name}」`, "success");
        await loadPluginsHub(false);
        return;
      }
      if (act === "pip") {
        const ok = await window.MimoPluginHost?.openPip(pid);
        if (ok) setPluginMsg(`已将「${p.display_name}」弹出到桌面置顶悬浮窗`, "ok");
        return;
      }
      if (act === "export") {
        window.open(`/api/plugins/${encodeURIComponent(pid)}/export.zip`, "_blank");
        return;
      }
      if (act === "uninstall") {
        const ok = window.confirm(`确定卸载插件「${p.display_name}」？\n插件的本地私有偏好存储也会一并清除。`);
        if (!ok) return;
        try {
          const res = await fetch(`/api/plugins/${encodeURIComponent(pid)}`, {
            method: "DELETE",
            credentials: "same-origin",
          });
          const d = await res.json().catch(() => ({}));
          if (!res.ok || !d.ok) throw new Error(d.error || "卸载失败");
          window.MimoPluginHost?.removePlugin(pid);
          setPluginMsg(`已卸载「${p.display_name}」`, "ok");
          await loadPluginsHub(true);
        } catch (err) {
          setPluginMsg("卸载失败：" + err.message, "err");
        }
      }
    });

    $("#plug-installed-list")?.addEventListener("change", async (e) => {
      const inp = e.target.closest('[data-act="toggle-enable"]');
      if (!inp) return;
      const row = inp.closest(".plug-item");
      const pid = row?.dataset.pid;
      if (!pid) return;
      const enabled = !!inp.checked;
      try {
        await fetch(`/api/plugins/${encodeURIComponent(pid)}/state`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled }),
        });
        await loadPluginsHub(true);
      } catch (err) {
        setPluginMsg("切换状态失败：" + err.message, "err");
      }
    });

    // 示例插件操作
    $("#plug-examples-grid")?.addEventListener("click", (e) => {
      const card = e.target.closest(".plug-ex-card");
      if (!card) return;
      const exId = card.dataset.exId;
      const act = e.target.closest("[data-ex-act]")?.dataset.exAct;
      if (act === "install") installExamplePlugin(exId, false);
      else if (act === "download") window.open(`/api/plugins/examples/${encodeURIComponent(exId)}/export.zip`, "_blank");
    });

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
      (e) => {
        if (e.target?.id === "price-search") return;
        priceState.dirty = true;
        renderPriceSavedAt(priceState.updatedAt);
      },
      true
    );
    $("#price-card")?.addEventListener(
      "change",
      (e) => {
        if (e.target?.id === "price-search") return;
        priceState.dirty = true;
        renderPriceSavedAt(priceState.updatedAt);
      },
      true
    );

    $("#price-currency")?.addEventListener("change", () => {
      syncPriceCurrencySymbols();
      priceState.dirty = true;
      renderPriceSavedAt(priceState.updatedAt);
      setPriceMsg("币种改动需点「保存价格」后生效", "");
    });

    // 价格子视图切换（模型价目 / 谷时折扣规则）
    $$(".price-sub-btn").forEach((btn) => {
      btn.addEventListener("click", () => setPriceView(btn.dataset.priceView));
    });

    $("#price-search")?.addEventListener("input", (e) => {
      priceSearchQuery = e.target.value || "";
      applyPriceSearch();
    });

    $("#price-add-row")?.addEventListener("click", () => {
      setPriceView("entries");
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
        priceState.dirty = true;
        renderProfiles();
        renderPriceRows();
        renderPriceSavedAt(priceState.updatedAt);
        setPriceMsg("");
        return;
      }
      if (e.target.closest(".pp-add-rule")) {
        syncEditorState();
        priceState.profiles[pi].rules.push({ days: "all", start: "00:30", end: "08:30", multiplier: 0.5 });
        priceState.dirty = true;
        renderProfiles();
        renderPriceSavedAt(priceState.updatedAt);
        return;
      }
      if (e.target.closest(".pp-del-rule")) {
        const ri = Number(e.target.closest(".pp-rule")?.dataset.ri);
        syncEditorState();
        priceState.profiles[pi].rules.splice(ri, 1);
        priceState.dirty = true;
        renderProfiles();
        renderPriceSavedAt(priceState.updatedAt);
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
          const tag = el.closest(".pp-rule")?.querySelector(".pp-save-tag");
          if (tag) tag.textContent = m ? discountBadgeText(m) : "无效";
          if (!m) el.classList.add("price-invalid");
          else el.classList.remove("price-invalid");
        }
      },
      true
    );

    // 未配价模型折叠列表交互
    $("#price-toggle-unpriced")?.addEventListener("click", () => {
      const btn = $("#price-toggle-unpriced");
      const open = btn?.getAttribute("aria-expanded") === "true";
      setUnpricedPanelOpen(!open);
    });
    $("#price-close-unpriced")?.addEventListener("click", () => setUnpricedPanelOpen(false));
    $("#price-unpriced-list")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-unpriced-idx]");
      if (!btn) return;
      const idx = Number(btn.dataset.unpricedIdx);
      const a = priceState.unpriced[idx];
      if (!a) return;
      syncEditorState();
      const key = `${(a.provider || "").toLowerCase()}::${a.model.toLowerCase()}`;
      const exists = priceState.entries.some(
        (e2) => `${(e2.provider || "").toLowerCase()}::${(e2.model || "").toLowerCase()}` === key
      );
      if (!exists) {
        priceState.entries.push({
          provider: a.provider || "",
          model: a.model,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
          off_peak: "",
        });
        priceState.dirty = true;
        renderPriceRows();
        renderPriceSavedAt(priceState.updatedAt);
      }
    });

    $("#price-add-unpriced-all")?.addEventListener("click", () => {
      if (!priceState.unpriced.length) return;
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
      if (added) priceState.dirty = true;
      renderPriceRows();
      renderPriceSavedAt(priceState.updatedAt);
      setPriceMsg(added ? `已加入 ${added} 个未配价模型，填好单价后点「保存价格」` : "全部已在价目表中", "");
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
    // 每次请求点开看内部：思考 / 正文 / 工具按发生顺序铺开
    $("#drawer-turns")?.addEventListener("click", (e) => {
      const item = e.target.closest(".turn-item[data-mid]");
      if (item) toggleTurn(item.dataset.mid, item);
    });
    // 复制按钮在展开出来的块里，先于上面的展开判断拦下来
    $("#drawer-turns")?.addEventListener("click", async (e) => {
      const btn = e.target.closest(".td-copy");
      if (!btn) return;
      const text = btn.closest(".td-block")?.querySelector(".td-text")?.textContent || "";
      if (!text) return;
      btn.textContent = (await copyText(text)) ? "已复制" : "复制失败";
      if (btn.textContent === "已复制") btn.classList.add("done");
      setTimeout(() => {
        btn.textContent = "复制";
        btn.classList.remove("done");
      }, 1200);
    });
    $("#turn-filter")?.addEventListener("change", (e) => {
      state.turnFilter = e.target.value || "";
      if (state.drawerId) openDrawer(state.drawerId, { silent: true });
    });
    $("#drawer-turns")?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const item = e.target.closest(".turn-item[data-mid]");
      if (!item) return;
      e.preventDefault();
      toggleTurn(item.dataset.mid, item);
    });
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
      // 刷新是全局动作：弹窗、抽屉、二级菜单打开时按 R 也应该拉一次数据
      if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        refreshAll();
        return;
      }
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
      const map = { "1": "today", "2": "7", "3": "14", "4": "30", "5": "90", "6": "all" };
      if (map[e.key]) setRange(map[e.key]);
    });

    // 切到后台超过 5 秒再回来时，页面和服务端缓存都可能过期，直接走一次强制刷新
    let hiddenAt = 0;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      if (!state.autoRefresh) return;
      if (away >= 5000) refreshAll();
      else loadOverview();
    });
    document.addEventListener("mimo:plugins-changed", () => {
      loadPluginsHub(false);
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
    loadPluginsHub(true);
    startAutoRefresh();

    window.MimoPluginHost?.init({
      getContext: () => ({ range: state.range, overview: state.data }),
      getTheme: () => state.theme,
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
