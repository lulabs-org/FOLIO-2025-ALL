import * as THREE from 'three/webgpu'
import { attribute, color as tslColor, float as tslFloat, smoothstep, texture } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { Game } from '../Game.js'
import { MeshDefaultMaterial } from '../Materials/MeshDefaultMaterial.js'
import { ROCKET_SITE_CONFIG } from './rocketSiteConfig.js'

/**
 * 火箭模型只加载一次：地球发射场与月球发射台共用同一份塔台/火箭资源，
 * 第二个 RocketSite 直接复用第一个的 Promise，避免把 13MB 的塔台再解析一遍。
 */
let rocketModelsPromise = null

function loadRocketModels(_game)
{
    if(!rocketModelsPromise)
    {
        const compressed = !!import.meta.env.VITE_COMPRESSED
        const suffix = compressed ? '-compressed' : ''
        const cb = '?cb=1'

        rocketModelsPromise = _game.resourcesLoader.load([
            [ 'rocketModel', `rocket/rocket${suffix}.glb${cb}`, 'gltf' ],
            [ 'rocketTowerModel', `rocket/tower${suffix}.glb${cb}`, 'gltf' ],
        ])
    }

    return rocketModelsPromise
}

/**
 * 火箭发射场：发射塔台 + 火箭
 *
 * - 塔台取自「火箭发射」素材（原生 PBR 贴图，4096 贴图 + 56 万顶点），
 *   原本上面粘着一枚不能动的航天飞机，已按空间范围切掉（只留塔台和它的移动发射平台），
 *   减面压贴图后另存了 Draco 版（-compressed.glb）给 VITE_COMPRESSED=1 的线上包用
 * - 火箭来自单独的 OBJ 模型（Rockets.obj，Rhino 导出，不带贴图），
 *   离线转成 GLB 并给了一个素色材质，立在塔台平台顶面上
 * - 两件都在进入游戏后才异步加载（不在首屏资源里），加载失败只打日志、不影响进场
 * - 摆放参数全在 rocketSiteConfig.js：落点、缩放、火箭相对平台的偏移
 * - 落点原本是浅海，构造时先填一块圆形陆地（带 floor 碰撞），人和车都能站上去
 * - 贴地做法与指挥基地一致：直接读 world.floor 的 heightfield 顶点，
 *   因为构造时物理世界还没 step，射线打不到地面
 * - 材质不走 game.materials.updateObject（那套卡通配色会把写实贴图染成蓝紫），
 *   而是按 CommandBase 的做法给每个网格单独造「显示真实贴图颜色」的材质
 * - 塔台/火箭各有一个整体包围盒碰撞；火箭那一个是可显隐的（发射后要消失、3 分钟后刷新）
 * - 传 config 就能在别处复用（月球发射台）：rocketSiteConfig 里加 baseY 可跳过读地球地形
 */
export class RocketSite
{
    constructor(options = {})
    {
        this.game = Game.getInstance()
        this.config = options.config ?? ROCKET_SITE_CONFIG

        this.rocketVisible = true
        this.ready = false

        this.group = new THREE.Group()
        this.group.position.set(this.config.position.x, this.getBaseHeight(), this.config.position.z)
        this.group.rotation.y = this.config.rotationY ?? 0
        this.game.scene.add(this.group)

        // 落点原本是浅海，先填一块陆地出来（有碰撞，人能站上去）
        this.setLand()

        // 模型异步加载，别拖慢进场
        this.setModels()
    }

    /**
     * 落点的基准高度：填了陆地就用地块顶面，config 指定了 baseY 就用它，否则读地形高度。
     */
    getBaseHeight()
    {
        if(typeof this.config.baseY === 'number')
            return this.config.baseY

        const land = this.config.land

        if(land)
            return land.topY

        return this.getGroundHeight(this.config.position.x, this.config.position.z)
    }

    /**
     * 填海造陆：一块圆形平台，顶面略高于海面，侧面往下扎进海底。
     * 碰撞用固定圆柱（category=floor），这样射线贴地、角色/车都能正常站在上面。
     */
    setLand()
    {
        const land = this.config.land

        if(!land)
            return

        const { x, z } = this.config.position
        const height = land.depth + land.topY
        const bottomY = land.topY - height

        // 稍微做成下宽上窄，像堆积出来的陆地而不是一根柱子
        const geometry = new THREE.CylinderGeometry(land.radius, land.radius * 1.08, height, 48, 1)
        geometry.translate(0, land.topY - height * 0.5, 0)

        const material = new MeshDefaultMaterial({
            colorNode: tslColor(new THREE.Color(land.color)),
        })

        const mesh = new THREE.Mesh(geometry, material)
        mesh.position.set(x, 0, z)
        mesh.receiveShadow = true
        this.game.scene.add(mesh)

        this.game.physics.getPhysical({
            type: 'fixed',
            position: { x: x, y: land.topY - height * 0.5, z: z },
            colliders: [
                { shape: 'cylinder', parameters: [ height * 0.5, land.radius ], category: 'floor' },
            ],
        })

        this.land = mesh
        this.landBottom = bottomY
    }

    async setModels()
    {
        let resources

        try
        {
            resources = await loadRocketModels(this.game)
        }
        catch(error)
        {
            console.warn(`RocketSite > 火箭发射场模型加载失败：${error}`)
            return
        }

        // 第二个实例（月球）可能比第一个晚回来，加载 Promise 是同一份，这里只负责摆放
        if(this.models)
            return

        const { rocket, tower } = this.config

        // 塔台：底面贴地（模型自带移动发射平台，落下去就是它的底座）
        const towerModel = this.place(resources.rocketTowerModel, tower.scale, { x: 0, y: 0, z: 0 })
        this.group.add(towerModel)

        // 火箭：立在塔台平台顶面，位置对准原来那枚航天飞机站的地方
        const rocketModel = this.place(resources.rocketModel, rocket.scale, { x: rocket.position.x, y: rocket.offsetY ?? 0, z: rocket.position.z })
        this.group.add(rocketModel)

        this.models = { rocket: rocketModel, tower: towerModel }
        this.ready = true

        this.setColliders()
    }

    /**
     * 给塔台和火箭各套一个固定碰撞箱（按世界包围盒量，整体一个长方体）。
     * 火箭那一个单独记下来，发射后要能关掉（不然火箭飞走了，原地还留着一堵空气墙）。
     */
    setColliders()
    {
        this.group.updateMatrixWorld(true)

        this.towerPhysical = this.addCollider(this.models.tower)
        this.rocketPhysical = this.addCollider(this.models.rocket)
    }

    addCollider(_model)
    {
        const box = new THREE.Box3().setFromObject(_model)
        const size = box.getSize(new THREE.Vector3())
        const center = box.getCenter(new THREE.Vector3())

        if(size.x < 0.5 || size.y < 0.5 || size.z < 0.5)
            return null

        return this.game.physics.getPhysical({
            type: 'fixed',
            position: { x: center.x, y: center.y, z: center.z },
            colliders: [
                { shape: 'cuboid', parameters: [ size.x / 2, size.y / 2, size.z / 2 ], category: 'object' },
            ],
        })
    }

    /**
     * 火箭显隐（连同碰撞箱）。发射走之后藏起来，3 分钟刷新时再露出来。
     */
    setRocketVisible(_visible)
    {
        this.rocketVisible = _visible

        if(this.models?.rocket)
            this.models.rocket.visible = _visible

        if(this.rocketPhysical)
        {
            for(const collider of this.rocketPhysical.colliders)
                collider.setEnabled(_visible)
        }
    }

    /**
     * 发射升空时的竖向位移（相对塔台平台的基准位置）
     */
    setRocketLift(_lift)
    {
        const model = this.models?.rocket

        if(!model)
            return

        model.position.y = (this.config.rocket.offsetY ?? 0) + _lift
    }

    /**
     * 克隆一份模型、按目标缩放，并归一化成「x/z 居中、底面在 y=0」，
     * 再用一个包装组把它放到指定偏移。这样改缩放不用回头改位置。
     */
    place(_resource, _scale, _offset)
    {
        const model = _resource.scene.clone(true)

        model.traverse((child) =>
        {
            if(child.isMesh)
            {
                child.castShadow = true
                child.receiveShadow = true
            }
        })

        this.applyMaterials(model)

        // 先把缩放套上，再在未入场景的状态下量包围盒（此时世界矩阵只有自己这条链）
        model.scale.set(_scale.x ?? _scale, _scale.y ?? _scale, _scale.z ?? _scale)

        const wrapper = new THREE.Group()
        wrapper.add(model)
        wrapper.updateMatrixWorld(true)

        const box = new THREE.Box3().setFromObject(wrapper)
        const center = box.getCenter(new THREE.Vector3())

        model.position.x -= center.x
        model.position.z -= center.z
        model.position.y -= box.min.y

        wrapper.position.set(_offset.x, _offset.y, _offset.z)

        return wrapper
    }

    /**
     * 给写实模型造「显示真实贴图颜色」的材质。
     * 与 CommandBase 同一套：关掉 core shadow（背光面乘 shadowColor 的蓝紫）和
     * light bounce，保留投影接收，让模型坐得住地面。
     */
    applyMaterials(_model)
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
                hasDropShadows: true,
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
            else if(child.geometry?.attributes?.color)
            {
                // 火箭：顶点色烘的科技风涂装 + 发光。
                // 场景里只有一盏平行光、没有环境光，纯 PBR 的背光面会全黑，
                // 所以给整枚箭体压一层微弱自发光打底，青色条带再单独加强成霓虹
                const vertexColor = attribute('color')
                const glowMask = smoothstep(0.18, 0.45, vertexColor.b.sub(vertexColor.r))

                const material = new MeshStandardNodeMaterial()
                material.colorNode = vertexColor
                material.emissiveNode = vertexColor.mul(tslFloat(0.35)).add(vertexColor.mul(glowMask).mul(tslFloat(2.6)))
                material.metalness = 0.3
                material.roughness = 0.55

                child.material = material
                return
            }
            else
            {
                parameters.colorNode = tslColor(src.color ?? new THREE.Color(0xffffff))
                parameters.alphaNode = tslFloat(src.opacity ?? 1)
                parameters.transparent = !!src.transparent
            }

            const material = new MeshDefaultMaterial(parameters)
            material.map = src.map ?? null
            child.material = material
        })
    }

    /**
     * 读地形高度：floor 的 heightfield 顶点（与 CommandBase 一致）。
     */
    getGroundHeight(_x, _z)
    {
        const floor = this.game.world?.floor

        if(!floor?.physical?.colliders?.[0]?.shape?.heights)
            return 0

        const heights = floor.physical.colliders[0].shape.heights
        const rows = Math.round(Math.sqrt(heights.length))
        const size = this.game.terrain.size
        const indexX = Math.round(((_x / size) + 0.5) * (rows - 1))
        const indexZ = Math.round(((_z / size) + 0.5) * (rows - 1))

        return heights[indexZ + indexX * rows] ?? 0
    }
}
