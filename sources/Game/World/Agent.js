import * as THREE from 'three/webgpu'
import { color as tslColor, Fn, texture, uniform, uv, vec3, vec4 } from 'three/tsl'
import gsap from 'gsap'
import { Game } from '../Game.js'
import { I18n } from '../I18n.js'
import { InteractivePoints } from '../InteractivePoints.js'
import { smallestAngle } from '../utilities/maths.js'

/**
 * 岛屿智能体 ARIA
 *
 * - 跟着玩家跑的低多边形小机器人，纯 three.js 几何体拼装（不依赖外部模型）
 * - 悬浮：整体上下浮沉、光环与环绕碎片旋转、发光核心呼吸、随机眨眼
 * - 跟随：贴住玩家保持 2.2m 距离，平滑收敛，地形高低与水面自适应，始终面向玩家
 * - 头顶名牌常驻并始终面向相机；靠近 2.5m 出现交互点，按 E 说一句台词
 * - 两套形象可切换：classic（几何体）与 avatar（混元生成 GLB），选择存 localStorage
 */

const SKIN_STORAGE_KEY = 'folioAgentSkin'
const SKINS = [
    { id: 'classic', label: 'Classic' },
    { id: 'avatar', label: 'Hunyuan Avatar' },
]

const LINES = [
    '你好，旅人。这座岛上有好几块私人地盘，闯进去会挨导弹。',
    '按 C 可以下车走走，按 R 把车翻回来。',
    '地图在出生点旁边的 kiosk 上，能看见所有人的地盘边界。',
    '我就在这儿待着。需要我的时候，靠近按 E。',
    '这里的每一棵树都是手摆的——别撞它们。',
]

// 上下文台词的冷却（秒）；0 表示整局只说一次
const CONTEXT_LINE_COOLDOWNS = {
    meet: 0,
    getOff: 60,
    getIn: 60,
    flip: 30,
    territory: 90,
    fast: 60,
    idle: 120,
    water: 90,
    close: 120,
}

export class Agent
{
    constructor()
    {
        this.game = Game.getInstance()

        this.facing = 0
        this.blinkAt = 4
        this.distance = Infinity
        // 跟随玩家：贴身距离 + 临界阻尼弹簧的速度状态
        this.followDistance = 2.2
        this.velocity = new THREE.Vector2()
        this.groundTimer = 0
        this.lastPlayerPosition = null
        this.playerSpeed = 0
        // 飞行姿态：前倾 / 侧倾 / 说话点头，都是叠加在朝向之上的小角度
        this.pitch = 0
        this.roll = 0
        this.nod = 0
        this.previousFacing = 0
        this.orbitAngle = 0
        this.orbitAngleSet = false
        this.skin = this.readSkin()
        this.avatarModel = null
        this.avatarLoadingPromise = null

        this.setAnchor()
        this.orbitAngle = this.facing
        this.previousFacing = this.facing
        this.setVisual()
        this.setLabel()
        this.setInteraction()
        this.setLines()
        this.setDebug()

        this.setSkin(this.skin, false)

        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        }, 7)
    }

    /**
     * ARIA 跟着玩家跑：初始落在玩家身后 followDistance 米处。
     * 玩家还没创建时先留在原来的领地里，等第一次 tick 再贴过去。
     */
    setAnchor()
    {
        const player = this.game.player

        this.anchor = player
            ? new THREE.Vector3(player.position.x, 0, player.position.z + this.followDistance)
            : new THREE.Vector3(-48, 0, 62)

        this.facing = Math.atan2(-40 - this.anchor.x, 55 - this.anchor.z)

        this.updateGroundHeight()
        this.anchor.y = this.groundY + 1.32
    }

    // 跟随点下方的地面高度。每 0.25 秒重算一次就够了，不必每帧打射线
    updateGroundHeight()
    {
        const startY = Math.max(this.anchor.y + 4, 40)
        const ray = new this.game.RAPIER.Ray(
            { x: this.anchor.x, y: startY, z: this.anchor.z },
            { x: 0, y: - 1, z: 0 }
        )
        const hit = this.game.physics.world.castRay(ray, 200, true)

        // 若落点在深海，至少浮在水面上方
        this.groundY = Math.max(hit ? startY - hit.timeOfImpact : 0, this.game.water.surfaceElevation)
    }

    // 贴着玩家走：位置用临界阻尼弹簧收敛 —— 起步有加速、停下带惯性；
    // 玩家走动时跟在身后，站住不动时绕着玩家缓慢巡游，贴太近会自动让开
    updateFollow(delta)
    {
        const player = this.game.player
        const dt = Math.min(delta, 1 / 30)

        // 玩家位移速度：决定“跟在身后”还是“绕着你转”
        if(!this.lastPlayerPosition)
            this.lastPlayerPosition = player.position.clone()

        const moveX = player.position.x - this.lastPlayerPosition.x
        const moveZ = player.position.z - this.lastPlayerPosition.z
        const playerSpeed = Math.hypot(moveX, moveZ) / Math.max(delta, 0.001)
        this.lastPlayerPosition.copy(player.position)
        this.playerSpeed = playerSpeed

        const dx = this.anchor.x - player.position.x
        const dz = this.anchor.z - player.position.z
        const distance = Math.hypot(dx, dz)
        const relAngle = distance > 0.001 ? Math.atan2(dx, dz) : Math.PI

        if(!this.orbitAngleSet)
        {
            this.orbitAngle = relAngle
            this.orbitAngleSet = true
        }

        // 走动：保持当前方位跟在身后；站住：绕着他慢慢巡游
        if(playerSpeed > 1.2)
            this.orbitAngle += smallestAngle(this.orbitAngle, relAngle) * Math.min(1, dt * 4)
        else
            this.orbitAngle += dt * 0.42

        const targetAngle = this.orbitAngle

        // 半径：贴太近时让开一点，玩家开得快时略微拉远，别糊在车尾
        let radius = this.followDistance

        if(distance < 1.7)
            radius = this.followDistance + 0.9
        else if(playerSpeed > 8)
            radius = this.followDistance + Math.min((playerSpeed - 8) * 0.06, 0.6)

        const targetX = player.position.x + Math.sin(targetAngle) * radius
        const targetZ = player.position.z + Math.cos(targetAngle) * radius

        if(distance > 14)
        {
            // 被车甩开、或刚进出地图：直接贴回身边，别一路飞过来
            this.anchor.x = targetX
            this.anchor.z = targetZ
            this.velocity.set(0, 0)
        }
        else
        {
            // 临界阻尼弹簧：离得越远拉伸力越大，收步时带一点惯性
            const urgency = distance > 8 ? 2.4 : (distance > 4 ? 1.6 : 1)
            const stiffness = 30 * urgency
            const damping = 2 * Math.sqrt(stiffness)

            const ax = (targetX - this.anchor.x) * stiffness - this.velocity.x * damping
            const az = (targetZ - this.anchor.z) * stiffness - this.velocity.y * damping

            this.velocity.x += ax * dt
            this.velocity.y += az * dt

            // 限速，避免换图 / 瞬移瞬间飙出去
            const maxSpeed = 26
            const speed = this.velocity.length()

            if(speed > maxSpeed)
                this.velocity.multiplyScalar(maxSpeed / speed)

            this.anchor.x += this.velocity.x * dt
            this.anchor.z += this.velocity.y * dt
        }

        this.groundTimer -= delta

        if(this.groundTimer <= 0)
        {
            this.groundTimer = 0.25
            this.updateGroundHeight()
        }

        // 飞得越快浮得越高一点，像真的在追人
        const flight = Math.min(this.velocity.length() * 0.022, 0.42)
        this.anchor.y = this.groundY + 1.32 + flight

        this.group.position.copy(this.anchor)
        this.shadow.position.set(this.anchor.x, this.groundY + 0.03, this.anchor.z)
        this.game.interactivePoints.moveItem(this.interactivePoint, this.anchor.x, this.anchor.y + 1.5, this.anchor.z)
    }

    setVisual()
    {
        // 整体（负责朝向）
        this.group = new THREE.Group()
        this.group.position.copy(this.anchor)
        this.group.rotation.y = this.facing
        this.group.scale.setScalar(1.12)
        this.game.scene.add(this.group)

        // 浮动层（负责浮沉与轻微摆动）
        this.bob = new THREE.Group()
        this.group.add(this.bob)

        // 经典几何体形象
        this.classicGroup = new THREE.Group()
        this.bob.add(this.classicGroup)

        // 混元 GLB 形象（首次选择时才加载）
        this.avatarGroup = new THREE.Group()
        this.avatarGroup.visible = false
        this.bob.add(this.avatarGroup)

        // 材质
        const shellMaterial = new THREE.MeshStandardMaterial({
            color: '#e4f1ff',
            emissive: '#1b4a5a',
            emissiveIntensity: 0.35,
            roughness: 0.35,
            metalness: 0.15,
            flatShading: true,
        })
        const visorMaterial = new THREE.MeshStandardMaterial({
            color: '#12202e',
            roughness: 0.2,
            metalness: 0.55,
            flatShading: true,
        })

        // 发光（眼睛 / 天线 / 光环共用一套强度）
        this.glowIntensity = uniform(2.4)
        this.glowMaterial = new THREE.MeshBasicNodeMaterial({ transparent: true })
        this.glowMaterial.colorNode = tslColor('#7ef2ff').mul(this.glowIntensity)

        // 身体：低多边形球体
        this.body = new THREE.Mesh(new THREE.IcosahedronGeometry(0.46, 1), shellMaterial)
        this.body.castShadow = true
        this.body.receiveShadow = true
        this.classicGroup.add(this.body)

        // 面罩：压扁的深色球，略向前凸
        const visor = new THREE.Mesh(new THREE.SphereGeometry(0.3, 16, 12), visorMaterial)
        visor.scale.set(1.05, 0.82, 0.6)
        visor.position.set(0, 0.03, 0.33)
        visor.castShadow = true
        this.classicGroup.add(visor)

        // 眼睛
        this.eye = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), this.glowMaterial)
        this.eye.scale.set(1, 1.12, 0.5)
        this.eye.position.set(0, 0.05, 0.5)
        this.classicGroup.add(this.eye)

        // 两侧耳罩
        const earGeometry = new THREE.CylinderGeometry(0.09, 0.09, 0.08, 8)
        for(const side of [- 1, 1])
        {
            const ear = new THREE.Mesh(earGeometry, visorMaterial)
            ear.rotation.z = Math.PI * 0.5
            ear.position.set(side * 0.45, 0.02, 0)
            ear.castShadow = true
            this.classicGroup.add(ear)

            const earGlow = new THREE.Mesh(new THREE.CircleGeometry(0.045, 12), this.glowMaterial)
            earGlow.rotation.y = side * Math.PI * 0.5
            earGlow.position.set(side * 0.5, 0.02, 0)
            this.classicGroup.add(earGlow)
        }

        // 头顶天线
        const antenna = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.3, 6), visorMaterial)
        antenna.position.set(0, 0.6, 0)
        this.classicGroup.add(antenna)

        const antennaTip = new THREE.Mesh(new THREE.SphereGeometry(0.055, 12, 10), this.glowMaterial)
        antennaTip.position.set(0, 0.77, 0)
        this.classicGroup.add(antennaTip)

        // 腰间的水平光环
        this.halo = new THREE.Mesh(new THREE.TorusGeometry(0.42, 0.018, 6, 40), this.glowMaterial)
        this.halo.rotation.x = Math.PI * 0.5
        this.halo.position.y = - 0.36
        this.classicGroup.add(this.halo)

        // 倾斜轨道环（绕身体转）
        this.orbit = new THREE.Group()
        this.classicGroup.add(this.orbit)

        const orbitRing = new THREE.Mesh(new THREE.TorusGeometry(0.72, 0.014, 6, 48), this.glowMaterial)
        orbitRing.rotation.x = Math.PI * 0.5
        orbitRing.rotation.z = 0.28
        this.orbit.add(orbitRing)

        // 轨道上的小方块碎片
        const shardGeometry = new THREE.BoxGeometry(0.07, 0.07, 0.07)
        this.shards = []
        for(let i = 0; i < 3; i++)
        {
            const angle = (i / 3) * Math.PI * 2
            const shard = new THREE.Mesh(shardGeometry, this.glowMaterial)
            shard.position.set(Math.cos(angle) * 0.72, 0, Math.sin(angle) * 0.72)
            shard.rotation.set(angle, angle * 0.5, 0)
            this.orbit.add(shard)
            this.shards.push(shard)
        }

        // 地面假阴影
        this.shadow = new THREE.Mesh(
            new THREE.CircleGeometry(0.42, 24),
            new THREE.MeshBasicNodeMaterial({ color: new THREE.Color(0, 0, 0), transparent: true, opacity: 0.28, depthWrite: false })
        )
        this.shadow.rotation.x = - Math.PI * 0.5
        this.shadow.position.set(this.anchor.x, this.groundY + 0.03, this.anchor.z)
        this.game.scene.add(this.shadow)
    }

    setLabel()
    {
        // 画布：黑底白字，白色通道当作 alpha 用
        const width = 512
        const height = 128
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height

        const context = canvas.getContext('2d')
        context.fillStyle = '#000000'
        context.fillRect(0, 0, width, height)

        context.textAlign = 'center'
        context.textBaseline = 'middle'
        context.fillStyle = '#ffffff'

        context.font = `700 64px "Amatic SC"`
        context.fillText('ARIA', width * 0.5, height * 0.42)

        context.font = `700 24px "Nunito"`
        context.fillText('ISLAND AGENT', width * 0.5, height * 0.78)

        const labelTexture = new THREE.Texture(canvas)
        labelTexture.minFilter = THREE.LinearFilter
        labelTexture.magFilter = THREE.LinearFilter
        labelTexture.generateMipmaps = false
        labelTexture.needsUpdate = true

        const labelMaterial = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false })
        labelMaterial.outputNode = Fn(() =>
        {
            const mask = texture(labelTexture, uv()).r
            return vec4(vec3(0.75, 0.96, 1).mul(2), mask)
        })()

        this.label = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 0.475), labelMaterial)
        this.label.renderOrder = 5
        this.game.scene.add(this.label)
    }

    setInteraction()
    {
        this.interactivePoint = this.game.interactivePoints.create(
            new THREE.Vector3(this.anchor.x, this.anchor.y + 1.5, this.anchor.z),
            '和 ARIA 打个招呼 — 按 E',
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

    // ---- 形象切换 ----

    readSkin()
    {
        const stored = localStorage.getItem(SKIN_STORAGE_KEY)

        return SKINS.some(item => item.id === stored) ? stored : 'classic'
    }

    getSkinLabel()
    {
        return SKINS.find(item => item.id === this.skin)?.label || 'Classic'
    }

    cycleSkin()
    {
        const index = SKINS.findIndex(item => item.id === this.skin)
        this.setSkin(SKINS[(index + 1) % SKINS.length].id)
    }

    setSkin(skin, notify = true)
    {
        if(!SKINS.some(item => item.id === skin))
            skin = 'classic'

        this.skin = skin
        localStorage.setItem(SKIN_STORAGE_KEY, skin)

        if(skin === 'classic' || this.avatarModel)
        {
            this.applySkinVisibility()

            if(notify)
                this.showSkinNotification()

            return
        }

        // 首次切到混元形象：加载完成后再替换
        this.loadAvatar().then((model) =>
        {
            if(!model)
            {
                this.skin = 'classic'
                localStorage.setItem(SKIN_STORAGE_KEY, 'classic')
                this.applySkinVisibility()

                if(notify)
                {
                    this.game.notifications.show(/* html */`
                        <div class="top"><div class="title">ARIA</div></div>
                        <div class="bottom"><div class="description">混元形象还没准备好，先保持默认造型。</div></div>
                    `, '', 3)
                }

                return
            }

            this.applySkinVisibility()

            if(notify)
                this.showSkinNotification()
        })
    }

    applySkinVisibility()
    {
        const showingAvatar = this.skin === 'avatar' && !!this.avatarModel
        this.classicGroup.visible = !showingAvatar
        this.avatarGroup.visible = showingAvatar
    }

    showSkinNotification()
    {
        const label = this.skin === 'avatar' ? I18n.t('options.value.hunyuan') : I18n.t('options.value.classic')

        this.game.notifications.show(/* html */`
            <div class="top"><div class="title">ARIA</div></div>
            <div class="bottom"><div class="description">${I18n.t('agent.skinChanged', { label })}</div></div>
        `, '', 2.5)
    }

    loadAvatar()
    {
        if(this.avatarModel)
            return Promise.resolve(this.avatarModel)

        if(this.avatarLoadingPromise)
            return this.avatarLoadingPromise

        const compressedSuffix = import.meta.env.VITE_COMPRESSED ? '-compressed' : ''

        this.avatarLoadingPromise = this.game.resourcesLoader
            .load([
                [ 'agentAvatar', `agent/agentAria${compressedSuffix}.glb?cb=1`, 'gltf' ],
            ])
            .then((resources) =>
            {
                const model = resources.agentAvatar.scene

                model.traverse((child) =>
                {
                    if(child.isMesh)
                    {
                        child.castShadow = true
                        child.receiveShadow = true
                        child.frustumCulled = false
                    }
                })

                this.game.materials.updateObject(model)

                // 混元模型正面朝 -Z（实测），转 180° 让它与 group 的朝向一致
                model.rotation.y = Math.PI

                // process.js 已缩放到 1.6m 并把底部归零；这里兜底再对齐一次
                const box = new THREE.Box3().setFromObject(model)
                const size = box.getSize(new THREE.Vector3())
                model.scale.setScalar(1.45 / Math.max(size.y, 0.0001))
                box.setFromObject(model)
                model.position.set(
                    - (box.min.x + box.max.x) * 0.5,
                    - box.min.y - 0.9,
                    - (box.min.z + box.max.z) * 0.5
                )

                this.avatarModel = model
                this.avatarGroup.add(model)

                return model
            })
            .catch((error) =>
            {
                console.warn('Agent > 混元形象加载失败', error)

                return null
            })

        return this.avatarLoadingPromise
    }

    // ---- 上下文台词 ----

    setLines()
    {
        this.lineCooldowns = new Map()
        this.lastLineAt = - Infinity
        this.lastPosition = null
        this.linesReady = false
        this.lineState = {
            met: false,
            walking: null,
            inTerritory: true,
            inWater: false,
            fast: false,
            stillTime: 0,
        }
    }

    // 玩家和载具要等 Game 创建完才有，等到都就绪再挂事件（只挂一次）
    ensureLinesReady()
    {
        if(this.linesReady)
            return true

        const player = this.game.player
        const vehicle = this.game.physicalVehicle

        if(!player || !vehicle)
            return false

        this.lastPosition = player.position.clone()
        this.linesReady = true

        // 翻车是瞬时事件，直接挂回调
        vehicle.events.on('flip', () =>
        {
            this.sayLine('flip', '翻了？别急，按 R 就能把车翻回来。')
        })

        return true
    }

    canSay(id, now)
    {
        // 全局 18 秒内不重复开口，避免几件事同时发生时刷一屏
        if(now - this.lastLineAt < 18)
            return false

        const cooldown = CONTEXT_LINE_COOLDOWNS[id]

        if(cooldown === 0)
            return !this.lineCooldowns.has(id)

        const last = this.lineCooldowns.get(id) ?? - Infinity

        return now - last >= cooldown
    }

    sayLine(id, text)
    {
        const now = this.game.ticker.elapsed

        if(!this.canSay(id, now))
            return false

        this.lineCooldowns.set(id, now)
        this.lastLineAt = now
        this.showLine(text)

        return true
    }

    showLine(text, duration = 4)
    {
        this.game.notifications.show(/* html */`
            <div class="top">
                <div class="title">ARIA</div>
            </div>
            <div class="bottom">
                <div class="description">${text}</div>
            </div>
        `, '', duration)

        // 说的时候眼睛亮一下，再轻轻点个头
        gsap.fromTo(this.glowIntensity, { value: 2.4 }, {
            value: 6,
            duration: 0.16,
            yoyo: true,
            repeat: 1,
            ease: 'power2.out',
            overwrite: true,
        })

        gsap.fromTo(this, { nod: 0 }, {
            nod: 0.2,
            duration: 0.16,
            yoyo: true,
            repeat: 1,
            ease: 'power2.inOut',
            overwrite: true,
        })
    }

    isInsideTerritory(player)
    {
        const rect = this.game.world?.territory?.rect

        if(!rect || !player)
            return false

        return player.position.x >= rect.minX && player.position.x <= rect.maxX &&
            player.position.z >= rect.minZ && player.position.z <= rect.maxZ
    }

    // 每帧看一遍状态变化，有情境变化就主动说一句
    updateLines(delta)
    {
        if(!this.ensureLinesReady())
            return

        const player = this.game.player
        const character = this.game.character
        const vehicle = this.game.physicalVehicle

        if(!player || !character)
            return

        const now = this.game.ticker.elapsed
        const walking = character.active === true

        // 进世界几秒后自报家门
        if(!this.lineState.met && now > 3)
        {
            this.lineState.met = true
            this.sayLine('meet', '我是 ARIA，岛上的智能体。你走到哪儿，我跟到哪儿；想聊天按 E。')
        }

        // 上车 / 下车
        if(this.lineState.walking !== null && walking !== this.lineState.walking)
        {
            if(walking)
                this.sayLine('getOff', '下来走走也好，岛上有些东西得靠腿才看得清。')
            else
                this.sayLine('getIn', '坐稳了，油门的脾气你慢慢就熟。')
        }

        this.lineState.walking = walking

        // 进入有主的地盘
        const inside = this.isInsideTerritory(player)

        if(inside && !this.lineState.inTerritory)
            this.sayLine('territory', '前面是有主的地盘，乱闯会挨导弹；门在围栏的缺口处。')

        this.lineState.inTerritory = inside

        // 高速行驶：进入高速的那一下提醒一句
        const fast = vehicle && vehicle.xzSpeed > 16

        if(fast && !this.lineState.fast)
            this.sayLine('fast', '这速度有点上头，弯道前记得收油。')

        this.lineState.fast = !!fast

        // 掉进水里
        const inWater = player.position.y < this.game.water.surfaceElevation - 0.7

        if(inWater && !this.lineState.inWater)
            this.sayLine('water', '水里不好开，发动机一进水就麻烦了，先回岸上。')

        this.lineState.inWater = inWater

        // 站着发太久呆就搭一句
        if(this.lastPosition.distanceTo(player.position) > 0.5)
        {
            this.lineState.stillTime = 0
            this.lastPosition.copy(player.position)
        }
        else
        {
            this.lineState.stillTime += delta
        }

        // 站在它旁边发愣好一会儿，主动问一句
        if(this.lineState.stillTime > 12 && this.distance < 3.2 && walking)
            this.sayLine('close', '需要什么就按 E，我一直听着。')

        if(this.lineState.stillTime > 40 && walking)
            this.sayLine('idle', '我一直都在。想去哪儿，按 E 跟我说一声。')
    }

    talk()
    {
        // 按 E：优先说当前情境相关的，没有就随机一句
        const lines = []
        const character = this.game.character
        const player = this.game.player

        if(character && !character.active)
            lines.push('开慢点，我就在你旁边飘着。')

        if(this.isInsideTerritory(player))
            lines.push('这块地是有主的，围栏里的东西别乱碰。')

        if(player && player.position.y < this.game.water.surfaceElevation - 0.7)
            lines.push('车泡在水里会熄火，赶紧往岸上开。')

        lines.push(...LINES)

        this.showLine(lines[Math.floor(Math.random() * lines.length)])
    }

    // 调试 / 剧情用：把 ARIA 直接唤到玩家身后
    teleportToPlayer()
    {
        const player = this.game.player

        if(!player)
            return

        this.velocity.set(0, 0)
        this.orbitAngleSet = false
        this.anchor.x = player.position.x
        this.anchor.z = player.position.z + this.followDistance
        this.groundTimer = 0
        this.updateGroundHeight()
        this.anchor.y = this.groundY + 1.32
        this.group.position.copy(this.anchor)
    }

    update()
    {
        const player = this.game.player

        if(!player)
            return

        const delta = this.game.ticker.delta
        const elapsed = this.game.ticker.elapsed

        // 先跟住玩家（位置、地面高度、名牌与交互点一起更新）
        this.updateFollow(delta)

        // 再看有没有值得开口的情境
        this.updateLines(delta)

        // 浮沉与轻微摆动
        const bob = Math.sin(elapsed * 1.35) * 0.085
        this.bob.position.y = bob
        this.bob.rotation.z = Math.sin(elapsed * 0.75) * 0.025
        this.bob.rotation.x = Math.cos(elapsed * 0.62) * 0.02

        // 飞行姿态：越快越前倾，转弯时向内侧倾，说话时点头（nod 由台词动画驱动）
        const speed = this.velocity.length()
        const targetPitch = Math.min(speed * 0.04, 0.45)
        const turnRate = smallestAngle(this.previousFacing, this.facing) / Math.max(delta, 0.001)
        const targetRoll = Math.max(- 0.4, Math.min(0.4, - turnRate * 0.06))

        this.previousFacing = this.facing
        this.pitch += (targetPitch - this.pitch) * Math.min(1, delta * 6)
        this.roll += (targetRoll - this.roll) * Math.min(1, delta * 5)

        const speedFactor = Math.min(speed / 12, 1)

        // 光环与轨道：飞得越快拖尾拉得越长、轨道转得越快
        this.halo.scale.set(1 + speedFactor * 0.3, 1, 1 + speedFactor * 0.12)
        this.halo.rotation.z += delta * 0.4
        this.orbit.rotation.y += delta * (0.55 + speedFactor * 1.8)
        this.orbit.rotation.z = Math.sin(elapsed * 0.5) * 0.16

        for(let i = 0; i < this.shards.length; i++)
            this.shards[i].rotation.y += delta * (0.8 + i * 0.25)

        // 呼吸光：动起来更亮
        this.glowIntensity.value = 2.1 + Math.sin(elapsed * 2.1) * 0.5 + speedFactor * 0.6

        // 眨眼
        if(elapsed > this.blinkAt)
        {
            this.blinkAt = elapsed + 2.6 + Math.random() * 3.4
            gsap.to(this.eye.scale, { y: 0.12, duration: 0.07, yoyo: true, repeat: 1, ease: 'power2.in', overwrite: true })
        }

        // 注视玩家：跟着走就一直看着他；玩家站住时缓慢扫视四周
        const dx = player.position.x - this.anchor.x
        const dz = player.position.z - this.anchor.z
        this.distance = Math.hypot(dx, dz)

        const scan = this.lineState.stillTime > 4 ? Math.sin(elapsed * 0.85) * 0.3 : 0
        const targetFacing = Math.atan2(dx, dz) + scan
        this.facing += smallestAngle(this.facing, targetFacing) * Math.min(1, delta * 3)
        this.group.rotation.y = this.facing
        this.group.rotation.x = this.pitch + this.nod
        this.group.rotation.z = this.roll

        // 名牌跟随并面向相机
        this.label.position.set(this.anchor.x, this.anchor.y + bob + 1.18, this.anchor.z)
        this.label.quaternion.copy(this.game.view.camera.quaternion)

        // 影子随高度缩放
        this.shadow.scale.setScalar(1 - bob * 0.9)
    }

    setDebug()
    {
        if(!this.game.debug.active)
            return

        const debugPanel = this.game.debug.panel.addFolder({
            title: '🤖 Agent ARIA',
            expanded: false,
        })

        debugPanel.addButton({ title: 'say something' }).on('click', () =>
        {
            this.talk()
        })

        debugPanel.addButton({ title: 'come here' }).on('click', () =>
        {
            this.teleportToPlayer()
        })

        debugPanel.addButton({ title: 'cycle skin' }).on('click', () =>
        {
            this.cycleSkin()
        })
    }
}
