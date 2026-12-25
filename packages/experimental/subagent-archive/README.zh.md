---
description: "归档不再需要的子智能体：它们从用户和模型看到的子智能体列表中移除，名称可供新的子智能体使用，并且可以恢复。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-subagent-archive

[English](README.md) | 中文

## 概述

归档 Session 不再需要的子智能体。已归档的子智能体会从 Session 面板、面包屑树和 `list_agents` 中消失，新的子智能体可以使用它的名称。不会删除任何内容：已归档的子智能体保留在单独的列表中，随时可以恢复。此可选 bundle 默认关闭。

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

- 该子智能体以及它创建的每个子智能体都会离开 Session 面板、面包屑树和 `list_agents`。它的 Session 和已存储日志不变。
- 发给它的消息、提示词以及模型选择会被拒绝，并说明它已归档。
- 它的名称被释放。下一个请求该名称的子智能体会得到它。

正在活动的子智能体，或创建了活动子智能体的子智能体，不能归档。恢复会重新列出该子智能体。如果期间有同级子智能体占用了它的名称，恢复后的子智能体会以带编号的名称显示，例如 `worker-2`。

归档和恢复都会向父级日志追加一条记录，因此都需要父级 Session。已存储的父级会先被打开。

### Remote 方法

| 方法 | 结果 |
|---|---|
| `subagentArchive.archive({ parentSessionId, childSessionId })` | 归档该子智能体；它或它创建的子智能体处于活动状态时返回 `subagentArchive/active` |
| `subagentArchive.restore({ parentSessionId, childSessionId })` | 重新列出它 |

父级目录中没有该子智能体时，两者都返回 `subagentArchive/not-found`；子智能体已处于所请求的状态时，不做任何改变。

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
| [`src/index.ts`](src/index.ts) | Remote 方法，以及所显示名称的记录器 |
| [`src/projection.ts`](src/projection.ts) | 从记录折叠出的 `subagentCatalogPresentation` 投影 |
| [`src/client/`](src/client) | 行控件、已归档列表和失败通知 |

[`dsh-subagent`](../../subagent/subagent/README.zh.md#archived-subagents) 把该投影应用于列表、名称查找和名称保留。分叉继承的记录会被忽略，因为分叉不拥有其来源的子智能体。

</details>

-----

<a id="model-experience"></a>
## 模型体验

### 子智能体列表和查找结果

#### 模型看到的内容

此 bundle 不新增工具、提示词或 schema。`list_agents` 不列出已归档的子智能体，并把重新使用的名称列给其新的所有者，消息也会到达该所有者。按 Session id 指定已归档子智能体的工具调用会失败，并返回 `subagent "<id>" is archived; the user can restore it, or start a new subagent instead`。

#### Token 影响

每个已归档的子智能体都会在之后的 `list_agents` 结果中省去自己的一行。

#### KV Cache 影响

仅追加；只有之后工具调用的结果不同，它们位于可重用的请求前缀之后。

## 已知限制与延后工作

<a id="known-limitations-and-deferred-work"></a>

- **bundle 关闭时名称不同** —— 此时重新使用的名称又属于已归档的子智能体，其新所有者以带编号的名称列出。在这种状态下发往该名称的消息会到达旧的子智能体。重新启用 bundle 会恢复所显示的名称。
- **已存储子智能体之下** —— 只有当某个子智能体处于活动状态时，才能归档它自己的子级，因为 Session 控制器只能打开普通 Session。
- **默认名称不会重新使用** —— 未指定名称创建的子智能体仍会得到第一个从未被任何同级（无论是否归档）使用过的 `agent-N`。
- **没有供模型使用的归档工具** —— 只有用户可以归档和恢复。
- **旧消息中提到的名称** —— 对话中较早的消息保留其写入时所显示的名称。

<a id="dev-note"></a>
### 开发说明

<details>
<summary>维护者的工作上下文 — 点击展开</summary>

`tests/archive.host.spec.ts` 在真实存储和派生子智能体上覆盖归档，包括在没有插件的情况下重新打开同一份日志；`tests/controls.client.spec.tsx` 覆盖浏览器部分；`apps/web/tests/subagent-archive.e2e.ts` 在浏览器中归档并恢复一个子智能体。

</details>
