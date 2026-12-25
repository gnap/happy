import React from 'react';
import Svg, { G, Rect } from 'react-native-svg';
import { createQRMatrix } from './qrMatrix';

interface QRCodeProps {
    data: string;
    size?: number;
    errorCorrectionLevel?: 'low' | 'medium' | 'quartile' | 'high';
    foregroundColor?: string;
    backgroundColor?: string;
}

/**
 * macOS renderer for QRCode. The shared implementation draws through Skia, which is
 * stubbed on the React Native macOS target; render the same matrix with react-native-svg
 * instead so QR flows (account restore/linking) are visible and scannable.
 */
export const QRCode = React.memo((props: QRCodeProps) => {
    const {
        data,
        size = 200,
        errorCorrectionLevel = 'medium',
        foregroundColor = '#000000',
        backgroundColor = '#FFFFFF',
    } = props;

    const qrMatrix = React.useMemo(() => {
        return createQRMatrix(data, errorCorrectionLevel);
    }, [data, errorCorrectionLevel]);

    const quietZoneModules = 2;
    const moduleSize = size / (qrMatrix.size + quietZoneModules * 2);
    const offset = quietZoneModules * moduleSize;

    const modules = React.useMemo(() => {
        const elements: React.ReactElement[] = [];
        for (let y = 0; y < qrMatrix.size; y++) {
            let runStart = -1;
            for (let x = 0; x <= qrMatrix.size; x++) {
                const on = x < qrMatrix.size && qrMatrix.getPixel(x, y);
                if (on && runStart === -1) {
                    runStart = x;
                } else if (!on && runStart !== -1) {
                    // Merge horizontal runs into one rect; fewer nodes for SVG on macOS.
                    elements.push(
                        <Rect
                            key={`m-${runStart}-${y}`}
                            x={offset + runStart * moduleSize - 0.25}
                            y={offset + y * moduleSize - 0.25}
                            width={(x - runStart) * moduleSize + 0.5}
                            height={moduleSize + 0.5}
                            fill={foregroundColor}
                        />
                    );
                    runStart = -1;
                }
            }
        }
        return elements;
    }, [qrMatrix, moduleSize, offset, foregroundColor]);

    const locator = (x: number, y: number, key: string) => (
        <G key={key}>
            <Rect
                x={offset + x * moduleSize}
                y={offset + y * moduleSize}
                width={7 * moduleSize}
                height={7 * moduleSize}
                fill={foregroundColor}
            />
            <Rect
                x={offset + (x + 1) * moduleSize}
                y={offset + (y + 1) * moduleSize}
                width={5 * moduleSize}
                height={5 * moduleSize}
                fill={backgroundColor}
            />
            <Rect
                x={offset + (x + 2) * moduleSize}
                y={offset + (y + 2) * moduleSize}
                width={3 * moduleSize}
                height={3 * moduleSize}
                fill={foregroundColor}
            />
        </G>
    );

    return (
        <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
            <Rect x={0} y={0} width={size} height={size} fill={backgroundColor} />
            {modules}
            {locator(0, 0, 'locator-tl')}
            {locator(qrMatrix.size - 7, 0, 'locator-tr')}
            {locator(0, qrMatrix.size - 7, 'locator-bl')}
        </Svg>
    );
});
