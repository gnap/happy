import { readFile, rm } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { happyAttachmentBlocks, happyUserInputBlocks } from './attachments';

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

    it('builds a message prompt followed by image and file blocks', async () => {
        const image = Buffer.from('png').toString('base64');
        const fileText = 'attached notes';
        const blocks = happyUserInputBlocks({
            role: 'user',
            content: {
                type: 'content',
                blocks: [
                    { type: 'text', text: 'Please inspect these.' },
                    { type: 'file', name: 'photo.png', size: 3, mimeType: 'image/png', data: image },
                    { type: 'file', name: 'notes.txt', size: fileText.length, mimeType: 'text/plain', data: Buffer.from(fileText).toString('base64') },
                ],
            },
        });
        expect(blocks).toHaveLength(3);
        expect(blocks[0]).toEqual({ type: 'text', text: 'Please inspect these.' });
        expect(blocks[1]).toEqual({ type: 'image', mimeType: 'image/png', data: image });
        const fileBlock = blocks[2] as { type: string; text: string };
        expect(fileBlock.type).toBe('text');
        const path = fileBlock.text.match(/\[Attached file: ([^ ]+)/)?.[1];
        expect(path).toBeDefined();
        expect(await readFile(path!, 'utf8')).toBe(fileText);
        await rm(path!, { force: true });
    });

    it('returns no blocks for an empty plain-text message', () => {
        expect(happyUserInputBlocks({ role: 'user', content: { type: 'text', text: '' } })).toEqual([]);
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

describe('happyUserInputBlocks with a tool request', () => {
    it('keeps the text and forwards the tool_call_request to Agent Base', () => {
        const blocks = happyUserInputBlocks({
            role: 'user',
            content: {
                type: 'content',
                blocks: [
                    { type: 'text', text: '/code-review' },
                    { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
                ],
            },
        });
        expect(blocks).toEqual([
            { type: 'text', text: '/code-review' },
            { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
        ]);
    });
});
