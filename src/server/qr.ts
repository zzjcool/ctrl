export const QR_BLOCK_GLYPH = "\u2588"
export const QR_TOP_GLYPH = "\u2580"
export const QR_BOTTOM_GLYPH = "\u2584"
export const QR_QUIET_MODULES = 2
export const QR_MAX_VERSION = 10

interface QrVersionSpec {
  version: number
  ecPerBlock: number
  groups: ReadonlyArray<readonly [number, number]>
  alignment: readonly number[]
}

const VERSIONS: readonly QrVersionSpec[] = [
  { version: 1, ecPerBlock: 10, groups: [[1, 16]], alignment: [] },
  { version: 2, ecPerBlock: 16, groups: [[1, 28]], alignment: [6, 18] },
  { version: 3, ecPerBlock: 26, groups: [[1, 44]], alignment: [6, 22] },
  { version: 4, ecPerBlock: 18, groups: [[2, 32]], alignment: [6, 26] },
  { version: 5, ecPerBlock: 24, groups: [[2, 43]], alignment: [6, 30] },
  { version: 6, ecPerBlock: 16, groups: [[4, 27]], alignment: [6, 34] },
  { version: 7, ecPerBlock: 18, groups: [[4, 31]], alignment: [6, 22, 38] },
  { version: 8, ecPerBlock: 22, groups: [[2, 38], [2, 39]], alignment: [6, 24, 42] },
  { version: 9, ecPerBlock: 22, groups: [[3, 36], [2, 37]], alignment: [6, 26, 46] },
  { version: 10, ecPerBlock: 26, groups: [[4, 43], [1, 44]], alignment: [6, 28, 50] },
]

export function qrVersionCount(): number {
  return VERSIONS.length
}

function dataCodewords(spec: QrVersionSpec): number {
  let total = 0
  for (const [blocks, length] of spec.groups) total += blocks * length
  return total
}

function byteCountBits(version: number): number {
  return version <= 9 ? 8 : 16
}

function fits(version: QrVersionSpec, byteLength: number): boolean {
  const capacity = dataCodewords(version) * 8
  const needed = 4 + byteCountBits(version.version) + byteLength * 8
  return needed <= capacity
}

function pickVersion(byteLength: number): QrVersionSpec {
  for (const spec of VERSIONS) if (fits(spec, byteLength)) return spec
  throw new Error(`qr: text needs more than ${QR_MAX_VERSION} versions`)
}

function gfMul(left: number, right: number): number {
  let a = left
  let b = right
  let result = 0
  while (b > 0) {
    if ((b & 1) !== 0) result ^= a
    b >>= 1
    a <<= 1
    if ((a & 0x100) !== 0) a ^= 0x11d
  }
  return result & 0xff
}

function rsGenerator(degree: number): number[] {
  let poly = [1]
  let root = 1
  for (let step = 0; step < degree; step += 1) {
    const next = new Array<number>(poly.length + 1).fill(0)
    for (let index = 0; index < poly.length; index += 1) {
      next[index] ^= poly[index] as number
      next[index + 1] ^= gfMul(poly[index] as number, root)
    }
    poly = next
    root = gfMul(root, 2)
  }
  return poly
}

function rsRemainder(data: readonly number[], degree: number): number[] {
  const generator = rsGenerator(degree)
  const remainder = new Array<number>(degree).fill(0)
  for (const byte of data) {
    const factor = byte ^ (remainder[0] as number)
    remainder.shift()
    remainder.push(0)
    for (let index = 0; index < degree; index += 1) {
      remainder[index] = (remainder[index] as number) ^ gfMul(generator[index + 1] as number, factor)
    }
  }
  return remainder
}

function bitsOf(bytes: readonly number[], spec: QrVersionSpec): number[] {
  const bits: number[] = []
  const push = (value: number, width: number) => {
    for (let index = width - 1; index >= 0; index -= 1) bits.push((value >>> index) & 1)
  }
  push(4, 4)
  push(bytes.length, byteCountBits(spec.version))
  for (const byte of bytes) push(byte, 8)
  const capacity = dataCodewords(spec) * 8
  const terminator = Math.min(4, capacity - bits.length)
  for (let index = 0; index < terminator; index += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const codewords: number[] = []
  for (let index = 0; index < bits.length; index += 8) {
    let byte = 0
    for (let offset = 0; offset < 8; offset += 1) byte = (byte << 1) | (bits[index + offset] as number)
    codewords.push(byte)
  }
  const pads = [0xec, 0x11]
  let pad = 0
  while (codewords.length < dataCodewords(spec)) {
    codewords.push(pads[pad % 2] as number)
    pad += 1
  }
  return codewords
}

function interleave(codewords: readonly number[], spec: QrVersionSpec): number[] {
  const blocks: number[][] = []
  let offset = 0
  for (const [count, length] of spec.groups) {
    for (let block = 0; block < count; block += 1) {
      blocks.push(codewords.slice(offset, offset + length))
      offset += length
    }
  }
  const ecc = blocks.map((block) => rsRemainder(block, spec.ecPerBlock))
  const result: number[] = []
  const longest = Math.max(...blocks.map((block) => block.length))
  for (let index = 0; index < longest; index += 1) {
    for (const block of blocks) {
      const byte = block[index]
      if (byte !== undefined) result.push(byte)
    }
  }
  for (let index = 0; index < spec.ecPerBlock; index += 1) {
    for (const block of ecc) result.push(block[index] as number)
  }
  return result
}

function formatBits(mask: number): number {
  const data = mask
  let remainder = data
  for (let step = 0; step < 10; step += 1) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537)
  return (((data << 10) | remainder) ^ 0x5412) & 0x7fff
}

function versionBits(version: number): number {
  let remainder = version
  for (let step = 0; step < 12; step += 1) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25)
  return ((version << 12) | remainder) & 0x3ffff
}

class QrGrid {
  readonly size: number
  readonly modules: boolean[][]
  readonly reserved: boolean[][]

  constructor(version: number) {
    this.size = 17 + version * 4
    this.modules = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false))
    this.reserved = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false))
  }

  setFunction(row: number, col: number, dark: boolean): void {
    if (row < 0 || col < 0 || row >= this.size || col >= this.size) return
    this.modules[row]![col] = dark
    this.reserved[row]![col] = true
  }

  setData(row: number, col: number, dark: boolean): void {
    this.modules[row]![col] = dark
  }
}

function drawFinder(grid: QrGrid, centerRow: number, centerCol: number): void {
  for (let dr = -4; dr <= 4; dr += 1) {
    for (let dc = -4; dc <= 4; dc += 1) {
      const row = centerRow + dr
      const col = centerCol + dc
      const ring = Math.max(Math.abs(dr), Math.abs(dc))
      grid.setFunction(row, col, ring !== 2 && ring !== 4)
    }
  }
}

function drawAlignment(grid: QrGrid, centerRow: number, centerCol: number): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const ring = Math.max(Math.abs(dr), Math.abs(dc))
      grid.setFunction(centerRow + dr, centerCol + dc, ring !== 1)
    }
  }
}

function drawFunctionPatterns(grid: QrGrid, spec: QrVersionSpec): void {
  const size = grid.size
  for (let index = 0; index < size; index += 1) {
    grid.setFunction(6, index, index % 2 === 0)
    grid.setFunction(index, 6, index % 2 === 0)
  }
  drawFinder(grid, 3, 3)
  drawFinder(grid, 3, size - 4)
  drawFinder(grid, size - 4, 3)
  const alignment = spec.alignment
  for (const row of alignment) {
    for (const col of alignment) {
      if (row === 6 && col === 6) continue
      if (row === 6 && col === size - 7) continue
      if (row === size - 7 && col === 6) continue
      drawAlignment(grid, row, col)
    }
  }
  const bits = formatBits(0)
  for (let index = 0; index < 15; index += 1) {
    const bit = ((bits >>> index) & 1) !== 0
    if (index < 6) grid.setFunction(index, 8, bit)
    else if (index < 8) grid.setFunction(index + 1, 8, bit)
    else grid.setFunction(size - 15 + index, 8, bit)
    if (index < 8) grid.setFunction(8, size - 1 - index, bit)
    else if (index < 9) grid.setFunction(8, 15 - index, bit)
    else grid.setFunction(8, 14 - index, bit)
  }
  grid.setFunction(size - 8, 8, true)
  if (spec.version >= 7) {
    const version = versionBits(spec.version)
    for (let index = 0; index < 18; index += 1) {
      const bit = ((version >>> index) & 1) !== 0
      const row = Math.floor(index / 3)
      const col = size - 11 + (index % 3)
      grid.setFunction(row, col, bit)
      grid.setFunction(col, row, bit)
    }
  }
}

function drawData(grid: QrGrid, codewords: readonly number[]): void {
  const size = grid.size
  let bitIndex = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vertical = 0; vertical < size; vertical += 1) {
      for (let offset = 0; offset < 2; offset += 1) {
        const col = right - offset
        const upward = ((right + 1) & 2) === 0
        const row = upward ? size - 1 - vertical : vertical
        if (grid.reserved[row]![col] === true) continue
        if (bitIndex < codewords.length * 8) {
          const byte = codewords[bitIndex >>> 3] as number
          grid.setData(row, col, ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0)
          bitIndex += 1
        }
      }
    }
  }
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (grid.reserved[row]![col] === true) continue
      grid.setData(row, col, (grid.modules[row]![col] as boolean) !== ((row + col) % 2 === 0))
    }
  }
}

export function encodeQr(text: string): boolean[][] {
  const bytes = Array.from(new TextEncoder().encode(text))
  const spec = pickVersion(bytes.length)
  const grid = new QrGrid(spec.version)
  drawFunctionPatterns(grid, spec)
  drawData(grid, interleave(bitsOf(bytes, spec), spec))
  return grid.modules
}

export function renderQr(text: string, quiet: number = QR_QUIET_MODULES): string[] {
  const matrix = encodeQr(text)
  const pad = Math.max(0, Math.floor(quiet))
  const width = matrix.length + pad * 2
  const rows: boolean[][] = []
  const blank = new Array<boolean>(width).fill(false)
  for (let index = 0; index < pad; index += 1) rows.push(blank)
  for (const line of matrix) {
    const row = new Array<boolean>(width).fill(false)
    for (let col = 0; col < line.length; col += 1) row[pad + col] = line[col] === true
    rows.push(row)
  }
  for (let index = 0; index < pad; index += 1) rows.push(blank)
  const lines: string[] = []
  for (let index = 0; index < rows.length; index += 2) {
    const top = rows[index] as boolean[]
    const bottom = rows[index + 1] ?? new Array<boolean>(width).fill(false)
    let line = ""
    for (let col = 0; col < width; col += 1) {
      const upper = top[col] === true
      const lower = bottom[col] === true
      if (upper && lower) line += QR_BLOCK_GLYPH
      else if (upper) line += QR_TOP_GLYPH
      else if (lower) line += QR_BOTTOM_GLYPH
      else line += " "
    }
    lines.push(line)
  }
  return lines
}
