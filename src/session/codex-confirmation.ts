/** Only a fieldless confirmation can be answered from a permission card. */
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function codexConfirmation(params: Record<string, unknown>): boolean {
  const schema = params.requestedSchema;
  const meta = params._meta;
  return params.mode === 'form' && record(schema) && schema.type === 'object'
    && record(schema.properties) && Object.keys(schema.properties).length === 0
    && (schema.required === undefined || (Array.isArray(schema.required) && !schema.required.length))
    && (meta == null || (record(meta) && !meta.codex_requires_user_input
      && (meta.codex_approval_kind === undefined || meta.codex_approval_kind === 'mcp_tool_call')));
}

export function confirmationResponse(action: 'accept' | 'decline' | 'cancel') {
  return { action, content: action === 'accept' ? {} : null, _meta: null };
}
