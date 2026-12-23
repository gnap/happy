// Mermaid is only rendered inside a WebView on native; the macOS target does not
// bundle the web-only renderer.
export default {
    initialize: () => {},
    render: async () => ({ svg: '' }),
};
