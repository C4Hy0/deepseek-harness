/**
 * Public-API synchronous Zstandard frame decoder fallback.
 * @module dsh-session-persistence-jsonl/zstd-public-decoder
 */

import { zstdDecompressSync } from 'node:zlib'
import type { ZstdFrameDecoder, ZstdFrameRange } from './zstd.ts'

/** Multi-frame adapter built exclusively from Node's supported one-shot API. */
export class PublicZstdFrameDecoder implements ZstdFrameDecoder {
  private started = false
  private closed = false

  /** @inheritdoc */
  public *decode(source: Buffer, frames: readonly ZstdFrameRange[]): Generator<Buffer, void, void> {
    if (this.started) throw new Error('Zstandard frame decoder was already started')
    if (this.closed) throw new Error('cannot start a closed Zstandard frame decoder')
    this.started = true
    try {
      for (const { start, end } of frames) {
        let decoded: Buffer
        try {
          decoded = zstdDecompressSync(source.subarray(start, end))
        } catch (error) {
          throw new Error(`corrupt Zstandard session log: frame at byte ${start} failed validation`, {
            cause: error,
          })
        }
        yield decoded
      }
    } finally {
      this.close()
    }
  }

  /** Decode one frame; the one-shot API needs all of its bytes at once. */
  public *decodeSlices(slices: Iterable<Buffer>): Generator<Buffer, void, void> {
    if (this.closed) throw /* plain-error: The frame decoder's caller classifies damage. */ new Error('cannot decode with a closed Zstandard frame decoder')
    yield zstdDecompressSync(Buffer.concat([...slices].map(slice => Buffer.from(slice))))
  }

  /** @inheritdoc */
  close(): void {
    this.closed = true
  }
}
