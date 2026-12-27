---
description: "Archive subagents that are no longer needed, from the Session panel or with agent tools: they leave the subagent lists of the user and the model, free their names for new subagents, and can be restored."
kind: "package-bundle"
---

# @deepseek-ai/dsh-subagent-archive

English | [中文](README.zh.md)

## Summary

Archive subagents a Session no longer needs. An archived subagent disappears from the Session panel, the breadcrumb tree, and `list_agents`, and a new subagent can use its name. Nothing is deleted: archived subagents stay in their own list and can be restored at any time. The user archives and restores in the GUI, and an agent does so for the subagents below it with three tools. This optional bundle is switched off by default.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

In the GUI, open the Plugins page, click "More" to open "Experimental plugins", and switch on "Subagent archive". Each inactive subagent row in the Session panel then has an archive button, and archived subagents appear in the section "Archived subagents" with a restore button.

The bundle inserts one row, which an explicit composition can also mount:

```yaml
- id: subagent-archive
  name: '@deepseek-ai/dsh-subagent-archive'
```

### What archiving does

- The subagent, and with it every subagent it created, leaves the Session panel, the breadcrumb tree, and `list_agents`. Its Session and stored log are not changed, and opening its parent or listing the parent's subagents does not read that log.
- Messages, prompts, and model selection for it are refused with a message that it is archived.
- Its name is free. The next subagent that requests the name gets it.

A subagent that is active, or that created an active subagent, cannot be archived. Restoring lists the subagent again. When a sibling has taken its name meanwhile, the restored subagent is shown under a numbered name such as `worker-2`.

Archiving and restoring append a record to the parent's log, so both need the parent Session. A stored parent is opened first.

### Agent tools

| Tool | Parameters | Result |
|---|---|---|
| `archive_agent` | `agent`: name as shown by `list_agents`, or Session id | `id` of the archived subagent, for `restore_agent` |
| `list_archived_agents` | none | `id`, last `name`, and `description` of every archived subagent the caller can restore |
| `restore_agent` | `id` | `name` the subagent is listed under now |

An agent reaches only subagents below itself: its own children and those that its subagents created. It cannot archive or restore itself, its creator, a sibling, or a subagent of another Session, whether it names them or passes their Session id. A subagent therefore manages its own children, and its creator can manage them too. The tools find targets by walking the stored catalogs from the caller, and refuse everything the walk does not reach with `SUBAGENT_NOT_OWNED`.

The tools never open a Session. When the creator of a deeper subagent is inactive, `archive_agent` refuses and suggests archiving the creator as a whole or asking it to do so, and `list_archived_agents` leaves its archived subagents out. An agent can restore a subagent that the user archived, and the reverse.

### Remote methods

| Method | Result |
|---|---|
| `subagentArchive.archive({ parentSessionId, childSessionId })` | Archives the subagent; `subagentArchive/active` when it or one it created is active |
| `subagentArchive.restore({ parentSessionId, childSessionId })` | Lists it again |

Both answer `subagentArchive/not-found` when the parent's catalog holds no such subagent, and change nothing when the subagent is already in the requested state.

Host plugins can ask `ctx.subagentArchive.isArchivedSubagent(id)` whether a subagent, or one of its creators, is archived. It opens no Agent. [Sparse Session](../sparse-session/README.md) uses it to skip archived subagents when it prepares stored Sessions.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Names in the stored log

A stored log that repeats a subagent name among one parent's children cannot be opened, by this or any earlier release. The stored catalog therefore always receives a unique name, and the plugin records separately which name is shown:

| Step | Stored catalog | Record of this plugin | Shown |
|---|---|---|---|
| Create `worker` | `worker` | — | `worker` |
| Archive it | — | `archived` | — |
| Create `worker` again | `worker-2` | `named`: `worker` | `worker` |

Without the plugin, or in a release that does not know it, the same log opens and lists the two subagents as `worker` and `worker-2`. If the Host stops between the catalog fact and the `named` record, the new subagent is shown as `worker-2`.

### Modules

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | The archive operations with their Remote methods, and the recorder of shown names |
| [`src/tools.ts`](src/tools.ts) | The agent tools, and which subagents a caller reaches |
| [`src/error.ts`](src/error.ts) | The coded failures |
| [`src/projection.ts`](src/projection.ts) | The `subagentCatalogPresentation` projection folded from the records |
| [`src/client/`](src/client) | The row control, the archived list, and the failure notice |

[`dsh-subagent`](../../subagent/subagent/README.md#archived-subagents) applies the projection to listings, name lookups, and name reservation. Records inherited by a fork are ignored, because a fork owns no subagents of its source.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

The generated [schemas](../../../docs/tool-catalog.md#deepseek-aidsh-subagent-archive) define `archive_agent`, `list_archived_agents`, and `restore_agent`. Every agent sees them while the bundle is on, subagents included, unless a tool filter removes them.

#### Token effect

Fixed schema cost per request, independent of the number of subagents.

#### KV Cache effect

Prefix-stable while the bundle stays on or off. Switching it changes the tool definitions of the next request.

### Archive results

#### What the model sees

`archived agent <agent>; restore it with id <id>`, `restored agent <id> as <name>`, and one line `<id> — <name> — <description>` per archived subagent, or `No archived agents.` A refusal is an errored result that names the reason and, where one exists, the next step.

#### Token effect

One short line per call; the listing grows with the number of archived subagents.

#### KV Cache effect

Append-only; each result follows the reusable request prefix.

### Subagent listing and lookup results

#### What the model sees

`list_agents` omits archived subagents and lists a reused name for its new owner, and messages reach that owner. A call that addresses an archived subagent by its Session id fails with `subagent "<id>" is archived; restore it first, or start a new subagent instead`.

#### Token effect

Each archived subagent saves its row in later `list_agents` results.

#### KV Cache effect

Append-only; only the results of later tool calls differ, after the reusable request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Names differ while the bundle is off** — a reused name then belongs to the archived subagent again, and its new owner is listed under the numbered name. A message sent to that name in this state reaches the old subagent. Restoring the bundle restores the shown names.
- **Below an inactive subagent** — a subagent's own children can be archived and restored only while that subagent is active, by the user as well as by an agent, because their records belong into its log.
- **Default names are not reused** — a subagent created without a name still gets the first `agent-N` that no sibling, archived or not, ever had.
- **No separate switch for the tools** — the bundle always offers them; a tool filter of an agent preset or a delegation can remove them.
- **Restoring a name mentioned in old messages** — earlier messages of the conversation keep the names that were shown when they were written.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`tests/archive.host.spec.ts` covers archiving over real storage and spawned subagents, including reopening the same log without the plugin; `tests/tools.host.spec.ts` covers the tools, above all which subagents a caller reaches; `tests/controls.client.spec.tsx` covers the browser half; `apps/web/tests/subagent-archive.e2e.ts` archives and restores a subagent in a browser.

</details>
