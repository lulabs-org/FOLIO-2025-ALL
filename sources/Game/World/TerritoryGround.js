import * as THREE from 'three/webgpu'
import { Game } from '../Game.js'
import { MeshDefaultMaterial } from '../Materials/MeshDefaultMaterial.js'
import { cameraPosition, Fn, float, mix, positionWorld, smoothstep, texture, uniform, vec2, vec3 } from 'three/tsl'

/**
 * 「划地盘」领地地面（纯视觉，程序化材质）
 * 取代旧的纯色草坪：在矩形领地内生成一张沿地形起伏贴地的网格（逐顶点 physics 射线采样，
 * 几何上真正盖住旧地面/土路/低矮杂物），材质为 TSL 程序化「石砖铺装 + 自然草地」：
 *
 * - 中央大面积错缝石砖（running bond）：砖缝凹陷带法线倒角、逐砖明暗色差、分形表面斑驳、
 *   缝边 AO 压暗；砖色为暖灰石材，呼应场景赛博夜景但不加荧光
 * - 贴围栏一圈自然草地：三档绿色斑块 + 疏密枯黄过渡 + 高频草叶纹，边界噪声扰动不切直线
 * - 噪声统一走项目验证过的 noises.perlin 纹理（与 Grass 同源）：mx_noise/mx_fractal_noise
 *   与屏幕导数(dFdx/dFdy)在本项目 WebGPU 后端下曾整片渲染成纯黑，禁用
 * - 远处按相机距离自动简化高频细节，近处保留颗粒
 * - 材质基座用项目标准 MeshDefaultMaterial（Lambert + 昼夜光照/地形反弹光/阴影/雾同一系统）；
 *   场景无标准 THREE 光源，若误用 MeshStandard/PBR 材质会因无漫射光而几乎全黑
 * - 自带与视觉面同高的 heightfield 碰撞（category 'floor'，与 Floor.js 同约定）：车/玩家落在
 *   地板面上，不会穿视觉面掉下去（尤其西部湖水带下方只有海床）；默认逐顶点贴地形起伏
 *   （脚踝高度、可行走），射线打到树干/灯柱等高大碰撞体的离群采样自动剔除+邻域回填，
 *   不会顶出鼓包；海面/湖水处兜底到 水面+waterCover 稳定压住；
 *   flat=true 才整块统一高度（会悬空，仅特殊用途）
 * - 配套：Grid.js 用同一 rect 做 discard 掩码，领地内旧紫色十字/网格线从源头消失，不会被穿透
 *
 * 改范围/铺装参数：只改 territory.json 的 ground 项，无需动代码
 */
export class TerritoryGround
{
    constructor()
    {
        this.game = Game.getInstance()
        this.meshes = []
        this.physicals = []
        this.visible = true

        this.setFromDescription()
    }

    async setFromDescription()
    {
        const cb = '?cb=1'

        let description = null
        try
        {
            const response = await fetch(`territory/territory.json${cb}`)
            if(response.ok)
                description = await response.json()
        }
        catch(error)
        {
            // 尚未配置领地，静默跳过
        }

        const territories = description?.territories ?? []

        for(const territory of territories)
            if(territory.ground)
                await this.addGround(territory)

        if(this.meshes.length)
            this.setDebug()
    }

    async addGround(_territory)
    {
        const { minX, maxX, minZ, maxZ } = _territory.rect
        const cfg = _territory.ground
        const offset = cfg.offset ?? 0.06

        const width = maxX - minX
        const depth = maxZ - minZ
        const centerX = (minX + maxX) / 2
        const centerZ = (minZ + maxZ) / 2

        // 顶点间距 ~1.4m（与地形 129² 网格量级相当，足够贴住起伏）
        const segmentsX = Math.max(2, Math.round(width / 1.4))
        const segmentsZ = Math.max(2, Math.round(depth / 1.4))

        const geometry = new THREE.PlaneGeometry(width, depth, segmentsX, segmentsZ)
        geometry.rotateX(- Math.PI / 2)

        // 逐顶点射线采样地面高度；查询管线只在 world.step() 重建，此处先手动刷新，
        // 命中率过低（地板碰撞体尚未就绪）则等一帧重试
        const positions = geometry.attributes.position
        const waterSurface = this.game.water.surfaceElevation
        const minHeight = waterSurface + (cfg.waterCover ?? 0.25) // 地板最低高度：稳定压住水面（含波浪余量）
        const flat = cfg.flat ?? false
        const physicsWorld = this.game.physics.world
        const groundYs = new Array(positions.count).fill(null)
        let hits = 0

        for(let attempt = 0; attempt < 10; attempt++)
        {
            physicsWorld.queryPipeline.update(physicsWorld.colliders)
            hits = 0

            for(let i = 0; i < positions.count; i++)
            {
                const groundY = this.getGroundElevation(centerX + positions.getX(i), centerZ + positions.getZ(i))
                groundYs[i] = groundY

                if(groundY !== null)
                    hits++
            }

            if(hits / positions.count > 0.5)
                break

            await new Promise((resolve) => requestAnimationFrame(resolve))
        }

        if(!hits)
            console.log('TerritoryGround > 地面射线全部未命中，按纯平摆放')

        // 剔除离群采样：射线可能打到树干/灯柱等高大碰撞体（远高于地面中位数），
        // 不剔除会把地板顶出鼓包甚至整块抬飞；剔除后用邻域均值回填保持连续
        const cols = segmentsX + 1
        const rows = segmentsZ + 1
        const valid = groundYs.filter((v) => v !== null)
        if(valid.length)
        {
            const sorted = valid.slice().sort((a, b) => a - b)
            const median = sorted[Math.floor(sorted.length / 2)]

            for(let i = 0; i < groundYs.length; i++)
                if(groundYs[i] !== null && groundYs[i] > median + 2)
                    groundYs[i] = null

            for(let pass = 0; pass < 4; pass++)
            {
                const before = groundYs.slice()
                let filled = false

                for(let iz = 0; iz < rows; iz++)
                    for(let ix = 0; ix < cols; ix++)
                    {
                        const i = iz * cols + ix
                        if(before[i] !== null)
                            continue

                        let sum = 0, n = 0
                        for(const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]])
                        {
                            const jx = ix + dx, jz = iz + dz
                            if(jx < 0 || jx >= cols || jz < 0 || jz >= rows)
                                continue
                            const v = before[jz * cols + jx]
                            if(v !== null)
                            {
                                sum += v
                                n++
                            }
                        }

                        if(n)
                        {
                            groundYs[i] = sum / n
                            filled = true
                        }
                    }

                if(!filled)
                    break
            }
        }

        for(let i = 0; i < groundYs.length; i++)
            if(groundYs[i] === null)
                groundYs[i] = 0

        if(flat)
        {
            // 整块地板取统一高度 = max(水面+余量, 陆地最高点+offset)：
            // 完全平整、压住湖水，且不会有任何地形/水面从地板穿出
            let landMax = null
            for(const groundY of groundYs)
                if(groundY !== null && groundY > waterSurface)
                    landMax = landMax === null ? groundY : Math.max(landMax, groundY)

            const flatY = Math.max(minHeight, (landMax ?? waterSurface) + offset)
            for(let i = 0; i < positions.count; i++)
                positions.setY(i, flatY)
        }
        else
        {
            // 贴地模式：逐顶点跟地形起伏，海面处兜底到水面之上
            for(let i = 0; i < positions.count; i++)
                positions.setY(i, Math.max((groundYs[i] ?? 0) + offset, minHeight))
        }

        geometry.computeVertexNormals()

        const mesh = new THREE.Mesh(geometry, this.setMaterial(_territory))
        mesh.position.set(centerX, 0, centerZ)
        mesh.receiveShadow = true
        mesh.name = `territoryGround_${_territory.name}`

        this.game.scene.add(mesh)
        this.meshes.push(mesh)

        // 地板碰撞体：与视觉面完全同高的 heightfield（category 'floor'，与 Floor.js 大地同约定），
        // 车/玩家落在地板面上，不会穿视觉面掉下去（尤其西部湖水带下方只有海床）；
        // heights 列主序 heights[ix*rows+iz]，与 Rapier heightfield 约定一致（rows/cols 复用上方离群剔除处的声明）
        const heights = new Float32Array(rows * cols)

        for(let ix = 0; ix < cols; ix++)
            for(let iz = 0; iz < rows; iz++)
                heights[ix * rows + iz] = positions.getY(iz * cols + ix)

        const object = this.game.objects.add(
            null,
            {
                type: 'fixed',
                position: { x: centerX, y: 0, z: centerZ },
                friction: 0.25,
                restitution: 0,
                colliders: [
                    { shape: 'heightfield', parameters: [ segmentsZ, segmentsX, heights, { x: width, y: 1, z: depth } ], category: 'floor' }
                ]
            }
        )
        this.physicals.push(object.physical)
    }

    setMaterial(_territory)
    {
        const cfg = _territory.ground
        const brickW = cfg.brick?.w ?? 1.6
        const brickH = cfg.brick?.h ?? 0.8
        const joint = cfg.brick?.joint ?? 0.035
        const inset = cfg.grassInset ?? 3.5

        const rect = uniform(new THREE.Vector4(_territory.rect.minX, _territory.rect.minZ, _territory.rect.maxX, _territory.rect.maxZ))
        
        // 项目验证过的 perlin 纹理噪声（与 Grass 同源），值域 [0,1]；替代 WebGPU 下渲染纯黑的 mx_noise 系列
        const perlin = (uv) => texture(this.game.noises.perlin, uv).r
        
        const colorNode = Fn(() =>
        {
            const p = positionWorld.xz
            const bw = float(brickW)
            const bh = float(brickH)
        
            // 按相机距离淡出高频细节：远处简化、省采样，近处保留颗粒
            const detail = float(1).sub(smoothstep(25, 70, positionWorld.sub(cameraPosition).length()))
        
            // ===== 错缝石砖场 =====
            const row = p.y.div(bh).floor()
            const sx = p.x.add(row.mod(2.0).mul(0.5).mul(bw))
            const cellUV = vec2(sx.div(bw), p.y.div(bh))
            const cell = cellUV.floor()
            const f = cellUV.fract().sub(0.5).abs()
            const distX = f.x.mul(bw)
            const distY = f.y.mul(bh)
            const dJoint = distX.min(distY)
        
            const jointMask = smoothstep(joint * 0.5, joint * 0.5 + 0.012, dJoint)
        
            const rnd = perlin(cell.mul(0.37).add(1.17)).sub(0.5).mul(2.0)
            const speck = perlin(p.mul(0.35)).sub(0.5).mul(2.0)
            const grit = perlin(p.mul(7.0)).sub(0.5).mul(0.12).mul(detail)
        
            const stoneA = vec3(0.76, 0.71, 0.62)
            const stoneB = vec3(0.60, 0.57, 0.51)
            let tileCol = mix(stoneB, stoneA, rnd.mul(0.5).add(0.5))
            tileCol = tileCol.mul(float(1).add(speck.mul(0.14)).add(grit))
            tileCol = tileCol.mul(mix(0.55, 1.0, jointMask))
        
            const jointCol = vec3(0.3, 0.28, 0.26).mul(float(1).add(speck.mul(0.3)))
            const pavingCol = mix(jointCol, tileCol, jointMask)
        
            // ===== 自然草地场 =====
            const gDark = vec3(0.20, 0.34, 0.12)
            const gLight = vec3(0.42, 0.52, 0.18)
            const gDry = vec3(0.55, 0.48, 0.24)
        
            const patch = perlin(p.mul(0.05))
            const blade = perlin(vec2(p.x.mul(1.2), p.y.mul(0.3)))
            const bladeFine = perlin(p.mul(3.4)).mul(detail).mul(0.4)
            let grassCol = mix(gDark, gLight, patch.mul(0.75).add(blade.add(bladeFine).mul(0.28)))
            const dry = smoothstep(0.58, 0.85, perlin(p.mul(0.02).add(11.0)))
            grassCol = mix(grassCol, gDry, dry.mul(0.5))
        
            // ===== 铺装/草地分带（贴围栏一圈草地，边界噪声扰动） =====
            const edge = p.sub(rect.xy).min(rect.zw.sub(p))
            const edgeDist = edge.x.min(edge.y)
            const wobble = perlin(p.mul(0.11)).sub(0.5).mul(2.2)
            const band = smoothstep(inset - 1.2, inset + 1.2, edgeDist.add(wobble))
        
            return mix(grassCol, pavingCol, band)
        })()

        const normalNode = Fn(() =>
        {
            const p = positionWorld.xz
            const bw = float(brickW)
            const bh = float(brickH)
            const detail = float(1).sub(smoothstep(25, 70, positionWorld.sub(cameraPosition).length()))
        
            const row = p.y.div(bh).floor()
            const sx = p.x.add(row.mod(2.0).mul(0.5).mul(bw))
            const cellUV = vec2(sx.div(bw), p.y.div(bh))
            const f = cellUV.fract().sub(0.5)
            const dJoint = f.x.abs().mul(bw).min(f.y.abs().mul(bh))
        
            // 砖缝倒角：缝两侧法线朝砖心倾斜，形成真实受光的立体边
            const bevel = float(1).sub(smoothstep(0.0, joint * 2.0, dJoint))
            const tiltX = f.x.sign().mul(bevel).mul(0.6)
            const tiltZ = f.y.sign().mul(bevel).mul(0.6)
            const nPaving = vec3(tiltX.negate(), 1.0, tiltZ.negate())
        
            // 草地微起伏
            const bump = perlin(p.mul(0.9)).sub(0.5).mul(0.3).add(perlin(p.mul(2.6)).sub(0.5).mul(0.2).mul(detail))
            const nGrass = vec3(bump, 1.0, perlin(p.mul(0.9).add(5.0)).sub(0.5).mul(0.3))
        
            const edge = p.sub(rect.xy).min(rect.zw.sub(p))
            const band = smoothstep(inset - 1.2, inset + 1.2, edge.x.min(edge.y).add(perlin(p.mul(0.11)).sub(0.5).mul(2.2)))
        
            return mix(nGrass, nPaving, band).normalize()
        })()

        // 项目标准材质：光照/反弹光/阴影/雾与全场景同一套 Lambert 体系；
        // hasWater 关闭避免贴水片段被染白，hasReveal 关闭不受开场揭示圆影响
        return new MeshDefaultMaterial({
            colorNode: colorNode,
            normalNode: normalNode,
            hasWater: false,
            hasReveal: false,
        })
    }

    getGroundElevation(_x, _z)
    {
        const startY = 50
        const ray = new this.game.RAPIER.Ray({ x: _x, y: startY, z: _z }, { x: 0, y: - 1, z: 0 })

        // 只接受「地面」分类碰撞体（大地 heightfield + 已建好的地板），否则射线会打到
        // 装饰/树干/灯柱等高大碰撞体，把地板顶出鼓包甚至整块抬飞（与 TerritoryFence 同款过滤）
        const floorGroups = this.game.physics.categories.floor
        const hit = this.game.physics.world.castRay(
            ray, 100, true,
            undefined, undefined, undefined, undefined,
            (collider) => collider.collisionGroups() === floorGroups
        )

        return hit ? startY - hit.timeOfImpact : null
    }

    setVisible(_visible)
    {
        this.visible = _visible
        for(const mesh of this.meshes)
            mesh.visible = _visible
        for(const physical of this.physicals)
            for(const collider of physical.colliders)
                collider.setEnabled(_visible)
    }

    setDebug()
    {
        if(!this.game.debug.active)
            return

        const debugPanel = this.game.debug.panel.addFolder({
            title: '🧱 Territory Ground',
            expanded: false
        })

        debugPanel.addBinding(this, 'visible', { label: 'visible' }).on('change', () =>
        {
            this.setVisible(this.visible)
        })
    }
}
