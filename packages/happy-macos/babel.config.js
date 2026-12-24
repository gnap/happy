module.exports = function (api) {
    api.cache(true);

    let workletsPlugin = 'react-native-worklets/plugin';
    try {
        const reanimatedVersion = require('react-native-reanimated/package.json').version;
        const majorVersion = parseInt(reanimatedVersion.split('.')[0], 10);
        if (majorVersion < 4) {
            workletsPlugin = 'react-native-reanimated/plugin';
        }
    } catch {
        // keep default
    }

    return {
        presets: ['babel-preset-expo'],
        plugins: [
            ['react-native-unistyles/plugin', { root: '../happy-app/sources' }],
            workletsPlugin,
        ],
    };
};
