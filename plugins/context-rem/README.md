# context-rem

Cheaper long Claude Code sessions. Compactions (`/compact`, automatic, idle, and subagents') are answered with a summary written by a cheap model (Haiku by default) instead of your main model. The most recent turns and every message you typed are kept word for word. Idle sessions compact once the prompt cache has expired, so the next turn re-caches a small context. `/ctx-rem` shows the cache state and settings.

Installs with its companion `context-rem-trigger`. See the [repository README](https://github.com/3mrfouad/context-rem) for how it works, settings, and limits.
