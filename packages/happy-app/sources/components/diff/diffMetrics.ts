/**
 * The one row rhythm and gutter width every diff renderer uses.
 *
 * The inspector, the file screen and the chat's tool rows show the same patch in different
 * frames. They must agree on the height of a row and the width of a number column, or the same
 * diff is taller in one place than another and expands with a jump.
 */
export const DIFF_FONT_SIZE = 13;
export const DIFF_LINE_HEIGHT = 20;
/** One old or new column; the gutter is two of these plus spacing. */
export const DIFF_LINE_NUMBER_WIDTH = 30;
