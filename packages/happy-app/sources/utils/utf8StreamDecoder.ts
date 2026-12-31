/**
 * Incremental UTF-8 decoder for byte streams whose chunks can split any character.
 *
 * Hermes ships `TextEncoder` but not `TextDecoder`; `@livekit/react-native` installs a
 * `TextDecoder` polyfill at import time. That polyfill ignores `{ stream: true }` and decodes
 * every chunk independently, so a Chinese character (3 bytes) or emoji (4 bytes) crossing an SSE
 * or fetch chunk boundary turns into U+FFFD and corrupts the live message. Carry the incomplete
 * trailing bytes ourselves and only hand complete code points to `TextDecoder`, which works with
 * both the polyfill and a native streaming implementation.
 */
export class Utf8StreamDecoder {
    private readonly decoder = new TextDecoder();
    private pending = new Uint8Array(0);

    decode(chunk: Uint8Array): string {
        if (chunk.length === 0) return '';
        const bytes = this.pending.length === 0 ? chunk : concatBytes(this.pending, chunk);
        const completeLength = completeUtf8PrefixLength(bytes);
        this.pending = completeLength < bytes.length
            ? bytes.slice(completeLength)
            : new Uint8Array(0);
        if (completeLength === 0) return '';
        return this.decoder.decode(bytes.subarray(0, completeLength));
    }

    /** Flush an incomplete trailing sequence at end-of-stream (decoded as U+FFFD). */
    flush(): string {
        if (this.pending.length === 0) return '';
        const pending = this.pending;
        this.pending = new Uint8Array(0);
        return this.decoder.decode(pending);
    }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

function utf8SequenceLength(lead: number): number {
    if (lead >= 0xc2 && lead <= 0xdf) return 2;
    if (lead >= 0xe0 && lead <= 0xef) return 3;
    if (lead >= 0xf0 && lead <= 0xf4) return 4;
    return 1;
}

/**
 * Index where the last, possibly incomplete, UTF-8 sequence starts. Everything before it is a
 * complete code-point boundary. Invalid trailing bytes are left in the complete prefix so the
 * decoder emits replacements immediately instead of holding them forever.
 */
function completeUtf8PrefixLength(bytes: Uint8Array): number {
    const length = bytes.length;
    if (length === 0) return 0;
    const last = bytes[length - 1]!;
    if (last < 0x80) return length;
    let start = length - 1;
    while (start > 0 && (bytes[start]! & 0xc0) === 0x80) start--;
    const expected = utf8SequenceLength(bytes[start]!);
    if (expected <= 1) return length;
    const available = length - start;
    return available < expected ? start : length;
}
