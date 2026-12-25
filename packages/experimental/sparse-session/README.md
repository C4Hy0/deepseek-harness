---
description: "Reduce the memory long Sessions use and open them faster: while the bundle is on, only the history an Agent's context uses is available, and stored Session logs stay complete."
kind: "package-bundle"
---

# @deepseek-ai/dsh-sparse-session

English | [中文](README.zh.md)

## Summary

Reduce the memory long conversations use, and open them faster. While this optional bundle is on, a Session or subagent whose context was compacted offers only the history its Agent still uses: older messages leave memory and no longer appear in the Web UI, search, or export. Stored Session logs stay complete and unchanged, model requests stay the same, and switching the bundle off brings the complete history back without a restart.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

In the GUI, open the Plugins page, click "More" to open "Experimental plugins", and switch on "Sparse session". The installation ships the bundle switched off; the [plugin manager page](../../client/ui-plugin-manager/README.md#use-this-package) owns how More bundles are listed and enabled.

The bundle inserts one Host row, which an explicit composition can also mount:

```yaml
- id: sparse-session
  name: '@deepseek-ai/dsh-sparse-session'
  config:
    directory: !!js dshHomePath('cache', 'sparse-session')
```

The plugin injects `sessionData`, `sessionPersistence`, and `sessions`. It needs a persistence backend that supports [log reduction](../../session/session-persistence/README.md#reduce-logs), which the shipped JSONL backend does. With another backend it logs one warning and every Session stays complete.

### Configuration

A profile patch replaces the row's whole `config`, so keep `directory` when you change another field.

| Field | Default | Meaning |
|---|---|---|
| `directory` | required | Directory of the reduced copies that speed up opening. |
| `delayMs` | `2000` | Milliseconds between a compaction or a restored Session and the release of older history. |
| `completeLogReuseMs` | `15000` | Milliseconds a complete log decoded for a reader stays in memory, so that an Agent started from it decodes it only once. |
| `maxDecodedLogBytes` | `134217728` (128 MiB) | Most bytes of decoded log text that opening one stored Session holds in memory. See [Memory limit for opening](#memory-limit). |

<a id="what-is-available"></a>

### What is available

History starts after the last message that left the Agent's context, normally the one before the latest compaction summary. A Session that was never compacted has no such message and stays complete.

| Reader | Events from before that start |
|---|---|
| Web UI | Not shown. Paging ends there with the note "Older messages are unavailable", and the turn rail leaves those turns out. An open page updates by itself when the start moves or the bundle is switched. |
| Session queries, search, and tools that use them | `readEvent` and `traceEvent` answer `SESSION_QUERY_EVENT_NOT_FOUND`; search and event lists leave them out. `readSession` reports the start as `historyStart`. |
| ZIP and Markdown export | Refused with HTTP status 409, because the result would look complete. A ZIP download of a complete Session that includes such a subagent fails when it reaches that subagent. |
| Session data and persistence handles | Return an event with its seq, type, time, and structure but without its content, and report the start as `reduction.historyStart`. |
| Uploads of the DeepSeek Session log | Wait at the first event that was not uploaded and lost its content; they continue once the bundle is off. |

Projections and other registered states, such as titles, token usage, todo lists, and subagent catalogs, keep the values of the complete log. Forks and forked subagents receive the complete stored history, and the child releases it again.

<a id="memory-limit"></a>

### Memory limit for opening

A stored log is compressed, so a file of moderate size can decode to gigabytes. `maxDecodedLogBytes` limits the decoded text held at once while a Session opens:

| Log | What happens |
|---|---|
| A saved copy exists | Only the copy and what was appended since are decoded. |
| No copy, and the log fits the limit | The complete log is decoded once and then reduced. |
| No copy, and the log exceeds the limit | The log is read twice, one row at a time, to find the history start and to write the reduced copy; the Session then opens from the copy. The complete log is never in memory. |
| The available history alone exceeds the limit | The Session does not open. This concerns Sessions that were never compacted, those with extremely many events, and logs of an older Session format, which have to be converted as a whole. |

A Session that does not open reports `SESSION_LOG_TOO_LARGE`, in the Web UI as `session/log-too-large`, with a message that names both remedies: raise `maxDecodedLogBytes`, or switch the bundle off. Nothing is written or kept for it, other Sessions and search in them are not affected, and it opens normally after either remedy. Logs without a saved copy open one after the other, so that several of them do not add up.

The limit counts log text, not process memory. In the measurements below the process peaked at up to 550 MB above idle with the default. A log that fills the limit with small events needs more; plan for about six times the limit.

### Switching the bundle

Switching on covers live and stored Sessions at once. Switching off reads the complete stored log of each live Session again, one Session at a time, and open pages then reload it. Stored Sessions are complete on their next read. No reload or restart is needed. If the log of a live Session cannot be read at that moment, the plugin logs a warning, and that Session shows its older history after it is closed and opened again.

### Measured effect

Measured on a 2-core Linux machine with Node.js 26 and a synthetic log of 59,963 events (124 MiB as text, 36.6 MiB compressed) whose latest compaction left 508 events, just below the default memory limit. Each value is the median of five runs for viewing and three for resuming; the memory values are those of viewing.

| | Bundle off | On, first open | On, later opens |
|---|---|---|---|
| Open to view | 2.0 s | 3.7 s | 1.1 s |
| Open to resume an Agent | 2.5 s | 2.5 s | 1.8 s |
| Memory held afterwards | 132 MB | 17 MB | 17 MB |
| Peak process memory | 343 MB | 448 MB | 206 MB |

Logs above the default memory limit, on the same machine, opened to view. Each value is the median of three runs, except that the larger log was opened once with the bundle off.

| | Bundle off | On, first open | On, later opens |
|---|---|---|---|
| 547 MiB of text, 264,246 events: time | 6.2 s | 23.5 s | 3.5 s |
| Peak process memory | 958 MB | 415 MB | 319 MB |
| 1,095 MiB of text, 528,492 events: time | 13.6 s | 39.1 s | 6.9 s |
| Peak process memory | 1,719 MB | 656 MB | 460 MB |

A Session benefits in proportion to the history before its latest compaction. A log of 7,623 events (16 MiB as text) opened in 0.41 s without the bundle and in 0.34 s with a saved copy.

### Failures

A saved copy is used only after its checksum matches the stored bytes and the combined log passes the ordinary validation. A copy that does not match is deleted with a warning, and the complete log is decoded. When a copy cannot be written, the plugin logs a warning and later opens decode the complete log. A log whose reduced form would replay to another model context stays complete, with a warning.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Modules

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | `Config`, the reducer registered with the backend, the reduction of live Sessions, and the restoration on unload |
| [`src/reduce.ts`](src/reduce.ts) | Where history starts, and what older events keep |
| [`src/saved-copies.ts`](src/saved-copies.ts) | The files of the reduced copies |
| [`cordis.patch.yml`](cordis.patch.yml) | The optional bundle row |

### Reduced events

A reduced log has the same number of events as the stored one. Message text, reasoning, tool arguments and results, streams, summaries, and long strings of message and tool events are removed; identifiers, types, surface operations, and references between events stay. The log therefore passes the same validation and folds to the same surface, which the plugin checks before it uses the result. The [design record](../../../.agents/notes/implemented/architecture/2026-12-25-sparse-session-event-residency.md) explains why events are emptied instead of dropped.

Older events keep their content in memory, though no history reader offers them, in two cases: messages still in the context, such as the system prompt, and messages the latest model answer was based on. The second group is released after the next answer, because token accounting compares the current context with them.

### Saved copies

`<directory>/<digest of the Session id>.reduced.zst` holds the reduced rows, the registered states at that moment, and the stored prefix they stand for: event count, byte length, and CRC-32. The backend reads the stored bytes, compares the checksum, and decodes only what was appended since. The directory has mode `0700` and each file `0600`. A copy taken from a stored log serves readers; only a copy taken from a live Session, whose Agent registered all of its states, also serves an Agent that resumes.

The plugin deletes a copy with its Session, deletes copies of unknown Sessions when it starts, and deletes all copies when it is switched off.

</details>

-----

<a id="model-experience"></a>
## Model Experience

None, as model requests derive from the surface, whose events keep their content.

#### KV Cache effect

None; model requests are identical with and without the bundle.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The first open is slower** — without a usable copy the log is decoded and then reduced. Above the memory limit it is read twice, which takes about three to four times as long as without the bundle.
- **Not every operation is limited** — forking a Session and switching the bundle off read complete history, as they do without the bundle.
- **A long Session can stop opening** — a Session that grows beyond the limit without a compaction stays usable while it is live, but does not open again until the limit is raised or the bundle is off.
- **Damaged logs above the limit are not repaired** — a log with invalid rows at its end is reported as corrupt, while a smaller one opens without them. An incomplete last write is repaired in both cases.
- **The stored file is still read completely** — verifying the checksum reads every stored byte; the saving is decompression, parsing, and memory.
- **Envelopes stay in memory** — a Session with very many events keeps a small object for each, and logs below the start are still validated on open.
- **Some short data of older events stays in raw reads** — tool names, short metadata, and long strings of event kinds the plugin does not know, such as titles, stay in the emptied events. No history reader offers those events.
- **A new state can block the event loop once** — a state registered after the release, or one without a version whose value depends on removed content, is folded from the stored log synchronously on its first read.
- **Automatic titles use the available history** — generating a new title for a compacted Session no longer sees its first messages.
- **Image files stay reachable** — attachments are stored outside the Session log, and the bundle does not touch them.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`tests/reduce.spec.ts` covers the cut and what emptied events keep; `tests/sparse-session.spec.ts` compares runs with and without the plugin over real storage, compaction, the Agent loop, queries, and a forked subagent, and damages saved copies; `tests/composition.spec.ts` composes the shipped `cordis.patch.yml`; `apps/web/tests/sparse-session.e2e.ts` switches the bundle on and off through the plugin manager while a page shows the Session. The memory limit has its own section in the plugin and backend specs, which compare a log read row by row with the same log read at once. The backend side is covered by `packages/session/session-persistence-jsonl/tests/reduced-logs.spec.ts`.

</details>
