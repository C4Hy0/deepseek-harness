## What changes

Without this plugin, every open session keeps its complete history in memory, including everything a compaction already removed from the agent's context. With it, a session keeps the messages its agent still uses and its most recent events. The rest moves to a temporary file and is read back when something needs it, for example when you scroll to old messages.

- **Sessions and subagents** release their older events a moment after each compaction, and also while a long session grows.
- **Sessions you resume** release the history outside the agent's context shortly after they open.
- **Sessions you only view** keep just their most recent events in memory.

## What stays the same

Saved sessions are written exactly as before and are never changed by this plugin. What the agent sees, search, export, forks, and history all work on the complete session. You can switch the plugin on or off at any time without restarting; a session that already released events keeps reading them back.

## Good to know

- The temporary files need about as much free disk space as the released history. They live in `cache/sparse-session` inside the DSH home folder, are removed from it as soon as they are created, and disappear when DSH closes.
- Loading a very large session still needs memory for the whole session for a short time, and takes longer than without the plugin.
