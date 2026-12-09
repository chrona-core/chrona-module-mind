import { loadWorkspaceHost } from './test-support/load-workspace-host';
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { FixtureContext as MindContext } from './test-support/workspace-host';

const window = new Window({ url: 'http://localhost/mind-ui-test' });
const previous = new Map<string, PropertyDescriptor | undefined>();
let mount: typeof import('./test-support/workspace-host').default;
let lifecycle: ReturnType<typeof mount> | undefined;
let container: HTMLElement;
const logs: string[] = [];
const originalError = console.error;
const wireValue = (value: unknown) => JSON.parse(JSON.stringify(value));
const settings = { revision: 3, enabled: true, learningEnabled: true, notifyEnabled: false, autoSubmit: false, timezone: 'UTC', quietStart: '22:00', quietEnd: '08:00', restoreBlocked: false };
const pursuit = { id: 'p-1', revision: 4, goal: '整理研究资料', status: 'active', paused: false, scope: { projectId: 'research' }, evidenceRefs: [], artifactRefs: [], nextStep: '核对来源' };
const overview = (items: unknown[] = []) => ({ visibilityRevision: 7, items, settings });
async function wait(condition: () => boolean, reason = 'DOM condition') {
  for (let i = 0; i < 240; i++) { if (condition()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw Error(`Timeout: ${reason}; visible=${container?.textContent}`);
}
const visible = () => container.textContent ?? '';
const buttons = () => Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
const button = (name: string) => {
  const value = buttons().find(b => b.textContent?.trim().replace(/\s*\(\d+\)$/, '') === name || b.getAttribute('aria-label') === name || b.querySelector('.ui-item-title')?.textContent?.trim() === name);
  if (!value) throw Error('Missing button: ' + name);
  return value;
};
async function selectStatusFilter(label: string) {
  await wait(() => !!container.querySelector('.mind-panel-toolbar [role=combobox]'), 'status filter combobox');
  const trigger = container.querySelector<HTMLElement>('.mind-panel-toolbar [role=combobox]')!;
  trigger.click();
  await wait(() => Array.from(window.document.querySelectorAll<HTMLElement>('[role=option]')).some(el => el.textContent?.trim() === label));
  const option = Array.from(window.document.querySelectorAll<HTMLElement>('[role=option]')).find(el => el.textContent?.trim() === label)!;
  option.click();
  await new Promise(resolve => setTimeout(resolve, 8));
}
async function click(name: string) { button(name).click(); await new Promise(resolve => setTimeout(resolve, 8)); }
function fill(selector: string, value: string) {
  const element = container.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
  const prototype = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }) as any);
}
async function start(call: MindContext['call'], props?: MindContext['props']) {
  container = window.document.createElement('div') as any; window.document.body.append(container as any);
  lifecycle = mount(container, { call, props });
  await wait(() => !!container.querySelector('.mind-workspace'));
}
beforeAll(async () => {
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Element', 'Node', 'navigator', 'Event', 'MouseEvent', 'KeyboardEvent', 'history', 'location', 'ResizeObserver', 'IntersectionObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'Document', 'HTMLButtonElement', 'HTMLSelectElement', 'PointerEvent', 'ShadowRoot', 'HTMLFormElement', 'CSS', 'MutationObserver', 'NodeFilter', 'CustomEvent', 'getComputedStyle']) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? window : ['getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'].includes(key) ? (window as any)[key].bind(window) : (window as any)[key] });
  }
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  mount = (await loadWorkspaceHost()).default;
});
afterEach(() => { lifecycle?.destroy(); lifecycle = undefined; window.document.body.replaceChildren(); });
afterAll(async () => {
  // React schedules passive cleanup through its own scheduler, outside Happy DOM.
  await new Promise(resolve => setTimeout(resolve, 25));
  await window.happyDOM.abort();
  console.error = originalError;
  for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as any)[key]; }
});

test('loading, empty, refresh recovery and scoped props are visible without fake records', async () => {
  let release!: (value: unknown) => void; const calls: any[] = [];
  const call = async (tool: string, args: any) => { calls.push({ tool, args }); return await new Promise(resolve => { release = resolve; }); };
  await start(call);
  expect(visible()).toContain('正在读取 Mind'); await click('报告问题'); expect(button('提交报告').disabled).toBe(true);
  await wait(() => calls.length === 1);
  expect(calls).toEqual([{ tool: 'overview', args: {} }]);
  release(wireValue(overview())); await click('取消'); await wait(() => visible().includes('暂无跟进事项'));
  expect(visible()).toContain('报告问题'); expect(visible()).not.toContain('费用：0');
  lifecycle!.update({ call, props: { title: '我的 Mind', view: 'settings' } });
  await wait(() => visible().includes('我的 Mind') && !!container.querySelector('.mind-source-settings summary')); container.querySelector<HTMLElement>('.mind-source-settings summary')!.click(); await wait(()=>visible().includes('来源覆盖'));
  expect(visible()).toContain('尚无真实调用验证记录'); expect(visible()).toContain('尚无可展示的来源同步信息');
});

test('overview failure offers a real read retry and does not send mutation calls', async () => {
  let fail = true; const calls: string[] = [];
  await start(async tool => { calls.push(tool); if (fail) throw Error('服务暂不可用'); return wireValue(overview()); });
  await wait(() => visible().includes('服务暂不可用'));
  expect(container.querySelector('[role=alert]')).not.toBeNull(); fail = false;
  await click('刷新核对'); await wait(() => visible().includes('暂无跟进事项'));
  expect(calls).toEqual(['overview', 'overview']);
});

test('completed and waiting work have readable Markdown, safe links and optional plain text', async () => {
  const result = '# 研究结果\n**已核对**\n- 两篇来源\n```text\n<script>unsafe()</script>\n```\n[危险](javascript:alert(1))\n[打开资料](https://example.test/report)';
  const done = { ...pursuit, id: 'done', goal: '研究资料已完成', status: 'done', summary: result, verification: { method: '逐项核对' } };
  await start(async tool => wireValue(tool === 'detail' ? done : { ...overview(), pursuits: [{ ...pursuit, status: 'waiting', needsDecision: true, waitReason: '请确认范围' }], results: [done] }));
  await wait(() => visible().includes('研究资料已完成'));
  expect(visible()).toContain('待你处理'); expect(visible()).toContain('跟进记录'); expect(visible()).toContain('请确认范围');
  await click(done.goal);
  await wait(() => container.querySelector('strong')?.textContent === '已核对');
  expect(container.querySelector('script')).toBeNull();
  expect(container.querySelector('a[href^="javascript:"]')).toBeNull(); expect(container.querySelector('a[href="https://example.test/report"]')).not.toBeNull();
  container.querySelector<HTMLElement>('.mind-detail-records > summary')!.click();
  const toggle = container.querySelector<HTMLInputElement>('.mind-detail input[type=checkbox]')!; toggle.click();
  await wait(() => !!container.querySelector('.mind-result-expand .mind-plain'));
  expect(container.querySelector('.mind-result-expand .mind-plain')?.textContent).toContain('**已核对**');
});

test('details wait for evidence; pause, resume, end and feedback use current versions and exact wrapper', async () => {
  let item = { ...pursuit }; let release!: (value: unknown) => void; let hold = true; const writes: any[] = [];
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview([item]));
    if (tool === 'delivery') return wireValue({ items: [], nextCursor: null });
    if (tool === 'detail') { if (hold) return await new Promise(resolve => { release = resolve; }); return wireValue(item); }
    const payload = args; writes.push({ tool, payload });
    if (tool === 'control') item = { ...item, paused: payload.operation === 'pause', status: payload.operation === 'end' ? 'ended' : 'active', revision: item.revision + 1 };
    return wireValue({ outcome: 'applied', value: item });
  });
  await wait(() => visible().includes('整理研究资料')); await click('整理研究资料');
  expect(visible()).toContain('正在读取成果与依据'); expect(buttons().some(b => b.textContent === '暂停推进')).toBe(false);
  hold = false; release(wireValue(item)); await wait(() => buttons().some(b => b.textContent === '暂停推进'));
  await click('有帮助'); await wait(() => writes.length === 1);
  expect(writes[0].payload).toMatchObject({ targetId: 'p-1', targetKind: 'pursuit', expectedRevision: 4, expectedVisibilityRevision: 7, scope: { projectId: 'research' }, value: 'useful' });
  await wait(() => !button('暂停推进').disabled); await click('暂停推进'); await wait(() => buttons().some(b => b.textContent === '恢复推进'));
  expect(writes[1].payload).toMatchObject({ operation: 'pause', id: 'p-1', kind: 'pursuit', expectedRevision: 4, expectedVisibilityRevision: 7 });
  await click('恢复推进'); await wait(() => buttons().some(b => b.textContent === '暂停推进'));
  expect(writes[2].payload.expectedRevision).toBe(5);
  await click('结束这件事');
  expect(writes).toHaveLength(3);
  await click('确认结束'); await wait(() => writes.length === 4);
  expect(writes[3].payload.operation).toBe('end'); expect(new Set(writes.map(w => w.payload.actionKey)).size).toBe(4);
});

test('ending a user-blocked pursuit removes it from the workbench and preserves its ended history', async () => {
  let item = { ...pursuit, status: 'waiting', waitFor: 'user', waitReason: '请核实原动作结果后再继续。' };
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview([item]));
    if (tool === 'detail') return wireValue(item);
    if (tool === 'delivery') return wireValue({ items: [], nextCursor: null });
    expect(tool).toBe('control');
    expect(args).toMatchObject({ id: item.id, operation: 'end', expectedRevision: item.revision });
    item = { ...item, status: 'ended', paused: true, revision: item.revision + 1 };
    return wireValue({ outcome: 'applied', value: item });
  });
  await wait(() => visible().includes('待你处理'));
  await click('整理研究资料');
  await wait(() => buttons().some(b => b.textContent === '结束这件事' && !b.disabled));
  await click('结束这件事');
  await click('确认结束');
  const lifecycleActions = ['暂停推进', '恢复推进', '结束这件事'];
  await wait(() => container.querySelector('.mind-tag')?.textContent === '已结束');
  expect(buttons().map(b => b.textContent).filter(label => lifecycleActions.includes(label ?? ''))).toEqual([]);
  await click('返回列表');
  await wait(() => visible().includes('此筛选没有匹配的事项'));
  expect(visible()).not.toContain('待你处理');
  expect(visible()).not.toContain('正在推进');
  await selectStatusFilter('已结束');
  await click('整理研究资料');
  await wait(() => visible().includes('进展与结果'));
  expect(container.querySelector('.mind-tag')?.textContent).toBe('已结束');
  expect(buttons().map(b => b.textContent).filter(label => lifecycleActions.includes(label ?? ''))).toEqual([]);
});

test('forget requires confirmation, restores focus and reports the actual cleanup boundary', async () => {
  const understanding = { id: 'u1', revision: 8, value: '偏好中文资料', kind: 'preference', scope: {}, explicitness: 'explicit', status: 'active' };
  const writes: any[] = [];
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview());
    if (tool === 'context') return wireValue({ understandings: [understanding] });
    writes.push({ tool, args }); return wireValue({ outcome: 'applied', value: { cleanup: { mind: 'complete', external: 'not-requested', nativeExecution: 'requires-owner-reconciliation' } } });
  }, { view: 'understanding' });
  await wait(() => visible().includes('偏好中文资料')); const trigger = button('忘记这条理解'); trigger.focus(); await click('忘记这条理解');
  const dialog = container.querySelector('[role=alertdialog]')!; expect(dialog.textContent).toContain('不会自动删除原始 Chat'); expect(writes.length).toBe(0);
  expect(window.document.activeElement?.textContent).toBe('取消');
  await click('取消'); await wait(() => !container.querySelector('[role=alertdialog]') && window.document.activeElement === (trigger as any));
  await click('忘记这条理解'); await click('确认忘记'); await wait(() => visible().includes('Mind 内清理：已完成'));
  expect(writes.length).toBe(1); expect(Object.keys(writes[0].args).sort()).toEqual(['actionKey', 'expectedVisibilityRevision', 'target']);
  expect(writes[0].args).toMatchObject({ target: { kind: 'understanding', id: 'u1' }, expectedVisibilityRevision: 7 });
  expect(visible()).toContain('外部内容：未请求清理'); expect(visible()).toContain('原执行：仍需核对停止');
});

test('uncertain natural submission retains input and retries exactly the same action, never double submits', async () => {
  let fail = true; const writes: any[] = [];
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview());
    if (tool === 'detail') return wireValue({ ...pursuit, id: 'p2', evidence: [] });
    if (tool === 'delivery') return wireValue({ items: [], nextCursor: null });
    writes.push({ tool, args }); if (fail) throw Error('响应丢失'); return wireValue({ outcome: 'applied', value: { id: 'p2' } });
  });
  await wait(() => visible().includes('暂无跟进事项')); await click('报告问题');
  fill('textarea', '继续跟进论文'); await wait(() => !button('提交报告').disabled);
  button('提交报告').click(); button('提交报告').click();
  await wait(() => visible().includes('重试原请求'));
  expect(writes.length).toBe(1); expect(container.querySelector('textarea')?.value).toBe('继续跟进论文'); expect(button('提交报告').disabled).toBe(true);
  const first = writes[0].args; expect(first).toMatchObject({ goal: '继续跟进论文', reason: 'explicit-goal', expectedRevision: 0, completionCriteria: ['核实并解决用户反馈：继续跟进论文', '提供具体改动和验证结果；提交或启用不等于问题解决'] });
  fail = false; await click('重试原请求'); await wait(() => container.querySelector('textarea')?.value === '');
  expect(writes.length).toBe(2); expect(writes[1]).toEqual(writes[0]);
});

test('settings save only edited supported fields and re-read the new revision', async () => {
  let current = { ...settings }; const saves: any[] = [];
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview());
    if (tool === 'settings' && !args.patch) return wireValue(current);
    saves.push(args); current = { ...current, ...args.patch, revision: current.revision + 1 };
    return wireValue({ outcome: 'applied', value: current });
  }, { view: 'settings' });
  await wait(() => buttons().some(b => b.textContent === '保存设置' && !b.disabled));
  expect(visible()).not.toContain('每日后台启动上限');
  const toggle = (name: string) => Array.from(container.querySelectorAll('label')).find(label => label.textContent === name)!.querySelector<HTMLInputElement>('input')!;
  const autoSubmit = () => toggle('自动提交检查通过的候选');
  expect(autoSubmit().checked).toBe(false);
  expect(window.document.getElementById(autoSubmit().getAttribute('aria-describedby')!)?.textContent).toBe('只提交候选，仍需审批并核对启用和效果。');
  toggle('从获准的已发送内容学习').click(); await click('保存设置');
  await wait(() => saves.length === 1 && !button('保存设置').disabled);
  expect(saves[0]).toEqual({ patch: { learningEnabled: false }, revision: 3 });
  toggle('启用外部通知').click(); await click('保存设置'); await wait(() => saves.length === 2 && !button('保存设置').disabled);
  expect(saves[1].revision).toBe(4); expect(saves[1].patch).toEqual({ notifyEnabled: true });
  autoSubmit().click(); await click('保存设置'); await wait(() => saves.length === 3 && !button('保存设置').disabled);
  expect(saves[2]).toEqual({ patch: { autoSubmit: true }, revision: 5 });
  autoSubmit().click(); await wait(() => !autoSubmit().checked);
  await click('重新读取'); await wait(() => autoSubmit().checked);
  autoSubmit().click(); await click('保存设置'); await wait(() => saves.length === 4 && !button('保存设置').disabled);
  expect(saves[3]).toEqual({ patch: { autoSubmit: false }, revision: 6 });
  expect(autoSubmit().checked).toBe(false);
});

test('understanding errors stop loading, can retry, and detail returns all referenced evidence in one read', async () => {
  let fail = true; const detailIds: string[] = [];
  const item = { id: 'u2', revision: 2, value: '资料需附来源', status: 'active', explicitness: 'explicit', supportingRefs: ['e1'], opposingRefs: [], scope: {} };
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview());
    if (tool === 'context') { if (fail) throw Error('理解读取失败'); return wireValue({ understandings: [item], truncated: true }); }
    if (tool === 'detail') { detailIds.push(args.id); return wireValue({ ...item, evidence: [{ id: 'e1', sourceIdentity: 'Chat', occurredAt: '2026-11-13T10:00:00Z', object: { id: 'message-1' }, content: { text: '每条结论请给出来源', truncated: false } }], artifacts: [] }); }
    throw Error('Unexpected tool');
  }, { view: 'understanding' });
  await wait(() => visible().includes('理解读取失败')); expect(visible()).not.toContain('正在读取相关理解');
  fail = false; await click('重试读取理解'); await wait(() => visible().includes('资料需附来源'));
  expect(visible()).toContain('截断'); await click('依据与纠正'); await wait(() => visible().includes('每条结论请给出来源'));
  expect(detailIds).toEqual(['u2']); expect(visible()).toContain('message-1');
});

test('destroy removes the host and ignores a late overview response', async () => {
  let release!: (value: unknown) => void;
  await start(() => new Promise(resolve => { release = resolve; }));
  lifecycle!.destroy(); lifecycle!.destroy(); release(wireValue(overview([pursuit])));
  await new Promise(resolve => setTimeout(resolve, 15)); expect(container.childElementCount).toBe(0);
  expect(logs.join('\n')).not.toContain('secret-user-text');
});

test('pending detail keeps decisions ahead of supplemental input and evidence when the host changes language', async () => {
  const item = { ...pursuit, waitFor: 'user', status: 'waiting', summary: `结果简述\n${'成果全文。'.repeat(80)}`, completionCriteria: ['逐项核对'] };
  const call: MindContext['call'] = async tool => wireValue(tool === 'overview' ? overview([item]) : { ...item, evidence: [] });
  await start(call);
  await wait(() => visible().includes(item.goal));
  await click(item.goal);
  await wait(() => !!container.querySelector('.mind-decisions'));
  const sections = container.querySelector('.mind-detail')!;
  const ordered = Array.from(sections.querySelectorAll('.mind-detail-state, .mind-detail-result, .mind-decisions, .mind-composer, .mind-detail-records'));
  expect(ordered.map(element => element.className)).toEqual(['mind-detail-state', 'mind-detail-result', 'mind-decisions', 'mind-composer', 'mind-detail-records']);
  expect(sections.querySelector<HTMLDetailsElement>('.mind-result-expand')?.open).toBe(false);
  await click('补充要求');
  expect(window.document.activeElement?.tagName).toBe('TEXTAREA');
  fill('textarea', '补充草稿');
  lifecycle!.update({ call, locale: 'en' });
  await wait(() => visible().includes('Current decision'));
  expect(visible()).toContain('Show full result');
  expect(visible()).toContain('Evidence and activity');
  expect(visible()).toContain('结果简述');
  expect(container.querySelector('textarea')?.value).toBe('补充草稿');
});

test('real document body and format render in details', async () => {
  await start(async tool => tool === 'overview' ? wireValue(overview([pursuit])) : wireValue({ ...pursuit, artifacts: [{ ref: 'doc:1', title: '研究结论', body: '**真实成果正文**', format: 'markdown' }, { ref: 'doc:2', title: '原文', body: '**保留文本标记**', format: 'text' }], evidence: [] }));
  await wait(() => visible().includes('整理研究资料')); await click('整理研究资料');
  await wait(() => visible().includes('真实成果正文'));
  expect(container.querySelector('.mind-artifact strong')?.textContent).toBe('真实成果正文');
  expect(container.querySelector('.mind-artifact .mind-plain')?.textContent).toBe('**保留文本标记**');
});

test('forget invalidates older context and detail replies before they can restore removed content', async () => {
  const item = { id: 'u-forget', revision: 1, value: '将被忘记的内容', status: 'active', scope: {} };
  let reads = 0, releaseContext!: (value: unknown) => void, releaseDetail!: (value: unknown) => void;
  await start(async (tool) => {
    if (tool === 'overview') return wireValue(overview());
    if (tool === 'context') { reads++; if (reads === 2) return new Promise(resolve => { releaseContext = resolve; }); return wireValue({ understandings: reads === 1 ? [item] : [] }); }
    if (tool === 'detail') return new Promise(resolve => { releaseDetail = resolve; });
    return wireValue({ outcome: 'applied', value: { cleanup: { mind: 'complete' } } });
  }, { view: 'understanding' });
  await wait(() => visible().includes(item.value)); await click('搜索'); await click('依据与纠正');
  await wait(() => !!releaseContext && !!releaseDetail); await click('忘记这条理解'); await click('确认忘记');
  await wait(() => visible().includes('Mind 内清理：已完成'));
  releaseContext(wireValue({ understandings: [item] })); releaseDetail(wireValue(item));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(visible()).not.toContain(item.value); expect(container.querySelector('.mind-detail')).toBeNull();
});

test('a structured conflict releases the pending write and refresh allows a new action identity', async () => {
  const writes: any[] = []; let fence = 7;
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue({ ...overview(), visibilityRevision: fence });
    writes.push(args);
    if (writes.length === 1) throw Object.assign(new Error('版本已变化'), { code: 'CONFLICT' });
    return wireValue({ outcome: 'applied', value: {} });
  });
  await wait(() => visible().includes('暂无跟进事项')); await click('报告问题'); fill('textarea', '刷新版本后继续');
  await wait(() => !button('提交报告').disabled); await click('提交报告'); await wait(() => visible().includes('版本已变化'));
  expect(visible()).not.toContain('上一请求的结果尚不确定'); expect(container.querySelector('textarea')?.value).toBe('刷新版本后继续');
  fence = 8; await click('刷新核对'); await wait(() => !button('提交报告').disabled); await click('提交报告'); await wait(() => writes.length === 2);
  expect(writes[1].expectedVisibilityRevision).toBe(8); expect(writes[1].actionKey).not.toBe(writes[0].actionKey);
});

test('project and session scope search and corrected understanding show the fresh value', async () => {
  let item = { id: 'u-scope', revision: 1, value: '项目中文偏好', scope: { projectId: 'project-a', sessionId: 'session-a' }, status: 'active', explicitness: 'explicit' };
  const contexts: any[] = [], writes: any[] = [];
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview([item]));
    if (tool === 'context') { contexts.push(args); return wireValue({ understandings: [item] }); }
    if (tool === 'detail') return wireValue(item);
    const payload = args; writes.push(payload); item = { ...item, value: payload.value, revision: 2 };
    return wireValue({ outcome: 'applied', value: item });
  }, { view: 'understanding' });
  await wait(() => visible().includes(item.value)); fill('input[aria-label="项目范围"]', 'project-a'); fill('input[aria-label="会话范围"]', 'session-a');
  await click('搜索'); expect(contexts.at(-1).scope).toEqual(item.scope);
  await click('依据与纠正'); await wait(() => !!container.querySelector('.mind-detail') && buttons().some(b => b.textContent === '有帮助'));
  fill('textarea', '已纠正项目偏好'); await wait(() => !button('补充这件事').disabled); await click('补充这件事');
  await wait(() => !container.querySelector('.mind-detail') && visible().includes('已纠正项目偏好'));
  expect(visible()).not.toContain('项目中文偏好'); expect(writes[0]).toMatchObject({ operation: 'correct', kind: 'understanding', value: '已纠正项目偏好', expectedRevision: 1 });
});

test('natural pursuit supplement retains original goal and completion criteria', async () => {
  const item = { ...pursuit, completionCriteria: ['每条结论附来源'] }; let payload: any;
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview([item]));
    if (tool === 'detail') return wireValue(item);
    if (tool === 'context') return wireValue({ understandings: [] });
    payload = args; return wireValue({ outcome: 'applied', value: {} });
  });
  await wait(() => visible().includes(item.goal)); await click(item.goal); await wait(() => buttons().some(b => b.textContent === '有帮助'));
  fill('textarea', '预算控制在 500 元以内'); await wait(() => !button('补充这件事').disabled); await click('补充这件事'); await wait(() => !!payload);
  expect(payload.value).toBe('整理研究资料\n补充要求：预算控制在 500 元以内');
  expect(payload.completionCriteria).toEqual(['每条结论附来源', '预算控制在 500 元以内']);
});

test('real temporary Core service accepts owner input, control and confirmed forgetting through the UI contract', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CoreMindStore } = await import('./core-store');
  const { CoreMindService } = await import('./core-service');
  const owner = { subject: 'ui-test-owner', role: 'owner' as const, scopes: [{}] };
  const directory = mkdtempSync(join(tmpdir(), 'mind-workspace-dom-'));
  const store = new CoreMindStore(directory), service = new CoreMindService(store);
  try {
    await start(async (tool, args) => {
      const input = args;
      switch (tool) {
        case 'overview': return wireValue(service.overview(args, owner));
        case 'delivery': return wireValue({ items: [], nextCursor: null });
        case 'context': return wireValue(service.context(args as any, owner));
        case 'pursue': return wireValue(service.pursue(input, owner));
        case 'remember': return wireValue(service.remember(input, owner));
        case 'control': return wireValue(service.control(input, owner));
        case 'forget': return wireValue(service.forget(input, owner));
        case 'detail': {
          const item = service.overview({}, owner).items.find(i => i.id === args.id)!;
          const { item: record, evidence } = service.detailWithEvidence({ id: args.id, kind: 'goal' in item ? 'pursuit' : 'understanding' }, owner);
          return wireValue({ ...record, evidence, artifacts: [], readApprovals: [] });
        }
        default: throw Error('Unexpected local UI tool: ' + tool);
      }
    });
    await wait(() => visible().includes('暂无跟进事项'));
    await click('报告问题'); fill('textarea', '整理真正可用的研究清单'); await wait(() => !button('提交报告').disabled); await click('提交报告');
    await wait(() => container.querySelector('.mind-detail h2')?.textContent === '整理真正可用的研究清单');
    const saved = store.read().pursuits[0]; expect(saved.goal).toBe('整理真正可用的研究清单'); expect(saved.completionCriteria).toEqual([`核实并解决用户反馈：${saved.goal}`, '提供具体改动和验证结果；提交或启用不等于问题解决']);
    await wait(() => buttons().some(b => b.textContent === '暂停推进')); await click('暂停推进');
    await wait(() => store.read().pursuits[0].paused && buttons().some(b => b.textContent === '恢复推进'));
    expect(store.read().pursuits[0].revision).toBeGreaterThan(saved.revision);
    await click('返回列表');
    await click('我的偏好与记忆');
    expect(container.querySelector('.mind-composer')).toBeNull();
    await click('添加偏好');
    expect(container.querySelector('.mind-composer label')?.textContent).toBe('希望 Mind 记住什么？');
    fill('textarea', '研究结果请用中文'); await wait(() => !button('保存理解').disabled); await click('保存理解');
    await wait(() => store.read().understandings.length === 1 && !container.querySelector('.ui-sheet textarea'));
    await wait(() => visible().includes('研究结果请用中文'));
    await click('忘记这条理解'); await click('确认忘记');
    await wait(() => !container.querySelector('[role=alertdialog]') && !visible().includes('研究结果请用中文'));
    expect(store.read().understandings[0].value).toBe(''); expect(store.read().visibilityRevision).toBeGreaterThan(saved.visibilityRevision);
    expect(visible()).toContain('Mind 内清理：已完成');
  } finally {
    lifecycle?.destroy(); lifecycle = undefined; store.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test('two tabs and header settings separate tasks, preferences/memory and settings; technical forms stay collapsed',async()=>{
  const items=Array.from({length:6},(_,i)=>({...pursuit,id:`item-${i}`,goal:`改进应用 ${i}`}));
  const calls:string[]=[];
  await start(async tool=>{calls.push(tool);if(tool==='overview')return wireValue(overview(items));if(tool==='delivery')return wireValue({items:[],nextCursor:null});if(tool==='settings')return wireValue(settings);if(tool==='context')return wireValue({understandings:[]});throw Error('Unexpected tool');});
  await wait(()=>visible().includes('改进应用 0'));
  expect(Array.from(container.querySelectorAll('[role=tab]')).map(b=>b.textContent?.replace(/\s*\(\d+\)$/,''))).toEqual(['跟进事项','我的偏好与记忆']);
  expect(container.querySelectorAll('.ui-item-row')).toHaveLength(6);
  await click('我的偏好与记忆');await wait(()=>visible().includes('添加偏好'));
  await click('设置');await wait(()=>!!buttons().find(b=>b.textContent==='保存设置'));
  expect(calls).not.toContain('applications');expect(container.querySelector('.mind-composer')).toBeNull();
});

test('application feedback carries selected application, version and page with observable completion criteria',async()=>{
  const writes:any[]=[];
  await start(async(tool,args)=>{if(tool==='overview')return wireValue({...overview(),applications:[{id:'chat-real',name:'chat',activeHash:'a'.repeat(40)}]});writes.push({tool,input:args});return wireValue({outcome:'applied',value:{}});});
  await click('报告问题'); await wait(() => !!container.querySelector('.ui-sheet'));
  const select = container.querySelectorAll<HTMLElement>('.ui-sheet [role=combobox]')[1]!;
  select.click();
  await wait(() => !!window.document.querySelector('[data-option="chat-real"]'));
  (window.document.querySelector('[data-option="chat-real"]') as any).click();
  fill('[aria-label="问题所在页面"]','会话页');fill('textarea','发送失败后不能继续');await click('提交报告');await wait(()=>writes.length===1);
  expect(writes[0].tool).toBe('pursue');expect(writes[0].input.goal).toContain('发送失败后不能继续\n应用：chat（chat-real）');expect(writes[0].input.goal).toContain('a'.repeat(40));expect(writes[0].input.goal).toContain('会话页');expect(writes[0].input.completionCriteria).toContain('提供具体改动和验证结果；提交或启用不等于问题解决');
});

test('user can reopen an unresolved completed improvement from its detail',async()=>{
  const writes:any[]=[];const item={...pursuit,status:'done'};
  await start(async(tool,args)=>{if(tool==='overview')return wireValue(overview([item]));if(tool==='detail')return wireValue({...item,evidence:[],artifacts:[]});if(tool==='delivery')return wireValue({items:[],nextCursor:null});writes.push({tool,input:args});return wireValue({outcome:'applied',value:{}});});
  await wait(()=>visible().includes(item.goal));await click(item.goal);await wait(()=>buttons().some(b=>b.textContent==='仍未解决，继续改进'));await click('仍未解决，继续改进');await wait(()=>writes.length===1);
  expect(writes[0]).toMatchObject({tool:'feedback',input:{targetKind:'pursuit',targetId:item.id,value:'restart',expectedRevision:item.revision}});
});

const feedbackGoal = `改进 应用中心：改善应用列表的布局与操作\n反馈对应版本：${'a'.repeat(40)}；应用：a72dc177-cd15-47fa-9335-18e2ec58e4c2；页面：/p/apps/available`;
const readableTitle = '改进 应用中心：改善应用列表的布局与操作';

test('existing goal supplies the same readable task and detail title; original identity stays expandable', async () => {
  const item = { ...pursuit, goal: feedbackGoal, updatedAt: '2026-11-15T12:08:48Z' };
  await start(async tool => wireValue(tool === 'overview' ? overview([item]) : item));
  await wait(() => !!container.querySelector('.mind-title-button'));
  const card = container.querySelector('.ui-item-row')!;
  expect(card.querySelector('.ui-item-title')?.textContent).toBe(readableTitle);
  expect(card.querySelector('details')).toBeNull();
  await click(readableTitle);
  await wait(() => !!container.querySelector('.mind-detail .mind-tag'));
  expect(container.querySelector('.mind-detail h2')?.textContent).toBe(readableTitle);
  const records = container.querySelector<HTMLDetailsElement>('.mind-detail .mind-detail-records')!;
  records.querySelector('summary')!.click();
  const technical = container.querySelector<HTMLDetailsElement>('.mind-detail .mind-technical')!;
  expect(technical.open).toBe(false);
  expect(technical.textContent).toContain(item.id);
  expect(technical.textContent).toContain(feedbackGoal);
  technical.querySelector('summary')!.click();
  expect(technical.open).toBe(true);
});

for (const [status, waitFor, waitReason, nextStep, expected] of [
  ['waiting', 'user', '应用已启用，等待用户验收', '刷新页面并验收布局', '待你验收'],
  ['waiting', 'user', '需要补充页面截图', '提供截图', '需要你处理'],
  ['waiting', 'permission', '需要批准才能继续核验', '审阅候选改动', '需要你处理'],
  ['waiting', 'external', '等待外部回执', '查询原回执', '等待条件'],
  ['failed', undefined, '检查未通过', '查看失败原因', '执行失败'],
  ['finished', undefined, '执行已结束，目标尚未核对', '核对实际效果', '本轮执行结束'],
  ['active', undefined, '', '核对页面效果', '正在推进'],
  ['done', undefined, '', '', '已完成'],
] as const) {
  test(`task card and detail retain truthful ${status}/${waitFor} status`, async () => {
    const item = { ...pursuit, goal: feedbackGoal, status, waitFor, waitReason, nextStep, currentActor: { runRef: 'finished-run' } };
    await start(async tool => wireValue(tool === 'overview' ? overview([item]) : item));
    await wait(() => !!container.querySelector('.mind-title-button'));
    expect(container.querySelector('.ui-item-row .ui-badge, .decision-card .ui-badge')?.textContent).toBe(expected);
    expect(container.querySelector('.ui-item-row .ui-item-title, .decision-card h3')?.textContent).toBe(readableTitle);
    if (status !== 'done') expect(container.querySelector('[aria-label="最近完成"]')).toBeNull();
    await click(readableTitle);
    await wait(() => !!container.querySelector('.mind-detail .mind-tag'));
    expect(container.querySelector('.mind-detail .mind-tag')?.textContent).toBe(expected);
    expect(container.querySelector('.mind-detail')?.textContent).toContain(nextStep);
  });
}

test.each([
  ['candidate', true, 'proposed', '发现问题，等待你决定是否跟进', '已发现'],
  ['waiting', true, 'waiting', '等待原会话回复是否跟进', '等待原会话回复'],
  ['waiting', true, 'closed', '跟进已暂停', '已暂停'],
  ['ended', true, 'closed', '跟进已取消', '已结束'],
  ['candidate', true, 'closed', '跟进通知未送达，可在 Mind 直接决定', '已暂停'],
])('shows follow-up %s/%s/%s and its reason in Mind', async (status, paused, phase, waitReason, expected) => {
  const item = { ...pursuit, goal: feedbackGoal, status, paused, followUp: { phase }, waitReason };
  await start(async tool => wireValue(tool === 'overview' ? overview([item]) : item));
  if (status === 'ended') { await selectStatusFilter('已结束'); }
  await wait(() => !!container.querySelector('.mind-title-button'));
  expect(container.querySelector('.ui-item-row .ui-badge, .decision-card .ui-badge')?.textContent).toBe(expected);
  await click(readableTitle);
  await wait(() => !!container.querySelector('.mind-detail .mind-tag'));
  expect(container.querySelector('.mind-detail')?.textContent).toContain(waitReason);
});

test('a recorded finding without an origin follow-up offers both decisions in Mind', async () => {
  const item = { ...pursuit, goal: feedbackGoal, status: 'candidate', paused: true, waitReason: '发现问题，等待你决定是否跟进' };
  await start(async tool => wireValue(tool === 'overview' ? overview([item]) : item));
  await wait(() => !!container.querySelector('.mind-title-button'));
  expect(container.querySelector('.decision-card h3')?.textContent).toBe(readableTitle);
  expect(visible()).toContain('待你处理');
  expect(button('开始跟进').disabled).toBe(false);
  expect(button('不跟进').disabled).toBe(false);
  await click(readableTitle);
  await wait(() => !!container.querySelector('.mind-detail .mind-tag'));
  for (const name of ['开始跟进', '不跟进']) {
    const action = button(name);
    expect(action.closest('.mind-detail')).not.toBeNull();
    expect(action.disabled).toBe(false);
  }
});

test('artifact titles retain their meaning and technical references can be expanded', async () => {
  const artifact = { id: 'artifact-001', ref: `doc:${'b'.repeat(64)}`, title: `应用列表改版 · ${'b'.repeat(64)}`, body: '已调整布局；等待你确认实际效果。', format: 'text' };
  const item = { ...pursuit, goal: feedbackGoal, artifactRefs: [artifact.ref] };
  await start(async tool => wireValue(tool === 'overview' ? overview([item]) : { ...item, artifacts: [artifact, { ref: 'doc:untitled', body: '核验记录' }], evidence: [], readApprovals: [] }));
  await wait(() => !!container.querySelector('.mind-title-button'));
  await click(readableTitle);
  await wait(() => container.querySelectorAll('.mind-artifact').length === 2);
  const cards = Array.from(container.querySelectorAll('.mind-artifact'));
  expect(cards.map(card => card.querySelector('h4')?.textContent)).toEqual(['应用列表改版', `${readableTitle} · 成果`]);
  const technical = cards[0]!.querySelector('details')!;
  expect(technical.open).toBe(false);
  technical.querySelector('summary')!.click();
  expect(technical.open).toBe(true);
  expect(technical.textContent).toContain(artifact.ref);
  expect(technical.textContent).toContain(artifact.id);
  expect(container.querySelector('.mind-detail')?.textContent).toContain('等待你确认实际效果');
});

test('route-injected feedback context compacts target fields and avoids misattributing blank reports to Mind itself', async () => {
  const writes: any[] = [];
  const call: MindContext['call'] = async (tool, args) => {
    if (tool === 'overview') return wireValue({
      ...overview(),
      applications: [{ id: 'mind-self', name: 'mind', activeHash: '1'.repeat(40) }, { id: 'chat-real', name: 'chat', activeHash: '2'.repeat(40) }],
    });
    writes.push({ tool, input: args });
    return wireValue({ outcome: 'applied', value: {} });
  };
  await start(call, { moduleId: 'mind-self', title: 'Mind' });
  await wait(() => visible().includes('暂无跟进事项'));
  await click('报告问题');
  await wait(() => !!container.querySelector('.ui-sheet'));
  expect(container.querySelector<HTMLInputElement>('[aria-label="问题所在页面"]')?.value).toBe('');
  fill('textarea', '整体导航切换偏慢');
  await click('提交报告');
  await wait(() => writes.length === 1);
  expect(writes[0].input.goal).toBe('整体导航切换偏慢');

  window.history.replaceState({}, '', `/p/mind/main?report=1&feedbackApp=chat-real&feedbackVersion=${'2'.repeat(40)}&feedbackPage=%2Fp%2Fchat%2Fmain`);
  window.dispatchEvent(new window.Event('popstate'));
  await wait(() => visible().includes('反馈对象：chat · /p/chat/main'));
  expect(container.querySelector('[aria-label="问题所在页面"]')).toBeNull();
  fill('textarea', '输入框遮挡最后一条消息');
  await click('提交报告');
  await wait(() => writes.length === 2);
  expect(writes[1].input.goal).toBe(`输入框遮挡最后一条消息
应用：chat（chat-real）
版本：${'2'.repeat(40)}
反馈页面：/p/chat/main`);
  window.history.replaceState({}, '', '/mind-ui-test');
  window.dispatchEvent(new window.Event('popstate'));
});

test('proposed or fallback follow-up findings surface in decisions with one-click start or dismiss', async () => {
  const writes: any[] = [];
  const proposed = { ...pursuit, id: 'p-proposed', goal: '修复会话导出格式', status: 'candidate', paused: true, followUp: { phase: 'proposed' }, waitReason: '发现问题，等待你决定是否跟进' };
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview([proposed]));
    if (tool === 'detail') return wireValue({ ...proposed, evidence: [], artifacts: [] });
    writes.push({ tool, input: args });
    return wireValue({ outcome: 'applied', value: {} });
  });
  await wait(() => visible().includes('待你处理') && visible().includes('修复会话导出格式'));
  await click('开始跟进');
  await wait(() => writes.length === 1);
  expect(writes[0]).toMatchObject({ tool: 'control', input: { id: 'p-proposed', kind: 'pursuit', operation: 'resume', expectedRevision: proposed.revision } });
});

test('run mode presets batch-apply scenario settings while keeping granular controls editable', async () => {
  let current = { ...settings, followUpEnabled: false, followUpHours: 24, followUpTimeout: 'pause' };
  const saves: any[] = [];
  await start(async (tool, args) => {
    if (tool === 'overview') return wireValue(overview());
    if (tool === 'settings' && !args.patch) return wireValue(current);
    saves.push(args.patch);
    current = { ...current, ...args.patch, revision: current.revision + 1 };
    return wireValue({ outcome: 'applied', value: current });
  }, { view: 'settings' });
  await wait(() => visible().includes('运行模式') && visible().includes('日常助手'));
  expect(visible()).toContain('当前为自定义组合');
  container.querySelectorAll<HTMLButtonElement>('.mind-preset')[1]!.click();
  await wait(() => visible().includes('有未保存的设置更改'));
  await click('保存设置');
  await wait(() => saves.length === 1);
  expect(saves[0]).toEqual({ notifyEnabled: true, autoSubmit: true, followUpEnabled: true, followUpTimeout: 'start' });
  expect(container.querySelectorAll<HTMLButtonElement>('.mind-preset')[1]!.getAttribute('aria-pressed')).toBe('true');

  container.querySelectorAll<HTMLButtonElement>('.mind-preset')[2]!.click();
  await wait(() => visible().includes('有未保存的设置更改'));
  await click('保存设置');
  await wait(() => saves.length === 2);
  expect(saves[1]).toEqual({ enabled: false, autoSubmit: false, notifyEnabled: false, followUpEnabled: false });
  expect(container.querySelectorAll<HTMLButtonElement>('.mind-preset')[2]!.getAttribute('aria-pressed')).toBe('true');
});
