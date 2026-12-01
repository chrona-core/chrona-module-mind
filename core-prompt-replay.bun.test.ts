import { expect, test } from 'bun:test';
import { cases, evaluate } from './prompts/cases';
import registerReplayTools from './prompts/replay-tools';
import manifest from './module.json';

test('replay checks observable decisions and the cited evidence', () => {
  const scenario = cases['module-save-failure']!;
  const input = { reason: 'improvement', evidenceRefs: ['failed-save'], goal: 'Restore expense saves', completionCriteria: ['A valid expense is saved'] };
  const call = (value: unknown) => ({ tool: 'pursue', args: { input: JSON.stringify(value) } });
  expect(evaluate(scenario, [call(input)])).toBeNull();
  expect(evaluate(scenario, [call({ ...input, evidenceRefs: ['invented'] })])).toContain('Missing evidence');
  expect(evaluate(scenario, [call(null)])).toContain('decode to an object');
  expect(evaluate(cases['foreground-completed']!, [call(input)])).toContain('Unexpected');
  expect(evaluate(cases['foreground-unknown']!, [])).toBeNull();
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
  } finally {
    if (saved === undefined) delete process.env.MIND_PROMPT_CASE;
    else process.env.MIND_PROMPT_CASE = saved;
  }
});
