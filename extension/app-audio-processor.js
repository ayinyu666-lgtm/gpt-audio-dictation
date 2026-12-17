/* Windows loopback is 48 kHz mono s16le. The site receives 16 kHz mono.
 * Run on the audio thread, without timers or work on the page's main thread. */
class AppAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = new Float32Array(1 << 19);
    this.mask = this.samples.length - 1;
    this.written = this.read = this.reported = this.starved = 0;
    this.lowByte = null;
    // Low-pass at 7 kHz before 3:1 decimation. Normalize for unity DC gain.
    this.kernel = new Float32Array(63);
    let sum = 0;
    for (let i = 0; i < this.kernel.length; i++) {
      const x = (i - 31) * Math.PI;
      const tap = (x ? Math.sin(x * 7 / 24) / x : 7 / 24) * (0.5 + 0.5 * Math.cos(x / 31));
      this.kernel[i] = tap;
      sum += tap;
    }
    for (let i = 0; i < this.kernel.length; i++) this.kernel[i] /= sum;
    this.port.onmessage = ({ ports }) => {
      this.input = ports[0];
      this.input.onmessage = event => this.push(event.data);
    };
  }

  push(bytes) {
    if (this.failed) return;
    if (this.written - this.read + Math.ceil(bytes.length / 2) > this.samples.length) {
      this.failed = true;
      this.input.close();
      this.port.postMessage({ type: 'error', message: '电脑长时间未处理应用音频，已停止。请重新选择音源。' });
      return;
    }
    let i = 0;
    if (this.lowByte != null && bytes.length) {
      this.append(this.lowByte | (bytes[i++] << 8));
      this.lowByte = null;
    }
    for (; i + 1 < bytes.length; i += 2) this.append(bytes[i] | (bytes[i + 1] << 8));
    if (i < bytes.length) this.lowByte = bytes[i];
    if ((!this.reported && this.written >= 8640) || this.written - this.reported >= 48000) {
      this.reported = this.written;
      this.port.postMessage({ type: 'samples', received: this.written, played: this.read, starved: this.starved });
    }
  }

  append(value) {
    this.samples[this.written++ & this.mask] = ((value << 16) >> 16) / 32768;
  }

  process(_inputs, outputs) {
    if (this.failed) return false;
    if (!this.reported) return true;
    const out = outputs[0][0];
    const { samples, mask, kernel } = this;
    let read = this.read;
    for (let i = 0; i < out.length; i++) {
      if (this.written - read < kernel.length) {
        this.starved += out.length - i;
        break;
      }
      let value = 0;
      for (let j = 0; j < kernel.length; j++) value += samples[(read + j) & mask] * kernel[j];
      out[i] = value;
      read += 3;
    }
    this.read = read;
    return true;
  }
}
registerProcessor('gad-app-audio', AppAudioProcessor);
