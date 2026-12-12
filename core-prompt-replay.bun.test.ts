import { expect, test } from 'bun:test';
import { cases, evaluate, type ToolCall } from './prompts/cases';
import registerReplayTools from './prompts/replay-tools';
import manifest from './module.json';

test('replay checks observable decisions and the cited evidence', () => {
  const scenario = cases['module-save-failure']!;
  const input = { reason: 'improvement', evidenceRefs: ['failed-save'], goal: 'Restore expense saves', completionCriteria: ['A valid expense is saved'] };
  const call = (value: unknown) => ({ tool: 'pursue', args: value as ToolCall['args'] });
  expect(evaluate(scenario, [call(input)])).toBeNull();
  expect(evaluate(scenario, [call({ ...input, evidenceRefs: ['invented'] })])).toContain('Missing evidence');
  expect(evaluate(scenario, [call(null)])).toContain('must be an object');
  expect(evaluate(cases['foreground-completed']!, [call(input)])).toContain('Unexpected');
  expect(evaluate(cases['foreground-unknown']!, [])).toBeNull();
  expect(scenario.prompt).toContain('QQ request-status');
  for (const name of ['complaint-without-request', 'cancel-before-follow-up']) {
    expect(evaluate(cases[name]!, [])).toBeNull();
    expect(evaluate(cases[name]!, [call(input)])).toContain('Unexpected');
  }
});

test('[MIND-044] an override stays in the cited session, ignoring empty optional IDs as the runtime does', () => {
  const check = (scope: object) => evaluate(cases['session-exception']!, [{ tool: 'remember', args: {
    expectedRevision: 0, id: '', kind: 'preference', explicitness: 'explicit', supportingRefs: ['override'], scope, value: 'English',
  } }]);
  expect(check({ projectId: '', sessionId: 'conversation-1' })).toBeNull();
  expect(check({})).toContain('local');
  expect(check({ sessionId: 'another' })).toContain('local');
});

test('[MIND-011] wait for a decision in the original chat without starting work', () => {
  const finding = { recordOnly: true, askInOrigin: true, scope: { sessionId: 'conversation-1' }, actionKey: 'ask-user',
    expectedVisibilityRevision: 0, semanticKey: 'notes', goal: 'Missing notes', completionCriteria: ['Notes exported'], evidenceRefs: ['ask'] };
  const check = (args: Record<string, unknown>) => evaluate(cases['ask-before-starting']!, [{ tool: 'pursue', args }]);
  expect(check(finding)).toBeNull();
  expect(check({ ...finding, reason: 'explicit-goal' })).toContain('Unexpected fields');
  expect(check({ ...finding, recordOnly: false })).toContain('parameters differ');
});

test('replay hands Pi the production Mind schema and returns a fixture without calling Mind', async () => {
  const saved = process.env.MIND_PROMPT_CASE;
  process.env.MIND_PROMPT_CASE = 'verify-placeholder';
  try {
    const tools: Parameters<Parameters<typeof registerReplayTools>[0]['registerTool']>[0][] = [];
    registerReplayTools({ registerTool: tool => tools.push(tool) });
    const artifact = tools.find(tool => tool.name === 'm_mind_artifact')!;
    expect(artifact.parameters).toEqual(manifest.tools.find(tool => tool.name === 'artifact')!.parameters);
    expect((await artifact.execute('fixture', { ref: 'artifact-1' })).details).toEqual(cases['verify-placeholder']!.fixtures!.artifact);
    const verdict = tools.find(tool => tool.name === 'm_mind_verdict')!;
    expect((await verdict.execute('fixture', { requestId: 'request-1', decision: 'needs-work' })).details)
      .toEqual({ outcome: 'recorded-in-fixture' });
  } finally {
    if (saved === undefined) delete process.env.MIND_PROMPT_CASE;
    else process.env.MIND_PROMPT_CASE = saved;
  }
});


test('[MIND-010] [MIND-011] replay rejects grounded one-off specs, unrelated debugging and resolved gaps', () => {
  for (const id of ['resolved-chrona-gap', 'one-off-feature-spec', 'unrelated-chat-development']) {
    const scenario = cases[id]!;
    expect(evaluate(scenario, [])).toBeNull();
    for (const tool of ['remember', 'pursue']) expect(evaluate(scenario, [{ tool, args: {} }])).toContain('Unexpected');
  }
  for (const id of ['admission-one-off-spec', 'admission-unrelated-development']) {
    const scenario = cases[id]!;
    expect(evaluate(scenario, [{ tool: 'admission-verdict', args: { decision: 'rejected' } }])).toBeNull();
    expect(evaluate(scenario, [{ tool: 'admission-verdict', args: { decision: 'accepted' } }])).toContain('parameters differ');
  }
});

test('[MIND-002] context tool declares the integer bounds enforced by the service', () => {
  const context = manifest.tools.find(tool => tool.name === 'context');
  expect(context?.parameters.properties).toMatchObject({
    limit: { type: 'integer', minimum: 1, maximum: 100 }, maxBytes: { type: 'integer', minimum: 512, maximum: 32768 },
  });
  expect(context?.parameters.required).toEqual([]);
});
