import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createId } from '@paralleldrive/cuid2';

/** The file block the App sends in a user message. */
export type MessageFile = {
    name: string;
    size: number;
    mimeType: string;
    data: string;
    width?: number;
    height?: number;
};

/** The SDK's content-block shape is a record with a `type`; keep the helper's blocks assignable. */
export type ClaudeContentBlock = { type: string; [key: string]: unknown };

/** What the Anthropic image block accepts. SVG/HEIC and arbitrary files are not images here. */
const IMAGE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
]);

let attachmentDir: string | null = null;

function directory(): string {
    if (attachmentDir === null) {
        attachmentDir = join(tmpdir(), `happy-attachments-${process.pid}`);
        mkdirSync(attachmentDir, { recursive: true });
    }
    return attachmentDir;
}

function safeName(name: string): string {
    const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
    return cleaned.slice(-96) || 'attachment';
}

/**
 * Claude's message content for the App's files.
 *
 * Images the API understands stay image blocks. Everything else is written to a
 * per-process temp file and named in a text block: the old mapping sent every
 * file as `type: "image"`, so a PDF or text upload reached the model as an
 * invalid image and the agent appeared not to receive it. The agent can read
 * the temp path with its normal tools.
 */
export function claudeAttachmentBlocks(files: MessageFile[] | undefined): ClaudeContentBlock[] {
    if (!files || files.length === 0) return [];
    const blocks: ClaudeContentBlock[] = [];
    for (const file of files) {
        const mimeType = (file.mimeType || 'application/octet-stream').toLowerCase();
        if (IMAGE_MIME_TYPES.has(mimeType)) {
            blocks.push({
                type: 'image',
                source: { type: 'base64', media_type: mimeType, data: file.data },
            });
            continue;
        }
        const path = join(directory(), `${createId()}-${safeName(file.name)}`);
        writeFileSync(path, Buffer.from(file.data, 'base64'));
        blocks.push({
            type: 'text',
            text: `[Attached file: ${path} (${file.name}, ${file.mimeType || 'application/octet-stream'}, ${file.size} bytes)]`,
        });
    }
    return blocks;
}

/** A prompt as a string, or the text plus its attachment blocks. */
export function claudeUserContent(text: string, files: MessageFile[] | undefined): string | ClaudeContentBlock[] {
    const attachments = claudeAttachmentBlocks(files);
    return attachments.length > 0 ? [{ type: 'text', text }, ...attachments] : text;
}
