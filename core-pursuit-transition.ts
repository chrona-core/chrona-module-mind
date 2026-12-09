import { CoreError, type FollowUpDecision, type PursuitFollowUp, type Pursuit } from './core-types';

export type PursuitControl = 'pause' | 'resume' | 'end';
export const RESUME_WAIT_REASON = 'ready to continue';

export type FollowUpEvent =
  | { kind: 'sending'; delivery: PursuitFollowUp & { phase: 'sending' } }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'delivered'; receipt: string; deadline: string }
  | { kind: 'decide'; decision: FollowUpDecision; via: 'reply' | 'timeout' };

export function transitionPursuit(current: Pursuit, event: PursuitControl | FollowUpEvent): Pursuit {
  const next = { ...current };
  if (typeof event !== 'string') {
    const phase = current.followUp?.phase;
    if (event.kind === 'sending' && phase === 'proposed') {
      next.followUp = event.delivery;
      next.waitReason = '正在确认跟进通知是否送达';
      return next;
    }
    if (event.kind === 'unavailable' && (phase === 'proposed' || phase === 'sending' || phase === 'waiting')) {
      if (event.reason === 'unknown') {
        next.waitReason = '跟进通知结果未知，仍可在 Mind 直接决定';
      } else {
        next.followUp = { phase: 'closed' };
        if (phase === 'waiting') {
          next.status = 'candidate';
          delete next.waitFor;
        }
        next.waitReason = event.reason;
      }
      return next;
    }
    if (event.kind === 'delivered' && phase === 'sending') {
      next.followUp = { ...current.followUp, phase: 'waiting', receipt: event.receipt, deadline: event.deadline };
      next.status = 'waiting';
      next.waitFor = 'user';
      next.waitReason = '等待原会话回复是否跟进';
      return next;
    }
    if (event.kind === 'decide' && phase === 'waiting') {
      const control: Record<FollowUpDecision, PursuitControl> = { start: 'resume', pause: 'pause', cancel: 'end' };
      const result = transitionPursuit(current, control[event.decision]);
      delete result.waitFor;
      if (event.decision === 'start') result.status = 'active';
      else result.waitReason = event.decision === 'cancel' ? '跟进已取消' : '跟进已暂停';
      if (event.via === 'timeout' && event.decision !== 'start') result.waitReason += '（原会话未回复）';
      return result;
    }
    throw new CoreError('CONFLICT', 'The follow-up already changed');
  }
  if (current.followUp) next.followUp = { phase: 'closed' };
  switch (event) {
    case 'pause':
      next.paused = true;
      next.waitReason = current.currentActor ? 'stop requested; execution unconfirmed' : 'paused by user';
      break;
    case 'resume':
      if (current.status === 'ended') throw new CoreError('CONFLICT', 'Ended work needs a new pursuit');
      if (current.currentActor) throw new CoreError('CONFLICT', 'Previous execution must be reconciled before resume');
      delete next.waitFor;
      delete next.wakeOnResultOf;
      delete next.resultWaitSince;
      delete next.nextCheckAt;
      delete next.watchFields;
      delete next.capabilityWait;
      delete next.suppression;
      next.paused = false;
      next.status = 'waiting';
      next.waitReason = RESUME_WAIT_REASON;
      break;
    case 'end':
      next.status = 'ended';
      next.paused = true;
      break;
    default:
      throw new CoreError('INVALID_INPUT', 'Unknown control operation');
  }
  if (current.currentActor) next.currentActor = { ...current.currentActor, stopRequested: true };
  return next;
}

export function canSchedulePursuit(pursuit: Pursuit): boolean {
  return pursuit.status !== 'done' && pursuit.status !== 'ended' && !pursuit.paused && !pursuit.currentActor;
}
