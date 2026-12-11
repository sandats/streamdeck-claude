#!/usr/bin/env bash
# プラグインを Stream Deck の Plugins フォルダへシンボリックリンクし、アプリを再起動する
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)/com.sandats.claude-code.sdPlugin"
DEST="$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/com.sandats.claude-code.sdPlugin"

if [ -e "$DEST" ] && [ ! -L "$DEST" ]; then
  echo "既に実体のディレクトリがあります: $DEST" >&2; exit 1
fi
ln -sfn "$SRC" "$DEST"
echo "linked: $DEST -> $SRC"

osascript -e 'quit app "Elgato Stream Deck"' 2>/dev/null || pkill -x "Stream Deck" || true
sleep 2
open -a "Elgato Stream Deck"
echo "Stream Deck を再起動しました"
