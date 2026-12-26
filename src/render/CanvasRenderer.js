export class CanvasRenderer {
  constructor(ctx, width, height) {
    this.ctx = ctx
    this.width = width
    this.height = height
    this.squareSize = 0
    this.boardOffsetX = 0
    this.boardOffsetY = 0
    this.orientation = 1
    this.resize(width, height)
  }

  resize(width, height) {
    this.width = width
    this.height = height
    // Leave room for the horizontal tool row on compact screens.
    const compact = width <= 680 || width <= height || height <= 510
    const boardSize = Math.max(8, Math.min(width, height - (compact ? 202 : 120)) * 0.92)
    this.squareSize = boardSize / 8
    this.boardOffsetX = (width - boardSize) / 2
    this.boardOffsetY = (height - boardSize) / 2
  }

  clear() {
    this.ctx.fillStyle = '#262522'
    this.ctx.fillRect(0, 0, this.width, this.height)
  }

  squareToCoord(sq, orientation = 1) {
    const file = sq % 8
    const rank = Math.floor(sq / 8)
    if (orientation === 1) {
      return { file, rank: 7 - rank }
    } else {
      return { file: 7 - file, rank }
    }
  }

  coordToSquare(file, rank, orientation = 1) {
    if (orientation === 1) {
      return (7 - rank) * 8 + file
    } else {
      return rank * 8 + (7 - file)
    }
  }

  getSquareFromPoint(x, y) {
    const file = Math.floor((x - this.boardOffsetX) / this.squareSize)
    const rank = Math.floor((y - this.boardOffsetY) / this.squareSize)
    if (file < 0 || file > 7 || rank < 0 || rank > 7) return -1
    return this.coordToSquare(file, rank, this.orientation)
  }
}
