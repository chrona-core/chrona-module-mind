import { z } from 'zod';
import { RUNTIME_ACCESS } from './core-runtime';
import { CoreError, type Pursuit } from './core-types';
import type { CoreCall } from './core-execution';
import type { CoreMindService } from './core-service';
import type { CoreMindStore } from './core-store';

const instant = z.iso.datetime({ offset: true });
const status = z.object({
  status: z.string(), receipt: z.string().nullable(), acceptedAt: instant.nullable(), coveredThrough: instant.nullable(), coverageGap: z.boolean().optional(),
  reply: z.object({ value: z.enum(['start', 'pause', 'cancel']), receivedAt: instant }).nullable(),
});
const origin = z.object({ moduleId: z.string().min(1), admission: z.string().min(1) });

export async function syncFollowUps(store: CoreMindStore, service: CoreMindService, call: CoreCall, dependencies: { chat?: string; notify?: string }, now = new Date()) {
  const state = store.inspect(tx => ({ ...tx.meta(), settings: tx.settings(), pursuits: tx.list('pursuit') }));
  if (!state.settings.enabled || state.settings.restoreBlocked) return;
  const pending = state.pursuits.filter(pursuit => pursuit.followUp && pursuit.followUp.phase !== 'closed');
  if (!pending.length) return;
  // Rotate the six reads per observation interval so one unavailable route cannot hold later questions.
  const offset = Math.floor(now.getTime() / 60_000) * 6 % pending.length;
  const batch = [...pending.slice(offset), ...pending.slice(0, offset)].slice(0, 6);
  for (const pursuit of batch) {
    try { await advance(pursuit); }
    catch (error) {
      if (error instanceof CoreError && error.code === 'CONFLICT') continue;
      console.error(JSON.stringify({ component: 'mind', event: 'follow_up_failed', pursuitId: pursuit.id, error: error instanceof Error ? error.message.slice(0, 300) : typeof error }));
    }
  }
  async function advance(pursuit: Pursuit) {
    const update = (event: Parameters<CoreMindService['followUp']>[2]) => service.followUp(pursuit.id, pursuit.revision, event, RUNTIME_ACCESS);
    const follow = pursuit.followUp!;
    if (!state.settings.followUpEnabled && follow.phase !== 'waiting' && follow.phase !== 'sending') {
      update({ kind: 'unavailable', reason: '跟进询问已关闭，可在 Mind 决定是否跟进' });
      return;
    }
    if (follow.phase === 'proposed') {
      const session = pursuit.scope.sessionId;
      const { chat, notify } = dependencies;
      const route = session && chat && notify
        ? origin.safeParse(await call({ moduleId: chat, tool: 'channel-origin' }, { id: session })) : null;
      if (!session || !notify || !route?.success) {
        update({ kind: 'unavailable', reason: '无法在原会话发问，可在 Mind 决定是否跟进' });
        return;
      }
      update({ kind: 'sending', delivery: { phase: 'sending', key: `mind-follow-up:${pursuit.id}`, session, notifyModuleId: notify,
        sourceModuleId: route.data.moduleId, sourceAdmission: route.data.admission, hours: state.settings.followUpHours ?? 24, timeout: state.settings.followUpTimeout ?? 'pause' } });
      return;
    }
    const { key, notifyModuleId, receipt, session, sourceModuleId, sourceAdmission, deadline } = follow;
    if (!key || !notifyModuleId || !session || !sourceModuleId) return;
    const result = status.parse(await call({ moduleId: notifyModuleId, tool: 'follow-up-status' }, { key }));
    if (follow.phase === 'sending') {
      if (result.receipt && result.acceptedAt) {
        update({ kind: 'delivered', receipt: result.receipt,
          deadline: new Date(Date.parse(result.acceptedAt) + (follow.hours ?? 24) * 3_600_000).toISOString() });
        return;
      }
      if (result.status === 'missing') {
        const liveOrigin = dependencies.chat ? origin.safeParse(await call({ moduleId: dependencies.chat, tool: 'channel-origin' }, { id: session })) : null;
        if (!liveOrigin?.success || liveOrigin.data.moduleId !== sourceModuleId || liveOrigin.data.admission !== sourceAdmission) {
          update({ kind: 'unavailable', reason: '原会话已不可用，可在 Mind 决定是否跟进' });
          return;
        }
        if (service.followUpRoute(key, session)?.sourceModuleId !== sourceModuleId) {
          update({ kind: 'unavailable', reason: '跟进询问已关闭，可在 Mind 决定是否跟进' });
          return;
        }
        const delivery = await call({ moduleId: notifyModuleId, tool: 'send' }, { key, level: 'now', session, followUpSource: sourceModuleId, followUpHours: follow.hours ?? 24,
          title: '需要 Mind 跟进吗？', body: `${pursuit.goal.slice(0, 680)}\n\n请回复「开始」「暂停」或「取消」。有多个询问时，请引用这条消息。` }, { key });
        if (delivery && typeof delivery === 'object' && 'error' in delivery) {
          const reason = 'reason' in delivery ? delivery.reason : undefined;
          const detail = reason === 'quiet-hours' ? '当前处于通知静默时段' : reason === 'daily-cap' ? '今日通知已达上限' : reason === 'digest' ? '通知已设为摘要' : '原入口无法投递';
          update({ kind: 'unavailable', reason: `${detail}，可在 Mind 决定是否跟进` });
        }
      } else if (result.status === 'failed') update({ kind: 'unavailable', reason: '跟进通知未送达，可在 Mind 直接决定' });
      else if (result.status === 'uncertain' && pursuit.waitReason !== '跟进通知结果未知，仍可在 Mind 直接决定') update({ kind: 'unavailable', reason: 'unknown' });
      return;
    }
    if (follow.phase !== 'waiting' || !deadline) return;
    const live = dependencies.chat ? origin.safeParse(await call({ moduleId: dependencies.chat, tool: 'channel-origin' }, { id: session })) : null;
    if (!live?.success || live.data.moduleId !== sourceModuleId || live.data.admission !== sourceAdmission) {
      update({ kind: 'unavailable', reason: '原会话已不可用，可在 Mind 决定是否跟进' });
      return;
    }
    if (result.status === 'failed' || !sourceAdmission) {
      update({ kind: 'unavailable', reason: '原入口已失效，可在 Mind 决定是否跟进' });
      return;
    }
    if (result.receipt !== receipt) return;
    if (result.reply && Date.parse(result.reply.receivedAt) <= Date.parse(deadline)) {
      update({ kind: 'decide', decision: result.reply.value, via: 'reply' });
    } else if (now.getTime() >= Date.parse(deadline)) {
      if (result.coverageGap) update({ kind: 'unavailable', reason: '原会话接收记录有缺口，请在 Mind 决定是否跟进' });
      else if (result.coveredThrough && Date.parse(result.coveredThrough) >= Date.parse(deadline)) {
        update({ kind: 'decide', decision: follow.timeout ?? 'pause', via: 'timeout' });
      }
    }
  }
}
