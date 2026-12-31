import * as THREE from 'three/webgpu'
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js'
import { Game } from '../Game.js'
import { clamp, smallestAngle } from '../utilities/maths.js'

/**
 * 宇航员 NPC
 * ──────────────────────────────────────────
 * 用 character 资源（走 + 跑两段动画）克隆一个独立角色，
 * 放在丁浩宸地盘「航站楼北侧」的空地上，10 米范围内来回溜达，
 * 每次换目标点随机决定是走还是跑。
 */
export class Astronaut
{
    static CONFIG = {
        // 活动区域中心：航站楼北侧的站前空地
        // （原跑道位置已被航站楼占据，南侧是水下潟湖，所以放在楼北侧）
        center: { x: 20, z: - 43.2 },

        // 10 米活动范围
        radius: 10,

        // 航站楼带雨棚的包围盒北沿约 z = -46.2，地盘北界 -40.3，收在这条 5.9m 的空地里
        bounds: {
            minX: 14,
            maxX: 26,
            minZ: - 45,
            maxZ: - 41.5,
        },

        walkSpeed: 1.2,
        runSpeed: 3.2,
        turnEasing: 6,
    }

    constructor()
    {
        this.game = Game.getInstance()
        this.config = Astronaut.CONFIG

        const resource = this.game.resources.characterModel

        // 蒙皮模型必须用 SkeletonUtils.clone，普通 clone 的骨骼会指向原模型
        this.model = skeletonClone(resource.scene)

        this.model.traverse((child) =>
        {
            if(child.isMesh)
            {
                child.frustumCulled = false
                child.castShadow = true
                child.receiveShadow = true
            }
        })

        this.game.scene.add(this.model)

        // —— 动画：只有 Walk / Run ——
        this.mixer = new THREE.AnimationMixer(this.model)
        const walkClip = THREE.AnimationClip.findByName(resource.animations, 'Walk')
        const runClip = THREE.AnimationClip.findByName(resource.animations, 'Run')

        this.actions = {}
        if(walkClip) this.actions.walk = this.mixer.clipAction(walkClip)
        if(runClip) this.actions.run = this.mixer.clipAction(runClip)
        this.current = null

        // —— 状态 ——
        this.position = new THREE.Vector3(this.config.center.x, 0, this.config.center.z)
        this.target = new THREE.Vector3()
        this.yaw = Math.random() * Math.PI * 2
        this.speed = 0
        this.running = false

        this.model.position.copy(this.position)
        this.model.rotation.y = this.yaw
        this._placeOnGround()

        this._pickTarget()

        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        })
    }

    _pickTarget()
    {
        const { center, radius, bounds } = this.config
        const angle = Math.random() * Math.PI * 2
        const distance = radius * (0.35 + Math.random() * 0.65)

        this.target.set(
            clamp(center.x + Math.cos(angle) * distance, bounds.minX, bounds.maxX),
            0,
            clamp(center.z + Math.sin(angle) * distance, bounds.minZ, bounds.maxZ)
        )

        // 每一段路随机走 / 跑
        this.running = Math.random() < 0.35
    }

    _setAction(name)
    {
        if(!this.actions[name] || this.current === name)
            return

        const next = this.actions[name]
        const previous = this.actions[this.current]

        next.reset()
        next.setEffectiveWeight(1)
        next.fadeIn(0.25)
        next.play()

        if(previous)
            previous.fadeOut(0.25)

        this.current = name
    }

    _placeOnGround()
    {
        const groundHeight = this.game.airport?.getGroundHeight(this.model.position.x, this.model.position.z) ?? 0
        this.model.position.y = groundHeight
    }

    update()
    {
        const delta = Math.min(this.game.ticker.delta, 0.05)
        const model = this.model

        const deltaX = this.target.x - model.position.x
        const deltaZ = this.target.z - model.position.z
        const distance = Math.hypot(deltaX, deltaZ)

        // 到点了就挑下一个目标
        if(distance < 0.6)
            this._pickTarget()

        const targetSpeed = this.running ? this.config.runSpeed : this.config.walkSpeed
        this.speed += (targetSpeed - this.speed) * Math.min(1, delta * 4)

        if(distance > 0.001)
        {
            const directionX = deltaX / distance
            const directionZ = deltaZ / distance

            // 模型正面朝 +Z，所以 yaw = atan2(x, z)
            const targetYaw = Math.atan2(directionX, directionZ)
            this.yaw += smallestAngle(this.yaw, targetYaw) * Math.min(1, delta * this.config.turnEasing)

            model.position.x += directionX * this.speed * delta
            model.position.z += directionZ * this.speed * delta
        }

        this._placeOnGround()
        model.rotation.y = this.yaw

        // —— 动画 ——
        this._setAction(this.running ? 'run' : 'walk')

        const action = this.actions[this.current]
        if(action)
            action.timeScale = clamp(this.speed / (this.running ? this.config.runSpeed : this.config.walkSpeed), 0.4, 1.6)

        this.mixer.update(delta)
    }

    dispose()
    {
        this.game.scene.remove(this.model)
        this.mixer.stopAllAction()
    }
}
