/**
 * Cosmos Rambler Web SDK v2.1
 * Unlimited, zero-quota Google Rambler (S3Bidi) client with:
 *   1. Native S3Request[1203] InputBoxInfo:
 *        - biasingPhrases (server-side personal dictionary — 100% proper-noun accuracy)
 *        - userPreferences (server-side Gemini v3 style/formatting steering)
 *        - surroundingText / cursorText (live in-place voice editing)
 *   2. Dual-stream live partials (sub-second word-by-word preview + Gemini v3 final)
 *   3. Browser-native WebCodecs AudioEncoder + RFC 7845 Ogg/Opus muxing (zero-ffmpeg for Deno Deploy)
 *   4. Automatic 3-tier failover (Deno/Node S3Bidi -> Cloudflare Worker -> Browser SpeechRecognition)
 */
import { OggOpusMuxer } from './ogg-opus-muxer.js';

function pcmChunksToWavBlob(chunks, sampleRate = 16000) {
  let totalBytes = 0;
  for (const c of chunks) totalBytes += c.byteLength;
  const buf = new ArrayBuffer(44 + totalBytes);
  const v = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + totalBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, totalBytes, true);
  const out = new Uint8Array(buf, 44);
  let pos = 0;
  for (const c of chunks) {
    out.set(new Uint8Array(c), pos);
    pos += c.byteLength;
  }
  return new Blob([buf], { type: 'audio/wav' });
}

export class RamblerClient extends EventTarget {
  constructor(options = {}) {
    super();
    this.wsUrl = options.wsUrl || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/rambler`;
    this.fallbackHttpUrl = options.fallbackHttpUrl || 'https://your-fallback-stt.example.com';
    this.workletUrl = options.workletUrl || '/web/rambler-worklet.js';
    this.workerUrl = options.workerUrl || '/web/rambler-bg-worker.js';
    this.language = options.language || 'en-IN';
    this.extraLanguages = options.extraLanguages || [];
    this.dictionary = options.dictionary || []; // [[from, to], ...] client replacement safety-net
    this.biasingPhrases = options.biasingPhrases || []; // string[] sent natively in S3Request[1203] field 3
    this.userPreferences = options.userPreferences || []; // string[] sent natively in S3Request[1203] field 5
    this.livePartials = options.livePartials !== false;
    this.codecMode = options.codecMode || 'auto'; // 'auto' | 'ogg_opus' | 'pcm16'
    this.connectTimeoutMs = options.connectTimeoutMs || 2800;

    this.state = 'IDLE';
    this.connected = false;
    this.activeTier = 's3bidi-pcm';
    this.serverInputFormat = null;
    this.worker = null;
    this.audioCtx = null;
    this.mediaStream = null;
    this.workletNode = null;
    this.wakeLock = null;

    this.opusEncoder = null;
    this.oggMuxer = null;
    this.opusTimestampUs = 0;
    this.usingOggOpus = false;

    this.fallbackPcmChunks = [];
    this.speechRec = null;

    this.segments = [];
    this.fullText = '';
    this.lastEditedHistory = null;
    this.stats = { framesOut: 0, handshakeMs: null, s3FramesSent: 0, oggBytesOut: 0 };
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  applyDictionary(text) {
    let out = text;
    for (const [from, to] of this.dictionary) {
      if (!from) continue;
      const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\b${esc}\\b`, 'gi'), to);
    }
    return out;
  }

  _collectBiasingPhrases(extra = []) {
    const set = new Set();
    for (const p of [...(this.biasingPhrases || []), ...(extra || [])]) {
      const s = String(p || '').trim();
      if (s) set.add(s);
    }
    for (const pair of this.dictionary || []) {
      const target = Array.isArray(pair) ? pair[1] : '';
      if (target && String(target).trim()) set.add(String(target).trim());
    }
    return [...set].slice(0, 200);
  }

  async _canUseWebCodecsOpus() {
    if (this.codecMode === 'pcm16') return false;
    if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return false;
    try {
      const res = await AudioEncoder.isConfigSupported({
        codec: 'opus', sampleRate: 16000, numberOfChannels: 1, bitrate: 24000,
      });
      return Boolean(res?.supported);
    } catch {
      return false;
    }
  }

  async _initOpusPipeline() {
    this._closeOpusPipeline();
    this.oggMuxer = new OggOpusMuxer({ sampleRate: 16000, channels: 1, preSkip: 312 });
    this.opusTimestampUs = 0;
    this.opusEncoder = new AudioEncoder({
      output: (chunk) => {
        if (!this.worker || this.state !== 'LISTENING') return;
        const raw = new Uint8Array(chunk.byteLength);
        chunk.copyTo(raw);
        const samples48k = Math.max(480, Math.round((chunk.duration || 20000) * 48 / 1000));
        const page = this.oggMuxer.muxPacket(raw, BigInt(samples48k), false);
        this.stats.oggBytesOut += page.byteLength;
        const ab = page.buffer.slice(page.byteOffset, page.byteOffset + page.byteLength);
        this.worker.postMessage({ type: 'pcm', buffer: ab }, [ab]);
      },
      error: () => { this.usingOggOpus = false; },
    });
    this.opusEncoder.configure({
      codec: 'opus', sampleRate: 16000, numberOfChannels: 1, bitrate: 24000, opus: { frameDuration: 20000 },
    });
    this.usingOggOpus = true;
  }

  async _flushOpusEos() {
    if (!this.opusEncoder || !this.oggMuxer) return;
    try {
      await this.opusEncoder.flush();
      const eos = this.oggMuxer.finish();
      if (this.worker && eos.byteLength) {
        const ab = eos.buffer.slice(eos.byteOffset, eos.byteOffset + eos.byteLength);
        this.worker.postMessage({ type: 'pcm', buffer: ab }, [ab]);
      }
    } catch {}
    this._closeOpusPipeline();
  }

  _closeOpusPipeline() {
    if (this.opusEncoder) { try { this.opusEncoder.close(); } catch {} this.opusEncoder = null; }
    this.oggMuxer = null;
    this.usingOggOpus = false;
  }

  connect() {
    if (this.worker) return;
    this.worker = new Worker(this.workerUrl);
    this.worker.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === 'ws_open') {
        this.connected = true;
        this._emit('connection', { connected: true });
      } else if (m.type === 'ws_close') {
        this.connected = false;
        this._emit('connection', { connected: false });
        setTimeout(() => {
          if (this.worker) this.worker.postMessage({ type: 'connect', url: this.wsUrl });
        }, 1800);
      } else if (m.type === 'ws_msg') {
        this._handleServerMsg(m.payload);
      }
    };
    this.worker.postMessage({ type: 'connect', url: this.wsUrl });
  }

  _waitForConnection(timeoutMs) {
    if (this.connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { cleanup(); resolve(false); }, timeoutMs);
      const onConn = (e) => { if (e.detail.connected) { cleanup(); resolve(true); } };
      const cleanup = () => { clearTimeout(timer); this.removeEventListener('connection', onConn); };
      this.addEventListener('connection', onConn);
    });
  }

  _handleServerMsg(msg) {
    if (msg.type === 'pong') { this._emit('pong', msg); return; }
    if (msg.type === 'hello') {
      this.serverInputFormat = msg.inputFormat || null;
      this._emit('hello', msg);
    } else if (msg.type === 'state') {
      this.state = msg.state;
      this._updateMediaSession();
      this._emit('state', msg);
    } else if (msg.type === 'ready') {
      this.stats.handshakeMs = msg.elapsedMs;
      this._emit('ready', msg);
    } else if (msg.type === 'partial') {
      this._emit('partial', { ...msg, text: this.applyDictionary(msg.text || '') });
    } else if (msg.type === 'segment_final') {
      const cleaned = this.applyDictionary(msg.text || '');
      const editedHistory = msg.editedHistory ? this.applyDictionary(msg.editedHistory) : null;
      if (editedHistory) this.lastEditedHistory = editedHistory;
      if (cleaned) this.segments.push({ ...msg, text: cleaned, editedHistory });
      if (msg.stats) {
        this.stats.s3FramesSent += msg.stats.s3FramesSent || 0;
        this.stats.oggBytesOut += msg.stats.oggBytesOut || 0;
      }
      this.fullText = this.segments.map((s) => s.text).join(' ').replace(/\s+([.,!?;:])/g, '$1').trim();
      this._emit('segment', { ...msg, text: cleaned, editedHistory, fullText: this.fullText });
    } else if (msg.type === 'session_done') {
      this.state = 'IDLE';
      this._releaseCapture();
      const editedHistory = msg.editedHistory ? this.applyDictionary(msg.editedHistory) : this.lastEditedHistory;
      this._emit('done', {
        segments: this.segments,
        fullText: this.fullText,
        editedHistory,
        intent: msg.intent || 'DICTATION',
        tier: this.activeTier,
      });
    } else if (msg.type === 'error') {
      if (msg.failoverRecommended && this.fallbackPcmChunks.length > 0 && this.fallbackHttpUrl) {
        this._runTier2WorkerFailover(msg.message);
        return;
      }
      this._emit('error', msg);
    }
  }

  async _acquireCapture() {
    if (this.audioCtx) return;
    this.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.audioCtx = new AudioContext();
    await this.audioCtx.audioWorklet.addModule(this.workletUrl);
    const source = this.audioCtx.createMediaStreamSource(this.mediaStream);
    this.workletNode = new AudioWorkletNode(this.audioCtx, 'rambler-audio-processor');
    this.workletNode.port.onmessage = (ev) => {
      const { pcm, level } = ev.data;
      this._emit('level', { level });
      if (this.state !== 'LISTENING') return;
      this.stats.framesOut++;

      if (this.activeTier === 'cf-worker-whisper' || this.fallbackPcmChunks.length < 3000) {
        this.fallbackPcmChunks.push(pcm.slice(0));
      }
      if (this.activeTier === 'cf-worker-whisper' || this.activeTier === 'web-speech') return;

      if (this.usingOggOpus && this.opusEncoder) {
        const i16 = new Int16Array(pcm);
        const ad = new AudioData({
          format: 's16', sampleRate: 16000, numberOfFrames: i16.length,
          numberOfChannels: 1, timestamp: this.opusTimestampUs, data: i16,
        });
        this.opusTimestampUs += Math.round((i16.length / 16000) * 1_000_000);
        this.opusEncoder.encode(ad);
        ad.close();
      } else if (this.worker) {
        this.worker.postMessage({ type: 'pcm', buffer: pcm }, [pcm]);
      }
    };
    source.connect(this.workletNode);
    const silentGain = this.audioCtx.createGain();
    silentGain.gain.value = 0;
    this.workletNode.connect(silentGain);
    silentGain.connect(this.audioCtx.destination);

    if ('wakeLock' in navigator) {
      try { this.wakeLock = await navigator.wakeLock.request('screen'); this._emit('wakelock', { active: true }); } catch {}
    }
    this._bindMediaSession();
  }

  _releaseCapture() {
    this._closeOpusPipeline();
    if (this.speechRec) { try { this.speechRec.stop(); } catch {} this.speechRec = null; }
    if (this.workletNode) { try { this.workletNode.disconnect(); } catch {} this.workletNode = null; }
    if (this.audioCtx) { try { this.audioCtx.close(); } catch {} this.audioCtx = null; }
    if (this.mediaStream) { this.mediaStream.getTracks().forEach((t) => t.stop()); this.mediaStream = null; }
    if (this.wakeLock) { try { this.wakeLock.release(); } catch {} this.wakeLock = null; this._emit('wakelock', { active: false }); }
    this._updateMediaSession();
  }

  _bindMediaSession() {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'Cosmos Rambler Dictation',
      artist: 'Cosmos Rambler · S3Bidi',
      album: this.language,
    });
    try {
      navigator.mediaSession.setActionHandler('pause', () => this.pause());
      navigator.mediaSession.setActionHandler('play', () => this.resume());
      navigator.mediaSession.setActionHandler('stop', () => this.stop());
    } catch {}
  }

  _updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState =
      this.state === 'LISTENING' ? 'playing' :
      this.state === 'PAUSED' ? 'paused' : 'none';
  }

  async _runTier2WorkerFailover(reason = 'Primary relay unavailable') {
    this.activeTier = 'cf-worker-whisper';
    this._emit('tier', { tier: this.activeTier, reason });
    this.state = 'FINISHING';
    this._emit('state', { state: 'FINISHING', tier: this.activeTier });

    try {
      const wav = pcmChunksToWavBlob(this.fallbackPcmChunks, 16000);
      const fd = new FormData();
      fd.append('file', wav, 'cosmos_rambler.wav');
      fd.append('language', (this.language || 'en').split('-')[0]);
      const res = await fetch(this.fallbackHttpUrl, { method: 'POST', body: fd });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const text = this.applyDictionary((data.text || data.transcript || '').trim());
      if (text) {
        this.segments.push({ index: this.segments.length, text, intent: 'DICTATION', tier: this.activeTier });
        this.fullText = this.segments.map((s) => s.text).join(' ').trim();
        this._emit('segment', { text, fullText: this.fullText, tier: this.activeTier });
      }
      this.state = 'IDLE';
      this._releaseCapture();
      this._emit('done', { segments: this.segments, fullText: this.fullText, editedHistory: null, intent: 'DICTATION', tier: this.activeTier });
    } catch (err) {
      this.state = 'IDLE';
      this._releaseCapture();
      this._emit('error', { message: `Failover failed: ${err.message}` });
    }
  }

  _startTier3WebSpeech(reason) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      this._emit('error', { message: 'All relay tiers unreachable and browser SpeechRecognition unavailable.' });
      this.state = 'IDLE';
      return;
    }
    this.activeTier = 'web-speech';
    this._emit('tier', { tier: this.activeTier, reason });
    this.state = 'LISTENING';
    this._emit('state', { state: 'LISTENING', tier: this.activeTier });
    const sr = new SR();
    sr.lang = this.language;
    sr.continuous = true;
    sr.interimResults = true;
    sr.onresult = (ev) => {
      let interim = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const t = this.applyDictionary(ev.results[i][0].transcript);
        if (ev.results[i].isFinal) {
          this.segments.push({ index: this.segments.length, text: t.trim(), tier: 'web-speech' });
          this.fullText = this.segments.map((s) => s.text).join(' ').trim();
          this._emit('segment', { text: t.trim(), fullText: this.fullText, tier: 'web-speech' });
        } else {
          interim += t;
        }
      }
      if (interim) this._emit('partial', { text: interim, tier: 'web-speech' });
    };
    sr.onend = () => {
      if (this.state !== 'IDLE') {
        this.state = 'IDLE';
        this._emit('done', { segments: this.segments, fullText: this.fullText, editedHistory: null, intent: 'DICTATION', tier: 'web-speech' });
      }
    };
    this.speechRec = sr;
    sr.start();
  }

  async start({
    language,
    extraLanguages,
    biasingPhrases,
    userPreferences,
    surroundingText = '',
    cursorText = null,
    livePartials,
  } = {}) {
    if (language) this.language = language;
    if (extraLanguages) this.extraLanguages = extraLanguages;
    this.connect();
    this.segments = [];
    this.fullText = '';
    this.lastEditedHistory = null;
    this.fallbackPcmChunks = [];
    this.stats.framesOut = 0;
    this.stats.s3FramesSent = 0;
    this.stats.oggBytesOut = 0;

    const wsReady = await this._waitForConnection(this.connectTimeoutMs);
    if (!wsReady) {
      if (this.fallbackHttpUrl) {
        this.activeTier = 'cf-worker-whisper';
        this._emit('tier', { tier: this.activeTier, reason: 'Primary WS timeout — auto-switched to Cloudflare Worker failover' });
        await this._acquireCapture();
        this.state = 'LISTENING';
        this.workletNode?.port.postMessage({ active: true });
        this._emit('state', { state: 'LISTENING', tier: this.activeTier });
        this._updateMediaSession();
        return;
      }
      this._startTier3WebSpeech('Primary WS timeout');
      return;
    }

    await this._acquireCapture();
    const preferOgg = this.codecMode === 'ogg_opus' || (this.codecMode === 'auto' && this.serverInputFormat === 'ogg_opus');
    const canOpus = preferOgg ? await this._canUseWebCodecsOpus() : false;
    if (canOpus) {
      await this._initOpusPipeline();
      this.activeTier = 's3bidi-ogg';
    } else {
      this.usingOggOpus = false;
      this.activeTier = 's3bidi-pcm';
    }
    this._emit('tier', { tier: this.activeTier, reason: 'Primary S3Bidi connected' });

    this.state = 'LISTENING';
    this.workletNode?.port.postMessage({ active: true });
    this.worker.postMessage({
      type: 'json',
      payload: {
        type: 'start',
        language: this.language,
        extraLanguages: this.extraLanguages,
        inputFormat: this.usingOggOpus ? 'ogg_opus' : 'pcm16',
        biasingPhrases: this._collectBiasingPhrases(biasingPhrases),
        userPreferences: Array.isArray(userPreferences) ? userPreferences : this.userPreferences,
        surroundingText,
        cursorText,
        livePartials: livePartials ?? this.livePartials,
      },
    });
    this._updateMediaSession();
  }

  async pause() {
    if (this.state !== 'LISTENING') return;
    if (this.activeTier === 'cf-worker-whisper' || this.activeTier === 'web-speech') {
      await this.stop();
      return;
    }
    this.workletNode?.port.postMessage({ active: false });
    if (this.usingOggOpus) await this._flushOpusEos();
    this.worker?.postMessage({ type: 'json', payload: { type: 'pause' } });
  }

  async resume() {
    if (this.state !== 'PAUSED') return;
    if (this.audioCtx?.state === 'suspended') await this.audioCtx.resume();
    if (this.activeTier === 's3bidi-ogg') await this._initOpusPipeline();
    this.workletNode?.port.postMessage({ active: true });
    this.worker?.postMessage({ type: 'json', payload: { type: 'resume' } });
  }

  async stop() {
    if (this.state === 'IDLE') return;
    if (this.activeTier === 'cf-worker-whisper') {
      this.workletNode?.port.postMessage({ active: false });
      await this._runTier2WorkerFailover('Tier 2 capture finalized');
      return;
    }
    if (this.activeTier === 'web-speech') {
      this.speechRec?.stop();
      return;
    }
    this.workletNode?.port.postMessage({ active: false });
    if (this.usingOggOpus) await this._flushOpusEos();
    this.worker?.postMessage({ type: 'json', payload: { type: 'stop' } });
  }

  discard() {
    this.segments = [];
    this.fullText = '';
    this.lastEditedHistory = null;
    this.fallbackPcmChunks = [];
    this.worker?.postMessage({ type: 'json', payload: { type: 'discard' } });
    this._releaseCapture();
    this.state = 'IDLE';
    this._emit('state', { state: 'IDLE', discarded: true });
  }
}
