import { describe, expect, it } from 'vitest';
import { Utf8StreamDecoder } from './utf8StreamDecoder';

const encoder = new TextEncoder();

function decodeInChunks(text: string, chunkSize: number): string {
    const bytes = encoder.encode(text);
    const decoder = new Utf8StreamDecoder();
    let out = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
        out += decoder.decode(bytes.subarray(i, i + chunkSize));
    }
    return out + decoder.flush();
}

describe('Utf8StreamDecoder', () => {
    it('keeps Chinese text intact when every multi-byte character is split', () => {
        const text = '你好世界，这是一段中文流式文本。';
        for (let chunkSize = 1; chunkSize <= 5; chunkSize++) {
            expect(decodeInChunks(text, chunkSize)).toBe(text);
        }
    });

    it('keeps mixed Chinese, emoji and ASCII intact across arbitrary chunk sizes', () => {
        const text = '开始 🚀 中间 🎉 结束\n{"content":"中文"}';
        for (let chunkSize = 1; chunkSize <= 7; chunkSize++) {
            expect(decodeInChunks(text, chunkSize)).toBe(text);
        }
    });

    it('emits replacement characters for genuinely invalid or truncated input', () => {
        const decoder = new Utf8StreamDecoder();
        expect(decoder.decode(new Uint8Array([0x41, 0xff, 0x42]))).toBe('A\ufffdB');
        expect(decoder.decode(new Uint8Array([0xe4, 0xb8]))).toBe('');
        expect(decoder.flush()).toBe('\ufffd');
    });
});
