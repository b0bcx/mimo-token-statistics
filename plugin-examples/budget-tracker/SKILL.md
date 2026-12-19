---
name: budget-tracker
description: 月度预算与消耗进度悬浮窗：实时汇总本月累计费用、预算进度条、月底预测与各模型费用占比，支持自定义预算金额并持久保存
version: 1.0.0
author: MiMo Token Statistics
license: MIT
metadata:
  mimo-plugin:
    api: "1"
    display_name: 月度预算卡片
    icon: "💰"
    mode: window
    entry: index.html
    size:
      width: 292
      height: 182
    default_position:
      anchor: bottom-left
      offsetX: 18
      offsetY: 20
    refresh_interval: 30
    permissions:
      - stats:read
      - timeseries:read
      - storage:read
      - storage:write
---

# 月度预算卡片插件

- 实时汇总自然月内累计费用，对照自设预算展示动态色态进度条（安全 / 偏高 / 超支）与月末预估。
- 点击右上角「预算」可直接修改月度预算额并保存到插件私有存储中。
