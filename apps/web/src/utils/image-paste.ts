// 浏览器剪贴板图片 → 会话主机上的文件 → 粘贴该文件的路径。
//
// 浏览器剪贴板对 PTY 里的程序不可见(SSH 远端更是如此),而 PTY 输入只有
// 字节流、没有图片语义。opencode 等 TUI 支持「粘贴本机文件路径 → 读成
// 附件」,所以这里在 paste 事件里截住图片,交给服务端暂存,再把服务端
// 返回的绝对路径按普通粘贴送进终端。非图片粘贴完全不受影响。
//
// 监听器必须挂在 xterm 根元素的捕获阶段:xterm 自带的 paste 处理器挂在
// 辅助 textarea 上,只读 text/plain;不先截住的话,纯图片剪贴板会被它当成
// 空文本静默吞掉。
import type { Terminal } from '@xterm/xterm'
import { logger } from './logger'

export interface ImagePasteOptions {
    // upload 把图片暂存到会话所在机器,返回该机器上的绝对路径。
    upload(image: Blob): Promise<{ path: string }>
    // onError 用于把失败反馈给界面(可选)。
    onError?(error: unknown): void
}

// findPastedImage 取出 paste 事件里的图片文件。
// 只要剪贴板带图片就按图片处理,和 opencode 读取系统剪贴板时的优先级
// 一致(它同样先取 image/png);没有图片时才走普通文本粘贴。
export function findPastedImage(data: DataTransfer | null): File | null {
    if (!data) return null
    for (const item of Array.from(data.items)) {
        if (item.kind !== 'file' || !item.type.startsWith('image/')) continue
        const file = item.getAsFile()
        if (file) return file
    }
    return null
}

// installImagePaste 监听终端区域内的粘贴事件。返回卸载函数。
export function installImagePaste(term: Terminal, opts: ImagePasteOptions): () => void {
    const el = term.element
    if (!el) return () => {}

    let disposed = false
    // 串行上传:连按两次粘贴时,路径的到达顺序必须和用户按键顺序一致。
    let queue: Promise<void> = Promise.resolve()

    const onPaste = (event: ClipboardEvent) => {
        const image = findPastedImage(event.clipboardData)
        if (!image) return
        // 阻断事件冒泡,避免 xterm 的内置处理器再把同一份剪贴板当文本处理。
        event.preventDefault()
        event.stopPropagation()
        queue = queue.then(async () => {
            if (disposed) return
            try {
                const { path } = await opts.upload(image)
                if (disposed || !path) return
                logger.info('paste', 'image %s (%s) staged as %s', image.name || 'clipboard', image.type, path)
                term.paste(path)
            } catch (err) {
                logger.warn('paste', 'image upload failed: %s', err)
                opts.onError?.(err)
            }
        })
    }

    el.addEventListener('paste', onPaste, true)
    return () => {
        disposed = true
        el.removeEventListener('paste', onPaste, true)
    }
}
