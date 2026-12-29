import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Logger, NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS, KHRDracoMeshCompression } from '@gltf-transform/extensions'
import { clearNodeTransform, compressTexture, dedup, getBounds, prune, simplify, transformMesh, weld } from '@gltf-transform/functions'
import { MeshoptSimplifier } from 'meshoptimizer'
import sharp from 'sharp'

/**
 * 烧烤摊 NPC 资产准备：把高模 GLB（约 150 万三角形 / 81MB / 3 张 PNG 贴图）
 * 减重为游戏内单件道具：static/bbq/bbqStall.glb（+ Draco 压缩版 bbqStall-compressed.glb）。
 *
 * 仅做「减重」：清理 → 压平层级 → 减面(meshoptimizer) → 贴图压缩(sharp)
 *              → 材质唯一命名(防串用) → 导出 → Draco 压缩。
 * 保留模型原始尺寸与朝向；缩放、旋转、贴地、碰撞全部交给运行期 BbqStall.js 处理。
 *
 * 用法:
 *   node scripts/bbq-prepare.js [输入glb路径] [--ratio 0.02]
 *   默认输入 = ~/Downloads/b5a20ecd17a7c0e9ed44c0d5a8af035b.glb
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..')

const args = process.argv.slice(2)
const getValue = name => { const i = args.indexOf(`--${name}`); return i !== -1 ? args[i + 1] : null }
const positional = args.filter((arg, index) => ! arg.startsWith('--') && ! (index > 0 && args[index - 1].startsWith('--')))

const defaultInput = path.join(process.env.HOME || '', 'Downloads', 'b5a20ecd17a7c0e9ed44c0d5a8af035b.glb')
const input = positional[0] ? path.resolve(positional[0]) : defaultInput
const outputDirectory = path.join(projectRoot, 'static', 'bbq')
const outputName = 'bbqStall'
const output = path.join(outputDirectory, `${outputName}.glb`)
const compressedOutput = path.join(outputDirectory, `${outputName}-compressed.glb`)
const gltfTransformBin = path.join(projectRoot, 'node_modules', '.bin', 'gltf-transform')

// 减重参数：150 万三角形 → ratio 0.02 ≈ 3 万三角形；error 控制相对形变上限
const simplifySettings = { ratio: Number(getValue('ratio')) || 0.02, error: 0.002 }
const textureSettings = { resize: [ 1024, 1024 ], quality: 85 }
const materialName = 'bbqStall'

if(!fs.existsSync(input))
{
    console.error(`✗ 找不到输入模型: ${input}`)
    process.exit(1)
}

await MeshoptSimplifier.ready

const io = new NodeIO()
    .setLogger(new Logger(Logger.Verbosity.WARN))
    .registerExtensions(ALL_EXTENSIONS)

function countTriangles(_doc)
{
    let count = 0
    for(const mesh of _doc.getRoot().listMeshes())
        for(const primitive of mesh.listPrimitives())
        {
            const indices = primitive.getIndices()
            count += indices ? indices.getCount() / 3 : primitive.getAttribute('POSITION').getCount() / 3
        }
    return Math.round(count)
}

function formatSize(_bytes)
{
    return _bytes >= 1024 * 1024 ? `${(_bytes / 1024 / 1024).toFixed(1)} MB` : `${(_bytes / 1024).toFixed(1)} KB`
}

console.log(`→ 读取 ${path.relative(projectRoot, input)}`)
const doc = await io.read(input)
await doc.transform(dedup(), prune())

const scene = doc.getRoot().listScenes()[0]
const meshes = doc.getRoot().listMeshes()
if(!scene || !meshes.length)
    throw new Error('模型没有网格内容')

// 1. 压平层级（变换烘焙进顶点），保留原始尺寸与朝向
const flatten = node => { clearNodeTransform(node); for(const child of node.listChildren()) flatten(child) }
for(const node of scene.listChildren())
    flatten(node)

// 2. 减面（weld 先合并拆分顶点提高简化质量）
const trianglesBefore = countTriangles(doc)
await doc.transform(
    weld({ tolerance: 0.0001 }),
    simplify({ simplifier: MeshoptSimplifier, ratio: simplifySettings.ratio, error: simplifySettings.error, lockBorder: false })
)
const trianglesAfter = countTriangles(doc)

// 3. 贴图压缩：限制最大边长 + 无 alpha 转 JPEG（有 alpha 保留 PNG）
let textureBytesBefore = 0
let textureBytesAfter = 0
for(const texture of doc.getRoot().listTextures())
{
    const image = texture.getImage()
    if(!image)
        continue

    textureBytesBefore += image.byteLength
    const metadata = await sharp(Buffer.from(image)).metadata()
    await compressTexture(texture, {
        encoder: sharp,
        targetFormat: metadata.hasAlpha ? 'png' : 'jpeg',
        resize: textureSettings.resize,
        quality: textureSettings.quality
    })
    textureBytesAfter += texture.getImage().byteLength
}

// 4. 材质唯一命名（防跨资产串用）
doc.getRoot().listMaterials().forEach((material, index) => material.setName(`${materialName}_${index}`))

// 5. 导出（移除 draco 扩展保持普通未压缩版）
for(const extension of doc.getRoot().listExtensionsUsed())
    if(extension instanceof KHRDracoMeshCompression)
        extension.dispose()

fs.mkdirSync(outputDirectory, { recursive: true })
await io.write(output, doc)

const finalBounds = getBounds(scene)
const finalSize = [ finalBounds.max[0] - finalBounds.min[0], finalBounds.max[1] - finalBounds.min[1], finalBounds.max[2] - finalBounds.min[2] ]
console.log(`✓ 导出 ${path.relative(projectRoot, output)}`)
console.log(`  三角形 ${trianglesBefore.toLocaleString()} → ${trianglesAfter.toLocaleString()} (${(trianglesAfter / trianglesBefore * 100).toFixed(1)}%)`)
console.log(`  原始尺寸(未改朝向) ${finalSize.map(v => v.toFixed(3)).join(' × ')} m`)
console.log(`  贴图 ${formatSize(textureBytesBefore)} → ${formatSize(textureBytesAfter)}`)
console.log(`  文件体积 ${formatSize(fs.statSync(output).size)}`)

// 6. Draco 压缩版（VITE_COMPRESSED 开启时游戏加载这份）
await new Promise((resolve, reject) =>
{
    const command = spawn(gltfTransformBin, [
        'draco', output, compressedOutput,
        '--method', 'edgebreaker',
        '--quantization-volume', 'mesh',
        '--quantize-position', '12',
        '--quantize-normal', '6',
        '--quantize-texcoord', '6',
        '--quantize-color', '2',
        '--quantize-generic', '2'
    ], { cwd: projectRoot })

    command.stdout.on('data', data => console.log(`  ${data.toString().trim()}`))
    command.stderr.on('data', data => console.error(`  ${data.toString().trim()}`))
    command.on('close', code => code === 0 ? resolve() : reject(new Error(`gltf-transform 退出码 ${code}`)))
})

console.log(`  压缩版 ${path.relative(projectRoot, compressedOutput)} ${formatSize(fs.statSync(compressedOutput).size)}`)
