import { describe, it, expect, beforeEach } from 'vitest'
import { ChessEngine } from '../src/core/ChessEngine.js'
import { algebraicToSquare, Piece, Color } from '../src/core/ChessTypes.js'

/**
 * Regression: every promotion used to become a KNIGHT.
 *
 * Root cause (verified against chess.js 1.4):
 *   chess.moves({ verbose: true }) returns ONE move per promotion piece, in
 *   n, b, r, q order. attemptMove() picked the first variant whose `to`
 *   matched (the knight), and makeMove() passed that variant unchanged to
 *   chess.move() — which applies the promotion carried by the move object
 *   itself and ignores the separate choice argument. The chosen piece only
 *   ever reached the history record, where PIECE_MAP[5] was `undefined`
 *   (letter-keyed map fed a numeric Piece id), breaking replay as well.
 *
 * Symptoms in game:
 *   - Dragging a pawn to the 8th rank (auto-queen) placed a KNIGHT and
 *     logged "a8=N" instead of "a8=Q".
 *   - Stockfish's "e7e8q" also became a knight.
 *   - main.js replay passes move.promotion (was undefined) back into
 *     attemptMove(), leaving a stale promotionPending behind.
 *
 * These tests pin the root cause, all four piece choices in both input
 * styles (letter / Piece number), SAN output, the modal resolve flow, the
 * history record, replay round-trip, and black's promotions.
 */

const PROMO_FEN = '8/P7/8/8/8/8/8/k6K w - - 0 1'
// Lowercase 'p' = BLACK pawn (black must be the side promoting).
const BLACK_PROMO_FEN = 'k7/8/8/8/8/8/1p6/K7 b - - 0 1'

function promoSquare(engine, square) {
  return engine.getPosition().board[algebraicToSquare(square)]
}

describe('root cause: chess.js promotion variants (why the knight won)', () => {
  let engine

  beforeEach(() => {
    engine = new ChessEngine()
    engine.init(PROMO_FEN)
  })

  it('returns four variants for a8 in n,b,r,q order — first match is the knight', () => {
    const variants = engine.chess.moves({ verbose: true }).filter(m => m.to === 'a8')
    expect(variants.map(m => m.promotion)).toEqual(['n', 'b', 'r', 'q'])
  })

  it('passing the raw first variant to chess.move() promotes to a knight (old behavior)', () => {
    // Reproduces the pre-fix makeMove() path exactly.
    const variant = engine.chess.moves({ verbose: true }).find(m => m.to === 'a8')
    engine.chess.move(variant)
    expect(promoSquare(engine, 'a8')).toBe(Piece.KNIGHT)
  })
})

describe('promotion applies the chosen piece (fix regression)', () => {
  let engine

  beforeEach(() => {
    engine = new ChessEngine()
    engine.init(PROMO_FEN)
  })

  it('letter choice "q" (promotion modal path) promotes to a queen', () => {
    const res = engine.attemptMove('a7', 'a8', 'q')

    expect(res.success).toBe(true)
    expect(promoSquare(engine, 'a8')).toBe(Piece.QUEEN)
    // The queen promotes down the open a-file, giving check ("+").
    expect(res.move.san).toMatch(/^a8=Q\+?$/)
    expect(res.move.promotion).toBe(Piece.QUEEN)
  })

  it('numeric choice Piece.QUEEN (InputManager + Stockfish path) promotes to a queen', () => {
    // InputManager.resolvePromotion and main.js makeBotMove() both pass ids.
    const res = engine.attemptMove('a7', 'a8', Piece.QUEEN)

    expect(res.success).toBe(true)
    expect(promoSquare(engine, 'a8')).toBe(Piece.QUEEN)
    expect(res.move.promotion).toBe(Piece.QUEEN)
    expect(res.move.san).toMatch(/^a8=Q\+?$/)
  })

  it.each([
    ['q', Piece.QUEEN, 'Q'],
    ['r', Piece.ROOK, 'R'],
    ['b', Piece.BISHOP, 'B'],
    ['n', Piece.KNIGHT, 'N']
  ])('letter choice "%s" promotes to the right piece', (letter, code, sanLetter) => {
    engine.init(PROMO_FEN)
    const res = engine.attemptMove('a7', 'a8', letter)

    expect(res.success).toBe(true)
    expect(promoSquare(engine, 'a8')).toBe(code)
    // Pin the promotion letter in SAN (a wrongly-applied piece shows here),
    // tolerating the optional check symbol.
    expect(res.move.san).toMatch(new RegExp(`^a8=${sanLetter}\\+?$`))
  })

  it.each([
    [Piece.QUEEN, 'Q'],
    [Piece.ROOK, 'R'],
    [Piece.BISHOP, 'B'],
    [Piece.KNIGHT, 'N']
  ])('numeric choice %i promotes to the right piece', (code, sanLetter) => {
    engine.init(PROMO_FEN)
    const res = engine.attemptMove('a7', 'a8', code)

    expect(res.success).toBe(true)
    expect(promoSquare(engine, 'a8')).toBe(code)
    expect(res.move.san).toMatch(new RegExp(`^a8=${sanLetter}\\+?$`))
    expect(res.move.promotion).toBe(code)
  })

  it('modal flow: no choice -> pending, resolvePromotion(letter) commits that piece', () => {
    const pending = engine.attemptMove('a7', 'a8')
    expect(pending.promotion).toBe(true)
    expect(pending.pending).toBeDefined()
    expect(promoSquare(engine, 'a8')).toBe(Piece.NONE) // nothing committed yet

    const done = engine.resolvePromotion('q')
    expect(done.success).toBe(true)
    expect(promoSquare(engine, 'a8')).toBe(Piece.QUEEN)
  })

  it('resolvePromotion with a numeric Piece id also commits that piece', () => {
    engine.attemptMove('a7', 'a8')
    const done = engine.resolvePromotion(Piece.ROOK)

    expect(done.success).toBe(true)
    expect(promoSquare(engine, 'a8')).toBe(Piece.ROOK)
    expect(engine.getHistory()[0].move.promotion).toBe(Piece.ROOK)
  })

  it('history records a numeric Piece code (was undefined) for the move list', () => {
    engine.attemptMove('a7', 'a8', 'q')
    const recorded = engine.getHistory()[0].move

    expect(recorded.promotion).toBe(Piece.QUEEN) // old code: PIECE_MAP[5] -> undefined
    expect(recorded.san).toMatch(/^a8=Q\+?$/)
  })

  it('replay round-trip: attemptMove(from, to, move.promotion) re-applies the queen', () => {
    // main.js replays saved games exactly like this (line ~974).
    engine.attemptMove('a7', 'a8', 'q')
    const recorded = engine.getHistory()[0].move

    const replay = new ChessEngine()
    replay.init(PROMO_FEN)
    const res = replay.attemptMove(recorded.from, recorded.to, recorded.promotion)

    expect(res.success).toBe(true)
    expect(promoSquare(replay, 'a8')).toBe(Piece.QUEEN)
    expect(replay.promotionPending).toBeNull()
  })

  it("black's promotion applies the chosen piece too", () => {
    engine.init(BLACK_PROMO_FEN)
    expect(engine.getTurn()).toBe(Color.BLACK)

    const res = engine.attemptMove('b2', 'b1', 'q')
    expect(res.success).toBe(true)
    expect(promoSquare(engine, 'b1')).toBe(Piece.QUEEN)
    expect(res.move.san).toMatch(/^b1=Q\+?$/)

    engine.init(BLACK_PROMO_FEN)
    const res2 = engine.attemptMove('b2', 'b1', Piece.ROOK)
    expect(res2.success).toBe(true)
    expect(promoSquare(engine, 'b1')).toBe(Piece.ROOK)
  })

  it('promotion with a capture keeps the capture and picks the right piece', () => {
    // Pawn takes on the 8th rank: a7xb8
    engine.init('1n6/P7/8/8/8/8/8/k6K w - - 0 1')

    const res = engine.attemptMove('a7', 'b8', 'q')
    expect(res.success).toBe(true)
    expect(promoSquare(engine, 'b8')).toBe(Piece.QUEEN)
    expect(res.move.captured).toBe(Piece.KNIGHT)
    // Capture-promotion SAN carries the capturing pawn's file: axb8=Q.
    expect(res.move.san).toMatch(/^axb8=Q\+?$/)
  })
})

describe('non-promotion moves are untouched by the fix', () => {
  let engine

  beforeEach(() => {
    engine = new ChessEngine()
  })

  it('a normal pawn move still works and records promotion 0', () => {
    const res = engine.attemptMove('e2', 'e4')

    expect(res.success).toBe(true)
    expect(res.move.promotion).toBe(0)
    expect(res.move.san).toBe('e4')
  })

  it('castling still works (the move object is not rebuilt for non-promotions)', () => {
    engine.init('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1')

    const res = engine.attemptMove('e1', 'g1')
    expect(res.success).toBe(true)
    expect(promoSquare(engine, 'g1')).toBe(Piece.KING)
    expect(promoSquare(engine, 'f1')).toBe(Piece.ROOK)
  })

  it('illegal moves still fail with reason "illegal"', () => {
    const res = engine.attemptMove('e2', 'e5')
    expect(res.success).toBe(false)
    expect(res.reason).toBe('illegal')
  })
})
