import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Logger, NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS, KHRDracoMeshCompression } from '@gltf-transform/extensions'
import { clearNodeTransform, compressTexture, dedup, getBounds, prune, simplify, weld } from '@gltf-transform/functions'
import { MeshoptSimplifier } from 'meshoptimizer'
import sharp from 'sharp'

/**
 * 「划地盘」领地摆件准备：把外部 AI 生成高模（约 150 万三角形 / 82MB / 3×4096² PNG）
 * 减重为可摆进领地的单件装饰模型（territory.json 各领地的 models 字段引用）。
 *
 * 与 territory-prepare.js（栏杆件）同款流程：清理 → 压平层级 → 减面(meshoptimizer) →
 * 贴图压缩(sharp) → 材质唯一命名(防串用) → 导出。
 * 保留模型原始尺寸与朝向（底面在 y=0），缩放、贴地、朝向旋转交给运行期 TerritoryModels.js 处理。
 * 纯视觉件：不注入 physical 命名，游戏侧不创建碰撞体（玩家可穿过）。
 *
 * 用法:
 *   node scripts/territory-model-prepare.js <输入glb路径> <输出文件名(不含目录)>
 *   例: node scripts/territory-model-prepare.js ~/Desktop/xxx.glb model.glb
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..')

const input = process.argv[2] ? path.resolve(process.argv[2]) : null
const outputName = process.argv[3] || 'model.glb'
const outputDirectory = path.join(projectRoot, 'static', 'territory')
const output = path.join(outputDirectory, outputName)

if(!input || !fs.existsSync(input))
{
    console.error(`✗ 用法: node scripts/territory-model-prepare.js <输入glb路径> [输出文件名]，找不到输入: ${input}`)
    process.exit(1)
}

// 减重参数：单件摆件（不像栏杆要克隆上百份），面数/贴图预算可放宽一档
const simplifySettings = { ratio: 0.03, error: 0.004 }   // 约 150 万 → 约 4.5 万三角形
const textureSettings = { resize: [ 2048, 2048 ], quality: 80 }
const materialName = `territoryModel_${path.parse(outputName).name}`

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

console.log(`→ 读取 ${input}`)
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

// 2. 减面
const trianglesBefore = countTriangles(doc)
await doc.transform(
    weld({ tolerance: 0.0001 }),
    simplify({ simplifier: MeshoptSimplifier, ratio: simplifySettings.ratio, error: simplifySettings.error, lockBorder: false })
)
const trianglesAfter = countTriangles(doc)

// 3. 贴图压缩
for(const texture of doc.getRoot().listTextures())
{
    const image = texture.getImage()
    if(!image) continue
    const metadata = await sharp(Buffer.from(image)).metadata()
    await compressTexture(texture, {
        encoder: sharp,
        targetFormat: metadata.hasAlpha ? 'png' : 'jpeg',
        resize: textureSettings.resize,
        quality: textureSettings.quality
    })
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
const sizeMB = (fs.statSync(output).size / 1024 / 1024).toFixed(2)
console.log(`✓ 导出 ${path.relative(projectRoot, output)}`)
console.log(`  三角形 ${trianglesBefore} → ${trianglesAfter} (${(trianglesAfter / trianglesBefore * 100).toFixed(1)}%)`)
console.log(`  原始尺寸(未改朝向) 宽×高×深 ≈ ${finalSize.map(v => v.toFixed(2)).join(' × ')} m`)
console.log(`  文件体积 ${sizeMB} MB`)