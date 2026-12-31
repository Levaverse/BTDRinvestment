# 基础视觉规范

## 1. Current Stage Goal
- Clean, neutral, content-first layout. Focus on clear hierarchy and readability so real content can be evaluated without visual clutter.
- 本项目是长期运行的后台 agent：状态页、确认页和跟投页都按"后台工作页"做，信息密度优先，不做营销式首页。

## 2. Token & Typography Slots (`src/app/globals.css`)
- Use semantic tokens only (`bg-background`, `bg-card`, `text-foreground`, `text-muted-foreground`, `bg-primary`, `text-primary-foreground`, `border-border`, `bg-muted`, `bg-accent`, `text-destructive`).
- Apply `font-heading` to all `<h1>`–`<h3>` titles and `font-sans` to body copy so heading fonts can be swapped globally later.
- Do NOT hardcode hex/RGB colors or arbitrary pixel spacing values in components.
- This file never contains concrete color values; exact values live only in `globals.css`.

## 3. Layout & Component Guardrails
- Build exclusively with the components in `src/components/ui/` without overriding their internal padding or border radius.
- Place at most ONE filled primary button (`<Button>`) per screen; use `variant="outline"` or `variant="ghost"` for secondary actions.
- Center main content (`max-w-5xl mx-auto px-4`), stack single-column on mobile, and implement empty, loading, and error states for every view.
- Do NOT add gradients, decorative backgrounds, custom shadows, or custom animations.
- 界面上的固定文字一律取自 `e2e/support/labels.md`（计划第 14 节）；按钮、标题、输入框的可访问名称必须与它一致。
- 金额写十进制字符串原样显示（USDC 两位小数，账本六位小数时按计划写明的口径）；不要用颜色单独表达状态，旁边写文字。

## 4. 首页与后台
- 后台页（状态、卖出、暂停与恢复、跟投人、付款单、调试）读 `docs/design-references/ant-design/DESIGN.md`，参考表格、表单与状态反馈；一个工作页放待办、必要详情和主要操作。
- 展示页 `/strategy` 读 `docs/design-references/apple/DESIGN.md`，只参考字号层级与留白，不放收益承诺和金额。
- 以本项目的 `DESIGN.md`、`globals.css` 和组件库约定为准。把适用的参考规则映射为项目语义变量和现有组件。
- 用桌面和手机打开核心页面，确认主操作、空态和错误反馈；手机宽度不得横向滚动。
