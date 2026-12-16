import { foldLabel } from './edits.js';
import { archivedBy } from './history.js';
import { blockById, blockLabel, foldResult, hasReminder, pairById, plainText, readableBlock, rowById } from './transcript.js';

function visibleBlock(row, position, edits, preview) {
  const block = row.blocks[position];
  const slot = `${row.id}/b${position}`;
  const edit = edits.find(item => item.kind === 'replace' && item.id === slot
    || item.kind === 'fold' && block.type === 'tool_result' && item.id === `call:${block.tool_use_id}`);
  if (edit?.kind === 'replace') return edit.text ?? '[removed]';
  if (edit?.kind === 'fold') {
    const folded = foldResult(block, foldLabel(edit, edits), edit.keepTrailingWhitespace);
    return readableBlock({ ...block, content: folded.content });
  }
  return preview ? blockLabel(block) : readableBlock(block);
}

function rangeFor(row, edits) {
  return edits.find(edit => edit.kind === 'range' && edit.rows.includes(row.id));
}

export function outline(view, edits, start, limit = 20) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 40) throw new Error('limit must be 1 to 40.');
  const first = start ?? Math.max(0, view.rows.length - limit);
  if (!Number.isSafeInteger(first) || first < 0) throw new Error('start must be a non-negative integer.');
  return {
    totalRows: view.rows.length, start: first, next: first + limit < view.rows.length ? first + limit : null,
    rows: view.rows.slice(first, first + limit).map(row => {
      const range = rangeFor(row, edits);
      const blocks = row.blocks.slice(0, 12).map((block, i) => {
        const checkpoint = archivedBy(view, row, block, edits);
        return {
          id: `${row.id}/b${i}`, originalChars: JSON.stringify(block).length,
          ...(block.type === 'tool_use' ? { call: `call:${block.id}` } : {}),
          ...(block.type === 'tool_result' ? { call: `call:${block.tool_use_id}` } : {}),
          ...(checkpoint ? { foldedUnder: checkpoint.id } : { preview: visibleBlock(row, i, edits, true).slice(0, 110) }),
        };
      });
      return {
        index: row.index, id: row.id, role: row.role, blockCount: row.blocks.length,
        ambiguous: !view.byRow.get(row.id),
        ...(range ? { foldedUnder: range.id } : { blocks }),
      };
    }),
  };
}

function searchable(block) {
  if (plainText(block) && !hasReminder(block.text)) return block.text;
  if (block.type === 'tool_use') return readableBlock(block);
  if (block.type !== 'tool_result') return '';
  try { return foldResult(block).prefix; } catch { return ''; }
}

// One hit per row makes the continuation cursor a simple original row number.
export function searchOriginals(view, query, start = 0, limit = 8) {
  if (typeof query !== 'string' || !query.trim() || query.length > 256) throw new Error('Search with 1–256 literal characters.');
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isInteger(limit) || limit < 1 || limit > 40) throw new Error('Invalid search page.');
  const matches = [];
  for (const row of view.rows.slice(start)) {
    if (row.role === 'system') continue;
    for (const [i, block] of row.blocks.entries()) {
      const text = searchable(block);
      const hit = text.indexOf(query);
      if (hit < 0) continue;
      const offset = Math.max(0, [...text.slice(0, hit)].length - 60);
      matches.push({ row: row.index, id: `${row.id}/b${i}`, offset, excerpt: text.slice(Math.max(0, hit - 40), hit + 100) });
      break;
    }
    if (matches.length === limit) return { matches, next: row.index + 1 < view.rows.length ? row.index + 1 : null };
  }
  return { matches, next: null };
}

function readTarget(view, edits, id) {
  if (typeof id !== 'string') throw new Error('Expected an ID from context_outline.');
  const checkpoint = edits.find(edit => edit.kind === 'checkpoint' && edit.id === id);
  if (checkpoint) return checkpoint.note;
  let row, position;
  if (id.startsWith('call:')) ({ row, position } = pairById(view, id).result);
  else if (id.includes('/b')) ({ row, position } = blockById(view, id));
  else row = rowById(view, id);
  const range = rangeFor(row, edits);
  if (range) return `[folded range ${range.id}] ${range.note}`;
  function working(i) {
    const archived = archivedBy(view, row, row.blocks[i], edits);
    return archived ? `[summarized under ${archived.id}]` : visibleBlock(row, i, edits, false);
  }
  if (position !== undefined) return working(position);
  return row.blocks.map((_, i) => working(i)).join('\n');
}

export function readPage(view, edits, id, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer.');
  const source = readTarget(view, edits, id);
  let index = 0;
  let text = '';
  for (const character of source) {
    if (index >= offset + 4000) return { id, offset, text, next: index };
    if (index >= offset) text += character;
    index++;
  }
  return { id, offset, text, next: null };
}
