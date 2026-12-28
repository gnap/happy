/**
 * The highlighter language for a diff file, by its extension.
 *
 * File diffs identify their file by path rather than naming a language; the
 * same mapping the file viewer uses gives the diff rows their syntax colours.
 */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    py: 'python',
    rb: 'ruby',
    go: 'go',
    rs: 'rust',
    java: 'java',
    kt: 'kotlin',
    kts: 'kotlin',
    swift: 'swift',
    c: 'c',
    h: 'c',
    cc: 'cpp',
    cpp: 'cpp',
    hpp: 'cpp',
    cs: 'csharp',
    php: 'php',
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    fish: 'bash',
    sql: 'sql',
    html: 'html',
    htm: 'html',
    css: 'css',
    scss: 'scss',
    less: 'less',
    json: 'json',
    jsonc: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml',
    md: 'markdown',
    mdx: 'markdown',
    xml: 'xml',
    svg: 'xml',
    vue: 'html',
    svelte: 'html',
    graphql: 'graphql',
    gql: 'graphql',
    proto: 'proto',
    dart: 'dart',
    lua: 'lua',
};

export function diffLanguageForPath(path: string | null | undefined): string | null {
    if (!path) return null;
    const name = path.split(/[?#]/, 1)[0]!.split(/[\\/]/).pop() ?? '';
    const dot = name.lastIndexOf('.');
    if (dot === -1) return null;
    return LANGUAGE_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? null;
}
