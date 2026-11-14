# Agent notes for tmux-web

tmux-web is a Rust (axum) server plus a no-build-step ES-module front end (`web/`) that shows tmux
sessions as xterm.js panels in a dockview layout. `docs/CONTRACT.md` is the design and API spec:
read the section you touch, and update it in the same commit as the behaviour change.

## Build and test

```sh
cargo build                                   # debug build; the e2e tests run target/debug/tmux-web
cargo test                                    # unit + integration tests (isolated tmux sockets)
cargo clippy --all-targets -- -D warnings && cargo fmt --check
cd e2e && npm ci && npm test                  # browser tests (headless Chromium)
```

- Run `cargo test` with `env -u TMUX_WEB_TOKEN -u TMUX_WEB_ALLOW_HOSTS` when the shell inherited
  tmux-web settings; some tests assert the defaults.
- e2e browser: `TMUX_WEB_CHROME=<path to chrome>` picks the Chromium binary (default: Playwright's
  cached one); `TMUX_WEB_BIN=<path>` runs the e2e tests against another tmux-web binary (e.g. an
  installed release build, as a smoke test). `TMUX_WEB_SHOT_DIR=<dir>` makes some tests save
  screenshots.
- A few e2e tests (dnd, split/maximise, persistence) are timing-sensitive under load: rerun a lone
  failure once before treating it as real, and say so.
- `web/` is embedded with rust-embed: a debug build reads it from disk, a release build embeds it,
  so rebuild the release binary after any `web/` change.

## Rules

- Tests never touch the user's tmux server: every tmux command uses an isolated `-L`/`-S` socket
  and kills it afterwards. Never run the real `claude` in tests; use the fake `claude` script
  (`e2e/lib/fake-claude.js`, the Rust integration helper) on a test socket. Snooze sends SIGTERM:
  tests must only ever signal processes they started.
- This repository is public. Before every push, check the diff for anything from your machine:
  user names, home paths, host names, IP addresses, domains, tokens. Use placeholders
  (`192.168.1.5`, `<machine>`) in docs and tests.
- No new dependencies (crates or npm) without saying so; front-end libraries are vendored under
  `web/vendor/`.

## Tabs stopped flashing? Check the Claude Code bell hooks

A tab flashes when the program in it rings the terminal bell. Claude Code only does that through
hooks in `~/.claude/settings.json` that run `~/.claude/hooks/tmux-bell.sh` (the script and the
JSON are in the README section "Claude Code: flash the tab when it needs you"). That file is
outside this repository and can be overwritten (for example by restoring an old backup), which
silently stops the flashing. tmux-web itself is fine if `e2e/tests/18-bell-attention.test.js`
passes.

Check, then reapply if needed (it edits the user's settings: ask first, and keep the backup):

```bash
jq '[.. | .command? // empty | select(test("tmux-bell"))] | length' ~/.claude/settings.json   # expect 3

S=~/.claude/settings.json; cp -p "$S" "$S.bak-$(date -u +%Y%m%d-%H%M%S)"; H="$HOME/.claude/hooks/tmux-bell.sh"
jq --arg h "$H" '.hooks.Notification = [{"hooks":[{"type":"command","command":$h}]}]
  | (if ([.hooks.Stop[]?.hooks[]?.command] | index($h)) then . else .hooks.Stop[0].hooks += [{"type":"command","command":$h}] end)
  | (if ([.hooks.PreToolUse[]? | select(.matcher=="AskUserQuestion")] | length) > 0 then . else .hooks.PreToolUse += [{"matcher":"AskUserQuestion","hooks":[{"type":"command","command":$h}]}] end)' \
  "$S" > "$S.new" && jq empty "$S.new" && mv "$S.new" "$S"
```

The command is safe to run twice. `printf '\a' > /dev/tty` in a hook does not work: hooks have no
terminal. Running Claude Code sessions load hooks when they start, so they flash only after a
restart (or a snooze and wake from tmux-web).
