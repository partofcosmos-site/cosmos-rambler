/**
 * Cosmos Rambler â€” Zero-Sleep, Zero-ffmpeg Deno Deploy Edge Relay v2.0 (Dual-Stream S3Bidi over node:http2)
 * Free tier: 100k req/day, 100 GiB/mo, zero credit card, zero 15-min container sleep.
 *
 * Superpowers multiplexed on ONE HTTP/2 TLS connection:
 *   1. Native S3Request[1203] InputBoxInfo: biasingPhrases (personal dictionary), userPreferences (Gemini v3 style rules), surroundingText/cursorText (in-place voice editing)
 *   2. Parallel `recognizer` stream -> real-time word-by-word live streaming partials
 *   3. Multi-site CORS/Origin allowlist for your-site.example.com, your-site.example.com, your-app.example.com
 */
import http2 from 'node:http2';
import { Buffer } from 'node:buffer';
import {
  IDENTITY,
  s3Header,
  s3Audio,
  S3_END,
  grpcFrame,
  decodeS3Response,
  ByteChunker,
  grpcStatusOfHttp,
} from './pb.mjs';

const DEFAULT_ORIGINS = [
  'https://your-site.example.com',
  'https://your-site.example.com',
  'https://your-app.example.com',
  'http://127.0.0.1:18805',
  'http://localhost:18805',
];

const ALLOWED_ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') || DEFAULT_ORIGINS.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isOriginAllowed(origin: string | null): boolean {
  if (!origin || ALLOWED_ORIGINS.includes('*')) return true;
  return ALLOWED_ORIGINS.some((r) => r === origin || (r.endsWith('*') && origin.startsWith(r.slice(0, -1))));
}

const ipWindow = new Map<string, number[]>();
function allowIp(ip: string): boolean {
  const now = Date.now();
  const arr = (ipWindow.get(ip) || []).filter((t) => now - t < 300_000);
  if (arr.length >= 40) return false;
  arr.push(now);
  ipWindow.set(ip, arr);
  return true;
}

interface EdgeConfig {
  language: string;
  extraLanguages: string[];
  maskOffensiveWords: boolean;
  biasingPhrases: string[];
  userPreferences: string[];
  surroundingText: string;
  cursorText: { before?: string; selected?: string; after?: string } | null;
  livePartials: boolean;
}

class EdgeS3Segment {
  t0 = Date.now();
  client: http2.ClientHttp2Session | null = null;
  stream: http2.ClientHttp2Stream | null = null;
  interimStream: http2.ClientHttp2Stream | null = null;
  chunker = new ByteChunker(IDENTITY.CHUNK);
  rxBuf = Buffer.alloc(0);
  interimRxBuf = Buffer.alloc(0);
  ended = false;
  closed = false;
  finalText = '';
  editedHistory: string | null = null;
  lastIntent = 'DICTATION';
  framesSent = 0;

  constructor(
    private opts: EdgeConfig,
    private callbacks: {
      onReady: (ms: number) => void;
      onPartial: (text: string, isFinalCandidate: boolean, intent?: string, stable?: boolean) => void;
      onDone: (text: string, editedHistory: string | null, intent: string, framesSent: number) => void;
      onError: (code: number, msg: string) => void;
    }
  ) {}

  elapsedMs() { return Math.max(0, Date.now() - this.t0); }

  private _headers() {
    return {
      ':method': 'POST',
      ':path': IDENTITY.PATH,
      'content-type': 'application/grpc',
      'te': 'trailers',
      'x-goog-api-key': IDENTITY.API_KEY,
      'x-android-package': IDENTITY.PACKAGE,
      'x-android-cert': IDENTITY.CERT,
    };
  }

  start() {
    this.client = http2.connect(IDENTITY.HOST, { settings: { enablePush: false } });
    this.client.on('error', (e) => this._fail(-1, `h2 error: ${e.message}`));

    const req = this.client.request(this._headers());
    this.stream = req;

    req.on('response', (headers) => {
      const httpStatus = Number(headers[':status'] || 200);
      const gs = headers['grpc-status'];
      if (httpStatus !== 200 || (gs !== undefined && String(gs) !== '0')) {
        const code = gs !== undefined ? Number(gs) : grpcStatusOfHttp(httpStatus);
        const msg = headers['grpc-message'] ? decodeURIComponent(String(headers['grpc-message'])) : `HTTP ${httpStatus}`;
        this._fail(code, msg);
      } else {
        this.callbacks.onReady(this.elapsedMs());
      }
    });

    req.on('data', (chunk: Uint8Array) => {
      if (this.closed) return;
      this.rxBuf = Buffer.concat([this.rxBuf, Buffer.from(chunk)]);
      while (this.rxBuf.length >= 5) {
        const len = this.rxBuf.readUInt32BE(1);
        if (this.rxBuf[0] !== 0 || len > 4_000_000) { this._fail(-1, 'invalid gRPC frame'); return; }
        if (this.rxBuf.length < 5 + len) break;
        const payload = this.rxBuf.subarray(5, 5 + len);
        this.rxBuf = this.rxBuf.subarray(5 + len);
        const msg = decodeS3Response(payload);
        if (msg.kind === 'error') { this._fail(msg.grpcStatus, msg.message); return; }
        if (msg.kind === 'partial') this.callbacks.onPartial(msg.text, false, undefined, Boolean(msg.stable));
        if (msg.kind === 'final') {
          this.finalText = msg.text;
          this.editedHistory = msg.editedHistory || null;
          this.lastIntent = msg.intent;
          this.callbacks.onPartial(msg.text, true, msg.intent, true);
          if (this.ended && !this.closed) {
            this.closed = true;
            this.callbacks.onDone(this.finalText, this.editedHistory, this.lastIntent, this.framesSent);
            this._cleanup();
            return;
          }
        }
      }
    });

    req.on('end', () => {
      if (!this.closed) {
        this.closed = true;
        this.callbacks.onDone(this.finalText, this.editedHistory, this.lastIntent, this.framesSent);
        this._cleanup();
      }
    });

    req.on('error', (e) => this._fail(-1, e.message));
    req.write(grpcFrame(s3Header(this.opts, this.elapsedMs())));

    if (this.opts.livePartials) {
      try {
        const ireq = this.client.request(this._headers());
        this.interimStream = ireq;
        ireq.on('data', (chunk: Uint8Array) => {
          if (this.closed || this.finalText) return;
          this.interimRxBuf = Buffer.concat([this.interimRxBuf, Buffer.from(chunk)]);
          while (this.interimRxBuf.length >= 5) {
            const len = this.interimRxBuf.readUInt32BE(1);
            if (this.interimRxBuf[0] !== 0 || len > 4_000_000) { this.interimStream = null; return; }
            if (this.interimRxBuf.length < 5 + len) break;
            const p = this.interimRxBuf.subarray(5, 5 + len);
            this.interimRxBuf = this.interimRxBuf.subarray(5 + len);
            const m = decodeS3Response(p);
            if (m.kind === 'partial') this.callbacks.onPartial(m.text, false, undefined, Boolean(m.stable));
          }
        });
        ireq.on('error', () => { this.interimStream = null; });
        ireq.write(grpcFrame(s3Header({
          ...this.opts,
          recognizerId: IDENTITY.INTERIM_RECOGNIZER,
          routingKey: '',
          surroundingText: '',
          cursorText: null,
          userPreferences: [],
        }, this.elapsedMs())));
      } catch {
        this.interimStream = null;
      }
    }
  }

  feedOgg(bytes: Uint8Array) {
    if (this.closed || this.ended || !this.stream) return;
    for (const c of this.chunker.add(Buffer.from(bytes))) {
      this.framesSent++;
      const frame = grpcFrame(s3Audio(c, this.elapsedMs()));
      this.stream.write(frame);
      if (this.interimStream && !this.interimStream.closed && !this.interimStream.writableEnded) {
        try { this.interimStream.write(frame); } catch {}
      }
    }
  }

  finish() {
    if (this.closed || this.ended || !this.stream) return;
    this.ended = true;
    for (const c of this.chunker.drain()) {
      this.framesSent++;
      const frame = grpcFrame(s3Audio(c, this.elapsedMs()));
      this.stream.write(frame);
      if (this.interimStream && !this.interimStream.closed && !this.interimStream.writableEnded) {
        try { this.interimStream.write(frame); } catch {}
      }
    }
    const endFrame = grpcFrame(S3_END);
    this.stream.write(endFrame);
    this.stream.end();
    if (this.interimStream && !this.interimStream.closed && !this.interimStream.writableEnded) {
      try { this.interimStream.write(endFrame); this.interimStream.end(); } catch {}
    }
  }

  cancel() {
    this.closed = true;
    this._cleanup();
  }

  private _fail(code: number, msg: string) {
    if (this.closed) return;
    this.closed = true;
    this.callbacks.onError(code, msg);
    this._cleanup();
  }

  private _cleanup() {
    try { this.interimStream?.close(); } catch {}
    try { this.stream?.close(); } catch {}
    try { this.client?.close(); } catch {}
  }
}

Deno.serve((req: Request, info) => {
  const url = new URL(req.url);
  const origin = req.headers.get('origin');
  const corsHeaders: Record<string, string> = {
    'Access-Control-Allow-Origin': origin && isOriginAllowed(origin) ? origin : '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });

  if (url.pathname === '/health') {
    return Response.json(
      { ok: true, service: 'cosmos-rambler-edge', version: '2.0.0', runtime: 'deno-deploy', allowedOrigins: ALLOWED_ORIGINS },
      { headers: corsHeaders }
    );
  }

  if (url.pathname === '/ws/rambler' && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    if (!isOriginAllowed(origin)) return new Response('Origin not allowed', { status: 403 });
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || (info.remoteAddr as Deno.NetAddr)?.hostname || 'unknown';
    if (!allowIp(ip)) return new Response('Rate limit exceeded', { status: 429 });

    const { socket, response } = Deno.upgradeWebSocket(req);
    let state: 'IDLE' | 'LISTENING' | 'PAUSING' | 'PAUSED' | 'FINISHING' = 'IDLE';
    let s3: EdgeS3Segment | null = null;
    let segments: Array<{ index: number; text: string; editedHistory?: string | null; intent: string }> = [];
    let pendingAction: 'pause' | 'stop' | null = null;
    let cfg: EdgeConfig = {
      language: 'en-IN', extraLanguages: [], maskOffensiveWords: false,
      biasingPhrases: [], userPreferences: [], surroundingText: '', cursorText: null, livePartials: true,
    };

    const send = (obj: unknown) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(obj)); };
    const stitch = () => segments.map((s) => s.text).filter(Boolean).join(' ').replace(/\s+([.,!?;:])/g, '$1').trim();

    const openSeg = () => {
      s3?.cancel();
      const idx = segments.length;
      state = 'LISTENING';
      pendingAction = null;
      s3 = new EdgeS3Segment(cfg, {
        onReady: (ms) => send({ type: 'ready', segmentIndex: idx, elapsedMs: ms, state }),
        onPartial: (text, isFinalCandidate, intent, stable) => send({ type: 'partial', segmentIndex: idx, text, isFinalCandidate, intent, stable }),
        onDone: (text, editedHistory, intent, framesSent) => {
          s3 = null;
          if (text.trim()) segments.push({ index: idx, text: text.trim(), editedHistory, intent });
          const fullText = stitch();
          send({ type: 'segment_final', segmentIndex: idx, text, editedHistory, intent, fullText, segmentCount: segments.length, stats: { s3FramesSent: framesSent } });
          if (pendingAction === 'pause') {
            state = 'PAUSED'; pendingAction = null;
            send({ type: 'state', state, fullText, segmentCount: segments.length });
          } else {
            state = 'IDLE'; pendingAction = null;
            send({ type: 'session_done', state, segments, fullText, editedHistory, intent });
          }
        },
        onError: (grpcStatus, message) => {
          s3 = null;
          state = pendingAction === 'pause' ? 'PAUSED' : 'IDLE';
          pendingAction = null;
          send({ type: 'error', grpcStatus, message, state, failoverRecommended: [7, 8, 12, 14, 16].includes(grpcStatus) });
        },
      });
      s3.start();
      send({ type: 'state', state, segmentIndex: idx });
    };

    socket.onopen = () => send({ type: 'hello', protocol: 'cosmos-rambler-edge/2.0', inputFormat: 'ogg_opus', capabilities: ['biasing_phrases', 'user_preferences', 'voice_editing', 'dual_stream_partials'] });
    socket.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        if (state === 'LISTENING' && s3) s3.feedOgg(new Uint8Array(ev.data));
        return;
      }
      if (typeof ev.data !== 'string') return;
      let m: Record<string, unknown>;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'ping') send({ type: 'pong', ts: Date.now(), state });
      else if (m.type === 'start') {
        segments = [];
        cfg = {
          language: String(m.language || 'en-IN'),
          extraLanguages: Array.isArray(m.extraLanguages) ? m.extraLanguages.map(String) : [],
          maskOffensiveWords: Boolean(m.maskOffensiveWords),
          biasingPhrases: Array.isArray(m.biasingPhrases) ? m.biasingPhrases.map(String) : [],
          userPreferences: Array.isArray(m.userPreferences) ? m.userPreferences.map(String) : [],
          surroundingText: typeof m.surroundingText === 'string' ? m.surroundingText : '',
          cursorText: m.cursorText && typeof m.cursorText === 'object' ? (m.cursorText as EdgeConfig['cursorText']) : null,
          livePartials: m.livePartials !== false,
        };
        openSeg();
      } else if (m.type === 'pause' && state === 'LISTENING' && s3) {
        state = 'PAUSING'; pendingAction = 'pause'; send({ type: 'state', state }); s3.finish();
      } else if (m.type === 'resume' && (state === 'PAUSED' || state === 'IDLE')) {
        openSeg();
      } else if (m.type === 'stop') {
        if (state === 'LISTENING' && s3) { state = 'FINISHING'; pendingAction = 'stop'; send({ type: 'state', state }); s3.finish(); }
        else if (state === 'PAUSED') { state = 'IDLE'; send({ type: 'session_done', state, segments, fullText: stitch() }); }
      } else if (m.type === 'discard') {
        s3?.cancel(); s3 = null; segments = []; state = 'IDLE'; pendingAction = null;
        send({ type: 'state', state, discarded: true });
      }
    };
    socket.onclose = () => { s3?.cancel(); s3 = null; };
    return response;
  }

  return new Response('Cosmos Rambler Edge Relay v2.0 â€” connect via /ws/rambler or /health', { status: 200, headers: corsHeaders });
});

