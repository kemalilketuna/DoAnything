export const MAX_FRAME = 64 * 1024 * 1024;

export function encodeFrame(obj: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(obj));
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length, true);
  out.set(body, 4);
  return out;
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) (out.set(c, o), (o += c.length));
  return out;
}

// Chunks are only concatenated once a whole frame has arrived (linear copying).
export function createFrameDecoder(onMessage: (msg: unknown) => void): { push(chunk: Uint8Array): void } {
  let chunks: Uint8Array[] = [];
  let total = 0;
  let need = -1; // body length of the current frame, -1 until the prefix is known
  const td = new TextDecoder();
  return {
    push(chunk) {
      chunks.push(chunk);
      total += chunk.length;
      for (;;) {
        if (need < 0) {
          if (total < 4) return;
          const buf = concat(chunks, total);
          chunks = [buf];
          need = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, true);
          if (need > MAX_FRAME) throw new Error(`frame too large: ${need} bytes`);
        }
        if (total < 4 + need) return;
        const buf = concat(chunks, total);
        const msg = JSON.parse(td.decode(buf.subarray(4, 4 + need)));
        const rest = buf.subarray(4 + need);
        chunks = rest.length ? [rest] : [];
        total = rest.length;
        need = -1;
        onMessage(msg);
      }
    },
  };
}

// The CLI socket's wire format: one JSON object per '\n'-terminated line. `onLine` returning true stops reading
// the rest of the chunk (the caller has closed the socket). push throws once an unfinished line passes `max` chars.
export function createLineDecoder(onLine: (line: string) => boolean | void, max = MAX_FRAME): { push(chunk: string): void } {
  let buf = '';
  return {
    push(chunk) {
      let i;
      // only the new chunk is searched, so a long line costs linear time, not a rescan per chunk
      while ((i = chunk.indexOf('\n')) >= 0) {
        const line = buf + chunk.slice(0, i);
        buf = '';
        chunk = chunk.slice(i + 1);
        if (onLine(line) === true) return;
      }
      buf += chunk;
      if (buf.length > max) throw new Error(`line too long: over ${max} chars`);
    },
  };
}
