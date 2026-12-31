<template>
  <!-- 普通区域不拦截右键:保留浏览器原生上下文菜单(复制/检查元素等);
       链接上右键由终端自己复制 URL(终端链接不是 DOM <a>) -->
  <div ref="terminalEl" class="terminal-container"></div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue'
import { Terminal as XTerminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { ImageAddon } from '@xterm/addon-image'
import { SerializeAddon } from '@xterm/addon-serialize'
import '@xterm/xterm/css/xterm.css'
import { currentTheme, onThemeChange, type Theme } from '../utils/theme'
import { useXTermClipboard, loadClipboardAddon, copyToClipboard } from '../utils/clipboard'
import { installImagePaste } from '../utils/image-paste'
import { sharedTerminals, type SharedTerminalSource, type SharedTerminalSnapshot } from '../utils/share-terminals'

const props = defineProps<{
    // 使用 DOM 渲染器而非 WebGL:图形协议图片(image addon)在 DOM
    // 渲染器下以 img 元素渲染,截图/合成最稳(capture 渲染页用)。
    domRenderer?: boolean
    // 仅正常会话终端注册；capture 视图和其他终端不参与分享。
    shareSessionId?: string
    // 把浏览器粘贴的图片暂存到会话运行的位置并返回其绝对路径。没有提供时
    // 保持原生行为(剪贴板里的图片会被 xterm 忽略)。由 TerminalPane 注入,
    // 终端组件本身不依赖会话 API。
    uploadPastedImage?: (image: Blob) => Promise<string>
}>()

const emit = defineEmits<{
    // 服务端 SetWindowTitle 帧;不再直接写 document.title,
    // 由上层(pane 头部)决定如何展示。
    (e: 'title', title: string): void
    // 右键复制链接的结果(成功/失败),由上层显示短暂提示。
    (e: 'link-copied', status: 'copied' | 'failed'): void
}>()

// VSCode 集成终端默认字体(platform monospace)的跨平台栈:
// macOS → Menlo/Monaco,Windows → Consolas,Linux → DejaVu Sans Mono。
const FONT_FAMILY =
    'Menlo, Monaco, Consolas, "DejaVu Sans Mono", "Courier New", monospace'

const terminalEl = ref<HTMLElement>()
let term: XTerminal
let fitAddon: FitAddon
let resizeHandler: () => void
// 观察终端容器自身尺寸:侧栏拖宽/折叠等布局变化不触发 window.resize
let resizeObserver: ResizeObserver | null = null
// 同一帧内的多次触发合并成一次 fit(句柄 0 表示当前没有待执行的帧)
let fitRaf = 0
let unsubscribeTheme: (() => void) | null = null
// 浏览器图片粘贴监听(xterm 根元素捕获阶段)的卸载函数
let disposeImagePaste: (() => void) | null = null
// 当前鼠标悬停的链接文本。xterm 的链接是画布上的文本区域而不是 DOM <a>,
// 浏览器右键菜单拿不到 URL,只能自己记录 hover 到的链接供 contextmenu 使用。
let hoveredLink: string | null = null
// 连续右键多个链接时,只让最后一次复制的结果弹提示,避免旧 Promise 覆盖新提示。
let linkCopySeq = 0
let unregisterShare: (() => void) | null = null
let shareSource: SharedTerminalSource | null = null
let shareDisposed = false
const pendingShareCaptures = new Set<(error: Error) => void>()
let shareViewport: HTMLElement | null = null
let shareScrollFrame = 0

// xterm 的 viewport DOM 滚动会抑制其公开 onScroll 事件；在浏览器完成
// 滚动处理后补发变更，捕获时才能读取更新后的 viewportY。
function onShareViewportScroll() {
  if (shareScrollFrame) return
  shareScrollFrame = requestAnimationFrame(() => {
    shareScrollFrame = 0
    if (props.shareSessionId && shareSource) {
      sharedTerminals.changed(props.shareSessionId, shareSource)
    }
  })
}

// 终端内部配色跟随亮/暗主题(与页面 CSS 变量一致)。暗色终端面取
// #0c0c0c(Windows Terminal Campbell 底色),比编辑器面 #1f1f1f 更深。
function terminalTheme(theme: Theme): Record<string, string> {
    if (theme === 'light') {
        return {
            background: '#ffffff',
            foreground: '#3b3b3b',
            cursor: '#005fb8',
            cursorAccent: '#ffffff',
            selectionBackground: '#add6ff',
            selectionForeground: '#000000',
        }
    }
    return {
        background: '#0c0c0c',
        foreground: '#cccccc',
        cursor: '#cccccc',
        cursorAccent: '#0c0c0c',
        selectionBackground: '#264f78',
    }
}

onMounted(() => {
  term = new XTerminal({
    allowProposedApi: true,
    cursorBlink: true,
    // 失焦时仍以实心块显示光标:默认 outline 在 WebGL 渲染器下可能不绘制,
    // 表现就是“光标看不见”;block 无论聚焦与否都稳定渲染。
    cursorInactiveStyle: 'block',
    fontSize: 14,
    fontFamily: FONT_FAMILY,
    theme: terminalTheme(currentTheme()),
    // OSC 8 超链接也走同一套打开/悬停逻辑:否则 xterm 默认 handler 会用
    // window.open() 且不带 noreferrer/opener 隔离。OscLinkProvider 默认
    // 只放行 http(s) 协议,openLink 里再校验一次。
    linkHandler: {
      activate: (event, uri) => { openLink(event, uri) },
      hover: (_event, uri) => { hoveredLink = uri },
      leave: clearHoveredLink,
    },
  })

  fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  // 显式用 noopener,noreferrer 打开链接:不把当前 gossh 页面地址作为 Referer
  // 发给目标站,也不向目标站暴露 window.opener。hover/leave 记录链接文本,
  // 让右键可以复制 URL(终端里没有真正的 <a> 元素)。
  term.loadAddon(new WebLinksAddon(
    (event, uri) => { openLink(event, uri) },
    {
      hover: (_event, text) => { hoveredLink = text },
      leave: clearHoveredLink,
    },
  ))
  // OSC 52:终端内程序(vim/tmux/ssh)读写浏览器系统剪贴板
  loadClipboardAddon(term)

  // 图形协议图片(kitty / sixel / iTerm2 inline):chafa/img2sixel 等
  // 输出在终端里显示为真实图片(WebGL 渲染器下以 overlay 层覆盖)。
  try {
    term.loadAddon(new ImageAddon())
    document.body.dataset.imageAddon = '1'
  } catch (e) {
    // 环境不支持时静默回退(图片退化为占位文本)
    document.body.dataset.imageAddon = '0'
    console.error('image addon failed to load', e)
  }

  // WebGL 渲染器:GPU 不可用(无显卡/远程桌面/部分 headless)时
  // loadAddon 会抛错,自动回退到 xterm 内置的 DOM 渲染器。
  if (!props.domRenderer) {
    try {
      term.loadAddon(new WebglAddon())
    } catch {
      // 回退 DOM 渲染器即可,无需处理
    }
  }

  term.open(terminalEl.value!)

  if (props.shareSessionId) {
    const serializer = new SerializeAddon()
    term.loadAddon(serializer)
    shareDisposed = false
    const id = props.shareSessionId
    const source: SharedTerminalSource = {
      capture: () => new Promise<SharedTerminalSnapshot>((resolve, reject) => {
        if (shareDisposed) {
          reject(new Error('terminal disposed'))
          return
        }
        const fail = (error: Error) => reject(error)
        pendingShareCaptures.add(fail)
        // write 的回调在此前排队的输出全部解析后执行；在同一回调中
        // 同步序列化，避免把已解析输出又作为后续状态重复。
        term.write('', () => {
          if (!pendingShareCaptures.delete(fail) || shareDisposed) return
          try {
            const buffer = term.buffer.active
            resolve({
              columns: term.cols,
              rows: term.rows,
              scrollOffset: Math.min(1000, Math.max(0, buffer.baseY - buffer.viewportY)),
              serialized: serializer.serialize({ scrollback: 1000 }),
            })
          } catch (err) {
            reject(err)
          }
        })
      }),
    }
    shareSource = source
    unregisterShare = sharedTerminals.register(id, source)
    const changed = () => sharedTerminals.changed(id, source)
    term.onResize(changed)
    term.onScroll(changed)
    shareViewport = term.element?.querySelector<HTMLElement>('.xterm-viewport') ?? null
    shareViewport?.addEventListener('scroll', onShareViewportScroll)
  }

  const el = terminalEl.value!
  el.addEventListener('contextmenu', onTerminalContextMenu, true)
  el.addEventListener('mouseleave', clearHoveredLink)

  // 复制/粘贴快捷键(Ctrl+Shift+C/V、Ctrl+C 选区复制、Ctrl+V 粘贴)
  useXTermClipboard(term)
  if (props.uploadPastedImage) {
    disposeImagePaste = installImagePaste(term, {
      upload: (image) => props.uploadPastedImage!(image),
    })
  }

  // 程序设置的终端标题(OSC 0/2,如 vim 的 "vim - file"):
  // xterm 解析后经 onTitleChange 上报,上层据此更新页签标题
  // (GNOME-Shell 风格:标题由程序自动命名/更新)。
  term.onTitleChange((title) => emit('title', title))
  // 终端输出/滚动后,鼠标未移动时旧的 hover 链接文本可能已被覆盖或滚走;
  // 清掉它,避免右键复制到过期 URL(用户重新移动鼠标即可再次 hover)。
  term.onWriteParsed(clearHoveredLink)
  term.onScroll(clearHoveredLink)

  // xterm.css 的 .terminal 规则自带默认等宽字体;显式覆盖到元素上,
  // 保证 WebGL 与 DOM 两种渲染路径都使用配置的字体栈。
  ;(term.element as HTMLElement).style.fontFamily = FONT_FAMILY

  resizeHandler = () => {
    scheduleFit()
  }

  requestAnimationFrame(() => {
    fit()
    window.addEventListener('resize', resizeHandler)
  })

  // 容器尺寸变化统一走 ResizeObserver:仅监听 window.resize 时,只改变
  // 布局(左侧栏拖拽调宽、折叠/展开、会话工具条高度变化)的尺寸变化收不到
  // 事件,xterm 的 cols/rows 会停在旧值 —— 表现为终端不再随容器重排
  // (右缘留白或文本被裁切)。v-show 隐藏的容器为 0×0,fit() 内部已跳过。
  try {
    resizeObserver = new ResizeObserver(() => scheduleFit())
    resizeObserver.observe(terminalEl.value!)
  } catch {
    // 环境不支持 ResizeObserver:退回上面的 window.resize(仅覆盖窗口缩放)
  }

  // 跟随亮/暗主题,动态切换 xterm 内部的配色(纯渲染层;不向 PTY 同步)
  unsubscribeTheme = onThemeChange((theme) => {
    term.options.theme = terminalTheme(theme)
  })
})

onBeforeUnmount(() => {
  shareDisposed = true
  shareViewport?.removeEventListener('scroll', onShareViewportScroll)
  shareViewport = null
  if (shareScrollFrame) cancelAnimationFrame(shareScrollFrame)
  shareScrollFrame = 0
  unregisterShare?.()
  unregisterShare = null
  shareSource = null
  for (const fail of pendingShareCaptures) fail(new Error('terminal disposed during snapshot'))
  pendingShareCaptures.clear()
  if (resizeHandler) window.removeEventListener('resize', resizeHandler)
  resizeObserver?.disconnect()
  resizeObserver = null
  if (fitRaf) cancelAnimationFrame(fitRaf)
  fitRaf = 0
  const el = terminalEl.value
  el?.removeEventListener('contextmenu', onTerminalContextMenu, true)
  el?.removeEventListener('mouseleave', clearHoveredLink)
  hoveredLink = null
  linkCopySeq++
  unsubscribeTheme?.()
  disposeImagePaste?.()
  disposeImagePaste = null
  term?.dispose()
})

// 尺寸变化的唯一入口:窗口缩放与容器自身尺寸变化都汇到这里,同一帧内只
// 执行一次 fit(拖拽侧栏时 pointermove 频率高于渲染帧,RO 也会连续触发;
// 逐次 fit 会向 PTY 连发 resize 帧)。fit 会改变容器内部结构,放进下一帧
// 执行同时避开 "ResizeObserver loop completed with undelivered
// notifications" 告警。
function scheduleFit() {
  if (fitRaf) return
  fitRaf = requestAnimationFrame(() => {
    fitRaf = 0
    fit()
  })
}

// fit 重新适配容器尺寸;v-show 隐藏后重新显示时必须调用(激活 watcher)。
// 隐藏(v-show display:none)或未布局的容器高度为 0:FitAddon 会把 rows
// 钳到 1 并 resize 出"1 行终端",该会话从此只剩一行、光标永远在第一行、
// 无法向下 —— 因此零尺寸时跳过,等可见后再由上层 fit。
//
// 不直接调用 fitAddon.fit():它算列数时会固定预留 14px 给滚动条
// (@xterm/addon-fit 0.11.0:`scrollback !== 0 ? overviewRuler?.width || 14 : 0`,
// 传 0 也会被 `||` 回落到 14;上游 master 已改成 options.scrollbar,尚未发版),
// 于是网格右缘永远空出一条 14px 留白,和左侧 7px 内边距不对称。这里只用它
// 的 proposeDimensions(算但不应用)拿到行数与单元格尺寸,再按容器全宽把
// 这条留白折算成列补回去,一次 resize 到位。
function fit() {
  const el = terminalEl.value
  if (!el || el.clientWidth === 0 || el.clientHeight === 0) return
  const dims = fitAddon?.proposeDimensions()
  if (!dims) return
  const cols = fullWidthCols(el, dims.cols)
  if (cols !== term.cols || dims.rows !== term.rows) {
    term.resize(cols, dims.rows)
  }
}

// fullWidthCols 用容器实际宽度重算列数,把 FitAddon 预留的滚动条宽度
// 还回来。单元格宽度取自**当前已渲染**的网格:.xterm-screen 的宽度除以
// term.cols(WebGL 与 DOM 渲染器都会把 screen 元素设成 cols × cellWidth),
// 因此不依赖 xterm 私有 API。注意不能用 dims.cols 去除 —— 那是 FitAddon
// 按"预留后"宽度算出来的列数,和 screen 的宽度不在同一把尺子上,算出的
// 单元格宽度会偏大,留白就收不回来。测不出时退回 FitAddon 的结果。
function fullWidthCols(el: HTMLElement, fallbackCols: number): number {
  const current = term?.cols ?? 0
  if (current < 2) return fallbackCols
  const screen = term?.element?.querySelector<HTMLElement>('.xterm-screen')
  if (!screen) return fallbackCols
  const width = screen.getBoundingClientRect().width
  if (!(width > 0)) return fallbackCols
  const cellWidth = width / current
  if (!Number.isFinite(cellWidth) || cellWidth <= 0) return fallbackCols
  return Math.max(fallbackCols, Math.floor(el.clientWidth / cellWidth))
}

function info() {
  return { columns: term.cols, rows: term.rows }
}

function write(data: Uint8Array) {
  term?.write(data, () => {
    if (props.shareSessionId && shareSource) {
      sharedTerminals.changed(props.shareSessionId, shareSource)
    }
  })
}

function setWindowTitle(title: string) {
  emit('title', title)
}

function setPreferences(_value: object) {
  // no-op: xterm.js v5+ handles config via Terminal constructor options
}

function onInput(callback: (input: string) => void) {
  term?.onData((data) => callback(data))
}

function onResize(callback: (columns: number, rows: number) => void) {
  term?.onResize(({ cols, rows }) => callback(cols, rows))
}

// onWriteParsed 在 xterm 解析完一批写入后触发;返回退订函数。
// ws.ts 用它把"输入上行"的开启推迟到重放字节全部解析完成之后:
// 重放里的终端查询会触发 xterm 自动应答,若在解析完成前就放开上行,
// 这些陈旧应答被写回 PTY,前台 shell 会把转义载荷显示成乱码。
function onWriteParsed(callback: () => void): (() => void) | undefined {
  if (!term) return undefined
  const d = term.onWriteParsed(() => callback())
  return () => d.dispose()
}

function reset() {
  term?.clear()
  if (props.shareSessionId && shareSource) {
    sharedTerminals.changed(props.shareSessionId, shareSource)
  }
}

// focus 把键盘焦点交给 xterm 的输入区;激活/创建会话后由上层调用,
// 让用户无需点击终端即可直接输入。
function focus() {
  term?.focus()
}

function deactivate() {
  term?.blur()
}

function close() {
  term?.dispose()
}

function clearHoveredLink(): void {
  hoveredLink = null
}

function isHttpUrl(uri: string): boolean {
  try {
    const protocol = new URL(uri).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

// 打开外部链接:只允许 http(s),并显式带 noopener,noreferrer。
// xterm 5.5 的 Linkifier 在任意鼠标键抬起时都会调 activate,右键这里
// 只交给 contextmenu 复制链接,不能顺带打开新标签页。
function openLink(event: MouseEvent, uri: string): void {
  if (event.button !== 0 || !isHttpUrl(uri)) return
  window.open(uri, '_blank', 'noopener,noreferrer')
}

// 桌面右键落在链接上时,终端没有 DOM <a>,原生菜单的"复制"拿不到链接;
// 这里直接复制悬停链接并阻止原生菜单。普通区域仍保留浏览器原生菜单。
function onTerminalContextMenu(e: Event): void {
  if (hoveredLink === null) return
  const link = hoveredLink
  const seq = ++linkCopySeq
  e.preventDefault()
  e.stopPropagation()
  void copyToClipboard(link).then((ok) => {
    if (seq !== linkCopySeq) return
    emit('link-copied', ok ? 'copied' : 'failed')
  })
}

defineExpose({
  info,
  write,
  setWindowTitle,
  setPreferences,
  onInput,
  onResize,
  onWriteParsed,
  reset,
  focus,
  deactivate,
  fit,
  close,
})
</script>

<style scoped>
.terminal-container {
    width: 100%;
    height: 100%;
    background: var(--term-bg);
    padding: 0;
    margin: 0;
    overflow: hidden;
}
</style>
