import manifest from '../module.json';
import { cases } from './cases';

type Tool = { name: string; label: string; description: string; parameters: Record<string, unknown>;
  execute(callId: string, args: Record<string, unknown>): Promise<{ content: { type: 'text'; text: string }[]; details: unknown }> };

export default function registerReplayTools(pi: { registerTool(tool: Tool): void }) {
  const scenario = cases[process.env.MIND_PROMPT_CASE ?? ''];
  if (!scenario) throw Error('Unknown Mind replay case');
  for (const name of scenario.tools) {
    const contract = manifest.tools.find(tool => tool.name === name);
    if (!contract) throw Error(`Missing Mind tool definition: ${name}`);
    pi.registerTool({ name: `m_mind_${name.replaceAll('-', '_')}`, label: `Mind ${name}`, description: contract.description,
      parameters: contract.parameters,
      async execute(_callId, args) {
        const details = name === 'context' ? { understandings: [], pursuits: [] }
          : scenario.fixtures?.[name] ?? (typeof args.input === 'string' ? { outcome: 'recorded-in-fixture' } : { error: 'No fixture result for this read' });
        return { content: [{ type: 'text', text: JSON.stringify({ json: JSON.stringify(details) }) }], details };
      } });
  }
}
