import * as THREE from 'three/webgpu'
import { Game } from './Game.js'
import { Player } from './Player.js'
import { clamp, smallestAngle } from './utilities/maths.js'

export class Character
{
    // 人形角色的目标身高（米）：胶囊体 0.3 + 0.6×2 正好按这个比例摆的
    static TARGET_HEIGHT = 1.75
    // 可选角色：星际战士（Blender 自绑骨，带 Walk/Run/Jump）与岛屿默认角色
    static MODELS = ['marine', 'classic']
    static MODEL_STORAGE_KEY = 'folio.characterModel'

    // 读上次选的角色，默认星际战士
    static loadModelKey()
    {
        try
        {
            const saved = localStorage.getItem(Character.MODEL_STORAGE_KEY)

            if(Character.MODELS.includes(saved))
                return saved
        }
        catch(error) {}

        return 'marine'
    }
    // 走路类动作（互切时接相位、判断滞回用）
    static LOCOMOTION = ['walk', 'jog', 'sprint']
    // 降级滞回量：已在某个速度档时，要再慢这么多才降一档
    static LOCO_HYSTERESIS = 0.5

    constructor()
    {
        this.game = Game.getInstance()

        // 当前角色模型（'marine' 星际战士 / 'classic' 岛屿默认），设置面板可切
        this.modelKey = Character.loadModelKey()
        this.currentModelResource = null

        // State
        this.active = false
        this.grounded = false
        this.verticalVelocity = 0
        this.speed = 0
        this.animationSpeed = 0
        this.rotationY = 0
        this.jumpHeld = false
        this.fallStart = null
        this.current = null

        // Settings
        this.settings = {}
        this.settings.capsuleRadius = 0.3
        this.settings.capsuleHalfHeight = 0.6
        this.settings.walkSpeed = 1.6
        this.settings.jogSpeed = 4.2
        this.settings.sprintSpeed = 8.5
        this.settings.speedEasing = 8
        this.settings.rotationEasing = 12
        this.settings.jumpVelocity = 5.2
        this.settings.gravity = - 9.81
        // 月球：重力约为地球的 1/6，起跳速度压低，换来更长的滞空和飘着走的感觉
        this.settings.moonGravity = - 1.62
        this.settings.moonJumpVelocity = 2.2
        this.settings.moonSpeedEasing = 3.2
        this.settings.enterDistance = 5
        this.settings.facingOffset = 0

        /**
         * 每个槽位按顺序找第一个存在的片段：
         * 默认角色是 Universal Animation Library 的命名（Idle_Loop / Walk_Loop …），
         * 自己绑骨的模型（static/player/marine.glb）只有 Walk / Run / Jump 三条。
         */
        this.clipNames = {
            idle: [ 'Idle_Loop', 'Idle' ],
            walk: [ 'Walk_Loop', 'Walk' ],
            jog: [ 'Jog_Fwd_Loop', 'Jog', 'Run' ],
            sprint: [ 'Sprint_Loop', 'Sprint', 'Run' ],
            jumpStart: [ 'Jump_Start', 'Jump' ],
            jumpLoop: [ 'Jump_Loop' ],
            jumpLand: [ 'Jump_Land' ]
        }

        this.referenceSpeeds = {
            walk: this.settings.walkSpeed,
            jog: this.settings.jogSpeed,
            sprint: this.settings.sprintSpeed
        }

        this.upAxis = new THREE.Vector3(0, 1, 0)
        this.position = new THREE.Vector3()

        this.setVisual()
        this.setPhysical()
        this.setInputs()

        // 地球/月球换模型（火箭状态变化时）
        this.game.ticker.events.on('tick', () =>
        {
            this.updateRig()
        }, 1)

        this.game.ticker.events.on('tick', () =>
        {
            this.updatePrePhysics()
        }, 2)

        this.game.ticker.events.on('tick', () =>
        {
            this.updatePostPhysics()
        }, 6)

        this.setDebug()
    }

    setVisual()
    {
        // 地球人类与月球宇航员共用同一副骨架和同一批动作，两套模型都挂在
        // modelGroup 下，按火箭状态切换显示。模型仍然后加载，避免首屏等大文件。
        this.rigs = {}
        this.variant = null
        this.modelGroup = new THREE.Group()

        this.object = this.game.objects.add({
            model: this.modelGroup
        })
        this.object3D = this.object.visual.object3D
        this.object3D.visible = false

        this.setModel(this.game.resources.characterModel)
        this.setModel(this.game.resources.characterModelMoon)
        this.setModel(this.game.resources.marineModel)
    }

    setModel(resource)
    {
        if(!resource)
            return

        const variant = resource === this.game.resources.characterModelMoon ? 'moon'
            : resource === this.game.resources.marineModel ? 'marine'
            : 'earth'

        if(this.rigs[variant])
            return

        const model = resource.scene
        const isCustomModel = resource === this.game.resources.playerModel

        // 自定义模型（混元生成）正面朝 -Z，补偿 180°；
        // 有骨骼动画时直接播动画，没有才退回程序化姿态
        if(isCustomModel)
        {
            model.rotation.y = Math.PI
            this.proceduralPose = (resource.animations || []).length === 0
            this.stepPhase = 0

            // 拿到的是没绑骨的旧模型时，早点在控制台报出来，别让人以为是动画坏了
            if(this.proceduralPose)
                console.warn('[character] 玩家模型没有骨骼动画，已退回程序化姿态（多半是旧缓存）')
        }

        /**
         * 尺寸归一化：胶囊体按 1.8 米的人做的（半径 0.3 + 半高 0.6），
         * 但外部绑骨的模型不一定按这个比例（这只星际战士量出来只有 1.03 米，摆进世界会像个玩偶）。
         * 模型原点在脚底，所以直接按包围盒高度换算缩放，脚不会离地。
         */
        const bounds = new THREE.Box3().setFromObject(model)
        const modelHeight = bounds.max.y - bounds.min.y

        if(modelHeight > 0.01 && (modelHeight < Character.TARGET_HEIGHT * 0.8 || modelHeight > Character.TARGET_HEIGHT * 1.2))
        {
            const scale = Character.TARGET_HEIGHT / modelHeight
            model.scale.setScalar(scale)
            console.info(`[character] 模型高度 ${modelHeight.toFixed(2)} m，已缩放到 ${Character.TARGET_HEIGHT} m（×${scale.toFixed(2)}）`)
        }

        // Prevent wrong culling with skinned meshes
        model.traverse((child) =>
        {
            if(child.isMesh)
                child.frustumCulled = false
        })

        // 材质名必须唯一：Materials 按名字缓存实例，GLB 里的槽默认叫 Material_0，
        // 撞上别的模型就会共用同一份材质（贴图直接错乱）
        model.traverse((child) =>
        {
            if(!child.isMesh || !child.material)
                return

            const materials = Array.isArray(child.material) ? child.material : [ child.material ]

            for(const material of materials)
                material.name = 'characterSkin'
        })

        // 模型是后加进容器的，objects.add 当时只看到空容器，
        // 这里补一遍材质与阴影处理
        this.game.materials.updateObject(model)

        model.traverse((child) =>
        {
            if(child.isMesh)
            {
                child.castShadow = true
                child.receiveShadow = true
            }
        })

        model.visible = false
        this.modelGroup.add(model)

        // 每个变体各自一个 mixer，动作名一致，切换时只换 mixer
        const mixer = new THREE.AnimationMixer(model)
        const animations = {}

        for(const name in this.clipNames)
        {
            // 每个槽位按顺序找第一个存在的片段：默认角色用 Universal Animation Library
            // 的命名（Idle_Loop / Walk_Loop …），自绑骨的星际战士只有 Walk / Run / Jump
            const candidates = Array.isArray(this.clipNames[name]) ? this.clipNames[name] : [ this.clipNames[name] ]
            const clip = candidates
                .map((clipName) => THREE.AnimationClip.findByName(resource.animations, clipName))
                .find(Boolean)

            if(! clip)
                continue

            const action = mixer.clipAction(clip)
            action.__name = name
            animations[name] = action
        }

        /**
         * 没有待机片段时补一条空动作。不补的话 setAnimation('idle') 会直接返回，
         * 上一个走路动作永远不淡出——人停下还在原地迈腿。
         * 空动作没有任何轨道，播放后骨架自然回到绑定姿态（我们绑的就是站立持枪姿态）。
         */
        if(! animations.idle)
        {
            const action = mixer.clipAction(new THREE.AnimationClip('Idle_Empty', 1, []))
            action.__name = 'idle'
            animations.idle = action
        }

        mixer.addEventListener('finished', (event) =>
        {
            this.onAnimationFinished(event)
        })

        this.rigs[variant] = {
            model: model,
            mixer: mixer,
            animations: animations
        }

        // 第一套模型到位就直接穿上
        if(! this.variant)
            this.setRig(variant)

        // 模型到位时如果人已经下车了，补上待机动作
        if(this.active)
            this.setAnimation('idle')
    }

    /**
     * 切换到指定模型（'earth' | 'moon' | 'marine'）：隐藏其它几套，换上对应的 mixer 与动作
     */
    setRig(name)
    {
        const rig = this.rigs[name]

        if(! rig || this.variant === name)
            return

        for(const otherName in this.rigs)
            this.rigs[otherName].model.visible = otherName === name

        this.variant = name
        this.mixer = rig.mixer
        this.animations = rig.animations
        this.current = null

        if(this.active)
            this.setAnimation('idle')
    }

    /**
     * 是否在月球（含飞往月球途中）
     */
    get isOnMoon()
    {
        const travel = this.game.rocketTravel

        return travel?.state === 'moon' || (travel?.state === 'flight' && travel?.destination === 'moon')
    }

    /**
     * 穿哪套模型：设置里选了星际战士就用它，否则按火箭落点（地球人类 / 月球宇航员）
     */
    updateRig()
    {
        if(this.modelKey === 'marine' && this.rigs.marine)
        {
            this.setRig('marine')

            return
        }

        this.setRig(this.isOnMoon ? 'moon' : 'earth')
    }

    // 某个角色键对应的资源：marine = 星际战士，其余回落到默认角色
    getModelResource(key = this.modelKey)
    {
        const resources = this.game.resources || {}

        if(key === 'marine' && resources.marineModel)
            return resources.marineModel

        return resources.characterModel || null
    }

    cycleModel()
    {
        this.setModelKey(this.modelKey === 'marine' ? 'classic' : 'marine')
    }

    setModelKey(key)
    {
        this.modelKey = key

        try
        {
            localStorage.setItem(Character.MODEL_STORAGE_KEY, key)
        }
        catch(error) {}

        this.applyModelKey()
    }

    /**
     * 按设置把模型穿上：选了星际战士就建/用它那套，否则回落到地球人类
     */
    applyModelKey()
    {
        if(this.modelKey === 'marine')
        {
            this.setModel(this.getModelResource('marine'))
            this.setRig('marine')

            return
        }

        this.setModel(this.getModelResource('classic'))
        this.setRig(this.isOnMoon ? 'moon' : 'earth')
    }

    setPhysical()
    {
        const spawnPosition = this.game.physicalVehicle.position

        const rigidBodyDesc = this.game.RAPIER.RigidBodyDesc
            .kinematicPositionBased()
            .setTranslation(spawnPosition.x, spawnPosition.y, spawnPosition.z)

        this.body = this.game.physics.world.createRigidBody(rigidBodyDesc)

        const colliderDesc = this.game.RAPIER.ColliderDesc
            .capsule(this.settings.capsuleHalfHeight, this.settings.capsuleRadius)
            .setCollisionGroups(this.game.physics.categories.object)

        this.collider = this.game.physics.world.createCollider(colliderDesc, this.body)

        this.body.setEnabled(false)

        this.controller = this.game.physics.world.createCharacterController(0.02)
        this.controller.setUp({ x: 0, y: 1, z: 0 })
        this.controller.enableAutostep(0.4, 0.2, true)
        this.controller.enableSnapToGround(0.5)
        this.controller.setMaxSlopeClimbAngle(0.9)
        this.controller.setMinSlopeSlideAngle(0.7)
        this.controller.setApplyImpulsesToDynamicBodies(true)
        this.controller.setCharacterMass(1)

        this.position.copy(spawnPosition)
    }

    onAnimationFinished(event)
    {
        const name = event.action.__name

        if(name === 'jumpStart')
        {
            if(this.current !== 'jumpStart')
                return

            // 自绑骨模型只有一整段 Jump，没有 Jump_Loop：直接回行走状态，别卡在最后一帧
            if(! this.grounded && this.animations.jumpLoop)
                this.setAnimation('jumpLoop')
            else
                this.updateLocomotion()
        }
        else if(name === 'jumpLand' && this.current === 'jumpLand')
        {
            this.updateLocomotion()
        }
    }

    setInputs()
    {
        this.game.inputs.addActions([
            { name: 'characterToggle',   categories: [ 'wandering', 'walking' ], keys: [ 'Keyboard.KeyC' ] },
            { name: 'characterForward',  categories: [ 'walking' ], keys: [ 'Keyboard.ArrowUp', 'Keyboard.KeyW', 'Gamepad.up' ] },
            { name: 'characterBackward', categories: [ 'walking' ], keys: [ 'Keyboard.ArrowDown', 'Keyboard.KeyS', 'Gamepad.down' ] },
            { name: 'characterLeft',     categories: [ 'walking' ], keys: [ 'Keyboard.ArrowLeft', 'Keyboard.KeyA', 'Gamepad.left' ] },
            { name: 'characterRight',    categories: [ 'walking' ], keys: [ 'Keyboard.ArrowRight', 'Keyboard.KeyD', 'Gamepad.right' ] },
            { name: 'characterBoost',    categories: [ 'walking' ], keys: [ 'Keyboard.ShiftLeft', 'Keyboard.ShiftRight', 'Gamepad.circle' ] },
            { name: 'characterSlow',     categories: [ 'walking' ], keys: [ 'Keyboard.ControlLeft', 'Keyboard.ControlRight', 'Keyboard.KeyB', 'Gamepad.square' ] },
            { name: 'characterJump',     categories: [ 'walking' ], keys: [ 'Keyboard.Space', 'Gamepad.cross' ] },
        ])

        this.game.inputs.events.on('characterToggle', (action) =>
        {
            if(action.active)
                this.toggle()
        })
    }

    toggle()
    {
        // 正在开船：C 先当成下船。否则人会从船上“下来”，而相机和地图还跟着船跑
        if(this.game.player.mode === Player.MODE_BOAT)
        {
            this.game.player.getOffBoat()
            return
        }

        if(this.active)
        {
            // Character is out => Try to enter the vehicle
            this.enterVehicle()
        }
        else
        {
            // In vehicle => Only exit when the player is in a normal state (e.g. not dying)
            if(this.game.player.state !== Player.STATE_DEFAULT)
                return

            this.exitVehicle()
        }
    }

    exitVehicle()
    {
        // Compute position on the left side of the vehicle
        const vehiclePosition = this.game.physicalVehicle.position
        const vehicleForward = this.game.physicalVehicle.forward
        const side = new THREE.Vector3(vehicleForward.z, 0, - vehicleForward.x).normalize()

        const position = new THREE.Vector3(
            vehiclePosition.x + side.x * 2.1,
            vehiclePosition.y,
            vehiclePosition.z + side.z * 2.1
        )

        // Freeze vehicle
        this.game.physicalVehicle.deactivate()

        this.activateAt(position, Math.atan2(vehicleForward.x, vehicleForward.z))
    }

    /**
     * 把人放到世界里任意一个坐标上（开船下船时落到最近的岸上走的就是这条路）。
     * 只管“放出人”，车冻不冻由调用方决定——走路本来是下车状态，所以顺手锁了 player.state。
     */
    activateAt(position, rotationY = this.rotationY)
    {
        // 先确认穿着：月球上放出来的必须是宇航员
        this.updateRig()

        this.game.player.state = Player.STATE_LOCKED

        // Activate character
        this.active = true
        this.body.setEnabled(true)
        this.body.setTranslation(position, true)
        this.verticalVelocity = 0
        this.speed = 0
        this.animationSpeed = 0
        this.grounded = false
        this.fallStart = null
        this.position.copy(position)
        this.rotationY = rotationY
        this.object3D.visible = true
        this.object3D.position.set(
            position.x,
            position.y - this.settings.capsuleRadius - this.settings.capsuleHalfHeight,
            position.z
        )
        this.object3D.quaternion.setFromAxisAngle(this.upAxis, this.rotationY + this.settings.facingOffset)
        this.setAnimation('idle')

        // Inputs
        this.game.inputs.filters.clear()
        this.game.inputs.filters.add('walking')

        // View > Focus point
        this.game.view.focusPoint.isTracking = true
        this.game.view.focusPoint.trackedPosition.copy(this.position)
    }

    /**
     * 把人收起来，但不把方向盘交回给车（上船：人不见了，车仍然冻在岸边）。
     */
    deactivate()
    {
        this.active = false
        this.object3D.visible = false
        this.body.setEnabled(false)
        this.speed = 0
        this.animationSpeed = 0
        this.verticalVelocity = 0
    }

    enterVehicle()
    {
        // Distance to vehicle
        const vehiclePosition = this.game.physicalVehicle.position
        const distance = Math.hypot(vehiclePosition.x - this.position.x, vehiclePosition.z - this.position.z)

        if(distance > this.settings.enterDistance)
        {
            this.game.notifications.show(
                /* html */`
                    <div class="top">
                        <div class="title">Too far away</div>
                    </div>
                    <div class="bottom">
                        <div class="description">Get closer to your car</div>
                    </div>
                `,
                '',
                3,
                null,
                'characterTooFar'
            )
            return
        }

        // Deactivate character
        this.deactivate()

        // Unfreeze vehicle
        this.game.physicalVehicle.activate()
        this.game.player.state = Player.STATE_DEFAULT

        // Inputs
        this.game.inputs.filters.clear()
        this.game.inputs.filters.add('wandering')
    }

    setAnimation(name, options = {})
    {
        /**
         * 自制模型只有一条整段 Jump，没有 Jump_Loop / Jump_Land 这两截。
         * 这种时候不能干等着：退化成走路/待机，否则人会卡在跳跃最后一帧（落地后原地定格）。
         */
        if(! this.animations[name])
        {
            if(name === 'jumpLoop' || name === 'jumpLand')
                this.updateLocomotion()

            return
        }

        if(this.current === name || ! this.animations || ! this.animations[name])
            return

        const action = this.animations[name]
        const previous = this.animations[this.current]
        const loop = typeof options.loop !== 'undefined' ? options.loop : true
        const fade = typeof options.fade !== 'undefined' ? options.fade : 0.2
        const timeScale = typeof options.timeScale !== 'undefined' ? options.timeScale : 1

        action.reset()
        action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1)
        action.clampWhenFinished = ! loop
        action.timeScale = timeScale
        action.setEffectiveWeight(1)

        /**
         * 走路 ↔ 跑步互切时把循环相位接上。
         * reset() 会把时间归零，速度在阈值附近抖一下就等于每切一次都从第 0 帧重新起步，
         * 画面上就是“一顿一顿、像定格”。按归一化相位映射到新片段同一进度。
         */
        if(previous && previous !== action && Character.LOCOMOTION.includes(name) && Character.LOCOMOTION.includes(this.current))
        {
            const previousClip = previous.getClip()
            const duration = action.getClip().duration

            if(previousClip.duration > 0 && duration > 0)
                action.time = (previous.time / previousClip.duration) * duration % duration
        }

        action.fadeIn(fade)
        action.play()

        /**
         * 把所有其它还带权重的动作一起清掉，不能只淡出 previousAction。
         * 跳跃那类 clampWhenFinished 的动作播完会停在最后一帧、权重一直是 1，
         * 而且此时它是 paused 状态，光靠 fadeOut 清不掉——结果跑步时腿上还叠着
         * 一半收腿的跳跃姿势，看着就是“小腿往肚皮翻”。
         */
        for(const key in this.animations)
        {
            const other = this.animations[key]

            if(other === action || other.getEffectiveWeight() <= 0.001)
                continue

            if(other.paused)
                other.stop()
            else
                other.fadeOut(fade)
        }

        this.current = name
    }

    updateLocomotion()
    {
        const speed = this.animationSpeed
        const h = Character.LOCO_HYSTERESIS

        let name = 'idle'

        /**
         * 每个阈值都加一段滞回：已经处在某个状态时，要掉出阈值再多一点才降级。
         * 不加的话速度在阈值上下一抖，就会每帧都在 walk/jog/sprint 之间来回切，
         * 每次切都 reset 动作 —— 表现就是跑起来卡顿、定格。
         */
        if(speed > this.settings.jogSpeed + 2.4 + (this.current === 'sprint' ? h : 0))
            name = 'sprint'
        else if(speed > this.settings.walkSpeed + 1.3 + (this.current === 'jog' || this.current === 'sprint' ? h : 0))
            name = 'jog'
        else if(speed > Math.max(0.04, 0.15 - (this.current === 'walk' ? h : 0)))
            name = 'walk'

        this.setAnimation(name)

        if(name !== 'idle' && this.animations && this.animations[name])
            this.animations[name].timeScale = clamp(speed / this.referenceSpeeds[name], 0.5, 1.75)
    }

    updatePrePhysics()
    {
        if(! this.active)
            return

        const delta = this.game.ticker.deltaScaled

        // 月球上重力小、起步和刹车都更飘
        const onMoon = this.isOnMoon
        const gravity = onMoon ? this.settings.moonGravity : this.settings.gravity
        const speedEasing = onMoon ? this.settings.moonSpeedEasing : this.settings.speedEasing

        /**
         * Inputs
         */
        let inputX = 0
        let inputY = 0

        if(this.game.inputs.actions.get('characterForward').active)
            inputY += 1
        if(this.game.inputs.actions.get('characterBackward').active)
            inputY -= 1
        if(this.game.inputs.actions.get('characterRight').active)
            inputX += 1
        if(this.game.inputs.actions.get('characterLeft').active)
            inputX -= 1

        // Gamepad joystick
        const joystick = this.game.inputs.gamepad.joysticks.left

        if(inputX === 0 && inputY === 0 && joystick.active)
        {
            inputX = joystick.safeX
            inputY = - joystick.safeY
        }

        // Direction (relative to the camera)
        const inputLength = Math.hypot(inputX, inputY)
        let direction = null
        let targetSpeed = 0

        if(inputLength > 0.01)
        {
            const theta = this.game.view.spherical.theta
            const forward = new THREE.Vector3(- Math.sin(theta), 0, - Math.cos(theta))
            const right = new THREE.Vector3(Math.cos(theta), 0, - Math.sin(theta))

            direction = forward.multiplyScalar(inputY / inputLength).add(right.multiplyScalar(inputX / inputLength)).normalize()

            // Speed
            if(this.game.inputs.actions.get('characterBoost').active)
                targetSpeed = this.settings.sprintSpeed
            else if(this.game.inputs.actions.get('characterSlow').active)
                targetSpeed = this.settings.walkSpeed
            else
                targetSpeed = this.settings.walkSpeed

            targetSpeed *= Math.min(1, inputLength)
        }

        /**
         * Speed
         */
        this.speed += (targetSpeed - this.speed) * Math.min(1, delta * speedEasing)

        if(this.speed < 0.005)
            this.speed = 0

        /**
         * Rotation
         */
        if(direction)
        {
            const targetRotationY = Math.atan2(direction.x, direction.z)

            this.rotationY += smallestAngle(this.rotationY, targetRotationY) * Math.min(1, delta * this.settings.rotationEasing)
        }

        /**
         * Jump
         */
        const jumpAction = this.game.inputs.actions.get('characterJump')

        if(this.grounded && this.verticalVelocity <= 0 && jumpAction.active && ! this.jumpHeld)
        {
            this.verticalVelocity = onMoon ? this.settings.moonJumpVelocity : this.settings.jumpVelocity
            this.grounded = false
            this.fallStart = this.game.ticker.elapsed

            this.setAnimation('jumpStart', { loop: false, fade: 0.1, timeScale: 1.6 })
        }

        this.jumpHeld = jumpAction.active

        /**
         * Gravity
         */
        this.verticalVelocity += gravity * delta

        /**
         * Collisions
         */
        const desiredMovement = {
            x: direction ? direction.x * this.speed * delta : 0,
            y: this.verticalVelocity * delta,
            z: direction ? direction.z * this.speed * delta : 0
        }

        this.controller.computeColliderMovement(this.collider, desiredMovement)
        const correctedMovement = this.controller.computedMovement()

        /**
         * Grounded
         */
        const grounded = this.controller.computedGrounded()

        if(grounded && this.verticalVelocity <= 0)
        {
            if(! this.grounded)
                this.onLand()

            this.verticalVelocity = 0
            this.grounded = true
        }
        else
        {
            this.grounded = false
        }

        if(this.grounded)
            this.fallStart = null
        else if(this.fallStart === null)
            this.fallStart = this.game.ticker.elapsed

        /**
         * Animation speed (theoretical speed capped by actual movement)
         */
        const actualSpeed = Math.hypot(correctedMovement.x, correctedMovement.z) / delta
        this.animationSpeed += (Math.min(actualSpeed, this.speed) - this.animationSpeed) * Math.min(1, delta * 10)

        /**
         * Apply to body
         */
        const translation = this.body.translation()
        this.body.setNextKinematicTranslation({
            x: translation.x + correctedMovement.x,
            y: translation.y + correctedMovement.y,
            z: translation.z + correctedMovement.z
        })
    }

    updatePostPhysics()
    {
        if(! this.active)
            return

        /**
         * Animations
         */
        if(this.mixer)
            this.mixer.update(this.game.ticker.deltaScaled)

        if(this.grounded)
        {
            if(this.current !== 'jumpStart' && this.current !== 'jumpLand')
                this.updateLocomotion()
        }
        else if(this.current !== 'jumpStart' && this.current !== 'jumpLand' && this.current !== 'jumpLoop')
        {
            const fallDuration = this.fallStart !== null ? this.game.ticker.elapsed - this.fallStart : 0

            if(fallDuration > 0.5)
                this.setAnimation('jumpLoop')
        }

        /**
         * Visual
         */
        const translation = this.body.translation()

        this.position.set(translation.x, translation.y, translation.z)

        this.object3D.position.set(
            translation.x,
            translation.y - this.settings.capsuleRadius - this.settings.capsuleHalfHeight,
            translation.z
        )
        this.object3D.quaternion.setFromAxisAngle(this.upAxis, this.rotationY + this.settings.facingOffset)

        // 静态自定义模型：没有骨骼动画，用程序化姿态模拟跑动（上下颠簸 + 前倾 + 轻微摇摆）
        if(this.proceduralPose && this.poseGroup)
        {
            const speed = this.animationSpeed
            const delta = this.game.ticker.deltaScaled
            const moving = speed > 0.25

            this.stepPhase += delta * (moving ? Math.min(speed * 1.4, 16) : 2.2)

            const bob = moving ? Math.min(speed / 8, 1) * 0.055 : 0.014

            this.poseGroup.position.y = Math.abs(Math.sin(this.stepPhase)) * bob
            this.poseGroup.rotation.x = moving ? Math.min(speed / this.settings.sprintSpeed, 1) * 0.16 : 0
            this.poseGroup.rotation.z = Math.sin(this.stepPhase) * 0.04 * Math.min(speed / 6, 1)
        }

        /**
         * View > Focus point
         */
        this.game.view.focusPoint.trackedPosition.copy(this.position)

        /**
         * Tracks > Focus point
         */
        this.game.tracks.focusPoint.set(this.position.x, this.position.z)
    }

    onLand()
    {
        const fallDuration = this.fallStart !== null ? this.game.ticker.elapsed - this.fallStart : 0

        if(this.current === 'jumpStart' || this.current === 'jumpLoop' || fallDuration > 0.4)
            this.setAnimation('jumpLand', { loop: false, fade: 0.15, timeScale: 1.6 })
    }

    setDebug()
    {
        if(this.game.debug.active)
        {
            const debugPanel = this.game.debug.panel.addFolder({
                title: '🚶 Character',
                expanded: false,
            })

            debugPanel.addBinding(this.settings, 'walkSpeed', { min: 0, max: 16, step: 0.1 })
            debugPanel.addBinding(this.settings, 'jogSpeed', { min: 0, max: 16, step: 0.1 })
            debugPanel.addBinding(this.settings, 'sprintSpeed', { min: 0, max: 16, step: 0.1 })
            debugPanel.addBinding(this.settings, 'jumpVelocity', { min: 0, max: 12, step: 0.1 })
            debugPanel.addButton({ title: 'Toggle' }).on('click', () =>
            {
                this.toggle()
            })
        }
    }
}
