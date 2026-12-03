/**
 * Cosmos Rambler — Live Always-On Cloudflare Workers Edge Relay v2.1
 * Deployed live at: https://your-rambler-relay.example.com
 *
 * 100% Zero-Sleep, Zero-Credit-Card, Zero-Personal-Account-Leakage Public Edge Engine:
 *   - WebSocket `/ws/rambler` + HTTP POST `/api/transcribe`
 *   - Engine 1 (Primary Public Edge): Cloudflare Workers AI `@cf/deepgram/nova-3`
 *       with native `keyterm` custom dictionary biasing + smart_format + punctuate
 *   - Engine 2 (Automatic Failover): `https://your-fallback-stt.example.com` (5-key Groq Whisper)
 *   - Supports browser WebCodecs Ogg/Opus (`audio/ogg`) AND raw PCM16 (`pcm16` -> auto WAV header on edge, zero ffmpeg!)
 *   - Multi-origin CORS/WS allowlist: your-site.example.com, your-site.example.com, your-app.example.com
 */

const ALLOWED_ORIGINS = [
  'https://your-site.example.com',
  'https://your-site.example.com',
  'https://your-app.example.com',
  'http://127.0.0.1:18805',
  'http://localhost:18805',
];

const GROQ_FAILOVER_URL = 'https://your-fallback-stt.example.com/v1/audio/transcriptions';

function concat(...arrays) {
  let len = 0;
  for (const a of arrays) len += a.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.byteLength; }
  return out;
}

function pcm16ToWav(pcmBytes, sampleRate = 16000) {
  const buf = new ArrayBuffer(44 + pcmBytes.byteLength);
  const v = new DataView(buf);
  const w = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  w(0, 'RIFF');
  v.setUint32(4, 36 + pcmBytes.byteLength, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, 'data');
  v.setUint32(40, pcmBytes.byteLength, true);
  new Uint8Array(buf, 44).set(pcmBytes);
  return new Uint8Array(buf);
}

function applyBiasingFixups(text, phrases = []) {
  let out = (text || '').trim();
  if (!out || !phrases.length) return out;
  for (const phrase of phrases) {
    const clean = String(phrase || '').trim();
    if (!clean) continue;
    // Normalize spaced camelCase or case mismatches (e.g., "part of cosmos" -> "PartOfCosmos", "dual plane" -> "DualPlane")
    const spaced = clean.replace(/([a-z])([A-Z])/g, '$1\\s+$2');
    const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\b(?:${esc}|${spaced})\\b`, 'gi'), clean);
  }
  return out;
}

async function transcribeEdge(audioBytes, inputFormat, cfg, env) {
  const t0 = Date.now();
  const isOgg = inputFormat === 'ogg_opus' || (audioBytes.byteLength >= 4 && audioBytes[0] === 0x4f && audioBytes[1] === 0x67 && audioBytes[2] === 0x67 && audioBytes[3] === 0x53);
  const isWav = audioBytes.byteLength >= 4 && audioBytes[0] === 0x52 && audioBytes[1] === 0x49 && audioBytes[2] === 0x46 && audioBytes[3] === 0x46;
  const payloadBytes = isOgg || isWav ? audioBytes : pcm16ToWav(audioBytes, 16000);
  const contentType = isOgg ? 'audio/ogg' : 'audio/wav';
  const lang = (cfg.language || 'en-IN').split('-')[0];
  const phrases = Array.isArray(cfg.biasingPhrases) ? cfg.biasingPhrases.map((s) => String(s || '').trim()).filter(Boolean) : [];

  // Engine 1: Cloudflare Workers AI @cf/deepgram/nova-3 (zero-sleep, zero-key, smart_format + punctuate + keyterm biasing)
  if (env?.AI) {
    try {
      const novaInput = {
        audio: {
          body: new ReadableStream({
            start(c) { c.enqueue(payloadBytes); c.close(); },
          }),
          contentType,
        },
        detect_language: false,
        language: lang,
        smart_format: true,
        punctuate: true,
      };
      if (phrases.length) novaInput.keyterm = phrases.slice(0, 50).join(',');

      const aiRes = await env.AI.run('@cf/deepgram/nova-3', novaInput);
      const rawText =
        aiRes?.results?.channels?.[0]?.alternatives?.[0]?.transcript ||
        aiRes?.text ||
        '';
      const text = applyBiasingFixups(rawText, phrases);
      // Clean silence / empty transcript from Nova-3 is valid (not an error)
      return { ok: true, engine: 'cf-nova-3', text, editedHistory: null, intent: 'DICTATION', ms: Date.now() - t0 };
    } catch (e) {
      // Fall through cleanly to Engine 2 (Workers AI Whisper)
    }

    // Engine 2: Native Cloudflare Workers AI Whisper fallback (zero external 404/auth failure)
    try {
      let binary = '';
      for (let i = 0; i < payloadBytes.byteLength; i++) binary += String.fromCharCode(payloadBytes[i]);
      const aiW = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
        audio: btoa(binary),
        language: lang,
        initial_prompt: phrases.length ? phrases.slice(0, 50).join(', ') : undefined,
      });
      const text = applyBiasingFixups(aiW?.text || '', phrases);
      return { ok: true, engine: 'cf-whisper-v3-turbo', text, editedHistory: null, intent: 'DICTATION', ms: Date.now() - t0 };
    } catch (e2) {
      // Fall through cleanly to Engine 3 (Groq failover)
    }
  }

  // Engine 3: Automatic failover to Groq Whisper Worker (/v1/audio/transcriptions)
  try {
    const fd = new FormData();
    fd.append('file', new Blob([payloadBytes], { type: contentType }), isOgg ? 'cosmos.ogg' : 'cosmos.wav');
    fd.append('model', 'whisper-large-v3-turbo');
    fd.append('language', lang);
    if (phrases.length) fd.append('prompt', phrases.slice(0, 50).join(', '));
    const r = await fetch(GROQ_FAILOVER_URL, { method: 'POST', body: fd });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    const text = applyBiasingFixups(d.text || d.transcript || '', phrases);
    return { ok: true, engine: 'groq-whisper-failover', text, editedHistory: null, intent: 'DICTATION', ms: Date.now() - t0 };
  } catch (err) {
    return { ok: false, error: `All edge engines failed: ${err.message}`, ms: Date.now() - t0 };
  }
}

function corsHeaders(origin) {
  const allow = !origin || ALLOWED_ORIGINS.includes(origin) ? (origin || '*') : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Rambler-Config',
  };
}

function isOriginAllowed(origin) {
  if (!origin) return true;
  return ALLOWED_ORIGINS.includes(origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const cors = corsHeaders(origin);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    if (url.pathname === '/health' || url.pathname === '/') {
      return new Response(JSON.stringify({
        ok: true,
        service: 'cosmos-rambler-edge',
        version: '2.1.0',
        runtime: 'cloudflare-workers',
        engines: ['cf-deepgram-nova-3', 'groq-whisper-5key-failover'],
        aiBinding: Boolean(env?.AI),
        allowedOrigins: ALLOWED_ORIGINS,
        capabilities: ['biasing_phrases', 'zero_ffmpeg_ogg_opus', 'pcm16_auto_wav', 'multi_site_wss'],
      }), { headers: { 'Content-Type': 'application/json', ...cors } });
    }

    if (url.pathname === '/api/transcribe' && request.method === 'POST') {
      if (!isOriginAllowed(origin)) return new Response('Origin not allowed', { status: 403, headers: cors });
      let cfg = {};
      try {
        const rawHdr = request.headers.get('X-Rambler-Config');
        if (rawHdr) cfg = JSON.parse(rawHdr);
      } catch {}
      const audio = new Uint8Array(await request.arrayBuffer());
      const res = await transcribeEdge(audio, cfg.inputFormat || 'auto', cfg, env);
      return new Response(JSON.stringify(res), {
        status: res.ok ? 200 : 502,
        headers: { 'Content-Type': 'application/json', ...cors },
      });
    }

    if (url.pathname === '/ws/rambler' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      if (!isOriginAllowed(origin)) return new Response('Origin not allowed', { status: 403 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();

      let state = 'IDLE';
      let audioChunks = [];
      let segments = [];
      let cfg = { language: 'en-IN', inputFormat: 'ogg_opus', biasingPhrases: [], userPreferences: [] };

      const send = (obj) => { try { server.send(JSON.stringify(obj)); } catch {} };
      const stitch = () => segments.map((s) => s.text).filter(Boolean).join(' ').replace(/\s+([.,!?;:])/g, '$1').trim();

      send({
        type: 'hello',
        protocol: 'cosmos-rambler-cf/2.1',
        inputFormat: 'ogg_opus',
        capabilities: ['biasing_phrases', 'zero_ffmpeg_ogg_opus', 'pcm16_auto_wav'],
      });

      const finalizeSegment = async (mode) => {
        const bytes = concat(...audioChunks);
        audioChunks = [];
        const segIdx = segments.length;
        if (bytes.byteLength < 64) {
          state = mode === 'pause' ? 'PAUSED' : 'IDLE';
          if (mode === 'pause') send({ type: 'state', state, fullText: stitch(), segmentCount: segments.length });
          else send({ type: 'session_done', state, segments, fullText: stitch(), editedHistory: null, intent: 'DICTATION' });
          return;
        }
        const res = await transcribeEdge(bytes, cfg.inputFormat, cfg, env);
        if (!res.ok) {
          state = mode === 'pause' ? 'PAUSED' : 'IDLE';
          send({ type: 'error', grpcStatus: 14, message: res.error, state, failoverRecommended: true });
          return;
        }
        if (res.text) segments.push({ index: segIdx, text: res.text, intent: res.intent, engine: res.engine });
        const fullText = stitch();
        send({
          type: 'segment_final', segmentIndex: segIdx, text: res.text, editedHistory: null,
          intent: res.intent, fullText, segmentCount: segments.length, stats: { engine: res.engine, elapsedMs: res.ms },
        });
        if (mode === 'pause') {
          state = 'PAUSED';
          send({ type: 'state', state, fullText, segmentCount: segments.length });
        } else {
          state = 'IDLE';
          send({ type: 'session_done', state, segments, fullText, editedHistory: null, intent: res.intent });
        }
      };

      server.addEventListener('message', (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          if (state === 'LISTENING') audioChunks.push(new Uint8Array(ev.data));
          return;
        }
        if (typeof ev.data !== 'string') return;
        let m;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'ping') { send({ type: 'pong', ts: Date.now(), state }); return; }
        if (m.type === 'start') {
          segments = [];
          audioChunks = [];
          cfg = {
            language: m.language || 'en-IN',
            inputFormat: m.inputFormat || 'ogg_opus',
            biasingPhrases: Array.isArray(m.biasingPhrases) ? m.biasingPhrases : [],
            userPreferences: Array.isArray(m.userPreferences) ? m.userPreferences : [],
          };
          state = 'LISTENING';
          send({ type: 'state', state, segmentIndex: 0 });
          send({ type: 'ready', segmentIndex: 0, elapsedMs: 1, state });
        } else if (m.type === 'pause' && state === 'LISTENING') {
          state = 'PAUSING';
          send({ type: 'state', state });
          finalizeSegment('pause');
        } else if (m.type === 'resume' && (state === 'PAUSED' || state === 'IDLE')) {
          audioChunks = [];
          state = 'LISTENING';
          send({ type: 'state', state, segmentIndex: segments.length });
          send({ type: 'ready', segmentIndex: segments.length, elapsedMs: 1, state });
        } else if (m.type === 'stop') {
          if (state === 'LISTENING') {
            state = 'FINISHING';
            send({ type: 'state', state });
            finalizeSegment('stop');
          } else if (state === 'PAUSED') {
            state = 'IDLE';
            send({ type: 'session_done', state, segments, fullText: stitch(), editedHistory: null, intent: 'DICTATION' });
          }
        } else if (m.type === 'discard') {
          audioChunks = []; segments = []; state = 'IDLE';
          send({ type: 'state', state, discarded: true });
        }
      });

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not found', { status: 404, headers: cors });
  },
};
