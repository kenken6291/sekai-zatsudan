/**
 * せかいザツダン v2 - リアルタイム音声通訳エンジン
 *  - SZRtc            : WebRTC で相手と生の音声を直接やり取り（シグナリングは GAS 経由）
 *  - SZLiveTranslator : 相手の声を Gemini Live Translate にストリーミングし、自分の言語の声で再生
 * Version: v2.0.0
 */
(() => {
  'use strict';

  /* 16kHz / 16bit / mono PCM へダウンサンプリングし 100ms ごとに送る AudioWorklet */
  const WORKLET_SRC = `
    class SzPcmDown extends AudioWorkletProcessor {
      constructor() {
        super();
        this.ratio = sampleRate / 16000;
        this.buf = new Int16Array(1600);
        this.n = 0; this.pos = 0; this.acc = 0; this.cnt = 0;
      }
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (!ch) return true;
        for (let i = 0; i < ch.length; i++) {
          this.acc += ch[i]; this.cnt++; this.pos++;
          if (this.pos >= this.ratio) {
            this.pos -= this.ratio;
            let v = this.acc / this.cnt; this.acc = 0; this.cnt = 0;
            v = v < -1 ? -1 : v > 1 ? 1 : v;
            this.buf[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
            if (this.n >= 1600) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
          }
        }
        return true;
      }
    }
    registerProcessor('sz-pcm-down', SzPcmDown);`;

  const workletLoaded = new WeakMap();
  async function ensureWorklet(ctx) {
    if (workletLoaded.get(ctx)) return;
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    workletLoaded.set(ctx, true);
  }

  function int16ToBase64(int16) {
    const bytes = new Uint8Array(int16.buffer);
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return btoa(bin);
  }

  function base64ToFloat32(b64) {
    const bin = atob(b64);
    const len = Math.floor(bin.length / 2);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
      if (v >= 0x8000) v -= 0x10000;
      out[i] = v / 32768;
    }
    return out;
  }

  /* =========================================================
   *  WebRTC（P2P 音声）
   * ========================================================= */
  class SZRtc {
    constructor({ iceServers, onRemoteStream, onState }) {
      this.iceServers = iceServers;
      this.onRemoteStream = onRemoteStream;
      this.onState = onState;
      this.pc = null;
    }

    static supported() {
      return !!(window.RTCPeerConnection && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    }

    init(localStream) {
      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      this.pc = pc;
      localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
      pc.ontrack = (e) => {
        const stream = e.streams && e.streams[0] ? e.streams[0] : new MediaStream([e.track]);
        this.onRemoteStream(stream);
      };
      pc.onconnectionstatechange = () => this.onState(pc.connectionState);
      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed') this.onState('failed');
      };
    }

    async createOffer() {
      const offer = await this.pc.createOffer({ offerToReceiveAudio: true });
      await this.pc.setLocalDescription(offer);
      await this.waitGathering();
      return this.pc.localDescription.sdp;
    }

    async acceptOffer(sdp) {
      await this.pc.setRemoteDescription({ type: 'offer', sdp });
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      await this.waitGathering();
      return this.pc.localDescription.sdp;
    }

    async acceptAnswer(sdp) {
      if (this.pc.signalingState !== 'have-local-offer') return;
      await this.pc.setRemoteDescription({ type: 'answer', sdp });
    }

    /** trickle ICE を使わず、候補を集め終えた SDP を 1 回で送る（GAS のポーリング往復を減らす） */
    waitGathering() {
      const pc = this.pc;
      return new Promise((resolve) => {
        if (pc.iceGatheringState === 'complete') return resolve();
        const timer = setTimeout(done, 3500);
        function done() { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); }
        function check() { if (pc.iceGatheringState === 'complete') done(); }
        pc.addEventListener('icegatheringstatechange', check);
      });
    }

    close() {
      try { this.pc && this.pc.close(); } catch { /* noop */ }
      this.pc = null;
    }
  }

  /* =========================================================
   *  Gemini Live Translate（相手の声 → 自分の言語の声）
   * ========================================================= */
  class SZLiveTranslator {
    /**
     * @param {object} o
     *  ctx         : AudioContext
     *  getToken    : async (fallback:boolean) => ({ token, model })
     *  wsUrls      : 接続先テンプレート配列（{TOKEN} を置換）
     *  onInput     : 相手の原文（逐次）
     *  onOutput    : 訳文（逐次）
     *  onTurn      : 1 発話の区切り
     *  onPlaying   : 訳音声の再生中フラグ
     *  onStatus    : 状態テキスト
     *  onFail      : 復旧不能
     */
    constructor(o) {
      Object.assign(this, o);
      this.ws = null;
      this.ready = false;
      this.stopped = false;
      this.nextTime = 0;
      this.retries = 0;
      this.useFallbackModel = false;
      this.outGain = this.ctx.createGain();
      this.outGain.gain.value = 1;
      this.outGain.connect(this.ctx.destination);
      this.sources = new Set();
      this.playCheck = null;
      this.isPlaying = false;
    }

    static supported() {
      return !!(window.WebSocket && window.AudioWorkletNode);
    }

    async start(remoteStream) {
      await ensureWorklet(this.ctx);
      this.src = this.ctx.createMediaStreamSource(remoteStream);
      this.node = new AudioWorkletNode(this.ctx, 'sz-pcm-down');
      this.sink = this.ctx.createGain();
      this.sink.gain.value = 0;
      this.src.connect(this.node);
      this.node.connect(this.sink);
      this.sink.connect(this.ctx.destination);
      this.node.port.onmessage = (e) => this.sendPcm(e.data);
      await this.connect();
    }

    async connect() {
      if (this.stopped) return;
      this.ready = false;
      // モデル（本命 → 予備）× 接続先 × セットアップ形式 を順に試す
      const modelOrder = this.useFallbackModel ? [true] : [false, true];
      let lastErr = '';
      for (const fb of modelOrder) {
        let tk;
        try {
          tk = await this.getToken(fb);
        } catch (e) {
          lastErr = e.message;
          if (e.code === 'all_keys_failed' || e.code === 'no_api_key') break;
          continue;
        }
        for (const tpl of this.wsUrls) {
          for (const variant of ['full', 'minimal']) {
            if (this.stopped) return;
            this.onStatus && this.onStatus('Live通訳に接続中…');
            const ok = await this.tryOpen(tpl.replace('{TOKEN}', encodeURIComponent(tk.token)), tk.model, variant);
            if (ok) {
              this.useFallbackModel = fb;
              this.retries = 0;
              this.model = tk.model;
              this.onStatus && this.onStatus('⚡ Live通訳中（' + tk.model + '）');
              return;
            }
          }
        }
        lastErr = 'Live API のセッションを開始できませんでした';
      }
      this.onFail && this.onFail(lastErr || 'Live通訳に接続できませんでした');
    }

    tryOpen(url, model, variant) {
      return new Promise((resolve) => {
        let settled = false;
        let ws;
        try { ws = new WebSocket(url); } catch { return resolve(false); }
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!ok) { try { ws.close(); } catch { /* noop */ } }
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), 8000);
        ws.onopen = () => {
          const setup = { model: 'models/' + model };
          if (variant === 'full') {
            setup.generationConfig = {
              responseModalities: ['AUDIO'],
              inputAudioTranscription: {},
              outputAudioTranscription: {}
            };
          }
          ws.send(JSON.stringify({ setup }));
        };
        ws.onmessage = async (ev) => {
          const msg = await this.parse(ev.data);
          if (!msg) return;
          if (!settled) {
            if (msg.setupComplete) {
              this.ws = ws;
              this.ready = true;
              ws.onmessage = async (e2) => { const m2 = await this.parse(e2.data); if (m2) this.handle(m2); };
              ws.onclose = (e2) => this.onClosed(e2);
              finish(true);
            } else if (msg.error) {
              finish(false);
            }
            return;
          }
        };
        ws.onerror = () => finish(false);
        ws.onclose = () => finish(false);
      });
    }

    async parse(data) {
      try {
        if (typeof data === 'string') return JSON.parse(data);
        if (data instanceof Blob) return JSON.parse(await data.text());
        if (data instanceof ArrayBuffer) return JSON.parse(new TextDecoder().decode(data));
      } catch { /* noop */ }
      return null;
    }

    handle(msg) {
      if (msg.goAway) { this.reconnect(); return; }
      const c = msg.serverContent;
      if (!c) return;
      if (c.inputTranscription && c.inputTranscription.text) this.onInput && this.onInput(c.inputTranscription.text);
      if (c.outputTranscription && c.outputTranscription.text) this.onOutput && this.onOutput(c.outputTranscription.text);
      if (c.modelTurn && c.modelTurn.parts) {
        for (const p of c.modelTurn.parts) {
          if (p.inlineData && p.inlineData.data) this.play(p.inlineData.data, p.inlineData.mimeType);
        }
      }
      if (c.turnComplete || c.generationComplete) this.onTurn && this.onTurn();
    }

    sendPcm(int16) {
      if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.ws.send(JSON.stringify({
        realtimeInput: { audio: { data: int16ToBase64(int16), mimeType: 'audio/pcm;rate=16000' } }
      }));
    }

    play(b64, mime) {
      const rate = Number((/rate=(\d+)/.exec(mime || '') || [])[1] || 24000);
      const pcm = base64ToFloat32(b64);
      if (!pcm.length) return;
      const buf = this.ctx.createBuffer(1, pcm.length, rate);
      buf.getChannelData(0).set(pcm);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.outGain);
      const now = this.ctx.currentTime;
      if (this.nextTime < now + 0.03) this.nextTime = now + 0.03;
      src.start(this.nextTime);
      this.nextTime += buf.duration;
      this.sources.add(src);
      src.onended = () => this.sources.delete(src);
      this.setPlaying(true);
      clearTimeout(this.playCheck);
      this.playCheck = setTimeout(() => this.setPlaying(false), Math.max(0, (this.nextTime - this.ctx.currentTime) * 1000) + 250);
    }

    setPlaying(on) {
      if (this.isPlaying === on) return;
      this.isPlaying = on;
      this.onPlaying && this.onPlaying(on);
    }

    setVolume(v) { this.outGain.gain.value = v; }

    onClosed() {
      this.ready = false;
      this.ws = null;
      if (!this.stopped) this.reconnect();
    }

    async reconnect() {
      if (this.stopped) return;
      try { this.ws && this.ws.close(); } catch { /* noop */ }
      this.ws = null;
      this.ready = false;
      this.retries++;
      if (this.retries > 5) { this.onFail && this.onFail('Live通訳の再接続に失敗しました'); return; }
      await new Promise((r) => setTimeout(r, Math.min(4000, 500 * this.retries)));
      await this.connect();
    }

    stop() {
      this.stopped = true;
      this.ready = false;
      clearTimeout(this.playCheck);
      try { this.ws && this.ws.close(); } catch { /* noop */ }
      try { this.node && (this.node.port.onmessage = null); } catch { /* noop */ }
      try { this.src && this.src.disconnect(); } catch { /* noop */ }
      try { this.node && this.node.disconnect(); } catch { /* noop */ }
      try { this.sink && this.sink.disconnect(); } catch { /* noop */ }
      this.sources.forEach((s) => { try { s.stop(); } catch { /* noop */ } });
      this.sources.clear();
      try { this.outGain.disconnect(); } catch { /* noop */ }
      this.setPlaying(false);
    }
  }

  window.SZRtc = SZRtc;
  window.SZLiveTranslator = SZLiveTranslator;
})();
