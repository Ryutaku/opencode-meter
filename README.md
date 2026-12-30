# OpenCode Meter

给 OpenCode 用的用量指示，样式和交互依照 `../codex-meter`：显示上下文占用、缓存命中率、实时生成速度和完成后的均速、OpenCode Go 额度（5 小时/周/月）和会话费用。TUI 版在输入框底部一行显示；桌面版在输入框底部的工具栏行读数：比例项各带一个小圆环（上下文已用、缓存命中率、周、月，弧长即占比），速度和费用是纯文字（速度是个速率，画弧长没有意义），悬停亮起，点开详情面板。详情面板是一块不透明的亚克力面板（上下文构成条与缓存命中率、输出速度、Go 额度三窗口，`/meter` 打开的右侧同款面板另有上下文走势），工具栏和面板对同一项给同一个数字、同一个颜色。

## 显示什么

- **上下文占用**：最近一条完成回复的 prompt token（`input + cache.read + cache.write`）除以模型的 `limit.context`，附带 token 数；进度条按 prompt 的实际构成分段（未缓存输入、写缓存、读缓存），剩下的空白就是剩余窗口。
- **实时生成速度**：桌面版和 TUI 收到正文、推理或工具参数增量时，以首块为计时起点，持续输出时约每 500 毫秒更新最近 3 秒的均速。实时速度按 4 个 ASCII 字符或 1 个非 ASCII 字符约合 1 token 估算，隐藏推理无法计入。没有增量时保持读数，短于 500 毫秒的输出可能直接显示完成后的均速。
- **完成后的均速**：模型真实生成 token 的速度，输出 + 推理 token 总数除以本轮各步的流式生成耗时之和（每步首个 token 到流式结束），不含首 token 等待、工具执行和步骤间间隔。缺少 `firstToken`、推理文本未回传或单步速度异常超过 3000 tok/s 时，该步回退为 `created → streamed` 的整段耗时；旧数据没有流式时间戳时回退为 `created → completed`。每步完成后按已完成步骤重新计算，出错的步骤不计入。
- **会话费用**：会话累计成本。本地模型没有定价时显示 `—`。

OpenCode Go 的滚动（5 小时）、周、月额度优先通过 `GET /api/experimental/usage/limits` 获取（需要登录 Console 工作区）；返回空时改走直查接口 `https://opencode.ai/inference/go/v1/usage`，只需 Go 的 API Key。两条路都拿不到时额度部分不显示。工具栏圆环和详情面板都显示已用比例（同一个数字、同一个颜色），面板里另给重置时间和倒计时，并同步到模型选择器的 Go 用量表头。

用直查接口时，在全局配置里把插件写成带 `options` 的形式：

```jsonc
{
  "plugins": [
    {
      "package": "D:/MyProjects/agent-meters/opencode-meter",
      "options": { "goApiKey": "你的 Go API Key" }
    }
  ]
}
```

脱离插件直接查额度也行：浏览器打开 Console 的 Go 页面，或在桌面版里打开 Usage 对话框，或用 Key 调直查接口：

```sh
curl https://opencode.ai/inference/go/v1/usage -H "Authorization: Bearer <Go API Key>"
```

## 安装

把插件目录加进全局 `~/.config/opencode/opencode.json(c)` 的 `plugins`：

```jsonc
{
  "plugins": ["D:/MyProjects/agent-meters/opencode-meter"]
}
```

TUI 改完配置会自动重载，不用重启。桌面版首次加载 GUI 部分时会在设置里要求启用确认（文件哈希变化后会重新询问），批准后输入框上方会出现用量胶囊。本地开发需要先 `npm install`。

## 开发

```sh
npm install
npm test              # stats.ts 的计算口径
npm run typecheck     # TUI 部分
npm run typecheck:gui # 桌面 GUI 部分
```

`src/stats.ts` 是不依赖 Solid / OpenTUI 的纯计算，TUI 和桌面版共用。`tui.tsx` 在步骤结束时同步消息，另每 2 秒轮询当前会话消息并渲染 `prompt.footer` 和 `session.panel`；`gui/init.ts` 是桌面版的窗口插件：上下文和费用直接取 `Sessions` 服务，完成后的均速和上一轮明细需要时才拉最近 100 条消息，渲染工具栏插槽里的指标、点击弹出的详情和右侧详情面板。根目录的 `plugin.toml` 是桌面版的清单，入口指向 `gui/init.ts`——本地目录插件按根目录文件名加载（`index`、`tui`、`plugin.toml`），不走 `package.json` 的 exports，否则桌面版按包名找不到 GUI 部分。`index.ts` 是包加载需要的服务端占位。
