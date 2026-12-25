---
description: "Reduce the memory long Sessions use: keep only the events an Agent's context uses in memory, and read older event payloads back from a private temporary file on demand."
kind: "package-bundle"
---

# @deepseek-ai/dsh-sparse-session

English | [中文](README.zh.md)

## Summary

Reduce the memory long conversations use. After you enable this optional bundle, a Session or subagent whose context was compacted releases the payloads of the events that left the context; they move to a private temporary file and are read back when something needs them. Stored Session logs, model requests, and every Session read stay the same. The cost is temporary disk space, slower opening of very large Sessions, and a synchronous disk read whenever an old payload is used.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

In the GUI, open the Plugins page, click "More" to open "Experimental plugins", and switch on "Sparse session". The installation ships the bundle switched off; the [plugin manager page](../../client/ui-plugin-manager/README.md#use-this-package) owns how More bundles are listed and enabled. Switching it on also covers Sessions that are already live; a Session that is only being viewed at that moment is covered the next time it is opened. Switching it off stops further offloading; events that were already offloaded stay readable for as long as anything refers to them, and Sessions opened afterwards stay in memory as they do without the bundle.

The bundle inserts one Host row, which an explicit composition can also mount:

```yaml
- id: sparse-session
  name: '@deepseek-ai/dsh-sparse-session'
  config:
    directory: !!js dshHomePath('cache', 'sparse-session')
```

The plugin injects `sessionData` and `sessions`, and works with every persistence backend. It needs Session data that implements [`substituteEvents`](../../core/session-data/README.md#replace-held-events), which the shipped provider does.

### Configuration

A profile patch replaces the row's whole `config`, so keep `directory` when you change another field.

| Field | Default | Meaning |
|---|---|---|
| `directory` | required | Directory the payload files are created in. On a memory-backed file system, such as a `tmpfs` `/tmp`, offloading saves nothing. |
| `recentEvents` | `256` | Latest events of every Session that stay in memory whether or not the context uses them. |
| `minPayloadBytes` | `256` | Payloads whose serialized length is below this stay in memory. |
| `readCacheBytes` | `1048576` | Most serialized bytes of read-back payloads kept in memory per Session. The latest one always stays. |
| `writeBatchBytes` | `1048576` | Serialized bytes written before the matching events are released. |
| `delayMs` | `2000` | Milliseconds between the cause of a pass over a live Session and the pass, so that consumers that scan a restored Session once do it in memory. |

<a id="what-stays-in-memory"></a>

### What stays in memory

| Session | In memory | On disk, read on demand |
|---|---|---|
| Live, including subagents | Events on the model-visible surface, the latest `recentEvents`, payloads below `minPayloadBytes`, and every event's envelope (`type`, `seq`, `time`, `surfaceOp`, `sourceEventSeqs`) | `data` of every other event |
| Opened only for reading, such as a Session shown in the GUI while no Agent runs it | The latest `recentEvents`, small payloads, and every envelope | `data` of every other event |

A pass over a live Session runs after a compaction or another surface replacement, after a Session with a stored history is restored, and whenever more than `recentEvents` events left the recent range since the previous pass. Data opened for reading is offloaded before the open returns. Registered Session states, such as projections, are folded before their events leave memory and stay in memory.

### Failures

When the payload file cannot be created or written, for example because the disk is full, the Session keeps its remaining events in memory, works as it does without the bundle, and the plugin logs one warning. A payload is verified by checksum when it is read back. If it cannot be read back unchanged, the read throws `HarnessError` with code `SPARSE_SESSION_PAYLOAD_UNREADABLE` instead of returning other content; the stored Session log is unaffected, and reopening the Session reads it again.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Modules

| File | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | `Config`, the Session listeners, and the schedule of passes |
| [`src/offload.ts`](src/offload.ts) | Which events a pass moves, and the write-then-replace order |
| [`src/cold-payloads.ts`](src/cold-payloads.ts) | The payload file, its index and read cache, and events that read from it |
| [`cordis.patch.yml`](cordis.patch.yml) | The optional bundle row |

### Offloaded events

An offloaded event is a frozen object with the original envelope and an enumerable `data` accessor. Property order, spreading, `JSON.stringify`, `structuredClone`, and `snapshotJsonValue` give the same results as for the original, so synchronous history readers need no change, and a reader that selects events by `type` reads nothing from disk. The payload it returns is deeply frozen, but it is a new object after the read cache dropped the previous one. The plugin hands these events to `ReadonlySessionData.substituteEvents`, which replaces them in the Session's data and in the log its surface reads. The [design record](../../../.agents/notes/implemented/architecture/2026-12-25-sparse-session-event-residency.md) explains why this needs a replacement operation in Session data instead of another `sessionData` provider.

A batch is written completely before its events are replaced, so an event always has its payload in memory or in the file. The surface only gains newly appended events, so an event that left it never has to return.

### The payload file

Each Session data object owns one file, created on the first offload with mode `0600` and unlinked before any payload is written. Its content is reachable only through this process, and the operating system frees it when the process ends, including after a crash. Session data stays readable after its Session closes and after this plugin unloads, so the file closes when the last event that reads from it is garbage collected. The file holds copies: the plugin never opens, reads, or writes a stored Session log.

### Backend copies

After offloading, the plugin calls `sessionPersistence.releaseDecodedLog(id)`, because the JSONL backend otherwise keeps the two latest decoded logs in memory and shares their events with the Session.

</details>

-----

<a id="model-experience"></a>
## Model Experience

None, as offloaded events keep their content and never belong to the surface that model requests are derived from.

#### KV Cache effect

None; model requests are identical with and without the bundle.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Opening still loads the whole log once** — persistence backends decode a complete log on open, so opening a large Session briefly needs the memory it needs without the bundle.
- **Envelopes stay in memory** — a Session with very many events keeps about a hundred bytes for each.
- **A restored Session can keep a backend copy until its first write** — a write handle keeps the log it decoded until the first append. Restoring normally appends a marker at once; when the stored log already ends with that marker, the copy stays until the next event.
- **Old payloads block the event loop while they are read** — a consumer that reads every old payload, such as a full export or an automatic review of each tool call, runs slower in proportion to the payloads it reads.
- **Projections and other derived state are not offloaded** — a state that copies event content keeps that copy in memory.
- **Disk space is freed by garbage collection** — the file of a closed Session keeps its space until its events are collected or the process ends, and it does not appear in directory listings.
- **Third-party Session data** — data whose class omits `substituteEvents` stays in memory.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

`tests/cold-payloads.spec.ts` covers event equality, the unlinked file, the read cache, and read failures; `tests/sparse-session.spec.ts` compares runs with and without the plugin over real storage, compaction, the Agent loop, and a forked subagent, including byte-identical stored logs; `tests/composition.spec.ts` composes the shipped `cordis.patch.yml` through the profile patch path and the Loader; `apps/web/tests/sparse-session.e2e.ts` switches the bundle on and off through the plugin manager of a running Web Host while an Agent is resident. To check a change against every history consumer, mount the plugin temporarily in the `SessionStore` constructor with all limits at `0` and run the core, session, compaction, and subagent suites: only tests that pin object identity, lazy folding, or pending timers may fail.

</details>
