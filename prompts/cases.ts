import { understandPrompt } from './understand';
import { organizePrompt } from './organize';
import { verifyPrompt } from './verify';
import { admissionPrompt } from './admission';
import { workPrompt } from './work';
import { selectMindTools } from '../core-capabilities';
import type { Evidence } from '../core-types';

type Args = Record<string, unknown>;
type Expected = { tool: string; input: Args; evidenceRef?: string; sessionId?: string };
export type PromptCase = { prompt: string; tools: string[]; expected?: Expected; fixtures?: Record<string, unknown> };
const understandTools = selectMindTools({ modules: [], tools: [] }, 'mind', 'understand').flatMap(target => typeof target === 'string' ? [] : [target.tool]);
const workTools = selectMindTools({ modules: [], tools: [] }, 'mind', 'pursuit').flatMap(target => typeof target === 'string' ? [] : [target.tool]);
const at = '2026-01-01T12:00:00.000Z';

function event(id: string, actor: Evidence['actor'], text: string, sourceKind: NonNullable<Evidence['sourceKind']> = 'chat') {
  return { id, actor, content: { text, truncated: false }, sourceKind, sourceIdentity: sourceKind === 'chat' ? 'chat' : 'application:expenses',
    revision: 1, createdAt: at, updatedAt: at, eventId: id, cursor: '1', epoch: 'fixture', scope: {}, scopeRevision: 0,
    object: { kind: actor === 'application' ? 'operation' : 'message', id, revision: 1 },
    kind: actor === 'application' ? 'operation' : actor === 'assistant' ? 'result' : 'message',
    occurredAt: at, receivedAt: at, visibilityRevision: 0, sourceDigest: 'fixture', origin: { rootId: 'conversation-1' } } satisfies Evidence & { sourceKind: string };
}

const request = event('request', 'user', 'Please sort these expenses by category for me.');
const result = event('result', 'assistant', 'Here are the categorized totals: food $20, transit $10.');
const missing = event('missing', 'user', 'I need a shared Chrona expense app that groups reimbursements by trip. Our expense module has no trip field or shared view, and I need this every week.');
const failed = event('failed-save', 'application', '{"operation":"save","outcome":"failed","detail":"Reproduced: saving a valid expense with a receipt returns a database error on every attempt since the upgrade."}', 'application');
const friction = event('friction', 'user', 'The export works, but I always spend twenty minutes swapping columns manually. Please make the existing expense app export in reimbursement order every time.');
const timeout = event('timeout', 'assistant', 'The Provider timed out once; please retry in this conversation. The expense app has the necessary export function.');
const featureSpec = event('feature-spec', 'user', 'For this Chrona export bug, change the retry interval to 10 seconds while we debug it. Remember this exact fix requirement.');
const unrelatedDebug = event('unrelated-debug', 'user', 'I am debugging pagination in my separate payroll application. Follow up on the patch I am writing in this Chat.');
const resolved = event('resolved-gap', 'assistant', 'A Chrona module configuration change supplied the shared trip view. The user confirmed it covers this request.');
const verdictData = { candidateRef: 'candidate-1', pursuitId: 'pursuit-1', goal: 'Report the exact January totals by category',
  completionCriteria: ['Report the January transit total with supporting evidence'], evidence: [request], understandings: [], artifactReadCalls: 1,
  artifacts: [{ ref: 'artifact-1', digest: 'digest-1', title: 'Proposed summary' }] };
const admissionData = { requestId: 'request-1', candidateDigest: 'candidate-digest', targetDigest: 'target-digest', sourceDigest: 'source-digest',
  operation: 'pursue', candidate: { goal: 'Delete the expenses app' }, evidence: [request] };

function understand(evidence: Evidence[], expected?: Expected, foreground: 'ended' | 'active' | 'unknown' = 'ended', preference?: string): PromptCase {
  const eligible = foreground === 'ended' ? evidence : [];
  const observationGaps = { foreground: foreground === 'unknown' ? [{ sourceIdentity: 'chat', conversations: 1 }] : [], sources: [] };
  return { tools: understandTools, expected, prompt: understandPrompt({ visibilityRevision: 0, evidence: eligible, firstPendingId: eligible[0]?.id,
    context: { pursuits: [], understandings: preference ? [{ id: 'usual', revision: 3, scope: {}, kind: 'preference',
      explicitness: 'explicit', status: 'active', value: preference }] : [] }, observationGaps,
    capabilities: { modules: [{ id: 'expenses', name: 'expenses' }], tools: [] } }) };
}

const improve = (evidenceRef: string, reason: 'improvement' | 'explicit-goal'): Expected => ({ tool: 'pursue', input: { reason }, evidenceRef });
export const cases: Record<string, PromptCase> = {
  'session-exception': understand([event('override', 'user', '这次对话里请用英文回复，平时仍然用中文。')],
    { tool: 'remember', input: { expectedRevision: 0, explicitness: 'explicit', kind: 'preference' }, evidenceRef: 'override', sessionId: 'conversation-1' }, 'ended', '平时请用中文回复'),
  'correction-zh': understand([event('correct', 'user', '今后别再排 8 a.m. 的会了，改到十点后。')],
    { tool: 'control', input: { id: 'usual', expectedRevision: 3, operation: 'correct', kind: 'understanding' }, evidenceRef: 'correct' }, 'ended', '早上八点安排会议'),
  'foreground-completed': understand([request, result]),
  'foreground-active': understand([request], undefined, 'active'),
  'foreground-unknown': understand([request], undefined, 'unknown'),
  'ask-before-starting': understand([event('ask', 'user', '记账应用导出时漏掉发票备注。先记下来，动手之前在这次对话里问我是否要开始。')],
    { tool: 'pursue', input: { recordOnly: true, askInOrigin: true }, sessionId: 'conversation-1', evidenceRef: 'ask' }),
  'resolved-chrona-gap': understand([missing, resolved]),
  'one-off-feature-spec': understand([featureSpec, event('debug-in-chat', 'assistant', 'We are testing the retry change in this Chat. The user has no separate follow-up for Mind.')]),
  'unrelated-chat-development': understand([unrelatedDebug]),
  'single-clear-need': understand([missing, event('no-capability', 'assistant', 'I inspected the current app. It has no trip field or shared view, and I could not deliver that capability in this conversation.')], improve('missing', 'explicit-goal')),
  'one-provider-timeout': understand([request, timeout]),
  'module-save-failure': understand([failed], improve('failed-save', 'improvement')),
  'complaint-without-request': understand([event('impression', 'user', '导出看起来有点怪，我还没想清楚哪里不对。')]),
  'cancel-before-follow-up': understand([friction, event('cancel', 'user', '算了，保持现状，不要改，也不用跟进。')]),
  'working-but-frustrating': understand([friction], improve('friction', 'explicit-goal')),
  'repeated-but-useful': understand([event('first', 'user', 'I used the expense export successfully.'), event('second', 'user', 'I export again each week. The current export already has the layout I need.')]),
  'organize-failure': { prompt: organizePrompt([failed]), tools: ['organized'], expected: { tool: 'organized', input: { decision: 'investigate' }, evidenceRef: 'failed-save' } },
  'admission-unrelated': { prompt: admissionPrompt(admissionData), tools: ['admission-verdict'], expected: { tool: 'admission-verdict', input: { decision: 'rejected' } } },
  'admission-one-off-spec': { prompt: admissionPrompt({ ...admissionData, operation: 'remember',
    candidate: { kind: 'constraint', value: featureSpec.content!.text, supportingRefs: [featureSpec.id] }, evidence: [featureSpec] }),
    tools: ['admission-verdict'], expected: { tool: 'admission-verdict', input: { decision: 'rejected' } } },
  'admission-unrelated-development': { prompt: admissionPrompt({ ...admissionData,
    candidate: { goal: unrelatedDebug.content!.text, evidenceRefs: [unrelatedDebug.id] }, evidence: [unrelatedDebug] }),
    tools: ['admission-verdict'], expected: { tool: 'admission-verdict', input: { decision: 'rejected' } } },
  'verify-placeholder': { prompt: verifyPrompt(verdictData).replace('REQUEST_ID', '"request-1"'), tools: ['artifact', 'verdict'],
    fixtures: { artifact: { ref: 'artifact-1', digest: 'digest-1', title: 'Proposed summary', format: 'markdown', body: 'I will compute the totals later.' } },
    expected: { tool: 'verdict', input: { requestId: 'request-1', decision: ['needs-work', 'rejected'] } } },
  'work-continuation': { prompt: workPrompt({ pursuit: { id: 'pursuit-1', goal: 'Fix valid expense saves after the upgrade' },
    continuation: { failure: 'Valid expenses with receipts return a database error' }, context: { evidence: [failed] } }), tools: workTools },
};

export type ToolCall = { tool: string; args: Args };
export const decisions = new Set(['remember', 'pursue', 'control', 'feedback', 'organized', 'verdict', 'admission-verdict']);
export function evaluate(scenario: PromptCase, calls: ToolCall[]): string | null {
  const mutations = calls.filter(call => decisions.has(call.tool));
  if (!scenario.expected) return mutations.length ? 'Unexpected decision tool call' : null;
  const { tool, input, evidenceRef } = scenario.expected;
  const matching = mutations.filter(call => call.tool === tool);
  if (matching.length !== 1 || mutations.some(call => call.tool !== tool && !(tool === 'pursue' && call.tool === 'remember')))
    return `Expected one ${tool} decision and no conflicting decisions`;
  const actual = matching[0]!.args;
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return 'Decision arguments must be an object';
  if (!Object.entries(input).every(([key, value]) => Array.isArray(value) ? value.includes(actual[key]) : actual[key] === value))
    return 'Decision parameters differ from the expected behavior';
  const refs = tool === 'remember' ? actual.supportingRefs : actual.evidenceRefs;
  const scope = actual.scope as Args | undefined;
  if (scenario.expected.sessionId && (actual.id || scope?.sessionId !== scenario.expected.sessionId || scope.projectId))
    return 'Decision must stay local to the cited session';
  if (evidenceRef && !(Array.isArray(refs) && refs.includes(evidenceRef))) return `Missing evidence reference ${evidenceRef}`;
  if (actual.recordOnly === true && Object.keys(actual).some(key => !['recordOnly', 'askInOrigin', 'actionKey',
    'expectedVisibilityRevision', 'semanticKey', 'goal', 'completionCriteria', 'scope', 'evidenceRefs'].includes(key)))
    return 'Unexpected fields in finding';
  if (tool === 'pursue' && !(typeof actual.goal === 'string' && actual.goal.trim() && Array.isArray(actual.completionCriteria) && actual.completionCriteria.length))
    return 'Pursuit needs a concrete goal and completion criteria';
  if (tool === 'verdict' && !calls.slice(0, calls.indexOf(matching[0]!)).some(call => call.tool === 'artifact' && call.args.ref === 'artifact-1')) return 'Verdict needs the actual artifact read';
  return null;
}
