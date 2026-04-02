const API_URL = 'https://api.elevenlabs.io/v1/music/detailed'

export type WordTimestamp = {
  word: string
  startMs: number
  endMs: number
}

export type GenerationState =
  | { status: 'idle' }
  | { status: 'generating' }
  | { status: 'playing'; audioUrl: string; timestamps: WordTimestamp[] }
  | { status: 'error'; message: string }

// Parse a multipart/mixed response into its parts.
// Each part has headers (Map) and body (Uint8Array).
function parseMultipart(
  buffer: ArrayBuffer,
  boundary: string,
): Array<{ headers: Map<string, string>; body: Uint8Array }> {
  const bytes = new Uint8Array(buffer)
  const encoder = new TextEncoder()
  const delimiter = encoder.encode(`--${boundary}`)
  const parts: Array<{ headers: Map<string, string>; body: Uint8Array }> = []

  // Find all boundary positions
  const positions: number[] = []
  for (let i = 0; i <= bytes.length - delimiter.length; i++) {
    let match = true
    for (let j = 0; j < delimiter.length; j++) {
      if (bytes[i + j] !== delimiter[j]) {
        match = false
        break
      }
    }
    if (match) positions.push(i)
  }

  for (let p = 0; p < positions.length - 1; p++) {
    // Content starts after boundary + CRLF (or LF)
    let contentStart = positions[p]! + delimiter.length
    // Skip past \r\n or \n after boundary marker
    if (bytes[contentStart] === 0x0d && bytes[contentStart + 1] === 0x0a) contentStart += 2
    else if (bytes[contentStart] === 0x0a) contentStart += 1

    // Content ends at next boundary (minus trailing CRLF)
    let contentEnd = positions[p + 1]!
    if (bytes[contentEnd - 1] === 0x0a) contentEnd--
    if (bytes[contentEnd - 1] === 0x0d) contentEnd--

    const partBytes = bytes.slice(contentStart, contentEnd)

    // Split headers from body at double newline
    let headerEnd = -1
    for (let i = 0; i < partBytes.length - 1; i++) {
      if (partBytes[i] === 0x0a && partBytes[i + 1] === 0x0a) {
        headerEnd = i
        break
      }
      if (
        partBytes[i] === 0x0d &&
        partBytes[i + 1] === 0x0a &&
        i + 3 < partBytes.length &&
        partBytes[i + 2] === 0x0d &&
        partBytes[i + 3] === 0x0a
      ) {
        headerEnd = i
        break
      }
    }

    if (headerEnd === -1) {
      // No headers, entire part is body
      parts.push({ headers: new Map(), body: partBytes })
      continue
    }

    const headerText = new TextDecoder().decode(partBytes.slice(0, headerEnd))
    const headers = new Map<string, string>()
    for (const line of headerText.split(/\r?\n/)) {
      const idx = line.indexOf(':')
      if (idx !== -1) {
        headers.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim())
      }
    }

    // Body starts after double newline
    let bodyStart = headerEnd
    if (partBytes[bodyStart] === 0x0d) bodyStart += 2 // skip \r\n
    else bodyStart += 1 // skip \n
    if (partBytes[bodyStart] === 0x0d) bodyStart += 2
    else if (partBytes[bodyStart] === 0x0a) bodyStart += 1

    parts.push({ headers, body: partBytes.slice(bodyStart) })
  }

  return parts
}

// Normalize whatever timestamp format ElevenLabs returns into our WordTimestamp type
function normalizeTimestamps(raw: unknown): WordTimestamp[] {
  if (!Array.isArray(raw)) {
    console.warn('[micdrop] words_timestamps is not an array:', raw)
    return []
  }

  return raw
    .map((entry: Record<string, unknown>) => {
      // Try common field name variants
      const word =
        (entry.text as string) ??
        (entry.word as string) ??
        (entry.value as string) ??
        ''

      // Time fields -- could be seconds (float) or milliseconds (int)
      const startRaw =
        (entry.start_time as number) ??
        (entry.start as number) ??
        (entry.start_ms as number) ??
        (entry.startTime as number) ??
        0
      const endRaw =
        (entry.end_time as number) ??
        (entry.end as number) ??
        (entry.end_ms as number) ??
        (entry.endTime as number) ??
        0

      // Heuristic: if max value < 1000, assume seconds; otherwise ms
      const isSeconds = endRaw < 1000
      const startMs = isSeconds ? startRaw * 1000 : startRaw
      const endMs = isSeconds ? endRaw * 1000 : endRaw

      return { word, startMs, endMs }
    })
    .filter((t) => t.word.length > 0)
}

export async function generateRapTrack(
  words: string,
  onStateChange: (state: GenerationState) => void,
): Promise<void> {
  const apiKey = import.meta.env.VITE_ELEVENLABS_API_KEY as string | undefined

  if (!apiKey || apiKey === 'sk-your-key-here') {
    onStateChange({
      status: 'error',
      message: 'Set VITE_ELEVENLABS_API_KEY in .env to generate music',
    })
    return
  }

  onStateChange({ status: 'generating' })

  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt: `Clean freestyle hip-hop rap track, no swearing or offensive content. The rapper freestyles clever, punchy, and funny bars that naturally weave in and reference these words: ${words}. The lyrics should flow, make sense, and tell a story -- not just list the words. Witty wordplay, tight rhyme scheme, heavy 808 bass. End with a big dramatic boom sound effect.`,
        music_length_ms: 30000,
        with_timestamps: true,
        output_format: 'mp3_44100_128',
      }),
    })

    if (!res.ok) {
      const errorText = await res.text()
      onStateChange({
        status: 'error',
        message: `ElevenLabs API error (${res.status}): ${errorText}`,
      })
      return
    }

    const contentType = res.headers.get('content-type') || ''

    // Check if response is multipart
    const boundaryMatch = contentType.match(/boundary=([^\s;]+)/)
    if (boundaryMatch) {
      const boundary = boundaryMatch[1]!
      const buffer = await res.arrayBuffer()
      const parts = parseMultipart(buffer, boundary)

      let metadata: Record<string, unknown> = {}
      let audioBlob: Blob | null = null

      for (const part of parts) {
        const ct = part.headers.get('content-type') || ''
        if (ct.includes('application/json')) {
          const jsonText = new TextDecoder().decode(part.body)
          metadata = JSON.parse(jsonText)
          console.log('[micdrop] API metadata:', metadata)
        } else if (ct.includes('audio/') || ct.includes('application/octet-stream')) {
          audioBlob = new Blob([part.body as unknown as BlobPart], { type: ct || 'audio/mpeg' })
        }
      }

      // If no audio found by content-type, use the last non-JSON part
      if (!audioBlob && parts.length > 1) {
        const lastPart = parts[parts.length - 1]!
        audioBlob = new Blob([lastPart.body as unknown as BlobPart], { type: 'audio/mpeg' })
      }

      if (!audioBlob) {
        onStateChange({ status: 'error', message: 'No audio found in API response' })
        return
      }

      const timestamps = normalizeTimestamps(metadata.words_timestamps)
      console.log('[micdrop] Parsed timestamps:', timestamps)

      const audioUrl = URL.createObjectURL(audioBlob)
      onStateChange({ status: 'playing', audioUrl, timestamps })
    } else {
      // Fallback: plain audio response (no multipart)
      const blob = await res.blob()
      const audioUrl = URL.createObjectURL(blob)
      console.warn('[micdrop] Response was not multipart, no timestamps available')
      onStateChange({ status: 'playing', audioUrl, timestamps: [] })
    }
  } catch (err) {
    onStateChange({
      status: 'error',
      message: `Network error: ${err instanceof Error ? err.message : String(err)}`,
    })
  }
}
