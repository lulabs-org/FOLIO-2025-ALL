import * as THREE from 'three/webgpu'
import { color as tslColor, float as tslFloat, Fn, texture, uv, vec3, vec4 } from 'three/tsl'
import { Game } from '../Game.js'
import { InteractivePoints } from '../InteractivePoints.js'
import { MeshDefaultMaterial } from '../Materials/MeshDefaultMaterial.js'

/**
 * 叶老师的烧烤摊（NPC）
 *
 * - 模型：static/bbq/bbqStall(.compressed).glb（原模 150 万面 / 81MB，经 scripts/bbq-prepare.js
 *   减面到 3 万面、贴图压到 1024 JPEG；原始尺寸 0.85 × 0.61 × 0.74m 微缩件）
 * - 位置：叶俊（叶老师）地盘（x∈[-42,10], z∈[-8,22]）内，主直道东侧土黄路肩，
 *   出生点 (-9, 8) 东南侧约 5m；正面（摊车+菜单牌）朝西，正对主直道
 * - 大小：缩放到总高 1.75m（约 x2.85），摊车宽约 2.4m、深约 2.1m，与角色/车辆比例合适
 * - 贴地：读 world.floor 的 heightfield 顶点（构造时物理世界还没 step，射线打不到地面）
 * - 碰撞：固定 cuboid（复用 CommandBase 的做法，水平收 10% 免得隐形墙先于外观碰到人）
 * - 交互：头顶常驻名牌（始终面向相机）；靠近 2.5m 出现「按 E 点串烤串」，随机弹台词
 */

const LINES = [
    '炭火正旺！烤串十积分一串，管饱不管辣。',
    '同学，来两串？鸡翅刚出炉，还滋滋冒油呢。',
    '叶老师亲自掌勺——在我的地盘摆摊，没人敢收保护费。',
    '烤茄子、烤韭菜、烤香肠，菜单在牌子上，随便点。',
    '吃好喝好，吃饱了才有力气去别人的地盘兜风。',
]

export class BbqStall
{
    constructor()
    {
        this.game = Game.getInstance()

        this.config = {
            // 叶俊地盘内主直道东侧路肩（路面 x∈[-16.5,-6.5]，路肩 tan 带 x∈[-6.5,-3.6]）
            position: { x: - 4.8, z: 11.5 },
            // 摊车正面（混元风格模型正面朝 -Z）转到朝西，正对主直道和出生点
            rotationY: Math.PI / 2,
            // 缩放目标：摊车 + 菜单牌总高 1.75m（原模高 0.614m → x2.85）
            targetHeight: 1.75,
            // 碰撞体水平收缩系数
            colliderShrink: 0.9,
            // 交互点 / 名牌离地高度
            pointHeight: 1.45,
            labelHeight: 2.35,
        }

        this.groundY = this.getGroundHeight(this.config.position.x, this.config.position.z)

        this.setGroup()
        this.loadModel()
        this.setLabel()
        this.setInteraction()
        this.setDebug()

        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        }, 7)
    }

    /**
     * 与 CommandBase 同一套读取方式：直接读 floor 的 heightfield 顶点，
     * 因为构造时物理世界还没 step 过，castRay 打不到地面。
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

    setGroup()
    {
        this.group = new THREE.Group()
        this.group.position.set(this.config.position.x, this.groundY, this.config.position.z)
        this.group.rotation.y = this.config.rotationY
        this.game.scene.add(this.group)
    }

    loadModel()
    {
        const suffix = import.meta.env.VITE_COMPRESSED ? '-compressed' : ''

        this.game.resourcesLoader
            .load([
                [ 'bbqStallModel', `bbq/bbqStall${suffix}.glb?cb=1`, 'gltf' ],
            ])
            .then((resources) =>
            {
                this.game.resources.bbqStallModel = resources.bbqStallModel
                this.addModel(resources.bbqStallModel.scene)
            })
            .catch((error) =>
            {
                console.warn('BbqStall > 烧烤摊模型加载失败', error)
            })
    }

    addModel(_source)
    {
        const model = _source.clone(true)

        model.traverse((child) =>
        {
            if(child.isMesh)
            {
                child.castShadow = true
                child.receiveShadow = true
                child.frustumCulled = false
            }
        })

        this.applyMaterials(model)

        // 未缩放时量一次包围盒，按目标总高求缩放
        const rawBox = new THREE.Box3().setFromObject(model)
        const rawSize = rawBox.getSize(new THREE.Vector3())
        const scale = this.config.targetHeight / Math.max(rawSize.y, 0.0001)
        model.scale.setScalar(scale)

        // 缩放后重新量包围盒，把底面中心对齐到 group 原点（group 已负责位置与朝向）
        model.updateMatrixWorld(true)
        const box = new THREE.Box3().setFromObject(model)
        model.position.set(
            - (box.min.x + box.max.x) * 0.5,
            - box.min.y,
            - (box.min.z + box.max.z) * 0.5
        )

        this.model = model
        this.group.add(model)

        this.setCollider()
    }

    /**
     * 写实贴图模型不走 game.materials.updateObject：那套卡通材质会把背光面染成蓝紫
     * 并给材质名缓存，混元/写实资产用 CommandBase 同款「真颜色」材质。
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
                parameters.alphaNode = tslFloat(src.opacity ?? 1)
            }
            else
            {
                parameters.colorNode = tslColor(src.color ?? new THREE.Color(0xffffff))
                parameters.alphaNode = tslFloat(src.opacity ?? 1)
            }

            parameters.transparent = !!src.transparent

            const material = new MeshDefaultMaterial(parameters)
            material.map = src.map ?? null
            child.material = material
        })
    }

    /**
     * 固定碰撞箱：量缩放后的世界包围盒，水平收 10%。
     */
    setCollider()
    {
        this.group.updateMatrixWorld(true)
        const box = new THREE.Box3().setFromObject(this.group)
        const center = box.getCenter(new THREE.Vector3())
        const size = box.getSize(new THREE.Vector3())
        const shrink = this.config.colliderShrink

        this.box = box
        this.size = size

        this.game.objects.add(
            null,
            {
                type: 'fixed',
                position: center,
                rotation: new THREE.Quaternion(),
                colliders: [ { shape: 'cuboid', parameters: [ size.x * shrink / 2, size.y / 2, size.z * shrink / 2 ], category: 'object' } ],
                onCollision: (force, position) =>
                {
                    this.game.audio.groups.get('hitDefault').playRandomNext(force, position)
                }
            }
        )
    }

    setLabel()
    {
        // 画布：黑底白字，红色通道当 alpha 用（与 Agent 名牌同一套做法）
        const width = 512
        const height = 160
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height

        const context = canvas.getContext('2d')
        context.fillStyle = '#000000'
        context.fillRect(0, 0, width, height)

        context.textAlign = 'center'
        context.textBaseline = 'middle'
        context.fillStyle = '#ffffff'

        context.font = `700 56px "Nunito", "PingFang SC", "Microsoft YaHei", sans-serif`
        context.fillText('叶老师的烧烤摊', width * 0.5, height * 0.36)

        context.font = `700 34px "Amatic SC", sans-serif`
        context.fillText('BBQ STALL', width * 0.5, height * 0.74)

        const labelTexture = new THREE.Texture(canvas)
        labelTexture.minFilter = THREE.LinearFilter
        labelTexture.magFilter = THREE.LinearFilter
        labelTexture.generateMipmaps = false
        labelTexture.needsUpdate = true

        const labelMaterial = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false })
        labelMaterial.outputNode = Fn(() =>
        {
            const mask = texture(labelTexture, uv()).r
            return vec4(vec3(1.0, 0.72, 0.36).mul(2), mask)
        })()

        this.label = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 0.8125), labelMaterial)
        this.label.renderOrder = 5
        this.label.position.set(this.config.position.x, this.groundY + this.config.labelHeight, this.config.position.z)
        this.game.scene.add(this.label)
    }

    setInteraction()
    {
        // 交互点放在摊车正面（西侧，朝主直道），玩家站在路上就能按 E
        const pointX = this.config.position.x - 1.05 - 0.35

        this.interactivePoint = this.game.interactivePoints.create(
            new THREE.Vector3(pointX, this.groundY + this.config.pointHeight, this.config.position.z),
            '叶老师的烧烤摊 — 按 E 点串烤串',
            InteractivePoints.ALIGN_LEFT,
            InteractivePoints.STATE_CONCEALED,
            () =>
            {
                this.talk()
            },
            () =>
            {
                this.game.inputs.interactiveButtons.addItems([ 'interact' ])
            },
            () =>
            {
                this.game.inputs.interactiveButtons.removeItems([ 'interact' ])
            },
            () =>
            {
                this.game.inputs.interactiveButtons.removeItems([ 'interact' ])
            }
        )
    }

    talk()
    {
        const line = LINES[Math.floor(Math.random() * LINES.length)]

        this.game.notifications.show(/* html */`
            <div class="top">
                <div class="title">叶老师的烧烤摊</div>
            </div>
            <div class="bottom">
                <div class="description">${line}</div>
            </div>
        `, '', 4)
    }

    update()
    {
        if(this.label)
            this.label.quaternion.copy(this.game.view.camera.quaternion)
    }

    setDebug()
    {
        if(!this.game.debug.active)
            return

        const debugPanel = this.game.debug.panel.addFolder({
            title: '🍢 BBQ Stall',
            expanded: false,
        })

        debugPanel.addButton({ title: 'say something' }).on('click', () =>
        {
            this.talk()
        })

        debugPanel.addBinding(this.group, 'visible', { label: 'visible' })
    }
}
