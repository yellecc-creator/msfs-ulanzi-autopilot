import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, 'ui', 'index.html');

// Small local web server for the bridge status window.
//   GET  /        the status page (ui/index.html)
//   GET  /events  live status as server-sent events
//   GET  /windows number of open status windows (used by the launcher)
//   POST /quit    stops the bridge (needs the header X-Bridge: 1)
// It listens on 127.0.0.1 only and rejects requests with a foreign Host header.
export function startDashboard({ port, getSnapshot, onQuit, quitOnClose = false }) {
    const clients = new Set();
    const activity = []; // newest first
    let lastText = '';
    let previous = null;
    let everConnected = false;
    let closeTimer = null;

    function addEntry(text) {
        const now = Date.now();
        const top = activity[0];

        if (top && top.text === text && now - top.t < 1500) {
            top.t = now;
            top.n++;
        } else {
            activity.unshift({ t: now, text: text, n: 1 });

            if (activity.length > 30) {
                activity.length = 30;
            }
        }
    }

    function trackTransitions(snapshot) {
        if (previous) {
            if (previous.sim !== snapshot.sim) {
                addEntry(
                    snapshot.sim
                        ? 'Connected to Microsoft Flight Simulator 2024'
                        : 'Simulator disconnected'
                );
            }

            if (previous.studio !== snapshot.studio) {
                addEntry(
                    snapshot.studio
                        ? 'Ulanzi Studio connected'
                        : 'Ulanzi Studio disconnected'
                );
            }
        }

        previous = { sim: snapshot.sim, studio: snapshot.studio };
    }

    function push() {
        let snapshot;

        try {
            snapshot = getSnapshot();
        } catch (error) {
            return;
        }

        trackTransitions(snapshot);
        snapshot.log = activity.slice(0, 8);

        const text = JSON.stringify(snapshot);

        if (text === lastText) {
            return;
        }

        lastText = text;

        for (const res of clients) {
            res.write('data: ' + text + '\n\n');
        }
    }

    function log(text) {
        addEntry(text);
        push();
    }

    const server = http.createServer((req, res) => {
        const host = String(req.headers.host || '');

        if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) {
            res.writeHead(403);
            res.end('Forbidden');
            return;
        }

        const url = (req.url || '/').split('?')[0];

        if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
            fs.readFile(PAGE, (error, data) => {
                if (error) {
                    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Cannot read ui/index.html');
                    return;
                }

                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'no-store'
                });
                res.end(data);
            });
            return;
        }

        if (req.method === 'GET' && url === '/events') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-store',
                'Connection': 'keep-alive'
            });
            res.write('retry: 2000\n\n');

            clients.add(res);
            everConnected = true;

            if (closeTimer) {
                clearTimeout(closeTimer);
                closeTimer = null;
            }

            lastText = '';
            push();

            req.on('close', () => {
                clients.delete(res);

                if (quitOnClose && everConnected && clients.size === 0 && !closeTimer) {
                    closeTimer = setTimeout(() => {
                        closeTimer = null;

                        if (clients.size === 0) {
                            onQuit();
                        }
                    }, 6000);
                }
            });
            return;
        }

        if (req.method === 'GET' && url === '/windows') {
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store'
            });
            res.end(JSON.stringify({ windows: clients.size }));
            return;
        }

        if (req.method === 'POST' && url === '/quit') {
            if (req.headers['x-bridge'] !== '1') {
                res.writeHead(403);
                res.end('Forbidden');
                return;
            }

            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('bye');
            setTimeout(onQuit, 200);
            return;
        }

        res.writeHead(404);
        res.end('Not found');
    });

    server.on('error', (error) => {
        console.error('Status window server: ' + error.message);
    });

    server.listen(port, '127.0.0.1');

    setInterval(() => {
        for (const res of clients) {
            res.write(': ping\n\n');
        }
    }, 15000).unref();

    return { push: push, log: log, port: port };
}
