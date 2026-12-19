/* MiMo Token Statistics — Floating Plugin Host Runtime */
(() => {
  "use strict";

  const THEME_KEYS = [
    "--bg",
    "--bg-elevated",
    "--surface",
    "--surface-2",
    "--surface-3",
    "--border",
    "--border-subtle",
    "--text",
    "--text-2",
    "--text-3",
    "--accent",
    "--accent-2",
    "--accent-soft",
    "--blue",
    "--cyan",
    "--violet",
    "--green",
    "--red",
    "--yellow",
    "--shadow",
    "--radius",
    "--radius-sm",
    "--font",
    "--mono",
  ];

  const RPC_PERM = {
    getOverview: "stats:read",
    getTimeseries: "timeseries:read",
    getPrices: "prices:read",
    getSession: "session:read",
    getQuota: "quota:read",
    refresh: "stats:read",
    "storage.get": "storage:read",
    "storage.all": "storage:read",
    "storage.set": "storage:write",
    "storage.delete": "storage:write",
    "storage.clear": "storage:write",
  };

  const mounted = new Map(); // pluginId -> record
  const apiCache = new Map(); // url -> { ts, promise }
  let stageEl = null;
  let toastWrapEl = null;
  let currentTheme = () => document.documentElement.getAttribute("data-theme") || "dark";
  let getAppContext = () => ({ range: localStorage.getItem("mimo-ts-range") || "7", overview: null });
  let zCounter = 25;

  function getHostThemeVars() {
    const cs = getComputedStyle(document.documentElement);
    const vars = {};
    for (const k of THEME_KEYS) {
      const v = cs.getPropertyValue(k).trim();
      if (v) vars[k] = v;
    }
    return vars;
  }

  function ensureStage() {
    if (stageEl) return stageEl;
    stageEl = document.getElementById("plugin-stage");
    if (!stageEl) {
      stageEl = document.createElement("div");
      stageEl.id = "plugin-stage";
      stageEl.className = "plugin-stage";
      document.body.appendChild(stageEl);
    }
    toastWrapEl = document.getElementById("plugin-toasts");
    if (!toastWrapEl) {
      toastWrapEl = document.createElement("div");
      toastWrapEl.id = "plugin-toasts";
      toastWrapEl.className = "plugin-toasts";
      document.body.appendChild(toastWrapEl);
    }
    return stageEl;
  }

  function toast(message, tone = "info") {
    ensureStage();
    const el = document.createElement("div");
    el.className = `plugin-toast tone-${tone}`;
    el.textContent = String(message || "");
    toastWrapEl.appendChild(el);
    requestAnimationFrame(() => el.classList.add("show"));
    setTimeout(() => {
      el.classList.remove("show");
      setTimeout(() => el.remove(), 240);
    }, 2800);
  }

  async function fetchCachedJSON(url, ttlMs = 5000) {
    const now = Date.now();
    const hit = apiCache.get(url);
    if (hit && now - hit.ts < ttlMs) return hit.promise;
    const promise = fetch(url, { cache: "no-store", credentials: "same-origin" })
      .then((r) => {
        if (!r.ok) {
          throw new Error(`HTTP ${r.status}`);
        }
        return r.json();
      })
      .catch((err) => {
        apiCache.delete(url);
        throw err;
      });
    apiCache.set(url, { ts: now, promise });
    return promise;
  }

  function getViewportMetrics() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const topbar = document.querySelector(".topbar");
    const minTop = (topbar ? topbar.offsetHeight : 64) + 10;
    return { vw, vh, minTop, pad: 14 };
  }

  function clampPos(x, y, w, h, minTop = 12) {
    const { vw, vh, pad } = getViewportMetrics();
    const maxX = Math.max(pad, vw - w - pad);
    const maxY = Math.max(pad, vh - h - pad);
    return {
      x: Math.round(Math.min(maxX, Math.max(pad, x))),
      y: Math.round(Math.min(maxY, Math.max(minTop, y))),
    };
  }

  function snapEdge(x, y, w, h) {
    const { vw, vh, minTop, pad } = getViewportMetrics();
    const threshold = 18;
    let nx = x;
    let ny = y;
    if (nx - pad < threshold && nx >= pad - threshold) nx = pad;
    else if (vw - (nx + w) - pad < threshold && vw - (nx + w) >= pad - threshold) nx = vw - w - pad;
    if (ny - minTop < threshold && ny >= minTop - threshold) ny = minTop;
    else if (vh - (ny + h) - pad < threshold && vh - (ny + h) >= pad - threshold) ny = vh - h - pad;
    return { x: Math.round(nx), y: Math.round(ny) };
  }

  function sendToPlugin(rec, msg) {
    if (!rec?.iframe?.contentWindow) return;
    try {
      rec.iframe.contentWindow.postMessage({ __mimoPlugin: true, dir: "to-plugin", ...msg }, "*");
    } catch (_) {}
  }

  function sendEvent(rec, event, payload) {
    sendToPlugin(rec, { type: "host:event", event, payload });
  }

  function applyPosition(rec, x, y, save = false) {
    const rect = rec.shell.getBoundingClientRect();
    const w = rect.width || rec.lastWidth || 260;
    const h = rect.height || rec.lastHeight || 60;
    const { minTop } = getViewportMetrics();
    const clamped = clampPos(x, y, w, h, minTop);
    rec.pos = clamped;
    rec.shell.style.left = clamped.x + "px";
    rec.shell.style.top = clamped.y + "px";
    rec.shell.style.right = "auto";
    rec.shell.style.bottom = "auto";
    if (save) {
      persistState(rec.manifest.id, { position: clamped });
    }
  }

  function computeDefaultPosition(rec) {
    const { vw, vh, minTop, pad } = getViewportMetrics();
    const rect = rec.shell.getBoundingClientRect();
    const w = rect.width || rec.lastWidth || 260;
    const h = rect.height || rec.lastHeight || 60;
    const defPos = rec.manifest.default_position || { anchor: "bottom-right", offsetX: 18, offsetY: 20 };
    const anchor = defPos.anchor || "bottom-right";

    let cursorOffset = defPos.offsetY ?? 20;
    const gap = 12;
    for (const other of mounted.values()) {
      if (other === rec || !other.shell.isConnected || other.shell.hidden) continue;
      if (other.manifest.default_position?.anchor === anchor) {
        const oh = other.shell.getBoundingClientRect().height || other.lastHeight || 48;
        const oOff = other.manifest.default_position?.offsetY ?? 20;
        cursorOffset = Math.max(cursorOffset, oOff + oh + gap);
      }
    }

    const ox = defPos.offsetX ?? 18;
    let x = vw - w - ox;
    let y = vh - h - cursorOffset;
    if (anchor === "bottom-left") {
      x = ox;
      y = vh - h - cursorOffset;
    } else if (anchor === "top-right") {
      x = vw - w - ox;
      y = minTop + Math.max(0, cursorOffset - 20);
    } else if (anchor === "top-left") {
      x = ox;
      y = minTop + Math.max(0, cursorOffset - 20);
    }
    applyPosition(rec, x, y, false);
  }

  function persistState(pluginId, patch) {
    fetch(`/api/plugins/${encodeURIComponent(pluginId)}/state`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => {});
  }

  function buildContext(rec) {
    const ctx = getAppContext();
    return {
      id: rec.manifest.id,
      displayName: rec.manifest.display_name,
      version: rec.manifest.version,
      mode: rec.manifest.mode,
      size: rec.manifest.size,
      expandedSize: rec.manifest.expanded_size,
      expanded: rec.expanded,
      collapsed: !rec.visible,
      expandOnClick: !!rec.manifest.expand_on_click && !!rec.manifest.expanded_size,
      pinned: rec.pinned,
      theme: currentTheme(),
      range: ctx.range,
      money: ctx.overview?.money || { currency: "CNY", symbol: "¥", configured: 0 },
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  }

  function updateShellModeClass(rec) {
    const mode = rec.manifest.mode || "capsule";
    rec.shell.classList.remove("plugin-mode-capsule", "plugin-mode-orb", "plugin-mode-window", "is-expanded");
    rec.shell.classList.add(`plugin-mode-${mode}`);
    if (rec.expanded) rec.shell.classList.add("is-expanded");
    rec.shell.classList.toggle("is-pinned", !!rec.pinned);
    const expBtn = rec.shell.querySelector(".pc-btn-expand");
    if (expBtn) {
      expBtn.title = rec.expanded ? "收起" : "展开";
      expBtn.classList.toggle("active", rec.expanded);
    }
  }

  function applyDefaultSize(rec) {
    const mode = rec.manifest.mode || "capsule";
    const sz = rec.manifest.size || { width: "auto", height: "auto" };
    const shell = rec.shell;

    if (mode === "capsule") {
      shell.style.borderRadius = "";
      if (sz.width === "auto") {
        shell.style.width = rec.compactAutoSize ? `${rec.compactAutoSize.w}px` : "max-content";
      } else {
        shell.style.width = `${sz.width}px`;
      }
      if (sz.height === "auto") {
        shell.style.height = rec.compactAutoSize ? `${rec.compactAutoSize.h}px` : "38px";
      } else {
        shell.style.height = `${sz.height}px`;
      }
    } else if (mode === "orb") {
      shell.style.borderRadius = "";
      const w = typeof sz.width === "number" ? sz.width : 64;
      const h = typeof sz.height === "number" ? sz.height : w;
      shell.style.width = `${w}px`;
      shell.style.height = `${h}px`;
    } else {
      shell.style.borderRadius = "";
      const w = typeof sz.width === "number" ? sz.width : 320;
      const h = typeof sz.height === "number" ? sz.height : 200;
      shell.style.width = `${w}px`;
      shell.style.height = `${h}px`;
    }
  }

  function setExpanded(rec, expanded, save = false) {
    if (rec.expanded === !!expanded) return;
    const expSz = rec.manifest.expanded_size;
    const rectBefore = rec.shell.getBoundingClientRect();
    const wasNearRight = rectBefore.left + rectBefore.width / 2 > window.innerWidth / 2;
    const wasNearBottom = rectBefore.top + rectBefore.height / 2 > window.innerHeight / 2;

    rec.expanded = !!expanded;
    updateShellModeClass(rec);

    if (rec.expanded && expSz) {
      rec.shell.style.width = `${expSz.width}px`;
      rec.shell.style.height = `${expSz.height}px`;
      const newW = expSz.width;
      const newH = expSz.height;
      let nx = rec.pos ? rec.pos.x : rectBefore.left;
      let ny = rec.pos ? rec.pos.y : rectBefore.top;
      if (wasNearRight) nx = rectBefore.right - newW;
      if (wasNearBottom) ny = rectBefore.bottom - newH;
      applyPosition(rec, nx, ny, save);
    } else {
      applyDefaultSize(rec);
      requestAnimationFrame(() => {
        const r = rec.shell.getBoundingClientRect();
        let nx = rec.pos ? rec.pos.x : r.left;
        let ny = rec.pos ? rec.pos.y : r.top;
        if (wasNearRight) nx = rectBefore.right - r.width;
        if (wasNearBottom) ny = rectBefore.bottom - r.height;
        applyPosition(rec, nx, ny, false);
      });
    }
    sendEvent(rec, "expand", { expanded: rec.expanded });
  }

  function startHostDrag(rec, startX, startY, deferVisual = false, useWindowCoords = false) {
    if (rec.pinned) return null;
    rec.dragging = true;
    const rect = rec.shell.getBoundingClientRect();
    const baseX = rec.pos ? rec.pos.x : rect.left;
    const baseY = rec.pos ? rec.pos.y : rect.top;
    const startClientX = startX;
    const startClientY = startY;
    let moved = false;
    let winOriginX = null;
    let winOriginY = null;

    if (useWindowCoords) {
      // 记录首帧全局坐标，移动期间改由宿主 window 接管 pointermove，避免 iframe 位移丢失指针捕获
      const onWinMove = (ev) => {
        if (winOriginX === null) {
          winOriginX = ev.clientX;
          winOriginY = ev.clientY;
          return;
        }
        const dx = ev.clientX - winOriginX;
        const dy = ev.clientY - winOriginY;
        if (!moved && Math.hypot(dx, dy) > 2) {
          moved = true;
          rec.shell.classList.add("dragging");
          sendEvent(rec, "drag", { dragging: true });
        }
        if (!moved) return;
        rec.shell.style.transition = "none";
        applyPosition(rec, baseX + dx, baseY + dy, false);
      };
      const finish = () => {
        window.removeEventListener("pointermove", onWinMove, true);
        window.removeEventListener("pointerup", onWinUp, true);
        window.removeEventListener("pointercancel", onWinUp, true);
        rec.dragging = false;
        rec.shell.style.transition = "";
        rec.shell.classList.remove("dragging");
        if (moved) {
          sendEvent(rec, "drag", { dragging: false });
        }
        if (moved && rec.pos) {
          const r = rec.shell.getBoundingClientRect();
          const { minTop } = getViewportMetrics();
          const snapped = snapEdge(rec.pos.x, rec.pos.y, r.width, r.height, minTop);
          applyPosition(rec, snapped.x, snapped.y, true);
          setTimeout(() => {
            rec.suppressClick = false;
          }, 80);
        } else {
          rec.suppressClick = false;
        }
        rec.iframeDrag = null;
        return moved;
      };
      const onWinUp = () => {
        finish();
      };
      window.addEventListener("pointermove", onWinMove, true);
      window.addEventListener("pointerup", onWinUp, true);
      window.addEventListener("pointercancel", onWinUp, true);
      return { move() {}, end: finish };
    }

    return {
      move(cx, cy) {
        const dx = cx - startClientX;
        const dy = cy - startClientY;
        if (!moved && Math.hypot(dx, dy) > 4) {
          moved = true;
          rec.shell.classList.add("dragging");
          sendEvent(rec, "drag", { dragging: true });
        }
        if (!moved) return;
        rec.shell.style.transition = "none";
        applyPosition(rec, baseX + dx, baseY + dy, false);
      },
      end() {
        rec.dragging = false;
        rec.shell.style.transition = "";
        rec.shell.classList.remove("dragging");
        if (moved) {
          sendEvent(rec, "drag", { dragging: false });
        }
        if (moved && rec.pos) {
          const r = rec.shell.getBoundingClientRect();
          const { minTop } = getViewportMetrics();
          const snapped = snapEdge(rec.pos.x, rec.pos.y, r.width, r.height, minTop);
          applyPosition(rec, snapped.x, snapped.y, true);
          setTimeout(() => {
            rec.suppressClick = false;
          }, 80);
        } else {
          rec.suppressClick = false;
        }
        return moved;
      },
    };
  }

  async function handleRpc(rec, msg) {
    const { id, method, params = {} } = msg;
    const reply = (ok, result, error) => {
      sendToPlugin(rec, { type: "host:rpc-result", id, ok, result, error });
    };

    const reqPerm = RPC_PERM[method];
    if (reqPerm && !(rec.manifest.permissions || []).includes(reqPerm)) {
      reply(false, null, `插件缺少权限: ${reqPerm}`);
      return;
    }

    try {
      if (method === "getOverview") {
        const range = encodeURIComponent(params.range || getAppContext().range || "7");
        const data = await fetchCachedJSON(`/api/overview?range=${range}`, 4000);
        reply(true, data);
        return;
      }
      if (method === "getTimeseries") {
        const sp = new URLSearchParams();
        if (params.metric) sp.set("metric", params.metric);
        if (params.group) sp.set("group", params.group);
        if (params.days !== undefined && params.days !== null && params.days !== "") sp.set("days", String(params.days));
        if (Array.isArray(params.models) && params.models.length) sp.set("models", params.models.join(","));
        else if (typeof params.models === "string" && params.models) sp.set("models", params.models);
        if (params.limit !== undefined) sp.set("limit", String(params.limit));
        if (params.fill === false || params.fill === 0) sp.set("fill", "0");
        if (params.start_date) sp.set("start_date", params.start_date);
        if (params.end_date) sp.set("end_date", params.end_date);
        const data = await fetchCachedJSON(`/api/plugin/timeseries?${sp.toString()}`, 5000);
        reply(true, data);
        return;
      }
      if (method === "getPrices") {
        const data = await fetchCachedJSON("/api/prices", 10000);
        reply(true, data);
        return;
      }
      if (method === "getSession") {
        const sid = encodeURIComponent(params.id || "");
        const data = await fetchCachedJSON(`/api/session?id=${sid}`, 5000);
        reply(true, data);
        return;
      }
      if (method === "getQuota") {
        const data = await fetch("/api/quota", { cache: "no-store", credentials: "same-origin" }).then((r) => r.json());
        reply(true, data);
        return;
      }
      if (method === "refresh") {
        apiCache.clear();
        const data = await fetch("/api/refresh", { cache: "no-store", credentials: "same-origin" }).then((r) => r.json());
        reply(true, data);
        return;
      }
      if (method.startsWith("storage.")) {
        const action = method.slice("storage.".length);
        const res = await fetch(`/api/plugins/${encodeURIComponent(rec.manifest.id)}/storage`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action,
            key: params.key,
            value: action === "get" ? params.defaultValue : params.value,
          }),
        }).then((r) => r.json());
        if (!res.ok) reply(false, null, res.error || "存储操作失败");
        else reply(true, action === "get" ? res.value : res.data ?? true);
        return;
      }
      reply(false, null, `未知 RPC 方法: ${method}`);
    } catch (err) {
      reply(false, null, err?.message || String(err));
    }
  }

  function mountPlugin(pluginData, htmlBundle) {
    ensureStage();
    const id = pluginData.id;
    unmountPlugin(id);

    const manifest = pluginData;
    const st = pluginData.state || {};
    const mode = manifest.mode || "capsule";
    const visible = st.enabled !== false && st.visible !== false;

    const shell = document.createElement("div");
    shell.className = `plugin-float plugin-mode-${mode}`;
    shell.dataset.pluginId = id;
    shell.hidden = !visible;
    shell.style.zIndex = String(Math.max(10, Math.min(45, Number(st.z_index) || 10)));

    const iframe = document.createElement("iframe");
    iframe.className = "plugin-iframe";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("scrolling", "no");
    iframe.setAttribute("title", manifest.display_name || id);
    iframe.srcdoc = htmlBundle;

    const badgeEl = document.createElement("span");
    badgeEl.className = "plugin-badge";
    badgeEl.hidden = true;

    const chrome = document.createElement("div");
    chrome.className = "plugin-chrome";
    chrome.innerHTML = `
      <span class="pc-drag" title="拖动移动位置" aria-label="拖动">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>
      </span>
      ${manifest.expanded_size ? `<button type="button" class="pc-btn pc-btn-expand" title="展开 / 收起" aria-label="展开 / 收起">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
      </button>` : ""}
      <button type="button" class="pc-btn pc-btn-hide" title="暂时隐藏（可在设置中恢复）" aria-label="隐藏">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
      </button>
    `;

    const errOverlay = document.createElement("div");
    errOverlay.className = "plugin-err-overlay";
    errOverlay.hidden = true;

    shell.appendChild(iframe);
    shell.appendChild(badgeEl);
    shell.appendChild(chrome);
    shell.appendChild(errOverlay);
    stageEl.appendChild(shell);

    const rec = {
      manifest,
      shell,
      iframe,
      badgeEl,
      errOverlay,
      visible,
      pinned: !!st.pinned,
      expanded: mode === "window",
      pos: st.position && typeof st.position.x === "number" ? { x: st.position.x, y: st.position.y } : null,
      compactAutoSize: null,
      lastWidth: 260,
      lastHeight: 56,
      hostDrag: null,
      iframeDrag: null,
      suppressClick: false,
    };
    mounted.set(id, rec);

    updateShellModeClass(rec);
    if (mode === "window") {
      const sz = manifest.size || { width: 320, height: 200 };
      shell.style.width = `${typeof sz.width === "number" ? sz.width : 320}px`;
      shell.style.height = `${typeof sz.height === "number" ? sz.height : 200}px`;
    } else {
      applyDefaultSize(rec);
    }

    if (rec.pos) {
      applyPosition(rec, rec.pos.x, rec.pos.y, false);
    } else {
      requestAnimationFrame(() => computeDefaultPosition(rec));
    }

    // 点击置顶
    shell.addEventListener("pointerdown", () => {
      if (rec.suppressClick) return;
      zCounter = Math.min(42, zCounter + 1);
      shell.style.zIndex = String(zCounter);
    });

    // expand_on_click（适用于悬浮球或简单胶囊）
    shell.addEventListener("click", () => {
      if (rec.suppressClick) {
        rec.suppressClick = false;
        return;
      }
      if (manifest.expand_on_click && manifest.expanded_size) {
        setExpanded(rec, !rec.expanded, false);
      }
    });

    // 顶部微控制条拖拽
    const dragGrip = chrome.querySelector(".pc-drag");
    dragGrip?.addEventListener("pointerdown", (ev) => {
      if (rec.pinned) return;
      ev.preventDefault();
      ev.stopPropagation();
      try {
        dragGrip.setPointerCapture(ev.pointerId);
      } catch (_) {}
      rec.hostDrag = startHostDrag(rec, ev.clientX, ev.clientY, true);
    });
    dragGrip?.addEventListener("pointermove", (ev) => {
      rec.hostDrag?.move(ev.clientX, ev.clientY);
    });
    const endHostDrag = () => {
      rec.hostDrag?.end();
      rec.hostDrag = null;
    };
    dragGrip?.addEventListener("pointerup", endHostDrag);
    dragGrip?.addEventListener("pointercancel", endHostDrag);

    chrome.querySelector(".pc-btn-expand")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      setExpanded(rec, !rec.expanded, false);
    });

    chrome.querySelector(".pc-btn-hide")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      setVisible(id, false);
    });

    // 监听 iframe 加载完成后补发一次主题（兜底）
    iframe.addEventListener("load", () => {
      sendToPlugin(rec, {
        type: "host:init",
        context: buildContext(rec),
        vars: getHostThemeVars(),
        autoResize: !rec.expanded && mode === "capsule" && manifest.size?.width === "auto",
      });
    });

    return rec;
  }

  function unmountPlugin(id) {
    const rec = mounted.get(id);
    if (!rec) return;
    rec.hostDrag?.end();
    rec.iframeDrag?.end();
    rec.shell.remove();
    mounted.delete(id);
  }

  function setVisible(id, visible) {
    const rec = mounted.get(id);
    if (!rec) return;
    rec.visible = !!visible;
    rec.shell.hidden = !rec.visible;
    sendEvent(rec, "visible", { visible: rec.visible });
    persistState(id, { visible: rec.visible });
  }

  function resetPosition(id) {
    const rec = mounted.get(id);
    if (!rec) return;
    persistState(id, { position: null });
    rec.pos = null;
    rec.manifest.state = { ...(rec.manifest.state || {}), position: null };
    requestAnimationFrame(() => computeDefaultPosition(rec));
  }

  async function loadAndMountPlugin(pluginSummary) {
    const id = pluginSummary.id;
    if (pluginSummary.error || pluginSummary.state?.enabled === false) {
      unmountPlugin(id);
      return;
    }
    try {
      const res = await fetch(`/api/plugins/${encodeURIComponent(id)}/bundle`, {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!data.ok || !data.html) return;
      mountPlugin(data.plugin, data.html);
    } catch (_) {}
  }

  async function syncInstalledPlugins() {
    try {
      const res = await fetch("/api/plugins", { cache: "no-store", credentials: "same-origin" });
      if (!res.ok) return;
      const data = await res.json();
      if (!data.ok) return;

      const desired = new Map();
      for (const p of data.plugins || []) {
        if (!p.error && p.state?.enabled !== false) {
          desired.set(p.id, p);
        }
      }
      // 卸载已删除或禁用的
      for (const id of [...mounted.keys()]) {
        if (!desired.has(id)) unmountPlugin(id);
      }
      // 挂载或更新现有插件
      for (const [id, summary] of desired.entries()) {
        const existing = mounted.get(id);
        if (!existing) {
          await loadAndMountPlugin(summary);
        } else {
          existing.manifest.state = summary.state;
          const vis = summary.state?.visible !== false;
          if (existing.visible !== vis) {
            existing.visible = vis;
            existing.shell.hidden = !vis;
          }
          const pin = !!summary.state?.pinned;
          if (existing.pinned !== pin) {
            existing.pinned = pin;
            updateShellModeClass(existing);
          }
        }
      }
    } catch (_) {}
  }

  function broadcastTheme() {
    const vars = getHostThemeVars();
    const theme = currentTheme();
    for (const rec of mounted.values()) {
      sendEvent(rec, "theme:change", { theme, vars });
    }
  }

  function broadcastData(overview) {
    for (const rec of mounted.values()) {
      sendEvent(rec, "data:update", {
        range: overview?.range || getAppContext().range,
        overview,
        timestamp: Date.now(),
      });
    }
  }

  // 全局消息路由（验证 ev.source === rec.iframe.contentWindow）
  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || !msg.__mimoPlugin || msg.dir !== "to-host") return;

    let rec = null;
    for (const candidate of mounted.values()) {
      if (candidate.iframe.contentWindow === ev.source) {
        rec = candidate;
        break;
      }
    }
    if (!rec) return;

    switch (msg.type) {
      case "plugin:hello":
        sendToPlugin(rec, {
          type: "host:init",
          context: buildContext(rec),
          vars: getHostThemeVars(),
          autoResize: !rec.expanded && rec.manifest.mode === "capsule" && rec.manifest.size?.width === "auto",
        });
        break;
      case "plugin:rpc":
        handleRpc(rec, msg);
        break;
      case "plugin:auto-size": {
        const w = Math.max(44, Math.min(720, Math.round(Number(msg.width) || 0)));
        const h = Math.max(32, Math.min(540, Math.round(Number(msg.height) || 0)));
        if (!w || !h) break;
        rec.compactAutoSize = { w, h };
        if (!rec.expanded && rec.manifest.mode === "capsule") {
          const prevW = rec.shell.getBoundingClientRect().width;
          rec.shell.style.width = w + "px";
          rec.shell.style.height = h + "px";
          // 如果锚定在右侧，宽度变化时同步调整 left，避免胶囊飞出屏幕
          if (rec.pos && Math.abs(prevW - w) > 1) {
            const { vw, pad } = getViewportMetrics();
            const wasRight = rec.pos.x + prevW / 2 > vw / 2;
            const nextX = wasRight ? rec.pos.x + (prevW - w) : rec.pos.x;
            applyPosition(rec, nextX, rec.pos.y, false);
          }
        }
        break;
      }
      case "plugin:ui-auto-resize":
        if (msg.enabled && !rec.expanded && rec.manifest.mode === "capsule") {
          applyDefaultSize(rec);
        }
        break;
      case "plugin:ui-resize": {
        const w = msg.width ? Math.max(44, Math.min(900, Math.round(Number(msg.width)))) : null;
        const h = msg.height ? Math.max(32, Math.min(720, Math.round(Number(msg.height)))) : null;
        if (w) rec.shell.style.width = w + "px";
        if (h) rec.shell.style.height = h + "px";
        break;
      }
      case "plugin:ui-expand":
        if (rec.manifest.expanded_size) {
          setExpanded(rec, !!msg.expanded, false);
        }
        break;
      case "plugin:ui-notify":
        toast(msg.message, msg.tone || "info");
        break;
      case "plugin:ui-badge": {
        const txt = String(msg.text || "").trim().slice(0, 18);
        if (txt) {
          rec.badgeEl.textContent = txt;
          rec.badgeEl.className = `plugin-badge tone-${msg.tone || "default"}`;
          rec.badgeEl.hidden = false;
        } else {
          rec.badgeEl.hidden = true;
        }
        break;
      }
      case "plugin:drag-start":
        if (!rec.pinned) {
          rec.iframeDrag = startHostDrag(rec, msg.clientX || 0, msg.clientY || 0, true, true);
        }
        break;
      case "plugin:drag-move":
        rec.iframeDrag?.move(msg.clientX || 0, msg.clientY || 0);
        break;
      case "plugin:drag-end":
        rec.iframeDrag?.end();
        rec.iframeDrag = null;
        break;
      case "plugin:error":
        rec.errOverlay.textContent = `插件异常：${msg.message}`;
        rec.errOverlay.hidden = false;
        break;
    }
  });

  // 窗口尺寸变化时把所有悬浮插件拉回可视区域
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const { minTop } = getViewportMetrics();
      for (const rec of mounted.values()) {
        if (!rec.pos || rec.shell.hidden) continue;
        const r = rec.shell.getBoundingClientRect();
        applyPosition(rec, rec.pos.x, rec.pos.y, false);
      }
    }, 120);
  });

  window.MimoPluginHost = {
    init(opts = {}) {
      ensureStage();
      if (typeof opts.getContext === "function") getAppContext = opts.getContext;
      if (typeof opts.getTheme === "function") currentTheme = opts.getTheme;
      syncInstalledPlugins();
    },
    sync: syncInstalledPlugins,
    reloadPlugin(id) {
      const rec = mounted.get(id);
      if (rec) unmountPlugin(id);
      return fetch(`/api/plugins/${encodeURIComponent(id)}/bundle`, { cache: "no-store", credentials: "same-origin" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d?.ok && d.html) mountPlugin(d.plugin, d.html);
        })
        .catch(() => {});
    },
    removePlugin: unmountPlugin,
    setVisible,
    resetPosition,
    broadcastTheme,
    broadcastData,
    toast,
    clearCache() {
      apiCache.clear();
    },
    mountedCount() {
      let n = 0;
      for (const rec of mounted.values()) {
        if (rec.visible) n += 1;
      }
      return n;
    },
  };
})();
