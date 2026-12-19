---
name: cost-trend-curve
description: 多模型费用与 Token 消费趋势悬浮插件：默认以精致毛玻璃胶囊展示周期费用与迷你曲线，点击展开为交互式悬浮窗，支持按日/按周/按月/按小时与单模型/多模型多条曲线对比
version: 1.0.0
author: MiMo Token Statistics
license: MIT
metadata:
  mimo-plugin:
    api: "1"
    display_name: 多模型费用曲线
    icon: "📈"
    mode: capsule
    entry: index.html
    size:
      width: auto
      height: auto
    expanded_size:
      width: 420
      height: 272
    default_position:
      anchor: bottom-right
      offsetX: 18
      offsetY: 20
    refresh_interval: 15
    permissions:
      - stats:read
      - timeseries:read
      - storage:read
      - storage:write
---

# 多模型费用趋势曲线插件

- 收起态（悬浮胶囊）：显示当前周期总费用与实时 Sparkline，可自由拖拽吸附边缘。
- 展开态（悬浮窗）：支持按日 / 按周 / 按月 / 按小时切换、费用 / Token 指标切换，点击底部模型标签可自由勾选单模型或多模型多曲线同图对比。
- 所有偏好（周期、指标、选中的模型）持久化在插件私有存储中，升级插件不会丢失。
