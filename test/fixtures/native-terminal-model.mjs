import { createServer } from 'node:http';

export function nativeTerminalModel({ replyTo } = {}) {
  const calls = [];
  const cancelled = [];
  let paused;
  let requestedInbox = false;
  let replied = false;
  const server = createServer(async (req, res) => {
    if (!req.url.split('?')[0].endsWith('/responses') && !req.url.split('?')[0].endsWith('/messages')) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = JSON.parse(raw);
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', id: 'msg_auth', model: body.model, role: 'assistant',
        content: [{ type: 'text', text: 'Fixture ready' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
      return;
    }
    calls.push(raw);
    if (paused) {
      res.once('close', () => { if (!res.writableEnded) cancelled.push(raw); });
      await paused.promise;
      if (res.destroyed) return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const text = 'Native fixture response.';
    const wake = raw.includes('A peer sent mail to this session on ours.network');
    const readInbox = wake && !requestedInbox;
    const sendReply = !readInbox && replyTo && !replied && raw.includes('first native wake fixture');
    if (readInbox) requestedInbox = true;
    if (sendReply) replied = true;
    const toolInput = sendReply ? { contact: replyTo, text: 'reply from the same native conversation' } : {};
    const toolName = sendReply ? 'send_message' : 'get_messages';
    const useTool = readInbox || sendReply;
    const emit = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
    const emitAnthropic = value => res.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
    if (req.url.startsWith('/v1/messages')) {
      const usage = { input_tokens: 1, output_tokens: 1 };
      emitAnthropic({ type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant',
        model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
      const content_block = useTool
        ? { type: 'tool_use', id: 'toolu_native_' + toolName, name: 'mcp__ours__' + toolName, input: {} }
        : { type: 'text', text: '' };
      const delta = useTool ? { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) } : { type: 'text_delta', text };
      emitAnthropic({ type: 'content_block_start', index: 0, content_block });
      emitAnthropic({ type: 'content_block_delta', index: 0, delta });
      emitAnthropic({ type: 'content_block_stop', index: 0 });
      emitAnthropic({ type: 'message_delta', delta: { stop_reason: useTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage });
      emitAnthropic({ type: 'message_stop' });
    } else {
      const id = 'resp_' + calls.length;
      const item = useTool
        ? { type: 'function_call', id: 'fc_native_' + toolName, call_id: 'native_' + toolName,
            name: toolName, namespace: 'mcp__ours', arguments: JSON.stringify(toolInput), status: 'completed' }
        : { type: 'message', id: 'msg_' + calls.length, role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text }] };
      emit({ type: 'response.created', response: { id, status: 'in_progress', output: [] } });
      emit({ type: 'response.output_item.added', output_index: 0,
        item: useTool ? { ...item, arguments: '' } : { ...item, content: [] } });
      emit({ type: 'response.output_item.done', output_index: 0, item });
      emit({ type: 'response.completed', response: { id, status: 'completed', output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    }
    res.end();
  });
  return { server, calls, cancelled, hold() { paused = Promise.withResolvers(); },
    release() { paused?.resolve(); paused = undefined; } };
}
