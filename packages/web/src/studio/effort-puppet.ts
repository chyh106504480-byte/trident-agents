import claudeSheet from './assets/effort-claude.webp'
import codexSheet from './assets/effort-codex.webp'
import agySheet from './assets/effort-agy.webp'
import { stepPose, topStage, type SheetAgent } from './effort-stages.js'

// Ported from Codex's approved prototype (trident-effort-cast.html, 2026-11-24). Each sheet is a 3x2
// grid of poses, one per stage. The still drawings come alive by inverse-warping a coarse mesh (face,
// hair, book, hands, wings and ears each on their own timing), plus small props drawn on top.

const sheetUrls: Record<SheetAgent, string> = { claude: claudeSheet, codex: codexSheet, agy: agySheet }

const W = 320
const RES = 32
const UNIT = W / RES
const STRIDE = RES + 1

const clamp = (x: number, min: number, max: number): number => Math.min(max, Math.max(min, x))
const ease = (x: number): number => {
  const a = clamp(x, 0, 1)
  return a * a * (3 - 2 * a)
}
const wave = (x: number): number => Math.sin(x * Math.PI * 2)
const bell = (x: number, centre: number, width: number): number => Math.exp(-(((x - centre) / width) ** 2))
const damp = (value: number, target: number, rate: number, dt: number): number => value + (target - value) * (1 - Math.exp(-rate * dt))

type Eye = readonly [cx: number, cy: number, rx: number, ry: number, incline: number]

// Eye axes measured by hand on each 512-pixel drawing, before scale and pose deformation.
const eyeGuides: Record<SheetAgent, readonly (readonly Eye[])[]> = {
  claude: [
    [[210, 226, 35, 18, 0.07], [321, 210, 34, 22, -0.18]],
    [[196, 250, 35, 15, 0.1], [301, 231, 34, 19, -0.17]],
    [[203, 257, 35, 16, 0.12], [302, 235, 35, 20, -0.17]],
    [[204, 267, 33, 14, 0.15], [312, 250, 33, 17, -0.25]],
    [[195, 211, 38, 24, 0.04], [306, 195, 37, 24, -0.15]],
    [[195, 243, 39, 23, 0.11], [311, 241, 40, 23, -0.1]],
  ],
  codex: [
    [[222, 243, 31, 15, 0.06], [314, 222, 31, 17, -0.2]],
    [[222, 219, 32, 17, -0.12], [315, 192, 31, 18, -0.13]],
    [[216, 268, 33, 13, 0.1], [304, 250, 31, 16, -0.24]],
    [[215, 260, 30, 12, 0.16], [307, 248, 30, 14, -0.21]],
    [[215, 205, 32, 19, 0.03], [298, 185, 30, 20, -0.14]],
    [[217, 248, 32, 12, 0.14], [303, 234, 31, 15, -0.19]],
  ],
  agy: [
    [[221, 253, 28, 20, 0.07], [320, 232, 29, 22, -0.18]],
    [[219, 253, 27, 20, 0.07], [312, 229, 34, 23, -0.08]],
    [[201, 227, 24, 20, -0.05], [303, 249, 33, 22, 0.17]],
    [[216, 262, 27, 17, 0.12], [309, 252, 29, 18, -0.19]],
    [[221, 238, 29, 23, 0.05], [307, 213, 26, 22, -0.18]],
    [[220, 242, 29, 20, 0.05], [311, 230, 28, 22, -0.12]],
  ],
}
const bookHeight = [0.78, 0.77, 0.79, 0.77, 0.69, 0.61]

type MeshNode = { head: number; locks: number; book: number; leaf: number; hand: number; wingL: number; wingR: number; earL: number; earR: number }
type EyeColumn = { top: number; base: number; above: number; edge: number } | undefined
type Prepared = { drawings: Uint8ClampedArray[]; meshes: MeshNode[][]; eyes: EyeColumn[][] }
type Motion = {
  face: number
  nod: number
  hair: number
  tips: number
  lift: number
  leafX: number
  leafY: number
  finger: number
  blink: number
  gaze: number
  wingL: number
  wingR: number
  earL: number
  earR: number
}

const makeMesh = (frame: number): MeshNode[] => {
  const mesh: MeshNode[] = []
  for (let row = 0; row <= RES; row++) {
    for (let col = 0; col <= RES; col++) {
      const x = col / RES
      const y = row / RES
      mesh.push({
        head: 1 - ease((y - 0.48) / 0.34),
        locks: bell(Math.abs(x - 0.5), 0.32, 0.13) * ease((y - 0.24) / 0.52),
        book: bell(x, 0.48, 0.27) * bell(y, bookHeight[frame], 0.18),
        leaf: bell(x, frame === 4 ? 0.3 : 0.39, 0.14) * bell(y, bookHeight[frame] - 0.055, 0.11),
        hand: bell(x, frame === 2 ? 0.42 : 0.31, 0.13) * bell(y, bookHeight[frame], 0.115),
        wingL: bell(x, 0.18, 0.18) * bell(y, 0.56, 0.23),
        wingR: bell(x, 0.82, 0.18) * bell(y, 0.55, 0.23),
        earL: bell(x, 0.3, 0.14) * bell(y, 0.17, 0.12),
        earR: bell(x, 0.7, 0.14) * bell(y, 0.17, 0.12),
      })
    }
  }
  return mesh
}

const makeEyeColumns = (agent: SheetAgent, frame: number): EyeColumn[] => {
  const columns: EyeColumn[] = new Array(W)
  for (const [cx, cy, rx, ry, incline] of eyeGuides[agent][frame] ?? []) {
    for (let px = Math.max(0, Math.floor(((cx - rx) * W) / 512)); px < ((cx + rx) * W) / 512; px++) {
      const x = (px * 512) / W
      const edge = Math.sqrt(Math.max(0, 1 - ((x - cx) / rx) ** 2))
      if (edge < 0.15) continue
      const mid = ((cy + (x - cx) * incline) * W) / 512
      const top = mid - (ry * edge * W) / 512
      const base = mid + (ry * 0.84 * edge * W) / 512
      columns[px] = { top, base, above: top - ((3 + 7 * edge) * W) / 512, edge }
    }
  }
  return columns
}

// Decoding and slicing a sheet costs a few milliseconds; keep it for the life of the page.
const prepared = new Map<SheetAgent, Promise<Prepared>>()

const prepare = (agent: SheetAgent): Promise<Prepared> => {
  const known = prepared.get(agent)
  if (known) return known
  const work = (async (): Promise<Prepared> => {
    const atlas = new Image()
    atlas.src = sheetUrls[agent]
    await atlas.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = W
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('2d canvas unavailable')
    ctx.imageSmoothingQuality = 'high'
    const side = atlas.naturalWidth / 3
    const out: Prepared = { drawings: [], meshes: [], eyes: [] }
    for (let i = 0; i <= topStage; i++) {
      ctx.clearRect(0, 0, W, W)
      ctx.drawImage(atlas, (i % 3) * side, Math.floor(i / 3) * side, side, side, 0, 0, W, W)
      out.drawings.push(ctx.getImageData(0, 0, W, W).data)
      out.meshes.push(makeMesh(i))
      out.eyes.push(makeEyeColumns(agent, i))
    }
    return out
  })()
  work.catch(() => prepared.delete(agent))
  prepared.set(agent, work)
  return work
}

const turnPage = (c: CanvasRenderingContext2D, frame: number, part: number): void => {
  if (part <= 0 || part >= 1) return
  const angle = Math.PI * part
  const arc = Math.sin(angle)
  const width = frame === 4 ? 99 : 93
  const sx = frame === 4 ? 190 : 246
  const sy = frame === 4 ? 349 : 409
  const dx = Math.cos(angle) * width
  const dy = -32 - arc * (frame === 4 ? 63 : 57)
  c.save()
  c.translate(sx, sy)
  c.globalAlpha = Math.min(1, part * 10, (1 - part) * 9)
  const grad = c.createLinearGradient(0, -2, dx * 0.55 + 0.1, dy)
  grad.addColorStop(0, '#e6bc91')
  grad.addColorStop(0.45, '#fff1d7')
  grad.addColorStop(1, '#fff8eb')
  c.fillStyle = grad
  c.strokeStyle = '#76513e'
  c.lineWidth = 1.5
  c.beginPath()
  c.moveTo(0, 0)
  c.bezierCurveTo(dx * 0.21 + 6 * arc, -20 - 25 * arc, dx * 0.71 + 11 * arc, dy - 1, dx, dy)
  c.quadraticCurveTo(dx + 9 * arc, dy + 12, dx * 0.99 + arc * 7, dy + 19)
  c.bezierCurveTo(dx * 0.63, dy + 18, dx * 0.19, -8, 0, 0)
  c.fill()
  c.stroke()
  c.restore()
}

// The old pixel crab, now a bookmark peeking over Claude's book at the top stage.
const bookmark = (c: CanvasRenderingContext2D, age: number, still: boolean): void => {
  if (!still && age < 0.46) return
  const t = still ? 2 : Math.max(0, age - 0.46)
  const up = still ? 1 : ease(t / 0.31) + 0.14 * bell(t, 0.34, 0.095)
  c.save()
  c.translate(373, 256)
  c.beginPath()
  c.moveTo(-49, -80)
  c.lineTo(49, -80)
  c.lineTo(49, 1)
  c.lineTo(-49, -1)
  c.clip()
  c.translate(0, 17 - 48 * up)
  c.rotate(still ? -0.055 : -0.055 + 0.038 * wave(t / 2.15) * ease(t / 0.45))
  c.scale(2.5, 2.5)
  const arm = !still && t > 0.38 && t < 1.38 ? Math.round(1.6 * (1 - wave((t - 0.38) / 0.38))) : 0
  const parts: [number, number, number, number][] = [
    [-7, 1, 14, 8], [-9, 4, 2, 4], [7, 4, 2, 4], [-11, 2, 2, 4], [9, -arm + 1, 2, 5 + arm], [-11, 1, 1, 2],
    [10, -arm, 1, 2], [-6, 9, 2, 3], [-2, 9, 2, 3], [2, 9, 2, 3], [5, 9, 2, 3],
  ]
  c.fillStyle = '#fff0d4'
  for (const [px, py, ww, hh] of parts) c.fillRect(px - 1, py - 1, ww + 2, hh + 2)
  c.fillStyle = '#91472f'
  for (const [px, py, ww, hh] of parts) c.fillRect(px, py, ww, hh)
  c.fillStyle = '#e58661'
  c.fillRect(-7, 1, 14, 7)
  c.fillRect(-10, 2, 2, 3)
  c.fillRect(9, 1 - arm, 2, 3)
  c.fillStyle = '#f4a17b'
  c.fillRect(-6, 1, 12, 1)
  c.fillStyle = '#38251f'
  const peep = !still && t > 1.5 && (t - 1.5) % 3.2 < 0.13
  c.fillRect(-4, peep ? 5 : 3, 2, peep ? 1 : 3)
  c.fillRect(2, peep ? 5 : 3, 2, peep ? 1 : 3)
  c.restore()
}

const strokePath = (c: CanvasRenderingContext2D, points: readonly (readonly [number, number])[], amount: number): void => {
  const until = clamp(amount, 0, 1) * (points.length - 1)
  c.beginPath()
  c.moveTo(points[0][0], points[0][1])
  for (let i = 1; i < points.length && until > i - 1; i++) {
    const f = Math.min(1, until - i + 1)
    const a = points[i - 1]
    const b = points[i]
    c.lineTo(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f)
  }
  c.stroke()
}

const drawDraft = (c: CanvasRenderingContext2D, frame: number, age: number, still: boolean): void => {
  c.save()
  c.lineCap = c.lineJoin = 'round'
  if (frame === 1 && !still) {
    const tap = bell(age % 2.6, 0.54, 0.095)
    if (tap > 0.04) {
      c.globalAlpha = tap * 0.7
      c.lineWidth = 2.6
      c.strokeStyle = '#8d76a5'
      strokePath(c, [[247, 260], [255, 255]], 1)
      strokePath(c, [[245, 255], [248, 247]], 1)
    }
  } else if (frame === 2 || frame === 3 || frame === 5) {
    const complete = still ? 1 : ease((age - 0.16) / (frame === 5 ? 1.1 : 0.82))
    c.strokeStyle = '#377889'
    c.lineWidth = frame === 5 ? 2.6 : 1.8
    if (frame === 2) {
      strokePath(c, [[248, 441], [272, 438], [301, 448], [283, 461]], complete)
    } else if (frame === 3) {
      strokePath(c, [[241, 481], [258, 470], [283, 477], [268, 487], [241, 481]], complete)
    } else {
      c.translate(215, 473)
      strokePath(c, [[0, 0], [37, -10], [67, -1], [32, 10], [0, 0], [1, 9], [32, 19], [67, 8], [67, -1]], complete)
      if (complete > 0.65) strokePath(c, [[32, 10], [32, 19]], (complete - 0.65) / 0.35)
    }
  } else if (frame === 4 && !still) {
    const beat = bell(age % 2.7, 0.62, 0.16)
    c.globalAlpha = beat * 0.74
    c.strokeStyle = '#8068a8'
    c.lineWidth = 3
    strokePath(c, [[88, 269], [74, 260], [69, 248]], 1)
    strokePath(c, [[408, 277], [421, 269]], 1)
  }
  c.restore()
}

const star = (c: CanvasRenderingContext2D, x: number, y: number, radius: number, hue: string, rotation = 0): void => {
  c.save()
  c.translate(x, y)
  c.rotate(rotation)
  c.lineJoin = 'round'
  c.fillStyle = hue
  c.strokeStyle = '#8d6592'
  c.lineWidth = Math.max(1.4, radius * 0.13)
  c.beginPath()
  for (let j = 0; j < 10; j++) {
    const a = -Math.PI / 2 + (j * Math.PI) / 5
    const r = j % 2 ? radius * 0.46 : radius
    if (j) c.lineTo(Math.cos(a) * r, Math.sin(a) * r)
    else c.moveTo(Math.cos(a) * r, Math.sin(a) * r)
  }
  c.closePath()
  c.fill()
  c.stroke()
  c.fillStyle = '#fff8dc'
  c.beginPath()
  c.ellipse(-radius * 0.15, -radius * 0.22, radius * 0.22, radius * 0.105, -0.7, 0, Math.PI * 2)
  c.fill()
  c.restore()
}

const catNodes: [number, number][] = [[-71, -49], [-34, -25], [0, -30], [34, -25], [71, -49], [65, 10], [48, 29], [0, 39], [-48, 29], [-65, 10], [-71, -49]]

const drawStars = (c: CanvasRenderingContext2D, frame: number, age: number, still: boolean): void => {
  if (!frame) return
  const t = still ? 0.65 : age
  if (frame === 1) {
    star(c, 67 + 10 * wave(t / 2.75), 226 + 11 * wave(t / 2.15), 15, '#ffd876', 0.16 * wave(t / 2.6))
  } else if (frame === 2) {
    const a = t * 2.7
    c.save()
    c.strokeStyle = '#bca4cd'
    c.lineWidth = 2
    c.globalAlpha = 0.72
    c.beginPath()
    c.ellipse(80, 192, 12, 8, 0, a - 1.8, a - 0.35)
    c.stroke()
    c.restore()
    star(c, 80 + 12 * Math.cos(a), 192 + 8 * Math.sin(a), 15, '#ffe08a', 0.28 * Math.sin(a))
  } else if (frame === 3) {
    const a = t * 2.25
    const dots: [number, number, number, string][] = [
      [Math.cos(a) * 48, Math.sin(a) * 13, 13, '#ffdc83'],
      [-Math.cos(a) * 48, -Math.sin(a) * 13, 10, '#e7b9f4'],
    ]
    dots.sort((l, r) => l[1] - r[1])
    c.save()
    c.globalAlpha = 0.55
    c.lineWidth = 2
    c.strokeStyle = '#a5aad5'
    c.beginPath()
    c.ellipse(258, 391, 49, 14, 0, 0, 2 * Math.PI)
    c.stroke()
    c.restore()
    for (const [dx, dy, r, col] of dots) star(c, 258 + dx, 391 + dy, r, col, a * 0.18)
  } else if (frame === 4) {
    const phase = still ? 0.9 : age % 2.65
    let x = 453
    let y = 248
    if (phase < 0.8) {
      const f = ease(phase / 0.8)
      x = 339 + 123 * f
      y = 173 + 75 * f - 39 * Math.sin(Math.PI * f)
    } else {
      x = 460 + 6 * wave((phase - 0.8) / 1.3)
      y = 249 + 3 * wave((phase - 0.8) / 1.3)
    }
    star(c, x, y, 15, '#ffdd80', 0.3 * wave(t / 1.8))
    if (!still && phase < 0.8) {
      c.save()
      c.globalAlpha = 0.57
      c.strokeStyle = '#d6a1a6'
      c.lineWidth = 2.4
      c.lineCap = 'round'
      strokePath(c, [[x - 31, y - 12], [x - 23, y - 9], [x - 18, y - 7]], 1)
      c.restore()
    }
  } else {
    // Top stage: the stars in her palms join into a cat's face.
    const appear = still ? 1 : ease((age - 0.15) / 1.25)
    c.save()
    c.translate(272, 393 + (still ? 0 : 4 * wave(age / 3.4)))
    const halo = c.createRadialGradient(0, 0, 3, 0, 0, 80)
    halo.addColorStop(0, 'rgba(74,64,127,.38)')
    halo.addColorStop(0.68, 'rgba(81,87,146,.19)')
    halo.addColorStop(1, 'rgba(79,86,148,0)')
    c.fillStyle = halo
    c.fillRect(-86, -82, 172, 164)
    c.beginPath()
    c.moveTo(...catNodes[0])
    for (const p of catNodes.slice(1)) c.lineTo(...p)
    c.closePath()
    c.fillStyle = `rgba(51,61,106,${0.6 * appear})`
    c.fill()
    c.lineJoin = c.lineCap = 'round'
    c.strokeStyle = '#535d8b'
    c.lineWidth = 6
    strokePath(c, catNodes, appear)
    c.strokeStyle = '#ffe6a0'
    c.lineWidth = 3.4
    strokePath(c, catNodes, appear)
    for (let i = 0; i < catNodes.length - 1; i++) {
      const on = clamp(appear * (catNodes.length - 1) - i + 1, 0, 1)
      if (on > 0) star(c, catNodes[i][0], catNodes[i][1], (i === 0 || i === 4 ? 11 : 6) * on, '#ffdf81', i * 0.27)
    }
    const face = clamp((appear - 0.78) / 0.22, 0, 1)
    if (face > 0) {
      c.globalAlpha = face
      c.fillStyle = '#fff4c7'
      c.strokeStyle = '#655a85'
      c.lineWidth = 1.3
      for (const ex of [-24, 24]) {
        c.beginPath()
        c.ellipse(ex, 4, 4, 6, 0, 0, Math.PI * 2)
        c.fill()
        c.stroke()
      }
      c.beginPath()
      c.moveTo(-4, 12)
      c.lineTo(4, 12)
      c.lineTo(0, 17)
      c.closePath()
      c.fill()
      c.stroke()
      c.strokeStyle = '#fff0c4'
      c.lineWidth = 2.5
      for (const sign of [-1, 1]) {
        strokePath(c, [[sign * 47, 11], [sign * 78, 5]], 1)
        strokePath(c, [[sign * 47, 16], [sign * 76, 21]], 1)
      }
    }
    c.restore()
  }
}

/** A live drawing of one employee on the effort slider. */
export interface EffortPuppet {
  /** Look to walk towards (0..5); she passes through each look in between. */
  setStage(stage: number): void
  /** Where the thumb is along the track (0..1); only its speed matters, for the lean while dragging. */
  setPosition(t: number): void
  /** Stop drawing and drop listeners. */
  destroy(): void
}

/**
 * Animate `agent` on `portrait`, mirroring a head-and-shoulders crop onto the slider thumb. `mini` is
 * asked for the thumb's canvas on every frame, because the thumb remounts its inside on each settle.
 * Draws about 30 times a second (every other frame at 60 Hz), never while the page is hidden, and only
 * once per change when the viewer asks for reduced motion. A hidden stage (very short windows) still
 * feeds the thumb, since a canvas draws whether or not it is displayed.
 */
export function createEffortPuppet(agent: SheetAgent, portrait: HTMLCanvasElement, mini: () => HTMLCanvasElement | null, stage: number): EffortPuppet {
  const stageCtx = portrait.getContext('2d')
  const buffer = document.createElement('canvas')
  buffer.width = buffer.height = W
  const bufferCtx = buffer.getContext('2d')
  if (!stageCtx || !bufferCtx) return { setStage() {}, setPosition() {}, destroy() {} }
  stageCtx.imageSmoothingQuality = 'high'
  const pixels = bufferCtx.createImageData(W, W)
  const offset = new Float32Array(STRIDE * STRIDE * 2)
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')
  const calm = (): boolean => reduced?.matches ?? false

  let data: Prepared | null = null
  let dead = false
  let selected = clamp(Math.round(stage), 0, topStage)
  let pose = selected
  let age = 0
  let elapsed = 0
  let lean = 0
  let hairDrag = 0
  let target = 0
  let shown = 0
  let lastShown = 0
  let frameId = 0
  let lastTick = 0

  const warp = (frame: number, m: Motion): void => {
    if (!data) return
    const mesh = data.meshes[frame]
    for (let n = 0; n < mesh.length; n++) {
      const p = mesh[n]
      offset[n * 2] = -(p.head * m.face + p.locks * m.hair + p.leaf * m.leafX + p.hand * m.finger + p.earL * m.earL + p.earR * m.earR) * W
      offset[n * 2 + 1] = -(p.head * m.nod + p.book * m.lift + p.leaf * m.leafY + p.locks * m.tips + p.wingL * m.wingL + p.wingR * m.wingR) * W
    }
    const src = data.drawings[frame]
    const out = pixels.data
    const columns = data.eyes[frame]
    for (let y = 0; y < W; y++) {
      const row = Math.floor(y / UNIT)
      const fy = (y % UNIT) / UNIT
      for (let col = 0; col < RES; col++) {
        const a = (row * STRIDE + col) * 2
        const b = a + STRIDE * 2
        let dx = offset[a] * (1 - fy) + offset[b] * fy
        let dy = offset[a + 1] * (1 - fy) + offset[b + 1] * fy
        const ddx = (offset[a + 2] * (1 - fy) + offset[b + 2] * fy - dx) / UNIT
        const ddy = (offset[a + 3] * (1 - fy) + offset[b + 3] * fy - dy) / UNIT
        const end = col * UNIT + UNIT
        for (let x = col * UNIT; x < end; x++, dx += ddx, dy += ddy) {
          let sx = clamp(x + dx, 0, W - 1.001)
          let sy = clamp(y + dy, 0, W - 1.001)
          const eye = columns[sx | 0]
          let lash = 0
          if (eye && sy > eye.above && sy < eye.base) {
            const { top, base, above, edge } = eye
            const gap = base - top
            if (sy >= top) sx = clamp(sx - m.gaze * edge * Math.sin((Math.PI * (sy - top)) / gap), 0, W - 1.001)
            if (m.blink > 0.01) {
              const lid = top + gap * m.blink * 0.97
              lash = m.blink * m.blink * edge * Math.max(0, 1 - Math.abs(sy - lid))
              sy = sy < lid ? above + ((sy - above) * (top - above)) / (lid - above) : top + ((sy - lid) * gap) / Math.max(0.15, base - lid)
            }
          }
          const ix = sx | 0
          const iy = sy | 0
          const fx = sx - ix
          const v = sy - iy
          const p = (iy * W + ix) * 4
          const q = p + W * 4
          const to = (y * W + x) * 4
          if (!(src[p + 3] | src[p + 7] | src[q + 3] | src[q + 7])) {
            out[to + 3] = 0
            continue
          }
          const w0 = (1 - fx) * (1 - v)
          const w1 = fx * (1 - v)
          const w2 = (1 - fx) * v
          const w3 = fx * v
          for (let ch = 0; ch < 4; ch++) out[to + ch] = src[p + ch] * w0 + src[p + 4 + ch] * w1 + src[q + ch] * w2 + src[q + 4 + ch] * w3
          if (lash > 0.02) {
            out[to] += (86 - out[to]) * lash
            out[to + 1] += (48 - out[to + 1]) * lash
            out[to + 2] += (39 - out[to + 2]) * lash
          }
        }
      }
    }
    bufferCtx.putImageData(pixels, 0, 0)
  }

  const draw = (dt: number): void => {
    const still = calm()
    if (still) {
      pose = selected
      age = 2
    }
    if (pose !== selected && age > 0.096) {
      pose = stepPose(pose, selected)
      age = 0
    }
    const velocity = clamp(((shown - lastShown) * topStage) / Math.max(0.008, dt), -4, 4)
    lastShown = shown
    lean = still ? 0 : damp(lean, velocity, 8, dt)
    hairDrag = still ? 0 : damp(hairDrag, lean, 4.2, dt)
    const clock = still ? 0 : elapsed
    const settled = pose === selected
    const breathing = still ? 0 : wave(clock / 3.15 + pose * 0.035)
    const enter = still ? 0 : Math.exp(-age * 7.1) * Math.sin(age * 22)
    const pagePhase = still ? 0 : (age + 0.04) % (pose === 4 ? 2.85 : 3.35)
    let pagePart = -1
    if (pose === 1) pagePart = (pagePhase - 0.2) / 0.62
    if (pose === 4 && pagePhase > 0.16 && pagePhase < 0.96) pagePart = ((pagePhase - 0.16) % 0.4) / 0.4
    const flipping = pagePart > 0 && pagePart < 1 ? Math.sin(pagePart * Math.PI) : 0
    const read = still ? 0 : wave(clock / (pose === 3 ? 1.74 : 2.75))
    const btime = clock % 3.83
    const blink = still ? 0 : Math.max(bell(btime, 1.74, 0.073), 0.94 * bell(btime, 3.31, 0.06) * (pose === 0 ? 1 : 0))
    const deep = pose === topStage ? 1 : 0
    const m: Motion = {
      face: still ? 0 : (0.007 + 0.002 * pose) * read + lean * 0.008,
      nod: still ? 0 : breathing * 0.004 + (pose === 3 ? 0.009 * (read + 0.25) : 0),
      hair: still ? 0 : 0.008 * wave(clock / 2.5 - 0.18) - hairDrag * 0.021 - enter * 0.012,
      tips: still ? 0 : 0.004 * breathing + 0.012 * enter,
      lift: still ? 0 : 0.009 * breathing - enter * (0.021 + deep * 0.017) - flipping * 0.01,
      leafX: still ? 0 : (pose === 4 ? -0.028 : -0.017) * flipping,
      leafY: still ? 0 : -0.023 * flipping,
      finger: still ? 0 : pose === 2 ? 0.018 * read : 0.004 * breathing,
      blink,
      gaze: still ? 0 : 0.82 * read + lean * 0.6,
      wingL: 0,
      wingR: 0,
      earL: 0,
      earR: 0,
    }
    if (!still && agent === 'codex') {
      const flick = pose === 4 ? bell((age + 0.01) % 2.7, 0.62, 0.19) : 0
      const spread = [0.0025, 0.005, 0.009, 0.017, 0.023, 0.02][pose]
      m.wingL = spread * wave(clock / 2.05) - flick * 0.043
      m.wingR = spread * wave(clock / 2.23 + 0.29) + flick * 0.032
      m.leafX = 0
      m.leafY = 0
      m.finger = pose >= 2 ? 0.014 * wave(clock / 0.88) + 0.005 * read : 0.005 * read
      m.lift = breathing * 0.005 - enter * 0.017
    }
    if (!still && agent === 'agy') {
      const twitch = bell((clock + 0.2) % 2.48, 0.65, 0.1)
      m.earL = 0.011 * read + twitch * (pose <= 2 ? -0.048 : -0.026)
      m.earR = -0.01 * read + bell(clock % 2.48, 0.71, 0.14) * 0.024
      m.leafX = 0
      m.leafY = 0
      m.lift = breathing * 0.004
      m.finger = pose === 4 ? -0.026 * bell(age % 2.65, 0.8, 0.16) : 0.009 * read
    }
    warp(pose, m)

    const c = stageCtx
    c.clearRect(0, 0, portrait.width, portrait.height)
    c.save()
    c.scale(portrait.width / 512, portrait.height / 512)
    c.translate(256, 481)
    c.rotate(still ? 0 : (0.01 + (pose === 0 ? 0.01 : 0)) * read + lean * 0.018 + enter * 0.021)
    const beat = enter * (pose === topStage ? 0.047 : 0.023)
    c.scale(1 + beat * 0.63, 1 - beat + breathing * 0.007)
    c.translate(-256, -481 + (pose >= 3 ? 2 : -4))
    c.drawImage(buffer, 0, 0, 512, 512)
    if (agent === 'claude') {
      if (!still && (pose === 1 || pose === 4)) turnPage(c, pose, pagePart)
      if (pose === topStage && settled) bookmark(c, age, still)
    } else if (agent === 'codex') drawDraft(c, pose, age, still)
    else drawStars(c, pose, age, still)
    c.restore()

    const thumb = mini()
    const thumbCtx = thumb?.getContext('2d')
    if (thumb && thumbCtx) {
      // The thumb is too small for the whole bust: show the head and the prop in her hands.
      const s = portrait.width
      thumbCtx.imageSmoothingQuality = 'high'
      thumbCtx.clearRect(0, 0, thumb.width, thumb.height)
      thumbCtx.drawImage(portrait, s * 0.06, s * 0.04, s * 0.88, s * 0.88, 0, 0, thumb.width, thumb.height)
    }
  }

  const schedule = (): void => {
    if (!dead && data && !frameId && !document.hidden) frameId = requestAnimationFrame(tick)
  }
  const tick = (stamp: number): void => {
    frameId = 0
    if (dead || !data || document.hidden) return
    const time = stamp / 1000
    if (lastTick && time - lastTick < 1 / 31) {
      schedule()
      return
    }
    const dt = lastTick ? Math.min(0.1, time - lastTick) : 1 / 30
    lastTick = time
    elapsed += dt
    age += dt
    shown = calm() ? target : damp(shown, target, 13, dt)
    if (Math.abs(shown - target) < 0.001) shown = target
    draw(dt)
    if (!calm() || pose !== selected) schedule()
  }
  const resume = (): void => {
    lastTick = 0
    schedule()
  }

  document.addEventListener('visibilitychange', resume)
  reduced?.addEventListener?.('change', resume)
  void prepare(agent).then(
    (ready) => {
      if (dead) return
      data = ready
      schedule()
    },
    () => undefined,
  )

  return {
    setStage(next) {
      const value = clamp(Math.round(next), 0, topStage)
      if (value === selected) return
      selected = value
      schedule()
    },
    setPosition(t) {
      target = clamp(t, 0, 1)
      if (!data) shown = lastShown = target
      schedule()
    },
    destroy() {
      dead = true
      if (frameId) cancelAnimationFrame(frameId)
      frameId = 0
      document.removeEventListener('visibilitychange', resume)
      reduced?.removeEventListener?.('change', resume)
    },
  }
}
