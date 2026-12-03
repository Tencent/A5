# `@a5/llm-adapter`

In-process protocol adapters for LLM SDK transports.

The first adapter lets application code keep using the official Anthropic
TypeScript SDK while sending requests to an OpenAI-compatible Chat Completions
endpoint:

```ts
import Anthropic from '@anthropic-ai/sdk';
import { createAnthropicToOpenAIChatFetch } from '@a5/llm-adapter';

const client = new Anthropic({
  // Required by the SDK, but replaced before the upstream request.
  apiKey: 'adapter',
  baseURL: 'https://llm-adapter.invalid',
  fetch: createAnthropicToOpenAIChatFetch({
    // Service root; the adapter appends /v1/chat/completions.
    baseURL: 'https://api.openai.com',
    apiKey: process.env.OPENAI_API_KEY,
  }),
});

const message = await client.messages.create({
  model: 'gpt-5',
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'Hello' }],
});
```

The adapter converts both directions:

- Anthropic Messages request → OpenAI Chat Completions request
- OpenAI Chat Completions JSON → Anthropic Message JSON
- OpenAI streaming SSE → Anthropic Messages SSE
- Anthropic `tool_use` / `tool_result` ↔ OpenAI function tool calls
- OpenAI usage and finish reasons → Anthropic usage and stop reasons
- OpenAI error responses → Anthropic error envelopes

`/v1/messages/count_tokens` returns `501 Not Implemented`; callers should use
their normal local-estimation fallback.

The package uses Web `fetch`, `Response`, `ReadableStream`, and
`TransformStream`. It has no web-server or OpenAI SDK dependency.
