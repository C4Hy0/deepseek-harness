# Agent Note: Leave older Session history out by emptying its events

Status: implemented

English | [中文](2026-12-25-sparse-session-event-residency.zh.md)

## Problem

Every open Session keeps its complete event log in memory, including history that a compaction removed from the model-visible surface, and every open decodes the complete stored log. Several long Sessions together exhaust the memory of a small Host. An optional plugin should make that history unavailable to every reader while it is on, so that it costs neither memory nor opening time. It must not change what is stored or what the model sees, it must give the complete history back when it is switched off, and the Host must behave as before while it is off.

A plugin alone cannot do this:

- `Session` keeps a private array of accepted events beside the array of its `SessionData`, and constructs and freezes each appended event itself.
- The persistence backend owns decoding, and keeps decoded logs in memory.
- Log validation and surface replay need every event of the log: replacements name the seqs they replace, tool results name their calls, and titles name their messages.
- Projections fold from seq 0. A state that is not known to equal the fold of the complete log would be wrong.

## Decision

A **reduced log** has the same events as the stored log, but older ones have lost their content. Seq, type, time, identifiers, surface operations, and references stay, so the log passes the same validation and folds to the same surface. `historyStart` names the first event that is complete, and readers that show or export history treat earlier events as nonexistent. The optional [`dsh-sparse-session`](../../../../packages/experimental/sparse-session/README.md) plugin decides where history starts and empties the events.

The release packages gain these additions. Each does nothing until a plugin uses it:

- `SessionPersistence.registerLogReducer(reducer)` lets one plugin decide what handles return for older events. The JSONL backend makes the copies, checks them against the stored bytes, and serves Sessions from them. `open(id, access, { complete: true })` ignores the reduction, for forks and restoration.
- A copy is a file of independently compressed pages with an index. A small one is read into memory. A large one becomes a **paged event array** (`createPagedEvents`), which reads events when they are used, so that existing code indexes and walks a log as before while memory holds two bytes per event and a bounded cache.
- A log that is too large to decode at once goes to pages while it is decoded. Every check that a complete log in memory would get runs event by event: the format's relationship checks can stop and continue (`V4RelationshipFold`), and the surface has a checkpoint. A copy stores both, so opening it repeats no work, and a log that grew is continued from its copy.
- `ReadonlySessionData.replaceHistory(events, reduction)` puts equal events in place of the first ones, `reduction` reports the current reduction, and `restoreHistory()` reads the complete events back. `SessionData.shareLog` lets one replacement also reach the events of `Session`.
- `eventsOfTypes` and `SessionStateDefinition.eventTypes` let searches and folds skip events by type, without reading them.
- `SessionHistoryReduction.states` carries the registered states of the complete log. A state without a carried value folds from the stored log, never from emptied events, unless the reduction names it as one whose fold needs no removed content.
- `session-data/history-changed` tells consumers that the available history of a Session moved. A followed Web stream ends on it, and the client opens a new one that replaces its window.

Queries, search, paging, export, and the log upload read `historyStart`.

The plugin supplies the memory limits from the memory that is free at the moment, without a setting, and prepares copies of stored Sessions in the background, except archived ones. No log is refused for its size.

## Alternatives considered

**Keep all history and read it back from a private file.** The first version of the plugin did this for history that left the context. Every reader still offered it, so scrolling, search, and projections read it back, and opening became slower. Pages now hold history that the context uses, and opening does not read them.

**Drop the older events and renumber the rest.** Validation, `eventAt(seq)`, surface replacements, and client cursors depend on the position of an event. Every one of them would need a second numbering, and an appended event could no longer refer to the stored log.

**Start the log at an offset.** Seqs stay, but all code that assumes a log contiguous from seq 0 has to learn about a missing prefix, including validation in the shipped format packages and third-party projections. Emptied events cost about 13 MB for the measured 35,000 events and need no such change.

**Truncate stored logs after a compaction.** It gives the same speed without a saved copy, but destroys history, which the requirements exclude.

**Replace the `sessionData` provider or the persistence backend from the bundle.** `agent-loop`, `sessionProjections`, and most agent-facing services inject them, so switching the plugin would stop every running Agent.

**Keep the released history readable for some consumers.** Export could read the complete log through `complete`. The requirement is that no reader offers it; the export therefore refuses and names the reason, which cannot be mistaken for a complete result.

**Raise the heap limit and rely on swap.** Memory use then still grows with the log, a machine in swap stalls every Session, and the process is killed once swap is full.

**Refuse logs above a configured limit.** An earlier version did this when even the reduced log was too large. It locked users out of Sessions that were never compacted, and asked them to know how much memory a log needs.

**Load a window of events and the rest later.** Seqs, replacements, and folds refer to any earlier event, so every consumer would need an asynchronous path. An array that reads synchronously from a local file needs none; a page takes about a millisecond.

**Read pages from the stored log itself.** It would save the disk space of the copies. Frames of the stored log follow appends, and a migrated log is one frame, so a single event could require decompressing all of it.

**Keep the event objects and read only their content.** Millions of small events would still fill memory with their objects.

**Relate the limits to total memory.** Free memory also reflects other programs, a container, and the heap limit of the process, which is what decides whether an allocation fails.

## Consequences

- Peak memory of an open does not depend on the size of the log, except for two bytes per event, the seqs of its messages, and projections that keep an entry per turn. Measured peaks are in the plugin's README.
- Copies of Sessions that were never compacted take about as much disk space as their logs.
- Reading an event can fail while a Session is open, when its page on disk is damaged. The error names the condition; the stored log is not affected.
- Code that copies a whole log, for example with `map` or by spreading, holds what it copies. Searches should use `eventsOfTypes`.
- With the plugin off, the additions cost an optional call per constructed Session and a check per read. Stored bytes and revisions are unchanged.
- An event object is not guaranteed to stay the same object, or to keep its content, for the lifetime of a Session. `session/event` listeners receive events before any substitution.
- Revisions differ while a reducer is registered, so caches keyed by them, such as the search index, reload once after each switch.
- A consumer that reads raw Session data and ignores `reduction` sees events with empty content. New consumers of old events have to check `historyStart`.
- While the revision of a stored file is the one its copy names, its bytes are not read. Otherwise the prefix is checksummed.
- After the plugin is switched off, live Sessions with large logs keep reading them from pages until they are closed.

## Testing

The plugin's specs compare requests, token counts, states, and stored events of runs with and without it. Limits are replaced so that small logs take the paths of large ones, and the results are compared with the same logs in memory. The JSONL specs cover copies that match, are damaged, are continued, or precede a torn tail, for compressed, plain, and older logs. The Web test watches an open page while the bundle is switched on and off.

## Related

- [Session data is a service](2026-12-01-session-data-service.md) defines the data objects that accept substitutes.
- [Session state ownership](2026-12-07-session-state-ownership.md) defines the states a reduction carries.
- [Experimental capabilities as optional bundles](2026-09-21-experimental-capabilities-as-optional-bundles.md) defines how the plugin ships.
