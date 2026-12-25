# Agent Note: Offload Session events by substituting equal events

Status: implemented

English | [中文](2026-12-25-sparse-session-event-residency.zh.md)

## Problem

Every open Session keeps its complete event log in memory, including history that a compaction removed from the model-visible surface. Several long Sessions together exhaust the memory of a small Host. An optional plugin should release that history without changing what is stored, what the model sees, or how the Host behaves while the plugin is off.

A plugin alone cannot do this, because it does not own the references that keep the events alive:

- `Session` keeps a private array of accepted events beside the array of its `SessionData`, and constructs and freezes each appended event itself. A replacement `sessionData` provider can choose the event objects of a restored log, but never those appended while the Session is live, which are the ones a compaction supersedes.
- The JSONL backend keeps its two latest decoded logs and shares their event objects with the data opened from them.
- History readers are synchronous (`eventAt`, `snapshotEvents`), while persistence handles read asynchronously and decode the complete log for every read.

## Decision

Session data accepts substitutes for the event objects it holds, and the optional [`dsh-sparse-session`](../../../../packages/experimental/sparse-session/README.md) plugin supplies events whose `data` property reads from a private file.

The release packages gain four additions. Each does nothing until a plugin uses it:

- `ReadonlySessionData.substituteEvents?(events)` replaces held events by equal ones and refuses an event whose type or time differs from the one held at its seq.
- `SessionData.shareLog?(log)` lets the `Session` constructor hand its accepted-event array to the data, so one substitution reaches both arrays.
- `session-data/opened` announces data opened for reading before `open` returns it, which is the only moment at which no reader holds its events.
- `SessionPersistence.releaseDecodedLog(id)` drops a backend's decoded copy of one log.

The plugin mounts beside the shipped `sessionData` provider and never touches a write handle. It keeps the surface and the latest events in memory. For every other event it writes the serialized payload to a file that is already unlinked, and then substitutes a frozen event with the same envelope and an accessor for `data`. A consumer that filters by `type` therefore reads nothing from disk, and one that uses an old payload gets equal content synchronously.

## Alternatives considered

**Replace the `sessionData` provider from the bundle.** The plugin manager applies a bundle to a running Host, and `agent-loop`, `sessionProjections`, and most agent-facing services inject `sessionData`. Replacing its row would stop every running Agent when the user switches the plugin, and data bound to the old instance would stop advancing its states. It would also still miss live appended events.

**Replace the Session Store.** `appendPluginRecord` reaches a private method of the shipped `Session` class, so a second implementation would reject every plugin record, and a copy of the class would have to follow each change to the original.

**Read the private `log` field from the plugin.** It needs no change to a release package, but it depends on a field that type checking hides and any refactoring can remove without notice.

**Read old events back from the stored log.** The handle has no synchronous read, each read decodes the whole log, and compressed frames have no index by seq. A private copy costs disk space, works with every backend, and leaves stored logs unopened.

**Close and reopen a Session after compaction.** Restoring appends a marker to the stored log and disposes the Agent, so it changes both storage and behavior.

**Migrate all consumers to asynchronous reads first.** This remains the direction of [deprecating synchronous reads](2026-09-09-deprecate-synchronous-session-event-reads.md). Substituted events do not depend on it: they serve the remaining synchronous readers and hold no history for the migrated ones.

## Consequences

- With the plugin off, the additions cost one optional call per constructed Session and one event dispatch without listeners per read open.
- An event object is no longer guaranteed to be the same object, or to return the same `data` object, for the lifetime of a Session once a plugin substitutes it. Events delivered by `session/event` are substituted only after their dispatch.
- Reading old payloads blocks the event loop for a disk read and a parse. Registered states are folded before their events leave memory, so this affects explicit history reads.
- A payload that cannot be read back throws at the property access. The checksum turns a damaged file into that error rather than into different content.
- Opening a Session still decodes its complete log once. Reading only a part of a stored log needs a change to the persistence backends.

## Testing

The plugin's specs compare runs with and without it, including the bytes of stored logs. The Session data, Session Store, persisted provider, and persistence contract specs cover the four additions.

## Related

- [Session data is a service](2026-12-01-session-data-service.md) defines the data objects that accept substitutes.
- [Session state ownership](2026-12-07-session-state-ownership.md) defines the states that are folded before events leave memory.
- [Experimental capabilities as optional bundles](2026-09-21-experimental-capabilities-as-optional-bundles.md) defines how the plugin ships.
