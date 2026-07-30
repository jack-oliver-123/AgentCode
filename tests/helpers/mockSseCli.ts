import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';

const PORT = Number.parseInt(process.env['AGENTCODE_MOCK_SSE_PORT'] ?? '0', 10);
const CHUNK_DELAY_MS = Number.parseInt(process.env['AGENTCODE_MOCK_SSE_DELAY_MS'] ?? '700', 10);
const URL_FILE = process.env['AGENTCODE_MOCK_SSE_URL_FILE'];
const REQUEST_LOG_FILE = process.env['AGENTCODE_MOCK_SSE_REQUEST_LOG'];
const PIN_UPDATE_GATE_FILE = process.env['AGENTCODE_MOCK_SSE_PIN_UPDATE_GATE_FILE'];
const CHILD_STEER_GATE_FILE = process.env['AGENTCODE_MOCK_SSE_CHILD_STEER_GATE_FILE'];
const TRACE_REQUESTS = process.env['AGENTCODE_MOCK_SSE_TRACE'] === '1';
const RUNTIME_QUEUE_HOLD_MS = 30_000;
const RUNTIME_QUEUE_PROMPT = 'runtime e2e task';
const FIRST_REPLY_CHUNKS = [
  [...Array.from({ length: 12 }, (_value, index) => `FIRST-LONG-LINE-${index}`), 'streammarker partial'].join(
    '\n',
  ),
  [...Array.from({ length: 20 }, (_value, index) => `FIRST-LONG-TAIL-${index}`), 'streammarker first answer'].join(
    '\n',
  ),
] as const;
const FIRST_REPLY = FIRST_REPLY_CHUNKS.join('\n');
const SECOND_REPLY = [
  ...Array.from({ length: 24 }, (_value, index) => `SECOND-LONG-LINE-${index}`),
  'I remember first answer.',
].join('\n');
const TOOL_FIXTURE_PATH = 'tool-fixture.txt';
const TOOL_FIXTURE_TEXT = 'fixture says tool loop works';
const TOOL_FINAL_REPLY = `Tool summary: ${TOOL_FIXTURE_TEXT}.`;
const PROJECT_RULE_MARKER = 'TASK09_E2E_PROJECT_RULE';
const RESUME_REPLY = 'Resume context is active.';
const PREFERENCE_REPLY = 'Preference recorded.';
const TASK18_COMMIT_REPLY = 'TASK18_SHARED_COMMIT_COMPLETE';
const TASK18_PIN_OLD_REPLY = 'TASK18_PIN_OLD_RUN_COMPLETE';
const TASK18_PIN_NEW_REPLY = 'TASK18_PIN_NEW_RUN_COMPLETE';
const TASK18_PIN_RESOURCE_CALL_ID = 'call-task18-pin-resource';
const TASK18_CHILD_TRANSIENT = 'TASK18_CHILD_TRANSIENT_TRACE';
const TASK18_CHILD_COMMAND_CALL_ID = 'call-task18-child-command';
const TASK18_RECOVER_REPLY = 'TASK18_RECOVER_POLL_COMPLETE';
const TASK18_NEW_PACKAGE_REPLY = 'TASK18_NEW_PACKAGE_POLL_COMPLETE';
const NOTE_OPERATION_REPLY = JSON.stringify([
  {
    op: 'add',
    level: 'project',
    title: 'Avoid any',
    filename: 'no-any',
    summary: 'Do not use the any type',
    type: 'feedback',
    body: 'Do not use the any type in this project.',
  },
]);
const REVIEW_REPLY = JSON.stringify({ findings: [], summary: '未发现符合报告阈值的问题。' });

let requestSequence = 0;

const server = createServer(async (request, response) => {
  const requestId = ++requestSequence;
  const body = await readRequestBody(request);
  logRequest(request.url, body);
  traceRequest(requestId, 'received', body);

  if (request.url?.endsWith('/chat/completions') === true) {
    await writeOpenAIStream(response, body);
    traceRequest(requestId, 'completed', body);
    return;
  }

  if (request.url?.endsWith('/messages') === true) {
    await writeAnthropicStream(response, body);
    traceRequest(requestId, 'completed', body);
    return;
  }

  response.writeHead(404, { 'content-type': 'text/plain' });
  response.end('not found');
});

function traceRequest(requestId: number, phase: 'received' | 'completed', rawBody: string): void {
  if (!TRACE_REQUESTS) return;
  const binding = latestSkillInvocationBinding(rawBody);
  const toolCall = selectOpenAIToolCall(rawBody);
  const marker =
    binding?.arguments.includes('first-child') === true
      ? 'first-child'
      : binding?.arguments.includes('stop-child') === true
        ? 'stop-child'
        : binding?.arguments.includes('queued-child') === true
          ? 'queued-child'
          : 'none';
  process.stderr.write(
    `[mock-sse] request=${requestId} phase=${phase} binding=${binding?.name ?? 'none'} marker=${marker} tool=${toolCall?.name ?? 'none'}\n`,
  );
}

function logRequest(url: string | undefined, rawBody: string): void {
  if (REQUEST_LOG_FILE === undefined) return;

  let body: unknown = rawBody;
  try {
    body = JSON.parse(rawBody) as unknown;
  } catch {
    // Preserve malformed request evidence without interrupting the mock server.
  }
  appendFileSync(REQUEST_LOG_FILE, `${JSON.stringify({ createdAt: Date.now(), url, body })}\n`, 'utf8');
}

server.listen(PORT, '127.0.0.1', () => {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Mock SSE server did not bind to a TCP port.');
  }

  const url = `http://127.0.0.1:${address.port}`;
  if (URL_FILE !== undefined) {
    writeFileSync(URL_FILE, `${url}\n`, 'utf8');
  }

  process.stdout.write(`${url}\n`);
});

process.once('SIGTERM', closeServerAndExit);
process.once('SIGINT', closeServerAndExit);

async function writeOpenAIStream(response: ServerResponse, rawBody: string): Promise<void> {
  response.writeHead(200, streamHeaders());

  const toolCall = selectOpenAIToolCall(rawBody);
  if (toolCall !== undefined) {
    await writeOpenAIToolCall(response, toolCall);
    return;
  }

  const reply = chooseReply(rawBody);
  const chunks = splitReply(reply);
  const chunkDelayMs = hasLastUserText(rawBody, RUNTIME_QUEUE_PROMPT)
    ? RUNTIME_QUEUE_HOLD_MS
    : CHUNK_DELAY_MS;
  for (const [index, chunk] of chunks.entries()) {
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, finish_reason: null }] })}\n\n`);
    if (index < chunks.length - 1) {
      await delayWhileOpen(response, chunkDelayMs);
      if (response.destroyed) return;
    }
  }

  response.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
  response.write('data: [DONE]\n\n');
  response.end();
}

interface OpenAIToolCallSpec {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly leadingContent?: string;
  readonly leadingDelayMs?: number;
  readonly argumentDelayMs?: number;
  readonly argumentGateFile?: string;
}

async function writeOpenAIToolCall(response: ServerResponse, call: OpenAIToolCallSpec): Promise<void> {
  const argumentsText = JSON.stringify(call.arguments);
  const splitAt = Math.max(1, Math.ceil(argumentsText.length / 2));
  if (call.leadingContent !== undefined) {
    response.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: call.leadingContent }, finish_reason: null }] })}\n\n`,
    );
    await delay(call.leadingDelayMs ?? CHUNK_DELAY_MS);
  }
  response.write(
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: call.id,
                type: 'function',
                function: {
                  name: call.name,
                  arguments: argumentsText.slice(0, splitAt),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  if (call.argumentGateFile !== undefined) {
    await waitForFile(call.argumentGateFile, 30_000);
  } else {
    await delay(call.argumentDelayMs ?? CHUNK_DELAY_MS);
  }
  response.write(
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                function: {
                  arguments: argumentsText.slice(splitAt),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  response.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
  response.write('data: [DONE]\n\n');
  response.end();
}

async function writeAnthropicStream(response: ServerResponse, rawBody: string): Promise<void> {
  const reply = chooseReply(rawBody);
  response.writeHead(200, streamHeaders());
  response.write(
    'event: message_start\ndata: {"type":"message_start","message":{"role":"assistant","content":[]}}\n\n',
  );

  const chunks = splitReply(reply);
  for (const [index, chunk] of chunks.entries()) {
    response.write(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunk } })}\n\n`,
    );
    if (index < chunks.length - 1) {
      await delayWhileOpen(response, CHUNK_DELAY_MS);
      if (response.destroyed) return;
    }
  }

  response.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n');
  response.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  response.end();
}

function chooseReply(rawBody: string): string {
  if (rawBody.includes('<frozen-diff>')) {
    return REVIEW_REPLY;
  }
  if (isMemoryMaintenanceRequest(rawBody)) {
    return NOTE_OPERATION_REPLY;
  }
  if (hasCurrentInvocationToolResult(rawBody, TASK18_CHILD_COMMAND_CALL_ID)) {
    return childSummary(latestSkillInvocationBinding(rawBody)?.arguments ?? 'unknown');
  }
  if (!rawBody.includes(PROJECT_RULE_MARKER)) {
    return 'Project rule marker is missing.';
  }
  if (hasLastUserText(rawBody, 'after resume')) {
    return RESUME_REPLY;
  }
  if (hasLastUserText(rawBody, 'remember: never use')) {
    return PREFERENCE_REPLY;
  }
  if (hasCurrentInvocationToolResult(rawBody, TASK18_PIN_RESOURCE_CALL_ID)) {
    return TASK18_PIN_OLD_REPLY;
  }
  const binding = latestSkillInvocationBinding(rawBody);
  if (binding?.name === 'commit') {
    return TASK18_COMMIT_REPLY;
  }
  if (binding?.name === 'pin') {
    return binding.arguments.includes('new-run') ? TASK18_PIN_NEW_REPLY : TASK18_PIN_OLD_REPLY;
  }
  if (binding?.name === 'recover') {
    return TASK18_RECOVER_REPLY;
  }
  if (binding?.name === 'newskill') {
    return TASK18_NEW_PACKAGE_REPLY;
  }
  if (hasToolResultContext(rawBody)) {
    return TOOL_FINAL_REPLY;
  }

  return hasSecondTurnContext(rawBody) ? SECOND_REPLY : FIRST_REPLY;
}

function isMemoryMaintenanceRequest(rawBody: string): boolean {
  return rawBody.includes('生成记忆操作') && rawBody.includes('用户级 MEMORY.md');
}

function hasLastUserText(rawBody: string, text: string): boolean {
  return matchesMessage(parseMessages(rawBody).at(-1), 'user', text);
}

function selectOpenAIToolCall(rawBody: string): OpenAIToolCallSpec | undefined {
  if (hasFixtureQuestion(rawBody) && !hasToolResultContext(rawBody)) {
    return {
      id: 'call-read-fixture',
      name: 'read_file',
      arguments: { path: TOOL_FIXTURE_PATH },
    };
  }

  const binding = latestSkillInvocationBinding(rawBody);
  if (
    binding?.name === 'pin' &&
    binding.arguments.includes('old-run') &&
    !hasCurrentInvocationToolResult(rawBody, TASK18_PIN_RESOURCE_CALL_ID)
  ) {
    return {
      id: TASK18_PIN_RESOURCE_CALL_ID,
      name: 'read_skill_resource',
      arguments: { name: 'pin', path: 'guide.txt', mode: 'content' },
      ...(binding.arguments.includes('old-run') && PIN_UPDATE_GATE_FILE !== undefined
        ? { argumentGateFile: PIN_UPDATE_GATE_FILE }
        : {}),
    };
  }

  if (binding?.name === 'test' && !hasCurrentInvocationToolResult(rawBody, TASK18_CHILD_COMMAND_CALL_ID)) {
    return {
      id: TASK18_CHILD_COMMAND_CALL_ID,
      name: 'run_command',
      arguments: { command: 'node -e "console.log(\'TASK18_TOOL_OK\')"' },
      leadingContent: TASK18_CHILD_TRANSIENT,
      leadingDelayMs: binding.arguments.includes('stop-child') ? 30_000 : CHUNK_DELAY_MS,
      argumentDelayMs: 0,
      ...(binding.arguments.includes('first-child') && CHILD_STEER_GATE_FILE !== undefined
        ? { argumentGateFile: CHILD_STEER_GATE_FILE }
        : {}),
    };
  }

  return undefined;
}

function childSummary(argumentsText: string): string {
  if (argumentsText.includes('first-child')) return 'TASK18_CHILD_FIRST_SUMMARY';
  if (argumentsText.includes('queued-child')) return 'TASK18_CHILD_QUEUED_SUMMARY';
  if (argumentsText.includes('stop-child')) return 'TASK18_CHILD_STOP_UNEXPECTED_SUMMARY';
  return 'TASK18_CHILD_SUMMARY';
}

function hasFixtureQuestion(rawBody: string): boolean {
  const messages = parseMessages(rawBody);
  const lastMessage = messages.at(-1);
  return matchesMessage(lastMessage, 'user', 'fixture') && hasTools(rawBody);
}

function hasToolResultContext(rawBody: string): boolean {
  return parseMessages(rawBody).some(
    (message) => isOpenAIToolResultMessage(message) || isAnthropicToolResultMessage(message),
  );
}

function hasCurrentInvocationToolResult(rawBody: string, toolCallId: string): boolean {
  const messages = parseMessages(rawBody);
  const bindingIndex = latestSkillInvocationMessageIndex(messages);
  if (bindingIndex < 0) return false;
  return messages.slice(bindingIndex + 1).some((message) => {
    if (typeof message !== 'object' || message === null) return false;
    const candidate = message as { role?: unknown; tool_call_id?: unknown };
    return candidate.role === 'tool' && candidate.tool_call_id === toolCallId;
  });
}

interface SkillInvocationBinding {
  readonly name: string;
  readonly packageHash: string;
  readonly arguments: string;
}

function latestSkillInvocationBinding(rawBody: string): SkillInvocationBinding | undefined {
  const messages = parseMessages(rawBody);
  const messageIndex = latestSkillInvocationMessageIndex(messages);
  return messageIndex < 0 ? undefined : parseSkillInvocationBinding(messages[messageIndex]);
}

function latestSkillInvocationMessageIndex(messages: readonly unknown[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (parseSkillInvocationBinding(messages[index]) === undefined) continue;
    const superseded = messages.slice(index + 1).some((message) => {
      if (typeof message !== 'object' || message === null) return false;
      const candidate = message as { role?: unknown; content?: unknown };
      return (
        candidate.role === 'user' &&
        typeof candidate.content === 'string' &&
        !candidate.content.includes('<steer-guidance>')
      );
    });
    return superseded ? -1 : index;
  }
  return -1;
}

function parseSkillInvocationBinding(message: unknown): SkillInvocationBinding | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const candidate = message as { role?: unknown; content?: unknown };
  if (candidate.role !== 'user' || typeof candidate.content !== 'string') return undefined;
  for (const line of candidate.content.split(/\r?\n/u)) {
    if (!line.includes('"schema":"agentcode-skill-invocation-v1"')) continue;
    try {
      const parsed = JSON.parse(line) as {
        schema?: unknown;
        name?: unknown;
        packageHash?: unknown;
        bindings?: { arguments?: unknown };
      };
      if (
        parsed.schema === 'agentcode-skill-invocation-v1' &&
        typeof parsed.name === 'string' &&
        typeof parsed.packageHash === 'string' &&
        typeof parsed.bindings?.arguments === 'string'
      ) {
        return {
          name: parsed.name,
          packageHash: parsed.packageHash,
          arguments: parsed.bindings.arguments,
        };
      }
    } catch {
      // Ignore non-binding JSON embedded in user content.
    }
  }
  return undefined;
}

function isOpenAIToolResultMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) {
    return false;
  }

  const candidate = message as { role?: unknown; tool_call_id?: unknown; content?: unknown };
  return (
    candidate.role === 'tool' &&
    candidate.tool_call_id === 'call-read-fixture' &&
    includesFixtureText(candidate.content)
  );
}

function isAnthropicToolResultMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) {
    return false;
  }

  const candidate = message as { role?: unknown; content?: unknown };
  if (candidate.role !== 'user' || !Array.isArray(candidate.content)) {
    return false;
  }

  return candidate.content.some((block) => {
    if (typeof block !== 'object' || block === null) {
      return false;
    }

    const toolResult = block as { type?: unknown; tool_use_id?: unknown; content?: unknown };
    return (
      toolResult.type === 'tool_result' &&
      toolResult.tool_use_id === 'call-read-fixture' &&
      includesFixtureText(toolResult.content)
    );
  });
}

function includesFixtureText(content: unknown): boolean {
  return typeof content === 'string' && content.includes(TOOL_FIXTURE_TEXT);
}

function hasSecondTurnContext(rawBody: string): boolean {
  const messages = parseMessages(rawBody);
  if (messages.length < 3) {
    return false;
  }

  const recentMessages = messages.slice(-3);
  return (
    matchesMessage(recentMessages[0], 'user') &&
    matchesMessage(recentMessages[1], 'assistant', FIRST_REPLY) &&
    matchesMessage(recentMessages[2], 'user', 'second')
  );
}

function parseMessages(rawBody: string): unknown[] {
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (typeof parsed !== 'object' || parsed === null || !('messages' in parsed)) {
      return [];
    }

    const messages = (parsed as { messages?: unknown }).messages;
    return Array.isArray(messages) ? messages : [];
  } catch {
    return [];
  }
}

function hasTools(rawBody: string): boolean {
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (typeof parsed !== 'object' || parsed === null || !('tools' in parsed)) {
      return false;
    }

    return Array.isArray((parsed as { tools?: unknown }).tools);
  } catch {
    return false;
  }
}

function matchesMessage(message: unknown, role: string, contentIncludes?: string): boolean {
  if (typeof message !== 'object' || message === null) {
    return false;
  }

  const candidate = message as { role?: unknown; content?: unknown };
  if (candidate.role !== role || typeof candidate.content !== 'string') {
    return false;
  }

  return contentIncludes === undefined || candidate.content.toLowerCase().includes(contentIncludes.toLowerCase());
}

function splitReply(reply: string): string[] {
  if (reply === FIRST_REPLY) return [...FIRST_REPLY_CHUNKS];
  const midpoint = Math.ceil(reply.length / 2);
  return [reply.slice(0, midpoint), reply.slice(midpoint)];
}

function streamHeaders(): Record<string, string> {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  };
}

function closeServerAndExit(): void {
  server.close(() => process.exit(0));
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return Buffer.concat(chunks).toString('utf8');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function delayWhileOpen(response: ServerResponse, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      response.off('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    response.once('close', finish);
  });
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for E2E gate: ${path}`);
    await delay(25);
  }
}
