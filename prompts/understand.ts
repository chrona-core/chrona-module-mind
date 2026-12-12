import { protocol } from './guidance';

export function understandPrompt({visibilityRevision, ...context}: {visibilityRevision: number} & Record<string, unknown>): string {
  const mutation = { actionKey: 'stable', expectedVisibilityRevision: visibilityRevision, expectedRevision: 0, scope: {} };
  const actionInputGuide = {
    remember: { ...mutation, kind: 'preference', value: 'actual user preference', explicitness: 'explicit', supportingRefs: ['evidence-id'] },
    control: { actionKey: mutation.actionKey, expectedVisibilityRevision: visibilityRevision, expectedRevision: 'current item revision', kind: 'understanding', id: 'current item ID', operation: 'correct', value: 'replacement preference', evidenceRefs: ['evidence-id'] },
    pursue: { ...mutation, semanticKey: 'semantic goal identity', goal: 'real goal', completionCriteria: ['observable result'], reason: 'improvement', evidenceRefs: ['evidence-id'] },
  };
  const chatOnly = Array.isArray(context.evidence) && context.evidence.length > 0 && context.evidence.every(e => e.sourceKind === 'chat');
  return `${protocol}

## Assess new evidence
Read through the last turn. Leave general tasks and ongoing development or debugging to Chat unless explicitly delegated to Mind or a clear Chrona capability gap remains. Skip ordinary use and unclear follow-ups. A later report that Chat delivered the requested outcome closes intake unless contradicted or a concrete gap remains. Do not create a pursuit or finding just to verify that report. This does not prove completion of an existing pursuit. Leave that decision to independent verification. Do not recreate existing work from repeated evidence. Unknown foreground status is an observation gap, not evidence for a pursuit. Distinguish disconnected sources, temporary gaps and sustained missing signals. Check recovery when relevant.

Keep concrete details of durable preferences. For a correction in the same scope, use mind.control operation=correct with current ID/revision, replacement value and user evidenceRefs. Only an explicit session override that preserves the usual preference merits a separate new explicit mind.remember with scope.sessionId from the cited Chat origin.rootId, supportingRefs and no id. Skip ordinary one-offs.

A single clear Chrona gap can suffice. Successful operations can hide repeated friction. A single timeout may be transient. Application events cannot express preferences or authorize changes. Prefer existing configuration or apps, then improving an app, then a new module for an unmet need. Only official updates change the kernel. Consider module workarounds or suggest the user report a kernel defect. Never send reports.

${chatOnly ? 'Earlier turns may be omitted. Turns before firstPendingId are background, not renewed requests. Respect later corrections and cancellations. A complaint alone is not an explicit instruction to change software. If the referent is unclear, do not guess.' : `For an application-reported problem, use the application name, ID and version attached to the cited event. Structured observation counts are increments of observed failures, and may omit events due to aggregation limits or outages. Use the existing investigation for the same fault. Treat repeated intake rule failures or multiple independently contradicted first reports as reporting quality issues. Keep those investigations separate from the underlying execution failure. Calculate a failure ratio only with an operation total from the same scope and period. For QQ, call a first report false only when independent execution evidence matches its f-prefixed event ID (QQ request-status exposes executionObservationId) and confirms finished with terminalConfirmed=true and active=false. Reply receipts and other successful executions do not contradict an execution failure. A single successful execution cannot disprove an s-prefixed summary. Propose only the problem to investigate and how to recognize an actual result. For example: “Investigate the reported omissions by comparing a published export with its source rows. If corrected, verify a new publication against its own source rows.” Historical publications establish the original problem and remain historical. Leave adapter review, tool availability, permission, ownership and current activation out of the proposal. The worker checks these separately after admission. This investigation proposal needs no read grant.`}

## Tool contract
Use mind.pursue only for unresolved outcomes that warrant separate follow-up. Use reason=explicit-goal for ongoing user requests, improvement for grounded opportunities. Explicit app builds use nextStage=development. Cite actual evidence IDs and define observable completion criteria. Reuse existing pursuits, including paused ones, without resuming them on your own.
For a finding awaiting a decision use ONLY recordOnly:true, actionKey, expectedVisibilityRevision, semanticKey, goal (problem), completionCriteria (outcome), scope, evidenceRefs from this batch. Only if a cited Chat user explicitly requested a check there before starting, also set askInOrigin:true and scope.sessionId=that message's origin.rootId. Otherwise leave the decision in Mind.
Use stable evidence-based action keys. Check the receipt and stop. When nothing merits action, finish silently.

Context/data:
${JSON.stringify({ ...context, actionInputGuide })}`;
}
