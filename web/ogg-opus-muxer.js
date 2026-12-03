/**
 * Pure-JS RFC 7845 Ogg/Opus Stream Muxer (Zero ffmpeg, Zero WASM, ~110 lines)
 * Wraps raw Opus frames from browser WebCodecs AudioEncoder ({codec:'opus', sampleRate:16000, numberOfChannels:1})
 * into byte-exact Ogg pages with CRC32 and "Google using libopus" OpusTags vendor string
 * ready for direct streaming to Google Rambler S3Bidi (224-byte chunks).
 */

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let r = i << 24;
  for (let j = 0; j < 8; j++) {
    r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
  }
  CRC_TABLE[i] = r >>> 0;
}

function oggCrc32(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

export class OggOpusMuxer {
  constructor({ sampleRate = 16000, channels = 1, preSkip = 312, vendor = 'Google using libopus' } = {}) {
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.preSkip = preSkip;
    this.vendor = vendor;
    this.serial = (Math.random() * 0xffffffff) >>> 0;
    this.pageSeq = 0;
    this.granule = 0n;
    this.headersEmitted = false;
  }

  _makePage(packet, headerType, granulePos) {
    const segs = [];
    let rem = packet.length;
    while (rem >= 255) { segs.push(255); rem -= 255; }
    segs.push(rem);

    const page = new Uint8Array(27 + segs.length + packet.length);
    const dv = new DataView(page.buffer);
    // "OggS"
    page[0] = 0x4f; page[1] = 0x67; page[2] = 0x67; page[3] = 0x53;
    page[4] = 0; // version
    page[5] = headerType;
    dv.setBigUint64(6, granulePos, true);
    dv.setUint32(14, this.serial, true);
    dv.setUint32(18, this.pageSeq++, true);
    dv.setUint32(22, 0, true); // CRC placeholder
    page[26] = segs.length;
    page.set(segs, 27);
    page.set(packet, 27 + segs.length);

    dv.setUint32(22, oggCrc32(page), true);
    return page;
  }

  emitHeaders() {
    if (this.headersEmitted) return new Uint8Array(0);
    this.headersEmitted = true;

    // 1. OpusHead (19 bytes)
    const head = new Uint8Array(19);
    const hdv = new DataView(head.buffer);
    head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
    head[8] = 1; // version
    head[9] = this.channels;
    hdv.setUint16(10, this.preSkip, true);
    hdv.setUint32(12, this.sampleRate, true);
    hdv.setInt16(16, 0, true); // output gain
    head[18] = 0; // channel mapping family

    // 2. OpusTags
    const enc = new TextEncoder();
    const vBytes = enc.encode(this.vendor);
    const tags = new Uint8Array(8 + 4 + vBytes.length + 4);
    const tdv = new DataView(tags.buffer);
    tags.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0); // "OpusTags"
    tdv.setUint32(8, vBytes.length, true);
    tags.set(vBytes, 12);
    tdv.setUint32(12 + vBytes.length, 0, true); // 0 user comments

    const p0 = this._makePage(head, 0x02, 0n); // BOS
    const p1 = this._makePage(tags, 0x00, 0n);
    const out = new Uint8Array(p0.length + p1.length);
    out.set(p0, 0);
    out.set(p1, p0.length);
    return out;
  }

  /** Wrap one encoded Opus packet (default 20ms = 960 samples at 48kHz Opus clock). */
  muxPacket(opusBytes, durationSamples48k = 960n, isEos = false) {
    const hdr = this.headersEmitted ? new Uint8Array(0) : this.emitHeaders();
    this.granule += BigInt(durationSamples48k);
    const page = this._makePage(opusBytes, isEos ? 0x04 : 0x00, this.granule);
    if (!hdr.length) return page;
    const out = new Uint8Array(hdr.length + page.length);
    out.set(hdr, 0);
    out.set(page, hdr.length);
    return out;
  }

  finish() {
    return this._makePage(new Uint8Array(0), 0x04, this.granule);
  }
}
