const id = { type: 'string', minLength: 1, maxLength: 300 };
const text = { type: 'string', minLength: 1, maxLength: 2000 };

function object(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const outlineInput = object({
  start: { type: 'integer', minimum: 0, description: 'First row (zero-based). Defaults to the latest page.' },
  limit: { type: 'integer', minimum: 1, maximum: 40 },
});

export const readInput = object({
  id,
  source: { type: 'string', enum: ['working', 'original'] },
  offset: { type: 'integer', minimum: 0, description: 'Unicode code points.' },
}, ['id']);

export const editInput = object({
  dryRun: { type: 'boolean' },
  operations: {
    type: 'array', minItems: 1, maxItems: 24,
    items: { oneOf: [
      object({ fold: id, note: text }, ['fold', 'note']),
      object({ id, replacement: { anyOf: [text, { type: 'null' }] } }, ['id', 'replacement']),
      object({ foldRange: object({ from: id, to: id, note: text }, ['from', 'to', 'note']) }, ['foldRange']),
      object({ restore: id }, ['restore']),
    ] },
  },
  apply: id,
});
