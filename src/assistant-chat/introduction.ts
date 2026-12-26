import type { ChatBinding } from './binding.js';
import { publish } from './tools.js';

// A dedicated output contract for the paid creation turn. Never use general
// console output as a fallback. Only these two fields may cross into the chat.
// Restrict the wire shape too, so JSON.parse cannot hide duplicate fields.
const envelope =
  /^\s*\{\s*"public_greeting"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*"request_key"\s*:\s*"hello:[a-f0-9-]{36}"\s*\}\s*$/u;

export function publishIntroduction(
  binding: ChatBinding | undefined,
  key: string,
  output?: string,
) {
  if (
    !binding?.agentFence ||
    binding.runtime.task ||
    binding.runtime.role === 'Assistant' ||
    !output ||
    output.length > 4096 ||
    !envelope.test(output)
  )
    return false;
  try {
    const { public_greeting: text, request_key } = JSON.parse(output);
    if (
      request_key !== key ||
      !text.trim() ||
      text.length > 500 ||
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)
    )
      return false;
    // A queued Owner prompt might already be active by the time the startup
    // promise settles. The greeting is never a response to that prompt.
    const runtime = { ...binding.runtime, greetingKey: key, promptIds: () => [] };
    publish({ ...binding, runtime }, { request_key: key, text });
    return true;
  } catch {
    return false;
  }
}
