class RamblerAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.acc = 0;
    this.outBuf = new Int16Array(512); // 32ms @ 16kHz
    this.outIdx = 0;
    this.noiseFloor = 0.004;
    this.active = true;
    this.port.onmessage = (ev) => {
      if (ev.data && typeof ev.data.active === 'boolean') this.active = ev.data.active;
    };
  }

  process(inputs) {
    if (!this.active) return true;
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];

    for (let i = 0; i < ch.length; i++) {
      this.acc += 1;
      if (this.acc >= this.ratio) {
        this.acc -= this.ratio;
        const s = Math.max(-1, Math.min(1, ch[i]));
        this.outBuf[this.outIdx++] = s < 0 ? s * 0x8000 : s * 0x7fff;

        if (this.outIdx === this.outBuf.length) {
          let sumSq = 0;
          for (let j = 0; j < this.outBuf.length; j++) {
            const v = this.outBuf[j] / 32768;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / this.outBuf.length);
          this.noiseFloor = rms < this.noiseFloor
            ? this.noiseFloor * 0.92 + rms * 0.08
            : Math.min(0.08, this.noiseFloor * 0.996 + rms * 0.004);
          const snr = rms / Math.max(0.003, this.noiseFloor * 2.2);
          const level = Math.max(0, Math.min(1, (snr - 0.8) / 4.2));

          const copy = new Int16Array(this.outBuf);
          this.port.postMessage({ pcm: copy.buffer, level }, [copy.buffer]);
          this.outIdx = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('rambler-audio-processor', RamblerAudioProcessor);
