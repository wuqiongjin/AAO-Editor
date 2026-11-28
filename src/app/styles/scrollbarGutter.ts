/** 面板右 padding 的既有宽度（票 262）：补偿不能超过它，否则网格会顶出胶囊、带出横向滚动条。 */
const MAX_GUTTER_PX = 10

/** 探针量到的经典滚动条宽度 → 需要补偿的像素数；overlay / 不支持 / 异常值一律 0。 */
export function resolveScrollbarGutter(
  offsetWidth: number,
  clientWidth: number,
  supportsGutter: boolean,
): number {
  if (!supportsGutter) return 0
  const width = offsetWidth - clientWidth
  if (!Number.isFinite(width) || width <= 0) return 0
  return Math.min(width, MAX_GUTTER_PX)
}

/**
 * React 渲染前一次性安装滚动条补偿门控（票 262）：
 * 经典滚动条下让 `<html>` 带 class 与实测宽度，CSS 再把槽推入面板 padding；
 * overlay / 旧 Safari 不加 class，保持原行为。全程不在组件渲染路径里读布局。
 */
export function installClassicScrollbarGutter(): void {
  if (typeof document === 'undefined' || !document.body) return
  const supportsGutter = typeof CSS !== 'undefined' && CSS.supports('scrollbar-gutter', 'stable')

  const probe = document.createElement('div')
  probe.style.position = 'absolute'
  probe.style.left = '-9999px'
  probe.style.top = '0'
  probe.style.width = '100px'
  probe.style.height = '100px'
  probe.style.overflow = 'scroll'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  document.body.appendChild(probe)
  const gutter = resolveScrollbarGutter(probe.offsetWidth, probe.clientWidth, supportsGutter)
  probe.remove()

  if (gutter <= 0) return
  document.documentElement.classList.add('has-classic-scrollbar')
  document.documentElement.style.setProperty('--ccp-scrollbar-gutter', `${gutter}px`)
}
