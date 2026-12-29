/**
 * 「划地盘」植被清除矩形（数据源 territory.json 里 clear:true 的领地）
 *
 * 矩形内的树/灌木/花/草一律清除（地板领地「压草、去树」用）。
 * promise 全局缓存：Grass/Trees/Bushes/Flowers 多个消费方只 fetch 一次；
 * 无 clear 配置时返回空数组，各消费方行为与从前完全一致。
 *
 * 注意：消费方裁剪实例时必须保持 seedrandom 的 rng 调用顺序不变
 * （照旧消费随机数、仅丢弃矩形内的输出），否则全岛其余植被布局会整体漂移。
 */
let promise = null

export function getClearRects()
{
    if(!promise)
    {
        promise = fetch('territory/territory.json?cb=1')
            .then((response) => response.ok ? response.json() : null)
            .catch(() => null)
            .then((description) => (description?.territories ?? [])
                .filter((territory) => territory.clear && territory.rect)
                .map((territory) => territory.rect))
    }

    return promise
}

export function inAnyRect(_x, _z, _rects)
{
    return _rects.some((rect) => _x >= rect.minX && _x <= rect.maxX && _z >= rect.minZ && _z <= rect.maxZ)
}
