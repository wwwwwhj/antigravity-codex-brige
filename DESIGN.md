---
name: Codex Bridge
description: 随宿主主题切换的 Codex 执行工作台
colors:
  canvas-dark: "#171717"
  sidebar-dark: "#121212"
  raised-dark: "#212121"
  ink-dark: "#ececec"
  muted-dark: "#9b9b9b"
  quiet-dark: "#8b8b8b"
  canvas-light: "#ffffff"
  sidebar-light: "#f7f7f8"
  raised-light: "#efefef"
  ink-light: "#171717"
  muted-light: "#5d5d5d"
  quiet-light: "#686868"
  info-dark: "#60a5fa"
  success-dark: "#4ade80"
  warning-dark: "#fbbf24"
  danger-text-dark: "#f87171"
  danger-action-dark: "#dc2626"
  info-light: "#2563eb"
  success-light: "#166534"
  warning-light: "#92400e"
  danger-text-light: "#b91c1c"
  danger-action-light: "#b91c1c"
  drawer-scrim: "rgba(0, 0, 0, 0.42)"
  dialog-scrim: "rgba(0, 0, 0, 0.52)"
typography:
  thread-title:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.02em"
  interface:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "13px"
    lineHeight: 1.5
  interface-small:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "12px"
  markdown-h1:
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.015em"
  markdown-h2:
    fontSize: "14.5px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.015em"
  response:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif'
    fontSize: "13.5px"
    lineHeight: 1.65
  code:
    fontFamily: 'ui-monospace, "Cascadia Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: "11px"
    lineHeight: 1.55
rounded:
  inline: "5px"
  sm: "6px"
  ghost: "7px"
  control: "8px"
  md: "10px"
  lg: "14px"
  composer: "16px"
  pill: "999px"
spacing:
  inline: "6px"
  control: "8px"
  block: "10px"
  thread: "16px"
  settings: "24px"
components:
  button-primary:
    backgroundColor: "{colors.ink-dark}"
    textColor: "{colors.canvas-dark}"
    rounded: "{rounded.pill}"
    height: "32px"
    padding: "0 14px"
  button-danger:
    backgroundColor: "{colors.danger-action-dark}"
    textColor: "{colors.canvas-light}"
    rounded: "{rounded.pill}"
    height: "32px"
    padding: "0 14px"
  button-ghost:
    textColor: "{colors.muted-dark}"
    rounded: "{rounded.ghost}"
    height: "28px"
    padding: "0 8px"
  search-field:
    textColor: "{colors.ink-dark}"
    rounded: "{rounded.control}"
    height: "30px"
    padding: "0 10px 0 30px"
  task-row:
    textColor: "{colors.ink-dark}"
    rounded: "{rounded.control}"
    width: "100%"
    padding: "7px 8px"
  slot-badge:
    textColor: "{colors.muted-dark}"
    rounded: "{rounded.pill}"
    height: "24px"
    padding: "0 8px"
  prompt-block:
    textColor: "{colors.ink-dark}"
    rounded: "{rounded.lg}"
    padding: "13px 16px"
  diff-file:
    backgroundColor: "{colors.canvas-dark}"
    textColor: "{colors.ink-dark}"
    rounded: "{rounded.md}"
---

# Design System: Codex Bridge

## Overview

**Creative North Star: "专注于执行过程的工作台"**

Codex Bridge 用中性色表面组织任务、执行线程和变更检视。正文优先展示当前回复与验收结果，低频的日志、任务标识和历史轮次通过折叠控件查看。

宿主主题决定画布、字色和原生控件。布局随面板宽度在停靠与抽屉之间切换，保留同一套状态、文字层级与键盘操作。

**Key Characteristics:**

- 单色主操作和可辨认的语义状态色。
- 居中执行线程、紧凑项目树与独立变更检视栏。
- 等宽技术文本、表格数字和统一描边的内联图标。
- 可见的键盘焦点与减弱动态效果支持。

## Colors

前置 Token 记录深浅主题的回退色，组件前置条目以深色为参考。运行时优先读取宿主 `--color-*` 变量，浅色主题由 `data-theme="light"` 选择。原生字段及下拉选项跟随画布和正文字色。

- **画布和导航**使用 `canvas-*`、`sidebar-*` 与 `raised-*`。以 `ink-*` 显示正文和标题，以 `muted-*`、`quiet-*` 区分常规与次要元信息。
- **主操作**使用正文色作实底、画布色作字色，随主题反转。
- **状态与变更**分别使用 `info-*`、`success-*`、`warning-*` 与 `danger-text-*`。危险按钮使用独立的 `danger-action-*` 实底和白字。

## Typography

界面使用宿主 `--font-sans` 和系统无衬线回退，任务标题为 18px，紧凑顶栏场景下为 16px。辅助操作和面包屑使用 12px。Codex 回复使用 13.5px、1.65 行高，正文行长上限为 72ch。回复内的一、二级标题分别使用 16px 和 14.5px。

命令、Diff、路径及标识使用系统等宽字体。计时、槽位和增删统计用表格数字，便于纵向比对。图标采用内联 SVG 和 1.65px 圆端描边。

## Layout

顶栏高 46px，主线程最大宽度为 800px，任务线程各区块间隔 16px。最近任务标题与列表保持紧邻，标题上方留出更宽的分组间距。

- 面板达到 1080px 时，两侧默认停靠，任务侧栏宽 256px，检视栏宽 348px。
- 面板达到 680px 且小于 1080px 时，任务侧栏默认停靠，检视栏按需打开抽屉。
- 面板小于 680px 时，两侧按需打开抽屉。520px 及以下缩紧顶栏和指令块。
- 560px 及以下，设置页的选项和角色默认配置切为单列。

侧栏停靠时，折叠按钮留在侧栏顶栏。侧栏关闭后，中心顶栏显示展开入口。

## Elevation & Depth

画布、导航、指令和代码通过细分隔线与色调叠层建立深度。悬停和选中分别以正文色 5.5% 和 9.5% 的混色形成可区分的反馈。抽屉和对话框各有半透明遮罩，浮层和派发编辑区使用对应的主题阴影。

交互过渡为 120–160ms，活动状态点以 1.8 秒为周期。系统启用减弱动态效果后，状态点暂停，过渡和主按钮按压缩放关闭。

## Shapes

行内链接使用 5px 圆角，小标签使用 6px，轻量按钮使用 7px，搜索框与任务条目使用 8px。Diff 文件和标准面板使用 10px，指令块与对话框使用 14px，派发编辑区使用 16px。主操作和并发槽位使用胶囊轮廓。内容区域使用 1px 细边界。

## Components

| 组件 | 使用方式 |
| --- | --- |
| 主按钮 | 32px 高的单色胶囊，用于继续、派发和确认。 |
| 危险按钮 | 与主按钮等高，白字搭配独立的危险实底，用于中止任务。 |
| 轻量按钮 | 28px 高，平时用次要字色，悬停时增强字色并加入浅填充。 |
| 搜索框 | 30px 高，左侧放搜索图标，聚焦时切换到画布底色并显示边界。 |
| 任务条目 | 首行放状态、标题和计时，次行放来源与更新时间，选中时使用选中填充。 |
| 槽位徽章 | 24px 高，显示当前与最大并发数。忙碌和占满使用各自的语义色。 |
| 指令块 | 在色调衬底上展示派发参数、指令和可展开的任务标识。 |
| Diff 文件 | 文件路径与统计共用标题行。展开后以等宽文本查看补丁，路径悬停时以下划线标识。 |

## Do's and Don'ts

- Do 保持任务状态、当前回复和执行结果在主要阅读路径中。
- Do 让操作可以通过键盘到达，并为可聚焦元素保留清楚的焦点反馈。
- Do 使用宿主主题变量及深浅回退色，核对危险操作的文字对比度。
- Don't 用语义色装饰静态导航和容器。
- Don't 用外部字体、图标资源或脚本渲染面板组件。
