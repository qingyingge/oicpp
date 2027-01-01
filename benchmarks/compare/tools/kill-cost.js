'use strict';

/**
 * Micro-probe for the compare hot-path costs that are invisible in the end-to-end
 * matrix: process spawn, timeout kill, stop fan-out kill, worker thread startup.
 *
 * Every measure carries a host-load window, because on a shared desktop these
 * numbers swing by an order of magnitude with background load. Run it while the
 * machine is quiet.
 *
 * Usage:
 *   node benchmarks/compare/tools/kill-cost.js [--rounds 5] [--allow-busy]
 */

const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { HostLoadSampler } = require('../lib/host-load');
const { terminateProcessTree } = require('../../../src/utils/process-supervisor');

function parseArgs(argv) {
    const opts = { rounds: 5, allowBusy: false, busyLimit: 40 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--rounds') opts.rounds = parseInt(argv[++i], 10);
        else if (argv[i] === '--allow-busy') opts.allowBusy = true;
        else if (argv[i] === '--busy-limit') opts.busyLimit = parseInt(argv[++i], 10);
        else throw new Error(`Unknown argument: ${argv[i]}`);
    }
    if (!Number.isInteger(opts.rounds) || opts.rounds < 1) throw new Error('--rounds must be a positive integer');
    return opts;
}

function summarize(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return {
        min: sorted[0],
        median: sorted[Math.floor(sorted.length / 2)],
        max: sorted[sorted.length - 1]
    };
}

function fmt(summary) {
    return `min=${summary.min} med=${summary.median} max=${summary.max}`;
}

function spawnSleepProcess() {
    // ping is a system-provided long-running child with a child-free process tree.
    return spawn('ping.exe', ['-n', '30', '127.0.0.1'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: true
    });
}

async function measure(label, rounds, fn) {
    const values = [];
    const windows = [];
    for (let i = 0; i < rounds; i++) {
        const startedAt = Date.now();
        const value = await fn();
        values.push(value);
        windows.push({ from: startedAt, to: Date.now() });
    }
    return { label, summary: summarize(values), windows };
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const load = new HostLoadSampler(1000);
    load.start();

    const preStart = Date.now();
    while (Date.now() - preStart < 4000) await load.sampleOnce();
    const pre = load.window(preStart, Date.now());
    console.log(`Host load before probes: cpu avg=${pre.cpuPctAvg}% max=${pre.cpuPctMax}% free mem=${pre.freeMemMBMin}MB queue=${pre.queueLengthMax} samples=${pre.samples}`);
    if (!opts.allowBusy && pre.cpuPctAvg !== null && pre.cpuPctAvg >= opts.busyLimit) {
        load.stop();
        console.log(`Aborted: host too busy (${pre.cpuPctAvg}% >= ${opts.busyLimit}%). Close background work, or pass --allow-busy.`);
        return 1;
    }

    const measures = [];

    measures.push(await measure('spawnSync cmd.exe /c exit', opts.rounds, () => {
        const t = Date.now();
        spawnSync('cmd.exe', ['/c', 'exit'], { stdio: 'ignore', windowsHide: true });
        return Date.now() - t;
    }));

    measures.push(await measure('spawn ping + stdin write + close (natural exit path)', 8, async () => {
        const t = Date.now();
        await new Promise((resolve) => {
            const proc = spawn('ping.exe', ['-n', '1', '127.0.0.1'], {
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
                detached: true
            });
            proc.stdout.resume();
            proc.stderr.resume();
            proc.stdin.write('\n');
            proc.stdin.end();
            proc.on('close', resolve);
        });
        return Date.now() - t;
    }));

    measures.push(await measure('child.kill SIGKILL + close event', opts.rounds, async () => {
        const proc = spawnSleepProcess();
        await new Promise((resolve) => setTimeout(resolve, 700));
        const t = Date.now();
        proc.stdout.resume();
        proc.stderr.resume();
        proc.kill('SIGKILL');
        await new Promise((resolve) => proc.on('close', resolve));
        return Date.now() - t;
    }));

    measures.push(await measure('terminateProcessTree call (current impl)', opts.rounds, async () => {
        const proc = spawnSleepProcess();
        await new Promise((resolve) => setTimeout(resolve, 700));
        const t = Date.now();
        terminateProcessTree(proc);
        const callMs = Date.now() - t;
        await new Promise((resolve) => proc.on('close', resolve));
        return callMs;
    }));

    measures.push(await measure('terminateProcessTree call + close wait (current impl)', opts.rounds, async () => {
        const proc = spawnSleepProcess();
        await new Promise((resolve) => setTimeout(resolve, 700));
        const t = Date.now();
        terminateProcessTree(proc);
        await new Promise((resolve) => proc.on('close', resolve));
        return Date.now() - t;
    }));

    if (process.platform === 'win32') {
        measures.push(await measure('taskkill /PID /T /F spawnSync (old impl, blocking)', opts.rounds, async () => {
            const proc = spawnSleepProcess();
            await new Promise((resolve) => setTimeout(resolve, 700));
            const t = Date.now();
            spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            return Date.now() - t;
        }));

        measures.push(await measure('taskkill /PID /F spawnSync (no /T)', opts.rounds, async () => {
            const proc = spawnSleepProcess();
            await new Promise((resolve) => setTimeout(resolve, 700));
            const t = Date.now();
            spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/F'], { stdio: 'ignore', windowsHide: true });
            return Date.now() - t;
        }));

        measures.push(await measure('taskkill /PID /T /F on a pid that already exited', opts.rounds, async () => {
            const proc = spawn('cmd.exe', ['/c', 'exit'], { stdio: 'ignore', windowsHide: true });
            await new Promise((resolve) => proc.on('close', resolve));
            const t = Date.now();
            spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            return Date.now() - t;
        }));

        measures.push(await measure('powershell -NoProfile empty command', opts.rounds, async () => {
            const t = Date.now();
            spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'Try{}Catch{}'], { stdio: 'ignore', windowsHide: true });
            return Date.now() - t;
        }));

        measures.push(await measure('powershell Get-CimInstance Win32_Process full scan (compileFile pre-kill)', opts.rounds, async () => {
            const t = Date.now();
            await new Promise((resolve) => {
                const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'Try { Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq \'X\' } } Catch {}'], { stdio: 'ignore', windowsHide: true });
                const to = setTimeout(resolve, 8000);
                p.on('close', () => { clearTimeout(to); resolve(); });
            });
            return Date.now() - t;
        }));
    }

    measures.push(await measure('worker thread startup + empty run-tests + done', opts.rounds, async () => {
        const { Worker } = require('worker_threads');
        const workerPath = path.resolve(__dirname, '..', '..', '..', 'src', 'main-process', 'compare-worker.js');
        const t = Date.now();
        await new Promise((resolve) => {
            const worker = new Worker(workerPath);
            const finish = () => {
                worker.terminate().then(() => resolve()).catch(() => resolve());
            };
            worker.on('message', (msg) => {
                if (msg.type === 'done' || msg.type === 'fastspawn-load-warning') {
                    if (msg.type === 'done') finish();
                }
            });
            worker.on('exit', finish);
            worker.postMessage({
                type: 'run-tests',
                startIdx: 1,
                count: 0,
                gen: 'ping.exe',
                stdPath: 'ping.exe',
                testPath: 'ping.exe',
                timeout: 1000,
                generatorTimeout: 0
            });
        });
        return Date.now() - t;
    }));

    for (const item of measures) {
        const windows = item.windows.map((w) => load.window(w.from, w.to));
        const cpu = windows.map((w) => w.cpuPctAvg).filter(Number.isFinite);
        const cpuAvg = cpu.length ? Math.round(cpu.reduce((a, b) => a + b, 0) / cpu.length) : null;
        console.log(`${item.label.padEnd(62)} ${fmt(item.summary).padEnd(34)} host cpu=${cpuAvg}%`);
    }

    const postStart = Date.now();
    while (Date.now() - postStart < 2000) await load.sampleOnce();
    const post = load.window(postStart, Date.now());
    console.log(`Host load after probes: cpu avg=${post.cpuPctAvg}% max=${post.cpuPctMax}%`);
    load.stop();
    return 0;
}

main().then((code) => {
    process.exitCode = code;
}).catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
});
