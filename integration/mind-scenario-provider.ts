import { chrona, ModelError, on } from 'chrona';

type Operation = {
  operationId: string;
  callbacks: string;
  prompt: string;
  lane: string;
  tools?: { name: string; reference: string }[];
  outcome?: { outcome: 'finished' | 'failed'; sessionId: null; error: string | null };
  stops: number;
};
const operations = new Map<string, Operation>();
const declaration = {
  id: 'mind-scenario', name: 'Mind scenario', protocolVersion: 1,
  capabilities: { conversation: true, completion: false, native: false, images: false, interactions: false, resume: true },
  endpoints: { health: 'health', start: 'start', status: 'status', inject: 'inject', abort: 'abort', release: 'release', transcript: 'transcript' },
};

function role(operation: Operation) {
  if (operation.lane === 'foreground') return 'chat';
  if (operation.prompt.startsWith('You are an independent semantic admission verifier.')) return 'admission';
  if (operation.prompt.startsWith('Independently verify the persisted')) return 'verification';
  if (operation.prompt.includes('\n## Assess new evidence\n')) return 'understand';
  return 'worker';
}

on('activated', async () => {
  await chrona.call('agent.register', declaration);
  return {};
});

on('tool', async ({ id, args }) => {
  if (id === 'health') return { result: { name: declaration.name, supportsRunModel: false, complete: false, available: true, sandboxed: false, error: null } };
  if (id === 'start') {
    const operation = { ...args, stops: 0 } as Operation;
    operations.set(operation.operationId, operation);
    return { result: { operationId: operation.operationId } };
  }
  if (id === 'transcript') return { result: [] };
  if (id === 'scenario' && args.operation === 'list') {
    return { result: [...operations.values()].map(operation => ({
      id: operation.operationId, role: role(operation), prompt: operation.prompt,
      tools: operation.tools?.map(tool => tool.name) ?? [], stops: operation.stops, ended: !!operation.outcome,
    })) };
  }
  const operation = operations.get(String(args.operationId));
  if (!operation) throw new ModelError('not_found', 'Unknown fixture operation');
  if (id === 'status') return { result: { operationId: operation.operationId, outcome: operation.outcome ?? null, failure: false } };
  if (id === 'abort') { operation.stops++; return { result: { requested: true } }; }
  if (id === 'release') return { result: { released: true } };
  if (id === 'inject') return { result: { accepted: true } };
  if (args.operation === 'hook') return { result: await chrona.call('runtime-callback.before-agent-start', { callbackId: operation.callbacks }) };
  if (args.operation === 'direct' || args.operation === 'invoke') {
    try {
      if (args.operation === 'direct') {
        const { moduleId, ...input } = args.input as Record<string, unknown>;
        return { result: { reply: await chrona.call({ moduleId: String(moduleId), tool: String(args.tool) }, input) } };
      }
      const tool = operation.tools?.find(tool => tool.name === args.tool);
      if (!tool) throw new ModelError('not_found', `Tool ${args.tool} is not admitted to ${role(operation)}`);
      return { result: { reply: await chrona.invokeDelegated(tool.reference, args.input as Record<string, unknown>, String(args.key)) } };
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      return { result: { failure: { code: error.code, message: error.message } } };
    }
  }
  if (args.operation === 'finish') {
    const failed = args.failed === true;
    operation.outcome = { outcome: failed ? 'failed' : 'finished', sessionId: null, error: failed ? 'Controlled provider failure' : null };
    await chrona.call('runtime-callback.event', { callbackId: operation.callbacks, event: {
      kind: 'settled', operationId: operation.operationId, outcome: operation.outcome,
    } });
    return { result: { ended: true } };
  }
  throw new ModelError('invalid', 'Unknown fixture command');
});
