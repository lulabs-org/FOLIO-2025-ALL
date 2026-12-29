import * as THREE from 'three/webgpu'
import { Game } from './Game.js'
import { Player } from './Player.js'
import { clamp, smallestAngle } from './utilities/maths.js'

export class Character
{
    constructor()
    {
        this.game = Game.getInstance()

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

        // Clip names from the Universal Animation Library（地球人类与月球宇航员动作同名）
        this.clipNames = {
            idle: 'Idle_Loop',
            walk: 'Walk_Loop',
            jog: 'Jog_Fwd_Loop',
            sprint: 'Sprint_Loop',
            jumpStart: 'Jump_Start',
            jumpLoop: 'Jump_Loop',
            jumpLand: 'Jump_Land'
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
    }

    setModel(resource)
    {
        if(!resource)
            return

        const variant = resource === this.game.resources.characterModelMoon ? 'moon' : 'earth'

        if(this.rigs[variant])
            return

        const model = resource.scene

        // Prevent wrong culling with skinned meshes
        model.traverse((child) =>
        {
            if(child.isMesh)
                child.frustumCulled = false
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

        // 宇航员模型只有 Walk / Run 两段动画（没有 idle / 跳跃），需要一层适配：
        // 待机定格在走循环里「两脚并拢」的那一帧，走路用 Walk，跑/冲刺用 Run
        const walkClip = THREE.AnimationClip.findByName(resource.animations, 'Walk')
        const runClip = THREE.AnimationClip.findByName(resource.animations, 'Run')
        let idleTime

        if(walkClip && ! THREE.AnimationClip.findByName(resource.animations, this.clipNames.idle))
        {
            const clipFor = {
                idle: walkClip,
                walk: walkClip,
                jog: runClip ?? walkClip,
                sprint: runClip ?? walkClip,
                jumpStart: walkClip,
                jumpLoop: runClip ?? walkClip,
                jumpLand: walkClip
            }

            for(const name in clipFor)
            {
                // 同一段 clip 直接复用会拿到同一个 action，必须 clone 成独立 clip
                const clip = clipFor[name].clone()
                clip.name = name

                const action = mixer.clipAction(clip)
                action.__name = name
                animations[name] = action
            }

            // 模型自带约 0.27m 悬空：采样一整圈走循环，把脚底压到地面
            this.alignFeetToGround(model, mixer, walkClip)

            // 站定时定格在「两脚并拢」那一帧，否则站着像还在迈步
            idleTime = this.findIdlePoseTime(model, mixer, walkClip)
        }
        else
        {
            for(const name in this.clipNames)
            {
                const clip = THREE.AnimationClip.findByName(resource.animations, this.clipNames[name])

                if(! clip)
                    continue

                const action = mixer.clipAction(clip)
                action.__name = name
                animations[name] = action
            }
        }

        mixer.addEventListener('finished', (event) =>
        {
            this.onAnimationFinished(event)
        })

        this.rigs[variant] = {
            model: model,
            mixer: mixer,
            animations: animations,
            idleTime: idleTime
        }

        // 第一套模型到位就直接穿上
        if(! this.variant)
            this.setRig(variant)

        // 模型到位时如果人已经下车了，补上待机动作
        if(this.active)
            this.setAnimation('idle')
    }

    /**
     * 蒙皮模型对齐地面：
     * 直接量包围盒只能拿到绑定姿势，脚底不一定在 y = 0（这个宇航员模型浮了约 0.27m）。
     * 把走循环采样一圈，取脚底最低的一帧，再把模型整体下移，让人真正踩在地上。
     */
    alignFeetToGround(model, mixer, walkClip)
    {
        if(model.userData.feetAligned)
            return

        const box = new THREE.Box3()

        const measureMinY = () =>
        {
            model.updateMatrixWorld(true)
            box.makeEmpty()

            model.traverse((child) =>
            {
                if(child.isSkinnedMesh)
                {
                    child.computeBoundingBox()
                    box.union(child.boundingBox.clone().applyMatrix4(child.matrixWorld))
                }
                else if(child.isMesh)
                    box.union(new THREE.Box3().setFromObject(child))
            })

            return box.min.y
        }

        const probe = mixer.clipAction(walkClip.clone())
        probe.play()

        let minY = Infinity
        const steps = 16

        for(let i = 0; i < steps; i++)
        {
            mixer.setTime(walkClip.duration * i / steps)
            minY = Math.min(minY, measureMinY())
        }

        probe.stop()
        mixer.setTime(0)

        if(Number.isFinite(minY) && Math.abs(minY) > 0.001)
        {
            for(const child of model.children)
                child.position.y -= minY

            console.log('[Character] 脚底对齐地面，下移', minY.toFixed(3), 'm')
        }

        model.userData.feetAligned = true
    }

    /**
     * 模型没有独立的 idle 动画，所以从走循环里挑一帧「两脚并拢」的姿势：
     * 停在任意一帧会定格成迈了一半步的样子，看着像站着还在走。
     */
    findIdlePoseTime(model, mixer, walkClip)
    {
        const leftFoot = model.getObjectByName('LeftFoot')
        const rightFoot = model.getObjectByName('RightFoot')

        if(! leftFoot || ! rightFoot)
            return 0

        const probe = mixer.clipAction(walkClip.clone())
        probe.play()

        const left = new THREE.Vector3()
        const right = new THREE.Vector3()

        let bestTime = 0
        let bestSpread = Infinity
        const steps = 24

        for(let i = 0; i < steps; i++)
        {
            const time = walkClip.duration * i / steps

            mixer.setTime(time)
            model.updateMatrixWorld(true)

            left.setFromMatrixPosition(leftFoot.matrixWorld)
            right.setFromMatrixPosition(rightFoot.matrixWorld)

            // 两脚沿前进方向（模型局部 +Z）的距离，越小越接近并腿站立
            const spread = Math.abs(left.z - right.z)

            if(spread < bestSpread)
            {
                bestSpread = spread
                bestTime = time
            }
        }

        probe.stop()
        mixer.setTime(0)

        return bestTime
    }

    /**
     * 切换到指定模型（'earth' | 'moon'）：隐藏另一套，换上对应的 mixer 与动作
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
        // 只有宇航员这种「没有独立 idle」的模型才有定格时间，人形模型为 undefined
        this.idleTime = rig.idleTime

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
     * 火箭落点决定穿什么：在月球就是宇航员
     */
    updateRig()
    {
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

            if(! this.grounded)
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
        if(this.current === name || !this.animations || ! this.animations[name])
            return

        const action = this.animations[name]
        const previousAction = this.animations[this.current]
        const loop = typeof options.loop !== 'undefined' ? options.loop : true
        const fade = typeof options.fade !== 'undefined' ? options.fade : 0.2
        // 没有独立 idle 的模型（宇航员）站定时定格，不然会一直原地迈步
        const defaultTimeScale = name === 'idle' && this.idleTime !== undefined ? 0 : 1
        const timeScale = typeof options.timeScale !== 'undefined' ? options.timeScale : defaultTimeScale

        action.reset()
        action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1)
        action.clampWhenFinished = ! loop
        action.timeScale = timeScale

        if(name === 'idle' && this.idleTime !== undefined)
            action.time = this.idleTime

        action.setEffectiveWeight(1)
        action.fadeIn(fade)
        action.play()

        if(previousAction)
            previousAction.fadeOut(fade)

        this.current = name
    }

    updateLocomotion()
    {
        const speed = this.animationSpeed

        let name = 'idle'

        if(speed > this.settings.jogSpeed + 2.4)
            name = 'sprint'
        else if(speed > this.settings.walkSpeed + 1.3)
            name = 'jog'
        else if(speed > 0.15)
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
