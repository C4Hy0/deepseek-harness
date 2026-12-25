## What changes

Without this plugin, every open session keeps its complete history in memory, including everything a compaction already removed from the agent's context. With it, DSH works only with the history the agent still uses.

- **Older messages are not available.** Messages from before the last compaction disappear from the conversation, its timeline, and search. The top of the conversation says that older messages are unavailable.
- **Less memory.** The released history stays neither in memory nor in a temporary file.
- **Faster opening.** After a compacted session was opened once with the plugin, later opens skip the older part of the saved file. The first open takes longer than without the plugin.
- **A limit for very large sessions.** A session too large to load at once is read piece by piece instead, so opening it does not fill your memory. If even the part the agent still uses is too large, the session does not open and a message says what to do.

Sessions and subagents that were never compacted do not change.

## Your history is safe

Saved sessions are written exactly as before, complete, and are never changed by this plugin. Turn the plugin off to see everything again: open conversations reload their full history by themselves, without a restart.

## Good to know

- Exporting a session, or copying it as Markdown, is refused while its older messages are unavailable, so that you never get an incomplete export by accident. Turn the plugin off to export.
- Small copies that speed up opening are kept in `cache/sparse-session` inside the DSH home folder. They contain only the part of a session the agent still uses, and are deleted when you turn the plugin off.
