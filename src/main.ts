import {
  prepareWithSegments,
  layoutNextLine,
  walkLineRanges,
  type LayoutCursor,
  type PreparedTextWithSegments,
} from '@chenglou/pretext'

import {
  carveTextLineSlots,
  getRectIntervalsForBand,
  type Interval,
  type Rect,
} from '@chenglou/pretext/demos/wrap-geometry.ts'

import { BODY_COPY } from '@chenglou/pretext/demos/dynamic-layout-text.ts'

import {
  createMic,
  stepPhysics,
  computeLaunchVelocity,
  type MicState,
  type PointerSample,
} from './physics.ts'

import { generateRapTrack, type GenerationState, type WordTimestamp } from './music.ts'

// --- Constants ---

const BODY_FONT = '20px "Iowan Old Style", "Palatino Linotype", "Book Antiqua", Palatino, serif'
const BODY_LINE_HEIGHT = 32
const CREDIT_TEXT = 'Leopold Aschenbrenner'
const CREDIT_FONT = '12px "Helvetica Neue", Helvetica, Arial, sans-serif'
const CREDIT_LINE_HEIGHT = 16
const HEADLINE_TEXT = 'SITUATIONAL AWARENESS: THE DECADE AHEAD'
const HEADLINE_FONT_FAMILY = '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", Palatino, serif'
const NARROW_BREAKPOINT = 760
const NARROW_COLUMN_MAX_WIDTH = 430
const HINT_PILL_SAFE_TOP = 72
const MIC_OBSTACLE_H_PAD = 20
const MIC_OBSTACLE_V_PAD = 6
const WORD_COLLECT_RADIUS = 180
const FLASH_DURATION = 700

// --- Types ---

type PositionedLine = { x: number; y: number; width: number; text: string }
type ProjectedBodyLine = PositionedLine & { className: string }

type BandObstacle =
  | { kind: 'rects'; rects: Rect[]; horizontalPadding: number; verticalPadding: number }
  | { kind: 'circle'; cx: number; cy: number; r: number; horizontalPadding: number; verticalPadding: number }

type PageLayout = {
  isNarrow: boolean
  gutter: number
  pageWidth: number
  pageHeight: number
  centerGap: number
  columnWidth: number
  headlineRegion: Rect
  headlineFont: string
  headlineLineHeight: number
  creditGap: number
  copyGap: number
}

type WordBounds = { word: string; cx: number; cy: number; wordIdx: number }

type ScheduledFlash = {
  timeMs: number
  lineIdx: number
  wordIdx: number
  fired: boolean
}

// --- DOM refs ---

const stage = document.getElementById('stage') as HTMLDivElement
const pageNode = document.querySelector('.page') as HTMLElement
const micEl = document.getElementById('mic') as HTMLDivElement
const statusEl = document.getElementById('status') as HTMLDivElement
const resetBtn = document.getElementById('reset-btn') as HTMLButtonElement
const audioPlayer = document.getElementById('audio-player') as HTMLDivElement
const audioEl = document.getElementById('audio') as HTMLAudioElement
const instructionEl = document.getElementById('instruction') as HTMLDivElement

// --- DOM elements created in JS ---

const headlineEl = document.createElement('h1')
headlineEl.className = 'headline'
const creditEl = document.createElement('p')
creditEl.className = 'credit'
creditEl.textContent = CREDIT_TEXT

stage.append(headlineEl, creditEl)

// --- Element pools ---

const headlineLinePool: HTMLSpanElement[] = []
const bodyLinePool: HTMLSpanElement[] = []

// --- Pretext preparation ---

const preparedByKey = new Map<string, PreparedTextWithSegments>()
function getPrepared(text: string, font: string): PreparedTextWithSegments {
  const key = `${font}::${text}`
  let p = preparedByKey.get(key)
  if (!p) { p = prepareWithSegments(text, font); preparedByKey.set(key, p) }
  return p
}

// --- State ---

let mic: MicState
let pointerSamples: PointerSample[] = []
let lastFrameTime: number | null = null
let animating = false
let generationDone = false
let grabbedWords: Map<number, Set<number>> = new Map()
let usedWords: Map<number, Set<number>> = new Map()
let hiddenWords: Map<number, Set<number>> = new Map()
let grabbedWordOrder: Array<{ lineIdx: number; wordIdx: number }> = []
let wordHighlightTimers: number[] = []
let scheduledFlashes: ScheduledFlash[] = []
let timeupdateHandler: (() => void) | null = null
let currentBodyLines: ProjectedBodyLine[] = []

const measureCanvas = document.createElement('canvas')
const measureCtx = measureCanvas.getContext('2d')!

// --- Obstacle helpers ---

function circleIntervalForBand(
  cx: number, cy: number, r: number,
  bandTop: number, bandBottom: number,
  hPad: number, vPad: number,
): Interval | null {
  const top = bandTop - vPad
  const bottom = bandBottom + vPad
  if (top >= cy + r || bottom <= cy - r) return null
  const minDy = cy >= top && cy <= bottom ? 0 : cy < top ? top - cy : cy - bottom
  if (minDy >= r) return null
  const maxDx = Math.sqrt(r * r - minDy * minDy)
  return { left: cx - maxDx - hPad, right: cx + maxDx + hPad }
}

function getObstacleIntervals(obstacle: BandObstacle, bandTop: number, bandBottom: number): Interval[] {
  switch (obstacle.kind) {
    case 'rects':
      return getRectIntervalsForBand(obstacle.rects, bandTop, bandBottom, obstacle.horizontalPadding, obstacle.verticalPadding)
    case 'circle': {
      const iv = circleIntervalForBand(obstacle.cx, obstacle.cy, obstacle.r, bandTop, bandBottom, obstacle.horizontalPadding, obstacle.verticalPadding)
      return iv === null ? [] : [iv]
    }
  }
}

// --- Layout ---

function layoutColumn(
  prepared: PreparedTextWithSegments,
  startCursor: LayoutCursor,
  region: Rect,
  lineHeight: number,
  obstacles: BandObstacle[],
  side: 'left' | 'right',
): { lines: PositionedLine[]; cursor: LayoutCursor } {
  let cursor = startCursor
  let lineTop = region.y
  const lines: PositionedLine[] = []

  while (lineTop + lineHeight <= region.y + region.height) {
    const bandTop = lineTop
    const bandBottom = lineTop + lineHeight
    const blocked: Interval[] = []
    for (const obs of obstacles) {
      for (const iv of getObstacleIntervals(obs, bandTop, bandBottom)) blocked.push(iv)
    }

    const slots = carveTextLineSlots({ left: region.x, right: region.x + region.width }, blocked)
    if (slots.length === 0) { lineTop += lineHeight; continue }

    // Pick best slot
    let slot = slots[0]!
    for (let i = 1; i < slots.length; i++) {
      const c = slots[i]!
      const sw = slot.right - slot.left
      const cw = c.right - c.left
      if (cw > sw) { slot = c; continue }
      if (cw < sw) continue
      if (side === 'left' ? c.left > slot.left : c.left < slot.left) slot = c
    }

    const line = layoutNextLine(prepared, cursor, slot.right - slot.left)
    if (line === null) break

    lines.push({ x: Math.round(slot.left), y: Math.round(lineTop), width: line.width, text: line.text })
    cursor = line.end
    lineTop += lineHeight
  }

  return { lines, cursor }
}

function headlineBreaksInsideWord(prepared: PreparedTextWithSegments, maxWidth: number): boolean {
  let breaks = false
  walkLineRanges(prepared, maxWidth, line => { if (line.end.graphemeIndex !== 0) breaks = true })
  return breaks
}

function fitHeadlineFontSize(headlineWidth: number, pageWidth: number): number {
  let lo = Math.ceil(Math.max(22, pageWidth * 0.026))
  let hi = Math.floor(Math.min(94.4, Math.max(55.2, pageWidth * 0.055)))
  let best = lo
  while (lo <= hi) {
    const size = Math.floor((lo + hi) / 2)
    const font = `700 ${size}px ${HEADLINE_FONT_FAMILY}`
    if (!headlineBreaksInsideWord(getPrepared(HEADLINE_TEXT, font), headlineWidth)) {
      best = size; lo = size + 1
    } else {
      hi = size - 1
    }
  }
  return best
}

function buildLayout(pageWidth: number, pageHeight: number): PageLayout {
  const isNarrow = pageWidth < NARROW_BREAKPOINT

  if (isNarrow) {
    const gutter = Math.round(Math.max(18, Math.min(28, pageWidth * 0.06)))
    const columnWidth = Math.round(Math.min(pageWidth - gutter * 2, NARROW_COLUMN_MAX_WIDTH))
    const headlineWidth = pageWidth - gutter * 2
    const headlineFontSize = Math.min(48, fitHeadlineFontSize(headlineWidth, pageWidth))
    const headlineLineHeight = Math.round(headlineFontSize * 0.92)
    return {
      isNarrow, gutter, pageWidth, pageHeight, centerGap: 0, columnWidth,
      headlineRegion: { x: gutter, y: 28, width: headlineWidth, height: Math.max(320, pageHeight - 28 - gutter) },
      headlineFont: `700 ${headlineFontSize}px ${HEADLINE_FONT_FAMILY}`,
      headlineLineHeight, creditGap: Math.round(Math.max(12, BODY_LINE_HEIGHT * 0.5)),
      copyGap: Math.round(Math.max(18, BODY_LINE_HEIGHT * 0.7)),
    }
  }

  const gutter = Math.round(Math.max(52, pageWidth * 0.048))
  const centerGap = Math.round(Math.max(28, pageWidth * 0.025))
  const columnWidth = Math.round((pageWidth - gutter * 2 - centerGap) / 2)
  const headlineTop = Math.round(Math.max(42, pageWidth * 0.04, HINT_PILL_SAFE_TOP))
  const headlineWidth = Math.round(Math.min(pageWidth - gutter * 2, Math.max(columnWidth, pageWidth * 0.5)))
  const headlineFontSize = fitHeadlineFontSize(headlineWidth, pageWidth)
  const headlineLineHeight = Math.round(headlineFontSize * 0.92)

  return {
    isNarrow, gutter, pageWidth, pageHeight, centerGap, columnWidth,
    headlineRegion: { x: gutter, y: headlineTop, width: headlineWidth, height: pageHeight - headlineTop - gutter },
    headlineFont: `700 ${headlineFontSize}px ${HEADLINE_FONT_FAMILY}`,
    headlineLineHeight,
    creditGap: Math.round(Math.max(14, BODY_LINE_HEIGHT * 0.6)),
    copyGap: Math.round(Math.max(20, BODY_LINE_HEIGHT * 0.9)),
  }
}

function evaluateLayout(
  layout: PageLayout,
  preparedBody: PreparedTextWithSegments,
  micObstacle: BandObstacle | null,
): { headlineLines: PositionedLine[]; creditLeft: number; creditTop: number; bodyLines: ProjectedBodyLine[] } {
  // Headline
  const headlinePrepared = getPrepared(HEADLINE_TEXT, layout.headlineFont)
  const headlineResult = layoutColumn(headlinePrepared, { segmentIndex: 0, graphemeIndex: 0 }, layout.headlineRegion, layout.headlineLineHeight, [], 'left')
  const headlineLines = headlineResult.lines
  const headlineRects = headlineLines.map(l => ({ x: l.x, y: l.y, width: Math.ceil(l.width), height: layout.headlineLineHeight }))
  const headlineBottom = headlineLines.length === 0 ? layout.headlineRegion.y : Math.max(...headlineLines.map(l => l.y + layout.headlineLineHeight))
  const creditTop = headlineBottom + layout.creditGap
  const creditLeft = layout.gutter + 4

  const copyTop = creditTop + CREDIT_LINE_HEIGHT + layout.copyGap
  const titleObs: BandObstacle = { kind: 'rects', rects: headlineRects, horizontalPadding: Math.round(BODY_LINE_HEIGHT * 0.95), verticalPadding: Math.round(BODY_LINE_HEIGHT * 0.3) }

  const micObs: BandObstacle[] = micObstacle ? [micObstacle] : []

  if (layout.isNarrow) {
    const bodyRegion: Rect = { x: Math.round((layout.pageWidth - layout.columnWidth) / 2), y: copyTop, width: layout.columnWidth, height: Math.max(0, layout.pageHeight - copyTop - layout.gutter) }
    const bodyResult = layoutColumn(preparedBody, { segmentIndex: 0, graphemeIndex: 0 }, bodyRegion, BODY_LINE_HEIGHT, micObs, 'left')
    return { headlineLines, creditLeft, creditTop, bodyLines: bodyResult.lines.map(l => ({ ...l, className: 'line' })) }
  }

  const leftRegion: Rect = { x: layout.gutter, y: copyTop, width: layout.columnWidth, height: layout.pageHeight - copyTop - layout.gutter }
  const rightRegion: Rect = { x: layout.gutter + layout.columnWidth + layout.centerGap, y: layout.headlineRegion.y, width: layout.columnWidth, height: layout.pageHeight - layout.headlineRegion.y - layout.gutter }

  const leftResult = layoutColumn(preparedBody, { segmentIndex: 0, graphemeIndex: 0 }, leftRegion, BODY_LINE_HEIGHT, [...micObs], 'left')
  const rightResult = layoutColumn(preparedBody, leftResult.cursor, rightRegion, BODY_LINE_HEIGHT, [titleObs, ...micObs], 'right')

  return {
    headlineLines, creditLeft, creditTop,
    bodyLines: [
      ...leftResult.lines.map(l => ({ ...l, className: 'line line--left' })),
      ...rightResult.lines.map(l => ({ ...l, className: 'line line--right' })),
    ],
  }
}

// --- Rendering ---

function syncPool<T extends HTMLElement>(pool: T[], count: number, create: () => T, parent: HTMLElement = stage): void {
  while (pool.length < count) { const el = create(); pool.push(el); parent.appendChild(el) }
  for (let i = 0; i < pool.length; i++) { pool[i]!.style.display = i < count ? '' : 'none' }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function renderFull(
  layout: PageLayout,
  headlineLines: PositionedLine[],
  creditLeft: number, creditTop: number,
  bodyLines: ProjectedBodyLine[],
): void {
  pageNode.className = layout.isNarrow ? 'page page--mobile' : 'page'

  // Headline
  headlineEl.style.left = '0px'
  headlineEl.style.top = '0px'
  headlineEl.style.width = `${layout.pageWidth}px`
  headlineEl.style.height = `${layout.pageHeight}px`
  headlineEl.style.font = layout.headlineFont
  headlineEl.style.lineHeight = `${layout.headlineLineHeight}px`
  headlineEl.style.letterSpacing = '0px'

  syncPool(headlineLinePool, headlineLines.length, () => {
    const el = document.createElement('span'); el.className = 'headline-line'; return el
  }, headlineEl)
  for (let i = 0; i < headlineLines.length; i++) {
    const el = headlineLinePool[i]!; const l = headlineLines[i]!
    el.textContent = l.text; el.style.left = `${l.x}px`; el.style.top = `${l.y}px`
    el.style.font = layout.headlineFont; el.style.lineHeight = `${layout.headlineLineHeight}px`
  }

  // Credit
  creditEl.style.left = `${creditLeft}px`
  creditEl.style.top = `${creditTop}px`

  // Body lines
  syncPool(bodyLinePool, bodyLines.length, () => {
    const el = document.createElement('span'); el.className = 'line'; return el
  })
  for (let i = 0; i < bodyLines.length; i++) {
    const el = bodyLinePool[i]!
    const l = bodyLines[i]!
    el.className = l.className
    el.style.left = `${l.x}px`
    el.style.top = `${l.y}px`
    el.style.font = BODY_FONT
    el.style.lineHeight = `${BODY_LINE_HEIGHT}px`

    const grabSet = grabbedWords.get(i)
    const useSet = usedWords.get(i)
    const hideSet = hiddenWords.get(i)
    const hasSpecial = (grabSet && grabSet.size > 0) || (useSet && useSet.size > 0) || (hideSet && hideSet.size > 0)

    if (hasSpecial) {
      const parts: string[] = []
      const regex = /(\S+)(\s*)/g
      let match: RegExpExecArray | null
      let wordIdx = 0
      const leadMatch = l.text.match(/^\s+/)
      if (leadMatch) { parts.push(escapeHtml(leadMatch[0])); regex.lastIndex = leadMatch[0].length }
      while ((match = regex.exec(l.text)) !== null) {
        const word = match[1]!; const trailing = match[2] || ''
        if (hideSet && hideSet.has(wordIdx)) {
          parts.push(`<span class="hidden-word">${escapeHtml(word)}</span>${escapeHtml(trailing)}`)
        } else if (useSet && useSet.has(wordIdx)) {
          parts.push(`<span class="used-word">${escapeHtml(word)}</span>${escapeHtml(trailing)}`)
        } else if (grabSet && grabSet.has(wordIdx)) {
          parts.push(`<span class="grabbed-word">${escapeHtml(word)}</span>${escapeHtml(trailing)}`)
        } else {
          parts.push(escapeHtml(word) + escapeHtml(trailing))
        }
        wordIdx++
      }
      el.innerHTML = parts.join('')
    } else {
      if (el.textContent !== l.text) el.textContent = l.text
    }
  }
}

function renderMic(m: MicState): void {
  micEl.style.left = `${m.x - m.radius}px`
  micEl.style.top = `${m.y - m.radius}px`
  micEl.style.width = `${m.radius * 2}px`
  micEl.style.height = `${m.radius * 2}px`
}

// --- Word collection ---

function getWordBounds(line: PositionedLine): WordBounds[] {
  measureCtx.font = BODY_FONT
  const results: WordBounds[] = []
  const regex = /\S+/g
  let match: RegExpExecArray | null
  let wordIdx = 0
  const cy = line.y + BODY_LINE_HEIGHT / 2
  while ((match = regex.exec(line.text)) !== null) {
    const prefix = line.text.slice(0, match.index)
    const pw = measureCtx.measureText(prefix).width
    const ww = measureCtx.measureText(match[0]).width
    results.push({ word: match[0], cx: line.x + pw + ww / 2, cy, wordIdx: wordIdx++ })
  }
  return results
}

function collectWordsNearMic(lines: ProjectedBodyLine[], m: MicState): string {
  const collected: string[] = []
  grabbedWords.clear(); usedWords.clear(); hiddenWords.clear(); grabbedWordOrder = []
  const candidates: Array<{ lineIdx: number; wordIdx: number; word: string; dist: number }> = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const lineCY = line.y + BODY_LINE_HEIGHT / 2
    if (Math.abs(lineCY - m.y) > WORD_COLLECT_RADIUS + BODY_LINE_HEIGHT) continue
    const bounds = getWordBounds(line)
    const lineGrabbed = new Set<number>()
    for (const wb of bounds) {
      const dx = wb.cx - m.x; const dy = wb.cy - m.y
      const dist = Math.sqrt(dx * dx + dy * dy)
      if (dist < WORD_COLLECT_RADIUS) { lineGrabbed.add(wb.wordIdx); candidates.push({ lineIdx: i, wordIdx: wb.wordIdx, word: wb.word, dist }) }
    }
    if (lineGrabbed.size > 0) grabbedWords.set(i, lineGrabbed)
  }

  candidates.sort((a, b) => a.dist - b.dist)
  const capped = candidates.slice(0, 30)
  for (const c of capped) { collected.push(c.word); grabbedWordOrder.push({ lineIdx: c.lineIdx, wordIdx: c.wordIdx }) }
  return collected.join(' ')
}

// --- Highlight sync ---

function flashWord(lineIdx: number, wordIdx: number): void {
  let useSet = usedWords.get(lineIdx)
  if (!useSet) { useSet = new Set(); usedWords.set(lineIdx, useSet) }
  useSet.add(wordIdx)
  const grabSet = grabbedWords.get(lineIdx)
  if (grabSet) grabSet.delete(wordIdx)
  doRender()
  const offTimer = window.setTimeout(() => {
    const set = usedWords.get(lineIdx); if (set) set.delete(wordIdx)
    let hideSet = hiddenWords.get(lineIdx)
    if (!hideSet) { hideSet = new Set(); hiddenWords.set(lineIdx, hideSet) }
    hideSet.add(wordIdx)
    doRender()
  }, FLASH_DURATION)
  wordHighlightTimers.push(offTimer)
}

function cleanupHighlightSync(): void {
  for (const t of wordHighlightTimers) clearTimeout(t)
  wordHighlightTimers = []
  if (timeupdateHandler) { audioEl.removeEventListener('timeupdate', timeupdateHandler); timeupdateHandler = null }
  scheduledFlashes = []
}

function startHighlightSync(flashes: ScheduledFlash[]): void {
  cleanupHighlightSync()
  scheduledFlashes = flashes
  timeupdateHandler = () => {
    const nowMs = audioEl.currentTime * 1000
    for (const f of scheduledFlashes) { if (!f.fired && nowMs >= f.timeMs) { f.fired = true; flashWord(f.lineIdx, f.wordIdx) } }
  }
  audioEl.addEventListener('timeupdate', timeupdateHandler)
}

function buildGrabbedLookup(): Map<string, Array<{ lineIdx: number; wordIdx: number }>> {
  const lookup = new Map<string, Array<{ lineIdx: number; wordIdx: number }>>()
  for (const entry of grabbedWordOrder) {
    const line = currentBodyLines[entry.lineIdx]; if (!line) continue
    const words = line.text.match(/\S+/g); if (!words) continue
    const w = words[entry.wordIdx]; if (!w) continue
    const key = w.toLowerCase().replace(/[^a-z0-9]/g, ''); if (!key) continue
    let list = lookup.get(key); if (!list) { list = []; lookup.set(key, list) }
    list.push(entry)
  }
  return lookup
}

function scheduleTimestampHighlights(timestamps: WordTimestamp[]): void {
  if (timestamps.length === 0) return
  const lookup = buildGrabbedLookup(); const claimed = new Set<string>()
  const flashes: ScheduledFlash[] = []
  for (const ts of timestamps) {
    const key = ts.word.toLowerCase().replace(/[^a-z0-9]/g, ''); if (!key) continue
    const candidates = lookup.get(key); if (!candidates) continue
    let match: { lineIdx: number; wordIdx: number } | null = null
    for (const c of candidates) { const id = `${c.lineIdx}:${c.wordIdx}`; if (!claimed.has(id)) { match = c; claimed.add(id); break } }
    if (!match) continue
    flashes.push({ timeMs: ts.startMs, lineIdx: match.lineIdx, wordIdx: match.wordIdx, fired: false })
  }
  flashes.sort((a, b) => a.timeMs - b.timeMs)
  startHighlightSync(flashes)
}

function scheduleEvenHighlights(): void {
  const count = grabbedWordOrder.length; if (count === 0) return
  const interval = 100000 / count
  const flashes: ScheduledFlash[] = grabbedWordOrder.map((e, i) => ({ timeMs: interval * i, lineIdx: e.lineIdx, wordIdx: e.wordIdx, fired: false }))
  startHighlightSync(flashes)
}

// --- Status / UI ---

function setStatus(text: string, visible: boolean = true): void {
  statusEl.textContent = text; statusEl.className = visible ? 'visible' : 'hidden'
}

function handleGenerationState(state: GenerationState): void {
  switch (state.status) {
    case 'generating': micEl.classList.add('generating'); setStatus('Generating rap track...'); break
    case 'playing':
      micEl.classList.remove('generating'); audioEl.src = state.audioUrl
      audioPlayer.classList.add('visible'); audioEl.play(); setStatus('', false)
      generationDone = true; resetBtn.style.display = ''
      if (state.timestamps.length > 0) scheduleTimestampHighlights(state.timestamps)
      else scheduleEvenHighlights()
      break
    case 'error':
      micEl.classList.remove('generating'); setStatus(state.message)
      generationDone = true; resetBtn.style.display = ''; break
  }
}

// --- Main render ---

let cachedPreparedBody: PreparedTextWithSegments

function getMicObstacle(): BandObstacle | null {
  if (!mic) return null
  return { kind: 'circle', cx: mic.x, cy: mic.y, r: mic.radius, horizontalPadding: MIC_OBSTACLE_H_PAD, verticalPadding: MIC_OBSTACLE_V_PAD }
}

function doRender(): void {
  const pageWidth = document.documentElement.clientWidth
  const pageHeight = document.documentElement.clientHeight
  const layout = buildLayout(pageWidth, pageHeight)
  const { headlineLines, creditLeft, creditTop, bodyLines } = evaluateLayout(layout, cachedPreparedBody, getMicObstacle())
  currentBodyLines = bodyLines
  renderFull(layout, headlineLines, creditLeft, creditTop, bodyLines)
  if (mic) renderMic(mic)
}

// --- Init ---

function init(): void {
  const vw = window.innerWidth; const vh = window.innerHeight
  mic = createMic(vw / 2, vh / 2)
  pointerSamples = []; lastFrameTime = null; animating = false; generationDone = false
  grabbedWords.clear(); usedWords.clear(); hiddenWords.clear(); grabbedWordOrder = []
  cleanupHighlightSync()
  cleanupExplosion()
  micEl.classList.remove('settled', 'generating')
  micEl.style.display = ''
  creditEl.style.display = ''
  headlineEl.style.display = ''
  setStatus('', false); resetBtn.style.display = 'none'
  audioPlayer.classList.remove('visible'); audioEl.pause(); audioEl.src = ''
  instructionEl.style.opacity = '1'
  doRender()
}

// --- Pointer handling ---

micEl.addEventListener('pointerdown', (e: PointerEvent) => {
  if (mic.isSettled && !generationDone) return; if (generationDone) return
  e.preventDefault(); micEl.setPointerCapture(e.pointerId)
  mic.isDragging = true; mic.isSettled = false; mic.vx = 0; mic.vy = 0
  pointerSamples = [{ x: e.clientX, y: e.clientY, t: performance.now() }]
  instructionEl.style.opacity = '0'
  if (!animating) { animating = true; lastFrameTime = null; requestAnimationFrame(frame) }
})

window.addEventListener('pointermove', (e: PointerEvent) => {
  if (!mic.isDragging) return
  mic.x = e.clientX; mic.y = e.clientY
  pointerSamples.push({ x: e.clientX, y: e.clientY, t: performance.now() })
  if (pointerSamples.length > 20) pointerSamples.shift()
})

window.addEventListener('pointerup', (e: PointerEvent) => {
  if (!mic.isDragging) return
  mic.isDragging = false
  pointerSamples.push({ x: e.clientX, y: e.clientY, t: performance.now() })
  const v = computeLaunchVelocity(pointerSamples); mic.vx = v.vx; mic.vy = v.vy; mic.hasBeenThrown = true; pointerSamples = []
})

resetBtn.addEventListener('click', () => init())
window.addEventListener('resize', () => doRender())

// --- Animation loop ---

function frame(now: number): void {
  if (!animating) return
  const dt = lastFrameTime !== null ? Math.min((now - lastFrameTime) / 1000, 0.05) : 1 / 60
  lastFrameTime = now
  const result = stepPhysics(mic, dt, window.innerWidth, window.innerHeight)
  if (result.bounced) { micEl.classList.remove('mic-bounce'); void micEl.offsetWidth; micEl.classList.add('mic-bounce') }
  doRender()

  if (result.settled) {
    micEl.classList.add('settled')
    const words = collectWordsNearMic(currentBodyLines, mic)
    doRender()
    if (words.length > 0) {
      setStatus(`Collected: "${words.slice(0, 80)}..."`)
      setTimeout(() => generateRapTrack(words, handleGenerationState), 1000)
    } else {
      setStatus('No words nearby -- try again!'); resetBtn.style.display = ''; generationDone = true
    }
    animating = false; return
  }
  requestAnimationFrame(frame)
}

// --- Explosion ---

type ShrapnelWord = {
  el: HTMLSpanElement
  x: number
  y: number
  vx: number
  vy: number
  rotation: number
  rotationSpeed: number
}

let shrapnel: ShrapnelWord[] = []
let explosionAnimating = false

function explode(): void {
  const cx = mic ? mic.x : window.innerWidth / 2
  const cy = mic ? mic.y : window.innerHeight / 2

  // Also explode the headline
  for (let i = 0; i < headlineLinePool.length; i++) {
    const el = headlineLinePool[i]!
    if (el.style.display === 'none') continue
    const rect = el.getBoundingClientRect()
    const wordCx = rect.left + rect.width / 2
    const wordCy = rect.top + rect.height / 2
    const dx = wordCx - cx; const dy = wordCy - cy
    const dist = Math.max(60, Math.sqrt(dx * dx + dy * dy))
    const speed = 300 + Math.random() * 400 + (800 / dist) * 200
    const angle = Math.atan2(dy, dx) + (Math.random() - 0.5) * 0.6

    const shard = document.createElement('span')
    shard.textContent = el.textContent
    shard.style.cssText = el.style.cssText
    shard.style.font = el.style.font
    shard.style.position = 'absolute'
    shard.style.whiteSpace = 'pre'
    shard.style.pointerEvents = 'none'
    shard.style.zIndex = '4'
    stage.appendChild(shard)
    el.style.display = 'none'

    shrapnel.push({
      el: shard, x: rect.left, y: rect.top,
      vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
      rotation: 0, rotationSpeed: (Math.random() - 0.5) * 8,
    })
  }

  // Explode body text word by word
  for (let i = 0; i < currentBodyLines.length; i++) {
    const lineEl = bodyLinePool[i]
    if (!lineEl || lineEl.style.display === 'none') continue
    const line = currentBodyLines[i]!
    const bounds = getWordBounds(line)

    for (const wb of bounds) {
      const hideSet = hiddenWords.get(i)
      if (hideSet && hideSet.has(wb.wordIdx)) continue // already gone

      const dx = wb.cx - cx; const dy = wb.cy - cy
      const dist = Math.max(60, Math.sqrt(dx * dx + dy * dy))
      const speed = 200 + Math.random() * 350 + (600 / dist) * 200
      const angle = Math.atan2(dy, dx) + (Math.random() - 0.5) * 0.7

      const shard = document.createElement('span')
      shard.textContent = wb.word
      shard.style.position = 'absolute'
      shard.style.left = `${wb.cx}px`
      shard.style.top = `${wb.cy - BODY_LINE_HEIGHT / 2}px`
      shard.style.font = BODY_FONT
      shard.style.lineHeight = `${BODY_LINE_HEIGHT}px`
      shard.style.whiteSpace = 'pre'
      shard.style.color = 'var(--ink)'
      shard.style.pointerEvents = 'none'
      shard.style.zIndex = '4'
      stage.appendChild(shard)

      shrapnel.push({
        el: shard,
        x: wb.cx, y: wb.cy - BODY_LINE_HEIGHT / 2,
        vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
        rotation: 0, rotationSpeed: (Math.random() - 0.5) * 10,
      })
    }

    lineEl.style.display = 'none'
  }

  // Hide credit and headline container
  creditEl.style.display = 'none'
  headlineEl.style.display = 'none'

  // Hide mic
  micEl.style.display = 'none'

  explosionAnimating = true
  requestAnimationFrame(explosionFrame)
}

let explosionLastTime: number | null = null

function explosionFrame(now: number): void {
  if (!explosionAnimating) return
  const dt = explosionLastTime !== null ? Math.min((now - explosionLastTime) / 1000, 0.05) : 1 / 60
  explosionLastTime = now

  const gravity = 600
  const vw = window.innerWidth
  const vh = window.innerHeight
  let anyVisible = false

  for (const s of shrapnel) {
    s.vy += gravity * dt
    s.x += s.vx * dt
    s.y += s.vy * dt
    s.rotation += s.rotationSpeed * dt

    s.el.style.transform = `translate(${Math.round(s.x)}px, ${Math.round(s.y)}px) rotate(${s.rotation.toFixed(2)}rad)`
    s.el.style.left = '0'
    s.el.style.top = '0'

    if (s.x > -200 && s.x < vw + 200 && s.y < vh + 200) anyVisible = true
  }

  if (anyVisible) {
    requestAnimationFrame(explosionFrame)
  } else {
    cleanupExplosion()
  }
}

function cleanupExplosion(): void {
  explosionAnimating = false
  explosionLastTime = null
  for (const s of shrapnel) s.el.remove()
  shrapnel = []
}

audioEl.addEventListener('ended', () => {
  explode()
})

// --- Start ---

await document.fonts.ready
cachedPreparedBody = getPrepared(BODY_COPY, BODY_FONT)
init()
