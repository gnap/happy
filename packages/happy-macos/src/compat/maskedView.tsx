import React from 'react';
import { View } from 'react-native';

const MaskedView = React.forwardRef(function MaskedView(props: any, ref: any) {
    const { maskElement, children, ...rest } = props;
    return React.createElement(View, { ...rest, ref }, children);
});

export default MaskedView;
