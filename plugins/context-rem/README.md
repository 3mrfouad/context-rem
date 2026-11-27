# context-rem

Writes Claude Code's compaction summaries with a smaller model (Haiku by default) instead of your main model, and keeps the messages you typed as you wrote them. It can also compact a session after its prompt cache has expired, so the next message re-caches a smaller context. `/ctx-rem` shows the current state.

Install (Claude Code 2.1.287 or later):

```
/plugin install context-rem --marketplace 3mrfouad/context-rem
```

This also installs its companion, `context-rem-trigger`. How it works, settings and limits are in the [repository README](https://github.com/3mrfouad/context-rem).
