# TrailingAssistantGuard never runs (Anthropic assistant-message prefill 400)

Minimal reproduction for `@mastra/core`: a conversation whose last message is an assistant
message is sent to Anthropic as-is, and the call fails with a non-retryable 400:

```
This model does not support assistant message prefill. The conversation must end with a user message.
```

`TrailingAssistantGuard` exists to prevent exactly this, but two independent gates keep it from
running in the common cases.

## Run it

No API key needed — `fetch` is stubbed: it rejects when the conversation ends on an assistant
message and answers normally otherwise, which makes the guard's presence or absence observable
without a network call. (The stub applies that rule unconditionally; on the real API we have only
observed the rejection while programmatic tool calling was active — see *Why it matters in
production*. What this reproduction demonstrates is which configurations get the guard at all.)

```bash
npm install
npm start
```

## Actual behavior

```
model              input processors  request sent                 guard    run
────────────────────────────────────────────────────────────────────────────────────────
claude-opus-4-6   no               user > assistant            SKIPPED 400 prefill error
claude-opus-4-6   yes              user > assistant > user     ran     ok
claude-opus-5     no               user > assistant            SKIPPED 400 prefill error
claude-opus-5     yes              user > assistant            SKIPPED 400 prefill error
```

Only one of the four configurations is protected.

## Expected behavior

All four rows behave like row 2: the guard appends its user message, the request is accepted, and
the run returns its parsed object. None of these conversations is invalid — a trailing assistant
message is what you get from a replayed thread, or from any step following a provider-executed
tool — and nothing about the agent's processor list or the model's version number should decide
whether the protection applies.

## Where it comes from

**Gate 1 — the runner is skipped when the agent has no input processors.** The guard is appended
inside `ProcessorRunner.runProcessInputStep`, but the runner is only constructed when the user
configured at least one input processor (`packages/core/src/agent/.../agentic-execution`, in the
built output `agent-*.js`):

```js
const inputStepProcessors = [...(inputProcessors || []), ...(options?.prepareStep ? [new PrepareStepProcessor(...)] : [])];
if (inputStepProcessors && inputStepProcessors.length > 0) {
  const processorRunner = new ProcessorRunner({ inputProcessors: inputStepProcessors, ... });
  // ...runProcessInputStep — where TrailingAssistantGuard would be appended
}
```

An agent declared without processors — the default — therefore never gets the guard, on any model.
Adding a processor that does nothing at all (row 2) is enough to turn the protection on.

**Gate 2 — the guard is gated on Claude 4.6 model ids.** Inside the runner
(`packages/core/src/processors/runner.ts`):

```ts
const processors =
  stepInput.model && isMaybeClaude46(stepInput.model)
    ? [...this.inputProcessors, new TrailingAssistantGuard()]
    : this.inputProcessors;
```

with (`packages/core/src/processors/trailing-assistant-guard.ts`):

```ts
const CLAUDE_46_PATTERN = /[^0-9]4[.-]6/;
// ...
return provider.startsWith('anthropic') && CLAUDE_46_PATTERN.test(modelId);
```

`claude-opus-5` does not match `/[^0-9]4[.-]6/`, so newer Anthropic models lose the guard even
when the runner does execute (row 4). Every new Anthropic release silently re-opens the hole.

## Why it matters in production

Over the last 7 days, 7 of our 315 structured agent runs (~2%) died on this 400. Every failure we
traced had an active code-execution container: the model had made a programmatic tool call, and
Anthropic rejects assistant prefill while programmatic tool calling is in play. The failing call is
`isRetryable: false`, so each occurrence takes the whole run down; a scheduled reprise usually
carries the work forward on a later attempt, so the cost is a lost run and a delay rather than a
permanent block.

The framework-level problem is the one this reproduction isolates: on `claude-opus-5` the guard
that exists to prevent that request shape is never wired in, so nothing stops the request from
being formed in the first place.

`PrefillErrorHandler` recovers from this reactively, but it is opt-in: it must be wired into
`errorProcessors` **and** `maxProcessorRetries` must be set, otherwise `maxErrorProcessorRetries`
defaults to no retries and the handler's `{ retry: true }` is ignored.

## What the reproduction does

`repro.mjs` builds the same agent four times — `claude-opus-4-6` / `claude-opus-5`, with and
without a no-op input processor — calls `generate()` with a trailing-assistant conversation and a
`structuredOutput.schema` (no `structuredOutput.model`, no `jsonPromptInjection`: the
provider-native response-format path), and prints the message roles of the request that actually
reached the stubbed Anthropic endpoint.

## Environment

- `@mastra/core` 1.60.0 (also reproduced on 1.50.0; the gating code is unchanged on `main`)
- `@ai-sdk/anthropic` 3.0.x, `ai` 6.0.x
- Node 22, Linux
