import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest'
import { ChessEngine } from '../src/core/ChessEngine.js'
import { algebraicToSquare, Piece, Color, START_FEN } from '../src/core/ChessTypes.js'

/**
 * Regression tests for the "frozen game" bug:
 *
 *   The resign and back-to-menu HUD actions call engine.setPaused(true) to
 *   freeze the board under the overlay — but NOTHING ever un-paused it.
 *   ChessEngine.init() did not reset `paused`, and Game.startGame() did not
 *   either, so every game started after a resign / menu exit was stone dead:
 *   attemptMove() rejected every move (human AND bot) with reason 'paused',
 *   the bot never moved, and the position never changed.
 *
 * Reproduction seen on localhost: game 1 finished, game 2 started with
 * `engine.paused === true`, Stockfish answered `bestmove e2e4`, and
 * attemptMove(12, 28) returned `{ success: false, reason: 'paused' }`.
 *
 * These tests prove:
 *   - init() (called by startGame / startReplay / share-FEN load) always
 *     returns the engine to a live, playable state.
 *   - startGame() explicitly guarantees an unpaused engine.
 *   - Pause semantics themselves are unchanged (overlays still freeze).
 */

// main.js runs `new Game()` at module scope, which requires the canvas element.
document.body.innerHTML = '<canvas id="game-canvas"></canvas>'

let game = null
let importError = null

beforeAll(async () => {
  // Silence expected noise from Game.init() under jsdom (no AudioContext).
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    ({ game } = await import('../src/main.js'))
  } catch (err) {
    importError = err
  }
  errSpy.mockRestore()
})

function expectLive(engine) {
  expect(engine.paused).toBe(false)
  const moves = engine.getLegalMoves()
  expect(moves.length).toBeGreaterThan(0)
}

describe('ChessEngine pause semantics (baseline, must not change)', () => {
  let engine

  beforeEach(() => {
    engine = new ChessEngine()
  })

  it('setPaused(true) rejects a legal move with reason "paused"', () => {
    engine.setPaused(true)
    const fenBefore = engine.getFEN()
    const result = engine.attemptMove('e2', 'e4')

    expect(result.success).toBe(false)
    expect(result.reason).toBe('paused')
    // The rejected move must not mutate anything.
    expect(engine.getFEN()).toBe(fenBefore)
    expect(engine.getHistory().length).toBe(0)
  })

  it('a paused engine rejects the side-to-move AND the opponent side', () => {
    // White moves normally first, then the pause freezes BOTH sides.
    expect(engine.attemptMove('e2', 'e4').success).toBe(true)
    engine.setPaused(true)

    expect(engine.attemptMove('e7', 'e5').reason).toBe('paused') // black to move
    engine.setPaused(false)
    expect(engine.attemptMove('e7', 'e5').success).toBe(true)

    engine.setPaused(true)
    expect(engine.attemptMove('d2', 'd4').reason).toBe('paused') // white again
  })

  it('setPaused(false) resumes play without re-initializing', () => {
    engine.setPaused(true)
    engine.setPaused(false)
    expect(engine.attemptMove('e2', 'e4').success).toBe(true)
    expect(engine.getTurn()).toBe(Color.BLACK)
  })

  it('pausing mid-game preserves history and position exactly', () => {
    engine.attemptMove('e2', 'e4')
    engine.attemptMove('c7', 'c5')
    const fen = engine.getFEN()
    const len = engine.getHistory().length

    engine.setPaused(true)
    engine.setPaused(true) // idempotent
    expect(engine.getFEN()).toBe(fen)
    expect(engine.getHistory().length).toBe(len)
    expect(engine.paused).toBe(true)
  })
})

describe('BUG REGRESSION: a pause must not leak into the next game', () => {
  let engine

  beforeEach(() => {
    engine = new ChessEngine()
    // Put the engine mid-game, exactly like a game that is under way.
    engine.attemptMove('e2', 'e4')
    engine.attemptMove('e7', 'e5')
    engine.attemptMove('g1', 'f3')
  })

  it('resign flow: setPaused(true) then init() -> new game is playable', () => {
    // Mirrors the 'resign-game' handler in main.js.
    engine.setPaused(true)
    expect(engine.attemptMove('b1', 'c3').success).toBe(false)

    // startGame() -> engine.init()
    engine.init()
    expectLive(engine)
    expect(engine.attemptMove('e2', 'e4').success).toBe(true)
  })

  it('back-to-menu flow: setPaused(true) then init() -> new game is playable', () => {
    // Mirrors the 'back-to-menu-game' handler in main.js — this is the exact
    // path that produced the frozen game on localhost.
    engine.setPaused(true)
    engine.init()

    expectLive(engine)
    expect(engine.attemptMove('d2', 'd4').success).toBe(true)
  })

  it('init(customFen) also clears the pause (share/replay load path)', () => {
    engine.setPaused(true)
    engine.init('8/P7/8/8/8/8/8/k6K w - - 0 1')
    expectLive(engine)
    expect(engine.attemptMove('a7', 'a8').promotion).toBe(true)
  })

  it('after pause -> init, BOTH sides alternate (bot replies work again)', () => {
    engine.setPaused(true)
    engine.init()

    // Six plies: white, black, white, black, white, black — the exact
    // sequence that used to die on the bot's first reply ('paused').
    const plies = [
      ['e2', 'e4'], ['e7', 'e5'],
      ['g1', 'f3'], ['b8', 'c6'],
      ['f1', 'b5'], ['f8', 'c5']
    ]
    for (const [from, to] of plies) {
      const res = engine.attemptMove(from, to)
      expect(res.success, `${from}-${to} should succeed`).toBe(true)
    }
    expect(engine.getHistory().length).toBe(6)
    expect(engine.getGameOver()).toBeNull()
  })

  it('the new game starts from a clean slate (no game-1 history)', () => {
    const oldLen = engine.getHistory().length
    expect(oldLen).toBe(3)

    engine.setPaused(true)
    engine.init()

    expect(engine.getHistory().length).toBe(0)
    expect(engine.getFEN()).toBe(START_FEN)
    expect(engine.getTurn()).toBe(Color.WHITE)
    expect(engine.getGameOver()).toBeNull()
  })

  it('three consecutive games with pauses between them all stay playable', () => {
    for (let g = 1; g <= 3; g++) {
      engine.setPaused(true) // "leave game" action
      engine.init()          // startGame()
      expectLive(engine)

      const res = engine.attemptMove('e2', 'e4')
      expect(res.success, `game ${g} first move must succeed`).toBe(true)
      expect(engine.attemptMove('e7', 'e5').success, `game ${g} reply`).toBe(true)
    }
    // Each init() resets history — only the CURRENT game's two moves remain.
    expect(engine.getHistory().length).toBe(2)
  })

  it('a game paused after game-over can be replayed as a fresh game', () => {
    // Fool's mate: game over, then the HUD freezes the engine under the modal.
    engine.init('rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3')
    engine.attemptMove('g2', 'g3')
    engine.attemptMove('h4', 'h3')
    expect(engine.getGameOver()).not.toBeNull()

    engine.setPaused(true) // modal / menu freeze
    engine.init()          // "Rematch" -> startGame()

    expectLive(engine)
    expect(engine.getGameOver()).toBeNull()
    expect(engine.attemptMove('e2', 'e4').success).toBe(true)
  })

  it('init() still emits "position" after clearing the pause (event contract)', () => {
    engine.setPaused(true)
    const seen = []
    engine.on('position', (pos) => seen.push(pos))
    engine.init()

    expect(engine.paused).toBe(false)
    expect(seen.length).toBe(1)
    expect(seen[0].turn).toBe(Color.WHITE)
  })

  it('undo() after a paused game is safe, and works again once moves are made', () => {
    engine.setPaused(true)
    engine.init()

    // Empty history: undo must be a no-op, not a throw (replay path).
    expect(engine.undo()).toBe(false)

    engine.attemptMove('e2', 'e4')
    expect(engine.undo()).toBe(true)
    expect(engine.getHistory().length).toBe(0)
    expect(engine.getTurn()).toBe(Color.WHITE)
  })
})

describe('promotion while paused', () => {
  let engine

  beforeEach(() => {
    engine = new ChessEngine()
    engine.init('8/P7/8/8/8/8/8/k6K w - - 0 1')
  })

  it('a paused engine blocks promotion and leaves no pending state', () => {
    engine.setPaused(true)
    const res = engine.attemptMove('a7', 'a8')

    expect(res.success).toBe(false)
    expect(res.reason).toBe('paused')
    expect(engine.promotionPending).toBeNull()
  })

  it('after init() the promotion flow completes normally', () => {
    engine.setPaused(true)
    engine.init('8/P7/8/8/8/8/8/k6K w - - 0 1')

    const res = engine.attemptMove('a7', 'a8')
    expect(res.success).toBe(true)
    expect(res.promotion).toBe(true)

    const resolved = engine.resolvePromotion('q')
    expect(resolved.success).toBe(true)
    expect(engine.getPosition().board[algebraicToSquare('a8')]).toBe(Piece.QUEEN)
  })
})

describe('Game.startGame never inherits a pause (main.js integration)', () => {
  function makeStartableGame({ paused = true, midGame = false } = {}) {
    const proto = Object.getPrototypeOf(game)
    const fake = Object.create(proto)

    fake.engine = new ChessEngine()
    if (midGame) {
      fake.engine.attemptMove('e2', 'e4')
      fake.engine.attemptMove('e7', 'e5')
    }
    if (paused) fake.engine.setPaused(true)

    fake.playerColor = 1
    fake.gameActive = false
    fake.gameMode = null
    fake.botThinking = false
    fake.renderer = {
      boardRenderer: { setPosition: vi.fn() },
      pieceRenderer: { setLastMove: vi.fn() }
    }
    fake.animationManager = { cancelAll: vi.fn() }
    fake.ui = { showScreen: vi.fn(), setPlayerSide: vi.fn() }
    fake.input = { setBotMode: vi.fn(), setInputEnabled: vi.fn() }
    fake.bot = { sendCommand: vi.fn(), getBestMove: vi.fn(async () => null) }
    fake.makeBotMove = vi.fn(async () => {})
    return fake
  }

  it.skipIf(importError)('startGame() un-pauses a resigned engine and plays', async () => {
    const fake = makeStartableGame({ paused: true, midGame: true })

    await fake.startGame('bot', 'intermediate', 0)

    expect(fake.engine.paused).toBe(false)
    expect(fake.gameActive).toBe(true)
    expect(fake.engine.getHistory().length).toBe(0)
    expect(fake.engine.attemptMove('e2', 'e4').success).toBe(true)
    expect(fake.input.setBotMode).toHaveBeenCalledWith(true, 1)
    expect(fake.ui.showScreen).toHaveBeenCalledWith('gameHud')
  })

  it.skipIf(importError)('startGame() un-pauses after a back-to-menu exit', async () => {
    const fake = makeStartableGame({ paused: true, midGame: false })

    await fake.startGame('bot', 'beginner', 0)

    expect(fake.engine.paused).toBe(false)
    // Both sides must be able to move — this is the bot-game contract.
    expect(fake.engine.attemptMove('d2', 'd4').success).toBe(true)
    expect(fake.engine.attemptMove('d7', 'd5').success).toBe(true)
  })

  it.skipIf(importError)('startGame() runs even when the engine was never paused', async () => {
    const fake = makeStartableGame({ paused: false })

    await fake.startGame('friend', null, 0)

    expect(fake.engine.paused).toBe(false)
    expect(fake.gameActive).toBe(true)
    expect(fake.input.setBotMode).toHaveBeenCalledWith(false)
  })
})
