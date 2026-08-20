// Minimal reproduction — TrailingAssistantGuard never runs for most agents:
//   1. it is skipped entirely when the agent has no input processors (any Anthropic model), and
//   2. even with input processors, it is skipped for any model id that is not Claude 4.6.
//
// No API key: `fetch` is stubbed and answers exactly like api.anthropic.com — the 400
// "does not support assistant message prefill" when the conversation ends on an assistant
// message, a normal answer otherwise. Each row prints the message roles of the request that
// actually went out.
import { createAnthropic } from '@ai-sdk/anthropic';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { z } from 'zod';

const PREFILL_ERROR = JSON.stringify({
  type: 'error',
  error: {
    type: 'invalid_request_error',
    message: 'This model does not support assistant message prefill. The conversation must end with a user message.',
  },
  request_id: 'req_stubbed',
});

// Stands in for api.anthropic.com, applying the same rule the real API applies.
const stubAnthropic = (sent) => async (_url, init) => {
  const body = JSON.parse(init.body);
  sent.push(body.messages.map((message) => message.role).join(' > '));

  const headers = { 'content-type': 'application/json', 'request-id': 'req_stubbed' };
  if (body.messages.at(-1)?.role === 'assistant') return new Response(PREFILL_ERROR, { status: 400, headers });

  return new Response(
    JSON.stringify({
      id: 'msg_stubbed',
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [{ type: 'text', text: '{"status":"completed","summary":"done"}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 10 },
    }),
    { status: 200, headers },
  );
};

// A conversation whose last message is an assistant turn: a replayed thread, or any step that
// follows a provider-executed tool. Nothing about it is invalid — the guard exists to make it work.
const CONVERSATION = [
  { role: 'user', content: 'Do the task, then report.' },
  { role: 'assistant', content: 'Task done: the order was placed.' },
];

// The provider-native structured output path: a schema, no `structuredOutput.model`, no
// `jsonPromptInjection` — exactly the case TrailingAssistantGuard is written for.
const STRUCTURED_OUTPUT = { schema: z.object({ status: z.string(), summary: z.string() }) };

// Any processor at all. It does nothing; its mere presence changes whether the guard runs.
const noopProcessor = { id: 'noop', processInputStep() {} };

const run = async ({ modelId, withInputProcessor }) => {
  const sent = [];
  const agent = new Agent({
    id: 'repro',
    name: 'repro',
    instructions: 'Report what happened.',
    model: createAnthropic({ apiKey: 'sk-not-used', fetch: stubAnthropic(sent) })(modelId),
    mastra: new Mastra({ logger: false }),
    ...(withInputProcessor ? { inputProcessors: [noopProcessor] } : {}),
  });

  try {
    await agent.generate(CONVERSATION, { structuredOutput: STRUCTURED_OUTPUT });
    return { sent, failed: false };
  } catch {
    return { sent, failed: true };
  }
};

const CASES = [
  { modelId: 'claude-opus-4-6', withInputProcessor: false },
  { modelId: 'claude-opus-4-6', withInputProcessor: true },
  { modelId: 'claude-opus-5', withInputProcessor: false },
  { modelId: 'claude-opus-5', withInputProcessor: true },
];

console.log('model              input processors  request sent                 guard    run');
console.log('─'.repeat(88));

for (const testCase of CASES) {
  const { sent, failed } = await run(testCase);
  const guarded = sent.some((roles) => roles.endsWith('user') && roles.includes('assistant'));

  console.log(
    [
      testCase.modelId.padEnd(18),
      (testCase.withInputProcessor ? 'yes' : 'no').padEnd(17),
      (sent.at(-1) ?? '(none)').padEnd(28),
      (guarded ? 'ran' : 'SKIPPED').padEnd(8),
      failed ? '400 prefill error' : 'ok',
    ].join(''),
  );
}

console.log(
  '\nOnly `claude-opus-4-6` WITH an input processor gets the guard. Expected: all four rows\n' +
    'append the user message and succeed — none of these conversations is invalid.\n',
);
