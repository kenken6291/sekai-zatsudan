/**
 * せかいザツダン - フロントエンド
 * Version: v2.0.0
 */
(() => {
  'use strict';

  const CFG = window.APP_CONFIG;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* noop */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* noop */ } }
  };

  const DEFAULT_SETTINGS = {
    mode: 'auto',
    thinking: 'standard',
    models: {},
    silenceSec: CFG.SPEECH.silenceSec,
    autoSend: CFG.SPEECH.autoSend,
    autoPlay: true,
    voice: 'Kore',
    interp: 'live',      // live: Gemini Live Translate / relay: 文字起こし→翻訳→TTS
    headphones: false,
    origVol: 15,         // Live通訳中の原音の音量（%）
    trVol: 100           // 通訳音声の音量（%）
  };

  const State = {
    token: LS.get('sz_token', ''),
    user: LS.get('sz_user', null),
    settings: Object.assign({}, DEFAULT_SETTINGS, LS.get('sz_settings', {})),
    theme: null,
    room: null,
    since: 0,
    polling: false,
    queueActive: false,
    keyStatus: null,
    pendingRoomCode: new URLSearchParams(location.search).get('room')
  };

  const saveSettings = () => LS.set('sz_settings', State.settings);
  const langOf = (code) => CFG.LANGUAGES.find((l) => l.code === code) || { code, label: code, bcp47: code };
  const countryOf = (code) => {
    const c = CFG.COUNTRIES.find((x) => x[0] === code);
    return c ? { code: c[0], name: c[1], flag: c[2] } : { code: 'ZZ', name: 'どこかの国', flag: '🌐' };
  };
  const themeOf = (id) => CFG.THEMES.find((t) => t.id === id) || { id, label: id, icon: '💬' };

  /* =========================================================
   *  UI ユーティリティ
   * ========================================================= */
  const UI = {
    show(view) {
      $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + view));
      document.body.classList.toggle('waiting', view === 'waiting');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      UI.closeDropdown();
    },
    toast(msg, type = '', ms = 3800) {
      const el = document.createElement('div');
      el.className = 'toast ' + type;
      el.textContent = msg;
      $('#toast-stack').appendChild(el);
      setTimeout(() => el.remove(), ms);
    },
    loading(on, text = '通信中…') {
      $('#loading').hidden = !on;
      $('#loading-text').textContent = text;
    },
    open(id) { $('#' + id).hidden = false; },
    close(id) { $('#' + id).hidden = true; },
    closeDropdown() { $('#user-dropdown').hidden = true; },
    fillSelects() {
      $$('[data-lang-select]').forEach((sel) => {
        sel.innerHTML = CFG.LANGUAGES.map((l) => `<option value="${l.code}">${esc(l.label)}</option>`).join('');
      });
      $$('[data-country-select]').forEach((sel) => {
        sel.innerHTML = CFG.COUNTRIES.map((c) => `<option value="${c[0]}">${c[2]} ${esc(c[1])}</option>`).join('');
      });
      const nav = (navigator.language || 'ja').toLowerCase();
      const guessLang = CFG.LANGUAGES.find((l) => nav.startsWith(l.code.toLowerCase())) || CFG.LANGUAGES[0];
      $$('#form-register [data-lang-select]').forEach((s) => (s.value = guessLang.code));
      $('#set-voice').innerHTML = CFG.TTS_VOICES.map((v) => `<option>${v}</option>`).join('');
    },
    setVersion() { $$('[data-version]').forEach((el) => (el.textContent = CFG.VERSION)); },
    setKeyStatus(index) {
      const chip = $('#key-chip');
      chip.hidden = !State.token;
      chip.className = 'key-chip k' + (index || 0);
      $('#key-chip-text').textContent = index ? `API: 第${index}優先 稼働中` : 'API: 利用不可';
      if (State.keyStatus) State.keyStatus.activeIndex = index;
      Settings.renderKeySlots();
    }
  };

  /* =========================================================
   *  API（GAS）
   * ========================================================= */
  const Api = {
    url() { return LS.get('sz_gas_url', '') || CFG.GAS_URL || ''; },
    async call(action, data = {}, opt = {}) {
      const url = this.url();
      if (!url) {
        const e = new Error('GAS の URL が未設定です。⚙️設定から登録してください。');
        e.code = 'no_url';
        throw e;
      }
      if (opt.loading) UI.loading(true, opt.loading);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(Object.assign({ action, token: State.token }, data)),
          redirect: 'follow'
        });
        const json = await res.json();
        if (json.keyIndex) UI.setKeyStatus(json.keyIndex);
        if (json.version) $('#server-version').textContent = json.version;
        if (!json.ok) {
          if (json.error === 'all_keys_failed') UI.setKeyStatus(0);
          if (json.error === 'auth_required' && action !== 'login') Auth.logout(true);
          if (json.error === 'must_change_password') Auth.forceChange();
          const e = new Error(json.message || json.error);
          e.code = json.error;
          throw e;
        }
        return json;
      } catch (e) {
        if (e instanceof TypeError) {
          const ne = new Error('サーバーに接続できません。GAS の URL・デプロイ設定（アクセス: 全員）を確認してください。');
          ne.code = 'network';
          throw ne;
        }
        throw e;
      } finally {
        if (opt.loading) UI.loading(false);
      }
    },
    async ping(url) {
      const res = await fetch(url, { method: 'GET', redirect: 'follow' });
      return res.json();
    }
  };

  /* =========================================================
   *  パスワード表示切替（👁️）
   * ========================================================= */
  function bindEyes(root = document) {
    $$('[data-eye]', root).forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = '1';
      btn.addEventListener('click', () => {
        const input = btn.parentElement.querySelector('input');
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.classList.toggle('on', show);
        btn.textContent = show ? '🙈' : '👁️';
        btn.setAttribute('aria-label', show ? 'パスワードを隠す' : 'パスワードを表示');
      });
    });
  }

  /* =========================================================
   *  認証
   * ========================================================= */
  const Auth = {
    init() {
      $$('.tab').forEach((t) => t.addEventListener('click', () => {
        $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
        $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === t.dataset.tab));
      }));

      // 規約チェック → 登録ボタン有効化
      const regForm = $('#form-register');
      const updateRegBtn = () => {
        const allChecked = $$('[data-agree]', regForm).every((c) => c.checked);
        $('#btn-register').disabled = !(allChecked && regForm.checkValidity());
      };
      regForm.addEventListener('input', updateRegBtn);
      regForm.addEventListener('change', updateRegBtn);
      regForm.addEventListener('submit', (e) => { e.preventDefault(); this.register(); });

      $('#form-login').addEventListener('submit', (e) => { e.preventDefault(); this.login(); });
      $('#btn-forgot').addEventListener('click', () => {
        $('#form-forgot').email.value = $('#form-login').email.value;
        UI.open('modal-forgot');
      });
      $('#form-forgot').addEventListener('submit', (e) => { e.preventDefault(); this.forgot(); });
      $('#form-change-pw').addEventListener('submit', (e) => { e.preventDefault(); this.changePassword(); });
      $('#form-change-pw').next.addEventListener('input', (e) => this.meter(e.target.value));
      $('#btn-cpw-cancel').addEventListener('click', () => UI.show('home'));
      $('#btn-copy-temp').addEventListener('click', () => Share.copy($('#temp-pw-text').textContent, '仮パスワードをコピーしました'));
      $('#btn-temp-to-login').addEventListener('click', () => {
        UI.close('modal-temp-pw');
        $$('.tab')[0].click();
        const f = $('#form-login');
        f.password.value = $('#temp-pw-text').textContent;
        f.password.focus();
      });
      $('#btn-logout').addEventListener('click', () => this.logout());
      $('#btn-change-pw-menu').addEventListener('click', () => this.openChange(false));
    },

    async register() {
      const f = $('#form-register');
      const agreements = {};
      $$('[data-agree]', f).forEach((c) => (agreements[c.dataset.agree] = c.checked));
      try {
        const r = await Api.call('register', {
          email: f.email.value.trim(), username: f.username.value.trim(),
          lang: f.lang.value, country: f.country.value, agreements
        }, { loading: '登録しています…' });
        $('#temp-pw-text').textContent = r.tempPassword;
        $('#temp-pw-mail').textContent = r.mailed
          ? `${f.email.value} 宛にも仮パスワードを送信しました。`
          : 'メール送信に失敗しました。この画面の仮パスワードを必ず控えてください。';
        $('#form-login').email.value = f.email.value.trim();
        f.reset();
        $('#btn-register').disabled = true;
        UI.fillSelects();
        UI.open('modal-temp-pw');
      } catch (e) { UI.toast(e.message, 'ng'); }
    },

    async login() {
      const f = $('#form-login');
      try {
        const r = await Api.call('login', { email: f.email.value.trim(), password: f.password.value }, { loading: 'ログインしています…' });
        State.token = r.token;
        this.setUser(r.user);
        LS.set('sz_token', r.token);
        const used = f.password.value;
        f.password.value = '';
        if (r.user.mustChange) {
          this.forceChange();
          $('#form-change-pw').current.value = used; // 仮パスワードを引き継ぐ
        } else App.enter();
      } catch (e) { UI.toast(e.message, 'ng'); }
    },

    setUser(user) {
      State.user = user;
      LS.set('sz_user', user);
      $('#user-menu').hidden = !user;
      if (!user) return;
      $('#user-initial').textContent = (user.username || 'U').slice(0, 1).toUpperCase();
      $('#ud-name').textContent = user.username;
      $('#ud-lang').textContent = `${countryOf(user.country).flag} ${langOf(user.lang).label}`;
      $('#home-name').textContent = user.username;
      $('#home-lang-pill').textContent = `🗣️ ${langOf(user.lang).label}`;
      $('#set-lang').value = user.lang;
      $('#set-country').value = user.country || 'ZZ';
      App.renderVisibilityBanner();
    },

    forceChange() { this.openChange(true); },

    openChange(forced) {
      $('#cpw-title').textContent = forced ? '🔑 本パスワードを設定してください' : '🔑 パスワード変更';
      $('#cpw-desc').textContent = forced ? '安全のため、仮パスワードから本パスワードへの変更が必要です。' : '新しいパスワードを設定します。';
      $('#cpw-current-label').textContent = forced ? '現在のパスワード（仮パスワード）' : '現在のパスワード';
      $('#btn-cpw-cancel').hidden = forced;
      $('#form-change-pw').reset();
      this.meter('');
      UI.show('change-pw');
    },

    meter(pw) {
      let s = 0;
      if (pw.length >= 8) s++;
      if (pw.length >= 12) s++;
      if (/[A-Za-z]/.test(pw) && /\d/.test(pw)) s++;
      if (/[^A-Za-z0-9]/.test(pw)) s++;
      const bar = $('#pw-meter-bar');
      bar.style.width = (s / 4) * 100 + '%';
      bar.style.background = ['#ff5d7a', '#ff5d7a', '#ffc857', '#3ee6a0', '#3ee6a0'][s];
    },

    async changePassword() {
      const f = $('#form-change-pw');
      if (f.next.value !== f.confirm.value) return UI.toast('確認用パスワードが一致しません', 'ng');
      if (!/[A-Za-z]/.test(f.next.value) || !/\d/.test(f.next.value) || f.next.value.length < 8) {
        return UI.toast('英字と数字を含む8文字以上にしてください', 'ng');
      }
      try {
        const r = await Api.call('changePassword', { currentPassword: f.current.value, newPassword: f.next.value }, { loading: '変更しています…' });
        this.setUser(r.user);
        f.reset();
        UI.toast('パスワードを変更しました 🎉', 'ok');
        App.enter();
      } catch (e) { UI.toast(e.message, 'ng'); }
    },

    async forgot() {
      const f = $('#form-forgot');
      try {
        const r = await Api.call('forgotPassword', { email: f.email.value.trim() }, { loading: '送信しています…' });
        UI.close('modal-forgot');
        UI.toast(r.message, 'ok', 6000);
      } catch (e) { UI.toast(e.message, 'ng'); }
    },

    async logout(silent) {
      const hadToken = !!State.token;
      Room.stopAll();
      Match.cancel(true);
      if (!silent && hadToken) { try { await Api.call('logout'); } catch { /* noop */ } }
      State.token = '';
      LS.del('sz_token');
      this.setUser(null);
      LS.del('sz_user');
      $('#key-chip').hidden = true;
      Friends.stop();
      UI.show('auth');
      if (silent && hadToken) UI.toast('セッションが切れました。再ログインしてください', 'warn');
    }
  };

  /* =========================================================
   *  アプリ制御
   * ========================================================= */
  const App = {
    async boot() {
      UI.setVersion();
      UI.fillSelects();
      bindEyes();
      Auth.init();
      Home.init();
      Match.init();
      Room.init();
      Allow.init();
      Settings.init();
      Guide.init();
      Share.init();

      $('#btn-user').addEventListener('click', (e) => { e.stopPropagation(); $('#user-dropdown').hidden = !$('#user-dropdown').hidden; });
      document.addEventListener('click', (e) => { if (!e.target.closest('#user-menu')) UI.closeDropdown(); });
      $$('[data-nav]').forEach((b) => b.addEventListener('click', () => App.nav(b.dataset.nav)));
      $$('.modal').forEach((m) => {
        m.addEventListener('click', (e) => { if (e.target === m || e.target.closest('[data-close]')) m.hidden = true; });
      });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $$('.modal').forEach((m) => (m.hidden = true)); });
      window.addEventListener('beforeunload', () => {
        if (State.room && State.token) navigator.sendBeacon?.(Api.url(), JSON.stringify({ action: 'leaveRoom', token: State.token, roomId: State.room.id }));
      });

      Earth.idle();

      if (!Api.url()) {
        UI.show('auth');
        setTimeout(() => { UI.toast('最初に ⚙️設定 で GAS の URL を登録してください', 'warn', 6000); Settings.open(); }, 600);
        return;
      }
      if (State.token) {
        Auth.setUser(State.user);
        try {
          const r = await Api.call('me');
          Auth.setUser(r.user);
          if (r.user.mustChange) Auth.forceChange();
          else App.enter();
        } catch (e) {
          if (e.code !== 'auth_required') { UI.show('auth'); UI.toast(e.message, 'ng'); }
        }
      } else {
        UI.show('auth');
        if (State.pendingRoomCode) UI.toast('招待ルームに参加するにはログインしてください', 'warn', 6000);
      }
      if (!LS.get('sz_guide_seen', false)) setTimeout(() => Guide.open(), 800);
    },

    async enter() {
      UI.show('home');
      Home.render();
      Friends.start();
      Settings.loadKeyStatus();
      if (State.pendingRoomCode) {
        const code = State.pendingRoomCode;
        State.pendingRoomCode = null;
        history.replaceState(null, '', location.pathname);
        Room.joinPrivate(code);
      }
    },

    nav(where) {
      if (!State.user) return;
      if (State.room && where !== 'room') {
        if (!confirm('雑談ルームから退出しますか？')) return;
        Room.leave();
      }
      if (where === 'home') { UI.show('home'); Home.render(); }
      if (where === 'allow') { UI.show('allow'); Allow.load(); }
    },

    renderVisibilityBanner() {
      if (!State.user) return;
      const map = {
        private: '🔒 現在「非公開」です。オンライン状態やユーザー名は誰にも表示されません。',
        allowlist: '👨‍👩‍👧 現在「許可リストの会員だけに公開」です。',
        public: '🌍 現在「全体公開」です。ランダム雑談の相手にもユーザー名が表示されます。'
      };
      $('#visibility-banner').innerHTML = `${map[State.user.visibility] || map.private} <button class="link-btn" data-nav-inline="allow">変更</button>`;
      $('[data-nav-inline]')?.addEventListener('click', () => App.nav('allow'));
    }
  };

  /* =========================================================
   *  ホーム
   * ========================================================= */
  const Home = {
    init() {
      $('#theme-grid').innerHTML = CFG.THEMES.map((t) =>
        `<button class="theme-btn" data-theme="${t.id}"><span class="ti">${t.icon}</span><span class="tl">${esc(t.label)}</span></button>`).join('');
      $$('.theme-btn').forEach((b) => b.addEventListener('click', () => {
        State.theme = b.dataset.theme;
        LS.set('sz_theme', State.theme);
        $$('.theme-btn').forEach((x) => x.classList.toggle('selected', x === b));
        $('#btn-start-match').disabled = false;
      }));
      $('#btn-start-match').addEventListener('click', () => { Tts.unlock(); Match.start(); });
      $('#btn-create-private').addEventListener('click', () => { Tts.unlock(); Room.createPrivate(); });
      $('#btn-join-private').addEventListener('click', () => {
        Tts.unlock();
        const code = $('#input-room-code').value.trim().toUpperCase();
        if (code.length !== 6) return UI.toast('6文字の招待コードを入力してください', 'warn');
        Room.joinPrivate(code);
      });
      $('#home-lang-pill').addEventListener('click', () => Settings.open());
    },
    render() {
      const saved = LS.get('sz_theme', null);
      if (saved && !State.theme) State.theme = saved;
      $$('.theme-btn').forEach((x) => x.classList.toggle('selected', x.dataset.theme === State.theme));
      $('#btn-start-match').disabled = !State.theme;
      this.renderMode();
    },
    renderMode() {
      const m = Gemini.mode();
      const th = CFG.THINKING_LEVELS.find((t) => t.id === State.settings.thinking);
      $('#mode-summary').innerHTML = `🤖 ${esc(m.label)}（${esc(m.modelName)}）・思考: ${esc(th ? th.label : '標準')} <button class="link-btn" id="btn-mode-quick">変更</button>`;
      $('#btn-mode-quick').addEventListener('click', () => Settings.open());
    }
  };

  /* =========================================================
   *  友だち（自分に公開してくれている会員）
   * ========================================================= */
  const Friends = {
    timer: null,
    start() { this.stop(); this.load(); this.timer = setInterval(() => this.load(), CFG.POLL_FRIENDS_MS); },
    stop() { clearInterval(this.timer); this.timer = null; },
    async load() {
      if (!State.token || !$('#view-home').classList.contains('active')) return;
      try {
        const r = await Api.call('listFriends');
        const ul = $('#friend-list');
        if (!r.friends.length) {
          ul.innerHTML = '<li class="muted small">まだいません。家族や友だちに、あなたを許可リストへ追加してもらいましょう。</li>';
          return;
        }
        ul.innerHTML = r.friends.map((f) => `
          <li>
            <span class="odot ${f.online ? 'on' : ''}"></span>
            <span class="name">${countryOf(f.country).flag} ${esc(f.username)} <small class="muted">${esc(langOf(f.lang).label)}</small></span>
            ${f.openRoom ? `<button class="btn small primary" data-join-code="${esc(f.openRoom.code)}">${themeOf(f.openRoom.theme).icon} 参加</button>` : `<span class="tag ${f.online ? 'on' : ''}">${f.online ? 'オンライン' : 'オフライン'}</span>`}
          </li>`).join('');
        $$('[data-join-code]', ul).forEach((b) => b.addEventListener('click', () => { Tts.unlock(); Room.joinPrivate(b.dataset.joinCode); }));
      } catch { /* 静かに失敗 */ }
    }
  };

  /* =========================================================
   *  Gemini モード
   * ========================================================= */
  const Gemini = {
    mode() { return CFG.GEMINI_MODES.find((m) => m.id === State.settings.mode) || CFG.GEMINI_MODES[0]; },
    modelFor(id) {
      const m = CFG.GEMINI_MODES.find((x) => x.id === id);
      return (State.settings.models[id] || (m && m.model) || '').trim();
    },
    /** 自動モード：短い雑談は軽量モデル、長文・専門的な内容は高精度モデル */
    pickModel(text) {
      const mode = State.settings.mode;
      if (mode !== 'auto') return this.modelFor(mode);
      const len = (text || '').length;
      const technical = /(code|api|プログラム|コード|関数|エラー|数式|algorithm|server|データベース)/i.test(text || '');
      if (technical) return this.modelFor('carbon');
      if (len > 140) return this.modelFor('neon');
      return this.modelFor('hydrogen');
    }
  };

  /* =========================================================
   *  Google Earth Studio 演出
   * ========================================================= */
  const Earth = {
    idle() {
      const v = $('#earth-bg');
      const layer = $('#earth-layer');
      if (!CFG.EARTH.waiting) return;
      v.src = CFG.EARTH.waiting;
      if (CFG.EARTH.poster) v.poster = CFG.EARTH.poster;
      v.addEventListener('canplay', () => { layer.classList.add('has-video'); v.play().catch(() => {}); }, { once: true });
      v.addEventListener('error', () => layer.classList.remove('has-video'), { once: true });
      v.load();
    },
    playConnect(partner) {
      return new Promise((resolve) => {
        const ov = $('#connect-overlay');
        const v = $('#earth-connect');
        const fb = $('#connect-fallback');
        const me = countryOf(State.user?.country);
        const them = countryOf(partner?.country);
        $('#cn-from').textContent = me.flag;
        $('#cn-to').textContent = them.flag;
        $('#cn-title').textContent = 'つながりました！';
        $('#cn-sub').textContent = `${me.name} ⇄ ${them.name}　${langOf(partner?.lang).label} を話す相手です`;
        ov.hidden = false;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          v.pause();
          ov.hidden = true;
          resolve();
        };
        fb.hidden = false;
        if (CFG.EARTH.connect) {
          v.src = CFG.EARTH.connect;
          v.oncanplay = () => { fb.hidden = true; v.play().catch(() => (fb.hidden = false)); };
          v.onended = finish;
          v.onerror = () => { fb.hidden = false; };
          v.load();
        }
        setTimeout(finish, 4200); // 長い動画でも最大4.2秒で会話へ
        ov.onclick = finish;
      });
    }
  };

  /* =========================================================
   *  マッチング
   * ========================================================= */
  const TIPS = [
    '💡 話している途中で考え込んでも大丈夫。間が空いても認識は途切れません。',
    '💡 話し終えたら「話し終わった ✔」を押すと、すぐに翻訳されて相手に届きます。',
    '💡 相手の声を読み上げている間はマイクが自動で一時停止します。',
    '💡 個人情報（住所・電話番号・SNS）は伝えないようにしましょう。',
    '💡 ⚙️設定で Gemini のモードや思考レベルを変えられます。',
    '💡 家族とだけ話したいときは「招待ルーム」が便利です。'
  ];

  const Match = {
    tipTimer: null,
    init() { $('#btn-cancel-match').addEventListener('click', () => this.cancel()); },
    async start() {
      if (!State.theme) return UI.toast('テーマを選んでください', 'warn');
      const t = themeOf(State.theme);
      $('#waiting-theme-icon').textContent = t.icon;
      $('#waiting-sub').textContent = `テーマ: ${t.label}　/　あなたの言語: ${langOf(State.user.lang).label}`;
      UI.show('waiting');
      State.queueActive = true;
      let i = 0;
      const rotate = () => { $('#waiting-tip').textContent = TIPS[i++ % TIPS.length]; };
      rotate();
      this.tipTimer = setInterval(rotate, 5000);
      this.loop();
    },
    async loop() {
      while (State.queueActive) {
        try {
          const r = await Api.call('joinQueue', { theme: State.theme });
          if (!State.queueActive) break;
          if (r.matched) {
            State.queueActive = false;
            clearInterval(this.tipTimer);
            await Earth.playConnect(r.room.partner);
            Room.enter(r.room);
            return;
          }
          $('#waiting-title').textContent = r.waiting > 1 ? `世界中から話し相手を探しています…（待機 ${r.waiting} 人）` : '世界中から話し相手を探しています…';
        } catch (e) {
          if (e.code === 'auth_required' || e.code === 'must_change_password') { State.queueActive = false; return; }
          UI.toast(e.message, 'ng');
        }
        await sleep(CFG.POLL_QUEUE_MS);
      }
    },
    async cancel(silent) {
      const was = State.queueActive;
      State.queueActive = false;
      clearInterval(this.tipTimer);
      if (was && State.token) { try { await Api.call('leaveQueue'); } catch { /* noop */ } }
      if (!silent) { UI.show('home'); Home.render(); }
    }
  };

  /* =========================================================
   *  音声入力（途切れない連続認識）
   * ========================================================= */
  const Speech = {
    rec: null,
    on: false,          // ユーザーがマイク ON にしているか
    paused: false,      // TTS 再生中の一時停止
    running: false,     // recognition 実行中か
    finalText: '',
    interim: '',
    silenceTimer: null,
    barTimer: null,
    lastResultAt: 0,

    supported() { return !!(window.SpeechRecognition || window.webkitSpeechRecognition); },

    create() {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      const rec = new SR();
      rec.lang = langOf(State.user.lang).bcp47;
      rec.continuous = true;        // 間が空いても認識を継続
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.onstart = () => { this.running = true; this.status(); };
      rec.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) this.finalText += r[0].transcript + (/(ja|zh|th)/.test(rec.lang) ? '' : ' ');
          else interim += r[0].transcript;
        }
        this.interim = interim;
        this.lastResultAt = Date.now();
        this.render();
        this.armSilence();
      };
      rec.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
          UI.toast('マイクの使用が許可されていません。ブラウザの設定を確認してください。', 'ng', 6000);
          this.setOn(false);
        } else if (e.error === 'network') {
          UI.toast('音声認識の通信エラーです。再接続します…', 'warn');
        }
        // no-speech / aborted は無視（onend で自動再開）
      };
      rec.onend = () => {
        this.running = false;
        // ブラウザが無音で自動停止しても、ユーザーが OFF にするまで再開して「途切れない」ようにする
        if (this.on && !this.paused) setTimeout(() => this.safeStart(), 120);
        this.status();
      };
      return rec;
    },

    safeStart() {
      if (!this.rec || this.running) return;
      try { this.rec.start(); } catch { /* already started */ }
    },

    setOn(on) {
      if (on && !this.supported()) {
        UI.toast('このブラウザは音声入力に対応していません（Chrome / Edge / Safari 推奨）。⌨️ で文字入力できます。', 'warn', 6000);
        $('#form-text').hidden = false;
        return;
      }
      this.on = on;
      $('#btn-mic').classList.toggle('on', on);
      $('#btn-mic').setAttribute('aria-pressed', String(on));
      if (on) {
        if (!this.rec) this.rec = this.create();
        this.rec.lang = langOf(State.user.lang).bcp47;
        this.paused = false;
        this.safeStart();
      } else {
        this.clearSilence();
        try { this.rec && this.rec.stop(); } catch { /* noop */ }
      }
      this.status();
    },

    /** TTS 再生中はマイクを一時停止（相手の声を拾わない） */
    pause() {
      if (!this.on || this.paused) return;
      this.paused = true;
      this.clearSilence();
      try { this.rec && this.rec.abort(); } catch { /* noop */ }
      $('#btn-mic').classList.add('paused');
      this.status();
    },
    resume() {
      if (!this.paused) return;
      this.paused = false;
      $('#btn-mic').classList.remove('paused');
      if (this.on) this.safeStart();
      if (this.pendingText()) this.armSilence();
      this.status();
    },

    pendingText() { return (this.finalText + this.interim).trim(); },

    armSilence() {
      this.clearSilence();
      $('#btn-commit').disabled = !this.pendingText();
      if (!State.settings.autoSend || !this.pendingText()) return;
      const ms = State.settings.silenceSec * 1000;
      const start = Date.now();
      const bar = $('#silence-bar span');
      this.barTimer = setInterval(() => {
        bar.style.width = Math.min(100, ((Date.now() - start) / ms) * 100) + '%';
      }, 100);
      this.silenceTimer = setTimeout(() => this.commit(), ms);
    },
    clearSilence() {
      clearTimeout(this.silenceTimer);
      clearInterval(this.barTimer);
      const bar = $('#silence-bar span');
      if (bar) bar.style.width = '0';
    },

    commit() {
      this.clearSilence();
      const text = this.pendingText();
      this.finalText = '';
      this.interim = '';
      this.render();
      $('#btn-commit').disabled = true;
      if (text) Room.send(text);
      // 確定後は認識をリセットして次の発話へ（途中結果が残らないように）
      if (this.on && this.rec) { try { this.rec.abort(); } catch { /* noop */ } }
    },

    render() {
      const el = $('#live-text');
      if (!this.finalText && !this.interim) {
        el.innerHTML = this.on
          ? '<span class="placeholder">🎙️ 聞き取り中… 話し終えたら「話し終わった ✔」</span>'
          : '<span class="placeholder">🎙️ マイクをオンにして話してください。間が空いても大丈夫です。</span>';
        return;
      }
      el.innerHTML = `${esc(this.finalText)}<span class="interim">${esc(this.interim)}</span>`;
    },

    status() {
      const s = !this.on ? 'マイク: OFF' : this.paused ? 'マイク: 読み上げ中のため一時停止' : 'マイク: ON（連続認識中）';
      $('#speech-status').textContent = s;
      this.render();
    },

    reset() {
      this.setOn(false);
      this.finalText = '';
      this.interim = '';
      this.rec = null;
      this.render();
    }
  };

  /* =========================================================
   *  Gemini TTS 再生
   * ========================================================= */
  const Tts = {
    ctx: null,
    queue: [],
    playing: false,
    unlock() {
      try {
        if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        if (this.ctx.state === 'suspended') this.ctx.resume();
      } catch { /* noop */ }
    },
    enqueue(text, lang, el) {
      this.queue.push({ text, lang, el });
      if (!this.playing) this.next();
    },
    async next() {
      const item = this.queue.shift();
      if (!item) { this.playing = false; Speech.resume(); Live.duck(false); $('#tts-status').textContent = State.settings.autoPlay ? '🔊 自動読み上げ' : '🔇 読み上げOFF'; return; }
      this.playing = true;
      Speech.pause();
      Live.duck(true);
      item.el?.classList.add('playing');
      $('#tts-status').textContent = '🔊 読み上げ中…';
      try {
        await this.playGemini(item.text);
      } catch (e) {
        console.warn('Gemini TTS 失敗。ブラウザ音声で代替', e);
        await this.playBrowser(item.text, item.lang);
      }
      item.el?.classList.remove('playing');
      await sleep(250);
      this.next();
    },
    async playGemini(text) {
      const r = await Api.call('tts', { text, voice: State.settings.voice });
      const rate = Number((/rate=(\d+)/.exec(r.mime) || [])[1] || 24000);
      if (/wav|mpeg|mp3|ogg/.test(r.mime)) {
        return this.playEncoded(r.audio, r.mime);
      }
      return this.playPcm(r.audio, rate);
    },
    playPcm(b64, rate) {
      this.unlock();
      const bin = atob(b64);
      const len = Math.floor(bin.length / 2);
      const buffer = this.ctx.createBuffer(1, len, rate);
      const ch = buffer.getChannelData(0);
      for (let i = 0; i < len; i++) {
        let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
        if (v >= 0x8000) v -= 0x10000;
        ch[i] = v / 32768;
      }
      return new Promise((resolve) => {
        const src = this.ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(this.ctx.destination);
        src.onended = resolve;
        src.start();
        this.current = src;
      });
    },
    playEncoded(b64, mime) {
      return new Promise((resolve, reject) => {
        const a = new Audio(`data:${mime};base64,${b64}`);
        a.onended = resolve;
        a.onerror = reject;
        a.play().catch(reject);
      });
    },
    playBrowser(text, lang) {
      return new Promise((resolve) => {
        if (!('speechSynthesis' in window)) return resolve();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = langOf(lang).bcp47;
        u.onend = resolve;
        u.onerror = resolve;
        speechSynthesis.speak(u);
      });
    },
    stop() {
      this.queue = [];
      try { this.current && this.current.stop(); } catch { /* noop */ }
      try { speechSynthesis.cancel(); } catch { /* noop */ }
      this.playing = false;
    }
  };

  /* =========================================================
   *  雑談ルーム
   * ========================================================= */
  const Room = {
    pollToken: 0,
    mySeqs: new Set(),
    init() {
      $('#btn-mic').addEventListener('click', () => {
        Tts.unlock();
        if (Live.mode === 'live') Live.toggleMute();
        else if (Live.mode === 'relay') Speech.setOn(!Speech.on);
        else UI.toast('通訳方式を準備中です。少しお待ちください', 'warn');
      });
      $('#room-orig-vol').addEventListener('input', (e) => {
        State.settings.origVol = Number(e.target.value); saveSettings();
        if (!Live.sameLang) Live.setOrigVolume(State.settings.origVol / 100);
      });
      $('#room-tr-vol').addEventListener('input', (e) => {
        State.settings.trVol = Number(e.target.value); saveSettings();
        Live.translator && Live.translator.setVolume(State.settings.trVol / 100);
      });
      $('#btn-commit').addEventListener('click', () => Speech.commit());
      $('#btn-keyboard').addEventListener('click', () => {
        const f = $('#form-text');
        f.hidden = !f.hidden;
        if (!f.hidden) $('#input-text').focus();
      });
      $('#form-text').addEventListener('submit', (e) => {
        e.preventDefault();
        const v = $('#input-text').value.trim();
        if (!v) return;
        $('#input-text').value = '';
        this.send(v);
      });
      $('#btn-leave').addEventListener('click', () => { if (confirm('会話を終了して退出しますか？')) this.leave(true); });
      $('#btn-room-share').addEventListener('click', () => this.share());
      $$('[data-share]').forEach((b) => b.addEventListener('click', () => {
        const { text, url } = this.inviteInfo();
        Share.do(b.dataset.share, text, url);
      }));
    },

    inviteInfo() {
      const r = State.room;
      const url = `${location.origin}${location.pathname}?room=${encodeURIComponent(r?.code || '')}`;
      const text = `せかいザツダンの招待ルームで話そう！${themeOf(r?.theme).icon}${themeOf(r?.theme).label}　招待コード: ${r?.code}`;
      return { text, url };
    },

    share() {
      if (State.room?.private && State.room.code) {
        const { text, url } = this.inviteInfo();
        Share.openModal('📤 招待ルームを共有', '公開許可リストに入っている家族・友だちだけが参加できます。', text, url);
      } else {
        Share.openModal('📤 アプリを共有', 'ランダム雑談ルームは共有できません。アプリの紹介リンクを送れます。', Share.appText(), Share.appUrl());
      }
    },

    async createPrivate() {
      try {
        const r = await Api.call('createPrivateRoom', { theme: State.theme || 'free' }, { loading: '招待ルームを作成中…' });
        this.enter(r.room);
        if (State.user.visibility === 'private') {
          UI.toast('ヒント：公開範囲を「許可リスト」にすると、友だちのホーム画面に「参加」ボタンが表示されます', 'warn', 7000);
        }
      } catch (e) { UI.toast(e.message, 'ng'); }
    },

    async joinPrivate(code) {
      try {
        const r = await Api.call('joinPrivateRoom', { code }, { loading: '招待ルームに参加中…' });
        if (r.room.partner) await Earth.playConnect(r.room.partner);
        this.enter(r.room);
      } catch (e) { UI.toast(e.message, 'ng', 6000); }
    },

    enter(room) {
      State.room = room;
      State.since = 0;
      this.mySeqs = new Set();
      $('#chat').innerHTML = '';
      Speech.reset();
      this.renderHead(room);
      this.sys(room.partner
        ? `${countryOf(room.partner.country).flag} ${room.partner.name} さんとつながりました。相手の言語: ${langOf(room.partner.lang).label}`
        : '招待ルームを作成しました。家族・友だちの参加を待っています…');
      UI.show('room');
      $('#tts-status').textContent = State.settings.autoPlay ? '🔊 自動読み上げ' : '🔇 読み上げOFF';
      Live.reset();
      this.poll();
      if (room.partner) Live.begin();
    },

    renderHead(room) {
      const p = room.partner;
      $('#partner-flag').textContent = p ? countryOf(p.country).flag : '⏳';
      $('#partner-name').textContent = p ? p.name : '参加を待っています…';
      $('#partner-meta').innerHTML = p
        ? `${esc(countryOf(p.country).name)} ・ ${esc(langOf(p.lang).label)} ・ <span class="odot ${p.online ? 'on' : ''}" style="display:inline-block"></span> ${p.online ? 'オンライン' : '応答なし'}`
        : '招待コードを共有してください';
      $('#room-theme').textContent = `${themeOf(room.theme).icon} ${themeOf(room.theme).label}`;
      $('#invite-panel').hidden = !(room.private && !p);
      $('#room-code-text').textContent = room.code || '';
    },

    async poll() {
      const my = ++this.pollToken;
      while (State.room && my === this.pollToken) {
        try {
          const r = await Api.call('pollRoom', { roomId: State.room.id, since: State.since, sigSince: Live.sigSince });
          if (!State.room || my !== this.pollToken) return;
          const hadPartner = !!State.room.partner;
          State.room = Object.assign(State.room, r.room);
          this.renderHead(State.room);
          if (!hadPartner && r.room.partner) {
            this.sys(`${countryOf(r.room.partner.country).flag} ${r.room.partner.name} さんが参加しました！`);
            Live.begin();
          }
          if (r.signals && r.signals.length) await Live.handleSignals(r.signals);
          r.messages.forEach((m) => this.receive(m));
          if (r.room.status === 'closed') {
            this.sys(r.room.closedByPartner ? '相手が退出しました。' : '会話は終了しました。');
            this.endLocal();
            setTimeout(() => { if (!State.room) { UI.show('home'); Home.render(); } }, 2500);
            return;
          }
        } catch (e) {
          if (e.code === 'auth_required' || e.code === 'room_not_found') { this.endLocal(); UI.show('home'); return; }
        }
        await sleep(CFG.POLL_ROOM_MS);
      }
    },

    receive(m) {
      if (m.seq <= State.since) return;
      State.since = m.seq;
      if (m.kind === 'caption') {
        if (m.postedBy === State.user.id) return; // 自分の画面には Live 字幕として表示済み
        if (m.from === State.user.id) {
          const mineEl = this.bubble('me');
          mineEl.innerHTML = `
            <div class="main">${esc(m.text || '（発言）')}</div>
            ${m.translated ? `<div class="sub">相手に届いた言葉（${esc(langOf(m.tgt).label)}）: ${esc(m.translated)}</div>` : ''}
            <div class="meta">${this.time(m.ts)} ⚡ Live通訳</div>`;
          this.scroll();
        }
        return;
      }
      const mine = m.from === State.user.id;
      if (mine) {
        if (this.mySeqs.has(m.seq)) return;
        this.mySeqs.add(m.seq);
        const pending = $(`.msg.me.pending[data-text="${CSS.escape(m.text)}"]`);
        if (pending) { this.fillMine(pending, m); return; }
        const el = this.bubble('me');
        this.fillMine(el, m);
        return;
      }
      const el = this.bubble('them');
      el.innerHTML = `
        <div class="main">${esc(m.translated)}</div>
        ${m.src !== m.tgt ? `<div class="sub">原文（${esc(langOf(m.src).label)}）: ${esc(m.text)}</div>` : ''}
        <div class="meta">${this.time(m.ts)} <button class="replay" title="もう一度聞く">🔁 再生</button></div>`;
      $('.replay', el).addEventListener('click', () => Tts.enqueue(m.translated, m.tgt, el));
      this.scroll();
      if (State.settings.autoPlay) Tts.enqueue(m.translated, m.tgt, el);
    },

    fillMine(el, m) {
      el.classList.remove('pending');
      el.innerHTML = `
        <div class="main">${esc(m.text)}</div>
        ${m.src !== m.tgt ? `<div class="sub">相手に届いた言葉（${esc(langOf(m.tgt).label)}）: ${esc(m.translated)}</div>` : ''}
        <div class="meta">${this.time(m.ts)} ✓ 送信済み</div>`;
      this.scroll();
    },

    async send(text) {
      if (!State.room) return;
      if (!State.room.partner) return UI.toast('相手が参加するまでお待ちください', 'warn');
      const el = this.bubble('me');
      el.classList.add('pending');
      el.dataset.text = text;
      el.innerHTML = `<div class="main">${esc(text)}</div><div class="meta">翻訳して送信中…</div>`;
      this.scroll();
      try {
        const r = await Api.call('sendMessage', {
          roomId: State.room.id, text,
          model: Gemini.pickModel(text), thinking: State.settings.thinking
        });
        this.mySeqs.add(r.message.seq);
        this.fillMine(el, r.message);
      } catch (e) {
        el.classList.remove('pending');
        el.querySelector('.meta').innerHTML = `⚠️ 送信失敗: ${esc(e.message)} <button class="replay">再送</button>`;
        el.querySelector('.replay').addEventListener('click', () => { el.remove(); this.send(text); });
      }
    },

    bubble(who) {
      const el = document.createElement('div');
      el.className = 'msg ' + who;
      $('#chat').appendChild(el);
      return el;
    },
    sys(text) {
      const el = document.createElement('div');
      el.className = 'sys';
      el.textContent = text;
      $('#chat').appendChild(el);
      this.scroll();
    },
    scroll() { const c = $('#chat'); c.scrollTop = c.scrollHeight; },
    time(ts) { return new Date(ts).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }); },

    async leave(goHome) {
      const room = State.room;
      this.endLocal();
      if (room) { try { await Api.call('leaveRoom', { roomId: room.id }); } catch { /* noop */ } }
      if (goHome) { UI.show('home'); Home.render(); Friends.load(); }
    },

    endLocal() {
      State.room = null;
      this.pollToken++;
      Live.reset();
      Speech.reset();
      Tts.stop();
    },

    stopAll() { if (State.room) this.leave(false); }
  };

  /* =========================================================
   *  v2: Live通訳コントローラ（WebRTC + Gemini Live Translate）
   *  失敗時はリレー方式（v1）へ自動フォールバック
   * ========================================================= */
  const Live = {
    mode: 'idle',          // idle | connecting | live | relay
    rtc: null,
    translator: null,
    micStream: null,
    micSrc: null,
    duckGain: null,
    remoteStream: null,
    sigSince: 0,
    timer: null,
    starting: null,
    answered: false,
    muted: false,
    sameLang: false,
    cap: { el: null, input: '', output: '', idle: null },

    capable() {
      return !!(CFG.LIVE && CFG.LIVE.enabled && State.settings.interp === 'live' &&
        window.SZRtc && SZRtc.supported() && window.SZLiveTranslator && SZLiveTranslator.supported());
    },

    reset() {
      this.stop();
      this.mode = 'idle';
      this.sigSince = 0;
      this.answered = false;
      this.badge();
    },

    badge() {
      const b = $('#mode-badge');
      if (!b) return;
      b.className = 'mode-badge';
      if (this.mode === 'live') { b.classList.add('live'); b.textContent = this.sameLang ? '⚡ 直接通話' : '⚡ Live通訳'; }
      else if (this.mode === 'relay') { b.classList.add('relay'); b.textContent = '📝 リレー方式'; }
      else if (this.mode === 'connecting') { b.classList.add('connecting'); b.textContent = '🔄 Live通訳に接続中…'; }
      else b.textContent = '⏳ 相手を待っています';
    },

    async begin() {
      if (this.mode !== 'idle') return;
      const room = State.room;
      if (!room || !room.partner) return;
      if (!this.capable()) {
        const reason = State.settings.interp === 'relay' ? '設定でリレー方式を選択中' : 'この端末はLive通訳に未対応';
        return this.toRelay(reason, true);
      }
      this.mode = 'connecting';
      this.badge();
      this.starting = this.prepare();
      try {
        await this.starting;
      } catch (e) {
        console.warn(e);
        return this.toRelay('マイクを使用できません', true);
      }
      if (this.mode !== 'connecting' || !State.room) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (this.mode === 'connecting') this.toRelay('音声の直接接続がタイムアウトしました', true);
      }, CFG.LIVE.connectTimeoutMs);
      if (room.isOwner) {
        try {
          const sdp = await this.rtc.createOffer();
          if (this.mode === 'connecting') await this.signal('offer', sdp);
        } catch (e) {
          console.warn(e);
          this.toRelay('接続の準備に失敗しました', true);
        }
      }
    },

    async prepare() {
      Tts.unlock();
      const ctx = Tts.ctx;
      if (ctx.state === 'suspended') await ctx.resume();
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
      });
      // マイク → ダッキング用ゲイン → 送信トラック
      this.micSrc = ctx.createMediaStreamSource(this.micStream);
      this.duckGain = ctx.createGain();
      this.duckGain.gain.value = 1;
      const dest = ctx.createMediaStreamDestination();
      this.micSrc.connect(this.duckGain);
      this.duckGain.connect(dest);
      this.rtc = new SZRtc({
        iceServers: CFG.ICE_SERVERS,
        onRemoteStream: (st) => this.onRemote(st),
        onState: (st) => this.onState(st)
      });
      this.rtc.init(dest.stream);
    },

    signal(type, sdp = '', reason = '') {
      if (!State.room) return Promise.resolve();
      return Api.call('signal', { roomId: State.room.id, type, sdp, reason });
    },

    async handleSignals(list) {
      for (const sg of list) {
        if (sg.seq <= this.sigSince) continue;
        this.sigSince = sg.seq;
        try {
          if (sg.type === 'relay') {
            await this.toRelay(sg.reason ? `相手側: ${sg.reason}` : '相手がリレー方式です', false);
          } else if (sg.type === 'offer') {
            if (this.mode === 'relay') { await this.signal('relay', '', 'こちらはリレー方式で会話中'); continue; }
            if (this.mode === 'idle') this.begin();
            if (this.starting) await this.starting.catch(() => {});
            if (!this.rtc || this.mode !== 'connecting' || this.answered) continue;
            this.answered = true;
            const sdp = await this.rtc.acceptOffer(sg.sdp);
            await this.signal('answer', sdp);
          } else if (sg.type === 'answer') {
            if (this.rtc && State.room && State.room.isOwner) await this.rtc.acceptAnswer(sg.sdp);
          }
        } catch (e) {
          console.warn('signal error', e);
          await this.toRelay('接続情報の交換に失敗しました', true);
        }
      }
    },

    onRemote(stream) {
      this.remoteStream = stream;
      const a = $('#remote-audio');
      a.srcObject = stream;
      a.volume = 0;
      a.play().catch(() => {});
    },

    onState(st) {
      if (st === 'connected' && this.mode === 'connecting') this.goLive();
      if ((st === 'failed' || st === 'closed') && (this.mode === 'connecting' || this.mode === 'live')) {
        this.toRelay('音声の直接接続が切れました', true);
      }
    },

    async goLive() {
      clearTimeout(this.timer);
      this.mode = 'live';
      Speech.reset();
      document.body.classList.add('live-mode');
      $('#live-controls').hidden = false;
      $('#room-orig-vol').value = State.settings.origVol;
      $('#room-tr-vol').value = State.settings.trVol;
      this.setMuted(false);
      for (let i = 0; i < 20 && !this.remoteStream; i++) await sleep(100);
      this.sameLang = State.room && State.room.partner && State.room.partner.lang === State.user.lang;
      this.badge();
      if (this.sameLang) {
        this.setOrigVolume(1);
        $('#speech-status').textContent = '⚡ 直接通話中（同じ言語のため通訳なし）';
        Room.sys('同じ言語なので、通訳なしで直接お話しできます 🎧');
        return;
      }
      this.setOrigVolume(State.settings.origVol / 100);
      this.translator = new SZLiveTranslator({
        ctx: Tts.ctx,
        wsUrls: CFG.LIVE.wsUrls,
        getToken: (fallback) => Api.call('liveToken', { fallback, targetLang: State.user.lang }),
        onInput: (t) => this.caption('input', t),
        onOutput: (t) => this.caption('output', t),
        onTurn: () => this.flushCaption(),
        onPlaying: (on) => this.duck(on),
        onStatus: (t) => { if (this.mode === 'live') $('#speech-status').textContent = t; },
        onFail: (msg) => this.toRelay(msg, true)
      });
      this.translator.setVolume(State.settings.trVol / 100);
      try {
        await this.translator.start(this.remoteStream);
        if (this.mode === 'live') Room.sys('⚡ Live通訳を開始しました。ふつうに話すだけでOK（イヤホン推奨）');
      } catch (e) {
        console.warn(e);
        this.toRelay('Live通訳を開始できませんでした', true);
      }
    },

    caption(kind, text) {
      if (this.mode !== 'live') return;
      const c = this.cap;
      if (!c.el) {
        c.el = Room.bubble('them');
        c.el.classList.add('live-now');
        c.input = '';
        c.output = '';
      }
      c[kind] += text;
      c.el.innerHTML = `
        <div class="main">${esc(c.output || '…')}</div>
        ${c.input ? `<div class="sub">原文（${esc(langOf(State.room?.partner?.lang).label)}）: ${esc(c.input)}</div>` : ''}
        <div class="meta">通訳中</div>`;
      $('#live-text').innerHTML = `🗣️ ${esc(c.output || c.input)}`;
      Room.scroll();
      clearTimeout(c.idle);
      c.idle = setTimeout(() => this.flushCaption(), CFG.LIVE.captionIdleMs);
    },

    flushCaption() {
      const c = this.cap;
      clearTimeout(c.idle);
      if (!c.el) return;
      const el = c.el;
      const input = c.input.trim();
      const output = c.output.trim();
      c.el = null;
      c.input = '';
      c.output = '';
      el.classList.remove('live-now');
      const meta = el.querySelector('.meta');
      if (meta) meta.textContent = `${Room.time(Date.now())} ⚡ Live通訳`;
      if ((input || output) && State.room) {
        Api.call('postCaption', { roomId: State.room.id, text: input, translated: output }).catch(() => {});
      }
    },

    /** 通訳音声の再生中は自分のマイク送信を下げ、通訳音声が相手に回り込むのを防ぐ */
    duck(on) {
      if (!this.duckGain || State.settings.headphones || this.muted) return;
      const ctx = Tts.ctx;
      this.duckGain.gain.setTargetAtTime(on ? 0.12 : 1, ctx.currentTime, 0.06);
    },

    setOrigVolume(v) {
      const a = $('#remote-audio');
      a.volume = Math.max(0, Math.min(1, v));
    },

    toggleMute() { this.setMuted(!this.muted); },

    setMuted(m) {
      this.muted = m;
      if (this.micStream) this.micStream.getAudioTracks().forEach((t) => (t.enabled = !m));
      const btn = $('#btn-mic');
      btn.classList.toggle('on', !m && this.mode === 'live');
      btn.classList.toggle('muted', m);
      btn.setAttribute('aria-pressed', String(!m));
      if (this.mode === 'live') {
        $('#live-text').innerHTML = m
          ? '<span class="placeholder">🔇 ミュート中（🎙️で解除）</span>'
          : '<span class="placeholder">⚡ ふつうに話してください。相手には約2秒で相手の言語の声で届きます。</span>';
      }
    },

    async toRelay(reason, notify) {
      if (this.mode === 'relay') return;
      this.stop();
      this.mode = 'relay';
      this.badge();
      if (!State.room) return;
      if (notify) this.signal('relay', '', reason).catch(() => {});
      Room.sys(`📝 リレー方式で会話します（${reason}）`);
      if (State.room.partner) Speech.setOn(true);
    },

    stop() {
      clearTimeout(this.timer);
      this.flushCaption();
      try { this.translator && this.translator.stop(); } catch { /* noop */ }
      this.translator = null;
      try { this.rtc && this.rtc.close(); } catch { /* noop */ }
      this.rtc = null;
      try { this.micSrc && this.micSrc.disconnect(); } catch { /* noop */ }
      try { this.duckGain && this.duckGain.disconnect(); } catch { /* noop */ }
      if (this.micStream) this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
      this.micSrc = null;
      this.duckGain = null;
      this.remoteStream = null;
      this.starting = null;
      this.sameLang = false;
      const a = $('#remote-audio');
      if (a) { a.pause(); a.srcObject = null; }
      document.body.classList.remove('live-mode');
      const lc = $('#live-controls');
      if (lc) lc.hidden = true;
      const btn = $('#btn-mic');
      if (btn) btn.classList.remove('muted');
      this.muted = false;
    }
  };

  /* =========================================================
   *  公開範囲・公開許可リスト
   * ========================================================= */
  const Allow = {
    list: [],
    init() {
      $$('input[name=visibility]').forEach((r) => r.addEventListener('change', () => this.setVisibility(r.value)));
      $('#form-search').addEventListener('submit', (e) => { e.preventDefault(); this.search(); });
      $('#btn-allow-all-on').addEventListener('click', () => this.bulk(true));
      $('#btn-allow-all-off').addEventListener('click', () => this.bulk(false));
    },
    async load() {
      const v = State.user?.visibility || 'private';
      $$('input[name=visibility]').forEach((r) => (r.checked = r.value === v));
      try {
        const r = await Api.call('listAllow');
        this.list = r.list;
        this.render();
      } catch (e) { UI.toast(e.message, 'ng'); }
    },
    render() {
      const ul = $('#allow-list');
      if (!this.list.length) {
        ul.innerHTML = '<li class="muted small">まだ登録されていません。上の検索から家族・友だちを追加しましょう。</li>';
        return;
      }
      ul.innerHTML = this.list.map((m) => `
        <li data-id="${esc(m.id)}">
          <span class="odot ${m.online ? 'on' : ''}" title="${m.online ? 'オンライン' : ''}"></span>
          <span class="name">${countryOf(m.country).flag} ${esc(m.username)}</span>
          <span class="tag ${m.enabled ? 'on' : ''}">${m.enabled ? '公開' : '非公開'}</span>
          <input type="checkbox" class="switch" ${m.enabled ? 'checked' : ''} aria-label="${esc(m.username)} に公開">
          <button class="icon-btn" data-del title="リストから削除">🗑️</button>
        </li>`).join('');
      $$('li[data-id]', ul).forEach((li) => {
        const id = li.dataset.id;
        $('.switch', li).addEventListener('change', (e) => this.toggle(id, e.target.checked));
        $('[data-del]', li).addEventListener('click', () => this.remove(id));
      });
    },
    async setVisibility(v) {
      try {
        const r = await Api.call('updateProfile', { visibility: v });
        Auth.setUser(r.user);
        UI.toast({ private: '非公開にしました', allowlist: '許可リストの会員だけに公開しました', public: '全体公開にしました' }[v], 'ok');
      } catch (e) { UI.toast(e.message, 'ng'); this.load(); }
    },
    async search() {
      const q = $('#input-search').value.trim();
      if (q.length < 2) return UI.toast('2文字以上で検索してください', 'warn');
      try {
        const r = await Api.call('searchMembers', { q });
        const ul = $('#search-results');
        ul.innerHTML = r.members.length ? r.members.map((m) => `
          <li><span class="name">${countryOf(m.country).flag} ${esc(m.username)}</span>
          ${m.added ? '<span class="tag on">追加済み</span>' : `<button class="btn small primary" data-add="${esc(m.id)}">＋ 追加</button>`}</li>`).join('')
          : '<li class="muted small">見つかりませんでした</li>';
        $$('[data-add]', ul).forEach((b) => b.addEventListener('click', async () => {
          try {
            await Api.call('addAllow', { targetId: b.dataset.add });
            b.outerHTML = '<span class="tag on">追加済み</span>';
            UI.toast('許可リストに追加しました（公開）', 'ok');
            if (State.user.visibility === 'private') UI.toast('公開範囲が「非公開」のままです。「許可リストの会員だけに公開」にすると相手に表示されます', 'warn', 7000);
            this.load();
          } catch (e) { UI.toast(e.message, 'ng'); }
        }));
      } catch (e) { UI.toast(e.message, 'ng'); }
    },
    async toggle(id, enabled) {
      const m = this.list.find((x) => x.id === id);
      try {
        await Api.call('toggleAllow', { targetId: id, enabled });
        if (m) m.enabled = enabled;
        this.render();
      } catch (e) { UI.toast(e.message, 'ng'); this.render(); }
    },
    async remove(id) {
      if (!confirm('この会員をリストから削除しますか？')) return;
      try {
        await Api.call('removeAllow', { targetId: id });
        this.list = this.list.filter((x) => x.id !== id);
        this.render();
        UI.toast('削除しました', 'ok');
      } catch (e) { UI.toast(e.message, 'ng'); }
    },
    async bulk(enabled) {
      const targets = this.list.filter((m) => m.enabled !== enabled);
      if (!targets.length) return;
      UI.loading(true, '更新中…');
      try {
        for (const m of targets) { await Api.call('toggleAllow', { targetId: m.id, enabled }); m.enabled = enabled; }
        this.render();
        UI.toast(enabled ? 'すべて公開にしました' : 'すべて非公開にしました', 'ok');
      } catch (e) { UI.toast(e.message, 'ng'); }
      UI.loading(false);
    }
  };

  /* =========================================================
   *  共有（LINE / クリップボード / Web Share API）
   * ========================================================= */
  const Share = {
    modalPayload: null,
    init() {
      $('#btn-share-app').addEventListener('click', () => {
        UI.closeDropdown();
        this.openModal('📤 アプリを友だちに紹介', '登録後にユーザー名を教えてもらい、公開許可リストに追加しましょう。', this.appText(), this.appUrl());
      });
      $$('[data-share-app]').forEach((b) => b.addEventListener('click', () => this.do(b.dataset.shareApp, this.appText(), this.appUrl())));
      $$('[data-share-modal]').forEach((b) => b.addEventListener('click', () => {
        const p = this.modalPayload;
        if (p) this.do(b.dataset.shareModal, p.text, p.url);
      }));
    },
    appUrl() { return `${location.origin}${location.pathname}`; },
    appText() { return 'テーマを選ぶだけで世界の誰かと母国語のまま音声雑談！「せかいザツダン」'; },
    openModal(title, desc, text, url) {
      this.modalPayload = { text, url };
      $('#share-title').textContent = title;
      $('#share-desc').textContent = desc;
      $('#share-url').value = url;
      UI.open('modal-share');
    },
    lineUrl(text, url) { return 'https://line.me/R/msg/text/?' + encodeURIComponent(`${text}\n${url}`); },
    async do(kind, text, url) {
      if (kind === 'line') {
        window.open(this.lineUrl(text, url), '_blank', 'noopener');
      } else if (kind === 'copy') {
        this.copy(`${text}\n${url}`, 'リンクをコピーしました');
      } else if (kind === 'native') {
        if (navigator.share) {
          try { await navigator.share({ title: 'せかいザツダン', text, url }); } catch { /* キャンセル */ }
        } else {
          this.copy(`${text}\n${url}`, 'この端末は共有に未対応のため、リンクをコピーしました');
        }
      }
    },
    async copy(str, msg) {
      try {
        await navigator.clipboard.writeText(str);
      } catch {
        const ta = document.createElement('textarea');
        ta.value = str;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      UI.toast(msg || 'コピーしました', 'ok');
    }
  };

  /* =========================================================
   *  設定
   * ========================================================= */
  const Settings = {
    init() {
      $('#btn-settings').addEventListener('click', () => this.open());
      $('#key-chip').addEventListener('click', () => this.open());
      $('#btn-save-gas').addEventListener('click', () => this.saveGas());
      $('#btn-test-gas').addEventListener('click', () => this.testGas());
      $('#set-autosend').addEventListener('change', (e) => { State.settings.autoSend = e.target.checked; saveSettings(); });
      $('#set-autoplay').addEventListener('change', (e) => {
        State.settings.autoPlay = e.target.checked; saveSettings();
        $('#tts-status').textContent = e.target.checked ? '🔊 自動読み上げ' : '🔇 読み上げOFF';
      });
      $('#set-silence').addEventListener('input', (e) => {
        State.settings.silenceSec = Number(e.target.value);
        $('#silence-val').textContent = e.target.value;
        saveSettings();
      });
      $('#set-voice').addEventListener('change', (e) => { State.settings.voice = e.target.value; saveSettings(); });
      $('#set-headphones').addEventListener('change', (e) => { State.settings.headphones = e.target.checked; saveSettings(); if (e.target.checked) Live.duck(false); });
      $('#set-orig-vol').addEventListener('input', (e) => {
        State.settings.origVol = Number(e.target.value);
        $('#orig-vol-val').textContent = e.target.value;
        saveSettings();
        if (Live.mode === 'live' && !Live.sameLang) Live.setOrigVolume(State.settings.origVol / 100);
      });
      $('#set-lang').addEventListener('change', (e) => this.saveProfile({ lang: e.target.value }));
      $('#set-country').addEventListener('change', (e) => this.saveProfile({ country: e.target.value }));
      $('#btn-save-keys').addEventListener('click', () => this.saveKeys());
      $('#btn-test-keys').addEventListener('click', () => this.testKeys());
      $('#btn-reset-guide').addEventListener('click', () => { LS.del('sz_guide_seen'); UI.close('modal-settings'); Guide.open(); });
    },

    open() {
      $('#set-gas-url').value = Api.url();
      $('#set-autosend').checked = State.settings.autoSend;
      $('#set-autoplay').checked = State.settings.autoPlay;
      $('#set-silence').value = State.settings.silenceSec;
      $('#silence-val').textContent = State.settings.silenceSec;
      $('#set-voice').value = State.settings.voice;
      $('#set-headphones').checked = State.settings.headphones;
      $('#set-orig-vol').value = State.settings.origVol;
      $('#orig-vol-val').textContent = State.settings.origVol;
      this.renderInterp();
      const loggedIn = !!State.user;
      $('#set-lang').disabled = !loggedIn;
      $('#set-country').disabled = !loggedIn;
      if (loggedIn) { $('#set-lang').value = State.user.lang; $('#set-country').value = State.user.country || 'ZZ'; }
      this.renderModes();
      this.renderKeySlots();
      if (loggedIn) this.loadKeyStatus();
      UI.open('modal-settings');
    },

    renderInterp() {
      $$('[data-interp]').forEach((b) => {
        b.classList.toggle('active', b.dataset.interp === State.settings.interp);
        b.onclick = () => {
          State.settings.interp = b.dataset.interp;
          saveSettings();
          this.renderInterp();
          UI.toast(b.dataset.interp === 'live' ? '次の会話から Live通訳を使います' : '次の会話からリレー方式を使います', 'ok');
        };
      });
    },

    renderModes() {
      $('#mode-cards').innerHTML = CFG.GEMINI_MODES.map((m) => `
        <button class="mode-card ${m.id === State.settings.mode ? 'active' : ''}" data-mode="${m.id}">
          <strong>${esc(m.label)}${m.isNew ? '<span class="new-badge">New</span>' : ''}</strong>
          <span class="mm">${esc(m.modelName)}</span><br><small>${esc(m.desc)}</small>
        </button>`).join('');
      $$('[data-mode]').forEach((b) => b.addEventListener('click', () => {
        State.settings.mode = b.dataset.mode; saveSettings(); this.renderModes(); Home.renderMode();
      }));
      $('#thinking-seg').innerHTML = CFG.THINKING_LEVELS.map((t) =>
        `<button class="${t.id === State.settings.thinking ? 'active' : ''}" data-think="${t.id}">${esc(t.label)}<small>${esc(t.desc)}</small></button>`).join('');
      $$('[data-think]').forEach((b) => b.addEventListener('click', () => {
        State.settings.thinking = b.dataset.think; saveSettings(); this.renderModes(); Home.renderMode();
      }));
      $('#model-overrides').innerHTML = CFG.GEMINI_MODES.filter((m) => m.id !== 'auto').map((m) => `
        <div class="model-row"><span>${esc(m.modelName)}</span>
          <input type="text" data-model-id="${m.id}" value="${esc(State.settings.models[m.id] || '')}" placeholder="${esc(m.model)}"></div>`).join('');
      $$('[data-model-id]').forEach((i) => i.addEventListener('change', () => {
        const v = i.value.trim();
        if (v) State.settings.models[i.dataset.modelId] = v; else delete State.settings.models[i.dataset.modelId];
        saveSettings();
        UI.toast('モデルIDを保存しました', 'ok');
      }));
    },

    async saveGas() {
      const v = $('#set-gas-url').value.trim();
      if (v && !/^https:\/\/script\.google(usercontent)?\.com\/.+/.test(v)) return UI.toast('GAS ウェブアプリの URL（https://script.google.com/…/exec）を入力してください', 'ng');
      if (v) LS.set('sz_gas_url', v); else LS.del('sz_gas_url');
      UI.toast(v ? 'GAS URL を保存しました' : '画面での設定を削除し、config.js の値に戻しました', 'ok');
      if (!State.token) UI.show('auth');
    },

    async testGas() {
      const v = $('#set-gas-url').value.trim() || Api.url();
      if (!v) return UI.toast('URL を入力してください', 'warn');
      try {
        UI.loading(true, '接続テスト中…');
        const r = await Api.ping(v);
        $('#server-version').textContent = r.version || '—';
        UI.toast(`接続成功 ✅ サーバー ${r.version}`, 'ok');
      } catch {
        UI.toast('接続できませんでした。URL とデプロイ設定（アクセス: 全員）を確認してください', 'ng', 6000);
      } finally { UI.loading(false); }
    },

    async saveProfile(patch) {
      try {
        const r = await Api.call('updateProfile', patch);
        Auth.setUser(r.user);
        UI.toast('プロフィールを更新しました', 'ok');
      } catch (e) { UI.toast(e.message, 'ng'); }
    },

    async loadKeyStatus() {
      if (!State.token) return;
      try {
        const r = await Api.call('keyStatus');
        State.keyStatus = r;
        $('#admin-keys').hidden = !r.isAdmin;
        UI.setKeyStatus(r.activeIndex);
      } catch { /* noop */ }
    },

    renderKeySlots() {
      const ks = State.keyStatus;
      const el = $('#key-slots');
      if (!el) return;
      if (!ks) { el.innerHTML = '<p class="muted small">ログインすると状態が表示されます。</p>'; return; }
      el.innerHTML = [1, 2, 3].map((i) => {
        const set = ks.slots[i - 1];
        const active = ks.activeIndex === i;
        return `<div class="key-slot ${set ? 'set' : ''} ${active ? 'active' : ''}">
          <b>第${i}優先</b>${set ? (active ? '🟢 稼働中' : '⚪ 待機') : '— 未登録'}</div>`;
      }).join('');
    },

    async saveKeys() {
      const clear = $('#key-clear').checked;
      const keys = [1, 2, 3].map((i) => {
        const v = $('#key-' + i).value.trim();
        if (v) return v;
        return clear ? '' : null;
      });
      try {
        const r = await Api.call('saveApiKeys', { keys }, { loading: '保存中…' });
        State.keyStatus = r;
        [1, 2, 3].forEach((i) => ($('#key-' + i).value = ''));
        $('#key-clear').checked = false;
        this.renderKeySlots();
        UI.toast('APIキーを保存しました', 'ok');
      } catch (e) { UI.toast(e.message, 'ng'); }
    },

    async testKeys() {
      try {
        const r = await Api.call('testApiKeys', {}, { loading: 'テスト中…' });
        const label = { ok: '✅ 正常', quota: '⚠️ クォータ超過(429)', error: '❌ エラー', empty: '— 未登録', network: '❌ 通信エラー' };
        $('#key-test').innerHTML = r.results.map((x) => `<li>第${x.index}優先: ${label[x.status]}${x.code ? `（HTTP ${x.code}）` : ''}</li>`).join('');
      } catch (e) { UI.toast(e.message, 'ng'); }
    }
  };

  /* =========================================================
   *  使い方ガイド
   * ========================================================= */
  const Guide = {
    step: 1,
    total: 4,
    init() {
      $('#btn-guide').addEventListener('click', () => this.open());
      $('#btn-guide-footer').addEventListener('click', () => this.open());
      $('#g-prev').addEventListener('click', () => this.go(this.step - 1));
      $('#g-next').addEventListener('click', () => {
        if (this.step >= this.total) { UI.close('modal-guide'); LS.set('sz_guide_seen', true); }
        else this.go(this.step + 1);
      });
      $('#g-dots').innerHTML = Array.from({ length: this.total }, (_, i) => `<span data-dot="${i + 1}"></span>`).join('');
      $$('[data-dot]').forEach((d) => d.addEventListener('click', () => this.go(Number(d.dataset.dot))));
      $('#modal-guide').addEventListener('click', (e) => {
        if (e.target.id === 'modal-guide' || e.target.closest('[data-close]')) LS.set('sz_guide_seen', true);
      });
    },
    open() { this.go(1); UI.open('modal-guide'); },
    go(n) {
      this.step = Math.max(1, Math.min(this.total, n));
      $$('.g-step').forEach((s) => s.classList.toggle('active', Number(s.dataset.step) === this.step));
      $$('[data-dot]').forEach((d) => d.classList.toggle('active', Number(d.dataset.dot) === this.step));
      $('#g-prev').disabled = this.step === 1;
      $('#g-next').textContent = this.step === this.total ? 'はじめる 🚀' : '次へ →';
    }
  };

  document.addEventListener('DOMContentLoaded', () => App.boot());
})();
