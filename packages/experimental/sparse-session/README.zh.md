---
description: "降低长 Session 的内存占用：内存中只保留 Agent 上下文使用的事件，较早事件的 payload 按需从私有临时文件读回。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-sparse-session

[English](README.md) | 中文

## 概述

降低长对话的内存占用。启用这个可选 bundle 后，上下文经过压缩的 Session 或 subagent 会释放已离开上下文的事件的 payload；这些 payload 移到私有临时文件，在需要时读回。已存储的 Session 日志、模型请求以及所有 Session 读取都保持不变。代价是临时磁盘空间、打开超大 Session 时变慢，以及每次使用旧 payload 时的一次同步磁盘读取。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在 GUI 中打开“插件”页，点击“更多”打开“实验性插件”，然后启用“稀疏会话”。安装默认附带此 bundle 但不启用；“更多”中的 bundle 如何列出和启用由[插件管理页](../../client/ui-plugin-manager/README.zh.md#use-this-package)说明。启用时也会覆盖已经处于活动状态的 Session；此时仅在查看中的 Session 会在下次打开时被覆盖。停用后不再继续卸载；已卸载的事件只要仍被引用就一直可读，之后打开的 Session 与没有此 bundle 时一样保留在内存中。

该 bundle 插入一个 Host 行，显式组合也可以挂载它：

```yaml
- id: sparse-session
  name: '@deepseek-ai/dsh-sparse-session'
  config:
    directory: !!js dshHomePath('cache', 'sparse-session')
```

插件注入 `sessionData` 和 `sessions`，可与任何持久化后端配合使用。它要求 Session 数据实现 [`substituteEvents`](../../core/session-data/README.zh.md#replace-held-events)，随附的 provider 已经实现。

### 配置

profile patch 会替换该行的整个 `config`，因此修改其他字段时要保留 `directory`。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `directory` | 必填 | 创建 payload 文件的目录。如果位于内存文件系统，例如 `tmpfs` 的 `/tmp`，卸载不会节省内存。 |
| `recentEvents` | `256` | 每个 Session 中无论上下文是否使用都留在内存的最新事件数。 |
| `minPayloadBytes` | `256` | 序列化长度低于此值的 payload 留在内存中。 |
| `readCacheBytes` | `1048576` | 每个 Session 在内存中保留的已读回 payload 的最大序列化字节数。最近一个始终保留。 |
| `writeBatchBytes` | `1048576` | 释放对应事件之前写入的序列化字节数。 |
| `delayMs` | `2000` | 触发原因出现到对活动 Session 执行一次处理之间的毫秒数，使只扫描一次恢复后 Session 的消费方能在内存中完成扫描。 |

<a id="what-stays-in-memory"></a>

### 哪些内容留在内存中

| Session | 内存中 | 磁盘上，按需读取 |
|---|---|---|
| 活动 Session，包括 subagent | 模型可见 surface 上的事件、最新的 `recentEvents` 个事件、小于 `minPayloadBytes` 的 payload，以及每个事件的信封字段（`type`、`seq`、`time`、`surfaceOp`、`sourceEventSeqs`） | 其他所有事件的 `data` |
| 仅为读取而打开的 Session，例如没有 Agent 运行时在 GUI 中显示的 Session | 最新的 `recentEvents` 个事件、小 payload 以及每个信封 | 其他所有事件的 `data` |

对活动 Session 的处理在以下情况后执行：压缩或其他 surface 替换之后；恢复带有已存储历史的 Session 之后；以及自上次处理以来有超过 `recentEvents` 个事件离开最新范围时。为读取而打开的数据在 open 返回之前完成卸载。已注册的 Session 状态（例如 projection）会在事件离开内存之前完成折叠，并留在内存中。

### 失败

无法创建或写入 payload 文件时，例如磁盘已满，Session 会把剩余事件保留在内存中，行为与没有此 bundle 时相同，插件记录一条警告。读回 payload 时会用校验和验证。如果无法原样读回，读取会抛出代码为 `SPARSE_SESSION_PAYLOAD_UNREADABLE` 的 `HarnessError`，而不会返回其他内容；已存储的 Session 日志不受影响，重新打开 Session 会再次读取它。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 模块

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `Config`、Session 监听器以及处理的调度 |
| [`src/offload.ts`](src/offload.ts) | 一次处理移动哪些事件，以及先写入后替换的顺序 |
| [`src/cold-payloads.ts`](src/cold-payloads.ts) | payload 文件、其索引和读缓存，以及从中读取的事件 |
| [`cordis.patch.yml`](cordis.patch.yml) | 可选 bundle 行 |

### 已卸载的事件

已卸载的事件是一个冻结对象，带有原来的信封字段和一个可枚举的 `data` 访问器。属性顺序、展开、`JSON.stringify`、`structuredClone` 和 `snapshotJsonValue` 的结果都与原事件相同，因此同步历史读取方无需改动，而按 `type` 选择事件的读取方不会读取磁盘。它返回的 payload 是深度冻结的，但在读缓存丢弃上一个对象之后会是一个新对象。插件把这些事件交给 `ReadonlySessionData.substituteEvents`，由它在 Session 的数据以及 surface 读取的日志中完成替换。[设计记录](../../../.agents/notes/implemented/architecture/2026-12-25-sparse-session-event-residency.zh.md)解释了为什么这需要在 Session 数据中提供替换操作，而不是另一个 `sessionData` provider。

一个批次完整写入之后才会替换其中的事件，因此每个事件的 payload 始终在内存或文件中。surface 只会增加新追加的事件，所以离开 surface 的事件不需要再回来。

### payload 文件

每个 Session 数据对象拥有一个文件，在首次卸载时以 `0600` 模式创建，并在写入任何 payload 之前解除链接。其内容只能通过本进程访问，进程结束时（包括崩溃后）由操作系统释放。Session 数据在其 Session 关闭以及此插件卸载之后仍然可读，因此该文件在最后一个从中读取的事件被垃圾回收时关闭。文件保存的是副本：插件从不打开、读取或写入已存储的 Session 日志。

### 后端副本

卸载之后，插件调用 `sessionPersistence.releaseDecodedLog(id)`，否则 JSONL 后端会在内存中保留最近两份解码后的日志，并与 Session 共享其中的事件。

</details>

-----

<a id="model-experience"></a>
## 模型体验

无，因为已卸载的事件保持其内容不变，并且从不属于推导模型请求的 surface。

#### KV 缓存影响

无；启用与不启用此 bundle 时模型请求完全相同。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **打开时仍会完整加载一次日志** —— 持久化后端在打开时解码完整日志，因此打开大型 Session 会短暂需要与没有此 bundle 时相同的内存。
- **信封字段留在内存中** —— 事件数量非常多的 Session 会为每个事件保留约一百字节。
- **恢复的 Session 在首次写入之前可能保留一份后端副本** —— 写句柄会保留其解码的日志，直到首次追加。恢复时通常会立即追加一个标记；如果已存储的日志已经以该标记结尾，副本会保留到下一个事件。
- **读取旧 payload 时会阻塞事件循环** —— 读取全部旧 payload 的消费方，例如完整导出或对每次工具调用的自动审查，会按其读取的 payload 量成比例变慢。
- **不卸载 projection 和其他派生状态** —— 复制了事件内容的状态会把该副本保留在内存中。
- **磁盘空间由垃圾回收释放** —— 已关闭 Session 的文件会占用空间，直到其事件被回收或进程结束，并且不会出现在目录列表中。
- **第三方 Session 数据** —— 类中没有 `substituteEvents` 的数据留在内存中。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>供维护者使用的工作上下文——点击展开</summary>

`tests/cold-payloads.spec.ts` 覆盖事件相等性、已解除链接的文件、读缓存和读取失败；`tests/sparse-session.spec.ts` 在真实存储、压缩、Agent loop 和 fork 的 subagent 上比较启用与不启用插件的运行，包括逐字节相同的已存储日志；`tests/composition.spec.ts` 通过 profile patch 路径和 Loader 组合随附的 `cordis.patch.yml`；`apps/web/tests/sparse-session.e2e.ts` 在有 Agent 驻留的情况下，通过运行中 Web Host 的插件管理器启用和停用该 bundle。要针对所有历史消费方检查一项改动，可临时在 `SessionStore` 构造函数中以全部为 `0` 的限制挂载插件，并运行 core、session、compaction 和 subagent 测试套件：只有固定对象标识、惰性折叠或待触发计时器的测试可以失败。

</details>
