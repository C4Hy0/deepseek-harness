---
description: "从 Session 面板或通过智能体工具归档不再需要的子智能体：它们从用户和模型看到的子智能体列表中移除，名称可供新的子智能体使用，并且可以恢复。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-subagent-archive

[English](README.md) | 中文

## 概述

归档 Session 不再需要的子智能体。已归档的子智能体会从 Session 面板、面包屑树和 `list_agents` 中消失，新的子智能体可以使用它的名称。不会删除任何内容：已归档的子智能体保留在单独的列表中，随时可以恢复。用户在 GUI 中归档和恢复，智能体则通过三个工具对其下的子智能体执行这些操作。此可选 bundle 默认关闭。

## 目录

- [使用此包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延后工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用此包

在 GUI 中打开插件页，点击“更多”打开“实验性插件”，然后启用“归档子智能体”。之后，Session 面板中每个未在工作的子智能体行都有归档按钮，已归档的子智能体显示在“已归档的子智能体”一节中，并带有恢复按钮。

此 bundle 插入一行，显式组合也可以挂载它：

```yaml
- id: subagent-archive
  name: '@deepseek-ai/dsh-subagent-archive'
```

### 归档的作用

- 该子智能体以及它创建的每个子智能体都会离开 Session 面板、面包屑树和 `list_agents`。它的 Session 和已存储日志不变，打开其父级或列出父级的子智能体时也不读取该日志。
- 发给它的消息、提示词以及模型选择会被拒绝，并说明它已归档。
- 它的名称被释放。下一个请求该名称的子智能体会得到它。

正在活动的子智能体，或创建了活动子智能体的子智能体，不能归档。恢复会重新列出该子智能体。如果期间有同级子智能体占用了它的名称，恢复后的子智能体会以带编号的名称显示，例如 `worker-2`。

归档和恢复都会向父级日志追加一条记录，因此都需要父级 Session。已存储的父级会先被打开。

### 智能体工具

| 工具 | 参数 | 结果 |
|---|---|---|
| `archive_agent` | `agent`：`list_agents` 显示的名称，或 Session id | 已归档子智能体的 `id`，供 `restore_agent` 使用 |
| `list_archived_agents` | 无 | 调用方可以恢复的每个已归档子智能体的 `id`、最近的 `name` 和 `description` |
| `restore_agent` | `id` | 该子智能体现在所列的 `name` |

智能体只能触及自己之下的子智能体：它自己的子级，以及其子智能体创建的子智能体。无论使用名称还是 Session id，它都不能归档或恢复自己、自己的创建者、同级，或另一个 Session 的子智能体。因此子智能体管理自己的子级，其创建者也可以管理它们。这些工具从调用方开始沿已存储目录查找目标，并以 `SUBAGENT_NOT_OWNED` 拒绝查找未到达的一切。

这些工具从不打开 Session。当更深层子智能体的创建者未处于活动状态时，`archive_agent` 会拒绝，并建议整体归档该创建者或请它自行归档，而 `list_archived_agents` 会略去它的已归档子智能体。智能体可以恢复用户归档的子智能体，反之亦然。

### Remote 方法

| 方法 | 结果 |
|---|---|
| `subagentArchive.archive({ parentSessionId, childSessionId })` | 归档该子智能体；它或它创建的子智能体处于活动状态时返回 `subagentArchive/active` |
| `subagentArchive.restore({ parentSessionId, childSessionId })` | 重新列出它 |

父级目录中没有该子智能体时，两者都返回 `subagentArchive/not-found`；子智能体已处于所请求的状态时，不做任何改变。

Host 插件可以用 `ctx.subagentArchive.isArchivedSubagent(id)` 查询某个子智能体或其某个创建者是否已归档。它不会打开任何 Agent。[Sparse Session](../sparse-session/README.zh.md) 在准备已存储的 Session 时用它跳过已归档的子智能体。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部细节 — 点击展开</summary>

### 已存储日志中的名称

如果已存储日志在同一父级的子级中重复使用某个子智能体名称，则此版本和任何更早的版本都无法打开它。因此已存储目录始终得到唯一的名称，插件另行记录显示哪个名称：

| 步骤 | 已存储目录 | 此插件的记录 | 显示 |
|---|---|---|---|
| 创建 `worker` | `worker` | — | `worker` |
| 归档它 | — | `archived` | — |
| 再次创建 `worker` | `worker-2` | `named`：`worker` | `worker` |

不使用插件时，或在不了解此插件的版本中，同一份日志可以打开，并把两个子智能体列为 `worker` 和 `worker-2`。如果 Host 在目录事件和 `named` 记录之间停止，新的子智能体显示为 `worker-2`。

### 模块

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 归档操作及其 Remote 方法，以及所显示名称的记录器 |
| [`src/tools.ts`](src/tools.ts) | 智能体工具，以及调用方可触及哪些子智能体 |
| [`src/error.ts`](src/error.ts) | 带错误码的失败 |
| [`src/projection.ts`](src/projection.ts) | 从记录折叠出的 `subagentCatalogPresentation` 投影 |
| [`src/client/`](src/client) | 行控件、已归档列表和失败通知 |

[`dsh-subagent`](../../subagent/subagent/README.zh.md#archived-subagents) 把该投影应用于列表、名称查找和名称保留。分叉继承的记录会被忽略，因为分叉不拥有其来源的子智能体。

</details>

-----

<a id="model-experience"></a>
## 模型体验

### 工具 schema

#### 模型看到什么

生成的 [schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-subagent-archive) 定义了 `archive_agent`、`list_archived_agents` 和 `restore_agent`。此 bundle 启用期间，每个智能体（包括子智能体）都会看到它们，除非工具过滤器将其移除。

#### Token 影响

每次请求的 schema 成本固定，与子智能体数量无关。

#### KV Cache 影响

此 bundle 保持启用或关闭期间前缀稳定。切换它会改变下一次请求的工具定义。

### 归档结果

#### 模型看到什么

`archived agent <agent>; restore it with id <id>`、`restored agent <id> as <name>`，以及每个已归档子智能体一行 `<id> — <name> — <description>`，或 `No archived agents.`。拒绝以错误结果返回，说明原因，并在有下一步时给出下一步。

#### Token 影响

每次调用一行简短文本；列表随已归档子智能体的数量增长。

#### KV Cache 影响

仅追加；每个结果都位于可重用的请求前缀之后。

### 子智能体列表和查找结果

#### 模型看到什么

`list_agents` 不列出已归档的子智能体，并把重新使用的名称列给其新的所有者，消息也会到达该所有者。按 Session id 指定已归档子智能体的调用会失败，并返回 `subagent "<id>" is archived; restore it first, or start a new subagent instead`。

#### Token 影响

每个已归档的子智能体都会在之后的 `list_agents` 结果中省去自己的一行。

#### KV Cache 影响

仅追加；只有之后工具调用的结果不同，它们位于可重用的请求前缀之后。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **bundle 关闭时名称不同** —— 此时重新使用的名称又属于已归档的子智能体，其新所有者以带编号的名称列出。在这种状态下发往该名称的消息会到达旧的子智能体。重新启用 bundle 会恢复所显示的名称。
- **未活动的子智能体之下** —— 只有当某个子智能体处于活动状态时，用户或智能体才能归档和恢复它自己的子级，因为相应记录属于它的日志。
- **默认名称不会重新使用** —— 未指定名称创建的子智能体仍会得到第一个从未被任何同级（无论是否归档）使用过的 `agent-N`。
- **工具没有单独的开关** —— 此 bundle 始终提供它们；智能体 preset 或委派的工具过滤器可以移除它们。
- **旧消息中提到的名称** —— 对话中较早的消息保留其写入时所显示的名称。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文 — 点击展开</summary>

`tests/archive.host.spec.ts` 在真实存储和派生子智能体上覆盖归档，包括在没有插件的情况下重新打开同一份日志；`tests/tools.host.spec.ts` 覆盖工具，尤其是调用方可触及哪些子智能体；`tests/controls.client.spec.tsx` 覆盖浏览器部分；`apps/web/tests/subagent-archive.e2e.ts` 在浏览器中归档并恢复一个子智能体。

</details>
