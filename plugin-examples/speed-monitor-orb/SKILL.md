---
name: speed-monitor-orb
description: 预估生成速度与缓存命中率悬浮球：环形展示缓存命中率与实时生成速度，点击展开查看首字延迟（TTFT）与最快模型排行
version: 1.0.0
author: MiMo Token Statistics
license: MIT
metadata:
  mimo-plugin:
    api: "1"
    display_name: 速度悬浮球
    icon: "⚡"
    mode: orb
    entry: index.html
    size:
      width: 66
      height: 66
    expanded_size:
      width: 296
      height: 198
    expand_on_click: true
    default_position:
      anchor: bottom-right
      offsetX: 18
      offsetY: 72
    refresh_interval: 15
    permissions:
      - stats:read
      - storage:read
---

# 速度悬浮球插件

- 悬浮球形态（`orb`）：外圈动态环展示缓存命中率，中心实时显示当前周期的中位生成速度（`t/s`）。
- 点击悬浮球丝滑展开为悬浮窗，可查看首字延迟（TTFT）、采样次数与 Top 3 生成最快模型。
