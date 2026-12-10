// Keeps the last `limit` bytes pushed to it; older bytes are dropped as new ones arrive.
export function createTail(limit: number): { push(chunk: Buffer): void; toString(): string } {
  let chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk: Buffer): void {
      const kept = chunk.length > limit ? chunk.subarray(chunk.length - limit) : chunk;
      chunks.push(kept);
      size += kept.length;
      while (size > limit) {
        const excess = size - limit;
        if (chunks[0].length <= excess) {
          size -= chunks[0].length;
          chunks.shift();
        } else {
          chunks[0] = chunks[0].subarray(excess);
          size -= excess;
        }
      }
    },
    toString(): string {
      chunks = [Buffer.concat(chunks)];
      return chunks[0].toString('utf8');
    },
  };
}
