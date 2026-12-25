# Agent Note：通过清空事件略去较早的 Session 历史

状态：已实现

[English](2026-12-25-sparse-session-event-residency.md) | 中文

## 问题

每个打开的 Session 都在内存中保留完整的事件日志，包括压缩已从模型可见 surface 移除的历史，并且每次打开都会解码完整的已存储日志。几个长 Session 加在一起就会耗尽小型 Host 的内存。一个可选插件应当在启用期间让所有读取方都无法得到这段历史，使其既不占内存也不占打开时间。它不得改变存储的内容或模型看到的内容，关闭后必须交还完整历史，而且关闭期间 Host 的行为必须与以前相同。

仅靠插件做不到这一点：

- `Session` 在其 `SessionData` 的数组之外还保留一个已接受事件的私有数组，并自行构造和冻结每个追加的事件。
- 持久化后端负责解码，并在内存中保留解码后的日志。
- 日志校验和 surface 重放需要日志中的每个事件：替换操作会指明被替换的 seq，工具结果会指明其调用，标题会指明其消息。
- 投影从 seq 0 开始折叠。如果不能确定某个状态等于完整日志的折叠结果，它就是错误的。

## 决定

**精简日志**与已存储日志的事件相同，但较早的事件失去了内容。seq、类型、时间、标识符、surface 操作和引用保留，因此日志通过同样的校验，并折叠出同样的 surface。`historyStart` 指明第一个完整的事件，展示或导出历史的读取方把更早的事件视为不存在。可选的 [`dsh-sparse-session`](../../../../packages/experimental/sparse-session/README.zh.md) 插件决定历史从哪里开始，并清空事件。

发布包增加了以下内容。在插件使用之前，它们都不起作用：

- `SessionPersistence.registerLogReducer(reducer)` 让一个插件精简句柄返回的内容，并提供某个已存储前缀的已保存精简副本。JSONL 后端用已存储字节核对副本的长度和 CRC-32，然后只解码其后的行。`open(id, access, { complete: true })` 忽略精简器，供分叉和恢复使用。
- `ReadonlySessionData.substituteEvents(events, reduction)` 替换所持有的事件，`reduction` 报告当前的精简，`restoreHistory()` 读回完整事件。`SessionData.shareLog` 让一次替换同时到达 `Session` 的数组。
- `SessionHistoryReduction.states` 携带完整日志的已注册状态。没有携带值的状态从已存储日志折叠，绝不从清空的事件折叠，除非精简信息指明其折叠不需要已移除的内容。
- `session-data/history-changed` 告诉消费方某个 Session 的可用历史发生了变化。正在跟随的 Web 流会因此结束，客户端随后打开新的流并替换其窗口。

查询、搜索、翻页、导出和日志上传都会读取 `historyStart`。

## 考虑过的替代方案

**从私有文件读回旧 payload。** 插件的第一个版本就是这样做的。所有读取方仍然提供完整历史，因此滚动、搜索和投影都会把它读回来，打开 Session 变得更慢而不是更快，磁盘上还多了一份副本。

**丢弃较早的事件并重新编号。** 校验、`eventAt(seq)`、surface 替换和客户端游标都依赖事件的位置。它们都需要第二套编号，而且追加的事件无法再引用已存储日志。

**让日志从某个偏移开始。** seq 保持不变，但所有假定日志从 seq 0 起连续的代码都必须了解缺失的前缀，包括已发布格式包中的校验和第三方投影。对实测的 35,000 个事件，清空后的事件约占 13 MB，且不需要这种改动。

**压缩后截断已存储日志。** 无需已保存副本即可获得同样的速度，但会破坏历史，这是需求所排除的。

**由 bundle 替换 `sessionData` 提供方或持久化后端。** `agent-loop`、`sessionProjections` 和大多数面向 Agent 的服务都注入它们，因此切换插件会停止所有正在运行的 Agent。

**让部分消费方仍可读取已释放的历史。** 导出可以通过 `complete` 读取完整日志。但需求是任何读取方都不提供它；因此导出会拒绝并说明原因，不会被误认为完整的结果。

## 影响

- 插件关闭时，这些新增内容的开销是每个构造的 Session 一次可选调用和每次读取一次检查。已存储字节和 revision 不变。
- 不再保证事件对象在 Session 生命周期内始终是同一个对象或保留其内容。`session/event` 监听器在任何替换之前收到事件。
- 注册精简器期间 revision 不同，因此以它为键的缓存（例如搜索索引）在每次切换后重新加载一次。
- 读取原始 Session 数据却忽略 `reduction` 的消费方会看到内容为空的事件。旧事件的新消费方必须检查 `historyStart`。
- 每次打开仍会读取已存储字节并计算校验和。跳过它们需要存储索引，这会改变日志格式。
- 恢复后的活动 Session 会再次持有完整日志，与不使用插件时相同。

## 测试

插件的 spec 比较使用与不使用插件时的请求、token 计数、状态和已存储事件。JSONL 的 spec 覆盖压缩和明文日志中匹配的、损坏的以及位于残缺尾部之前的已保存副本。Web 测试在启用和关闭 bundle 时观察一个已打开的页面。

## 相关

- [Session 数据是一项服务](2026-12-01-session-data-service.zh.md)定义了接受替换的数据对象。
- [Session 状态的归属](2026-12-07-session-state-ownership.zh.md)定义了精简所携带的状态。
- [以可选 bundle 提供实验性能力](2026-09-21-experimental-capabilities-as-optional-bundles.zh.md)定义了插件的交付方式。
