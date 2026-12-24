// Native linking overrides for the parallel macOS target.
//
// Packages without macOS podspec/support are kept as JavaScript dependencies
// and replaced by src/compat adapters where needed.
module.exports = {
    dependencies: {
        'react-native-screens': {
            platforms: {
                macos: null,
            },
        },
        'react-native-safe-area-context': {
            platforms: {
                macos: {},
            },
        },
        'react-native-keyboard-controller': {
            platforms: {
                macos: null,
            },
        },
        'react-native-quick-base64': {
            platforms: {
                macos: null,
            },
        },
        '@react-native-masked-view/masked-view': {
            platforms: {
                macos: null,
            },
        },
        'react-native-purchases': {
            platforms: {
                macos: null,
            },
        },
        'react-native-purchases-ui': {
            platforms: {
                macos: null,
            },
        },
        'react-native-device-info': {
            platforms: {
                macos: null,
            },
        },
        'react-native-view-shot': {
            platforms: {
                macos: null,
            },
        },
        '@livekit/react-native': {
            platforms: {
                macos: null,
            },
        },
        '@livekit/react-native-webrtc': {
            platforms: {
                macos: null,
            },
        },
    },
};
