// 一次性工具：按高度给火箭刷一层「科技风」顶点色（深色金属 + 青色发光条带 + 冷白锥段）
import { NodeIO } from '@gltf-transform/core'

const input = process.argv[2]
const output = process.argv[3]

const io = new NodeIO()
const doc = await io.read(input)
const prim = doc.getRoot().listMeshes()[0].listPrimitives()[0]
const position = prim.getAttribute('POSITION')
const count = position.getCount()

// sRGB → 线性：glTF 的 COLOR_0 是线性空间，这里手动转换，不然颜色会发暗
function srgbToLinear(hex)
{
    const value = parseInt(hex.slice(1), 16)
    const channels = [ (value >> 16) & 255, (value >> 8) & 255, value & 255 ]

    return channels.map((channel) =>
    {
        const c = channel / 255
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
    })
}

// 高度分段（0 = 底部，1 = 顶端）：深色箭体 + 两道青色光环 + 冷白锥段
const bands = [
    { until: 0.07, color: srgbToLinear('#151a20') }, // 尾段/发动机
    { until: 0.12, color: srgbToLinear('#25e3f1') }, // 青光环
    { until: 0.31, color: srgbToLinear('#39434f') }, // 下段金属
    { until: 0.35, color: srgbToLinear('#25e3f1') }, // 青光环
    { until: 0.62, color: srgbToLinear('#2b3541') }, // 中段
    { until: 0.65, color: srgbToLinear('#25e3f1') }, // 青光环
    { until: 0.88, color: srgbToLinear('#39434f') }, // 上段
    { until: 0.93, color: srgbToLinear('#25e3f1') }, // 锥段前的青环
    { until: 1.01, color: srgbToLinear('#e8f1f8') }, // 冷白整流罩
]

const colors = new Float32Array(count * 3)

// 按真实包围盒取高度范围，不写死
let minY = Infinity, maxY = -Infinity
for(let i = 0; i < count; i++)
{
    const y = position.getElement(i, [])[1]
    minY = Math.min(minY, y)
    maxY = Math.max(maxY, y)
}

for(let i = 0; i < count; i++)
{
    const y = position.getElement(i, [])[1]
    const t = (y - minY) / (maxY - minY)
    const band = bands.find((item) => t < item.until) ?? bands[bands.length - 1]

    // 竖向再叠一点点明暗变化，避免一整块死板的纯色
    const shade = 0.82 + 0.18 * t

    colors[i * 3] = band.color[0] * shade
    colors[i * 3 + 1] = band.color[1] * shade
    colors[i * 3 + 2] = band.color[2] * shade
}

prim.setAttribute('COLOR_0', doc.createAccessor().setType('VEC3').setArray(colors))

await io.write(output, doc)
console.log('已写出', output, '顶点', count)
