import type { SharedTerminalRegistry, SharedTerminalSnapshot } from './share-terminals'
import { sanitizeShareUI, type SharedUI } from './share-ui'

const MAX_BYTES = 8 * 1024 * 1024
const CHUNK_BYTES = 24 * 1024
const MAX_QUEUED = 8 * 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function encode(bytes: Uint8Array): string {
    let raw = ''
    for (const byte of bytes) raw += String.fromCharCode(byte)
    return btoa(raw)
}

function decode(data: unknown): Uint8Array {
    if (typeof data !== 'string' || data.length > Math.ceil(CHUNK_BYTES / 3) * 4) throw new Error('invalid share chunk')
    const raw = atob(data)
    if (raw.length > CHUNK_BYTES) throw new Error('share chunk too large')
    return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

function chunks(bytes: Uint8Array): string[] {
    const result: string[] = []
    for (let i = 0; i < bytes.length; i += CHUNK_BYTES) result.push(encode(bytes.subarray(i, i + CHUNK_BYTES)))
    return result
}

type Transport = Pick<WebSocket, 'send' | 'bufferedAmount' | 'readyState'>

// 每代观看连接都从新快照开始。注册表事件只标记脏终端；抓取期间
// 再发生的变化不会丢失，下一轮会重新捕获。
export class TerminalPublisher {
    private stopped = false
    private dirty = new Set<string>()
    private uiDirty = false
    private ui: SharedUI | null = null
    private timer: ReturnType<typeof setTimeout> | null = null
    private busy = false
    private sequence = 0
    private unsubscribe: () => void

    constructor(
        private registry: SharedTerminalRegistry,
        private socket: Transport,
        private generation: number,
        private fail: (error: unknown) => void,
    ) {
        this.unsubscribe = registry.subscribe(({ id }) => {
            this.dirty.add(id)
            this.schedule()
        })
    }

    async start(): Promise<void> {
        this.busy = true
        try {
            const terminals: Record<string, SharedTerminalSnapshot> = Object.create(null)
            for (const id of this.registry.ids()) {
                try {
                    terminals[id] = await this.registry.capture(id)
                } catch (error) {
                    if (this.registry.ids().includes(id)) throw error
                    this.dirty.add(id)
                }
            }
            if (this.stopped) return
            const bytes = encoder.encode(JSON.stringify({ ui: this.ui, terminals }))
            if (bytes.length > MAX_BYTES) throw new Error('share snapshot too large')
            const parts = chunks(bytes)
            this.send({ type: 'snapshot-begin', seq: 0, chunks: parts.length, bytes: bytes.length })
            parts.forEach((data, index) => this.send({ type: 'snapshot-chunk', index, data }))
            this.send({ type: 'snapshot-end', seq: 0 })
        } catch (error) {
            this.abort(error)
        } finally {
            this.busy = false
            this.schedule()
        }
    }

    setUI(state: SharedUI): void {
        this.ui = sanitizeShareUI(state)
        this.uiDirty = true
        this.schedule()
    }

    stop(): void {
        this.stopped = true
        this.unsubscribe()
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = null
        this.dirty.clear()
    }

    private abort(error: unknown): void {
        if (this.stopped) return
        this.stop()
        this.fail(error)
    }

    private send(message: Record<string, unknown>): void {
        if (this.stopped) throw new Error('share stopped')
        if (this.socket.readyState !== 1 || this.socket.bufferedAmount > MAX_QUEUED) throw new Error('share transport unavailable or slow')
        this.socket.send(JSON.stringify({ v: 1, generation: this.generation, ...message }))
    }

    private schedule(): void {
        if (this.stopped || this.busy || this.timer !== null || (this.dirty.size === 0 && !this.uiDirty)) return
        this.timer = setTimeout(() => {
            this.timer = null
            void this.flush()
        }, 100)
    }

    private async flush(): Promise<void> {
        if (this.stopped || this.busy) return
        this.busy = true
        const ids = [...this.dirty]
        this.dirty.clear()
        const ui = this.uiDirty ? this.ui : null
        this.uiDirty = false
        try {
            if (ui) {
                const bytes = encoder.encode(JSON.stringify(ui))
                if (bytes.length > MAX_BYTES) throw new Error('share UI too large')
                const parts = chunks(bytes)
                parts.forEach((data, index) => this.delta({
                    kind: 'ui-part', id: 'ui', index, chunks: parts.length, bytes: bytes.length, data,
                }))
            }
            for (const id of ids) {
                if (this.stopped) return
                let snapshot: SharedTerminalSnapshot | null = null
                if (this.registry.ids().includes(id)) {
                    try {
                        snapshot = await this.registry.capture(id)
                    } catch (error) {
                        if (this.registry.ids().includes(id)) throw error
                    }
                }
                if (this.stopped) return
                if (!snapshot) {
                    this.delta({ kind: 'terminal-remove', id })
                    continue
                }
                const bytes = encoder.encode(JSON.stringify(snapshot))
                if (bytes.length > MAX_BYTES) throw new Error('terminal snapshot too large')
                const parts = chunks(bytes)
                parts.forEach((data, index) => this.delta({
                    kind: 'terminal-part', id, index, chunks: parts.length, bytes: bytes.length, data,
                }))
            }
        } catch (error) {
            this.abort(error)
        } finally {
            this.busy = false
            this.schedule()
        }
    }

    private delta(change: Record<string, unknown>): void {
        this.send({ type: 'delta', seq: ++this.sequence, changes: [change] })
    }
}

interface Assembly {
    chunks: number
    bytes: number
    parts: Uint8Array[]
    total: number
}

function beginAssembly(chunksCount: unknown, byteCount: unknown): Assembly {
    if (!Number.isSafeInteger(chunksCount) || !Number.isSafeInteger(byteCount) ||
        (chunksCount as number) < 1 || (chunksCount as number) > Math.ceil(MAX_BYTES / CHUNK_BYTES) ||
        (byteCount as number) < 1 || (byteCount as number) > MAX_BYTES) throw new Error('invalid share assembly')
    return { chunks: chunksCount as number, bytes: byteCount as number, parts: [], total: 0 }
}

function appendPart(a: Assembly, index: unknown, data: unknown): void {
    if (index !== a.parts.length || a.parts.length >= a.chunks) throw new Error('out of order share chunk')
    const part = decode(data)
    a.total += part.length
    if (a.total > a.bytes) throw new Error('share data exceeds declared size')
    a.parts.push(part)
}

function finish(a: Assembly): unknown {
    if (a.parts.length !== a.chunks || a.total !== a.bytes) throw new Error('incomplete share data')
    const bytes = new Uint8Array(a.total)
    let offset = 0
    for (const part of a.parts) {
        bytes.set(part, offset)
        offset += part.length
    }
    return JSON.parse(decoder.decode(bytes))
}

function terminal(value: unknown): SharedTerminalSnapshot {
    if (!value || typeof value !== 'object') throw new Error('invalid terminal snapshot')
    const t = value as SharedTerminalSnapshot
    if (!Number.isSafeInteger(t.columns) || t.columns < 2 || t.columns > 1000 ||
        !Number.isSafeInteger(t.rows) || t.rows < 2 || t.rows > 1000 ||
        !Number.isSafeInteger(t.scrollOffset) || t.scrollOffset < 0 || t.scrollOffset > 1000 ||
        typeof t.serialized !== 'string') throw new Error('invalid terminal snapshot')
    return { columns: t.columns, rows: t.rows, scrollOffset: t.scrollOffset, serialized: t.serialized }
}

export class TerminalReceiver {
    private generation = 0
    private seq = 0
    private initial: Assembly | null = null
    private part: (Assembly & { id: string; kind: string }) | null = null
    private initialized = false

    constructor(
        private replace: (terminals: Record<string, SharedTerminalSnapshot>) => void,
        private update: (id: string, snapshot: SharedTerminalSnapshot | null) => void,
        private updateUI: (state: SharedUI) => void = () => {},
    ) {}

    accept(text: string): void {
        if (encoder.encode(text).length > 64 * 1024) throw new Error('share frame too large')
        const m = JSON.parse(text)
        if (!m || m.v !== 1 || !Number.isSafeInteger(m.generation) || m.generation < 1) throw new Error('invalid share frame')
        if (m.type === 'snapshot-begin') {
            if (this.initial || this.initialized || m.seq !== 0) throw new Error('unexpected snapshot')
            this.generation = m.generation
            this.initial = beginAssembly(m.chunks, m.bytes)
            return
        }
        if (m.generation !== this.generation) throw new Error('wrong share generation')
        if (m.type === 'snapshot-chunk' && this.initial) {
            appendPart(this.initial, m.index, m.data)
            return
        }
        if (m.type === 'snapshot-end' && this.initial && m.seq === 0) {
            const value = finish(this.initial) as { terminals?: unknown; ui?: SharedUI | null }
            if (!value || !value.terminals || typeof value.terminals !== 'object' || Array.isArray(value.terminals)) throw new Error('invalid share snapshot')
            const result: Record<string, SharedTerminalSnapshot> = Object.create(null)
            for (const [id, item] of Object.entries(value.terminals)) {
                if (!id || id.length > 128) throw new Error('invalid terminal id')
                result[id] = terminal(item)
            }
            this.initial = null
            this.initialized = true
            this.seq = 0
            if (value.ui) this.updateUI(sanitizeShareUI(value.ui))
            this.replace(result)
            return
        }
        if (m.type !== 'delta' || !this.initialized || m.seq !== this.seq + 1 ||
            !Array.isArray(m.changes) || m.changes.length !== 1) throw new Error('invalid share delta')
        this.seq = m.seq
        const c = m.changes[0]
        if (!c || typeof c.id !== 'string' || !c.id || c.id.length > 128) throw new Error('invalid terminal id')
        if (c.kind === 'terminal-remove' && !this.part) {
            this.update(c.id, null)
            return
        }
        if (c.kind !== 'terminal-part' && c.kind !== 'ui-part') throw new Error('invalid share change')
        if (c.kind === 'ui-part' && c.id !== 'ui') throw new Error('invalid UI id')
        if (!this.part) this.part = { ...beginAssembly(c.chunks, c.bytes), id: c.id, kind: c.kind }
        if (this.part.kind !== c.kind || this.part.id !== c.id || this.part.chunks !== c.chunks || this.part.bytes !== c.bytes) throw new Error('interleaved share changes')
        appendPart(this.part, c.index, c.data)
        if (this.part.parts.length === this.part.chunks) {
            const value = finish(this.part)
            const kind = this.part.kind
            this.part = null
            if (kind === 'ui-part') this.updateUI(sanitizeShareUI(value as SharedUI))
            else this.update(c.id, terminal(value))
        }
    }
}
