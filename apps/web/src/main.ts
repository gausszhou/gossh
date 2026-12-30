import { createApp, h } from 'vue'
import { createRouter, createWebHashHistory, RouterView } from 'vue-router'
import App from './App.vue'
import ShareViewer from './components/ShareViewer.vue'
// 唯一全局样式入口(html/body 锁滚动、xterm 字体),构建时内联进 main.js
import './style/index.css'
import { applyTheme, currentPreference } from './utils/theme'

// mount 前应用持久化主题偏好:<html data-theme=...> 驱动 CSS 变量,避免首帧闪烁。
// 注意传"偏好"(可能是 system)而不是解析后的亮/暗——否则 system 会被
// 固化成当时生效的那一种,系统偏好变化后不再跟随。
applyTheme(currentPreference())

// /share 是分享观看页:与主页面同一份产物,但没有访问令牌、不调用 /api。
// 它不走路由 —— 分享码放在 location.hash(#code=...),而主应用是哈希
// 路由,放进路由会被当成路径并重定向到 /。按 pathname 直接挂载。
// 注意:router 只能在主应用分支里创建 —— createWebHashHistory() 一建
// 出来就会把不规范的 hash 规范化(#code=... → #/code=...),观看页就
// 再也读不到分享码了。
if (window.location.pathname === '/share') {
    createApp(ShareViewer).mount('#app')
} else {
    // gossh:单页应用(主机清单 + 页签区),统一走 '/'。
    const router = createRouter({
        history: createWebHashHistory(),
        routes: [
            { path: '/', component: App },
            { path: '/:pathMatch(.*)*', redirect: '/' },
        ],
    })
    createApp({ render: () => h(RouterView) }).use(router).mount('#app')
}
