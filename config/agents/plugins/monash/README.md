# Monash

Monash is a private dotfiles plugin and the broad home for Nathan's Monash
skills and tools. `monash-foundry` is its first skill; future Monash skills
can live beside it under `skills/`.

The package identity is `monash` at version `0.5.0`. Keep that identity and
version aligned in both plugin manifests and the `personal` marketplace entry.
The package is source-owned by the inline dotfiles marketplace. Installing the
plugin exposes the skill; it does not run the Foundry launcher installer.

## Plugin root

Run source commands from the plugin root: the directory containing this
`README.md`, `.claude-plugin/`, `.codex-plugin/`, `skills/`, and `scripts/`.
In this checkout, that is `config/agents/plugins/monash/`.

The Foundry implementation payload lives at `scripts/foundry/`. Its installed
CLI names are `foundry`, `monash-foundry`, and `monash`; read
[`scripts/foundry/README.md`](scripts/foundry/README.md) for the launcher
contract and [`skills/monash-foundry/SKILL.md`](skills/monash-foundry/SKILL.md)
for the agent-facing workflow.

Runtime placement comes from the sealed `host_profiles` registry in
`scripts/foundry/config.json`. Outside Herdr, `foundry --host PROFILE_ID`
attaches the selected profile's dedicated Herdr session; its declared `local`
or `ssh` transport controls placement. The current `mini` profile is the
initial SSH profile. `monash launch` selects the host profile, model, native
agent, and working directory.

## Source checks and disposable discovery

From the plugin root:

```sh
jq empty .claude-plugin/plugin.json .codex-plugin/plugin.json \
  ../.claude-plugin/marketplace.json
claude plugin validate --strict .
claude plugin validate --json ../.claude-plugin/marketplace.json
PYTHONDONTWRITEBYTECODE=1 \
  python3 -m unittest discover -s scripts/foundry -p 'test_*.py' -v
```

The Harnesses can inspect this checkout without a live registration. Claude
loads the package for one command with `--plugin-dir`:

```sh
claude --plugin-dir "$PWD" plugin details monash
claude --plugin-dir "$PWD" plugin list --json
```

Codex discovery must use a disposable `CODEX_HOME`; the commands below write
only to the temporary Harness state and install no live plugin:

```sh
probe_dir="$(mktemp -d "${TMPDIR:-/tmp}/monash-codex-discovery.XXXXXX")"
CODEX_HOME="$probe_dir" codex plugin marketplace add \
  "$(cd .. && pwd)" --json
CODEX_HOME="$probe_dir" codex plugin list --available --json \
  --marketplace personal
CODEX_HOME="$probe_dir" codex plugin add monash@personal --json
CODEX_HOME="$probe_dir" codex plugin list --json --marketplace personal
```

Remove the exact temporary directory after inspection. Do not point these
commands at the live Codex home.

The repository marketplace currently has an unrelated strict-validation
warning: the `my-second-brain-playground` entry declares `0.9.5`, while its
Claude manifest declares `0.11.0`. Do not repair that entry in the Monash
package change. The live Codex configuration also has a stale
`my-second-brain-dev` local marketplace whose root has no supported manifest;
the disposable discovery above deliberately avoids that registration.

## Install from the inline marketplace

Set `MARKETPLACE_ROOT` to the `config/agents/plugins` directory in your dotfiles
checkout (the marketplace is named `personal`). On a normal dotfiles install,
that path is `~/.config/agents/plugins`:

```sh
DOTFILES_ROOT="${DOTFILES_ROOT:-$HOME/code/dotfiles}"
MARKETPLACE_ROOT="$DOTFILES_ROOT/config/agents/plugins"
```

### Claude Code

If `personal` is already registered to this checkout, skip `claude plugin
marketplace add`. Run `claude plugin marketplace update personal` before you
install or update `monash`.

```sh
claude plugin marketplace add "$MARKETPLACE_ROOT"
claude plugin install monash@personal --scope user
```

Restart Claude Code before invoking the skill.

### Codex

If `personal` is already registered to this checkout, skip `codex plugin
marketplace add`.

```sh
codex plugin marketplace add "$MARKETPLACE_ROOT"
codex plugin add monash@personal
```

To refresh an installed copy from local source, remove `monash@personal` with
`codex plugin remove monash@personal`. Then add it again with `codex plugin
add monash@personal`. The plugin install is separate from the host-specific
Foundry payload install described by `monash-foundry`.

### Antigravity

```sh
agy plugin install "$MARKETPLACE_ROOT/monash"
```

Antigravity converts the Claude Code plugin on install and loads the
`monash-foundry` skill. `agy plugin validate` reports the source directory as a
Claude Code plugin that does not load as is.

## Rollback

### First-install rollback

This is the rollback for the first Monash release, when no earlier dotfiles
revision contains a Monash package. Remove only the installed `monash` plugin,
and leave the inline `personal` marketplace registration in place for other
plugins:

```sh
# Claude Code
claude plugin uninstall monash@personal --scope user -y

# Codex
codex plugin remove monash@personal --json
```

Run each command only when that Harness lists `monash` as installed. If the
plugin was never installed, there is nothing to remove. These commands do not
remove the marketplace, Foundry runtime files, Herdr configuration, sessions,
or history.

### Rollback to an earlier Monash revision

Use this path only when an earlier reviewed dotfiles revision already contains
the Monash package. Restore that source revision first, then refresh each
Harness cache from the restored source:

```sh
# Claude Code
claude plugin uninstall monash@personal --scope user -y
claude plugin marketplace update personal
claude plugin install monash@personal --scope user

# Codex local marketplace
codex plugin remove monash@personal --json
codex plugin add monash@personal --json
```

Run uninstall or remove only when the current plugin is installed. Do not
remove the `personal` marketplace during either rollback if another personal
plugin uses it. Use `claude plugin disable monash@personal` when the package
should remain installed but inactive.

Removing the plugin does not remove `foundry`, `monash-foundry`, or the private
Herdr configuration. This README does not claim a runtime installer rollback
procedure; no exact one is documented by this package. Treat any separate
`scripts/foundry/install.py` installation as an independent operation.
