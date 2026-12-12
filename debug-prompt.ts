import { cases, evaluate, type ToolCall } from './prompts/cases';

const [name, option, model, ...extra] = Bun.argv.slice(2);
if (name === 'list' && !option) {
  console.log(Object.keys(cases).join('\n'));
} else {
  if (!name || !Object.hasOwn(cases, name) || (option && (option === '--default' ? !!model : option !== '--model' || !model?.includes('/'))) || extra.length) {
    console.error('Usage: bun run debug-prompt list | <case> [--default | --model provider/model]');
    process.exit(2);
  }
  const scenario = cases[name]!;
  if (!option) {
    console.log(scenario.prompt);
    console.error(`\n${Buffer.byteLength(scenario.prompt)} UTF-8 bytes. Tools: ${scenario.tools.join(', ')}`);
  } else {
    if (name === 'work-continuation') throw Error('Work continuation is a preview case; it has no simulated workspace or Author');
    const extension = new URL('./prompts/replay-tools.ts', import.meta.url).pathname;
    const child = Bun.spawn(['pi', '--mode', 'json', '--no-session', '--no-builtin-tools', '--no-extensions', '--no-mcp',
      '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-approve', '--offline', '--system-prompt', 'You are Chrona Mind.',
      '--extension', extension, ...(model ? ['--model', model] : []), '--', scenario.prompt], {
      stdout: 'pipe', stderr: 'inherit', env: { ...process.env, MIND_PROMPT_CASE: name },
    });
    const signals = AbortSignal.timeout(120_000);
    signals.addEventListener('abort', () => child.kill());
    const output = await new Response(child.stdout).text();
    if (await child.exited || signals.aborted) throw Error('Pi replay failed or exceeded two minutes');
    const calls: ToolCall[] = [];
    const turns: { model: string; usage?: Record<string, number> }[] = [];
    let assistant: { stopReason?: string; errorMessage?: string; content?: unknown[] } | undefined;
    for (const line of output.split('\n').filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.type === 'tool_execution_start') {
        const name = String(event.toolName);
        if (!name.startsWith('m_mind_')) throw Error(`Unexpected replay tool: ${name}`);
        calls.push({ tool: name.slice('m_mind_'.length).replaceAll('_', '-'), args: event.args });
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        assistant = event.message;
        turns.push({ model: event.message.model, usage: event.message.usage });
      }
    }
    if (!assistant || assistant.errorMessage || ['error', 'aborted', 'length'].includes(assistant.stopReason ?? ''))
      throw Error(assistant?.errorMessage ?? 'Pi did not finish the replay');
    const failure = evaluate(scenario, calls);
    console.log(JSON.stringify({ case: name, turns, calls, reply: assistant.content?.filter(part => (part as {type: string}).type === 'text'), passed: !failure, failure }, null, 2));
    if (failure) process.exitCode = 1;
  }
}
