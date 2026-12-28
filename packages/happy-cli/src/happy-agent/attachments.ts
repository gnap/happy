import type { SessionInputBlock } from '@slopus/happy-providers';
import { getUserMessageFiles, getUserMessageText, type UserMessage } from '@/api/types';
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

/**
 * The provider input blocks for one App user message: optional prompt text followed by all
 * attached files (images as image blocks, everything else as a path-bearing text block). An
 * empty result means the message carried nothing to hand the model.
 */
export function happyUserInputBlocks(message: UserMessage): SessionInputBlock[] {
    const blocks: SessionInputBlock[] = [];
    const text = getUserMessageText(message);
    if (text) {
        blocks.push({ type: 'text', text });
    }
    blocks.push(...happyAttachmentBlocks(getUserMessageFiles(message)));
    if (message.content.type === 'content') {
        for (const block of message.content.blocks) {
            if (block.type !== 'tool_call_request') continue;
            // The provider's argument type is recursive JSON; the message schema accepts the
            // same values and Agent Base validates the block before executing it.
            const args = block.arguments as Extract<SessionInputBlock, { type: 'tool_call_request' }>['arguments'];
            blocks.push({
                type: 'tool_call_request',
                name: block.name,
                ...(args ? { arguments: args } : {}),
            });
        }
    }
    return blocks;
}
