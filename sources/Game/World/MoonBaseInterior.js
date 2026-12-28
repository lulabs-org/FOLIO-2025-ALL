import * as THREE from 'three/webgpu'
import { color as tslColor, texture as tslTexture, vec4 } from 'three/tsl'
import gsap from 'gsap'
import { Game } from '../Game.js'
import { InteractivePoints } from '../InteractivePoints.js'
import { MeshDefaultMaterial } from '../Materials/MeshDefaultMaterial.js'

/**
 * 月球指挥基地内部（两层楼的外壳里只做了一层，但切成四个房间 + 门厅）
 *
 *                        z+
 *              ┌──────── 门廊 ────────┐
 *              │        门厅           │
 *      食堂 ←  └───┬───────────┬───────┘  → 游戏室
 *                  │  中隔墙    │
 *      工坊 ←  ────┴───────────┴────      → 温室
 *                        z-
 *
 * 玩法：
 *  - 食堂：三个料台自由搭配（面包 / 肉饼 / 配料），按今日订单出餐
 *  - 游戏室：保龄球，鼠标瞄准 + 按住 E 蓄力，松手投球（指哪打哪）
 *  - 工坊：造型 / 颜色 / 图案三台机器 DIY 饰品，做好摆到架子上
 *  - 温室：种下月球番茄，浇水后等它长大，成熟了收获得分
 *
 * 外壳仍是 commandbase.glb（一整块网格），走进门廊时把它淡出做剖视。
 * 坐标全部是月球 group 的局部坐标，基地中心在 (0, -3)。
 */
const LAYOUT = {
    wallThickness: 0.4,
    wallHeight: 3.0,

    leftX: - 7.05,
    rightX: 7.05,
    frontZ: 4.05,
    backZ: - 10.05,

    doorHalfWidth: 0.7,
    doorHeight: 2.25,

    dividerZ: 1.2,
    dividerThickness: 0.3,

    // 中隔墙：把食堂/游戏室 和 工坊/温室 分开
    crossZ: - 6.1,

    centerX: 0,
    centerThickness: 0.3,

    canteenDoor: [ - 4.6, - 3.4 ],
    gameDoor: [ 3.4, 4.6 ],
    workshopDoor: [ - 4.6, - 3.4 ],
    greenhouseDoor: [ 3.4, 4.6 ],

    porchDepth: 2.0,
    porchHalfWidth: 1.05,
    porchHeight: 2.7,

    floorY: 0.08,

    // 游戏室球道（球道缩短，身后留出 3 米机位；台子后面塞不下第三人称镜头）
    laneX: 2.7,
    laneStart: - 2.9,
    laneEnd: - 5.7,
}

const COLORS = {
    wall: '#c8ced9',
    wallLow: '#9aa3b1',
    floor: '#343945',
    floorLobby: '#424a5a',
    ceiling: '#e4e8f1',
    trim: '#57e8ff',
    canteen: '#ffb347',
    games: '#ff5fa2',
    workshop: '#9d7bff',
    greenhouse: '#5fe08a',
    counter: '#8a6a4f',
    metal: '#6f7887',
    lane: '#7a4f2a',
    laneLight: '#a9764a',
}

const BUNS = [
    { name: '全麦面包', color: '#c98d4d' },
    { name: '白面包', color: '#e6c48d' },
    { name: '黑芝麻面包', color: '#4a3b33' },
]

const PATTIES = [
    { name: '牛肉饼', color: '#6b3b1f' },
    { name: '鸡肉饼', color: '#d9a05b' },
    { name: '月球素饼', color: '#7a8b3a' },
]

const TOPPINGS = [
    { name: '生菜', color: '#58b04a' },
    { name: '番茄', color: '#d8483c' },
    { name: '奶酪', color: '#f2c14e' },
    { name: '月亮番茄', color: '#b04a8a' },
]

const SHAPES = [
    { name: '立方', geometry: () => new THREE.BoxGeometry(0.16, 0.16, 0.16) },
    { name: '六角', geometry: () => new THREE.CylinderGeometry(0.1, 0.1, 0.18, 6) },
    { name: '棱锥', geometry: () => new THREE.ConeGeometry(0.11, 0.2, 4) },
]

const ORNAMENT_COLORS = [
    { name: '星尘蓝', color: '#57e8ff' },
    { name: '月岩灰', color: '#cfd6e4' },
    { name: '熔岩橙', color: '#ff9d4d' },
    { name: '极光绿', color: '#5fe08a' },
]

const EMBLEMS = [
    { name: '月牙', geometry: () => new THREE.TorusGeometry(0.055, 0.018, 6, 12, Math.PI * 1.35) },
    { name: '星星', geometry: () => new THREE.OctahedronGeometry(0.06) },
    { name: '火箭', geometry: () => new THREE.ConeGeometry(0.045, 0.12, 6) },
]

const MOON_SHADOW = new THREE.Color('#232329')
const INDOOR_SHADOW = new THREE.Color('#b4bcc9')

export class MoonBaseInterior
{
    constructor(_moon)
    {
        this.game = Game.getInstance()
        this.moon = _moon
        this.origin = _moon.origin

        this.group = new THREE.Group()
        this.group.position.copy(this.origin)
        this.game.scene.add(this.group)

        this.materials = new Map()
        this.colliders = []
        this.obstacles = []

        this.shellFade = 1
        this.shellFadeUniform = _moon.coreFade ?? null
        this.indoors = false

        this.setShell()
        this.setPorch()
        this.setCanteen()
        this.setGameRoom()
        this.setWorkshop()
        this.setGreenhouse()
        this.setPhysics()

        // 舱室的墙/地/天花注册给镜头避障，室内机位不会穿墙
        if(this.game.view)
            this.game.view.obstacles.push(...this.obstacles)

        this.setInteractions()

        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        }, 8)
    }

    /* ------------------------------------------------------------------ */
    /* 通用工具                                                            */
    /* ------------------------------------------------------------------ */

    material(_color, _side = THREE.FrontSide)
    {
        const key = `${_color}-${_side}`

        if(!this.materials.has(key))
        {
            this.materials.set(key, new MeshDefaultMaterial({
                colorNode: tslColor(new THREE.Color(_color)),
                hasCoreShadows: false,
                hasLightBounce: false,
                hasWater: false,
                hasDropShadows: false,
                hasFog: true,
                side: _side,
            }))
        }

        return this.materials.get(key)
    }

    glow(_color, _strength = 2.2)
    {
        const key = `glow-${_color}-${_strength}`

        if(!this.materials.has(key))
        {
            this.materials.set(key, new THREE.MeshBasicNodeMaterial({
                color: new THREE.Color(_color).multiplyScalar(_strength),
            }))
        }

        return this.materials.get(key)
    }

    addBox(_material, _size, _position, _options = {})
    {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(_size[0], _size[1], _size[2]), _material)
        mesh.position.set(_position[0], _position[1], _position[2])
        mesh.receiveShadow = false
        this.group.add(mesh)

        if(_options.collider)
        {
            this.colliders.push({
                shape: 'cuboid',
                parameters: [ _size[0] * 0.5, _size[1] * 0.5, _size[2] * 0.5 ],
                position: { x: _position[0], y: _position[1], z: _position[2] },
                category: 'object',
            })
        }

        if(_options.obstacle)
            this.obstacles.push(mesh)

        return mesh
    }

    addCylinder(_material, _radiusTop, _radiusBottom, _height, _position, _segments = 18)
    {
        const mesh = new THREE.Mesh(new THREE.CylinderGeometry(_radiusTop, _radiusBottom, _height, _segments), _material)
        mesh.position.set(_position[0], _position[1], _position[2])
        this.group.add(mesh)

        return mesh
    }

    /**
     * 发光文字牌；返回值带 userData.setText(text)，用来做“今日订单”这种会变的牌子
     */
    makeSign(_text, _width, _height, _color = COLORS.trim, _background = 'rgba(6, 10, 18, 0.92)')
    {
        const scale = 64
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(2, Math.ceil(_width * scale))
        canvas.height = Math.max(2, Math.ceil(_height * scale))

        const context = canvas.getContext('2d')
        const map = new THREE.CanvasTexture(canvas)
        map.colorSpace = THREE.SRGBColorSpace
        map.minFilter = THREE.LinearFilter
        map.magFilter = THREE.LinearFilter
        map.generateMipmaps = false

        const draw = (_value) =>
        {
            context.fillStyle = _background
            context.fillRect(0, 0, canvas.width, canvas.height)

            const lines = String(_value).split('\n')
            const fontSize = Math.max(8, Math.floor(canvas.height / (lines.length * 1.35)))
            context.fillStyle = _color
            context.font = `700 ${fontSize}px "Amatic SC", sans-serif`
            context.textAlign = 'center'
            context.textBaseline = 'middle'

            for(let i = 0; i < lines.length; i++)
            {
                const y = canvas.height * (i + 1) / (lines.length + 1)
                context.fillText(lines[i], canvas.width * 0.5, y)
            }

            map.needsUpdate = true
        }

        draw(_text)

        const material = new THREE.MeshBasicNodeMaterial()
        material.outputNode = vec4(tslTexture(map).rgb, 1)

        const mesh = new THREE.Mesh(new THREE.PlaneGeometry(_width, _height), material)
        mesh.userData.setText = draw

        return mesh
    }

    /* ------------------------------------------------------------------ */
    /* 外壳：地面 / 天花 / 墙 / 门洞                                        */
    /* ------------------------------------------------------------------ */

    setShell()
    {
        const { wallThickness, wallHeight, leftX, rightX, frontZ, backZ, doorHalfWidth, doorHeight, dividerZ, dividerThickness, crossZ, centerX, centerThickness, canteenDoor, gameDoor, workshopDoor, greenhouseDoor, floorY } = LAYOUT

        const wall = this.material(COLORS.wall, THREE.DoubleSide)
        const wallLow = this.material(COLORS.wallLow, THREE.DoubleSide)
        const floor = this.material(COLORS.floor)
        const ceiling = this.material(COLORS.ceiling, THREE.DoubleSide)

        // 地面 / 天花
        const innerWidth = rightX - leftX
        const innerDepth = frontZ - backZ
        const floorWidth = innerWidth + 0.8
        const floorDepth = innerDepth + 0.8
        this.addBox(floor, [ floorWidth, 0.06, floorDepth ], [ 0, floorY - 0.03, ( frontZ + backZ ) * 0.5 ], { collider: true, obstacle: true })
        this.addBox(ceiling, [ floorWidth, 0.2, floorDepth ], [ 0, wallHeight + 0.1, ( frontZ + backZ ) * 0.5 ], { obstacle: true })

        // 四周外墙
        this.addBox(wall, [ wallThickness, wallHeight, innerDepth ], [ leftX, wallHeight * 0.5, ( frontZ + backZ ) * 0.5 ], { collider: true, obstacle: true })
        this.addBox(wall, [ wallThickness, wallHeight, innerDepth ], [ rightX, wallHeight * 0.5, ( frontZ + backZ ) * 0.5 ], { collider: true, obstacle: true })
        this.addBox(wall, [ innerWidth, wallHeight, wallThickness ], [ 0, wallHeight * 0.5, backZ ], { collider: true, obstacle: true })

        // 前墙（人形门洞）
        const frontLeftWidth = ( - doorHalfWidth ) - leftX
        const frontRightWidth = rightX - doorHalfWidth

        this.addBox(wall, [ frontLeftWidth, wallHeight, wallThickness ], [ leftX + frontLeftWidth * 0.5, wallHeight * 0.5, frontZ ], { collider: true, obstacle: true })
        this.addBox(wall, [ frontRightWidth, wallHeight, wallThickness ], [ rightX - frontRightWidth * 0.5, wallHeight * 0.5, frontZ ], { collider: true, obstacle: true })
        this.addBox(wall, [ doorHalfWidth * 2, wallHeight - doorHeight, wallThickness ], [ 0, doorHeight + ( wallHeight - doorHeight ) * 0.5, frontZ ], { collider: true })

        // 门厅和前后房间的分隔墙（两个门洞）
        this.buildWallWithDoors(dividerZ, dividerThickness, [ canteenDoor, gameDoor ], wallLow)

        // 前后房间之间的中隔墙（两个门洞）
        this.buildWallWithDoors(crossZ, dividerThickness, [ workshopDoor, greenhouseDoor ], wallLow)

        // 左右房间之间的共用墙
        this.addBox(wallLow, [ centerThickness, wallHeight, ( dividerZ - backZ ) ], [ centerX, wallHeight * 0.5, ( dividerZ + backZ ) * 0.5 ], { collider: true, obstacle: true })

        // 门厅地面色块 + 灯带
        this.addBox(this.material(COLORS.floorLobby), [ innerWidth - 0.8, 0.02, frontZ - dividerZ - 0.4 ], [ 0, floorY + 0.005, ( dividerZ + frontZ ) * 0.5 ])

        this.addBox(this.glow(COLORS.trim, 1.3), [ 0.1, 0.04, 2.6 ], [ 0, wallHeight - 0.03, 2.55 ])
        this.addBox(this.glow(COLORS.canteen, 1.3), [ 0.1, 0.04, 6.0 ], [ - 3.5, wallHeight - 0.03, - 2.4 ])
        this.addBox(this.glow(COLORS.games, 1.3), [ 0.1, 0.04, 6.0 ], [ 3.5, wallHeight - 0.03, - 2.4 ])
        this.addBox(this.glow(COLORS.workshop, 1.3), [ 0.1, 0.04, 3.4 ], [ - 3.5, wallHeight - 0.03, - 8.1 ])
        this.addBox(this.glow(COLORS.greenhouse, 1.3), [ 0.1, 0.04, 3.4 ], [ 3.5, wallHeight - 0.03, - 8.1 ])

        // 门洞上方的房间指示牌（朝门厅 / 朝走道一侧）
        this.addSignAt('食堂 · CANTEEN', 2.2, 0.4, COLORS.canteen, - 4.0, 2.55, dividerZ + 0.17)
        this.addSignAt('游戏室 · GAME ROOM', 2.6, 0.4, COLORS.games, 4.0, 2.55, dividerZ + 0.17)
        this.addSignAt('工坊 · WORKSHOP', 2.4, 0.4, COLORS.workshop, - 4.0, 2.55, crossZ + 0.17)
        this.addSignAt('温室 · GREENHOUSE', 2.6, 0.4, COLORS.greenhouse, 4.0, 2.55, crossZ + 0.17)

        // 正对门口的导览牌去掉：两个门洞上方的房间牌已经够用，挂这里会挡住人物

        // 门厅长凳（靠左墙，别挡门口）
        const bench = this.material(COLORS.metal)
        this.addBox(bench, [ 2.6, 0.16, 0.55 ], [ - 5.1, 0.55, 3.35 ], { collider: true })
        this.addBox(bench, [ 0.12, 0.45, 0.45 ], [ - 6.25, 0.3, 3.35 ])
        this.addBox(bench, [ 0.12, 0.45, 0.45 ], [ - 3.95, 0.3, 3.35 ])
    }

    /**
     * 一条墙 + 若干门洞（门洞上方补一块门头）
     */
    buildWallWithDoors(_z, _thickness, _doors, _material)
    {
        const { leftX, rightX, wallHeight, doorHeight } = LAYOUT
        const sorted = _doors.slice().sort((a, b) => a[0] - b[0])
        let cursor = leftX

        for(const [ from, to ] of sorted)
        {
            if(from > cursor)
                this.addBox(_material, [ from - cursor, wallHeight, _thickness ], [ ( cursor + from ) * 0.5, wallHeight * 0.5, _z ], { collider: true, obstacle: true })

            this.addBox(_material, [ to - from, wallHeight - doorHeight, _thickness ], [ ( from + to ) * 0.5, doorHeight + ( wallHeight - doorHeight ) * 0.5, _z ], { collider: true })

            cursor = to
        }

        if(cursor < rightX)
            this.addBox(_material, [ rightX - cursor, wallHeight, _thickness ], [ ( cursor + rightX ) * 0.5, wallHeight * 0.5, _z ], { collider: true, obstacle: true })
    }

    addSignAt(_text, _width, _height, _color, _x, _y, _z)
    {
        const sign = this.makeSign(_text, _width, _height, _color)
        sign.position.set(_x, _y, _z)
        this.group.add(sign)

        return sign
    }

    setPorch()
    {
        const { frontZ, porchDepth, porchHalfWidth, porchHeight, floorY, doorHalfWidth, doorHeight } = LAYOUT
        const centerZ = frontZ + porchDepth * 0.5

        const wall = this.material(COLORS.wall, THREE.DoubleSide)
        const metal = this.material(COLORS.metal, THREE.DoubleSide)
        const glow = this.glow(COLORS.trim, 2.6)

        this.addBox(wall, [ 0.3, porchHeight, porchDepth ], [ - porchHalfWidth, porchHeight * 0.5, centerZ ], { collider: true, obstacle: true })
        this.addBox(wall, [ 0.3, porchHeight, porchDepth ], [ porchHalfWidth, porchHeight * 0.5, centerZ ], { collider: true, obstacle: true })
        this.addBox(metal, [ porchHalfWidth * 2 + 0.3, 0.2, porchDepth ], [ 0, porchHeight + 0.1, centerZ ], { obstacle: true })
        this.addBox(wall, [ porchHalfWidth * 2, 0.06, porchDepth ], [ 0, floorY - 0.03, centerZ ], { collider: true })

        for(const side of [ - 1, 1 ])
        {
            this.addBox(glow, [ 0.08, porchHeight - 0.15, 0.08 ], [ side * ( porchHalfWidth + 0.16 ), ( porchHeight - 0.15 ) * 0.5 + 0.08, frontZ + porchDepth + 0.02 ])
            this.addBox(glow, [ 0.08, doorHeight, 0.08 ], [ side * ( doorHalfWidth + 0.11 ), doorHeight * 0.5 + 0.08, frontZ + 0.23 ])
        }

        this.addBox(glow, [ porchHalfWidth * 2 + 0.4, 0.08, 0.08 ], [ 0, porchHeight - 0.06, frontZ + porchDepth + 0.02 ])
        this.addBox(glow, [ doorHalfWidth * 2 + 0.35, 0.08, 0.08 ], [ 0, doorHeight + 0.11, frontZ + 0.23 ])

        const sign = this.makeSign('指挥基地 · COMMAND BASE', 3.4, 0.5)
        sign.position.set(0, porchHeight + 0.55, frontZ + porchDepth + 0.05)
        this.group.add(sign)
    }

    /* ------------------------------------------------------------------ */
    /* 食堂                                                                */
    /* ------------------------------------------------------------------ */

    setCanteen()
    {
        const floorY = LAYOUT.floorY
        this.canteen = { bun: 0, patty: 0, topping: 0, served: 0, order: null }

        const counter = this.material(COLORS.counter)
        const metal = this.material(COLORS.metal)

        // 沿左墙的操作台
        this.addBox(counter, [ 0.9, 1.0, 4.6 ], [ - 6.1, floorY + 0.5, - 1.6 ], { collider: true })
        this.addBox(metal, [ 0.95, 0.06, 4.65 ], [ - 6.1, floorY + 1.03, - 1.6 ])

        // 三个料台 + 出餐盘
        this.canteen.bunSign = this.addSignAt('全麦面包', 0.9, 0.22, '#ffd9a0', - 5.72, 1.32, 0.35)
        this.canteen.pattySign = this.addSignAt('牛肉饼', 0.9, 0.22, '#f0b28a', - 5.72, 1.32, - 0.95)
        this.canteen.toppingSign = this.addSignAt('生菜', 0.9, 0.22, '#a8e08a', - 5.72, 1.32, - 2.25)
        this.canteen.bunSign.rotation.y = Math.PI * 0.5
        this.canteen.pattySign.rotation.y = Math.PI * 0.5
        this.canteen.toppingSign.rotation.y = Math.PI * 0.5

        // 三个料台的小灯
        this.addBox(this.glow(COLORS.canteen, 1.6), [ 0.5, 0.03, 0.5 ], [ - 6.1, floorY + 1.07, 0.35 ])
        this.addBox(this.glow(COLORS.canteen, 1.6), [ 0.5, 0.03, 0.5 ], [ - 6.1, floorY + 1.07, - 0.95 ])
        this.addBox(this.glow(COLORS.canteen, 1.6), [ 0.5, 0.03, 0.5 ], [ - 6.1, floorY + 1.07, - 2.25 ])

        // 出餐盘
        this.addCylinder(metal, 0.3, 0.3, 0.02, [ - 6.05, floorY + 1.07, - 3.55 ])

        // 今日订单牌
        this.canteen.orderSign = this.addSignAt('', 5.0, 0.6, COLORS.canteen, - 6.82, 2.3, - 1.6)
        this.canteen.orderSign.rotation.y = Math.PI * 0.5

        // 后面的餐桌
        for(const [ x, z ] of [ [ - 3.6, - 4.2 ], [ - 5.2, - 5.3 ], [ - 2.2, - 5.5 ] ])
        {
            this.addBox(counter, [ 0.9, 0.07, 0.9 ], [ x, floorY + 0.78, z ])
            this.addBox(metal, [ 0.1, 0.72, 0.1 ], [ x, floorY + 0.4, z ])
            this.addBox(metal, [ 0.55, 0.06, 0.55 ], [ x, floorY + 0.06, z ])
            this.colliders.push({ shape: 'cuboid', parameters: [ 0.45, 0.4, 0.45 ], position: { x, y: floorY + 0.4, z }, category: 'object' })
        }

        // 汉堡预览（放在出餐盘上）
        this.canteen.stack = new THREE.Group()
        this.canteen.stack.position.set(- 6.05, floorY + 1.08, - 3.55)
        this.group.add(this.canteen.stack)

        this.canteen.layers = {}
        this.canteen.layers.bottomBun = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.16, 0.055, 20), this.material(BUNS[0].color))
        this.canteen.layers.bottomBun.position.y = 0.03
        this.canteen.layers.patty = new THREE.Mesh(new THREE.CylinderGeometry(0.185, 0.185, 0.05, 20), this.material(PATTIES[0].color))
        this.canteen.layers.patty.position.y = 0.082
        this.canteen.layers.topping = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.028, 20), this.material(TOPPINGS[0].color))
        this.canteen.layers.topping.position.y = 0.12
        this.canteen.layers.topBun = new THREE.Mesh(new THREE.SphereGeometry(0.17, 20, 10, 0, Math.PI * 2, 0, Math.PI * 0.5), this.material(BUNS[0].color))
        this.canteen.layers.topBun.position.y = 0.14

        for(const key in this.canteen.layers)
            this.canteen.stack.add(this.canteen.layers[key])

        this.newOrder()
    }

    newOrder()
    {
        const canteen = this.canteen
        canteen.order = {
            bun: Math.floor(Math.random() * BUNS.length),
            patty: Math.floor(Math.random() * PATTIES.length),
            topping: Math.floor(Math.random() * TOPPINGS.length),
        }

        canteen.orderSign?.userData.setText(`订单 ${BUNS[canteen.order.bun].name} · ${PATTIES[canteen.order.patty].name} · ${TOPPINGS[canteen.order.topping].name}`)
    }

    cycleIngredient(_type)
    {
        const canteen = this.canteen
        const lists = { bun: BUNS, patty: PATTIES, topping: TOPPINGS }
        const list = lists[_type]
        canteen[_type] = ( canteen[_type] + 1 ) % list.length

        const chosen = list[canteen[_type]]
        const sign = canteen[`${_type}Sign`]
        sign?.userData.setText(chosen.name)

        // 预览上色
        const layer = _type === 'bun' ? [ canteen.layers.bottomBun, canteen.layers.topBun ] : [ canteen.layers[_type] ]
        for(const mesh of layer)
            mesh.material = this.material(chosen.color)

        layer[0].scale.setScalar(0.8)
        gsap.to(layer[0].scale, { x: 1, y: 1, z: 1, duration: 0.3, ease: 'back.out(2.2)', overwrite: true })
    }

    serveBurger()
    {
        const canteen = this.canteen
        const order = canteen.order
        const success = canteen.bun === order.bun && canteen.patty === order.patty && canteen.topping === order.topping

        if(success)
        {
            canteen.served++
            this.game.notifications.show(
                /* html */`
                    <div class="top"><div class="title">🍔 订单完成</div></div>
                    <div class="bottom"><div class="description">第 ${canteen.served} 份 · 和今日订单完全一致 · 新订单已刷新</div></div>
                `, '', 3, null, 'moonCanteen'
            )

            gsap.fromTo(canteen.stack.scale, { x: 1.25, y: 0.7, z: 1.25 }, { x: 1, y: 1, z: 1, duration: 0.5, ease: 'elastic.out(1, 0.4)', overwrite: true })
            this.newOrder()
        }
        else
        {
            this.game.notifications.show(
                /* html */`
                    <div class="top"><div class="title">🍔 不是这份订单</div></div>
                    <div class="bottom"><div class="description">订单是：${BUNS[order.bun].name} + ${PATTIES[order.patty].name} + ${TOPPINGS[order.topping].name}</div></div>
                `, '', 3, null, 'moonCanteen'
            )
        }
    }

    /* ------------------------------------------------------------------ */
    /* 游戏室（保龄球：鼠标瞄准 + 蓄力）                                     */
    /* ------------------------------------------------------------------ */

    setGameRoom()
    {
        const floorY = LAYOUT.floorY
        const { laneX, laneStart, laneEnd } = LAYOUT
        const laneTop = floorY + 0.06
        const laneLength = laneStart - laneEnd

        const lane = this.material(COLORS.lane)
        const laneLight = this.material(COLORS.laneLight)
        const metal = this.material(COLORS.metal)

        this.addBox(lane, [ 1.15, 0.12, laneLength ], [ laneX, floorY + 0.02, ( laneStart + laneEnd ) * 0.5 ], { collider: true })
        this.addBox(laneLight, [ 1.0, 0.02, laneLength - 0.3 ], [ laneX, floorY + 0.09, ( laneStart + laneEnd ) * 0.5 ])

        for(const side of [ - 1, 1 ])
            this.addBox(metal, [ 0.16, 0.1, laneLength ], [ laneX + side * 0.655, floorY + 0.03, ( laneStart + laneEnd ) * 0.5 ])

        this.addBox(metal, [ 1.6, 0.7, 0.2 ], [ laneX, floorY + 0.35, laneEnd - 0.15 ], { collider: true })
        this.addBox(metal, [ 1.0, 0.46, 1.6 ], [ 1.1, floorY + 0.23, - 2.2 ], { collider: true })

        const sign = this.makeSign('🎳  BOWLING', 2.4, 0.7, COLORS.games)
        sign.position.set(1.5, 2.4, LAYOUT.crossZ + 0.17)
        this.group.add(sign)

        this.bowling = {
            laneX,
            laneTop,
            startZ: laneStart - 0.35,
            endZ: laneEnd + 0.3,
            rolling: false,
            charging: false,
            power: 0,
            resetAt: 0,
            throws: 0,
        }

        this.bowling.ball = new THREE.Mesh(new THREE.SphereGeometry(0.16, 18, 14), this.material('#2f6fd0'))
        this.bowling.ball.position.set(laneX, laneTop + 0.16, this.bowling.startZ)
        this.group.add(this.bowling.ball)

        this.bowling.pins = []
        this.bowling.pinsGroup = new THREE.Group()
        this.group.add(this.bowling.pinsGroup)

        const pinMaterial = this.material('#f2f3f5')
        const bandMaterial = this.material('#d8483c')
        const pinGeometry = new THREE.CylinderGeometry(0.055, 0.085, 0.32, 10)
        const bandGeometry = new THREE.CylinderGeometry(0.064, 0.064, 0.045, 10)

        const rows = [
            [ 0 ],
            [ - 0.13, 0.13 ],
            [ - 0.26, 0, 0.26 ],
            [ - 0.39, - 0.13, 0.13, 0.39 ],
        ]

        for(let rowIndex = 0; rowIndex < rows.length; rowIndex++)
        {
            for(const offsetX of rows[rowIndex])
            {
                const pin = new THREE.Group()
                pin.position.set(laneX + offsetX, laneTop, - 5.45 + rowIndex * 0.26)

                const body = new THREE.Mesh(pinGeometry, pinMaterial)
                body.position.y = 0.16
                pin.add(body)

                const band = new THREE.Mesh(bandGeometry, bandMaterial)
                band.position.y = 0.26
                pin.add(band)

                this.bowling.pinsGroup.add(pin)
                this.bowling.pins.push({ group: pin, basePosition: pin.position.clone(), knocked: false })
            }
        }

        // 瞄准线
        this.bowling.aimLine = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.02, 2.4), this.glow(COLORS.games, 2.4))
        this.bowling.aimLine.visible = false
        this.group.add(this.bowling.aimLine)

        // 蓄力条（挂在球道尽头，不挡球道视线）
        this.bowling.powerBar = new THREE.Group()
        this.bowling.powerBar.position.set(laneX, 2.25, - 5.78)
        this.bowling.powerBar.visible = false
        const powerBack = new THREE.Mesh(new THREE.BoxGeometry(1.3, 0.16, 0.05), this.material(COLORS.metal))
        this.bowling.powerFill = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.1, 0.06), this.glow(COLORS.games, 1.6))
        this.bowling.powerFill.position.z = 0.01
        this.bowling.powerBar.add(powerBack, this.bowling.powerFill)
        this.group.add(this.bowling.powerBar)
    }

    startBowling()
    {
        if(this.bowling.rolling || this.bowling.charging)
            return

        this.bowling.charging = true
        this.bowling.power = 0
        this.bowling.powerBar.visible = true
        this.bowling.aimLine.visible = true

        if(this.bowling.throws === 0)
        {
            this.game.notifications.show(
                /* html */`
                    <div class="top"><div class="title">🎳 保龄球</div></div>
                    <div class="bottom"><div class="description">用鼠标左右瞄准，按住 E 蓄力，松开投球</div></div>
                `, '', 3.5, null, 'moonBowlingHint'
            )
        }
    }

    releaseBowling()
    {
        if(!this.bowling.charging)
            return

        this.bowling.charging = false
        this.bowling.powerBar.visible = false
        this.bowling.aimLine.visible = false

        this.throwBall(Math.max(0.18, this.bowling.power))
    }

    throwBall(_power)
    {
        const bowling = this.bowling
        const length = bowling.startZ - bowling.endZ
        const theta = THREE.MathUtils.clamp(this.game.view.spherical.theta, - 0.35, 0.35)
        const aimX = bowling.laneX - Math.tan(theta) * length

        bowling.rolling = true
        bowling.throws++
        bowling.ball.visible = true
        this.resetPins(false)

        const gutter = Math.abs(aimX - bowling.laneX) > 0.55
        const proxy = { progress: 0 }
        let lastZ = bowling.startZ

        gsap.to(proxy, {
            progress: 1,
            duration: THREE.MathUtils.lerp(0.9, 0.5, _power),
            ease: 'power1.in',
            overwrite: true,
            onUpdate: () =>
            {
                const progress = proxy.progress
                const z = THREE.MathUtils.lerp(bowling.startZ, bowling.endZ, progress)
                const x = THREE.MathUtils.lerp(bowling.laneX, aimX, progress)

                bowling.ball.position.set(x, bowling.laneTop + 0.16, z)
                bowling.ball.rotation.x -= ( z - lastZ ) / 0.16
                lastZ = z
            },
            onComplete: () =>
            {
                this.settleBowling(aimX, _power, gutter)
            },
        })
    }

    settleBowling(_aimX, _power, _gutter)
    {
        const bowling = this.bowling
        let count = 0

        if(!_gutter)
        {
            const radius = 0.18 + _power * 0.4

            for(const pin of bowling.pins)
            {
                if(Math.abs(pin.basePosition.x - _aimX) < radius)
                    pin.knocked = true
            }

            for(let pass = 0; pass < 2; pass++)
            {
                for(const pin of bowling.pins)
                {
                    if(pin.knocked)
                        continue

                    for(const other of bowling.pins)
                    {
                        if(!other.knocked)
                            continue

                        const distance = Math.hypot(pin.basePosition.x - other.basePosition.x, pin.basePosition.z - other.basePosition.z)

                        if(distance < 0.22)
                        {
                            pin.knocked = true
                            break
                        }
                    }
                }
            }
        }

        for(const pin of bowling.pins)
        {
            if(!pin.knocked)
                continue

            count++
            const side = Math.sign(pin.basePosition.x - _aimX) || ( Math.random() < 0.5 ? - 1 : 1 )

            gsap.to(pin.group.rotation, { x: side * Math.PI * 0.5, duration: 0.45, ease: 'power2.out', overwrite: true })
            gsap.to(pin.group.position, {
                x: pin.basePosition.x + side * 0.16,
                z: pin.basePosition.z - 0.12,
                duration: 0.45,
                ease: 'power2.out',
                overwrite: true,
            })
        }

        const title = _gutter ? '🎳 Gutter ball' : count === 10 ? '🎳 STRIKE!' : `🎳 击倒 ${count} 瓶`
        const description = _gutter ? '球滚进沟里了，瞄准再试一次' : count === 10 ? '全中！' : `剩余 ${10 - count} 瓶 · 3 秒后自动摆好`

        this.game.notifications.show(
            /* html */`
                <div class="top"><div class="title">${title}</div></div>
                <div class="bottom"><div class="description">${description}</div></div>
            `, '', 3, null, 'moonBowlingScore'
        )

        bowling.resetAt = performance.now() + 3000
    }

    updateBowling(_delta)
    {
        const bowling = this.bowling

        if(bowling.charging)
        {
            bowling.power = Math.min(1, bowling.power + _delta * 0.8)

            // 蓄力条：左端固定，向右长
            bowling.powerFill.scale.x = Math.max(0.001, bowling.power)
            bowling.powerFill.position.x = - 0.6 + 0.6 * bowling.power

            // 瞄准线：从球的位置沿镜头方向往前铺
            const theta = THREE.MathUtils.clamp(this.game.view.spherical.theta, - 0.35, 0.35)
            const forward = new THREE.Vector3(- Math.sin(theta), 0, - Math.cos(theta))
            bowling.aimLine.position.set(bowling.laneX, bowling.laneTop + 0.03, bowling.startZ).addScaledVector(forward, 1.2)
            bowling.aimLine.rotation.y = Math.atan2(forward.x, forward.z)
        }

        if(bowling.resetAt && performance.now() > bowling.resetAt)
        {
            bowling.resetAt = 0
            bowling.rolling = false
            this.resetPins(true)
        }
    }

    resetPins(_animate)
    {
        const bowling = this.bowling

        for(const pin of bowling.pins)
        {
            pin.knocked = false

            if(_animate)
            {
                gsap.to(pin.group.rotation, { x: 0, z: 0, duration: 0.35, ease: 'power2.out', overwrite: true })
                gsap.to(pin.group.position, { x: pin.basePosition.x, z: pin.basePosition.z, duration: 0.35, ease: 'power2.out', overwrite: true })
            }
            else
            {
                pin.group.rotation.set(0, 0, 0)
                pin.group.position.copy(pin.basePosition)
            }
        }

        if(bowling.ball)
        {
            bowling.ball.position.set(bowling.laneX, bowling.laneTop + 0.16, bowling.startZ)
            bowling.ball.rotation.set(0, 0, 0)
        }
    }

    /* ------------------------------------------------------------------ */
    /* 工坊（DIY 饰品）                                                     */
    /* ------------------------------------------------------------------ */

    setWorkshop()
    {
        const floorY = LAYOUT.floorY
        const metal = this.material(COLORS.metal)
        const bench = this.material('#5a4a6e')

        this.workshop = { shape: 0, color: 0, emblem: 0, made: 0 }

        // 靠后墙的工作台
        this.addBox(bench, [ 5.4, 1.0, 0.9 ], [ - 3.4, floorY + 0.5, LAYOUT.backZ + 0.75 ], { collider: true })
        this.addBox(metal, [ 5.45, 0.06, 0.95 ], [ - 3.4, floorY + 1.03, LAYOUT.backZ + 0.75 ])

        // 三台机器的指示牌
        this.addSignAt('造型 SHAPE', 1.3, 0.34, COLORS.workshop, - 5.2, 1.6, LAYOUT.backZ + 1.25)
        this.addSignAt('颜色 COLOR', 1.3, 0.34, COLORS.workshop, - 3.6, 1.6, LAYOUT.backZ + 1.25)
        this.addSignAt('图案 EMBLEM', 1.4, 0.34, COLORS.workshop, - 2.0, 1.6, LAYOUT.backZ + 1.25)

        // 三个台座 + 灯
        for(const x of [ - 5.2, - 3.6, - 2.0 ])
        {
            this.addCylinder(metal, 0.18, 0.2, 0.08, [ x, floorY + 1.1, LAYOUT.backZ + 1.2 ])
            this.addBox(this.glow(COLORS.workshop, 1.7), [ 0.3, 0.02, 0.3 ], [ x, floorY + 1.15, LAYOUT.backZ + 1.2 ])
        }

        // 预览台：悬浮在工作台右上方的全息台，站在台前就能看到（不挡镜头）
        this.workshop.preview = new THREE.Group()
        this.workshop.preview.position.set(- 1.7, 2.05, LAYOUT.backZ + 1.2)
        this.workshop.preview.scale.setScalar(1.4)
        this.group.add(this.workshop.preview)

        this.workshop.previewBase = new THREE.Mesh(SHAPES[0].geometry(), this.material(ORNAMENT_COLORS[0].color))
        this.workshop.previewEmblem = new THREE.Mesh(EMBLEMS[0].geometry(), this.glow(ORNAMENT_COLORS[0].color, 1.8))
        this.workshop.previewEmblem.position.set(0, 0, 0.12)
        this.workshop.preview.add(this.workshop.previewBase, this.workshop.previewEmblem)

        // 架子（左侧墙）
        this.addBox(metal, [ 0.5, 0.08, 3.0 ], [ - 6.75, 1.55, - 8.3 ])
        this.addBox(metal, [ 0.5, 0.08, 3.0 ], [ - 6.75, 2.15, - 8.3 ])
        this.workshop.shelfItems = []
        this.workshop.shelfSlots = []

        for(let i = 0; i < 6; i++)
        {
            this.workshop.shelfSlots.push(new THREE.Vector3(- 6.75, 1.67, - 7.0 - i * 0.55))
        }

        // 作品牌
        this.workshop.countSign = this.addSignAt('作品 0 件', 1.8, 0.3, COLORS.workshop, - 6.74, 2.55, - 7.0)
        this.workshop.countSign.rotation.y = Math.PI * 0.5
    }

    cycleWorkshop(_type)
    {
        const workshop = this.workshop
        const lists = { shape: SHAPES, color: ORNAMENT_COLORS, emblem: EMBLEMS }
        workshop[_type] = ( workshop[_type] + 1 ) % lists[_type].length

        if(_type === 'shape')
        {
            this.workshop.previewBase.geometry.dispose()
            this.workshop.previewBase.geometry = SHAPES[workshop.shape].geometry()
        }
        else if(_type === 'color')
        {
            this.workshop.previewBase.material = this.material(ORNAMENT_COLORS[workshop.color].color)
            this.workshop.previewEmblem.material = this.glow(ORNAMENT_COLORS[workshop.color].color, 1.8)
        }
        else
        {
            this.workshop.previewEmblem.geometry.dispose()
            this.workshop.previewEmblem.geometry = EMBLEMS[workshop.emblem].geometry()
        }

        this.workshop.preview.scale.setScalar(1.2)
        gsap.to(this.workshop.preview.scale, { x: 1.4, y: 1.4, z: 1.4, duration: 0.35, ease: 'back.out(2.4)', overwrite: true })
    }

    craftOrnament()
    {
        const workshop = this.workshop
        const slotIndex = workshop.made % workshop.shelfSlots.length
        const slot = workshop.shelfSlots[slotIndex]

        const ornament = new THREE.Group()
        ornament.position.copy(slot)

        const base = new THREE.Mesh(SHAPES[workshop.shape].geometry(), this.material(ORNAMENT_COLORS[workshop.color].color))
        base.scale.setScalar(0.8)
        const emblem = new THREE.Mesh(EMBLEMS[workshop.emblem].geometry(), this.glow(ORNAMENT_COLORS[workshop.color].color, 1.8))
        emblem.position.set(0, 0, 0.1)
        emblem.scale.setScalar(0.8)
        ornament.add(base, emblem)
        this.group.add(ornament)

        if(workshop.shelfItems[slotIndex])
            this.group.remove(workshop.shelfItems[slotIndex])

        workshop.shelfItems[slotIndex] = ornament
        workshop.made++

        const name = `${SHAPES[workshop.shape].name} · ${ORNAMENT_COLORS[workshop.color].name} · ${EMBLEMS[workshop.emblem].name}`
        workshop.countSign?.userData.setText(`作品 ${workshop.made} 件`)

        this.game.notifications.show(
            /* html */`
                <div class="top"><div class="title">🎨 饰品完成</div></div>
                <div class="bottom"><div class="description">${name} · 已摆到架子上（共 ${workshop.made} 件）</div></div>
            `, '', 3, null, 'moonWorkshop'
        )

        gsap.fromTo(ornament.scale, { x: 0.1, y: 0.1, z: 0.1 }, { x: 1, y: 1, z: 1, duration: 0.45, ease: 'back.out(2)', overwrite: true })
    }

    /* ------------------------------------------------------------------ */
    /* 温室（种月球番茄）                                                   */
    /* ------------------------------------------------------------------ */

    setGreenhouse()
    {
        const floorY = LAYOUT.floorY
        const metal = this.material(COLORS.metal)
        const soil = this.material('#4a3a2c')

        this.greenhouse = { harvests: 0, planters: [] }

        const xs = [ 1.8, 3.6, 5.4 ]

        for(let i = 0; i < xs.length; i++)
        {
            const x = xs[i]
            const z = LAYOUT.backZ + 1.6

            this.addBox(metal, [ 1.2, 0.42, 1.2 ], [ x, floorY + 0.21, z ], { collider: true })
            this.addBox(soil, [ 1.0, 0.08, 1.0 ], [ x, floorY + 0.45, z ])

            const sprout = new THREE.Group()
            sprout.position.set(x, floorY + 0.48, z)
            this.group.add(sprout)

            const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.03, 0.4, 6), this.material('#4f9b4a'))
            stem.position.y = 0.2
            sprout.add(stem)

            for(const side of [ - 1, 1 ])
            {
                const leaf = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6), this.material('#5fe08a'))
                leaf.scale.set(1.4, 0.5, 1)
                leaf.position.set(side * 0.12, 0.32, 0)
                sprout.add(leaf)
            }

            const fruit = new THREE.Mesh(new THREE.SphereGeometry(0.09, 10, 8), this.material('#d8483c'))
            fruit.position.set(0, 0.44, 0)
            fruit.visible = false
            sprout.add(fruit)

            sprout.scale.setScalar(0.01)
            sprout.visible = false

            this.greenhouse.planters.push({ sprout, fruit, state: 0, startedAt: 0 })
        }

        // 水桶
        this.addCylinder(this.material('#3f6fa8'), 0.28, 0.28, 0.6, [ 4.6, floorY + 0.3, - 7.1 ], 12)

        this.addSignAt('温室 · 月球番茄', 3.0, 0.5, COLORS.greenhouse, 3.6, 2.4, LAYOUT.backZ + 0.22)

        this.greenhouse.countSign = this.addSignAt('已收获 0', 1.8, 0.3, COLORS.greenhouse, 6.82, 2.2, - 8.0)
        this.greenhouse.countSign.rotation.y = - Math.PI * 0.5
    }

    interactPlanter(_index)
    {
        const planter = this.greenhouse.planters[_index]

        if(!planter)
            return

        if(planter.state === 0)
        {
            planter.state = 1
            planter.sprout.visible = true
            planter.sprout.scale.setScalar(0.08)
            this.game.notifications.show(
                /* html */`<div class="top"><div class="title">🌱 种下了</div></div><div class="bottom"><div class="description">再按 E 浇水</div></div>`,
                '', 2, null, 'moonGreenhouse'
            )
        }
        else if(planter.state === 1)
        {
            planter.state = 2
            planter.startedAt = performance.now()
            gsap.to(planter.sprout.scale, { x: 1, y: 1, z: 1, duration: 1.2, ease: 'power2.out', overwrite: true })
            this.game.notifications.show(
                /* html */`<div class="top"><div class="title">💧 浇好水了</div></div><div class="bottom"><div class="description">月球番茄正在长大（约 12 秒）</div></div>`,
                '', 2.5, null, 'moonGreenhouse'
            )
        }
        else if(planter.state === 3)
        {
            planter.state = 0
            planter.sprout.visible = false
            planter.sprout.scale.setScalar(0.01)
            planter.fruit.visible = false
            this.greenhouse.harvests++
            this.greenhouse.countSign?.userData.setText(`已收获 ${this.greenhouse.harvests}`)
            this.game.notifications.show(
                /* html */`<div class="top"><div class="title">🍅 收获月球番茄</div></div><div class="bottom"><div class="description">累计 ${this.greenhouse.harvests} 个 · 再种一株</div></div>`,
                '', 2.5, null, 'moonGreenhouse'
            )
        }
        else
        {
            this.game.notifications.show(
                /* html */`<div class="top"><div class="title">🌱 还在生长</div></div><div class="bottom"><div class="description">再等等，成熟后按 E 收获</div></div>`,
                '', 2, null, 'moonGreenhouse'
            )
        }
    }

    updateGreenhouse()
    {
        for(const planter of this.greenhouse.planters)
        {
            if(planter.state !== 2)
                continue

            if(performance.now() - planter.startedAt > 12000)
            {
                planter.state = 3
                planter.fruit.visible = true
                gsap.fromTo(planter.fruit.scale, { x: 0.1, y: 0.1, z: 0.1 }, { x: 1, y: 1, z: 1, duration: 0.5, ease: 'back.out(2)' })
            }
        }
    }

    /* ------------------------------------------------------------------ */
    /* 碰撞                                                                */
    /* ------------------------------------------------------------------ */

    setPhysics()
    {
        this.game.physics.getPhysical({
            type: 'fixed',
            position: { x: this.origin.x, y: 0, z: this.origin.z },
            colliders: this.colliders,
        })
    }

    /* ------------------------------------------------------------------ */
    /* 互动点                                                              */
    /* ------------------------------------------------------------------ */

    setInteractions()
    {
        const base = this.origin
        const toWorld = (x, y, z) => new THREE.Vector3(base.x + x, y, base.z + z)
        const createPoint = (x, y, z, text, callback, align = InteractivePoints.ALIGN_LEFT, radius = 2.2) =>
        {
            const item = this.game.interactivePoints.create(
                toWorld(x, y, z),
                text,
                align,
                InteractivePoints.STATE_CONCEALED,
                callback,
                () => this.game.inputs.interactiveButtons.addItems([ 'interact' ]),
                () => this.game.inputs.interactiveButtons.removeItems([ 'interact' ]),
                () => this.game.inputs.interactiveButtons.removeItems([ 'interact' ]),
            )

            item.triggerRadius = radius
            item.group.scale.setScalar(0.3)

            return item
        }

        // 食堂（四个台子挨得近，触发半径收小，站哪台就按哪台）
        createPoint(- 4.95, 2.15, 0.35, '面包 · BUN', () => this.cycleIngredient('bun'), InteractivePoints.ALIGN_LEFT, 1.0)
        createPoint(- 4.95, 2.15, - 0.95, '肉饼 · PATTY', () => this.cycleIngredient('patty'), InteractivePoints.ALIGN_LEFT, 1.0)
        createPoint(- 4.95, 2.15, - 2.25, '配料 · TOPPING', () => this.cycleIngredient('topping'), InteractivePoints.ALIGN_LEFT, 1.0)
        createPoint(- 4.95, 2.15, - 3.55, '出餐 · SERVE', () => this.serveBurger(), InteractivePoints.ALIGN_LEFT, 1.2)

        // 游戏室（牌子挂在球道左侧低位，不挡球道）
        createPoint(1.95, 1.25, - 2.9, '保龄球 · BOWL', () => this.startBowling(), InteractivePoints.ALIGN_RIGHT, 1.9)

        // 工坊
        createPoint(- 5.2, 2.2, LAYOUT.backZ + 1.75, '造型 · SHAPE', () => this.cycleWorkshop('shape'), InteractivePoints.ALIGN_LEFT, 1.0)
        createPoint(- 3.6, 2.2, LAYOUT.backZ + 1.75, '颜色 · COLOR', () => this.cycleWorkshop('color'), InteractivePoints.ALIGN_LEFT, 1.0)
        createPoint(- 2.0, 2.2, LAYOUT.backZ + 1.75, '图案 · EMBLEM', () => this.cycleWorkshop('emblem'), InteractivePoints.ALIGN_LEFT, 1.0)
        createPoint(- 0.9, 2.3, LAYOUT.backZ + 1.75, '制作 · CRAFT', () => this.craftOrnament(), InteractivePoints.ALIGN_LEFT, 1.0)

        // 温室
        for(let i = 0; i < 3; i++)
        {
            createPoint([ 1.8, 3.6, 5.4 ][i], 2.15, LAYOUT.backZ + 2.4, `番茄 ${i + 1} · PLANT`, () => this.interactPlanter(i), InteractivePoints.ALIGN_LEFT, 1.0)
        }

        // E 松手 = 投球
        this.game.inputs.events.on('interact', (action) =>
        {
            if(!action.active)
                this.releaseBowling()
        })
    }

    /* ------------------------------------------------------------------ */
    /* 每帧                                                                */
    /* ------------------------------------------------------------------ */

    update()
    {
        const character = this.game.character
        const active = !!character?.active
        const position = character?.position

        let indoors = false

        if(active && position)
        {
            const x = position.x - this.origin.x
            const z = position.z - this.origin.z
            const inside = x > LAYOUT.leftX && x < LAYOUT.rightX && z > LAYOUT.backZ && z < LAYOUT.frontZ
            const inPorch = Math.abs(x) < LAYOUT.porchHalfWidth + 0.6 && z >= LAYOUT.frontZ && z < LAYOUT.frontZ + LAYOUT.porchDepth + 0.4
            const approaching = Math.abs(x) < 3.4 && z >= LAYOUT.frontZ + LAYOUT.porchDepth && z < LAYOUT.frontZ + LAYOUT.porchDepth + 2.2

            indoors = inside || inPorch || approaching
        }

        this.indoors = indoors
        this.game.view.setIndoor(indoors)

        // 舱室里没有窗：提亮阴影色，人物不会变成纯黑剪影
        const lightingOverride = this.game.lighting?.override

        if(lightingOverride?.shadow)
            lightingOverride.shadow.copy(indoors ? INDOOR_SHADOW : MOON_SHADOW)

        // 外壳淡出（剖视）：模型是异步加载的，uniform 可能晚一步才出现
        const target = indoors ? 0 : 1

        if(!this.shellFadeUniform && this.moon.coreFade)
            this.shellFadeUniform = this.moon.coreFade

        if(this.shellFadeUniform)
        {
            this.shellFade += ( target - this.shellFade ) * Math.min(1, this.game.ticker.deltaScaled * 9)

            if(Math.abs(this.shellFade - target) < 0.01)
                this.shellFade = target

            this.shellFadeUniform.value = this.shellFade

            if(this.moon.base)
                this.moon.base.visible = this.shellFade > 0.02
        }

        // 镜头贴脸 / 看球 / 第一人称时藏人物
        if(active && character.object3D)
        {
            const tooClose = indoors && ( this.game.view.cameraDistance ?? 99 ) < 1.4
            const watchingBall = indoors && this.bowling.rolling
            const firstPerson = this.game.view.firstPerson?.active
            character.object3D.visible = ! tooClose && ! watchingBall && ! firstPerson
        }

        this.updateBowling(this.game.ticker.deltaScaled)
        this.updateGreenhouse()
    }
}
