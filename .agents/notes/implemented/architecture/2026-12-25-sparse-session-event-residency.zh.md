# Agent Note: 通过替换等值事件卸载 Session 事件

Status: implemented

[English](2026-12-25-sparse-session-event-residency.md) | 中文

## 问题

每个打开的 Session 都在内存中保留完整的事件日志，包括压缩已从模型可见 surface 移除的历史。多个长 Session 会一起耗尽小型 Host 的内存。一个可选插件应当能够释放这些历史，同时不改变存储内容、模型看到的内容，以及插件关闭时 Host 的行为。

仅靠插件无法做到这一点，因为它不拥有使事件保持存活的引用：

- `Session` 在其 `SessionData` 的数组之外还保留一个私有的已接受事件数组，并且自行构造和冻结每个追加的事件。替换的 `sessionData` provider 可以选择已恢复日志的事件对象，但无法选择 Session 活动期间追加的事件对象，而压缩所取代的正是后者。
- JSONL 后端保留最近两份解码后的日志，并与由它们打开的数据共享事件对象。
- 历史读取方是同步的（`eventAt`、`snapshotEvents`），而持久化句柄异步读取，并且每次读取都会解码完整日志。

## 决策

Session 数据接受对其持有的事件对象的替换，可选的 [`dsh-sparse-session`](../../../../packages/experimental/sparse-session/README.zh.md) 插件提供 `data` 属性从私有文件读取的事件。

发布包增加了四项内容。在有插件使用之前，每一项都不起作用：

- `ReadonlySessionData.substituteEvents?(events)` 用等值事件替换持有的事件，并拒绝类型或时间与该 seq 处所持事件不同的事件。
- `SessionData.shareLog?(log)` 让 `Session` 构造函数把已接受事件数组交给数据，使一次替换同时作用于两个数组。
- `session-data/opened` 在 `open` 返回之前通告为读取而打开的数据，这是唯一没有读取方持有其事件的时刻。
- `SessionPersistence.releaseDecodedLog(id)` 丢弃后端对一份日志的解码副本。

插件挂载在随附的 `sessionData` provider 旁边，从不接触写句柄。它把 surface 和最新事件保留在内存中。对于其他每个事件，它先把序列化后的 payload 写入一个已解除链接的文件，然后替换为一个冻结事件，该事件具有相同的信封字段和 `data` 访问器。因此，按 `type` 过滤的消费方不会读取磁盘，而使用旧 payload 的消费方会同步得到等值内容。

## 考虑过的替代方案

**由 bundle 替换 `sessionData` provider。** 插件管理器会把 bundle 应用到正在运行的 Host，而 `agent-loop`、`sessionProjections` 以及大多数面向 agent 的服务都注入 `sessionData`。替换该行会在用户切换插件时停止所有正在运行的 Agent，绑定到旧实例的数据也会停止推进其状态。并且它仍然无法覆盖活动期间追加的事件。

**替换 Session Store。** `appendPluginRecord` 访问随附 `Session` 类的私有方法，因此第二个实现会拒绝所有插件记录，而该类的副本必须跟随原类的每次改动。

**由插件读取私有的 `log` 字段。** 这不需要改动发布包，但依赖一个被类型检查隐藏、任何重构都可能在没有提示的情况下移除的字段。

**从已存储的日志读回旧事件。** 句柄没有同步读取，每次读取都会解码整个日志，并且压缩帧没有按 seq 的索引。私有副本占用磁盘空间，但适用于每个后端，并且不需要打开已存储的日志。

**在压缩之后关闭并重新打开 Session。** 恢复会向已存储的日志追加一个标记并 dispose Agent，因此会同时改变存储和行为。

**先把所有消费方迁移到异步读取。** 这仍是[弃用同步读取](2026-09-09-deprecate-synchronous-session-event-reads.zh.md)的方向。替换事件不依赖于此：它们服务于其余的同步读取方，并且不为已迁移的读取方保留历史。

## 影响

- 插件关闭时，这些新增内容的代价是每个构造的 Session 一次可选调用，以及每次为读取而打开时一次没有监听器的事件分发。
- 一旦有插件替换了事件，就不再保证该事件对象在 Session 的生命周期内是同一个对象，也不再保证返回同一个 `data` 对象。由 `session/event` 传递的事件只会在其分发之后被替换。
- 读取旧 payload 会因一次磁盘读取和一次解析而阻塞事件循环。已注册的状态会在其事件离开内存之前完成折叠，因此受影响的是显式的历史读取。
- 无法读回的 payload 会在访问属性时抛出错误。校验和使损坏的文件表现为该错误，而不是不同的内容。
- 打开 Session 时仍会解码一次完整日志。只读取已存储日志的一部分需要改动持久化后端。

## 测试

插件的 spec 比较启用与不启用插件的运行，包括已存储日志的字节。Session 数据、Session Store、持久化 provider 以及持久化契约的 spec 覆盖这四项新增内容。

## 相关

- [Session 数据是一个服务](2026-12-01-session-data-service.zh.md)定义了接受替换的数据对象。
- [Session 状态所有权](2026-12-07-session-state-ownership.zh.md)定义了在事件离开内存之前折叠的状态。
- [以可选 bundle 提供实验性能力](2026-09-21-experimental-capabilities-as-optional-bundles.zh.md)定义了插件的发布方式。
