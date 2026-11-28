# Proof

Proof 0.2.4 provides Biome and TypeScript quality hooks for Claude Code and
Codex. Each hook runs only in repositories carrying its tool locally.

Fallow uses its upstream-managed hooks instead. Install those with the pinned
Fallow CLI's `hooks install --target agent --agent claude --user` and
`hooks install --target agent --agent codex --user` commands. Preview with
`--dry-run`, inspect with `hooks status --format json`, and verify activation
in a fresh harness session. Follow the repository's Fallow comparison-base policy.
Native Fallow hooks run before commit or push, not on Stop. Proof no longer
registers its custom Fallow handlers; their source remains for historical tests.

Keep version identity aligned across both plugin manifests, `package.json`,
and both personal marketplace entries.

## Plugin root

Run source commands from the plugin root: the directory containing this
`README.md`, `.claude-plugin/`, `.codex-plugin/`, and `hooks/`. In this
checkout, that is `config/agents/plugins/proof/`.

## What each hook does

- `biome-ci`: PostToolUse lints edited files and informs. Stop lints the changed
  file delta and blocks on failure.
- `typecheck-ci`: Stop runs whole-program TypeScript checking. Diagnostics in
  changed files block. Untouched-file diagnostics remain context, except global
  errors when a TypeScript configuration changed.

Codex apply_patch payloads carry no file_path, so Biome's PostToolUse handler
cannot identify those files. Its Stop handler checks them.

### Dependency-free constraint

The plugin's `package.json` carries no `dependencies` key, and its hook
sources import only `node:*` modules and Bun globals. Claude Code and Codex
run plugin hook sources with `bun run "<script>"` directly from the installed
plugin cache, which has no `node_modules` of its own. A hook that needed a
real dependency would need a build step (bundling it in, or vendoring), which
is why the constraint is enforced by a test, not just a convention.

## Source checks

From the plugin root:

```sh
bun run lint
bun run test
bun run typecheck
jq empty .claude-plugin/plugin.json .codex-plugin/plugin.json \
  ../.claude-plugin/marketplace.json
claude plugin validate --strict .
```

## Install from the inline marketplace

Set `MARKETPLACE_ROOT` to the `config/agents/plugins` directory in your dotfiles
checkout (the marketplace is named `personal`). On a normal dotfiles install,
that path is `~/.config/agents/plugins`:

```sh
DOTFILES_ROOT="${DOTFILES_ROOT:-$HOME/code/dotfiles}"
MARKETPLACE_ROOT="$DOTFILES_ROOT/config/agents/plugins"
```

### Claude Code

```sh
claude plugin marketplace add "$MARKETPLACE_ROOT"
claude plugin install proof@personal --scope user
```

If `personal` is already registered to this checkout, skip `claude plugin
marketplace add` and run `claude plugin marketplace update personal` before
installing or updating `proof`. Restart Claude Code so the new hooks take
effect.

### Codex

```sh
codex plugin marketplace add "$MARKETPLACE_ROOT"
codex plugin add proof@personal
```

If `personal` is already registered to this checkout, skip `codex plugin
marketplace add`. Rerun `codex plugin add proof@personal` to refresh the
installed payload from a local marketplace. Verify its returned path against
the released source with the shared plugin verifier before claiming the update
is complete.

### Antigravity

Proof is not meant for Antigravity. Proof ships hooks only, and Antigravity
does not convert hooks on install, so the plugin installs with no components.

### Codex hook trust

After updating, inspect `/hooks` in a fresh Codex session. Changed declarations
or hook positions can need approval again. Confirm the native Fallow gate and
Proof's Biome and TypeScript hooks are enabled and trusted, then run a canary.
Installation alone does not prove activation.

## Rollback

This is the rollback for the first Proof release, when no earlier dotfiles
revision contains a Proof package. Remove only the installed `proof` plugin,
and leave the inline `personal` marketplace registration in place for other
plugins:

```sh
# Claude Code
claude plugin uninstall proof@personal --scope user -y

# Codex
codex plugin remove proof@personal --json
```

Run each command only when that harness lists `proof` as installed. If the
plugin was never installed, there is nothing to remove. These commands do not
remove the marketplace or any other installed plugin. Use `claude plugin
disable proof@personal` when the package should remain installed but inactive.
