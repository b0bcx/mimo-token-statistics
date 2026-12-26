# MiMo Token Statistics

本地 **Xiaomi MiMo Desktop** 的 Token 用量统计看板。

纯 Python 标准库后端 + 静态前端，**零第三方依赖**，拷贝即跑。只读解析本机 `mimocode.db`，不调用小米 API，不上传任何数据。

```
每日贡献热力图 · 24h 分模型堆叠 · 模型 / 项目 / 会话用量 · 预估费用 · 预估生成速度 · 洞察卡片 · CSV 导出 · 插件平台
```

> **v1.2.2 · 会话请求可以展开看思考过程**
> 点开「每次请求」里的任意一条，就能看到模型当时想了什么、说了什么、调了哪些工具；折叠时标签已经标出里头有什么。另新增无窗口启动方式，不再常驻一个命令行窗口。详见 [CHANGELOG](./CHANGELOG.md)。

![KPI 概览](./assets/kpi-v1.1.png)

![看板预览](./assets/dashboard.png)

![扫码加入组织](./assets/扫码加入组织.jpg)

## 功能

**用量视图**

- **每日消耗**：GitHub 风格贡献热力图（约 26 周）。悬停看当日构成；单击展开明细；**Shift + 点击**多选日期，右侧「时段活跃」与下方排行都会按选中日期重新汇总
- **时段活跃**：24 小时分模型堆叠柱状图，单击看该小时明细；**Shift + 点击**多选小时聚合
- **模型 / 项目 / 会话用量**：可调条数，支持按消耗、**费用**、**速度**、**首字**、最近、轮次、次均、输入、输出、缓存、命中率排序；点击展开明细
- **会话弹窗**：消耗 / 费用 / 请求·次均 / 速度·首字 / 入·出·缓存 / 命中率 + 模型分布 + 每次请求明细
- **思考过程**：点开任意一条请求，按发生顺序展开它的思考、正文与工具调用，各带字数与耗时；折叠时标签就标出里头有什么，可按「含思考 / 含正文 / 含某个工具」筛选，思考与正文支持一键复制
- **洞察卡片**：峰值日、日均消耗、最耗模型、最耗项目（随范围变化，带费用）

**通用**

- **CSV 导出**（含 `provider`、`est_cost_<币种>`、`elapsed_ms`、`ttft_ms`、`tps`）
- 主题默认**跟随系统**，可手动切换并记住；在线时 15 秒自动刷新（可暂停，快捷键 `R` 立即刷新）
- 响应式：窄屏热力图横向滚动并默认露出最近日期，会话表在手机上收起次要列
- **访问密码**：默认 `root`，支持局域网 / 内网穿透
- 右上角齿轮打开**设置**：插件平台、模型价格、谷时字典、修改密码、功能偏好、数据说明
- **插件平台**：五张开箱即用的常驻卡片，可钉在任意角落、可弹出成桌面小窗；也能让 AI 按规范给你写专属插件（见下节）

> 术语：界面中的「请求」为带 tokens 的 assistant 消息次数；「次均」= 该范围内总消耗 ÷ 请求次数。

## 插件平台

看板负责「汇总」，但每个人真正想盯的那一两个数字并不一样：今天花了多少、这个月的曲线长什么样、哪个模型此刻最快、每一块钱到底产出多少 token。**插件平台正式上线**——把这些指标做成常驻卡片，钉在看板的任意角落：缩小是一枚胶囊或一颗小球，点开就是完整面板。

### 数据源：直接用看板自己的数据

插件拿到的是主应用已经算好的数据——消耗、费用、预估生成速度、首字延迟、缓存命中，以及模型 / 项目 / 会话的分布和价格表、谷时规则。看板上有的，插件都能取用；看板上还没现成拼好的（比如「与昨天同期的环比」「每一块钱的产出排行」），按你的想法自己组合。所有数据都在本机流转，不上传。

### 内置五张卡片

| 插件 | 形态 | 盯的是什么 |
|---|---|---|
| **模型速度分析** | 胶囊 → 面板 | 按模型查看今天 / 3 天 / 7 天 / 30 天的生成速度与首字延迟趋势曲线，支持双模型对比、上一周期环比与每日速度明细 |
| **实时速度球** | 悬浮球 → 面板 | 此刻的生成速度（tok/s），没请求时回落到今日中位；面板里是首字延迟、缓存命中与各项目的速度排行 |
| **模型价格雷达** | 胶囊 → 面板 | 两条榜单：每一块钱能换多少 token、谁生成得最快；支持今天 / 7 天 / 30 天 |
| **多模型费用曲线** | 胶囊 → 面板 | 费用与 Token 两条曲线，按日 / 周 / 月 / 小时切换，多模型同屏对比、点图例筛选、鼠标读数 |
| **今日成本** | 胶囊 → 面板 | 今天花了多少：24 小时柱状图，配上与昨天同期、上周同日、近 7 日同时段的三个环比；顺手给出昨日全天进度与今日预估 |

五张卡片都能拖到任意位置、缩成一枚小球或胶囊，也能弹出成桌面小窗。数据跟着看板自动刷新。

<table>
  <tr>
    <td width="40%" align="center"><img src="./assets/screenshots/speed-analysis-pill.jpeg" width="100%" alt="模型速度分析：缩小态"><br><sub>模型速度分析 · 缩小态</sub></td>
    <td width="60%"><img src="./assets/screenshots/speed-analysis-panel.jpeg" width="100%" alt="模型速度分析：趋势曲线与每日速度明细"><br><sub>模型速度分析 · 展开</sub></td>
  </tr>
  <tr>
    <td width="40%" align="center"><img src="./assets/screenshots/speed-orb-collapsed.jpeg" width="150" alt="实时速度球：缩小态"><br><sub>实时速度球 · 缩小态</sub></td>
    <td width="60%"><img src="./assets/screenshots/speed-orb-panel.jpeg" width="100%" alt="实时速度球展开面板"><br><sub>实时速度球 · 展开</sub></td>
  </tr>
  <tr>
    <td width="40%" align="center"><img src="./assets/screenshots/radar-pill-value.jpeg" width="100%" alt="模型价格雷达：缩小态"><br><sub>模型价格雷达 · 缩小态</sub></td>
    <td width="60%"><img src="./assets/screenshots/radar-panel-value.jpeg" width="100%" alt="模型价格雷达：每元产出榜"><br><sub>模型价格雷达 · 展开</sub></td>
  </tr>
  <tr>
    <td width="40%" align="center"><img src="./assets/screenshots/trend-pill.jpeg" width="100%" alt="多模型费用曲线：缩小态"><br><sub>多模型费用曲线 · 缩小态</sub></td>
    <td width="60%"><img src="./assets/screenshots/trend-panel.jpeg" width="100%" alt="多模型费用曲线：按小时的多模型对比"><br><sub>多模型费用曲线 · 展开</sub></td>
  </tr>
  <tr>
    <td width="40%" align="center"><img src="./assets/screenshots/today-cost-pill.jpeg" width="100%" alt="今日成本：缩小态"><br><sub>今日成本 · 缩小态</sub></td>
    <td width="60%"><img src="./assets/screenshots/today-cost-panel.jpeg" width="100%" alt="今日成本：24 小时柱状图与三个环比"><br><sub>今日成本 · 展开</sub></td>
  </tr>
</table>

### 弹出到桌面：像浏览器的画中画

任意插件都能一键弹成一个**独立小窗**，浮在其他软件之上——写代码时把速度球摆在角落，开会时把今日成本钉在侧边。多个插件可以挤进同一个置顶窗，顶部标签切换，数据继续实时走；关掉小窗，卡片自动回到看板上原来待的位置。

### 让 AI 给你写一张专属卡片

平台自带一份《插件开发规范》（`SKILL.md`）：插件怎么打包、能取哪些数据、卡片怎么摆、主题色怎么跟、交付前检查什么，全都写在里面。打开「设置 → 插件平台」点**复制给 AI**，把规范和一句话需求一起发给任意 AI 助手：

> 做一个按项目分组的费用占比卡片，胶囊上显示今天的总额。

它会产出可直接导入的 `.zip`，拖进设置页就装好，立刻出现在看板上——不写代码也能有自己的指标卡。

### 插件形态

| 形态 | 适合 | 典型尺寸 |
|---|---|---|
| 胶囊 `capsule` | 一个数字 + 一句说明、迷你曲线 | 高 36–40px，宽自适应 |
| 悬浮球 `orb` | 环形进度、表盘、单一指标 | 66–68px 正方形 |
| 面板 `window` | 图表、榜单、多行明细 | 288–420 × 180–320 |

胶囊与小球配上展开尺寸后可以平滑展开成完整面板，面板也能收成一枚小圆环。

### 安装插件

把插件目录打成 `.zip`（根目录含 `manifest.json` 与入口页面，顶层多包一层文件夹也行），在「设置 → 插件平台」拖进虚线框或点击选择文件即可，导入后立刻出现在看板上。

限制：压缩包 ≤ 10 MB、解压后 ≤ 20 MB、文件数 ≤ 200、最多 40 个；脚本与样式用相对路径（`./style.css`），导入时自动内联。

### 插件开发

给开发者与 AI 的规格说明（就是上面那份 `skills/mimo-plugin/SKILL.md`，也可以在「设置 → 插件平台」里复制或下载）。

#### `manifest.json`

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
| `size` | 默认 / 收起尺寸；胶囊推荐 `auto`，悬浮球推荐 66–68 正方形 |
| `expanded_size` | 展开尺寸（配置后支持展开 / 收起动画） |
| `collapsed_size` | 窗口模式的收起尺寸，例如收成 68px 的小圆环 |
| `expand_on_click` | 点一下展开、再点一下收起（悬浮球常用） |
| `collapse_anchor` | 收起落点：`restore`（默认，回到展开前位置）/ `pointer`（中心停在鼠标处）/ `corner`（右下角与展开面板重合） |
| `default_position` | `anchor` 取 `bottom-right` \| `bottom-left` \| `top-right` \| `top-left` \| `kpi-right`（贴顶部指标卡右侧），加 `offsetX` / `offsetY` |
| `refresh_interval` | 建议刷新间隔（秒） |
| `permissions` | 权限白名单，见下表 |

#### 运行时 SDK

宿主自动注入 `window.MimoPlugin`，接口都返回 Promise：

```js
const ov = await MimoPlugin.getOverview({ range: "7" });
const ts = await MimoPlugin.getTimeseries({ metric: "cost", group: "hour", days: 1, fill: true });
const prices = await MimoPlugin.getPrices();

await MimoPlugin.storage.set("budget", 200);
MimoPlugin.ui.expand();                    // collapse() / toggle()
MimoPlugin.ui.notify("已保存", "success");
MimoPlugin.on("data:update", ({ range, overview }) => render());
```

| 分类 | 接口 |
|---|---|
| 事件 | `ready` / `data:update` / `theme:change` / `expand` / `drag` |
| 数据 | `getOverview` `getTimeseries` `getPrices` `getSession` `getQuota` `getLiveSpeed` `getModelRank` `refresh` |
| 存储 | `storage.get` `set` `delete` `clear` `all`（重装升级不丢） |
| 界面 | `ui.autoResize` `resize` `expand` `collapse` `toggle` `notify` `setBadge` |
| 工具 | `utils.formatTokens` `formatMoney` `formatTps` `formatMs` `getTheme` `isDark` `getContext` |

权限按需声明：`stats:read` `timeseries:read` `prices:read` `session:read` `quota:read` `storage:read` `storage:write`。

**宿主约定**：`<body>` 保持透明，背景圆角交给宿主，颜色用 `--accent` `--text` 等变量自动跟随主题；鼠标移到组件上会浮出一条小控制条，按住左侧圆点手柄拖动（内容本身不拖，避免误触）；收起后回到展开前的位置；胶囊建议 `MimoPlugin.ui.autoResize(true)`；插件列表里的「弹出到桌面置顶」用 Document PiP，一扇置顶窗可同时挂多个插件、顶部标签切换；改完源码保存会自动热重载。

#### 插件相关 HTTP 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/plugins` | 已安装插件 + 内置插件列表 |
| GET | `/api/plugins/<id>/bundle` | 打包好的入口 HTML（含内联资源与 SDK） |
| POST | `/api/plugins/<id>/state` | 保存位置、开关、置顶等状态 |
| POST | `/api/plugins/<id>/storage` | 插件私有存储读写 |
| GET | `/api/plugins/skill` | 返回 `SKILL.md` 全文 |
| POST | `/api/plugins/import` | 导入插件 ZIP |
| GET | `/api/plugin/timeseries` | 时间序列：日 / 周 / 月 / 小时 × 费用 / Token / 速度 |
| GET | `/api/plugin/live-speed` | 实时生成速度摘要 |
| GET | `/api/plugin/model-rank` | 模型榜单瘦接口：只回 `by_model` + `money`（约 1 KB，切区间用） |

## 环境要求

| 项 | 要求 |
|----|------|
| Python | 3.9+（仅标准库） |
| 数据 | 本机安装并使用过 Xiaomi MiMo Desktop |
| 数据库 | `~/.local/share/mimocode/mimocode.db` |

Windows 路径同样为：`C:\Users\<你>\.local\share\mimocode\mimocode.db`

## 快速开始

### 方式一：GitHub Releases（无需安装 Git）

1. 打开 [Releases](https://github.com/b0bcx/mimo-token-statistics/releases) 下载最新 Source code zip
2. 解压后进入目录
3. 运行：

```bash
python server.py
```

Windows 可双击 `启动统计服务.bat`；不想保留命令行窗口就双击 `启动统计服务-无窗口.bat`，启动信息会写入 `.cache/server.log`。

### 方式二：git clone

```bash
git clone https://github.com/b0bcx/mimo-token-statistics.git
cd mimo-token-statistics

# 默认 http://0.0.0.0:8765（本机可用 http://127.0.0.1:8765）
python server.py

# 或
python server.py --port 8765 --host 0.0.0.0 --password root
python server.py --db "/path/to/mimocode.db"
python server.py --no-auth
```

Windows 上有两种启动方式，按需二选一：

| 脚本 | 行为 |
|------|------|
| `启动统计服务.bat` | 保留一个命令行窗口，能看到地址、局域网地址、密码状态和报错 |
| `启动统计服务-无窗口.bat` | 用 `pythonw` 静默运行，不留窗口；启动信息与报错追加写入 `.cache/server.log` |

结束时用 `停止统计服务.bat`，默认停的就是 8765。如果当初启动时换过端口，把端口号带上，例如 `停止统计服务.bat 8766`。

浏览器打开：http://127.0.0.1:8765

首次访问会进入登录页，**默认密码：`root`**。可用 `--password 你的密码` 或环境变量 `MIMO_STATS_PASSWORD` 修改。

> **升级后请重启统计服务。** 页面每次请求都从磁盘读，永远是最新的；但 `server.py` 要重启才生效。新旧版本不一致时顶部会常驻提示，避免「设置存了又没了」这类静默失效。

## 访问控制

| 项 | 说明 |
|----|------|
| 默认监听 | `0.0.0.0`（本机 + 局域网；有公网 IP / 内网穿透时也可对外） |
| 默认密码 | `root` |
| 改密码 | `python server.py --password 强口令` 或设 `MIMO_STATS_PASSWORD` |
| 临时关闭鉴权 | `python server.py --no-auth`（仅建议本机使用） |
| 会话 | 登录成功后下发 HttpOnly Cookie，约 30 天有效 |

> 公网部署前请务必修改默认密码；本工具不是专业鉴权网关，建议再套一层反向代理 TLS / 防火墙 / IP 白名单。

## 统计口径

数据仅来自本机 `mimocode.db`，解析 **assistant** 消息中的 `tokens` 字段；统计过程不调用小米 API，数据库以只读方式打开（`mode=ro`）。

- **总消耗** = `input + output + reasoning + cache.read + cache.write`（消息中存在 `tokens.total` 时优先使用该字段）
- **命中率** = `cache.read / (cache.read + cache.write + input)`
- **预估费用** = `输入（未命中缓存）× 输入价 + 输入（命中缓存）× 缓存读价 + (output + reasoning) × 输出价 + cache.write × 缓存写入价`，单价按每 100 万 tokens 计。字段口径与官方价目一致：`tokens.input` 是未命中缓存的输入，`tokens.cache.read` 是命中缓存的输入，`reasoning` 与 `output` 同价。价格来自设置里的价格表（`prices.json`），**属于估算，不是账单**；未配价的模型不计费并显示 `—`
- **谷时折扣**：价目可选用一个「谷时字典」，命中时段规则时该条请求的单价按折扣系数折算。规则按请求发生的本地时间判定，可选每天 / 工作日（周一~周五）/ 周末，`00:00–24:00` 表示全天，`23:00–01:00` 表示跨零点；同一字典内按顺序取第一条命中的规则，都不命中则按原价
- **预估生成速度**（`tok/s`）= `(output + reasoning) ÷ 解码耗时`，解码耗时 = 消息完成时间 − 首个流式片段落库时间，已剔除首 token 等待与预填充；聚合取**逐请求中位数**（不是总 token ÷ 总时间）
- **首 token 延迟** = 消息创建时间 → 首个 `part` 落库时间；对推理模型通常是首个推理 token 的时间，聚合取中位数
- 速度类指标只统计有完整时间戳、总耗时 5 分钟内的请求，并剔除低于 5 `tok/s` 的样本（多为本地挂起、睡眠、断流，不是真的在生成）；因此采样数会小于请求数
- **`mimo-auto`**：旧版 **mimocode CLI** 的模型 ID，历史数据中仍可能出现
- **模型 ID 说明**（按数据源原样展示，不自动合并）：
  - `mimo-flash` / `mimo-pro`：桌面端 **Smart** 入口自动路由后的具体模型
  - `mimo-x-flash-preview` / `mimo-x-pro-preview`：未走 Smart 路由的**常规** flash / pro 模型
  - 同一批数据里新旧或不同入口 ID 可能并列出现在排行中

## 数据来源

| 路径 | 用途 |
|------|------|
| `~/.local/share/mimocode/mimocode.db` | 会话与消息 token、时间戳、part 时间（必需） |
| `prices.json`（本目录） | 模型价格表与谷时字典，只在本机，用于估算费用 |
| Windows：`%APPDATA%\Xiaomi MiMo\Partitions\xiaomi-account\...\Cookies` | 可选：SSO cookie，供 `/api/quota` 查询周配额 |
| macOS：`~/Library/Application Support/Xiaomi MiMo/...` | 同上 |

主统计路径不依赖 cookie；配额接口失败时静默降级，不影响看板。

## HTTP API

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/` | 看板页面（需登录） |
| GET | `/login` | 登录页 |
| POST | `/api/login` | 登录。JSON：`{"password":"..."}`；成功下发 Cookie |
| POST | `/api/logout` | 注销当前会话 |
| GET | `/api/auth` | 当前鉴权开关与是否已登录 |
| GET | `/api/overview?range=` | 聚合统计。`range`: `today` \| `7` \| `14` \| `30` \| `90` \| `all`（别名 `/api/usage`） |
| GET | `/api/day-hourly?date=` | 某日 24 小时分模型（日历联动） |
| GET | `/api/days-hourly?dates=` | 多日合并小时分布，`dates` 为逗号分隔日期（Shift 多选） |
| GET | `/api/session?id=` | 单会话明细（最近请求列表） |
| GET | `/api/turn?id=` | 单次请求的内部结构：按发生顺序的思考 / 正文 / 工具调用。单段文本超过 20000 字符会截断，并用 `truncated` 标出来 |
| GET | `/api/export.csv?range=` | 按当前范围导出 CSV（含 provider、预估费用、耗时、首字、`tok/s`） |
| GET | `/api/prices` | 读取价格表 + 谷时字典 + 本机出现过的 provider/model 组合 + 未配价清单 |
| POST | `/api/prices` | 保存价格表与谷时字典。JSON：`{"currency":"CNY","entries":[{"provider":"","model":"...","input":0.5,"output":2,"cache_read":0.1,"cache_write":0.5,"off_peak":"night"}],"off_peak_profiles":[{"id":"night","name":"夜间谷时","rules":[{"start":"00:30","end":"08:30","multiplier":0.5,"days":"all"}]}]}` |
| GET | `/api/health` | 健康检查（含服务端版本，别名 `/api/status`） |
| GET | `/api/quota` | 可选：读本机 cookie 查询官方周配额 |
| GET | `/api/refresh` | 清空聚合缓存与全量 items 内存缓存 |

`/api/overview` 响应中还包含 `weekday_hour`（周几 × 小时）聚合，当前界面未单独渲染，可供二次开发使用。

## 项目结构

```
.
├── server.py                    # HTTP 服务 + SQLite 聚合 + 插件平台（纯标准库）
├── index.html                   # 看板入口
├── css/style.css                # 看板样式
├── css/plugin.css               # 插件容器与控制条
├── js/app.js                    # 看板逻辑
├── js/plugin-host.js            # 插件运行时：挂载、拖动、展开、画中画、RPC
├── js/plugin-sdk.js             # 注入插件的 SDK（window.MimoPlugin）
├── plugin-examples/             # 内置插件源码（manifest + 页面）
├── skills/mimo-plugin/SKILL.md  # AI 插件开发规范
├── plugins/                     # 运行时数据：已安装插件、registry、storage（gitignore）
├── prices.json                  # 价格表与谷时字典（首次保存时生成，已 gitignore）
├── .cache/                      # 解析结果缓存，删掉会自动重建（已 gitignore）
├── assets/                      # 预览图
├── 启动统计服务.bat              # Windows 一键启动（保留窗口）
├── 启动统计服务-无窗口.bat        # Windows 静默启动（日志写入 .cache/server.log）
├── 停止统计服务.bat              # Windows 停止服务，可选端口参数
├── LICENSE
└── README.md
```

## 安全与隐私

- 默认监听 **`0.0.0.0`**，便于局域网 / 内网穿透访问；仅需本机时可用 `--host 127.0.0.1`
- **默认启用访问密码**（`root`），未登录时看板与 `/api/*` 返回 401 并跳转登录页
- 只读打开数据库，不修改 MiMo 客户端数据
- 主统计路径无网络上报；仅在显式访问 `/api/quota` 时可能读取本机 cookie 并请求小米接口
- `prices.json` 已加入 `.gitignore`，不会被提交
- **请勿**将真实 `mimocode.db` 或含个人用户名路径的截图提交到公开仓库
- 对外暴露前请修改默认密码，并尽量使用 HTTPS（反代 / 隧道 TLS）

## 常见问题

**页面提示找不到数据库**  
先确认 MiMo Desktop 已登录并产生过会话；或用 `--db` 指定完整路径。

**启动后第一次打开要等很久？**  
解析结果会缓存在项目目录的 `.cache/items-v1.json.gz`，正常启动只按 `id` 增量补新消息，通常 1 秒内出首屏；升级 `server.py` 不会让缓存失效。只有首次运行、缓存格式变了、换过数据库、或发现历史消息被删除时才会整库重扫——2 GB 级的库大约要 10 秒。想强制重扫就删掉 `.cache/` 再启动。

**升级后新功能没生效 / 设置存了又没了**  
多半是统计服务还在跑旧进程。页面代码每次请求都从磁盘读，`server.py` 却要重启才更新。看顶部是否出现「统计服务运行的是 vX，页面是 vY」的红色提示——有的话重启服务即可。

**预估费用为什么是 0 或 `—`？**  
费用完全按你填的价目算。最快的方式是设置 →「模型价格」→「预设」→ 选 MiMo 或 DeepSeek 官方价，再点「保存价格」。也可以点「补齐未配置」把本机出现过的模型批量加进来手填。

**价格配好会丢吗？关掉命令行窗口还在不在？**  
保存时会写到项目目录的 `prices.json`（面板底部显示「已存 prices.json · N 条价目 · 时间」）。关掉命令行窗口只是停服务，配置在文件里，重新启动会读回来。只有「改了但没点保存价格」才会丢。

**渠道里同时有 mimo 和 xiaomi，该选哪个？**  
`mimo` 是旧版 mimocode CLI 的渠道，`xiaomi` 是小米官方 API，`mimo-desktop` 是桌面端；同一个模型可能同时出现在多个渠道下。不确定时选「**全部渠道（通用）**」，它对该模型的所有渠道生效，一份价目就够；只有确实要按渠道分别计价（比如官方直连和第三方中转价格不同）时才分开配。下拉里每个渠道后面标了本机实际请求数，按用得最多的选通常没错。

**预估生成速度为什么和厂商宣传的不一样？**  
这里算的是客户端观测到的解码速度：已剔除首 token 等待，但仍含每段数据的下行与本地处理，且按逐请求中位数汇总——代表「典型一次请求快不快」，长任务和低缓存命中会更慢。厂商宣传值通常是理想环境下的峰值。**绝对值偏乐观、别和厂商数字直接对，但横向比较模型是可靠的。**

**这台电脑慢会让速度变低吗？**  
基本不会。远程渠道下 token 是对方 GPU 生成的，本机只是管道：实测客户端管道至少能跑 200+ `tok/s`，所以 65 `tok/s` 的模型不是被电脑拖慢的。本机只影响首字延迟（含本地组装上下文与上行），以及休眠 / 满载时产生垃圾样本（已用 <5 `tok/s` 剔除）。只有接本机模型（Ollama / LM Studio / 本机 vLLM）时，电脑速度才会直接决定读数。

**多选若干小时后速度显示 `—`？**  
速度和首字都是中位数，跨小时无法正确合并（合并需要原始样本），所以多选时只给消耗与费用，速度请单选某小时查看。

**「今天」切「全部」有点慢**  
首次会扫一次库并常驻内存；之后各时间范围切换通常只有几十毫秒，缓存过期（180 秒）时也只补读新增消息。可点「刷新」强制整库重建。

**自动刷新会不会很耗性能？**  
基本不耗。默认每 15 秒请求一次本机聚合接口，服务端缓存命中时只是返回内存结果；数据过期后也只补读新增消息（增量刷新），不会每次重扫数据库。页面切到后台会自动暂停轮询。若仍想省电，可点「在线」暂停，或只按 `R` 手动刷新。

**插件怎么装？不会写代码能做吗？**  
会写代码就按 `plugin-examples/` 里的样子写：一个 `manifest.json` + 一个入口页面，打包成 zip 拖进「设置 → 插件平台」。不会写也行——点「插件平台 → 复制给 AI」，把需求和这份规范一起发给任意 AI 助手，它就能产出可导入的 zip。

**插件放在哪里、会不会上传我的数据？**  
安装在项目目录的 `plugins/installed/`，注册表在 `plugins/registry.json`，私有存储在 `plugins/storage/`，都只在本机。插件在隔离环境中运行，只能读取它声明过的数据权限。

**插件卡在「加载中」或者数据不更新？**  
先在「设置 → 插件平台」点它的**重新加载**；改过源码的话保存后 6 秒内也会自动热重载。如果是因为服务端没重启（顶部有版本不一致提示），价格雷达会自动退回整份 `overview` 的兼容路径，功能不受影响、只是切换慢一些。

**无窗口版启动后看不到任何窗口，怎么知道它在跑？**  
看板打得开就是在跑。启动横幅（地址、局域网地址、密码状态、预热耗时）和异常堆栈都追加写在项目目录的 `.cache/server.log` 里，用记事本打开就能看。端口已被占用时脚本不会静默退出，而是弹提示告诉你现在跑在哪个端口、怎么停或换端口。默认端口是 8765；想同时跑窗口版和无窗口版，给其中一个换端口即可，例如 `启动统计服务-无窗口.bat --port 8766`。

**「每次请求」点开是空的 / 没有「思考」？**  
思考块只在模型真的产生过推理内容时才有，纯文本模型或服务端做了加密的思考都不会留下文本；这种情况下展开只会有正文与工具调用，属于正常。标签也遵循同样口径——标了「思考」点开就一定有。

## 更新日志

见 [CHANGELOG.md](./CHANGELOG.md)。最近一版：**v1.2.2**（会话请求可展开查看思考过程）。

## License

[MIT](./LICENSE)
