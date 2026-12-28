import * as THREE from 'three/webgpu'
import { Game } from '../Game.js'
import { Player } from '../Player.js'
import { InteractivePoints } from '../InteractivePoints.js'
import { smallestAngle } from '../utilities/maths.js'

/**
 * 边境牧羊犬「阿牧」（混元3D 生成，scripts/rig_dog.py 绑定骨骼与动画后导出 static/dog/dog.glb）
 * 摆在唐一琳的竹子围栏地盘里，纯视觉、不参与物理。
 *
 * 模型带骨骼：21 根关节 + 6 个动画剪辑（Idle / Walk / Run / Sit / Jump / Stand），
 * 由 AnimationMixer 按状态交叉淡入切换，走路/跑步的播放速度跟随移动速度，
 * 所以腿和尾巴是真的在动。行为逻辑仍是巡逻 → 靠近玩家停下看人 → 偶尔坐下。
 * 头顶气泡显示它说的话；按 Q 打开对话框，后端转发 DeepSeek 生成回答，
 * 再用浏览器 speechSynthesis 念出来（狼/狗腔调靠 pitch 抬高 + 语速加快）
 *
 * 随时按 K 可以接管：AI 停摆，WASD 带着它走/跑（Shift 加速），空格跳，T 站起来（后腿直立），
 * 镜头跟着狗走，再按 K 放开。
 * 接管时人和车都会先停下（开车时车原地冻住），放开后人就站在狗旁边。
 */

const HOME = { x: 51, z: -4.8 }
const TERRITORY = { minX: 16, maxX: 86, minZ: -37, maxZ: 27.4 }
const WANDER_RADIUS = 9
const WALK_SPEED = 1.15
const RUN_SPEED = 3.2
const PLAYER_NEAR_DISTANCE = 3.2
const PLAYER_NOTICE_DISTANCE = 12

// 手动控制（按 K 接管）：默认走路，按住 Shift 或 Z 才跑
const CONTROL_WALK_SPEED = 1.5
const CONTROL_RUN_SPEED = 4.6
const CONTROL_SPEED_EASING = 8
const CONTROL_ROTATION_EASING = 9

// 跳跃：初速度和重力让滞空时间和 Jump 剪辑（22 帧 @30fps ≈ 0.73s）对齐
const JUMP_VELOCITY = 4.6
const JUMP_GRAVITY = 13
const JUMP_CLIP_SPEED = 1

const GREETINGS = [
    '汪！是你呀，我一直在围栏这儿守着。',
    '（摇尾巴）要摸摸头吗？',
    '汪汪！今天地盘很安全，放心逛。',
    '（歪头）你身上有零食的味道……',
]

export class Dog
{
    constructor()
    {
        this.game = Game.getInstance()

        this.ready = false
        this.state = 'idle'
        this.speed = 0
        this.target = null
        this.targetDeadline = 0
        this.nextThinkAt = 0
        this.sitUntil = 0
        this.facing = Math.PI
        this.groundTimer = 0
        this.pointSyncAt = - 1
        this.greetedAt = - Infinity

        this.bubbleVisibleUntil = 0

        // 手动控制：按 K 接管期间 AI 完全停摆，由玩家带着跑
        this.controlled = false
        this.controlSpeed = 0
        this.defaultRadiusEdges = null
        this.interactivePointBaseScale = null
        // 跳跃 / 站起来（只在手动控制时触发）
        this.airborne = false
        this.verticalVelocity = 0
        this.jumpHeld = false
        this.standing = false
        // 巡逻中心：被玩家带到别处之后，就以新位置为家，不再自己跑回围栏
        this.home = { x: HOME.x, z: HOME.z }

        this.chat = {
            messages: [],
            busy: false,
            voice: true,
        }

        this.setModel()
        this.setBubble()
        this.setInteraction()
        this.setControlInputs()
        this.setChat()

        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        }, 6)
    }

    /**
     * 模型
     */
    setModel()
    {
        const model = this.game.resources.dogModel.scene

        // 模型长度沿 X、最高点（耳朵）在 +X 一侧，即狗头朝 +X；转到面朝 +Z
        model.rotation.y = - Math.PI / 2

        // 放大两倍：头顶约 1.24m
        const targetHeight = 1.24
        let box = new THREE.Box3().setFromObject(model)
        const size = box.getSize(new THREE.Vector3())
        model.scale.setScalar(targetHeight / size.y)

        // 脚底对齐到原点，之后起伏/前倾都由 body 承担，不会把狗陷进地里
        box = new THREE.Box3().setFromObject(model)
        model.position.y = - box.min.y

        // 层级：root（朝向 + 世界坐标）→ body（程序化起伏）→ model（模型自身的朝向/缩放）
        this.body = new THREE.Group()
        this.body.add(model)

        this.root = new THREE.Group()
        this.root.add(this.body)
        this.root.position.set(HOME.x, 0, HOME.z)
        this.root.rotation.y = this.facing

        this.model = model

        // 骨骼动画：4 个剪辑按状态交叉淡入切换
        const clips = this.game.resources.dogModel.animations || []

        if(clips.length)
        {
            this.mixer = new THREE.AnimationMixer(model)
            this.actions = {}

            for(const clip of clips)
            {
                const action = this.mixer.clipAction(clip)

                // 坐下和跳跃都是一次性动作，播完停在最后一帧
                if(clip.name === 'Sit' || clip.name === 'Jump')
                {
                    action.setLoop(THREE.LoopOnce, 1)
                    action.clampWhenFinished = true
                }

                this.actions[clip.name] = action
            }

            this.currentActionName = null
            this.playAnimation('Idle', 0)
        }

        this.game.objects.add({
            model: this.root
        })
    }

    /**
     * 切换动画剪辑（交叉淡入，避免动作突变）
     */
    playAnimation(name, fade = 0.25, restart = false)
    {
        if(!this.actions)
            return

        const next = this.actions[name]

        if(!next || (this.currentActionName === name && !restart))
            return

        const previous = this.currentActionName ? this.actions[this.currentActionName] : null

        next.reset()
        next.enabled = true
        next.setEffectiveWeight(1)
        next.play()

        if(previous && previous !== next && fade > 0)
            previous.crossFadeTo(next, fade, false)
        else if(previous && previous !== next)
            previous.stop()

        this.currentActionName = name
        this.currentAction = next
    }

    /**
     * 按状态挑动画，并让播放速度和移动速度匹配（避免脚在地上打滑）
     */
    updateAnimation(delta, elapsed)
    {
        if(!this.mixer)
            return

        const sitting = this.sitUntil > elapsed

        let name = 'Idle'

        if(this.airborne)
            name = 'Jump'
        else if(this.standing)
            name = 'Stand'
        else if(sitting)
            name = 'Sit'
        else if(this.speed > 2)
            name = 'Run'
        else if(this.speed > 0.05)
            name = 'Walk'

        this.playAnimation(name, name === 'Stand' ? 0.45 : 0.25)

        if(this.currentAction)
        {
            if(name === 'Walk')
                this.currentAction.timeScale = Math.min(1.7, Math.max(0.65, this.speed / WALK_SPEED))
            else if(name === 'Run')
                this.currentAction.timeScale = Math.min(1.5, Math.max(0.75, this.speed / RUN_SPEED))
            else if(name === 'Jump')
                this.currentAction.timeScale = JUMP_CLIP_SPEED
            else
                this.currentAction.timeScale = 1
        }

        // 身体容器保持中性，动作全部交给骨骼动画
        this.body.position.y = 0
        this.body.rotation.x += (0 - this.body.rotation.x) * 0.12
        this.body.rotation.z += (0 - this.body.rotation.z) * 0.12

        this.mixer.update(delta)
    }

    /**
     * 头顶气泡（canvas → Sprite，始终面向相机）
     */
    setBubble()
    {
        this.bubbleCanvas = document.createElement('canvas')
        this.bubbleCanvas.width = 512
        this.bubbleCanvas.height = 256
        this.bubbleContext = this.bubbleCanvas.getContext('2d')

        this.bubbleTexture = new THREE.Texture(this.bubbleCanvas)
        this.bubbleTexture.colorSpace = THREE.SRGBColorSpace
        this.bubbleTexture.minFilter = THREE.LinearFilter
        this.bubbleTexture.magFilter = THREE.LinearFilter
        this.bubbleTexture.generateMipmaps = false

        this.bubbleMaterial = new THREE.SpriteMaterial({
            map: this.bubbleTexture,
            transparent: true,
            opacity: 0,
            depthWrite: false,
            depthTest: false,
        })

        this.bubble = new THREE.Sprite(this.bubbleMaterial)
        this.bubble.renderOrder = 8
        this.bubble.scale.set(1.75, 0.875, 1)
        this.bubble.position.set(0, 1.62, 0)
        this.bubble.visible = false
        this.root.add(this.bubble)
    }

    drawBubble(text)
    {
        const context = this.bubbleContext
        const width = this.bubbleCanvas.width
        const height = this.bubbleCanvas.height
        const padding = 26
        const tailHeight = 34
        const boxHeight = height - tailHeight - 8

        context.clearRect(0, 0, width, height)

        // 气泡主体
        this.roundedRect(context, 6, 6, width - 12, boxHeight, 30)
        context.fillStyle = 'rgba(255, 251, 242, 0.97)'
        context.fill()
        context.lineWidth = 6
        context.strokeStyle = 'rgba(60, 45, 35, 0.85)'
        context.stroke()

        // 小尾巴
        context.beginPath()
        context.moveTo(width * 0.5 - 22, boxHeight + 4)
        context.lineTo(width * 0.5 + 10, boxHeight + 4)
        context.lineTo(width * 0.5 - 46, height - 4)
        context.closePath()
        context.fillStyle = 'rgba(255, 251, 242, 0.97)'
        context.fill()
        context.stroke()

        // 文字
        const fontSize = 34
        const lineHeight = 42
        const maxWidth = width - padding * 2

        context.font = `600 ${fontSize}px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`
        context.textAlign = 'center'
        context.textBaseline = 'middle'
        context.fillStyle = '#2b2118'

        const lines = this.wrapText(context, text, maxWidth, 4)
        const startY = boxHeight * 0.5 - ((lines.length - 1) * lineHeight) * 0.5

        for(let i = 0; i < lines.length; i++)
            context.fillText(lines[i], width * 0.5, startY + i * lineHeight)

        this.bubbleTexture.needsUpdate = true
    }

    roundedRect(context, x, y, width, height, radius)
    {
        context.beginPath()
        context.moveTo(x + radius, y)
        context.arcTo(x + width, y, x + width, y + height, radius)
        context.arcTo(x + width, y + height, x, y + height, radius)
        context.arcTo(x, y + height, x, y, radius)
        context.arcTo(x, y, x + width, y, radius)
        context.closePath()
    }

    // 中英文混排的贪心折行：中文逐字断，英文按词断
    wrapText(context, text, maxWidth, maxLines)
    {
        const tokens = String(text).match(/[\u4e00-\u9fa5]|[^\s\u4e00-\u9fa5]+|\s+/g) || []
        const lines = []
        let current = ''

        for(const token of tokens)
        {
            const candidate = current + token

            if(current && context.measureText(candidate.trim()).width > maxWidth)
            {
                lines.push(current.trim())
                current = token.trim()

                if(lines.length === maxLines)
                    break
            }
            else
            {
                current = candidate
            }
        }

        if(lines.length < maxLines && current.trim())
            lines.push(current.trim())

        // 超长就截断加省略号
        if(lines.length === maxLines)
        {
            let last = lines[maxLines - 1]

            while(last.length > 1 && context.measureText(last + '…').width > maxWidth)
                last = last.slice(0, - 1)

            lines[maxLines - 1] = last + (last.length < String(text).length ? '…' : '')
        }

        return lines.length ? lines : ['汪汪！']
    }

    showBubble(text, duration = 7)
    {
        if(!text)
            return

        this.drawBubble(text)
        this.bubble.visible = true
        this.bubbleVisibleUntil = this.game.ticker.elapsed + duration
        this.bubbleMaterial.opacity = 1
    }

    updateBubble(elapsed)
    {
        if(!this.bubble.visible)
            return

        if(elapsed > this.bubbleVisibleUntil)
        {
            this.bubbleMaterial.opacity -= 0.035

            if(this.bubbleMaterial.opacity <= 0)
            {
                this.bubbleMaterial.opacity = 0
                this.bubble.visible = false
            }
        }
    }

    /**
     * 按 Q 互动
     */
    setInteraction()
    {
        this.interactivePoint = this.game.interactivePoints.create(
            new THREE.Vector3(HOME.x, 1.6, HOME.z),
            '和边牧「阿牧」说话',
            InteractivePoints.ALIGN_LEFT,
            InteractivePoints.STATE_CONCEALED,
            () =>
            {
                this.game.modals.open('dog')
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

        if(this.interactivePoint)
            this.interactivePoint.triggerRadius = 4
    }

    /**
     * 按 K 接管 / 放开阿牧（走路、开车时都能按）
     */
    setControlInputs()
    {
        this.game.inputs.addActions([
            { name: 'dogToggle', categories: [ 'walking', 'wandering' ], keys: [ 'Keyboard.KeyK' ] },
            // 跑：除了 Shift 再给一个 Z，输入法抢走 Shift（切中英文）时也能跑
            { name: 'dogRun', categories: [ 'walking' ], keys: [ 'Keyboard.KeyZ' ] },
            // 站起来（后腿直立）：T
            { name: 'dogStand', categories: [ 'walking' ], keys: [ 'Keyboard.KeyT' ] },
        ])

        this.game.inputs.events.on('dogToggle', (action) =>
        {
            if(action.active)
                this.toggleControl()
        })

        this.game.inputs.events.on('dogStand', (action) =>
        {
            if(!action.active || !this.controlled)
                return

            // 腾空时不能站，落地后再按
            if(this.airborne)
                return

            this.standing = !this.standing
        })
    }

    toggleControl()
    {
        if(this.controlled)
            this.releaseControl()
        else
            this.takeControl()
    }

    takeControl()
    {
        const character = this.game.character
        const player = this.game.player
        const inputs = this.game.inputs

        if(!this.ready || !player)
            return

        // 开船时不做（先按 G 上岸），免得船开到一半没人管
        if(player.mode === Player.MODE_BOAT)
        {
            this.showControlNotification('🐕 先上岸再控制阿牧', '按 G 下船', 2.5, 'dogControlBoat')
            return
        }

        this.controlled = true
        this.controlSpeed = 0
        this.speed = 0
        this.target = null
        this.sitUntil = 0
        this.state = 'idle'
        this.standing = false
        this.airborne = false
        this.verticalVelocity = 0
        this.jumpHeld = true // 接管瞬间如果还按着空格，等松开再跳

        if(character?.active)
        {
            // 正在走路：人先收起来，退出控制时再放到狗身边
            character.deactivate()
        }
        else
        {
            // 正在开车：车原地冻住（和下车时一样），方向盘交给狗
            this.game.physicalVehicle.deactivate()
        }

        // 车/人都交出去了，玩家状态锁住，WASD 只驱动狗
        player.state = Player.STATE_LOCKED
        inputs.filters.clear()
        inputs.filters.add('walking')

        // 相机焦点交给狗（对准狗身子中间，不是脚底），并把镜头拉近（狗比车小得多）
        this.game.view.focusPoint.isTracking = true
        this.game.view.focusPoint.trackedPosition.set(this.root.position.x, this.root.position.y + 0.6, this.root.position.z)

        // 「和边牧说话」的标签是按世界尺寸画的，镜头贴近狗时会占满屏幕，接管期间整体缩小
        if(this.interactivePoint?.group && !this.interactivePointBaseScale)
            this.interactivePointBaseScale = this.interactivePoint.group.scale.x

        this.updateControlLabelScale()

        if(!this.defaultRadiusEdges)
        {
            this.defaultRadiusEdges = { ...this.game.view.spherical.radius.edges }
            this.game.view.spherical.radius.edges.min = 5
            this.game.view.spherical.radius.edges.max = 12
        }

        this.showBubble('（换你带我走！）', 4)
        this.showControlNotification('🐕 现在你来控制阿牧', 'WASD 走 · 按住 Shift 或 Z 跑 · 空格跳 · T 站起来 · 按 K 放开', 5.5, 'dogControlTake')
    }

    releaseControl()
    {
        if(!this.controlled)
            return

        this.controlled = false
        this.controlSpeed = 0
        this.speed = 0
        this.state = 'idle'
        this.target = null
        this.sitUntil = 0
        this.nextThinkAt = this.game.ticker.elapsed + 1.5

        // 跳/站都收掉，落回地面再交还给 AI
        this.standing = false
        this.jumpHeld = false

        if(this.airborne)
        {
            this.airborne = false
            this.verticalVelocity = 0

            const ground = this.getGroundHeight(this.root.position.x, this.root.position.z)

            if(ground !== null)
                this.root.position.y = ground
        }

        // 镜头还原
        if(this.defaultRadiusEdges)
        {
            this.game.view.spherical.radius.edges.min = this.defaultRadiusEdges.min
            this.game.view.spherical.radius.edges.max = this.defaultRadiusEdges.max
            this.defaultRadiusEdges = null
        }

        // 互动标签恢复原尺寸
        if(this.interactivePoint?.group && this.interactivePointBaseScale)
        {
            this.interactivePoint.group.scale.setScalar(this.interactivePointBaseScale)
            this.interactivePointBaseScale = null
        }

        // 人放到狗侧面站好（脚下要有地，别掉水里）
        const sideX = Math.cos(this.facing)
        const sideZ = - Math.sin(this.facing)
        const x = this.root.position.x + sideX * 0.9
        const z = this.root.position.z + sideZ * 0.9
        const ground = this.getGroundHeight(x, z)
        const waterLevel = this.game.water ? this.game.water.surfaceElevation : - 0.3
        const isGroundValid = ground !== null && ground > waterLevel + 0.05

        const standPosition = new THREE.Vector3(
            isGroundValid ? x : this.root.position.x,
            (isGroundValid ? ground : this.root.position.y) + 0.9, // 胶囊半高 0.6 + 半径 0.3
            isGroundValid ? z : this.root.position.z
        )

        this.game.character?.activateAt(standPosition, this.facing)

        // 以后就在被放下的地方巡逻，不用跑回竹子围栏
        this.home.x = this.root.position.x
        this.home.z = this.root.position.z

        this.showBubble('汪！（我自己溜达去啦）', 4)
        this.showControlNotification('🐕 阿牧交还给自己', '按 K 可以再控制它', 3, 'dogControlRelease')
    }

    /**
     * 控制狗时镜头离得近，「和边牧说话」这串标签按距离缩小，免得糊住整屏
     */
    updateControlLabelScale()
    {
        const point = this.interactivePoint

        if(!point?.group)
            return

        if(!this.interactivePointBaseScale)
            this.interactivePointBaseScale = point.group.scale.x

        const distance = this.game.view.camera.position.distanceTo(this.root.position)
        const ratio = Math.min(1, Math.max(0.1, distance / 38))

        point.group.scale.setScalar(this.interactivePointBaseScale * ratio)
    }

    showControlNotification(title, description, duration = 3, id = 'dogControl')
    {
        if(!this.game.notifications)
            return

        this.game.notifications.show(
            /* html */`
                <div class="top">
                    <div class="title">${title}</div>
                </div>
                <div class="bottom">
                    <div class="description">${description}</div>
                </div>
            `,
            '',
            duration,
            null,
            id
        )
    }

    /**
     * 对话框
     */
    setChat()
    {
        this.messagesElement = document.querySelector('.js-dog-messages')
        this.formElement = document.querySelector('.js-dog-form')
        this.inputElement = document.querySelector('.js-dog-input')
        this.voiceElement = document.querySelector('.js-dog-voice')

        if(!this.formElement)
            return

        this.chat.voice = localStorage.getItem('dogVoice') !== 'off'
        this.updateVoiceButton()

        this.formElement.addEventListener('submit', (event) =>
        {
            event.preventDefault()

            const value = this.inputElement ? this.inputElement.value : ''

            if(this.inputElement)
                this.inputElement.value = ''

            this.send(value)
        })

        if(this.voiceElement)
        {
            this.voiceElement.addEventListener('click', () =>
            {
                this.chat.voice = !this.chat.voice
                localStorage.setItem('dogVoice', this.chat.voice ? 'on' : 'off')
                this.updateVoiceButton()

                if(!this.chat.voice && 'speechSynthesis' in window)
                    window.speechSynthesis.cancel()
            })
        }

        const modal = this.game.modals.items.get('dog')

        if(modal)
        {
            modal.events.on('opened', () =>
            {
                this.inputElement?.focus()
            })
        }

        this.renderMessages()
    }

    updateVoiceButton()
    {
        if(!this.voiceElement)
            return

        this.voiceElement.classList.toggle('is-off', !this.chat.voice)
        this.voiceElement.textContent = this.chat.voice ? '🔊 朗读开' : '🔇 朗读关'
    }

    async send(text)
    {
        const message = String(text || '').trim()

        if(!message || this.chat.busy)
            return

        this.chat.busy = true
        this.chat.error = null
        this.chat.messages.push({ role: 'user', content: message })
        this.renderMessages()

        try
        {
            const response = await fetch('/api/dog', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ messages: this.chat.messages.slice(- 8) }),
            })

            const json = await response.json().catch(() => null)

            if(!response.ok || !json || !json.reply)
            {
                this.chat.error = (json && json.message) || '狗狗没听见（AI 接口没有响应）'
            }
            else
            {
                this.chat.messages.push({ role: 'assistant', content: json.reply })
                this.showBubble(json.reply, 9)
                this.speak(json.reply)
            }
        }
        catch
        {
            this.chat.error = '连不上账号服务（/api/dog），先确认 3000 端口的服务在跑。'
        }
        finally
        {
            this.chat.busy = false
            this.renderMessages()
        }
    }

    renderMessages()
    {
        if(!this.messagesElement)
            return

        const escape = (value) => String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')

        const rows = this.chat.messages.slice(- 20).map((message) =>
        {
            const isDog = message.role === 'assistant'
            return /* html */`
                <div class="dog-message ${isDog ? 'is-dog' : 'is-player'}">
                    <span class="who">${isDog ? '阿牧' : '你'}</span>
                    <p>${escape(message.content)}</p>
                </div>
            `
        })

        if(this.chat.busy)
            rows.push(/* html */`<div class="dog-message is-dog is-typing"><span class="who">阿牧</span><p>汪汪…（正在想）</p></div>`)

        if(this.chat.error)
            rows.push(/* html */`<div class="dog-error">${escape(this.chat.error)}</div>`)

        this.messagesElement.innerHTML = rows.join('')
        this.messagesElement.scrollTop = this.messagesElement.scrollHeight
    }

    speak(text)
    {
        if(!this.chat.voice || !('speechSynthesis' in window))
            return

        const utterance = new SpeechSynthesisUtterance(String(text).slice(0, 200))
        const isChinese = /[\u4e00-\u9fa5]/.test(text)

        utterance.lang = isChinese ? 'zh-CN' : 'en-US'
        utterance.rate = 1.08
        utterance.pitch = 1.35

        window.speechSynthesis.cancel()
        window.speechSynthesis.speak(utterance)
    }

    /**
     * 地面高度
     */
    getGroundHeight(x, z)
    {
        if(!this.game.physics || !this.game.RAPIER)
            return null

        const ray = new this.game.RAPIER.Ray({ x, y: 5, z }, { x: 0, y: - 1, z: 0 })
        const hit = this.game.physics.world.castRay(ray, 12, true)

        return hit ? 5 - hit.timeOfImpact : null
    }

    /**
     * 行为：巡逻 / 停下 / 看人
     */
    think(elapsed)
    {
        this.sitUntil = 0

        // 抽几个候选点，跳过水里和太陡的位置
        for(let i = 0; i < 6; i++)
        {
            const angle = Math.random() * Math.PI * 2
            const radius = 2 + Math.random() * WANDER_RADIUS
            const x = this.home.x + Math.cos(angle) * radius
            const z = this.home.z + Math.sin(angle) * radius

            if(x < TERRITORY.minX + 4 || x > TERRITORY.maxX - 4 || z < TERRITORY.minZ + 4 || z > TERRITORY.maxZ - 4)
                continue

            const ground = this.getGroundHeight(x, z)

            if(ground === null)
                continue

            const waterLevel = this.game.water ? this.game.water.surfaceElevation : - 0.3

            if(ground < waterLevel + 0.05)
                continue

            if(Math.abs(ground - this.root.position.y) > 2)
                continue

            const run = Math.random() < 0.35

            this.target = { x, z }
            this.speed = run ? RUN_SPEED : WALK_SPEED
            this.state = run ? 'run' : 'walk'
            this.targetDeadline = elapsed + 30
            return
        }

        this.nextThinkAt = elapsed + 2 + Math.random() * 2
    }

    updateMovement(delta, elapsed)
    {
        const player = this.game.player
        const root = this.root

        if(!player)
            return

        const dx = player.position.x - root.position.x
        const dz = player.position.z - root.position.z
        const playerDistance = Math.hypot(dx, dz)
        const isChatting = this.game.modals?.current?.name === 'dog'

        if(isChatting || playerDistance < PLAYER_NEAR_DISTANCE)
        {
            // 玩家在身边（或正在聊天）：停住、转头看人、冒一句问候
            this.target = null
            this.speed = 0
            this.state = 'idle'
            this.sitUntil = 0
            this.nextThinkAt = elapsed + (isChatting ? 0.5 : 2)

            const targetFacing = Math.atan2(dx, dz)
            this.facing += smallestAngle(this.facing, targetFacing) * Math.min(1, delta * 7)

            if(!isChatting && elapsed - this.greetedAt > 25 && playerDistance < PLAYER_NEAR_DISTANCE)
            {
                this.greetedAt = elapsed
                this.showBubble(GREETINGS[Math.floor(Math.random() * GREETINGS.length)], 5)
            }
        }
        else if(this.target)
        {
            const targetX = this.target.x - root.position.x
            const targetZ = this.target.z - root.position.z
            const distance = Math.hypot(targetX, targetZ)

            if(distance < 0.45 || elapsed > this.targetDeadline)
            {
                this.target = null
                this.speed = 0
                this.state = 'idle'
                this.nextThinkAt = elapsed + 1.2 + Math.random() * 3
                this.sitUntil = Math.random() < 0.45 ? elapsed + 1.5 + Math.random() * 2.5 : 0
            }
            else
            {
                const step = Math.min(distance, this.speed * delta)
                root.position.x += (targetX / distance) * step
                root.position.z += (targetZ / distance) * step

                const targetFacing = Math.atan2(targetX, targetZ)
                this.facing += smallestAngle(this.facing, targetFacing) * Math.min(1, delta * 5)
            }
        }
        else if(elapsed > this.nextThinkAt)
        {
            this.think(elapsed)
        }

        // 玩家在附近但没贴上来时也转过去看一眼
        if(!this.target && playerDistance < PLAYER_NOTICE_DISTANCE && this.state === 'idle')
        {
            const targetFacing = Math.atan2(dx, dz)
            this.facing += smallestAngle(this.facing, targetFacing) * Math.min(1, delta * 2)
        }

        root.rotation.y = this.facing

        // 贴地（限频，别每帧都打射线）
        this.stickToGround(delta)
    }

    /**
     * 手动控制：方向按相机算，跑起来自动切 Walk/Run，落点是水就不许过去
     */
    updateControlledMovement(delta)
    {
        const actions = this.game.inputs.actions
        const root = this.root

        let inputX = 0
        let inputY = 0

        if(actions.get('characterForward')?.active)
            inputY += 1
        if(actions.get('characterBackward')?.active)
            inputY -= 1
        if(actions.get('characterRight')?.active)
            inputX += 1
        if(actions.get('characterLeft')?.active)
            inputX -= 1

        // 手柄摇杆也一起用
        const joystick = this.game.inputs.gamepad.joysticks.left

        if(inputX === 0 && inputY === 0 && joystick.active)
        {
            inputX = joystick.safeX
            inputY = - joystick.safeY
        }

        const inputLength = Math.hypot(inputX, inputY)
        let direction = null
        let targetSpeed = 0

        if(inputLength > 0.01)
        {
            const theta = this.game.view.spherical.theta
            const forwardX = - Math.sin(theta)
            const forwardZ = - Math.cos(theta)
            const rightX = Math.cos(theta)
            const rightZ = - Math.sin(theta)

            const dirX = forwardX * (inputY / inputLength) + rightX * (inputX / inputLength)
            const dirZ = forwardZ * (inputY / inputLength) + rightZ * (inputX / inputLength)
            const dirLength = Math.hypot(dirX, dirZ)

            if(dirLength > 0.0001)
            {
                direction = { x: dirX / dirLength, z: dirZ / dirLength }

                const isRunning = actions.get('characterBoost')?.active || actions.get('dogRun')?.active
                targetSpeed = isRunning ? CONTROL_RUN_SPEED : CONTROL_WALK_SPEED
                targetSpeed *= Math.min(1, inputLength)
            }
        }

        /**
         * 速度与朝向
         */
        this.controlSpeed += (targetSpeed - this.controlSpeed) * Math.min(1, delta * CONTROL_SPEED_EASING)

        if(this.controlSpeed < 0.02)
            this.controlSpeed = 0

        if(direction)
        {
            const targetFacing = Math.atan2(direction.x, direction.z)
            this.facing += smallestAngle(this.facing, targetFacing) * Math.min(1, delta * CONTROL_ROTATION_EASING)
        }

        /**
         * 站起来 / 跳跃：站起来时一按方向键就自动放下前腿
         */
        if(this.standing && (inputLength > 0.01 || this.airborne))
            this.standing = false

        const jumpActive = actions.get('characterJump')?.active === true

        if(jumpActive && !this.jumpHeld && !this.airborne)
        {
            this.standing = false
            this.airborne = true
            this.verticalVelocity = JUMP_VELOCITY
            this.playAnimation('Jump', 0.08, true)
        }

        this.jumpHeld = jumpActive

        /**
         * 位移（先探一下落点，狗不会游泳）
         */
        if(direction && this.controlSpeed > 0)
        {
            const step = this.controlSpeed * delta
            const nextX = root.position.x + direction.x * step
            const nextZ = root.position.z + direction.z * step
            const ground = this.getGroundHeight(nextX, nextZ)
            const waterLevel = this.game.water ? this.game.water.surfaceElevation : - 0.3

            const isWalkable = ground !== null &&
                ground > waterLevel + 0.05 &&
                nextX > TERRITORY.minX && nextX < TERRITORY.maxX &&
                nextZ > TERRITORY.minZ && nextZ < TERRITORY.maxZ

            if(isWalkable)
            {
                root.position.x = nextX
                root.position.z = nextZ
            }
            else
            {
                this.controlSpeed *= 0.5
            }
        }

        /**
         * 垂直：跳起来、落回地面
         */
        if(this.airborne)
        {
            this.verticalVelocity -= JUMP_GRAVITY * delta
            root.position.y += this.verticalVelocity * delta

            const ground = this.getGroundHeight(root.position.x, root.position.z)

            if(ground !== null && this.verticalVelocity <= 0 && root.position.y <= ground + 0.001)
            {
                root.position.y = ground
                this.airborne = false
                this.verticalVelocity = 0
            }
        }

        root.rotation.y = this.facing

        // updateAnimation 靠这个速度挑动画
        this.speed = this.controlSpeed
        this.state = this.controlSpeed > 0.05 ? 'walk' : 'idle'

        // 镜头跟着狗走
        this.game.view.focusPoint.isTracking = true
        this.game.view.focusPoint.trackedPosition.set(root.position.x, root.position.y + 0.6, root.position.z)
    }

    /**
     * 贴地（限频，别每帧都打射线）
     */
    stickToGround(delta)
    {
        this.groundTimer -= delta

        if(this.groundTimer > 0)
            return

        this.groundTimer = 0.2

        const ground = this.getGroundHeight(this.root.position.x, this.root.position.z)

        if(ground !== null)
            this.root.position.y += (ground - this.root.position.y) * 0.6
    }

    updatePoint(elapsed)
    {
        if(!this.interactivePoint)
            return

        if(elapsed - this.pointSyncAt < 0.25)
            return

        this.pointSyncAt = elapsed

        const x = this.root.position.x
        const z = this.root.position.z
        const point = this.interactivePoint

        if(Math.hypot(x - point.position.x, z - point.position.y) < 0.15)
            return

        this.game.interactivePoints.moveItem(point, x, this.root.position.y + 1.6, z)
        this.game.interactivePoints.needsTest = true
    }

    update()
    {
        const elapsed = this.game.ticker.elapsed
        const delta = Math.min(this.game.ticker.delta, 0.05)

        // 物理世界第一次 step 之前 raycast 打不到地形，等第一帧再贴地
        if(!this.ready)
        {
            const ground = this.getGroundHeight(this.root.position.x, this.root.position.z)

            if(ground !== null)
            {
                this.root.position.y = ground
                this.ready = true
            }
        }

        if(this.ready)
        {
            if(this.controlled)
                this.updateControlledMovement(delta)
            else
                this.updateMovement(delta, elapsed)

            if(!this.airborne)
                this.stickToGround(delta)

            if(this.controlled)
                this.updateControlLabelScale()

            this.updateAnimation(delta, elapsed)
            this.updatePoint(elapsed)
        }

        this.updateBubble(elapsed)
    }
}
