#!/bin/bash

# @raycast.schemaVersion 1
# @raycast.title Mail to Obsidian Daily Note
# @raycast.mode silent
# @raycast.packageName Obsidian

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
exec "$HOME/code/dotfiles/bin/mail-to-obsidian"
