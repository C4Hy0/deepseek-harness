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

### Switching the bundle

Switching on covers live and stored Sessions at once. Switching off reads the complete stored log of each live Session again, one Session at a time, and open pages then reload it. Stored Sessions are complete on their next read. No reload or restart is needed. If the log of a live Session cannot be read at that moment, the plugin logs a warning, and that Session shows its older history after it is closed and opened again.

### Measured effect

Measured on a 2-core Linux machine with Node.js 26 and a synthetic log of 35,712 events (135 MB as text, 34.5 MB compressed) whose latest compaction left 511 events. Each value is the median of five runs for viewing and three for resuming.

| | Bundle off | On, first open | On, later opens |
|---|---|---|---|
| Open to view, with the first page | 3.2 s | 3.9 s | 1.2 s |
| Open to resume an Agent | 2.8 s | 2.8 s | 1.5 s |
| Memory held afterwards | 188 MB | 17 MB | 15 MB |
| Peak process memory | 403 MB | 457 MB | 226 MB |

A Session benefits in proportion to the history before its latest compaction. A log of 1,531 events opened in 0.29 s without the bundle and in 0.23 s with a saved copy.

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

- **The first open is slower** — without a usable copy the complete log is decoded and then reduced, which needs as much peak memory as without the bundle, and more time.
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

`tests/reduce.spec.ts` covers the cut and what emptied events keep; `tests/sparse-session.spec.ts` compares runs with and without the plugin over real storage, compaction, the Agent loop, queries, and a forked subagent, and damages saved copies; `tests/composition.spec.ts` composes the shipped `cordis.patch.yml`; `apps/web/tests/sparse-session.e2e.ts` switches the bundle on and off through the plugin manager while a page shows the Session. The backend side is covered by `packages/session/session-persistence-jsonl/tests/reduced-logs.spec.ts`.

</details>
