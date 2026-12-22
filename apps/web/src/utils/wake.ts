// 弱网恢复共用:页面 online 或从隐藏回到可见时触发回调;隐藏时可选回调
// (例如暂停轮询/定时器)。返回取消订阅函数。
export function onNetworkWake(onWake: () => void, onHidden?: () => void): () => void {
    const handleOnline = () => {
        if (!document.hidden) onWake()
    }
    const handleVisibility = () => {
        if (document.hidden) onHidden?.()
        else onWake()
    }
    window.addEventListener('online', handleOnline)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
        window.removeEventListener('online', handleOnline)
        document.removeEventListener('visibilitychange', handleVisibility)
    }
}
