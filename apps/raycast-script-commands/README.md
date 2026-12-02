# Raycast Script Commands

Raycast runs these scripts from keyboard shortcuts. They took over the
app-launch, monitor-input and clipboard shortcuts that Karabiner used to own.
Karabiner now keeps only what Raycast can't do: Caps Lock as Control,
Control + H/J/K/L as arrows (not in Ghostty), and blocking ⌘M.

## Setup

1. Raycast Settings → Extensions → **+** → Add Script Directory, and choose
   `~/code/dotfiles/apps/raycast-script-commands`.
2. Raycast Settings → Advanced → Hyper Key: **Right Command**, with
   "Includes Shift" on. Hyper is then ⌃⌥⇧⌘, as it was under Karabiner.
3. Give each command the shortcut below. Raycast's shortcut settings can do
   this one command at a time.

## Shortcuts

| Shortcut | Script | Runs |
| --- | --- | --- |
| ⌃1 to ⌃7 | `hyperflow-1.sh` to `hyperflow-7.sh` | `hyperflow slot focus 1` to `7` |
| Hyper + 3, 4, 5 | `hyperflow-h3.sh`, `-h4.sh`, `-h5.sh` | `hyperflow slot focus H3`, `H4`, `H5` |
| Hyper + S, F | `hyperflow-s.sh`, `-f.sh` | `hyperflow slot focus S`, `F` |
| Hyper + 1 | `monitor-input-macbook.sh` | `bin/ddc-switch 27` |
| Hyper + 2 | `monitor-input-mac-mini.sh` | `bin/ddc-switch 15` |
| Hyper + T | `clean-paste.sh` | trims leading whitespace on the clipboard |
| Hyper + O | `mail-to-obsidian.sh` | `bin/mail-to-obsidian` |

Caps Lock is Control, so ⌃1 is Caps + 1. HyperFlow's app slots live in
`~/.config/hyperflow/workspaces.json`.

The `hyperflow-*.sh` scripts are thin wrappers. Each runs
`~/code/hyperflow/bin/hyperflow slot focus <slot>`, from the `hyperflow`
repository. Pressing a slot opens its app, and pressing it again steps through
that app's windows. Run `hyperflow slot plan <slot>` to see what a press would
do without doing it. Raycast needs one file per command, so each slot keeps its
own file; the slot-to-app map is not repeated here.
