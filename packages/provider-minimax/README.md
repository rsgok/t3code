# MiniMax Code

This driver runs the open-source MiniMax Code local runtime in a separate process per T3 provider session. It shares the newline-delimited request and response transport with Pi. The bridge imports MiniMax's interactive runtime, session API and turn coordinator directly. Neither Pi nor an ACP server is required.

## Install on macOS

Use a supported Node version (24.2+ on the 24 line, or Node 26) and pnpm with package manager version switching enabled. From the T3 Code repository root, run

```sh
packages/provider-minimax/bridge/install.sh
~/.local/bin/t3-mcode --version
```

The installer verifies a pinned [MiniMax Code source archive](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967), uses its frozen lockfile and builds a second entry point alongside the CLI. Source, workers, licenses, and native dependencies stay in a versioned directory under `~/.local/share/t3-mcode`. The launcher pins the Node executable used for native dependencies. Reinstall after moving that executable or updating the bridge. Set `PREFIX` to install in another directory and set the provider's Command field to its `bin/t3-mcode` path.

Choose **Settings → Providers → Add provider → MiniMax Code**. The status check verifies `--version` and loads the account status and enabled models with `--inspect` in the MiniMax data directory. It falls back to the default and custom models if discovery times out. MiniMax checks account access when opening the first thread. It uses the default MiniMax profile unless you set `MINIMAX_PROFILE` or `MINIMAX_DATA_DIR` in that provider instance's environment. Use distinct profiles to isolate accounts.

If the profile needs authentication, use `~/.local/bin/t3-mcode login`. The launcher forwards login and provider management to the bundled official CLI. Use `~/.local/bin/t3-mcode provider list` to inspect configured providers. The default model follows MiniMax. Add explicit models in T3 with the runtime's `provider/model` ID, such as `custom_provider:my-relay/my-model`.

## Living UI

Ask MiniMax for a working calculator, chart or other interactive component in the chat. The native `html_render` tool is available in the active T3 conversation with or without MiniMax programmatic tool calling. It sends a complete HTML document to T3's existing renderer. No separate server, ACP configuration or additional model is needed.

T3 saves each published page as a thread attachment. Its existing sandbox handles inline interaction and full-screen viewing. Reopening the thread restores the page. Refreshing or opening a separate full-screen view starts the component from its initial state. Button clicks stay inside the component and do not send messages to the agent.

The T3 server keeps its own thread credentials, checks publication permissions and accepts only inline markup from the bridge. Use self-contained CSS and scripts. Update the bridge alongside the desktop app to enable this tool on existing installations.

## Behavior

- Supervised uses MiniMax's Ask policy by default. Enable **Auto permissions** for MiniMax's runtime classifier in supervised sessions. MiniMax can permit actions within the workspace automatically. A T3 approval grants the current request once. Full access selects MiniMax's process-local bypass mode. Neither mode changes the saved profile.
- The driver maps native session IDs, text, reasoning, tools, approvals, questions, steering and interrupts into T3 events. Existing ACP threads keep their original provider. Start a new thread to use this driver.
- The model picker offers **Code** and **Plan**. Plan uses MiniMax's native plan policy and can write the runtime's own plan artifact. At the native review prompt, select **Approve** for one implementation turn or submit feedback to revise the plan. A prompt starting with `/plan` requests planning for that turn.
- To enable the native Advisor tool, set **Advisor model** in the provider settings to a MiniMax `provider/model` reference. This T3 build opts into the OSS runtime's session advisor when configured. It respects `beta.advisor: false`. The main agent decides when to consult the second model, which may receive conversation context and incur additional usage. Clear the field to disable.
- Image attachments use MiniMax transport attachments. Inline delivery depends on model vision support and MiniMax size limits. Other files still use local paths. Enable **Context window** in the thread details menu to see the runtime's context estimate.
- Workers appear in Subagents with their prompt and result. The session tracks native background work, reports completion in the conversation and receives native delivery turns while the bridge is running. Closing the process ends background monitoring. A fresh bridge can reopen a saved conversation by its native ID.
- The bridge limits model retries to two before output commits, with a 12-second retry budget. This does not limit the duration of an individual request, offline suspension, user input or tool execution. A model failure never triggers a replay of the entire turn.
- Update the launcher and server together for protocol 5. Bulk history import remains unavailable.
- Select an explicit model for its supported thinking levels and context windows. Higher-usage choices are marked. Under **Supervised**, use **Supervised policy** to choose Ask, Auto or the provider default for the next prompt. Full access takes precedence.
- MiniMax write/edit, foreground Bash and TodoWrite tools populate native T3 diffs, command output and task progress. Running commands show the last 64 KiB of text. Type `/` or `$` to search workspace skills. Selecting a skill asks the agent to load it with MiniMax's own skill tool.
- Enable **Show in Usage** in the provider settings for cost, tokens and available Token Plan limits. An explicit `/usage` also checks the account. Custom API providers may not report limits.
- MiniMax can generate commit messages, PR descriptions, branch names, thread titles, review guides and transcript cleanups using tool-free completions. Review guides receive a read-only Git log, stat and patch against the base commit, with a 4 MiB limit per Git command. These requests use the selected model and may incur usage.
- The installer is separate from the desktop bundle. On a remote T3 environment install the bridge on the host running the T3 server.

## Commands and session controls

Type `/mm` for help. Prefix any MiniMax command with `/mm ` if the client reserves that shortcut. Start a fresh session after changing provider settings. Auto permissions, Memory and Bunny are opt-in.

| Action           | How to use it                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Goal             | `/goal --budget 20000 objective` creates a native goal. The budget is optional and MiniMax accounts for tokens at turn boundaries. Check `/goal status`, use `/goal pause` or Stop, then `/goal resume` or `/goal clear`. Keep T3 running during execution.                                                                           |
| Side question    | `/mm btw question` uses a hidden MiniMax session. Use Steer to ask during a turn. A session with no prior assistant reply starts an isolated one-shot. T3 may handle `/btw` itself.                                                                                                                                                   |
| Review           | `/review` or `/review focus` runs MiniMax's review of local uncommitted changes.                                                                                                                                                                                                                                                      |
| History          | Use T3's Fork and rollback controls at a saved native turn. MiniMax rewinds conversation history only. File restoration belongs to T3 checkpoints. Commands with no native message, compacted history and Bunny replies may lack a fork boundary.                                                                                     |
| Context          | `/context` reports usage. `/compact` uses native summarization. Use `/mm compact instructions` for a custom focus.                                                                                                                                                                                                                    |
| Background work  | `/tasks`, `/tasks show ID` and `/tasks stop ID` apply to the active MiniMax session. Stop supports background shell jobs and delegated agents.                                                                                                                                                                                        |
| Policy           | `/permissions` shows the effective MiniMax process policy. Full access takes precedence over Auto.                                                                                                                                                                                                                                    |
| Models and quota | Select an enabled model in the picker or inspect `/models`. `/usage` and `t3-mcode --usage` request plan information on demand. Only subscribed accounts with available quota data show remaining amounts and resets.                                                                                                                 |
| Memory           | Enable **Memory** to allow the configured native memory policy and explicit project notes. Use `/memory add text`, `/memory list` and `/memory forget ID`. Notes live under the MiniMax data directory keyed by the real workspace path and accompany future ordinary prompts. Forgetting a note leaves earlier conversations intact. |
| Bunny            | Enable **Bunny coordinator**, then use `/bunny prompt`, `/bunny tasks` or `/bunny artifacts`. Bunny uses its own shared root and workspace across projects in this MiniMax profile. Use a separate profile for isolation.                                                                                                             |

## Usage history

**Show in Usage** allows T3 to read the selected MiniMax profile's local token ledger. The reader opens `v2/sqlite/runtime-state.sqlite` read-only and selects usage fields only. It follows `MINIMAX_DATA_DIR`, `MAVIS_DATA_DIR` or `MINIMAX_PROFILE`. Dates and history retention use the normal Usage settings. No active Token Plan is required for Cost or Tokens.

By default the profile includes sessions from other MiniMax clients. Enable **Only count T3 Code sessions** to limit both metrics to session IDs linked to T3 threads or their run attempts. This is session attribution. A session used in both apps counts in full. Sessions without a T3 reference are excluded in this mode. If multiple allowed instances point to the same profile, an all-sessions instance includes the whole profile. Copies of the same ledger rows count once.

The Model breakdown keeps each full route, including `custom_provider:relay/model`. Positive recorded costs take precedence over model estimates. A missing or zero amount falls back to T3's model price table because MiniMax writes zero for unknown prices. Use **Set price** on a model to explicitly override its price in USD per million tokens. Without a known price, tokens still count and the model is marked **Unpriced**. The API estimate does not represent a subscription charge.

### Native connections and usage details

Open **Settings → Providers → MiniMax Code → Custom models and MCP → Manage connections**. This opens the selected MiniMax profile. Changes also affect MiniMax Code clients that share it. T3 requires provider management permission. A custom connection needs an HTTP(S) base URL, API format, key and model IDs. The list omits keys. Leave the key blank to retain it on an unchanged endpoint. To rotate multiple keys, use MiniMax Code. A provider connection test can send a small request to that endpoint.

Use **Test connection** on a configured MCP server to see the tool names returned by a fresh connection. A configured state alone does not verify connectivity. Only user-managed servers can be toggled. Start a new session to pick up changed tools.

Expand the counters below a reply to see input, output, cache reads and context components. Counts include requests for the main turn and its continuations. The cache percentage uses total input including cache reads and writes. The reply shows an estimate when a matching **Set price** override exists, otherwise a positive native amount when available. **Unpriced** means no usable turn price. The Usage dashboard can additionally apply its public pricing table. Context size describes the current window and can differ from processed tokens. Local slash commands without model requests have no turn charge.

Usage scans keep a bounded, in-memory cache of request counters per database. New requests are read by increasing SQLite row ID. Widening the date range, pruning rows or replacing a database causes a fresh read. Restarting T3 clears this cache.
