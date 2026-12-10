# AgentBerth Cordis 插件开发指南

适用：AgentBerth 0.18 / 后台 API 50。插件框架使用固定版本 Cordis 4.0.0-rc.12；借鉴 DeepSeek Harness 的作用域与副作用管理，不承诺直接加载 DSH 的业务插件。

用户只需在 **插件中心 → 扩展插件 → 安装扩展插件** 或 **Agent 接入 → 安装 Agent 插件** 选择 ZIP，也可用 **加载开发目录** 选择目录。每个 Agent 提供者（Codex、Claude Code、OpenCode、自定义 Agent）都是独立 Cordis 插件；Agent 注册中心本身由工作台核心提供。插件自动启用，点击有配置项的插件卡片可打开独立配置弹窗。开发目录保存后自动重载；失败保留上一版代码与配置，页面显示错误。无需修改 Agent 的配置来安装工作台插件。

## 给开发 Agent 的任务

先读取本指南和 `examples/cordis-agent`。确认用户的 CLI、真实启动/恢复参数、Skill 实际加载目录和需要的能力。实现一个 Cordis 插件包，Agent 与 Skills 在同一次 `ctx.berth.agent()` 注册。不要臆造私有 TUI 的事件接口或记录 TUI 屏幕充当历史。使用已有 Claude / OpenCode 接入时声明 `integration`；其他私有 CLI 只有声明并实现了真实协议的能力才能显示。不要替用户登录、改变权限或启动真实任务。最终交付根目录含清单的 ZIP，并说明已验证能力与限制。

## 最小包

复制 `examples/cordis-agent` 即可修改，不需要 npm install。ZIP **根目录**必须有：

- `agentberth.extension.json`：清单、配置、依赖与视图。
- `index.cjs`：已打包的 CommonJS 入口，导出 Cordis 函数或 `{ apply(ctx, config) }`。
- 清单声明的 HTML、脚本和其他资源。

不要把整个 node_modules 打包。使用 TypeScript 时自行用 esbuild 打包为 `.cjs`，把 `cordis` 和 `electron` 标记 external；在普通入口中不要加载 Electron。包内禁止符号链接、绝对路径和 `..`，压缩包限制 256 MiB，展开总量 1 GiB、单文件 256 MiB、最多 50000 个条目，采用分块解压。插件运行可信的本机 Node 代码，具有当前用户的权限，**不是安全沙箱**。

清单字段：

| 字段 | 说明 |
| --- | --- |
| `apiVersion` | 固定为 1 |
| `id` | 稳定的小写字母、数字、点或连字符；不能覆盖内置 ID |
| `name` / `version` | 显示名称与 SemVer 版本 |
| `icon` | 可选的 Activity Bar 图标 ID：`puzzle`、`terminal`、`brain`、`paw`、`workflow`、`code`、`chart`、`database`、`globe`、`sparkles`、`message`、`book`、`image`、`search` 或 `plug`；不支持远程图标 URL、任意 HTML/SVG 或脚本 |
| `entry` | 后台 `.cjs` 入口，默认 `index.cjs` |
| `desktopEntry` | 可选，Electron 主进程 `.cjs` 入口，适合自定义桌宠或独立窗口 |
| `dependencies` | 仅声明其他可选扩展插件 ID。工作台核心服务（Agent 注册、项目、文件、Git、SSH/MCP、资源、Skills、Worktree 等）始终可用，不需要写入依赖。旧清单中的 `agents`、`workspace`、`ssh`、`files`、`git`、`resources` 等核心 ID 会按宿主能力兼容处理；未知第三方插件不会被自动下载；拒绝依赖循环。 |
| `config` | 配置字段，支持 string / number / boolean、default、title、description、minimum、maximum、enum |
| `views` | `{id,title,location,entry}`；location 为 sidebar、panel 或 settings；HTML 须自包含 |

工作台核心能力包括项目/会话、Agent 注册中心与历史、Skills、文件预览、Git/Worktree、SSH/MCP、资源监控和外观设置；这些服务始终挂载，不会出现在插件列表，也不能被插件开关关闭。内置 Agent 提供者 `agent.codex`、`agent.claude`、`agent.opencode` 是独立的 Agent 插件；`pet` 是可选扩展。核心 RPC 由宿主统一注册，插件只能通过 `ctx.berth.call()` 调用宿主公开接口。新架构不支持旧版 Agent 单文件导入；升级时按发行说明备份旧版数据，不会静默删除旧数据。

## 后台 SDK

入口上下文为真正的 Cordis Context，可使用 `ctx.plugin()` / `ctx.effect()`；同一插件的所有副作用必须登记清理函数。初始化应在 5 秒内完成；长任务由命令启动，不能阻塞 apply。禁止在模块顶层启动进程或监听器，因为顶层代码无法由 Cordis 回收。其他依赖须打包进插件；Cordis 服务依赖可以由子插件声明。

| API | 用途 |
| --- | --- |
| `ctx.berth.id` / `dataDirectory` | 插件身份与持久数据目录；卸载保留此目录 |
| `ctx.berth.signal` | 作用域释放时 abort |
| `ctx.berth.command({name,description,inputSchema}, handler)` | 注册插件命令；同时进入 MCP 的动态工具列表；参数由 AJV 校验；`mcp:false` 可仅供自己的界面调用 |
| `ctx.berth.agent({id,definition})` | 同时注册 Agent 类型、原生适配和 Skills |
| `ctx.berth.source(contribution)` | 注册 Superagent 自定义信息源；清单需依赖当前 Superagent 提供者，见 [来源 SDK](ACP_SUPERAGENT.md) |
| `ctx.berth.effect(setup)` | setup 返回清理函数；异步 setup 请优先 `await ctx.effect(...)` |
| `ctx.berth.interval(callback,ms)` | 自动清理的同步定时器，至少 100 ms |
| `ctx.berth.call(method,params)` | 调用当前已启用功能的后台 RPC；MCP 命令继承调用方连接身份 |

命令名用小写 snake_case，不能把 `agentId` 用作业务参数；它由 MCP 保留为调用方标识。inputSchema 必须为 object。返回 JSON，最多 128 KiB，长结果应分页。MCP 工具名为 `extension_<稳定ID摘要>_<命令名>`；不要硬编码摘要，从 tools/list 获取。启停后支持 tools/list_changed 的客户端自动刷新，不支持的客户端需刷新或重连。SDK 不会为命令错误自动重放。

`definition` 与原有 Agent 配置一致：`name`、`command`、可选 `resumeCommand`、`integration: codex|claude|opencode`、`skills:{project,user}`、`plugin`。Skills 的项目路径必须为相对目录，用户路径为绝对路径或 `~/`；仅声明 CLI 真正使用的位置。历史脚本应作为 Cordis 插件包内的资源，通过 `plugin` 字段声明，不再使用独立的 Agent 类型导入入口。使用 `__dirname` 指向包内历史适配脚本；`plugin.runtime: node` 使用应用自带运行时。注册 ID 在更新中保持不变，应用为其派生稳定 Agent ID，已有会话和默认项不因重载变更。

使用旧版 JSON 历史示例的插件若提示 `Transcript must be a file under 16 MiB`，需要更新插件包内的历史脚本。当前[示例 JSON 适配器](../examples/plugin-template/plugin.cjs)处理最大 128 MiB（含）的对话文件。沿用现有插件 ID、Agent 注册 ID 和 CLI 配置，更新历史读取与发现的文件大小预算。开发目录在插件中心点击「重新加载」，已安装 ZIP 则安装同 ID 的新版插件包。

## UI 与桌面入口

HTML 视图通过独立本地协议加载，置于无 Node 的 sandbox iframe，不能联网或直接访问工作台。用 `await window.agentberth.call(command, params)` 调用**自己的**命令；不要加载外部 JS/CSS。sidebar / panel 入口显示在侧边栏并在主区打开，settings 视图在插件配置弹窗中展示，不再内嵌到设置页的插件卡片。主程序校验消息来源，不允许视图指定其他插件 ID。

操作反馈使用 `window.agentberth.notify('回复已发送', 'info')`，级别支持 `info`、`warning`、`error`（默认 `info`）。工作台会附上插件名称，统一放入右上角「通知与告警」，新通知展开 5 秒后收起，历史可重新打开。不要创建独立悬浮 toast。此桥接仅对 sandbox HTML 视图开放，原生 Web 页仍保持隔离。

`desktopEntry` 同样导出 Cordis 插件，通过 `require('electron')` 使用桌面 API。上下文提供 `ctx.desktop = {id,dataDirectory,call}`，每次配置和代码更新会释放旧作用域再加载新作用域。示例：

```js
exports.apply = ctx => {
  const { BrowserWindow } = require('electron');
  ctx.effect(() => {
    const win = new BrowserWindow({ width: 240, height: 200,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
    win.loadURL('data:text/html,<h1>My companion</h1>');
    return () => { if (!win.isDestroyed()) win.destroy(); };
  });
};
```

自定义宠物动作可以用自己的窗口与 GIF；现有桌宠的形象设置继续可用。框架不会伪造私有 Agent 的精确执行状态；需要官方事件源或用户选择的适配能力。不要静默修改全局 Agent 配置。

## 生命周期与验证

配置、启停、安装、卸载被串行处理；停用依赖会释放其依赖者的作用域，重新启用后自动恢复。若相关插件仍持有正在运行的终端、命令、历史读取或 Git 操作，修改会明确拒绝，绝不默默杀掉任务；其他无关插件可独立修改。配置和开发重载失败恢复旧后台模块及配置。卸载移除受管理的代码包，保留配置、数据与会话；开发模式绝不删除源目录。核心服务不可停用；Agent 提供者插件可独立启停，可选扩展只影响自身及声明依赖它的其他扩展。外部插件卸载后需重新选择包。

验证顺序：安装 → 读取短命令 → 应用配置 → 开发重载 → 故意语法错误并确认旧版仍工作 → 停用依赖并确认工具/视图消失 → 重新启用 → 卸载并检查定时器/监听器/窗口均释放 → 重启确认配置与原会话保留。为 Agent 接入额外验证 Skill 列表、导入/启停与原生历史恢复；不支持的能力保持未声明。

桌面入口在主进程独立激活，失败会显示在插件卡片中，修复后可重新加载；后台的回滚保证不代表跨进程的桌面窗口也能原样恢复。插件的异步清理也必须自行响应取消，框架无法终止恶意或阻塞事件循环的本机代码。

## ACP 与 Superagent

信息源从零接入、可运行示例和验收步骤见 [信息源开发指南](SUPERAGENT_SOURCE_DEVELOPMENT.md)。应用内插件中心 → Superagent → 配置 → 开发文档与工具提供查看、复制和导出入口。

可在 `definition.acp` 注册标准 ACP Agent，Skills 与接入一并声明；也支持界面直接添加。Superagent 使用选定的 ACP Agent。来源完全由插件扩展，不预装 GitHub、飞书。参见 [ACP 与 Superagent 开发指南](ACP_SUPERAGENT.md) 和可选本地示例 `examples/superagent-source-local`。


## 原生任务状态贡献

`ctx.berth.activity({ id, title, projectId, kind: 'superagent', status, label, updatedAt, targetSessionId?, managedSessionIds })` 发布轻量任务状态，不发送 prompt、输出或凭据。`id` 在插件内稳定；宿主自动隔离插件身份。`status` 使用 `idle / working / waiting / completed / error / unknown`，`updatedAt` 为毫秒时间戳。`managedSessionIds` 最多两项，用于将协调、执行会话聚合成一个任务；`targetSessionId` 为会话跳转目标。

同 ID 更新会覆盖当前状态。注册由 Cordis 作用域托管，停用或卸载自动移除；每插件最多 200 项，会优先淘汰旧的已完成/空闲条目。Superagent 已使用该接口，无需依赖桌宠插件本身；桌宠启用后读取宿主状态即可。此接口要求后台 API 45。


### 特性内部会话归属（API 48 起）

独立任务插件在创建会话前声明归属：

```js
ctx.berth.manageSessions({
  kind: 'superagent', projectId, taskId,
  sessionIds: [coordinatorSessionId, workerSessionId]
});
```

ID 均为 UUID，单次 1–2 个会话。宿主自动绑定调用插件 ID，持久记录 `Session.owner`，普通会话树与快速切换排除这些会话；插件通过自己的任务视图管理。不可接管其他任务、其他项目或 SSH 会话。此归属与临时 `activity` 独立，停用插件不会解除；删除会话时清除记录。插件需在任务检查点恢复时重新声明可识别的旧会话归属，并为重试后的历史记录保留查看和显式删除入口。


任务删除时调用 `ctx.berth.removeActivity(taskId)` 移除本插件对应的桌宠/侧栏待办状态。宿主按调用插件命名空间隔离，不能移除其他插件的状态；此操作不解除持久会话归属。


## 原生本机 Web 视图

当扩展需要嵌入已有 Web 应用而不是编写 HTML 沙箱视图时，清单可声明：

```json
{"id":"workbench","title":"原生工作台","location":"sidebar","web":{"command":"web"}}
```

`entry` 与 `web` 二选一。注册 `mcp: false` 的 `web` 命令，接收
`{action: "status" | "start" | "stop" | "restart", projectId?: string}`，返回：

```ts
{
  state: 'stopped' | 'starting' | 'running' | 'failed' | 'stopping',
  url: string | null, projectId: string | null, pid: number | null,
  exitCode: number | null, error: string | null, log: string,
}
```

`status` 不得启动或重启服务。启动应在创建进程后立即返回 `starting`，后台确定就绪后才返回
`running` 和 URL。宿主提供启停、重启、刷新页面和日志界面；默认显示项目选择，应用自带工作区管理时可在 `web` 中设置 `project: false`，此时启动命令不接收项目 ID。请对日志限长（最多
24000 字符）、隐藏认证 URL 中的令牌，并通过 `ctx.berth.effect()` 清理由扩展创建的进程。
服务退出须清除 URL；不得停止不属于扩展的进程。

宿主只接收本机 HTTP(S) URL，通过独立、持久化隔离的 Electron WebContentsView 显示
应用原生页面。页面没有 AgentBerth preload 和 Node 能力，不能调用宿主 RPC。可以使用
Cookie、相对静态资源及 WebSocket；无需绕过应用的 CSP 或嵌入限制。切换视图保留浏览器与
服务，插件停用或重载销毁浏览器并运行清理。不要向 MCP 暴露带令牌的状态命令。
