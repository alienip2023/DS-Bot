// Shared plain-text tool result shape. Kept as a zero-dependency leaf so modules
// below tools.js (secrets.js) can use it without importing tools.js.
export const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }
