---
name: mimo-token-plugin
description: 为 MiMo Token Statistics 桌面统计看板开发、校验并打包悬浮插件（悬浮胶囊 / 悬浮球 / 悬浮窗）。当用户要求制作 MiMo Token 统计悬浮插件、多模型费用曲线、速度监控球、预算卡片或其他悬浮小组件，并需要导出为可导入的 .zip 包时，必须使用本技能。
---

# MiMo Token Statistics 悬浮插件开发规范（SKILL）

本规范用于指导 AI 助手和开发者，直接产出可被 **MiMo Token Statistics** 无缝导入运行的悬浮插件 `.zip` 压缩包。插件包结构保持极简：**一个 `manifest.json` 配置 + `index.html` 入口页面（及可选本地 CSS/JS/图片）**，不需要多余的文档文件。用户导入 `.zip` 后，插件会以**悬浮胶囊（capsule）**、**悬浮球（orb）** 或**悬浮窗（window）**悬浮在看板之上，自动适配深浅主题与实时刷新。

---

## 1. 标准工作流

当用户提出插件需求（例如「做一个多模型按周/按月的费用消费曲线悬浮插件」）时，请按以下 5 步产出完整可用的 `.zip`：

1. **确认插件规格**
   - 确定唯一 `name`（小写字母、数字、短横线，如 `cost-trend-curve`）
   - 选择默认悬浮形态：
     - `capsule`（悬浮胶囊）：适合文字标签、费用摘要、迷你曲线胶囊（支持点击展开为悬浮窗）
     - `orb`（悬浮球）：适合环形进度球、速度表盘、快捷指标球（直接拖动，点一下展开，再点收起）
     - `window`（悬浮窗）：适合多曲线对比图、预算面板、信息卡片
   - 声明所需最小权限（`permissions`）
2. **建立极简插件目录**
   ```text
   <plugin-id>/
   ├── manifest.json   # 必填！插件元信息、形态、尺寸与权限配置
   ├── index.html      # 必填！入口页面（默认文件名 index.html）
   ├── style.css       # 可选：本地相对路径样式（导入时自动内联）
   ├── main.js         # 可选：本地相对路径脚本（导入时自动内联）
   └── assets/         # 可选：图标 / SVG / 图片
   ```
3. **编写 `manifest.json`**（严格遵循第 2 节 JSON 规范）
4. **编写 `index.html`**（调用第 4 节 `window.MimoPlugin` SDK，使用第 5 节设计变量适配深浅主题）
5. **校验并打包为 `<plugin-id>.zip`**
   - 可以把 `<plugin-id>/` 文件夹打成 zip，也可以直接把文件放在 zip 根目录（导入器会自动剥离单层顶层目录）
   - 确保根目录包含 `manifest.json` 和 `index.html`；不要打包 `.exe` / `.bat` / `.py` / `.storage.json` / `node_modules`
   - 压缩后不超过 10 MB，最多 200 个文件

---

## 2. `manifest.json` 配置规范（必填）

```json
{
  "name": "cost-trend-curve",
  "display_name": "多模型费用曲线",
  "description": "多模型费用趋势悬浮插件，支持按日/周/月切换与多模型曲线对比",
  "version": "1.0.0",
  "author": "YourName",
  "license": "MIT",
  "icon": "📈",
  "mode": "capsule",
  "entry": "index.html",
  "size": {
    "width": "auto",
    "height": "auto"
  },
  "expanded_size": {
    "width": 420,
    "height": 272
  },
  "expand_on_click": false,
  "default_position": {
    "anchor": "bottom-right",
    "offsetX": 18,
    "offsetY": 20
  },
  "refresh_interval": 15,
  "permissions": [
    "stats:read",
    "timeseries:read",
    "storage:read",
    "storage:write"
  ]
}
```

### 字段说明

| 字段 | 必填 | 类型 / 可选值 | 说明 |
|---|---|---|---|
| `name` | 是 | `^[a-z0-9][a-z0-9-_]{1,63}$` | 插件唯一 ID，仅允许小写字母、数字、`-`、`_` |
| `description` | 是 | string | 一句话功能说明，展示在插件管理列表 |
| `display_name` | 否 | string | 界面展示名称，缺省使用 `name` |
| `version` | 否 | string | 语义化版本号，默认 `"1.0.0"` |
| `author` | 否 | string | 作者名 |
| `license` | 否 | string | 开源协议 |
| `icon` | 否 | string | 短图标（推荐单字符或简洁 Emoji，如 `📈`、`⚡`、`💰`） |
| `mode` | 否 | `capsule` \| `orb` \| `window` | 默认悬浮形态，缺省 `capsule` |
| `entry` | 否 | string | 入口 HTML 相对路径，缺省 `index.html` |
| `size` | 否 | `{ width, height }` | 收起/默认尺寸。胶囊推荐 `{ "width": "auto", "height": "auto" }`；悬浮球推荐 `64–68` 正方形；悬浮窗默认 `320×200` |
| `expanded_size` | 否 | `{ width, height }` | 可选。配置后插件支持在胶囊/悬浮球与完整悬浮窗之间平滑展开切换（推荐 `340–520` × `180–340`） |
| `collapsed_size` | 否 | `{ width, height }` | 可选。窗口模式收起后的尺寸（如预算卡片收成 `68×68` 小圆环） |
| `expand_on_click` | 否 | boolean | 设为 `true` 时（推荐悬浮球使用），点一下直接展开、再点一下直接收起 |
| `collapse_anchor` | 否 | `restore` \| `pointer` \| `corner` | 收起后落点：`restore`（默认，回到展开前的位置）、`pointer`（中心停在鼠标处）、`corner`（右下角与展开面板重合） |
| `default_position` | 否 | `{ anchor, offsetX, offsetY }` | 初始摆放锚点：`bottom-right`（默认）、`bottom-left`、`top-right`、`top-left`、`kpi-right`（贴住顶部指标卡右侧并垂直居中） |
| `refresh_interval` | 否 | number | 刷新间隔提示（秒），默认 `15` |
| `permissions` | 否 | string[] | 权限白名单，见下表 |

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
   - 推荐 `size: { width: "auto", height: "auto" }`，内部主容器加 `width: max-content` 防止异步加载数字时被裁切
   - 横向紧凑布局，建议高度 `36px–40px`，数字开启 `font-variant-numeric: tabular-nums`
   - 配置 `expanded_size` 后，点击胶囊内的展开按钮调用 `MimoPlugin.ui.toggle()` 平滑展开/收起
2. **`orb`（悬浮球）**
   - 推荐 `size: { width: 66, height: 66 }` + `expand_on_click: true`
   - 无需自己实现拖动：鼠标移到组件上时宿主会浮出一条控制条，按住左侧圆点手柄即可拖动；轻点展开为悬浮窗，再点收起回到原位
   - 建议首帧立即渲染静态 SVG 环骨架，避免加载瞬间闪烁
3. **`window`（悬浮窗）**
   - 推荐 `size: { width: 288–420, height: 180–280 }`
   - 保证主体简洁克制、无多余滚动条；拖动交给宿主控制条，不要自己实现整卡拖动

---

## 4. 宿主运行时 SDK（`window.MimoPlugin`）

宿主在沙箱 `<iframe sandbox="allow-scripts">` 中自动注入 `/js/plugin-sdk.js`，插件直接使用全局 `MimoPlugin` 对象即可。

### 4.1 事件监听（`MimoPlugin.on`）

```js
MimoPlugin.on("ready", (ctx) => { ... });                          // { id, mode, expanded, theme, range, money, expandOnClick }
MimoPlugin.on("data:update", ({ range, overview, timestamp }) => { ... });
MimoPlugin.on("theme:change", ({ theme, vars }) => { ... });
MimoPlugin.on("expand", ({ expanded }) => { ... });
MimoPlugin.on("drag", ({ dragging }) => { ... });
```

### 4.2 数据查询 API（全部返回 Promise）

```js
// A. 看板总览
const ov = await MimoPlugin.getOverview({ range: "7" }); // "today" | "7" | "14" | "30" | "90" | "all"

// B. 专用多模型时间序列（单模型 / 多模型费用、Token、速度曲线）
const ts = await MimoPlugin.getTimeseries({
  metric: "cost",     // "cost" | "tokens" | "turns" | "input" | "output" | "reasoning" | "cache_read" | "cache_write" | "tps" | "ttft_ms"
  group: "day",       // "day" | "week" | "month" | "hour"
  days: 30,           // 数字天数，或 "all"
  models: [],         // 可选：指定模型 ID 数组；留空则取前 limit 个模型
  limit: 5,           // models 为空时返回的曲线条数（0 = 全部）
  fill: true,         // 对无数据桶补零（画图建议 true）
});
// 返回：{ ok, money, total, total_fmt, buckets: [{ key, label, value, value_fmt, cost, tokens, models }], series: [{ model, total, total_fmt, values, values_fmt }], available_models }

// C. 模型单价配置与未配价清单
const prices = await MimoPlugin.getPrices();

// D. 单会话明细
const sess = await MimoPlugin.getSession(sessionId);

// E. 官方周配额（未登录时 ok=false，需做好降级）
const quota = await MimoPlugin.getQuota();

// F. 实时生成速度摘要（当前活跃项目均值 + 今日基线）
const speed = await MimoPlugin.getLiveSpeed();

// G. 立刻刷新底层数据
await MimoPlugin.refresh();
```

### 4.3 私有持久化存储（重装升级不丢失）

```js
const val = await MimoPlugin.storage.get("budget", 100);
await MimoPlugin.storage.set("budget", 200);
await MimoPlugin.storage.delete("budget");
```

### 4.4 界面与工具

```js
MimoPlugin.ui.autoResize(true);              // 胶囊推荐开启：随内容自动贴合
MimoPlugin.ui.resize(360, 220);              // 手动指定尺寸
MimoPlugin.ui.expand();                      // 展开为 expanded_size
MimoPlugin.ui.collapse();                    // 收起回默认形态
MimoPlugin.ui.toggle();                      // 展开/收起切换
MimoPlugin.ui.notify("已保存", "success");    // 轻提示："info" | "success" | "warn" | "error"
MimoPlugin.utils.formatTokens(12345678);     // "1234.57万"
MimoPlugin.utils.formatMoney(44.32, "¥");    // "¥44.32"
MimoPlugin.utils.formatTps(128.4);           // "128.4 tok/s"
MimoPlugin.utils.formatMs(1450);             // "1.5s"
```

---

## 5. 主题 CSS 设计变量（自动同步深浅主题）

宿主会在插件 `<html>` 上维护 `data-theme="dark"` 或 `data-theme="light"`，并注入以下变量，请优先使用：

`--bg`、`--bg-elevated`、`--surface`、`--surface-2`、`--surface-3`、`--border`、`--border-subtle`、`--text`、`--text-2`、`--text-3`、`--accent`、`--accent-2`、`--accent-soft`、`--blue`、`--cyan`、`--violet`、`--green`、`--red`、`--yellow`、`--shadow`、`--radius`、`--radius-sm`、`--font`、`--mono`。

---

## 6. 打包检查清单

- [ ] 压缩包根目录包含合法的 `manifest.json` 与入口文件 `index.html`
- [ ] `manifest.json` 中 `name` 仅含小写字母、数字、`-`、`_`，且已填写 `description`
- [ ] 本地相对资源使用 `./style.css`、`./main.js` 等相对路径
- [ ] `<body>` 保持透明背景，深浅主题下文字对比度清晰，数字启用 `tabular-nums`
- [ ] 胶囊主容器使用 `width: max-content`；**不要自己实现整卡拖动**（拖动由宿主控制条手柄接管，避免误触）
- [ ] 使用 `MimoPlugin.ui.notify()` 代替 `alert()` / `confirm()`

---

## 7. 最小可用模板（悬浮球 + 点击展开）

`manifest.json`：
```json
{
  "name": "quick-speed-orb",
  "display_name": "速度速览球",
  "description": "实时速度悬浮球，直接拖动，点一下展开详情，再点收起",
  "version": "1.0.0",
  "icon": "⚡",
  "mode": "orb",
  "entry": "index.html",
  "size": { "width": 66, "height": 66 },
  "expanded_size": { "width": 288, "height": 186 },
  "expand_on_click": true,
  "permissions": ["stats:read", "storage:read"]
}
```

`index.html`：
```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; width: 100%; height: 100%; background: transparent; color: var(--text); font-family: var(--font); overflow: hidden; }
    .orb { width: 100%; height: 100%; display: grid; place-items: center; font-weight: 800; font-size: 16px; cursor: pointer; user-select: none; font-variant-numeric: tabular-nums; }
    .panel { height: 100%; padding: 14px; display: flex; flex-direction: column; justify-content: space-between; }
    .head { display: flex; justify-content: space-between; align-items: center; }
    button { border: 0; background: var(--surface-2); color: var(--text-2); border-radius: 7px; padding: 4px 10px; cursor: pointer; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script>
    const root = document.getElementById("root");
    let expanded = false;
    let data = null;

    function render() {
      const tps = data?.totals?.tps ? Number(data.totals.tps).toFixed(0) + " tok/s" : "—";
      if (!expanded) {
        root.innerHTML = `<div class="orb">${tps}</div>`;
      } else {
        root.innerHTML = `<div class="panel">
          <div class="head"><strong>速度速览</strong><button id="c">收起</button></div>
          <div style="font-size:22px;font-weight:800;color:var(--accent)">${tps}</div>
        </div>`;
        document.getElementById("c").onclick = () => MimoPlugin.ui.collapse();
      }
    }

    async function load() {
      data = await MimoPlugin.getOverview({ range: "7" });
      render();
    }

    render();
    MimoPlugin.ready().then(async (ctx) => {
      expanded = !!ctx.expanded;
      render();
      await load();
      MimoPlugin.on("expand", ({ expanded: ex }) => { expanded = ex; render(); });
      MimoPlugin.on("data:update", load);
    });
  </script>
</body>
</html>
```
