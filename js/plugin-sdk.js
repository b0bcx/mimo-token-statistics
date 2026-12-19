/* MiMo Token Statistics — Plugin Runtime SDK (injected into sandboxed plugin iframes) */
(() => {
  "use strict";
  if (window.MimoPlugin) return;

  const listeners = new Map();
  const pending = new Map();
  let reqSeq = 1;
  let context = null;
  let readyResolved = false;
  let autoResizeEnabled = true;
  let lastSizeSent = "";
  let resizeObserver = null;
  let isDragging = false;
  let dragMoved = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let expandToggleEligible = false;
  let moveScheduled = false;
  let lastMoveEvent = null;
  let resetDragState = () => {};

  // 基础兜底样式：避免插件未设置背景时 iframe 画布透出白底（用户看到的「白色卡片」）
  (function injectBaseStyle() {
    const css =
      ":where(html),:where(body){background:transparent;}" +
      ":where(body){margin:0;}" +
      // 拖动时冻结插件内部的动画/过渡，避免和宿主搬运图层抢同一帧
      "html.mimo-dragging *,html.mimo-dragging *::before,html.mimo-dragging *::after{animation-play-state:paused!important;transition:none!important}";
    const add = () => {
      const el = document.createElement("style");
      el.textContent = css;
      (document.head || document.documentElement).appendChild(el);
    };
    if (document.head) add();
    else document.addEventListener("DOMContentLoaded", add, { once: true });
  })();

  let resolveReady;
  const readyPromise = new Promise((resolve) => {
    resolveReady = (ctx) => {
      if (!readyResolved) {
        readyResolved = true;
        resolve(ctx);
      }
    };
  });

  function post(msg) {
    try {
      window.parent.postMessage({ __mimoPlugin: true, dir: "to-host", ...msg }, "*");
    } catch (_) {}
  }

  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    [...set].forEach((fn) => {
      try {
        fn(payload);
      } catch (err) {
        console.error("[MimoPlugin]", err);
      }
    });
  }

  function rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = `r${reqSeq++}`;
      pending.set(id, { resolve, reject });
      post({ type: "plugin:rpc", id, method, params });
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`RPC 超时: ${method}`));
        }
      }, 15000);
    });
  }

  function applyTheme(theme, vars) {
    const t = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", t);
    if (vars && typeof vars === "object") {
      const style = document.documentElement.style;
      for (const [k, v] of Object.entries(vars)) {
        if (k.startsWith("--")) style.setProperty(k, v);
      }
    }
  }

  function formatTokens(n) {
    n = Number(n) || 0;
    if (!n) return "0";
    if (n >= 1e8) {
      const s = (n / 1e8).toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
      return s + "亿";
    }
    if (n >= 1e4) {
      const s = (n / 1e4).toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
      return s + "万";
    }
    return Math.round(n).toLocaleString("zh-CN");
  }

  function formatMoney(v, symbol) {
    const n = Number(v) || 0;
    const sym = symbol || context?.money?.symbol || "¥";
    if (n <= 0) return sym + "0";
    if (n < 0.01) return sym + n.toFixed(4);
    if (n < 1) return sym + n.toFixed(3);
    if (n < 1000) return sym + n.toFixed(2);
    return sym + n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatTps(v) {
    const n = Number(v);
    if (!n || !Number.isFinite(n)) return "—";
    return `${n.toFixed(1)} tok/s`;
  }

  function formatMs(ms) {
    const n = Number(ms);
    if (!n || n < 0 || !Number.isFinite(n)) return "—";
    if (n < 1000) return `${Math.round(n)}ms`;
    return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}s`;
  }

  function measureContent() {
    const body = document.body;
    if (!body) return null;
    const root = document.getElementById("root");
    let target = body;
    if (root && root.firstElementChild) {
      target = root.firstElementChild;
    } else if (body.children.length === 1 && body.firstElementChild.tagName !== "SCRIPT") {
      target = body.firstElementChild;
    }
    const rect = target.getBoundingClientRect();
    const width = Math.ceil(Math.max(rect.width, target.scrollWidth));
    const height = Math.ceil(Math.max(rect.height, target.scrollHeight));
    return { width, height };
  }

  function reportAutoSize(force = false) {
    if (!autoResizeEnabled) return;
    if (context && (context.expanded || context.mode === "window")) return;
    const size = measureContent();
    if (!size || size.width <= 0 || size.height <= 0) return;
    const sig = `${size.width}x${size.height}`;
    if (!force && sig === lastSizeSent) return;
    lastSizeSent = sig;
    post({ type: "plugin:auto-size", width: size.width, height: size.height });
  }

  if (typeof MutationObserver !== "undefined") {
    const mo = new MutationObserver(() => {
      if (!autoResizeEnabled) return;
      requestAnimationFrame(() => reportAutoSize(false));
    });
    const startMo = () => {
      const root = document.getElementById("root") || document.body;
      if (root) mo.observe(root, { childList: true, subtree: true, characterData: true });
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startMo, { once: true });
    } else {
      startMo();
    }
  }

  function setupAutoResize() {
    if (typeof ResizeObserver === "undefined") return;
    resizeObserver = new ResizeObserver(() => {
      reportAutoSize(false);
    });
    const attach = () => {
      if (document.body) resizeObserver.observe(document.body, { box: "border-box" });
      const root = document.getElementById("root");
      if (root) resizeObserver.observe(root, { box: "border-box" });
      reportAutoSize(true);
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", attach, { once: true });
    } else {
      attach();
    }
  }

  const INTERACTIVE_SEL = "button, a, input, select, textarea, label, summary, [data-no-drag]";

  function isInteractiveTarget(target) {
    return !!(target && target.closest && target.closest(INTERACTIVE_SEL));
  }

  function setupDragBridge() {
    document.addEventListener(
      "pointerdown",
      (ev) => {
        if (ev.button !== 0) return;
        const target = ev.target;
        if (isInteractiveTarget(target)) return;

        // 直接按住悬浮组件 / 悬浮窗面板任意非交互区域即可拖动，轻点（未拖超 5px）仍保留点击/展开交互
        isDragging = true;
        expandToggleEligible = !!context?.expandOnClick;
        dragMoved = false;
        dragStartX = ev.clientX;
        dragStartY = ev.clientY;

        post({
          type: "plugin:drag-start",
          clientX: ev.clientX,
          clientY: ev.clientY,
          pointerId: ev.pointerId,
        });
      },
      true
    );

    // 合批：一帧最多发一条消息，避免高刷鼠标产生上百条跨进程消息
    window.addEventListener(
      "pointermove",
      (ev) => {
        if (!isDragging) return;
        if (!dragMoved && Math.hypot(ev.clientX - dragStartX, ev.clientY - dragStartY) > 5) {
          dragMoved = true;
        }
        if (!dragMoved) return;
        lastMoveEvent = ev;
        if (moveScheduled) return;
        moveScheduled = true;
        requestAnimationFrame(() => {
          moveScheduled = false;
          const e = lastMoveEvent;
          if (!e || !isDragging || !dragMoved) return;
          post({
            type: "plugin:drag-move",
            dx: e.clientX - dragStartX,
            dy: e.clientY - dragStartY,
            clientX: e.clientX,
            clientY: e.clientY,
          });
        });
      },
      true
    );

    const finishDrag = () => {
      if (!isDragging && !expandToggleEligible) return;
      const wasDragging = isDragging;
      const moved = dragMoved;
      const shouldToggle = expandToggleEligible && !moved;

      isDragging = false;
      expandToggleEligible = false;
      dragMoved = false;

      if (wasDragging) {
        post({ type: "plugin:drag-end", moved });
      }
      if (shouldToggle) {
        post({ type: "plugin:ui-expand", expanded: !context?.expanded });
      }
    };
    window.addEventListener("pointerup", finishDrag, true);
    window.addEventListener("pointercancel", finishDrag, true);
    window.addEventListener("blur", finishDrag, true);

    // 拖动交由宿主遮罩接管后，iframe 收不到 pointerup，这里靠宿主事件复位状态
    resetDragState = () => {
      isDragging = false;
      dragMoved = false;
      expandToggleEligible = false;
      lastMoveEvent = null;
    };
  }

  window.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || !data.__mimoPlugin || data.dir !== "to-plugin") return;

    if (data.type === "host:init") {
      context = data.context || {};
      autoResizeEnabled = data.autoResize !== false;
      applyTheme(context.theme, data.vars);
      if (context.expanded || context.mode === "window") {
        autoResizeEnabled = false;
      }
      resolveReady(context);
      emit("ready", context);
      if (autoResizeEnabled) {
        requestAnimationFrame(() => reportAutoSize(true));
      }
      return;
    }

    if (data.type === "host:rpc-result") {
      const item = pending.get(data.id);
      if (!item) return;
      pending.delete(data.id);
      if (data.ok) item.resolve(data.result);
      else item.reject(new Error(data.error || "调用失败"));
      return;
    }

    if (data.type === "host:event") {
      const evName = data.event;
      const payload = data.payload;
      if (evName === "theme:change" && payload) {
        if (context) context.theme = payload.theme;
        applyTheme(payload.theme, payload.vars);
      } else if (evName === "drag" && payload) {
        document.documentElement.classList.toggle("mimo-dragging", !!payload.dragging);
        if (!payload.dragging) resetDragState();
      } else if (evName === "expand" && payload) {
        if (context) context.expanded = !!payload.expanded;
      } else if (evName === "data:update" && payload?.range && context) {
        context.range = payload.range;
      }
      emit(evName, payload);
    }
  });

  window.addEventListener("error", (ev) => {
    post({ type: "plugin:error", message: ev?.message || "脚本运行错误" });
  });

  window.addEventListener("unhandledrejection", (ev) => {
    const msg = ev?.reason?.message || String(ev?.reason || "未处理的 Promise 异常");
    post({ type: "plugin:error", message: msg });
  });

  window.MimoPlugin = {
    version: "1",
    on(event, fn) {
      if (typeof fn !== "function") return () => {};
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      if (event === "ready" && context) {
        try {
          fn(context);
        } catch (err) {
          console.error("[MimoPlugin]", err);
        }
      }
      return () => listeners.get(event)?.delete(fn);
    },
    off(event, fn) {
      listeners.get(event)?.delete(fn);
    },
    ready() {
      if (context) return Promise.resolve(context);
      return readyPromise;
    },
    getOverview(opts = {}) {
      return rpc("getOverview", opts);
    },
    getTimeseries(opts = {}) {
      return rpc("getTimeseries", opts);
    },
    getPrices() {
      return rpc("getPrices", {});
    },
    getSession(sessionId) {
      return rpc("getSession", { id: sessionId });
    },
    getQuota() {
      return rpc("getQuota", {});
    },
    getLiveSpeed() {
      return rpc("getLiveSpeed", {});
    },
    refresh() {
      return rpc("refresh", {});
    },
    storage: {
      get(key, defaultValue = null) {
        return rpc("storage.get", { key, defaultValue });
      },
      set(key, value) {
        return rpc("storage.set", { key, value });
      },
      delete(key) {
        return rpc("storage.delete", { key });
      },
      clear() {
        return rpc("storage.clear", {});
      },
      all() {
        return rpc("storage.all", {});
      },
    },
    ui: {
      resize(width, height) {
        autoResizeEnabled = false;
        post({ type: "plugin:ui-resize", width, height });
      },
      autoResize(enabled = true) {
        autoResizeEnabled = !!enabled;
        post({ type: "plugin:ui-auto-resize", enabled: autoResizeEnabled });
        if (autoResizeEnabled) reportAutoSize(true);
      },
      expand() {
        post({ type: "plugin:ui-expand", expanded: true });
      },
      collapse() {
        post({ type: "plugin:ui-expand", expanded: false });
      },
      toggle() {
        post({ type: "plugin:ui-expand", expanded: context ? !context.expanded : true });
      },
      notify(message, tone = "info") {
        post({ type: "plugin:ui-notify", message, tone });
      },
      setBadge(text, tone = "default") {
        post({ type: "plugin:ui-badge", text: String(text || ""), tone });
      },
    },
    utils: {
      formatTokens,
      formatMoney,
      formatTps,
      formatMs,
      getTheme() {
        return document.documentElement.getAttribute("data-theme") || context?.theme || "dark";
      },
      isDark() {
        return this.getTheme() === "dark";
      },
      getContext() {
        return context ? { ...context } : null;
      },
    },
  };

  setupAutoResize();
  setupDragBridge();
  post({ type: "plugin:hello" });
})();
