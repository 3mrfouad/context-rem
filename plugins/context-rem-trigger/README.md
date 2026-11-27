# context-rem-trigger

Companion to [`context-rem`](https://github.com/3mrfouad/context-rem), installed with it. Claude Code doesn't let a plugin answer a compaction it started itself, so this one starts context-rem's compactions (`/ctx-rem now` and idle) and context-rem answers them. Before the first, it sends a probe; if Claude Code's own compaction would answer instead, it starts nothing, so these never fall back to your main model.
