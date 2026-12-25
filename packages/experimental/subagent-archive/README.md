---
description: "Archive subagents that are no longer needed: they leave the subagent lists of the user and the model, free their names for new subagents, and can be restored."
kind: "package-bundle"
---

# @deepseek-ai/dsh-subagent-archive

English | [中文](README.zh.md)

## Summary

Archive subagents a Session no longer needs. An archived subagent disappears from the Session panel, the breadcrumb tree, and `list_agents`, and a new subagent can use its name. Nothing is deleted: archived subagents stay in their own list and can be restored at any time. This optional bundle is switched off by default.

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

- The subagent, and with it every subagent it created, leaves the Session panel, the breadcrumb tree, and `list_agents`. Its Session and stored log are not changed.
- Messages, prompts, and model selection for it are refused with a message that it is archived.
- Its name is free. The next subagent that requests the name gets it.

A subagent that is active, or that created an active subagent, cannot be archived. Restoring lists the subagent again. When a sibling has taken its name meanwhile, the restored subagent is shown under a numbered name such as `worker-2`.

Archiving and restoring append a record to the parent's log, so both need the parent Session. A stored parent is opened first.

### Remote methods

| Method | Result |
|---|---|
| `subagentArchive.archive({ parentSessionId, childSessionId })` | Archives the subagent; `subagentArchive/active` when it or one it created is active |
| `subagentArchive.restore({ parentSessionId, childSessionId })` | Lists it again |

Both answer `subagentArchive/not-found` when the parent's catalog holds no such subagent, and change nothing when the subagent is already in the requested state.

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
| [`src/index.ts`](src/index.ts) | The Remote methods, and the recorder of shown names |
| [`src/projection.ts`](src/projection.ts) | The `subagentCatalogPresentation` projection folded from the records |
| [`src/client/`](src/client) | The row control, the archived list, and the failure notice |

[`dsh-subagent`](../../subagent/subagent/README.md#archived-subagents) applies the projection to listings, name lookups, and name reservation. Records inherited by a fork are ignored, because a fork owns no subagents of its source.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Subagent listing and lookup results

#### What the model sees

The bundle adds no tool, prompt, or schema. `list_agents` omits archived subagents and lists a reused name for its new owner, and messages reach that owner. A tool call that addresses an archived subagent by its Session id fails with `subagent "<id>" is archived; the user can restore it, or start a new subagent instead`.

#### Token effect

Each archived subagent saves its row in later `list_agents` results.

#### KV Cache effect

Append-only; only the results of later tool calls differ, after the reusable request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Names differ while the bundle is off** — a reused name then belongs to the archived subagent again, and its new owner is listed under the numbered name. A message sent to that name in this state reaches the old subagent. Restoring the bundle restores the shown names.
- **Below a stored subagent** — a subagent's own children can be archived only while that subagent is live, because the Session controller opens only ordinary Sessions.
- **Default names are not reused** — a subagent created without a name still gets the first `agent-N` that no sibling, archived or not, ever had.
- **No archive tool for the model** — only the user archives and restores.
- **Restoring a name mentioned in old messages** — earlier messages of the conversation keep the names that were shown when they were written.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`tests/archive.host.spec.ts` covers archiving over real storage and spawned subagents, including reopening the same log without the plugin; `tests/controls.client.spec.tsx` covers the browser half; `apps/web/tests/subagent-archive.e2e.ts` archives and restores a subagent in a browser.

</details>
