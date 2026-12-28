# MiniMax Code

This driver runs the open-source MiniMax Code local runtime in a separate process per T3 provider session. It shares the newline-delimited request and response transport with Pi. The bridge imports MiniMax's interactive runtime, session API and turn coordinator directly. Neither Pi nor an ACP server is required.

## Install on macOS

Use a supported Node version (24.2+ on the 24 line, or Node 26) and pnpm with package manager version switching enabled. From the T3 Code repository root, run

```sh
packages/provider-minimax/bridge/install.sh
~/.local/bin/t3-mcode --version
```

The installer verifies a pinned [MiniMax Code source archive](https://github.com/MiniMax-AI/minimax-code/tree/83d6ef829e74471eef2ab0adfac9fad361c71967), uses its frozen lockfile and builds a second entry point alongside the CLI. Source, workers, licenses, and native dependencies stay in a versioned directory under `~/.local/share/t3-mcode`. The launcher pins the Node executable used for native dependencies. Reinstall after moving that executable or updating the bridge. Set `PREFIX` to install in another directory and set the provider's Command field to its `bin/t3-mcode` path.

Choose **Settings → Providers → Add provider → MiniMax Code**. The status check only calls the launcher with `--version`. MiniMax checks account access when opening the first thread. It uses the default MiniMax profile unless you set `MINIMAX_PROFILE` or `MINIMAX_DATA_DIR` in that provider instance's environment. Use distinct profiles to isolate accounts.

If the profile needs authentication, use `~/.local/bin/t3-mcode login`. The launcher forwards login and provider management to the bundled official CLI. Use `~/.local/bin/t3-mcode provider list` to inspect configured providers. The default model follows MiniMax. Add explicit models in T3 with the runtime's `provider/model` ID, such as `custom_provider:my-relay/my-model`.

## Behavior

- Supervised delegates to MiniMax's Ask policy. MiniMax can permit actions within the workspace automatically. A T3 approval grants the current request once. Full access selects MiniMax's process-local bypass mode. Neither mode changes the saved profile.
- The driver maps native session IDs, text, reasoning, tools, approvals, questions, steering and interrupts into T3 events. Existing ACP threads keep their original provider. Start a new thread to use this driver.
- Native fork, rollback, importing MiniMax history, dedicated Plan mode, background text generation and a separate Advisor selector are unavailable. Attachments are passed as local paths.
- The installer is separate from the desktop bundle. On a remote T3 environment install the bridge on the host running the T3 server.
