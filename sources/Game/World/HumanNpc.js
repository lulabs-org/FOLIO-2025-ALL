import * as THREE from 'three/webgpu'
import { Fn, texture, uv, vec3, vec4 } from 'three/tsl'
import gsap from 'gsap'
import { Game } from '../Game.js'
import { InteractivePoints } from '../InteractivePoints.js'
import { smallestAngle } from '../utilities/maths.js'

/**
 * 人形 NPC —— 岛屿向导 MIRA（程序化高精度版）
 *
 * - 不用外部模型：髋 → 膝 → 踝、肩 → 肘 → 腕 的关节层级，逐零件拼出细节
 *   （大衣翻领、纽扣、腰带、口袋、袖口、指节、五官、分层头发、围巾飘带、背包肩带）
 * - 站在出生点旁：玩家靠近转身注视、抬手打招呼，走远后回正
 * - 待机动画：呼吸、重心摆动、头部独立注视、随机眨眼、围巾随风飘、手指微动
 * - 按 E 说话，台词轮流播报；有 static/agent/mira.glb 时自动替换为混元模型
 */

const LINES = [
    '欢迎来到这座岛。ARIA 会跟着你到处跑，我留在这儿给人指路。',
    '想占一块地？找到围栏的缺口，把车开进去绕一圈，圈里的东西就归你了。',
    '别人的地盘别硬闯，围栏边上的导弹不是摆设。',
    '出生点旁边的 kiosk 有全岛地图，谁的地盘一目了然。',
    '积分能换东西，具体规则写在积分面板里。',
    '按 C 下车走走，按 R 把翻了的车正过来。',
    '开进水里发动机会熄火，沿着岸边走稳一点。',
    '迷路就回出生点，我在 kiosk 旁边等你。',
]

const WAVE_COOLDOWN = 14

// 主动打招呼时说的话（挥手的同时弹一句，比只挥手更像"看见你了"）
const GREETINGS = [
    '哟，新面孔。有想问的就按 E 叫我。',
    '欢迎来到这片地界，别客气，随便逛。',
    '需要指路吗？按 E 跟我说话。',
    '小心脚下，往西边走可就是别人的地盘了。',
]

// 待机小动作：站着的时候隔一会儿换一个姿势
const FIDGETS = [ 'armsCrossed', 'handsOnHips', 'scratchHead', 'pointAway', 'nod' ]

// 玩家坐在车里时说的话：讲车、讲去哪
const VEHICLE_LINES = [
    '车不错。南边沙滩外面停着一艘大船，开过去看看？',
    '按 C 下车，按 R 把车召回身边，别把车丢在荒地里。',
    '往南边开就是外海，油门别按太狠。',
]

// 玩家走远时的告别语
const FAREWELLS = [
    '路上小心。',
    '走了啊？回头见。',
    '有事再来找我。',
]

// 往指定父节点挂一个投影网格，统一打开阴影
function addMesh(parent, geometry, material, x = 0, y = 0, z = 0)
{
    const mesh = new THREE.Mesh(geometry, material)
    mesh.position.set(x, y, z)
    mesh.castShadow = true
    mesh.receiveShadow = true
    parent.add(mesh)

    return mesh
}

export class HumanNpc
{
    constructor()
    {
        this.game = Game.getInstance()

        this.facing = Math.PI
        this.groundY = 0
        this.headYaw = 0
        this.headPitch = 0
        this.waveLift = 0
        this.waveSwing = 0
        this.waving = false
        this.waveCooldown = 0
        this.blinkAt = 3
        this.lineIndex = 0
        this.greetIndex = 0
        this.modelReady = false

        /**
         * 待机小动作的叠加姿态：全部相对基础站姿，update() 里加到对应骨骼上。
         * 这样它和呼吸、挥手互不干扰，挥手时也能直接把这几项拉回 0。
         */
        this.fidget = { armL: 0, armR: 0, armRx: 0, elbowL: 0, elbowR: 0, headX: 0, headZ: 0 }
        this.fidgetAt = 4 + Math.random() * 4
        this.fidgeting = false

        // 情境反应：走近/走远的告别、开车鸣笛时的回应
        this.nearPlayer = false
        this.farewellIndex = 0
        this.farewellCooldown = 0
        this.honkCooldown = 0

        // 小地图上的定位图标（Map 还没建好，第一帧再补）
        this.mapMarker = null

        this.setAnchor()
        this.setVisual()
        this.setCollision()
        this.setLabel()
        this.setInteraction()
        this.setModel()
        this.setDebug()

        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        }, 7)
    }

    // 固定站在龚浩翔的地盘里（其特殊出生点旁），不再跟着玩家走
    setAnchor()
    {
        // 龚浩翔领地范围 x ∈ [-96, -13.5]、z ∈ [23, 80]，特殊出生点在 (-40, 55)
        this.anchor = new THREE.Vector3(- 40, 0, 55)

        this.updateGroundHeight()
        this.anchor.y = this.groundY

        // 面朝地盘里侧（-X 方向），玩家从出生点过来正好迎上
        this.facing = Math.PI * 0.5

        this.initialFacing = this.facing
    }

    updateGroundHeight()
    {
        const startY = Math.max(this.anchor.y + 4, 40)
        const ray = new this.game.RAPIER.Ray(
            { x: this.anchor.x, y: startY, z: this.anchor.z },
            { x: 0, y: - 1, z: 0 }
        )
        const hit = this.game.physics.world.castRay(ray, 200, true)

        this.groundY = Math.max(hit ? startY - hit.timeOfImpact : 0, this.game.water.surfaceElevation)
    }

    setVisual()
    {
        // 整体（位置与朝向）
        this.group = new THREE.Group()
        this.group.position.copy(this.anchor)
        this.group.rotation.y = this.facing
        this.game.scene.add(this.group)

        // 程序化身体：有混元模型时整体隐藏
        this.bodyGroup = new THREE.Group()
        this.group.add(this.bodyGroup)

        // 混元 3D 模型（static/agent/mira-compressed.glb），存在时才加载
        this.modelGroup = new THREE.Group()
        this.group.add(this.modelGroup)

        // —— 材质（平滑着色 + 细分曲率，去掉低模棱角）——
        const coatMaterial = new THREE.MeshStandardMaterial({ color: '#d3863d', roughness: 0.62, metalness: 0.03 })
        const coatDarkMaterial = new THREE.MeshStandardMaterial({ color: '#a35f28', roughness: 0.7 })
        const coatTrimMaterial = new THREE.MeshStandardMaterial({ color: '#8d4d1f', roughness: 0.74 })
        const shirtMaterial = new THREE.MeshStandardMaterial({ color: '#f6ecd9', roughness: 0.8 })
        const pantsMaterial = new THREE.MeshStandardMaterial({ color: '#37455e', roughness: 0.86 })
        const pantsDarkMaterial = new THREE.MeshStandardMaterial({ color: '#2b374c', roughness: 0.9 })
        const skinMaterial = new THREE.MeshStandardMaterial({ color: '#f3cba4', roughness: 0.5 })
        const skinShadeMaterial = new THREE.MeshStandardMaterial({ color: '#e7b48d', roughness: 0.55 })
        const hairMaterial = new THREE.MeshStandardMaterial({ color: '#2c211b', roughness: 0.76 })
        const bootMaterial = new THREE.MeshStandardMaterial({ color: '#232d3b', roughness: 0.6 })
        const leatherMaterial = new THREE.MeshStandardMaterial({ color: '#5a3a26', roughness: 0.56 })
        const scarfMaterial = new THREE.MeshStandardMaterial({ color: '#c8564a', roughness: 0.82 })
        const metalMaterial = new THREE.MeshStandardMaterial({ color: '#c9a227', roughness: 0.26, metalness: 0.9 })
        const eyeWhiteMaterial = new THREE.MeshStandardMaterial({ color: '#fdfdfd', roughness: 0.1 })
        const irisMaterial = new THREE.MeshStandardMaterial({ color: '#4a6b8a', roughness: 0.18 })
        const pupilMaterial = new THREE.MeshStandardMaterial({ color: '#151b23', roughness: 0.18 })
        const eyeHighlightMaterial = new THREE.MeshBasicMaterial({ color: '#ffffff' })
        const lashMaterial = new THREE.MeshStandardMaterial({ color: '#1d1613', roughness: 0.8 })

        // —— 髋部根节点（世界高度 0.92m）——
        this.hips = new THREE.Group()
        this.hips.position.y = 0.92
        this.bodyGroup.add(this.hips)

        const pelvis = addMesh(this.hips, new THREE.CylinderGeometry(0.155, 0.168, 0.2, 24), pantsMaterial, 0, - 0.04, 0)
        pelvis.scale.z = 0.82

        // 腰带 + 金属扣 + 皮带孔
        const belt = addMesh(this.hips, new THREE.CylinderGeometry(0.176, 0.176, 0.055, 28), leatherMaterial, 0, 0.06, 0)
        belt.scale.z = 0.84
        addMesh(this.hips, new THREE.BoxGeometry(0.05, 0.042, 0.014), metalMaterial, 0, 0.06, 0.148)

        for(let i = 0; i < 4; i++)
            addMesh(this.hips, new THREE.BoxGeometry(0.008, 0.012, 0.008), coatTrimMaterial, - 0.06 + i * 0.04, 0.06, 0.149)

        // —— 腿：髋 → 膝 → 踝，三段关节 ——
        const buildLeg = (side) =>
        {
            const hip = new THREE.Group()
            hip.position.set(side * 0.105, - 0.03, 0)
            this.hips.add(hip)

            // 大腿：高细分圆柱 + 裤缝线
            addMesh(hip, new THREE.CylinderGeometry(0.09, 0.073, 0.42, 22), pantsMaterial, 0, - 0.21, 0)
            addMesh(hip, new THREE.BoxGeometry(0.01, 0.38, 0.012), pantsDarkMaterial, 0, - 0.21, 0.073)

            const knee = new THREE.Group()
            knee.position.y = - 0.42
            hip.add(knee)

            // 膝部圆角
            addMesh(knee, new THREE.SphereGeometry(0.072, 20, 16), pantsMaterial, 0, 0, 0.006)

            // 小腿 + 裤脚反折
            addMesh(knee, new THREE.CylinderGeometry(0.071, 0.053, 0.37, 22), pantsMaterial, 0, - 0.19, 0)
            addMesh(knee, new THREE.CylinderGeometry(0.057, 0.055, 0.035, 22), pantsDarkMaterial, 0, - 0.365, 0)

            // 靴子：靴筒（圆角）+ 压扁球鞋头 + 鞋底 + 后跟
            addMesh(knee, new THREE.CylinderGeometry(0.062, 0.066, 0.13, 20), bootMaterial, 0, - 0.4, 0.005)

            const toe = addMesh(knee, new THREE.SphereGeometry(0.062, 20, 16), bootMaterial, 0, - 0.437, 0.075)
            toe.scale.set(1.05, 0.75, 1.5)

            addMesh(knee, new THREE.BoxGeometry(0.118, 0.018, 0.24), leatherMaterial, 0, - 0.472, 0.045)
            addMesh(knee, new THREE.BoxGeometry(0.1, 0.03, 0.055), bootMaterial, 0, - 0.458, - 0.045)

            // 交叉鞋带
            for(const direction of [ - 1, 1])
            {
                const lace = addMesh(knee, new THREE.BoxGeometry(0.075, 0.008, 0.009), metalMaterial, 0, - 0.392, 0.062)
                lace.rotation.z = direction * 0.35
            }

            return { hip, knee }
        }

        this.legLeft = buildLeg(- 1)
        this.legRight = buildLeg(1)

        // —— 躯干 ——
        this.torso = new THREE.Group()
        this.hips.add(this.torso)

        // 腹部与胸腔（高细分，平滑过渡）
        addMesh(this.torso, new THREE.CylinderGeometry(0.178, 0.163, 0.2, 24), shirtMaterial, 0, 0.16, 0)

        // 胸腔（呼吸动画作用在这块）
        this.chest = addMesh(this.torso, new THREE.CylinderGeometry(0.198, 0.182, 0.3, 24), shirtMaterial, 0, 0.38, 0)

        // 大衣主体 + 下摆（下摆微张）
        addMesh(this.torso, new THREE.CylinderGeometry(0.22, 0.194, 0.44, 28), coatMaterial, 0, 0.34, 0)
        const coatTail = addMesh(this.torso, new THREE.CylinderGeometry(0.196, 0.243, 0.2, 28), coatMaterial, 0, 0.02, 0)
        coatTail.scale.z = 0.9

        // 立领：从颈后绕到两侧的半圈
        const collar = addMesh(this.torso, new THREE.TorusGeometry(0.084, 0.018, 10, 28, Math.PI * 1.15), coatDarkMaterial, 0, 0.5, - 0.008)
        collar.rotation.x = Math.PI * 0.5
        collar.rotation.z = Math.PI * 0.42

        // 翻领（两片斜置）
        for(const side of [ - 1, 1])
        {
            const lapel = addMesh(this.torso, new THREE.BoxGeometry(0.098, 0.22, 0.026), coatDarkMaterial, side * 0.074, 0.42, 0.172)
            lapel.rotation.z = side * 0.34
            lapel.rotation.x = - 0.08
        }

        // 衬衫 V 领与前襟
        addMesh(this.torso, new THREE.BoxGeometry(0.108, 0.24, 0.02), shirtMaterial, 0, 0.4, 0.18)
        addMesh(this.torso, new THREE.BoxGeometry(0.116, 0.014, 0.016), shirtMaterial, 0, 0.508, 0.176)

        // 纽扣
        for(let i = 0; i < 4; i++)
            addMesh(this.torso, new THREE.SphereGeometry(0.0115, 12, 10), metalMaterial, 0, 0.32 - i * 0.075, 0.193)

        // 衣摆褶皱：四条竖向细褶
        for(let i = 0; i < 4; i++)
        {
            const wrinkle = addMesh(this.torso, new THREE.BoxGeometry(0.008, 0.16, 0.01), coatTrimMaterial, - 0.09 + i * 0.06, 0.06, 0.196)
            wrinkle.rotation.z = (i - 1.5) * 0.06
        }

        // 口袋 + 缝线
        for(const side of [ - 1, 1])
        {
            addMesh(this.torso, new THREE.BoxGeometry(0.082, 0.072, 0.012), coatDarkMaterial, side * 0.138, 0.13, 0.176)
            addMesh(this.torso, new THREE.BoxGeometry(0.088, 0.012, 0.014), coatTrimMaterial, side * 0.138, 0.166, 0.178)
            addMesh(this.torso, new THREE.BoxGeometry(0.012, 0.06, 0.014), coatTrimMaterial, side * 0.178, 0.13, 0.176)
        }

        // 背包：主体 + 顶盖 + 金属扣 + 缝线
        addMesh(this.torso, new THREE.BoxGeometry(0.255, 0.315, 0.148), leatherMaterial, 0, 0.38, - 0.226)
        addMesh(this.torso, new THREE.BoxGeometry(0.238, 0.052, 0.128), coatDarkMaterial, 0, 0.548, - 0.222)
        addMesh(this.torso, new THREE.BoxGeometry(0.175, 0.028, 0.02), metalMaterial, 0, 0.47, - 0.306)

        for(let i = 0; i < 3; i++)
            addMesh(this.torso, new THREE.BoxGeometry(0.2, 0.006, 0.006), coatTrimMaterial, 0, 0.3 - i * 0.055, - 0.302)

        // 肩带：背后两条 + 胸前两条
        for(const side of [ - 1, 1])
        {
            const strap = addMesh(this.torso, new THREE.BoxGeometry(0.044, 0.44, 0.018), leatherMaterial, side * 0.128, 0.4, - 0.088)
            strap.rotation.x = 0.06

            const strapFront = addMesh(this.torso, new THREE.BoxGeometry(0.04, 0.2, 0.016), leatherMaterial, side * 0.105, 0.42, 0.176)
            strapFront.rotation.z = side * 0.12
            strapFront.rotation.x = - 0.05
        }

        // 围巾：颈环 + 前垂带（带横纹）+ 后飘带（3 段链）
        const scarfRing = addMesh(this.torso, new THREE.TorusGeometry(0.113, 0.044, 12, 28), scarfMaterial, 0, 0.47, 0)
        scarfRing.rotation.x = Math.PI * 0.5
        scarfRing.scale.set(1, 1, 0.86)

        const scarfFront = addMesh(this.torso, new THREE.BoxGeometry(0.094, 0.22, 0.026), scarfMaterial, 0.055, 0.35, 0.168)
        scarfFront.rotation.z = 0.08

        for(let i = 0; i < 3; i++)
        {
            const stripe = addMesh(this.torso, new THREE.BoxGeometry(0.094, 0.008, 0.028), coatTrimMaterial, 0.055, 0.42 - i * 0.06, 0.169)
            stripe.rotation.z = 0.08
        }

        this.scarfSegments = []
        let scarfParent = this.torso

        for(let i = 0; i < 3; i++)
        {
            const segment = new THREE.Group()
            segment.position.set(0, i === 0 ? 0.45 : - 0.16, i === 0 ? - 0.2 : 0)
            scarfParent.add(segment)

            addMesh(segment, new THREE.BoxGeometry(0.085 - i * 0.008, 0.165, 0.024), scarfMaterial, 0, - 0.08, 0)
            this.scarfSegments.push(segment)
            scarfParent = segment
        }

        // —— 手臂：肩 → 肘 → 腕（含指节）——
        const buildArm = (side) =>
        {
            const shoulder = new THREE.Group()
            shoulder.position.set(side * 0.245, 0.44, 0)
            this.torso.add(shoulder)

            addMesh(shoulder, new THREE.SphereGeometry(0.082, 24, 18), coatMaterial, 0, 0.005, 0)
            addMesh(shoulder, new THREE.CylinderGeometry(0.062, 0.055, 0.3, 20), coatMaterial, 0, - 0.16, 0)

            // 袖子褶皱：两圈细环
            for(let i = 0; i < 2; i++)
            {
                const wrinkle = addMesh(shoulder, new THREE.TorusGeometry(0.058 - i * 0.002, 0.005, 6, 18), coatDarkMaterial, 0, - 0.1 - i * 0.09, 0)
                wrinkle.rotation.x = Math.PI * 0.5
            }

            const elbow = new THREE.Group()
            elbow.position.y = - 0.3
            shoulder.add(elbow)

            addMesh(elbow, new THREE.SphereGeometry(0.052, 18, 14), shirtMaterial, 0, 0, 0)
            addMesh(elbow, new THREE.CylinderGeometry(0.052, 0.045, 0.27, 20), shirtMaterial, 0, - 0.135, 0)
            addMesh(elbow, new THREE.CylinderGeometry(0.056, 0.056, 0.045, 20), coatDarkMaterial, 0, - 0.265, 0)

            const wrist = new THREE.Group()
            wrist.position.y = - 0.29
            elbow.add(wrist)

            // 手掌：压扁球，比方块更像手
            const palm = addMesh(wrist, new THREE.SphereGeometry(0.045, 20, 16), skinMaterial, 0, - 0.035, 0)
            palm.scale.set(0.85, 1.05, 0.55)

            // 四指：两节指骨，长度按中指递减
            for(let i = 0; i < 4; i++)
            {
                const x = - 0.027 + i * 0.018
                const length = 0.072 - Math.abs(i - 1.5) * 0.006

                const proximal = addMesh(wrist, new THREE.CylinderGeometry(0.0105, 0.0095, length * 0.55, 10), skinMaterial, x, - 0.088, 0.002)
                proximal.rotation.x = 0.14

                const distal = addMesh(wrist, new THREE.CylinderGeometry(0.0092, 0.008, length * 0.5, 10), skinMaterial, x, - 0.088 - length * 0.5, 0.009)
                distal.rotation.x = 0.34
            }

            // 拇指：两节
            const thumbProximal = addMesh(wrist, new THREE.CylinderGeometry(0.0125, 0.011, 0.04, 10), skinMaterial, side * 0.036, - 0.05, 0.018)
            thumbProximal.rotation.z = side * 0.7

            const thumbDistal = addMesh(wrist, new THREE.CylinderGeometry(0.0105, 0.0092, 0.034, 10), skinMaterial, side * 0.05, - 0.072, 0.03)
            thumbDistal.rotation.z = side * 0.95

            return { shoulder, elbow, wrist }
        }

        const armLeft = buildArm(- 1)
        const armRight = buildArm(1)

        this.armLeft = armLeft.shoulder
        this.armRight = armRight.shoulder
        this.elbowLeft = armLeft.elbow
        this.elbowRight = armRight.elbow
        this.wristRight = armRight.wrist

        // —— 颈与头 ——
        addMesh(this.torso, new THREE.CylinderGeometry(0.055, 0.065, 0.1, 10), skinMaterial, 0, 0.5, 0)

        this.head = new THREE.Group()
        this.head.position.y = 0.6
        this.torso.add(this.head)

        // 头骨与下颌（高细分，平滑曲面）
        const skull = addMesh(this.head, new THREE.SphereGeometry(0.163, 36, 28), skinMaterial, 0, 0.1, 0)
        skull.scale.set(0.93, 1.06, 0.96)

        const jaw = addMesh(this.head, new THREE.SphereGeometry(0.106, 28, 20), skinMaterial, 0, 0.002, 0.028)
        jaw.scale.set(0.87, 0.74, 0.88)

        // 颧骨：让脸有起伏，不是一颗光球
        for(const side of [ - 1, 1])
        {
            const cheek = addMesh(this.head, new THREE.SphereGeometry(0.052, 20, 16), skinMaterial, side * 0.078, 0.062, 0.106)
            cheek.scale.set(1, 0.8, 0.62)
        }

        // 耳朵 + 耳垂
        for(const side of [ - 1, 1])
        {
            const ear = addMesh(this.head, new THREE.SphereGeometry(0.034, 20, 16), skinMaterial, side * 0.148, 0.1, 0.004)
            ear.scale.set(0.5, 1, 1)

            addMesh(this.head, new THREE.SphereGeometry(0.016, 14, 12), skinShadeMaterial, side * 0.152, 0.082, 0.006)
        }

        // 鼻梁 + 鼻头
        const noseBridge = addMesh(this.head, new THREE.CylinderGeometry(0.013, 0.019, 0.055, 14), skinMaterial, 0, 0.104, 0.152)
        noseBridge.rotation.x = 0.25
        addMesh(this.head, new THREE.SphereGeometry(0.021, 18, 14), skinMaterial, 0, 0.077, 0.156)

        // 眼睛：眼白 + 虹膜 + 瞳孔 + 高光 + 眼睑 + 睫毛
        this.eyelids = []

        for(const side of [ - 1, 1])
        {
            addMesh(this.head, new THREE.SphereGeometry(0.031, 24, 18), eyeWhiteMaterial, side * 0.058, 0.115, 0.135)
            addMesh(this.head, new THREE.SphereGeometry(0.0175, 20, 16), irisMaterial, side * 0.058, 0.113, 0.155)
            addMesh(this.head, new THREE.SphereGeometry(0.0088, 16, 12), pupilMaterial, side * 0.058, 0.113, 0.164)
            addMesh(this.head, new THREE.SphereGeometry(0.0052, 12, 10), eyeHighlightMaterial, side * 0.0505, 0.122, 0.168)

            const eyelid = addMesh(this.head, new THREE.SphereGeometry(0.0335, 20, 14), skinMaterial, side * 0.058, 0.115, 0.133)
            eyelid.scale.set(1, 0.1, 1)
            this.eyelids.push(eyelid)

            // 眉毛：三段拼出自然弧度
            for(let i = 0; i < 3; i++)
            {
                const brow = addMesh(
                    this.head,
                    new THREE.BoxGeometry(0.019, 0.0085, 0.011),
                    hairMaterial,
                    side * (0.078 - i * 0.019),
                    0.162 - i * 0.0045,
                    0.141
                )
                brow.rotation.z = - side * (0.16 - i * 0.05)
            }

            // 上睫毛：三根细条
            for(let i = 0; i < 3; i++)
            {
                const lash = addMesh(
                    this.head,
                    new THREE.BoxGeometry(0.016, 0.0035, 0.004),
                    lashMaterial,
                    side * (0.05 + i * 0.008),
                    0.132 + i * 0.002,
                    0.152
                )
                lash.rotation.z = side * (0.35 + i * 0.12)
            }
        }

        // 嘴：上下唇 + 唇线
        const upperLip = addMesh(this.head, new THREE.SphereGeometry(0.026, 20, 14), skinShadeMaterial, 0, 0.041, 0.148)
        upperLip.scale.set(1, 0.28, 0.42)
        const lowerLip = addMesh(this.head, new THREE.SphereGeometry(0.024, 20, 14), skinMaterial, 0, 0.024, 0.147)
        lowerLip.scale.set(1, 0.3, 0.4)
        addMesh(this.head, new THREE.BoxGeometry(0.038, 0.004, 0.006), coatTrimMaterial, 0, 0.0325, 0.152)

        // 头发：后脑壳 + 顶部 + 8 片刘海 + 后颈碎发 + 鬓角
        const hairShell = addMesh(this.head, new THREE.SphereGeometry(0.171, 32, 24, 0, Math.PI * 2, 0, Math.PI * 0.6), hairMaterial, 0, 0.105, 0)
        hairShell.scale.set(0.97, 1.03, 0.99)

        const hairTop = addMesh(this.head, new THREE.SphereGeometry(0.129, 28, 20), hairMaterial, 0, 0.19, - 0.012)
        hairTop.scale.set(1.05, 0.72, 1.07)

        for(let i = 0; i < 8; i++)
        {
            const angle = (i - 3.5) * 0.16
            const strand = addMesh(
                this.head,
                new THREE.BoxGeometry(0.032, 0.072 - Math.abs(i - 3.5) * 0.004, 0.018),
                hairMaterial,
                Math.sin(angle) * 0.142,
                0.166 - Math.abs(i - 3.5) * 0.005,
                0.113 + Math.cos(angle) * 0.02
            )
            strand.rotation.x = 0.3
            strand.rotation.z = angle * 0.55
        }

        // 后颈碎发
        for(let i = 0; i < 4; i++)
        {
            const angle = (i - 1.5) * 0.3
            const strand = addMesh(
                this.head,
                new THREE.BoxGeometry(0.03, 0.06, 0.016),
                hairMaterial,
                Math.sin(angle) * 0.13,
                0.055,
                - 0.115 + Math.cos(angle) * 0.02
            )
            strand.rotation.x = - 0.22
            strand.rotation.z = angle * 0.4
        }

        for(const side of [ - 1, 1])
            addMesh(this.head, new THREE.BoxGeometry(0.018, 0.09, 0.05), hairMaterial, side * 0.148, 0.085, 0.04)

        // 地面假阴影
        this.shadow = new THREE.Mesh(
            new THREE.CircleGeometry(0.4, 24),
            new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.26, depthWrite: false })
        )
        this.shadow.rotation.x = - Math.PI * 0.5
        this.shadow.position.set(this.anchor.x, this.groundY + 0.03, this.anchor.z)
        this.game.scene.add(this.shadow)
    }

    // 站着不动的圆柱碰撞体：车撞上会被挡一下，人也走不过去
    setCollision()
    {
        this.game.physics.getPhysical({
            type: 'fixed',
            position: { x: this.anchor.x, y: this.anchor.y + 0.9, z: this.anchor.z },
            friction: 0.8,
            sleeping: true,
            colliders: [ { shape: 'cylinder', parameters: [ 0.9, 0.32 ], category: 'object' } ],
            onCollision: (force, position) =>
            {
                this.game.audio.groups.get('hitDefault').playRandomNext(force, position)
            },
        })
    }

    // 尝试加载混元 3D 生成的人形模型；没有模型文件时静默回退到程序化版本
    setModel()
    {
        const suffix = import.meta.env.VITE_COMPRESSED ? '-compressed' : ''

        this.game.resourcesLoader
            .load([ [ 'miraModel', `agent/mira${suffix}.glb`, 'gltf' ] ])
            .then((resources) =>
            {
                const model = resources.miraModel.scene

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

                // 混元模型正面朝 -Z，转 180° 与 group 的朝向一致
                model.rotation.y = Math.PI

                // 高度兜底归一（process 已按 1.78m 归一，这里再对齐一次并让脚底贴地）
                const box = new THREE.Box3().setFromObject(model)
                const size = box.getSize(new THREE.Vector3())
                model.scale.setScalar(1.78 / Math.max(size.y, 0.0001))
                box.setFromObject(model)
                model.position.set(
                    - (box.min.x + box.max.x) * 0.5,
                    - box.min.y,
                    - (box.min.z + box.max.z) * 0.5
                )

                this.modelGroup.add(model)
                this.modelReady = true
                this.bodyGroup.visible = false
            })
            .catch(() =>
            {
                // 没有混元模型就用程序化版本，不打扰控制台
            })
    }

    setLabel()
    {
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

        context.font = '700 64px "Amatic SC"'
        context.fillText('MIRA', width * 0.5, height * 0.42)

        context.font = '700 24px "Nunito"'
        context.fillText('ISLAND GUIDE', width * 0.5, height * 0.78)

        const labelTexture = new THREE.Texture(canvas)
        labelTexture.minFilter = THREE.LinearFilter
        labelTexture.magFilter = THREE.LinearFilter
        labelTexture.generateMipmaps = false
        labelTexture.needsUpdate = true

        const labelMaterial = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false })
        labelMaterial.outputNode = Fn(() =>
        {
            const mask = texture(labelTexture, uv()).r

            return vec4(vec3(1, 0.85, 0.62).mul(2), mask)
        })()

        this.label = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 0.475), labelMaterial)
        this.label.renderOrder = 5
        this.game.scene.add(this.label)
    }

    setInteraction()
    {
        this.interactivePoint = this.game.interactivePoints.create(
            new THREE.Vector3(this.anchor.x, this.anchor.y + 1.9, this.anchor.z),
            '和 MIRA 说话 — 按 E',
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

    // 轮流说话，避免连按 E 重复同一句
    /**
     * 小地图上的定位图标：跟她在地图上的其它标注一样，用 .location 那套图钉 + 名牌，
     * 点一下只关地图（不像造车厂那样能传送，NPC 得自己走过去找）。
     */
    createMapMarker()
    {
        const map = this.game.map

        if(!map || !map.element || !map.registerPoint)
            return

        const element = document.createElement('div')
        element.classList.add('location', 'is-npc')
        element.innerHTML = /* html */`
            <div class="pin"></div>
            <div class="name-container">
                <div class="name">MIRA</div>
            </div>
        `

        map.element.append(element)
        map.registerPoint(element, this.anchor.x, this.anchor.z, 0, 0, true)

        element.addEventListener('click', () =>
        {
            this.game.modals.close()
        })

        this.mapMarker = element
    }

    talk()
    {
        // 按玩家当下的处境挑台词：在车里就聊车，走路就聊走路
        const lines = (this.game.player && this.game.player.state === 2) ? VEHICLE_LINES : LINES

        this.showLine(lines[this.lineIndex % lines.length])
        this.lineIndex++
    }

    showLine(text, duration = 4.5)
    {
        this.game.notifications.show(/* html */`
            <div class="top">
                <div class="title">MIRA</div>
            </div>
            <div class="bottom">
                <div class="description">${text}</div>
            </div>
        `, '', duration)
    }

    // 挥手打招呼：上臂外抬、前臂举到肩侧，手掌左右摆几下再放下
    wave()
    {
        if(this.waving)
            return

        this.waving = true

        gsap.timeline({
            onComplete: () =>
            {
                this.waving = false
                this.waveLift = 0
                this.waveSwing = 0
            },
        })
            // 抬臂：上臂向外抬，肘部同时把前臂举起来
            .to(this, { waveLift: 0.95, duration: 0.34, ease: 'power2.out' })
            // 挥手：手掌左右摆 5 个来回
            .to(this, { waveSwing: 0.24, duration: 0.13, yoyo: true, repeat: 5, ease: 'sine.inOut' }, '-=0.04')
            // 收手
            .to(this, { waveLift: 0, duration: 0.4, ease: 'power2.inOut' }, '-=0.06')
    }

    /**
     * 待机小动作：随机挑一个姿势，过渡过去、停一会儿再回正。
     * 数值叠加在基础站姿上（见 update()），所以不会和呼吸、眨眼、挥手打架。
     */
    playFidget(name)
    {
        if(this.fidgeting || this.waving)
            return

        const poses = {
            // 抱臂：两侧上臂内收、肘部大幅弯起，前臂叠在胸前
            armsCrossed: { armL: 0.24, armR: - 0.24, elbowL: 1.3, elbowR: 1.3, headX: 0.05, headZ: 0 },
            // 叉腰：肘部外撑、手收到腰侧
            handsOnHips: { armL: - 0.34, armR: 0.34, elbowL: 1.45, elbowR: 1.45, headX: 0, headZ: - 0.05 },
            // 挠头：右臂抬高、肘部折起，头微微歪
            scratchHead: { armL: 0, armR: 0.92, armRx: - 0.24, elbowL: 0, elbowR: 1.52, headX: 0.12, headZ: 0.16 },
            // 指远处：右臂前平举、肘部近乎伸直
            pointAway: { armL: 0, armR: - 0.12, armRx: - 0.86, elbowL: 0, elbowR: 0.12, headX: - 0.06, headZ: 0 },
            // 点头：只动头
            nod: { armL: 0, armR: 0, armRx: 0, elbowL: 0, elbowR: 0, headX: 0.2, headZ: 0 },
        }

        const target = poses[name] || poses.handsOnHips

        this.fidgeting = true

        const timeline = gsap.timeline({
            onComplete: () =>
            {
                this.fidgeting = false
            },
        })

        timeline.to(this.fidget, { ...target, duration: 0.45, ease: 'power2.out' })

        // 点头单独做成小幅抖动
        if(name === 'nod')
        {
            timeline
                .to(this.fidget, { headX: 0.02, duration: 0.16, yoyo: true, repeat: 3, ease: 'sine.inOut' }, '+=0.1')
                .to(this.fidget, { headX: target.headX, duration: 0.16 }, '>')
        }
        else
        {
            timeline.to(this.fidget, { ...target, duration: 1.1 }, '+=0.9')
        }

        timeline.to(this.fidget, {
            armL: 0, armR: 0, armRx: 0, elbowL: 0, elbowR: 0, headX: 0, headZ: 0,
            duration: 0.5,
            ease: 'power2.inOut',
        })
    }

    update()
    {
        const player = this.game.player

        if(!player)
            return

        const delta = this.game.ticker.delta
        const elapsed = this.game.ticker.elapsed

        const dx = player.position.x - this.anchor.x
        const dz = player.position.z - this.anchor.z
        const distance = Math.hypot(dx, dz)
        const playerAngle = Math.atan2(dx, dz)

        // 靠近时转身看着玩家，走远后回到初始朝向
        const targetFacing = distance < 9 ? playerAngle : this.initialFacing
        this.facing += smallestAngle(this.facing, targetFacing) * Math.min(1, delta * 2.5)
        this.group.rotation.y = this.facing

        // 头部单独注视：局部转角限制在 ±0.85，不用整个人拧过来
        const lookYaw = Math.max(- 0.85, Math.min(0.85, smallestAngle(this.facing, playerAngle)))
        this.headYaw += (lookYaw - this.headYaw) * Math.min(1, delta * 4)

        const eyeHeight = this.anchor.y + 1.55
        const targetPitch = Math.max(- 0.32, Math.min(0.32, - Math.atan2(player.position.y - eyeHeight, Math.max(distance, 0.6))))
        this.headPitch += (targetPitch - this.headPitch) * Math.min(1, delta * 4)

        this.head.rotation.y = this.headYaw
        this.head.rotation.x = this.headPitch + this.fidget.headX
        this.head.rotation.z = this.fidget.headZ

        // 呼吸与重心：站着也别像木头
        const breath = Math.sin(elapsed * 1.7)
        this.chest.scale.y = 1 + breath * 0.014
        this.chest.scale.x = 1 + breath * 0.008
        this.hips.position.y = 0.92 + Math.abs(breath) * 0.003
        this.hips.rotation.z = Math.sin(elapsed * 0.62) * 0.012
        this.hips.position.x = Math.sin(elapsed * 0.62) * 0.008

        // 手臂：自然微摆 + 招手抬升（右臂），肘部再补一个微屈
        this.armLeft.rotation.z = - 0.06 + Math.sin(elapsed * 1.7 + 0.5) * 0.03 + this.fidget.armL
        this.armLeft.rotation.x = Math.sin(elapsed * 1.7 + 1.1) * 0.02

        this.armRight.rotation.z = 0.06 + Math.sin(elapsed * 1.7) * 0.03 + this.waveLift + this.fidget.armR
        this.armRight.rotation.x = Math.sin(elapsed * 1.7 + 0.3) * 0.02 - this.waveLift * 0.3 + this.fidget.armRx

        // 挥手：前臂随上臂抬起举到肩侧，手掌再左右摆动；手腕反向小幅跟着甩
        this.elbowRight.rotation.z = this.waveLift * 1.58 + this.waveSwing + this.fidget.elbowR
        this.wristRight.rotation.z = - this.waveSwing * 0.55
        this.elbowLeft.rotation.z = Math.sin(elapsed * 1.7 + 2) * 0.02 + this.fidget.elbowL

        // 围巾随风：三段链式延迟摆动
        for(let i = 0; i < this.scarfSegments.length; i++)
        {
            this.scarfSegments[i].rotation.x = 0.08 + Math.sin(elapsed * 2.1 - i * 0.7) * 0.06
            this.scarfSegments[i].rotation.z = Math.sin(elapsed * 1.6 - i * 0.5) * 0.05
        }

        // 眨眼：眼睑快速合上再睁开
        if(elapsed > this.blinkAt)
        {
            this.blinkAt = elapsed + 2.4 + Math.random() * 3.6

            for(const eyelid of this.eyelids)
            {
                gsap.fromTo(eyelid.scale, { y: 0.1 }, {
                    y: 1.02,
                    duration: 0.06,
                    yoyo: true,
                    repeat: 1,
                    ease: 'power2.in',
                    overwrite: true,
                })
            }
        }

        // 混元模型没有骨骼：呼吸做整体微浮，招手做轻微左右摆
        if(this.modelReady)
        {
            const waveProgress = Math.min(this.waveLift / 0.95, 1)
            this.modelGroup.position.y = Math.abs(breath) * 0.008 + waveProgress * 0.05
            this.modelGroup.rotation.z = Math.sin(elapsed * 9) * 0.1 * waveProgress
        }

        // 玩家靠近（走路状态）时招手，冷却 14 秒
        this.waveCooldown -= delta
        const walking = this.game.character?.active === true

        if(distance < 7 && distance > 1.2 && walking && this.waveCooldown <= 0 && !this.waving)
        {
            this.waveCooldown = WAVE_COOLDOWN
            this.wave()

            // 挥手的同时打个招呼，比干挥一下更像是看见你了
            this.showLine(GREETINGS[this.greetIndex % GREETINGS.length])
            this.greetIndex++
        }

        // 小地图图标：Map 建好后补上（只建一次，锚点固定不动）
        if(!this.mapMarker)
            this.createMapMarker()

        // 待机小动作：没人靠近时每隔 8~15 秒换一个姿势；一有人靠近就立刻回正
        if(!this.waving && !this.fidgeting && distance > 9 && elapsed > this.fidgetAt)
        {
            this.fidgetAt = elapsed + 8 + Math.random() * 7
            this.playFidget(FIDGETS[Math.floor(Math.random() * FIDGETS.length)])
        }

        // 走远时说一句告别（从"近"翻成"远"的那一下触发，带冷却）
        this.farewellCooldown = Math.max(0, this.farewellCooldown - delta)
        this.honkCooldown = Math.max(0, this.honkCooldown - delta)

        const near = distance < 9

        if(this.nearPlayer && !near && this.farewellCooldown <= 0)
        {
            this.farewellCooldown = 18
            this.showLine(FAREWELLS[this.farewellIndex % FAREWELLS.length])
            this.farewellIndex++
        }

        this.nearPlayer = near

        // 开车过来按喇叭：挥手回应一句
        const honk = this.game.inputs?.actions?.get('honk')?.active

        if(honk && distance < 26 && this.honkCooldown <= 0 && !this.waving)
        {
            this.honkCooldown = 10
            this.wave()
            this.showLine('听见了听见了，别按了。')
        }

        // 名牌与影子
        this.label.position.set(this.anchor.x, this.anchor.y + 2.18, this.anchor.z)
        this.label.quaternion.copy(this.game.view.camera.quaternion)

        this.game.interactivePoints.moveItem(this.interactivePoint, this.anchor.x, this.anchor.y + 1.9, this.anchor.z)
    }

    setDebug()
    {
        if(!this.game.debug.active)
            return

        const debugPanel = this.game.debug.panel.addFolder({
            title: '🧑 MIRA',
            expanded: false,
        })

        debugPanel.addButton({ title: 'say something' }).on('click', () =>
        {
            this.talk()
        })

        debugPanel.addButton({ title: 'wave' }).on('click', () =>
        {
            this.wave()
        })
    }
}
