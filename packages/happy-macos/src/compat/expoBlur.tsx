import React from 'react';
import { View } from 'react-native';

export const BlurView = React.forwardRef(function BlurView(props: any, ref: any) {
    const { tint, intensity, experimentalBlurMethod, ...rest } = props;
    return React.createElement(View, { ...rest, ref });
});

export const VibrancyView = BlurView;
export default BlurView;
