let Tone

export class AudioManager {
  constructor() {
    this.enabled = true
    this.tracks = new Map()
    if (typeof Audio !== 'undefined') {
      for (const name of ['shrine', 'void', 'punch']) {
        const track = new Audio('/assets/' + name + '.mp3')
        track.volume = 0.8
        this.tracks.set(name, track)
      }
    }
    this.initialized = false
    this.masterGain = null
    this.synths = {}
  }

  async init() {
    if (this.initialized) return
    try {
      Tone ??= await import('tone')
      await Tone.start()
      this.masterGain = new Tone.Gain(0.5).toDestination()

      // Move: soft wooden click — piece placed on board
      this.synths.move = new Tone.Synth({
        oscillator: { type: 'sine' },
        envelope: { attack: 0.002, decay: 0.08, sustain: 0, release: 0.05 }
      }).connect(this.masterGain)

      // Capture: layered retro chess sounds — wooden thud + clack + subtle scrape
      // Layer 1: Low wooden thud (piece hitting board)
      this.synths.captureThud = new Tone.MembraneSynth({
        pitchDecay: 0.02,
        octaves: 4,
        oscillator: { type: 'sine' },
        envelope: { attack: 0.001, decay: 0.12, sustain: 0, release: 0.08 }
      }).connect(this.masterGain)

      // Layer 2: Wooden clack (piece-on-piece impact)
      this.synths.captureClack = new Tone.Synth({
        oscillator: { type: 'triangle' },
        envelope: { attack: 0.001, decay: 0.06, sustain: 0, release: 0.04 }
      }).connect(this.masterGain)

      // Layer 3: Noise burst (the crisp "tok" sound)
      this.synths.captureNoise = new Tone.NoiseSynth({
        noise: { type: 'white' },
        envelope: { attack: 0.001, decay: 0.04, sustain: 0, release: 0.02 }
      }).connect(this.masterGain)

      // Layer 4: Sub-bass thump (the weight of the capture)
      this.synths.captureSub = new Tone.MembraneSynth({
        pitchDecay: 0.03,
        octaves: 6,
        oscillator: { type: 'sine' },
        envelope: { attack: 0.001, decay: 0.15, sustain: 0, release: 0.1 }
      }).connect(this.masterGain)

      // Check: sharp alert tone
      this.synths.check = new Tone.Synth({
        oscillator: { type: 'triangle' },
        envelope: { attack: 0.001, decay: 0.15, sustain: 0, release: 0.1 }
      }).connect(this.masterGain)

      // Game over: descending tones
      this.synths.gameOver = new Tone.Synth({
        oscillator: { type: 'triangle' },
        envelope: { attack: 0.01, decay: 0.3, sustain: 0.2, release: 0.5 }
      }).connect(this.masterGain)

      this.initialized = true
    } catch (e) {
      console.warn('Audio init failed:', e)
    }
  }

  playMove() {
    if (!this.enabled || !this.initialized) return
    try {
      // Soft wooden tap — piece placed gently
      this.synths.move.triggerAttackRelease('E5', '32n', Tone.now(), 0.3)
    } catch { /* Audio may already be suspended or disposed. */ }
  }

  playCapture() {
    if (!this.enabled || !this.initialized) return
    try {
      const now = Tone.now()

      // Layer 1: Low wooden thud — the weight
      this.synths.captureThud.triggerAttackRelease('C2', '16n', now, 0.6)

      // Layer 2: Wooden clack — piece hitting piece
      this.synths.captureClack.triggerAttackRelease('A4', '32n', now + 0.005, 0.4)

      // Layer 3: Crisp noise burst — the "tok"
      this.synths.captureNoise.triggerAttackRelease('32n', now + 0.003, 0.35)

      // Layer 4: Sub bass thump — the impact weight
      this.synths.captureSub.triggerAttackRelease('E1', '16n', now + 0.01, 0.5)
    } catch { /* Audio may already be suspended or disposed. */ }
  }

  playCheck() {
    if (!this.enabled || !this.initialized) return
    try {
      const now = Tone.now()
      this.synths.check.triggerAttackRelease('C6', '16n', now, 0.4)
      setTimeout(() => {
        this.synths.check.triggerAttackRelease('E6', '16n', Tone.now(), 0.3)
      }, 80)
    } catch { /* Audio may already be suspended or disposed. */ }
  }

  playGameOver() {
    if (!this.enabled || !this.initialized) return
    try {
      this.synths.gameOver.triggerAttackRelease('C4', '4n', Tone.now(), 0.3)
      setTimeout(() => this.synths.gameOver.triggerAttackRelease('G3', '4n', Tone.now(), 0.25), 200)
      setTimeout(() => this.synths.gameOver.triggerAttackRelease('E3', '2n', Tone.now(), 0.2), 400)
    } catch { /* Audio may already be suspended or disposed. */ }
  }

  // Legacy aliases — map to retro chess sounds
  playHit() { this.playCapture() }
  playWhoosh() { this.playMove() }
  playBassImpact() { this.playCapture() }
  playExplosion() { this.playCapture() }
  playSlowMoWhoosh() { this.playMove() }

  playSceneTrack(name) {
    const track = this.tracks.get(name)
    if (!track || !this.enabled) return
    track.currentTime = 0
    track.play()?.catch(() => {}) // Browser may still require a user gesture.
    return () => track.pause()
  }

  setVolume(v) {
    for (const track of this.tracks.values()) track.volume = Math.max(0, Math.min(1, v))
    if (this.masterGain) this.masterGain.gain.rampTo(Math.max(0, Math.min(1, v)), 0.1)
  }

  setEnabled(enabled) {
    this.enabled = enabled
    if (!enabled) for (const track of this.tracks.values()) track.pause()
  }

  dispose() {
    for (const track of this.tracks.values()) track.pause()
    Object.values(this.synths).forEach(s => { try { s.dispose() } catch { /* Audio may already be suspended or disposed. */ } })
    if (this.masterGain) try { this.masterGain.dispose() } catch { /* Audio may already be suspended or disposed. */ }
    this.initialized = false
  }
}
