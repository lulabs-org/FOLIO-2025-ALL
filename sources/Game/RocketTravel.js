import * as THREE from 'three/webgpu'
import { Game } from './Game.js'
import { Player } from './Player.js'
import { MOON_CONFIG } from './World/moonConfig.js'

/**
 * 火箭出行（地球 ⇄ 月球）
 *
 * 流程：
 * 1. 车停在发射台附近时，屏幕下方出现 LAUNCH 按钮（English）
 * 2. 点按钮 → 锁操作、相机挂到火箭上（lockCamera，只能跟着火箭）
 * 3. 火箭点火升空（带烟雾）→ 到顶后黑场
 * 4. 黑场里把玩家/车挪到目的地（月球基地旁 / 地球发射场），并放一枚正在降落的火箭
 * 5. 黑场淡出，火箭落地 → 交还控制
 *
 * 3 分钟（现实时间）后，被发射走的那一侧会刷新一枚新火箭（地球、月球各自独立计时）。
 *
 * 月球与地球在同一个 scene / 物理世界里，只是坐标隔了 9000，
 * 所以这里只需要切雾、切相机远裁剪面和 UI 状态，没有第二套渲染管线。
 */
export class RocketTravel
{
    static PAD_RADIUS = 16

    constructor()
    {
        this.game = Game.getInstance()

        // 'earth' | 'flight' | 'moon'
        this.state = 'earth'
        // 'idle' | 'hold' | 'ascent' | 'fadeOut' | 'descent' | 'settle'
        this.phase = 'idle'
        this.phaseTime = 0
        this.lift = 0

        // 被发射走的那一侧，什么时候刷新新火箭（performance.now 时间戳）
        this.respawnAt = { earth: 0, moon: 0 }
        this.waitingRespawn = { earth: false, moon: false }

        // 降落中的火箭（包装组）与它已经建好的碰撞箱
        this.landedRocket = null
        this.landedPhysical = { earth: null, moon: null }
        // 送我们过来的火箭落地后 10 秒自动消失
        this.landedHideAt = 0
        this.landedKey = null

        this.cameraOffset = new THREE.Vector3(30, 15, 30)
        this.cameraReady = false

        this.smokes = []
        this.smokeAccumulator = 0

        this.setHud()
        this.setSmoke()
        this.setTicker()
    }

    /* ------------------------------------------------------------------ */
    /* HUD：LAUNCH 按钮 + 黑场                                              */
    /* ------------------------------------------------------------------ */

    setHud()
    {
        this.button = document.createElement('button')
        this.button.type = 'button'
        this.button.className = 'js-launch-button'
        this.button.textContent = 'LAUNCH'
        this.button.style.cssText = [
            'position: fixed',
            'left: 50%',
            'bottom: 120px',
            'transform: translateX(-50%)',
            'z-index: 99990',
            'display: none',
            'padding: 15px 42px',
            'border: 2px solid rgba(255, 255, 255, 0.55)',
            'border-radius: 999px',
            'background: linear-gradient(180deg, rgba(226, 32, 64, 0.95), rgba(150, 12, 34, 0.95))',
            'color: #fff',
            'font-family: inherit',
            'font-size: 18px',
            'font-weight: 700',
            'letter-spacing: 0.22em',
            'text-indent: 0.22em',
            'cursor: pointer',
            'user-select: none',
            'box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45), 0 0 0 6px rgba(226, 32, 64, 0.12)',
            'backdrop-filter: blur(6px)',
            'transition: transform 0.12s ease, box-shadow 0.12s ease',
        ].join('; ')

        this.button.addEventListener('mouseenter', () =>
        {
            this.button.style.transform = 'translateX(-50%) scale(1.05)'
            this.button.style.boxShadow = '0 10px 34px rgba(0, 0, 0, 0.5), 0 0 0 10px rgba(226, 32, 64, 0.18)'
        })
        this.button.addEventListener('mouseleave', () =>
        {
            this.button.style.transform = 'translateX(-50%) scale(1)'
            this.button.style.boxShadow = '0 10px 30px rgba(0, 0, 0, 0.45), 0 0 0 6px rgba(226, 32, 64, 0.12)'
        })
        this.button.addEventListener('click', () =>
        {
            this.launch()
        })

        document.body.appendChild(this.button)

        // 黑场（切场景用）
        this.fade = document.createElement('div')
        this.fade.style.cssText = [
            'position: fixed',
            'inset: 0',
            'background: #000',
            'opacity: 0',
            'pointer-events: none',
            'z-index: 99995',
        ].join('; ')
        document.body.appendChild(this.fade)
    }

    setButtonVisible(_visible)
    {
        if(!this.button)
            return

        const isVisible = this.button.style.display !== 'none'

        if(_visible === isVisible)
            return

        this.button.style.display = _visible ? 'block' : 'none'

        // 指针锁定时鼠标点不到 DOM，靠近发射台先把指针放出来
        if(_visible && document.pointerLockElement)
        {
            try { document.exitPointerLock() } catch(_error) {}
        }
    }

    /**
     * 月球上把地图按钮藏起来：那张图是地球的地图，站上去只会看到一个钉在边角的点
     */
    setMapTriggerVisible(_visible)
    {
        const element = this.game.domElement?.querySelector('.js-map-trigger')

        if(element)
            element.style.display = _visible ? '' : 'none'
    }

    /* ------------------------------------------------------------------ */
    /* 烟雾                                                                */
    /* ------------------------------------------------------------------ */

    setSmoke()
    {
        const size = 128
        const canvas = document.createElement('canvas')
        canvas.width = size
        canvas.height = size

        const context = canvas.getContext('2d')
        const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
        gradient.addColorStop(0.0, 'rgba(235, 235, 235, 0.85)')
        gradient.addColorStop(0.35, 'rgba(205, 205, 205, 0.55)')
        gradient.addColorStop(0.75, 'rgba(150, 150, 150, 0.2)')
        gradient.addColorStop(1.0, 'rgba(120, 120, 120, 0.0)')

        context.fillStyle = gradient
        context.fillRect(0, 0, size, size)

        this.smokeTexture = new THREE.CanvasTexture(canvas)
        this.smokeTexture.colorSpace = THREE.SRGBColorSpace
    }

    spawnSmoke(_position, _scale, _opacity)
    {
        const material = new THREE.SpriteMaterial({
            map: this.smokeTexture,
            transparent: true,
            opacity: _opacity,
            depthWrite: false,
        })

        const sprite = new THREE.Sprite(material)
        sprite.position.copy(_position)
        sprite.scale.setScalar(_scale)
        this.game.scene.add(sprite)

        this.smokes.push({
            sprite,
            life: 0,
            maxLife: 2.2 + Math.random() * 1.6,
            startScale: _scale,
            drift: new THREE.Vector3(
                (Math.random() - 0.5) * 7,
                2 + Math.random() * 4,
                (Math.random() - 0.5) * 7,
            ),
            spin: (Math.random() - 0.5) * 1.6,
        })
    }

    updateSmoke(_delta)
    {
        // 推进已有烟团
        for(let i = this.smokes.length - 1; i >= 0; i--)
        {
            const smoke = this.smokes[i]
            smoke.life += _delta

            const ratio = smoke.life / smoke.maxLife

            if(ratio >= 1)
            {
                this.game.scene.remove(smoke.sprite)
                smoke.sprite.material.dispose()
                this.smokes.splice(i, 1)
                continue
            }

            smoke.sprite.position.addScaledVector(smoke.drift, _delta)
            smoke.sprite.scale.setScalar(smoke.startScale + smoke.life * 3.4)
            smoke.sprite.material.opacity = (1 - ratio) * 0.75
            smoke.sprite.material.rotation += smoke.spin * _delta
        }
    }

    /**
     * 发射台根部的烟云 + 火箭尾部的烟迹（点火到升空初期）
     */
    spawnLaunchSmoke(_delta)
    {
        if(!this.sourcePad || this.phase !== 'hold' && this.phase !== 'ascent')
            return

        this.smokeAccumulator += _delta

        const base = this.sourcePad.group.position
        const rocketBaseY = base.y + 4.5 + this.lift

        while(this.smokeAccumulator > 0.035)
        {
            this.smokeAccumulator -= 0.035

            const angle = Math.random() * Math.PI * 2

            // 升空后大半烟从火箭尾部出来，地面留一团
            const fromRocket = this.phase === 'ascent' && this.lift > 2 && Math.random() < 0.65
            const radius = fromRocket ? 0.5 + Math.random() * 3 : 1 + Math.random() * 8
            const y = fromRocket ? rocketBaseY + Math.random() * 2.5 : base.y + 0.6 + Math.random() * 2.5

            const position = new THREE.Vector3(
                base.x + Math.cos(angle) * radius,
                y,
                base.z + Math.sin(angle) * radius,
            )

            this.spawnSmoke(position, 2.6 + Math.random() * 2.6, 0.82)
        }
    }

    /* ------------------------------------------------------------------ */
    /* 主循环                                                              */
    /* ------------------------------------------------------------------ */

    setTicker()
    {
        // 7 = View 之后（相机已经算完），998 = 渲染之前
        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        }, 8)
    }

    update()
    {
        const delta = Math.min(this.game.ticker.delta, 0.05)

        this.updateRespawns()
        this.updateSmoke(delta)
        this.updateLandedCleanup()

        if(this.state === 'flight')
        {
            this.phaseTime += delta
            this.updateFlight(delta)
        }
        else
        {
            this.updateButton()
            this.updateFallback()
        }
    }

    /**
     * 送我们过来的那枚火箭是一次性的：落地 10 秒后自己消失（连同碰撞箱）。
     * 回地球换乘的是本地发射台的新火箭，这枚旧的没必要一直杵在基地旁边。
     */
    updateLandedCleanup()
    {
        if(!this.landedHideAt || performance.now() < this.landedHideAt)
            return

        this.landedHideAt = 0

        if(this.landedRocket)
            this.landedRocket.visible = false

        const physical = this.landedPhysical[this.landedKey]

        if(physical)
        {
            for(const collider of physical.colliders)
                collider.setEnabled(false)
        }
    }

    updateButton()
    {
        // 登录门禁还没放开时不要浮出来
        if(this.game.inputs.locked)
        {
            this.setButtonVisible(false)
            return
        }

        const pad = this.getActivePad()

        if(!pad?.ready || !pad.rocketVisible || this.waitingRespawn[this.state])
        {
            this.setButtonVisible(false)
            return
        }

        const player = this.game.player.position
        const distance = Math.hypot(player.x - pad.group.position.x, player.z - pad.group.position.z)

        this.setButtonVisible(distance < RocketTravel.PAD_RADIUS)
    }

    getActivePad()
    {
        if(this.state === 'earth')
            return this.game.rocketSite

        if(this.state === 'moon')
            return this.game.moon?.pad

        return null
    }

    /**
     * 兜底：在月球上被 respawn / 传送回地球时，把状态和大气恢复成地球
     */
    updateFallback()
    {
        if(this.state !== 'moon' || !this.game.moon)
            return

        if(this.game.player.position.distanceTo(this.game.moon.origin) > 3000)
        {
            this.state = 'earth'
            this.applyEnvironment('earth')
            this.setMapTriggerVisible(true)
        }
    }

    /* ------------------------------------------------------------------ */
    /* 发射                                                                */
    /* ------------------------------------------------------------------ */

    launch()
    {
        if(this.state === 'flight')
            return

        const pad = this.getActivePad()

        if(!pad?.ready || !pad.rocketVisible)
            return

        this.origin = this.state
        this.destination = this.state === 'earth' ? 'moon' : 'earth'
        this.sourcePad = pad
        this.destinationPad = this.destination === 'earth' ? this.game.rocketSite : this.game.moon?.pad

        this.state = 'flight'
        this.phase = 'hold'
        this.phaseTime = 0
        this.lift = 0
        this.cameraReady = false
        this.smokeAccumulator = 0

        this.setButtonVisible(false)

        // 地图/浮层开着就先关掉（关闭事件会把 filters 恢复成 wandering，所以要在下面锁之前）
        if(this.game.modals?.current?.isOpen)
            this.game.modals.close()

        // 锁操作：只剩“看”
        this.game.inputs.filters.clear()
        this.game.inputs.filters.add('cinematic')
        this.game.player.state = Player.STATE_LOCKED
        this.game.physicalVehicle.deactivate()

        if(this.game.character.active)
            this.game.character.deactivate()

        this.game.character.object3D.visible = false

        // 相机交给飞行系统
        this.game.view.lockCamera = true
    }

    updateFlight(_delta)
    {
        const travel = MOON_CONFIG.travel
        const pad = this.sourcePad

        if(this.phase === 'hold')
        {
            // 点火抖动
            pad.setRocketLift(Math.sin(this.phaseTime * 42) * 0.08)
            this.spawnLaunchSmoke(_delta)

            if(this.phaseTime >= travel.holdDuration)
            {
                this.phase = 'ascent'
                this.phaseTime = 0
            }
        }
        else if(this.phase === 'ascent')
        {
            const progress = Math.min(1, this.phaseTime / travel.ascentDuration)
            // 越飞越快
            const eased = progress * progress * (3 - 2 * progress)
            this.lift = travel.ascentHeight * eased * eased

            pad.setRocketLift(this.lift)
            this.spawnLaunchSmoke(_delta)

            if(progress >= 1)
            {
                this.phase = 'fadeOut'
                this.phaseTime = 0
                this.fade.style.transition = 'none'
                this.fade.style.opacity = '0'
            }
        }
        else if(this.phase === 'fadeOut')
        {
            const progress = Math.min(1, this.phaseTime / travel.fadeDuration)
            this.fade.style.opacity = String(progress)

            if(progress >= 1)
            {
                this.switchToDestination()

                this.phase = 'descent'
                this.phaseTime = 0

                // 黑场里开始淡出
                this.fade.style.transition = `opacity ${travel.fadeDuration}s linear`
                this.fade.style.opacity = '0'
            }
        }
        else if(this.phase === 'descent')
        {
            const progress = Math.min(1, this.phaseTime / travel.descentDuration)
            // 先快后慢，像反推着陆
            const eased = 1 - Math.pow(1 - progress, 3)
            const altitude = travel.descentHeight * (1 - eased)

            if(this.landedRocket)
                this.landedRocket.position.y = this.landingGroundY + altitude

            // 快贴地时吹起月尘
            if(altitude < 14 && Math.random() < 0.5)
            {
                const base = this.landedRocket.position

                this.spawnSmoke(new THREE.Vector3(
                    base.x + (Math.random() - 0.5) * 8,
                    this.landingGroundY + 0.6,
                    base.z + (Math.random() - 0.5) * 8,
                ), 2.6, 0.55)
            }

            if(progress >= 1)
            {
                this.land()
                this.phase = 'settle'
                this.phaseTime = 0
            }
        }
        else if(this.phase === 'settle')
        {
            if(this.phaseTime >= travel.settleDuration)
                this.finishFlight()
        }

        this.updateFlightCamera(_delta)
    }

    /**
     * 相机：始终看着火箭（升空阶段看发射台上的那枚，降落阶段看正在下降的那枚）
     */
    updateFlightCamera(_delta)
    {
        const target = new THREE.Vector3()

        if(this.phase === 'descent' || this.phase === 'settle')
        {
            if(this.landedRocket)
                target.copy(this.landedRocket.position).add(new THREE.Vector3(0, 9, 0))
        }
        else
        {
            const base = this.sourcePad.group.position
            target.set(base.x, base.y + 4.5 + this.lift + 9, base.z)
        }

        const camera = this.game.view.camera
        const desired = target.clone().add(this.cameraOffset)

        if(!this.cameraReady)
        {
            camera.position.copy(desired)
            this.cameraReady = true
        }
        else
        {
            const smoothing = 1 - Math.exp(- 3.2 * _delta)
            camera.position.lerp(desired, smoothing)
        }

        camera.lookAt(target)
    }

    /* ------------------------------------------------------------------ */
    /* 切场景                                                              */
    /* ------------------------------------------------------------------ */

    switchToDestination()
    {
        const travel = MOON_CONFIG.travel

        // 源发射台：火箭飞走了，3 分钟后刷新
        this.sourcePad.setRocketLift(0)
        this.sourcePad.setRocketVisible(false)
        this.waitingRespawn[this.origin] = true
        this.respawnAt[this.origin] = performance.now() + travel.respawnDelay

        // 目的地：放一枚正在降落的火箭，玩家站在它旁边
        this.setupLandingRocket()

        const playerPosition = this.destination === 'moon' ? this.game.moon.getPlayerPosition() : this.getEarthPlayerPosition()
        const yaw = this.getYawToDestinationCenter(playerPosition)

        this.game.physicalVehicle.moveTo(playerPosition, yaw)

        // 视野焦点直接跳过去，别让镜头从地球一路追
        const view = this.game.view
        const focus = view.focusPoint
        focus.isTracking = true
        focus.position.copy(playerPosition)
        focus.smoothedPosition.copy(playerPosition)
        focus.trackedPosition.copy(playerPosition)

        this.applyEnvironment(this.destination)
        this.cameraReady = false
    }

    /**
     * 创建（或复用）目的地那枚降落的火箭：从源发射台的火箭克隆一份，材质/几何共享
     */
    setupLandingRocket()
    {
        if(!this.sourcePad.models?.rocket)
            return

        const position = this.destination === 'moon'
            ? this.game.moon.getLandingPosition()
            : this.getEarthLandingPosition()

        if(!this.landedRocket)
        {
            const model = this.sourcePad.models.rocket.clone(true)
            model.position.set(0, 0, 0)
            // 源发射台的火箭刚被 hide 掉，clone 会继承 visible=false，这里显式打开
            model.visible = true

            this.landedRocket = new THREE.Group()
            this.landedRocket.add(model)
            this.game.scene.add(this.landedRocket)
        }

        this.landedRocket.visible = true
        this.landedRocket.position.copy(position)
        this.landedRocket.position.y = position.y + MOON_CONFIG.travel.descentHeight

        this.landingGroundY = position.y
        // 新的一趟：取消上一次的“10 秒后消失”倒计时
        this.landedHideAt = 0

        // 另一颗星球上那枚降落火箭的碰撞箱先关掉（视觉已经搬走了，别留空气墙）
        const other = this.destination === 'moon' ? 'earth' : 'moon'
        const otherPhysical = this.landedPhysical[other]

        if(otherPhysical)
        {
            for(const collider of otherPhysical.colliders)
                collider.setEnabled(false)
        }
    }

    getEarthLandingPosition()
    {
        const source = this.game.rocketSite
        const land = source.config.land

        // 落在发射台平台边上（离塔台 9 米，不会和塔台/火箭位穿插）
        return new THREE.Vector3(
            source.group.position.x + 9,
            land?.topY ?? 0,
            source.group.position.z,
        )
    }

    getEarthPlayerPosition()
    {
        const source = this.game.rocketSite
        const land = source.config.land

        const position = new THREE.Vector3(source.group.position.x + 9, (land?.topY ?? 0) + 1.2, source.group.position.z + 6)

        return position
    }

    /**
     * 落地朝向：车头对着基地/塔台（车辆前进方向是本地 +X，绕 Y 转 θ 后为 (cosθ, 0, -sinθ)）
     */
    getYawToDestinationCenter(_position)
    {
        const center = this.destination === 'moon'
            ? this.game.moon.origin
            : this.game.rocketSite.group.position

        const dx = center.x - _position.x
        const dz = center.z - _position.z

        return Math.atan2(- dz, dx)
    }

    /**
     * 真正贴地：把降落的火箭压到地面，并给它补一个碰撞箱
     */
    land()
    {
        if(!this.landedRocket)
            return

        this.landedRocket.position.y = this.landingGroundY

        // 落地 10 秒后这枚“一次性”火箭自己消失
        this.landedKey = this.destination
        this.landedHideAt = performance.now() + 10000

        if(this.landedPhysical[this.destination])
        {
            // 之前来过这里：碰撞箱还在原地，重新打开就行
            for(const collider of this.landedPhysical[this.destination].colliders)
                collider.setEnabled(true)
        }
        else
        {
            this.landedRocket.updateMatrixWorld(true)

            const box = new THREE.Box3().setFromObject(this.landedRocket)
            const center = box.getCenter(new THREE.Vector3())
            const size = box.getSize(new THREE.Vector3())

            this.landedPhysical[this.destination] = this.game.physics.getPhysical({
                type: 'fixed',
                position: { x: center.x, y: center.y, z: center.z },
                colliders: [
                    { shape: 'cuboid', parameters: [ size.x / 2, size.y / 2, size.z / 2 ], category: 'object' },
                ],
            })
        }

        // 落地扬尘
        const base = this.landedRocket.position

        for(let i = 0; i < 16; i++)
        {
            const angle = Math.random() * Math.PI * 2
            const radius = 2 + Math.random() * 7

            this.spawnSmoke(new THREE.Vector3(
                base.x + Math.cos(angle) * radius,
                this.landingGroundY + 0.5 + Math.random() * 1.5,
                base.z + Math.sin(angle) * radius,
            ), 2.4 + Math.random() * 1.8, 0.6)
        }
    }

    finishFlight()
    {
        this.state = this.destination
        this.phase = 'idle'
        this.phaseTime = 0
        this.lift = 0

        this.game.view.lockCamera = false
        this.game.player.state = Player.STATE_DEFAULT
        this.game.physicalVehicle.activate()
        this.game.inputs.filters.clear()
        this.game.inputs.filters.add('wandering')

        this.setMapTriggerVisible(this.state === 'earth')

        this.game.notifications.show(
            this.state === 'moon'
                ? `<div class="top"><div class="title">🌕 Moon</div></div><div class="bottom"><div class="description">已抵达月球基地旁 · 发射台在基地西侧</div></div>`
                : `<div class="top"><div class="title">🌍 Earth</div></div><div class="bottom"><div class="description">已落回发射场 · 火箭 3 分钟后刷新</div></div>`,
            '',
            4,
        )
    }

    /* ------------------------------------------------------------------ */
    /* 环境（雾 / 裁剪面 / 地图按钮）                                       */
    /* ------------------------------------------------------------------ */

    applyEnvironment(_state)
    {
        if(_state === 'moon')
        {
            // 月球没有大气：天空纯黑，雾拉远，远裁剪面加大
            this.game.fog.override = {
                colorA: new THREE.Color('#000000'),
                colorB: new THREE.Color('#000000'),
                near: 60,
                far: 340,
            }

            // 白色太阳光 + 中性阴影：地球那套暖光会把灰色月面染成粉紫
            this.game.lighting.override = {
                color: new THREE.Color('#ffffff'),
                intensity: 1.5,
                shadow: new THREE.Color('#232329'),
            }

            this.setCameraFar(1200)
            this.setMapTriggerVisible(false)
            this.setEarthWorldVisible(false)
        }
        else
        {
            this.game.fog.override = null
            this.game.lighting.override = null
            this.setCameraFar(200)
            this.setMapTriggerVisible(true)
            this.setEarthWorldVisible(true)
        }
    }

    /**
     * 地球上的「跟着相机跑」的那几件东西（地面片、水面、草、落叶、风线）
     * 在月球上会跟着扎进月面：地面片和月面 z-fighting、水面会灌进陨石坑。
     * 月球期间统一藏起来，回地球再放出来。
     */
    setEarthWorldVisible(_visible)
    {
        const world = this.game.world

        if(!world)
            return

        for(const key of ['floor', 'waterSurface', 'grass', 'leaves', 'windLines'])
        {
            const mesh = world[key]?.mesh

            if(mesh)
                mesh.visible = _visible
        }
    }

    setCameraFar(_far)
    {
        const view = this.game.view

        for(const camera of [view.camera, view.defaultCamera, view.freeCamera])
        {
            if(!camera || camera.far === _far)
                continue

            camera.far = _far
            camera.updateProjectionMatrix()
        }
    }

    /* ------------------------------------------------------------------ */
    /* 3 分钟刷新                                                          */
    /* ------------------------------------------------------------------ */

    updateRespawns()
    {
        const now = performance.now()

        for(const key of ['earth', 'moon'])
        {
            if(!this.waitingRespawn[key] || now < this.respawnAt[key])
                continue

            const pad = key === 'earth' ? this.game.rocketSite : this.game.moon?.pad

            if(pad)
            {
                pad.setRocketVisible(true)
                pad.setRocketLift(0)
            }

            this.waitingRespawn[key] = false
        }
    }
}
