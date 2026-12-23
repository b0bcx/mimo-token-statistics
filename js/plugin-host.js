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
    getLiveSpeed: "stats:read",
    getPrices: "prices:read",
    getSession: "session:read",
    getQuota: "quota:read",
    getModelRank: "stats:read",
    refresh: "stats:read",
    "storage.get": "storage:read",
    "storage.all": "storage:read",
    "storage.set": "storage:write",
    "storage.delete": "storage:write",
    "storage.clear": "storage:write",
  };

  const mounted = new Map(); // pluginId -> record
  let mountSeq = 0; // 同批挂载时错峰摆放位置，避免互相看不见
  const apiCache = new Map(); // url -> { ts, promise }
  let stageEl = null;
  let dragShieldEl = null;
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
    // 拖动遮罩常驻 DOM（默认 hidden），拖动时只切 class，避免临时插入全屏图层造成首帧卡顿
    if (!dragShieldEl) {
      dragShieldEl = document.createElement("div");
      dragShieldEl.className = "plugin-drag-shield";
      document.body.appendChild(dragShieldEl);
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
      setTimeout(() => el.remove(), 220);
    }, 2600);
  }

  async function fetchCachedJSON(url, ttlMs = 5000) {
    const now = Date.now();
    const hit = apiCache.get(url);
    if (hit && now - hit.ts < ttlMs) return hit.promise;
    const promise = fetch(url, { cache: "no-store", credentials: "same-origin" })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .catch((err) => {
        apiCache.delete(url);
        throw err;
      });
    apiCache.set(url, { ts: now, promise });
    return promise;
  }

  // 视口尺寸缓存：拖动时每帧都读 offsetHeight/getBoundingClientRect 会强制同步重排，是卡顿主因
  let vpCache = { vw: 0, vh: 0, minTop: 12, pad: 14, at: 0 };

  function getViewportMetrics(force = false) {
    const now = performance.now();
    if (!force && vpCache.vw && now - vpCache.at < 800) return vpCache;
    const topbar = document.querySelector(".topbar");
    vpCache = {
      vw: window.innerWidth,
      vh: window.innerHeight,
      minTop: (topbar ? topbar.offsetHeight : 64) + 10,
      pad: 14,
      at: now,
    };
    return vpCache;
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

  function postToWindow(win, msg) {
    if (!win) return;
    try {
      win.postMessage({ __mimoPlugin: true, dir: "to-plugin", ...msg }, "*");
    } catch (_) {}
  }

  function sendToPlugin(rec, msg) {
    postToWindow(rec?.iframe?.contentWindow, msg);
  }

  // 拖动状态广播给所有插件：拖任意一个时其它插件的动画一起冻结，避免抢同一帧
  function broadcastDrag(dragging) {
    for (const rec of mounted.values()) sendEvent(rec, "drag", { dragging });
  }

  function sendEvent(rec, event, payload) {
    sendToPlugin(rec, { type: "host:event", event, payload });
    const pipItem = pipState.items.get(rec.manifest.id);
    if (pipItem?.frame?.contentWindow) {
      postToWindow(pipItem.frame.contentWindow, { type: "host:event", event, payload });
    }
  }

  function applyPosition(rec, x, y, save = false) {
    const rect = rec.shell.getBoundingClientRect();
    const w = rect.width || rec.lastWidth || 260;
    const h = rect.height || rec.lastHeight || 60;
    const { minTop } = getViewportMetrics();
    const clamped = clampPos(x, y, w, h, minTop);
    rec.pos = clamped;
    // 记住展开态的外框，收起时 corner 模式要以它的右下角为锚
    if (rec.expanded) {
      const exp = rec.manifest.expanded_size;
      rec.expandedBox = {
        left: clamped.x,
        top: clamped.y,
        width: typeof exp?.width === "number" ? exp.width : w,
        height: typeof exp?.height === "number" ? exp.height : h,
      };
    }
    rec.shell.style.left = clamped.x + "px";
    rec.shell.style.top = clamped.y + "px";
    rec.shell.style.right = "auto";
    rec.shell.style.bottom = "auto";
    if (save) {
      rec.userPlaced = true; // 位置由用户决定后，自动尺寸变化不再挪动它
      persistState(rec.manifest.id, { position: clamped });
    }
  }

  function computeDefaultPosition(rec) {
    const { vw, vh, minTop } = getViewportMetrics();
    const rect = rec.shell.getBoundingClientRect();
    const w = rect.width || rec.lastWidth || 260;
    const h = rect.height || rec.lastHeight || 60;
    const defPos = rec.manifest.default_position || { anchor: "bottom-right", offsetX: 18, offsetY: 20 };
    const anchor = defPos.anchor || "bottom-right";

    let cursorOffset = defPos.offsetY ?? 20;
    const gap = 12;
    // 同一锚点的组件按挂载顺序从下往上摞，否则新插件会直接叠在已有的上面
    const sameAnchor = [...mounted.values()].filter(
      (o) => o.manifest.default_position?.anchor === anchor && o.shell.isConnected && !o.shell.hidden
    );
    const myIdx = sameAnchor.indexOf(rec);
    for (let i = 0; i < myIdx; i++) {
      const oh = sameAnchor[i].shell.getBoundingClientRect().height || sameAnchor[i].lastHeight || 48;
      cursorOffset += oh + gap;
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
    } else if (anchor === "kpi-right") {
      // 贴住顶部指标卡右侧的空白，垂直居中；右侧放不下就退回视口右边缘
      const gr = document.getElementById("kpi-grid")?.getBoundingClientRect();
      x = vw - w - ox;
      y = Math.round(vh * 0.16);
      if (gr && gr.width) {
        x = Math.min(vw - w - ox, Math.round(gr.right + 16));
        y = Math.round(gr.top + gr.height / 2 - h / 2);
      }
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
      overview: ctx.overview || null,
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
  }

  function getDefaultBoxSize(rec) {
    const mode = rec.manifest.mode || "capsule";
    const sz = rec.manifest.size || { width: "auto", height: "auto" };
    if (mode === "orb") {
      const w = typeof sz.width === "number" ? sz.width : 66;
      const h = typeof sz.height === "number" ? sz.height : w;
      return { w, h };
    }
    if (mode === "capsule") {
      const w = rec.compactAutoSize?.w || (typeof sz.width === "number" ? sz.width : 260);
      const h = rec.compactAutoSize?.h || (typeof sz.height === "number" ? sz.height : 38);
      return { w, h };
    }
    // 窗口模式的收起尺寸：manifest.collapsed_size（如预算卡片的小圆环）
    const cs = rec.manifest.collapsed_size;
    if (cs && typeof cs.width === "number") {
      return { w: cs.width, h: typeof cs.height === "number" ? cs.height : cs.width };
    }
    const w = typeof sz.width === "number" ? sz.width : 320;
    const h = typeof sz.height === "number" ? sz.height : 200;
    return { w, h };
  }

  function applyDefaultSize(rec) {
    const mode = rec.manifest.mode || "capsule";
    const sz = rec.manifest.size || { width: "auto", height: "auto" };
    const shell = rec.shell;

    if (mode === "capsule") {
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
      const w = typeof sz.width === "number" ? sz.width : 66;
      const h = typeof sz.height === "number" ? sz.height : w;
      shell.style.width = `${w}px`;
      shell.style.height = `${h}px`;
    } else {
      const cs = rec.manifest.collapsed_size;
      const w = cs && typeof cs.width === "number" ? cs.width : typeof sz.width === "number" ? sz.width : 320;
      const h = cs && typeof cs.width === "number" ? cs.height || cs.width : typeof sz.height === "number" ? sz.height : 200;
      shell.style.width = `${w}px`;
      shell.style.height = `${h}px`;
    }
  }

  // 按鼠标点击的当前锚点方向自然展开：能向右展就向右，不够才向左；能向下展就向下，不够才向上
  function computeAnchoredRect(before, targetW, targetH) {
    const { vw, vh, minTop, pad } = getViewportMetrics();
    const right = before.left + before.width;
    const bottom = before.top + before.height;

    let nx;
    if (before.left + targetW + pad <= vw) {
      nx = before.left;
    } else {
      nx = right - targetW;
    }

    let ny;
    if (before.top + targetH + pad <= vh) {
      ny = before.top;
    } else {
      ny = bottom - targetH;
    }

    const clamped = clampPos(nx, ny, targetW, targetH, minTop);
    const originX = Math.round(Math.max(0, Math.min(targetW, before.left + before.width / 2 - clamped.x)));
    const originY = Math.round(Math.max(0, Math.min(targetH, before.top + before.height / 2 - clamped.y)));
    return { x: clamped.x, y: clamped.y, originX, originY };
  }

  // 纯 GPU transform 缩放淡入/淡出，不对 iframe 做逐帧 width/height 重排，彻底消除卡顿
  function animateShell(rec, keyframes, duration) {
    if (rec.anim) {
      try {
        rec.anim.cancel();
      } catch (_) {}
      rec.anim = null;
    }
    if (typeof rec.shell.animate !== "function") return null;
    rec.anim = rec.shell.animate(keyframes, {
      duration,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "none",
    });
    return rec.anim;
  }

  function setExpanded(rec, expanded, save = false, anchor = null) {
    if (rec.expanded === !!expanded) return;
    const expSz = rec.manifest.expanded_size;
    if (!expSz) return;
    if (rec.morphing) return;

    const rectBefore = rec.shell.getBoundingClientRect();
    const beforeBox = {
      left: rec.pos ? rec.pos.x : rectBefore.left,
      top: rec.pos ? rec.pos.y : rectBefore.top,
      width: rectBefore.width || 66,
      height: rectBefore.height || 66,
    };

    if (expanded) {
      rec.expanded = true;
      rec.expandedDragged = false;
      rec.shell.dataset.restoreX = String(Math.round(beforeBox.left));
      rec.shell.dataset.restoreY = String(Math.round(beforeBox.top));
      updateShellModeClass(rec);
      rec.shell.style.width = `${expSz.width}px`;
      rec.shell.style.height = `${expSz.height}px`;

      const next = computeAnchoredRect(beforeBox, expSz.width, expSz.height);
      applyPosition(rec, next.x, next.y, save);
      rec.shell.style.transformOrigin = `${next.originX}px ${next.originY}px`;

      const startScaleX = Math.max(0.22, Math.min(0.65, beforeBox.width / expSz.width));
      const startScaleY = Math.max(0.22, Math.min(0.65, beforeBox.height / expSz.height));
      const anim = animateShell(
        rec,
        [
          { transform: `scale(${startScaleX.toFixed(3)}, ${startScaleY.toFixed(3)})`, opacity: 0.45 },
          { transform: "scale(1, 1)", opacity: 1 },
        ],
        200
      );
      if (anim) anim.onfinish = () => { rec.shell.style.transformOrigin = ""; };
      sendEvent(rec, "expand", { expanded: true });
    } else {
      const defSz = getDefaultBoxSize(rec);
      // 若未拖动展开面板，收起时按原位锚点方向精确回到展开前的位置，往返对称不漂移
      let restoreBox = beforeBox;
      const rx = Number(rec.shell.dataset.restoreX);
      const ry = Number(rec.shell.dataset.restoreY);
      if (!rec.expandedDragged && Number.isFinite(rx) && Number.isFinite(ry)) {
        restoreBox = { left: rx, top: ry, width: defSz.w, height: defSz.h };
      }
      const collapsedTarget = computeAnchoredRect(beforeBox, defSz.w, defSz.h);
      rec.shell.style.transformOrigin = `${collapsedTarget.originX}px ${collapsedTarget.originY}px`;
      rec.morphing = true;

      const anim = animateShell(
        rec,
        [
          { transform: "scale(1, 1)", opacity: 1 },
          { transform: "scale(0.32, 0.32)", opacity: 0.25 },
        ],
        115
      );
      const finishCollapse = () => {
        rec.morphing = false;
        rec.expanded = false;
        updateShellModeClass(rec);
        applyDefaultSize(rec);
        requestAnimationFrame(() => {
          // 用 style/已知尺寸而不是 getBoundingClientRect：收起动画期间 rect 还带着 scale
          const size = () => ({
            w: rec.compactAutoSize?.w || parseFloat(rec.shell.style.width) || defSz.w,
            h: rec.compactAutoSize?.h || parseFloat(rec.shell.style.height) || defSz.h,
          });
          const place = () => {
            const { w, h } = size();
            // 收起锚点由 manifest.collapse_anchor 决定：
            //   pointer —— 组件中心停在鼠标中心（速度球这类）
            //   corner  —— 小矩形右下角与展开时的大矩形右下角重合（趋势胶囊这类）
            //   restore —— 回到展开前的位置（预算卡片这类）
            const mode = rec.manifest.collapse_anchor || "restore";
            let targetPos;
            if (mode === "restore") {
              // 规范：展开前在哪，收起就回到哪（展开后拖过也一样）
              targetPos = Number.isFinite(rx) && Number.isFinite(ry)
                ? clampPos(rx, ry, w, h, getViewportMetrics().minTop)
                : clampPos(collapsedTarget.x, collapsedTarget.y, w, h, getViewportMetrics().minTop);
            } else if (mode === "corner" && rec.expandedBox) {
              const eb = rec.expandedBox;
              targetPos = clampPos(eb.left + eb.width - w, eb.top + eb.height - h, w, h, getViewportMetrics().minTop);
            } else if (anchor) {
              targetPos = clampPos(anchor.x - w / 2, anchor.y - h / 2, w, h, getViewportMetrics().minTop);
            } else {
              targetPos = clampPos(collapsedTarget.x, collapsedTarget.y, w, h, getViewportMetrics().minTop);
            }
            applyPosition(rec, targetPos.x, targetPos.y, mode === "restore" || !!anchor);
            return { w, h };
          };
          const { w, h } = place();
          // 收起动画 + 插件自动尺寸上报会连改几轮，等稳定后再贴一次鼠标位置
          if (anchor) setTimeout(place, 280);
          rec.shell.style.transformOrigin = `${Math.round(w / 2)}px ${Math.round(h / 2)}px`;
          const pop = animateShell(
            rec,
            [
              { transform: "scale(0.88)", opacity: 0.5 },
              { transform: "scale(1)", opacity: 1 },
            ],
            130
          );
          if (pop) pop.onfinish = () => { rec.shell.style.transformOrigin = ""; };
        });
        sendEvent(rec, "expand", { expanded: false });
      };
      if (anim) anim.onfinish = finishCollapse;
      else finishCollapse();
    }
  }

  // 插件 iframe 内的指针坐标换算成宿主文档坐标
  function toHostPoint(rec, pointer) {
    if (!pointer) return null;
    const x = Number(pointer.x);
    const y = Number(pointer.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const fr = rec.iframe.getBoundingClientRect();
    return { x: fr.left + x, y: fr.top + y };
  }

  // 拖动期间用一张全屏透明遮罩接管指针：后续移动全部在宿主文档内处理，
  // 不再需要 iframe 逐帧跨进程 postMessage，也不再每帧强制重排。

  function startHostDrag(rec, startX, startY, pointerId, immediate = false) {
    if (rec.pinned || rec.morphing) return null;
    if (rec.anim) {
      try {
        rec.anim.cancel();
      } catch (_) {}
      rec.anim = null;
    }
    rec.shell.style.transformOrigin = "";

    const rect = rec.shell.getBoundingClientRect();
    const baseX = rec.pos ? rec.pos.x : rect.left;
    const baseY = rec.pos ? rec.pos.y : rect.top;
    const w = Math.round(rect.width) || rec.lastWidth || 260;
    const h = Math.round(rect.height) || rec.lastHeight || 60;
    // 用缓存视口值，避免拖动开始时强制同步重排（首帧尖刺主要来自这里）
    const { vw, vh, minTop, pad } = getViewportMetrics();
    const maxX = Math.max(pad, vw - w - pad);
    const maxY = Math.max(pad, vh - h - pad);

    const shield = dragShieldEl;
    let shielded = false;
    let moved = false;
    let finished = false;
    let frame = 0;
    let targetX = baseX;
    let targetY = baseY;

    const paint = () => {
      frame = 0;
      if (!moved) return;
      // 只改 transform，交给合成器搬运图层，避免 iframe 跟随重排
      rec.shell.style.transform =
        `translate3d(${Math.round(targetX - baseX)}px, ${Math.round(targetY - baseY)}px, 0)`;
    };

    const onMove = (ev) => applyDelta(ev.clientX - startX, ev.clientY - startY);
    const onUp = () => finish();

    // 遮罩延迟到真正开始拖动后再接管：轻点仍由 iframe 收到 pointerup，点击/展开交互不受影响
    function armShield() {
      if (shielded || finished || !shield) return;
      shielded = true;
      shield.classList.add("armed");
      try {
        if (pointerId !== undefined && pointerId !== null) shield.setPointerCapture(pointerId);
      } catch (_) {}
      shield.addEventListener("pointermove", onMove);
      shield.addEventListener("pointerup", onUp);
      shield.addEventListener("pointercancel", onUp);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onUp, true);
      window.addEventListener("blur", onUp, true);
    }

    function applyDelta(dx, dy) {
      if (!moved) {
        if (Math.hypot(dx, dy) <= 4) return;
        moved = true;
        if (rec.expanded) rec.expandedDragged = true;
        rec.shell.classList.add("dragging");
        broadcastDrag(true);
        armShield();
      }
      targetX = Math.min(maxX, Math.max(pad, baseX + dx));
      targetY = Math.min(maxY, Math.max(minTop, baseY + dy));
      rec.pos = { x: Math.round(targetX), y: Math.round(targetY) };
      if (!frame) frame = requestAnimationFrame(paint);
    }

    function finish() {
      if (finished) return false;
      finished = true;
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
        if (moved) {
          rec.shell.style.transform =
            `translate3d(${Math.round(targetX - baseX)}px, ${Math.round(targetY - baseY)}px, 0)`;
        }
      }
      if (shielded && shield) {
        shield.removeEventListener("pointermove", onMove);
        shield.removeEventListener("pointerup", onUp);
        shield.removeEventListener("pointercancel", onUp);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onUp, true);
        window.removeEventListener("blur", onUp, true);
        shield.classList.remove("armed");
      }
      rec.shell.classList.remove("dragging");
      rec.iframeDrag = null;
      rec.hostDrag = null;
      if (!moved) {
        rec.shell.style.transform = "";
        return false;
      }
      broadcastDrag(false);
      const snapped = snapEdge(targetX, targetY, w, h);
      // 先写 left/top 再清 transform：同一帧内完成，肉眼无跳动
      rec.pos = { x: snapped.x, y: snapped.y };
      rec.shell.style.left = snapped.x + "px";
      rec.shell.style.top = snapped.y + "px";
      rec.shell.style.right = "auto";
      rec.shell.style.bottom = "auto";
      rec.shell.style.transform = "";
      persistState(rec.manifest.id, { position: rec.pos });
      return true;
    }

    if (immediate) armShield();

    return {
      move(cx, cy) {
        applyDelta(cx - startX, cy - startY);
      },
      moveDelta(dx, dy) {
        applyDelta(dx, dy);
      },
      end: finish,
    };
  }

  async function handleRpc(rec, msg, sourceWin) {
    const { id, method, params = {} } = msg;
    const reply = (ok, result, error) => {
      const payload = { type: "host:rpc-result", id, ok, result, error };
      // 请求可能来自桌面置顶画中画里的那份 iframe，回复要回到发起方
      if (sourceWin && sourceWin !== rec.iframe?.contentWindow) postToWindow(sourceWin, payload);
      else sendToPlugin(rec, payload);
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
      if (method === "getModelRank") {
        const range = encodeURIComponent(params.range || getAppContext().range || "7");
        const data = await fetchCachedJSON(`/api/plugin/model-rank?range=${range}`, 4000);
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
      if (method === "getLiveSpeed") {
        const data = await fetch("/api/plugin/live-speed", { cache: "no-store", credentials: "same-origin" }).then((r) => r.json());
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

    // 极简悬浮控制条（仅悬停出现，只有拖动和隐藏两个矢量图标）
    const chrome = document.createElement("div");
    chrome.className = "plugin-chrome";
    chrome.innerHTML = `
      <span class="pc-drag" title="拖动位置" aria-label="拖动">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>
      </span>
      <button type="button" class="pc-btn pc-btn-hide" title="暂时隐藏（可在设置恢复）" aria-label="隐藏">
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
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
      bundleSig: manifest.bundle_sig || "",
      shell,
      iframe,
      badgeEl,
      errOverlay,
      visible,
      pinned: !!st.pinned,
      expanded: mode === "window",
      morphing: false,
      pipWin: null,
      pipFrame: null,
      pos: st.position && typeof st.position.x === "number" ? { x: st.position.x, y: st.position.y } : null,
      compactAutoSize: null,
      lastWidth: 260,
      lastHeight: 56,
      hostDrag: null,
      iframeDrag: null,
      anim: null,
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
      // 同一批插件都还没定位时，让它们错峰算位置，否则会互相看不见、挤在同一个点上
      const delay = (mountSeq++ % 8) * 45;
      setTimeout(() => computeDefaultPosition(rec), delay);
    }

    shell.addEventListener("pointerdown", () => {
      if (rec.morphing) return;
      zCounter = Math.min(42, zCounter + 1);
      shell.style.zIndex = String(zCounter);
    });

    const dragGrip = chrome.querySelector(".pc-drag");
    dragGrip?.addEventListener("pointerdown", (ev) => {
      if (rec.pinned || rec.morphing || ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      rec.hostDrag?.end();
      rec.hostDrag = startHostDrag(rec, ev.clientX, ev.clientY, ev.pointerId, true);
    });

    chrome.querySelector(".pc-btn-hide")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      unmountPlugin(id);
      fetch(`/api/plugins/${encodeURIComponent(id)}/state`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }).catch(() => {});
      // 通知插件列表同步刷新（如设置面板已打开）
      document.dispatchEvent(new CustomEvent("mimo:plugins-changed"));
    });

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
    const pipItem = pipState.items.get(id);
    if (pipItem) {
      try { pipItem.frame.remove(); } catch (_) {}
      try { pipItem.tab.remove(); } catch (_) {}
      pipState.items.delete(id);
      const next = pipState.items.keys().next();
      activatePip(next.done ? null : next.value);
      if (!pipState.items.size) {
        try { pipState.win?.close(); } catch (_) {}
      }
    }
    const rec = mounted.get(id);
    if (!rec) return;
    if (rec.anim) {
      try { rec.anim.cancel(); } catch (_) {}
    }
    rec.hostDrag?.end();
    rec.iframeDrag?.end();
    rec.shell.remove();
    mounted.delete(id);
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
      if (!res.ok) return false;
      const data = await res.json();
      if (!data.ok || !data.html) return false;
      mountPlugin(data.plugin, data.html);
      return true;
    } catch (_) {
      return false;
    }
  }

  async function checkHotReload() {
    if (document.hidden || mounted.size === 0) return;
    try {
      const res = await fetch("/api/plugins", { cache: "no-store", credentials: "same-origin" });
      if (!res.ok) return;
      const data = await res.json();
      if (!data.ok) return;
      for (const p of data.plugins || []) {
        const rec = mounted.get(p.id);
        if (!rec) continue;
        if (!p.error && p.state?.enabled !== false && p.bundle_sig && rec.bundleSig && p.bundle_sig !== rec.bundleSig) {
          await loadAndMountPlugin(p);
          toast(`「${p.display_name}」源文件已更新并自动重载`, "info");
        }
      }
    } catch (_) {}
  }

  // ── 桌面置顶画中画 ────────────────────────────────────────
  // Chromium / Edge 的 Document PiP 同一时刻只允许一个窗口，所以所有置顶插件
  // 共用这扇窗，顶部一排标签切换，各自保留自己的 iframe（数据实时同步）。
  const pipState = { win: null, items: new Map(), active: null };

  function activatePip(id) {
    if (id && !pipState.items.has(id)) id = null;
    pipState.active = id;
    for (const [pid, it] of pipState.items) {
      const on = pid === id;
      it.frame.hidden = !on;
      it.tab.classList.toggle("is-active", on);
    }
  }

  function pipShellHtml() {
    return `
      :root { PIP_VARS }
      * { box-sizing: border-box; }
      html, body {
        margin: 0; padding: 0; width: 100%; height: 100%;
        background: var(--bg-elevated, #101720); color: var(--text, #e8eef6);
        overflow: hidden; display: flex; flex-direction: column;
        font-family: var(--font, system-ui); font-size: 12px;
      }
      #pip-bar {
        display: flex; align-items: center; gap: 3px; padding: 4px 5px; flex: none;
        border-bottom: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
        overflow-x: auto; scrollbar-width: none;
      }
      #pip-bar:empty { display: none; }
      .pip-tab {
        flex: none; height: 22px; padding: 0 9px; border: 0; border-radius: 6px;
        font-size: 11px; font-weight: 550; color: var(--text-3, #9aa3b2);
        background: transparent; cursor: pointer; white-space: nowrap; max-width: 160px;
        overflow: hidden; text-overflow: ellipsis;
      }
      .pip-tab:hover { color: var(--text); }
      .pip-tab.is-active { background: var(--surface-2, rgba(255, 255, 255, 0.06)); color: var(--text); }
      #pip-close {
        margin-left: auto; flex: none; width: 20px; height: 20px; border: 0; border-radius: 6px;
        background: transparent; color: var(--text-3); cursor: pointer;
        display: grid; place-items: center; font-size: 14px; line-height: 1;
      }
      #pip-close:hover { background: var(--surface-2); color: var(--text); }
      #pip-stage { flex: 1; min-height: 0; position: relative; }
      #pip-stage iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: transparent; }
    `;
  }

  async function ensurePipWin(w, h) {
    if (pipState.win && !pipState.win.closed) return pipState.win;
    const pipWin = await window.documentPictureInPicture.requestWindow({ width: w, height: h });
    pipWin.document.documentElement.setAttribute("data-theme", currentTheme());
    const vars = getHostThemeVars();
    const varLines = Object.entries(vars).map(([k, v]) => `${k}:${v};`).join("");
    const style = pipWin.document.createElement("style");
    style.textContent = pipShellHtml().replace("PIP_VARS", varLines);
    pipWin.document.head.appendChild(style);

    const bar = pipWin.document.createElement("div");
    bar.id = "pip-bar";
    const close = pipWin.document.createElement("button");
    close.id = "pip-close";
    close.type = "button";
    close.title = "关闭置顶窗口";
    close.setAttribute("aria-label", "关闭置顶窗口");
    close.textContent = "×";
    close.addEventListener("click", () => {
      try { pipWin.close(); } catch (_) {}
    });
    bar.appendChild(close);
    const stage = pipWin.document.createElement("div");
    stage.id = "pip-stage";
    pipWin.document.body.appendChild(bar);
    pipWin.document.body.appendChild(stage);

    // 画中画里的插件只能 postMessage 到这扇窗本身，转发回主页面并打上来源标记，
    // 否则 RPC（取数、读写存储）和握手消息全都收不到，画中画里就一直没数据
    pipWin.addEventListener("message", (ev) => {
      const data = ev.data;
      if (!data || !data.__mimoPlugin || data.dir !== "to-host") return;
      let pid = null;
      for (const [id, it] of pipState.items) {
        if (it.frame.contentWindow === ev.source) { pid = id; break; }
      }
      if (!pid) return;
      window.dispatchEvent(new MessageEvent("message", { data: { ...data, __pipId: pid } }));
    });

    pipWin.addEventListener("pagehide", () => {
      // 不重载 srcdoc：原 iframe 一直存活且在同步数据，重载只会闪白并丢失插件状态
      for (const [pid, it] of pipState.items) {
        const r = mounted.get(pid);
        if (r) {
          r.pipWin = null;
          r.pipFrame = null;
          r.shell.hidden = false;
        }
        try { it.frame.remove(); } catch (_) {}
        try { it.tab.remove(); } catch (_) {}
      }
      pipState.items.clear();
      pipState.active = null;
      pipState.win = null;
    });

    pipState.win = pipWin;
    return pipWin;
  }

  function addPipItem(rec, bundleHtml, manifest) {
    const pipWin = pipState.win;
    const doc = pipWin.document;
    const id = rec.manifest.id;

    const frame = doc.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("scrolling", "no");
    frame.setAttribute("title", manifest.display_name || id);
    frame.srcdoc = bundleHtml;
    frame.addEventListener("load", () => {
      postToWindow(frame.contentWindow, {
        type: "host:init",
        context: { ...buildContext(rec), expanded: true, mode: "window", inPip: true },
        vars: getHostThemeVars(),
        autoResize: false,
      });
    });

    const tab = doc.createElement("button");
    tab.type = "button";
    tab.className = "pip-tab";
    tab.textContent = manifest.display_name || id;
    tab.title = manifest.display_name || id;
    tab.addEventListener("click", () => activatePip(id));

    doc.getElementById("pip-bar").insertBefore(tab, doc.getElementById("pip-close"));
    doc.getElementById("pip-stage").appendChild(frame);

    pipState.items.set(id, { frame, tab });
    rec.pipWin = pipWin;
    rec.pipFrame = frame;
    rec.shell.hidden = true;
  }

  function closePipItem(id, notify = true) {
    const item = pipState.items.get(id);
    if (!item) return false;
    try { item.frame.remove(); } catch (_) {}
    try { item.tab.remove(); } catch (_) {}
    pipState.items.delete(id);
    const rec = mounted.get(id);
    if (rec) {
      rec.pipWin = null;
      rec.pipFrame = null;
      rec.shell.hidden = false;
    }
    const next = pipState.items.keys().next();
    activatePip(next.done ? null : next.value);
    if (!pipState.items.size) {
      try { pipState.win?.close(); } catch (_) {}
    }
    if (notify && rec) {
      toast(`「${rec.manifest.display_name || id}」已收回看板`, "info");
    }
    return true;
  }

  // 弹出到桌面级置顶悬浮窗（Document Picture-in-Picture API，可浮在浏览器外任意软件之上）
  async function openPip(id) {
    if (!("documentPictureInPicture" in window)) {
      toast("当前浏览器不支持桌面置顶画中画，请使用 Edge / Chrome 116+", "warn");
      return false;
    }

    if (pipState.items.has(id)) {
      activatePip(id);
      try { pipState.win?.focus(); } catch (_) {}
      return true;
    }

    let rec = mounted.get(id);
    let bundleHtml = null;
    let manifest = rec?.manifest || null;
    try {
      const res = await fetch(`/api/plugins/${encodeURIComponent(id)}/bundle`, {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (!data.ok || !data.html) return false;
      bundleHtml = data.html;
      manifest = data.plugin;
      if (!rec) rec = mountPlugin(manifest, bundleHtml);
    } catch (_) {
      return false;
    }

    const sz = manifest.expanded_size || (manifest.mode === "window" ? manifest.size : null) || { width: 308, height: 214 };
    const w = Math.max(240, Math.min(520, Number(sz.width) || 308));
    const h = Math.max(140, Math.min(420, Number(sz.height) || 214));

    try {
      const first = pipState.items.size === 0;
      await ensurePipWin(w, h);
      addPipItem(rec, bundleHtml, manifest);
      activatePip(id);
      try { pipState.win.focus(); } catch (_) {}
      toast(
        first
          ? `「${manifest.display_name}」已弹出桌面置顶，再点其它插件的置顶按钮可叠进同一扇窗`
          : `「${manifest.display_name}」已加入置顶窗口，顶部标签切换`,
        "success"
      );
      return true;
    } catch (err) {
      toast("无法打开桌面置顶悬浮窗：" + (err?.message || err), "warn");
      return false;
    }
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
      for (const id of [...mounted.keys()]) {
        if (!desired.has(id)) unmountPlugin(id);
      }
      for (const [id, summary] of desired.entries()) {
        const existing = mounted.get(id);
        if (!existing) {
          await loadAndMountPlugin(summary);
        } else {
          existing.manifest.state = summary.state;
          existing.visible = true;
          // 正在置顶窗口里展示的插件，主页面这边的壳保持隐藏，别出现两份
          existing.shell.hidden = pipState.items.has(existing.manifest.id);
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

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || !msg.__mimoPlugin || msg.dir !== "to-host") return;

    let rec = null;
    let sourceWin = ev.source;
    for (const candidate of mounted.values()) {
      if (candidate.iframe.contentWindow === ev.source || candidate.pipFrame?.contentWindow === ev.source) {
        rec = candidate;
        break;
      }
    }
    // 画中画里的插件把消息发给的是画中画窗口，转发过来时靠这个标记认领
    if (!rec && msg.__pipId) {
      rec = mounted.get(msg.__pipId) || null;
      sourceWin = rec?.pipFrame?.contentWindow || null;
    }
    if (!rec) return;
    const fromPip = !!rec.pipFrame && (sourceWin === rec.pipFrame.contentWindow || msg.__pipId === rec.manifest.id);

    switch (msg.type) {
      case "plugin:hello": {
        const targetWin = fromPip ? rec.pipFrame.contentWindow : rec.iframe.contentWindow;
        if (!targetWin) break;
        const initCtx = fromPip
          ? { ...buildContext(rec), expanded: true, mode: "window", inPip: true }
          : buildContext(rec);
        targetWin.postMessage(
          {
            __mimoPlugin: true,
            dir: "to-plugin",
            type: "host:init",
            context: initCtx,
            vars: getHostThemeVars(),
            autoResize: !fromPip && !rec.expanded && rec.manifest.mode === "capsule" && rec.manifest.size?.width === "auto",
          },
          "*"
        );
        break;
      }
      case "plugin:rpc":
        handleRpc(rec, msg, sourceWin);
        break;
      case "plugin:auto-size": {
        if (fromPip) break;
        const w = Math.max(44, Math.min(720, Math.round(Number(msg.width) || 0)));
        const h = Math.max(32, Math.min(540, Math.round(Number(msg.height) || 0)));
        if (!w || !h) break;
        // 别用 rect：展开/收起动画里 rect 带着 scale，会把胶囊挪歪
        const prevW = rec.compactAutoSize?.w || parseFloat(rec.shell.style.width) || rec.shell.getBoundingClientRect().width;
        rec.compactAutoSize = { w, h };
        if (!rec.expanded && rec.manifest.mode === "capsule") {
          rec.shell.style.width = w + "px";
          rec.shell.style.height = h + "px";
          // 位置由用户定过之后，宽度随数字变化刷新时不再补偿位移——那正是胶囊来回窜的原因
          if (!rec.userPlaced && rec.pos && Math.abs(prevW - w) > 1) {
            const { vw } = getViewportMetrics();
            const wasRight = rec.pos.x + prevW / 2 > vw / 2;
            const nextX = wasRight ? rec.pos.x + (prevW - w) : rec.pos.x;
            applyPosition(rec, nextX, rec.pos.y, false);
          }
          // 宽度随数字变长时可能把右侧挤出视口：只修越界，不挪合法位置
          if (rec.pos) {
            const { vw } = getViewportMetrics();
            const over = rec.pos.x + w - (vw - 14);
            if (over > 0) applyPosition(rec, rec.pos.x - over, rec.pos.y, false);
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
        if (fromPip) {
          if (!msg.expanded) closePipItem(rec.manifest.id, true);
          break;
        }
        if (rec.manifest.expanded_size) {
          setExpanded(rec, !!msg.expanded, false, toHostPoint(rec, msg.pointer));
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
      case "plugin:drag-start": {
        // iframe 内的 clientX/Y 是 iframe 自身视口坐标，换算到宿主文档坐标后再作为基准
        const fr = rec.iframe.getBoundingClientRect();
        rec.iframeDrag?.end();
        rec.iframeDrag = startHostDrag(
          rec,
          fr.left + (msg.clientX || 0),
          fr.top + (msg.clientY || 0),
          msg.pointerId
        );
        break;
      }
      case "plugin:drag-move":
        if (typeof msg.dx === "number" && typeof msg.dy === "number") {
          rec.iframeDrag?.moveDelta(msg.dx, msg.dy);
        } else {
          rec.iframeDrag?.move(msg.clientX || 0, msg.clientY || 0);
        }
        break;
      case "plugin:drag-end":
        rec.iframeDrag?.end();
        break;
      case "plugin:error":
        rec.errOverlay.textContent = `插件异常：${msg.message}`;
        rec.errOverlay.hidden = false;
        break;
    }
  });

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      getViewportMetrics(true);
      for (const rec of mounted.values()) {
        if (!rec.pos || rec.shell.hidden) continue;
        applyPosition(rec, rec.pos.x, rec.pos.y, false);
      }
    }, 120);
  });

  // 源文件热重载轮询：开发者直接修改 plugins/installed/<id>/ 里的 HTML/CSS/JS 会自动即时生效
  setInterval(checkHotReload, 6000);

  window.MimoPluginHost = {
    init(opts = {}) {
      ensureStage();
      if (typeof opts.getContext === "function") getAppContext = opts.getContext;
      if (typeof opts.getTheme === "function") currentTheme = opts.getTheme;
      syncInstalledPlugins();
    },
    sync: syncInstalledPlugins,
    async reloadPlugin(id) {
      apiCache.clear();
      const ok = await loadAndMountPlugin({ id, state: { enabled: true, visible: true } });
      return ok;
    },
    openPip,
    removePlugin: unmountPlugin,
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
