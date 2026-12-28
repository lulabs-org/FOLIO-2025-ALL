import * as THREE from 'three/webgpu'
import { attribute, color as tslColor, float as tslFloat, positionWorld, texture, uniform } from 'three/tsl'
import { alea } from 'seedrandom'
import { Game } from '../Game.js'
import { MeshDefaultMaterial } from '../Materials/MeshDefaultMaterial.js'
import { RocketSite } from './RocketSite.js'
import { MoonBaseInterior } from './MoonBaseInterior.js'
import { MOON_CONFIG } from './moonConfig.js'

/**
 * 月球关卡
 *
 * - 灰色月面：程序化生成的陨石坑地形（碗 + 坑沿），顶点色把坑底压暗、坑沿提亮
 * - 碰撞：与视觉网格同一份高度数据做成 Rapier heightfield，车轮/人都能正常站上去
 * - 月球基地：一座半径 18 米、可开车进去的圆顶机库（门洞朝降落点），
 *   里面摆着地球那座指挥基地的同一份模型（commandbase.glb）当核心，都有碰撞箱
 * - 发射台：直接 new 一个 RocketSite（和地球同一套塔台/平台/火箭），带碰撞箱
 *
 * 整个月球挪到世界坐标 x = 9000，和地球互不干扰；渲染仍然用同一个 scene，
 * 所以光照/材质/雾都能直接复用，不用维护第二套渲染管线。
 */
export class Moon
{
    constructor()
    {
        this.game = Game.getInstance()
        this.config = MOON_CONFIG
        this.origin = new THREE.Vector3(this.config.origin.x, 0, this.config.origin.z)

        this.group = new THREE.Group()
        this.group.position.copy(this.origin)
        this.game.scene.add(this.group)

        this.setCraters()
        this.setTerrain()
        this.setBase()

        // 月球发射台（返回地球用）：复用地球那套 RocketSite，只是换一份配置
        this.pad = new RocketSite({ config: this.config.pad })

        // 指挥基地内部：门厅 + 食堂 + 游戏室（只能人形走进去，月球车进不去）
        this.interior = new MoonBaseInterior(this)
    }

    /* ------------------------------------------------------------------ */
    /* 地形数据                                                            */
    /* ------------------------------------------------------------------ */

    /**
     * 随机撒陨石坑。坑只长在「平整区」（基地/发射台/降落点）之外，
     * 相互之间还留一点间距，避免叠成一锅粥。
     */
    setCraters()
    {
        const terrain = this.config.terrain
        const rng = alea(terrain.seed)
        const half = terrain.size * 0.5 - 25

        this.craters = []

        for(let i = 0; i < terrain.craterCount * 6 && this.craters.length < terrain.craterCount; i++)
        {
            const x = (rng() - 0.5) * half * 2
            const z = (rng() - 0.5) * half * 2
            const radius = terrain.craterRadius.min + Math.pow(rng(), 2) * (terrain.craterRadius.max - terrain.craterRadius.min)

            // 平整区里不长坑
            if(this.getFlatten(x, z) < 0.999)
                continue

            // 离已有的坑太近就换一个位置
            let tooClose = false

            for(const crater of this.craters)
            {
                const distance = Math.hypot(crater.x - x, crater.z - z)

                if(distance < (crater.radius + radius) * 0.6)
                {
                    tooClose = true
                    break
                }
            }

            if(tooClose)
                continue

            const depth = radius * (terrain.craterDepthRatio.min + rng() * (terrain.craterDepthRatio.max - terrain.craterDepthRatio.min))

            this.craters.push({
                x,
                z,
                radius,
                depth,
                rim: radius * terrain.craterRimRatio * (0.6 + rng() * 0.8),
                // 坑沿稍微偏一点，不是标准同心圆（更像真实撞击）
                rimOffset: (rng() - 0.5) * 0.12,
            })
        }
    }

    /**
     * 平整系数：0 = 完全压平（基地/发射台/落点），1 = 正常地形。
     * 边缘留 10 米做过渡，免得压平区边上出现断崖。
     */
    getFlatten(_x, _z)
    {
        let flatten = 1

        for(const zone of this.config.flatZones)
        {
            const distance = Math.hypot(_x - zone.x, _z - zone.z)

            if(distance >= zone.radius + 10)
                continue

            const ratio = distance <= zone.radius ? 0 : (distance - zone.radius) / 10
            const smooth = ratio * ratio * (3 - 2 * ratio)

            flatten = Math.min(flatten, smooth)
        }

        return flatten
    }

    /**
     * 坑与坑之间的大起伏（几组错开的正弦，够自然又不费性能）
     */
    getUndulation(_x, _z)
    {
        return (
            Math.sin(_x * 0.052) * 0.45 +
            Math.sin(_z * 0.047 + 1.7) * 0.4 +
            Math.sin((_x + _z) * 0.021 + 4.1) * 0.55 +
            Math.sin((_x - _z) * 0.083 + 2.3) * 0.18
        ) * this.config.terrain.undulation
    }

    /**
     * 月面高度采样（月球本地坐标）
     * 返回高度和一个 −1…1 的“明暗倾向”：负数 = 坑底，正数 = 坑沿
     */
    getSample(_x, _z)
    {
        const flatten = this.getFlatten(_x, _z)

        if(flatten <= 0)
            return { height: 0, tint: 0 }

        let height = this.getUndulation(_x, _z) * flatten
        let tint = 0

        for(const crater of this.craters)
        {
            const dx = _x - crater.x
            const dz = _z - crater.z
            const distance = Math.hypot(dx, dz)
            const maxDistance = crater.radius * 1.4

            if(distance > maxDistance)
                continue

            const ratio = distance / crater.radius

            // 碗：中心最深，到坑沿归零
            if(ratio < 1)
            {
                const bowl = -(1 - ratio * ratio) * crater.depth
                height += bowl * flatten
                tint -= (1 - ratio * ratio) * 1.1
            }

            // 坑沿：在 ratio≈1 处鼓起来一圈
            const rimRatio = ratio - 1 - crater.rimOffset
            const rim = Math.exp(- Math.pow(rimRatio / 0.22, 2)) * crater.rim
            height += rim * flatten
            tint += (rim / Math.max(crater.rim, 0.001)) * 0.55
        }

        return { height, tint: THREE.MathUtils.clamp(tint, -1, 1) }
    }

    /* ------------------------------------------------------------------ */
    /* 地形网格 + 碰撞                                                      */
    /* ------------------------------------------------------------------ */

    setTerrain()
    {
        const terrain = this.config.terrain
        const rows = terrain.subdivisions + 1
        const colors = terrain.colors

        const geometry = new THREE.PlaneGeometry(terrain.size, terrain.size, terrain.subdivisions, terrain.subdivisions)
        geometry.rotateX(- Math.PI * 0.5)

        const position = geometry.attributes.position
        const colorArray = new Float32Array(position.count * 3)
        const heights = new Float32Array(position.count)

        const baseColor = new THREE.Color(colors.base)
        const lowColor = new THREE.Color(colors.low)
        const highColor = new THREE.Color(colors.high)
        const color = new THREE.Color()

        const rng = alea(`${terrain.seed}-speckle`)

        for(let iz = 0; iz < rows; iz++)
        {
            for(let ix = 0; ix < rows; ix++)
            {
                const index = iz * rows + ix
                const x = position.getX(index)
                const z = position.getZ(index)
                const sample = this.getSample(x, z)

                position.setY(index, sample.height)

                // Rapier 的 heightfield 索引是 heights[x * rows + z]
                heights[ix * rows + iz] = sample.height

                color.copy(baseColor)

                if(sample.tint < 0)
                    color.lerp(lowColor, Math.min(1, - sample.tint) * 0.85)
                else
                    color.lerp(highColor, Math.min(1, sample.tint) * 0.6)

                const speckle = 0.92 + rng() * 0.16
                colorArray[index * 3 + 0] = color.r * speckle
                colorArray[index * 3 + 1] = color.g * speckle
                colorArray[index * 3 + 2] = color.b * speckle
            }
        }

        geometry.setAttribute('color', new THREE.BufferAttribute(colorArray, 3))
        geometry.computeVertexNormals()

        this.heights = heights

        const vertexColor = attribute('color')
        const grain = texture(this.game.noises.perlin, positionWorld.xz.mul(0.06)).r

        const material = new MeshDefaultMaterial({
            colorNode: vertexColor.mul(grain.mul(0.3).add(0.85)),
            hasCoreShadows: false,
            hasLightBounce: false,
            hasWater: false,
            hasDropShadows: true,
            hasFog: true,
        })

        const mesh = new THREE.Mesh(geometry, material)
        mesh.receiveShadow = true
        this.group.add(mesh)
        this.mesh = mesh

        this.setTerrainCollider()
    }

    setTerrainCollider()
    {
        const terrain = this.config.terrain

        this.game.physics.getPhysical({
            type: 'fixed',
            position: { x: this.origin.x, y: 0, z: this.origin.z },
            friction: 0.7,
            restitution: 0,
            colliders: [
                {
                    shape: 'heightfield',
                    parameters: [
                        terrain.subdivisions,
                        terrain.subdivisions,
                        this.heights,
                        { x: terrain.size, y: 1, z: terrain.size },
                    ],
                    category: 'floor',
                },
            ],
        })
    }

    /**
     * 按世界坐标读月面高度（双线性插值，和 heightfield 用同一份数据）
     */
    getGroundHeight(_x, _z)
    {
        const terrain = this.config.terrain
        const rows = terrain.subdivisions + 1

        const localX = _x - this.origin.x
        const localZ = _z - this.origin.z
        const gridX = THREE.MathUtils.clamp((localX / terrain.size + 0.5) * terrain.subdivisions, 0, terrain.subdivisions - 1)
        const gridZ = THREE.MathUtils.clamp((localZ / terrain.size + 0.5) * terrain.subdivisions, 0, terrain.subdivisions - 1)

        const x0 = Math.floor(gridX)
        const z0 = Math.floor(gridZ)
        const x1 = x0 + 1
        const z1 = z0 + 1
        const fx = gridX - x0
        const fz = gridZ - z0

        const h00 = this.heights[x0 * rows + z0]
        const h10 = this.heights[x1 * rows + z0]
        const h01 = this.heights[x0 * rows + z1]
        const h11 = this.heights[x1 * rows + z1]

        return (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz
    }

    /* ------------------------------------------------------------------ */
    /* 月球基地                                                            */
    /* ------------------------------------------------------------------ */

    setBase()
    {
        this.buildHangar()
        this.setBaseCore()
    }

    /**
     * 可进入的大圆顶机库：弧形墙 + 穹顶 + 室内地面 + 门框 + 灯带
     * 门洞朝降落点，墙按小方块切成碰撞体，门口留空——车能直接开进去。
     */
    buildHangar()
    {
        const config = this.config.base
        const hangar = config.hangar
        const base = config.position
        const landing = this.config.landing.position

        const radius = hangar.radius
        const wallHeight = hangar.wallHeight
        const doorHalf = hangar.doorHalfAngle

        // 门洞朝向降落点
        const doorCenter = Math.atan2(landing.x - base.x, landing.z - base.z)
        const thetaStart = doorCenter + doorHalf
        const thetaLength = Math.PI * 2 - doorHalf * 2

        const shellMaterial = new MeshDefaultMaterial({
            colorNode: tslColor(new THREE.Color(hangar.color)),
            hasCoreShadows: false,
            hasLightBounce: false,
            hasWater: false,
            hasDropShadows: false,
            side: THREE.DoubleSide,
        })
        const wallMaterial = new MeshDefaultMaterial({
            colorNode: tslColor(new THREE.Color(hangar.wallColor ?? hangar.color)),
            hasCoreShadows: false,
            hasLightBounce: false,
            hasWater: false,
            hasDropShadows: false,
            side: THREE.DoubleSide,
        })
        const skirtMaterial = new MeshDefaultMaterial({
            colorNode: tslColor(new THREE.Color(hangar.skirtColor ?? hangar.innerColor)),
            hasCoreShadows: false,
            hasLightBounce: false,
            hasWater: false,
            hasDropShadows: false,
            side: THREE.DoubleSide,
        })
        const floorMaterial = new MeshDefaultMaterial({
            colorNode: tslColor(new THREE.Color(hangar.floorColor)),
            hasCoreShadows: false,
            hasLightBounce: false,
            hasWater: false,
            hasDropShadows: false,
            side: THREE.DoubleSide,
        })
        const frameMaterial = new MeshDefaultMaterial({
            colorNode: tslColor(new THREE.Color(hangar.innerColor)),
            hasCoreShadows: false,
            hasLightBounce: false,
            hasWater: false,
            hasDropShadows: false,
        })
        const glowMaterial = new THREE.MeshBasicNodeMaterial({
            color: new THREE.Color(hangar.glowColor).multiplyScalar(2.1),
        })

        // 墙（留出门洞）
        const wall = new THREE.Mesh(
            new THREE.CylinderGeometry(radius, radius, wallHeight, 72, 1, true, thetaStart, thetaLength),
            wallMaterial,
        )
        wall.position.set(base.x, wallHeight * 0.5, base.z)
        wall.castShadow = true
        wall.receiveShadow = true
        this.group.add(wall)

        // 底部裙边：把建筑“压”在月面上，别像一颗浮着的蛋
        const skirt = new THREE.Mesh(
            new THREE.CylinderGeometry(radius + 0.35, radius + 0.7, 1.6, 72, 1, true, thetaStart, thetaLength),
            skirtMaterial,
        )
        skirt.position.set(base.x, 0.8, base.z)
        skirt.castShadow = true
        this.group.add(skirt)

        // 墙面竖向肋条，破一下大白墙
        const ribStep = thetaLength / 8

        for(let i = 0; i < 8; i++)
        {
            const angle = thetaStart + (i + 0.5) * ribStep
            const rib = new THREE.Mesh(new THREE.BoxGeometry(0.7, wallHeight + 0.4, 1.1), frameMaterial)
            rib.position.set(
                base.x + Math.sin(angle) * (radius + 0.12),
                (wallHeight + 0.4) * 0.5,
                base.z + Math.cos(angle) * (radius + 0.12),
            )
            rib.rotation.y = angle
            rib.castShadow = true
            this.group.add(rib)
        }

        // 穹顶
        const dome = new THREE.Mesh(
            new THREE.SphereGeometry(radius, 72, 36, 0, Math.PI * 2, 0, Math.PI * 0.5),
            shellMaterial,
        )
        dome.position.set(base.x, wallHeight, base.z)
        dome.scale.y = hangar.domeHeightRatio ?? 1
        dome.castShadow = true
        dome.receiveShadow = true
        this.group.add(dome)

        // 室内地面（月面本来是平的，这里铺一层浅色地板）
        const floor = new THREE.Mesh(new THREE.CircleGeometry(radius - 0.3, 72), floorMaterial)
        floor.rotation.x = - Math.PI * 0.5
        floor.position.set(base.x, 0.04, base.z)
        this.group.add(floor)

        // 门框：两根立柱 + 横梁
        const doorWidth = 2 * radius * Math.sin(doorHalf)
        const chord = radius * Math.cos(doorHalf)

        for(const side of [ -1, 1 ])
        {
            const angle = doorCenter + side * doorHalf
            const column = new THREE.Mesh(new THREE.BoxGeometry(1.5, wallHeight + 1.6, 1.5), frameMaterial)
            column.position.set(
                base.x + Math.sin(angle) * radius,
                (wallHeight + 1.6) * 0.5,
                base.z + Math.cos(angle) * radius,
            )
            column.rotation.y = angle
            column.castShadow = true
            this.group.add(column)

            // 镜头避障用的障碍物
            if(this.game.view)
                this.game.view.obstacles.push(column)
        }

        const header = new THREE.Mesh(new THREE.BoxGeometry(doorWidth + 1.8, 1.3, 1.5), frameMaterial)
        header.position.set(
            base.x + Math.sin(doorCenter) * chord,
            wallHeight + 0.35,
            base.z + Math.cos(doorCenter) * chord,
        )
        header.rotation.y = doorCenter
        header.castShadow = true
        this.group.add(header)

        // 镜头避障：车开进机库时镜头会被墙/穹顶挡住，注册进去让 View 把镜头拉近。
        // 穹顶用低模不可见代理，避免每帧对 5k 面做射线检测
        if(this.game.view)
        {
            const domeProxy = new THREE.Mesh(
                new THREE.SphereGeometry(radius, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.5),
                new THREE.MeshBasicMaterial(),
            )
            domeProxy.position.copy(dome.position)
            domeProxy.scale.y = dome.scale.y
            domeProxy.visible = false
            this.group.add(domeProxy)

            this.game.view.obstacles.push(wall, domeProxy, header)
        }

        // 灯带：墙顶一圈 + 门口两条竖灯 + 地面一圈（把视觉焦点收到中间的核心上）
        const ring = new THREE.Mesh(new THREE.TorusGeometry(radius - 0.6, 0.1, 8, 96), glowMaterial)
        ring.rotation.x = - Math.PI * 0.5
        ring.position.set(base.x, wallHeight - 0.9, base.z)
        this.group.add(ring)

        const floorRing = new THREE.Mesh(new THREE.TorusGeometry(7, 0.09, 8, 64), glowMaterial)
        floorRing.rotation.x = - Math.PI * 0.5
        floorRing.position.set(base.x, 0.12, base.z)
        this.group.add(floorRing)

        for(const side of [ -1, 1 ])
        {
            const angle = doorCenter + side * (doorHalf - 0.05)
            const bar = new THREE.Mesh(new THREE.BoxGeometry(0.16, wallHeight - 0.8, 0.16), glowMaterial)
            bar.position.set(
                base.x + Math.sin(angle) * (radius - 0.55),
                (wallHeight - 0.8) * 0.5 + 0.4,
                base.z + Math.cos(angle) * (radius - 0.55),
            )
            this.group.add(bar)
        }

        // 墙体碰撞：沿弧线切成小方块（门洞那段压根没生成）
        const segmentAngle = thetaLength / hangar.wallSegments
        const halfWidth = radius * segmentAngle * 0.52
        const halfHeight = wallHeight * 0.5
        const halfThickness = hangar.wallThickness * 0.5

        this.wallColliders = []

        for(let i = 0; i < hangar.wallSegments; i++)
        {
            const angle = thetaStart + (i + 0.5) * segmentAngle
            const quaternion = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), angle)

            this.wallColliders.push({
                shape: 'cuboid',
                parameters: [ halfWidth, halfHeight, halfThickness ],
                position: { x: Math.sin(angle) * radius, y: halfHeight, z: Math.cos(angle) * radius },
                quaternion: { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w },
                category: 'object',
            })
        }

        this.game.physics.getPhysical({
            type: 'fixed',
            position: { x: this.origin.x + base.x, y: 0, z: this.origin.z + base.z },
            colliders: this.wallColliders,
        })
    }

    /**
     * 机库中央的指挥基地（DeepTutor）模型：当核心摆件，带碰撞箱
     */
    setBaseCore()
    {
        const resource = this.game.resources.commandBaseModel

        if(!resource?.scene)
        {
            console.warn('Moon > 指挥基地模型缺失，月球基地跳过')
            return
        }

        const config = this.config.base
        const core = config.core
        const model = resource.scene.clone(true)

        model.traverse((child) =>
        {
            if(child.isMesh)
            {
                child.castShadow = true
                child.receiveShadow = true
            }
        })

        // 机库内部被穹顶挡着，关掉接收阴影，免得整座核心黑成一片。
        // 同时挂一个淡出 uniform：玩家走进基地内部时把外壳化掉（露出里面自己搭的舱室）
        this.coreFade = uniform(1)
        this.applyMaterials(model, false, this.coreFade)

        model.scale.setScalar(core.scale)

        if(typeof core.rotationY === 'number')
            model.rotation.y = core.rotationY

        // 先量一次包围盒，把模型最低点压到月面上（平整区高度是 0）
        const groundY = this.getGroundHeight(
            this.origin.x + config.position.x + core.offset.x,
            this.origin.z + config.position.z + core.offset.z,
        )
        const box = new THREE.Box3().setFromObject(model)

        model.position.set(config.position.x + core.offset.x, groundY - box.min.y * core.scale, config.position.z + core.offset.z)
        this.group.add(model)

        this.group.updateMatrixWorld(true)
        this.base = model

        // 碰撞不再用“一整块长方体”：里面要能走人，墙体/家具的碰撞箱由 MoonBaseInterior 提供。
        // 这里只留一个镜头避障代理（核心有 14 万面，不能直接拿去做射线检测）
        const worldBox = new THREE.Box3().setFromObject(model)
        const center = worldBox.getCenter(new THREE.Vector3())
        const size = worldBox.getSize(new THREE.Vector3())

        if(this.game.view)
        {
            const proxy = new THREE.Mesh(new THREE.BoxGeometry(size.x, size.y, size.z), new THREE.MeshBasicMaterial())
            proxy.position.copy(center)
            proxy.visible = false
            this.game.scene.add(proxy)
            this.game.view.obstacles.push(proxy)
        }
    }

    /**
     * 和地球上的指挥基地/发射场同一套材质处理：显示真实贴图颜色，关掉蓝紫背光
     */
    applyMaterials(_model, _hasDropShadows = true, _fade = null)
    {
        _model.traverse((child) =>
        {
            if(!child.isMesh)
                return

            const src = Array.isArray(child.material) ? child.material[0] : child.material

            const parameters = {
                hasCoreShadows: false,
                hasLightBounce: false,
                hasWater: false,
                hasDropShadows: _hasDropShadows,
                hasFog: true,
            }

            if(src.map)
            {
                src.map.colorSpace = THREE.SRGBColorSpace
                parameters.colorNode = texture(src.map).rgb

                if(src.alphaMap)
                {
                    parameters.alphaNode = texture(src.alphaMap).g
                    parameters.transparent = true
                }
                else
                {
                    parameters.alphaNode = tslFloat(src.opacity ?? 1)
                    parameters.transparent = !!src.transparent
                }
            }
            else
            {
                parameters.colorNode = tslColor(src.color ?? new THREE.Color(0xffffff))
                parameters.alphaNode = tslFloat(src.opacity ?? 1)
                parameters.transparent = !!src.transparent
            }

            // 剖视淡出：alphaNode 乘一个 0…1 的 uniform，淡到 0.1 以下时整个网格被 discard
            if(_fade)
            {
                parameters.alphaNode = parameters.alphaNode.mul(_fade)
                parameters.transparent = true
            }

            const material = new MeshDefaultMaterial(parameters)
            material.map = src.map ?? null
            child.material = material
        })
    }

    /* ------------------------------------------------------------------ */
    /* 供飞行系统用的坐标                                                   */
    /* ------------------------------------------------------------------ */

    /**
     * 从地球飞来的火箭的降落点（世界坐标，y 取月面高度）
     */
    getLandingPosition()
    {
        const x = this.origin.x + this.config.landing.position.x
        const z = this.origin.z + this.config.landing.position.z

        return new THREE.Vector3(x, this.getGroundHeight(x, z), z)
    }

    /**
     * 玩家落地后站的位置（火箭旁边，不会和火箭/基地卡在一起）
     */
    getPlayerPosition()
    {
        const x = this.origin.x + this.config.landing.position.x + this.config.playerOffset.x
        const z = this.origin.z + this.config.landing.position.z + this.config.playerOffset.z

        return new THREE.Vector3(x, this.getGroundHeight(x, z) + 1.2, z)
    }
}
