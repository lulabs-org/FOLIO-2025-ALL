import normalizeWheel from 'normalize-wheel'
import { Events } from '../Events.js'

export class Wheel
{
    constructor()
    {
        this.events = new Events()

        addEventListener('wheel', (_event) =>
        {
            // 滚轮落在「可滚动的 UI 区域」（聊天记录、面板列表等）时，
            // 只让该区域自己滚动，不触发视角缩放（Wheel.roll → View.zoom）
            if(_event.target instanceof Element && this.isInsideScrollable(_event.target))
                return

            const normalized = normalizeWheel(_event)

            this.events.trigger('roll', [ _event.shiftKey ? normalized.spinX : normalized.spinY ])
        }, { passive: true })
    }

    /**
     * 判断元素自身或某个祖先是否为「可滚动」容器：
     * overflow 允许滚动，且内容确实溢出。命中即说明滚轮意图是滚动该容器。
     */
    isInsideScrollable(_element)
    {
        let element = _element

        while(element && element !== document.body && element !== document.documentElement)
        {
            const styles = getComputedStyle(element)
            const scrollsY = /(auto|scroll)/.test(styles.overflowY) && element.scrollHeight > element.clientHeight
            const scrollsX = /(auto|scroll)/.test(styles.overflowX) && element.scrollWidth > element.clientWidth

            if(scrollsY || scrollsX)
                return true

            element = element.parentElement
        }

        return false
    }
}
