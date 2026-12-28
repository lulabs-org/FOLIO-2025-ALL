import * as THREE from 'three/webgpu'
import { Account } from './Account.js'
import { Game } from './Game.js'
import { Player } from './Player.js'

/**
 * 其他玩家（多对多）
 *
 * 多人服务只转发位置：每 100ms 把自己的坐标/朝向发上去，收到 presence 时
 * 为每个别人准备一个替身（胶囊身体 + 头 + 名牌），位置做插值，避免 250ms
 * 一次的网络更新看起来一跳一跳。
 *
 * 替身是独立的简化模型，不克隆主角的骨骼模型：克隆 SkinnedMesh 需要额外的
 * 骨骼克隆和独立 AnimationMixer，收益不大，反而容易和主角动画互相干扰。
 */

const SEND_INTERVAL = 100      // 自己的位置上报间隔（毫秒）
const STALE_TICKS = 40         // presence 里连续这么久没出现就移除（250ms × 40 = 10 秒）
const TAG_MAX_DISTANCE = 120   // 名牌超过这个距离就不显示
const TAG_HEIGHT = 2.05

const COLORS = [ '#7f5cff', '#ff7a59', '#3ec6a0', '#f2c14e', '#59a9ff', '#ff6fb5', '#b07cff', '#64d2ff' ]

export class RemotePlayers
{
    constructor()
    {
        this.game = Game.getInstance()
        this.account = Account.getInstance()

        this.remotes = new Map()   // username -> remote
        this.container = document.querySelector('.js-nametags')
        this.vector = new THREE.Vector3()
        this.lastSend = 0

        this.bodyGeometry = new THREE.CapsuleGeometry(0.32, 0.72, 4, 12)
        this.headGeometry = new THREE.SphereGeometry(0.24, 16, 12)
        this.noseGeometry = new THREE.ConeGeometry(0.07, 0.16, 8)

        this.game.server.events.on('message', (data) => this.onMessage(data))
        this.game.server.events.on('disconnected', () => this.clear())
        this.game.ticker.events.on('tick', () => this.update(), 11)
    }

    get username()
    {
        return this.account?.user?.username ?? null
    }

    onMessage(data)
    {
        if(!data || (data.type !== 'presence' && data.type !== 'welcome'))
            return

        const players = Array.isArray(data.players) ? data.players : []
        const seen = new Set()

        for(const player of players)
        {
            if(!player || typeof player.username !== 'string')
                continue

            // 自己不用替身，主角就是自己
            if(player.username === this.username)
                continue

            seen.add(player.username)
            this.touch(player)
        }

        for(const [ username, remote ] of this.remotes)
            if(!seen.has(username))
                remote.missing++
    }

    touch(player)
    {
        let remote = this.remotes.get(player.username)

        if(!remote)
            remote = this.create(player)

        remote.missing = 0

        if(player.name && remote.nameElement.textContent !== player.name)
            remote.nameElement.textContent = player.name

        const position = player.position

        if(position && Number.isFinite(position.x) && Number.isFinite(position.z))
            remote.target.set(position.x, Number.isFinite(position.y) ? position.y : 0, position.z)

        if(Number.isFinite(player.rotation))
            remote.targetRotation = player.rotation

        // 服务端 vehicle：'car' = 在车里，'boat' = 在船上，null = 步行
        const vehicle = typeof player.vehicle === 'string' && player.vehicle.length > 0 ? player.vehicle : null

        if(remote.vehicle !== vehicle)
        {
            remote.vehicle = vehicle
            remote.tag.classList.toggle('is-vehicle', !!vehicle)
            this.applyVehicleVisual(remote)
        }
    }

    /**
     * 在车里就换成汽车模型，下车换回小人。
     * 船由 Boats 自己渲染并同步位姿，这里只把「船上的人」显示出来。
     */
    applyVehicleVisual(remote)
    {
        const wantsCar = remote.vehicle === 'car'

        if(wantsCar && !remote.car)
        {
            remote.car = this.createCar()

            if(remote.car)
                remote.group.add(remote.car)
        }

        // 车模型还没加载好时先继续显示人，别让远端玩家凭空消失
        const inCar = wantsCar && !!remote.car

        if(remote.person)
            remote.person.visible = !inCar

        if(remote.car)
            remote.car.visible = inCar
    }

    // 克隆主角那辆车：车身、车灯、车轮都挂在 chassis 下面，克隆一份就是完整的一辆车
    createCar()
    {
        const chassis = this.game.world?.visualVehicle?.parts?.chassis

        // 车辆模型是进入世界后才渐进加载的：还没到位就等下一次 presence 再建
        if(!chassis)
            return null

        const car = chassis.clone(true)

        // chassis 每帧都在跟着主角的车移动，克隆会带上那一刻的位姿，必须清零
        car.position.set(0, 0, 0)
        car.quaternion.identity()
        car.rotation.set(0, 0, 0)
        car.scale.set(1, 1, 1)

        return car
    }

    create(player)
    {
        const color = this.colorFor(player.username)

        const group = new THREE.Group()
        group.name = `remote-${player.username}`

        // 人和车放两个子节点：车头朝 +X，人朝 +Z，转向角换算不一样
        const person = new THREE.Group()
        group.add(person)

        const bodyMaterial = new THREE.MeshStandardMaterial({ color, roughness: 0.72, metalness: 0.05 })
        const body = new THREE.Mesh(this.bodyGeometry, bodyMaterial)
        body.position.y = 0.86
        person.add(body)

        const headMaterial = new THREE.MeshStandardMaterial({ color: '#f0c9a6', roughness: 0.9 })
        const head = new THREE.Mesh(this.headGeometry, headMaterial)
        head.position.y = 1.6
        person.add(head)

        // 鼻子指示朝向，不然看不出别人面朝哪儿
        const noseMaterial = new THREE.MeshStandardMaterial({ color: '#2b2130', roughness: 0.9 })
        const nose = new THREE.Mesh(this.noseGeometry, noseMaterial)
        nose.position.set(0, 1.6, 0.22)
        nose.rotation.x = Math.PI * 0.5
        person.add(nose)

        this.game.scene.add(group)

        // 名牌（复用自己名牌那套样式）
        const tag = document.createElement('div')
        tag.className = 'nametag is-remote'

        const dot = document.createElement('span')
        dot.className = 'nametag-avatar'
        dot.style.background = color

        const nameElement = document.createElement('span')
        nameElement.className = 'nametag-name'
        nameElement.textContent = player.name || player.username

        tag.appendChild(dot)
        tag.appendChild(nameElement)
        this.container?.appendChild(tag)
        requestAnimationFrame(() => tag.classList.add('is-visible'))

        const position = new THREE.Vector3()

        if(player.position && Number.isFinite(player.position.x))
            position.set(player.position.x, player.position.y || 0, player.position.z || 0)

        const remote = {
            username: player.username,
            group,
            person,
            car: null,
            vehicle: null,
            tag,
            dot,
            nameElement,
            materials: [ bodyMaterial, headMaterial, noseMaterial ],
            position: position.clone(),
            target: position.clone(),
            rotation: Number.isFinite(player.rotation) ? player.rotation : 0,
            targetRotation: Number.isFinite(player.rotation) ? player.rotation : 0,
            missing: 0,
        }

        group.position.copy(position)
        this.applyVehicleVisual(remote)

        this.remotes.set(player.username, remote)

        return remote
    }

    colorFor(username)
    {
        let hash = 0

        for(let i = 0; i < username.length; i++)
            hash = (hash * 31 + username.charCodeAt(i)) >>> 0

        return COLORS[hash % COLORS.length]
    }

    update()
    {
        this.sendState()

        const camera = this.game.view?.camera

        for(const [ username, remote ] of this.remotes)
        {
            // 连续多次 presence 里都没有这个人，视为已离线
            if(remote.missing > STALE_TICKS)
            {
                this.remove(username)
                continue
            }

            // 位置/朝向插值（帧率无关）
            const smoothing = 1 - Math.pow(0.001, Math.min(this.game.ticker.delta, 0.1))
            remote.position.lerp(remote.target, smoothing)
            remote.group.position.copy(remote.position)

            let difference = remote.targetRotation - remote.rotation
            difference = Math.atan2(Math.sin(difference), Math.cos(difference))
            remote.rotation += difference * smoothing

            if(remote.vehicle === 'car')
            {
                // 车模型可能刚到：每帧再试一次
                if(!remote.car)
                    this.applyVehicleVisual(remote)

                if(remote.car)
                {
                    // 车头朝 +X：绕 Y 转 -rotation 才和 broadcast 里的朝向一致
                    remote.car.rotation.y = -remote.rotation
                    remote.car.visible = true

                    if(remote.person)
                        remote.person.visible = false
                }
            }
            else if(remote.person)
            {
                // 人模型朝 +Z；船上广播的是 atan2(forward.z, forward.x)，多转 90°
                remote.person.rotation.y = remote.vehicle === 'boat'
                    ? Math.PI * 0.5 - remote.rotation
                    : remote.rotation
            }

            if(!camera)
                continue

            // 名牌跟随（和 Account.updateNametag 同一套投影）
            this.vector.set(remote.position.x, remote.position.y + TAG_HEIGHT, remote.position.z)

            const distance = this.vector.distanceTo(camera.position)
            this.vector.project(camera)

            const onScreen = distance < TAG_MAX_DISTANCE && this.vector.z < 1 && Math.abs(this.vector.x) < 0.95 && Math.abs(this.vector.y) < 0.9
            remote.tag.classList.toggle('is-offscreen', !onScreen)

            if(!onScreen)
                continue

            const x = (this.vector.x * 0.5 + 0.5) * window.innerWidth
            const y = (-this.vector.y * 0.5 + 0.5) * window.innerHeight
            remote.tag.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%)`
        }
    }

    sendState()
    {
        const now = performance.now()

        if(now - this.lastSend < SEND_INTERVAL)
            return

        this.lastSend = now

        if(!this.game.server.connected)
            return

        const character = this.game.character
        const player = this.game.player

        if(!player)
            return

        const onFoot = !!character?.object3D?.visible
        const anchor = onFoot ? character.object3D.position : player.position
        const rotation = onFoot ? character.rotationY : player.rotationY
        // 车里 / 船上区分开：车要画成汽车，船已经由 Boats 自己渲染
        const vehicle = onFoot ? null : (player.mode === Player.MODE_BOAT ? 'boat' : 'car')

        this.game.server.send({
            type: 'score',
            tier: 'Rookie',
            level: 1,
            speed: 0,
            position: { x: anchor.x, y: anchor.y, z: anchor.z },
            rotation,
            vehicle,
        })
    }

    remove(username)
    {
        const remote = this.remotes.get(username)

        if(!remote)
            return

        this.game.scene.remove(remote.group)

        for(const material of remote.materials)
            material.dispose()

        if(remote.tag.parentElement)
            remote.tag.parentElement.removeChild(remote.tag)

        this.remotes.delete(username)
    }

    clear()
    {
        for(const username of [ ...this.remotes.keys() ])
            this.remove(username)
    }
}
