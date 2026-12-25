import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  inspectImage,
  isAnimatedImage,
  isAnimatedImageFile,
  probeImageDimensions,
  probeImageFile,
  probeImageSize,
} from "../../src/media/image-probe.ts"
import { rmTreeSync } from "../support/scratch.ts"

const PNG_16_12 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAYAAABr5z2BAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAGklEQVR4nGNkYPhfz0ABYKFE86gBowYMHgMA0EsBrO0bd+gAAAAASUVORK5CYII=",
  "base64",
)

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
)

function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.alloc(16)
  app0.writeUInt16BE(0xffe0, 0)
  app0.writeUInt16BE(14, 2)
  app0.write("JFIF", 4, "ascii")
  const sof = Buffer.alloc(13)
  sof.writeUInt16BE(0xffc0, 0)
  sof.writeUInt16BE(11, 2)
  sof[4] = 8
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  sof[9] = 1
  sof[10] = 1
  sof[11] = 0x11
  sof[12] = 0
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])])
}

function riffChunk(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.write(type, 0, "ascii")
  head.writeUInt32LE(payload.length, 4)
  const pad = payload.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)
  return Buffer.concat([head, payload, pad])
}

function webp(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), ...chunks])
  const head = Buffer.alloc(8)
  head.write("RIFF", 0, "ascii")
  head.writeUInt32LE(body.length, 4)
  return Buffer.concat([head, body])
}

function vp8(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10)
  payload[3] = 0x9d
  payload[4] = 0x01
  payload[5] = 0x2a
  payload.writeUInt16LE(width, 6)
  payload.writeUInt16LE(height, 8)
  return webp([riffChunk("VP8 ", payload)])
}

function vp8l(width: number, height: number): Buffer {
  const payload = Buffer.alloc(5)
  payload[0] = 0x2f
  payload.writeUInt32LE((((height - 1) << 14) | (width - 1)) >>> 0, 1)
  return webp([riffChunk("VP8L", payload)])
}

function vp8x(width: number, height: number, flags: number): Buffer {
  const payload = Buffer.alloc(10)
  payload[0] = flags
  const w = width - 1
  const h = height - 1
  payload[4] = w & 0xff
  payload[5] = (w >>> 8) & 0xff
  payload[6] = (w >>> 16) & 0xff
  payload[7] = h & 0xff
  payload[8] = (h >>> 8) & 0xff
  payload[9] = (h >>> 16) & 0xff
  return webp([riffChunk("VP8X", payload)])
}

function pngChunk(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(payload.length, 0)
  head.write(type, 4, "ascii")
  return Buffer.concat([head, payload, Buffer.alloc(4)])
}

function apng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("acTL", Buffer.alloc(8)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

test("png IHDR dimensions are read", () => {
  assert.deepEqual(probeImageDimensions(PNG_16_12), { width: 16, height: 12 })
  assert.deepEqual(probeImageDimensions(PNG_1X1), { width: 1, height: 1 })
  assert.deepEqual(probeImageSize(PNG_16_12), { width: 16, height: 12 })
})

test("jpeg SOF dimensions are read after any earlier segment", () => {
  assert.deepEqual(probeImageDimensions(jpeg(64, 32)), { width: 64, height: 32 })
  assert.deepEqual(probeImageDimensions(jpeg(1170, 2532)), { width: 1170, height: 2532 })
})

test("webp VP8, VP8L and VP8X dimensions are read", () => {
  assert.deepEqual(probeImageDimensions(vp8(320, 240)), { width: 320, height: 240 })
  assert.deepEqual(probeImageDimensions(vp8l(100, 50)), { width: 100, height: 50 })
  assert.deepEqual(probeImageDimensions(vp8x(800, 600, 0x10)), { width: 800, height: 600 })
})

test("animated png and webp are marked without losing their dimensions", () => {
  const animatedPng = apng(5, 6)
  assert.deepEqual(probeImageDimensions(animatedPng), { width: 5, height: 6 })
  assert.equal(isAnimatedImage(animatedPng), true)
  assert.equal(isAnimatedImage(PNG_16_12), false)
  const animatedWebp = vp8x(800, 600, 0x02)
  assert.deepEqual(probeImageDimensions(animatedWebp), { width: 800, height: 600 })
  assert.equal(isAnimatedImage(animatedWebp), true)
  assert.equal(isAnimatedImage(vp8(320, 240)), false)
  const animChunk = webp([riffChunk("VP8X", Buffer.from([0x10, 0, 0, 0, 63, 0, 0, 31, 0, 0])), riffChunk("ANIM", Buffer.alloc(6))])
  assert.equal(isAnimatedImage(animChunk), true)
})

test("unknown, truncated and empty bytes fail silently", () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from("not an image"), Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("RIFF")]) {
    assert.equal(probeImageDimensions(bytes), undefined)
    assert.equal(inspectImage(bytes), undefined)
    assert.equal(isAnimatedImage(bytes), false)
  }
})

test("file helpers read the same dimensions and ignore missing files", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-probe-"))
  try {
    const png = path.join(home, "shot.png")
    writeFileSync(png, PNG_16_12)
    assert.deepEqual(probeImageFile(png), { width: 16, height: 12 })
    assert.equal(isAnimatedImageFile(png), false)
    assert.deepEqual(probeImageFile(path.join(home, "missing.png")), undefined)
    assert.equal(isAnimatedImageFile(path.join(home, "missing.png")), false)
  } finally {
    rmTreeSync(home)
  }
})
