import { Chess } from 'chess.js'
import { EventBus } from '../utils/EventBus.js'
import { Piece, Color, Square } from './ChessTypes.js'

const FILES = 'abcdefgh'
const RANKS = '12345678'

function algebraicToIndex(alg) {
  const file = FILES.indexOf(alg[0])
  const rank = RANKS.indexOf(alg[1])
  return rank * 8 + file
}

function indexToAlgebraic(index) {
  const file = index % 8
  const rank = Math.floor(index / 8)
  return FILES[file] + RANKS[rank]
}

const PIECE_MAP = {
  'p': 1, 'n': 2, 'b': 3, 'r': 4, 'q': 5, 'k': 6
}

// makeMove() receives the promotion choice either as a chess.js letter ('q')
// or as a Piece number (Piece.QUEEN === 5). Normalize both to a letter so it
// can be handed to chess.js.
const PROMOTION_LETTER = {
  2: 'n', 3: 'b', 4: 'r', 5: 'q',
  n: 'n', b: 'b', r: 'r', q: 'q'
}

export class ChessEngine extends EventBus {
  constructor() {
    super()
    this.chess = new Chess()
    this.history = []
    this.orientation = 'white'
    this.promotionPending = null
    this.lastMove = null
    this.paused = false
  }

  init(fen = null) {
    if (fen) {
      this.chess.load(fen)
    } else {
      this.chess.reset()
    }
    this.history = []
    this.promotionPending = null
    this.lastMove = null
    // A fresh position always starts live. Resign and "back to menu" pause the
    // engine as an overlay freeze; without this reset every game started after
    // either action would be permanently dead — attemptMove() would reject all
    // moves (and the bot's replies) with reason 'paused'.
    this.paused = false
    this.emit('position', this.getPosition())
  }

  getPosition() {
    const board = new Array(64).fill(0)
    const colors = new Array(64).fill(0)
    
    for (let i = 0; i < 64; i++) {
      const square = indexToAlgebraic(i)
      const piece = this.chess.get(square)
      if (piece) {
        board[i] = PIECE_MAP[piece.type.toLowerCase()]
        colors[i] = piece.color === 'w' ? 1 : 2
      }
    }
    
    return {
      board,
      colors,
      turn: this.chess.turn() === 'w' ? 1 : 2,
      castling: this.getCastlingRights(),
      enPassant: this.chess.epSquare ? algebraicToIndex(this.chess.epSquare) : -1,
      halfmove: this.chess._halfMoves ?? 0,
      fullmove: this.chess.moveNumber(),
      fen: this.chess.fen()
    }
  }

  getFEN() {
    return this.chess.fen()
  }

  getTurn() {
    return this.chess.turn() === 'w' ? 1 : 2
  }

  getHistory() {
    return [...this.history]
  }

  setPaused(paused) {
    this.paused = !!paused
  }

  getGameOver() {
    if (this.chess.isGameOver()) {
      if (this.chess.isCheckmate()) {
        return { result: 'checkmate', winner: this.chess.turn() === 'w' ? 'black' : 'white' }
      }
      if (this.chess.isStalemate()) return { result: 'stalemate' }
      if (this.chess.isThreefoldRepetition()) return { result: 'repetition' }
      if (this.chess.isInsufficientMaterial()) return { result: 'insufficient-material' }
      if (this.chess.isDraw()) return { result: 'draw' }
    }
    return null
  }

  attemptMove(from, to, promotion = null) {
    if (this.paused) return { success: false, reason: 'paused' }
    
    if (this.promotionPending) {
      if (!promotion) return { success: false, reason: 'promotion required' }
      return this.resolvePromotion(promotion)
    }

    const fromSquare = typeof from === 'string' ? from : indexToAlgebraic(from)
    const toSquare = typeof to === 'string' ? to : indexToAlgebraic(to)
    
    const moves = this.chess.moves({ square: fromSquare, verbose: true })
    const move = moves.find(m => m.to === toSquare)
    
    if (!move) return { success: false, reason: 'illegal' }
    
    if (move.promotion && !promotion) {
      this.promotionPending = { from: algebraicToIndex(fromSquare), to: algebraicToIndex(toSquare), move }
      this.emit('promotion', { from: algebraicToIndex(fromSquare), to: algebraicToIndex(toSquare) })
      return { success: true, promotion: true, pending: { from: algebraicToIndex(fromSquare), to: algebraicToIndex(toSquare) } }
    }
    
    return this.makeMove(move, promotion || move.promotion)
  }

  resolvePromotion(promotion) {
    if (!this.promotionPending) return { success: false }
    const { move } = this.promotionPending
    this.promotionPending = null
    return this.makeMove(move, promotion)
  }

  makeMove(move, promotion = null) {
    const from = algebraicToIndex(move.from)
    const to = algebraicToIndex(move.to)
    const capturedPiece = move.captured ? PIECE_MAP[move.captured] : 0
    const isCapture = !!move.captured
    const isPromotion = !!move.promotion

    // chess.js generates ONE verbose move per promotion piece (in n,b,r,q
    // order) and chess.move() applies the promotion carried by that move
    // object — it ignores any separate choice. attemptMove() picks the first
    // variant for the destination (the knight), so passing it straight
    // through made EVERY promotion land as a knight regardless of what the
    // player or Stockfish chose. Normalize the caller's choice (letter or
    // Piece number) and override the variant before committing.
    const promoLetter = isPromotion
      ? (PROMOTION_LETTER[promotion] || move.promotion || 'q')
      : null
    const chessMove = isPromotion && promoLetter !== move.promotion
      ? { ...move, promotion: promoLetter }
      : move

    const moveResult = this.chess.move(chessMove)
    if (!moveResult) return { success: false, reason: 'illegal' }
    // chess.js v1 returns a Move object, not a SAN string. Storing the object
    // made the move list render "[object Object]" for every move (main.js
    // passes history[].move.san straight into innerHTML).
    const san = typeof moveResult === 'string' ? moveResult : moveResult.san

    // Numeric piece code for history/replay (PIECE_MAP is letter-keyed, so
    // the old `PIECE_MAP[promotion]` produced undefined for UI/bot input).
    const promoCode = isPromotion ? PIECE_MAP[promoLetter] : 0

    this.lastMove = { from, to }
    this.history.push({ 
      position: this.getPosition(), 
      move: { from, to, piece: PIECE_MAP[move.piece], captured: capturedPiece, promotion: promoCode, san } 
    })
    
    const moveData = {
      from, to,
      piece: PIECE_MAP[move.piece],
      captured: isCapture ? capturedPiece : 0,
      promotion: promoCode,
      san
    }
    
    this.emit('move', moveData)
    if (isCapture) this.emit('capture', moveData)
    if (this.chess.inCheck()) this.emit('check', this.chess.turn() === 'w' ? 1 : 2)
    
    const gameOver = this.getGameOver()
    if (gameOver) this.emit('gameover', gameOver)
    
    this.emit('position', this.getPosition())
    return { success: true, move: moveData }
  }

  undo() {
    if (this.history.length === 0) return false
    const last = this.history.pop()
    this.chess.undo()
    this.emit('position', this.getPosition())
    this.emit('undo', last.move)
    return true
  }

  getLegalMoves(square = null) {
    const squareArg = square !== null ? indexToAlgebraic(square) : undefined
    const moves = this.chess.moves({ square: squareArg, verbose: true })
    return moves.map(m => {
      const from = algebraicToIndex(m.from)
      const to = algebraicToIndex(m.to)
      const flags = m.flags === 'b' ? 2 : m.flags === 'c' || m.flags === 'x' ? 1 : 0
      const promotion = m.promotion ? PIECE_MAP[m.promotion] : 0
      return from | (to << 6) | (flags << 12) | (promotion << 16)
    })
  }

  isInCheck(color) {
    return this.chess.inCheck()
  }

  pieceTypeToIndex(type) {
    const map = { 'p': 1, 'n': 2, 'b': 3, 'r': 4, 'q': 5, 'k': 6 }
    return map[type.toLowerCase()] || 0
  }

getCastlingRights() {
    const fen = this.chess.fen()
    const parts = fen.split(' ')
    return parts[2] || '-'
  }

  flip() {
    this.orientation = this.orientation === 'white' ? 'black' : 'white'
    this.emit('flip', this.orientation)
  }
}
