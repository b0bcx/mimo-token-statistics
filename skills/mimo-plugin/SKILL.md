---
name: mimo-token-plugin
description: 为 MiMo Token Statistics 桌面统计看板开发、校验并打包悬浮插件（悬浮胶囊 / 悬浮球 / 悬浮窗）。当用户要求制作 MiMo Token 统计悬浮插件、多模型费用曲线、速度监控球、预算卡片或其他悬浮小组件，并需要导出为可导入的 .zip 包时，必须使用本技能。
---

# MiMo Token Statistics 悬浮插件开发规范（SKILL）

本规范用于指导 AI 助手和开发者，直接产出可被 **MiMo Token Statistics** 无缝导入运行的悬浮插件 `.zip` 压缩包。用户只需导入 `.zip`，插件便会以**悬浮胶囊（capsule）**、**悬浮球（orb）** 或**悬浮窗（window）**形式悬浮在统计看板界面之上，自动适配深浅主题与实时刷新。

---

## 1. 标准工作流（严格按此顺序执行）

当用户提出插件需求（例如「做一个多模型按周/按月的费用消费曲线悬浮插件」）时，请按以下 5 步产出完整可用的 `.zip`：

1. **确认插件规格**
   - 确定唯一 `name`（小写字母、数字、短横线，如 `cost-trend-curve`）
   - 选择默认展示形态：
     - `capsule`（悬浮胶囊）：适合文字标签、费用摘要、迷你曲线胶囊（支持点击展开为悬浮窗）
     - `orb`（悬浮球）：适合环形进度球、速度表盘、快捷指标球（支持点击展开为悬浮窗）
     - `window`（悬浮窗）：适合多曲线对比图、详细面板、预算看板
   - 声明所需最小权限（`permissions`）
2. **建立插件目录结构**
   ```text
   <plugin-id>/
   ├── SKILL.md        # 必填！标准 SKILL 规范 + metadata.mimo-plugin 元数据
   ├── index.html      # 必填！入口页面（默认文件名 index.html）
   ├── style.css       # 可选：本地相对路径样式（导入时自动内联）
   ├── main.js         # 可选：本地相对路径脚本（导入时自动内联）
   └── assets/         # 可选：图标 / SVG / 图片（自动内联或走安全资源路由）
   ```
3. **编写插件自己的 `SKILL.md`**（务必严格遵循第 2 节格式）
4. **编写 `index.html`（及可选 CSS/JS）**（调用第 4 节 `window.MimoPlugin` SDK，使用第 5 节设计变量适配深浅主题）
5. **校验并打包为 `<plugin-id>.zip`**
   - 可以把 `<plugin-id>/` 文件夹直接打成 zip，也可以把文件直接放在 zip 根目录（导入器会自动剥离单层顶层目录）
   - 确认根目录包含 `SKILL.md` 和 `index.html`，不要包含 `.exe` / `.bat` / `.py` / `.storage.json` / `node_modules`
   - 单包压缩后不超过 10 MB，最多 200 个文件

---

## 2. 插件包 `SKILL.md` 规范（必填）

每个插件压缩包**必须**包含根目录 `SKILL.md`。它遵循标准 Agent Skills YAML Frontmatter 格式，并将平台运行参数写在 `metadata.mimo-plugin` 中：

```yaml
---
name: cost-trend-curve
description: 多模型费用趋势悬浮插件，支持按日/周/月切换与多模型消费曲线对比
version: 1.0.0
author: YourName
license: MIT
metadata:
  mimo-plugin:
    api: "1"
    display_name: 消费趋势曲线
    icon: "📈"
    mode: capsule
    entry: index.html
    size:
      width: auto
      height: auto
    expanded_size:
      width: 420
      height: 270
    expand_on_click: false
    default_position:
      anchor: bottom-right
      offsetX: 18
      offsetY: 22
    refresh_interval: 15
    permissions:
      - stats:read
      - timeseries:read
      - storage:read
      - storage:write
---

# 消费趋势曲线插件

此处可自由记录插件说明、配置项或开发备注，用户可在看板「设置 → 悬浮插件」中随时查阅。
```

### 字段说明

| 字段 | 必填 | 类型 / 可选值 | 说明 |
|---|---|---|---|
| `name` | 是 | `^[a-z0-9][a-z0-9-_]{1,63}$` | 插件唯一 ID，仅允许小写字母、数字、`-`、`_` |
| `description` | 是 | string | 一句话功能说明，展示在插件管理列表 |
| `version` | 否 | string | 语义化版本号，默认 `"1.0.0"` |
| `author` | 否 | string | 作者名 |
| `license` | 否 | string | 开源协议 |
| `metadata.mimo-plugin.display_name` | 否 | string | 界面展示名称，缺省使用 `name` |
| `metadata.mimo-plugin.icon` | 否 | string | 图标（推荐 1–2 个 Emoji，如 `📈`、`⚡`、`💰`） |
| `metadata.mimo-plugin.mode` | 否 | `capsule` \| `orb` \| `window` | 默认悬浮形态，缺省 `capsule` |
| `metadata.mimo-plugin.entry` | 否 | string | 入口 HTML 相对路径，缺省 `index.html` |
| `metadata.mimo-plugin.size` | 否 | `{ width, height }` | 收起/默认尺寸。`width`/`height` 可为像素数字或 `"auto"`（胶囊推荐全 `auto`；悬浮球默认 `64×64`；悬浮窗默认 `320×200`） |
| `metadata.mimo-plugin.expanded_size` | 否 | `{ width, height }` | 可选。配置后插件支持在胶囊/悬浮球与完整悬浮窗之间平滑展开切换（推荐 `340–520` × `200–360`） |
| `metadata.mimo-plugin.expand_on_click` | 否 | boolean | 仅 `orb`/`capsule` 且配置了 `expanded_size` 时生效；设为 `true` 时点击主体自动展开/收起 |
| `metadata.mimo-plugin.default_position` | 否 | `{ anchor, offsetX, offsetY }` | 初始摆放锚点：`bottom-right`（默认）、`bottom-left`、`top-right`、`top-left` |
| `metadata.mimo-plugin.permissions` | 否 | string[] | 权限白名单，见下表 |

> 兼容说明：若简写场景，允许将 `display_name`、`icon`、`mode`、`entry`、`size`、`expanded_size`、`permissions` 直接放在 `SKILL.md` 顶层或写入 `manifest.json`；推荐统一使用 `metadata.mimo-plugin` 以严格遵循 Agent Skills 规范。

### 权限清单（`permissions`）

| 权限 | 可调用能力 |
|---|---|
| `stats:read` | `getOverview()`、`data:update` 事件 |
| `timeseries:read` | `getTimeseries()` 时间序列/多模型曲线接口 |
| `prices:read` | `getPrices()` 模型单价与未配价清单 |
| `session:read` | `getSession(sessionId)` 单会话明细 |
| `quota:read` | `getQuota()` 官方周配额查询 |
| `storage:read` | `MimoPlugin.storage.get()` / `all()` |
| `storage:write` | `MimoPlugin.storage.set()` / `delete()` / `clear()`（重装升级不丢失） |

---

## 3. 三种悬浮形态设计指南

宿主会为不同 `mode` 自动套用精致的毛玻璃容器、圆角与柔和阴影，**插件自身 `<body>` 背景必须保持透明（`background: transparent`）**，不要画多余粗边框遮挡宿主圆角！

1. **`capsule`（悬浮胶囊）**
   - 推荐 `size: { width: auto, height: auto }`
   - 在根节点标记 `data-drag-handle`（按钮/输入框/下拉框天然不会误触拖拽，无需额外处理）
   - 横向紧凑布局，建议高度 `34px–44px`，数字开启 `font-variant-numeric: tabular-nums`
   - 若配置 `expanded_size`，点击胶囊内的按钮或标题调用 `MimoPlugin.ui.toggle()` 平滑展开为悬浮图表窗
2. **`orb`（悬浮球）**
   - 推荐 `size: { width: 64, height: 64 }`（或 `56–76px`）
   - 宿主自动套圆形磨砂玻璃外壳，适合放 SVG 环形进度、微数字或状态光晕
   - 配合 `expanded_size` + `expand_on_click: true` 体验极佳：平时只是一颗精致悬浮球，一点即展开详细面板
3. **`window`（悬浮窗）**
   - 推荐 `size: { width: 300–420, height: 180–280 }`
   - 将顶部标题栏加上 `data-drag-handle`（CSS `cursor: grab`），用户可按住标题栏拖动悬浮窗，同时点击右上角切换/关闭不会误拖
   - 布局应紧凑克制，避免强行撑满 100vh 或产生难看滚动条

---

## 4. 宿主运行时 SDK（`window.MimoPlugin`）

宿主在沙箱 `<iframe sandbox="allow-scripts">` 中自动注入 `/js/plugin-sdk.js`，插件无需任何构建工具，直接使用全局 `MimoPlugin` 对象即可。

### 4.1 事件监听（`MimoPlugin.on`）

```js
// 1. 初始化上下文（推荐在插件启动时监听，也可直接 await MimoPlugin.ready()）
MimoPlugin.on("ready", (ctx) => {
  // ctx: { id, displayName, mode, size, expanded, theme: "light"|"dark", range: "7"|"30"|..., money: { currency, symbol, configured } }
});

// 2. 看板数据更新（定时刷新、切换时间范围、修改模型价格时自动推送）
MimoPlugin.on("data:update", ({ range, overview, timestamp }) => { ... });

// 3. 深浅主题切换（实时推送，同时宿主也会自动同步 html[data-theme] 与 CSS 变量）
MimoPlugin.on("theme:change", ({ theme, vars }) => { ... });

// 4. 展开/收起状态变化
MimoPlugin.on("expand", ({ expanded }) => { ... });

// 5. 宿主拖拽状态变化（拖动时可临时暂停动画或 hover）
MimoPlugin.on("drag", ({ dragging }) => { ... });
```

### 4.2 数据查询 API（全部返回 Promise）

```js
// A. 获取看板总览（totals, money, days, heatmap_weeks, hourly, by_model, by_project, by_session, composition, insights）
const ov = await MimoPlugin.getOverview({ range: "30" }); // "today" | "7" | "14" | "30" | "90" | "all"

// B. 获取专用时间序列数据（专为单模型 / 多模型费用与 Token 曲线设计，毫秒级响应）
const ts = await MimoPlugin.getTimeseries({
  metric: "cost",     // "cost" | "tokens" | "turns" | "input" | "output" | "reasoning" | "cache_read" | "cache_write" | "tps" | "ttft_ms"
  group: "day",       // "day"（按日）| "week"（按周）| "month"（按月）| "hour"（24小时）
  days: 30,           // 数字天数，或 "all" 表示全部历史
  models: [],         // 可选：指定模型 ID 数组；留空则按所选指标取前 limit 个模型
  limit: 5,           // models 为空时返回的曲线条数（0 = 全部）
  fill: true,         // 是否对无数据日期补零（画图必传 true）
});
// 返回结构：
// {
//   ok: true,
//   money: { currency: "CNY", symbol: "¥", unit: 1000000, configured: 6 },
//   total: 44.32, total_fmt: "¥44.32", total_tokens: ..., total_turns: ...,
//   buckets: [
//     { key: "2026-09-01", label: "09-01", value: 2.1, value_fmt: "¥2.10",
//       cost: 2.1, cost_fmt: "¥2.10", tokens: ..., turns: ...,
//       models: { "mimo-v2.6-pro": { cost: 1.4, tokens: ..., turns: ..., priced: true } } }
//   ],
//   series: [
//     { model: "mimo-v2.6-pro", total: 18.5, total_fmt: "¥18.50",
//       values: [1.2, ...], values_fmt: ["¥1.20", ...] }
//   ],
//   available_models: [
//     { model: "mimo-v2.6-pro", cost: 18.5, cost_fmt: "¥18.50", tokens: ..., turns: ..., priced: true }
//   ]
// }

// C. 获取模型单价配置与未配价列表
const prices = await MimoPlugin.getPrices();

// D. 获取单个会话明细
const sess = await MimoPlugin.getSession(sessionId);

// E. 查询可选官方周配额（未登录或无 cookie 时 ok=false，需做好降级展示）
const quota = await MimoPlugin.getQuota();

// F. 请求宿主立刻刷新一次底层数据
await MimoPlugin.refresh();
```

### 4.3 插件私有持久化存储（重装升级不丢失）

```js
const range = await MimoPlugin.storage.get("selected_range", "7");
await MimoPlugin.storage.set("selected_range", "30");
await MimoPlugin.storage.delete("selected_range");
```

### 4.4 界面与交互控制（`MimoPlugin.ui`）

```js
MimoPlugin.ui.autoResize(true);              // 胶囊建议开启：随内容宽高自动贴合
MimoPlugin.ui.resize(360, 220);              // 手动指定像素尺寸
MimoPlugin.ui.expand();                      // 展开为 expanded_size
MimoPlugin.ui.collapse();                    // 收起回默认胶囊/悬浮球
MimoPlugin.ui.toggle();                      // 在展开与收起之间切换
MimoPlugin.ui.notify("预算已更新", "success"); // 宿主右下角轻提示："info" | "success" | "warn" | "error"
MimoPlugin.ui.setBadge("NEW", "accent");      // 可选角标："default" | "accent" | "green" | "red"
```

### 4.5 内置格式化工具（`MimoPlugin.utils`）

```js
MimoPlugin.utils.formatTokens(12345678); // "1234.57万"
MimoPlugin.utils.formatMoney(44.32, "¥"); // "¥44.32"
MimoPlugin.utils.formatTps(128.4);       // "128.4 t/s"
MimoPlugin.utils.formatMs(1450);         // "1.5s"
MimoPlugin.utils.getTheme();             // "dark" | "light"
MimoPlugin.utils.isDark();               // boolean
MimoPlugin.utils.getContext();           // 当前宿主上下文快照
```

---

## 5. 主题 CSS 设计变量（自动同步深浅主题）

宿主会在插件 `<html>` 上维护 `data-theme="dark"` 或 `data-theme="light"`，并注入以下 CSS 变量。请**优先使用这些变量**，切勿写死纯白/纯黑背景，确保深浅主题都高级耐看：

| 变量 | 用途 |
|---|---|
| `--bg`, `--bg-elevated` | 页面底色 / 浮层毛玻璃底色 |
| `--surface`, `--surface-2`, `--surface-3` | 卡片层、内嵌控件层、悬停层 |
| `--border`, `--border-subtle` | 强调边框 / 细腻分割线 |
| `--text`, `--text-2`, `--text-3` | 主文字、次级文字、弱化标签 |
| `--accent`, `--accent-2`, `--accent-soft` | MiMo 品牌橙与柔和底 |
| `--blue`, `--cyan`, `--violet`, `--green`, `--red`, `--yellow` | 输入、缓存、输出、健康、警告、强调色 |
| `--font`, `--mono` | 系统无衬线字体 / 等宽数字字体 |

---

## 6. 安全与发布检查清单

打包 `.zip` 前请逐项检查：

- [ ] 压缩包根目录包含合法的 `SKILL.md` 与入口文件（如 `index.html`）
- [ ] `SKILL.md` 中 `name` 仅含小写字母、数字、`-`、`_`，且已填写 `description`
- [ ] 入口 HTML 不依赖相对路径以外的宿主机绝对路径（本地资源请用相对路径 `./style.css`、`./app.js`）
- [ ] 仅在 `<body>` 使用透明背景，容器圆角与阴影交给宿主渲染，避免双层白底穿帮
- [ ] 可拖拽区域标注 `data-drag-handle`，确保按钮、下拉、输入框点击正常
- [ ] 深浅主题下文字对比度充足，数字采用 `tabular-nums` 等宽对齐
- [ ] 使用 `MimoPlugin.ui.notify()` 代替 `alert()` / `confirm()`
- [ ] 数据为空或模型未配价时有友好降级（如显示 `—` 或提示先在设置中配价）

---

## 7. 可直接复用的最小模板

### 模板 A：悬浮文字胶囊 + 展开多模型费用曲线

`SKILL.md`：
```yaml
---
name: quick-cost-pill
description: 实时费用胶囊，点击展开近 30 天多模型消费曲线
version: 1.0.0
author: Demo
metadata:
  mimo-plugin:
    api: "1"
    display_name: 费用速览胶囊
    icon: "💰"
    mode: capsule
    entry: index.html
    size:
      width: auto
      height: auto
    expanded_size:
      width: 380
      height: 230
    permissions:
      - stats:read
      - timeseries:read
      - storage:read
      - storage:write
---
```

`index.html`：
```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: transparent; font-family: var(--font); color: var(--text); overflow: hidden; }
    .pill { display: inline-flex; align-items: center; gap: 8px; padding: 7px 14px; font-size: 13px; font-weight: 600; white-space: nowrap; user-select: none; font-variant-numeric: tabular-nums; }
    .pill-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); }
    .expand-btn { border: 0; background: var(--surface-2); color: var(--text-2); border-radius: 999px; padding: 2px 8px; font-size: 11px; cursor: pointer; }
    .expand-btn:hover { color: var(--accent); }
    .panel { padding: 14px; display: flex; flex-direction: column; gap: 10px; height: 230px; }
    .panel-head { display: flex; align-items: center; justify-content: space-between; cursor: grab; user-select: none; }
    .panel-head:active { cursor: grabbing; }
    .title { font-size: 13px; font-weight: 700; }
    .sub { font-size: 11px; color: var(--text-3); }
    svg { width: 100%; flex: 1; overflow: visible; }
    .legend { display: flex; gap: 10px; flex-wrap: wrap; font-size: 11px; color: var(--text-2); }
    .leg { display: inline-flex; align-items: center; gap: 4px; }
    .dot { width: 7px; height: 7px; border-radius: 50%; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    const root = document.getElementById("root");
    const COLORS = ["var(--accent)", "var(--blue)", "var(--violet)", "var(--cyan)", "var(--green)"];
    let expanded = false;

    async function render() {
      if (!expanded) {
        MimoPlugin.ui.autoResize(true);
        const ts = await MimoPlugin.getTimeseries({ metric: "cost", group: "day", days: "30", limit: 0 });
        root.innerHTML = `
          <div class="pill" data-drag-handle>
            <span class="pill-dot"></span>
            <span>近30天 ${ts.total_fmt}</span>
            <button class="expand-btn" id="btn-exp">趋势 ↗</button>
          </div>`;
        document.getElementById("btn-exp").onclick = () => MimoPlugin.ui.expand();
      } else {
        MimoPlugin.ui.autoResize(false);
        const ts = await MimoPlugin.getTimeseries({ metric: "cost", group: "day", days: "30", limit: 4 });
        const w = 352, h = 120, pad = 6;
        const maxV = Math.max(0.01, ...ts.series.flatMap(s => s.values.map(Number).filter(Number.isFinite)));
        const paths = ts.series.map((s, idx) => {
          const n = Math.max(2, s.values.length);
          const pts = s.values.map((v, i) => {
            const x = pad + (i / (n - 1)) * (w - pad * 2);
            const y = h - pad - ((Number(v) || 0) / maxV) * (h - pad * 2);
            return `${x.toFixed(1)},${y.toFixed(1)}`;
          });
          return `<polyline fill="none" stroke="${COLORS[idx % COLORS.length]}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${pts.join(" ")}" />`;
        }).join("");
        const legend = ts.series.map((s, idx) => `<span class="leg"><i class="dot" style="background:${COLORS[idx % COLORS.length]}"></i>${s.model} ${s.total_fmt}</span>`).join("");
        root.innerHTML = `
          <div class="panel">
            <div class="panel-head" data-drag-handle>
              <div><div class="title">近 30 天费用趋势 · ${ts.total_fmt}</div><div class="sub">按日 · 多模型对比</div></div>
              <button class="expand-btn" id="btn-col">收起</button>
            </div>
            <svg viewBox="0 0 ${w} ${h}">${paths}</svg>
            <div class="legend">${legend}</div>
          </div>`;
        document.getElementById("btn-col").onclick = () => MimoPlugin.ui.collapse();
      }
    }

    MimoPlugin.on("ready", (ctx) => { expanded = !!ctx.expanded; render(); });
    MimoPlugin.on("expand", ({ expanded: ex }) => { expanded = ex; render(); });
    MimoPlugin.on("data:update", () => render());
  </script>
</body>
</html>
```

---

### 模板 B：点击展开的悬浮球（`orb`）

在 `SKILL.md` 中设置 `mode: orb`、`size: { width: 64, height: 64 }`、`expanded_size: { width: 280, height: 180 }`、`expand_on_click: true` 即可。悬浮球内部只需绘制精致的 SVG 圆环或指标数字，宿主会自动接管单击展开、拖拽吸附和圆角毛玻璃渲染。
