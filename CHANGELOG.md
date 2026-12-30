# Changelog

## [Unreleased]

## [2.0.1] - 2026-12-31

### Changed

- Updated the shared copy of `host-stub.ts` to oh-my-omp/shared@c96d107.

## [2.0.0] - 2026-12-07

### Breaking Changes

- Only `write peer://<pid>?ask` remains. Use native `agent://peers` or `agent://peers?all` to find peers and `write agent://<pid>` to message one. Side questions require both peers to run the updated plugin; session-ID paths, independent discovery and message delivery are removed.

## [1.0.2] - 2026-12-02

### Fixed

- `peer://` guidance follows omp 19.3+ cross-instance messaging: the `peer://` line no longer limits `agent://<pid>` to peers in the same folder and offers it for a bare `peer://<pid>` peer when both omp processes are interactive and have `task.crossInstance` on; an incoming message from a main session names the sender's `agent://<pid>` beside its `peer://` reply path, or says `agent://<pid>` does not address a sender whose process hosts several main sessions; and messages, receipts and the `peer://` line of subagents say a reply reaches a subagent through `agent://<pid>/<agentId>` when both omp processes are interactive and have `task.crossInstance` on, instead of calling it one-way

## [1.0.1] - 2026-11-24

### Changed

- `@oh-my-pi/omptype` is now a peer dependency, and `@oh-my-pi/pi-utils` is no longer one

## [1.0.0] - 2026-11-22

### Breaking Changes

- The `peer_list`, `peer_ask` and `peer_send` tools and their `xd://peer_*` topics are gone: models use the `peer://` internal URL instead — `read peer://` lists peers, `write peer://<address>` sends a message and `write peer://<address>?ask` asks a side question whose answer is the write result
- Peers are addressed by process id (`peer://<pid>`, or `peer://<pid>/<sessionId>` when one omp process hosts several main sessions) instead of by session id, so an address stays valid across `/new` and resume

### Added

- Added the plugin setting `enabled` (default on; `/settings` → Plugins or `omp plugin config`): turned off, an omp process opens no peer endpoint and offers no `peer://`; a change takes effect when omp next starts
- Added peer:// write errors for missing, unreachable, ambiguous, unlisted or self targets and validation for malformed addresses, unsupported query parameters, empty content or oversized content
- An omp process accepts at most 20 messages per 10 minutes from any one other omp process; further messages are refused with `budget_exceeded`, so two models cannot wake each other forever (side questions are not counted)

### Changed

- Peer side questions now include in-flight tool calls, and peer prompts use peer:// sender labels with reply instructions for main senders and a one-way notice for subagents
- A side question's model usage is recorded in the asked session's usage journal under the purpose `omp-peers-ask`

### Security

- Escaped harness tags in peer messages so content cannot forge or close the message envelope

## [0.2.2] - 2026-11-21

### Fixed

- omp-peers loads again on omp 19 (it imported getDaemonRuntimeRoot, which omp 19 removed)

### Removed

- peer_list no longer lists omp processes that are not bridged, because omp 19 no longer exposes them to plugins

## [0.2.1] - 2026-11-19

### Changed

- Updated the shared copy of `i18n.ts` to oh-my-omp/shared@33dbe00.

## [0.2.0] - 2026-11-15

### Added

- Added Windows support: processes listen on per-user named pipes and peer discovery finds live peers from the pipe namespace

## [0.1.10] - 2026-11-12

### Changed

- 发布改为 omomp 的每日发布：合并到 main 不再升版本号，提交在 `## [Unreleased]` 下用 lgit 写条目；每天 02:00 GMT+9 由共享 workflow 把这一节发布到 `release` 分支、`v<version>` tag 与 GitHub Release；安装改为 `https://github.com/oh-my-omp/omp-peers#release`。
