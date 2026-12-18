import { maxCheckpointChars, maxNoteChars, maxOperations, maxRangeNoteChars } from './edits.js';

export const toolNames = ['context_outline', 'context_read', 'edit_context'].map(name => `mcp__self-edit-context__${name}`);
const id = { type: 'string', minLength: 1, maxLength: 300 };
const text = { type: 'string', minLength: 1, maxLength: maxNoteChars };
const rangeNote = { ...text, maxLength: maxRangeNoteChars };
const rowId = { ...id, description: 'Whole row ID (row:…), without a /b suffix.' };

function object(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const outlineInput = object({
  search: { type: 'string', minLength: 1, maxLength: 256, description: 'Find exact text in originals. Use a hit id and offset with context_read source:original.' },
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
    type: 'array', minItems: 1, maxItems: maxOperations,
    items: { oneOf: [
      object({ checkpoint: { ...text, maxLength: maxCheckpointChars, description: 'One cumulative summary. Aim for 4000–6000 characters. Use alone; replaces old edits. Include decisions, evidence, unresolved work and the next step.' } }, ['checkpoint']),
      object({ fold: { ...id, description: 'Prefer a call:… ID from context_outline.candidates[].fold.' }, note: text }, ['fold', 'note']),
      object({ id: { ...id, description: 'Old assistant text block ID (row:…/bN).' }, replacement: { anyOf: [text, { type: 'null' }] } }, ['id', 'replacement']),
      object({ foldRange: object({ from: rowId, to: rowId, note: rangeNote }, ['from', 'to', 'note']) }, ['foldRange']),
      object({ restore: id }, ['restore']),
    ] },
  },
  apply: id,
});
