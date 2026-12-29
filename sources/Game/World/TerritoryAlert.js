import { Game } from '../Game.js'

/**
 * 「划地盘」规则 3：你一旦进入别人的地盘，消息通知给主人（联机 + 邮箱 + 下次进入游戏账号通知）
 * 见 docs/划地盘.md 规则 3 与「2026-11-26：规则 3 落地」一节。
 *
 * - 检测源：static/territory/territory.json 的 registry（地盘登记册，与 docs 登记册同步，只列已落地地盘）
 * - 身份：VITE_PLAYER_NAME（退而取 localStorage 的 playerName），用于判定「自己的地盘」与接收指向自己的通知
 * - 三条通道（适配层，服务缺失时各自降级、互不拖累）：
 *   - 联机：联机服务已连接（VITE_SERVER_URL）时广播 territory-alert 消息；收到指向自己的消息弹游戏内通知
 *   - 邮箱：把进入事件 POST 到 VITE_TERRITORY_ALERT_URL；未配置自动跳过，留待日后邮件服务接入
 *   - 账号：写入 localStorage 的 territoryAlerts 待收队列；主人下次进游戏（同浏览器）开局弹通知
 */
export class TerritoryAlert
{
    constructor()
    {
        this.game = Game.getInstance()

        this.name = import.meta.env.VITE_PLAYER_NAME || localStorage.getItem('playerName') || ''
        this.mailUrl = import.meta.env.VITE_TERRITORY_ALERT_URL || ''

        this.registry = []
        this.inside = new Map()
        this.ready = false

        this.loadRegistry()
        this.flushPending()

        this.game.server.events.on('message', ([ data ]) => this.onRemote(data))
        this.game.ticker.events.on('tick', () =>
        {
            this.update()
        })
    }

    async loadRegistry()
    {
        try
        {
            const response = await fetch('territory/territory.json?cb=1')
            if(!response.ok)
                return

            const description = await response.json()
            this.registry = (description.registry ?? []).filter((entry) => entry && entry.name && entry.rect)
        }
        catch(error)
        {
            // 尚未配置地盘登记册，静默跳过
        }
    }

    update()
    {
        if(!this.registry.length)
            return

        const position = this.game.player.position

        for(const entry of this.registry)
        {
            const rect = entry.rect
            const inside = position.x >= rect.minX && position.x <= rect.maxX && position.z >= rect.minZ && position.z <= rect.maxZ

            // 只在「外 → 内」的跨越时上报；首帧只记状态不上报（出生点可能本就在自己地盘内）
            if(this.ready && inside && this.inside.get(entry.name) !== true)
                this.alertEnter(entry.name, position)

            this.inside.set(entry.name, inside)
        }

        this.ready = true
    }

    alertEnter(ownerName, position)
    {
        // 进自己的地盘：只弹回自家提示，不发任何通知
        if(ownerName === this.name)
        {
            this.game.notifications.show(
                /* html */`
                    <div class="top">
                        <div class="title">回到自己的地盘 · ${ownerName}</div>
                    </div>
                `,
                'territory-alert',
                4,
                null,
                `territory-home-${ownerName}`
            )
            return
        }

        const from = this.fromName()
        const at = Date.now()

        // 给进入者的回执：主人会经哪些通道收到通知
        this.game.notifications.show(
            /* html */`
                <div class="top">
                    <div class="title">进入 ${ownerName} 的地盘</div>
                </div>
                <div class="bottom">
                    <div class="description">已通知主人：联机消息 + 邮箱 + 下次进游戏账号</div>
                </div>
            `,
            'territory-alert',
            6,
            null,
            `territory-enter-${ownerName}`
        )

        // 通道 1 联机：经联机服务转发（服务未配置时自动跳过）
        if(this.game.server.connected)
            this.game.server.send({ type: 'territory-alert', to: ownerName, from: from, territory: ownerName, at: at })

        // 通道 2 邮箱：POST 到配置端点（未配置自动跳过；失败不阻塞游戏）
        if(this.mailUrl)
        {
            fetch(this.mailUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ to: ownerName, from: from, territory: ownerName, at: at, x: position?.x, z: position?.z })
            }).catch(() => {})
        }

        // 通道 3 账号：写待收队列，主人下次进游戏开局弹通知（无账号服务的同浏览器降级）
        this.pushPending({ to: ownerName, from: from, at: at })
    }

    onRemote(data)
    {
        if(!data || data.type !== 'territory-alert' || !this.name || data.to !== this.name)
            return

        this.game.notifications.show(
            /* html */`
                <div class="top">
                    <div class="title">📮 ${data.from} 进入了你的地盘</div>
                </div>
                <div class="bottom">
                    <div class="description">${data.territory ?? ''} · ${new Date(data.at ?? Date.now()).toLocaleString()}</div>
                </div>
            `,
            'territory-alert',
            8
        )
    }

    // 开局清收待收队列里指向自己的通知（「下次进入游戏的时候，自己的游戏账号通知」）
    flushPending()
    {
        if(!this.name)
            return

        const queue = this.readPending()
        const mine = queue.filter((item) => item.to === this.name)
        if(!mine.length)
            return

        localStorage.setItem('territoryAlerts', JSON.stringify(queue.filter((item) => item.to !== this.name)))

        const latest = mine[mine.length - 1]
        const html = /* html */`
            <div class="top">
                <div class="title">📮 地盘通知 ×${mine.length}</div>
            </div>
            <div class="bottom">
                <div class="description">${latest.from} 进入过你的地盘（${new Date(latest.at).toLocaleString()}）${mine.length > 1 ? `等 ${mine.length} 条` : ''}</div>
            </div>
        `

        // 避开开场 intro，稍等再弹
        this.game.ticker.wait(6, () =>
        {
            this.game.notifications.show(html, 'territory-alert', 8)
        })
    }

    readPending()
    {
        try
        {
            const queue = JSON.parse(localStorage.getItem('territoryAlerts') ?? '[]')
            return Array.isArray(queue) ? queue : []
        }
        catch(error)
        {
            return []
        }
    }

    pushPending(item)
    {
        const queue = this.readPending()
        queue.push(item)

        // 只留最近 50 条，防无限增长
        while(queue.length > 50)
            queue.shift()

        localStorage.setItem('territoryAlerts', JSON.stringify(queue))
    }

    fromName()
    {
        return this.name || `匿名玩家·${this.game.server.uuid.slice(0, 4)}`
    }
}
