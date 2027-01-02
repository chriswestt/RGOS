// Runs on the audio thread. WebKit can choose a different sample rate when a
// headset connects. Average into mono 16 kHz samples, retaining the fractional
// position across render quanta. No microphone audio is routed to the speakers.
class DictationProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.phase = this.sum = this.count = this.index = this.energy = 0
    this.frame = new Int16Array(800)
  }

  process(inputs) {
    const input = inputs[0]?.[0]
    if (!input) return true
    for (const value of input) {
      this.sum += value
      this.count++
      this.phase += 16000
      if (this.phase < sampleRate) continue
      this.phase -= sampleRate
      const sample = this.sum / this.count
      this.sum = this.count = 0
      this.energy += sample * sample
      this.frame[this.index++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767)
      if (this.index === this.frame.length) {
        const pcm = this.frame.buffer
        this.port.postMessage({ pcm, rms: Math.sqrt(this.energy / this.index) }, [pcm])
        this.frame = new Int16Array(800)
        this.index = this.energy = 0
      }
    }
    return true
  }
}
registerProcessor('dictation', DictationProcessor)
