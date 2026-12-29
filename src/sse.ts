import type { BirdseyeState } from './types'

const DEFAULT_KEEPALIVE_MS = 25_000
const encoder = new TextEncoder()

interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>
  closed: boolean
}

export function formatSseFrame(eventName: string, payload: unknown): Uint8Array {
  return encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
}

export class SseHub {
  private readonly clients = new Set<SseClient>()
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private readonly keepaliveMs: number

  constructor(keepaliveMs = DEFAULT_KEEPALIVE_MS) {
    this.keepaliveMs = keepaliveMs
    this.startKeepalive()
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer || this.keepaliveMs <= 0)
      return
    const pingBytes = encoder.encode(': ping\n\n')
    this.keepaliveTimer = setInterval(() => {
      if (this.clients.size === 0)
        return
      for (const client of this.clients) {
        if (client.closed) {
          this.clients.delete(client)
          continue
        }
        try {
          client.controller.enqueue(pingBytes)
        }
        catch {
          client.closed = true
          this.clients.delete(client)
        }
      }
    }, this.keepaliveMs)
    if (typeof this.keepaliveTimer === 'object' && 'unref' in this.keepaliveTimer)
      this.keepaliveTimer.unref()
  }

  createStreamResponse(initialState: BirdseyeState, signal?: AbortSignal): Response {
    let client: SseClient | null = null

    const cleanup = (): void => {
      if (!client)
        return
      client.closed = true
      this.clients.delete(client)
      client = null
    }

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        client = { controller, closed: false }
        this.clients.add(client)

        if (signal) {
          if (signal.aborted) {
            cleanup()
            try {
              controller.close()
            }
            catch {
              // Ignore already-closed stream
            }
            return
          }
          signal.addEventListener('abort', () => {
            cleanup()
            try {
              controller.close()
            }
            catch {
              // Ignore already-closed stream
            }
          }, { once: true })
        }

        try {
          controller.enqueue(formatSseFrame('state', initialState))
        }
        catch {
          cleanup()
        }
      },
      cancel: () => {
        cleanup()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-store, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    })
  }

  broadcast(eventName: 'state' | 'prune', state: BirdseyeState): void {
    if (this.clients.size === 0)
      return
    const frame = formatSseFrame(eventName, state)
    for (const client of this.clients) {
      if (client.closed) {
        this.clients.delete(client)
        continue
      }
      try {
        client.controller.enqueue(frame)
      }
      catch {
        client.closed = true
        this.clients.delete(client)
      }
    }
  }

  clientCount(): number {
    return this.clients.size
  }

  closeAll(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
    for (const client of this.clients) {
      client.closed = true
      try {
        client.controller.close()
      }
      catch {
        // Ignore already-closed stream
      }
    }
    this.clients.clear()
  }
}
