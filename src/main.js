import { preparePunch } from './animation/KnightKO.js'
import { prepareDomains } from './animation/BishopDuel.js'
import { MoveGallery } from './ui/MoveGallery.js'
import { ChessEngine } from './core/ChessEngine.js'
import { Renderer } from './render/Renderer.js'
import { CanvasRenderer } from './render/CanvasRenderer.js'
import { PieceRenderer } from './render/PieceRenderer.js'
import { BoardRenderer } from './render/BoardRenderer.js'
import { InputManager } from './input/InputManager.js'
import { AudioManager } from './audio/AudioManager.js'
import { UIManager } from './ui/UIManager.js'
import { StockfishBot } from './bot/StockfishBot.js'
import { FallbackBot } from './bot/FallbackBot.js'
import { EloSystem } from './core/EloSystem.js'
import { MatchHistory } from './core/MatchHistory.js'
import { ChessClock } from './core/ChessClock.js'
import { AnimationManager } from './animation/AnimationManager.js'
import { TimeController } from './animation/TimeController.js'
import { EventBus } from './utils/EventBus.js'
import { PostProcessing } from './vfx/PostProcessing.js'

const DIFFICULTY_NAMES = {
  beginner: 'Beginner',
  intermediate: 'Intermediate',
  advanced: 'Advanced',
  expert: 'Expert'
}

const DIFFICULTY_ELO = {
  beginner: 800,
  intermediate: 1200,
  advanced: 1600,
  expert: 2000
}

class Game {
  constructor() {
    this.canvas = document.getElementById('game-canvas')
    if (!this.canvas) throw new Error('Canvas element not found!')
    this.ctx = this.canvas.getContext('2d', { alpha: false })
    this.running = false
    this.engine = null
    this.renderer = null
    this.input = null
    this.audio = null
    this.ui = null
    this.bot = null
    this.elo = null
    this.matchHistory = null
    this.clock = null
    this.timeControl = 0
    this.selectedTimeControl = 0
    this.pendingDifficulty = null

    this.gameMode = null
    this.botDifficulty = null
    this.playerColor = 1
    this.botThinking = false
    this.gameActive = false

    this.timeController = new TimeController()
    this.eventBus = new EventBus()
    this.postProcessing = null
  }

  async init() {
    this.ui = new UIManager()
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const bootStart = performance.now()
    this.elo = new EloSystem()
    this.matchHistory = new MatchHistory()
    this.clock = new ChessClock()
    this.audio = new AudioManager()
    this.stockfishBot = new StockfishBot()
    this.fallbackBot = new FallbackBot()
    this.bot = this.stockfishBot
    this.botFailures = 0
    this.maxBotFailures = 3 // Start with Stockfish

    this.resize()
    window.addEventListener('resize', () => this.resize())

    this.engine = new ChessEngine()
    this.engine.init()

    const canvasRenderer = new CanvasRenderer(this.ctx, window.innerWidth, window.innerHeight)
    const pieceRenderer = new PieceRenderer(canvasRenderer)
    const boardRenderer = new BoardRenderer(canvasRenderer)

    this.renderer = new Renderer(canvasRenderer, pieceRenderer, boardRenderer)

    this.renderer.pieceRenderer.setEngineRef(this.engine)

    this.animationManager = new AnimationManager(
      this.renderer.canvasRenderer,
      this.renderer.pieceRenderer,
      this.engine,
      this.audio
    )

    this.input = new InputManager(this.canvas, this.engine, this.renderer, this.animationManager)

    this.postProcessing = new PostProcessing(window.innerWidth, window.innerHeight)

    this.timeController.on('onFreezeStart', (duration) => {
      this.eventBus.emit('freeze:start', { duration })
    })
    this.timeController.on('onFreezeEnd', () => {
      this.eventBus.emit('freeze:end')
    })

    const pos = this.engine.getPosition()
    this.renderer.boardRenderer.setPosition(pos)

    this.engine.on('position', (pos) => {
      this.renderer.boardRenderer.setPosition(pos)
    })

    this.engine.on('check', () => {
      if (this.gameActive) this.audio.playCheck()
    })
    this.engine.on('gameover', () => {
      if (!this.gameActive) return
      this.clock.stop()
      this.audio.playGameOver()
    })

    // Create the audio context after a user gesture, including on touch devices.
    document.addEventListener('click', () => this.audio.init(), { once: true })

    this.ui.showLoading(30, 'Loading Stockfish...')
    try {
      await this.stockfishBot.init()
      this.bot = this.stockfishBot
      console.log('[Game] Stockfish loaded successfully')
    } catch (e) {
      console.warn('[Game] Stockfish failed to load, using fallback bot:', e)
      this.ui.showLoading(30, 'Stockfish unavailable, using fallback bot...')
      await this.fallbackBot.init()
      this.bot = this.fallbackBot
    }

    if (!reduced) {
      if (window.WebGL2RenderingContext) prepareDomains(pieceRenderer)
      preparePunch()
    }
    this.setupUIEvents()
    this.setupInputEvents()

    this.ui.showLoading(100, 'Ready!')
    await new Promise(r => setTimeout(r, reduced ? 0 : Math.max(0, 880 - (performance.now() - bootStart))))
    this.ui.hideLoading()

    this.updateMenuElo()
    this.ui.showScreen('mainMenu')

    this.checkUrlParams()
    this.running = true
    requestAnimationFrame((t) => this.loop(t))
  }

  setupUIEvents() {
    this.ui.on('gallery', () => {
      this.gallery ??= new MoveGallery(document.getElementById('demo-board'), this.audio)
      this.ui.showScreen('gallery')
      this.gallery.play()
    })
    document.querySelectorAll('[data-group]').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('[data-group]').forEach(button =>
          button.setAttribute('aria-pressed', String(button === tab)))
        document.querySelectorAll('.gallery-list').forEach(list => {
          list.hidden = list.id !== tab.dataset.group
        })
        this.gallery.play(document.getElementById(tab.dataset.group).querySelector('button').dataset.demo)
      })
    })
    document.querySelectorAll('[data-demo]').forEach(button =>
      button.addEventListener('click', () => this.gallery.play(button.dataset.demo)))
    this.ui.on('repeat', () => this.gallery.play())
    this.ui.on('close-gallery', () => {
      this.gallery.manager.cancelAll()
      this.ui.showScreen('mainMenu')
    })
    this.ui.on('play', () => this.ui.showScreen('modeSelect'))
    this.ui.on('back-to-menu', () => this.ui.showScreen('mainMenu'))
    this.ui.on('back-to-mode-select', () => this.ui.showScreen('modeSelect'))

    this.ui.on('select-bot', () => this.ui.showScreen('botDifficulty'))
    this.ui.on('select-friend', () => {
      this.pendingDifficulty = null
      this.playerColor = 1
      this.ui.showScreen('timeControl')
    })

    this.ui.on('open-history', () => {
      this.showHistory()
      this.ui.showScreen('history')
    })
    this.ui.on('close-history', () => this.ui.showScreen('mainMenu'))

    document.querySelectorAll('.filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'))
        btn.classList.add('active')
        const filter = btn.dataset.filter
        this.showHistory(filter === 'all' ? null : filter)
      })
    })

    document.getElementById('history-list')?.addEventListener('click', (e) => {
      const replayBtn = e.target.closest('[data-replay-id]')
      if (replayBtn) {
        const match = this.matchHistory.getMatch(replayBtn.dataset.replayId)
        if (match && match.moves && match.moves.length > 0) {
          this.startReplay(match)
        }
      }
    })

    this.ui.on('replay-start', () => this.replayGoStart())
    this.ui.on('replay-back', () => this.replayStep(-1))
    this.ui.on('replay-play', () => this.replayTogglePlay())
    this.ui.on('replay-forward', () => this.replayStep(1))
    this.ui.on('replay-end', () => this.replayGoEnd())
    this.ui.on('replay-exit', () => this.exitReplay())

    this.ui.on('select-difficulty', (el) => {
      this.pendingDifficulty = el.dataset.difficulty
      this.playerColor = Math.random() < 0.5 ? 1 : 2
      this.ui.showScreen('timeControl')
    })

    this.ui.on('select-color', (el) => {
      this.playerColor = el.dataset.color === 'white' ? 1 : 2
      this.ui.showScreen('timeControl')
    })

    this.ui.on('select-time', (el) => {
      const seconds = parseInt(el.dataset.time)
      this.timeControl = seconds
      this.startGame(this.pendingDifficulty !== null ? 'bot' : 'friend', this.pendingDifficulty, seconds)
    })

    this.ui.on('back-to-time-control', () => this.ui.showScreen('timeControl'))

    this.ui.on('back-to-difficulty', () => this.ui.showScreen('botDifficulty'))

    this.ui.on('toggle-sound', () => {
      const enabled = !this.audio.enabled
      this.audio.setEnabled(enabled)
      const btn = document.querySelector('[data-action="toggle-sound"]')
      if (btn) btn.style.opacity = enabled ? '1' : '0.4'
    })

    this.ui.on('flip-board', () => {
      this.animationManager.cancelAll()
      this.renderer.boardRenderer.flip()
      this.engine.flip()
    })

    this.ui.on('undo-move', () => {
      if (this.botThinking) return
      if (this.gameMode === 'bot' && this.engine.getHistory().length < 2) return

      this.animationManager.cancelAll()
      this.input.clearSelection()
      if (this.gameMode === 'bot') {
        this.engine.undo()
        this.engine.undo()
      } else {
        this.engine.undo()
      }

      const pos = this.engine.getPosition()
      this.renderer.boardRenderer.setPosition(pos)
      this.updateBoardAfterMove(this.engine.getHistory().at(-1)?.move || { from: -1, to: -1 })
      this.updateHUD()
      this.updateMoveList()
      this.clock.switchSide(this.engine.getTurn() === 1 ? 'white' : 'black')
      this.updateClockDisplay(this.engine.getTurn() === 1 ? 'white' : 'black')
    })

    this.ui.on('promote', (piece) => {
      this.input.resolvePromotion(piece)
    })

    this.ui.on('back-to-menu-game', () => {
      this.clock.stop()
      this.gameActive = false
      this.botThinking = false
      this.input.setInputEnabled(false)
      this.animationManager?.cancelAll()
      this.engine.setPaused(true)
      this.ui.showScreen('mainMenu')
    })

    this.ui.on('resign-game', () => {
      if (!this.gameActive || this.engine.getGameOver()) return
      this.engine.setPaused(true)
      this.gameActive = false
      this.input.setInputEnabled(false)
      this.animationManager?.cancelAll()
      // Emit resignation - opponent wins
      const winner = this.engine.getTurn() === 1 ? 'black' : 'white'
      this.endGame({ result: 'resignation', winner })
    })

    this.ui.on('share-game', () => {
      const fen = this.engine.getFEN()
      this.ui.showShare(fen)
    })

    this.ui.on('copy-share-url', () => {
      const input = document.querySelector('.share-url')
      if (input) {
        input.select()
        document.execCommand('copy')
        this.ui.showCopied()
      }
    })

    this.ui.on('close-share', () => {
      this.ui.hideShare()
    })

    this.ui.on('toggle-moves', () => {
      const panel = document.querySelector('.move-list-panel')
      if (panel) panel.classList.toggle('visible')
    })

    this.ui.on('rematch', () => {
      if (!this.gameMode) return
      this.ui.hideGameOver()
      const diff = this.botDifficulty
      this.startGame(this.gameMode, diff, this.timeControl)
    })
  }

  async waitForAnimation(animation) {
    // Don't spend either player's time on a cinematic. Only its latest
    // owner may resume the clock after an interrupt, undo or new game.
    if (!this.timeControl || !this.gameActive || this.engine.getGameOver()) return animation
    const id = this.gameId
    this.clockAnimation = animation
    this.clock.stop()
    this.clock.switchSide(this.engine.getTurn() === 1 ? 'white' : 'black')
    await animation
    if (this.clockAnimation !== animation || id !== this.gameId || !this.gameActive || this.engine.getGameOver()) return
    this.clockAnimation = null
    this.clock.start(this.engine.getTurn() === 1 ? 'white' : 'black')
  }

  setupInputEvents() {
    this.input.on('move', async ({ from, to, move, animationPromise }) => {
      this.eventBus.emit('move:completed', { from, to, move })
      this.updateHUD()
      this.updateMoveList()

      const gameId = this.gameId
      const result = this.engine.getGameOver()
      if (result) {
        await animationPromise
        if (this.gameActive && this.gameId === gameId && this.engine.getGameOver()) this.endGame(result)
        return
      }
      await this.waitForAnimation(animationPromise)
      if (this.gameMode === 'bot' && this.engine.getTurn() !== this.playerColor) {
        if (this.gameActive && this.gameId === gameId && this.engine.getTurn() !== this.playerColor) {
          this.makeBotMove()
        }
      }
    })

    this.input.on('promotion', () => {
      this.ui.showPromotion((piece) => {
        this.input.resolvePromotion(piece)
      }, this.engine.getTurn() === 1 ? 'white' : 'black')
    })
  }

  async startGame(mode, difficulty, timeControl) {
    this.gameId = (this.gameId || 0) + 1
    this.clock?.stop()
    this.gameMode = mode
    this.botDifficulty = difficulty
    this.timeControl = timeControl
    this.gameActive = true
    this.botThinking = false

    this.engine.init()
    // Never inherit a pause left behind by resign / back-to-menu: a paused
    // engine rejects every attemptMove() with reason 'paused', which froze
    // whole games (bot never moved, human moves silently failed).
    this.engine.setPaused(false)
    this.renderer.boardRenderer.setPosition(this.engine.getPosition())
    this.renderer.pieceRenderer.setLastMove(-1, -1)
    this.animationManager?.cancelAll()

    const appearance = this.renderer.boardRenderer.boardAppearance
    if (appearance) appearance.orientation = this.playerColor === 1 ? 1 : -1
    this.renderer.boardRenderer.setCheck?.(-1)
    this.renderer.boardRenderer.setLastMove?.(-1, -1)
    this.input.clearSelection?.()
    this.ui.clearMoveList?.()
    this.ui.showThinking?.('top', false)
    this.ui.setPlayerSide(this.playerColor === 1 ? 'white' : 'black')
    this.ui.updatePlayerBar?.('top', mode === 'bot' ? DIFFICULTY_NAMES[difficulty] : 'Black',
      DIFFICULTY_ELO[difficulty] || 1500, false)
    this.ui.updatePlayerBar?.('bottom', mode === 'bot' ? 'You' : 'White', this.elo?.getRating(mode), true)
    this.ui.updateTurn?.('white')
    document.querySelectorAll('.player-clock').forEach(el => el.classList.remove('active-turn', 'low-time'))
    document.querySelector('.move-list-panel')?.classList.remove('visible')
    if (!timeControl) {
      this.ui.updateClock?.('white', '--:--')
      this.ui.updateClock?.('black', '--:--')
    }
    const firstPlayer = 'white'

    if (timeControl > 0) {
      this.clock.configure(timeControl)
      this.clock.onFlag = (side) => {
        if (this.gameActive) {
          const winner = side === 'white' ? 'black' : 'white'
          this.endGame({ result: 'timeout', winner })
        }
      }
      // Update clock display every tick
      this.clock.onTick = (display) => {
        if (!this.gameActive) return
        this.ui.updateClock('white', display.white)
        this.ui.updateClock('black', display.black)
        // Low time warning
        const lowWhite = this.clock.isLowTime('white')
        const lowBlack = this.clock.isLowTime('black')
        const whiteClockEl = document.getElementById(this.playerColor === 1 ? 'clock-bottom' : 'clock-top')
        const blackClockEl = document.getElementById(this.playerColor === 1 ? 'clock-top' : 'clock-bottom')
        if (whiteClockEl) whiteClockEl.classList.toggle('low-time', lowWhite)
        if (blackClockEl) blackClockEl.classList.toggle('low-time', lowBlack)
      }
      // Start clock for the first player to move
      this.clock.start(firstPlayer)
      this.updateClockDisplay('white')
      this.updateClockDisplay('black')
    }

    this.ui.showScreen('gameHud')
    if (this.timeControl) this.updateHUD()

    if (mode === 'bot') {
      this.input.setBotMode(true, this.playerColor)
      this.input.setInputEnabled(true)
      // Reset bot state for new game
      if (this.bot && typeof this.bot.sendCommand === 'function') {
        this.bot.sendCommand('ucinewgame')
        this.bot.sendCommand('isready')
      }
      // If bot moves first (player is black), trigger bot move
      if (this.playerColor === 2) {
        this.makeBotMove()
      }
    } else {
      this.input.setBotMode(false)
      this.input.setInputEnabled(true)
    }
  }

  async makeBotMove(depth = 0) {
    const gameId = this.gameId
    if (!this.gameActive || this.botThinking || this.engine.getGameOver() || depth > 10) return
    this.botThinking = true
    this.input.setInputEnabled(false)
    const botSide = this.playerColor === 1 ? 'black' : 'white'
    this.ui.showThinking('top', true)

    if (this.timeControl > 0 && this.gameActive) {
      this.clock.switchSide(botSide)
      this.updateClockDisplay(botSide)
    }

    try {
      const elo = DIFFICULTY_ELO[this.botDifficulty] || 800
      const moveStr = await this.bot.getBestMove(this.engine.getFEN(), elo, this.timeControl)

      if (gameId !== this.gameId || !this.gameActive) return
      if (!moveStr || moveStr === '(none)') {
        await this.executeBotFallbackMove()
        return
      }

      const FILES = 'abcdefgh'
      const RANKS = '12345678'
      const pieceMap = { q: 5, r: 4, b: 3, n: 2 }

      const fromAlg = moveStr.slice(0, 2)
      const toAlg = moveStr.slice(2, 4)
      const promotion = moveStr.length > 4 ? moveStr[4] : null
      const promoPiece = promotion ? (pieceMap[promotion] || 5) : null

      const fromSq = RANKS.indexOf(fromAlg[1]) * 8 + FILES.indexOf(fromAlg[0])
      const toSq = RANKS.indexOf(toAlg[1]) * 8 + FILES.indexOf(toAlg[0])
      const pos = this.engine.getPosition()
      const result = this.engine.attemptMove(fromSq, toSq, promoPiece)

      if (!result.success) {
        this.botFailures = (this.botFailures || 0) + 1

        if (this.botFailures >= 2 && this.bot.constructor.name === 'StockfishBot') {
          this.bot = new FallbackBot()
          await this.bot.init()
          this.botFailures = 0
          if (this.gameId !== gameId || !this.gameActive) return
          this.botThinking = false
          this.makeBotMove(depth + 1)
          return
        }

        await this.executeBotFallbackMove()
        return
      }

      this.botFailures = 0
      this.input.clearSelection()
      this.updateBoardAfterMove(result.move)
      this.updateHUD()
      this.updateMoveList()

      const botAnimPromise = this.input.animateCommitted(result.move, pos)

      // It is now the player's turn — re-enable input immediately so they can
      // select/move pieces without waiting for the bot's cosmetic animation.
      this.input.setInputEnabled(true)

      await this.waitForAnimation(botAnimPromise)
      if (!this.gameActive || gameId !== this.gameId) return

      if (this.engine.getGameOver()) {
        this.clock.stop()
        this.endGame(this.engine.getGameOver())
        return
      }

      if (this.timeControl > 0 && this.gameActive && this.engine.getTurn() === this.playerColor) {
        const side = this.engine.getTurn() === 1 ? 'white' : 'black'
        this.clock.switchSide(side)
        this.updateClockDisplay(side)
      }
    } catch (err) {
      console.error('Bot move error:', err)
    }

    this.ui.showThinking('top', false)
    this.botThinking = false

    // If the player responded during the bot's animation, respond right back.
    if (!this.animationManager.scene && this.gameActive && !this.engine.getGameOver() && this.engine.getTurn() !== this.playerColor) {
      this.makeBotMove()
    }
  }

  async executeBotFallbackMove() {
    const legalMoves = this.engine.getLegalMoves()
    if (legalMoves.length === 0) {
      this.ui.showThinking('top', false)
      this.botThinking = false
      this.input.setInputEnabled(true)
      return
    }

    const fallback = legalMoves[Math.floor(Math.random() * legalMoves.length)]
    const fbFrom = fallback & 0x3F
    const fbTo = (fallback >> 6) & 0x3F
    const fbPromoBits = (fallback >> 16) & 0x7
    const promoPieceMap = { 2: 2, 3: 3, 4: 4, 5: 5 }
    const fbPromo = promoPieceMap[fbPromoBits] || null

    const pos = this.engine.getPosition()
    const gameId = this.gameId
    const fbResult = this.engine.attemptMove(fbFrom, fbTo, fbPromo)
    if (!fbResult.success || !fbResult.move) {
      this.ui.showThinking('top', false)
      this.botThinking = false
      this.input.setInputEnabled(true)
      return
    }

    this.input.clearSelection()
    this.updateBoardAfterMove(fbResult.move)
    this.updateHUD()
    this.updateMoveList()

    const botAnimPromise = this.input.animateCommitted(fbResult.move, pos)
    this.input.setInputEnabled(true)
    await this.waitForAnimation(botAnimPromise)
    if (!this.gameActive || gameId !== this.gameId) return

    if (this.engine.getGameOver()) {
      this.clock.stop()
      this.endGame(this.engine.getGameOver())
      return
    }

    if (this.timeControl > 0 && this.gameActive && this.engine.getTurn() === this.playerColor) {
      const side = this.engine.getTurn() === 1 ? 'white' : 'black'
      this.clock.switchSide(side)
      this.updateClockDisplay(side)
    }

    this.ui.showThinking('top', false)
    this.botThinking = false

    if (!this.animationManager.scene && this.gameActive && !this.engine.getGameOver() && this.engine.getTurn() !== this.playerColor) {
      this.makeBotMove()
    }
  }

  loop(time) {
    if (!this.running) return

    // THE RENDER LOOP MUST NEVER DIE. This callback is the single source of
    // every painted frame; if it throws, requestAnimationFrame is never
    // re-scheduled, the canvas freezes on a half-drawn frame (often with NO
    // pieces visible because a capture blackout or ghost draw aborted the
    // frame), and the game keeps playing "invisibly" — moves commit, sound
    // plays, but nothing ever repaints. That was the piece-vanishing bug.
    // So: the whole frame is guarded, the next frame is always scheduled,
    // and transient animation state is hard-reset so a single bad ghost or
    // effect cannot poison every subsequent frame.
    try {
      if (this.ui?.currentScreen === 'gallery') {
        this.gallery.render()
        return
      }
      if (this.ui?.currentScreen && this.ui.currentScreen !== 'gameHud') return
      const rawDt = Math.min((time - (this._lastLoopTime || time)) / 1000, 0.1)
      this._lastLoopTime = time

      this.timeController.update(rawDt)

      this._accumulator = (this._accumulator || 0) + rawDt
      const FIXED_DT = 1 / 60
      const MAX_SUBSTEPS = 4
      let steps = 0

      while (this._accumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
        if (this.animationManager) {
          this.animationManager.update(FIXED_DT)
        }

        if (this.renderer.particleSystem) {
          this.renderer.particleSystem.update(FIXED_DT)
        }

        this._accumulator -= FIXED_DT
        steps++
      }

      this.renderer.render(
        this.engine,
        this.animationManager.getCamera(),
        this.animationManager.getGhostPieces?.() || [],
        this.animationManager.getTrails?.() || [],
        this.animationManager.getCaptureEffects?.() || null
      )

      if (this.postProcessing) {
        const camTransform = this.animationManager.getCamera?.()
        let hasActivePostFx = false
        if (camTransform) {
          if (camTransform.chromaticAberration > 0.01) {
            this.postProcessing.setChromatic(camTransform.chromaticAberration, 0)
            hasActivePostFx = true
          }
          if (camTransform.vignette > 0.01) {
            this.postProcessing.setVignette(camTransform.vignette)
            hasActivePostFx = true
          }
          if (camTransform.screenFlash?.alpha > 0.01) {
            this.postProcessing.setScreenFlash(camTransform.screenFlash.color, camTransform.screenFlash.alpha)
            hasActivePostFx = true
          }
          if (camTransform.colorGrade) {
            const { contrast, saturation, brightness } = camTransform.colorGrade
            if (contrast !== 0 || saturation !== 0 || brightness !== 0) {
              this.postProcessing.setColorGrade(contrast, saturation, brightness)
              hasActivePostFx = true
            }
          }
        }
        if (hasActivePostFx) {
          this.postProcessing.render(this.ctx)
        } else {
          this.postProcessing.reset()
        }
      }

      if (this.renderer.particleSystem) {
        this.renderer.particleSystem.render(this.ctx)
      }
    } catch (err) {
      this._handleLoopError(err)
    } finally {
      // ALWAYS schedule the next frame — even after an error, even when the
      // game is mid-animation. This is the guarantee that one bad draw call
      // can never freeze the board again.
      requestAnimationFrame((t) => this.loop(t))
    }
  }

  // Recover from a frame-level error without killing the game loop.
  // Logs the first few errors (so real regressions stay visible without
  // flooding the console), then hard-resets transient animation state so the
  // next frame renders cleanly from static engine state instead of re-throwing.
  _handleLoopError(err) {
    this._loopErrorCount = (this._loopErrorCount || 0) + 1
    if (this._loopErrorCount <= 3) {
      console.error('[Game] Render frame error (recovered, loop keeps running):', err)
    }
    try {
      // Discard the entire scene and show the committed position.
      if (this.animationManager) {
        this.animationManager.cancelAll()
      }
      const pr = this.renderer?.pieceRenderer
      if (pr) {
        pr.moveAnim = null
        pr.ghostPiece = null
        pr.victimGhostPiece = null
      }
    } catch {
      // The cleanup itself must never break the loop (it runs in catch already).
    }
  }

  resize() {
    const dpr = window.devicePixelRatio || 1
    this.canvas.width = window.innerWidth * dpr
    this.canvas.height = window.innerHeight * dpr
    this.canvas.style.width = window.innerWidth + 'px'
    this.canvas.style.height = window.innerHeight + 'px'
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    this.renderer?.resize(window.innerWidth, window.innerHeight)
    if (this.animationManager) {
      this.animationManager.resize(window.innerWidth, window.innerHeight)
    }
    if (this.postProcessing) {
      this.postProcessing.resize(window.innerWidth, window.innerHeight)
    }
  }

  updateHUD() {
    const history = this.engine.getHistory()
    let whiteCaptured = 0
    let blackCaptured = 0
    for (let i = 0; i < history.length; i++) {
      const entry = history[i]
      if (entry.move && entry.move.captured) {
        if (i % 2 === 0) {
          blackCaptured++
        } else {
          whiteCaptured++
        }
      }
    }
    this.ui.updateCaptured('white', whiteCaptured)
    this.ui.updateCaptured('black', blackCaptured)
    this.ui.updateTurn(this.engine.getTurn() === 1 ? 'white' : 'black')

    if (!this.timeControl) return
    // Update active turn on clocks
    const activeSide = this.engine.getTurn() === 1 ? 'white' : 'black'
    const whiteClockEl = document.getElementById('clock-bottom')
    const blackClockEl = document.getElementById('clock-top')
    
    // Map active side to correct clock element based on player's color
    if (this.playerColor === 1) {
      // Player is white at bottom
      if (whiteClockEl) whiteClockEl.classList.toggle('active-turn', activeSide === 'white')
      if (blackClockEl) blackClockEl.classList.toggle('active-turn', activeSide === 'black')
    } else {
      // Player is black at bottom
      if (whiteClockEl) whiteClockEl.classList.toggle('active-turn', activeSide === 'black')
      if (blackClockEl) blackClockEl.classList.toggle('active-turn', activeSide === 'white')
    }
  }

  updateMoveList() {
    const history = this.engine.getHistory()
    const sans = history.map(h => h.move?.san || '')
    this.ui.updateMoveList(sans)
  }

  updateClockDisplay(side) {
    const display = this.clock.getDisplay()
    this.ui.updateClock(side, side === 'white' ? display.white : display.black)
  }

  updateBoardAfterMove(moveResult) {
    this.renderer.boardRenderer.setLastMove(moveResult.from, moveResult.to)
    this.renderer.pieceRenderer.setLastMove(moveResult.from, moveResult.to)

    if (this.engine.isInCheck()) {
      const pos = this.engine.getPosition()
      const kingSq = this.findKing(pos, this.engine.getTurn())
      this.renderer.boardRenderer.setCheck(kingSq)
      this.renderer.pieceRenderer.setCheck(kingSq)
    } else {
      this.renderer.boardRenderer.setCheck(-1)
      this.renderer.pieceRenderer.setCheck(null)
    }
  }

  findKing(pos, color) {
    for (let sq = 0; sq < 64; sq++) {
      if (pos.board[sq] === 6 && pos.colors[sq] === color) return sq
    }
    return -1
  }

  endGame(gameOver) {
    this.clock.stop()
    this.animationManager.cancelAll()
    this.gameActive = false
    this.input.setInputEnabled(false)

    let result, winner, title, detail

    if (gameOver.result === 'checkmate') {
      winner = gameOver.winner
      const winnerName = winner === 'white' ? 'White' : 'Black'
      title = 'Checkmate!'
      detail = `${winnerName} wins!`

      if (this.gameMode === 'bot') {
        const playerWon = (winner === 'white' && this.playerColor === 1) ||
                          (winner === 'black' && this.playerColor === 2)
        result = playerWon ? 'win' : 'loss'
      } else {
        result = winner === 'white' ? 'white-win' : 'black-win'
      }
    } else if (gameOver.result === 'resignation') {
      winner = gameOver.winner
      const winnerName = winner === 'white' ? 'White' : 'Black'
      title = 'Resignation'
      detail = `${winnerName} wins by resignation`

      if (this.gameMode === 'bot') {
        const playerWon = (winner === 'white' && this.playerColor === 1) ||
                          (winner === 'black' && this.playerColor === 2)
        result = playerWon ? 'win' : 'loss'
      } else {
        result = winner === 'white' ? 'white-win' : 'black-win'
      }
    } else if (gameOver.result === 'timeout') {
      winner = gameOver.winner
      const winnerName = winner === 'white' ? 'White' : 'Black'
      title = 'Timeout'
      detail = `${winnerName} wins on time`

      if (this.gameMode === 'bot') {
        const playerWon = (winner === 'white' && this.playerColor === 1) ||
                          (winner === 'black' && this.playerColor === 2)
        result = playerWon ? 'win' : 'loss'
      } else {
        result = winner === 'white' ? 'white-win' : 'black-win'
      }
    } else {
      title = 'Draw'
      detail = gameOver.reason || 'Game drawn'
      result = 'draw'
    }

    let ratingChange = 0
    if (this.gameMode === 'bot') {
      const opponentElo = this.botDifficulty ? (DIFFICULTY_ELO[this.botDifficulty] || 800) : 800
      const { change } = this.elo.updateRatings('bot', result, opponentElo)
      ratingChange = change
      this.updateMenuElo()
    }

    const match = {
      id: Date.now().toString(),
      date: new Date().toISOString(),
      mode: this.gameMode,
      difficulty: this.botDifficulty,
      timeControl: this.timeControl,
      playerColor: this.playerColor,
      result,
      ratingChange,
      moves: this.engine.getHistory(),
      winner
    }
    this.matchHistory.addMatch(match)

    this.ui.showGameOver({ title, detail, result, rated: this.gameMode === 'bot' }, ratingChange, this.elo.getRating(this.gameMode || 'bot'))
  }

  showHistory(filter = null) {
    const matches = this.matchHistory.getMatches(filter)
    const stats = this.matchHistory.getStats()
    this.ui.renderHistory(matches, stats)
  }

  startReplay(match) {
    this.replayMatch = match
    this.input.setInputEnabled(false)
    this.ui.showScreen('gameHud')
    this.ui.screens.gameHud.classList.add('replaying')
    this.ui.updateReplayInfo(match)
    this.replayGoStart()
  }

  replayStep(direction) {
    if (!this.replayMatch) return
    const index = this.replayIndex + direction
    if (index < -1 || index >= this.replayMatch.moves.length) return
    this.replayIndex = index
    return this.replayToIndex(direction === 1)
  }

  replayGoStart() {
    this.replayIndex = -1
    this.replayToIndex()
  }

  replayGoEnd() {
    if (!this.replayMatch) return
    this.replayIndex = this.replayMatch.moves.length - 1
    this.replayToIndex()
  }

  async replayTogglePlay() {
    if (!this.replayMatch) return
    if (this.replayPlaying) return this.stopReplay()
    if (this.replayIndex === this.replayMatch.moves.length - 1) this.replayGoStart()
    const playback = {}
    this.replayPlaying = playback
    document.querySelector('.replay-play-btn').textContent = 'Ⅱ'
    while (this.replayPlaying === playback && this.replayIndex < this.replayMatch.moves.length - 1) {
      await this.replayStep(1)
      await new Promise(resolve => setTimeout(resolve, 380))
    }
    if (this.replayPlaying === playback) this.stopReplay()
  }

  stopReplay() {
    this.replayPlaying = false
    document.querySelector('.replay-play-btn').textContent = '▶'
  }

  replayToIndex(animate = false) {
    if (!this.replayMatch) return
    this.animationManager.cancelAll()
    // Stepping forward can reuse the current position. Seeking rebuilds
    // silently from saved history, which stores the move inside each entry.
    if (!animate) this.engine.init()
    let before
    for (let i = animate ? this.replayIndex : 0; i <= this.replayIndex; i++) {
      const entry = this.replayMatch.moves[i]
      const move = entry.move || entry
      if (animate) before = this.engine.getPosition()
      this.engine.attemptMove(move.from, move.to, move.promotion)
    }
    const last = this.engine.getHistory().at(-1)?.move
    this.updateBoardAfterMove(last || { from: -1, to: -1 })
    this.ui.updateReplayProgress(this.replayIndex, this.replayMatch.moves.length)
    if (before && last) return this.input.animateCommitted(last, before)
  }

  exitReplay() {
    this.stopReplay()
    this.animationManager.cancelAll()
    this.replayMatch = null
    this.ui.screens.gameHud.classList.remove('replaying')
    this.showHistory()
    this.ui.showScreen('history')
  }

  checkUrlParams() {
    const params = new URLSearchParams(window.location.search)
    if (params.has('replay')) {
      const match = this.matchHistory.getMatch(params.get('replay'))
      if (match) this.startReplay(match)
    }
  }

  updateMenuElo() {
    const rating = this.elo.getRating(this.gameMode || 'bot')
    this.ui.updateElo(rating)
  }
}

const game = new Game()
game.init().catch(console.error)

window.game = game

export { game }