---
description: "Open Sessions of any size quickly and with little memory: while the bundle is on, stored Sessions are prepared in the background, only the history an Agent's context uses is available, and stored Session logs stay complete."
kind: "package-bundle"
---

# @deepseek-ai/dsh-sparse-session

English | [中文](README.zh.md)

## Summary

Reduce the memory long conversations use, and open them faster. This optional bundle prepares stored Sessions in the background, so that they open quickly, and reads Sessions that are too large for memory page by page. A Session or subagent whose context was compacted offers only the history its Agent still uses: older messages leave memory and no longer appear in the Web UI, search, or export. Stored Session logs stay complete and unchanged, model requests stay the same, and switching the bundle off brings the complete history back without a restart.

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

The plugin injects `sessionData`, `sessionPersistence`, and `sessions`, reads the archive of `workspaceRegistry` when that service is mounted, and asks [Subagent Archive](../subagent-archive/README.md) which subagents are archived when that bundle is on. It needs a persistence backend that supports [log reduction](../../session/session-persistence/README.md#reduce-logs), which the shipped JSONL backend does. With another backend it logs one warning and every Session stays complete.

### Configuration

A profile patch replaces the row's whole `config`, so keep `directory` when you change another field.

| Field | Default | Meaning |
|---|---|---|
| `directory` | required | Directory of the copies that Sessions are opened from. |
| `delayMs` | `2000` | Milliseconds between a compaction or a restored Session and the release of older history. |

How much log text is held in memory is not configurable, because it follows the memory that is free at the moment; see [Opening and memory](#memory).

<a id="what-is-available"></a>

### What is available

History starts after the last message that left the Agent's context, normally the one before the latest compaction summary. A Session that was never compacted has no such message and stays complete.

| Reader | Events from before that start |
|---|---|
| Web UI | Not shown. Paging ends there with the note "Older messages are unavailable", and the turn rail leaves those turns out. An open page updates by itself when the start moves or the bundle is switched. |
| Session queries, search, and tools that use them | `readEvent` and `traceEvent` answer `SESSION_QUERY_EVENT_NOT_FOUND`; search and event lists leave them out. `readSession` reports the start as `historyStart`. |
| ZIP and Markdown export | Refused with HTTP status 409, because the result would look complete. A ZIP download of a complete Session that includes such a subagent fails when it reaches that subagent. |
| Session events in memory and persistence handles | Return an event with its seq, type, time, and structure but without its content, and report the start as `reduction.historyStart`. |
| Plugins that call `readEvents()` of a Session or its data | Receive complete events. Older ones are read from the stored log for that call and do not stay in memory, so [auto-review](../auto-review/README.md), for example, still learns the instructions that a compaction replaced. |
| Uploads of the DeepSeek Session log | Wait at the first event that was not uploaded and lost its content; they continue once the bundle is off. |

Projections and other registered states, such as titles, token usage, todo lists, and subagent catalogs, keep the values of the complete log. Forks and forked subagents receive the complete stored history, and the child releases it again.

<a id="memory"></a>

### Opening and memory

A stored log is compressed, so a file of moderate size can hold gigabytes of text. No Session is refused for its size. How it opens depends on its log:

| Log | What happens |
|---|---|
| A copy exists | The Session opens from the copy. Events stored after the copy was made are read from the log. |
| No copy, small log | The log is decoded in memory. The copy is made afterwards. |
| No copy, large log | The log passes through memory in slices while its events are checked and written to the copy; then the Session opens from the copy. |

The events of a small copy are held in memory as usual. Those of a large one stay on disk in compressed pages of about 64 KiB of text: memory holds two bytes per event and a limited number of pages, and an event is read when something uses it. Sessions that were never compacted, that have millions of events, or whose log has an older format open this way too. A log of an older format keeps its complete history until the Session is resumed, which converts it.

Limits follow the memory that is free: the smaller of what the system or container has left for the process and what the JavaScript heap may still grow by, measured at most every 250 ms.

| Limit | Share of free memory | At least | At most |
|---|---|---|---|
| Log text decoded at once | 1/32 | 2 MiB | 64 MiB |
| Text of a copy whose events are all held | 1/256 | 1 MiB | 8 MiB |
| Pages kept for the next read, for all Sessions | 1/64 | 4 MiB | 48 MiB |

Decoded events take about three to four times their text. A single event always has to fit into memory. When less than 256 MiB is free, live Sessions move their events to their copies as well.

<a id="background"></a>

### Preparation in the background

After it is switched on, and at each start, the bundle makes copies of all stored Sessions, newest first, except those in the [archive](../../workspace/workspace/README.md). It also prepares a Session that leaves the archive, and one that was closed after more than a little was stored. A copy that already fits its log is kept.

With [Subagent Archive](../subagent-archive/README.md) on, preparation also skips archived subagents and the subagents they created, without reading their logs. It asks again when a waiting Session gets its turn. Without that plugin, no subagent counts as archived, and all are prepared.

One Session is prepared at a time, in periods of about 8 ms with rests in between, so that the Host stays responsive. Preparation takes no write ownership and reads what is stored at the moment, so a Session that an Agent or another process is writing is neither blocked nor changed. If a user opens a Session in the Web UI, it moves ahead of the Sessions still waiting, and the open uses the result when it is already being prepared. Preparation waits while less than 256 MiB of memory is free, and stops with a warning before it would leave less than 2 GiB of disk space. A Session that cannot be read is tried twice, reported in the log, and skipped. The Host log states how many Sessions were prepared.

### Switching the bundle

Switching on covers live and stored Sessions at once. Switching off reads the complete stored log of each live Session again, one Session at a time, and open pages then reload it. Stored Sessions are complete on their next read. No reload or restart is needed. If the log of a live Session cannot be read at that moment, the plugin logs a warning, and that Session shows its older history after it is closed and opened again.

### Measured effect

Measured on a 2-core Linux machine with Node.js 26 and synthetic logs, opening the Session to view it and reading its projections and first page. Each value is the median of three runs; idle, the process takes about 115 MB.

| Session | Bundle off | Without a copy | Prepared |
|---|---|---|---|
| 16 MiB of text, compacted, 7,623 events | 0.32 s, 176 MB | 0.43 s, 190 MB | 0.12 s, 137 MB |
| 74 MiB, compacted, 35,571 events | 0.90 s, 272 MB | 5.1 s, 361 MB | 0.37 s, 181 MB |
| 1,095 MiB, compacted, 528,492 events | 11.1 s, 1,766 MB | 60.2 s, 455 MB | 0.09 s, 152 MB |
| 1,091 MiB, never compacted, 527,801 events | 11.1 s, 1,752 MB | 29.0 s, 299 MB | 0.13 s, 157 MB |
| 1,050 MiB, format version 3, 124,800 events | 6.6 s, 2,057 MB | 22.1 s, 392 MB | 0.10 s, 134 MB |
| 309 MiB, 4,006,000 events (one run) | 20.7 s, 1,220 MB | 43.6 s, 519 MB | 0.96 s, 418 MB |

The memory values are peaks of the whole process.

"Without a copy" is an open that nothing prepared; it leaves a copy behind. With the JavaScript heap limited to 256 MiB, each of these logs still opened, with a process peak of at most 391 MB, while the 1,091 MiB log ran out of memory with the bundle off.

Resuming reads the messages in the context to count their tokens, so its time depends on the context and not on the log:

| Session | Bundle off | Prepared |
|---|---|---|
| 74 MiB, compacted | 1.2 s, 273 MB | 0.80 s, 189 MB |
| 1,095 MiB, compacted | 16.2 s, 1,745 MB | 1.3 s, 355 MB |
| 1,091 MiB, all in the context | 69.9 s, 2,089 MB | 10.6 s, 482 MB |

Preparing the two logs of about 1.1 GiB in the background took 157 s and 72 s with the event loop never blocked for longer than 90 ms.

### Failures

A copy is used only while the stored log is unchanged since it was made, or still starts with the same bytes, which a CRC-32 shows. Each page and the index carry checksums. A copy that is damaged or stands for another log is deleted with a warning and made again. If a page becomes unreadable while a Session uses it, reading one of its events fails with `SESSION_EVENT_PAGE_UNREADABLE`; the stored log is unaffected, and the Session works again after it is reopened.

When the directory cannot be used, pages go to the temporary directory of the system, with a warning, and later opens have to read the log again. A log whose reduced form would replay to another model context stays complete, with a warning.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Modules

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | `Config`, the registration with the backend, live Sessions, and the restoration on unload |
| [`src/analysis.ts`](src/analysis.ts) | One pass over a log that finds the cut and folds the registered states |
| [`src/reduce.ts`](src/reduce.ts) | Where history starts, and what older events keep |
| [`src/background.ts`](src/background.ts) | The preparation of stored Sessions |
| [`src/memory.ts`](src/memory.ts) | The limits derived from free memory |
| [`cordis.patch.yml`](cordis.patch.yml) | The optional bundle row |

### Reduced events

A reduced log has the same number of events as the stored one. Message text, reasoning, tool arguments and results, streams, summaries, and long strings of message and tool events are removed; identifiers, types, surface operations, and references between events stay. The log therefore passes the same validation and folds to the same surface, which the backend checks before it uses the result. The [design record](../../../.agents/notes/implemented/architecture/2026-12-25-sparse-session-event-residency.md) explains why events are emptied instead of dropped.

Older events keep their content in memory, though no history reader offers them, in two cases: messages still in the context, such as the system prompt, and messages the latest model answer was based on. The second group is released after the next answer, because token accounting compares the current context with them.

### Copies

The backend makes, checks, and opens the copies; see [its README](../../session/session-persistence-jsonl/README.md#copies) for the file. `<directory>/<digest of the Session id>.pages` holds the events in pages, the registered states, the surface, and the state of the log checks at that point, so that opening repeats none of that work. A log that grew is continued from its copy: only the new events are read from the log. The directory has mode `0700` and each file `0600`.

A copy of a compacted Session holds what the Agent still uses. A copy of a Session that was never compacted holds all of it and takes about as much disk space as its stored log.

A copy is deleted with its Session. Copies of unknown Sessions and files that a crashed process left behind are deleted at the start, and all copies when the bundle is switched off.

</details>

-----

<a id="model-experience"></a>
## Model Experience

None, as model requests derive from the surface, whose events keep their content.

#### KV Cache effect

None; model requests are identical with and without the bundle.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **An open without a copy takes longer** — a large log is checked and written to its copy first, which takes about three to six times as long as without the bundle.
- **Copies need disk space** — together about as much as the stored logs of the Sessions that were never compacted.
- **Preparation uses processor time** — about 40 percent of one core until every Session has a copy, and again after the bundle was switched off and on.
- **Archived Sessions and subagents are not prepared** — they open like any Session without a copy, and a copy made before archiving stays. A restored subagent is prepared when it is next opened in the Web UI, or at the next start.
- **Looking up an archived subagent can copy its creator** — when no cached state tells whether a subagent is archived, its creator's log is read, which saves a copy of the creator even if the creator is in the Session archive.
- **The largest event and the context stay in memory** — an event is read as a whole, and an Agent holds the messages it sends.
- **Resuming blocks the event loop while tokens are counted** — for as long as reading the messages in the context takes; without the bundle the same work follows a complete decode.
- **A new state can block the event loop once** — a state registered after the copy was made, or one without a version whose value depends on removed content, is folded from the stored log synchronously on its first read. This includes states that only a running Agent registers, on the first resume of a compacted Session.
- **Some views grow with the number of turns** — the turn outline and similar projections hold an entry per turn, with and without the bundle, and copy all entries for each turn. A log of 100,000 turns took 168 s to prepare and then opened in 0.5 s; without the bundle, viewing it blocked the event loop for 130 s.
- **Only the shipped decoder is bounded for uncommon Node.js builds** — when the private Zstandard interface of Node.js is missing, each compressed frame is decompressed as a whole.
- **Plugins wait for older events** — `readEvents()` decodes the stored log from its start to the end of the requested range, which took 7 s for all 79,000 events of a log with 180 MB of text. Plugins that read events synchronously receive older ones without content.
- **Some short data of older events stays in raw reads** — tool names, short metadata, and long strings of event kinds the plugin does not know, such as titles, stay in the emptied events. No history reader offers those events.
- **Automatic titles use the available history** — generating a new title for a compacted Session no longer sees its first messages.
- **Image files stay reachable** — attachments are stored outside the Session log, and the bundle does not touch them.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`tests/reduce.spec.ts` covers the cut and what emptied events keep; `tests/sparse-session.spec.ts` compares runs with and without the plugin over real storage, compaction, the Agent loop, queries, and a forked subagent, damages copies, and prepares stored Sessions in the background; `tests/auto-review.spec.ts` reviews tool calls after a compaction replaced the user's instructions; `tests/composition.spec.ts` composes the shipped `cordis.patch.yml`; `apps/web/tests/sparse-session.e2e.ts` switches the bundle on and off through the plugin manager while a page shows the Session. Limits are replaced in the specs, so that small logs take the paths of large ones and can be compared with the same logs in memory. `packages/session/session-persistence-jsonl/tests/reduced-logs.spec.ts` and `event-pages.spec.ts` cover the copies, `packages/core/session/tests/paged-events.spec.ts` the event array.

</details>
