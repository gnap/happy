import { describe, expect, it } from 'vitest';
import { buildRigUserContent, rigRichContentToAppContent } from './rigAttachments';
import { normalizeRawMessage } from './typesRaw';

describe('rig attachments', () => {
    it('keeps plain text in the legacy shape and carries images as rich content blocks', () => {
        expect(buildRigUserContent('hello', undefined)).toEqual({ type: 'text', text: 'hello' });
        expect(buildRigUserContent('look', [
            { mimeType: 'image/png', data: 'abc' },
            { mimeType: 'application/pdf', data: 'ignored' },
        ])).toEqual({
            type: 'text',
            text: 'look',
            content: [
                { type: 'text', text: 'look' },
                { type: 'image', mimeType: 'image/png', data: 'abc' },
            ],
        });
        expect(buildRigUserContent('', [{ mimeType: 'image/jpeg', data: 'xyz' }])).toEqual({
            type: 'text',
            text: '',
            content: [{ type: 'image', mimeType: 'image/jpeg', data: 'xyz' }],
        });
    });

    it('reads Happy Agent rich content back into the transcript file blocks', () => {
        expect(rigRichContentToAppContent('hello', undefined)).toEqual({ type: 'text', text: 'hello' });
        expect(rigRichContentToAppContent('', [
            { type: 'image', mimeType: 'image/png', data: 'abcd' },
        ])).toEqual({
            type: 'content',
            blocks: [{
                type: 'file',
                name: 'image-1',
                size: 3,
                mimeType: 'image/png',
                data: 'abcd',
            }],
        });
        expect(rigRichContentToAppContent('look', [
            { type: 'text', text: 'look' },
            { type: 'image', mimeType: 'image/jpeg', data: 'abcd' },
        ])).toEqual({
            type: 'content',
            blocks: [
                { type: 'text', text: 'look' },
                { type: 'file', name: 'image-1', size: 3, mimeType: 'image/jpeg', data: 'abcd' },
            ],
        });
    });

    it('normalizes a Happy Agent rich user record through the raw reader', () => {
        const normalized = normalizeRawMessage('m1', 'l1', 100, {
            role: 'user',
            content: {
                type: 'text',
                text: 'look',
                content: [
                    { type: 'text', text: 'look' },
                    { type: 'image', mimeType: 'image/png', data: 'abcd' },
                ],
            },
        } as any);
        expect(normalized).toMatchObject({
            role: 'user',
            content: {
                type: 'content',
                blocks: [
                    { type: 'text', text: 'look' },
                    { type: 'file', mimeType: 'image/png', data: 'abcd' },
                ],
            },
        });
    });
});
