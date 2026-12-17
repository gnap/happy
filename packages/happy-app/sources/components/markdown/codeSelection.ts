/**
 * A code block owns long-press for native text selection.
 *
 * RN Text selection is a native gesture, but the message row's Pressable still receives its own
 * onLongPress from the same touch. This marks the last code-block touch so the message hold can
 * decline that press and leave the system edit menu to the text.
 */
let lastTouchAt = 0;

export function noteCodeBlockTouch(): void {
    lastTouchAt = Date.now();
}

export function codeBlockTouchedRecently(withinMs = 1200): boolean {
    return Date.now() - lastTouchAt < withinMs;
}
