import http2 from 'node:http2';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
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

const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';

/**
 * Cosmos Rambler Dual-Stream S3Bidi Session v2.0
 * Opens ONE HTTP/2 TLS connection to speechs3proto2-pa.googleapis.com and multiplexes:
 *   1. Primary stream (beyond-a2a-recognizer + InputBoxInfo[1203] biasing/voice-edit/prefs) -> 100% biased final + editedHistory
 *   2. Optional parallel interim stream (recognizer) -> sub-second word-by-word live streaming partials
 */
export class RamblerS3Session extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = {
      language: options.language || 'en-IN',
      extraLanguages: options.extraLanguages || [],
      triggerApp: options.triggerApp || 'com.cosmos.rambler.web',
      maskOffensiveWords: Boolean(options.maskOffensiveWords),
      inputFormat: options.inputFormat || 'pcm16', // 'pcm16' | 'ogg_opus'
      biasingPhrases: Array.isArray(options.biasingPhrases) ? options.biasingPhrases : [],
      userPreferences: Array.isArray(options.userPreferences) ? options.userPreferences : [],
      surroundingText: options.surroundingText || '',
      cursorText: options.cursorText || null,
      livePartials: options.livePartials !== false,
    };
    this.t0 = Date.now();
    this.client = null;
    this.stream = null;
    this.interimStream = null;
    this.ffmpeg = null;
    this.chunker = new ByteChunker(IDENTITY.CHUNK);
    this.rxBuf = Buffer.alloc(0);
    this.interimRxBuf = Buffer.alloc(0);
    this.ended = false;
    this.closed = false;
    this.finalText = '';
    this.editedHistory = null;
    this.lastIntent = 'DICTATION';
    this.stats = {
      pcmBytesIn: 0,
      oggBytesOut: 0,
      s3FramesSent: 0,
      s3MessagesIn: 0,
      partialsIn: 0,
      firstAudioMs: null,
      firstResponseMs: null,
      finalMs: null,
    };
  }

  elapsedMs() {
    return Math.max(0, Date.now() - this.t0);
  }

  _headers() {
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
    this.t0 = Date.now();
    this.client = http2.connect(IDENTITY.HOST, {
      settings: { enablePush: false },
    });

    this.client.on('error', (err) => {
      if (!this.closed) this._fail(-1, `HTTP/2 session error: ${err.message}`);
    });

    const req = this.client.request(this._headers());
    this.stream = req;

    let earlyStatus = null;
    req.on('response', (headers) => {
      const httpStatus = Number(headers[':status'] || 200);
      const gs = headers['grpc-status'];
      if (httpStatus !== 200 || (gs !== undefined && String(gs) !== '0')) {
        earlyStatus = gs !== undefined ? Number(gs) : grpcStatusOfHttp(httpStatus);
        const gmsg = headers['grpc-message'] ? decodeURIComponent(String(headers['grpc-message'])) : `HTTP ${httpStatus}`;
        this._fail(earlyStatus, gmsg);
      } else {
        this.emit('ready', { elapsedMs: this.elapsedMs() });
      }
    });

    req.on('data', (chunk) => {
      if (this.closed || earlyStatus !== null) return;
      this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
      this._drainRx();
    });

    req.on('trailers', (trailers) => {
      if (this.closed) return;
      const gs = trailers['grpc-status'];
      if (gs !== undefined && String(gs) !== '0') {
        const gmsg = trailers['grpc-message'] ? decodeURIComponent(String(trailers['grpc-message'])) : 'trailer failure';
        this._fail(Number(gs), gmsg);
      }
    });

    req.on('end', () => {
      if (!this.closed) {
        this.stats.finalMs = this.elapsedMs();
        this.closed = true;
        this.emit('done', {
          text: this.finalText,
          editedHistory: this.editedHistory,
          intent: this.lastIntent,
          stats: { ...this.stats },
        });
        this._cleanup();
      }
    });

    req.on('error', (err) => {
      if (!this.closed) this._fail(-1, `gRPC stream error: ${err.message}`);
    });

    // Primary Gemini v3 Rambler header with InputBoxInfo[1203] biasing/context/preferences
    req.write(grpcFrame(s3Header(this.options, this.elapsedMs())));

    // Optional parallel live-partials stream multiplexed on the exact same HTTP/2 connection
    if (this.options.livePartials) {
      try {
        const ireq = this.client.request(this._headers());
        this.interimStream = ireq;
        ireq.on('data', (chunk) => {
          if (this.closed) return;
          this.interimRxBuf = Buffer.concat([this.interimRxBuf, chunk]);
          this._drainInterimRx();
        });
        ireq.on('error', () => { this.interimStream = null; });
        ireq.write(grpcFrame(s3Header({
          ...this.options,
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

    if (this.options.inputFormat === 'pcm16') {
      this._startFfmpeg();
    }
  }

  _startFfmpeg() {
    this.ffmpeg = spawn(
      FFMPEG_BIN,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 's16le',
        '-ar', '16000',
        '-ac', '1',
        '-i', 'pipe:0',
        '-c:a', 'libopus',
        '-b:a', '24k',
        '-vbr', 'on',
        '-application', 'voip',
        '-frame_duration', '20',
        '-page_duration', '20000',
        '-flush_packets', '1',
        '-f', 'ogg',
        'pipe:1',
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );

    this.ffmpeg.stdout.on('data', (oggChunk) => {
      this._writeOggBytes(oggChunk);
    });

    this.ffmpeg.stderr.on('data', (errChunk) => {
      const msg = errChunk.toString('utf8').trim();
      if (msg) this.emit('log', { level: 'warn', msg: `ffmpeg: ${msg}` });
    });

    this.ffmpeg.on('close', () => {
      if (!this.closed && this.ended) {
        this._flushEndOfStream();
      }
    });

    this.ffmpeg.on('error', (err) => {
      if (!this.closed) this._fail(-1, `ffmpeg spawn error: ${err.message}`);
    });
  }

  feed(buf) {
    if (this.closed || this.ended || !buf || !buf.length) return;
    if (this.options.inputFormat === 'pcm16') {
      this.stats.pcmBytesIn += buf.length;
      if (this.ffmpeg && this.ffmpeg.stdin.writable) {
        this.ffmpeg.stdin.write(buf);
      }
    } else {
      this._writeOggBytes(buf);
    }
  }

  _writeOggBytes(oggBuf) {
    if (this.closed || !this.stream || this.stream.closed) return;
    this.stats.oggBytesOut += oggBuf.length;
    for (const c of this.chunker.add(oggBuf)) {
      if (this.stats.firstAudioMs === null) this.stats.firstAudioMs = this.elapsedMs();
      this.stats.s3FramesSent++;
      const frame = grpcFrame(s3Audio(c, this.elapsedMs()));
      this.stream.write(frame);
      if (this.interimStream && !this.interimStream.closed && !this.interimStream.writableEnded) {
        try { this.interimStream.write(frame); } catch {}
      }
    }
  }

  finish() {
    if (this.closed || this.finalText) return;
    this.ended = true;
    if (this.ffmpeg && this.ffmpeg.stdin.writable) {
      this.ffmpeg.stdin.end();
    } else {
      this._flushEndOfStream();
    }
  }

  _flushEndOfStream() {
    if (this.closed || !this.stream || this.stream.closed) return;
    for (const c of this.chunker.drain()) {
      this.stats.s3FramesSent++;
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
    if (this.closed) return;
    this.closed = true;
    this._cleanup();
  }

  _drainInterimRx() {
    while (this.interimRxBuf.length >= 5) {
      const len = this.interimRxBuf.readUInt32BE(1);
      if (this.interimRxBuf[0] !== 0 || len > 4_000_000) { this.interimStream = null; return; }
      if (this.interimRxBuf.length < 5 + len) break;
      const payload = this.interimRxBuf.subarray(5, 5 + len);
      this.interimRxBuf = this.interimRxBuf.subarray(5 + len);
      const msg = decodeS3Response(payload);
      if (msg.kind === 'partial' && !this.finalText) {
        this.stats.partialsIn++;
        this.emit('partial', { text: msg.text, stable: Boolean(msg.stable), elapsedMs: this.elapsedMs() });
      }
    }
  }

  _drainRx() {
    while (this.rxBuf.length >= 5) {
      const compressed = this.rxBuf[0];
      const len = this.rxBuf.readUInt32BE(1);
      if (compressed !== 0) {
        this._fail(-1, 'Unexpected compressed gRPC frame');
        return;
      }
      if (len > 4_000_000) {
        this._fail(-1, `Oversized gRPC frame: ${len}`);
        return;
      }
      if (this.rxBuf.length < 5 + len) break;
      const payload = this.rxBuf.subarray(5, 5 + len);
      this.rxBuf = this.rxBuf.subarray(5 + len);
      this.stats.s3MessagesIn++;
      if (this.stats.firstResponseMs === null) this.stats.firstResponseMs = this.elapsedMs();

      const msg = decodeS3Response(payload);
      if (msg.kind === 'error') {
        this._fail(msg.grpcStatus, msg.message);
        return;
      } else if (msg.kind === 'partial') {
        this.stats.partialsIn++;
        this.emit('partial', { text: msg.text, stable: Boolean(msg.stable), elapsedMs: this.elapsedMs() });
      } else if (msg.kind === 'final') {
        this.finalText = msg.text;
        this.editedHistory = msg.editedHistory || null;
        this.lastIntent = msg.intent;
        this.emit('partial', {
          text: msg.text,
          editedHistory: this.editedHistory,
          isFinalCandidate: true,
          intent: msg.intent,
          elapsedMs: this.elapsedMs(),
        });
        if (this.ended && !this.closed) {
          this.stats.finalMs = this.elapsedMs();
          this.closed = true;
          this.emit('done', {
            text: this.finalText,
            editedHistory: this.editedHistory,
            intent: this.lastIntent,
            stats: { ...this.stats },
          });
          this._cleanup();
          return;
        }
      }
    }
  }

  _fail(grpcStatus, message) {
    if (this.closed) return;
    this.closed = true;
    this.emit('error', { grpcStatus, message, stats: { ...this.stats } });
    this._cleanup();
  }

  _cleanup() {
    try { if (this.ffmpeg && !this.ffmpeg.killed) this.ffmpeg.kill('SIGKILL'); } catch {}
    try { if (this.interimStream && !this.interimStream.closed) this.interimStream.close(); } catch {}
    try { if (this.stream && !this.stream.closed) this.stream.close(); } catch {}
    try { if (this.client && !this.client.closed) this.client.close(); } catch {}
  }
}

