export class GhostPiece {
  constructor(pieceRenderer, piece, color, x, y, size) {
    this.pieceRenderer = pieceRenderer
    this.piece = piece
    this.color = color
    this.x = x
    this.y = y
    this.size = size
    this.scaleX = 1
    this.scaleY = 1
    this.rotation = 0
    this.alpha = 1
    this.height = 0
    this.shadowAlpha = 0.15
    this.trail = []
    this.config = null
    this.travelAngle = 0
    this.dustParticles = []
  }

  setConfig(config, travelAngle) {
    this.config = config
    this.travelAngle = travelAngle
  }

  applyTransform(ctx) {
    const cx = this.x + this.size / 2
    const cy = this.y + this.size / 2

    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(this.rotation)
    ctx.scale(this.scaleX, this.scaleY)
    ctx.translate(-cx, -cy)
    ctx.globalAlpha = this.alpha
  }

  restoreTransform(ctx) {
    ctx.restore()
  }

  draw(ctx) {
    this.applyTransform(ctx)
    this.pieceRenderer.drawPiece(ctx, this.piece, this.color, this.x, this.y, this.size)
    this.restoreTransform(ctx)
  }

  drawTrail(ctx, color) {
    if (this.trail.length < 2) return

    const trailColor = color === 1 ? '#ffffff' : '#222222'

    // Sanitize inputs: a transiently negative height or a NaN alpha must not
    // leak into canvas state (globalAlpha assignments outside [0,1] are IGNORED
    // by the canvas, which silently leaves a stale alpha on the context).
    const height = Number.isFinite(this.height) && this.height > 0 ? this.height : 0
    const baseAlpha = Number.isFinite(this.alpha) ? Math.min(Math.max(this.alpha, 0), 1) : 0

    ctx.save()
    ctx.globalCompositeOperation = 'source-over'

    for (let i = 1; i < this.trail.length; i++) {
      const t = i / this.trail.length
      const prev = this.trail[i - 1]
      const curr = this.trail[i]
      const alpha = Math.min(Math.max(t * 0.12 * (1 - height * 0.5) * baseAlpha, 0), 1)

      ctx.globalAlpha = alpha
      ctx.strokeStyle = trailColor
      ctx.lineWidth = this.size * 0.15 * t
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(prev.x + this.size / 2, prev.y + this.size / 2)
      ctx.lineTo(curr.x + this.size / 2, curr.y + this.size / 2)
      ctx.stroke()
    }
    ctx.restore()
  }

  drawShadow(ctx) {
    // HARDENED: ctx.ellipse() throws IndexSizeError when a radius is negative.
    // A ghost with a transiently negative `height` (first animation frame with a
    // slightly negative elapsed time, an interrupted effect, or a bad duration)
    // used to throw straight out of the render loop: requestAnimationFrame was
    // never re-scheduled, the canvas froze with NO pieces visible, and the game
    // kept playing with sound — the "pieces vanish mid-game" bug. A draw call
    // must NEVER throw, so every input is sanitized and every radius clamped.
    const size = Number.isFinite(this.size) && this.size > 0 ? this.size : 1
    const height = Number.isFinite(this.height) && this.height > 0 ? this.height : 0
    const shadowAlpha = Number.isFinite(this.shadowAlpha)
      ? Math.min(Math.max(this.shadowAlpha, 0), 1)
      : 0.15
    const x = Number.isFinite(this.x) ? this.x : 0
    const y = Number.isFinite(this.y) ? this.y : 0

    const cx = x + size / 2
    const shadowY = y + size + 4 - height * 22 * 0.55
    // Clamp radii to a small positive minimum — ellipse() rejects anything < 0
    // (and a zero-radius ellipse is visually identical to a skipped one anyway).
    const shadowW = Math.max(0.5, size * (0.45 + height * 0.18))
    const shadowH = Math.max(0.5, size * 0.055 * (1 + height * 0.6))

    ctx.save()
    ctx.globalAlpha = shadowAlpha * 0.5
    ctx.fillStyle = 'rgba(0, 0, 0, 0.5)'
    ctx.beginPath()
    ctx.ellipse(cx, shadowY, shadowW, shadowH, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  drawDust(ctx) {
    if (this.dustParticles.length === 0) return
    ctx.save()
    ctx.globalCompositeOperation = 'source-over'
    for (const p of this.dustParticles) {
      if (p.alpha <= 0.01) continue
      // ctx.arc() also throws IndexSizeError for negative radii — clamp.
      const r = Number.isFinite(p.size) ? Math.max(0, p.size) : 0
      if (r === 0) continue
      const alpha = Number.isFinite(p.alpha) ? Math.min(Math.max(p.alpha, 0), 1) : 0
      const px = Number.isFinite(p.x) ? p.x : 0
      const py = Number.isFinite(p.y) ? p.y : 0
      ctx.globalAlpha = alpha
      ctx.fillStyle = p.color
      ctx.beginPath()
      ctx.arc(px, py, r, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()
  }

  updateDust(dt) {
    for (let i = this.dustParticles.length - 1; i >= 0; i--) {
      const p = this.dustParticles[i]
      p.life -= dt
      p.alpha = Math.max(0, p.life / p.maxLife)
      p.x += p.vx * dt
      p.y += p.vy * dt
      if (p.life <= 0) {
        this.dustParticles.splice(i, 1)
      }
    }
  }
}
