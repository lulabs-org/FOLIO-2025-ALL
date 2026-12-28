import * as THREE from 'three/webgpu'
import { color as tslColor } from 'three/tsl'
import { Game } from '../Game.js'
import { MeshDefaultMaterial } from '../Materials/MeshDefaultMaterial.js'

/**
 * 月球车：只在月球上出现的载具外观
 *
 * 物理还是用玩家那辆车（悬挂/轮胎/操控完全不变），这里只做「换皮 + 轮子动画 + 跳跃」：
 * - 月球上：隐藏原来的跑车外观（world.visualVehicle.parts.chassis），
 *   把月球车的模型摆到同一个位置/朝向上；回地球反过来
 * - 四个轮子：前轮跟着方向盘转向，四轮按前进速度滚动
 * - 跳跃：月球上按空格（suspensions 动作）给车一个向上的冲量，落地才能再跳
 *
 * 模型来自用户提供的 MOON LANDER E-2000（ROVER.obj），已离线转成 GLB：
 * 去掉原模型的展示底座和环境球、车身按材质合并、四个轮子各自成组（轮心为组原点）、
 * 居中、底面压到 0、车长缩到 4.2 米。车头在模型 -X 侧，这里绕 Y 转 180° 对齐车辆 +X 前进方向。
 */
export class MoonRover
{
    static WHEEL_RADIUS = 0.639 // 与 GLB 里轮子的实际半径一致
    static JUMP_SPEED = 7.5      // 起跳初速度（米/秒）
    static JUMP_COOLDOWN = 700   // 两次跳跃的最小间隔（毫秒）

    constructor()
    {
        this.game = Game.getInstance()

        this.rotationY = Math.PI
        this.offsetY = - 0.995

        this.group = new THREE.Group()
        this.group.visible = false
        this.game.scene.add(this.group)

        this.pivot = new THREE.Group()
        this.pivot.rotation.y = this.rotationY
        this.pivot.position.y = this.offsetY
        this.group.add(this.pivot)

        this.wheelRoll = 0
        this.steerAngle = 0
        this.lastJumpAt = - Infinity
        this.wheels = null

        this.setModel()
        this.setInputs()

        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        }, 8)
    }

    setInputs()
    {
        // 空格 = 跳跃（只在月球上，落地才能跳）
        this.game.inputs.events.on('suspensions', (action) =>
        {
            if(action.active && this.isOnMoon())
                this.jump()
        })
    }

    isOnMoon()
    {
        return this.game.rocketTravel?.state === 'moon'
    }

    async setModel()
    {
        const compressed = !!import.meta.env.VITE_COMPRESSED
        const suffix = compressed ? '-compressed' : ''

        let resource

        try
        {
            resource = await this.game.resourcesLoader.load([
                [ 'roverModel', `rover/rover${suffix}.glb?cb=1`, 'gltf' ],
            ])
        }
        catch(error)
        {
            console.warn(`MoonRover > 月球车模型加载失败：${error}`)
            return
        }

        const model = resource.roverModel.scene.clone(true)

        model.traverse((child) =>
        {
            if(!child.isMesh)
                return

            child.castShadow = true
            child.receiveShadow = true

            // GLB 里是 PBR 材质，开进机库（没有直射太阳）会黑成剪影。
            // 换成游戏里通用的 MeshDefaultMaterial（自带打底光），室内外都看得见
            const source = Array.isArray(child.material) ? child.material[0] : child.material
            // GLB 里的颜色是按 PBR 提亮过的，这里压回正常反照率，避免在白色太阳下过曝
            const color = (source.color ?? new THREE.Color(0xffffff)).clone().multiplyScalar(0.55)

            child.material = new MeshDefaultMaterial({
                colorNode: tslColor(color),
                hasCoreShadows: false,
                hasLightBounce: false,
                hasWater: false,
                hasDropShadows: false,
            })
        })

        this.pivot.add(model)
        this.model = model

        // 轮子节点：wheelFL / wheelFR / wheelRL / wheelRR，各自带一个 spin 子组（绕 Z 滚动）
        this.wheels = { front: [], rear: [] }

        for(const name of ['wheelFL', 'wheelFR', 'wheelRL', 'wheelRR'])
        {
            const steer = model.getObjectByName(name)

            if(!steer)
                continue

            const spin = steer.getObjectByName(`${name}Spin`) ?? steer.children[0]

            if(!spin)
                continue

            const wheel = { steer, spin }

            if(name.startsWith('wheelF'))
                this.wheels.front.push(wheel)
            else
                this.wheels.rear.push(wheel)
        }
    }

    update()
    {
        const chassis = this.game.world.visualVehicle?.parts?.chassis
        const onMoon = this.isOnMoon()

        if(!chassis)
            return

        // 月球上换成月球车，地球上是原来的跑车
        chassis.visible = !onMoon

        if(!this.model)
            return

        this.group.visible = onMoon

        if(!onMoon)
            return

        this.group.position.copy(chassis.position)
        this.group.quaternion.copy(chassis.quaternion)

        this.updateWheels()
    }

    updateWheels()
    {
        if(!this.wheels)
            return

        const delta = this.game.ticker.delta
        const vehicle = this.game.physicalVehicle

        // 滚动：前进速度 / 轮半径
        const speed = vehicle?.forwardSpeed ?? 0
        this.wheelRoll += speed / MoonRover.WHEEL_RADIUS * delta

        // 转向：和物理车同一个方向盘值（steering 为负 = 打右）
        const targetSteer = (this.game.player.steering ?? 0) * this.game.physicalVehicle.steeringAmplitude
        this.steerAngle += (targetSteer - this.steerAngle) * Math.min(1, delta * 12)

        for(const wheel of this.wheels.front)
            wheel.steer.rotation.y = this.steerAngle

        for(const wheel of [...this.wheels.front, ...this.wheels.rear])
            wheel.spin.rotation.z = this.wheelRoll
    }

    /**
     * 跳跃：给底盘一个向上的冲量（四轮至少有一个着地才允许）
     */
    jump()
    {
        const vehicle = this.game.physicalVehicle
        const body = vehicle?.chassis?.physical?.body

        if(!body || vehicle.wheels.inContactCount === 0)
            return

        const now = performance.now()

        if(now - this.lastJumpAt < MoonRover.JUMP_COOLDOWN)
            return

        this.lastJumpAt = now

        const mass = body.mass() || 1

        body.applyImpulse({ x: 0, y: mass * MoonRover.JUMP_SPEED, z: 0 }, true)

        // 起跳带一点月尘
        const position = this.group.position
        const travel = this.game.rocketTravel

        if(travel?.spawnSmoke)
        {
            for(let i = 0; i < 6; i++)
            {
                const angle = Math.random() * Math.PI * 2
                const radius = 1.2 + Math.random() * 1.6

                travel.spawnSmoke(new THREE.Vector3(
                    position.x + Math.cos(angle) * radius,
                    position.y - 0.6,
                    position.z + Math.sin(angle) * radius,
                ), 1.2 + Math.random() * 0.8, 0.35)
            }
        }
    }
}
