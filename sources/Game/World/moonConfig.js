/**
 * 月球关卡参数（单一事实来源）
 *
 * 月球与地球共用同一个 THREE.Scene 与同一个 Rapier 物理世界，
 * 只是把整块地形挪到 x = 9000 的位置——两边碰撞体不重叠，雾/光照/材质全部复用现成的。
 *
 * 月面上只允许有：灰色陨石坑地面、月球基地、火箭与它的发射台（外加登月时降落的那枚火箭）。
 * 所以这里没有任何水/树/草的参数。
 */

const ORIGIN_X = 9000
const ORIGIN_Z = 0

export const MOON_CONFIG = {
    // 月球整块的落点（世界坐标）。改这里就等于把整个月球搬走
    origin: { x: ORIGIN_X, z: ORIGIN_Z },

    terrain: {
        size: 420,          // 地形边长（米）
        subdivisions: 210,  // 每边格数：顶点 211×211，跟物理 heightfield 完全对齐
        seed: 'folio-moon',

        // 陨石坑：半径、深度、坑沿高度都按半径比例算，大小坑混着来才像月面
        craterCount: 56,
        craterRadius: { min: 3.5, max: 20 },
        craterDepthRatio: { min: 0.16, max: 0.30 },
        craterRimRatio: 0.22,

        // 坑与坑之间的大起伏，压低一点，别让车开着像越野
        undulation: 1.1,

        // 灰色系：坑底偏暗、坑沿偏亮
        colors: { base: '#9a9a9a', low: '#6c6c6c', high: '#c4c4c4' },
    },

    // 这些圆形区域内完全压平（基地/发射台/降落点不能长陨石坑），陨石坑与起伏都不进来
    flatZones: [
        { x: 0, z: 0, radius: 30 },       // 月球基地（含门口空地）
        { x: -38, z: 22, radius: 20 },    // 月球发射台
        { x: -26, z: 16, radius: 16 },    // 从地球来的火箭降落点
    ],

    // 月球基地：一座可以开车进去的大圆顶机库，DeepTutor 指挥基地模型放在里面当核心
    base: {
        position: { x: 0, z: 0 },

        // 机库本体：半径 18 米、墙高 7 米、穹顶再高约 11 米，门洞朝降落点
        hangar: {
            radius: 18,
            wallHeight: 7,
            domeHeightRatio: 0.62,  // 穹顶压扁一点，像机库而不是气球
            doorHalfAngle: 0.32,    // 门洞半张角（弧度）→ 门口约 11 米宽
            wallSegments: 24,       // 墙体碰撞按这个数量切成小方块
            wallThickness: 0.8,
            color: '#8c959b',       // 外壳（月球白光很亮，反照率压到 0.55 左右才不会过曝）
            wallColor: '#7f888e',   // 弧形墙（比穹顶略深，分出上下两段）
            skirtColor: '#4e565a',  // 底部裙边
            innerColor: '#6b7378',  // 门框/肋条
            floorColor: '#6f767b',  // 室内地面
            glowColor: '#57e8ff',   // 灯带
        },

        // 机库里那座指挥基地（DeepTutor）模型
        core: { scale: 14, rotationY: 0, offset: { x: 0, z: -3 } },
    },

    // 月球发射台：和地球完全同一套塔台/平台/火箭模型，摆放参数直接沿用
    pad: {
        position: { x: ORIGIN_X - 38, z: ORIGIN_Z + 22 },
        rotationY: Math.PI * 0.5,
        baseY: 0,
        tower: { scale: 24 },
        rocket: { scale: 0.325, position: { x: 0, z: 1.7 }, offsetY: 4.5 },
    },

    // 从地球飞来的火箭降落在基地门口外（离基地中心约 30 米，不会和机库墙穿插）
    landing: { position: { x: -26, z: 16 } },

    // 落地后玩家（车）站在火箭旁边的位置
    playerOffset: { x: 12, z: 10 },

    travel: {
        holdDuration: 1.4,       // 点火后原地憋一会儿
        ascentDuration: 6.4,     // 升空时间
        ascentHeight: 180,       // 升空高度（到顶后开始淡出）
        fadeDuration: 0.9,       // 黑场淡入/淡出
        descentHeight: 140,      // 到月球后从多高开始下降
        descentDuration: 7.2,    // 降落时间
        settleDuration: 1.6,     // 落地后镜头缓一下再交还控制
        respawnDelay: 180 * 1000, // 现实中 3 分钟刷新一枚新火箭
    },
}
