import React from 'react';
import { View } from 'react-native';

function FallbackNavigator(props: any) {
    const { children, ...rest } = props;
    return React.createElement(View, rest, children);
}

FallbackNavigator.Screen = function Screen() {
    return null;
};

const Transition = {
    createTransitionableStackNavigator() {
        return { Navigator: FallbackNavigator };
    },
};

export const createTransitionableStackNavigator = Transition.createTransitionableStackNavigator;
export default Transition;
