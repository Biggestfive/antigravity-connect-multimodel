# Antigravity 侧边栏面板 · UI 视觉与交互重构规范（design-spec）

> 适用文件：`resources/panel.html`（单文件、零依赖、运行在 Antigravity 宿主 iframe 内）
> 适用范围：侧边栏 **320px–480px** 窄屏优先，同时兼容 **全页视图**（≥720px）
> 版本：v1.0 · 面向「前端执行模型」的一比一实现规范
> 现状参考：现有面板为单页纵向堆叠（额度 → 通道模型 → 派单 → 历史 → 连接器），共 1231 行

---

## 0. 目录

1. [设计目标与原则](#1-设计目标与原则)
2. [主题与 Design Token（Light / Dark 完整 `:root`）](#2-主题与-design-tokenlight--dark-完整-root)
3. [排版 / 间距 / 圆角 / 动效 / 层级](#3-排版--间距--圆角--动效--层级)
4. [全局布局骨架与自适应规则](#4-全局布局骨架与自适应规则)
5. [基础组件规范](#5-基础组件规范)
6. [Tab 1 · 派单](#6-tab-1--派单)
7. [Tab 2 · 实时任务](#7-tab-2--实时任务)
8. [Tab 3 · 额度与消耗](#8-tab-3--额度与消耗)
9. [Tab 4 · 模型与账号](#9-tab-4--模型与账号)
10. [Tab 5 · 连接器](#10-tab-5--连接器)
11. [数据契约与降级策略](#11-数据契约与降级策略)
12. [无障碍与键盘](#12-无障碍与键盘)
13. [旧 → 新 迁移映射表](#13-旧--新-迁移映射表)
14. [实施清单与验收标准](#14-实施清单与验收标准)

---

## 1. 设计目标与原则

### 1.1 一句话目标

把「多通道 / 多账号 / 多模型」的工程调度面板，做成 **Linear / Raycast / Vercel 那一类紧凑工程工具** 的观感：中性灰阶表面、1px 发丝边框、等宽数字、克制的信息密度、极少的强调色。

### 1.2 必须遵守（Do）

| # | 规则 |
|---|---|
| D1 | **中性灰阶打底**：90% 以上的像素是 surface-0/1/2 + 文本灰阶；强调色只出现在「焦点环 / 选中态描边 / 链接 / 极小徽标」。 |
| D2 | **1px 实线边框**承担全部层级；阴影只用于浮层（popover / toast），卡片本身**不加阴影**。 |
| D3 | **所有数字** `font-variant-numeric: tabular-nums`；模型 id、路径、版本号、耗时、包名一律 `--font-mono`。 |
| D4 | **主按钮用「墨色」**（浅色主题近黑、深色主题近白），不用彩色大按钮。 |
| D5 | **状态用「点 + 文字」双编码**：绿点=运行/正常、琥珀=可更新/即将到期、红=失败、灰=空闲/未知；不靠颜色单独表意。 |
| D6 | **微动效**：120–180ms `cubic-bezier(.2,.8,.2,1)`；脉冲仅用于「运行中」；尊重 `prefers-reduced-motion`。 |
| D7 | **一屏一任务**：5 个分段 Tab 各自只回答一个问题；每页最多 1 个 primary 按钮。 |
| D8 | **渐进披露**：次要参数（超时、续接会话、契约开关、提示词预览）收进「更多选项」折叠区。 |

### 1.3 严禁（Don't）

| # | 反模式 | 替代方案 |
|---|---|---|
| X1 | 紫蓝渐变、霓虹发光、任何 `linear-gradient` 装饰 | 纯色 surface + 1px 边框 |
| X2 | 大面积高饱和色块（整块彩色卡片、彩色表头、彩色按钮组） | 语义色只用于 ≤18px 高的 tag、6px 状态点、3px 进度条 |
| X3 | 虚线分隔（现有 `.param-block` / `.mgr` 的 `border-top: 1px dashed`） | 改用 `1px solid var(--line-subtle)` 或纯间距 |
| X4 | 多层嵌套卡片（卡中卡中卡） | 卡片内用 `.field` + 细线分组，最多两层 |
| X5 | 圆角膨胀（>12px）与粗边框（>1px） | 半径 4/6/8/10；边框恒为 1px（焦点环除外） |
| X6 | 骨架屏渐变扫光 | 透明度呼吸（opacity pulse） |
| X7 | 数字不用等宽导致跳动（运行秒数、额度刷新） | `tabular-nums` + 固定宽度容器 |
| X8 | 用 emoji 当图标 | 12–14px 线性 SVG（`stroke-width:1.5`，`currentColor`） |
| X9 | 整页滚动找不到重点 | Tab + 吸顶栏 + 每页 sticky 操作条 |
| X10 | 依赖宿主不存在的 CSS 变量导致整条声明失效 | 只用 `var(--host-var, fallback)` 形式，见 §2.4 |

---

## 2. 主题与 Design Token（Light / Dark 完整 `:root`）

### 2.1 主题解析优先级（实现必须照做）

1. 宿主 `hostContext.theme`（`ui/initialize` 与 `ui/notifications/host-context-changed`）→ 写 `document.documentElement.dataset.theme = 'light' | 'dark'`；
2. 宿主未给出 → `matchMedia('(prefers-color-scheme: dark)')`，并监听 `change`；
3. 启动时必须**先落定 `data-theme` 再首帧渲染**，避免闪白。

> 因此 CSS 只需要 `:root`（Light）与 `html[data-theme="dark"]`（Dark）两块，**不要**再写 `@media (prefers-color-scheme)` 重复块。

### 2.2 Light 主题 Token（可直接复制）

```css
:root {
  color-scheme: light dark;

  /* ---------- 2.2.1 宿主透传层（Antigravity styles.variables 优先） ---------- */
  --host-bg-0:        var(--color-background-primary,   #ffffff);
  --host-bg-1:        var(--color-background-secondary, #f7f8fa);
  --host-bg-2:        var(--color-background-tertiary,  #eef0f3);
  --host-fg-0:        var(--color-text-primary,         #16181d);
  --host-fg-1:        var(--color-text-secondary,       #5c636e);
  --host-fg-2:        var(--color-text-tertiary,        #8b929d);
  --host-line:        var(--color-border-primary,       #e3e6ea);
  --host-line-strong: var(--color-border-secondary,     #cfd4da);
  --host-ok:          var(--color-text-success,         #0f7b4f);
  --host-warn:        var(--color-text-warning,         #8a5a00);
  --host-err:         var(--color-text-danger,          #b42318);
  --host-accent:      var(--color-accent,               #3567e8);
  --host-font:        var(--font-sans, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif);

  /* ---------- 2.2.2 语义层：表面 / 线 / 文本 ---------- */
  --surface-0: var(--host-bg-0);          /* 页面底 */
  --surface-1: var(--host-bg-1);          /* 卡片 */
  --surface-2: var(--host-bg-2);          /* 卡片内嵌块 / hover */
  --surface-3: #e5e8ed;                   /* 派生：按下态 / 进度槽 */
  --line:        var(--host-line);
  --line-strong: var(--host-line-strong);
  --line-subtle: #eceef1;                 /* 派生：组内分隔 */
  --fg:        var(--host-fg-0);
  --fg-muted:  var(--host-fg-1);
  --fg-subtle: var(--host-fg-2);

  /* ---------- 2.2.3 墨色主按钮 ---------- */
  --ink:        #16181d;
  --ink-fg:     #ffffff;
  --ink-hover:  #2a2e35;

  /* ---------- 2.2.4 强调色（仅焦点 / 选中描边 / 链接） ---------- */
  --accent:      var(--host-accent);
  --accent-fg:   #ffffff;
  --accent-weak: rgba(53, 103, 232, .12);
  --accent-line: rgba(53, 103, 232, .35);

  /* ---------- 2.2.5 语义色：text=文字 / dot=状态点 / weak=底 / line=描边 ---------- */
  --ok:        var(--host-ok);
  --ok-dot:    #22a06b;
  --ok-weak:   rgba(34, 160, 107, .12);
  --ok-line:   rgba(34, 160, 107, .35);

  --warn:      var(--host-warn);
  --warn-dot:  #d99a1c;
  --warn-weak: rgba(217, 154, 28, .14);
  --warn-line: rgba(217, 154, 28, .40);

  --err:       var(--host-err);
  --err-dot:   #e5484d;
  --err-weak:  rgba(229, 72, 77, .12);
  --err-line:  rgba(229, 72, 77, .35);

  /* ---------- 2.2.6 叠加层 / 阴影 ---------- */
  --overlay-hover:  rgba(22, 24, 29, .04);
  --overlay-active: rgba(22, 24, 29, .08);
  --overlay-scrim:  rgba(22, 24, 29, .32);
  --shadow-pop: 0 1px 2px rgba(16, 18, 23, .06), 0 10px 28px -8px rgba(16, 18, 23, .18);
  --shadow-toast: 0 1px 2px rgba(16, 18, 23, .08), 0 6px 18px -6px rgba(16, 18, 23, .22);

  /* ---------- 2.2.7 字体 / 字号 ---------- */
  --font-sans: var(--host-font);
  --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace;
  --text-2xs: 10px;
  --text-xs:  11px;
  --text-sm:  12px;
  --text-md:  13px;
  --text-lg:  15px;
  --text-xl:  18px;
  --text-2xl: 22px;
  --lh-tight: 1.2;
  --lh-base:  1.45;
  --lh-loose: 1.6;

  /* ---------- 2.2.8 间距 / 圆角 / 尺寸 ---------- */
  --sp-1: 2px;  --sp-2: 4px;  --sp-3: 6px;  --sp-4: 8px;
  --sp-5: 10px; --sp-6: 12px; --sp-7: 16px; --sp-8: 20px; --sp-9: 24px;
  --r-xs: 4px; --r-sm: 6px; --r-md: 8px; --r-lg: 10px; --r-full: 999px;

  --topbar-h: 40px;
  --tabbar-h: 34px;
  --page-pad: 12px;
  --card-pad: 10px;
  --gap:      8px;
  --ctrl-h:   30px;   /* 输入框 */
  --btn-h:    28px;
  --btn-h-sm: 24px;
  --btn-h-xs: 22px;

  /* ---------- 2.2.9 动效 ---------- */
  --dur-1: 120ms;
  --dur-2: 180ms;
  --dur-3: 260ms;
  --ease: cubic-bezier(.2, .8, .2, 1);
}
```

### 2.3 Dark 主题 Token（可直接复制）

```css
html[data-theme="dark"] {
  color-scheme: dark;

  --host-bg-0:        var(--color-background-primary,   #141517);
  --host-bg-1:        var(--color-background-secondary, #1b1d20);
  --host-bg-2:        var(--color-background-tertiary,  #222528);
  --host-fg-0:        var(--color-text-primary,         #eceef1);
  --host-fg-1:        var(--color-text-secondary,       #a2a9b3);
  --host-fg-2:        var(--color-text-tertiary,        #767d88);
  --host-line:        var(--color-border-primary,       #2c3035);
  --host-line-strong: var(--color-border-secondary,     #3b4046);
  --host-ok:          var(--color-text-success,         #4cc38a);
  --host-warn:        var(--color-text-warning,         #e8b339);
  --host-err:         var(--color-text-danger,          #f87171);
  --host-accent:      var(--color-accent,               #5b8cff);

  --surface-0: var(--host-bg-0);
  --surface-1: var(--host-bg-1);
  --surface-2: var(--host-bg-2);
  --surface-3: #2b2f33;
  --line:        var(--host-line);
  --line-strong: var(--host-line-strong);
  --line-subtle: #232629;
  --fg:        var(--host-fg-0);
  --fg-muted:  var(--host-fg-1);
  --fg-subtle: var(--host-fg-2);

  --ink:       #eceef1;
  --ink-fg:    #141517;
  --ink-hover: #ffffff;

  --accent:      var(--host-accent);
  --accent-fg:   #0d1117;
  --accent-weak: rgba(91, 140, 255, .16);
  --accent-line: rgba(91, 140, 255, .40);

  --ok:        var(--host-ok);
  --ok-dot:    #34d399;
  --ok-weak:   rgba(52, 211, 153, .14);
  --ok-line:   rgba(52, 211, 153, .35);

  --warn:      var(--host-warn);
  --warn-dot:  #f5b83d;
  --warn-weak: rgba(245, 184, 61, .14);
  --warn-line: rgba(245, 184, 61, .35);

  --err:       var(--host-err);
  --err-dot:   #f87171;
  --err-weak:  rgba(248, 113, 113, .14);
  --err-line:  rgba(248, 113, 113, .35);

  --overlay-hover:  rgba(255, 255, 255, .05);
  --overlay-active: rgba(255, 255, 255, .09);
  --overlay-scrim:  rgba(0, 0, 0, .50);
  --shadow-pop:   0 1px 2px rgba(0, 0, 0, .50), 0 12px 32px -8px rgba(0, 0, 0, .65);
  --shadow-toast: 0 1px 2px rgba(0, 0, 0, .50), 0 8px 22px -8px rgba(0, 0, 0, .70);
}
```

### 2.4 宿主变量 fallback 的三条硬规则

1. **只写 `var(--host-var, fallback)` 一层**。宿主注入 `--color-background-primary` 时自动跟随；未注入时落到规范色。
2. **派生 token（`--surface-3` / `--line-subtle` / `*-weak` / `*-line` / `--overlay-*`）写死规范值，不跟随宿主**。原因见规则 3。
3. **禁止用「同一属性写两遍」做 fallback**：

   ```css
   /* ✗ 错误：自定义属性不会回退，后一条若不被支持会让 var() 整体失效 */
   --surface-3: #e5e8ed;
   --surface-3: color-mix(in srgb, var(--surface-2) 70%, var(--line) 30%);
   ```

   自定义属性的无效值在「计算值阶段」才判定，**不会**回退到前一条声明，只会让所有使用它的声明一起失效。

4. **可选增强**：若希望派生 token 也跟随宿主，在 `applyHostContext()` 之后追加：

   ```js
   function syncDerivedTokens() {
     var el = document.documentElement;
     var line = getComputedStyle(el).getPropertyValue('--line').trim();
     if (!line) return;
     el.style.setProperty('--surface-3',   'color-mix(in srgb, var(--surface-2) 70%, ' + line + ' 30%)');
     el.style.setProperty('--line-subtle', 'color-mix(in srgb, ' + line + ' 55%, transparent)');
   }
   ```

   （Antigravity 为 Chromium 内核，`color-mix` 可用；失败时保留 CSS 里的写死值，不影响可读性。）

### 2.5 对比度底线

| 组合 | 目标 |
|---|---|
| `--fg` on `--surface-0/1/2` | ≥ 12:1 |
| `--fg-muted` on `--surface-0/1` | ≥ 5:1 |
| `--fg-subtle` on `--surface-0/1` | ≥ 3.2:1（仅用于次要标注，不承载唯一信息） |
| 语义色文字 on 对应 `*-weak` | ≥ 4.5:1 |

---

## 3. 排版 / 间距 / 圆角 / 动效 / 层级

### 3.1 排版

| 角色 | 字号 | 字重 | 行高 | 备注 |
|---|---|---|---|---|
| 页面大数字（额度、消耗） | `--text-xl` / `--text-2xl` | 600 | 1.1 | `tabular-nums`，`letter-spacing:-.01em` |
| 顶栏标题 `.brand` | `--text-md` | 600 | 1 | `letter-spacing:-.01em` |
| 卡片标题 `.card-title` | `--text-xs` | 600 | 1.2 | `letter-spacing:.04em`，色 `--fg-muted`，**不加大写转换**（中文无意义） |
| 正文 / 表单值 | `--text-md` | 400 | 1.45 | |
| 标签 / 元信息 / hint | `--text-xs` | 400–500 | 1.5 | 色 `--fg-muted` / `--fg-subtle` |
| 等宽（id / 路径 / 版本 / 耗时 / 数字） | `--text-xs` | 400–600 | 1.4 | `--font-mono` + `tabular-nums` |

```css
.num { font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1; }
.mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
```

### 3.2 间距与密度

- 页面内边距：320px → `12px`；≥480px → `16px`；≥720px → `20px`。
- 卡片内边距：窄屏 `10px`，≥480px `12px`；卡片之间 `--gap: 8px`。
- 表单字段纵向节奏：`.field` 内部 `gap: 5px`，字段之间 `gap: 10px`。
- 目标行高密度：列表行 28–34px；按钮 28px；输入 30px；Tab 34px。

### 3.3 圆角

| 元素 | 半径 |
|---|---|
| tag / kbd / 小按钮(xs) | `--r-xs` 4px |
| 按钮 / 输入 / seg-item | `--r-sm` 6px |
| seg 容器 / popover / toast | `--r-md` 8px |
| 卡片 / 浮层大块 | `--r-lg` 10px |
| 胶囊 / 徽标 / 状态点 | `--r-full` |

### 3.4 动效

```css
* { transition-timing-function: var(--ease); }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .001ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; }
}
```

| 场景 | 时长 |
|---|---|
| hover / focus / 颜色切换 | `--dur-1` 120ms |
| 开关滑块 / popover 展开 / tab 指示条 | `--dur-2` 180ms |
| 进度条宽度 / 卡片入场 | `--dur-3` 260ms |
| 运行中脉冲 | 1.6s 循环（仅 `.dot--live`） |

### 3.5 层级（z-index）

| 层 | z-index |
|---|---|
| sticky topbar | 30 |
| sticky tabbar | 29 |
| sticky 页面操作条 | 20 |
| popover / combo | 40 |
| toast | 50 |

---

## 4. 全局布局骨架与自适应规则

### 4.1 骨架 HTML

```html
<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Antigravity Connect MultiModel</title>
<style>/* §2 tokens + §5 components + §6-10 pages */</style>
</head>
<body>
<div class="app">

  <!-- 顶栏：品牌 + 连接状态 + 全局动作 -->
  <header class="topbar">
    <span class="brand">
      <svg class="brand-mark" viewBox="0 0 16 16" aria-hidden="true"><!-- 14px 线性 logo，currentColor --></svg>
      MultiModel
    </span>
    <span class="conn" id="conn" role="status" aria-live="polite">
      <span class="dot dot--warn"></span><span class="conn-text">连接中</span>
    </span>
    <span class="sp"></span>
    <button class="btn btn--ghost btn--icon" id="globalRefreshBtn" title="刷新全部数据" aria-label="刷新全部数据">
      <svg viewBox="0 0 16 16" class="ico"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M13.5 2.5v3h-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
  </header>

  <!-- 分段 Tab 导航 -->
  <nav class="tabbar" role="tablist" aria-label="面板分区">
    <button class="tab" role="tab" id="tab-dispatch" aria-controls="page-dispatch" aria-selected="true" data-page="dispatch">
      <span class="t-full">派单</span><span class="t-short">派单</span>
    </button>
    <button class="tab" role="tab" id="tab-tasks" aria-controls="page-tasks" aria-selected="false" data-page="tasks">
      <span class="t-full">实时任务</span><span class="t-short">任务</span>
      <span class="tab-badge tab-badge--live" id="runningBadge" hidden><span class="dot dot--live"></span><span class="num" id="runningCount">0</span></span>
    </button>
    <button class="tab" role="tab" id="tab-quota" aria-controls="page-quota" aria-selected="false" data-page="quota">
      <span class="t-full">额度与消耗</span><span class="t-short">额度</span>
    </button>
    <button class="tab" role="tab" id="tab-models" aria-controls="page-models" aria-selected="false" data-page="models">
      <span class="t-full">模型与账号</span><span class="t-short">模型</span>
    </button>
    <button class="tab" role="tab" id="tab-connectors" aria-controls="page-connectors" aria-selected="false" data-page="connectors">
      <span class="t-full">连接器</span><span class="t-short">连接器</span>
      <span class="tab-badge" id="connBadge" hidden>2</span>
    </button>
  </nav>

  <!-- 页面容器 -->
  <main class="pages">
    <section class="page is-active" id="page-dispatch" role="tabpanel" aria-labelledby="tab-dispatch" data-page="dispatch">…</section>
    <section class="page" id="page-tasks" role="tabpanel" aria-labelledby="tab-tasks" data-page="tasks" hidden>…</section>
    <section class="page" id="page-quota" role="tabpanel" aria-labelledby="tab-quota" data-page="quota" hidden>…</section>
    <section class="page" id="page-models" role="tabpanel" aria-labelledby="tab-models" data-page="models" hidden>…</section>
    <section class="page" id="page-connectors" role="tabpanel" aria-labelledby="tab-connectors" data-page="connectors" hidden>…</section>
  </main>

  <div class="toasts" id="toasts" aria-live="polite"></div>
</div>
<script>/* 现有 RPC 层保留，见 §11 */</script>
</body>
</html>
```

### 4.2 骨架 CSS

```css
*, *::before, *::after { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; }

.app {
  display: flex; flex-direction: column; min-height: 100vh;
  background: var(--surface-0); color: var(--fg);
  font: 400 var(--text-md)/var(--lh-base) var(--font-sans);
  -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;
}
.sp { flex: 1; }

.topbar {
  position: sticky; top: 0; z-index: 30;
  display: flex; align-items: center; gap: var(--sp-4);
  height: var(--topbar-h); padding: 0 var(--page-pad);
  background: var(--surface-0); border-bottom: 1px solid var(--line);
}
.brand { display: inline-flex; align-items: center; gap: var(--sp-3); font: 600 var(--text-md)/1 var(--font-sans); letter-spacing: -.01em; }
.brand-mark { width: 14px; height: 14px; color: var(--fg); flex: none; }
.conn { display: inline-flex; align-items: center; gap: var(--sp-2); font-size: var(--text-xs); color: var(--fg-muted); }
.ico { width: 14px; height: 14px; flex: none; }

.tabbar {
  position: sticky; top: var(--topbar-h); z-index: 29;
  display: flex; align-items: stretch; gap: 0;
  padding: 0 var(--sp-2);
  background: var(--surface-0); border-bottom: 1px solid var(--line);
  overflow-x: auto; overscroll-behavior-x: contain;
  scroll-snap-type: x proximity; scrollbar-width: none;
}
.tabbar::-webkit-scrollbar { display: none; }

.tab {
  position: relative; flex: 1 0 auto;
  display: inline-flex; align-items: center; justify-content: center; gap: var(--sp-2);
  height: var(--tabbar-h); padding: 0 var(--sp-5);
  border: 0; background: transparent; color: var(--fg-muted);
  font: 500 var(--text-sm)/1 var(--font-sans); white-space: nowrap;
  cursor: pointer; scroll-snap-align: start;
  transition: color var(--dur-1) var(--ease);
}
.tab:hover { color: var(--fg); }
.tab:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: var(--r-sm); }
.tab[aria-selected="true"] { color: var(--fg); }
.tab[aria-selected="true"]::after {
  content: ""; position: absolute; left: var(--sp-4); right: var(--sp-4); bottom: -1px;
  height: 2px; border-radius: 2px 2px 0 0; background: var(--fg);
  transition: opacity var(--dur-2) var(--ease);
}
.tab .t-short { display: none; }

.tab-badge {
  display: inline-flex; align-items: center; justify-content: center; gap: 3px;
  min-width: 16px; height: 16px; padding: 0 4px;
  border-radius: var(--r-full); background: var(--surface-2); color: var(--fg-muted);
  font: 600 var(--text-2xs)/1 var(--font-mono); font-variant-numeric: tabular-nums;
}
.tab-badge--live { background: var(--ok-weak); color: var(--ok); }

.pages { flex: 1; }
.page { padding: var(--page-pad) var(--page-pad) var(--sp-9); }
.page[hidden] { display: none; }
.page > .card + .card { margin-top: var(--gap); }
```

### 4.3 自适应规则（320px 基线）

| 断点 | 规则 |
|---|---|
| **320–359px（最窄基线）** | `--page-pad: 10px`；Tab 用短标签（`.t-full` 隐藏、`.t-short` 显示）、`padding: 0 8px`、整条可横向滑动；`.pool-grid` 两列（min 132px）；`.param-grid` 单列；`.actionbar` 纵向堆叠、按钮 100% 宽；表格切 `.table--stack`；隐藏 `.hide-narrow`（如「位置」「包名」等次要列）；`.seg` 横向滑动不换行。 |
| **360–479px** | Tab 恢复全标签；`.pool-grid` 两列（min 150px）；`.actionbar` 横向，主按钮 `flex:1`。 |
| **≥480px** | `--page-pad: 16px`；卡片内边距 `12px`；`.pool-grid` min 180px（2–3 列）；`.param-grid` 两列。 |
| **≥720px（全页视图）** | `.page { max-width: 760px; margin: 0 auto; }`；顶栏与 Tab 栏内容同样居中（`max-width: 760px`）；`.pool-grid` min 200px。 |
| **≥960px（宽屏全页）** | 派单页两栏：`grid-template-columns: minmax(0,1.15fr) minmax(0,.85fr)`，右栏 sticky（`top: calc(var(--topbar-h) + var(--tabbar-h) + 12px)`）放「派单摘要 + 提示词预览」。 |

```css
@media (max-width: 359px) {
  :root { --page-pad: 10px; --card-pad: 10px; }
  .tab { padding: 0 var(--sp-4); }
  .tab .t-full { display: none; }
  .tab .t-short { display: inline; }
  .hide-narrow { display: none !important; }
}
@media (min-width: 480px) {
  :root { --page-pad: 16px; --card-pad: 12px; }
}
@media (min-width: 720px) {
  :root { --page-pad: 20px; }
  /* 全页视图：仅页面内容居中；顶栏与 Tab 栏保持贴边满宽 */
  .page { max-width: 760px; margin: 0 auto; }
}
@media (min-width: 960px) {
  .page { max-width: 1040px; }
  .page--dispatch { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, .85fr); gap: var(--sp-6); align-items: start; }
  .page--dispatch > .col-side { position: sticky; top: calc(var(--topbar-h) + var(--tabbar-h) + var(--sp-6)); }
}
```

### 4.4 320px 视觉线框（派单页）

```
┌──────────────────────────────┐ 320
│ ◆ MultiModel   ● 已连接    ⟳ │ 40  topbar
├──────────────────────────────┤
│ 派单  任务•2  额度  模型  连接 │ 34  tabbar（可横滑）
├──────────────────────────────┤
│ ┌ 通道与模型 ────── 同步 刷新 ┐│
│ │ 通道                        ││
│ │ [WorkBuddy][千问][Trae][豆包]││  seg 横滑
│ │ 模型                        ││
│ │ [hy4flash-free  免费 x0  ▾] ││  combo
│ │ 上下文窗口      思考强度     ││
│ │ [200k][400k][1M] [low][high]││  seg ×2（各自横滑）
│ │ 本次生效：1,000,000 · high  ││
│ └────────────────────────────┘│
│ ┌ 目录与任务 ────────────────┐│
│ │ 项目目录 [E:\projects\…   ] ││
│ │ 任务单   [                ] ││
│ │          [                ] ││
│ │ ▸ 更多选项（会话/超时/开关）││
│ └────────────────────────────┘│
│ ┌────────────────────────────┐│
│ │ [      派单到对话      ]   ││  sticky actionbar
│ │ [      在面板直接执行   ]   ││
│ └────────────────────────────┘│
└──────────────────────────────┘
```

---

## 5. 基础组件规范

### 5.1 按钮 `.btn`

变体：`--primary`（墨色，唯一）、`--ghost`（无边框）、`--danger`（红字）、默认（描边）。
尺寸：`--lg` 32px / 默认 28px / `--sm` 24px / `--xs` 22px；`--block` 100% 宽；`--icon` 正方形。

```css
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--sp-3);
  height: var(--btn-h); padding: 0 var(--sp-5);
  border: 1px solid var(--line); border-radius: var(--r-sm);
  background: var(--surface-0); color: var(--fg);
  font: 500 var(--text-sm)/1 var(--font-sans); white-space: nowrap; cursor: pointer;
  transition: background var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease),
              color var(--dur-1) var(--ease), opacity var(--dur-1) var(--ease);
}
.btn:hover:not(:disabled)  { background: var(--surface-2); border-color: var(--line-strong); }
.btn:active:not(:disabled) { background: var(--surface-3); }
.btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.btn:disabled { opacity: .45; cursor: not-allowed; }

.btn--primary { background: var(--ink); border-color: var(--ink); color: var(--ink-fg); font-weight: 600; }
.btn--primary:hover:not(:disabled)  { background: var(--ink-hover); border-color: var(--ink-hover); }
.btn--primary:active:not(:disabled) { background: var(--ink); }

.btn--ghost { background: transparent; border-color: transparent; color: var(--fg-muted); }
.btn--ghost:hover:not(:disabled) { background: var(--overlay-hover); border-color: transparent; color: var(--fg); }

.btn--danger { color: var(--err); }
.btn--danger:hover:not(:disabled) { background: var(--err-weak); border-color: var(--err-line); }

.btn--lg { height: 32px; padding: 0 var(--sp-7); font-size: var(--text-md); }
.btn--sm { height: var(--btn-h-sm); padding: 0 var(--sp-4); }
.btn--xs { height: var(--btn-h-xs); padding: 0 var(--sp-3); font-size: var(--text-xs); border-radius: var(--r-xs); }
.btn--block { width: 100%; }
.btn--icon { width: var(--btn-h); padding: 0; }
.btn[aria-busy="true"] { pointer-events: none; opacity: .7; }
.btn[aria-busy="true"] .ico { animation: spin 900ms linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
```

> 现有 `button.small` / `button.primary` / `filter: brightness()` 全部废弃（`filter` 会污染子元素文字颜色）。

### 5.2 标签 / 徽标 `.tag`

```css
.tag {
  display: inline-flex; align-items: center; gap: 3px;
  height: 18px; padding: 0 var(--sp-3);
  border: 1px solid var(--line); border-radius: var(--r-xs);
  background: var(--surface-2); color: var(--fg-muted);
  font: 500 var(--text-xs)/1 var(--font-sans); white-space: nowrap;
}
.tag--mono  { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.tag--ghost { background: transparent; }
.tag--ok    { color: var(--ok);   background: var(--ok-weak);   border-color: var(--ok-line); }
.tag--warn  { color: var(--warn); background: var(--warn-weak); border-color: var(--warn-line); }
.tag--err   { color: var(--err);  background: var(--err-weak);  border-color: var(--err-line); }
.tag--accent{ color: var(--accent); background: var(--accent-weak); border-color: var(--accent-line); }
.tag--delta { font-family: var(--font-mono); font-variant-numeric: tabular-nums; color: var(--fg); background: var(--surface-2); border-color: var(--line-strong); }
```

用法约定：
- 「免费 / 0 倍率」→ `.tag--ok`；「倍率 x2.4」→ `.tag--mono`；「可更新」→ `.tag--warn`；「未安装 / 失败」→ `.tag--err`。
- 「实时·桌面 / 实时·直连 / 本地」→ `.tag--ok` / `.tag--accent` / `.tag`（默认）。
- 消耗 delta → `.tag--delta`，格式 `-146.5`（负号表示消耗），无数据时显示 `—` 且 `.tag--ghost`。

### 5.3 状态点 `.dot`

```css
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--fg-subtle); flex: none; }
.dot--ok   { background: var(--ok-dot); }
.dot--warn { background: var(--warn-dot); }
.dot--err  { background: var(--err-dot); }
.dot--live { background: var(--ok-dot); animation: dot-pulse 1.6s var(--ease) infinite; }
@keyframes dot-pulse {
  0%   { box-shadow: 0 0 0 0 rgba(34, 160, 107, .45); }
  70%  { box-shadow: 0 0 0 6px rgba(34, 160, 107, 0); }
  100% { box-shadow: 0 0 0 0 rgba(34, 160, 107, 0); }
}
html[data-theme="dark"] .dot--live { animation-name: dot-pulse-dark; }
@keyframes dot-pulse-dark {
  0%   { box-shadow: 0 0 0 0 rgba(52, 211, 153, .45); }
  70%  { box-shadow: 0 0 0 6px rgba(52, 211, 153, 0); }
  100% { box-shadow: 0 0 0 0 rgba(52, 211, 153, 0); }
}
```

### 5.4 分段控件 `.seg`（通道 / 参数胶囊）

```css
.seg {
  display: flex; gap: 2px; padding: 2px;
  border: 1px solid var(--line); border-radius: var(--r-md); background: var(--surface-2);
  overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: none;
}
.seg::-webkit-scrollbar { display: none; }
.seg-item {
  flex: 1 0 auto; display: inline-flex; align-items: center; justify-content: center; gap: var(--sp-2);
  height: 26px; padding: 0 var(--sp-5);
  border: 0; border-radius: var(--r-sm); background: transparent; color: var(--fg-muted);
  font: 500 var(--text-sm)/1 var(--font-sans); white-space: nowrap; cursor: pointer;
  transition: background var(--dur-1) var(--ease), color var(--dur-1) var(--ease), box-shadow var(--dur-1) var(--ease);
}
.seg-item:hover { color: var(--fg); }
.seg-item:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.seg-item[aria-checked="true"], .seg-item[aria-pressed="true"] {
  background: var(--surface-0); color: var(--fg);
  box-shadow: 0 0 0 1px var(--line), 0 1px 2px rgba(16, 18, 23, .08);
}
.seg-item:disabled { opacity: .4; cursor: not-allowed; }
.seg-meta { font: 500 var(--text-2xs)/1 var(--font-mono); color: var(--fg-subtle); font-variant-numeric: tabular-nums; }
.seg--compact .seg-item { height: 24px; padding: 0 var(--sp-4); font-size: var(--text-xs); }
```

> 选中态用「表面抬升 + 1px 描边」，**不用**实心强调色（避免高饱和色块）。

HTML：

```html
<div class="seg" role="radiogroup" aria-label="通道" id="routeSeg">
  <button class="seg-item" role="radio" aria-checked="true"  data-route="workbuddy"><span class="dot dot--ok"></span>WorkBuddy<span class="seg-meta">12</span></button>
  <button class="seg-item" role="radio" aria-checked="false" data-route="qwenwork"><span class="dot dot--ok"></span>千问<span class="seg-meta">15</span></button>
  <button class="seg-item" role="radio" aria-checked="false" data-route="trae"><span class="dot dot--warn"></span>Trae<span class="seg-meta">8</span></button>
  <button class="seg-item" role="radio" aria-checked="false" data-route="doubao"><span class="dot dot--ok"></span>豆包<span class="seg-meta">5</span></button>
  <button class="seg-item" role="radio" aria-checked="false" data-route="apikey" title="官方付费通道"><span class="dot"></span>API Key</button>
  <button class="seg-item" role="radio" aria-checked="false" data-route="account" title="官方付费通道"><span class="dot"></span>账号</button>
</div>
```

`seg-meta` = 该通道启用模型数；`.dot` 颜色 = 通道健康度（额度可用=ok，额度告急/未登录=warn，查询失败=err，未知=默认灰）。

### 5.5 模型下拉 `.combo`（替代原生 `<select>`）

```css
.combo { position: relative; }
.combo-trigger {
  width: 100%; display: flex; align-items: center; gap: var(--sp-3);
  height: var(--ctrl-h); padding: 0 var(--sp-4) 0 var(--sp-5);
  border: 1px solid var(--line); border-radius: var(--r-sm);
  background: var(--surface-0); color: var(--fg); text-align: left; cursor: pointer;
  transition: border-color var(--dur-1) var(--ease), box-shadow var(--dur-1) var(--ease);
}
.combo-trigger:hover { border-color: var(--line-strong); }
.combo-trigger[aria-expanded="true"] { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-weak); }
.combo-trigger:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.combo-value { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
               font: 500 var(--text-xs)/1 var(--font-mono); }
.combo-caret { width: 12px; height: 12px; color: var(--fg-subtle); flex: none; }

.combo-pop {
  position: absolute; z-index: 40; top: calc(100% + 4px); left: 0; right: 0;
  max-height: 280px; overflow: auto; padding: var(--sp-2);
  border: 1px solid var(--line); border-radius: var(--r-md);
  background: var(--surface-0); box-shadow: var(--shadow-pop);
}
.combo-search { position: sticky; top: 0; z-index: 1; padding: 2px 2px var(--sp-2); background: var(--surface-0); }
.combo-group { padding: var(--sp-3) var(--sp-4) var(--sp-1); font: 600 var(--text-2xs)/1 var(--font-sans);
               letter-spacing: .04em; color: var(--fg-subtle); }
.combo-opt { display: flex; align-items: center; gap: var(--sp-4); padding: var(--sp-3) var(--sp-4);
             border-radius: var(--r-sm); cursor: pointer; }
.combo-opt:hover, .combo-opt.is-cursor { background: var(--surface-2); }
.combo-opt[aria-selected="true"] { background: var(--accent-weak); }
.combo-opt .mid { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
                  font: 500 var(--text-xs)/1.3 var(--font-mono); color: var(--fg); }
.combo-opt .mname { color: var(--fg-muted); font-size: var(--text-xs); white-space: nowrap;
                    overflow: hidden; text-overflow: ellipsis; max-width: 40%; }
.combo-opt .mmeta { display: flex; gap: var(--sp-1); flex: none; }
.combo-empty { padding: var(--sp-5); text-align: center; font-size: var(--text-xs); color: var(--fg-subtle); }
```

HTML：

```html
<div class="combo" id="modelCombo">
  <button class="combo-trigger" type="button" aria-haspopup="listbox" aria-expanded="false" aria-controls="modelListbox">
    <span class="combo-value">hy4flash-free</span>
    <span class="tag tag--ok">免费</span>
    <span class="tag tag--mono">1M</span>
    <svg class="combo-caret" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>
  <div class="combo-pop" id="modelListbox" role="listbox" hidden>
    <div class="combo-search"><input class="input input--sm input--mono" id="modelSearch" placeholder="搜索模型 id / 名称…" autocomplete="off"></div>
    <div class="combo-group">免费 · 0 倍率</div>
    <div class="combo-opt" role="option" aria-selected="true" data-id="hy4flash-free">
      <span class="mid">hy4flash-free</span><span class="mname">Hunyuan 4 Flash</span>
      <span class="mmeta"><span class="tag tag--ok">免费</span><span class="tag tag--mono">1M</span></span>
    </div>
    <div class="combo-group">按倍率计费</div>
    <div class="combo-opt" role="option" aria-selected="false" data-id="kimi-k3.1-pro">
      <span class="mid">kimi-k3.1-pro</span><span class="mname">Kimi-K3.1-Pro</span>
      <span class="mmeta"><span class="tag tag--mono">x2.4</span><span class="tag tag--mono">1M</span></span>
    </div>
    <div class="combo-empty" hidden>无匹配模型</div>
  </div>
</div>
```

交互细节：
- 触发器右侧 tag 顺序固定：`免费/倍率` → `上下文` →（有折扣时）`折后 x`。
- 打开时焦点进入搜索框；`↑/↓` 移动 `.is-cursor`，`Enter` 选中，`Esc` 关闭并把焦点还给触发器；点击外部关闭。
- 分组：先「免费 · 0 倍率」，再「按倍率计费」（按倍率升序）；无倍率的模型归入「倍率未知」。
- 选中后立刻刷新参数胶囊与提示行，并 `scheduleSavePrefs()`（沿用现有 500ms 防抖）。

### 5.6 输入 / 文本域 / 字段

```css
.field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.field-label { display: flex; align-items: center; gap: var(--sp-3);
               font: 500 var(--text-xs)/1.2 var(--font-sans); color: var(--fg-muted); }
.hint { margin: 0; font-size: var(--text-xs); line-height: var(--lh-loose); color: var(--fg-subtle); }
.hint--warn { color: var(--warn); }
.hint--err  { color: var(--err); }

.input, .textarea {
  width: 100%; border: 1px solid var(--line); border-radius: var(--r-sm);
  background: var(--surface-0); color: var(--fg);
  font: 400 var(--text-md)/var(--lh-base) var(--font-sans);
  transition: border-color var(--dur-1) var(--ease), box-shadow var(--dur-1) var(--ease);
}
.input { height: var(--ctrl-h); padding: 0 var(--sp-5); }
.input--sm { height: 26px; padding: 0 var(--sp-4); font-size: var(--text-sm); }
.input--mono { font-family: var(--font-mono); font-size: var(--text-xs); }
.textarea { padding: var(--sp-3) var(--sp-5); min-height: 96px; resize: vertical; }
.input:hover, .textarea:hover { border-color: var(--line-strong); }
.input:focus, .textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-weak); }
.input::placeholder, .textarea::placeholder { color: var(--fg-subtle); }
.input[aria-invalid="true"] { border-color: var(--err-line); }
```

### 5.7 开关 `.switch`

```css
.switch {
  position: relative; width: 28px; height: 16px; flex: none; padding: 0;
  border: 1px solid var(--line-strong); border-radius: var(--r-full);
  background: var(--surface-2); cursor: pointer;
  transition: background var(--dur-1) var(--ease), border-color var(--dur-1) var(--ease);
}
.switch::after {
  content: ""; position: absolute; top: 1px; left: 1px; width: 12px; height: 12px; border-radius: 50%;
  background: var(--fg-subtle);
  transition: transform var(--dur-2) var(--ease), background var(--dur-2) var(--ease);
}
.switch[aria-checked="true"] { background: var(--accent); border-color: var(--accent); }
.switch[aria-checked="true"]::after { transform: translateX(12px); background: #fff; }
.switch:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.switch:disabled { opacity: .4; cursor: not-allowed; }
```

### 5.8 卡片 `.card`

```css
.card { border: 1px solid var(--line); border-radius: var(--r-lg); background: var(--surface-1); }
.card-hd {
  display: flex; align-items: center; gap: var(--sp-4);
  padding: var(--sp-4) var(--card-pad);
  border-bottom: 1px solid var(--line-subtle);
  border-radius: calc(var(--r-lg) - 1px) calc(var(--r-lg) - 1px) 0 0;
}
.card-title { margin: 0; font: 600 var(--text-xs)/1.2 var(--font-sans); letter-spacing: .04em; color: var(--fg-muted); }
.card-bd { padding: var(--card-pad); display: flex; flex-direction: column; gap: var(--sp-5); }
.card-ft { padding: var(--sp-4) var(--card-pad); border-top: 1px solid var(--line-subtle); }
```

> ⚠️ **实现陷阱**：`.card` **不要**写 `overflow: hidden`——会让卡片内的 `position: sticky` 操作条失效。圆角靠首尾子元素自身 `border-radius` 处理。

### 5.9 空状态 / 提示条 / 折叠区

```css
.empty { display: flex; flex-direction: column; align-items: center; gap: var(--sp-3);
         padding: var(--sp-8) var(--sp-5); text-align: center; color: var(--fg-subtle); font-size: var(--text-xs); }
.empty .ico { width: 18px; height: 18px; opacity: .7; }

.callout { display: flex; gap: var(--sp-4); padding: var(--sp-4) var(--sp-5);
           border: 1px solid var(--line); border-radius: var(--r-md); background: var(--surface-2);
           font-size: var(--text-xs); line-height: var(--lh-loose); color: var(--fg-muted); }
.callout--warn { border-color: var(--warn-line); background: var(--warn-weak); color: var(--warn); }
.callout--err  { border-color: var(--err-line);  background: var(--err-weak);  color: var(--err); }
.steps { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: var(--sp-2); }
.steps code { font-family: var(--font-mono); font-size: var(--text-xs); color: var(--fg); }

.disclosure { border-top: 1px solid var(--line-subtle); padding-top: var(--sp-4); }
.disclosure > summary { list-style: none; display: flex; align-items: center; gap: var(--sp-3);
                        font: 500 var(--text-xs)/1 var(--font-sans); color: var(--fg-muted); cursor: pointer; }
.disclosure > summary::-webkit-details-marker { display: none; }
.disclosure > summary::before { content: ""; width: 0; height: 0; border-left: 4px solid currentColor;
                                border-top: 3px solid transparent; border-bottom: 3px solid transparent;
                                transition: transform var(--dur-1) var(--ease); }
.disclosure[open] > summary::before { transform: rotate(90deg); }
```

### 5.10 进度条 `.bar`

```css
.bar { height: 3px; border-radius: var(--r-full); background: var(--surface-3); overflow: hidden; }
.bar > i { display: block; height: 100%; width: 0; border-radius: inherit; background: var(--fg-muted);
           transition: width var(--dur-3) var(--ease); }
.bar--ok   > i { background: var(--ok-dot); }
.bar--warn > i { background: var(--warn-dot); }
.bar--err  > i { background: var(--err-dot); }
.bar--indeterminate > i { width: 35%; animation: bar-slide 1.2s var(--ease) infinite; }
@keyframes bar-slide { from { transform: translateX(-110%); } to { transform: translateX(310%); } }
```

### 5.11 表格 `.table`（含窄屏堆叠）

```css
.table { width: 100%; border-collapse: collapse; font-size: var(--text-xs); }
.table th { padding: var(--sp-3) var(--sp-4); text-align: right; font-weight: 500; color: var(--fg-subtle);
            border-bottom: 1px solid var(--line); white-space: nowrap; }
.table td { padding: var(--sp-3) var(--sp-4); text-align: right; border-bottom: 1px solid var(--line-subtle);
            font-variant-numeric: tabular-nums; }
.table th:first-child, .table td:first-child { text-align: left; }
.table tbody tr:last-child td { border-bottom: 0; }
.table tbody tr:hover { background: var(--overlay-hover); }
.table tfoot td { font-weight: 600; color: var(--fg); border-top: 1px solid var(--line); border-bottom: 0; }
.table .ch { display: inline-flex; align-items: center; gap: var(--sp-3); }

@media (max-width: 359px) {
  .table--stack thead { display: none; }
  .table--stack, .table--stack tbody, .table--stack tfoot { display: block; }
  .table--stack tr { display: block; padding: var(--sp-4) 0; border-bottom: 1px solid var(--line-subtle); }
  .table--stack td { display: flex; justify-content: space-between; gap: var(--sp-5);
                     padding: 2px 0; border-bottom: 0; text-align: right; }
  .table--stack td::before { content: attr(data-label); color: var(--fg-subtle); text-align: left; }
}
```

### 5.12 Toast（替代散落的 `.status`）

```css
.toasts { position: fixed; left: 0; right: 0; bottom: var(--sp-6); z-index: 50;
          display: flex; flex-direction: column; align-items: center; gap: var(--sp-3); pointer-events: none; }
.toast { pointer-events: auto; max-width: min(420px, calc(100vw - 24px));
         display: flex; align-items: center; gap: var(--sp-4);
         padding: var(--sp-4) var(--sp-5); border: 1px solid var(--line); border-radius: var(--r-md);
         background: var(--surface-0); box-shadow: var(--shadow-toast);
         font-size: var(--text-xs); color: var(--fg); animation: toast-in var(--dur-2) var(--ease); }
.toast--ok  { border-color: var(--ok-line); }
.toast--err { border-color: var(--err-line); color: var(--err); }
@keyframes toast-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
```

规则：成功 2.4s 自动消失；错误**不自动消失**，需点 `×` 或下一次操作覆盖；同一时刻最多 2 条（超出顶掉最旧）。

### 5.13 图标

- 尺寸 12/14/16px，`stroke-width: 1.5`，`stroke: currentColor`，`fill: none`，圆头圆角。
- 只允许这几个：`refresh`、`chevron-down`、`chevron-right`、`search`、`stop`（中止）、`copy`、`external`、`check`、`alert`、`plug`（连接器）、`user`（账号）、`folder`（目录）、`clock`（耗时）。
- 禁止 emoji、禁止彩色图标、禁止超过 16px 的插画。

---

## 6. Tab 1 · 派单

### 6.1 目标与信息优先级

1. 选通道 → 2. 选模型 → 3. 确认参数（上下文 / 思考强度）→ 4. 填目录与任务单 → 5. 派单。
页面只有 **一个** primary 按钮（「派单到对话」）。所有次要项折叠。

### 6.2 布局（单列，≥960px 变两列）

```
[卡片 A] 通道与模型          ── 同步 · 刷新
  通道        [seg 胶囊 ×6（横滑）]
  模型        [combo 触发器：id + 免费/x倍率 + ctx]
  参数（两列，窄屏单列）
    上下文窗口 [seg--compact]     思考强度 [seg--compact]
  hint: 本次生效：1,000,000 tokens · 思考 high（桌面当前档位 400k）

[卡片 B] 目录与任务
  项目目录  [input mono]                （右侧内嵌「最近」下拉可选）
  任务单    [textarea 96px]
  ▸ 更多选项  → 续接会话 sessionId / 超时(分钟) / ☑不加契约 ☐仅校验 ☐新建后台对话
  ▸ 派单提示词预览（mono pre）

[sticky 操作条]
  [派单到对话]（primary）  [在面板直接执行]（默认）   状态文字右侧
```

### 6.3 HTML 骨架

```html
<section class="page page--dispatch is-active" id="page-dispatch" role="tabpanel" aria-labelledby="tab-dispatch" data-page="dispatch">
  <div class="col-main">

    <div class="card">
      <div class="card-hd">
        <h2 class="card-title">通道与模型</h2>
        <span class="sp"></span>
        <button class="btn btn--ghost btn--xs" id="syncBtn" title="从 DSH 桌面配置同步并发现新通道">同步</button>
        <button class="btn btn--ghost btn--xs" id="refreshBtn" title="重新读取本地 routes/*.yml">刷新</button>
      </div>
      <div class="card-bd">
        <div class="field">
          <div class="field-label">通道<span class="sp"></span><span class="hint" id="routeHint"></span></div>
          <div class="seg" role="radiogroup" aria-label="通道" id="routeSeg"><!-- §5.4 --></div>
        </div>

        <div class="field">
          <label class="field-label" for="modelTrigger">模型</label>
          <div class="combo" id="modelCombo"><!-- §5.5 --></div>
        </div>

        <div class="param-grid">
          <div class="field">
            <div class="field-label">上下文窗口</div>
            <div class="seg seg--compact" role="radiogroup" aria-label="上下文窗口" id="ctxSeg"></div>
          </div>
          <div class="field">
            <div class="field-label">思考强度</div>
            <div class="seg seg--compact" role="radiogroup" aria-label="思考强度" id="effortSeg"></div>
          </div>
        </div>

        <p class="hint" id="paramHint">本次派单生效：1,000,000 tokens · 思考 high</p>
      </div>
    </div>

    <div class="card">
      <div class="card-hd"><h2 class="card-title">目录与任务</h2></div>
      <div class="card-bd">
        <div class="field">
          <label class="field-label" for="workdir">项目目录</label>
          <input class="input input--mono" id="workdir" type="text" placeholder="E:\projects\my-app" autocomplete="off" spellcheck="false">
        </div>
        <div class="field">
          <label class="field-label" for="task">任务单<span class="sp"></span><span class="hint" id="taskCount">0 字</span></label>
          <textarea class="textarea" id="task" placeholder="目标、允许修改的文件、验收标准…"></textarea>
        </div>

        <details class="disclosure" id="moreOpts">
          <summary>更多选项</summary>
          <div class="opt-grid">
            <div class="field">
              <label class="field-label" for="session">续接会话 sessionId</label>
              <input class="input input--mono" id="session" type="text" placeholder="session-… 返工时填上次的" autocomplete="off">
            </div>
            <div class="field">
              <label class="field-label" for="timeout">超时（分钟）</label>
              <input class="input num" id="timeout" type="number" min="1" max="120" value="10">
            </div>
            <div class="checks">
              <label class="check"><input type="checkbox" id="noContract"><span>不加契约</span></label>
              <label class="check"><input type="checkbox" id="dryRun"><span>仅校验 dryRun</span></label>
              <label class="check" id="newConvWrap"><input type="checkbox" id="newConv"><span>新建后台对话</span></label>
            </div>
          </div>
        </details>
      </div>

      <div class="actionbar">
        <button class="btn btn--primary" id="sendBtn">派单到对话</button>
        <button class="btn" id="runBtn">在面板直接执行</button>
        <span class="sp"></span>
        <span class="hint" id="surfaceHint"></span>
      </div>
    </div>
  </div>

  <div class="col-side">
    <div class="card">
      <div class="card-hd"><h2 class="card-title">派单摘要</h2><span class="sp"></span><span class="tag tag--mono" id="sumRoute">workbuddy</span></div>
      <div class="card-bd">
        <dl class="kv">
          <div><dt>模型</dt><dd class="mono" id="sumModel">hy4flash-free</dd></div>
          <div><dt>倍率</dt><dd class="num" id="sumMult">x0 · 免费</dd></div>
          <div><dt>上下文</dt><dd class="num" id="sumCtx">1,000,000</dd></div>
          <div><dt>思考</dt><dd class="mono" id="sumEffort">high</dd></div>
          <div><dt>超时</dt><dd class="num" id="sumTimeout">10 分钟</dd></div>
        </dl>
        <details class="disclosure">
          <summary>派单提示词预览</summary>
          <pre class="code" id="promptPreview"></pre>
        </details>
      </div>
    </div>
  </div>
</section>
```

### 6.4 关键 CSS

```css
.param-grid { display: grid; grid-template-columns: 1fr; gap: var(--sp-5); }
@media (min-width: 480px) { .param-grid { grid-template-columns: 1fr 1fr; } }

.opt-grid { display: grid; grid-template-columns: 1fr; gap: var(--sp-5); padding-top: var(--sp-4); }
@media (min-width: 480px) { .opt-grid { grid-template-columns: 1fr 140px; } }
.checks { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: var(--sp-4) var(--sp-6); }
.check { display: inline-flex; align-items: center; gap: var(--sp-3); font-size: var(--text-sm); color: var(--fg); cursor: pointer; }
.check input { width: 14px; height: 14px; margin: 0; accent-color: var(--accent); }

.actionbar {
  position: sticky; bottom: 0; z-index: 20;
  display: flex; align-items: center; gap: var(--sp-4);
  padding: var(--sp-4) var(--card-pad);
  background: var(--surface-1); border-top: 1px solid var(--line);
  border-radius: 0 0 calc(var(--r-lg) - 1px) calc(var(--r-lg) - 1px);
}
.actionbar .btn--primary { flex: 0 0 auto; }
@media (max-width: 399px) {
  .actionbar { flex-direction: column-reverse; align-items: stretch; }
  .actionbar .btn { width: 100%; height: 32px; }
  .actionbar .hint { text-align: center; }
}

.kv { margin: 0; display: grid; grid-template-columns: 1fr; gap: var(--sp-3); }
.kv > div { display: flex; justify-content: space-between; gap: var(--sp-5); font-size: var(--text-xs); }
.kv dt { color: var(--fg-subtle); }
.kv dd { margin: 0; color: var(--fg); text-align: right; }

.code { margin: var(--sp-4) 0 0; padding: var(--sp-4) var(--sp-5); max-height: 240px; overflow: auto;
        border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--surface-0);
        font: 400 var(--text-xs)/1.55 var(--font-mono); color: var(--fg-muted); white-space: pre-wrap; word-break: break-word; }

/* 窄屏隐藏右栏摘要卡，改为在卡片 B 顶部内联一行摘要 */
.col-side { display: none; }
@media (min-width: 960px) { .col-side { display: block; } }
```

### 6.5 交互细节（逐条）

| # | 交互 |
|---|---|
| P1 | 通道胶囊切换 → 立即重渲染模型下拉；模型列表为空时触发器显示「该通道无可用模型」并禁用；通道 `note` 显示在 `routeHint`（单行省略，hover 展开 `title`）。 |
| P2 | 模型下拉打开时默认高亮当前项并滚动到可见；选择后触发器 tag 立刻更新。 |
| P3 | 上下文胶囊：`contextOptions` 为空 → 整组替换为一行 `hint`「该通道不支持按次覆盖上下文窗口」并隐藏控件（不显示空胶囊）。原生档位标注「原生」，最大档标注「最大」（小字 `seg-meta`）。 |
| P4 | 思考强度胶囊：官方通道（`kind === 'official'`）额外插入「默认」项；仅单档时整组替换为静态文本「仅支持 high」。 |
| P5 | 每次参数变化 → `paramHint` 更新为「本次派单生效：{ctx} tokens · 思考 {effort}」，若存在 `currentBudget` 追加「（桌面当前档位 {budget}）」。 |
| P6 | 任务单输入实时统计字数；为空时 primary 按钮**不禁用**但点击后聚焦 textarea 并 toast「任务单不能为空」。 |
| P7 | `sendBtn` 在 `hostCapabilities.message === false` 时禁用，`surfaceHint` 显示「当前为全局视图，不可发消息到对话；可用『在面板直接执行』」。 |
| P8 | 点击「在面板直接执行」→ 立即切到 **实时任务** Tab 并插入一张运行中卡片（乐观更新），面板不阻塞。 |
| P9 | 运行中再次点击派单 → 按钮进入 `aria-busy` 且禁用，Tab 徽标计数 +1。 |
| P10 | `Ctrl/⌘ + Enter` = 派单到对话；`Ctrl/⌘ + Shift + Enter` = 在面板直接执行。 |
| P11 | 「更多选项」折叠状态记忆到 `prefs.moreOptsOpen`；有 `sessionId` 时自动展开。 |
| P12 | 派单成功后 toast「已发到当前对话」；若勾选「新建后台对话」→ toast「已创建后台对话并发送任务单」。 |

---

## 7. Tab 2 · 实时任务

### 7.1 结构

```
[区块] 运行中（count）
  ┌ live-card ───────────────────────────────┐
  │ ▂▂▂▂▂▂▂▂▂▂ (2px  indeterminate bar)      │
  │ ● 运行中   [workbuddy] [hy4flash-free]  02:41 │  ← 已运行秒数（mono，等宽）
  │ 工具调用 12 · 改动 3 文件                    │
  │ ┌ 最新事件 ───────────────────────────────┐ │
  │ │ tool · read_file  src/server.mjs:1204   │ │  ← 单行日志，溢出省略
  │ └────────────────────────────────────────┘ │
  │                              [中止]        │
  └────────────────────────────────────────────┘

[区块] 历史（时间轴）
  │  ● 14:32  修复登录态刷新竞态                  │
  │          [workbuddy][hy4flash-free] 2m18s  3 文件  [-12.4] │
  │          [填入返工] [复制 sessionId]                    │
  │  ● 13:05  重构额度卡片…                    │
  │  ○ 昨天 18:20  …（失败）                                │
```

### 7.2 运行中卡片 HTML

```html
<article class="live-card" data-task-id="t_9f2a" aria-live="off">
  <div class="bar bar--indeterminate" aria-hidden="true"><i></i></div>

  <header class="live-hd">
    <span class="dot dot--live" aria-hidden="true"></span>
    <span class="live-state">运行中</span>
    <span class="tag tag--mono" title="通道">workbuddy</span>
    <span class="tag tag--mono" title="模型">hy4flash-free</span>
    <span class="sp"></span>
    <span class="live-elapsed num" id="elapsed-t_9f2a" aria-label="已运行">02:41</span>
  </header>

  <div class="live-stats">
    <span class="stat"><span class="stat-k">工具调用</span><span class="stat-v num" id="tools-t_9f2a">12</span></span>
    <span class="stat"><span class="stat-k">改动</span><span class="stat-v num" id="changed-t_9f2a">3</span></span>
    <span class="stat"><span class="stat-k">思考</span><span class="stat-v mono">high</span></span>
    <span class="stat"><span class="stat-k">上下文</span><span class="stat-v num">1M</span></span>
  </div>

  <div class="live-log" title="最新事件">
    <span class="ev-kind tag tag--ghost tag--mono">tool</span>
    <span class="ev num" id="ev-t_9f2a">read_file · src/server.mjs:1204</span>
  </div>

  <footer class="live-ft">
    <span class="hint" id="liveHint-t_9f2a">超时上限 10 分钟</span>
    <span class="sp"></span>
    <button class="btn btn--danger btn--xs" data-action="abort" data-task-id="t_9f2a">中止</button>
  </footer>
</article>
```

### 7.3 运行中卡片 CSS

```css
.live-card {
  position: relative; border: 1px solid var(--line); border-radius: var(--r-lg);
  background: var(--surface-0); padding: var(--sp-5) var(--card-pad);
  display: flex; flex-direction: column; gap: var(--sp-4);
}
.live-card + .live-card { margin-top: var(--gap); }
.live-card > .bar { position: absolute; left: 0; right: 0; top: 0; height: 2px; border-radius: var(--r-lg) var(--r-lg) 0 0; }

.live-hd { display: flex; align-items: center; gap: var(--sp-3); padding-top: 2px; }
.live-state { font: 600 var(--text-xs)/1 var(--font-sans); color: var(--ok); }
.live-elapsed { font: 600 var(--text-md)/1 var(--font-mono); font-variant-numeric: tabular-nums; color: var(--fg); min-width: 44px; text-align: right; }

.live-stats { display: flex; flex-wrap: wrap; gap: var(--sp-3) var(--sp-6); }
.stat { display: inline-flex; align-items: baseline; gap: var(--sp-2); font-size: var(--text-xs); }
.stat-k { color: var(--fg-subtle); }
.stat-v { color: var(--fg); font-weight: 600; font-variant-numeric: tabular-nums; }

.live-log {
  display: flex; align-items: center; gap: var(--sp-3);
  padding: var(--sp-3) var(--sp-4); border-radius: var(--r-sm);
  background: var(--surface-2); border: 1px solid var(--line-subtle);
  font: 400 var(--text-xs)/1.4 var(--font-mono); color: var(--fg-muted);
}
.live-log .ev { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.live-log .ev-kind { flex: none; }

.live-ft { display: flex; align-items: center; gap: var(--sp-4); }

/* 中止二次确认：按钮原地变成「确认中止？」，3s 无操作自动还原 */
.btn.is-confirming { color: var(--err); border-color: var(--err-line); background: var(--err-weak); }
```

### 7.4 历史时间轴 HTML / CSS

```html
<ol class="timeline" id="historyList">
  <li class="tl-item is-ok">
    <div class="tl-head">
      <time class="tl-time num" datetime="2026-03-18T14:32:10">14:32</time>
      <span class="sp"></span>
      <span class="tag tag--delta" title="本次消耗额度">-12.4</span>
    </div>
    <p class="tl-title" title="修复登录态刷新竞态，补充回归用例">修复登录态刷新竞态，补充回归用例</p>
    <div class="tl-meta">
      <span class="tag tag--mono">workbuddy</span>
      <span class="tag tag--mono">hy4flash-free</span>
      <span class="meta num">2m 18s</span>
      <span class="meta num">3 文件</span>
      <span class="meta">昨天</span>
    </div>
    <div class="tl-actions">
      <button class="btn btn--xs" data-action="reuse" data-id="h_3">填入返工</button>
      <button class="btn btn--ghost btn--xs" data-action="copy" data-session="session-abc">复制 sessionId</button>
    </div>
  </li>
  <li class="tl-item is-err">…<span class="tag tag--err">失败</span>… <span class="meta">上游 429 限流</span></li>
</ol>
```

```css
.timeline { position: relative; margin: 0; padding: 0 0 0 18px; list-style: none; }
.timeline::before { content: ""; position: absolute; left: 4px; top: 10px; bottom: 10px; width: 1px; background: var(--line); }
.tl-item { position: relative; padding: var(--sp-5) 0; border-bottom: 1px solid var(--line-subtle); }
.tl-item:last-child { border-bottom: 0; }
.tl-item::before {
  content: ""; position: absolute; left: -18px; top: 15px; width: 7px; height: 7px; border-radius: 50%;
  background: var(--surface-0); border: 1.5px solid var(--fg-subtle);
}
.tl-item.is-ok::before  { border-color: var(--ok-dot); }
.tl-item.is-err::before { border-color: var(--err-dot); }

.tl-head { display: flex; align-items: center; gap: var(--sp-3); }
.tl-time { font: 500 var(--text-xs)/1 var(--font-mono); font-variant-numeric: tabular-nums; color: var(--fg-subtle); }
.tl-title { margin: var(--sp-3) 0; font-size: var(--text-sm); line-height: var(--lh-base); color: var(--fg);
            display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.tl-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2) var(--sp-3); }
.tl-meta .meta { font-size: var(--text-xs); color: var(--fg-muted); font-variant-numeric: tabular-nums; }
.tl-actions { display: flex; gap: var(--sp-3); margin-top: var(--sp-4); }

.section-hd { display: flex; align-items: center; gap: var(--sp-3); margin: var(--sp-6) 0 var(--sp-4); }
.section-hd:first-child { margin-top: 0; }
.section-title { margin: 0; font: 600 var(--text-xs)/1 var(--font-sans); letter-spacing: .04em; color: var(--fg-muted); }
.section-count { font: 500 var(--text-xs)/1 var(--font-mono); color: var(--fg-subtle); font-variant-numeric: tabular-nums; }
```

### 7.5 交互细节

| # | 交互 |
|---|---|
| T1 | 计时器：每张运行中卡片一个 `setInterval(1000)`，显示 `mm:ss`（≥1h 显示 `h:mm:ss`）。**每秒只更新文本节点**，不重排整卡；卡片销毁时清理。 |
| T2 | Tab 徽标 `#runningBadge`：运行数 > 0 时显示并带 `.dot--live`；= 0 时隐藏（`hidden`）。数字变化时徽标做一次 120ms 轻微 `transform: scale(1.08)` 回弹。 |
| T3 | 最新事件日志：单行，溢出 `text-overflow: ellipsis`；`title` 保留全文；新事件到达时替换文本（不做追加动画，避免抖动）。事件类型 tag：`tool` / `log` / `warn` / `error`。 |
| T4 | 工具调用次数、已改动文件数随事件累加；数字用 `tabular-nums` 防止宽度跳动。 |
| T5 | 中止：点击 → 按钮文案变「确认中止？」并加 `.is-confirming`，3s 未再点自动还原；再点 → 发送中止请求，按钮进入 `aria-busy`，卡片顶部进度条变 `.bar--err` 并停住，卡片状态变「已中止」。 |
| T6 | 任务完成：卡片原地收缩为一行结果条（`✓ 完成 · 2m 18s · 3 文件 · [-12.4]`），1.2s 后从「运行中」区块移除并插入历史时间轴顶部（新条目做 260ms 淡入）。 |
| T7 | 任务失败：卡片保留在运行中区块 8s（便于读错误），状态点变红、日志行显示错误摘要，然后移入历史。 |
| T8 | 「填入返工」：回填 `workDir / sessionId / route / model / contextWindow / thinkingEffort`，**自动切换到派单 Tab** 并 toast「已填入返工会话 session-abc」。 |
| T9 | 「复制 sessionId」：写入剪贴板，按钮文案临时变「已复制」1.2s。 |
| T10 | 历史分组：今天 / 昨天 / 更早，用 `.section-hd` 分隔；每组最多显示 10 条，超出显示「查看全部（30）」展开。 |
| T11 | 空状态：运行中为空 → `.empty`「暂无运行中的任务」+ 按钮「去派单」；历史为空 → 「暂无派单记录」。 |
| T12 | 消耗 delta 徽标：任务开始时快照额度总量，结束时取差值；差值不可得（无额度数据 / 通道不支持）时显示 `—` 且 `.tag--ghost`，`title="未能获取消耗差值"`。 |
| T13 | 页面不可见（`document.hidden`）时暂停计时器渲染（仍累计时间），恢复时一次性补齐。 |

---

## 8. Tab 3 · 额度与消耗

### 8.1 结构

```
[卡片] 账号池                     更新于 12:04:33  [刷新额度]
  ┌ pool ─────────┐ ┌ pool ─────────┐
  │ WorkBuddy  实时·桌面 │ │ 千问办公  实时·直连 │
  │ 12,480 积分        │ │ 3,210 积分        │
  │ ▂▂▂▂▂▂▂▂▂▂ 62%     │ │ ▂▂▂▂▂▂ 40%        │
  │ 3 账号 · 到期 3/18  │ │ 月度 2,000 / 长期 1,210 │
  │ ★ alice   8,120    │ │ 到期 4月2日        │
  │   bob     4,360    │ └───────────────────┘
  └───────────────────┘
  （apikey / account / trae / doubao 同构卡片；不可用时降级为「—」+ 原因）

[卡片] 消耗汇总            [今日 | 近 7 天 | 累计]
  通道        派单   总耗时     积分
  ● WorkBuddy  12   18m 42s   -146.5
  ● 千问办公     3    4m 05s    -18.2
  ─────────────────────────────────
  合计         15   22m 47s   -164.7
  注：积分消耗来自任务前后额度快照差值，缺失项以 — 表示
```

### 8.2 账号池卡片 HTML

```html
<div class="pool-grid" id="quotaGrid">

  <article class="pool" data-channel="workbuddy">
    <header class="pool-hd">
      <span class="pool-name">WorkBuddy</span>
      <span class="sp"></span>
      <span class="tag tag--ok" title="数据来源：桌面端实时接口">实时·桌面</span>
    </header>
    <div class="pool-val"><span class="num">12,480</span><span class="unit">积分</span></div>
    <div class="bar bar--ok" role="progressbar" aria-valuenow="62" aria-valuemin="0" aria-valuemax="100" aria-label="额度剩余比例"><i style="width:62%"></i></div>
    <p class="pool-sub">3 账号 · 最近到期 3月18日</p>
    <ul class="pool-accts">
      <li class="is-selected"><span class="acct-name">alice@example.com</span><span class="num">8,120</span></li>
      <li><span class="acct-name">bob@example.com</span><span class="num">4,360</span></li>
      <li class="is-err"><span class="acct-name">carol@example.com</span><span class="num">查询失败</span></li>
    </ul>
  </article>

  <!-- 不可用降级 -->
  <article class="pool is-off" data-channel="apikey">
    <header class="pool-hd"><span class="pool-name">DeepSeek API Key</span><span class="sp"></span><span class="tag">未配置</span></header>
    <div class="pool-val"><span class="num">—</span></div>
    <p class="pool-sub">没有 DEEPSEEK_API_KEY</p>
    <button class="btn btn--xs" data-action="goto-accounts" data-channel="apikey">去配置</button>
  </article>
</div>
```

### 8.3 账号池 CSS

```css
.pool-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(132px, 1fr)); gap: var(--gap); }
@media (min-width: 360px) { .pool-grid { grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); } }
@media (min-width: 480px) { .pool-grid { grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); } }
@media (min-width: 720px) { .pool-grid { grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); } }

.pool { display: flex; flex-direction: column; gap: var(--sp-3); min-width: 0;
        padding: var(--sp-5); border: 1px solid var(--line); border-radius: var(--r-md); background: var(--surface-0); }
.pool.is-off { background: var(--surface-1); }
.pool.is-off .pool-val { color: var(--fg-subtle); }

.pool-hd { display: flex; align-items: center; gap: var(--sp-2); }
.pool-name { font: 600 var(--text-xs)/1.2 var(--font-sans); color: var(--fg-muted);
             overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pool-val { display: flex; align-items: baseline; gap: var(--sp-2); font: 600 var(--text-xl)/1.1 var(--font-sans);
            letter-spacing: -.01em; font-variant-numeric: tabular-nums; color: var(--fg); }
.pool-val .unit { font: 400 var(--text-xs)/1 var(--font-sans); color: var(--fg-subtle); }
.pool-sub { margin: 0; font-size: var(--text-xs); line-height: var(--lh-base); color: var(--fg-subtle); }

.pool-accts { margin: 0; padding: var(--sp-3) 0 0; list-style: none; border-top: 1px solid var(--line-subtle);
              display: flex; flex-direction: column; gap: 3px; }
.pool-accts li { display: flex; align-items: center; gap: var(--sp-3); font-size: var(--text-xs); color: var(--fg-muted); }
.pool-accts .acct-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pool-accts .num { font-variant-numeric: tabular-nums; color: var(--fg); }
.pool-accts li.is-selected .acct-name::before { content: "★ "; color: var(--warn-dot); } /* 文本标记，非图标；与现有「★ 选中账号」语义一致 */
.pool-accts li.is-err .num { color: var(--err); }
```

### 8.4 消耗汇总表 HTML

```html
<div class="card">
  <div class="card-hd">
    <h2 class="card-title">消耗汇总</h2>
    <span class="sp"></span>
    <div class="seg seg--compact" role="radiogroup" aria-label="统计区间" id="usageRange">
      <button class="seg-item" role="radio" aria-checked="true"  data-range="today">今日</button>
      <button class="seg-item" role="radio" aria-checked="false" data-range="7d">近 7 天</button>
      <button class="seg-item" role="radio" aria-checked="false" data-range="all">累计</button>
    </div>
  </div>
  <div class="card-bd">
    <table class="table table--stack" id="usageTable">
      <thead><tr><th>通道</th><th>派单</th><th>总耗时</th><th>积分</th></tr></thead>
      <tbody>
        <tr>
          <td data-label="通道"><span class="ch"><span class="dot dot--ok"></span>WorkBuddy</span></td>
          <td data-label="派单" class="num">12</td>
          <td data-label="总耗时" class="num">18m 42s</td>
          <td data-label="积分" class="num">-146.5</td>
        </tr>
      </tbody>
      <tfoot>
        <tr>
          <td data-label="合计">合计</td>
          <td data-label="派单" class="num">15</td>
          <td data-label="总耗时" class="num">22m 47s</td>
          <td data-label="积分" class="num">-164.7</td>
        </tr>
      </tfoot>
    </table>
    <p class="hint">积分消耗来自任务前后额度快照差值；快照缺失的派单以 — 计入，不影响派单次数与耗时。</p>
  </div>
</div>
```

### 8.5 交互细节

| # | 交互 |
|---|---|
| Q1 | 卡片顺序固定：WorkBuddy → 千问办公 → Trae → 豆包 → API Key → 官方账号（与 `channels.json` 的 `priority` 一致）。 |
| Q2 | 来源徽标：`liveSource === 'desktop'` → `.tag--ok`「实时·桌面」；`'cli'` → `.tag--accent`「实时·直连」；`'local'` → 默认 `.tag`「本地快照」。 |
| Q3 | 进度条：仅在有明确总额时渲染（Trae `totalBalance/totalQuota`、豆包 `remainingPercent`、WorkBuddy 用「包内剩余/包大小」）；无总额则不画条，避免误导。剩余 <15% 用 `.bar--warn`，<5% 用 `.bar--err`。 |
| Q4 | 多账号：≤3 个直接列出；>3 个默认显示前 2 + 「+N 更多」展开。选中账号（`selected`）用 ★ 前缀。 |
| Q5 | 不可用卡片：数值显示 `—`，副标题显示 `error` 文案（单行省略 + `title`），并给「去配置」按钮 → 跳到 **模型与账号** Tab 并定位到该通道。 |
| Q6 | 刷新：点击「刷新额度」→ 按钮 `aria-busy`，成功后更新「更新于 HH:mm:ss」；失败 toast 错误且保留旧数据 + 标「可能已过期」。数据超过 60s 未刷新时时间戳后追加 `· 可能已过期`。 |
| Q7 | 消耗表：由 `history` 客户端聚合（按 `route` 分组；区间按 `at` 过滤）。列：派单次数（`ok` 与失败都计）、总耗时（`durationMs` 求和）、累计积分（`credits` 求和，缺失跳过）。 |
| Q8 | 表格默认按「积分」降序；点击表头可切换排序（`aria-sort`）。 |
| Q9 | 合计行始终存在；全部为 0 时整表替换为 `.empty`「所选区间内无派单记录」。 |
| Q10 | 数字格式：千分位；积分保留 1 位小数；耗时 `Xm Ys` / `Ys`；负号表示消耗。 |

---

## 9. Tab 4 · 模型与账号

### 9.1 结构

```
[卡片] 通道
  [seg 通道切换条（横滑）]   ← 作用域同时作用于「账号区」与「模型列表」

[卡片] 账号 · {通道名}
  状态行：● 已登录  alice@example.com   [刷新状态]
  ── 按通道渲染 ──
  · QwenWork：站点 [cn|intl] + [PAT 输入框][保存] + [浏览器登录]
  · API Key ：[sk-… 密码框][保存][校验]  （显示余额与可用性）
  · 官方账号：[登录指引 steps] [打开登录页]
  · WorkBuddy / Trae / 豆包：状态 + 凭据文件路径 + 登录指引 steps + [打开登录页]

[卡片] 模型目录                    已启用 12 / 48   [全部启用][保存]
  [搜索框（sticky）]
  ── 分组：WorkBuddy（12/20）──
   [switch] hy4flash-free   Hunyuan 4 Flash   [免费][1M]
   [switch] kimi-k3.1-pro   Kimi-K3.1-Pro     [x2.4][1M]
  ── 分组：千问办公（15/15）· 只读 ──
   🔒 flash   QwenWork Flash   [免费][1M]   （该通道模型由连接器内置）
```

### 9.2 HTML 骨架

```html
<section class="page" id="page-models" role="tabpanel" aria-labelledby="tab-models" data-page="models" hidden>

  <div class="card">
    <div class="card-hd"><h2 class="card-title">通道</h2><span class="sp"></span>
      <button class="btn btn--ghost btn--xs" id="syncBtn2">同步桌面配置</button>
      <button class="btn btn--ghost btn--xs" id="refreshBtn2">刷新模型</button>
    </div>
    <div class="card-bd">
      <div class="seg" role="tablist" aria-label="通道" id="acctRouteSeg"><!-- §5.4，data-route --></div>
    </div>
  </div>

  <div class="card" id="acctCard">
    <div class="card-hd"><h2 class="card-title" id="acctTitle">账号 · WorkBuddy</h2><span class="sp"></span>
      <span class="tag tag--ok" id="acctState">已登录</span>
    </div>
    <div class="card-bd">

      <!-- 形态 A：凭据录入（QwenWork PAT / API Key） -->
      <div class="acct-form" data-form="pat">
        <div class="field">
          <label class="field-label" for="patSite">站点</label>
          <div class="seg seg--compact" id="patSite" role="radiogroup" aria-label="站点">
            <button class="seg-item" role="radio" aria-checked="true" data-site="cn">cn</button>
            <button class="seg-item" role="radio" aria-checked="false" data-site="intl">intl</button>
          </div>
        </div>
        <div class="field">
          <label class="field-label" for="patInput">Personal Access Token</label>
          <div class="input-row">
            <input class="input input--mono" id="patInput" type="password" placeholder="粘贴 PAT" autocomplete="off" spellcheck="false">
            <button class="btn btn--xs" data-action="toggle-secret" aria-label="显示/隐藏">显示</button>
          </div>
        </div>
        <div class="acct-actions">
          <button class="btn btn--primary btn--sm" data-action="save-pat">保存并校验</button>
          <button class="btn btn--sm" data-action="browser-login">浏览器登录</button>
          <span class="hint" id="patHint"></span>
        </div>
      </div>

      <!-- 形态 B：状态 + 登录指引 -->
      <div class="acct-guide" data-form="guide">
        <div class="acct-status">
          <span class="dot dot--warn"></span>
          <span class="acct-status-text">未检测到登录凭据</span>
        </div>
        <ol class="steps">
          <li>在桌面端登录后，凭据写入 <code>%USERPROFILE%\.dsh\.workbuddy-pool.cn.json</code></li>
          <li>或点击下方按钮打开登录页完成授权</li>
          <li>返回本面板点击「刷新状态」</li>
        </ol>
        <div class="acct-actions">
          <button class="btn btn--sm" data-action="open-login">打开登录页</button>
          <button class="btn btn--ghost btn--sm" data-action="refresh-acct">刷新状态</button>
        </div>
      </div>

    </div>
  </div>

  <div class="card">
    <div class="card-hd">
      <h2 class="card-title">模型目录</h2>
      <span class="sp"></span>
      <span class="section-count" id="modelCount">已启用 12 / 48</span>
    </div>
    <div class="card-bd">
      <div class="sticky-search">
        <input class="input input--sm input--mono" id="mgrSearch" type="search" placeholder="搜索模型 id / 名称…" autocomplete="off">
      </div>
      <div class="model-list" id="mgrList"><!-- 分组 + 行 --></div>
    </div>
    <div class="card-ft model-ft" id="mgrFooter" hidden>
      <span class="hint" id="mgrDirty">有 3 项未保存</span>
      <span class="sp"></span>
      <button class="btn btn--sm" id="mgrResetBtn">还原</button>
      <button class="btn btn--primary btn--sm" id="mgrSaveBtn">保存启用模型</button>
    </div>
  </div>
</section>
```

### 9.3 模型行 HTML

```html
<div class="model-group">
  <div class="model-group-hd">
    <span class="mg-name">WorkBuddy</span>
    <span class="section-count">12 / 20</span>
    <span class="sp"></span>
    <button class="btn btn--ghost btn--xs" data-action="enable-all" data-route="workbuddy">全部启用</button>
  </div>

  <div class="model-row" data-id="hy4flash-free">
    <button class="switch" role="switch" aria-checked="true" aria-label="启用 hy4flash-free"></button>
    <span class="mid">hy4flash-free</span>
    <span class="mname">Hunyuan 4 Flash</span>
    <span class="mmeta"><span class="tag tag--ok">免费</span><span class="tag tag--mono">1M</span></span>
  </div>

  <!-- 只读通道 -->
  <div class="model-row is-locked" data-id="flash" title="该通道模型由连接器内置，不可在此启用/停用">
    <svg class="ico lock" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2M3.5 7h9v6h-9z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>
    <span class="mid">flash</span>
    <span class="mname">QwenWork Flash</span>
    <span class="mmeta"><span class="tag tag--ok">免费</span><span class="tag tag--mono">1M</span></span>
  </div>
</div>
```

### 9.4 CSS

```css
.input-row { display: flex; align-items: center; gap: var(--sp-3); }
.input-row .input { flex: 1; min-width: 0; }

.acct-form, .acct-guide { display: flex; flex-direction: column; gap: var(--sp-5); }
.acct-status { display: flex; align-items: center; gap: var(--sp-3); font-size: var(--text-sm); color: var(--fg); }
.acct-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-3); }
@media (max-width: 359px) { .acct-actions .btn { flex: 1 1 auto; } }

.sticky-search { position: sticky; top: calc(var(--topbar-h) + var(--tabbar-h)); z-index: 10;
                 padding: var(--sp-2) 0; background: var(--surface-1); }

.model-list { display: flex; flex-direction: column; gap: var(--sp-5); max-height: 420px; overflow: auto; }
.model-group { display: flex; flex-direction: column; }
.model-group-hd { display: flex; align-items: center; gap: var(--sp-3); padding: var(--sp-2) 0 var(--sp-3);
                  border-bottom: 1px solid var(--line-subtle); }
.mg-name { font: 600 var(--text-xs)/1 var(--font-sans); color: var(--fg-muted); }

.model-row { display: flex; align-items: center; gap: var(--sp-4); padding: var(--sp-3) var(--sp-2);
             border-bottom: 1px solid var(--line-subtle); }
.model-row:last-child { border-bottom: 0; }
.model-row:hover { background: var(--overlay-hover); }
.model-row .mid { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
                  font: 500 var(--text-xs)/1.3 var(--font-mono); color: var(--fg); }
.model-row .mname { flex: 0 1 auto; min-width: 0; max-width: 38%; overflow: hidden; text-overflow: ellipsis;
                    white-space: nowrap; font-size: var(--text-xs); color: var(--fg-muted); }
.model-row .mmeta { display: flex; gap: var(--sp-1); flex: none; }
.model-row.is-locked { opacity: .6; cursor: default; }
.model-row.is-locked .lock { color: var(--fg-subtle); }
.model-row.is-dirty .mid::after { content: " ●"; color: var(--warn-dot); font-size: 8px; vertical-align: middle; }

.model-ft { display: flex; align-items: center; gap: var(--sp-3); }
.model-ft[hidden] { display: none; }
```

### 9.5 交互细节

| # | 交互 |
|---|---|
| M1 | 通道切换条作用域：切换后账号卡与模型列表分组同时高亮/滚动到对应分组；模型列表**不重排**，只做分组定位（避免全量重渲染）。 |
| M2 | 账号区按通道渲染三种形态：凭据录入（QwenWork / API Key）、状态+指引（WorkBuddy / Trae / 豆包 / 官方账号）、只读（未知通道）。 |
| M3 | 密钥输入：`type="password"`，「显示/隐藏」切换；**任何情况下不回显完整密钥**，保存后输入框清空并显示「已保存 · 末 4 位 xxxx」。 |
| M4 | 保存并校验：按钮 `aria-busy` → 成功 toast「已保存并通过校验」并刷新该通道额度；失败在输入框下 `hint--err` 显示原因，输入框 `aria-invalid="true"`。 |
| M5 | 浏览器登录：打开宿主/系统浏览器到登录页；面板显示「等待登录完成…」并轮询状态（每 2s，最多 60s），成功后自动刷新。 |
| M6 | 登录指引：`.steps` 编号列表，路径/命令用 `code`；每条 ≤ 2 行；禁止长段落。 |
| M7 | 模型搜索：实时过滤（按 id / name，不区分大小写），空结果 `.empty`「无匹配模型」；搜索框 sticky。 |
| M8 | 开关切换 → 标记 `.is-dirty`，底部保存条出现并显示未保存数量；「还原」恢复初始选中集。 |
| M9 | 保存：至少保留 1 个启用模型，否则 toast「至少保留 1 个启用模型」并阻止；成功后 `setRoutes()` 刷新全局模型列表、保存条隐藏。 |
| M10 | 只读通道（`supportsModelManager === false`）：整组显示锁图标与说明，隐藏「全部启用」；分组标题旁标「只读」。 |
| M11 | 「全部启用」作用于当前分组；已全选时按钮文案变「全部停用」（保留至少 1 个的保护同样生效）。 |
| M12 | 计数：`已启用 {n} / {total}`，随开关实时更新，`tabular-nums`。 |

---

## 10. Tab 5 · 连接器

### 10.1 结构

```
[卡片] 连接器插件          上次检查 12:04   [检查更新] [一键更新全部(2)]
  ┌ conn-row ─────────────────────────────────────────┐
  │ WorkBuddy   dsh-connect-workbuddy   plugin        │
  │ v1.4.2 → v1.5.0   [可更新]              [更新]     │
  └───────────────────────────────────────────────────┘
  ┌ conn-row ─────────────────────────────────────────┐
  │ 千问办公   dsh-qwenwork-connect    desktop        │
  │ v2.0.1   [最新]                                   │
  └───────────────────────────────────────────────────┘
  ┌ conn-row ─────────────────────────────────────────┐
  │ Trae   dsh-connect-trae   missing                 │
  │ —  [未安装]  npm: v1.2.0              [安装]       │
  └───────────────────────────────────────────────────┘
```

### 10.2 HTML 骨架

```html
<section class="page" id="page-connectors" role="tabpanel" aria-labelledby="tab-connectors" data-page="connectors" hidden>
  <div class="card">
    <div class="card-hd">
      <h2 class="card-title">连接器插件</h2>
      <span class="sp"></span>
      <span class="hint" id="connCheckedAt">未检查</span>
      <button class="btn btn--sm" id="checkConnBtn">检查更新</button>
      <button class="btn btn--primary btn--sm" id="updateAllConnBtn" hidden>一键更新全部</button>
    </div>
    <div class="card-bd">
      <div class="conn-list" id="connList">

        <div class="conn-row has-update" data-pkg="dsh-connect-workbuddy">
          <div class="conn-main">
            <span class="conn-name">WorkBuddy</span>
            <span class="conn-pkg mono">dsh-connect-workbuddy</span>
            <span class="tag tag--ghost hide-narrow">plugin</span>
          </div>
          <div class="conn-ver">
            <span class="ver mono">v1.4.2</span>
            <svg class="ico ver-arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9.5 4.5 13 8l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
            <span class="ver ver--new mono">v1.5.0</span>
            <span class="tag tag--warn">可更新</span>
          </div>
          <div class="conn-act"><button class="btn btn--xs" data-action="update-one">更新</button></div>
          <div class="bar bar--indeterminate conn-progress" hidden><i></i></div>
        </div>

        <div class="conn-row" data-pkg="dsh-qwenwork-connect">
          <div class="conn-main"><span class="conn-name">千问办公</span><span class="conn-pkg mono">dsh-qwenwork-connect</span><span class="tag tag--ghost hide-narrow">desktop</span></div>
          <div class="conn-ver"><span class="ver mono">v2.0.1</span><span class="tag tag--ok">最新</span></div>
          <div class="conn-act"></div>
        </div>

        <div class="conn-row is-missing" data-pkg="dsh-connect-trae">
          <div class="conn-main"><span class="conn-name">Trae</span><span class="conn-pkg mono">dsh-connect-trae</span><span class="tag tag--ghost hide-narrow">missing</span></div>
          <div class="conn-ver"><span class="ver mono">—</span><span class="tag tag--err">未安装</span><span class="hint">npm v1.2.0</span></div>
          <div class="conn-act"><button class="btn btn--xs" data-action="update-one">安装</button></div>
        </div>

      </div>
      <p class="hint" id="connHint"></p>
    </div>
  </div>
</section>
```

### 10.3 CSS

```css
.conn-list { display: flex; flex-direction: column; }
.conn-row {
  position: relative; display: grid; grid-template-columns: 1fr auto; grid-template-areas: "main act" "ver act";
  gap: var(--sp-2) var(--sp-4); align-items: center;
  padding: var(--sp-5) 0; border-bottom: 1px solid var(--line-subtle);
}
.conn-row:last-child { border-bottom: 0; }
.conn-main { grid-area: main; display: flex; align-items: center; gap: var(--sp-3); min-width: 0; }
.conn-name { font: 600 var(--text-sm)/1.2 var(--font-sans); color: var(--fg); white-space: nowrap; }
.conn-pkg  { font: 400 var(--text-xs)/1 var(--font-mono); color: var(--fg-subtle);
             overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.conn-ver  { grid-area: ver; display: flex; align-items: center; gap: var(--sp-3); flex-wrap: wrap; }
.conn-act  { grid-area: act; display: flex; justify-content: flex-end; }
.conn-progress { position: absolute; left: 0; right: 0; bottom: 0; }

.ver { font: 500 var(--text-xs)/1 var(--font-mono); font-variant-numeric: tabular-nums; color: var(--fg-muted); }
.ver--new { color: var(--fg); font-weight: 600; }
.ver-arrow { width: 12px; height: 12px; color: var(--fg-subtle); }
.conn-row.has-update .ver-arrow { color: var(--warn-dot); }
.conn-row.is-missing .conn-name { color: var(--fg-muted); }

@media (min-width: 480px) {
  .conn-row { grid-template-columns: minmax(0, 1fr) auto auto; grid-template-areas: "main ver act"; }
}
```

### 10.4 交互细节

| # | 交互 |
|---|---|
| C1 | 「一键更新全部」仅在 `updatesAvailable > 0` 时显示，按钮文案带数量：`一键更新全部（2）`。 |
| C2 | Tab 徽标 `#connBadge` 显示可更新数量；为 0 时隐藏。 |
| C3 | 检查更新：按钮 `aria-busy`；成功后更新「上次检查 HH:mm:ss」；部分失败（`checkError`）的行显示 `hint`「npm 查询失败：HTTP 500」，徽标为 `.tag`「检查失败」，仍显示本地版本。 |
| C4 | 更新中：该行 `.conn-progress` 显示（indeterminate），行内按钮禁用并 `aria-busy`；其他行可继续查看但不可操作更新。 |
| C5 | 更新成功：该行版本号原地替换为新版本，徽标变 `.tag--ok`「最新」，箭头与「更新」按钮移除；toast「已更新 dsh-connect-workbuddy → v1.5.0」。 |
| C6 | 更新失败：行内 `hint--err` 显示错误，徽标保持「可更新」，进度条隐藏。 |
| C7 | 版本对比：`当前 → 最新` 仅在 `hasUpdate` 时显示箭头；相同版本只显示一个版本号。 |
| C8 | `location` 标签：`plugin` = 本插件自带、`desktop` = 桌面端安装、`missing` = 未安装；窄屏（<360px）隐藏。 |
| C9 | 未安装行的主按钮文案为「安装」（走同一 `update` 动作）。 |
| C10 | 更新完成后若返回 `routes`，调用 `setRoutes()` 刷新全局通道/模型。 |

---

## 11. 数据契约与降级策略

### 11.1 现有 RPC（保留不变）

| 方法 | 用途 | 面板使用位置 |
|---|---|---|
| `ui/initialize`（`2026-01-26` → 回退 `2025-06-18`） | 握手、拿 `hostContext` / `hostCapabilities` | 启动 |
| `tools/call → deepseek_models` | 通道与模型 | 派单 / 模型与账号 |
| `tools/call → deepseek_quota { force }` | 额度 | 额度与消耗 |
| `tools/call → deepseek_sync_routes { discover, dryRun }` | 同步桌面路由 | 派单 / 模型与账号 |
| `tools/call → deepseek_code { … }` | 派单执行 | 派单 / 实时任务 |
| `tools/call → deepseek_manage_models { action, route, enabledModelIds }` | 模型目录读写 | 模型与账号 |
| `tools/call → deepseek_connectors { action, packages }` | 版本检查与更新 | 连接器 |
| `tools/call → neon_dsh_state { action, prefs }` | 偏好与历史 | 全局 |
| `ui/message`（可带 `_meta['com.google.antigravity/message'].target = 'new'`） | 发消息到对话 | 派单 |
| 通知：`ui/notifications/tool-input` / `tool-result` / `host-context-changed` | 预填 / 结果 / 主题 | 全局 |

### 11.2 现有数据结构（实现时按此字段名读取）

```ts
type Route = {
  route: string; displayName: string; kind: 'connector'|'official'|'custom';
  priority: number; autoEligible: boolean;
  supportsContextOverride: boolean; supportsModelManager: boolean;
  regionName: string|null; selectable: boolean; metadataDegraded: boolean; note: string;
  models: Model[];
}
type Model = {
  id: string; name: string; multiplier: number|null; free: boolean;
  contextWindow: number|null; maxContextWindow: number|null; contextOptions: number[];
  currentBudget: number|null; supportedEfforts: string[]; defaultEffort: string|null;
  currentEffort: string|null; maxTokens?: number|null; discount?: number|null;
}
type Quota = {
  fetchedAt: string;
  workbuddy: { ok; accountCount; totalCredits; accounts[]; rotation; live[]; liveSource: 'local'|'desktop'|'cli' };
  qwenwork: { ok; siteCount; siteId; accountName; plan; nextDueDate; remaining; wallets{monthlyBalance,longtermBalance,dailyBalance}; sites[] };
  trae: { ok; accountCount; accountName; totalBalance; totalQuota; used; ratio; categories[]; packs[]; accounts[] };
  doubao: { ok; plan; planActive; exhausted; windows[{type,label,usedPercent,remainingPercent,usedAmount,totalAmount,resetsAt}] };
  apikey: { ok; isAvailable; balances[{total_balance,currency,topped_up_balance,granted_balance}] };
  account: { ok; normalWallets[{balance,currency}]; bonusWallets[]; totalCosts[{amount}] };
}
type HistoryEntry = {
  at: string; ok: boolean; role: string|null; route: string; model: string|null;
  thinkingEffort: string|null; contextWindow: number|null; workDir: string;
  sessionId: string|null; durationMs: number|null; changedCount: number;
  taskSummary: string; error: string|null;
}
type Connector = {
  route: string; displayName: string; packageName: string;
  installed: boolean; location: 'plugin'|'desktop'|'missing';
  currentVersion: string|null; latestVersion: string|null; hasUpdate: boolean; checkError: string|null;
}
```

### 11.3 需要新增的能力（前端必须做降级）

| 能力 | 建议契约 | 缺失时的降级行为 |
|---|---|---|
| 运行中任务事件流 | 通知 `ui/notifications/task-event`：`{ taskId, phase:'start'\|'tool'\|'log'\|'warn'\|'error'\|'done'\|'abort', at, toolName?, toolCount?, changedCount?, message?, sessionId?, ok?, durationMs?, error? }` | 仅用 `deepseek_code` 的 Promise 结果渲染：运行中卡片显示计时与「执行中…」日志，完成后一次性补齐工具数/改动数（无事件则显示 `—`）。 |
| 任务状态轮询（可选） | `tools/call → deepseek_task_status { taskId }` | 不实现轮询，只用事件 + Promise。 |
| 中止任务 | `tools/call → deepseek_code_abort { taskId }` | 探测失败（方法不存在/报错）→ 隐藏「中止」按钮，卡片脚注显示「当前版本不支持中止」。 |
| 单次派单积分消耗 | `HistoryEntry.credits: number \| null`（服务端写入），或前端用「任务前后额度快照差值」 | 两者都不可得 → delta 徽标显示 `—`（`.tag--ghost`），消耗表积分列显示 `—`。 |
| 账号状态与凭据写入 | `tools/call → deepseek_account { action:'status'\|'savePat'\|'saveApiKey'\|'browserLogin', channel, siteId?, secret? }` | 方法不存在 → 账号区降级为「状态 + 登录指引」（形态 B），隐藏录入表单与保存按钮。 |
| 通道健康度（`.dot` 颜色） | 由 `deepseek_quota` 结果推导 | 无额度数据 → 统一灰色点 + `title="未知"`。 |

> **实现要求**：所有新增调用统一走 `rpcRequest`，并用「方法不存在 / error」的兜底分支切换 UI，**不得**因为新能力缺失而阻塞原有 5 个 Tab 的渲染。

### 11.4 客户端聚合规则（消耗表）

```
分组键 = entry.route（'auto' 归入「自动」行）
区间   = today: 本地自然日 00:00 起 | 7d: 近 7×24h | all: 全部
派单次数 = 该组条目数（含失败）
总耗时   = Σ durationMs（null 跳过）
累计积分 = Σ credits（null 跳过；若整组全为 null → 显示 —）
排序     = 积分降序（null 排最后），其次派单次数降序
```

---

## 12. 无障碍与键盘

| 项 | 要求 |
|---|---|
| 焦点环 | 所有可交互元素 `:focus-visible` 2px `--accent` + 1px offset；**禁止** `outline: none` 而不给替代。 |
| Tab 语义 | `role="tablist"` / `role="tab"` / `role="tabpanel"`；`aria-selected`、`aria-controls`、`aria-labelledby` 完整；`←/→` 在 Tab 间移动，`Home/End` 跳首尾。 |
| 单选组 | 通道 / 参数胶囊用 `role="radiogroup"` + `role="radio"` + `aria-checked`；`←/→` 切换。 |
| 下拉 | `aria-haspopup="listbox"`、`aria-expanded`、`aria-activedescendant`；`↑/↓/Enter/Esc` 全支持。 |
| 开关 | `role="switch"` + `aria-checked` + `aria-label`（含模型 id）。 |
| 状态播报 | 连接状态、toast、运行计数使用 `aria-live="polite"`；错误 toast 用 `aria-live="assertive"`。 |
| 进度 | `.bar` 带 `role="progressbar"` + `aria-valuenow/min/max`；不确定进度 `aria-hidden="true"`。 |
| 颜色 | 状态始终「点 + 文字」双编码；仅靠颜色区分的样式一律补文字或图标。 |
| 快捷键 | `Ctrl/⌘+Enter` 派单到对话；`Ctrl/⌘+Shift+Enter` 面板执行；`Ctrl/⌘+1…5` 切 Tab；`/` 聚焦当前页搜索框；`Esc` 关闭浮层。输入框聚焦时不拦截单键快捷键。 |
| 动效 | `prefers-reduced-motion: reduce` 时关闭脉冲、滑块与入场动画。 |
| 触控 | 所有可点击目标 ≥ 24×24px（Tab、胶囊、开关行）。 |

---

## 13. 旧 → 新 迁移映射表

| 旧（现文件） | 新 | 说明 |
|---|---|---|
| `body { padding: 12px 14px 24px }` | `.app` + `.page` | 顶栏/Tab 吸顶，页面内边距按断点 |
| `header > h1` + `#conn` badge | `.topbar` / `.brand` / `.conn`（点 + 文字） | |
| `.card > h2`（uppercase） | `.card-hd` + `.card-title` | 去掉 `text-transform: uppercase` |
| `.chips` / `.chip` / `.chip.free/.warn/.err` | `.tag` / `.tag--ok/--warn/--err` | 去掉内联 `style="padding:0 6px"` |
| `.pill-group` / `.pill` / `.pill.active` | `.seg` / `.seg-item` / `[aria-checked="true"]` | 选中态改为表面抬升 |
| `#route` `<select>` | `#routeSeg` `.seg` | 通道胶囊 |
| `#model` `<select>` + `#modelChips` | `#modelCombo`（触发器内联 tag） | 倍率/免费/上下文标签合并进触发器 |
| `.param-block`（`border-top: dashed`） | `.param-grid`（无分隔线） | 删除虚线 |
| `.mgr` / `.mgr-bar` / `.mgr-list` / `.mgr-item` | 模型与账号 Tab 的 `.model-list` / `.model-row` | 从派单页移出 |
| `#quotaGrid` / `.q` / `.qgrid` | 额度与消耗 Tab 的 `.pool-grid` / `.pool` | |
| `.bar > i` | 同名，语义色由 `.bar--ok/warn/err` 控制 | |
| `.hlist` / `.hitem` / `.hhead` / `.htask` / `.hmeta` | 实时任务 Tab 的 `.timeline` / `.tl-item` | |
| `button.small` / `button.primary` | `.btn--xs` / `.btn--primary` | |
| `button:hover { filter: brightness() }` | 各变体显式 hover 背景 | 删除 `filter` |
| `.status` / `#status` | `.toasts` / `.toast` | |
| `pre#output`（JSON 报告） | 实时任务卡片的「结果条」+ 折叠的 `.code` | 默认折叠，避免大块 JSON |
| `#promptPreview` `<details>` | 派单右栏（宽屏）/ 卡片内折叠（窄屏） | |
| `html[data-theme]` 双块 token | 保留并扩展为 §2 完整 token | 宿主变量 fallback 规则见 §2.4 |
| `select:focus { outline: 2px }` | 统一 `:focus-visible` + `box-shadow` 焦点环 | |

---

## 14. 实施清单与验收标准

### 14.1 实施顺序（建议）

1. 落地 §2 Token + §4 骨架（顶栏 / Tab / 页面切换 / 断点），**不接数据**，先确保空壳在 320px 与全页都成立。
2. 落地 §5 基础组件（按钮 / tag / dot / seg / combo / input / switch / card / table / toast）。
3. 接数据：保留现有 `rpcRequest` / `connect()` / `applyHostContext` / `applyHostCapabilities`，把 `renderRoutes` / `renderModels` / `renderContextAndEffort` / `renderQuota` / `renderHistory` / `renderConnectors` 改造为新 DOM 的渲染函数。
4. 逐页实现 5 个 Tab（§6–§10），每页完成后自测 320px / 480px / 全页三档。
5. 实现 §11.3 的降级分支与 §12 无障碍项。
6. 清理：删除所有旧类名、内联 `style`、虚线边框、`filter` hover、emoji。

### 14.2 验收清单（逐条可勾）

**主题**
- [ ] Light / Dark 两套 `:root` Token 完整，且所有颜色都走 token（源码中除 token 定义外**不出现**裸十六进制颜色）。
- [ ] 宿主注入 `--color-background-*` / `--color-text-*` / `--color-border-*` / `--font-sans` 时面板跟随；未注入时落到规范 fallback（两套主题都验证）。
- [ ] 源码中不存在「同属性双声明 fallback」写法（§2.4 规则 3）。
- [ ] 切换 `data-theme` 无闪白；无 `@media (prefers-color-scheme)` 重复块。

**设计语言**
- [ ] 全文件无 `linear-gradient` / `radial-gradient`（骨架屏用透明度呼吸）。
- [ ] 全文件无 `dashed` / `dotted` 边框。
- [ ] 无大面积高饱和色块：语义色只出现在 tag、dot、3px 进度条、焦点环。
- [ ] 每页最多 1 个 `--primary` 按钮。
- [ ] 所有数字元素带 `tabular-nums`；id / 路径 / 版本 / 包名 / 耗时用 `--font-mono`。
- [ ] 卡片无阴影；阴影只出现在 popover / toast。
- [ ] 无 emoji 图标；图标为 12–16px 线性 SVG。

**信息架构**
- [ ] 5 个分段 Tab：派单 / 实时任务 / 额度与消耗 / 模型与账号 / 连接器。
- [ ] 「实时任务」Tab 带运行中脉冲计数徽标（0 时隐藏）。
- [ ] 320px 下 Tab 使用短标签且整条可横向滑动，5 个 Tab 均可达。

**逐页**
- [ ] 派单：通道胶囊 + 模型下拉（倍率/免费标签）+ 上下文/思考强度平铺胶囊 + 目录/任务单/操作栏；次要项折叠。
- [ ] 实时任务：运行中卡片含脉冲绿点、通道/模型徽标、已运行秒数、工具调用次数、最新事件单行日志、中止按钮（含二次确认）；历史时间轴含消耗 delta 徽标与「填入返工」。
- [ ] 额度与消耗：多账号池卡片网格（进度条 + 实时来源徽标）；今日/近 7 天/累计 各通道消耗表（派单次数 / 总耗时 / 累计积分 + 合计行）。
- [ ] 模型与账号：通道切换条 + 账号状态与添加/登录区（QwenWork PAT/浏览器登录、API Key 录入、WorkBuddy/Trae/豆包 状态与指引）+ 全通道模型搜索与启用开关列表（含只读通道标识与脏数据保存条）。
- [ ] 连接器：版本对比（当前 → 最新）与单行/一键更新，含更新中进度与失败提示。

**自适应**
- [ ] 320px：两列额度网格、单列参数、纵向操作条、堆叠表格、隐藏 `.hide-narrow`。
- [ ] 480px / 720px / 960px 断点行为符合 §4.3。
- [ ] 卡片不使用 `overflow: hidden`（sticky 操作条可用）。

**健壮性**
- [ ] 新增 RPC 缺失时（事件流 / 中止 / 账号写入 / credits）对应 UI 优雅降级，不报错、不空白。
- [ ] 所有错误路径有 toast 或行内 `hint--err`，不静默失败。
- [ ] `prefers-reduced-motion` 生效；键盘可完成全部主流程。

### 14.3 视觉走查（交付前自检三张截图）

1. **320px · Dark · 派单页**：确认无横向滚动条（除 Tab/seg 内部）、主按钮完整可见、数字不换行。
2. **480px · Light · 实时任务页**：确认运行中卡片信息层级为「状态 → 徽标 → 秒数 → 统计 → 日志 → 操作」，日志单行省略。
3. **全页（≥960px）· Light · 额度与消耗页**：确认卡片网格 3–4 列、表格右对齐数字、合计行清晰。

---

## 附录 A · 最小可用 CSS 汇总（按引入顺序）

```css
/* 1) §2.2 Light token  →  2) §2.3 Dark token  →  3) §3.4 动效基线 */
*, *::before, *::after { box-sizing: border-box; transition-timing-function: var(--ease); }
html, body { height: 100%; }
body { margin: 0; }
.num  { font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1; }
.mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.sp   { flex: 1; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .001ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; }
}
/* 4) §4.2 骨架  →  5) §5 组件  →  6) §6–§10 页面  →  7) §4.3 断点 */
```

## 附录 B · 常用文案表（保持统一）

| 场景 | 文案 |
|---|---|
| 连接中 / 已连接 / 未连接 | `连接中` / `已连接` / `未连接` |
| 额度来源 | `实时·桌面` / `实时·直连` / `本地快照` |
| 免费模型标签 | `免费` |
| 倍率标签 | `x2.4`（未知时 `倍率未知`） |
| 上下文标签 | `200k` / `400k` / `1M`（原生档加 `原生`，最大档加 `最大`） |
| 消耗 delta | `-12.4`（不可得 `—`） |
| 任务状态 | `运行中` / `完成` / `失败` / `已中止` |
| 连接器状态 | `最新` / `可更新` / `未安装` / `检查失败` |
| 空状态 | `暂无运行中的任务` / `暂无派单记录` / `无匹配模型` / `所选区间内无派单记录` |
| 中止确认 | `中止` → `确认中止？` |
| 复制反馈 | `复制 sessionId` → `已复制` |
