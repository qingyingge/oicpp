'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const electronPath = require('electron');

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

function killProcessTree(pid) {
    if (!pid) return;
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true
        });
        return;
    }
    try {
        process.kill(-pid, 'SIGKILL');
    } catch (_) {
        try {
            process.kill(pid, 'SIGKILL');
        } catch (_) {
        }
    }
}

function waitForExit(child, timeoutMs) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        child.once('close', () => {
            clearTimeout(timer);
            resolve();
        });
    });
}

function prepareSession(sessionRoot) {
    const dirs = {
        root: sessionRoot,
        bin: path.join(sessionRoot, 'bin'),
        home: path.join(sessionRoot, 'home'),
        oicpp: path.join(sessionRoot, 'home', '.oicpp'),
        profile: path.join(sessionRoot, 'profile'),
        temp: path.join(sessionRoot, 'tmp'),
        appDataRoaming: path.join(sessionRoot, 'appdata', 'roaming'),
        appDataLocal: path.join(sessionRoot, 'appdata', 'local')
    };
    for (const dir of Object.values(dirs)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dirs;
}

function buildIsolatedEnv(session, baseEnv = process.env) {
    const env = { ...baseEnv };
    env.HOME = session.home;
    env.USERPROFILE = session.home;
    env.APPDATA = session.appDataRoaming;
    env.LOCALAPPDATA = session.appDataLocal;
    env.TEMP = session.temp;
    env.TMP = session.temp;
    env.TMPDIR = session.temp;
    env.XDG_CONFIG_HOME = session.appDataRoaming;
    env.XDG_CACHE_HOME = session.appDataLocal;
    env.XDG_DATA_HOME = session.appDataRoaming;
    return env;
}

async function launchApp(options) {
    const root = options.root;
    const session = options.session;
    const timeoutMs = options.timeoutMs || 30000;
    fs.writeFileSync(
        path.join(session.oicpp, 'settings.json'),
        JSON.stringify({
            compilerPath: options.compilerPath || '',
            compilerArgs: options.compilerArgs || '-std=c++17 -O2',
            language: 'en'
        }, null, 2),
        'utf8'
    );

    const port = await getFreePort();
    const startedAt = Date.now();
    const env = buildIsolatedEnv(session, options.env || process.env);
    if (options.extraEnv) Object.assign(env, options.extraEnv);

    const args = [
        '.',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${session.profile}`
    ];
    const child = spawn(electronPath, args, {
        cwd: root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: false
    });

    let logs = '';
    let launchError = null;
    const appendLog = (chunk) => {
        logs += chunk.toString();
        if (logs.length > 256 * 1024) logs = logs.slice(-256 * 1024);
    };
    child.stdout.on('data', appendLog);
    child.stderr.on('data', appendLog);
    child.on('error', (err) => {
        launchError = err;
    });

    let ws = null;
    let nextId = 1;
    const pending = new Map();
    const timeout = (ms, message) => new Promise((_, reject) => {
        setTimeout(() => reject(new Error(message)), ms);
    });

    const send = (method, params = {}, callTimeoutMs = 30000) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('CDP websocket is not connected'));
        }
        const id = nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`CDP timeout: ${method}`));
            }, callTimeoutMs);
            pending.set(id, {
                resolve: (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                reject: (err) => {
                    clearTimeout(timer);
                    reject(err);
                }
            });
            ws.send(JSON.stringify({ id, method, params }));
        });
    };

    const evaluate = async (expression, evalTimeoutMs = 30000) => {
        const result = await send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true
        }, evalTimeoutMs);
        if (result.exceptionDetails) {
            const detail = result.exceptionDetails.exception?.description
                || result.exceptionDetails.exception?.value
                || result.exceptionDetails.text
                || 'unknown renderer exception';
            throw new Error(`Renderer exception: ${detail}`);
        }
        return result.result?.value;
    };

    const close = async () => {
        try {
            if (ws && ws.readyState === WebSocket.OPEN) ws.close();
        } catch (_) {
        }
        const exited = waitForExit(child, 3000);
        if (child.exitCode === null && child.signalCode === null) {
            if (process.platform === 'win32') {
                killProcessTree(child.pid);
            } else {
                try {
                    child.kill('SIGTERM');
                } catch (_) {
                }
            }
        }
        await exited;
        if (child.exitCode === null && child.signalCode === null) {
            killProcessTree(child.pid);
            await waitForExit(child, 1500);
        }
    };

    try {
        let target = null;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (launchError) throw launchError;
            if (child.exitCode !== null) {
                throw new Error(`Electron exited before CDP target was ready (code ${child.exitCode})`);
            }
            try {
                const response = await fetch(`http://127.0.0.1:${port}/json/list`);
                const targets = await response.json();
                target = targets.find((item) =>
                    item.type === 'page' && /index\.html/.test(item.url || '')
                );
                if (target) break;
            } catch (_) {
            }
            await sleep(150);
        }
        if (!target) {
            throw new Error(`Electron CDP target not ready within ${timeoutMs}ms\n${logs.slice(-4000)}`);
        }
        const websocketTimeout = timeout(timeoutMs, 'CDP websocket open timeout');
        ws = new WebSocket(target.webSocketDebuggerUrl);
        await Promise.race([
            new Promise((resolve, reject) => {
                ws.addEventListener('open', resolve, { once: true });
                ws.addEventListener('error', (event) => {
                    reject(new Error(`CDP websocket error: ${event?.message || 'connect failed'}`));
                }, { once: true });
            }),
            websocketTimeout
        ]);
        ws.addEventListener('message', (event) => {
            let message;
            try {
                message = JSON.parse(event.data);
            } catch (_) {
                return;
            }
            if (!message.id || !pending.has(message.id)) return;
            const handler = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) {
                handler.reject(new Error(`CDP ${message.error.code}: ${message.error.message}`));
            } else {
                handler.resolve(message.result);
            }
        });

        const readyDeadline = Date.now() + timeoutMs;
        let ready = false;
        while (Date.now() < readyDeadline) {
            const stateRaw = await evaluate(`JSON.stringify({
                ready: document.readyState,
                api: typeof window.electronAPI,
                comparer: typeof window.codeComparer,
                i18n: typeof window.i18n
            })`);
            const state = JSON.parse(stateRaw);
            if (state.ready === 'complete'
                && state.api === 'object'
                && state.comparer === 'object'
                && state.i18n === 'object') {
                ready = true;
                break;
            }
            await sleep(150);
        }
        if (!ready) {
            throw new Error(`Renderer did not become ready within ${timeoutMs}ms\n${logs.slice(-4000)}`);
        }
        const startupMs = Date.now() - startedAt;
        const versionsRaw = await evaluate(`JSON.stringify({
            electron: window.process?.versions?.electron || null,
            chrome: window.process?.versions?.chrome || null,
            node: window.process?.versions?.node || null,
            userAgent: navigator.userAgent
        })`);
        return {
            child,
            port,
            startupMs,
            session,
            evaluate,
            close,
            getLogs: () => logs,
            versions: JSON.parse(versionsRaw)
        };
    } catch (error) {
        await close();
        error.message += `\nElectron logs:\n${logs.slice(-4000)}`;
        throw error;
    }
}

module.exports = {
    buildIsolatedEnv,
    launchApp,
    prepareSession
};
