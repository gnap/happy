import { existsSync, readFileSync, rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { claudeAttachmentBlocks, claudeUserContent } from './attachments';

describe('Claude attachment content', () => {
    it('keeps supported images as image blocks', () => {
        const blocks = claudeAttachmentBlocks([{
            name: 'photo.png',
            size: 3,
            mimeType: 'image/png',
            data: Buffer.from('png').toString('base64'),
        }]);

        expect(blocks).toEqual([{
            type: 'image',
            source: {
                type: 'base64',
                media_type: 'image/png',
                data: Buffer.from('png').toString('base64'),
            },
        }]);
    });

    it('writes a non-image file and names its path in a text block', () => {
        const data = Buffer.from('hello from a file');
        const blocks = claudeAttachmentBlocks([{
            name: '../notes.txt',
            size: data.length,
            mimeType: 'text/plain',
            data: data.toString('base64'),
        }]);

        expect(blocks).toHaveLength(1);
        const block = blocks[0] as { type: string; text: string };
        expect(block.type).toBe('text');
        expect(block.text).toContain('notes.txt');
        const path = block.text.match(/\[Attached file: ([^ ]+)/)?.[1];
        expect(path).toBeDefined();
        expect(existsSync(path!)).toBe(true);
        expect(readFileSync(path!, 'utf8')).toBe('hello from a file');
        rmSync(path!, { force: true });
    });

    it('treats an unsupported image type as a file', () => {
        const blocks = claudeAttachmentBlocks([{
            name: 'drawing.svg',
            size: 4,
            mimeType: 'image/svg+xml',
            data: Buffer.from('<svg').toString('base64'),
        }]);

        expect((blocks[0] as { type: string }).type).toBe('text');
    });

    it('keeps plain prompts as strings', () => {
        expect(claudeUserContent('hello', undefined)).toBe('hello');
    });
});
