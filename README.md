# omp-peers

English | [简体中文](README.zh-CN.md)

Use omp’s native peers for discovery and messages. This plugin adds one operation to the existing `write` tool: a private side question to another main session.

- **Choosing a peer**
  - **Discovery and messages.** Read `agent://peers` for the current project or `agent://peers?all` for all projects. To put a message in a peer’s conversation, write to its native address, e.g. `agent://12345`. Neither operation requires this plugin.
- **Asking a side question**
  - **Ask.** Use the PID from the native listing: `write(path: "peer://12345?ask", content: "Which branch are you reviewing?")`. The target answers from its current context without executing tools or adding the exchange to its conversation. Only the caller receives the answer, in the write result.
  - **Availability.** Both peers must enable the plugin and native cross-instance access. If the peer has no side-question endpoint, the write fails; it never sends a normal message instead. To disable side questions without affecting native messaging, turn off `enabled` under **Settings → Plugins → omp-peers** and restart omp.
  - **Limits.** A target answers one question at a time; a second receives `ask_busy`. Cancelling the write or reaching its five-minute timeout aborts the side turn. A question may use up to 64 KiB of UTF-8; answers over 32 KiB end with `[answer cut at 32 KiB]`.
