import type { ReactNode } from 'react';
import type { ViewProps } from 'react-native';

export type GlassSurfaceProps = ViewProps & {
    /** Corner radius of the material. */
    radius?: number;
    /**
     * Let the native material respond to touch. Only set this when the glass
     * itself is the touch target; a wrapping Pressable already provides feedback.
     */
    isInteractive?: boolean;
    children?: ReactNode;
};

export type GlassGroupProps = ViewProps & {
    /**
     * How close sibling glass surfaces must be before the native container
     * starts merging them. Zero still batches the group.
     */
    spacing?: number;
    children?: ReactNode;
};
