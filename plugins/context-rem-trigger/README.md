# context-rem-trigger

Companion to [`context-rem`](https://github.com/3mrfouad/context-rem), installed with it. Claude Code never lets a mod answer a compaction that the same mod started, so this plugin starts context-rem's compactions (`/ctx-rem now` and idle compaction) and context-rem answers them. It adds one hidden command and a PreCompact guard: before its first compaction it sends a probe, and if Claude Code's own compaction would answer instead, it starts nothing, so these requests never fall back to a main-model compaction.
