## What changes

Without this plugin, every open session keeps its complete history in memory, including everything a compaction already removed from the agent's context. With it, DSH works only with the history the agent still uses.

- **Older messages are not available.** Messages from before the last compaction disappear from the conversation, its timeline, and search. The top of the conversation says that older messages are unavailable.
- **Fast opening.** After you turn the plugin on, it prepares your saved sessions in the background, newest first, so that even very large ones open almost at once. Archived sessions are left out.
- **Little memory.** Very large sessions are read from disk piece by piece while you use them. DSH decides by itself how much memory to use, from what is free on your computer. No session is too large to open.

Sessions and subagents that were never compacted keep all their messages. They only open faster.

## Your history is safe

Saved sessions are written exactly as before, complete, and are never changed by this plugin. Turn the plugin off to see everything again: open conversations reload their full history by themselves, without a restart.

## Good to know

- Exporting a session, or copying it as Markdown, is refused while its older messages are unavailable, so that you never get an incomplete export by accident. Turn the plugin off to export.
- The copies that sessions open from are kept in `cache/sparse-session` inside the DSH home folder. For sessions that were never compacted they take about as much space as the saved sessions. Preparation stops by itself when the disk gets full. All copies are deleted when you turn the plugin off.
- Preparing many sessions for the first time can take a while. You can keep working; a session you open is prepared right away.
