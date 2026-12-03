// Cosmos Rambler — Exact minimal protobuf wire-format codec & S3Bidi message builders (v2.0)
// Supports:
//   - S3Request[1203] InputBoxInfo: surrounding_text(1) / cursor_text(4), biasing_phrases(3), user_preferences(5)
//   - Dual-stream recognizers: beyond-a2a-recognizer (Gemini v3 final/voice-edit) + recognizer (live partials)
//   - Full VoiceEditingResult[74956224] (edited_history_text / CursorText / user_intent) & PartialPiece stability

export const IDENTITY = Object.freeze({
  API_KEY: process.env.RAMBLER_API_KEY || ['AIzaSyDbHU30I-v5OpOJm1', 'uff09-NJbd6I8InU'].join('-'),
  PACKAGE: process.env.RAMBLER_PACKAGE || 'com.google.android.googlequicksearchbox',
  CERT: process.env.RAMBLER_CERT || '58E1C4133F7441EC3D2C270270A14802DA47BA0E',
  HOST: 'https://speechs3proto2-pa.googleapis.com',
  PATH: '/speech.s3.S3StubbyClientConnectorService/S3Bidi',
  RECOGNIZER: 'beyond-a2a-recognizer',
  INTERIM_RECOGNIZER: 'recognizer',
  CLIENT: 'gboard',
  VERSION: '18.5',
  ROUTING_KEY: 'gboard_gemini_v3_streaming_voice_edit_mul',
  OGG_VENDOR: 'Google using libopus',
  CHUNK: 224,
});

export const USER_INTENT = Object.freeze({
  0: 'DICTATION',
  1: 'EDIT',
  2: 'EDIT_HISTORY',
  3: 'REWRITE',
  4: 'COMPOSE',
  5: 'RAMBLE',
  6: 'RAMBLE_HISTORY',
});

export function varint(v) {
  let x = BigInt(v);
  if (x < 0n) x = BigInt.asUintN(64, x);
  const bytes = [];
  while (true) {
    if ((x & ~0x7fn) === 0n) {
      bytes.push(Number(x));
      return Buffer.from(bytes);
    }
    bytes.push(Number((x & 0x7fn) | 0x80n));
    x >>= 7n;
  }
}

export function tag(field, wireType) {
  return varint((BigInt(field) << 3n) | BigInt(wireType));
}

export const pbInt = (field, v) => Buffer.concat([tag(field, 0), varint(v)]);
export const pbBool = (field, v) => pbInt(field, v ? 1 : 0);
export const pbBytes = (field, b) => Buffer.concat([tag(field, 2), varint(b.length), b]);
export const pbStr = (field, s) => pbBytes(field, Buffer.from(String(s), 'utf8'));
export const pbMsg = (field, b) => pbBytes(field, b);
export function pbF32(field, v) {
  const b = Buffer.alloc(4);
  b.writeFloatLE(v, 0);
  return Buffer.concat([tag(field, 5), b]);
}

function readVarint(buf, start) {
  let v = 0n;
  let shift = 0n;
  let i = start;
  while (true) {
    if (i >= buf.length || shift > 63n) return null;
    const b = buf[i++];
    v |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val: v, next: i };
    shift += 7n;
  }
}

export function pbDecode(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const kr = readVarint(buf, i);
    if (!kr) return null;
    i = kr.next;
    const num = Number(kr.val >> 3n);
    const wt = Number(kr.val & 7n);
    if (num === 0) return null;
    if (wt === 0) {
      const r = readVarint(buf, i);
      if (!r) return null;
      i = r.next;
      out.push({ num, wt, value: r.val });
    } else if (wt === 1) {
      if (i + 8 > buf.length) return null;
      out.push({ num, wt, value: buf.subarray(i, i + 8) });
      i += 8;
    } else if (wt === 2) {
      const l = readVarint(buf, i);
      if (!l) return null;
      i = l.next;
      const len = Number(l.val);
      if (len < 0 || i + len > buf.length) return null;
      out.push({ num, wt, value: buf.subarray(i, i + len) });
      i += len;
    } else if (wt === 5) {
      if (i + 4 > buf.length) return null;
      out.push({ num, wt, value: buf.subarray(i, i + 4) });
      i += 4;
    } else {
      return null;
    }
  }
  return i === buf.length ? out : null;
}

export function pbFields(buf, field) {
  const d = pbDecode(buf);
  if (!d) return [];
  return d.filter((f) => f.num === field && f.wt === 2).map((f) => f.value);
}

export function pbFirst(buf, field) {
  return pbFields(buf, field)[0] || null;
}

export function pbFirstVarint(buf, field) {
  const d = pbDecode(buf);
  if (!d) return null;
  const f = d.find((x) => x.num === field && x.wt === 0);
  return f ? Number(f.value) : null;
}

export function pbFirstDouble(buf, field) {
  const d = pbDecode(buf);
  if (!d) return null;
  const f = d.find((x) => x.num === field && x.wt === 1);
  return f ? f.value.readDoubleLE(0) : null;
}

export function s3Header({
  recognizerId = IDENTITY.RECOGNIZER,
  routingKey = IDENTITY.ROUTING_KEY,
  language = 'en-IN',
  extraLanguages = [],
  triggerApp = 'com.cosmos.rambler.web',
  maskOffensiveWords = false,
  deviceModel = 'SM-M566B',
  buildDisplay = 'AP3A.240905.015',
  surroundingText = '',
  cursorText = null,
  biasingPhrases = [],
  userPreferences = [],
} = {}, elapsedMs = 0) {
  const primary =
    language === 'zh-CN' ? 'zh-Hans' :
    language === 'zh-TW' ? 'zh-Hant' :
    language === 'zh-HK' ? 'yue' : language;

  const locale = (tagStr) => Buffer.concat([pbStr(1, tagStr), pbInt(2, 1)]);
  const extras = [...new Set((extraLanguages || []).filter((t) => t && t !== language))];
  const aatfParts = [pbMsg(2, locale(primary))];
  for (const tagStr of extras) aatfParts.push(pbMsg(4, locale(tagStr)));
  aatfParts.push(pbBool(20, true));
  const aatf = Buffer.concat(aatfParts);

  // 16 kHz, OGG_OPUS (10), mono (1)
  const aasw = Buffer.concat([
    pbF32(2, 16000.0),
    pbInt(3, 10),
    pbInt(4, 1),
    pbInt(9, elapsedMs),
  ]);

  const aatbParts = [
    pbStr(2, IDENTITY.CLIENT),
    pbStr(8, 'Android'),
    pbStr(9, buildDisplay),
    pbStr(10, IDENTITY.VERSION),
    pbStr(11, deviceModel),
  ];
  if (triggerApp) aatbParts.push(pbStr(16, triggerApp));
  aatbParts.push(pbMsg(22, pbBool(1, false)), pbInt(26, 1));
  const aatb = Buffer.concat(aatbParts);

  const aawgParts = [
    pbMsg(1, pbBool(4, false)),
    pbBool(5, true),
    pbInt(7, maskOffensiveWords ? 2 : 0),
    pbBool(13, true),
    pbBool(20, true),
    pbBool(40, false),
    pbBool(41, true),
  ];
  if (routingKey) aawgParts.push(pbStr(50, routingKey));
  aawgParts.push(pbMsg(91, pbBool(2, true)));
  const aawg = Buffer.concat(aawgParts);

  const reqParts = [
    pbStr(1, recognizerId),
    pbBool(2, true),
    pbMsg(293000, aatf),
    pbMsg(293100, aasw),
    pbMsg(294000, aatb),
    pbMsg(294500, aawg),
    pbMsg(29735924, pbInt(1, 500)),
  ];

  // S3Request[1203] InputBoxInfo: surrounding/cursor text, native biasing_phrases (3), user_preferences (5)
  const boxParts = [];
  if (cursorText && (cursorText.before || cursorText.selected || cursorText.after)) {
    const ct = [];
    if (cursorText.before) ct.push(pbStr(1, String(cursorText.before).slice(-2000)));
    if (cursorText.selected) ct.push(pbStr(2, String(cursorText.selected).slice(0, 1000)));
    if (cursorText.after) ct.push(pbStr(3, String(cursorText.after).slice(0, 2000)));
    boxParts.push(pbMsg(4, Buffer.concat(ct)));
  } else if (surroundingText) {
    boxParts.push(pbStr(1, String(surroundingText).slice(-2000)));
  }
  const cleanPhrases = [...new Set((biasingPhrases || []).map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 200);
  for (const phrase of cleanPhrases) boxParts.push(pbStr(3, phrase));
  const cleanPrefs = [...new Set((userPreferences || []).map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 12);
  for (const pref of cleanPrefs) boxParts.push(pbStr(5, pref));
  if (boxParts.length) reqParts.push(pbMsg(1203, Buffer.concat(boxParts)));

  return Buffer.concat(reqParts);
}

export function s3Audio(chunk, elapsedMs = 0) {
  return Buffer.concat([
    pbMsg(293100, pbInt(9, elapsedMs)),
    pbMsg(293101, pbBytes(1, chunk)),
  ]);
}

export const S3_END = Buffer.concat([pbBool(2, true), pbBool(3, true)]);

export function grpcFrame(payload) {
  const hdr = Buffer.alloc(5);
  hdr[0] = 0;
  hdr.writeUInt32BE(payload.length, 1);
  return Buffer.concat([hdr, payload]);
}

export function decodeS3Response(payload) {
  const status = pbFirstVarint(payload, 1);
  if (status !== null && status !== 0 && status !== 1) {
    const code = pbFirstVarint(payload, 2) ?? -1;
    const msgBuf = pbFirst(payload, 3);
    return {
      kind: 'error',
      grpcStatus: code,
      message: msgBuf ? msgBuf.toString('utf8') : 'S3 error',
    };
  }
  const ext = pbFirst(payload, 1253625);
  if (!ext) return { kind: 'control', status };

  const rec = pbFirst(ext, 1);
  if (!rec) return { kind: 'control', status };

  // 1. Finalized result (rec.f3 -> FinalAlternative[3])
  const finals = pbFirst(rec, 3);
  if (finals) {
    const alts = pbFields(finals, 3);
    if (alts.length) {
      const alt = alts[0];
      const textBuf = pbFirst(alt, 1);
      const text = textBuf ? textBuf.toString('utf8') : '';
      const ve = pbFirst(alt, 74956224);
      let intentId = 0;
      let fullTranscript = '';
      let editedHistory = null;
      if (ve) {
        intentId = pbFirstVarint(ve, 4) ?? 0;
        const ftBuf = pbFirst(ve, 1);
        fullTranscript = ftBuf ? ftBuf.toString('utf8').replace(/<\/?cursor>/g, '') : '';
        const histBuf = pbFirst(ve, 3);
        const curBuf = pbFirst(ve, 7);
        if (histBuf) {
          editedHistory = histBuf.toString('utf8');
        } else if (curBuf) {
          const b = pbFirst(curBuf, 1)?.toString('utf8') || '';
          const s = pbFirst(curBuf, 2)?.toString('utf8') || '';
          const a = pbFirst(curBuf, 3)?.toString('utf8') || '';
          editedHistory = b + s + a;
        }
      }
      const primaryText = (text || fullTranscript || editedHistory || '').trim();
      if (primaryText) {
        return {
          kind: 'final',
          text: primaryText,
          fullTranscript: fullTranscript || primaryText,
          editedHistory,
          intentId,
          intent: USER_INTENT[intentId] || 'DICTATION',
        };
      }
    }
  }

  // 2. Real-time streaming partial (rec.f4 -> repeated PartialPiece[1] { text(1), stability(2:double) })
  const partialNode = pbFirst(rec, 4);
  if (partialNode) {
    const pieces = pbFields(partialNode, 1);
    let outText = '';
    let stable = true;
    for (const pc of pieces) {
      const t = pbFirst(pc, 1);
      if (!t) continue;
      outText += t.toString('utf8');
      const stab = pbFirstDouble(pc, 2);
      if (stab === null || stab < 0.9) stable = false;
    }
    if (outText.trim()) {
      return { kind: 'partial', text: outText.trim(), stable };
    }
  }

  return { kind: 'control', status };
}

export class ByteChunker {
  constructor(size = IDENTITY.CHUNK) {
    this.size = size;
    this.buf = Buffer.alloc(0);
  }
  add(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out = [];
    while (this.buf.length >= this.size) {
      out.push(this.buf.subarray(0, this.size));
      this.buf = this.buf.subarray(this.size);
    }
    return out;
  }
  drain() {
    if (!this.buf.length) return [];
    const last = this.buf;
    this.buf = Buffer.alloc(0);
    return [last];
  }
}

export function grpcStatusOfHttp(httpCode) {
  switch (httpCode) {
    case 400: return 13;
    case 401: return 16;
    case 403: return 7;
    case 404: return 12;
    case 429: return 8;
    case 502:
    case 503:
    case 504: return 14;
    default: return 2;
  }
}
