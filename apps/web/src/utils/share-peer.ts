// SharePeer 封装屏幕分享发布/观看两端共用的 WebRTC 信令骨架:
// 只有主机候选(iceServers: []),本地候选转发,远端候选先排队、拿到远端
// 描述后再补加,收到 offer 自动回 answer。媒体轨与状态 UI 由调用方处理。
import { parseShareSignal } from './share'

export class SharePeer {
    readonly pc: RTCPeerConnection
    private pendingCandidates: RTCIceCandidateInit[] = []
    private closed = false

    constructor(
        private readonly send: (text: string) => void,
        private readonly onState: (state: RTCPeerConnectionState) => void,
    ) {
        this.pc = new RTCPeerConnection({ iceServers: [] })
        this.pc.onicecandidate = (ev) => {
            if (ev.candidate) this.send(JSON.stringify({ candidate: ev.candidate }))
        }
        this.pc.onconnectionstatechange = () => {
            if (!this.closed) this.onState(this.pc.connectionState)
        }
    }

    // createOffer 创建并发送 offer(发布方加好媒体轨后调用)。
    async createOffer(): Promise<void> {
        const offer = await this.pc.createOffer()
        await this.pc.setLocalDescription(offer)
        this.send(JSON.stringify({ sdp: this.pc.localDescription }))
    }

    // applyRemote 处理对端信令:远端候选先排队,收到远端描述后补加;
    // 若描述是 offer 则自动创建并发送 answer。
    async applyRemote(data: string): Promise<void> {
        const msg = parseShareSignal(data)
        if (!msg) return
        if (msg.sdp) {
            await this.pc.setRemoteDescription(msg.sdp)
            for (const c of this.pendingCandidates) {
                await this.pc.addIceCandidate(c).catch(() => {})
            }
            this.pendingCandidates = []
            if (msg.sdp.type === 'offer') {
                const answer = await this.pc.createAnswer()
                await this.pc.setLocalDescription(answer)
                this.send(JSON.stringify({ sdp: this.pc.localDescription }))
            }
        } else if (msg.candidate) {
            if (this.pc.remoteDescription) {
                await this.pc.addIceCandidate(msg.candidate).catch(() => {})
            } else {
                this.pendingCandidates.push(msg.candidate)
            }
        }
    }

    close(): void {
        if (this.closed) return
        this.closed = true
        this.pendingCandidates = []
        this.pc.close()
    }
}
