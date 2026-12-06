export interface LayoutRenderFlags {
  hoverActive: boolean;
  selectionBoxActive: boolean;
  penActive: boolean;
  slideBufferActive: boolean;
  curveDraftActive: boolean;
  hasSelection: boolean;
}

export interface LayoutRenderSnapshot {
  visualDeps: readonly unknown[];
  armedTool: string | null;
  curveConfig: unknown;
  flags: LayoutRenderFlags;
}

/**
 * 局部 Chrome 状态（armedTool / curveConfig）变化时判断是否真正影响画布像素（issue 260 / 286 #4）：
 * 当所有其它视觉输入均未变、且无悬停预览/进行中手势/草稿/删除态选区变色时，跳过同步 renderCanvas()。
 */
export function shouldRenderCanvasOnLayoutChange(
  ref: { current: LayoutRenderSnapshot | null },
  next: LayoutRenderSnapshot,
): boolean {
  const prev = ref.current;
  if (!prev || prev.visualDeps.some((dep, i) => !Object.is(dep, next.visualDeps[i]))) {
    ref.current = next;
    return true;
  }
  const { flags } = next;
  const toolChanged = prev.armedTool !== next.armedTool;
  const curveChanged = prev.curveConfig !== next.curveConfig;
  const deleteColorDiff = (prev.armedTool === 'delete' || next.armedTool === 'delete') && flags.hasSelection;
  const hasInteractivePreview =
    flags.hoverActive ||
    flags.selectionBoxActive ||
    flags.penActive ||
    flags.slideBufferActive ||
    flags.curveDraftActive;
  const needsToolPaint = toolChanged && (hasInteractivePreview || deleteColorDiff);
  const needsCurvePaint = curveChanged && (
    flags.curveDraftActive
    || (next.armedTool === 'curve' && (
      flags.penActive
      || (flags.hoverActive && flags.hasSelection)
      || flags.selectionBoxActive
    ))
  );
  ref.current = next;
  return needsToolPaint || needsCurvePaint;
}
