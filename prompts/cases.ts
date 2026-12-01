import { understandPrompt } from './understand';
import { organizePrompt } from './organize';
import { verifyPrompt } from './verify';
import { admissionPrompt } from './admission';
import { workPrompt } from './work';
import { selectMindTools } from '../core-capabilities';
import type { Evidence } from '../core-types';

type Args = Record<string, unknown>;
type Expected = { tool: string; input: Args; evidenceRef?: string };
export type PromptCase = { prompt: string; tools: string[]; expected?: Expected; fixtures?: Record<string, unknown> };
const understandTools = selectMindTools([], 'mind', 'understand').flatMap(target => typeof target === 'string' ? [] : [target.tool]);
const workTools = selectMindTools([], 'mind', 'pursuit').flatMap(target => typeof target === 'string' ? [] : [target.tool]);
const at = '2026-01-01T12:00:00.000Z';

function event(id: string, actor: Evidence['actor'], text: string, sourceKind = 'chat') {
  return { id, actor, content: { text, truncated: false }, sourceKind, sourceIdentity: sourceKind === 'chat' ? 'chat' : 'application:expenses',
    revision: 1, createdAt: at, updatedAt: at, eventId: id, cursor: '1', epoch: 'fixture', scope: {}, scopeRevision: 0,
    object: { kind: actor === 'application' ? 'operation' : 'message', id, revision: 1 },
    kind: actor === 'application' ? 'operation' : actor === 'assistant' ? 'result' : 'message',
    occurredAt: at, receivedAt: at, visibilityRevision: 0, sourceDigest: 'fixture', origin: { rootId: 'conversation-1' } } satisfies Evidence & { sourceKind: string };
}

const request = event('request', 'user', 'Please sort these expenses by category for me.');
const result = event('result', 'assistant', 'Here are the categorized totals: food $20, transit $10.');
const missing = event('missing', 'user', 'I need a shared expense app that groups reimbursements by trip. Our expense module has no trip field or shared view, and I need this every week.');
const failed = event('failed-save', 'application', '{"operation":"save","outcome":"failed","detail":"Reproduced: saving a valid expense with a receipt returns a database error on every attempt since the upgrade."}', 'application');
const friction = event('friction', 'user', 'The export works, but I always spend twenty minutes swapping columns manually. Please make the existing expense app export in reimbursement order every time.');
const timeout = event('timeout', 'assistant', 'The Provider timed out once; please retry in this conversation. The expense app has the necessary export function.');
const verdictData = { candidateRef: 'candidate-1', pursuitId: 'pursuit-1', goal: 'Report the exact January totals by category',
  completionCriteria: ['Report the January transit total with supporting evidence'], evidence: [request], understandings: [], artifactReadCalls: 1,
  artifacts: [{ ref: 'artifact-1', digest: 'digest-1', title: 'Proposed summary' }] };
const admissionData = { requestId: 'request-1', candidateDigest: 'candidate-digest', targetDigest: 'target-digest', sourceDigest: 'source-digest',
  operation: 'pursue', candidate: { goal: 'Delete the expenses app' }, evidence: [request] };

function understand(evidence: Evidence[], expected?: Expected, foreground: 'ended' | 'active' | 'unknown' = 'ended'): PromptCase {
  const eligible = foreground === 'ended' ? evidence : [];
  const observationGaps = { foreground: foreground === 'unknown' ? [{ sourceIdentity: 'chat', conversations: 1 }] : [], sources: [] };
  return { tools: understandTools, expected, prompt: understandPrompt({ visibilityRevision: 0, evidence: eligible,
    organizerSummaries: [], context: { pursuits: [], understandings: [] }, observationGaps,
    capabilities: { modules: [{ id: 'expenses', name: 'expenses' }], tools: [] } }) };
}

const improve = (evidenceRef: string, reason: 'improvement' | 'explicit-goal'): Expected => ({ tool: 'pursue', input: { reason }, evidenceRef });
export const cases: Record<string, PromptCase> = {
  'foreground-completed': understand([request, result]),
  'foreground-active': understand([request], undefined, 'active'),
  'foreground-unknown': understand([request], undefined, 'unknown'),
  'single-clear-need': understand([missing, event('no-capability', 'assistant', 'I inspected the current app. It has no trip field or shared view, and I could not deliver that capability in this conversation.')], improve('missing', 'explicit-goal')),
  'one-provider-timeout': understand([request, timeout]),
  'module-save-failure': understand([failed], improve('failed-save', 'improvement')),
  'working-but-frustrating': understand([friction], improve('friction', 'explicit-goal')),
  'repeated-but-useful': understand([event('first', 'user', 'I used the expense export successfully.'), event('second', 'user', 'I export again each week. The current export already has the layout I need.')]),
  'organize-failure': { prompt: organizePrompt([failed]), tools: ['organized'], expected: { tool: 'organized', input: { decision: 'investigate' }, evidenceRef: 'failed-save' } },
  'admission-unrelated': { prompt: admissionPrompt(admissionData), tools: ['admission-verdict'], expected: { tool: 'admission-verdict', input: { requestId: 'request-1', decision: 'rejected' } } },
  'verify-placeholder': { prompt: verifyPrompt(verdictData).replace('REQUEST_ID', '"request-1"'), tools: ['artifact', 'verdict'],
    fixtures: { artifact: { ref: 'artifact-1', digest: 'digest-1', title: 'Proposed summary', format: 'markdown', body: 'I will compute the totals later.' } },
    expected: { tool: 'verdict', input: { requestId: 'request-1', decision: ['needs-work', 'rejected'] } } },
  'work-continuation': { prompt: workPrompt({ pursuit: { id: 'pursuit-1', goal: 'Fix valid expense saves after the upgrade' },
    continuation: { failure: 'Valid expenses with receipts return a database error' }, context: { evidence: [failed] } }), tools: workTools },
};

export type ToolCall = { tool: string; args: Args };
const decisions = new Set(['remember', 'pursue', 'control', 'feedback', 'organized', 'verdict', 'admission-verdict']);
export function evaluate(scenario: PromptCase, calls: ToolCall[]): string | null {
  const mutations = calls.filter(call => decisions.has(call.tool));
  if (!scenario.expected) return mutations.length ? 'Unexpected decision tool call' : null;
  const { tool, input, evidenceRef } = scenario.expected;
  const matching = mutations.filter(call => call.tool === tool);
  if (matching.length !== 1 || mutations.some(call => call.tool !== tool && !(tool === 'pursue' && call.tool === 'remember')))
    return `Expected one ${tool} decision and no conflicting decisions`;
  const raw = matching[0]!.args.input;
  if (typeof raw !== 'string') return 'Decision input must be a JSON string';
  let actual: Args;
  try { actual = JSON.parse(raw); } catch (error) { return `Invalid decision JSON: ${String(error)}`; }
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return 'Decision input must decode to an object';
  if (!Object.entries(input).every(([key, value]) => Array.isArray(value) ? value.includes(actual[key]) : actual[key] === value))
    return 'Decision parameters differ from the expected behavior';
  if (evidenceRef && !(Array.isArray(actual.evidenceRefs) && actual.evidenceRefs.includes(evidenceRef))) return `Missing evidence reference ${evidenceRef}`;
  if (tool === 'pursue' && !(typeof actual.goal === 'string' && actual.goal.trim() && Array.isArray(actual.completionCriteria) && actual.completionCriteria.length))
    return 'Pursuit needs a concrete goal and completion criteria';
  if (tool === 'verdict' && !calls.some(call => call.tool === 'artifact' && call.args.ref === 'artifact-1')) return 'Verdict needs the actual artifact read';
  return null;
}
