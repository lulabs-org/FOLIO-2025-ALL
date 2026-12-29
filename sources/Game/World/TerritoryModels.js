import * as THREE from 'three/webgpu'
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js'
import { Game } from '../Game.js'

/**
 * 「划地盘」领地摆件（数据驱动、纯视觉）
 * 读取 static/territory/territory.json 各领地的 models 字段，把装饰模型摆进领地：
 *   { "file": "umbrellaLady-rigged.glb", "x": -54, "z": 8, "scale": 1.6, "rotationY": 1.1, "yOffset": 0, "animation": "idle" }
 * 模型经 scripts/territory-model-prepare.js 减重后放在 static/territory/（底面在 y=0），
 * 绑骨版（Grab3D Auto-Rig 导出，Mixamo 骨骼命名 + CC0 动画）直接用，不可再跑减重脚本（会破坏蒙皮）；
 * 运行期只做缩放/朝向/射线贴地，改摆件只改 territory.json，无需动代码。
 * 配 animation 字段（clip 名，大小写不敏感，缺省 idle）则循环播放，不配则静态摆放。
 *
 * - 贴地复用「地面」分类碰撞体（Floor 大地 + TerritoryGround 地板），只接受 floor 分类，
 *   避免射线打到树干/灯柱把摆件顶飞；地板碰撞体异步创建，手动刷新 queryPipeline 并等帧重试
 * - 纯视觉：模型名不含 physical，addFromModel 不创建碰撞体，玩家可穿过（与围栏同约定）
 */
export class TerritoryModels
{
    constructor()
    {
        this.game = Game.getInstance()
        this.items = []
        this.mixers = []
        this.visible = true

        this.game.ticker.events.on('tick', () =>
        {
            for(const mixer of this.mixers)
                mixer.update(this.game.ticker.deltaScaled)
        }, 6)

        this.setFromDescription()
    }

    async setFromDescription()
    {
        let description = null
        try
        {
            const response = await fetch('territory/territory.json?cb=1')
            if(response.ok)
                description = await response.json()
        }
        catch(error)
        {
            // 尚未配置领地，静默跳过
        }

        const territories = description?.territories ?? []

        for(const territory of territories)
            for(const model of territory.models ?? [])
                await this.addModel(model)

        if(this.items.length)
            this.setDebug()
    }

    async addModel(_description)
    {
        const file = _description.file
        if(!file)
            return

        let resource = null
        try
        {
            const resources = await this.game.resourcesLoader.load([
                [ `territoryModel_${file}`, `territory/${file}?cb=1`, 'gltf' ]
            ])
            resource = resources[`territoryModel_${file}`]
        }
        catch(error)
        {
            console.log(`TerritoryModels > Couldn't load ${file}: ${error}`)
            return
        }

        if(!resource)
            return

        const x = _description.x ?? 0
        const z = _description.z ?? 0

        // 绑骨模型用 SkeletonUtils.clone（普通 clone 会共享骨骼导致蒙皮错乱），无骨骼时行为等同普通 clone
        const model = skeletonClone(resource.scene)
        model.scale.setScalar(_description.scale ?? 1)
        model.rotation.y = _description.rotationY ?? 0

        // 领地地板碰撞体由 TerritoryGround 异步创建，且 queryPipeline 只在 world.step() 重建，
        // 手动刷新并等帧重试，直到射线命中地面（同 TerritoryGround 的做法）
        let groundY = null
        for(let attempt = 0; attempt < 30; attempt++)
        {
            this.game.physics.world.queryPipeline.update(this.game.physics.world.colliders)
            groundY = this.getGroundElevation(x, z)

            if(groundY !== null)
                break

            await new Promise((resolve) => requestAnimationFrame(resolve))
        }

        model.position.set(x, (groundY ?? 0) + (_description.yOffset ?? 0), z)

        const object = this.game.objects.addFromModel(model, {}, {})
        this.items.push({ model: model, object: object })

        this.setAnimation(model, resource, _description.animation)
    }

    setAnimation(_model, _resource, _name)
    {
        if(!_resource.animations?.length || _name === false)
            return

        const clips = _resource.animations
        const wanted = (_name ?? 'idle').toLowerCase()
        const clip = clips.find((clip) => clip.name.toLowerCase() === wanted) ?? clips[0]

        // 蒙皮网格的包围盒不随姿势更新，关掉视锥裁剪防止动作中被误剪（同 Spiderman）
        _model.traverse((child) =>
        {
            if(child.isSkinnedMesh)
                child.frustumCulled = false
        })

        const mixer = new THREE.AnimationMixer(_model)
        const action = mixer.clipAction(clip)
        action.setLoop(THREE.LoopRepeat)
        action.play()
        this.mixers.push(mixer)
    }

    getGroundElevation(_x, _z)
    {
        const startY = 50
        const ray = new this.game.RAPIER.Ray({ x: _x, y: startY, z: _z }, { x: 0, y: - 1, z: 0 })

        // 只接受「地面」分类碰撞体，否则射线会打到树干/灯柱等高大碰撞体（与 TerritoryGround 同款过滤）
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
        for(const item of this.items)
            item.model.visible = _visible
    }

    setDebug()
    {
        if(!this.game.debug.active)
            return

        const debugPanel = this.game.debug.panel.addFolder({
            title: '🗿 Territory Models',
            expanded: false
        })

        debugPanel.addBinding(this, 'visible', { label: 'visible' }).on('change', () =>
        {
            this.setVisible(this.visible)
        })
    }
}