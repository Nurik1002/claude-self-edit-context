// Claude vision limits: https://platform.claude.com/docs/en/build-with-claude/vision
const standard = { edge: 1568, tokens: 1568 };
const highResolution = { edge: 2576, tokens: 4784 };

function limitsFor(model) {
  // Claude 4.7+ uses the larger grid. Unknown deployment aliases get the
  // larger allowance too. Older IDs put the version before the family name.
  const parts = typeof model === 'string' ? model.toLowerCase().replaceAll('.', '-').split('-') : [];
  const family = parts.indexOf('claude') + 1;
  if (!family) return highResolution;
  const version = Number(parts[family]) ? family : family + 1;
  const major = Number(parts[version]);
  const next = parts[version + 1];
  const minor = next?.length === 8 ? 0 : Number(next) || 0; // A date is not a minor version.
  return major < 4 || (major === 4 && minor < 7) ? standard : highResolution;
}

// Decode only a header window, aligned to a base64 group. JPEG comments and
// metadata can be large, so skip to the next marker by byte offset.
function headerAt(data, offset = 0) {
  const start = Math.floor(offset / 3) * 4;
  return atob(data.slice(start, start + 48)).slice(offset % 3);
}

function bytes(header) {
  return new DataView(Uint8Array.from(header, c => c.charCodeAt(0)).buffer);
}

function jpegSize(data) {
  let offset = 2;
  for (let markers = 0; markers < 128; markers++) {
    const segment = bytes(headerAt(data, offset));
    if (segment.getUint8(0) !== 0xff) return;
    const marker = segment.getUint8(1);
    if (marker === 0xff) { offset++; continue; }
    if (marker === 0xda || marker === 0xd9) return; // Start of scan or end of image.
    const length = segment.getUint16(2);
    if (length < 2) return;
    // Start-of-frame markers, excluding Huffman tables, extensions and DAC.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) return;
      return [segment.getUint16(7), segment.getUint16(5)];
    }
    offset += 2 + length;
  }
}

function webpSize(header, view) {
  const format = header.slice(12, 16);
  if (format === 'VP8 ' && header.startsWith('\x9d\x01\x2a', 23)) {
    return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
  }
  if (format === 'VP8L' && view.getUint8(20) === 0x2f) {
    const packed = view.getUint32(21, true);
    return [1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff)];
  }
  if (format === 'VP8X') {
    // Canvas dimensions are stored as two little-endian 24-bit values minus one.
    return [24, 27].map(i => 1 + view.getUint16(i, true) + view.getUint8(i + 2) * 65536);
  }
}

function dimensions(source) {
  if (source?.type !== 'base64' || typeof source.data !== 'string') return;
  try {
    const header = headerAt(source.data);
    if (header.startsWith('\xff\xd8')) return jpegSize(source.data);
    const view = bytes(header);
    if (header.startsWith('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR')) return [view.getUint32(16), view.getUint32(20)];
    if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return [view.getUint16(6, true), view.getUint16(8, true)];
    if (header.startsWith('RIFF') && header.startsWith('WEBP', 8)) return webpSize(header, view);
  } catch {
    // Invalid base64 or a truncated header. Budget conservatively below.
  }
}

// Find the largest aspect-preserving size that fits both limits. Claude
// rounds half-pixels to even and pads each edge to a whole 28-pixel tile.
function visualTokens(size, limits) {
  const long = Math.max(...size);
  const short = Math.min(...size);
  function cost(edge) {
    const scaled = short * edge / long;
    const floor = Math.floor(scaled);
    const rounded = scaled - floor === 0.5 && floor % 2 === 0 ? floor : Math.round(scaled);
    return Math.ceil(edge / 28) * Math.max(1, Math.ceil(rounded / 28));
  }
  let low = 1;
  let high = Math.min(long, limits.edge);
  if (cost(high) <= limits.tokens) return cost(high);
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (cost(mid) <= limits.tokens) low = mid;
    else high = mid;
  }
  return cost(low);
}

// This copy is for sizing only. Traverse content blocks, never tool inputs or
// arbitrary JSON that happens to contain a field named "type".
export function historyBudget(messages, model) {
  const limits = limitsFor(model);
  const images = { count: 0, estimatedTokens: 0, fallbackCount: 0 };
  function withoutImages(content) {
    if (!Array.isArray(content)) return content;
    const retained = [];
    for (const block of content) {
      if (block?.type === 'image') {
        const size = dimensions(block.source);
        images.count++;
        if (size?.every(edge => edge > 0)) images.estimatedTokens += visualTokens(size, limits);
        else { images.estimatedTokens += limits.tokens; images.fallbackCount++; }
      } else if (block?.type === 'tool_result' && Array.isArray(block.content)) {
        retained.push({ ...block, content: withoutImages(block.content) });
      } else if (block?.type === 'document' && block.source?.type === 'content') {
        retained.push({ ...block, source: { ...block.source, content: withoutImages(block.source.content) } });
      } else retained.push(block);
    }
    return retained;
  }
  const rows = messages.map(row => ({ ...row, content: withoutImages(row.content) }));
  return { textChars: JSON.stringify(rows).length, images: images.count ? images : undefined };
}
