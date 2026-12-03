import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RamblerS3Session } from './s3_client.mjs';
import { IDENTITY } from './pb.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || process.env.RAMBLER_PORT || 18805);
const HOST = process.env.RAMBLER_HOST || '127.0.0.1';
const PUBLIC_MODE = process.env.PUBLIC_MODE === '1';
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT_SESSIONS || 24);
const DEFAULT_PUBLIC_ORIGINS = [
  'https://your-site.example.com',
  'https://your-site.example.com',
  'https://your-app.example.com',
  'http://127.0.0.1:18805',
  'http://localhost:18805',
];
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || (PUBLIC_MODE ? DEFAULT_PUBLIC_ORIGINS.join(',') : '*'))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const ipHits = new Map();
function allowIp(ip) {
  const now = Date.now();
  const win = 5 * 60 * 1000;
  const arr = (ipHits.get(ip) || []).filter((t) => now - t < win);
  if (arr.length >= 30) return false;
  arr.push(now);
  ipHits.set(ip, arr);
  return true;
}

function isOriginAllowed(origin) {
  if (!origin || ALLOWED_ORIGINS.includes('*')) return true;
  return ALLOWED_ORIGINS.some((rule) => {
    if (rule === origin) return true;
    if (rule.endsWith('*') && origin.startsWith(rule.slice(0, -1))) return true;
    return false;
  });
}

class SimpleWS {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.onMessage = () => {};
    this.onClose = () => {};
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('error', () => this._handleClose());
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + len) return;
      const payload = Buffer.from(this.buf.subarray(offset + maskLen, offset + maskLen + len));
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = this.buf.subarray(offset + maskLen + len);

      if (opcode === 0x8) {
        this.close();
        return;
      } else if (opcode === 0x9) {
        this._sendFrame(0xA, payload);
      } else if (opcode === 0x1) {
        this.onMessage(payload.toString('utf8'), false);
      } else if (opcode === 0x2) {
        this.onMessage(payload, true);
      }
    }
  }

  _sendFrame(opcode, data) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    let hdr;
    if (payload.length < 126) {
      hdr = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      hdr = Buffer.alloc(4);
      hdr[0] = 0x80 | opcode;
      hdr[1] = 126;
      hdr.writeUInt16BE(payload.length, 2);
    } else {
      hdr = Buffer.alloc(10);
      hdr[0] = 0x80 | opcode;
      hdr[1] = 127;
      hdr.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.socket.write(Buffer.concat([hdr, payload]));
  }

  sendJson(obj) { this._sendFrame(0x1, JSON.stringify(obj)); }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this._sendFrame(0x8, Buffer.alloc(0)); } catch {}
    try { this.socket.end(); } catch {}
    this.onClose();
  }
}

const activeSessions = new Set();

function handleRamblerSocket(ws) {
  const connId = crypto.randomUUID().slice(0, 8);
  activeSessions.add(connId);

  let state = 'IDLE';
  let s3 = null;
  let config = {
    language: 'en-IN',
    extraLanguages: [],
    inputFormat: 'pcm16',
    maskOffensiveWords: false,
    biasingPhrases: [],
    userPreferences: [],
    surroundingText: '',
    cursorText: null,
    livePartials: true,
  };
  let segments = [];
  let pendingAction = null;

  const stitchText = () => segments.map((s) => s.text).filter(Boolean).join(' ').replace(/\s+([.,!?;:])/g, '$1').trim();

  const openS3Segment = () => {
    if (s3) { try { s3.cancel(); } catch {} s3 = null; }
    const segIdx = segments.length;
    const sess = new RamblerS3Session(config);
    s3 = sess;
    state = 'LISTENING';
    pendingAction = null;

    sess.on('ready', (d) => ws.sendJson({ type: 'ready', connId, segmentIndex: segIdx, elapsedMs: d.elapsedMs, state }));
    sess.on('partial', (d) => ws.sendJson({
      type: 'partial', segmentIndex: segIdx, text: d.text, stable: Boolean(d.stable),
      isFinalCandidate: Boolean(d.isFinalCandidate), intent: d.intent || null, elapsedMs: d.elapsedMs,
    }));

    sess.on('done', (d) => {
      if (s3 === sess) s3 = null;
      const text = (d.text || '').trim();
      const editedHistory = d.editedHistory || null;
      if (text) segments.push({ index: segIdx, text, editedHistory, intent: d.intent || 'DICTATION', ts: new Date().toISOString(), stats: d.stats });
      const fullText = stitchText();
      ws.sendJson({
        type: 'segment_final', segmentIndex: segIdx, text, editedHistory,
        intent: d.intent || 'DICTATION', fullText, segmentCount: segments.length, stats: d.stats,
      });

      if (pendingAction === 'pause') {
        state = 'PAUSED'; pendingAction = null;
        ws.sendJson({ type: 'state', state, fullText, segmentCount: segments.length });
      } else {
        state = 'IDLE'; pendingAction = null;
        ws.sendJson({ type: 'session_done', state, segments, fullText, editedHistory, intent: d.intent || 'DICTATION' });
      }
    });

    sess.on('error', (e) => {
      if (s3 === sess) s3 = null;
      state = pendingAction === 'pause' ? 'PAUSED' : 'IDLE';
      pendingAction = null;
      ws.sendJson({
        type: 'error', grpcStatus: e.grpcStatus, message: e.message, state,
        failoverRecommended: [7, 8, 12, 14, 16].includes(e.grpcStatus),
      });
    });

    sess.start();
    ws.sendJson({ type: 'state', state, segmentIndex: segIdx });
  };

  ws.sendJson({
    type: 'hello', connId, protocol: 'cosmos-rambler-ws/2.0',
    publicMode: PUBLIC_MODE, chunkBytes: IDENTITY.CHUNK, inputFormat: 'pcm16',
    capabilities: ['biasing_phrases', 'user_preferences', 'voice_editing', 'dual_stream_partials'],
  });

  ws.onMessage = (data, isBinary) => {
    if (isBinary) {
      if (state === 'LISTENING' && s3) s3.feed(data);
      return;
    }
    let msg;
    try { msg = JSON.parse(data); } catch { return; }

    switch (msg.type) {
      case 'ping': ws.sendJson({ type: 'pong', ts: Date.now(), state }); break;
      case 'start':
        segments = [];
        config = {
          language: msg.language || 'en-IN',
          extraLanguages: Array.isArray(msg.extraLanguages) ? msg.extraLanguages : [],
          inputFormat: msg.inputFormat || 'pcm16',
          maskOffensiveWords: Boolean(msg.maskOffensiveWords),
          triggerApp: msg.triggerApp || 'com.cosmos.rambler.web',
          biasingPhrases: Array.isArray(msg.biasingPhrases) ? msg.biasingPhrases : [],
          userPreferences: Array.isArray(msg.userPreferences) ? msg.userPreferences : [],
          surroundingText: typeof msg.surroundingText === 'string' ? msg.surroundingText : '',
          cursorText: msg.cursorText && typeof msg.cursorText === 'object' ? msg.cursorText : null,
          livePartials: msg.livePartials !== false,
        };
        openS3Segment();
        break;
      case 'pause':
        if (state === 'LISTENING' && s3) { state = 'PAUSING'; pendingAction = 'pause'; ws.sendJson({ type: 'state', state }); s3.finish(); }
        break;
      case 'resume':
        if (state === 'PAUSED' || state === 'IDLE') openS3Segment();
        break;
      case 'stop':
        if (state === 'LISTENING' && s3) { state = 'FINISHING'; pendingAction = 'stop'; ws.sendJson({ type: 'state', state }); s3.finish(); }
        else if (state === 'PAUSED') { state = 'IDLE'; ws.sendJson({ type: 'session_done', state, segments, fullText: stitchText() }); }
        break;
      case 'discard':
        if (s3) { try { s3.cancel(); } catch {} s3 = null; }
        segments = []; state = 'IDLE'; pendingAction = null;
        ws.sendJson({ type: 'state', state, discarded: true });
        break;
      default:
        ws.sendJson({ type: 'error', message: `Unknown command: ${msg.type}` });
    }
  };

  ws.onClose = () => {
    activeSessions.delete(connId);
    if (s3) { try { s3.cancel(); } catch {} s3 = null; }
  };
}

function serveStatic(reqPath, res) {
  let rel = reqPath === '/' ? '/web/index.html' : reqPath;
  if (rel.startsWith('/sdk/')) rel = '/web/' + rel.slice(5);
  else if (!rel.startsWith('/design-system/') && !rel.startsWith('/web/')) rel = '/web' + rel;

  const full = path.normalize(path.join(PROJECT_ROOT, rel));
  if (!full.startsWith(PROJECT_ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end('Not found'); return; }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  fs.createReadStream(full).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const origin = req.headers.origin || '';
  if (origin && isOriginAllowed(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  else if (ALLOWED_ORIGINS.includes('*')) res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (urlObj.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true, service: 'cosmos-rambler-relay', version: '2.0.0',
      port: PORT, publicMode: PUBLIC_MODE, activeSessions: activeSessions.size,
      maxConcurrent: MAX_CONCURRENT, allowedOrigins: ALLOWED_ORIGINS,
      capabilities: ['biasing_phrases', 'user_preferences', 'voice_editing', 'dual_stream_partials'],
    }));
    return;
  }

  if (urlObj.pathname === '/api/local-paste' && req.method === 'POST') {
    if (PUBLIC_MODE) { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"error":"Disabled in public mode"}'); return; }
    let body = '';
    for await (const c of req) body += c;
    try {
      const r = await fetch('http://127.0.0.1:18802/paste', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      const txt = await r.text();
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      res.end(txt);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `Artemis bridge unreachable: ${err.message}` }));
    }
    return;
  }

  serveStatic(urlObj.pathname, res);
});

server.on('upgrade', (req, socket) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (urlObj.pathname !== '/ws/rambler') { socket.destroy(); return; }

  const origin = req.headers.origin || '';
  if (!isOriginAllowed(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  if (activeSessions.size >= MAX_CONCURRENT || !allowIp(clientIp)) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    socket.destroy();
    return;
  }

  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  handleRamblerSocket(new SimpleWS(socket));
});

server.listen(PORT, HOST, () => {
  console.log(`COSMOS_RAMBLER_RELAY_v2_LISTENING http://${HOST}:${PORT} (publicMode=${PUBLIC_MODE}, maxConcurrent=${MAX_CONCURRENT})`);
});
