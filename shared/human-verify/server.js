// ———— 人机验证（Human Verify）· 服务端引擎 · 零依赖 ————
//
// 一套可以独立搬走的「人机验证」服务端模块，只依赖 Node 内置模块（crypto / zlib），
// FOLIO 的账号服务（account-login/server/account-server.js）和别的 Node 项目都能直接用。
//
// 七种题型（可在 options.types 里挑，发题时随机选一种）：
//   click   点选文字：按提示顺序依次点击图里的汉字。
//           汉字是用「笔画坐标」画出来的 SVG <path>，不是 <text>，脚本没法直接把字读出来。
//   slider  滑动拼图：把拼图块拖到图里的缺口上。
//           背景图和拼图块都是服务端实时栅格化的 PNG（自带的极简 PNG 编码器），答案只在服务端内存里。
//   pow     工作量证明：客户端暴力算一个 nonce，让 sha256(challenge:nonce) 前 N 位为 0。
//           用户无感，挡住批量脚本，适合给别的接口当“减速带”。
//   shape   图形找同：从几个随机旋转 / 抖动过的图形里，选出与示例相同的那个。
//           图形是随机生成的 SVG <path>，干扰项和正确项轮廓相近，脚本没法靠坐标直接比对。
//   trace   轨迹描线：按住指针沿虚线从起点描到终点。
//           服务端判分看轨迹采样是否贴路径、中间段是否都走过、速度是否像人。
//   rotate  旋转摆正：把随机转歪的“风景 + 向上箭头”PNG 图片拖回正位。
//           正确角度只在服务端；判分看角度误差 + 旋转轨迹（时长 / 采样 / 中间角度 / 终点一致 / 速度变化）。
//   input   字符输入：服务端用点阵字库把数字 + 大小写字母栅格化成带干扰的 PNG 图片，用户照着输入。
//           判分看字符串是否完全一致（区分大小写）+ 打字轨迹（按键序列 / 退格还原 / 时长 / 节奏变化）。
//
// 一次完整的验证流程：
//   1. issueChallenge({ action, ip })     下发题目（答案不下发），返回公开题目数据
//   2. verifyAnswer({ id, ip, answer, behavior })
//         -> 服务端判分（位置 / 轨迹 / 耗时 / 尝试次数 / 风险分），通过后发一张一次性通行证 token
//   3. 业务接口在真正干活前用 peekPass / consumePass（或 usePass）核销通行证
//         -> 通行证绑定动作（如 login / register）、IP、有效期，一次即废
//
// 安全设计：
//   - 题目 2 分钟过期；每题最多试 3 次，答错就扣次数，扣完作废
//   - 答案和坐标只存在服务端内存，客户端拿到的只有题目
//   - 校验客户端上报的行为数据：滑块轨迹要有采样、时长、加减速和中间过程；点选不能瞬间完成，
//     也不能是等间隔的机械节奏；描线要贴着路径走完全程；旋转要经过中间角度且有速度变化；
//     字符输入要由逐键输入组成（挡粘贴 / 直接赋值）且节奏不能完全均匀
//   - 行为遥测风险评分：客户端上报 webdriver / 非可信事件 / 零指针移动 / 耗时失真等信号，
//     明显像自动化直接判错（键盘操作不参与零指针移动判断）
//   - IP 信誉自适应：窗口内失败多了自动加难（分两级递进：多一个目标 / 收容差 / 加 PoW 难度 /
//     收窄走廊 / 收紧旋转容差 / 加长字符数），再多就暂时锁住一段时间，解锁后重新计数
//   - 每个 IP 有发题频率限制（同一出口 IP 的多人共用，默认放宽到 60 次/分钟，可调）
//   - 通行证绑定 action + IP + 过期时间，核销一次就删，重放 / 串用都会被拒
//   - 题目 / 通行证内存有上限（超限淘汰最旧），过期数据由定时器 + 按秒节流清理
//
// 用法（最简）：
//   import { createHumanVerify } from './shared/human-verify/server.js'
//   const humanVerify = createHumanVerify({ types: [ 'click', 'slider' ] })
//   const { challenge } = humanVerify.issueChallenge({ action: 'login', ip })
//   const result = humanVerify.verifyAnswer({ id, ip, answer, behavior })
//   const pass = humanVerify.peekPass(token, { action: 'login', ip })
//   if(!humanVerify.consumePass(pass.record)) { /* 重放 / 过期 */ }

import crypto from 'node:crypto'
import zlib from 'node:zlib'

// ———— 基础随机与小工具 ————

function randInt(min, max)
{
    return crypto.randomInt(min, max + 1)
}

function randFloat()
{
    // randomInt 的上限是 2^48 - 1，这里直接用 6 个随机字节拼出 [0, 1) 的小数
    return crypto.randomBytes(6).readUIntBE(0, 6) / 2 ** 48
}

function pick(list)
{
    return list[crypto.randomInt(0, list.length)]
}

function shuffle(list)
{
    const copy = list.slice()

    for(let i = copy.length - 1; i > 0; i--)
    {
        const j = crypto.randomInt(0, i + 1)
        const temp = copy[i]
        copy[i] = copy[j]
        copy[j] = temp
    }

    return copy
}

function clamp(value, min, max)
{
    return Math.min(max, Math.max(min, value))
}

function round1(value)
{
    return Math.round(value * 10) / 10
}

function normalizeAction(action)
{
    return String(action || '').trim().slice(0, 32)
}

// ———— 点选文字：手写笔画字库 ————
//
// 每个字由若干笔画组成，笔画是一串 [x, y] 坐标（0~100 的字框，左上角是原点）。
// 画到 SVG 里就是圆头圆脑的 <path>，带随机抖动、旋转和字号，看起来像手写；
// 关键是不像 <text> 那样把字直接写在 DOM 里给脚本读。

const STROKE_GLYPHS = {
    '一': [ [ [ 14, 52 ], [ 86, 50 ] ] ],
    '二': [ [ [ 24, 32 ], [ 76, 31 ] ], [ [ 10, 68 ], [ 90, 69 ] ] ],
    '三': [ [ [ 20, 24 ], [ 80, 24 ] ], [ [ 26, 50 ], [ 74, 49 ] ], [ [ 10, 78 ], [ 90, 78 ] ] ],
    '十': [ [ [ 12, 48 ], [ 88, 49 ] ], [ [ 50, 8 ], [ 50, 94 ] ] ],
    '土': [ [ [ 22, 42 ], [ 78, 42 ] ], [ [ 50, 10 ], [ 50, 82 ] ], [ [ 10, 82 ], [ 92, 82 ] ] ],
    '王': [ [ [ 20, 20 ], [ 80, 20 ] ], [ [ 26, 50 ], [ 74, 50 ] ], [ [ 10, 82 ], [ 90, 82 ] ], [ [ 50, 14 ], [ 50, 82 ] ] ],
    '工': [ [ [ 18, 20 ], [ 82, 20 ] ], [ [ 50, 20 ], [ 50, 82 ] ], [ [ 10, 82 ], [ 90, 82 ] ] ],
    '山': [ [ [ 50, 12 ], [ 50, 82 ] ], [ [ 16, 38 ], [ 16, 82 ] ], [ [ 16, 82 ], [ 86, 82 ] ], [ [ 86, 38 ], [ 86, 84 ] ] ],
    '口': [ [ [ 22, 18 ], [ 78, 18 ], [ 80, 82 ], [ 20, 82 ], [ 22, 18 ] ] ],
    '日': [ [ [ 26, 10 ], [ 74, 10 ], [ 74, 90 ], [ 26, 90 ], [ 26, 10 ] ], [ [ 26, 50 ], [ 74, 50 ] ] ],
    '田': [ [ [ 18, 14 ], [ 82, 14 ], [ 82, 86 ], [ 18, 86 ], [ 18, 14 ] ], [ [ 50, 14 ], [ 50, 86 ] ], [ [ 18, 50 ], [ 82, 50 ] ] ],
    '中': [ [ [ 20, 30 ], [ 80, 30 ], [ 80, 72 ], [ 20, 72 ], [ 20, 30 ] ], [ [ 50, 8 ], [ 50, 94 ] ] ],
    '木': [ [ [ 12, 34 ], [ 88, 34 ] ], [ [ 50, 8 ], [ 50, 94 ] ], [ [ 48, 36 ], [ 34, 62 ], [ 16, 86 ] ], [ [ 52, 36 ], [ 66, 62 ], [ 84, 86 ] ] ],
    '大': [ [ [ 12, 34 ], [ 88, 34 ] ], [ [ 50, 12 ], [ 47, 40 ], [ 34, 66 ], [ 14, 92 ] ], [ [ 48, 34 ], [ 60, 58 ], [ 74, 78 ], [ 90, 92 ] ] ],
    '人': [ [ [ 48, 10 ], [ 43, 28 ], [ 33, 52 ], [ 12, 92 ] ], [ [ 52, 12 ], [ 60, 34 ], [ 71, 62 ], [ 90, 92 ] ] ],
    '火': [ [ [ 18, 24 ], [ 28, 42 ] ], [ [ 82, 22 ], [ 72, 42 ] ], [ [ 50, 12 ], [ 47, 38 ], [ 34, 66 ], [ 14, 90 ] ], [ [ 50, 42 ], [ 62, 64 ], [ 74, 80 ], [ 88, 92 ] ] ],
    '上': [ [ [ 50, 12 ], [ 50, 82 ] ], [ [ 50, 46 ], [ 82, 46 ] ], [ [ 12, 84 ], [ 90, 84 ] ] ],
    '下': [ [ [ 10, 18 ], [ 90, 18 ] ], [ [ 50, 18 ], [ 50, 92 ] ], [ [ 52, 40 ], [ 78, 56 ] ] ],
    '目': [ [ [ 26, 10 ], [ 74, 10 ], [ 74, 90 ], [ 26, 90 ], [ 26, 10 ] ], [ [ 26, 36 ], [ 74, 36 ] ], [ [ 26, 63 ], [ 74, 63 ] ] ],
    '天': [ [ [ 12, 30 ], [ 88, 30 ] ], [ [ 16, 52 ], [ 84, 52 ] ], [ [ 50, 8 ], [ 45, 46 ], [ 30, 74 ], [ 12, 92 ] ], [ [ 52, 42 ], [ 66, 64 ], [ 82, 82 ], [ 92, 92 ] ] ],
    '水': [ [ [ 50, 8 ], [ 50, 48 ], [ 50, 92 ] ], [ [ 50, 42 ], [ 34, 58 ], [ 18, 80 ] ], [ [ 52, 42 ], [ 68, 60 ], [ 84, 82 ] ], [ [ 18, 28 ], [ 36, 30 ] ], [ [ 64, 26 ], [ 84, 22 ] ] ],
    '月': [ [ [ 30, 10 ], [ 74, 12 ], [ 76, 90 ] ], [ [ 30, 10 ], [ 30, 90 ] ], [ [ 31, 38 ], [ 74, 38 ] ], [ [ 31, 63 ], [ 75, 63 ] ] ],
    '小': [ [ [ 50, 10 ], [ 50, 90 ] ], [ [ 50, 48 ], [ 36, 64 ], [ 20, 82 ] ], [ [ 52, 48 ], [ 66, 62 ], [ 82, 82 ] ] ],
    '力': [ [ [ 18, 30 ], [ 84, 30 ], [ 80, 82 ], [ 62, 88 ] ], [ [ 46, 10 ], [ 42, 44 ], [ 28, 68 ], [ 12, 90 ] ] ],
    '手': [ [ [ 72, 12 ], [ 30, 26 ] ], [ [ 22, 44 ], [ 80, 44 ] ], [ [ 12, 64 ], [ 88, 64 ] ], [ [ 50, 22 ], [ 50, 92 ] ] ]
}

const GLYPH_CHARS = Object.keys(STROKE_GLYPHS)

const CLICK_COLORS = [
    '#ffd7d1', '#ffe8a3', '#b8e6ff', '#c9ffcf',
    '#e6cbff', '#ffc49a', '#a5f0e6', '#ffffff'
]

function placeCenters(count, width, height, minGap)
{
    const marginX = Math.max(42, Math.round(width * 0.13))
    const marginY = Math.max(40, Math.round(height * 0.21))
    const centers = []
    let attempts = 0

    while(centers.length < count && attempts < count * 600)
    {
        attempts++

        const x = randInt(marginX, width - marginX)
        const y = randInt(marginY, height - marginY)

        if(centers.every((point) => (point.x - x) ** 2 + (point.y - y) ** 2 >= minGap * minGap))
            centers.push({ x, y })
    }

    // 兜底：实在放不下就退回均匀网格（几乎走不到）
    while(centers.length < count)
    {
        const index = centers.length

        centers.push({
            x: Math.round(marginX + ((index % 3) + 0.5) * (width - marginX * 2) / 3),
            y: Math.round(marginY + (Math.floor(index / 3) + 0.5) * (height - marginY * 2) / 2)
        })
    }

    return centers
}

function buildClickChallenge(config)
{
    const { width, height, glyphCount, targetCount, hitRadius, minGap } = config.click
    const count = Math.min(glyphCount, GLYPH_CHARS.length)
    const display = shuffle(GLYPH_CHARS).slice(0, count)
    const centers = placeCenters(count, width, height, minGap)

    const glyphs = display.map((char, index) => ({
        char,
        x: centers[index].x,
        y: centers[index].y
    }))

    // 要按顺序点的字从展示的字里挑，顺序单独打乱
    const order = shuffle(display.slice()).slice(0, Math.min(targetCount, count))
    const targets = order.map((char) =>
    {
        const glyph = glyphs.find((item) => item.char === char)

        return { char, x: glyph.x, y: glyph.y }
    })

    const parts = []

    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" aria-hidden="true">`)

    // 干扰点（画在字后面）
    for(let i = 0; i < 18; i++)
    {
        const radius = round1(0.8 + randFloat() * 1.8)
        const alpha = round1(0.12 + randFloat() * 0.18)

        parts.push(`<circle cx="${randInt(6, width - 6)}" cy="${randInt(6, height - 6)}" r="${radius}" fill="rgba(255,255,255,${alpha})"/>`)
    }

    // 字：每个字一组 <g>，随机旋转 / 缩放 / 抖动
    const glyphMarkup = glyphs.map((glyph) =>
    {
        const color = pick(CLICK_COLORS)
        const angle = randInt(-20, 20)
        const scale = (37 + randInt(0, 8)) / 100
        const strokeWidth = round1(11.5 + randFloat() * 3)
        const jitter = 4.2
        const paths = STROKE_GLYPHS[glyph.char].map((stroke) =>
        {
            const points = stroke.map(([ px, py ]) => [
                round1(clamp(px + (randFloat() * 2 - 1) * jitter, 2, 98)),
                round1(clamp(py + (randFloat() * 2 - 1) * jitter, 2, 98))
            ])
            const d = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point[0]} ${point[1]}`).join(' ')

            return `<path d="${d}"/>`
        })

        return `<g transform="translate(${glyph.x} ${glyph.y}) rotate(${angle}) scale(${scale}) translate(-50 -50)" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${paths.join('')}</g>`
    })

    // 打乱绘制顺序，别让 DOM 顺序泄露信息
    parts.push(...shuffle(glyphMarkup))

    // 干扰线（压在字上面一点，增加机器识别难度）
    for(let i = 0; i < 3; i++)
    {
        const y1 = randInt(24, height - 24)
        const y2 = randInt(24, height - 24)
        const cy1 = randInt(10, height - 10)
        const cy2 = randInt(10, height - 10)
        const strokeWidth = round1(1 + randFloat() * 1.4)

        parts.push(`<path d="M -8 ${y1} C ${Math.round(width * 0.3)} ${cy1}, ${Math.round(width * 0.62)} ${cy2}, ${width + 8} ${y2}" fill="none" stroke="rgba(255,255,255,0.15)" stroke-width="${strokeWidth}"/>`)
    }

    parts.push('</svg>')

    return {
        public: {
            width,
            height,
            svg: parts.join(''),
            order,
            count: order.length
        },
        secret: {
            targets,
            width,
            height,
            hitRadius
        }
    }
}

function verifyClick(record, answer, config)
{
    const { targets, width, height, hitRadius } = record.secret
    const points = answer && Array.isArray(answer.points) ? answer.points : null

    if(!points || points.length !== targets.length)
        return false

    const times = []

    for(let i = 0; i < points.length; i++)
    {
        const point = points[i]

        // 坐标与时间必须是 JSON 数字，不接受 null / 字符串 / 数组这类模糊值
        if(!point || typeof point !== 'object' || Array.isArray(point))
            return false

        const { x, y, t } = point

        if(typeof x !== 'number' || typeof y !== 'number' || typeof t !== 'number')
            return false

        if(!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(t))
            return false

        if(x < 0 || x > width || y < 0 || y > height || t < 0)
            return false

        if(times.length && t < times[times.length - 1])
            return false

        times.push(t)

        const dx = x - targets[i].x
        const dy = y - targets[i].y

        if(dx * dx + dy * dy > hitRadius * hitRadius)
            return false
    }

    // 三个字瞬点完（几十毫秒）不像人：要求点击跨度不能太短
    if(times[times.length - 1] - times[0] < config.click.minClickSpreadMs)
        return false

    // 相邻点击的间隔不能完全一样（脚本常把时间写死成等差数列）
    if(times.length >= 3)
    {
        let uniform = true
        const firstGap = times[1] - times[0]

        for(let i = 2; i < times.length; i++)
        {
            const gap = times[i] - times[i - 1]

            if(Math.abs(gap - firstGap) >= 2)
            {
                uniform = false
                break
            }
        }

        if(uniform && firstGap > 0)
            return false
    }

    return true
}

// ———— 滑动拼图：纯 Node 栅格化 + PNG 编码 ————

const CRC_TABLE = new Uint32Array(256)

for(let n = 0; n < 256; n++)
{
    let c = n

    for(let k = 0; k < 8; k++)
        c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1

    CRC_TABLE[n] = c >>> 0
}

function crc32(buffer)
{
    let crc = 0xFFFFFFFF

    for(let i = 0; i < buffer.length; i++)
        crc = CRC_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8)

    return (crc ^ 0xFFFFFFFF) >>> 0
}

function pngChunk(type, data)
{
    const typeBuffer = Buffer.from(type, 'ascii')
    const lengthBuffer = Buffer.alloc(4)
    const crcBuffer = Buffer.alloc(4)

    lengthBuffer.writeUInt32BE(data.length, 0)
    crcBuffer.writeUInt32BE(crc32(Buffer.concat([ typeBuffer, data ])), 0)

    return Buffer.concat([ lengthBuffer, typeBuffer, data, crcBuffer ])
}

function encodePng(width, height, pixels)
{
    const signature = Buffer.from([ 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A ])
    const ihdr = Buffer.alloc(13)

    ihdr.writeUInt32BE(width, 0)
    ihdr.writeUInt32BE(height, 4)
    ihdr[8] = 8          // bit depth
    ihdr[9] = 6          // color type: RGBA
    ihdr[10] = 0         // compression
    ihdr[11] = 0         // filter
    ihdr[12] = 0         // interlace

    const stride = width * 4
    const raw = Buffer.alloc((stride + 1) * height)
    const source = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.length)

    for(let y = 0; y < height; y++)
    {
        raw[y * (stride + 1)] = 0 // filter type: none
        source.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
    }

    const idat = zlib.deflateSync(raw, { level: 6 })

    return Buffer.concat([
        signature,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0))
    ])
}

function pngDataUrl(width, height, pixels)
{
    return `data:image/png;base64,${encodePng(width, height, pixels).toString('base64')}`
}

function hslToRgb(hue, saturation, lightness)
{
    const h = ((hue % 360) + 360) % 360 / 360
    const s = clamp(saturation, 0, 1)
    const l = clamp(lightness, 0, 1)

    if(s === 0)
    {
        const gray = Math.round(l * 255)

        return [ gray, gray, gray ]
    }

    const q = l < 0.5 ? l * (1 + s) : l + s - l * s
    const p = 2 * l - q

    const channel = (t) =>
    {
        let value = t

        if(value < 0) value += 1
        if(value > 1) value -= 1
        if(value < 1 / 6) return Math.round((p + (q - p) * 6 * value) * 255)
        if(value < 1 / 2) return Math.round(q * 255)
        if(value < 2 / 3) return Math.round((p + (q - p) * (2 / 3 - value) * 6) * 255)

        return Math.round(p * 255)
    }

    return [ channel(h + 1 / 3), channel(h), channel(h - 1 / 3) ]
}

function blendPixel(pixels, index, color, alpha)
{
    if(alpha <= 0)
        return

    const inv = 1 - alpha

    pixels[index] = pixels[index] * inv + color[0] * alpha
    pixels[index + 1] = pixels[index + 1] * inv + color[1] * alpha
    pixels[index + 2] = pixels[index + 2] * inv + color[2] * alpha
}

function paintSoftCircle(pixels, width, height, centerX, centerY, radius, color, alpha, falloff)
{
    const x0 = Math.max(0, Math.floor(centerX - radius))
    const x1 = Math.min(width - 1, Math.ceil(centerX + radius))
    const y0 = Math.max(0, Math.floor(centerY - radius))
    const y1 = Math.min(height - 1, Math.ceil(centerY + radius))

    for(let y = y0; y <= y1; y++)
    {
        for(let x = x0; x <= x1; x++)
        {
            const dx = x - centerX
            const dy = y - centerY
            const distance = Math.sqrt(dx * dx + dy * dy) / radius

            if(distance >= 1)
                continue

            const strength = alpha * Math.pow(1 - distance, falloff)

            blendPixel(pixels, (y * width + x) * 4, color, strength)
        }
    }
}

// 画一张“抽象风景”当滑块背景：渐变天空 + 光斑 + 两座山 + 星点 + 斜线纹理
function paintSliderScene(pixels, width, height)
{
    const hue = randInt(0, 359)
    const hue2 = hue + randInt(40, 130)
    const top = hslToRgb(hue, 0.55, 0.26)
    const bottom = hslToRgb(hue2, 0.66, 0.55)

    // 对角线渐变
    const tilt = 0.12 + randFloat() * 0.2

    for(let y = 0; y < height; y++)
    {
        for(let x = 0; x < width; x++)
        {
            const t = (y / (height - 1)) * (1 - tilt) + (x / (width - 1)) * tilt
            const index = (y * width + x) * 4

            pixels[index] = top[0] + (bottom[0] - top[0]) * t
            pixels[index + 1] = top[1] + (bottom[1] - top[1]) * t
            pixels[index + 2] = top[2] + (bottom[2] - top[2]) * t
            pixels[index + 3] = 255
        }
    }

    // 日月 + 光晕
    const sunX = randInt(Math.round(width * 0.14), Math.round(width * 0.86))
    const sunY = randInt(Math.round(height * 0.12), Math.round(height * 0.42))
    const sunRadius = randInt(13, 22)
    const sunColor = hslToRgb((hue + 180 + randInt(-25, 25)) % 360, 0.85, 0.8)

    paintSoftCircle(pixels, width, height, sunX, sunY, sunRadius * 2.7, sunColor, 0.42, 2.2)
    paintSoftCircle(pixels, width, height, sunX, sunY, sunRadius, sunColor, 0.95, 0.35)

    // 星点
    for(let i = 0; i < 26; i++)
    {
        const x = randInt(2, width - 3)
        const y = randInt(2, Math.round(height * 0.56))
        const index = (y * width + x) * 4
        const alpha = 0.25 + randFloat() * 0.45

        blendPixel(pixels, index, [ 255, 255, 255 ], alpha)
    }

    // 斜线纹理
    for(let i = 0; i < 3; i++)
    {
        const startX = randInt(-30, width)
        const slope = 0.35 + randFloat() * 0.5
        const alpha = 0.06 + randFloat() * 0.06

        for(let x = Math.max(0, startX); x < width; x++)
        {
            for(let thickness = 0; thickness < 2; thickness++)
            {
                const y = Math.round((x - startX) * slope) + thickness

                if(y >= 0 && y < height)
                    blendPixel(pixels, (y * width + x) * 4, [ 255, 255, 255 ], alpha)
            }
        }
    }

    // 远近两座山
    const hills = [
        {
            base: height * (0.6 + randFloat() * 0.08),
            amp: randInt(8, 18),
            frequency: 0.7 + randFloat() * 1.1,
            phase: randFloat() * Math.PI * 2,
            color: hslToRgb(hue + 205, 0.5, 0.15),
            alpha: 0.78
        },
        {
            base: height * (0.76 + randFloat() * 0.07),
            amp: randInt(6, 14),
            frequency: 0.8 + randFloat() * 1.3,
            phase: randFloat() * Math.PI * 2,
            color: hslToRgb(hue + 235, 0.45, 0.09),
            alpha: 0.94
        }
    ]

    for(const hill of hills)
    {
        for(let x = 0; x < width; x++)
        {
            const wave = Math.sin((x / width) * Math.PI * 2 * hill.frequency + hill.phase)
            const startY = Math.max(0, Math.round(hill.base + wave * hill.amp))

            for(let y = startY; y < height; y++)
                blendPixel(pixels, (y * width + x) * 4, hill.color, hill.alpha)
        }
    }

    // 稀疏颗粒（只撒 90 个像素，不拖垮 PNG 压缩）
    for(let i = 0; i < 90; i++)
    {
        const index = (randInt(0, height - 1) * width + randInt(0, width - 1)) * 4
        const bright = randFloat() > 0.5

        blendPixel(pixels, index, bright ? [ 255, 255, 255 ] : [ 0, 0, 0 ], 0.08)
    }
}

// 拼图块形状：主体是正方形，右边凸一个圆钮，左边凹一个圆槽
function insidePiece(x, y, originX, originY, size, socketRadius, knobRadius)
{
    const midY = originY + size / 2

    const knobDx = x - (originX + size)
    const knobDy = y - midY

    if(knobDx * knobDx + knobDy * knobDy <= knobRadius * knobRadius)
        return true

    if(x < originX || x > originX + size || y < originY || y > originY + size)
        return false

    const socketDx = x - originX
    const socketDy = y - midY

    if(socketDx * socketDx + socketDy * socketDy <= socketRadius * socketRadius)
        return false

    return true
}

function isPieceEdge(x, y, originX, originY, size, socketRadius, knobRadius)
{
    return !insidePiece(x - 1, y, originX, originY, size, socketRadius, knobRadius)
        || !insidePiece(x + 1, y, originX, originY, size, socketRadius, knobRadius)
        || !insidePiece(x, y - 1, originX, originY, size, socketRadius, knobRadius)
        || !insidePiece(x, y + 1, originX, originY, size, socketRadius, knobRadius)
}

function buildSliderChallenge(config)
{
    const { width, height, pieceSize, tolerance, minDragMs, minSamples } = config.slider
    const socketRadius = Math.round(pieceSize * 0.2)
    const knobRadius = Math.round(pieceSize * 0.22)
    const maxX = width - (pieceSize + knobRadius) - 1
    const holeX = randInt(Math.max(60, Math.round(width * 0.28)), maxX - 12)
    const holeY = randInt(14, height - pieceSize - 14)

    const pixels = new Uint8ClampedArray(width * height * 4)

    paintSliderScene(pixels, width, height)

    const original = pixels.slice()

    // 在背景上挖出缺口：深色阴影 + 浅色描边
    const pieceX0 = Math.max(0, holeX - socketRadius - 2)
    const pieceX1 = Math.min(width - 1, holeX + pieceSize + knobRadius + 2)
    const pieceY0 = Math.max(0, holeY - 2)
    const pieceY1 = Math.min(height - 1, holeY + pieceSize + 2)

    for(let y = pieceY0; y <= pieceY1; y++)
    {
        for(let x = pieceX0; x <= pieceX1; x++)
        {
            if(!insidePiece(x, y, holeX, holeY, pieceSize, socketRadius, knobRadius))
                continue

            const index = (y * width + x) * 4

            if(isPieceEdge(x, y, holeX, holeY, pieceSize, socketRadius, knobRadius))
            {
                blendPixel(pixels, index, [ 255, 255, 255 ], 0.5)
            }
            else
            {
                pixels[index] = pixels[index] * 0.16 + 5
                pixels[index + 1] = pixels[index + 1] * 0.16 + 6
                pixels[index + 2] = pixels[index + 2] * 0.18 + 12
            }
        }
    }

    // 抠出拼图块（内容取原始背景，形状以外透明）
    const pieceWidth = pieceX1 - pieceX0 + 1
    const pieceHeight = pieceY1 - pieceY0 + 1
    const piecePixels = new Uint8ClampedArray(pieceWidth * pieceHeight * 4)

    for(let y = 0; y < pieceHeight; y++)
    {
        for(let x = 0; x < pieceWidth; x++)
        {
            const sourceX = pieceX0 + x
            const sourceY = pieceY0 + y

            if(!insidePiece(sourceX, sourceY, holeX, holeY, pieceSize, socketRadius, knobRadius))
                continue

            const sourceIndex = (sourceY * width + sourceX) * 4
            const targetIndex = (y * pieceWidth + x) * 4

            piecePixels[targetIndex] = original[sourceIndex]
            piecePixels[targetIndex + 1] = original[sourceIndex + 1]
            piecePixels[targetIndex + 2] = original[sourceIndex + 2]
            piecePixels[targetIndex + 3] = 255

            if(isPieceEdge(sourceX, sourceY, holeX, holeY, pieceSize, socketRadius, knobRadius))
                blendPixel(piecePixels, targetIndex, [ 255, 255, 255 ], 0.32)
        }
    }

    return {
        public: {
            width,
            height,
            background: pngDataUrl(width, height, pixels),
            piece: {
                image: pngDataUrl(pieceWidth, pieceHeight, piecePixels),
                width: pieceWidth,
                height: pieceHeight,
                padLeft: holeX - pieceX0,
                padTop: holeY - pieceY0
            },
            holeY,
            maxX
        },
        secret: {
            holeX,
            holeY,
            maxX,
            tolerance,
            minDragMs,
            minSamples
        }
    }
}

function checkSliderMoves(behavior, finalX, config)
{
    const raw = behavior && behavior.moves

    if(!Array.isArray(raw) || raw.length < config.slider.minSamples || raw.length > 2000)
        return false

    const samples = []

    for(const item of raw)
    {
        const t = Array.isArray(item) ? Number(item[0]) : Number(item && item.t)
        const x = Array.isArray(item) ? Number(item[1]) : Number(item && item.x)

        if(!Number.isFinite(t) || !Number.isFinite(x))
            return false

        samples.push({ t, x })
    }

    for(let i = 1; i < samples.length; i++)
    {
        if(samples[i].t < samples[i - 1].t)
            return false
    }

    const first = samples[0]
    const last = samples[samples.length - 1]
    const duration = last.t - first.t

    // 拖动太短（瞬移）或起点不在最左边：不像人拖的
    if(duration < config.slider.minDragMs)
        return false

    if(first.x < -1 || first.x > 30)
        return false

    if(Math.abs(last.x - finalX) > 5)
        return false

    // 至少经过 3 个不同位置，避免只发“起点 + 终点”凑数
    const distinct = new Set(samples.map((sample) => Math.round(sample.x / 2))).size

    if(distinct < 3)
        return false

    // 必须真的经过中间路段
    if(finalX > 40 && !samples.some((sample) => sample.x > 8 && sample.x < finalX - 8))
        return false

    // 人类拖动速度会有加减速；脚本用固定步长匀速插值出来的轨迹速度几乎不变
    // （键盘逐格移动天然匀速，不参与这项检查）
    if(samples.length >= 8 && behavior.interaction !== 'keyboard')
    {
        const speeds = []

        for(let i = 1; i < samples.length; i++)
        {
            const dt = samples[i].t - samples[i - 1].t
            const dx = Math.abs(samples[i].x - samples[i - 1].x)

            if(dt >= 4 && dx >= 0.5)
                speeds.push(dx / dt)
        }

        if(speeds.length >= 6)
        {
            const mean = speeds.reduce((sum, value) => sum + value, 0) / speeds.length
            const variance = speeds.reduce((sum, value) => sum + (value - mean) ** 2, 0) / speeds.length

            if(mean > 0 && Math.sqrt(variance) / mean < 0.03)
                return false
        }
    }

    return true
}

function verifySlider(record, answer, behavior, config)
{
    const x = Number(answer && answer.x)

    if(!Number.isFinite(x))
        return false

    if(Math.abs(x - record.secret.holeX) > record.secret.tolerance)
        return false

    return checkSliderMoves(behavior, x, config)
}

// ———— 工作量证明（PoW）————

function hasLeadingZeroBits(buffer, bits)
{
    if(bits <= 0)
        return true

    const fullBytes = Math.floor(bits / 8)
    const restBits = bits % 8

    for(let i = 0; i < fullBytes; i++)
    {
        if(buffer[i] !== 0)
            return false
    }

    if(restBits)
    {
        const mask = (0xFF << (8 - restBits)) & 0xFF

        if((buffer[fullBytes] & mask) !== 0)
            return false
    }

    return true
}

function powDigest(challenge, nonce)
{
    return crypto.createHash('sha256').update(`${challenge}:${nonce}`).digest()
}

function buildPowChallenge(config)
{
    const challenge = crypto.randomBytes(16).toString('hex')
    const difficulty = Math.max(0, Math.min(32, Math.floor(config.pow.difficulty)))

    return {
        public: {
            challenge,
            difficulty
        },
        secret: {
            challenge,
            difficulty
        }
    }
}

function verifyPow(record, answer)
{
    const raw = answer && answer.nonce
    const nonce = typeof raw === 'string' ? raw : (typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : '')

    if(!nonce || nonce.length > 64)
        return false

    return hasLeadingZeroBits(powDigest(record.secret.challenge, nonce), record.secret.difficulty)
}

// 只为测试模式服务：找一枚能通过当前难度的 nonce
function findPowNonce(challenge, difficulty)
{
    for(let nonce = 0; nonce < 50000000; nonce++)
    {
        if(hasLeadingZeroBits(powDigest(challenge, nonce), difficulty))
            return String(nonce)
    }

    return ''
}

// ———— 图形找同（shape）————
//
// 示例和候选都是随机旋转 / 缩放 / 抖动过的多边形（服务端生成 SVG <path>），
// 正确项与干扰项用不同的模板，轮廓相近但能认出来；正确答案（下标）只在服务端内存里。

const SHAPE_TEMPLATES = {
    star5: [ [ 50, 4 ], [ 61, 36 ], [ 95, 37 ], [ 68, 57 ], [ 78, 92 ], [ 50, 72 ], [ 22, 92 ], [ 32, 57 ], [ 5, 37 ], [ 39, 36 ] ],
    star4: [ [ 50, 4 ], [ 62, 38 ], [ 96, 50 ], [ 62, 62 ], [ 50, 96 ], [ 38, 62 ], [ 4, 50 ], [ 38, 38 ] ],
    heart: [ [ 50, 90 ], [ 16, 58 ], [ 8, 36 ], [ 20, 14 ], [ 38, 12 ], [ 50, 28 ], [ 62, 12 ], [ 80, 14 ], [ 92, 36 ], [ 84, 58 ] ],
    diamond: [ [ 50, 4 ], [ 88, 50 ], [ 50, 96 ], [ 12, 50 ] ],
    triangle: [ [ 50, 6 ], [ 94, 90 ], [ 6, 90 ] ],
    pentagon: [ [ 50, 4 ], [ 94, 37 ], [ 77, 94 ], [ 23, 94 ], [ 6, 37 ] ],
    hexagon: [ [ 25, 8 ], [ 75, 8 ], [ 96, 50 ], [ 75, 92 ], [ 25, 92 ], [ 4, 50 ] ],
    cross: [ [ 36, 6 ], [ 64, 6 ], [ 64, 36 ], [ 94, 36 ], [ 94, 64 ], [ 64, 64 ], [ 64, 94 ], [ 36, 94 ], [ 36, 64 ], [ 6, 64 ], [ 6, 36 ], [ 36, 36 ] ],
    arrow: [ [ 48, 8 ], [ 92, 50 ], [ 48, 92 ], [ 48, 64 ], [ 8, 64 ], [ 8, 36 ], [ 48, 36 ] ],
    moon: [ [ 64, 4 ], [ 34, 10 ], [ 12, 34 ], [ 10, 60 ], [ 28, 84 ], [ 56, 94 ], [ 38, 72 ], [ 34, 48 ], [ 46, 24 ] ]
}

// 在部分边上插一个略偏移的中间点：顶点数量随机，但轮廓不变，脚本没法靠顶点数 / 坐标比对
function noisyOutline(template)
{
    const points = []

    for(let i = 0; i < template.length; i++)
    {
        const [ x1, y1 ] = template[i]
        const [ x2, y2 ] = template[(i + 1) % template.length]

        points.push([ x1, y1 ])

        if(i % 2 === 0)
        {
            const dx = x2 - x1
            const dy = y2 - y1
            const length = Math.hypot(dx, dy) || 1
            const along = 0.35 + randFloat() * 0.3
            const offset = (randFloat() * 2 - 1) * Math.min(5, length * 0.12)

            points.push([ x1 + dx * along + (-dy / length) * offset, y1 + dy * along + (dx / length) * offset ])
        }
    }

    return points
}

function shapeSvg(template, config)
{
    const { width, height } = config.shape
    const angle = randInt(0, 360)
    const scale = round1(0.62 + randFloat() * 0.24)
    const skew = randInt(-6, 6)
    const strokeWidth = round1(6 + randFloat() * 2.4)
    const color = pick(CLICK_COLORS)
    const jitter = 1.6
    const outline = noisyOutline(template).map(([ px, py ]) => [
        round1(clamp(px + (randFloat() * 2 - 1) * jitter, 2, 98)),
        round1(clamp(py + (randFloat() * 2 - 1) * jitter, 2, 98))
    ])
    const d = `${outline.map((point, index) => `${index === 0 ? 'M' : 'L'}${point[0]} ${point[1]}`).join(' ')} Z`

    return [
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" aria-hidden="true">`,
        `<g transform="translate(${width / 2} ${height / 2}) rotate(${angle}) skewX(${skew}) scale(${scale}) translate(-50 -50)">`,
        `<path d="${d}" fill="rgba(255,255,255,0.05)" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/>`,
        '</g></svg>'
    ].join('')
}

function buildShapeChallenge(config)
{
    const { width, height } = config.shape
    const names = Object.keys(SHAPE_TEMPLATES)
    const count = clamp(Math.floor(Number(config.shape.optionCount) || 5), 3, names.length - 1)
    const targetName = pick(names)
    const decoys = shuffle(names.filter((name) => name !== targetName)).slice(0, count - 1)
    const entries = shuffle([ targetName, ...decoys ])

    return {
        public: {
            width,
            height,
            target: shapeSvg(SHAPE_TEMPLATES[targetName], config),
            options: entries.map((name) => shapeSvg(SHAPE_TEMPLATES[name], config))
        },
        secret: {
            answerIndex: entries.indexOf(targetName),
            optionCount: entries.length
        }
    }
}

function verifyShape(record, answer)
{
    if(!answer || typeof answer.index !== 'number' || !Number.isInteger(answer.index))
        return false

    return answer.index === record.secret.answerIndex
}

// ———— 轨迹描线（trace）————

function polylineLength(points)
{
    let length = 0

    for(let i = 1; i < points.length; i++)
        length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)

    return length
}

// 点到线段的距离，以及投影落在段上的位置（0~1）
function pointSegmentDistance(px, py, ax, ay, bx, by)
{
    const dx = bx - ax
    const dy = by - ay
    const lengthSquared = dx * dx + dy * dy
    const t = lengthSquared > 0 ? clamp(((px - ax) * dx + (py - ay) * dy) / lengthSquared, 0, 1) : 0

    return {
        distance: Math.hypot(px - (ax + dx * t), py - (ay + dy * t)),
        t
    }
}

function buildTraceChallenge(config)
{
    const { width, height, corridor, minSamples, minDragMs, startRadius, endRadius } = config.trace
    const forward = crypto.randomInt(0, 2) === 0
    const margin = 46
    const startX = forward ? randInt(margin, margin + 30) : width - randInt(margin, margin + 30)
    const endX = forward ? width - randInt(margin, margin + 30) : randInt(margin, margin + 30)
    const steps = 64
    let points = []
    let length = 0

    // 试几次：保证曲线离「起点到终点的直线」足够远，太直的线谁都能画
    for(let attempt = 0; attempt < 10; attempt++)
    {
        const startY = randInt(margin, height - margin)
        const endY = randInt(margin, height - margin)
        const control1X = startX + (endX - startX) * (0.24 + randFloat() * 0.12)
        const control1Y = clamp(startY + (crypto.randomInt(0, 2) === 0 ? 1 : -1) * randInt(38, 62), 22, height - 22)
        const control2X = startX + (endX - startX) * (0.64 + randFloat() * 0.12)
        const control2Y = clamp(endY - (crypto.randomInt(0, 2) === 0 ? 1 : -1) * randInt(38, 62), 22, height - 22)
        const candidate = []

        for(let i = 0; i <= steps; i++)
        {
            const t = i / steps
            const u = 1 - t
            const x = u * u * u * startX + 3 * u * u * t * control1X + 3 * u * t * t * control2X + t * t * t * endX
            const y = u * u * u * startY + 3 * u * u * t * control1Y + 3 * u * t * t * control2Y + t * t * t * endY

            candidate.push({ x: round1(x), y: round1(y) })
        }

        const chord = Math.hypot(endX - startX, endY - startY) || 1
        let maxDeviation = 0

        for(const point of candidate)
        {
            const deviation = Math.abs((endX - startX) * (startY - point.y) - (startX - point.x) * (endY - startY)) / chord

            maxDeviation = Math.max(maxDeviation, deviation)
        }

        if(maxDeviation >= 26)
        {
            points = candidate
            length = polylineLength(points)
            break
        }
    }

    // 极小概率兜底：上面没找到合适的就固定一条 S 形曲线
    if(!points.length)
    {
        for(let i = 0; i <= steps; i++)
        {
            const t = i / steps

            points.push({
                x: round1(startX + (endX - startX) * t),
                y: round1(height / 2 + Math.sin(t * Math.PI * 2) * 40)
            })
        }

        length = polylineLength(points)
    }

    const start = points[0]
    const end = points[points.length - 1]
    const d = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x} ${point.y}`).join(' ')
    const svg = [
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" aria-hidden="true">`,
        `<path d="${d}" fill="none" stroke="rgba(255,255,255,0.4)" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="0.5 10"/>`,
        `<circle cx="${start.x}" cy="${start.y}" r="10" fill="rgba(213,255,149,0.92)" stroke="rgba(16,28,16,0.55)" stroke-width="2"/>`,
        `<circle cx="${end.x}" cy="${end.y}" r="10" fill="none" stroke="rgba(255,206,202,0.95)" stroke-width="4"/>`,
        `<circle cx="${end.x}" cy="${end.y}" r="3" fill="rgba(255,206,202,0.95)"/>`,
        '</svg>'
    ].join('')

    return {
        public: {
            width,
            height,
            svg,
            start,
            end
        },
        secret: {
            width,
            height,
            points,
            length,
            corridor,
            minSamples,
            minDragMs,
            startRadius,
            endRadius
        }
    }
}

function verifyTrace(record, answer, behavior)
{
    const secret = record.secret
    const raw = behavior && behavior.trace

    if(!Array.isArray(raw) || raw.length < secret.minSamples || raw.length > 4000)
        return false

    const samples = []

    for(const item of raw)
    {
        const t = Array.isArray(item) ? Number(item[0]) : Number(item && item.t)
        const x = Array.isArray(item) ? Number(item[1]) : Number(item && item.x)
        const y = Array.isArray(item) ? Number(item[2]) : Number(item && item.y)

        if(!Number.isFinite(t) || !Number.isFinite(x) || !Number.isFinite(y))
            return false

        if(t < 0 || x < -10 || x > secret.width + 10 || y < -10 || y > secret.height + 10)
            return false

        samples.push({ t, x, y })
    }

    for(let i = 1; i < samples.length; i++)
    {
        if(samples[i].t < samples[i - 1].t)
            return false
    }

    const first = samples[0]
    const last = samples[samples.length - 1]

    // 太短（瞬移 / 刚按下就松开）
    if(last.t - first.t < secret.minDragMs)
        return false

    // 起点、终点要贴着路径两端
    const start = secret.points[0]
    const end = secret.points[secret.points.length - 1]

    if(Math.hypot(first.x - start.x, first.y - start.y) > secret.startRadius)
        return false

    if(Math.hypot(last.x - end.x, last.y - end.y) > secret.endRadius)
        return false

    // 逐点算离路径最近的距离，同时看走到了路径的哪一段
    const totalSegments = secret.points.length - 1
    const bucketCount = 8
    const buckets = new Set()
    let bad = 0
    let maxDistance = 0
    let furthest = 0
    let travelled = 0

    for(let i = 0; i < samples.length; i++)
    {
        const sample = samples[i]
        let best = Infinity
        let bestProgress = 0

        for(let seg = 0; seg < totalSegments; seg++)
        {
            const a = secret.points[seg]
            const b = secret.points[seg + 1]
            const hit = pointSegmentDistance(sample.x, sample.y, a.x, a.y, b.x, b.y)

            if(hit.distance < best)
            {
                best = hit.distance
                bestProgress = (seg + hit.t) / totalSegments
            }
        }

        if(best > secret.corridor)
            bad += 1

        maxDistance = Math.max(maxDistance, best)
        furthest = Math.max(furthest, bestProgress)
        buckets.add(Math.min(bucketCount - 1, Math.floor(bestProgress * bucketCount)))

        if(i > 0)
            travelled += Math.hypot(sample.x - samples[i - 1].x, sample.y - samples[i - 1].y)
    }

    // 大部分采样点要在“走廊”里，且不能偏得太离谱
    if(bad / samples.length > 0.12)
        return false

    if(maxDistance > secret.corridor * 2.4)
        return false

    // 要描到头，并且中间 8 段至少走到 6 段（挡住“起点 + 终点”瞬移）
    if(furthest < 0.92 || buckets.size < 6)
        return false

    // 走过的总路程不能比路径本身短太多（不能靠两头点一下糊弄）
    if(travelled < secret.length * 0.64)
        return false

    // 匀速直线插值的轨迹太“完美”，不像手指 / 鼠标描出来的
    const speeds = []

    for(let i = 1; i < samples.length; i++)
    {
        const dt = samples[i].t - samples[i - 1].t
        const distance = Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y)

        if(dt >= 4 && distance >= 1)
            speeds.push(distance / dt)
    }

    if(speeds.length >= 12)
    {
        const mean = speeds.reduce((sum, value) => sum + value, 0) / speeds.length
        const variance = speeds.reduce((sum, value) => sum + (value - mean) ** 2, 0) / speeds.length

        if(mean > 0 && Math.sqrt(variance) / mean < 0.03)
            return false
    }

    return true
}

// ———— 旋转摆正（rotate）————
//
// 服务端实时栅格化一张「天空 + 太阳 + 云 + 山 + 向上箭头」的圆形 PNG，按随机角度（顺时针）
// 转歪后下发；用户按住图片拖动旋转，把图案摆正后松开。正确角度只在服务端内存里，
// 判分同时看角度误差和旋转轨迹（与 slider 类似，也支持键盘方向键操作）。

function rotateNormalizeDeg(value)
{
    const mod = value % 360

    return mod < 0 ? mod + 360 : mod
}

function rotateAngleDistance(a, b)
{
    const diff = Math.abs(rotateNormalizeDeg(a) - rotateNormalizeDeg(b))

    return diff > 180 ? 360 - diff : diff
}

// 归一化坐标（0~100）里判断点是不是落在“向上箭头”里，pad 用来画描边
function insideUpArrow(nx, ny, pad)
{
    const headBottom = 48

    if(ny >= 14 - pad && ny <= headBottom)
    {
        const half = Math.max(0, (ny - 14) / 34) * 24 + pad

        return Math.abs(nx - 50) <= half
    }

    if(ny > headBottom && ny <= 86 + pad)
        return Math.abs(nx - 50) <= 9 + pad

    return false
}

function paintRotateScene(pixels, size)
{
    const hue = randInt(0, 359)
    const hue2 = hue + randInt(30, 110)
    const skyTop = hslToRgb(hue, 0.6, 0.2)
    const skyHorizon = hslToRgb(hue2, 0.72, 0.64)

    // 天空：从深到亮的竖向渐变（越往下越亮，配合底部山丘形成明确的“下”）
    for(let y = 0; y < size; y++)
    {
        const t = y / (size - 1)
        const row = [
            skyTop[0] + (skyHorizon[0] - skyTop[0]) * t,
            skyTop[1] + (skyHorizon[1] - skyTop[1]) * t,
            skyTop[2] + (skyHorizon[2] - skyTop[2]) * t
        ]
        const start = y * size * 4

        for(let x = 0; x < size; x++)
        {
            const index = start + x * 4

            pixels[index] = row[0]
            pixels[index + 1] = row[1]
            pixels[index + 2] = row[2]
            pixels[index + 3] = 255
        }
    }

    // 太阳 + 光晕（画在上半区）
    const sunX = randInt(Math.round(size * 0.24), Math.round(size * 0.76))
    const sunY = randInt(Math.round(size * 0.14), Math.round(size * 0.3))
    const sunRadius = Math.max(8, Math.round(size * 0.075)) + randInt(0, 3)
    const sunColor = hslToRgb((hue + 180 + randInt(-30, 30)) % 360, 0.9, 0.82)

    paintSoftCircle(pixels, size, size, sunX, sunY, sunRadius * 2.8, sunColor, 0.4, 2.2)
    paintSoftCircle(pixels, size, size, sunX, sunY, sunRadius, sunColor, 0.95, 0.35)

    // 几朵云（软白圆斑）
    for(let i = 0; i < 3; i++)
    {
        const cloudX = randInt(Math.round(size * 0.16), Math.round(size * 0.84))
        const cloudY = randInt(Math.round(size * 0.12), Math.round(size * 0.42))
        const cloudRadius = Math.round(size * (0.05 + randFloat() * 0.035))

        paintSoftCircle(pixels, size, size, cloudX - cloudRadius, cloudY, cloudRadius, [ 255, 255, 255 ], 0.42, 1.5)
        paintSoftCircle(pixels, size, size, cloudX + cloudRadius, cloudY, cloudRadius, [ 255, 255, 255 ], 0.42, 1.5)
        paintSoftCircle(pixels, size, size, cloudX, cloudY - cloudRadius * 0.45, cloudRadius * 1.15, [ 255, 255, 255 ], 0.5, 1.5)
    }

    // 远近两座山（在底部）
    const hills = [
        {
            base: size * (0.68 + randFloat() * 0.04),
            amp: size * (0.045 + randFloat() * 0.03),
            frequency: 0.9 + randFloat() * 0.9,
            phase: randFloat() * Math.PI * 2,
            color: hslToRgb(hue + 205, 0.5, 0.2),
            alpha: 0.86
        },
        {
            base: size * (0.8 + randFloat() * 0.04),
            amp: size * (0.035 + randFloat() * 0.025),
            frequency: 1.1 + randFloat() * 1.1,
            phase: randFloat() * Math.PI * 2,
            color: hslToRgb(hue + 230, 0.45, 0.11),
            alpha: 0.96
        }
    ]

    for(const hill of hills)
    {
        for(let x = 0; x < size; x++)
        {
            const wave = Math.sin((x / size) * Math.PI * 2 * hill.frequency + hill.phase)
            const startY = Math.max(0, Math.round(hill.base + wave * hill.amp))

            for(let y = startY; y < size; y++)
                blendPixel(pixels, (y * size + x) * 4, hill.color, hill.alpha)
        }
    }

    // 醒目的向上箭头（居中）：给用户一个一眼能认出的“上”
    const arrowInner = [ 255, 246, 214 ]
    const arrowBorder = [ 22, 20, 34 ]

    for(let y = 0; y < size; y++)
    {
        const ny = ((y + 0.5) / size) * 100

        for(let x = 0; x < size; x++)
        {
            const nx = ((x + 0.5) / size) * 100
            const index = (y * size + x) * 4

            if(insideUpArrow(nx, ny, 0))
                blendPixel(pixels, index, arrowInner, 0.96)
            else if(insideUpArrow(nx, ny, 3.2))
                blendPixel(pixels, index, arrowBorder, 0.78)
        }
    }
}

// 把画面顺时针旋转 degrees 度，圆形裁切（圆外透明），最近邻采样
function rotateScenePixels(source, size, degrees)
{
    const output = new Uint8ClampedArray(size * size * 4)
    const radians = degrees * Math.PI / 180
    const cos = Math.cos(radians)
    const sin = Math.sin(radians)
    const center = size / 2
    const radiusSquared = (size / 2 - 1.5) ** 2

    for(let y = 0; y < size; y++)
    {
        for(let x = 0; x < size; x++)
        {
            const dx = x + 0.5 - center
            const dy = y + 0.5 - center

            if(dx * dx + dy * dy > radiusSquared)
                continue

            const sx = Math.floor(center + dx * cos + dy * sin)
            const sy = Math.floor(center - dx * sin + dy * cos)

            if(sx < 0 || sx >= size || sy < 0 || sy >= size)
                continue

            const from = (sy * size + sx) * 4
            const to = (y * size + x) * 4

            output[to] = source[from]
            output[to + 1] = source[from + 1]
            output[to + 2] = source[from + 2]
            output[to + 3] = 255
        }
    }

    return output
}

function buildRotateChallenge(config)
{
    const { size, toleranceDeg, minDragMs, minSamples } = config.rotate
    const minRotateDeg = clamp(Math.floor(Number(config.rotate.minRotateDeg) || 45), 15, 170)
    const scene = new Uint8ClampedArray(size * size * 4)

    paintRotateScene(scene, size)

    // 转歪多少度（顺时针）：保证用户至少要转回 minRotateDeg 才能摆正
    const angle = randInt(minRotateDeg, 360 - minRotateDeg)
    const pixels = rotateScenePixels(scene, size, angle)

    return {
        public: {
            width: size,
            height: size,
            image: pngDataUrl(size, size, pixels)
        },
        secret: {
            angle,
            toleranceDeg,
            minDragMs,
            minSamples
        }
    }
}

function checkRotateMoves(behavior, finalAngle, config)
{
    const raw = behavior && behavior.rotate
    const minDragMs = Math.max(0, Number(config.rotate.minDragMs) || 0)
    const minSamples = Math.max(2, Math.floor(Number(config.rotate.minSamples) || 6))

    if(!Array.isArray(raw) || raw.length < minSamples || raw.length > 2000)
        return false

    const samples = []

    for(const item of raw)
    {
        const t = Array.isArray(item) ? Number(item[0]) : Number(item && item.t)
        const deg = Array.isArray(item) ? Number(item[1]) : Number(item && (item.deg ?? item.angle))

        if(!Number.isFinite(t) || !Number.isFinite(deg))
            return false

        samples.push({ t, deg })
    }

    for(let i = 1; i < samples.length; i++)
    {
        if(samples[i].t < samples[i - 1].t)
            return false
    }

    const first = samples[0]
    const last = samples[samples.length - 1]

    // 转得太快（瞬移）或起点不在 0° 附近
    if(last.t - first.t < minDragMs)
        return false

    if(Math.abs(first.deg) > 10)
        return false

    // 最后一个采样点要和交卷的角度一致
    if(rotateAngleDistance(last.deg, finalAngle) > 3)
        return false

    // 至少经过 4 个不同角度（挡住起点 + 终点凑数）
    const distinct = new Set(samples.map((sample) => Math.round(sample.deg / 2))).size

    if(distinct < 4)
        return false

    // 至少要转过一段明显的角度
    let travelled = 0

    for(let i = 1; i < samples.length; i++)
        travelled += Math.abs(samples[i].deg - samples[i - 1].deg)

    if(travelled < 12)
        return false

    // 必须经过中间角度（不能只点一下两头糊弄）
    const net = Math.abs(last.deg - first.deg)

    if(net > 20 && !samples.some((sample) =>
    {
        const gap = Math.abs(sample.deg - first.deg)

        return gap > net * 0.15 && gap < net * 0.85
    }))
        return false

    // 匀速旋转的脚本轨迹拒掉；键盘方向键逐格旋转豁免
    if(samples.length >= 8 && behavior.interaction !== 'keyboard')
    {
        const speeds = []

        for(let i = 1; i < samples.length; i++)
        {
            const dt = samples[i].t - samples[i - 1].t
            const delta = Math.abs(samples[i].deg - samples[i - 1].deg)

            if(dt >= 4 && delta >= 0.5)
                speeds.push(delta / dt)
        }

        if(speeds.length >= 6)
        {
            const mean = speeds.reduce((sum, value) => sum + value, 0) / speeds.length
            const variance = speeds.reduce((sum, value) => sum + (value - mean) ** 2, 0) / speeds.length

            if(mean > 0 && Math.sqrt(variance) / mean < 0.03)
                return false
        }
    }

    return true
}

function verifyRotate(record, answer, behavior, config)
{
    const x = Number(answer && answer.angle)

    if(!Number.isFinite(x))
        return false

    const angle = rotateNormalizeDeg(x)
    const expected = rotateNormalizeDeg(360 - record.secret.angle)

    if(rotateAngleDistance(angle, expected) > record.secret.toleranceDeg)
        return false

    return checkRotateMoves(behavior, angle, config)
}

// ———— 字符输入（input）————
//
// 服务端用 5×7 点阵字库把「数字 + 大写 + 小写」随机字符栅格化成一张带干扰的 PNG 图片，
// 用户看着图片把字符敲进输入框提交。字符文本只存在服务端内存里（图片上没有 DOM 文本）；
// 判分同时看文本是否一致（区分大小写）和打字轨迹（逐键输入、退格还原、时长、节奏变化）。

const INPUT_GLYPH_5X7 = {
    '0': [ '01110', '10001', '10011', '10101', '11001', '10001', '01110' ],
    '1': [ '00100', '01100', '00100', '00100', '00100', '00100', '01110' ],
    '2': [ '01110', '10001', '00001', '00010', '00100', '01000', '11111' ],
    '3': [ '11111', '00010', '00100', '00010', '00001', '10001', '01110' ],
    '4': [ '00010', '00110', '01010', '10010', '11111', '00010', '00010' ],
    '5': [ '11111', '10000', '11110', '00001', '00001', '10001', '01110' ],
    '6': [ '00110', '01000', '10000', '11110', '10001', '10001', '01110' ],
    '7': [ '11111', '00001', '00010', '00100', '01000', '01000', '01000' ],
    '8': [ '01110', '10001', '10001', '01110', '10001', '10001', '01110' ],
    '9': [ '01110', '10001', '10001', '01111', '00001', '00010', '01100' ],
    'A': [ '01110', '10001', '10001', '11111', '10001', '10001', '10001' ],
    'B': [ '11110', '10001', '10001', '11110', '10001', '10001', '11110' ],
    'C': [ '01110', '10001', '10000', '10000', '10000', '10001', '01110' ],
    'D': [ '11110', '10001', '10001', '10001', '10001', '10001', '11110' ],
    'E': [ '11111', '10000', '10000', '11110', '10000', '10000', '11111' ],
    'F': [ '11111', '10000', '10000', '11110', '10000', '10000', '10000' ],
    'G': [ '01110', '10001', '10000', '10111', '10001', '10001', '01111' ],
    'H': [ '10001', '10001', '10001', '11111', '10001', '10001', '10001' ],
    'I': [ '01110', '00100', '00100', '00100', '00100', '00100', '01110' ],
    'J': [ '00111', '00010', '00010', '00010', '00010', '10010', '01100' ],
    'K': [ '10001', '10010', '10100', '11000', '10100', '10010', '10001' ],
    'L': [ '10000', '10000', '10000', '10000', '10000', '10000', '11111' ],
    'M': [ '10001', '11011', '10101', '10101', '10001', '10001', '10001' ],
    'N': [ '10001', '10001', '11001', '10101', '10011', '10001', '10001' ],
    'O': [ '01110', '10001', '10001', '10001', '10001', '10001', '01110' ],
    'P': [ '11110', '10001', '10001', '11110', '10000', '10000', '10000' ],
    'Q': [ '01110', '10001', '10001', '10001', '10101', '10010', '01101' ],
    'R': [ '11110', '10001', '10001', '11110', '10100', '10010', '10001' ],
    'S': [ '01111', '10000', '10000', '01110', '00001', '00001', '11110' ],
    'T': [ '11111', '00100', '00100', '00100', '00100', '00100', '00100' ],
    'U': [ '10001', '10001', '10001', '10001', '10001', '10001', '01110' ],
    'V': [ '10001', '10001', '10001', '10001', '10001', '01010', '00100' ],
    'W': [ '10001', '10001', '10001', '10101', '10101', '10101', '01010' ],
    'X': [ '10001', '10001', '01010', '00100', '01010', '10001', '10001' ],
    'Y': [ '10001', '10001', '01010', '00100', '00100', '00100', '00100' ],
    'Z': [ '11111', '00001', '00010', '00100', '01000', '10000', '11111' ],
    'a': [ '00000', '00000', '01110', '00001', '01111', '10001', '01111' ],
    'b': [ '10000', '10000', '11110', '10001', '10001', '10001', '11110' ],
    'c': [ '00000', '00000', '01110', '10000', '10000', '10001', '01110' ],
    'd': [ '00001', '00001', '01111', '10001', '10001', '10001', '01111' ],
    'e': [ '00000', '00000', '01110', '10001', '11111', '10000', '01110' ],
    'f': [ '00110', '01001', '01000', '11100', '01000', '01000', '01000' ],
    'g': [ '00000', '00000', '01111', '10001', '01111', '00001', '01110' ],
    'h': [ '10000', '10000', '11110', '10001', '10001', '10001', '10001' ],
    'i': [ '00100', '00000', '01100', '00100', '00100', '00100', '01110' ],
    'j': [ '00010', '00000', '00110', '00010', '00010', '10010', '01100' ],
    'k': [ '10000', '10000', '10010', '10100', '11000', '10100', '10010' ],
    'l': [ '01100', '00100', '00100', '00100', '00100', '00100', '01110' ],
    'm': [ '00000', '00000', '11010', '10101', '10101', '10101', '10101' ],
    'n': [ '00000', '00000', '10110', '11001', '10001', '10001', '10001' ],
    'o': [ '00000', '00000', '01110', '10001', '10001', '10001', '01110' ],
    'p': [ '00000', '00000', '11110', '10001', '10001', '11110', '10000' ],
    'q': [ '00000', '00000', '01111', '10001', '10001', '01111', '00001' ],
    'r': [ '00000', '00000', '10110', '11001', '10000', '10000', '10000' ],
    's': [ '00000', '00000', '01110', '10000', '01110', '00001', '11110' ],
    't': [ '01000', '01000', '11100', '01000', '01000', '01001', '00110' ],
    'u': [ '00000', '00000', '10001', '10001', '10001', '10011', '01101' ],
    'v': [ '00000', '00000', '10001', '10001', '10001', '01010', '00100' ],
    'w': [ '00000', '00000', '10001', '10001', '10101', '10101', '01010' ],
    'x': [ '00000', '00000', '10001', '01010', '00100', '01010', '10001' ],
    'y': [ '00000', '00000', '10001', '10001', '10001', '01111', '00001' ],
    'z': [ '00000', '00000', '11111', '00010', '00100', '01000', '11111' ]
}

// 出题字符池：避开 5×7 点阵加随机旋转 / 干扰后容易看混的字符（0 / O、1 / I / l、8 / B、c / o），
// 免得用户照着图输入却被判错；字库本身仍保留完整的 62 个字符供测试与其他用途使用
const INPUT_DIGITS = '2345679'
const INPUT_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const INPUT_LOWER = 'abcdefghijkmnpqrstuvwxyz'
const INPUT_ALL = INPUT_DIGITS + INPUT_UPPER + INPUT_LOWER

function paintInputScene(pixels, width, height, text)
{
    const hue = randInt(0, 359)
    const bgTop = hslToRgb(hue, 0.3, 0.93)
    const bgBottom = hslToRgb((hue + 45) % 360, 0.36, 0.85)

    // 浅色渐变底
    for(let y = 0; y < height; y++)
    {
        const t = y / (height - 1)
        const row = [
            bgTop[0] + (bgBottom[0] - bgTop[0]) * t,
            bgTop[1] + (bgBottom[1] - bgTop[1]) * t,
            bgTop[2] + (bgBottom[2] - bgTop[2]) * t
        ]
        const start = y * width * 4

        for(let x = 0; x < width; x++)
        {
            const index = start + x * 4

            pixels[index] = row[0]
            pixels[index + 1] = row[1]
            pixels[index + 2] = row[2]
            pixels[index + 3] = 255
        }
    }

    // 波浪干扰线
    for(let i = 0; i < 3; i++)
    {
        const amplitude = 3 + randFloat() * 7
        const frequency = 0.02 + randFloat() * 0.03
        const phase = randFloat() * Math.PI * 2
        const baseY = height * (0.2 + randFloat() * 0.6)
        const color = hslToRgb((hue + randInt(120, 240)) % 360, 0.55, 0.42)

        for(let x = 0; x < width; x++)
        {
            const y = Math.round(baseY + Math.sin(x * frequency + phase) * amplitude)

            if(y >= 0 && y < height)
                blendPixel(pixels, (y * width + x) * 4, color, 0.32)
        }
    }

    // 噪点
    for(let i = 0; i < 110; i++)
    {
        const index = (randInt(0, height - 1) * width + randInt(0, width - 1)) * 4
        const bright = randFloat() > 0.5

        blendPixel(pixels, index, bright ? [ 255, 255, 255 ] : [ 0, 0, 0 ], 0.13)
    }

    // 逐字符绘制：每个点画成 dot×dot 的方块，整字随机小角度旋转 + 上下左右抖动
    const count = text.length
    const cell = width / count
    const dot = 5
    const glyphWidth = 5 * dot
    const glyphHeight = 7 * dot
    const halfW = glyphWidth / 2
    const halfH = glyphHeight / 2
    const reach = Math.ceil(Math.hypot(halfW, halfH)) + 2

    for(let i = 0; i < count; i++)
    {
        const glyph = INPUT_GLYPH_5X7[text[i]]

        if(!glyph)
            continue

        const color = hslToRgb((hue + randInt(110, 250)) % 360, 0.62, 0.24)
        const cx = cell * i + cell / 2 + randInt(-3, 3)
        const cy = height / 2 + randInt(-5, 5)
        const radians = randInt(-13, 13) * Math.PI / 180
        const cos = Math.cos(radians)
        const sin = Math.sin(radians)

        for(let y = Math.max(0, Math.floor(cy - reach)); y <= Math.min(height - 1, Math.ceil(cy + reach)); y++)
        {
            for(let x = Math.max(0, Math.floor(cx - reach)); x <= Math.min(width - 1, Math.ceil(cx + reach)); x++)
            {
                // 屏幕坐标反向旋转到字形空间，落在点阵 '1' 格子里就上色
                const dx = x + 0.5 - cx
                const dy = y + 0.5 - cy
                const ux = dx * cos + dy * sin + halfW
                const uy = -dx * sin + dy * cos + halfH

                if(ux < 0 || uy < 0 || ux >= glyphWidth || uy >= glyphHeight)
                    continue

                const col = Math.floor(ux / dot)
                const row = Math.floor(uy / dot)

                if(glyph[row][col] !== '1')
                    continue

                blendPixel(pixels, (y * width + x) * 4, color, 0.94)
            }
        }
    }
}

function buildInputChallenge(config)
{
    const { width, height, length, maxLength, minTypeMs } = config.input
    const maxCount = clamp(Math.floor(Number(maxLength) || 6), 3, 8)
    const count = clamp(Math.floor(Number(length) || 4), 3, maxCount)

    // 前三个字符保证数字 / 大写 / 小写各至少一个，其余不重复地从全字符集抽
    const picked = [
        INPUT_DIGITS[randInt(0, INPUT_DIGITS.length - 1)],
        INPUT_UPPER[randInt(0, INPUT_UPPER.length - 1)],
        INPUT_LOWER[randInt(0, INPUT_LOWER.length - 1)]
    ]

    while(picked.length < count)
    {
        const ch = INPUT_ALL[randInt(0, INPUT_ALL.length - 1)]

        if(!picked.includes(ch))
            picked.push(ch)
    }

    const text = shuffle(picked).join('')
    const pixels = new Uint8ClampedArray(width * height * 4)

    paintInputScene(pixels, width, height, text)

    return {
        public: {
            width,
            height,
            length: count,
            image: pngDataUrl(width, height, pixels)
        },
        secret: {
            text,
            minTypeMs
        }
    }
}

function checkInputMoves(behavior, finalText, config)
{
    const raw = behavior && behavior.text
    const minTypeMs = Math.max(0, Number(config.input.minTypeMs) || 0)

    if(!Array.isArray(raw) || raw.length < 1 || raw.length > 2000)
        return false

    if(typeof finalText !== 'string' || !finalText)
        return false

    const samples = []

    for(const item of raw)
    {
        const t = Array.isArray(item) ? Number(item[0]) : Number(item && item.t)
        const key = Array.isArray(item) ? item[1] : (item && (item.key ?? item.char))

        if(!Number.isFinite(t) || typeof key !== 'string')
            return false

        if(key !== 'Backspace' && key.length !== 1)
            return false

        samples.push({ t, key })
    }

    for(let i = 1; i < samples.length; i++)
    {
        if(samples[i].t < samples[i - 1].t)
            return false
    }

    // 按退格语义还原最终输入：必须完全由逐键输入组成（挡粘贴 / 直接赋值）
    let stack = ''
    const printable = []

    for(const sample of samples)
    {
        if(sample.key === 'Backspace')
        {
            stack = stack.slice(0, -1)
            continue
        }

        stack += sample.key
        printable.push(sample)
    }

    if(stack !== finalText || printable.length < finalText.length)
        return false

    // 从第一次按键到最后一个采样点不能太快（连粘的脚本 1ms 打完）
    if(samples[samples.length - 1].t - samples[0].t < minTypeMs)
        return false

    // 机械匀速打字拒掉；但判定条件要非常苛刻（极差 ≤1ms 且变异系数 <1.5%），
    // 只拦真正逐毫秒等间隔的脚本。真人哪怕打得很稳，间隔也会有几毫秒到十几毫秒的自然抖动，
    // 尤其是加难到 5~6 个字符时不能因为节奏均匀就被误判
    const gaps = []

    for(let i = 1; i < printable.length; i++)
    {
        const dt = printable[i].t - printable[i - 1].t

        if(dt >= 4)
            gaps.push(dt)
    }

    if(gaps.length >= 4)
    {
        const mean = gaps.reduce((sum, value) => sum + value, 0) / gaps.length
        const variance = gaps.reduce((sum, value) => sum + (value - mean) ** 2, 0) / gaps.length
        const spread = Math.max(...gaps) - Math.min(...gaps)

        if(mean > 0 && spread <= 1 && Math.sqrt(variance) / mean < 0.015)
            return false
    }

    return true
}

function verifyInput(record, answer, behavior, config)
{
    // 用可选链：answer 可能是空串 / 数字等非对象值，直接 answer && answer.text 在空串时会返回 ''，
    // typeof 看起来是字符串，接着再读 answer.text.trim() 就会抛错
    const text = typeof (answer?.text) === 'string' ? answer.text.trim() : ''

    if(!text || text !== record.secret.text)
        return false

    return checkInputMoves(behavior, text, config)
}

// ———— 行为风险评分（遥测）————
//
// 根据客户端上报的遥测（behavior.telemetry）粗略打分：只有明显像自动化工具的信号才加分，
// 普通浏览器 / 老客户端不带遥测时得 0 分，不会误伤。

function evaluateRisk(record, behavior, serverElapsedMs)
{
    const telemetry = behavior && typeof behavior.telemetry === 'object' && behavior.telemetry && !Array.isArray(behavior.telemetry)
        ? behavior.telemetry
        : null
    const reasons = []
    let score = 0

    if(!telemetry)
        return { score: 0, reasons }

    if(telemetry.webdriver === true)
    {
        score += 0.7
        reasons.push('webdriver')
    }

    if(telemetry.trusted === false)
    {
        score += 0.7
        reasons.push('untrusted-event')
    }

    // 鼠标 / 触控笔用户从头到尾没移动过指针却完成了作答。
    // slider / rotate / input 支持纯键盘操作（trace 只能描线），键盘交互不参与这项判断，免得误伤无障碍用户。
    const pointerMoves = Number(telemetry.pointerMoves)
    const pointerType = typeof telemetry.pointerType === 'string' ? telemetry.pointerType : ''
    const keyboard = Boolean(behavior && behavior.interaction === 'keyboard')
    const keyboardCapable = record.type === 'slider' || record.type === 'rotate' || record.type === 'input'

    if(
        (pointerType === 'mouse' || pointerType === 'pen') &&
        Number.isFinite(pointerMoves) &&
        pointerMoves === 0 &&
        !(keyboard && keyboardCapable)
    )
    {
        score += 0.35
        reasons.push('no-pointer-motion')
    }

    // 遥测自称的作答耗时比服务端真实经过的时间还长出一大截：数据是拼出来的
    const elapsedMs = Number(telemetry.elapsedMs)
    const serverElapsed = Number(serverElapsedMs)

    if(Number.isFinite(elapsedMs) && Number.isFinite(serverElapsed) && elapsedMs > serverElapsed + 5000)
    {
        score += 0.35
        reasons.push('impossible-elapsed')
    }

    return { score: Math.round(clamp(score, 0, 1) * 100) / 100, reasons }
}

// ———— 配置默认值 ————

const DEFAULT_OPTIONS = {
    // 可选题型：'click' 点选文字 / 'slider' 滑动拼图 / 'pow' 工作量证明 / 'shape' 图形找同 / 'trace' 轨迹描线 / 'rotate' 旋转摆正 / 'input' 字符输入
    types: [ 'click', 'slider' ],
    // 题目有效期：2 分钟
    challengeTtlMs: 2 * 60 * 1000,
    // 通行证有效期：5 分钟（发下来之后去登录 / 注册用）
    passTtlMs: 5 * 60 * 1000,
    // 每题最多试几次
    maxAttempts: 3,
    // 题目 / 通行证是否绑定 IP（防题、防通行证在机器之间转卖）
    bindIp: true,
    // 是否把测试答案随题目一起下发（仅限自动化测试）
    debugAnswers: false,
    // 每个 IP 的发题频率限制（同一出口 IP 可能有很多人，别卡太死）
    challengeRateLimit: { windowMs: 60 * 1000, max: 60 },
    // 从发题到交卷的最短耗时（毫秒），挡“拿到题瞬间就答完”的脚本
    minSolveMs: { click: 350, slider: 250, pow: 0, shape: 450, trace: 400, rotate: 400, input: 300 },
    click: {
        width: 360,
        height: 200,
        glyphCount: 5,
        targetCount: 3,
        hitRadius: 32,
        minGap: 64,
        minClickSpreadMs: 70
    },
    slider: {
        width: 320,
        height: 160,
        pieceSize: 46,
        tolerance: 5,
        minDragMs: 120,
        minSamples: 6
    },
    pow: {
        difficulty: 16
    },
    shape: {
        // 每个图形自己的画布尺寸（viewBox）
        width: 120,
        height: 120,
        // 候选图形个数（含正确项）
        optionCount: 5
    },
    trace: {
        width: 360,
        height: 200,
        // 采样点离路径的最大允许距离（px）
        corridor: 26,
        minSamples: 14,
        minDragMs: 320,
        startRadius: 32,
        endRadius: 32
    },
    rotate: {
        // 正方形 PNG 边长
        size: 200,
        // 允许的角度误差（度）
        toleranceDeg: 7,
        // 题目最小偏移角（度）：保证用户至少要转这么多度才能摆正
        minRotateDeg: 45,
        minDragMs: 200,
        minSamples: 6
    },
    input: {
        // PNG 图片尺寸
        width: 240,
        height: 72,
        // 默认要输入的字符数（保证至少含数字 / 大写 / 小写各一个）
        length: 4,
        // 加难时最多加长到几个字符
        maxLength: 6,
        // 从第一次按键到最后一个字符的最短耗时（毫秒）：只挡「瞬间连打」的脚本，阈值要低，避免误伤手快的人
        minTypeMs: 100
    },
    // 行为风险评分：webdriver / 非可信事件 / 零指针移动 / 耗时失真等信号达到分数直接判错
    risk: {
        enabled: true,
        blockScore: 0.65
    },
    // IP 信誉自适应：窗口内失败多了逐级加难（一级 / 二级），再多就暂时锁住；解锁后清空失败计数
    hardening: {
        enabled: true,
        afterFails: 4,
        maxFails: 12,
        windowMs: 10 * 60 * 1000,
        lockMs: 5 * 60 * 1000,
        powExtra: 4
    },
    // 内存上限：题目 / 通行证超过上限时淘汰最旧的，避免被刷爆内存
    limits: {
        maxChallenges: 2000,
        maxPasses: 5000
    },
    clock: () => Date.now()
}

function normalizeOptions(options)
{
    const merged = { ...DEFAULT_OPTIONS, ...(options || {}) }

    merged.minSolveMs = { ...DEFAULT_OPTIONS.minSolveMs, ...((options && options.minSolveMs) || {}) }
    merged.click = { ...DEFAULT_OPTIONS.click, ...((options && options.click) || {}) }
    merged.slider = { ...DEFAULT_OPTIONS.slider, ...((options && options.slider) || {}) }
    merged.pow = { ...DEFAULT_OPTIONS.pow, ...((options && options.pow) || {}) }
    merged.shape = { ...DEFAULT_OPTIONS.shape, ...((options && options.shape) || {}) }
    merged.trace = { ...DEFAULT_OPTIONS.trace, ...((options && options.trace) || {}) }
    merged.rotate = { ...DEFAULT_OPTIONS.rotate, ...((options && options.rotate) || {}) }
    merged.input = { ...DEFAULT_OPTIONS.input, ...((options && options.input) || {}) }
    merged.risk = { ...DEFAULT_OPTIONS.risk, ...((options && options.risk) || {}) }
    merged.hardening = { ...DEFAULT_OPTIONS.hardening, ...((options && options.hardening) || {}) }
    merged.limits = { ...DEFAULT_OPTIONS.limits, ...((options && options.limits) || {}) }
    merged.challengeRateLimit = { ...DEFAULT_OPTIONS.challengeRateLimit, ...((options && options.challengeRateLimit) || {}) }

    merged.limits.maxChallenges = Math.max(1, Math.floor(Number(merged.limits.maxChallenges) || DEFAULT_OPTIONS.limits.maxChallenges))
    merged.limits.maxPasses = Math.max(1, Math.floor(Number(merged.limits.maxPasses) || DEFAULT_OPTIONS.limits.maxPasses))

    if(!Array.isArray(merged.types))
        merged.types = DEFAULT_OPTIONS.types.slice()

    merged.types = [ ...new Set(merged.types.filter((type) => [ 'click', 'slider', 'pow', 'shape', 'trace', 'rotate', 'input' ].includes(type))) ]

    if(merged.types.length === 0)
        merged.types = [ 'click' ]

    if(typeof options?.clock !== 'function')
        merged.clock = DEFAULT_OPTIONS.clock

    merged.maxAttempts = Math.max(1, Math.floor(Number(merged.maxAttempts) || DEFAULT_OPTIONS.maxAttempts))
    merged.challengeTtlMs = Math.max(1000, Number(merged.challengeTtlMs) || DEFAULT_OPTIONS.challengeTtlMs)
    merged.passTtlMs = Math.max(1000, Number(merged.passTtlMs) || DEFAULT_OPTIONS.passTtlMs)

    return merged
}

// ———— 主体：createHumanVerify ————

export function createHumanVerify(userOptions = {})
{
    const options = normalizeOptions(userOptions)
    const instanceSalt = crypto.randomBytes(16).toString('hex')

    // challenge id -> 题目记录（含答案）
    const challenges = new Map()
    // 通行证 token -> 通行证记录
    const passes = new Map()
    // 每个 IP 的发题时间戳
    const issueLog = new Map()
    // 每个 IP 最近的失败时间 + 锁定截止时间（用于自适应加难 / 锁禁）
    const failLog = new Map()
    // 上次全量清理的时间：清理按秒节流，避免每次发题都扫全部 Map
    let lastPruneAt = -Infinity

    let warnedTestMode = false

    function hashIp(ip)
    {
        return crypto.createHmac('sha256', instanceSalt).update(String(ip || '')).digest('hex')
    }

    function recentFails(ipKey, now)
    {
        const entry = failLog.get(ipKey)

        if(!entry)
            return { entry: null, times: [] }

        const times = entry.times.filter((time) => now - time < options.hardening.windowMs)

        entry.times = times
        return { entry, times }
    }

    function recordFailure(ipKey, now)
    {
        if(!options.hardening.enabled)
            return

        const { entry, times } = recentFails(ipKey, now)
        const next = entry || { times: [], lockedUntil: 0 }

        next.times = times
        next.times.push(now)
        failLog.set(ipKey, next)
    }

    // 失败到什么程度了：还在锁定期直接拒发；达到上限就锁起来并清零
    function failureState(ipKey, now)
    {
        const { entry, times } = recentFails(ipKey, now)

        if(entry && now < entry.lockedUntil)
            return { level: 0, locked: true, retryAfter: Math.ceil((entry.lockedUntil - now) / 1000) }

        if(!options.hardening.enabled || times.length === 0)
            return { level: 0, locked: false, retryAfter: 0 }

        if(times.length >= options.hardening.maxFails)
        {
            const lockedUntil = now + options.hardening.lockMs

            failLog.set(ipKey, { times: [], lockedUntil })

            return { level: 0, locked: true, retryAfter: Math.ceil(options.hardening.lockMs / 1000) }
        }

        // 失败次数逐级加难：达到 afterFails 是一级，达到两倍是二级（最多二级）
        const afterFails = Math.max(1, Math.floor(Number(options.hardening.afterFails) || 1))
        const level = times.length >= afterFails ? Math.min(2, Math.floor(times.length / afterFails)) : 0

        return { level, locked: false, retryAfter: 0 }
    }

    // 按失败次数派生一份“加难版”配置（只影响之后新发的题；已发出的题用自己的 secret 判分）
    function hardenedOptions(level)
    {
        if(level <= 0 || !options.hardening.enabled)
            return options

        const lv = Math.min(2, Math.max(1, Math.floor(Number(level) || 1)))

        return {
            ...options,
            click: {
                ...options.click,
                targetCount: Math.min(options.click.glyphCount - 1, options.click.targetCount + lv),
                hitRadius: Math.max(18, options.click.hitRadius - 4 * lv)
            },
            slider: {
                ...options.slider,
                tolerance: Math.max(2, options.slider.tolerance - 2 * lv)
            },
            pow: {
                ...options.pow,
                difficulty: Math.min(28, options.pow.difficulty + options.hardening.powExtra * lv)
            },
            shape: {
                ...options.shape,
                optionCount: Math.min(Object.keys(SHAPE_TEMPLATES).length - 1, options.shape.optionCount + lv)
            },
            trace: {
                ...options.trace,
                corridor: Math.max(14, options.trace.corridor - 4 * lv)
            },
            rotate: {
                ...options.rotate,
                toleranceDeg: Math.max(3, options.rotate.toleranceDeg - 2 * lv)
            },
            input: {
                ...options.input,
                length: Math.min(options.input.maxLength, options.input.length + lv)
            }
        }
    }

    function prune(now)
    {
        for(const [ id, record ] of challenges)
        {
            if(now > record.expiresAt)
                challenges.delete(id)
        }

        for(const [ token, record ] of passes)
        {
            if(now > record.expiresAt)
                passes.delete(token)
        }

        const { windowMs } = options.challengeRateLimit

        for(const [ key, list ] of issueLog)
        {
            const fresh = list.filter((time) => now - time < windowMs)

            if(fresh.length)
                issueLog.set(key, fresh)
            else
                issueLog.delete(key)
        }

        for(const [ key, entry ] of failLog)
        {
            if(entry.lockedUntil > now)
                continue

            const fresh = entry.times.filter((time) => now - time < options.hardening.windowMs)

            if(fresh.length)
                entry.times = fresh
            else
                failLog.delete(key)
        }
    }

    // —— 下发题目 ——

    function issueChallenge(request = {})
    {
        const { action = '', ip = '' } = request && typeof request === 'object' ? request : {}
        const now = options.clock()

        // 全量清理按秒节流：同一秒内的多次发题不用反复扫全部 Map
        if(now - lastPruneAt >= 1000)
        {
            prune(now)
            lastPruneAt = now
        }

        const ipKey = hashIp(ip)
        const { windowMs, max } = options.challengeRateLimit
        const recent = (issueLog.get(ipKey) || []).filter((time) => now - time < windowMs)

        if(recent.length >= max)
        {
            issueLog.set(ipKey, recent)

            return { ok: false, error: 'rate' }
        }

        const failure = failureState(ipKey, now)

        if(failure.locked)
            return { ok: false, error: 'locked', retryAfter: failure.retryAfter }

        recent.push(now)
        issueLog.set(ipKey, recent)

        const type = pick(options.types)
        const effective = hardenedOptions(failure.level)
        const id = crypto.randomBytes(12).toString('hex')
        let built

        if(type === 'click')
            built = buildClickChallenge(effective)
        else if(type === 'slider')
            built = buildSliderChallenge(effective)
        else if(type === 'pow')
            built = buildPowChallenge(effective)
        else if(type === 'shape')
            built = buildShapeChallenge(effective)
        else if(type === 'rotate')
            built = buildRotateChallenge(effective)
        else if(type === 'input')
            built = buildInputChallenge(effective)
        else
            built = buildTraceChallenge(effective)

        const record = {
            id,
            type,
            action: normalizeAction(action),
            ipKey,
            level: failure.level,
            createdAt: now,
            expiresAt: now + options.challengeTtlMs,
            attemptsLeft: options.maxAttempts,
            secret: built.secret
        }

        challenges.set(id, record)

        // 内存上限：超过上限就淘汰最旧的题目（Map 保持插入顺序）
        while(challenges.size > options.limits.maxChallenges)
        {
            const oldest = challenges.keys().next().value

            if(oldest === undefined)
                break

            challenges.delete(oldest)
        }

        const challenge = {
            id,
            type,
            action: record.action,
            expiresIn: Math.round(options.challengeTtlMs / 1000),
            ...built.public
        }

        if(options.debugAnswers)
        {
            if(!warnedTestMode)
            {
                warnedTestMode = true
                console.warn('⚠️  人机验证处于测试模式（答案随题目一起下发），仅限自动化测试，线上环境请勿开启')
            }

            challenge.testAnswer = buildTestAnswer(record)
        }

        return { ok: true, challenge }
    }

    // 只给 debugAnswers / 单测用：构造一份能通过校验的答案
    function buildTestAnswer(record)
    {
        if(record.type === 'click')
        {
            return {
                answer: {
                    points: record.secret.targets.map((target, index) => ({
                        x: target.x,
                        y: target.y,
                        // 间隔特意不完全一样：真人点选节奏本来就有快有慢
                        t: 100 + index * 131 + (index * index * 17) % 53
                    }))
                },
                behavior: { interaction: 'test' }
            }
        }

        if(record.type === 'slider')
        {
            const holeX = record.secret.holeX

            return {
                answer: { x: holeX },
                behavior: {
                    moves: [
                        [ 0, 0 ],
                        [ 21, Math.round(holeX * 0.08) ],
                        [ 47, Math.round(holeX * 0.24) ],
                        [ 79, Math.round(holeX * 0.46) ],
                        [ 112, Math.round(holeX * 0.69) ],
                        [ 139, Math.round(holeX * 0.88) ],
                        [ Math.max(150, options.slider.minDragMs + 20), holeX ]
                    ]
                }
            }
        }

        if(record.type === 'shape')
        {
            return {
                answer: { index: record.secret.answerIndex },
                behavior: { interaction: 'test' }
            }
        }

        if(record.type === 'trace')
        {
            let time = 0
            const trace = record.secret.points.map((point, index) =>
            {
                if(index > 0)
                    time += 12 + (index % 5) * 2

                return [ time, point.x, point.y ]
            })

            return {
                answer: {},
                behavior: { interaction: 'test', trace }
            }
        }

        if(record.type === 'input')
        {
            const chars = record.secret.text
            const text = []
            let time = 0

            for(let i = 0; i < chars.length; i++)
            {
                if(i > 0)
                    time += 85 + (i * 43) % 57

                text.push([ time, chars[i] ])
            }

            return {
                answer: { text: chars },
                behavior: { interaction: 'test', text }
            }
        }

        if(record.type === 'rotate')
        {
            const target = rotateNormalizeDeg(360 - record.secret.angle)
            const rotate = []
            const steps = 9
            let time = 0

            for(let i = 0; i <= steps; i++)
            {
                if(i > 0)
                    time += 18 + (i * 13) % 29

                const progress = i / steps
                const eased = 1 - (1 - progress) * (1 - progress)

                rotate.push([ time, round1(target * eased) ])
            }

            rotate[rotate.length - 1][1] = round1(target)

            return {
                answer: { angle: round1(target) },
                behavior: { interaction: 'test', rotate }
            }
        }

        return {
            answer: { nonce: findPowNonce(record.secret.challenge, record.secret.difficulty) },
            behavior: {}
        }
    }

    // —— 判分 ——

    function fail(record, now)
    {
        record.attemptsLeft -= 1
        recordFailure(record.ipKey, now)

        if(record.attemptsLeft <= 0)
        {
            challenges.delete(record.id)

            return { ok: false, error: 'failed', attemptsLeft: 0 }
        }

        return { ok: false, error: 'failed', attemptsLeft: record.attemptsLeft }
    }

    function verifyAnswer(request = {})
    {
        const { id, ip = '', answer = null, behavior = null } = request && typeof request === 'object' ? request : {}
        const now = options.clock()
        const record = typeof id === 'string' ? challenges.get(id) : null

        if(!record)
            return { ok: false, error: 'expired' }

        if(now > record.expiresAt)
        {
            challenges.delete(record.id)

            return { ok: false, error: 'expired' }
        }

        if(options.bindIp && record.ipKey !== hashIp(ip))
            return fail(record, now)

        // 交卷太快：脚本拿到题立刻就算出来了
        const minSolveMs = Number(options.minSolveMs[record.type]) || 0

        if(now - record.createdAt < minSolveMs)
            return fail(record, now)

        // 行为风险评分：明显像自动化工具的信号直接判错
        const risk = options.risk.enabled ? evaluateRisk(record, behavior, now - record.createdAt) : { score: 0, reasons: [] }

        if(risk.score >= options.risk.blockScore)
            return fail(record, now)

        let passed = false

        if(record.type === 'click')
            passed = verifyClick(record, answer, options)
        else if(record.type === 'slider')
            passed = verifySlider(record, answer, behavior, options)
        else if(record.type === 'pow')
            passed = verifyPow(record, answer)
        else if(record.type === 'shape')
            passed = verifyShape(record, answer)
        else if(record.type === 'rotate')
            passed = verifyRotate(record, answer, behavior, options)
        else if(record.type === 'input')
            passed = verifyInput(record, answer, behavior, options)
        else
            passed = verifyTrace(record, answer, behavior)

        if(!passed)
            return fail(record, now)

        // 通过：删题、清掉失败计数，发一张一次性通行证（附带风险分 / 题型 / 加难等级等元数据供业务方审计）
        challenges.delete(record.id)
        failLog.delete(record.ipKey)

        const token = crypto.randomBytes(24).toString('base64url')
        const expiresAt = now + options.passTtlMs

        passes.set(token, {
            token,
            action: record.action,
            ipKey: record.ipKey,
            type: record.type,
            level: record.level,
            riskScore: risk.score,
            createdAt: now,
            expiresAt
        })

        // 内存上限：超限时淘汰最旧的通行证
        while(passes.size > options.limits.maxPasses)
        {
            const oldest = passes.keys().next().value

            if(oldest === undefined)
                break

            passes.delete(oldest)
        }

        return { ok: true, token, expiresIn: Math.round(options.passTtlMs / 1000) }
    }

    // —— 通行证 ——

    // 只核对不核销：适合“先看通行证对不对，等业务校验都过了再真正消耗它”
    function peekPass(token, binding = {})
    {
        const { action = '', ip = '' } = binding && typeof binding === 'object' ? binding : {}
        const record = typeof token === 'string' && token ? passes.get(token) : null

        if(!record)
            return { ok: false, error: 'missing' }

        const now = options.clock()

        if(now > record.expiresAt)
        {
            passes.delete(token)

            return { ok: false, error: 'expired' }
        }

        const wantedAction = normalizeAction(action)

        if(wantedAction && record.action !== wantedAction)
            return { ok: false, error: 'action' }

        if(options.bindIp && record.ipKey !== hashIp(ip))
            return { ok: false, error: 'ip' }

        return { ok: true, record }
    }

    // 核销：从 map 里删掉，同一张票只能成功用一次
    function consumePass(recordOrToken)
    {
        const token = typeof recordOrToken === 'string'
            ? recordOrToken
            : (recordOrToken && recordOrToken.token)

        if(!token || !passes.has(token))
            return false

        passes.delete(token)

        return true
    }

    // 核对 + 核销一步到位
    function usePass(token, binding = {})
    {
        const { action = '', ip = '' } = binding && typeof binding === 'object' ? binding : {}
        const peeked = peekPass(token, { action, ip })

        if(!peeked.ok)
            return peeked

        if(!consumePass(peeked.record))
            return { ok: false, error: 'missing' }

        return { ok: true }
    }

    const pruneTimer = setInterval(() =>
    {
        try
        {
            prune(options.clock())
        }
        catch
        {
            // 清理失败不影响使用
        }
    }, 60 * 1000)

    pruneTimer.unref?.()

    function dispose()
    {
        clearInterval(pruneTimer)
        challenges.clear()
        passes.clear()
        issueLog.clear()
        failLog.clear()
    }

    return {
        // 当前配置（只读快照）
        options,
        issueChallenge,
        verifyAnswer,
        peekPass,
        consumePass,
        usePass,
        prune: () => prune(options.clock()),
        dispose,
        // 给测试 / 诊断看的内存占用
        size: () => ({ challenges: challenges.size, passes: passes.size, issueLog: issueLog.size, fails: failLog.size })
    }
}

// 单独导出几个纯函数，方便别的项目直接复用
export {
    STROKE_GLYPHS,
    INPUT_GLYPH_5X7,
    encodePng,
    hasLeadingZeroBits,
    powDigest,
    checkSliderMoves,
    checkRotateMoves,
    checkInputMoves
}
