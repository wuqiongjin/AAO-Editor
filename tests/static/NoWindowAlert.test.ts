// issue 17：全站的轻提示一律走 ui/Toast（showToast），不许再用原生 window.alert ——
// 与 issue 13 的「原生 window.confirm 清零」是同一把闸，只是换了个键（confirm 也一并守着）。
// 扫的是**代码**（注释不算）：票与组件注释里都会提到这些词，注释里的示例不该误伤。
// 确有必要的例外必须写进 17 票的 Comments，不许在这里加白名单糊过去。
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readStripped, repoRoot } from '@/tests/support/source';

/** src/ 下全部 .ts/.tsx（相对仓库根的路径） */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) {
      out.push(...sourceFiles(abs));
    } else if (/\.tsx?$/.test(entry)) {
      out.push(relative(repoRoot, abs).split('\\').join('/'));
    }
  }
  return out;
}

const files = sourceFiles(join(repoRoot, 'src'));

/**
 * 原生弹窗三兄弟。前面那个排除类把 `foo.confirm(` / `myAlert(` 这类同名方法放过，
 * 但 `window.alert(` 仍由中间的 `window.` 分支命中。
 */
const NATIVE_DIALOG = /(?:^|[^\w.$])(?:window\s*\.\s*)?(alert|confirm|prompt)\s*\(/;

const offenders = files.filter((rel) => NATIVE_DIALOG.test(readStripped(rel)));

const toast = readStripped('src/ui/Toast.tsx');
const uiCss = readStripped('src/ui/ui.css');
const codeModal = readStripped('src/chart/components/code-editor/ChartCodeEditorModal.tsx');
const projectsPage = readStripped('src/pages/projects/ProjectsPage.tsx');
// 已上传谱面徽标只读的拦截随小件下沉到 ProjectBits（原在 ProjectsPage 内）
const projectBits = readStripped('src/pages/projects/components/ProjectBits.tsx');
const chartSwitcher = readStripped('src/pages/workspace/ChartSwitcher.tsx');
// 发布（票 11）的成功 / 记账失败提示随编排住在页面目录的 hook 里
const publishEntry = readStripped('src/pages/projects/usePublishEntry.ts');
// 官方 / 社区两支导入的降级 / 缺封面警告随编排住在页面目录的 hook 里（票 69 抽 500 行纪律）
const importEntry = readStripped('src/pages/projects/useProjectImports.ts');
const shell = readStripped('src/layouts/AppShell.tsx');

/** 一个文件里 showToast 的接线数量（数出调用点，防止哪天又被换回原生） */
const toastCalls = (src: string) => src.match(/showToast\(/g)?.length ?? 0;

describe('issue 17 · 原生提示弹窗清零', () => {
  it('src/** 内没有一处代码调用 alert / confirm / prompt', () => {
    expect(offenders).toEqual([]);
  });

  it('总闸自己没扫空（免得路径一改就静默放行）', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('谱面代码弹窗的 9 处提示全接了 showToast', () => {
    // 应用成功（完整视图 commitApply / 对象视图·issue 227 / 同位BPM组视图·issue 264）/ 应用失败 /
    // 校验不过（两条）/ 复制成功 / 复制失败 / 另存失败
    // （issue 62 修正后编辑器不再有 BPM 阻断提示：缺 BPM 自动补默认 120@0）
    expect(toastCalls(codeModal)).toBe(9);
    expect(codeModal).toMatch(/showToast\(t\('chartCode\.applyOk'\), 'success'\)/);
  });

  it('工程页（删最后一张 / 待确认拦删 / 新增被拒 / 官方导入降级警告·票 26 / 社区导入缺封面警告·票 09 / 已上传徽标只读）与工作台切换器一处同样接了 showToast', () => {
    // 页面三处：删最后一张、待确认拦删工程（票 58）、新增谱面被拒；
    // 导入的两处警告（官方降级 / 缺封面·票 26、社区缺封面·票 09）随编排住在 useProjectImports；
    // 页内小件一处：已上传徽标只读
    expect(toastCalls(projectsPage)).toBe(3);
    expect(toastCalls(importEntry)).toBe(2);
    expect(toastCalls(projectBits)).toBe(1);
    expect(toastCalls(chartSwitcher)).toBe(1);
    expect(importEntry).toMatch(/projects\.official\.warn\.chartFallback/);
    expect(importEntry).toMatch(/projects\.community\.warn\.coverMissing/);
    // 「不能删最后一张」与待确认拦删都是拦住动作，不是出错 —— 走 warn 不走 danger
    expect(projectsPage).toMatch(/showToast\(t\(result\.reason === 'pending' \? 'projects\.publish\.recovery\.pending' : 'projects\.deleteLastChart'\), 'warn'\)/);
    expect(projectsPage).toMatch(/showToast\(t\('projects\.publish\.recovery\.pending'\), 'warn'\)/);
    // 已上传谱面的难度/等级徽标点击（issue 19 #2）：只读拦截同样走 warn，文案复用既有键
    expect(projectBits).toMatch(/showToast\(t\('projects\.uploadedReadonly'\), 'warn'\)/);
  });

  it('票 11 / 51 / 58 · 发布、更新与补记的提示都接了 showToast，且随编排住进页面目录的 hook', () => {
    // 四处调用点：发布（成功 / 记账失败）+ 更新（成功 / 本机写入失败）+ 补记成功 + 标签差异
    expect(toastCalls(publishEntry)).toBe(4);
    expect(publishEntry).toMatch(/t\('projects\.publish\.done', \{ id: outcome\.postId \}\)/);
    expect(publishEntry).toMatch(/t\('projects\.publish\.done', \{ id: foundId \}\)/);
    expect(publishEntry).toMatch(/t\('projects\.publish\.err\.record'\)/);
    expect(publishEntry).toMatch(/t\('projects\.publish\.updated'\)/);
    expect(publishEntry).toMatch(/t\('projects\.publish\.tagsDiffer'\)/);
    expect(publishEntry).toMatch(/'success' : 'warn'/);
  });

  it('宿主在 App 根挂了恰好一次（挂零处 = 提示发出去没人接；须在崩溃壳外）', () => {
    const app = readStripped('src/App.tsx');
    expect(app.match(/<ToastHost\s*\/>/g)).toHaveLength(1);
    expect(shell).not.toMatch(/<ToastHost\s*\/>/);
  });

  it('提示条层高在弹窗之上（代码弹窗里的提示要压在它自己头上）', () => {
    expect(uiCss).toMatch(/\.toast\s*\{[^}]*z-index:\s*calc\(var\(--z-modal\)/);
    expect(toast).toMatch(/createPortal\(/);
  });
});
