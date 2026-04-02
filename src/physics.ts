export type MicState = {
  x: number
  y: number
  vx: number
  vy: number
  radius: number
  isDragging: boolean
  isSettled: boolean
  hasBeenThrown: boolean
}

export type PointerSample = {
  x: number
  y: number
  t: number
}

const FRICTION = 0.982
const SETTLE_THRESHOLD = 15 // pixels/second
const BOUNCE_DAMPING = 0.6
const MAX_SAMPLES = 8
const VELOCITY_SCALE = 1.2

export function createMic(x: number, y: number): MicState {
  return {
    x,
    y,
    vx: 0,
    vy: 0,
    radius: 40,
    isDragging: false,
    isSettled: false,
    hasBeenThrown: false,
  }
}

export function computeLaunchVelocity(samples: PointerSample[]): { vx: number; vy: number } {
  if (samples.length < 2) return { vx: 0, vy: 0 }

  // Use the last few samples to compute average velocity
  const recent = samples.slice(-MAX_SAMPLES)
  const first = recent[0]!
  const last = recent[recent.length - 1]!
  const dt = (last.t - first.t) / 1000

  if (dt < 0.001) return { vx: 0, vy: 0 }

  const vx = ((last.x - first.x) / dt) * VELOCITY_SCALE
  const vy = ((last.y - first.y) / dt) * VELOCITY_SCALE

  // Clamp to reasonable max
  const maxV = 3000
  const speed = Math.sqrt(vx * vx + vy * vy)
  if (speed > maxV) {
    const scale = maxV / speed
    return { vx: vx * scale, vy: vy * scale }
  }

  return { vx, vy }
}

export type PhysicsResult = {
  settled: boolean
  bounced: boolean
}

export function stepPhysics(
  mic: MicState,
  dt: number,
  viewWidth: number,
  viewHeight: number,
): PhysicsResult {
  if (mic.isDragging || mic.isSettled) return { settled: false, bounced: false }

  // Apply velocity
  mic.x += mic.vx * dt
  mic.y += mic.vy * dt

  // Apply friction
  mic.vx *= FRICTION
  mic.vy *= FRICTION

  // Bounce off edges
  let bounced = false

  if (mic.x - mic.radius < 0) {
    mic.x = mic.radius
    mic.vx = Math.abs(mic.vx) * BOUNCE_DAMPING
    bounced = true
  }
  if (mic.x + mic.radius > viewWidth) {
    mic.x = viewWidth - mic.radius
    mic.vx = -Math.abs(mic.vx) * BOUNCE_DAMPING
    bounced = true
  }
  if (mic.y - mic.radius < 0) {
    mic.y = mic.radius
    mic.vy = Math.abs(mic.vy) * BOUNCE_DAMPING
    bounced = true
  }
  if (mic.y + mic.radius > viewHeight) {
    mic.y = viewHeight - mic.radius
    mic.vy = -Math.abs(mic.vy) * BOUNCE_DAMPING
    bounced = true
  }

  // Check for settling
  const speed = Math.sqrt(mic.vx * mic.vx + mic.vy * mic.vy)
  const settled = mic.hasBeenThrown && speed < SETTLE_THRESHOLD
  if (settled) {
    mic.vx = 0
    mic.vy = 0
    mic.isSettled = true
  }

  return { settled, bounced }
}

export function hitTestMic(mic: MicState, px: number, py: number): boolean {
  const dx = px - mic.x
  const dy = py - mic.y
  // Generous hit area (1.5x radius)
  return dx * dx + dy * dy <= (mic.radius * 1.5) * (mic.radius * 1.5)
}
