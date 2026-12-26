import { Piece } from '../core/ChessTypes.js'
import { Camera } from './Camera.js'
import { resolveCaptureTier } from './CaptureAnimations.js'
import { MoveScene, directCheck } from './MoveScene.js'

export class AnimationManager {
  constructor(canvasRenderer, pieceRenderer, engine, audioManager) {
    this.canvasRenderer = canvasRenderer
    this.pieceRenderer = pieceRenderer
    this.engine = engine
    this.audioManager = audioManager
    this.camera = new Camera(canvasRenderer)
    this.cancelAll()
  }

  cancelAll() {
    // Resolve even if the browser has suspended animation frames. A replaced
    // scene's callback can never clear the new scene or play its impact sound.
    clearTimeout(this.deadline)
    this.stopTrack?.()
    this.stopTrack = null
    this.finish?.()
    this.finish = null
    this.scene = null
    this.ghostPieces = []
    this.pieceRenderer.ghostPiece = null
    this.pieceRenderer.victimGhostPiece = null
    this.pieceRenderer.moveAnim = null
    this.captureEffect = null
    this.captureTier = null
  }

  getCamera() {
    return this.camera
  }
  getGhostPieces() {
    return this.ghostPieces
  }
  getTrails() {
    return []
  }

  getCaptureEffects() {
    if (this.captureEffect?.finished) {
      this.captureEffect = null
      this.captureTier = null
    }
    if (!this.captureEffect) return null
    return { tier: this.captureTier, effect: this.captureEffect, progress: this.captureEffect.t }
  }

  center(sq, orientation) {
    const { squareSize, boardOffsetX, boardOffsetY } = this.canvasRenderer
    const { file, rank } = this.canvasRenderer.squareToCoord(sq, orientation)
    return {
      x: boardOffsetX + (file + 0.5) * squareSize,
      y: boardOffsetY + (rank + 0.5) * squareSize,
      size: squareSize * this.pieceRenderer.drawScale
    }
  }

  // Both players and both bots use the engine's successful move and the
  // pre-move position, including the off-destination victim of en passant.
  playCommitted(move, before, orientation) {
    const { from, to, piece, captured } = move
    const victimSq = captured && !before.board[to] ? (from & 56) + (to % 8) : to
    const args = {
      from,
      to,
      piece,
      color: before.colors[from],
      orientation,
      victimSq,
      victimPiece: captured,
      victimColor: before.colors[victimSq]
    }
    return captured ? this.animateCapture(args) : this.animateMove(args)
  }

  animateCapture(move) {
    return this.animateMove(move)
  }

  async animateMove(move) {
    this.cancelAll()
    const { from, to, piece, orientation = 1, victimPiece, victimSq = to } = move
    const check = directCheck(this.engine, piece, to)
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const tier = victimPiece ? resolveCaptureTier(piece, victimPiece, false, false, from, to) : null
    const scene = new MoveScene(
      this.pieceRenderer,
      { ...move, tier },
      this.center(from, orientation),
      this.center(to, orientation),
      this.center(victimSq, orientation),
      check,
      reduced
    )

    // Castling commits both pieces together. Slide the rook beneath
    // the king on the same timeline and release both squares together.
    if (piece === Piece.KING && Math.abs(to - from) === 2) {
      const right = to > from
      const rookTo = from + (right ? 1 : -1)
      scene.castle = {
        square: rookTo,
        from: this.center(from + (right ? 3 : -4), orientation),
        to: this.center(rookTo, orientation)
      }
    }
    this.scene = scene
    this.ghostPieces = [scene]
    this.pieceRenderer.ghostPiece = scene
    this.pieceRenderer.moveAnim = { fromSq: from, toSq: to, isCapture: !!victimPiece }
    if (victimPiece) {
      this.captureTier = tier
      this.captureEffect = scene
    }
    const start = performance.now()
    if (scene.track) this.stopTrack = this.audioManager?.playSceneTrack?.(scene.track)
    let hit = false
    return new Promise((resolve) => {
      this.finish = resolve
      // Resolve on background tabs too, where RAF may be suspended.
      this.deadline = setTimeout(() => {
        if (this.scene === scene) this.cancelAll()
      }, scene.duration + 500)
      const frame = (now) => {
        if (this.scene !== scene) return
        const duration = Number.isFinite(scene.duration) && scene.duration > 0 ? scene.duration : 210
        const t = Math.max(0, Math.min(1, (now - start) / duration))
        try {
          scene.update(t)
          if (!this.stopTrack && !hit && t >= scene.impact) {
            hit = true
            if (victimPiece) this.audioManager?.playCapture?.()
            else this.audioManager?.playMove?.()
          }
          if (t < 1) requestAnimationFrame(frame)
          else this.cancelAll()
        } catch (error) {
          this.cancelAll()
          console.warn('Move animation interrupted', error)
        }
      }
      requestAnimationFrame(frame)
    })
  }

  update(dt) {
    this.camera.update(dt)
  }

  resize(width, height) {
    this.cancelAll()
    this.canvasRenderer.resize(width, height)
    this.camera.setViewport(width, height)
    this.camera.setBoardCenter(width / 2, height / 2)
  }
}
