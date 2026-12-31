// 发布方的终端快照注册表。只有显式调用 capture 才读取终端内容；
// 注册和变化通知本身不会持有或传输终端数据。
export interface SharedTerminalSnapshot {
    columns: number
    rows: number
    // 相对回滚底部的行数，便于有限回滚快照恢复滚动位置。
    scrollOffset: number
    serialized: string
}

export interface SharedTerminalSource {
    capture(): Promise<SharedTerminalSnapshot>
}

export type TerminalChange = { id: string; kind: 'added' | 'changed' | 'removed' }

export class SharedTerminalRegistry {
    private sources = new Map<string, SharedTerminalSource>()
    private listeners = new Set<(change: TerminalChange) => void>()

    register(id: string, source: SharedTerminalSource): () => void {
        if (this.sources.has(id)) throw new Error(`duplicate shared terminal: ${id}`)
        this.sources.set(id, source)
        this.emit({ id, kind: 'added' })
        return () => {
            // 旧组件的清理不能删除同 id 的新组件。
            if (this.sources.get(id) !== source) return
            this.sources.delete(id)
            this.emit({ id, kind: 'removed' })
        }
    }

    changed(id: string, source: SharedTerminalSource): void {
        if (this.sources.get(id) === source) this.emit({ id, kind: 'changed' })
    }

    subscribe(listener: (change: TerminalChange) => void): () => void {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
    }

    ids(): string[] {
        return [...this.sources.keys()]
    }

    async capture(id: string): Promise<SharedTerminalSnapshot> {
        const source = this.sources.get(id)
        if (!source) throw new Error(`shared terminal is unavailable: ${id}`)
        const snapshot = await source.capture()
        if (this.sources.get(id) !== source) throw new Error(`shared terminal changed during capture: ${id}`)
        return snapshot
    }

    private emit(change: TerminalChange): void {
        for (const listener of this.listeners) listener(change)
    }
}

export const sharedTerminals = new SharedTerminalRegistry()
