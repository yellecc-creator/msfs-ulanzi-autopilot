import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Starts the bridge without a console window and opens the status window.
//   - If the bridge is already running, it only opens the status window
//     (and does nothing when that window is already open).
//   - If Edge or Chrome is installed, the status window opens as a normal
//     application window and closing it stops the bridge.
//   - Messages from the hidden bridge go to bridge.log.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8766;
const URL = 'http://127.0.0.1:' + PORT + '/';
const LOG = path.join(HERE, 'bridge.log');

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Asks the bridge how many status windows are open (null = not running).
function windowsOpen() {
    return new Promise((resolve) => {
        const req = http.get(
            { host: '127.0.0.1', port: PORT, path: '/windows', timeout: 800 },
            (res) => {
                let body = '';
                res.on('data', (chunk) => { body += chunk; });
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(body));
                    } catch (error) {
                        resolve(null);
                    }
                });
            }
        );

        req.on('error', () => resolve(null));
        req.on('timeout', () => {
            req.destroy();
            resolve(null);
        });
    });
}

function findBrowser() {
    const roots = [
        process.env['ProgramFiles(x86)'],
        process.env.ProgramFiles,
        process.env.LOCALAPPDATA
    ].filter(Boolean);

    const programs = [
        path.join('Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join('Google', 'Chrome', 'Application', 'chrome.exe')
    ];

    for (const program of programs) {
        for (const root of roots) {
            const candidate = path.join(root, program);

            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
    }

    return null;
}

function openWindow(browser) {
    if (browser) {
        spawn(browser, ['--app=' + URL, '--window-size=780,840'], {
            detached: true,
            stdio: 'ignore'
        }).unref();
    } else if (process.platform === 'win32') {
        spawn('cmd', ['/c', 'start', '', URL], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true
        }).unref();
    } else {
        console.log('Open ' + URL + ' in your browser.');
    }
}

async function main() {
    const browser = findBrowser();
    let state = await windowsOpen();

    if (!state) {
        console.log('Starting the MSFS bridge...');

        const out = fs.openSync(LOG, 'w');
        const args = ['bridge.mjs'];

        // Closing the status window stops the bridge, but only when the window
        // is a real application window (not a tab in a browser).
        if (browser) {
            args.push('--quit-on-close');
        }

        const child = spawn(process.execPath, args, {
            cwd: HERE,
            detached: true,
            stdio: ['ignore', out, out],
            windowsHide: true
        });

        let exited = false;
        child.on('exit', () => { exited = true; });
        child.unref();

        for (let i = 0; i < 50 && !state && !exited; i++) {
            await sleep(300);
            state = await windowsOpen();
        }

        if (!state) {
            console.error('The bridge did not start. Details: ' + LOG);
            process.exit(1);
        }
    }

    if (state.windows > 0) {
        console.log('The status window is already open.');
    } else {
        openWindow(browser);
    }

    process.exit(0);
}

main();
