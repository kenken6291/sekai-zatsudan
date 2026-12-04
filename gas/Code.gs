/**
 * せかいザツダン (Sekai Zatsudan) - Google Apps Script バックエンド
 * Version: v2.0.0
 *
 * 機能:
 *  - 会員登録 / 仮パスワード発行（画面表示＋メール）/ 初回強制パスワード変更 / パスワード再発行
 *  - セッショントークン認証（5回失敗で15分ロック）
 *  - 公開範囲（非公開 / 許可リストのみ / 全体公開）と公開許可リスト管理
 *  - テーマ別ランダムマッチング・招待制プライベートルーム
 *  - 会話中継（Gemini 翻訳を送信時に実行）・Gemini TTS 中継
 *  - GEMINI_API_KEY 第1→第2→第3 優先 自動フォールバック
 *  - v2: Gemini Live Translate 用の一時トークン発行 / WebRTC シグナリング中継 / 字幕保存
 *
 * 初回: エディタで setup() を1回実行 → ウェブアプリとしてデプロイ（実行ユーザー: 自分 / アクセス: 全員）
 */

const APP_VERSION = 'v2.0.0';
const TERMS_VERSION = '2026-12-01';

const DEFAULTS = {
  DEFAULT_TEXT_MODEL: 'gemini-2.5-flash',
  TTS_MODEL: 'gemini-2.5-flash-preview-tts',
  LIVE_TRANSLATE_MODEL: 'gemini-4-live-translate',
  LIVE_TRANSLATE_FALLBACK: 'gemini-3.5-live-translate-preview',
  LOG_CONVERSATIONS: 'false',
  LOG_RETENTION_DAYS: '7',
  MAIL_SENDER_NAME: 'せかいザツダン',
  APP_URL: '',
  ADMIN_EMAILS: ''
};

const HEADERS = {
  Users: ['id', 'email', 'username', 'lang', 'country', 'passHash', 'salt', 'mustChange', 'visibility',
          'createdAt', 'lastLogin', 'failCount', 'lockedUntil', 'token', 'tokenExp', 'termsVersion', 'status'],
  Allow: ['owner', 'target', 'enabled', 'createdAt'],
  Rooms: ['id', 'theme', 'private', 'code', 'memberA', 'memberB', 'createdAt', 'closedAt'],
  Messages: ['roomId', 'seq', 'from', 'src', 'tgt', 'text', 'translated', 'ts']
};

const LANG_NAMES = {
  'ja': 'Japanese', 'en': 'English', 'es': 'Spanish', 'fr': 'French', 'de': 'German', 'it': 'Italian',
  'pt': 'Portuguese', 'zh': 'Simplified Chinese', 'zh-TW': 'Traditional Chinese', 'ko': 'Korean',
  'ru': 'Russian', 'ar': 'Arabic', 'hi': 'Hindi', 'id': 'Indonesian', 'th': 'Thai', 'vi': 'Vietnamese', 'tr': 'Turkish'
};
const THEMES = ['movie', 'anime', 'food', 'travel', 'music', 'free', 'game', 'sports'];
const VOICES = ['Kore', 'Puck', 'Charon', 'Aoede', 'Fenrir', 'Leda', 'Orus', 'Zephyr'];

const ONLINE_WINDOW_MS = 30 * 1000;
const QUEUE_STALE_MS = 15 * 1000;
const SESSION_DAYS = 14;
const MAX_ROOM_MSGS = 60;

/* ============================================================
 *  エントリポイント
 * ============================================================ */
function doGet() {
  return json_({ ok: true, app: 'sekai-zatsudan', version: APP_VERSION, time: new Date().toISOString() });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'bad_request', message: 'リクエスト形式が不正です' });
  }
  try {
    const fn = ROUTES[req.action];
    if (!fn) throw appErr_('unknown_action', '不明な操作です: ' + req.action);
    const result = fn(req) || {};
    return json_(Object.assign({ ok: true, version: APP_VERSION }, result));
  } catch (err) {
    console.error(req.action, err && err.stack || err);
    return json_({ ok: false, error: err.code || 'server_error', message: err.code ? err.message : 'サーバーエラー: ' + err });
  }
}

const ROUTES = {
  // 認証
  register: register_,
  login: login_,
  logout: logout_,
  me: me_,
  changePassword: changePassword_,
  forgotPassword: forgotPassword_,
  updateProfile: updateProfile_,
  // 公開許可リスト
  searchMembers: searchMembers_,
  listAllow: listAllow_,
  addAllow: addAllow_,
  removeAllow: removeAllow_,
  toggleAllow: toggleAllow_,
  listFriends: listFriends_,
  // マッチング・ルーム
  joinQueue: joinQueue_,
  leaveQueue: leaveQueue_,
  createPrivateRoom: createPrivateRoom_,
  joinPrivateRoom: joinPrivateRoom_,
  pollRoom: pollRoom_,
  sendMessage: sendMessage_,
  leaveRoom: leaveRoom_,
  signal: signal_,
  postCaption: postCaption_,
  liveToken: liveToken_,
  // AI
  tts: tts_,
  keyStatus: keyStatus_,
  // 管理者
  saveApiKeys: saveApiKeys_,
  testApiKeys: testApiKeys_,
  listAssets: listAssets_
};

/* ============================================================
 *  セットアップ（エディタから1回実行）
 * ============================================================ */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('SPREADSHEET_ID');
  let book;
  if (id) {
    book = SpreadsheetApp.openById(id);
  } else {
    book = SpreadsheetApp.create('せかいザツダン_DB');
    id = book.getId();
    props.setProperty('SPREADSHEET_ID', id);
  }
  Object.keys(HEADERS).forEach(function (name) {
    let sh = book.getSheetByName(name);
    if (!sh) sh = book.insertSheet(name);
    sh.getRange(1, 1, sh.getMaxRows(), Math.max(HEADERS[name].length, 1)).setNumberFormat('@');
    sh.getRange(1, 1, 1, HEADERS[name].length).setValues([HEADERS[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
  });
  const def = book.getSheetByName('シート1') || book.getSheetByName('Sheet1');
  if (def && book.getSheets().length > 1) book.deleteSheet(def);

  // Drive アセットフォルダ（Google Earth Studio 素材など）
  let folderId = props.getProperty('ASSET_FOLDER_ID');
  if (!folderId) {
    const folder = DriveApp.createFolder('せかいザツダン_Assets');
    folderId = folder.getId();
    props.setProperty('ASSET_FOLDER_ID', folderId);
    folder.createFolder('earth');
  }
  Object.keys(DEFAULTS).forEach(function (k) {
    if (props.getProperty(k) === null) props.setProperty(k, DEFAULTS[k]);
  });
  installTriggers();
  console.log('Setup 完了\nSPREADSHEET: ' + book.getUrl() + '\nASSET FOLDER ID: ' + folderId);
}

function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'cleanup') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('cleanup').timeBased().everyHours(6).create();
}

/** 古い会話ログを削除（LOG_CONVERSATIONS=true の時のみ溜まる） */
function cleanup() {
  const days = Number(prop_('LOG_RETENTION_DAYS')) || 7;
  const limit = Date.now() - days * 86400000;
  const sh = sheet_('Messages');
  const values = sh.getDataRange().getValues();
  for (let i = values.length - 1; i >= 1; i--) {
    if (Number(values[i][7]) < limit) sh.deleteRow(i + 1);
  }
}

/* ============================================================
 *  会員認証
 * ============================================================ */
function register_(req) {
  const email = String(req.email || '').trim().toLowerCase();
  const username = String(req.username || '').trim();
  const lang = String(req.lang || '');
  const country = String(req.country || '').slice(0, 8);
  const agreed = req.agreements || {};

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw appErr_('invalid_email', 'メールアドレスの形式が正しくありません');
  if (username.length < 2 || username.length > 20) throw appErr_('invalid_username', 'ユーザー名は2〜20文字で入力してください');
  if (!LANG_NAMES[lang]) throw appErr_('invalid_lang', '母国語を選択してください');
  ['caution', 'disclaimer', 'selfResponsibility', 'disputes'].forEach(function (k) {
    if (agreed[k] !== true) throw appErr_('terms_required', 'すべての規約に同意してください');
  });

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const users = rows_('Users');
    if (users.some(function (u) { return u.email === email; })) throw appErr_('email_taken', 'このメールアドレスは既に登録されています');
    if (users.some(function (u) { return u.username.toLowerCase() === username.toLowerCase(); })) throw appErr_('username_taken', 'このユーザー名は既に使われています');

    const temp = tempPassword_();
    const salt = Utilities.getUuid();
    const user = {
      id: 'u' + Utilities.getUuid().replace(/-/g, '').slice(0, 16),
      email: email, username: username, lang: lang, country: country,
      passHash: hash_(temp, salt), salt: salt, mustChange: '1', visibility: 'private',
      createdAt: String(Date.now()), lastLogin: '', failCount: '0', lockedUntil: '0',
      token: '', tokenExp: '0', termsVersion: TERMS_VERSION, status: 'active'
    };
    append_('Users', user);
    const mailed = sendMail_(email, '【せかいザツダン】会員登録完了・仮パスワードのお知らせ',
      username + ' さん\n\nご登録ありがとうございます。\n\n仮パスワード: ' + temp +
      '\n\n初回ログイン後、本パスワードへの変更が必要です。\n' + (prop_('APP_URL') || ''));
    return { tempPassword: temp, mailed: mailed, message: '登録が完了しました' };
  } finally {
    lock.releaseLock();
  }
}

function login_(req) {
  const email = String(req.email || '').trim().toLowerCase();
  const password = String(req.password || '');
  const users = rows_('Users');
  const u = users.find(function (x) { return x.email === email; });
  if (!u || u.status !== 'active') throw appErr_('login_failed', 'メールアドレスまたはパスワードが違います');
  if (Number(u.lockedUntil) > Date.now()) {
    throw appErr_('locked', 'ログイン失敗が続いたため一時ロック中です。' + Math.ceil((Number(u.lockedUntil) - Date.now()) / 60000) + '分後に再試行してください');
  }
  if (hash_(password, u.salt) !== u.passHash) {
    const fails = Number(u.failCount || 0) + 1;
    const patch = { failCount: String(fails) };
    if (fails >= 5) { patch.lockedUntil = String(Date.now() + 15 * 60000); patch.failCount = '0'; }
    update_('Users', u._row, patch);
    throw appErr_('login_failed', 'メールアドレスまたはパスワードが違います');
  }
  const token = Utilities.getUuid() + Utilities.getUuid();
  const exp = Date.now() + SESSION_DAYS * 86400000;
  if (u.token) CacheService.getScriptCache().remove('sess:' + u.token);
  update_('Users', u._row, { token: token, tokenExp: String(exp), failCount: '0', lockedUntil: '0', lastLogin: String(Date.now()) });
  cachePut_('sess:' + token, { uid: u.id, exp: exp });
  invalidateUser_(u.id);
  return { token: token, user: selfView_(getUser_(u.id)) };
}

function logout_(req) {
  const user = auth_(req, true);
  const r = findUserRow_(user.id);
  if (r) update_('Users', r._row, { token: '', tokenExp: '0' });
  CacheService.getScriptCache().remove('sess:' + req.token);
  return {};
}

function me_(req) {
  const user = auth_(req, true);
  return { user: selfView_(user) };
}

function changePassword_(req) {
  const user = auth_(req, true);
  const r = findUserRow_(user.id);
  const cur = String(req.currentPassword || '');
  const next = String(req.newPassword || '');
  if (hash_(cur, r.salt) !== r.passHash) throw appErr_('wrong_password', '現在のパスワード（仮パスワード）が違います');
  if (next.length < 8 || !/[A-Za-z]/.test(next) || !/[0-9]/.test(next)) throw appErr_('weak_password', '新しいパスワードは英字と数字を含む8文字以上にしてください');
  if (next === cur) throw appErr_('same_password', '仮パスワードとは異なるパスワードを設定してください');
  const salt = Utilities.getUuid();
  update_('Users', r._row, { passHash: hash_(next, salt), salt: salt, mustChange: '0' });
  invalidateUser_(user.id);
  return { user: selfView_(getUser_(user.id)), message: 'パスワードを変更しました' };
}

function forgotPassword_(req) {
  const email = String(req.email || '').trim().toLowerCase();
  const generic = { message: '登録済みのメールアドレスであれば、仮パスワードを送信しました。メールをご確認ください。' };
  if (!email) throw appErr_('invalid_email', 'メールアドレスを入力してください');
  const u = rows_('Users').find(function (x) { return x.email === email; });
  if (!u || u.status !== 'active') return generic;
  const temp = tempPassword_();
  const salt = Utilities.getUuid();
  update_('Users', u._row, { passHash: hash_(temp, salt), salt: salt, mustChange: '1', failCount: '0', lockedUntil: '0' });
  invalidateUser_(u.id);
  sendMail_(email, '【せかいザツダン】仮パスワード再発行のお知らせ',
    u.username + ' さん\n\n仮パスワードを再発行しました。\n\n仮パスワード: ' + temp +
    '\n\nログイン後、本パスワードへの変更が必要です。\nお心当たりがない場合はこのメールを破棄してください。\n' + (prop_('APP_URL') || ''));
  return generic;
}

function updateProfile_(req) {
  const user = auth_(req);
  const r = findUserRow_(user.id);
  const patch = {};
  if (req.lang !== undefined) {
    if (!LANG_NAMES[req.lang]) throw appErr_('invalid_lang', '言語が不正です');
    patch.lang = req.lang;
  }
  if (req.country !== undefined) patch.country = String(req.country).slice(0, 8);
  if (req.visibility !== undefined) {
    if (['private', 'allowlist', 'public'].indexOf(req.visibility) < 0) throw appErr_('invalid_visibility', '公開範囲が不正です');
    patch.visibility = req.visibility;
  }
  update_('Users', r._row, patch);
  invalidateUser_(user.id);
  return { user: selfView_(getUser_(user.id)) };
}

/* ============================================================
 *  公開許可リスト
 * ============================================================ */
function searchMembers_(req) {
  const user = auth_(req);
  const q = String(req.q || '').trim().toLowerCase();
  if (q.length < 2) throw appErr_('query_short', '2文字以上で検索してください');
  const list = rows_('Users')
    .filter(function (u) { return u.id !== user.id && u.status === 'active' && (u.username.toLowerCase().indexOf(q) >= 0 || u.email === q); })
    .slice(0, 20)
    .map(function (u) { return { id: u.id, username: u.username, country: u.country }; });
  const mine = allowOf_(user.id);
  list.forEach(function (m) { m.added = mine.some(function (a) { return a.target === m.id; }); });
  return { members: list };
}

function listAllow_(req) {
  const user = auth_(req);
  const list = allowOf_(user.id).map(function (a) {
    const t = getUser_(a.target);
    if (!t) return null;
    return { id: t.id, username: t.username, country: t.country, enabled: a.enabled === '1', online: canSee_(t, user.id) && isOnline_(t.id) };
  }).filter(Boolean);
  return { list: list, visibility: user.visibility };
}

function addAllow_(req) {
  const user = auth_(req);
  const target = getUser_(String(req.targetId || ''));
  if (!target || target.id === user.id) throw appErr_('invalid_target', '会員が見つかりません');
  if (allowOf_(user.id).some(function (a) { return a.target === target.id; })) return {};
  if (allowOf_(user.id).length >= 200) throw appErr_('limit', '許可リストは200人までです');
  append_('Allow', { owner: user.id, target: target.id, enabled: '1', createdAt: String(Date.now()) });
  CacheService.getScriptCache().remove('allow:' + user.id);
  return {};
}

function removeAllow_(req) {
  const user = auth_(req);
  const sh = sheet_('Allow');
  rows_('Allow').filter(function (a) { return a.owner === user.id && a.target === req.targetId; })
    .reverse().forEach(function (a) { sh.deleteRow(a._row); });
  CacheService.getScriptCache().remove('allow:' + user.id);
  return {};
}

function toggleAllow_(req) {
  const user = auth_(req);
  const row = rows_('Allow').find(function (a) { return a.owner === user.id && a.target === req.targetId; });
  if (!row) throw appErr_('not_found', 'リストに存在しません');
  update_('Allow', row._row, { enabled: req.enabled ? '1' : '0' });
  CacheService.getScriptCache().remove('allow:' + user.id);
  return {};
}

/** 自分に公開してくれている友だち（オンライン状態・招待ルーム） */
function listFriends_(req) {
  const user = auth_(req);
  const owners = rows_('Allow').filter(function (a) { return a.target === user.id && a.enabled === '1'; });
  const cache = CacheService.getScriptCache();
  const friends = owners.map(function (a) {
    const f = getUser_(a.owner);
    if (!f || f.visibility === 'private') return null;
    const online = isOnline_(f.id);
    let openRoom = null;
    const rid = cache.get('proom:' + f.id);
    if (rid) {
      const room = getRoom_(rid);
      if (room && room.status === 'open' && room.members.length < 2) openRoom = { code: room.code, theme: room.theme };
    }
    return { id: f.id, username: f.username, country: f.country, lang: f.lang, online: online, openRoom: openRoom };
  }).filter(Boolean);
  friends.sort(function (a, b) { return (b.online ? 1 : 0) - (a.online ? 1 : 0); });
  return { friends: friends };
}

/* ============================================================
 *  マッチング・ルーム
 * ============================================================ */
function joinQueue_(req) {
  const user = auth_(req);
  const theme = String(req.theme || '');
  if (THEMES.indexOf(theme) < 0) throw appErr_('invalid_theme', 'テーマが不正です');
  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const matched = cache.get('match:' + user.id);
    if (matched) {
      cache.remove('match:' + user.id);
      const room = getRoom_(matched);
      if (room && room.status === 'open') return { matched: true, room: roomView_(room, user) };
    }
    const key = 'queue:' + theme;
    const now = Date.now();
    let q = cacheJson_(key) || [];
    q = q.filter(function (x) { return x.uid !== user.id && now - x.ts < QUEUE_STALE_MS; });
    const partnerEntry = q.find(function (x) { return !!getUser_(x.uid); });
    if (partnerEntry) {
      q = q.filter(function (x) { return x.uid !== partnerEntry.uid; });
      cachePut_(key, q);
      const partner = getUser_(partnerEntry.uid);
      const room = newRoom_(theme, false, [memberOf_(partner), memberOf_(user)]);
      cache.put('match:' + partner.id, room.id, 120);
      return { matched: true, room: roomView_(room, user) };
    }
    q.push({ uid: user.id, ts: now });
    cachePut_(key, q);
    return { matched: false, waiting: q.length };
  } finally {
    lock.releaseLock();
  }
}

function leaveQueue_(req) {
  const user = auth_(req);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    THEMES.forEach(function (t) {
      const key = 'queue:' + t;
      const q = cacheJson_(key);
      if (q && q.some(function (x) { return x.uid === user.id; })) cachePut_(key, q.filter(function (x) { return x.uid !== user.id; }));
    });
  } finally {
    lock.releaseLock();
  }
  return {};
}

function createPrivateRoom_(req) {
  const user = auth_(req);
  const theme = THEMES.indexOf(req.theme) >= 0 ? req.theme : 'free';
  const room = newRoom_(theme, true, [memberOf_(user)]);
  CacheService.getScriptCache().put('proom:' + user.id, room.id, 21600);
  return { room: roomView_(room, user) };
}

function joinPrivateRoom_(req) {
  const user = auth_(req);
  const code = String(req.code || '').trim().toUpperCase();
  const cache = CacheService.getScriptCache();
  const rid = cache.get('code:' + code);
  if (!rid) throw appErr_('room_not_found', 'ルームが見つからないか、終了しています');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const room = getRoom_(rid);
    if (!room || room.status !== 'open') throw appErr_('room_not_found', 'ルームは終了しています');
    if (room.members.some(function (m) { return m.id === user.id; })) return { room: roomView_(room, user) };
    if (room.members.length >= 2) throw appErr_('room_full', 'このルームは満員です');
    const owner = room.members[0];
    const allowed = allowOf_(owner.id).some(function (a) { return a.target === user.id && a.enabled === '1'; });
    if (!allowed) throw appErr_('not_allowed', 'このルームの主催者の公開許可リストに入っていないため参加できません');
    room.members.push(memberOf_(user));
    saveRoom_(room);
    logRoom_(room);
    return { room: roomView_(room, user) };
  } finally {
    lock.releaseLock();
  }
}

function pollRoom_(req) {
  const user = auth_(req);
  const room = getRoom_(String(req.roomId || ''));
  if (!room || !room.members.some(function (m) { return m.id === user.id; })) throw appErr_('room_not_found', 'ルームが見つかりません');
  const since = Number(req.since || 0);
  const sigSince = Number(req.sigSince || 0);
  return {
    room: roomView_(room, user),
    messages: room.msgs.filter(function (m) { return m.seq > since; }),
    signals: (room.signals || []).filter(function (s) { return s.seq > sigSince && s.from !== user.id; })
  };
}

function sendMessage_(req) {
  const user = auth_(req);
  const text = String(req.text || '').trim().slice(0, 1000);
  if (!text) throw appErr_('empty', '発言が空です');
  let room = getRoom_(String(req.roomId || ''));
  if (!room || !room.members.some(function (m) { return m.id === user.id; })) throw appErr_('room_not_found', 'ルームが見つかりません');
  if (room.status !== 'open') throw appErr_('room_closed', '会話は終了しています');
  const partner = room.members.find(function (m) { return m.id !== user.id; });
  if (!partner) throw appErr_('no_partner', 'まだ相手が参加していません');

  const me = getUser_(user.id);
  const src = me.lang;
  const tgt = partner.lang;
  let translated = text;
  let keyIndex = null;
  if (src !== tgt) {
    const context = room.msgs.slice(-6).map(function (m) { return (m.from === user.id ? 'A' : 'B') + ': ' + (m.from === user.id ? m.text : m.translated); }).join('\n');
    const r = translate_(text, src, tgt, context, room.theme, req.model, req.thinking);
    translated = r.text;
    keyIndex = r.keyIndex;
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let msg;
  try {
    room = getRoom_(room.id);
    room.seq = (room.seq || 0) + 1;
    msg = { seq: room.seq, from: user.id, src: src, tgt: tgt, text: text, translated: translated, ts: Date.now() };
    room.msgs.push(msg);
    if (room.msgs.length > MAX_ROOM_MSGS) room.msgs = room.msgs.slice(-MAX_ROOM_MSGS);
    saveRoom_(room);
  } finally {
    lock.releaseLock();
  }
  if (prop_('LOG_CONVERSATIONS') === 'true') {
    append_('Messages', { roomId: room.id, seq: String(msg.seq), from: user.id, src: src, tgt: tgt, text: text, translated: translated, ts: String(msg.ts) });
  }
  return { message: msg, keyIndex: keyIndex };
}

function leaveRoom_(req) {
  const user = auth_(req);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const room = getRoom_(String(req.roomId || ''));
    if (!room) return {};
    if (!room.members.some(function (m) { return m.id === user.id; })) return {};
    room.status = 'closed';
    room.closedBy = user.id;
    saveRoom_(room);
    const cache = CacheService.getScriptCache();
    if (room.private) {
      cache.remove('code:' + room.code);
      cache.remove('proom:' + room.members[0].id);
    }
    const r = rows_('Rooms').find(function (x) { return x.id === room.id; });
    if (r) update_('Rooms', r._row, { closedAt: String(Date.now()) });
  } finally {
    lock.releaseLock();
  }
  return {};
}

/** WebRTC シグナリング（offer / answer / relay / bye）を中継 */
function signal_(req) {
  const user = auth_(req);
  const type = String(req.type || '');
  if (['offer', 'answer', 'relay', 'bye'].indexOf(type) < 0) throw appErr_('invalid_signal', 'シグナル種別が不正です');
  const sdp = String(req.sdp || '').slice(0, 30000);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const room = getRoom_(String(req.roomId || ''));
    if (!room || !room.members.some(function (m) { return m.id === user.id; })) throw appErr_('room_not_found', 'ルームが見つかりません');
    room.signals = room.signals || [];
    room.sigSeq = (room.sigSeq || 0) + 1;
    room.signals.push({ seq: room.sigSeq, from: user.id, type: type, sdp: sdp, reason: String(req.reason || '').slice(0, 100), ts: Date.now() });
    if (room.signals.length > 8) room.signals = room.signals.slice(-8);
    saveRoom_(room);
    return { seq: room.sigSeq };
  } finally {
    lock.releaseLock();
  }
}

/** Live 通訳で聞き手側が確定した字幕（相手の原文＋訳文）を保存。話し手側の画面にも表示される */
function postCaption_(req) {
  const user = auth_(req);
  const text = String(req.text || '').trim().slice(0, 1500);
  const translated = sanitizeSpeech_(String(req.translated || '')).slice(0, 1500);
  if (!text && !translated) return {};
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let msg;
  try {
    const room = getRoom_(String(req.roomId || ''));
    if (!room || !room.members.some(function (m) { return m.id === user.id; })) throw appErr_('room_not_found', 'ルームが見つかりません');
    const speaker = room.members.find(function (m) { return m.id !== user.id; });
    if (!speaker) return {};
    room.seq = (room.seq || 0) + 1;
    msg = {
      seq: room.seq, kind: 'caption', from: speaker.id, postedBy: user.id,
      src: speaker.lang, tgt: getUser_(user.id).lang, text: text, translated: translated, ts: Date.now()
    };
    room.msgs.push(msg);
    if (room.msgs.length > MAX_ROOM_MSGS) room.msgs = room.msgs.slice(-MAX_ROOM_MSGS);
    saveRoom_(room);
  } finally {
    lock.releaseLock();
  }
  if (prop_('LOG_CONVERSATIONS') === 'true') {
    append_('Messages', { roomId: req.roomId, seq: String(msg.seq), from: msg.from, src: msg.src, tgt: msg.tgt, text: msg.text, translated: msg.translated, ts: String(msg.ts) });
  }
  return { seq: msg.seq };
}

/**
 * Gemini Live Translate 用の一時トークン（ephemeral token）を発行。
 * 本物の API キーはブラウザに渡さず、翻訳先言語・モデルを固定した短命トークンだけを返す。
 * req.fallback=true の場合は LIVE_TRANSLATE_FALLBACK のモデルで発行。
 */
function liveToken_(req) {
  const user = auth_(req);
  const model = req.fallback ? prop_('LIVE_TRANSLATE_FALLBACK') : prop_('LIVE_TRANSLATE_MODEL');
  const lang = LANG_NAMES[req.targetLang] ? req.targetLang : user.lang;
  const now = Date.now();
  const body = {
    uses: 4,
    expireTime: new Date(now + 30 * 60000).toISOString(),
    newSessionExpireTime: new Date(now + 3 * 60000).toISOString(),
    liveConnectConstraints: {
      model: 'models/' + model,
      config: {
        responseModalities: ['AUDIO'],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        translationConfig: { targetLanguageCode: lang, echoTargetLanguage: false }
      }
    }
  };
  const keys = getKeys_();
  if (!keys.length) throw appErr_('no_api_key', 'GEMINI_API_KEY が未設定です');
  const errors = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    let res;
    try {
      res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/auth_tokens', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { 'x-goog-api-key': k.key }, payload: JSON.stringify(body)
      });
    } catch (e) {
      errors.push('第' + k.index + '優先: 通信エラー');
      continue;
    }
    const code = res.getResponseCode();
    const txt = res.getContentText();
    if (code === 200) {
      const data = JSON.parse(txt);
      PropertiesService.getScriptProperties().setProperty('ACTIVE_KEY_INDEX', String(k.index));
      return { token: data.name, model: model, targetLang: lang, expireTime: body.expireTime, keyIndex: k.index };
    }
    const keyProblem = code === 429 || code === 401 || code === 403 || code >= 500 ||
      (code === 400 && /API_KEY_INVALID|API key not valid|API key expired/i.test(txt));
    errors.push('第' + k.index + '優先: HTTP ' + code);
    if (!keyProblem) throw appErr_('live_token_failed', 'Live トークン発行エラー: ' + txt.slice(0, 200));
  }
  throw appErr_('all_keys_failed', 'すべての API キーが利用できません（' + errors.join(' / ') + '）');
}

function newRoom_(theme, isPrivate, members) {
  const room = {
    id: 'r' + Utilities.getUuid().replace(/-/g, '').slice(0, 14),
    theme: theme, private: isPrivate, code: '', status: 'open',
    members: members, msgs: [], seq: 0, signals: [], sigSeq: 0, createdAt: Date.now()
  };
  if (isPrivate) {
    room.code = roomCode_();
    CacheService.getScriptCache().put('code:' + room.code, room.id, 21600);
  }
  saveRoom_(room);
  logRoom_(room);
  return room;
}

function logRoom_(room) {
  const existing = rows_('Rooms').find(function (x) { return x.id === room.id; });
  const data = {
    id: room.id, theme: room.theme, private: room.private ? '1' : '0', code: room.code,
    memberA: room.members[0] ? room.members[0].id : '', memberB: room.members[1] ? room.members[1].id : '',
    createdAt: String(room.createdAt), closedAt: ''
  };
  if (existing) update_('Rooms', existing._row, { memberB: data.memberB });
  else append_('Rooms', data);
}

function memberOf_(u) { return { id: u.id, lang: u.lang, country: u.country }; }
function getRoom_(id) { return id ? cacheJson_('room:' + id) : null; }
function saveRoom_(room) { cachePut_('room:' + room.id, room); }

function roomView_(room, viewer) {
  const pm = room.members.find(function (m) { return m.id !== viewer.id; });
  let partner = null;
  if (pm) {
    const p = getUser_(pm.id);
    partner = {
      id: pm.id,
      name: p && canSee_(p, viewer.id) ? p.username : 'Guest-' + pm.id.slice(-4).toUpperCase(),
      lang: pm.lang, country: pm.country,
      online: isOnline_(pm.id)
    };
  }
  return {
    id: room.id, theme: room.theme, private: room.private, code: room.code, status: room.status,
    isOwner: room.members[0] && room.members[0].id === viewer.id,
    partner: partner, closedByPartner: room.status === 'closed' && room.closedBy && room.closedBy !== viewer.id
  };
}

/* ============================================================
 *  Gemini（翻訳 / TTS / キー3段階フォールバック）
 * ============================================================ */
function translate_(text, src, tgt, context, theme, model, thinking) {
  const srcName = LANG_NAMES[src] || src;
  const tgtName = LANG_NAMES[tgt] || tgt;
  const system =
    'You are a real-time interpreter inside a casual voice chat app. The topic is "' + theme + '".\n' +
    'Translate the speaker\'s utterance from ' + srcName + ' into natural, casual spoken ' + tgtName + '.\n' +
    'STRICT OUTPUT RULES:\n' +
    '- Output ONLY the translated utterance itself, exactly as the speaker would say it.\n' +
    '- No quotes, no labels, no prefixes such as "Translation:" or "翻訳:", no explanations, no notes, no romanization, no alternatives.\n' +
    '- Never add meta phrases like "Here is the translation" or "以下の文章を翻訳しました".\n' +
    '- Keep names, titles and slang natural for ' + tgtName + ' speakers. Remove filler words only if they sound unnatural.\n' +
    '- If the utterance is already in ' + tgtName + ', output it unchanged.';
  const userText = (context ? 'Recent conversation (for context only, do NOT translate):\n' + context + '\n\n' : '') +
    'Utterance to translate:\n' + text;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: userText }] }],
    generationConfig: { temperature: 0.3, maxOutputTokens: 1024 }
  };
  const useModel = safeModel_(model);
  const tc = thinkingConfig_(useModel, thinking);
  if (tc) body.generationConfig.thinkingConfig = tc;
  const r = callGeminiModel_(useModel, body);
  const out = sanitizeSpeech_(extractText_(r.data));
  if (!out) throw appErr_('translate_empty', '翻訳結果が空でした');
  return { text: out, keyIndex: r.keyIndex };
}

function tts_(req) {
  auth_(req);
  const text = sanitizeSpeech_(String(req.text || '')).slice(0, 800);
  if (!text) throw appErr_('empty', '読み上げテキストが空です');
  const voice = VOICES.indexOf(req.voice) >= 0 ? req.voice : 'Kore';
  // メタ的な指示文を一切付けず、読み上げるセリフそのものだけを渡す
  const body = {
    contents: [{ role: 'user', parts: [{ text: text }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
    }
  };
  const r = callGemini_(prop_('TTS_MODEL'), body);
  const parts = (((r.data.candidates || [])[0] || {}).content || {}).parts || [];
  const audio = parts.find(function (p) { return p.inlineData && p.inlineData.data; });
  if (!audio) throw appErr_('tts_empty', '音声が生成されませんでした');
  return { audio: audio.inlineData.data, mime: audio.inlineData.mimeType || 'audio/L16;rate=24000', keyIndex: r.keyIndex };
}

/** メタ的前置き・注釈・引用符などを除去し、純粋なセリフだけにする */
function sanitizeSpeech_(s) {
  let t = String(s || '').replace(/\r/g, '').trim();
  t = t.replace(/```[\s\S]*?```/g, function (m) { return m.replace(/```\w*/g, ''); });
  t = t.replace(/\*\*|__|#+\s/g, '');
  const metaHead = /^(?:here(?:'s| is) (?:the )?translation[^:：]*[:：]|translation[^:：\n]{0,20}[:：]|translated(?: text)?[:：]|翻訳(?:結果|文)?[:：]|訳[:：]|以下[^\n]{0,30}?(?:翻訳|読み上げ)[^\n]{0,20}?[:：。]|次の文章を[^\n]{0,30}[:：。]|(?:日本語|英語|[぀-ヿ一-鿿]{1,6}語)で読み上げ(?:てください|ます)?[:：。]?)\s*/i;
  for (let i = 0; i < 3; i++) t = t.replace(metaHead, '').trim();
  t = t.split('\n').filter(function (line) {
    const l = line.trim();
    return l && !/^(?:\(?note[:：]|※|注[:：]|\(注|（注|romaji[:：]|pronunciation[:：])/i.test(l);
  }).join('\n').trim();
  t = t.replace(/^utterance to translate[:：]?\s*/i, '');
  t = t.replace(/^[「『"“'](.*)[」』"”']$/s, '$1').trim();
  return t;
}

function extractText_(data) {
  const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  return parts.filter(function (p) { return p.text && !p.thought; }).map(function (p) { return p.text; }).join('').trim();
}

function safeModel_(model) {
  const m = String(model || '').trim();
  return /^[a-z0-9][a-z0-9.\-]{2,60}$/i.test(m) ? m : prop_('DEFAULT_TEXT_MODEL');
}

function thinkingConfig_(model, level) {
  level = level || 'standard';
  if (/gemini-2\.5/i.test(model)) {
    const isPro = /pro/i.test(model);
    const budget = { off: isPro ? 128 : 0, standard: 1024, deep: 8192 }[level];
    return budget === undefined ? null : { thinkingBudget: budget };
  }
  if (/gemini-[3-9]/i.test(model)) {
    return { thinkingLevel: level === 'deep' ? 'high' : 'low' };
  }
  return null;
}

/** モデル未存在(404)の場合は DEFAULT_TEXT_MODEL へ、thinkingConfig 非対応の 400 は外して再試行 */
function callGeminiModel_(model, body) {
  try {
    return callGemini_(model, body);
  } catch (e) {
    if (e.code === 'model_not_found' && model !== prop_('DEFAULT_TEXT_MODEL')) {
      const fb = JSON.parse(JSON.stringify(body));
      const fbModel = prop_('DEFAULT_TEXT_MODEL');
      delete fb.generationConfig.thinkingConfig;
      const tc = thinkingConfig_(fbModel, 'off');
      if (tc) fb.generationConfig.thinkingConfig = tc;
      return callGemini_(fbModel, fb);
    }
    if (e.code === 'bad_request_body' && body.generationConfig && body.generationConfig.thinkingConfig) {
      const nb = JSON.parse(JSON.stringify(body));
      delete nb.generationConfig.thinkingConfig;
      return callGemini_(model, nb);
    }
    throw e;
  }
}

function getKeys_() {
  const p = PropertiesService.getScriptProperties();
  return [1, 2, 3].map(function (i) {
    return { index: i, key: p.getProperty('GEMINI_API_KEY_' + i) || (i === 1 ? p.getProperty('GEMINI_API_KEY') : '') || '' };
  }).filter(function (k) { return k.key; });
}

/** 第1優先 → 第2優先 → 第3優先 の順に自動フォールバック */
function callGemini_(model, body) {
  const keys = getKeys_();
  if (!keys.length) throw appErr_('no_api_key', 'GEMINI_API_KEY が未設定です（管理者が設定画面またはスクリプトプロパティで登録してください）');
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const errors = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    let res;
    try {
      res = UrlFetchApp.fetch(url, {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { 'x-goog-api-key': k.key }, payload: JSON.stringify(body)
      });
    } catch (netErr) {
      errors.push('第' + k.index + '優先: 通信エラー');
      continue;
    }
    const code = res.getResponseCode();
    const textBody = res.getContentText();
    if (code === 200) {
      PropertiesService.getScriptProperties().setProperty('ACTIVE_KEY_INDEX', String(k.index));
      return { data: JSON.parse(textBody), keyIndex: k.index };
    }
    if (code === 404) throw appErr_('model_not_found', 'モデルが見つかりません: ' + model);
    const keyProblem = code === 429 || code === 401 || code === 403 || code >= 500 ||
      (code === 400 && /API_KEY_INVALID|API key not valid|API key expired/i.test(textBody));
    if (keyProblem) {
      errors.push('第' + k.index + '優先: HTTP ' + code);
      continue;
    }
    if (code === 400) throw appErr_('bad_request_body', 'Gemini リクエストエラー: ' + textBody.slice(0, 200));
    errors.push('第' + k.index + '優先: HTTP ' + code);
  }
  PropertiesService.getScriptProperties().setProperty('ACTIVE_KEY_INDEX', '0');
  throw appErr_('all_keys_failed', 'すべての API キーが利用できません（' + errors.join(' / ') + '）');
}

function keyStatus_(req) {
  const user = auth_(req, true);
  const p = PropertiesService.getScriptProperties();
  const slots = [1, 2, 3].map(function (i) {
    return !!(p.getProperty('GEMINI_API_KEY_' + i) || (i === 1 && p.getProperty('GEMINI_API_KEY')));
  });
  return {
    slots: slots, activeIndex: Number(p.getProperty('ACTIVE_KEY_INDEX') || (slots[0] ? 1 : 0)),
    isAdmin: user.isAdmin, ttsModel: prop_('TTS_MODEL'), defaultModel: prop_('DEFAULT_TEXT_MODEL'), liveModel: prop_('LIVE_TRANSLATE_MODEL')
  };
}

function saveApiKeys_(req) {
  const user = auth_(req);
  if (!user.isAdmin) throw appErr_('forbidden', '管理者のみ実行できます');
  const p = PropertiesService.getScriptProperties();
  const keys = req.keys || [];
  [0, 1, 2].forEach(function (i) {
    const v = keys[i];
    if (v === null || v === undefined) return;      // 未変更
    const s = String(v).trim();
    if (s === '') p.deleteProperty('GEMINI_API_KEY_' + (i + 1));
    else p.setProperty('GEMINI_API_KEY_' + (i + 1), s);
  });
  return keyStatus_(req);
}

function testApiKeys_(req) {
  const user = auth_(req);
  if (!user.isAdmin) throw appErr_('forbidden', '管理者のみ実行できます');
  const p = PropertiesService.getScriptProperties();
  const model = prop_('DEFAULT_TEXT_MODEL');
  const results = [1, 2, 3].map(function (i) {
    const key = p.getProperty('GEMINI_API_KEY_' + i);
    if (!key) return { index: i, status: 'empty' };
    try {
      const res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { 'x-goog-api-key': key },
        payload: JSON.stringify({ contents: [{ parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 5 } })
      });
      const code = res.getResponseCode();
      return { index: i, status: code === 200 ? 'ok' : (code === 429 ? 'quota' : 'error'), code: code };
    } catch (e) {
      return { index: i, status: 'network' };
    }
  });
  return { results: results };
}

/** Drive の Assets/earth フォルダ内ファイル一覧（任意機能） */
function listAssets_(req) {
  auth_(req, true);
  const id = PropertiesService.getScriptProperties().getProperty('ASSET_FOLDER_ID');
  if (!id) return { assets: [] };
  const out = [];
  const root = DriveApp.getFolderById(id);
  const sub = root.getFoldersByName('earth');
  const folder = sub.hasNext() ? sub.next() : root;
  const it = folder.getFiles();
  while (it.hasNext() && out.length < 50) {
    const f = it.next();
    out.push({ name: f.getName(), id: f.getId(), mime: f.getMimeType(), url: 'https://drive.google.com/uc?export=download&id=' + f.getId() });
  }
  return { assets: out };
}

/* ============================================================
 *  認証ヘルパ
 * ============================================================ */
const ALLOW_WHEN_MUST_CHANGE = { me: 1, changePassword: 1, logout: 1, keyStatus: 1, listAssets: 1 };

function auth_(req, allowMustChange) {
  const t = String(req.token || '');
  if (!t) throw appErr_('auth_required', 'ログインが必要です');
  let s = cacheJson_('sess:' + t);
  if (!s) {
    const u = rows_('Users').find(function (r) { return r.token === t; });
    if (!u) throw appErr_('auth_required', 'セッションが切れました。再ログインしてください');
    s = { uid: u.id, exp: Number(u.tokenExp) };
    cachePut_('sess:' + t, s);
  }
  if (Number(s.exp) < Date.now()) throw appErr_('auth_required', 'セッションの有効期限が切れました。再ログインしてください');
  const user = getUser_(s.uid);
  if (!user || user.status !== 'active') throw appErr_('auth_required', 'アカウントが無効です');
  if (user.mustChange && !allowMustChange && !ALLOW_WHEN_MUST_CHANGE[req.action]) {
    throw appErr_('must_change_password', 'パスワードを変更してください');
  }
  CacheService.getScriptCache().put('seen:' + user.id, String(Date.now()), 600);
  return user;
}

function getUser_(uid) {
  if (!uid) return null;
  let u = cacheJson_('user:' + uid);
  if (u) return u;
  const r = findUserRow_(uid);
  if (!r) return null;
  const admins = String(prop_('ADMIN_EMAILS') || '').toLowerCase().split(/[,\s]+/).filter(Boolean);
  u = {
    id: r.id, email: r.email, username: r.username, lang: r.lang, country: r.country,
    visibility: r.visibility || 'private', mustChange: r.mustChange === '1', status: r.status || 'active',
    isAdmin: admins.indexOf(r.email) >= 0
  };
  cachePut_('user:' + uid, u);
  return u;
}

function findUserRow_(uid) { return rows_('Users').find(function (x) { return x.id === uid; }); }
function invalidateUser_(uid) { CacheService.getScriptCache().remove('user:' + uid); }

function selfView_(u) {
  return { id: u.id, email: u.email, username: u.username, lang: u.lang, country: u.country, visibility: u.visibility, mustChange: u.mustChange, isAdmin: u.isAdmin };
}

function allowOf_(owner) {
  let list = cacheJson_('allow:' + owner);
  if (list) return list;
  list = rows_('Allow').filter(function (a) { return a.owner === owner; }).map(function (a) { return { target: a.target, enabled: a.enabled }; });
  cachePut_('allow:' + owner, list);
  return list;
}

function canSee_(target, viewerId) {
  if (target.id === viewerId) return true;
  if (target.visibility === 'public') return true;
  if (target.visibility === 'allowlist') return allowOf_(target.id).some(function (a) { return a.target === viewerId && a.enabled === '1'; });
  return false;
}

function isOnline_(uid) {
  const v = CacheService.getScriptCache().get('seen:' + uid);
  return !!v && Date.now() - Number(v) < ONLINE_WINDOW_MS;
}

/* ============================================================
 *  汎用ヘルパ
 * ============================================================ */
function prop_(k) {
  const v = PropertiesService.getScriptProperties().getProperty(k);
  return (v === null || v === '') ? DEFAULTS[k] : v;
}

function sheet_(name) {
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!id) throw appErr_('not_setup', 'GAS の setup() が未実行です');
  const sh = SpreadsheetApp.openById(id).getSheetByName(name);
  if (!sh) throw appErr_('not_setup', 'シート ' + name + ' がありません。setup() を実行してください');
  return sh;
}

function rows_(name) {
  const v = sheet_(name).getDataRange().getValues();
  const h = v.shift() || [];
  return v.map(function (r, i) {
    const o = { _row: i + 2 };
    h.forEach(function (k, j) { o[k] = String(r[j]); });
    return o;
  });
}

function append_(name, obj) {
  const h = HEADERS[name];
  sheet_(name).appendRow(h.map(function (k) { return obj[k] === undefined ? '' : String(obj[k]); }));
}

function update_(name, row, patch) {
  const h = HEADERS[name];
  const rng = sheet_(name).getRange(row, 1, 1, h.length);
  const cur = rng.getValues()[0];
  h.forEach(function (k, j) { if (Object.prototype.hasOwnProperty.call(patch, k)) cur[j] = String(patch[k]); });
  rng.setValues([cur]);
}

function cacheJson_(key) {
  const v = CacheService.getScriptCache().get(key);
  if (!v) return null;
  try { return JSON.parse(v); } catch (e) { return null; }
}
function cachePut_(key, obj) { CacheService.getScriptCache().put(key, JSON.stringify(obj), 21600); }

function hash_(pw, salt) {
  let h = salt + '::' + pw;
  for (let i = 0; i < 300; i++) {
    h = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h + salt, Utilities.Charset.UTF_8));
  }
  return h;
}

function tempPassword_() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 10; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s.replace(/^(.{9})./, '$1' + Math.floor(Math.random() * 8 + 2));
}

function roomCode_() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}

function sendMail_(to, subject, body) {
  try {
    MailApp.sendEmail({ to: to, subject: subject, body: body, name: prop_('MAIL_SENDER_NAME') });
    return true;
  } catch (e) {
    console.warn('mail failed', e);
    return false;
  }
}

function appErr_(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
