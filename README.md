# 🌏 せかいザツダン（Sekai Zatsudan） v2.0.0

テーマを選ぶだけで世界中の誰かとつながり、**お互いの母国語のまま**リアルタイム音声雑談ができる Web アプリです。
**v2 の Live通訳**：相手の生の声を WebRTC で直接受け取り、**Gemini Live Translate**（`gemini-4-live-translate`）が約2秒で自分の言語の声に置き換えて再生します。
つながらない場合は **リレー方式**（文字起こし → Gemini 翻訳 → Gemini TTS 読み上げ）へ自動で切り替わります。

- フロントエンド: GitHub Pages（静的 HTML / CSS / JS）
- バックエンド: Google Apps Script（認証・マッチング・会話中継・API キー中継）
- データ: Google スプレッドシート（会員・許可リスト・ルーム履歴）／ Google Drive（Earth Studio 素材）
- AI: Gemini API（翻訳）・Gemini TTS（音声合成）
- 演出: Google Earth Studio で書き出した地球ズーム動画

---

## 1. システム全体アーキテクチャ

### v2：Live通訳（メイン）

```mermaid
flowchart LR
  subgraph A["Aさんのブラウザ（日本語）"]
    AM["マイク"] --> AD["ダッキング<br>（通訳再生中は送信音量↓）"]
    ALT["Gemini Live Translate<br>WebSocket 直結<br>相手の声→日本語の声"]
    ASP["スピーカー<br>通訳音声＋原音(小)"]
  end
  subgraph B["Bさんのブラウザ（スペイン語）"]
    BM["マイク"] --> BD["ダッキング"]
    BLT["Gemini Live Translate<br>相手の声→スペイン語の声"]
    BSP["スピーカー"]
  end
  AD -- "WebRTC P2P 生の声" --> BLT
  BD -- "WebRTC P2P 生の声" --> ALT
  ALT --> ASP
  BLT --> BSP
  GAS["GAS<br>・一時トークン発行（APIキーは渡さない）<br>・offer/answer 中継（シグナリング）<br>・字幕保存"]
  A <-. "ポーリング" .-> GAS
  B <-. "ポーリング" .-> GAS
  GAS -- "auth_tokens（第1→第2→第3キー）" --> GEM["Gemini API"]
```

- 通訳は**聞き手側**で行います（自分に届いた相手の声を、自分の言語へ）。そのため翻訳先の言語は常に「自分の母国語」になり、トークンもその言語で固定して発行します。
- 字幕：聞き手の画面に「訳文＋原文」がリアルタイムで表示されます。確定した字幕は GAS に保存され、話し手側の画面にも「相手に届いた言葉」として表示されます。
- 同じ言語どうしの場合は通訳を使わず、そのまま直接通話になります。
- 15 秒以内に音声がつながらない場合や、Live API に接続できない場合は、両者ともリレー方式に自動で切り替わります。

### リレー方式（v1 方式・フォールバック）

```mermaid
flowchart LR
  subgraph Browser["ブラウザ（GitHub Pages）"]
    UI["index.html / style.css / app.js"]
    CFG["config.js<br>（GAS_URL・モード・テーマ）"]
    STT["Web Speech API<br>連続認識 continuous=true<br>＋無音タイマー"]
    PLAY["Web Audio<br>PCM再生（TTS）"]
    EARTH["Earth Studio 動画<br>待機背景・接続演出"]
  end

  subgraph GAS["Google Apps Script（Webアプリ）"]
    AUTH["認証<br>登録/仮PW/強制変更/再発行<br>5回失敗ロック"]
    VIS["公開範囲・許可リスト"]
    MATCH["テーマ別マッチングキュー<br>招待ルーム（CacheService＋Lock）"]
    RELAY["会話中継<br>送信時に翻訳"]
    KEYS["GEMINI_API_KEY<br>第1→第2→第3 自動フォールバック"]
    PROP[("Script Properties<br>APIキー・設定")]
  end

  subgraph Google["Google Workspace"]
    SHEET[("スプレッドシート<br>Users / Allow / Rooms / Messages")]
    DRIVE[("Drive<br>せかいザツダン_Assets/earth")]
    MAIL["MailApp<br>仮パスワード送信"]
  end

  subgraph Gemini["Gemini API"]
    TR["generateContent<br>翻訳（メタ文言なし）"]
    TTS["Gemini TTS<br>AUDIO 出力"]
  end

  UI -- "POST text/plain JSON" --> GAS
  STT --> UI
  AUTH --> SHEET
  AUTH --> MAIL
  VIS --> SHEET
  MATCH --> SHEET
  RELAY --> KEYS
  KEYS --> PROP
  KEYS --> TR
  KEYS --> TTS
  TTS -- "base64 PCM" --> PLAY
  EARTH -. "mp4（リポジトリ or Drive）" .- DRIVE
```

### 会話の流れ（1発話）

```mermaid
sequenceDiagram
  participant A as Aさん（日本語）
  participant G as GAS
  participant M as Gemini
  participant B as Bさん（スペイン語）
  A->>A: 連続認識で文字起こし（間が空いても継続）
  A->>G: sendMessage（「話し終わった」or 無音N秒）
  G->>M: 翻訳（ja→es、直近の会話を文脈に）
  M-->>G: 訳文のみ
  G->>G: メタ文言除去 → ルームに保存
  B->>G: pollRoom（1.5秒ごと）
  G-->>B: 原文＋訳文
  B->>G: tts（訳文だけを送信）
  G->>M: Gemini TTS
  M-->>G: 音声（PCM）
  G-->>B: base64 音声
  B->>B: マイク一時停止 → 再生 → マイク再開
```

> **リアルタイム性について**：GAS は WebSocket / WebRTC を扱えないため、音声そのものではなく「文字起こし → 翻訳 → 相手側で TTS」を 1.5 秒間隔のポーリングで中継します。発話確定から相手の再生開始まで、通常 3〜6 秒程度です。

---

## 2. ファイル構成（GitHub リポジトリ）

```
sekai-zatsudan/
├── index.html          # 画面（認証・ホーム・待機・雑談・許可リスト・各モーダル）
├── style.css           # デザイン（ダーク宇宙テーマ・レスポンシブ）
├── config.js           # 外部設定（GAS_URL・テーマ・言語・Geminiモード・Earth動画パス）
├── app.js              # フロントエンドロジック一式（認証・マッチング・ルーム・Live通訳制御）
├── live.js             # v2: WebRTC 音声接続＋Gemini Live Translate エンジン（PCM変換・再生）
├── gas/
│   └── Code.gs         # GAS バックエンド（GitHub Pages には不要。GAS エディタへ貼り付け）
├── assets/
│   └── earth/
│       ├── README.md   # Earth Studio 素材の作り方
│       ├── waiting.mp4 # （任意）待機ループ動画
│       ├── connect.mp4 # （任意）マッチング成立時のズーム動画
│       └── poster.jpg  # （任意）動画読み込み前の静止画
└── README.md           # このファイル（設計・セットアップ手順）
```

動画が無くても、CSS で描いた地球アニメーションに自動で切り替わるので動作します。

---

## 3. 設計方針

| 項目 | 方針 |
|---|---|
| 通信 | `fetch` POST・`Content-Type: text/plain` で CORS プリフライトを回避。1 エンドポイント＋`action` で振り分け |
| GAS URL | ハードコードせず `config.js` と ⚙️設定モーダル（localStorage）で変更可。画面設定が優先 |
| 認証 | ソルト付き SHA-256 多重ハッシュ。トークン 14 日有効。5 回失敗で 15 分ロック。仮パスワード中は他 API を拒否 |
| 公開範囲 | 初期値 **非公開**。`private` / `allowlist` / `public`。許可リストは相手ごとに公開/非公開スイッチ |
| 招待ルーム | 主催者の許可リストで「公開」になっている会員だけ参加可。コード＋URL を LINE・コピー・Web Share で共有 |
| マッチング | CacheService のテーマ別キュー＋ LockService で同時成立を防止。15 秒応答のない待機者は除外 |
| 翻訳 | 送信時に GAS で 1 回だけ翻訳（受信側の言語へ）。直近 6 発話を文脈に渡す |
| メタ文言対策 | ① 翻訳プロンプトで「訳文のみ出力」を厳命 ② `sanitizeSpeech_()` で「翻訳:」「以下の文章を…」等を除去 ③ TTS には指示文を付けずセリフだけ送信 |
| Live通訳 | WebRTC（STUN）で P2P 音声。シグナリングは GAS 経由で ICE 候補をまとめて 1 往復。聞き手側で Live Translate に 16kHz PCM を 100ms ごとに送り、24kHz PCM の訳音声を隙間なく再生 |
| Live のキー保護 | GAS が `v1beta/auth_tokens` で一時トークンを発行（モデル・翻訳先言語を固定、30 分有効）。ブラウザに本物のキーは渡らない |
| Live の再接続 | 切断・goAway で自動再接続（最大 5 回）。本命モデルで開始できなければ `LIVE_TRANSLATE_FALLBACK` で再試行 |
| 音声入力 | `continuous=true`。ブラウザが無音で止めても自動再開。確定は「話し終わった」ボタンか無音 N 秒（2〜10 秒可変） |
| エコー対策 | TTS 再生中は音声認識を一時停止し、終了後に自動再開 |
| API キー | Script Properties に 3 つ保存。429・401・403・5xx・無効キー・通信エラーで次の優先度へ。稼働中の優先度をヘッダー表示 |
| モデル | モード→モデルIDは config.js ＋設定画面で上書き可。存在しないIDは `DEFAULT_TEXT_MODEL` へ自動フォールバック |
| TTS 失敗時 | ブラウザ標準の `speechSynthesis` で代替再生 |

### Gemini モードと思考レベル

| モード | 表示モデル名 | 初期の API モデルID（config.js） |
|---|---|---|
| 自動モード | 自動選択 | 短い雑談→Hydrogen / 長文→Neon / 技術的→Carbon |
| 日々の暮らしをサポート | 4 Hydrogen | `gemini-2.5-flash-lite` |
| 詳細な分析（New） | 4 Neon | `gemini-2.5-pro` |
| コードと複雑な作業 | 4 Carbon | `gemini-2.5-flash` |

「4 Hydrogen / 4 Neon / 4 Carbon」の正式な API モデルIDが分かったら、`config.js` の `model` か ⚙️設定 →「モデルIDの詳細設定」で書き換えてください。

思考レベル（オフ / 標準 / 深い思考）は、Gemini 2.5 系では `thinkingBudget`（0 / 1024 / 8192）、Gemini 3 以降は `thinkingLevel`（low / low / high）に変換して送ります。非対応モデルでエラーになった場合は自動で外して再試行します。

---

## 4. セットアップ手順

### STEP 1　GAS プロジェクトを作る
1. https://script.google.com/ →「新しいプロジェクト」。名前を「せかいザツダン」に。
2. `gas/Code.gs` の中身をすべて `コード.gs` に貼り付けて保存。
3. 関数選択で **`setup`** を選び ▶ 実行。権限承認（スプレッドシート・Drive・メール・外部通信・トリガー）を許可。
   - スプレッドシート「せかいザツダン_DB」（Users / Allow / Rooms / Messages シート）
   - Drive フォルダ「せかいザツダン_Assets/earth」
   - 6 時間ごとの `cleanup` トリガー
   が自動作成されます。実行ログに URL が表示されます。

### STEP 2　スクリプトプロパティを設定
「プロジェクトの設定（⚙️）」→「スクリプト プロパティ」で追加・編集します。

| プロパティ | 必須 | 内容 |
|---|---|---|
| `GEMINI_API_KEY_1` | ◎ | 第1優先キー（Google AI Studio で発行） |
| `GEMINI_API_KEY_2` | | 第2優先キー |
| `GEMINI_API_KEY_3` | | 第3優先キー |
| `ADMIN_EMAILS` | ○ | 管理者の登録メール（カンマ区切り）。設定画面からキー登録・テストができます |
| `APP_URL` | ○ | GitHub Pages の URL（メール本文に記載） |
| `DEFAULT_TEXT_MODEL` | | 翻訳のフォールバックモデル（既定 `gemini-2.5-flash`） |
| `TTS_MODEL` | | TTS モデル（既定 `gemini-2.5-flash-preview-tts`） |
| `LIVE_TRANSLATE_MODEL` | | Live通訳モデル（既定 `gemini-4-live-translate`） |
| `LIVE_TRANSLATE_FALLBACK` | | 本命で開始できない時の予備（既定 `gemini-3.5-live-translate-preview`） |
| `LOG_CONVERSATIONS` | | `true` で会話を Messages シートに記録（既定 `false`） |
| `LOG_RETENTION_DAYS` | | 会話ログ保存日数（既定 7） |
| `MAIL_SENDER_NAME` | | メール差出人名 |

`SPREADSHEET_ID` / `ASSET_FOLDER_ID` は setup() が自動で入れます。

### STEP 3　ウェブアプリとしてデプロイ
1. 右上「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」。
2. **次のユーザーとして実行: 自分** ／ **アクセスできるユーザー: 全員**。
3. デプロイ → 表示された `https://script.google.com/macros/s/…/exec` をコピー。
4. コードを更新したら「デプロイを管理」→ 鉛筆 →「バージョン: 新バージョン」で更新（URL は変わりません）。

### STEP 4　Google Earth Studio 素材を作って配置（任意）
1. https://earth.google.com/studio/ にログイン（Google アカウント）。
2. **waiting.mp4（待機ループ）**：「Blank Project」→ 高度約 20,000km から地球全体を映し、経度を 360° 回すキーフレームを 20〜30 秒で設定。
3. **connect.mp4（接続演出）**：宇宙 → 日本付近へズームし、別の国へ移る 3〜4 秒のカメラアニメーション。
4. 「Render」→ 1280×720、30fps で書き出し（画像連番の場合は ffmpeg で mp4 化：`ffmpeg -framerate 30 -i frame_%03d.jpeg -c:v libx264 -pix_fmt yuv420p -crf 26 waiting.mp4`）。
5. 配置方法（どちらか）：
   - **推奨**：`assets/earth/` に置いて GitHub にコミット（1 ファイル 10MB 以下推奨）。
   - Drive：「せかいザツダン_Assets/earth」にアップロード →「リンクを知っている全員」に共有 → `https://drive.google.com/uc?export=download&id=ファイルID` を `config.js` の `EARTH.waiting` / `EARTH.connect` に設定（Drive は大容量動画の再生が不安定なため補助的に）。
6. Earth Studio の利用規約に従い、動画に「Google Earth」のクレジット表記を入れてください（Render 時の Attribution 設定）。

### STEP 5　GitHub Pages に公開
1. GitHub で新規リポジトリ `sekai-zatsudan` を作成。
2. `index.html` / `style.css` / `config.js` / `app.js` / `assets/` をアップロード（`gas/` は入れても動作に影響なし）。
3. `config.js` の `GAS_URL` に STEP 3 の URL を記入（空のままでも画面の ⚙️設定から登録可）。
4. Settings → Pages → Source「Deploy from a branch」→ `main` / `/(root)` → Save。
5. 数分後 `https://kenken6291.github.io/sekai-zatsudan/` で公開されます。

### STEP 6　動作確認
1. 新規登録 → 4つの規約にチェック → 仮パスワード表示・メール受信を確認。
2. 仮パスワードでログイン → 本パスワード変更画面に強制遷移することを確認。
3. 管理者でログイン → ⚙️設定 →「全キーをテスト」で各キーの状態を確認。
4. 別の端末（スマホ＋PC など）で 2 人目を登録し、**母国語を別にして**同じテーマで「世界とつながる」→ 地球演出 → ルーム右上が「⚡ Live通訳」になることを確認。イヤホンを付けて話すと、相手側で約2秒後に訳音声が流れます。
   - 「📝 リレー方式」になった場合は、チャット欄に理由が表示されます（マイク拒否・接続タイムアウト・Live API 接続失敗など）。
5. 許可リストに相互追加 → 公開範囲「許可リストのみ」→ 招待ルーム →「LINEで送る」で参加確認。

---

## 5. 注意事項・制限

- **Live通訳はイヤホン推奨**です。スピーカーで聞くと通訳音声がマイクに入りやすいため、通訳音声の再生中は自分の送信音量を自動で下げています（⚙️設定「ヘッドホンを使う」で解除）。
- WebRTC は STUN のみで接続します。会社のネットワークや一部のモバイル回線などでは直接つながらないことがあり（目安 1〜2 割）、その場合はリレー方式になります。確実につなぎたい場合は `config.js` の `ICE_SERVERS` に TURN サーバーを追加してください。
- Gemini 4 Live / Live Translate はプレビュー提供です。モデル名や接続先が変わった場合は、`LIVE_TRANSLATE_MODEL`（スクリプトプロパティ）と `config.js` の `LIVE.wsUrls` を書き換えてください。
- Live通訳は音声をストリーミングし続けるため、リレー方式より API の利用量が多くなります。

- 音声入力は Chrome / Edge / Safari（Web Speech API）で動作。非対応ブラウザは ⌨️ 文字入力で参加できます。マイク利用には HTTPS（GitHub Pages は対応済み）が必要です。
- GAS の無料枠（URL Fetch 1 日 20,000 回、同時実行 30 程度）を超える規模の利用には向きません。数十人規模の想定です。
- マッチングとルームは CacheService（最大 6 時間）に保持します。会話を残したい場合のみ `LOG_CONVERSATIONS=true` にしてください。
- 許可リストの会員検索ではユーザー名のみ表示し、メールアドレスは完全一致検索のみ対応しています。
