import * as React from 'react';
import { Ionicons, Octicons } from '@expo/vector-icons';
import type { HappyHarnessToolGlyph as ToolGlyph } from './toolWords';
import type { HappyHarnessToolDetailKind } from './toolDetail';

export const HappyHarnessToolGlyph = React.memo(function HappyHarnessToolGlyph(props: {
    glyph: ToolGlyph;
    size: number;
    color: string;
}) {
    if (props.glyph.family === 'octicons') {
        return (
            <Octicons
                name={props.glyph.name as React.ComponentProps<typeof Octicons>['name']}
                size={props.size}
                color={props.color}
            />
        );
    }
    return (
        <Ionicons
            name={props.glyph.name as React.ComponentProps<typeof Ionicons>['name']}
            size={props.size}
            color={props.color}
        />
    );
});

/** The header tile's glyph for a detail kind (official AgentToolRenderer.glyph). */
export function toolDetailKindGlyph(kind: HappyHarnessToolDetailKind): ToolGlyph {
    switch (kind) {
        case 'terminal': return { family: 'ionicons', name: 'terminal-outline' };
        case 'file_edit': return { family: 'ionicons', name: 'document-outline' };
        case 'exploration': return { family: 'ionicons', name: 'search-outline' };
        case 'search':
        case 'web': return { family: 'ionicons', name: 'globe-outline' };
        case 'subagent': return { family: 'ionicons', name: 'hardware-chip-outline' };
        case 'plan': return { family: 'ionicons', name: 'checkbox-outline' };
        case 'message': return { family: 'ionicons', name: 'chatbubbles-outline' };
        case 'question': return { family: 'ionicons', name: 'help-circle-outline' };
        case 'compaction': return { family: 'ionicons', name: 'funnel-outline' };
        case 'media': return { family: 'ionicons', name: 'image-outline' };
        case 'artifact': return { family: 'ionicons', name: 'cube-outline' };
        default: return { family: 'ionicons', name: 'flash-outline' };
    }
}
