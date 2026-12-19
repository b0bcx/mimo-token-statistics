# MiMo Token Statistics

本机 **Xiaomi MiMo Desktop** 的 Token 用量看板 + **悬浮插件平台**。

纯 Python 标准库后端、静态前端，**零第三方依赖**，拷下来就能跑。只读解析本机 `mimocode.db`，不调用小米 API，不上传任何数据。

它做两件事：

1. **看清楚钱和速度**：今日 / 区间消耗、每日贡献热力图、24 小时分模型堆叠、模型 / 项目 / 会话排行、预估费用、预估生成速度、缓存命中率，以及每张卡背后的明细弹窗。
2. **把数据变成随手可看的小组件**：内置一套悬浮插件运行时，官方提供了 5 个即用卡片，也可以让 AI 读我们的 `SKILL.md` 直接写出能导入的插件。

![看板预览](./assets/dashboard.png)

---

## 快速开始

```bash
git clone https://github.com/b0bcx/mimo-token-statistics.git
cd mimo-token-statistics
python server.py
```

Windows 双击 `启动统计服务.bat`；停止用 `停止统计服务.bat`。浏览器打开 <http://127.0.0.1:8765>，默认密码 `root`。

```bash
python server.py --port 8765 --host 0.0.0.0 --password 强口令   # 局域网 / 自定义端口
python server.py --db "/path/to/mimocode.db"                  # 指定数据库
python server.py --no-auth                                     # 仅本机调试
```

| 项 | 要求 |
|---|---|
| Python | 3.9+，仅标准库 |
| 数据 | 本机装过 Xiaomi MiMo Desktop，数据库 `~/.local/share/mimocode/mimocode.db` |

> **升级后请重启服务。** 页面每次从磁盘读，永远是新的；`server.py` 要重启才生效。版本不一致时顶部会常驻提示，避免「设置存了又没了」这类静默失效。

---

## 看板功能

| 模块 | 说明 |
|---|---|
| 指标卡 | 今日消耗 / 区间合计 / 预估费用 / 会话请求 / 缓存命中率 / 预估生成速度 |
| 每日消耗 | GitHub 风格热力图（约 26 周），Shift + 点击多选日期，下方排行同步重算 |
| 时段活跃 | 24 小时分模型堆叠柱状图，Shift + 点击多选小时 |
| 模型 / 项目 / 会话用量 | 支持按消耗、费用、速度、首字、轮次、次均、输入、输出、缓存、命中率排序；可调条数 |
| 会话抽屉 | 单次会话的消耗、费用 / 次均、速度 / 首字、入·出·缓存、模型分布与逐次请求明细 |
| 洞察卡片 | 峰值日、日均、最耗模型、最耗项目（随范围变化，带费用） |
| 设置 | 悬浮插件管理、模型价格表、谷时折扣字典、自动刷新间隔、主题、修改密码、数据说明 |
| 其它 | CSV 导出、深浅主题、响应式窄屏、在线自动刷新（快捷键 `R` 立即刷新） |

---

## 悬浮插件平台

这是这一版的重点。插件是**运行在沙箱 iframe 里的普通网页**，宿主负责外观、位置、拖动、展开动画、数据推送和权限，插件只管画自己的内容。

### 三种形态

| 形态 | `mode` | 适合 | 典型尺寸 |
|---|---|---|---|
| 悬浮胶囊 | `capsule` | 标签、费用摘要、迷你曲线 | 高 36–40px，宽自适应 |
| 悬浮球 | `orb` | 环形进度、表盘、单一指标 | 66–68px 正方形 |
| 悬浮窗 | `window` | 多曲线图表、面板、信息卡 | 288–420 × 180–280 |

胶囊与悬浮球配上 `expanded_size` 后可以**平滑展开成完整悬浮窗**；悬浮窗也可以配 `collapsed_size` 收成小圆环。

### 五个官方示例插件

| 插件 | 形态 | 做什么 |
|---|---|---|
| 今日成本 | 胶囊 → 面板 | 今天花了多少钱：24 小时柱状图（当前小时 / 峰值高亮）、昨天同期对比、峰值小时、今日请求与消耗 |
| 多模型费用曲线 | 胶囊 → 面板 | 按日 / 周 / 月 / 小时切换，费用与 Token 两种口径，多模型多曲线对比、图例筛选、十字线读数 |
| 实时速度悬浮球 | 球 → 面板 | 当前活跃项目的平均生成速度、首字延迟、缓存命中率、活跃项目速度排行 |
| 月度预算卡片 | 窗口 ⇄ 圆环 | 本月累计、预算进度条、月末预测、各模型占比，预算可改并持久保存 |
| 模型价格雷达 | 胶囊 → 面板 | 近 7 天各模型「每 1 元产出多少 token」排名，附实际单价与生成速度 |

在「设置 → 悬浮插件 → 官方示例插件」里一键安装，也可以下载 ZIP 看源码（都在 `plugin-examples/`）。

### 导入插件

1. 把插件目录打成 `.zip`（根目录含 `manifest.json` 与入口页面；顶层多包一层文件夹也可以）
2. 「设置 → 悬浮插件」拖进虚线框，或点击选择文件
3. 导入后插件立刻出现在看板上，可在列表里开关、导出、重载、弹出到桌面置顶

限制：压缩包 ≤ 10 MB、解压后 ≤ 20 MB、文件数 ≤ 200、最多安装 40 个。脚本与样式需要用相对路径（`./style.css`），宿主导入时会自动内联。

### 让 AI 帮你写插件

不用手写。把我们的开发规范喂给任意 AI 助手即可：

- 「设置 → 悬浮插件 → AI 插件开发规范」→ **复制给 AI**（会带上完整的 `SKILL.md`）
- 或直接把 `skills/mimo-plugin/SKILL.md` 贴给 AI

然后描述需求，例如「做一个展示本周花费趋势的悬浮胶囊」，AI 会产出可导入的 `.zip`。规范里写清了 manifest 字段、SDK 全部接口、主题变量和打包检查清单。

### `manifest.json`

```json
{
  "name": "my-plugin",
  "description": "一句话说明",
  "mode": "capsule",
  "size": { "width": "auto", "height": "auto" },
  "expanded_size": { "width": 340, "height": 220 },
  "collapse_anchor": "restore",
  "default_position": { "anchor": "bottom-right", "offsetX": 18, "offsetY": 20 },
  "permissions": ["stats:read", "storage:read", "storage:write"]
}
```

| 字段 | 说明 |
|---|---|
| `name` | **必填**，唯一 ID，仅小写字母 / 数字 / `-` / `_` |
| `description` | **必填**，展示在插件列表 |
| `display_name` / `version` / `author` / `license` / `icon` | 展示用元信息 |
| `mode` | `capsule` \| `orb` \| `window`，默认 `capsule` |
| `entry` | 入口页面，默认 `index.html` |
| `size` | 默认/收起尺寸；胶囊推荐 `auto`，悬浮球推荐 66–68 正方形 |
| `expanded_size` | 展开尺寸（配置后支持展开/收起动画） |
| `collapsed_size` | 窗口模式的收起尺寸，例如预算卡片收成 68px 圆环 |
| `expand_on_click` | 点一下展开、再点一下收起（悬浮球常用） |
| `collapse_anchor` | 收起落点：`restore`（默认，回到展开前的位置）/ `pointer`（中心停在鼠标处）/ `corner`（右下角与展开面板重合） |
| `default_position` | `anchor` 取 `bottom-right` \| `bottom-left` \| `top-right` \| `top-left` \| `kpi-right`（贴顶部指标卡右侧），加 `offsetX` / `offsetY` |
| `refresh_interval` | 建议刷新间隔（秒） |
| `permissions` | 权限白名单，见下表 |

### 运行时 SDK

宿主自动注入 `window.MimoPlugin`，所有接口都返回 Promise：

```js
const ov = await MimoPlugin.getOverview({ range: "7" });
const ts = await MimoPlugin.getTimeseries({ metric: "cost", group: "hour", days: 1, fill: true });
const prices = await MimoPlugin.getPrices();
const speed = await MimoPlugin.getLiveSpeed();

await MimoPlugin.storage.set("budget", 200);
MimoPlugin.ui.expand();                 // 展开 / collapse() / toggle()
MimoPlugin.ui.notify("已保存", "success");

MimoPlugin.on("data:update", ({ range, overview }) => render());
```

| 分类 | 接口 |
|---|---|
| 事件 | `ready` / `data:update` / `theme:change` / `expand` / `drag` |
| 数据 | `getOverview` `getTimeseries` `getPrices` `getSession` `getQuota` `getLiveSpeed` `refresh` |
| 存储 | `storage.get` `set` `delete` `clear` `all`（重装升级不丢） |
| 界面 | `ui.autoResize` `resize` `expand` `collapse` `toggle` `notify` `setBadge` |
| 工具 | `utils.formatTokens` `formatMoney` `formatTps` `formatMs` `getTheme` `isDark` `getContext` |

权限：`stats:read` `timeseries:read` `prices:read` `session:read` `quota:read` `storage:read` `storage:write`，按需声明即可。

### 宿主约定（写插件时注意）

- `<body>` 保持透明，背景与圆角交给宿主；主题色用 `--accent` `--text` 等 CSS 变量，深浅主题自动跟随
- **拖动**：鼠标移到组件上会浮出一条小控制条，按住左边的圆点手柄拖动；组件内容本身不拖动，避免误操作
- **展开/收起**：收起后回到展开前的位置（`collapse_anchor` 可换规则）
- **自动尺寸**：胶囊建议 `MimoPlugin.ui.autoResize(true)`，内容变长会自动贴合，且不会把组件挪走
- **桌面置顶**：插件列表里的「弹出到桌面置顶」用 Document PiP，一扇置顶窗可以同时挂多个插件，顶部标签切换
- **热重载**：改完插件源码保存，宿主检测到文件签名变化会自动重载并提示
- 用 `MimoPlugin.ui.notify()` 代替 `alert()` / `confirm()`

### 插件 HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/plugins` | 已安装插件 + 官方示例列表 |
| GET | `/api/plugins/<id>/bundle` | 打包好的入口 HTML（含内联资源与 SDK） |
| POST | `/api/plugins/<id>/state` | 保存位置、开关、置顶等状态 |
| POST | `/api/plugins/<id>/storage` | 插件私有存储读写 |
| GET | `/api/plugins/skill` | 返回 `SKILL.md` 全文 |
| GET | `/api/plugin/timeseries` | 时间序列：日/周/月/小时 × 费用/Token/速度等 |
| GET | `/api/plugin/live-speed` | 实时生成速度摘要 |
| POST | `/api/plugins/import` | 导入插件 ZIP |

---

## 统计口径

数据仅来自本机 `mimocode.db`（只读打开），解析 assistant 消息里的 `tokens` 字段，统计过程不调用小米 API。

- **总消耗** = `input + output + reasoning + cache.read + cache.write`（存在 `tokens.total` 时优先使用）
- **命中率** = `cache.read / (cache.read + cache.write + input)`
- **预估费用** = 各 token 项 × 你填的单价，单价按每 100 万 tokens 计；未配价的模型显示 `—`
- **谷时折扣**：价目可选用一个谷时字典，命中时段按折扣系数折算。支持每天 / 工作日 / 周末，`00:00–24:00` 为全天，跨零点同样支持
- **预估生成速度**（`tok/s`）= `(output + reasoning) ÷ 解码耗时`，剔除首 token 等待与预填充，聚合取逐请求中位数
- **首字延迟** = 消息创建 → 首个流式片段落库，聚合取中位数
- 速度类指标只统计有完整时间戳、总耗时 5 分钟内的请求，并剔除低于 5 `tok/s` 的样本（多为休眠、断流）；**绝对值偏乐观，不要与厂商宣传值直接比，横向比较模型是可靠的**

**模型 ID**（按数据源原样展示，不自动合并）：`mimo-flash` / `mimo-pro` 是桌面端 Smart 入口路由后的具体模型；`mimo-x-flash-preview` / `mimo-x-pro-preview` 是未走 Smart 的常规模型；`mimo-auto` 是旧版 mimocode CLI 的 ID。

---

## HTTP API（看板部分）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/overview?range=` | 聚合统计，`today`/`7`/`14`/`30`/`90`/`all` |
| GET | `/api/day-hourly?date=` | 某日 24 小时分模型 |
| GET | `/api/days-hourly?dates=` | 多日合并小时分布（Shift 多选） |
| GET | `/api/session?id=` | 单会话明细 |
| GET | `/api/prices` | 价格表、谷时字典、未配价清单 |
| POST | `/api/prices` | 保存价格表与谷时字典 |
| GET | `/api/export.csv?range=` | 导出 CSV |
| GET | `/api/quota` | 可选：读本机 cookie 查官方周配额 |
| GET | `/api/health` | 健康检查（含服务端版本） |
| GET | `/api/refresh` | 清空聚合缓存 |
| POST | `/api/login` `/api/logout` | 登录 / 注销 |

---

## 安全与隐私

- 默认监听 `0.0.0.0` 且**启用访问密码**（默认 `root`），对外暴露前请改密码并加 TLS 反代
- 只读打开数据库，不修改 MiMo 客户端数据
- 主统计路径无任何网络上报；只有显式访问 `/api/quota` 时才可能读本机 cookie
- `prices.json`、`plugins/`、`.cache/` 均已 gitignore；**不要**提交真实数据库或含个人路径的截图

---

## 常见问题

**页面提示找不到数据库？** 确认 MiMo Desktop 已产生过会话，或用 `--db` 指定完整路径。

**首次打开要等几秒？** 首次运行或缓存失效时会整库解析（2 GB 级库约 10 秒），之后只增量补读，通常 1 秒内出首屏。想强制重扫就删掉 `.cache/`。

**升级后功能没生效 / 设置存了又没了？** 服务还在跑旧进程。看顶部是否有「统计服务运行的是 vX，页面是 vY」红条，有就重启。

**预估费用是 `—` 或 0？** 到「设置 → 模型价格」用「一键预设」填官方价，或点「+ 添加模型」手动配。

**价格会丢吗？** 保存在项目目录的 `prices.json`，关窗口只是停服务；只有「改了没点保存价格」才会丢。

**该选哪个渠道？** `mimo-desktop` 是桌面端，`xiaomi` 是官方 API，`mimo` 是旧 CLI。不确定就选「全部渠道」，一份价目覆盖该模型所有渠道。

**速度和厂商宣传不一样？** 这里是客户端观测值：已剔除首字等待，但仍含下行与本地处理，且按中位数汇总。长任务、低命中会更慢；横向比较模型可靠，绝对值别对厂商数字。

**自动刷新耗性能吗？** 默认 15 秒一次本机聚合，缓存命中时直接返回内存结果；数据过期也只补读新增消息。切到后台自动暂停，也可以点「在线」停掉。

---

## 项目结构

```
.
├── server.py                 # HTTP 服务 + SQLite 聚合 + 插件平台（纯标准库）
├── index.html                # 看板入口
├── css/
│   ├── style.css             # 看板样式
│   └── plugin.css            # 悬浮插件容器与控制条
├── js/
│   ├── app.js                # 看板逻辑
│   ├── plugin-host.js        # 插件运行时：挂载、拖动、展开、画中画、RPC
│   └── plugin-sdk.js         # 注入插件的 SDK（window.MimoPlugin）
├── plugin-examples/          # 官方示例插件源码（含 manifest + 页面）
├── skills/mimo-plugin/SKILL.md   # AI 插件开发规范
├── plugins/                  # 运行时数据：已安装插件、registry、storage（gitignore）
├── prices.json               # 价格表与谷时字典（首次保存生成，gitignore）
├── .cache/                   # 解析缓存（gitignore）
├── 启动统计服务.bat / 停止统计服务.bat
└── LICENSE
```

## License

[MIT](./LICENSE)
