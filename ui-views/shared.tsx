import type { ReactNode } from 'react';
import { EmptyState } from '@chrona/web-ui';
import { useMindLocale, type Copy, type Locale, type Translate } from '../workspace-locale';
import { taskTitle } from '../core-display';
// Core and adapter projections evolve independently; narrow fields at their display/use sites.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Data = Record<string, any>;
export type MindProps = {
    view?: 'overview' | 'improvements' | 'understanding' | 'settings';
    title?: string;
    moduleId?: string;
};
export type MindContext = {
    props?: MindProps;
    readonly locale?: Locale;
    navigate: (path: string, replace?: boolean) => void;
    call: (tool: string, args: Data) => Promise<unknown>;
};
export const editableSettings = ['enabled', 'learningEnabled', 'notifyEnabled', 'autoSubmit', 'followUpEnabled', 'followUpHours', 'followUpTimeout', 'timezone', 'quietStart', 'quietEnd', 'dailyRunLimit', 'dailyOpportunityLimit', 'dailyNotificationLimit', 'mainProviderId', 'mainModel'];
export const object = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v);
export const list = (v: unknown): Data[] => Array.isArray(v) ? v.filter(object) : [];
export const text = (v: unknown, fallback = ''): string => typeof v === 'string' ? v : fallback;
export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const labels: Record<string, Copy> = { candidate: '待核对', active: '正在推进', watching: '持续留意', investigating: '正在调查', preparing: '正在准备', acting: '正在处理', verifying: '正在核对', waiting: '等待条件', 'waiting-user': '需要你决定', waiting_user: '需要你决定', paused: '已暂停', completed: '已核对完成', done: '已完成', ended: '已结束', dropped: '已放弃', invalidated: '依据已变化', uncertain: '仍不确定', inferred: '推断', explicit: '你明确说过', blocked: '受阻', failed: '执行失败', finished: '本轮执行结束', available: '目录可用', unavailable: '不可用', unknown: '未知', healthy: '状态可用', degraded: '接入不完整', gap: '存在覆盖缺口' };
labels['needs-review'] = '需要核对';
export class MindCallError extends Error {
    constructor(message: string, readonly definite = false) { super(message); }
}
export const label = (t: Translate, value: unknown) => labels[text(value)] ? t(labels[text(value)]!) : text(value, t('尚待核对'));
export const closed = (item: Data) => ['ended', 'dropped'].includes(item.status);
export const complete = (item: Data) => ['completed', 'done'].includes(item.status);
export type RunModeId = 'daily' | 'deep' | 'observe';
export type RunModePreset = {
    id: RunModeId;
    title: Copy;
    summary: Copy;
    patch: {
        learningEnabled: boolean;
        enabled: boolean;
        autoSubmit: boolean;
        notifyEnabled: boolean;
        followUpEnabled: boolean;
        followUpTimeout?: 'pause' | 'start' | 'cancel';
    };
};
export const runModePresets: readonly RunModePreset[] = [
    {
        id: 'daily',
        title: '日常助手',
        summary: '学习获准对话并后台推进，发现问题先在原会话询问，候选改动由你审阅提交。',
        patch: { learningEnabled: true, enabled: true, autoSubmit: false, notifyEnabled: true, followUpEnabled: true, followUpTimeout: 'pause' },
    },
    {
        id: 'deep',
        title: '深度推进',
        summary: '持续推进并自动提交检查通过的候选改动（启用仍需审批），超时未回复时开始跟进。',
        patch: { learningEnabled: true, enabled: true, autoSubmit: true, notifyEnabled: true, followUpEnabled: true, followUpTimeout: 'start' },
    },
    {
        id: 'observe',
        title: '仅记录观察',
        summary: '只从获准内容整理记忆，不启动后台推进、自动提交或外部通知。',
        patch: { learningEnabled: true, enabled: false, autoSubmit: false, notifyEnabled: false, followUpEnabled: false },
    },
];
export function activeRunMode(draft?: Data | null): RunModeId | 'custom' {
    if (!draft) return 'custom';
    const matched = runModePresets.find(({ patch }) =>
        (draft.learningEnabled === true) === patch.learningEnabled &&
        (draft.enabled === true) === patch.enabled &&
        (draft.autoSubmit === true) === patch.autoSubmit &&
        (draft.notifyEnabled === true) === patch.notifyEnabled &&
        (draft.followUpEnabled === true) === patch.followUpEnabled &&
        (!patch.followUpEnabled || (draft.followUpTimeout ?? 'pause') === patch.followUpTimeout));
    return matched?.id ?? 'custom';
}
export function userActionableWait(item: Data): boolean {
    if (closed(item) || complete(item)) return false;
    if (userWait(item)) return true;
    const reason = text(item.waitReason);
    return item.followUp?.phase === 'proposed' || /可在 Mind (?:决定|直接决定)|请在 Mind 决定/.test(reason);
}
export const userWait = (item: Data) => !closed(item) && !complete(item) && !item.paused && (
    ['waiting-user', 'waiting_user'].includes(item.status) || item.needsDecision === true ||
    item.waitReason === 'user' || ['user', 'permission'].includes(item.waitFor));
export const deliveryDecision = (item: Data) => item.status === 'submit-unknown' || (!item.withdrawn && (item.needsDecision || item.status === 'coordinator-ready'));
export function taskStatus(t: Translate, item: Data): string {
    if (closed(item)) return label(t, item.status);
    if (item.followUp?.phase === 'waiting') return t('等待原会话回复');
    if (item.followUp?.phase === 'sending') return t('确认通知回执中');
    if (item.followUp?.phase === 'proposed' || item.waitReason === '发现问题，等待你决定是否跟进') return t('已发现');
    if (item.paused) return t('已暂停');
    if (userWait(item)) {
        return item.waitFor !== 'permission' && /验收/.test(`${text(item.waitReason)} ${text(item.nextStep)}`) ? t('待你验收') : t('需要你处理');
    }
    return label(t, item.status);
}
export function titleFor(t: Translate, goal: string): string {
    return taskTitle(goal, t('应用改进'));
}
export function Technical({ facts, summary }: { facts: Partial<Record<Copy, unknown>>; summary?: string }) {
    const { t } = useMindLocale();
    return <details className="mind-technical"><summary>{summary ?? t('技术详情')}</summary><pre>{Object.entries(facts).filter(([, value]) => value !== undefined).map(([name, value]) => `${t(name as Copy)}: ${value}`).join('\n')}</pre></details>;
}
export function TaskTechnical({ item }: { item: Data }) {
    return <Technical facts={{ '事项 ID': item.id, '原始目标': item.goal, '成果引用': item.artifactRefs?.join('\n') }}/>;
}

export async function callMindValue(context: MindContext, tool: string, args: Data): Promise<unknown> {
    let response: unknown;
    try {
        response = await context.call(tool, args);
    }
    catch (e) {
        if (object(e) && ['INVALID_INPUT', 'FORBIDDEN', 'CONFLICT', 'NOT_FOUND', 'CAPACITY', 'RESTORE_BLOCKED', 'invalid', 'forbidden', 'conflict', 'not_found', 'capacity'].includes(e.code))
            throw new MindCallError(text(e.message, e.code), true);
        throw e;
    }
    return decodeMind(response);
}
function decodeMind(value: unknown): unknown {
    if (object(value) && value.error)
        throw new MindCallError(object(value.error) ? text(value.error.message, text(value.error.code, '操作失败')) : String(value.error), ['INVALID_INPUT', 'FORBIDDEN', 'CONFLICT', 'NOT_FOUND', 'CAPACITY', 'RESTORE_BLOCKED', 'invalid', 'forbidden', 'conflict', 'not_found', 'capacity'].includes(text(value.error.code)));
    return value;
}
export async function callMind(context: MindContext, tool: string, args: Data = {}): Promise<Data> {
    return mindRecord(await callMindValue(context, tool, args));
}
export function mindRecord(value: unknown): Data {
    if (!object(value)) throw Error('Mind 返回内容无效');
    return value;
}

export const selectMindRecord = (response: unknown) => mindRecord(decodeMind(response));
export const canonicalParams = (value: unknown): string => JSON.stringify(value, (_key, item) =>
    object(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
export type WriteRecovery = { args: Data; validate: (result: Data) => void; id: string; onUncertain: () => void };
export type ApplicationWrite = (tool: string, payload: Data, success: string, done?: (result: Data) => void, exactArgs?: boolean, validate?: (result: Data) => void, recovery?: WriteRecovery) => Promise<void>;
export function Empty({ children }: { children: ReactNode }) { return <EmptyState title={String(children)}/>; }
