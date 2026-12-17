import type { SessionInputBlock } from '@slopus/happy-providers';
import { claudeAttachmentBlocks, type MessageFile } from '@/claude/utils/attachments';

/**
 * App file attachments as Happy provider input blocks. Supported images become image blocks;
 * any other file is written to the shared attachment temp directory and named in a text block so
 * the model can read it with the normal file tools.
 */
export function happyAttachmentBlocks(files: readonly MessageFile[] | undefined): SessionInputBlock[] {
    const blocks: SessionInputBlock[] = [];
    for (const block of claudeAttachmentBlocks([...(files ?? [])])) {
        if (block.type === 'image') {
            const source = block.source as { media_type: string; data: string };
            blocks.push({ type: 'image', mimeType: source.media_type, data: source.data });
        } else if (block.type === 'text' && typeof block.text === 'string') {
            blocks.push({ type: 'text', text: block.text });
        }
    }
    return blocks;
}
