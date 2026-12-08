import * as React from 'react';

/**
 * The composer's live height where it floats over the transcript. The chat
 * list reserves this at its bottom edge so the newest row can rest above the
 * input while older rows scroll under it. Zero where the input is a sibling.
 */
export const ComposerInsetContext = React.createContext(0);
