---
description: "以很少的内存快速打开任意大小的 Session：启用期间，已存储的 Session 会在后台预先准备，只有 Agent 上下文使用的历史可用，已存储的 Session 日志保持完整。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-sparse-session

[English](README.md) | 中文

## 概述

降低长对话的内存占用，并更快地打开它们。启用此可选 bundle 期间，它会在后台准备已存储的 Session，使其在几分之一秒内打开，并逐页读取大到内存放不下的 Session。压缩过上下文的 Session 或子智能体只提供其 Agent 仍在使用的历史：较早的消息离开内存，也不再出现在 Web UI、搜索和导出中。已存储的 Session 日志保持完整不变，模型请求保持相同，关闭 bundle 后无需重启即可恢复完整历史。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用此包

在 GUI 中打开插件页，点击“更多”打开“实验性插件”，然后启用“稀疏会话”。安装时此 bundle 默认关闭；[插件管理页](../../client/ui-plugin-manager/README.zh.md#use-this-package)说明“更多”中的 bundle 如何列出和启用。

此 bundle 插入一个 Host 行，显式组合也可以挂载它：

```yaml
- id: sparse-session
  name: '@deepseek-ai/dsh-sparse-session'
  config:
    directory: !!js dshHomePath('cache', 'sparse-session')
```

插件注入 `sessionData`、`sessionPersistence` 和 `sessions`，在挂载了 `workspaceRegistry` 服务时读取其归档，并在 [Subagent Archive](../subagent-archive/README.zh.md) bundle 启用时向它查询哪些子智能体已归档。它要求持久化后端支持[日志精简](../../session/session-persistence/README.zh.md#reduce-logs)，随附的 JSONL 后端支持。使用其他后端时，它记录一条警告，所有 Session 保持完整。

### 配置

profile patch 会替换该行的整个 `config`，因此修改其他字段时请保留 `directory`。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `directory` | 必填 | 打开 Session 所用副本的目录。 |
| `delayMs` | `2000` | 从压缩或恢复 Session 到释放较早历史之间的毫秒数。 |

内存中保留多少日志文本不可配置，因为它取决于当时的空闲内存；参见[打开与内存](#memory)。

<a id="what-is-available"></a>

### 哪些内容可用

历史从最后一条离开 Agent 上下文的消息之后开始，通常就是最近一次压缩摘要之前的那条消息之后。从未压缩过的 Session 没有这样的消息，因此保持完整。

| 读取方 | 该起点之前的事件 |
|---|---|
| Web UI | 不显示。翻页到此为止，并提示“更早的消息不可用”，轮次导航也不列出这些轮次。起点移动或 bundle 切换时，已打开的页面会自行更新。 |
| Session 查询、搜索以及使用它们的工具 | `readEvent` 和 `traceEvent` 返回 `SESSION_QUERY_EVENT_NOT_FOUND`；搜索和事件列表不包含它们。`readSession` 以 `historyStart` 报告起点。 |
| ZIP 和 Markdown 导出 | 以 HTTP 状态 409 拒绝，因为结果看起来会像是完整的。如果完整 Session 的 ZIP 下载包含这样的子智能体，下载会在到达该子智能体时失败。 |
| 内存中的 Session 事件和持久化句柄 | 返回保留 seq、类型、时间和结构但没有内容的事件，并以 `reduction.historyStart` 报告起点。 |
| 调用 Session 或其数据的 `readEvents()` 的插件 | 得到完整事件。较早的事件为该次调用从已存储日志读取，不会留在内存中，因此例如 [auto-review](../auto-review/README.zh.md) 仍能得知压缩所替换的指令。 |
| DeepSeek Session 日志上传 | 停在第一条尚未上传且已失去内容的事件处；关闭 bundle 后继续。 |

投影和其他已注册状态，例如标题、token 用量、待办列表和子智能体目录，保持完整日志的值。分叉和分叉出的子智能体会得到完整的已存储历史，子级随后再次释放它。

<a id="memory"></a>

### 打开与内存

已存储日志是压缩的，因此中等大小的文件也可能包含数 GB 文本。任何 Session 都不会因大小而被拒绝打开。打开方式取决于其日志：

| 日志 | 处理方式 |
|---|---|
| 存在副本 | 从副本打开 Session。副本生成之后存储的事件从日志读取。 |
| 没有副本，日志较小 | 在内存中解码日志，随后生成副本。 |
| 没有副本，日志较大 | 日志分片经过内存，同时校验其事件并写入副本；然后从副本打开 Session。 |

小副本的事件照常保留在内存中。大副本的事件留在磁盘上，每个压缩页约含 64 KiB 文本：内存为每个事件保留两个字节，并保留有限数量的页，事件在被使用时才读取。从未压缩过的 Session、有数百万事件的 Session，以及日志为旧格式的 Session 也以这种方式打开。旧格式日志在 Session 恢复运行之前保留完整历史，恢复运行时会转换该日志。

限制取决于空闲内存：取系统或容器为进程剩余的内存与 JavaScript 堆还能增长的量中较小者，最多每 250 ms 测量一次。

| 限制 | 占空闲内存的份额 | 最少 | 最多 |
|---|---|---|---|
| 一次解码的日志文本 | 1/32 | 2 MiB | 64 MiB |
| 事件全部保留在内存中的副本的文本 | 1/256 | 1 MiB | 8 MiB |
| 为下一次读取保留的页，所有 Session 合计 | 1/64 | 4 MiB | 48 MiB |

解码后的事件约占其文本的三到四倍。单个事件始终必须能放入内存。空闲内存少于 256 MiB 时，活动 Session 也会把事件移到各自的副本中。

<a id="background"></a>

### 在后台准备

启用之后以及每次启动时，此 bundle 会为所有已存储的 Session 生成副本，从最新的开始，[归档](../../workspace/workspace/README.zh.md)中的除外。它还会准备离开归档的 Session，以及关闭时存储了较多新内容的 Session。已与日志相符的副本会保留。

启用 [Subagent Archive](../subagent-archive/README.zh.md) 时，准备过程还会跳过已归档的子智能体及其创建的子智能体，且不读取它们的日志。轮到某个等待中的 Session 时会再查询一次。没有该插件时，任何子智能体都不算已归档，全部都会准备。

一次只准备一个 Session，每段工作约 8 ms，中间有停顿，使 Host 保持响应。准备过程不取得写所有权，只读取当时已存储的内容，因此 Agent 或其他进程正在写入的 Session 既不会被阻塞，也不会被改变。如果用户在 Web UI 中打开一个 Session，它会排到仍在等待的 Session 之前；如果它已经在准备，打开操作会直接使用其结果。空闲内存少于 256 MiB 时准备会等待；在剩余磁盘空间将少于 2 GiB 之前，准备会停止并记录警告。无法读取的 Session 会尝试两次，记录到日志后跳过。Host 日志会说明准备了多少个 Session。

### 切换 bundle

启用后立即覆盖活动的和已存储的 Session。关闭时会逐个重新读取每个活动 Session 的完整已存储日志，随后已打开的页面重新加载它。已存储的 Session 在下一次读取时就是完整的。无需重新加载或重启。如果此时无法读取某个活动 Session 的日志，插件会记录警告，该 Session 在关闭并重新打开后才显示较早的历史。

### 实测效果

在一台 2 核 Linux 机器上使用 Node.js 26 和合成日志测得：打开 Session 以查看，并读取其投影和第一页。每个值为三次运行的中位数；进程空闲时约占 115 MB。

| Session | 关闭 bundle | 没有副本 | 已准备 |
|---|---|---|---|
| 16 MiB 文本，已压缩，7,623 个事件 | 0.32 s，176 MB | 0.43 s，190 MB | 0.12 s，137 MB |
| 74 MiB，已压缩，35,571 个事件 | 0.90 s，272 MB | 5.1 s，361 MB | 0.37 s，181 MB |
| 1,095 MiB，已压缩，528,492 个事件 | 11.1 s，1,766 MB | 60.2 s，455 MB | 0.09 s，152 MB |
| 1,091 MiB，从未压缩，527,801 个事件 | 11.1 s，1,752 MB | 29.0 s，299 MB | 0.13 s，157 MB |
| 1,050 MiB，格式版本 3，124,800 个事件 | 6.6 s，2,057 MB | 22.1 s，392 MB | 0.10 s，134 MB |
| 309 MiB，4,006,000 个事件（单次运行） | 20.7 s，1,220 MB | 43.6 s，519 MB | 0.96 s，418 MB |

内存值为整个进程的峰值。

“没有副本”指未经任何准备的打开；它会留下副本。把 JavaScript 堆限制为 256 MiB 时，上述每份日志仍能打开，进程峰值最多为 391 MB；而关闭 bundle 时，1,091 MiB 的日志会耗尽内存。

恢复运行会读取上下文中的消息以统计 token，因此耗时取决于上下文，而不是日志：

| Session | 关闭 bundle | 已准备 |
|---|---|---|
| 74 MiB，已压缩 | 1.2 s，273 MB | 0.80 s，189 MB |
| 1,095 MiB，已压缩 | 16.2 s，1,745 MB | 1.3 s，355 MB |
| 1,091 MiB，全部在上下文中 | 69.9 s，2,089 MB | 10.6 s，482 MB |

在后台准备两份约 1.1 GiB 的日志用时 分别为 157 s 和 72 s，事件循环的单次阻塞从未超过 90 ms。

### 失败情形

只有当已存储日志自副本生成以来没有变化，或仍以相同字节开头（由 CRC-32 判断）时，才会使用该副本。每个页和索引都带有校验和。损坏的副本或代表另一份日志的副本会被删除并记录警告，然后重新生成。如果某个页在 Session 使用期间变得不可读，读取其中的事件会以 `SESSION_EVENT_PAGE_UNREADABLE` 失败；已存储日志不受影响，重新打开后该 Session 即可正常使用。

无法使用该目录时，页会写入系统的临时目录并记录警告，之后的打开必须再次读取日志。如果某份日志精简后会重放出不同的模型上下文，它会保持完整，并记录警告。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

### 模块

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `Config`、向后端的注册、活动 Session，以及卸载时的恢复 |
| [`src/analysis.ts`](src/analysis.ts) | 对日志的一次遍历，找到切分点并折叠已注册状态 |
| [`src/reduce.ts`](src/reduce.ts) | 历史从哪里开始，以及较早的事件保留什么 |
| [`src/background.ts`](src/background.ts) | 已存储 Session 的准备 |
| [`src/memory.ts`](src/memory.ts) | 由空闲内存得出的限制 |
| [`cordis.patch.yml`](cordis.patch.yml) | 可选的 bundle 行 |

### 精简后的事件

精简后的日志与已存储日志的事件数量相同。消息文本、推理、工具参数和结果、流、摘要，以及消息和工具事件中的长字符串会被移除；标识符、类型、surface 操作和事件之间的引用保留。因此日志仍通过同样的校验，并折叠出同样的 surface，后端在使用结果之前会检查这一点。[设计记录](../../../.agents/notes/implemented/architecture/2026-12-25-sparse-session-event-residency.zh.md)说明了为什么清空事件而不是丢弃事件。

有两类较早的事件在内存中保留内容，但没有任何历史读取方提供它们：仍在上下文中的消息，例如系统提示词；以及最近一次模型回答所依据的消息。第二类在下一次回答之后释放，因为 token 统计会把当前上下文与它们比较。

### 副本

后端负责生成、检查和打开副本；文件说明见[其 README](../../session/session-persistence-jsonl/README.zh.md#copies)。`<directory>/<Session id 的摘要>.pages` 以页的形式保存事件，并保存已注册状态、surface 以及日志校验在该处的状态，因此打开时不会重复这些工作。日志增长后会从其副本继续：只从日志读取新事件。目录模式为 `0700`，每个文件为 `0600`。

压缩过的 Session 的副本保存 Agent 仍在使用的内容。从未压缩过的 Session 的副本保存全部内容，占用的磁盘空间与其已存储日志大致相同。

副本随其 Session 一起删除。未知 Session 的副本和崩溃进程遗留的文件在启动时删除，所有副本在关闭 bundle 时删除。

</details>

-----

<a id="model-experience"></a>
## 模型体验

无，因为模型请求来自 surface，而 surface 中的事件保留其内容。

#### KV Cache 影响

无；使用和不使用此 bundle 时，模型请求完全相同。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **没有副本时打开更慢** —— 大日志会先经过校验并写入副本，耗时约为不使用 bundle 时的三到六倍。
- **副本占用磁盘空间** —— 合计约等于从未压缩过的 Session 的已存储日志。
- **准备过程占用处理器时间** —— 在每个 Session 都有副本之前约占一个核心的 40%，关闭再启用 bundle 之后会重新进行。
- **不准备已归档的 Session 和子智能体** —— 它们像任何没有副本的 Session 一样打开，归档前已生成的副本会保留。恢复的子智能体会在下次于 Web UI 中打开时或下次启动时准备。
- **查询已归档的子智能体可能为其创建者生成副本** —— 当没有缓存状态能说明某个子智能体是否已归档时，会读取其创建者的日志，即使创建者位于 Session 归档中，也会保存它的副本。
- **最大的事件和上下文留在内存中** —— 事件作为整体读取，Agent 会保留它发送的消息。
- **恢复运行时统计 token 会阻塞事件循环** —— 持续时间等于读取上下文中消息所需的时间；不使用 bundle 时，同样的工作在完整解码之后进行。
- **新状态可能阻塞一次事件循环** —— 在副本生成之后注册的状态，或没有版本且其值依赖已移除内容的状态，会在首次读取时从已存储日志同步折叠。首次恢复压缩过的 Session 时，这也包括只有运行中的 Agent 才注册的状态。
- **某些视图随轮次数量增长** —— 轮次大纲和类似投影为每个轮次保留一个条目，并在每个轮次复制全部条目，无论是否使用 bundle。一份 100,000 个轮次的日志用 168 s 完成准备，之后在 0.5 s 内打开；不使用 bundle 时，查看它会阻塞事件循环 130 s。
- **在少见的 Node.js 构建上只有随附的解码器有界** —— 缺少 Node.js 的私有 Zstandard 接口时，每个压缩帧会整体解压。
- **插件需要等待较早的事件** —— `readEvents()` 从已存储日志的开头解码到所请求范围的末尾；对于含 180 MB 文本的日志，读取全部 79,000 个事件用了 7 秒。同步读取事件的插件得到的较早事件没有内容。
- **原始读取中仍有较早事件的少量数据** —— 工具名称、简短元数据，以及插件不了解的事件类型中的长字符串（例如标题）会留在清空后的事件里。没有任何历史读取方提供这些事件。
- **自动标题使用可用的历史** —— 为压缩过的 Session 重新生成标题时，不再能看到最初的消息。
- **图片文件仍可访问** —— 附件存储在 Session 日志之外，此 bundle 不处理它们。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文 — 点击展开</summary>

`tests/reduce.spec.ts` 覆盖切分点以及清空后的事件保留什么；`tests/sparse-session.spec.ts` 在真实存储、压缩、Agent loop、查询和分叉子智能体上比较使用与不使用插件的运行，损坏副本，并在后台准备已存储的 Session；`tests/auto-review.spec.ts` 在压缩替换了用户指令之后审查工具调用；`tests/composition.spec.ts` 组合随附的 `cordis.patch.yml`；`apps/web/tests/sparse-session.e2e.ts` 在页面显示该 Session 时通过插件管理器启用和关闭 bundle。spec 会替换这些限制，使小日志走大日志的路径，并与内存中的同一份日志比较。`packages/session/session-persistence-jsonl/tests/reduced-logs.spec.ts` 和 `event-pages.spec.ts` 覆盖副本，`packages/core/session/tests/paged-events.spec.ts` 覆盖事件数组。

</details>
