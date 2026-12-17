#!/usr/bin/env node
/**
 * A tiny static server for the exported web bundle.
 *
 * The dev-loop perf lane normally drives the Expo dev server. A production run exports the same
 * App first; this serves that directory so Playwright can measure the minified bundle against the
 * same isolated server and fixtures. It implements only what the export needs: MIME types and an
 * index.html fallback for client-side routes.
 *
 * Usage:
 *   node scripts/static-web-server.mjs --dir .dev-loop/web-dist --port 8084
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const root = path.resolve(argValue('--dir', '.dev-loop/web-dist'));
const port = Number(argValue('--port', '8084'));

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.wasm': 'application/wasm',
    '.txt': 'text/plain; charset=utf-8',
};

function insideRoot(candidate) {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function sendFile(response, file) {
    response.writeHead(200, {
        'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        // The export names assets by content hash; HTML must always be revalidated.
        'cache-control': path.basename(file) === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    });
    fs.createReadStream(file).pipe(response);
}

const server = http.createServer((request, response) => {
    let pathname;
    try {
        pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    } catch {
        response.writeHead(400).end('bad request');
        return;
    }
    const candidate = path.resolve(root, `.${pathname}`);
    if (!insideRoot(candidate)) {
        response.writeHead(403).end('forbidden');
        return;
    }
    const file = pathname.endsWith('/') ? path.join(candidate, 'index.html') : candidate;
    fs.stat(file, (error, stat) => {
        if (!error && stat.isFile()) {
            sendFile(response, file);
            return;
        }
        if (!error && stat.isDirectory()) {
            const index = path.join(file, 'index.html');
            if (fs.existsSync(index)) {
                sendFile(response, index);
                return;
            }
        }
        // Client-side route: hand it the SPA shell only when the request has no file extension.
        const fallback = path.join(root, 'index.html');
        if (!path.extname(pathname) && fs.existsSync(fallback)) {
            sendFile(response, fallback);
            return;
        }
        response.writeHead(404).end('not found');
    });
});

server.listen(port, '0.0.0.0', () => {
    console.log(`[static-web] serving ${root} on http://127.0.0.1:${port}`);
});
