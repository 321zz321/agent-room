// Turns the microphone into what AssemblyAI streaming expects: 16 kHz, 16-bit little-endian mono
// PCM, posted to the page in ~100 ms chunks.
class Pcm16Processor extends AudioWorkletProcessor {
  constructor({ processorOptions = {} } = {}) {
    super();
    this.ratio = sampleRate / (processorOptions.targetRate || 16000);
    this.chunk = new Int16Array(Math.round((processorOptions.targetRate || 16000) * 0.1));
    this.filled = 0;
    this.pos = 0; // fractional read position carried between blocks
    this.acc = 0;
    this.count = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    // Box-filter downsampling: average the source samples that fall into each target sample.
    for (let i = 0; i < input.length; i++) {
      this.acc += input[i];
      this.count++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const v = Math.max(-1, Math.min(1, this.acc / this.count));
        this.acc = 0;
        this.count = 0;
        this.chunk[this.filled++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.filled === this.chunk.length) {
          this.port.postMessage(this.chunk.buffer.slice(0));
          this.filled = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm16', Pcm16Processor);
