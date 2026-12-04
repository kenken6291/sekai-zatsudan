/**
 * せかいザツダン - 外部設定ファイル
 * GAS_URL はここに書くか、画面右上の ⚙️ 設定 から登録してください（画面での設定が優先されます）。
 */
window.APP_CONFIG = {
  APP_NAME: 'せかいザツダン',
  VERSION: 'v2.0.0',

  // GAS ウェブアプリ URL（例: https://script.google.com/macros/s/XXXX/exec）
  GAS_URL: 'https://script.google.com/macros/s/AKfycbzJsxz9ijdr_TVye-cnCotW3SK3S3DZuMwHiQKh7JKocWnOKaWCv3yPbsyiLxXu29M09g/exec',

  /**
   * v2: Gemini Live Translate によるリアルタイム音声通訳
   *  相手の生の声を WebRTC で受け取り、Gemini Live Translate で自分の言語の声に置き換えて再生します。
   *  つながらない場合は v1 方式（文字起こし→翻訳→読み上げ）へ自動で切り替わります。
   */
  LIVE: {
    enabled: true,
    // 一時トークンで接続する WebSocket（上から順に試します。{TOKEN} は自動置換）
    wsUrls: [
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token={TOKEN}',
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token={TOKEN}'
    ],
    connectTimeoutMs: 15000,   // この時間内に相手と音声がつながらなければ v1 方式へ
    captionIdleMs: 1800        // 字幕を確定させる無音時間
  },

  // WebRTC の接続補助サーバー（STUN は無料の Google 公開サーバー）
  // 社内LANやモバイル回線でつながりにくい場合は TURN サーバーを追加してください：
  //   { urls: 'turn:turn.example.com:3478', username: 'user', credential: 'pass' }
  ICE_SERVERS: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ],

  // ポーリング間隔（ミリ秒）
  POLL_ROOM_MS: 1500,
  POLL_QUEUE_MS: 2500,
  POLL_FRIENDS_MS: 20000,

  // Google Earth Studio で書き出した動画（GitHub リポジトリ内 or Drive の直リンク）
  EARTH: {
    waiting: 'assets/earth/waiting.mp4',   // 待機画面ループ（地球がゆっくり回転）
    connect: 'assets/earth/connect.mp4',   // マッチング成立時（宇宙→地上へズーム）
    poster: 'assets/earth/poster.jpg'
  },

  THEMES: [
    { id: 'movie',  label: '映画',       icon: '🎬' },
    { id: 'anime',  label: 'アニメ',     icon: '🌸' },
    { id: 'food',   label: '料理',       icon: '🍳' },
    { id: 'travel', label: '旅行',       icon: '✈️' },
    { id: 'music',  label: '音楽',       icon: '🎵' },
    { id: 'game',   label: 'ゲーム',     icon: '🎮' },
    { id: 'sports', label: 'スポーツ',   icon: '⚽' },
    { id: 'free',   label: 'フリートーク', icon: '💬' }
  ],

  LANGUAGES: [
    { code: 'ja',    label: '日本語',            bcp47: 'ja-JP' },
    { code: 'en',    label: 'English',           bcp47: 'en-US' },
    { code: 'es',    label: 'Español',           bcp47: 'es-ES' },
    { code: 'fr',    label: 'Français',          bcp47: 'fr-FR' },
    { code: 'de',    label: 'Deutsch',           bcp47: 'de-DE' },
    { code: 'it',    label: 'Italiano',          bcp47: 'it-IT' },
    { code: 'pt',    label: 'Português',         bcp47: 'pt-BR' },
    { code: 'zh',    label: '中文（简体）',       bcp47: 'zh-CN' },
    { code: 'zh-TW', label: '中文（繁體）',       bcp47: 'zh-TW' },
    { code: 'ko',    label: '한국어',             bcp47: 'ko-KR' },
    { code: 'ru',    label: 'Русский',           bcp47: 'ru-RU' },
    { code: 'ar',    label: 'العربية',           bcp47: 'ar-SA' },
    { code: 'hi',    label: 'हिन्दी',             bcp47: 'hi-IN' },
    { code: 'id',    label: 'Bahasa Indonesia',  bcp47: 'id-ID' },
    { code: 'th',    label: 'ไทย',               bcp47: 'th-TH' },
    { code: 'vi',    label: 'Tiếng Việt',        bcp47: 'vi-VN' },
    { code: 'tr',    label: 'Türkçe',            bcp47: 'tr-TR' }
  ],

  COUNTRIES: [
    ['JP', '日本', '🇯🇵'], ['US', 'アメリカ', '🇺🇸'], ['GB', 'イギリス', '🇬🇧'], ['CA', 'カナダ', '🇨🇦'],
    ['AU', 'オーストラリア', '🇦🇺'], ['NZ', 'ニュージーランド', '🇳🇿'], ['BR', 'ブラジル', '🇧🇷'], ['MX', 'メキシコ', '🇲🇽'],
    ['AR', 'アルゼンチン', '🇦🇷'], ['CL', 'チリ', '🇨🇱'], ['ES', 'スペイン', '🇪🇸'], ['FR', 'フランス', '🇫🇷'],
    ['DE', 'ドイツ', '🇩🇪'], ['IT', 'イタリア', '🇮🇹'], ['PT', 'ポルトガル', '🇵🇹'], ['NL', 'オランダ', '🇳🇱'],
    ['SE', 'スウェーデン', '🇸🇪'], ['PL', 'ポーランド', '🇵🇱'], ['RU', 'ロシア', '🇷🇺'], ['TR', 'トルコ', '🇹🇷'],
    ['KR', '韓国', '🇰🇷'], ['CN', '中国', '🇨🇳'], ['TW', '台湾', '🇹🇼'], ['HK', '香港', '🇭🇰'],
    ['IN', 'インド', '🇮🇳'], ['ID', 'インドネシア', '🇮🇩'], ['TH', 'タイ', '🇹🇭'], ['VN', 'ベトナム', '🇻🇳'],
    ['PH', 'フィリピン', '🇵🇭'], ['MY', 'マレーシア', '🇲🇾'], ['SG', 'シンガポール', '🇸🇬'], ['SA', 'サウジアラビア', '🇸🇦'],
    ['AE', 'アラブ首長国連邦', '🇦🇪'], ['EG', 'エジプト', '🇪🇬'], ['NG', 'ナイジェリア', '🇳🇬'], ['ZA', '南アフリカ', '🇿🇦'],
    ['ZZ', 'その他', '🌐']
  ],

  /**
   * Gemini モード
   * label / modelName は画面表示用。model は実際に API に送るモデルID。
   * ※「4 Hydrogen / 4 Neon / 4 Carbon」の正式な API モデルIDが公開されたら model を書き換えてください。
   *   （⚙️設定 →「モデルIDの詳細設定」から画面上でも上書きできます）
   *   存在しないIDを指定した場合は GAS 側で DEFAULT_TEXT_MODEL に自動フォールバックします。
   */
  GEMINI_MODES: [
    { id: 'auto',     label: '自動モード',            modelName: '自動選択',   desc: '発言の長さや内容に合わせて自動で最適なモデルを選びます', model: '' },
    { id: 'hydrogen', label: '日々の暮らしをサポート', modelName: '4 Hydrogen', desc: '軽快・低遅延。普段の雑談に最適',                         model: 'gemini-2.5-flash-lite' },
    { id: 'neon',     label: '詳細な分析',            modelName: '4 Neon',     desc: 'ニュアンス重視の丁寧な翻訳', isNew: true,                model: 'gemini-2.5-pro' },
    { id: 'carbon',   label: 'コードと複雑な作業',     modelName: '4 Carbon',   desc: '専門用語や複雑な話題に強い',                             model: 'gemini-2.5-flash' }
  ],

  THINKING_LEVELS: [
    { id: 'off',      label: 'オフ',     desc: '最速' },
    { id: 'standard', label: '標準',     desc: 'バランス' },
    { id: 'deep',     label: '深い思考', desc: '高精度・やや遅い' }
  ],

  TTS_VOICES: ['Kore', 'Puck', 'Charon', 'Aoede', 'Fenrir', 'Leda', 'Orus', 'Zephyr'],

  // 音声入力（無音許容）デフォルト
  SPEECH: {
    silenceSec: 4,      // この秒数だけ無音が続いたら自動送信（2〜10秒）
    autoSend: true
  }
};
