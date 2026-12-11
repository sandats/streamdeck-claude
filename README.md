# streamdeck-claude

[Claude Code](https://code.claude.com/) の許可確認（PermissionRequest）を Stream Deck に表示し、ボタンで Yes / No する Stream Deck プラグイン。
あわせてモデル切替と、コスト・キャッシュ・コンテキスト・利用枠の表示ができる。ローカルでも VS Code の開発コンテナー内でも使える。

非公式のプラグインで、Anthropic・Elgato とは関係ありません。

## 動作要件

- macOS 12 以降
- Stream Deck アプリ（8.0 で動作確認。Node.js 24 ランタイムを含むバージョンが必要）
- Stream Deck 本体（プロファイル自動切替は Stream Deck Neo のみ。キーはどの機種にも配置できる）
- Claude Code（hook と statusLine を使用）、`curl`

```
Claude Code ──PermissionRequest hook (curl)──▶ プラグイン内 HTTP (127.0.0.1:47123)
                                                 │ Stream Deck にツール名・内容を表示
             ◀── allow / deny / 空(ターミナルへ) ─┘ キー押下で回答
```

## キー

| アクション | 表示 | 押下時 |
|---|---|---|
| Yes（許可） | 保留中は緑 | 許可 |
| No（拒否） | 保留中は赤 | 拒否（Claude には「Stream Deck で拒否されました」と伝わる） |
| Info（内容表示） | ツール名・プロジェクト名・コマンド等。複数待ちは `+N` | ターミナルでの回答に切り替え |

### ステータス・モデル切替キー

statusLine から `POST /status` で届く情報を表示する（複数セッションがあれば最後に更新されたもの。30 分更新がなければ暗く表示）。

| アクション | 表示 | 押下時 |
|---|---|---|
| Model（モデル切替） | 現在のモデルと effort。キー設定でエイリアスを指定すると、そのモデルの選択キーになる（使用中はハイライト） | 最前面のターミナルに `/model <alias>` を貼り付けて Enter。エイリアス未設定なら opus → sonnet → haiku → fable の順で巡回 |
| Cost（コスト） | セッション累計コスト（クライアント推定値）・経過時間・変更行数 | 再描画 |
| Cache（キャッシュ） | 直近ターンのキャッシュヒット率 = read ÷ (read + write + 新規入力)、R / W / new トークン数 | 再描画 |
| Context（コンテキスト・利用枠） | コンテキスト使用率バー、5h / 7d 利用枠とリセット時刻（Pro / Max のみ） | 再描画 |

モデル切替の注意:

- 外部から実行中セッションのモデルを変える API は無いため、キー入力（クリップボード経由の貼り付け + Enter）で `/model` を送る。日本語 IME が有効でも崩れない。クリップボードは直後に元に戻す（テキスト以外は失われることがある）
- 最前面アプリがターミナル（Terminal / iTerm2 / Ghostty / WezTerm / Alacritty / kitty / Warp など）のときだけ動作し、それ以外では警告表示のみ。対象は環境変数 `CLAUDE_SD_TERMINALS`（カンマ区切りのプロセス名）で変更可
- 入力欄に書きかけの文字があると、その後ろに追記されてしまう
- 初回は「システム設定 › プライバシーとセキュリティ › アクセシビリティ」で Elgato Stream Deck を許可する（オートメーションで System Events の許可も求められる）

## プロファイル自動切替（Stream Deck Neo）

確認が来ると同梱プロファイル「Claude」に自動で切り替わり、キューが空になると元のプロファイルに戻る。

```
[Info][Model  ][Cost][Cache]
[Yes ][Context][    ][ No  ]
```

配置を変えるときは `tools/make-profile.js` の `LAYOUT` を編集して `node tools/make-profile.js` → Stream Deck 再起動。
（インストール済みのプロファイルを Stream Deck アプリ上で直接編集してもよい）

## フォールバック

- プラグイン未起動 / Stream Deck 未接続 → 即座にターミナル確認へ
- 120 秒押されない → ターミナル確認へ
- `AskUserQuestion` は対象外（ターミナルで回答）

## セットアップ

以下の hook / statusLine の設定は、ローカルでも開発コンテナー内でもそのまま動く（送信先を自動で切り替える。詳しくは「開発コンテナーで使う」）。

1. プラグインをインストール
   - [Releases](https://github.com/sandats/streamdeck-claude/releases) から `com.sandats.claude-code.streamDeckPlugin` をダウンロードしてダブルクリック
   - またはリポジトリを clone して `./install.sh`（開発用。Plugins フォルダへ symlink してアプリを再起動する）
2. Stream Deck アプリで「Claude Code」カテゴリのアクションをキーに配置（Neo には同梱プロファイル「Claude」も入る）
3. `~/.claude/settings.json` に hook を追加（許可確認用）

```json
"hooks": {
  "PermissionRequest": [
    {
      "matcher": "*",
      "hooks": [
        {
          "type": "command",
          "command": "h=127.0.0.1; { [ -f /.dockerenv ] || [ -f /run/.containerenv ] || [ -n \"$REMOTE_CONTAINERS\" ]; } && h=host.docker.internal; curl -s --max-time 120 -X POST -H 'Content-Type: application/json' --data-binary @- \"http://${CLAUDE_SD_HOST:-$h}:${CLAUDE_SD_PORT:-47123}/permission\" || true",
          "timeout": 130
        }
      ]
    }
  ]
}
```

4. statusLine スクリプトに転送処理を追加（ステータス表示用）。既存の statusLine の入力 JSON をそのまま送る

```bash
input=$(cat)
if [ -f /.dockerenv ] || [ -f /run/.containerenv ] || [ -n "$REMOTE_CONTAINERS" ]; then
  SD_HOST=${CLAUDE_SD_HOST:-host.docker.internal}
else
  SD_HOST=${CLAUDE_SD_HOST:-127.0.0.1}
fi
printf '%s' "$input" | curl -s --max-time 1 -X POST -H 'Content-Type: application/json' \
  --data-binary @- "http://${SD_HOST}:${CLAUDE_SD_PORT:-47123}/status" >/dev/null 2>&1 &
```

statusLine は新しいアシスタントメッセージなどのイベント時に実行される。経過時間を細かく更新したい場合は `statusLine.refreshInterval`（秒）を設定する。

statusLine をまだ使っていない場合は、転送してモデル名だけ表示する最小構成でもよい。

```json
"statusLine": {
  "type": "command",
  "command": "input=$(cat); h=127.0.0.1; { [ -f /.dockerenv ] || [ -f /run/.containerenv ] || [ -n \"$REMOTE_CONTAINERS\" ]; } && h=host.docker.internal; printf '%s' \"$input\" | curl -s --max-time 1 -X POST -H 'Content-Type: application/json' --data-binary @- \"http://${CLAUDE_SD_HOST:-$h}:${CLAUDE_SD_PORT:-47123}/status\" >/dev/null 2>&1 & printf '%s' \"$input\" | sed -n 's/.*\"display_name\":\"\\([^\"]*\\)\".*/\\1/p' | head -1"
}
```

## 開発コンテナーで使う（VS Code Dev Containers）

Stream Deck とプラグインは Mac 側で動き、Claude Code はコンテナー内で動く構成。コンテナーの `127.0.0.1` はコンテナー自身を指すため、hook / statusLine はコンテナー内では `host.docker.internal`（ホストの 127.0.0.1 へ転送される）に送る。

```
コンテナー: Claude Code ──hook / statusLine (curl)──▶ host.docker.internal:47123
                                                      │ Docker Desktop が転送
Mac:                                Stream Deck プラグイン (127.0.0.1:47123)
```

- 判定: `/.dockerenv` か `/run/.containerenv` がある、または `REMOTE_CONTAINERS` が設定されていればコンテナー内とみなす
- 送信先は環境変数 `CLAUDE_SD_HOST` で上書きできる（例: Colima は `host.lima.internal`、Podman は `host.containers.internal`）
- Docker Desktop / OrbStack はプラグイン側の設定変更なしで届く（127.0.0.1 待ち受けのまま）
- コンテナーに `curl` が必要（statusLine で `jq` 等を使っているならそれも）。curl が無い・届かない場合は従来どおりターミナルでの確認になる
- GitHub Codespaces など、Mac 以外で動くリモート環境からは届かない

### 方法 A: ホストの `~/.claude` をマウントする（設定を共有）

上の設定は環境を自動判定するので、ローカルと同じ `settings.json` をそのまま使える。

```jsonc
// .devcontainer/devcontainer.json
{
  "image": "mcr.microsoft.com/devcontainers/base:ubuntu",
  "mounts": [
    "source=${localEnv:HOME}/.claude,target=/home/vscode/.claude,type=bind"
  ],
  // 任意: 自動判定を使わず明示する場合
  "containerEnv": { "CLAUDE_SD_HOST": "host.docker.internal" }
}
```

注意: `~/.claude` 内のファイルがホスト上の別の場所へのシンボリックリンク（dotfiles 管理など）だと、コンテナー内ではリンク先が見えず読めない。その場合はリンク先のディレクトリもマウントするか、方法 B を使う。

### 方法 B: コンテナー側だけで設定する

`postCreateCommand` などでコンテナー内の `~/.claude/settings.json` に「セットアップ」の 3・4 の設定を書き込む。設定内容はローカルと同じでよい。

### モデル切替（VS Code の統合ターミナル）

Model キーは最前面アプリに `/model` を貼り付ける仕組みのため、VS Code / Cursor を対象にするにはキー設定で「VS Code / Cursor でも入力する」を有効にする。VS Code 内のどこにフォーカスがあるかは外から判定できないので、統合ターミナル（Claude Code の入力欄）をクリックしてから押すこと（エディターにフォーカスがあるとファイルに貼り付けられる）。VS Code 拡張機能の Claude パネルでの動作は未確認。

## 動作確認・トラブルシュート

- `curl -s http://127.0.0.1:47123/health` が `ok` を返せばプラグインは起動している（コンテナー内では `host.docker.internal`）
- ログ: `~/Library/Application Support/com.elgato.StreamDeck/Plugins/com.sandats.claude-code.sdPlugin/plugin.log`
  - デバイス ID や許可を求めたツール名が記録されるので、共有するときは注意
- 待ち受けポートは 47123。プラグインは Stream Deck アプリから起動されるため、環境変数 `CLAUDE_SD_PORT` / `CLAUDE_SD_TERMINALS` を渡すにはアプリをその環境変数付きで起動する必要がある

## 開発

依存パッケージはなく、`bin/plugin.js` が Stream Deck の WebSocket プロトコルを直接扱う。

- 開発中の反映: `./install.sh`（symlink してアプリを再起動）
- アイコン再生成: `node tools/make-icons.js`
- 同梱プロファイル再生成: `node tools/make-profile.js`
- パッケージ作成: `npx @elgato/cli pack com.sandats.claude-code.sdPlugin -o dist --ignore-validation`
  - 公開中の manifest スキーマは `Nodejs.Version` に `"20"` しか認めないが、本プラグインは Node.js 22 以降の組み込み `WebSocket` を使うため `"24"` を指定しており、検証エラーを無視して作成する

## ライセンス

[MIT](LICENSE)
