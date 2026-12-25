# Agent Note: Archive subagents and reuse their names

Status: implemented

English | [中文](2026-12-25-subagent-catalog-archive.zh.md)

## Problem

A long-running Session collects one catalog entry for every subagent it ever created. The breadcrumb tree, the Session panel, and `list_agents` grow with it, and each entry keeps its name for good. The user needs to take a subagent out of these lists and to use its name again, without losing Session history.

The stored catalog cannot give a name back. The V4 validator in `dsh-session-format-v3-to-v4` rejects a parent log in which two of its own `subagent/catalog` events carry the same name, and every release that reads V4 runs it. A second child stored under an archived name would make the parent Session impossible to open.

## Decision

The optional [`dsh-subagent-archive`](../../../../packages/experimental/subagent-archive/README.md) bundle appends plugin records to the parent's log, and separates the **stored name** of a child from the name it is **shown** under:

- `plugin:subagent-archive/archived` and `plugin:subagent-archive/restored` take a child out of the listings and bring it back.
- When a new child requests a name that only archived siblings show, the catalog stores a free numbered variant such as `worker-2`, and `plugin:subagent-archive/named` records that the child is shown as `worker`.

The bundle folds the records into the `subagentCatalogPresentation` projection. `dsh-subagent` declares that key, registers nothing under it, and applies its value wherever catalog names are listed, looked up, or reserved. `subagents.recordNamesWith(recorder)` enables the reuse, since only production code under `packages/experimental/` may append plugin records. Without the bundle, the projection and the recorder are absent, and `dsh-subagent` behaves as before.

`plugin:` records are ignorable, so a release that does not know the bundle opens the log. It lists every child under its stored name, all of which are unique.

A name shown by a listed child, or claimed by one that is starting, is never given to another. A restored child whose name was taken meanwhile is shown under a numbered variant that its `restored` record names. Archiving takes the lock that serializes a child's restoration and message delivery, and is refused while the child or one of its descendants is live.

The user archives through Remote methods, and an agent through `archive_agent`, `list_archived_agents`, and `restore_agent`. Both use the same operations, so the rules above hold for both. The tools add only ownership: they walk the stored catalogs from the calling agent and act on nothing outside that walk. An agent thus manages its children and what they created, but never itself, its creator, a sibling, or another tree. They write only to live Sessions and open none, because an agent must not wake another agent as a side effect of tidying a list.

## Alternatives considered

**Store the duplicate name.** Validation rejects the log, in this release and in every earlier one. Relaxing the rule in new releases leaves a log that older ones cannot open.

**Archive permanently and keep the name reserved.** This was the first proposal. It is simpler, but does not free names, which is half of the request, and offers no way back from a mistake.

**Rename the archived child instead of the new one.** The stored catalog event cannot change, so the archived child would still hold the name there.

**Keep the archive outside the log.** A storage domain leaves the log unchanged, but a copied or imported Session loses its archive, and `list_agents` would depend on state that no replay reconstructs.

**Address archived subagents by name in `restore_agent`.** Several archived subagents can have had the same name, so the tool takes the id that the other two tools return.

**Show archived subagents in `list_agents`.** One tool fewer, but every listing would again carry the rows that archiving removed.

**Delete the child's Session.** The parent's catalog entry would remain and report a missing child, its name would stay taken, and the history would be lost.

**Fold the records in `dsh-subagent` itself.** Archived entries would stay hidden after the bundle is switched off, and a release package would interpret an experimental record.

## Consequences

- **One contradiction remains while the bundle is off.** Shown names then revert to stored ones, so `worker` means the archived child and its successor is `worker-2`. Messages in the conversation that mention `worker` meant the successor. No stored form avoids this, because the log may hold `worker` only once and the archived child already does.
- A Host that stops between the catalog event and the `named` record shows the new child under its stored name. Both events are appended in the same task and normally reach storage in one batch.
- Default names (`agent-N`) keep avoiding every stored name, so they are not reused.
- A child of a stored subagent can be archived only while that subagent is live, by the user as well as by an agent.
- The tools cost their schemas in every request while the bundle is on.

## Testing

The Host spec creates, archives, and restores subagents over JSONL storage and reopens the same log with and without the bundle. It covers concurrent creation, restoration during creation, a stop between the two records, a fork, and names at the length limit. A second Host spec calls the tools as the root, as a subagent, and as an agent of another tree. The Web test uses the controls in a browser.

## Related

- [Experimental capabilities as optional bundles](../architecture/2026-09-21-experimental-capabilities-as-optional-bundles.md) defines how the bundle ships.
