// 票 288：全站不再使用原生 `<select>`。
//
// 病因（票面）：「弹层归 OS」——`<option>` 弹层不受 CSS 管（Windows 上是白底系统菜单、
// 无主题 hover、不可限高、最长选项撑宽触发框、暗色下与 app 浮层不是一套色），箭头也是 OS 画的。
// 15 处 2–6 项的小列表统一换成 `src/ui/Select`（A 方案：盒式触发 + 紧凑菜单浮层）；
// 115 项的乐队筛选走 `ui/SearchPicker`，同样不是原生件。
//
// 局部票据里原本各写一份「本文件不许出现 <select」；票 288 起收成这一条全树扫描。
// 扫描 `.tsx` 即可：原生 select 只能出现在 JSX 里，`.ts` 里的 `document.createElement('select')`
// 若将来出现，另由评审把关（本仓没有这种写法）。
import { describe, expect, it } from 'vitest';
import { readStripped, sourceFiles } from '@/tests/support/source';

const TSX_FILES = sourceFiles('src', /\.tsx$/);

describe('票 288 · 原生下拉退役', () => {
  it('src/**/*.tsx 不得出现 <select>（注释已剥离，示例代码不算）', () => {
    const offenders = TSX_FILES.filter((file) => /<select\b/.test(readStripped(file)));
    expect(offenders).toEqual([]);
  });

  it('唯一实现是 ui/Select：combobox 触发 + portal 的 listbox', () => {
    const source = readStripped('src/ui/Select.tsx');
    expect(source).toMatch(/role="combobox"/);
    expect(source).toMatch(/role="listbox"/);
    expect(source).toMatch(/<Popover/);
    // 浮层挂 `data-popover-layer`（宿主面板的 useDismissOnOutside 豁免它）——在 Popover 里
    expect(readStripped('src/ui/Popover.tsx')).toMatch(/data-popover-layer/);
  });

  it('死样式不再留：`.select-control` / `.pb-sort select` / `.dialog-field select` / `.skin-item select`', () => {
    for (const file of [
      'src/layouts/AppShell.css',
      'src/pages/projects/ProjectsPage.css',
      'src/ui/ui.css',
      'src/pages/workspace/WorkspaceDisplayPanel.css',
      'src/pages/preview/PreviewPage.css',
    ]) {
      expect(readStripped(file), file).not.toMatch(/\.select-control/);
      expect(readStripped(file), file).not.toMatch(/\.pb-sort select/);
      expect(readStripped(file), file).not.toMatch(/\.dialog-field select/);
      expect(readStripped(file), file).not.toMatch(/\.skin-item select/);
    }
  });
});
