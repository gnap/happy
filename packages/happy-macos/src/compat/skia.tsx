import React from 'react';
import { View } from 'react-native';

export function Canvas(props: any) {
    const { children, style, ...rest } = props;
    return React.createElement(View, { ...rest, style }, children);
}

function EmptyDrawing() {
    return null;
}

export const Rect = EmptyDrawing;
export const Group = EmptyDrawing;
export const Path = EmptyDrawing;
export const RoundedRect = EmptyDrawing;
export const DiffRect = EmptyDrawing;
export const Image = EmptyDrawing;
export const Fill = EmptyDrawing;
export const Circle = EmptyDrawing;
export const Line = EmptyDrawing;

export const rrect = (rc: any, _rx?: number, _ry?: number) => rc;
export const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

export const Skia = {
    Path: {
        Make: () => ({
            moveTo: () => {},
            lineTo: () => {},
            close: () => {},
        }),
    },
    RRectXY: (r: any) => r,
    XYWHRect: (x: number, y: number, width: number, height: number) => ({ x, y, width, height }),
};

export default { Canvas, Rect, Group, Path, Skia };
