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

- `SessionPersistence.registerLogReducer(reducer)` lets one plugin reduce what handles return and supply a saved reduced copy of a stored prefix. The JSONL backend checks the copy's length and CRC-32 against the stored bytes and decodes only the rows after it. `open(id, access, { complete: true })` ignores the reducer, for forks and restoration.
- `SessionLogReducer.limit` bounds the decoded text of an open. Above it, the backend lets the reducer read the stored events one at a time, twice: once to find the cut, once to fold the states and encode the reduced rows. The Session then opens through the resulting copy, with the ordinary validation. A log whose reduced rows exceed the limit is refused with a typed error.
- `ReadonlySessionData.substituteEvents(events, reduction)` replaces held events, `reduction` reports the current reduction, and `restoreHistory()` reads the complete events back. `SessionData.shareLog` lets one substitution also reach the array of `Session`.
- `SessionHistoryReduction.states` carries the registered states of the complete log. A state without a carried value folds from the stored log, never from emptied events, unless the reduction names it as one whose fold needs no removed content.
- `session-data/history-changed` tells consumers that the available history of a Session moved. A followed Web stream ends on it, and the client opens a new one that replaces its window.

Queries, search, paging, export, and the log upload read `historyStart`.

## Alternatives considered

**Read old payloads back from a private file.** The first version of the plugin did this. Every reader still offered the complete history, so scrolling, search, and projections read it back, opening a Session became slower instead of faster, and the disk held a second copy.

**Drop the older events and renumber the rest.** Validation, `eventAt(seq)`, surface replacements, and client cursors depend on the position of an event. Every one of them would need a second numbering, and an appended event could no longer refer to the stored log.

**Start the log at an offset.** Seqs stay, but all code that assumes a log contiguous from seq 0 has to learn about a missing prefix, including validation in the shipped format packages and third-party projections. Emptied events cost about 13 MB for the measured 35,000 events and need no such change.

**Truncate stored logs after a compaction.** It gives the same speed without a saved copy, but destroys history, which the requirements exclude.

**Replace the `sessionData` provider or the persistence backend from the bundle.** `agent-loop`, `sessionProjections`, and most agent-facing services inject them, so switching the plugin would stop every running Agent.

**Keep the released history readable for some consumers.** Export could read the complete log through `complete`. The requirement is that no reader offers it; the export therefore refuses and names the reason, which cannot be mistaken for a complete result.

**Raise the heap limit and rely on swap.** Memory use then still grows with the log, a machine in swap stalls every Session, and the process is killed once swap is full.

**Refuse every log above the limit.** It is simpler, but would lock the user out of exactly the Sessions this plugin is for. Streaming reduces most of them, and refusal remains for those whose available history does not fit.

**Find the cut and reduce in one pass.** Which events lose content is known only after the last replacement, so one pass would have to keep the content or guess. A second read costs time, not memory.

**Limit measured process memory instead of log text.** The heap also holds everything else the Host does, so the same Session would open or not depending on unrelated work.

## Consequences

- Peak memory of an open grows with the limit and the number of events, not with the content of the log. Measured peaks are in the plugin's README.
- The streamed path shares row admission and codec checks with the ordinary decoder. Relationships between events are validated on the reduced log, which keeps everything they compare.

- With the plugin off, the additions cost an optional call per constructed Session and a check per read. Stored bytes and revisions are unchanged.
- An event object is not guaranteed to stay the same object, or to keep its content, for the lifetime of a Session. `session/event` listeners receive events before any substitution.
- Revisions differ while a reducer is registered, so caches keyed by them, such as the search index, reload once after each switch.
- A consumer that reads raw Session data and ignores `reduction` sees events with empty content. New consumers of old events have to check `historyStart`.
- The stored bytes are still read and checksummed on every open. Skipping them needs a stored index, which would change the log format.
- Restoring a live Session holds its complete log again, as without the plugin.

## Testing

The plugin's specs compare requests, token counts, states, and stored events of runs with and without it. The JSONL specs cover saved copies that match, are damaged, or precede a torn tail, for compressed and plain logs. The Web test watches an open page while the bundle is switched on and off.

## Related

- [Session data is a service](2026-12-01-session-data-service.md) defines the data objects that accept substitutes.
- [Session state ownership](2026-12-07-session-state-ownership.md) defines the states a reduction carries.
- [Experimental capabilities as optional bundles](2026-09-21-experimental-capabilities-as-optional-bundles.md) defines how the plugin ships.
