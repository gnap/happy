import { readFile, rm } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { happyAttachmentBlocks } from './attachments';

describe('happyAttachmentBlocks', () => {
    it('keeps supported images as image blocks', () => {
        const data = Buffer.from('png').toString('base64');
        expect(happyAttachmentBlocks([{
            name: 'photo.png',
            size: 3,
            mimeType: 'image/png',
            data,
        }])).toEqual([{ type: 'image', mimeType: 'image/png', data }]);
    });

    it('writes a non-image file and names its path in a text block', async () => {
        const data = Buffer.from('hello from a file');
        const blocks = happyAttachmentBlocks([{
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
        expect(await readFile(path!, 'utf8')).toBe('hello from a file');
        await rm(path!, { force: true });
    });

    it('treats an unsupported image type as a file', () => {
        const blocks = happyAttachmentBlocks([{
            name: 'drawing.svg',
            size: 4,
            mimeType: 'image/svg+xml',
            data: Buffer.from('<svg').toString('base64'),
        }]);
        expect((blocks[0] as { type: string }).type).toBe('text');
    });
});
