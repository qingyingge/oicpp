'use strict';

/**
 * Per-test process launch cost probe for the compare worker hot path.
 *
 * A compare test costs three launches (generator, std, test). On Windows each launch goes
 * through Node child_process with pipes + DETACHED_PROCESS + CREATE_NO_WINDOW, so the fixed
 * launch cost, not the program itself, dominates short-test throughput. This tool measures the
 * launch variants the worker could plausibly use, stamped against live host CPU load.
 *
 * Usage: node benchmarks/compare/tools/spawn-cost.js [--exe <path>] [--rounds 20] [--allow-busy]
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { HostLoadSampler } = require('../lib/host-load');
const { summarize } = require('../lib/stats');

function parseArgs(argv) {
    const opts = { exe: null, rounds: 20, busyAbortPct: 40, allowBusy: false, out: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const needValue = () => {
            if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
            return argv[++i];
        };
        switch (arg) {
            case '--exe': opts.exe = needValue(); break;
            case '--rounds': opts.rounds = Math.max(3, parseInt(needValue(), 10) || 20); break;
            case '--busy-abort-pct': opts.busyAbortPct = parseFloat(needValue()); break;
            case '--allow-busy': opts.allowBusy = true; break;
            case '--out': opts.out = needValue(); break;
            default: throw new Error(`Unknown option: ${arg}`);
        }
    }
    return opts;
}

function pickExe(explicit) {
    if (explicit) {
        if (!fs.existsSync(explicit)) throw new Error(`exe not found: ${explicit}`);
        return path.resolve(explicit);
    }
    const candidates = [process.execPath];
    for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate)) return candidate;
    }
    return process.execPath;
}

function once(exePath, mode, input) {
    return new Promise((resolve) => {
        const start = Date.now();
        const base = { windowsHide: true };
        let options;
        if (mode === 'pipes-detached') {
            options = { ...base, stdio: ['pipe', 'pipe', 'pipe'], detached: true };
        } else if (mode === 'pipes-nodetach') {
            options = { ...base, stdio: ['pipe', 'pipe', 'pipe'] };
        } else if (mode === 'pipes-nowindow-nohide') {
            options = { stdio: ['pipe', 'pipe', 'pipe'], detached: true };
        } else if (mode === 'ignore-stdio') {
            options = { ...base, stdio: 'ignore', detached: true };
        } else if (mode === 'inherit-stdio') {
            options = { ...base, stdio: 'inherit', detached: true };
        } else {
            throw new Error(`unknown mode ${mode}`);
        }
        const proc = spawn(exePath, [], options);
        let bytes = 0;
        if (proc.stdout) proc.stdout.on('data', (d) => { bytes += d.length; });
        if (proc.stderr) proc.stderr.resume();
        if (input !== null && proc.stdin) {
            try {
                proc.stdin.on('error', () => { });
                proc.stdin.write(input);
                proc.stdin.end();
            } catch (_) { }
        }
        proc.on('close', () => resolve({ ms: Date.now() - start, bytes }));
        proc.on('error', (error) => resolve({ ms: Date.now() - start, error: error.message }));
    });
}

async function measure(exePath, mode, input, rounds) {
    const times = [];
    for (let i = 0; i < rounds; i++) {
        const r = await once(exePath, mode, input);
        if (r.error) return { error: r.error };
        times.push(r.ms);
    }
    return summarize(times);
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const exePath = pickExe(opts.exe);
    const load = new HostLoadSampler();
    load.start();
    const before = await load.sampleOnce();
    console.log(`Exe: ${exePath}`);
    console.log(`Host load before probes: cpu avg=${before.cpuPct}% free mem=${before.freeMemMB}MB`);
    if (!opts.allowBusy && before.cpuPct !== null && before.cpuPct >= opts.busyAbortPct) {
        console.log(`Aborted: host too busy (${before.cpuPct}% >= ${opts.busyAbortPct}%). Close background work, or pass --allow-busy.`);
        load.stop();
        process.exitCode = 1;
        return;
    }

    const modes = [
        ['pipes + detached (worker today)', 'pipes-detached'],
        ['pipes, no detach', 'pipes-nodetach'],
        ['pipes + detached, no windowsHide', 'pipes-nowindow-nohide'],
        ['stdio ignore + detached', 'ignore-stdio'],
        ['stdio inherit + detached', 'inherit-stdio']
    ];
    const results = [];
    for (const [label, mode] of modes) {
        const startedAt = Date.now();
        const withInput = await measure(exePath, mode, '1 2\n', opts.rounds);
        const inputLoad = load.window(startedAt, Date.now());
        const noInput = await measure(exePath, mode, null, opts.rounds);
        const row = {
            label,
            mode,
            withInput,
            withoutInput: noInput,
            inputHostCpuAvg: inputLoad.cpuPctAvg,
            inputHostCpuMax: inputLoad.cpuPctMax
        };
        results.push(row);
        const fmt = (s) => s.error ? `error: ${s.error}` : `min=${s.min} med=${s.median} max=${s.max}`;
        console.log(`${label.padEnd(38)} stdin-written ${fmt(withInput).padEnd(26)} host cpu=${inputLoad.cpuPctAvg}%`);
        console.log(`${''.padEnd(38)} no stdin      ${fmt(noInput)}`);
    }

    const after = await load.sampleOnce();
    console.log(`Host load after probes: cpu avg=${after.cpuPct}%`);

    if (opts.out) {
        fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
        fs.writeFileSync(path.resolve(opts.out), JSON.stringify({ exePath, rounds: opts.rounds, results }, null, 2));
        console.log(`Report: ${path.resolve(opts.out)}`);
    }
    load.stop();
}

main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
});
