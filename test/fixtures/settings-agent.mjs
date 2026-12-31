import readline from 'node:readline';
const models = (process.env.FIXTURE_MODELS ?? 'opus,haiku').split(',');
let model = process.env.FIXTURE_START ?? 'opus',
  effort = 'medium';
let delay = Number(process.env.FIXTURE_DELAY);
const levels = () => (model === 'haiku' ? [] : ['low', 'medium', 'high']);
const opts = () => [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    category: 'model',
    currentValue: model,
    options: models.map((v) => ({ value: v, name: v })),
  },
  ...(levels().length
    ? [
        {
          id: 'effort',
          name: 'Effort',
          type: 'select',
          category: 'thought_level',
          currentValue: effort,
          options: levels().map((v) => ({ value: v, name: v })),
        },
      ]
    : []),
];
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  const ok = (result) => send({ id: m.id, result });
  if (m.method === 'initialize')
    return ok({
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {} } },
      authMethods: [],
    });
  if (m.method === 'session/new') return ok({ sessionId: 'S', configOptions: opts() });
  if (m.method === 'session/resume') return ok({ configOptions: opts() });
  if (m.method === 'session/set_config_option') {
    if (process.env.FIXTURE_HANG) return;
    const { configId, value } = m.params;
    if (configId === 'model') {
      if (!models.includes(value))
        return send({ id: m.id, error: { code: -32602, message: 'unknown model' } });
      model = value;
      if (!levels().includes(effort)) effort = 'medium';
    } else effort = value;
    const reply = { configOptions: opts() };
    if (delay) {
      setTimeout(() => ok(reply), delay);
      delay = 0;
      return;
    }
    return ok(reply);
  }
  if (m.method === 'session/prompt') return ok({ stopReason: 'end_turn' });
  if (m.id !== undefined) ok({});
});
