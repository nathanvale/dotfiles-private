# My Second Brain Playground

Build new My Second Brain skills here, one usable vertical slice at a time.
Track new work by its project's declared owner: a Beads-adopted project tracks
Tasks in Beads through native `bd`, with `msb-workflow` for session binding and
recovery only; an already-adopted legacy project keeps its Agent Ledger Task
route; a vault-native project may have no execution store.
The first slice gives Codex and Claude Code isolated Git commits for concurrent
playground-vault work.

The playground repository selected by the user-local vault configuration below
owns the synthetic vault fixtures and exercises. This plugin owns the skills
that will operate on those fixtures. Add each skill from scratch under
`skills/<name>/SKILL.md` when its slice is ready to implement and exercise.

The source lives in the personal plugin directory beside the other personal
plugins.
Harness installation and fresh-session discovery are separate from source
creation. The [Vault Steward CLI](skills/vault-steward/SKILL.md) lets parallel
agents prepare isolated note commits and integrates disjoint candidates onto
local `main` one at a time. It checks new files as well as existing edits,
reports unchanged candidates as successful no-ops, and retains private
completion receipts for safe retries.

Use the playground's `bun run list --family <name>` to discover current notes.
New notes appear through their metadata; family indexes remain curated
navigation rather than a file every writer must update.

User-local vault selection lives at
`~/.config/my-second-brain-playground/vault.json`. Production vault
configuration remains separate.

## Agent Router

`bin/agent-router` is the inspect-only route inventory and dry-run decision
card for the Herdr Projects goal. It never launches an agent.
[`packages/agent-router/README.md`](packages/agent-router/README.md) owns the
routes-file schema, gates and evidence owners; `--help` owns the syntax.

## Closeout Packet check

`bin/closeout-packet` is the read-only completeness check for one Closeout
Packet against a separately supplied expected context. It never approves,
transitions or closes anything.
[`packages/closeout-packet/README.md`](packages/closeout-packet/README.md) owns
the input format and result reading; `--help` owns the syntax.

## Vault Notes

`bin/vault-notes` is the inspect-only front door for the vault's `check`,
`list` and `inventory` commands, ported with byte-identical output, plus
`resources`, which proposes each project's Resources Index without writing it.
The vault's `package.json` scripts still run their own copies until the planned
cutover. [`packages/vault-notes/README.md`](packages/vault-notes/README.md) owns
the command map, the Resources Index contract and known inherited defects;
`--help` owns the syntax.

## Compaction recovery

Both hook manifests (`hooks/claude/hooks.json`, `hooks/codex/hooks.json`)
register `bin/msb-workflow hook`;
[`packages/workflow-cli/README.md`](packages/workflow-cli/README.md) owns
that hook's contract and the source-only boundary (installation, hook trust,
and activation are Ticket #52 evidence, not claims here).

The legacy checkpoint contract (`hooks/recovery-checkpoint`, the Python
checkpoint owner, schema-v2 checkpoints) is provenance under Spec #57: kept
byte-identical, registered by no manifest, never read by the registered hook.
[Spec #120](https://github.com/nathanvale/dotfiles-private/issues/120) retired
the unregistered `hooks/recover-context` launcher and the Python hook mode. The
checkpoint launcher remains a manual route whose help owns its syntax, and
recovery traces record only that legacy route. Resolve the installed plugin
root from the selected Harness metadata, assign it to `PLUGIN_ROOT`, then:

```sh
"${PLUGIN_ROOT}/hooks/recovery-checkpoint" --help
"${PLUGIN_ROOT}/bin/recovery-traces" --help
```

For a legacy manual checkpoint on note work that is missing, stale, uncertain,
or refused, follow the configured playground's `docs/agents/recovery.md`; the
legacy launcher's help owns its binding syntax. For an LKR schema-v3 binding,
refusal, or missing Resume Panel, use `bin/msb-workflow --help` and the
[workflow-cli README](packages/workflow-cli/README.md#recovery-and-rollback),
not that vault document.

The legacy writer validates the configured playground, project files, Agent
Ledger Register, and accepted Task before replacing its checkpoint; the legacy
launcher's `recover` returns verified pointers and one fixed recovery action. Raw transcripts
remain with their Harness and never become checkpoint or binding input.

Recovery traces are private operational evidence under XDG state. They do not
own project knowledge, task state, decisions, or completion proof. Use
`bin/recovery-traces --help` for trace inspection and cleanup.

The [Ledger Steward specification](specs/ledger-steward.md) records the
historical legacy Agent Ledger delegation boundary and proof. A project that has
explicitly adopted Beads tracks a new Task through native `bd`; a vault-native
project without an adopted execution store invents no Task.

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
claude plugin install my-second-brain-playground@personal --scope user
```

### Codex

```sh
codex plugin marketplace add "$MARKETPLACE_ROOT"
codex plugin add my-second-brain-playground@personal
```

### Antigravity

```sh
agy plugin install "$MARKETPLACE_ROOT/my-second-brain-playground"
```

Antigravity converts the Claude Code plugin on install and loads the six skills
(`cli-design`, `source-intake-steward`, `stage-manager`,
`talk-to-stage-manager`, `test-audit`, and `vault-steward`). Its hooks
(`hooks/claude/hooks.json` and `hooks/codex/hooks.json`) do not carry over and
apply to Claude Code and Codex only. `agy plugin validate` reports the source
directory as a Claude Code plugin that does not load as is.
