import 'dotenv/config'
import restart from 'vite-plugin-restart'
import wasm from 'vite-plugin-wasm'
import topLevelAwait from 'vite-plugin-top-level-await'
import basicSsl from '@vitejs/plugin-basic-ssl'
import { nodePolyfills } from 'vite-plugin-node-polyfills'

export default ({ mode }) =>
{
    // 生产构建一律不把开发机的 ws 地址烤进包：
    // .env 里的 VITE_SERVER_URL 只给 dev / preview 用，构建时强制清空，
    // 让 Server.js 退回同源 wss://域名/ws。否则一旦忘了清，线上所有玩家都会去连 127.0.0.1
    const define = mode === 'production'
        ? { 'import.meta.env.VITE_SERVER_URL': '""' }
        : {}

    return {
    root: 'sources/', // Sources files (typically where index.html is)
    envDir: '../',  // Directory where the env file is located
    publicDir: '../static/', // Path from "root" to static assets (files that are served as they are)
    base: './', // Public path (what's after the domain)
    define,
    optimizeDeps:
    {
        // 提前预构建核心与动态导入的依赖，避免运行期才发现依赖触发二次重构建导致 504 (Outdated Optimize Dep)
        include:
        [
            '@dimforge/rapier3d',
            'three/webgpu',
            'three/tsl',
            'three/addons/lines/webgpu/Line2.js',
            'three/examples/jsm/lines/webgpu/Line2.js',
        ],
    },
    server:
    {
        // https: true,
        host: true, // Open to local network and display URL
        open: true, // Open in browser
        proxy:
        {
            // 登录 / 注册 / 进度接口转发到账户服务（account-login/server，默认 3000）
            '/api':
            {
                target: process.env.VITE_ACCOUNT_URL || 'http://localhost:3000',
                changeOrigin: true
            }
        }
    },
    preview:
    {
        // 预演生产包时同样把 /api 转给账户服务，否则登录界面永远显示离线
        proxy:
        {
            '/api':
            {
                target: process.env.VITE_ACCOUNT_URL || 'http://localhost:3000',
                changeOrigin: true
            }
        }
    },
    build:
    {
        outDir: '../dist', // Output in the dist/ folder
        emptyOutDir: true, // Empty the folder first
        sourcemap: false, // Add sourcemap
        // 把体积最大的依赖拆成独立 chunk：首次加载能并行下载，
        // 之后改业务代码也不会让浏览器把 three / rapier 整包重新拉一遍。
        rollupOptions:
        {
            output:
            {
                manualChunks(id)
                {
                    if(!id.includes('node_modules'))
                        return

                    if(id.includes('node_modules/three'))
                        return 'three'

                    if(id.includes('@dimforge/rapier3d'))
                        return 'rapier'

                    if(id.includes('tweakpane') || id.includes('stats-gl') || id.includes('howler') || id.includes('gsap'))
                        return 'vendor'
                }
            }
        }
    },
    plugins:
    [
        wasm(),
        topLevelAwait(),
        restart({ restart: [ '../static/**', ] }), // Restart server on static file change
        nodePolyfills(),
        // basicSsl()
    ]
    }
}