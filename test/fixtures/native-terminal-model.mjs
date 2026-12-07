import { createServer } from 'node:http';

/** Find how the harness presented an MCP tool to the model: Claude's flat name, or Codex's namespace + name. */
function locateTool(tools, suffix) {
  for (const tool of tools ?? []) {
    if (typeof tool?.name === 'string' && tool.name.endsWith(suffix) && !Array.isArray(tool.tools)) {
      const at = tool.name.lastIndexOf('__');
      return { name: tool.name, namespace: undefined, base: at >= 0 ? tool.name.slice(at + 2) : tool.name };
    }
    if (Array.isArray(tool?.tools)) {
      const inner = tool.tools.find(item => typeof item?.name === 'string' && item.name.endsWith(suffix));
      if (inner) return { name: inner.name, namespace: tool.name, base: inner.name };
    }
  }
  return undefined;
}

/**
 * fleet: optional script for the Fleet native tools. A prompt containing `fleet.trigger` makes the model call, one per
 * turn step, fleet_coordinator, then fleet_status_publish, then the Ours send_message to the coordinator CID it was told.
 */
export function nativeTerminalModel({ replyTo, fleet } = {}) {
  const fleetSteps = [];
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
    const wakes = raw.split('A peer sent mail to this session on ours.network').length - 1;
    // Only the conversation's own model turns (they carry tools); Claude also streams auxiliary tool-less requests.
    const fleetTurn = fleet && Array.isArray(body.tools) && body.tools.length > 0 && ((raw.includes(fleet.trigger) && fleetSteps.length < 3)
      || (fleetSteps.length === 3 && fleet.wakesBeforeReply !== undefined && wakes > fleet.wakesBeforeReply));
    if (fleetSteps.length === 3 && fleet && fleet.wakesBeforeReply === undefined) fleet.wakesBeforeReply = wakes;
    if (fleetTurn) {
      const step = ['fleet_coordinator', 'fleet_status_publish', 'send_message', 'get_messages'][fleetSteps.length];
      const located = (step === 'send_message' || step === 'get_messages'
        ? locateTool((body.tools ?? []).filter(tool => !String(tool?.name).includes('fleet')), step) : locateTool(body.tools, step))
        // Claude Code defers MCP tool schemas (tool search), so the request may not list them; its canonical names still call.
        ?? (req.url.startsWith('/v1/messages') ? { name: `mcp__${step.startsWith('fleet_') ? 'ours-fleet' : 'ours'}__${step}`, deferred: true } : undefined);
      const input = step === 'fleet_coordinator' || step === 'get_messages' ? {} : step === 'fleet_status_publish'
        ? { kind: 'update', title: fleet.title, body: 'Published by the native terminal itself.', request_key: 'native-fixture-1' }
        : { contact: fleet.coordinatorCid, text: fleet.message };
      fleetSteps.push({ step, located });
      if (located) {
        const emitAnthropic = value => res.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
        const emit = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
        if (req.url.startsWith('/v1/messages')) {
          const usage = { input_tokens: 1, output_tokens: 1 };
          emitAnthropic({ type: 'message_start', message: { id: 'msg_fleet', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
          emitAnthropic({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_fleet_' + fleetSteps.length, name: located.name, input: {} } });
          emitAnthropic({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
          emitAnthropic({ type: 'content_block_stop', index: 0 });
          emitAnthropic({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage });
          emitAnthropic({ type: 'message_stop' });
        } else {
          const id = 'resp_' + calls.length;
          const item = { type: 'function_call', id: 'fc_fleet_' + fleetSteps.length, call_id: 'fleet_' + fleetSteps.length,
            name: located.base, ...(located.namespace ? { namespace: located.namespace } : {}), arguments: JSON.stringify(input), status: 'completed' };
          emit({ type: 'response.created', response: { id, status: 'in_progress', output: [] } });
          emit({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } });
          emit({ type: 'response.output_item.done', output_index: 0, item });
          emit({ type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
        }
        res.end();
        return;
      }
    }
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
  return { server, calls, cancelled, fleetSteps, hold() { paused = Promise.withResolvers(); },
    release() { paused?.resolve(); paused = undefined; } };
}
