import type { ChatBinding } from './binding.js';
import { publish } from './tools.js';

// A dedicated output contract for the paid creation turn. Never use general
// console output as a fallback. Only these two fields may cross into the chat.
// Restrict the wire shape too, so JSON.parse cannot hide duplicate fields.
const greetingField = String.raw`"public_greeting"\s*:\s*"(?:[^"\\]|\\.)*"`;
const keyField = String.raw`"request_key"\s*:\s*"hello:[a-f0-9-]{36}"`;
const envelope = new RegExp(
  String.raw`^\s*\{\s*(?:${greetingField}\s*,\s*${keyField}|${keyField}\s*,\s*${greetingField})\s*\}\s*$`,
  'u',
);

export function publishIntroduction(
  binding: ChatBinding | undefined,
  key: string,
  output?: string,
  warn: (line: string) => void = console.warn,
) {
  function invalid() {
    warn('Приветствие не опубликовано, неверный формат.');
    return false;
  }
  if (
    !binding?.agentFence ||
    binding.runtime.task ||
    binding.runtime.role === 'Assistant'
  )
    return false;
  if (!output || output.length > 4096) return invalid();
  const body = /^\s*```json[ \t]*\r?\n([\s\S]*)\r?\n```\s*$/u.exec(output)?.[1] ?? output;
  if (!envelope.test(body)) return invalid();
  try {
    const { public_greeting: text, request_key } = JSON.parse(body);
    if (
      request_key !== key ||
      !text.trim() ||
      text.length > 500 ||
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)
    )
      return invalid();
    // A queued Owner prompt might already be active by the time the startup
    // promise settles. The greeting is never a response to that prompt.
    const runtime = { ...binding.runtime, greetingKey: key, promptIds: () => [] };
    publish({ ...binding, runtime }, { request_key: key, text });
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return invalid();
    return false;
  }
}
