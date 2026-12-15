import type { NormalizedMessage, NormalizedFileBlock } from './typesRaw';

/** The rich input blocks Happy Agent reads from a phone message. */
export type RigRichInputBlock =
    | { type: 'text'; text: string }
    | { type: 'image'; mimeType: string; data: string };

export type RigUserMessageContent = {
    type: 'text';
    text: string;
    content?: RigRichInputBlock[];
};

/**
 * Build the raw user record Happy Agent's Happy integration understands.
 *
 * Plain text keeps the legacy `{ type: 'text', text }` shape. Images travel in the optional rich
 * `content` array as `{ type: 'image', mimeType, data }`; the same array carries the text block
 * because Happy Agent treats a rich `content` array as the complete input and does not append the
 * fallback `text` field to it.
 */
export function buildRigUserContent(
    text: string,
    files: readonly { mimeType: string; data: string }[] | undefined,
): RigUserMessageContent {
    const images = (files ?? [])
        .filter((file) => file.mimeType.toLowerCase().startsWith('image/'))
        .map((file): RigRichInputBlock => ({
            type: 'image',
            mimeType: file.mimeType,
            data: file.data,
        }));
    if (images.length === 0) {
        return { type: 'text', text };
    }
    const blocks: RigRichInputBlock[] = [];
    if (text.trim().length > 0) {
        blocks.push({ type: 'text', text });
    }
    blocks.push(...images);
    return { type: 'text', text, content: blocks };
}

/**
 * Read the rich input shape back for the App's transcript. Happy Agent leaves the phone's message
 * on the server in that shape, so the App's own reader has to turn the image blocks back into the
 * file blocks its message view already knows how to draw.
 */
export function rigRichContentToAppContent(
    text: string,
    content: readonly RigRichInputBlock[] | undefined,
): Extract<NormalizedMessage, { role: 'user' }>['content'] {
    if (!content || content.length === 0) {
        return { type: 'text', text };
    }
    const blocks: Array<
        | { type: 'text'; text: string }
        | NormalizedFileBlock
    > = [];
    let hasText = false;
    let imageIndex = 0;
    for (const block of content) {
        if (block.type === 'text') {
            if (block.text.length > 0) {
                blocks.push({ type: 'text', text: block.text });
                hasText = true;
            }
            continue;
        }
        if (block.type === 'image') {
            imageIndex += 1;
            blocks.push({
                type: 'file',
                name: `image-${imageIndex}`,
                size: Math.floor(block.data.length * 0.75),
                mimeType: block.mimeType,
                data: block.data,
            });
        }
    }
    if (imageIndex === 0) {
        return { type: 'text', text };
    }
    if (!hasText && text.trim().length > 0) {
        blocks.unshift({ type: 'text', text });
    }
    return { type: 'content', blocks };
}
