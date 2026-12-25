# Agent Note: Archive unused subagents from their parent's catalog

Status: proposed

English | [中文](2026-12-25-subagent-catalog-archive.zh.md)

## Problem

A long-running Session collects one catalog entry for every subagent it ever created. The breadcrumb tree, the Session panel, and the `list_agents` result all grow with it, and nothing can remove an entry that is no longer useful. The user needs a permanent archive action for one unused subagent that deletes no Session history.

## Proposal

Archiving appends one plugin record, `plugin:subagent-archive/archived` with the child's Session id, to the parent's own log. An optional experimental bundle owns the record, the Remote operation, and the control. No Session file is deleted or rewritten, and a DSH version that does not know the record keeps the log readable and shows the entry again.

### What the record changes

- The `subagentCatalog` client view, `list_agents`, and the counts derived from them omit an archived child and, with it, its descendants.
- The parent's fold state keeps the entry. Creation ancestry and name reservation read this complete state.
- A record counts only when the parent's own suffix contains it, so a fork does not inherit archived children, just as it does not inherit catalog entries.
- There is no operation that removes the record.

### Names stay reserved

An archived subagent's name can never be used again under the same parent. The stored-log validator in `dsh-session-format-v3-to-v4` rejects a log whose own catalog repeats a child name, so a second child with the same name would make the parent Session impossible to open. Archiving permanently therefore avoids a surprising return of old entries, but it does not free names.

### Which subagents can be archived

The Host refuses to archive a child that has a live Agent, that has a running descendant, or that the parent's catalog does not contain. A message sent to an archived child is refused with a typed error. The parent must be live for the append, so archiving below a stored parent first restores it through the Session controller, as other Session commands do.

### Required changes to release packages

| Package | Change |
|---|---|
| `dsh-subagent` | An optional set of archived ids in the catalog fold state, separate readers for the complete state and the visible entries, and the refusal in message delivery |
| `dsh-client-ui-subagent` | A list slot for further row controls, because `conversation.session.panel.activity.item.actions` is keyed and this package already occupies the `subagents` key; the breadcrumb tree has no row slot |

The bundle adds the confirmation dialog, which states that archiving cannot be undone, and its copy in every supported language.

## Alternatives considered

**Keep archived ids outside the log.** A storage domain leaves the log unchanged, but a copied or imported Session loses its archive state, and `list_agents` would depend on state that no replay can reconstruct.

**Hide entries only in the browser.** This needs the fewest changes, but the model would still list every old subagent and spend tokens on it, which is half of the problem.

**Delete the child's Session.** Persistence supports deletion, but the parent's catalog entry would remain and report a missing child, and the history would be lost.

**Remove the catalog event.** Stored logs are append-only, and later sequence numbers refer to earlier ones.

**Put the action into the sparse Session bundle.** That bundle guarantees that it never writes to a Session log. An archive action has to.

## Acceptance criteria

- An archived child is absent from the breadcrumb tree, the Session panel, and `list_agents` after the action, after a reload, and after a Host restart.
- Creating a subagent with an archived name fails with `DUPLICATE_AGENT_NAME`, and the parent Session opens afterwards.
- Archiving a running child, or a child with a running descendant, changes nothing and reports the reason.
- The child's stored log is byte-identical before and after archiving, and the parent's log gains exactly one record.
- With the bundle switched off, no control appears and existing Sessions open.

## Risks

- The catalog fold state is checkpointed. The new field has to be optional with its absence meaning "nothing archived", or old checkpoints fold differently from a complete replay.
- After the bundle is switched off, archived entries stay hidden, because the release package interprets the record. Showing them again would contradict an action that was announced as permanent.
- The record makes one experimental record type part of a release package's fold. Promoting the bundle would turn it into a released event with its own compatibility review.
