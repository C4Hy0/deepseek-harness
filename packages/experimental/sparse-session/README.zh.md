---
description: "降低长 Session 的内存占用并更快地打开它们：启用期间，只有 Agent 上下文使用的历史可用，已存储的 Session 日志保持完整。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-sparse-session

[English](README.md) | 中文

## 概述

降低长对话的内存占用，并更快地打开它们。启用此可选 bundle 期间，压缩过上下文的 Session 或子智能体只提供其 Agent 仍在使用的历史：较早的消息离开内存，也不再出现在 Web UI、搜索和导出中。已存储的 Session 日志保持完整不变，模型请求保持相同，关闭 bundle 后无需重启即可恢复完整历史。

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

插件注入 `sessionData`、`sessionPersistence` 和 `sessions`。它要求持久化后端支持[日志精简](../../session/session-persistence/README.zh.md#reduce-logs)，随附的 JSONL 后端支持。使用其他后端时，它记录一条警告，所有 Session 保持完整。

### 配置

profile patch 会替换该行的整个 `config`，因此修改其他字段时请保留 `directory`。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `directory` | 必填 | 用于加快打开速度的精简副本所在目录。 |
| `delayMs` | `2000` | 从压缩或恢复 Session 到释放较早历史之间的毫秒数。 |
| `completeLogReuseMs` | `15000` | 为读取方解码的完整日志在内存中保留的毫秒数，使随后从它启动的 Agent 只解码一次。 |
| `maxDecodedLogBytes` | `134217728`（128 MiB） | 打开一个已存储 Session 时在内存中保留的解码后日志文本的最大字节数。参见[打开时的内存限制](#memory-limit)。 |

<a id="what-is-available"></a>

### 哪些内容可用

历史从最后一条离开 Agent 上下文的消息之后开始，通常就是最近一次压缩摘要之前的那条消息之后。从未压缩过的 Session 没有这样的消息，因此保持完整。

| 读取方 | 该起点之前的事件 |
|---|---|
| Web UI | 不显示。翻页到此为止，并提示“更早的消息不可用”，轮次导航也不列出这些轮次。起点移动或 bundle 切换时，已打开的页面会自行更新。 |
| Session 查询、搜索以及使用它们的工具 | `readEvent` 和 `traceEvent` 返回 `SESSION_QUERY_EVENT_NOT_FOUND`；搜索和事件列表不包含它们。`readSession` 以 `historyStart` 报告起点。 |
| ZIP 和 Markdown 导出 | 以 HTTP 状态 409 拒绝，因为结果看起来会像是完整的。如果完整 Session 的 ZIP 下载包含这样的子智能体，下载会在到达该子智能体时失败。 |
| Session 数据和持久化句柄 | 返回保留 seq、类型、时间和结构但没有内容的事件，并以 `reduction.historyStart` 报告起点。 |
| DeepSeek Session 日志上传 | 停在第一条尚未上传且已失去内容的事件处；关闭 bundle 后继续。 |

投影和其他已注册状态，例如标题、token 用量、待办列表和子智能体目录，保持完整日志的值。分叉和分叉出的子智能体会得到完整的已存储历史，子级随后再次释放它。

<a id="memory-limit"></a>

### 打开时的内存限制

已存储日志是压缩的，因此中等大小的文件也可能解码为数 GB。`maxDecodedLogBytes` 限制打开 Session 期间同时保留的解码后文本：

| 日志 | 处理方式 |
|---|---|
| 存在已保存副本 | 只解码副本以及此后追加的内容。 |
| 没有副本，且日志在限制之内 | 将完整日志解码一次，然后精简。 |
| 没有副本，且日志超出限制 | 逐行读取日志两次，以找到历史起点并写出精简副本；随后从该副本打开 Session。完整日志从不进入内存。 |
| 仅可用历史就超出限制 | Session 不会打开。这涉及从未压缩过的 Session、事件极多的 Session，以及必须整体转换的旧 Session 格式日志。 |

无法打开的 Session 报告 `SESSION_LOG_TOO_LARGE`，在 Web UI 中为 `session/log-too-large`，其消息指明两种补救方法：提高 `maxDecodedLogBytes`，或关闭 bundle。不会为它写入或保留任何内容，其他 Session 及其搜索不受影响，采取任一补救方法后即可正常打开。没有已保存副本的日志会逐个打开，因此多个日志的占用不会相加。

该限制计算的是日志文本，而不是进程内存。在下面的测量中，使用默认值时进程峰值最多比空闲时高 550 MB。以小事件填满限制的日志需要更多内存；请按限制的约六倍规划。

### 切换 bundle

启用后立即覆盖活动的和已存储的 Session。关闭时会逐个重新读取每个活动 Session 的完整已存储日志，随后已打开的页面重新加载它。已存储的 Session 在下一次读取时就是完整的。无需重新加载或重启。如果此时无法读取某个活动 Session 的日志，插件会记录警告，该 Session 在关闭并重新打开后才显示较早的历史。

### 实测效果

在一台 2 核 Linux 机器上使用 Node.js 26 和一份合成日志测得：59,963 个事件（文本 124 MiB，压缩后 36.6 MiB），最近一次压缩之后剩余 508 个事件，略低于默认内存限制。查看取五次运行的中位数，恢复取三次运行的中位数；内存值为查看时的值。

| | 关闭 bundle | 启用，首次打开 | 启用，之后打开 |
|---|---|---|---|
| 打开以查看 | 2.0 s | 3.7 s | 1.1 s |
| 打开以恢复 Agent | 2.5 s | 2.5 s | 1.8 s |
| 之后占用的内存 | 132 MB | 17 MB | 17 MB |
| 进程内存峰值 | 343 MB | 448 MB | 206 MB |

超出默认内存限制的日志，在同一台机器上打开以查看。每个值为三次运行的中位数，但关闭 bundle 时较大的日志只打开了一次。

| | 关闭 bundle | 启用，首次打开 | 启用，之后打开 |
|---|---|---|---|
| 547 MiB 文本，264,246 个事件：时间 | 6.2 s | 23.5 s | 3.5 s |
| 进程内存峰值 | 958 MB | 415 MB | 319 MB |
| 1,095 MiB 文本，528,492 个事件：时间 | 13.6 s | 39.1 s | 6.9 s |
| 进程内存峰值 | 1,719 MB | 656 MB | 460 MB |

收益与最近一次压缩之前的历史量成正比。一份 7,623 个事件（文本 16 MiB）的日志，不使用 bundle 时打开耗时 0.41 s，有已保存副本时为 0.34 s。

### 失败情形

只有当已保存副本的校验和与已存储字节一致，且合并后的日志通过常规校验时，才会使用该副本。不一致的副本会被删除并记录警告，然后解码完整日志。无法写入副本时，插件记录警告，之后的打开会解码完整日志。如果某份日志精简后会重放出不同的模型上下文，它会保持完整，并记录警告。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

### 模块

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `Config`、向后端注册的精简器、活动 Session 的精简，以及卸载时的恢复 |
| [`src/reduce.ts`](src/reduce.ts) | 历史从哪里开始，以及较早的事件保留什么 |
| [`src/saved-copies.ts`](src/saved-copies.ts) | 精简副本的文件 |
| [`cordis.patch.yml`](cordis.patch.yml) | 可选的 bundle 行 |

### 精简后的事件

精简后的日志与已存储日志的事件数量相同。消息文本、推理、工具参数和结果、流、摘要，以及消息和工具事件中的长字符串会被移除；标识符、类型、surface 操作和事件之间的引用保留。因此日志仍通过同样的校验，并折叠出同样的 surface，插件在使用结果之前会检查这一点。[设计记录](../../../.agents/notes/implemented/architecture/2026-12-25-sparse-session-event-residency.zh.md)说明了为什么清空事件而不是丢弃事件。

有两类较早的事件在内存中保留内容，但没有任何历史读取方提供它们：仍在上下文中的消息，例如系统提示词；以及最近一次模型回答所依据的消息。第二类在下一次回答之后释放，因为 token 统计会把当前上下文与它们比较。

### 已保存的副本

`<directory>/<Session id 的摘要>.reduced.zst` 保存精简后的行、当时的已注册状态，以及它们所代表的已存储前缀：事件数、字节长度和 CRC-32。后端读取已存储字节，比较校验和，然后只解码此后追加的部分。目录模式为 `0700`，每个文件为 `0600`。取自已存储日志的副本供读取方使用；只有取自活动 Session（其 Agent 已注册全部状态）的副本才能同时供恢复的 Agent 使用。

插件随 Session 一起删除副本，启动时删除未知 Session 的副本，并在关闭时删除所有副本。

</details>

-----

<a id="model-experience"></a>
## 模型体验

无，因为模型请求来自 surface，而 surface 中的事件保留其内容。

#### KV Cache 影响

无；使用和不使用此 bundle 时，模型请求完全相同。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **首次打开更慢** —— 没有可用副本时，会先解码日志再精简。超出内存限制时会读取两次，耗时约为不使用 bundle 时的三到四倍。
- **并非所有操作都受限制** —— 分叉 Session 和关闭 bundle 会读取完整历史，与不使用 bundle 时相同。
- **长 Session 可能无法再次打开** —— 未经压缩就增长到超出限制的 Session 在活动期间仍可使用，但在提高限制或关闭 bundle 之前无法再次打开。
- **超出限制的损坏日志不会修复** —— 末尾有无效行的日志会报告为损坏，而较小的日志会略去这些行后打开。未完成的最后一次写入在两种情况下都会修复。
- **仍会完整读取已存储文件** —— 验证校验和需要读取每个已存储字节；节省的是解压、解析和内存。
- **信封留在内存中** —— 事件非常多的 Session 会为每个事件保留一个小对象，起点之前的日志在打开时仍会校验。
- **原始读取中仍有较早事件的少量数据** —— 工具名称、简短元数据，以及插件不了解的事件类型中的长字符串（例如标题）会留在清空后的事件里。没有任何历史读取方提供这些事件。
- **新状态可能阻塞一次事件循环** —— 在释放之后注册的状态，或没有版本且其值依赖已移除内容的状态，会在首次读取时从已存储日志同步折叠。
- **自动标题使用可用的历史** —— 为压缩过的 Session 重新生成标题时，不再能看到最初的消息。
- **图片文件仍可访问** —— 附件存储在 Session 日志之外，此 bundle 不处理它们。

<a id="dev-note"></a>
### 开发说明

<details>
<summary>维护者的工作上下文 — 点击展开</summary>

`tests/reduce.spec.ts` 覆盖切分点以及清空后的事件保留什么；`tests/sparse-session.spec.ts` 在真实存储、压缩、Agent loop、查询和分叉子智能体上比较使用与不使用插件的运行，并损坏已保存的副本；`tests/composition.spec.ts` 组合随附的 `cordis.patch.yml`；`apps/web/tests/sparse-session.e2e.ts` 在页面显示该 Session 时通过插件管理器启用和关闭 bundle。内存限制在插件和后端的 spec 中各有单独一节，把逐行读取的日志与一次性读取的同一份日志进行比较。后端部分由 `packages/session/session-persistence-jsonl/tests/reduced-logs.spec.ts` 覆盖。

</details>
