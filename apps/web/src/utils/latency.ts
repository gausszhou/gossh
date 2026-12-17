// 两段延时的共享展示与帧解码逻辑。

export type LatencyClass = 'net-good' | 'net-fair' | 'net-bad' | 'net-unknown'

const decoder = new TextDecoder()

/** 两段延时共用阈值:<30ms 绿 / <100ms 黄 / ≥100ms 红;未知为中性灰。 */
export function latencyClass(ms: number | null | undefined): LatencyClass {
    if (ms == null) return 'net-unknown'
    if (ms < 30) return 'net-good'
    if (ms < 100) return 'net-fair'
    return 'net-bad'
}

/** 延时徽标文案:已测到显示数值,未知时取 i18n 的未知文案。 */
export function formatLatency(
    ms: number | null | undefined,
    valueKey: string,
    unknownKey: string,
    t: (key: string) => string,
): string {
    return ms == null ? t(unknownKey) : t(valueKey).replace('%d', String(ms))
}

/** 延时 tooltip 的 i18n key:未知时带"尚未测得/超时"说明。 */
export function latencyTitleKey(
    ms: number | null | undefined,
    knownKey: string,
    unknownKey: string,
): string {
    return ms == null ? unknownKey : knownKey
}

/** 解码 SetHostLatency 帧 payload(JSON 数字毫秒);空或非法值 → null。 */
export function decodeLatencyPayload(payload: Uint8Array): number | null {
    if (payload.length === 0) return null
    const ms = Number(decoder.decode(payload))
    return Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null
}
