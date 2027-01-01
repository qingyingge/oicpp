'use strict';

/**
 * compile-cost.js — 拆解 compileFile 每次编译的固定开销
 * 同一源文件、同一编译参数，对照三条路径：
 *   sync   : spawnSync + windowsHide（等价外部 g++，也是 fixtures 预编译走的路）
 *   app    : 复刻 main.js compileFile 的 spawn 选项（win32 非 detached、无 windowsHide、三管道）
 *   reuse  : 同名覆盖输出（让 g++ 复用已存在的目标文件）
 * 再叠加输出目录与环境变量两组变量，用来分离「目录写入被扫描」「PATH 规模」「conhost 分配」的成本。
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const { summarize } = require('../lib/stats');
const { HostLoadSampler } = require('../lib/host-load');
const { resolveCompiler } = require('../lib/compile-fixtures');

const FIXTURES = path.join(ROOT, 'benchmarks', 'compare', 'fixtures');
const WORK = path.join(ROOT, 'benchmarks', 'compare', '.work', 'compile-cost');

function parseArgs(argv) {
    const opts = { rounds: 3, compiler: null, busyAbortPct: 40, allowBusy: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const value = () => argv[++i];
        if (arg === '--rounds') opts.rounds = parseInt(value(), 10);
        else if (arg === '--compiler') opts.compiler = value();
        else if (arg === '--busy-abort-pct') opts.busyAbortPct = parseFloat(value());
        else if (arg === '--allow-busy') opts.allowBusy = true;
        else if (arg === '--help') {
            console.log('Usage: node benchmarks/compare/tools/compile-cost.js [--rounds 3] [--compiler <path>] [--busy-abort-pct 40] [--allow-busy]');
            process.exit(0);
        }
    }
    if (!Number.isInteger(opts.rounds) || opts.rounds < 1) opts.rounds = 3;
    return opts;
}

function compileSync({ compilerPath, args, env, cwd }) {
    const startedAt = Date.now();
    const result = spawnSync(compilerPath, args, {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 120000,
        windowsHide: true
    });
    const ms = Date.now() - startedAt;
    if (result.error || result.status !== 0) {
        throw new Error(`compile failed: ${result?.error?.message || result?.stderr || `exit ${result?.status}`}`);
    }
    return ms;
}

// 复刻 src/main.js compileFile 的 spawn 选项：win32 下不 detached、不设 windowsHide、三管道
function compileAppStyle({ compilerPath, args, env, cwd }) {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const child = spawn(compilerPath, args, {
            cwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            shell: false,
            detached: process.platform !== 'win32'
        });
        let stderr = '';
        child.stdout.resume();
        child.stderr.on('data', (data) => { stderr += data.toString(); });
        child.on('error', reject);
        child.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(`compile failed: exit ${code} ${stderr}`));
                return;
            }
            resolve(Date.now() - startedAt);
        });
    });
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const compilerPath = resolveCompiler(opts.compiler);
    fs.mkdirSync(WORK, { recursive: true });
    const sessionDir = path.join(WORK, 'compare');
    fs.mkdirSync(sessionDir, { recursive: true });

    const source = path.join(FIXTURES, 'std_small.cpp');
    const compilerDir = path.dirname(compilerPath);
    const compilerRoot = path.dirname(compilerDir);

    const appLikeEnv = {
        ...process.env,
        PATH: [compilerDir, path.join(compilerRoot, 'mingw64', 'bin'), process.env.PATH || ''].join(path.delimiter),
        MINGW_PREFIX: compilerRoot,
        LIBRARY_PATH: path.join(compilerRoot, 'lib')
    };
    const shortPathEnv = {
        ...process.env,
        PATH: [compilerDir, path.join(compilerRoot, 'mingw64', 'bin')].join(path.delimiter),
        MINGW_PREFIX: compilerRoot,
        LIBRARY_PATH: path.join(compilerRoot, 'lib')
    };

    const cases = [
        { name: 'fixtures-equivalent dir + full env', outDir: WORK, env: process.env },
        { name: 'session compare dir + full env', outDir: sessionDir, env: process.env },
        { name: 'session compare dir + app env', outDir: sessionDir, env: appLikeEnv },
        { name: 'session compare dir + short PATH', outDir: sessionDir, env: shortPathEnv },
        { name: 'fixtures-equivalent dir + app env', outDir: WORK, env: appLikeEnv }
    ];

    const load = new HostLoadSampler();
    load.start();

    const rows = [];
    for (const c of cases) {
        const windowStart = Date.now();
        const freshSync = [];
        const freshApp = [];
        const reuseSync = [];
        const reusePath = path.join(c.outDir, 'reuse_probe.exe');
        for (let r = 0; r < opts.rounds; r++) {
            const args = [source, '-std=c++17', '-O2', '-o', path.join(c.outDir, `probe_${Date.now()}_${r}.exe`)];
            freshSync.push(compileSync({ compilerPath, args, env: c.env, cwd: FIXTURES }));
            freshApp.push(await compileAppStyle({ compilerPath, args, env: c.env, cwd: FIXTURES }));
            reuseSync.push(compileSync({
                compilerPath,
                args: [source, '-std=c++17', '-O2', '-o', reusePath],
                env: c.env,
                cwd: FIXTURES
            }));
        }
        rows.push({
            case: c.name,
            freshSync: summarize(freshSync),
            freshApp: summarize(freshApp),
            reuseSync: summarize(reuseSync),
            hostLoad: load.window(windowStart, Date.now())
        });
    }
    load.stop();

    console.log(`Compiler: ${compilerPath}`);
    console.log(`Source: ${source}  Rounds: ${opts.rounds}`);
    console.log('');
    console.log(['case'.padEnd(32), 'sync med'.padStart(9), 'appSpawn med'.padStart(13), 'reuse med'.padStart(10), 'sync min/max'.padStart(15), 'host'].join(''));
    for (const row of rows) {
        const host = row.hostLoad && row.hostLoad.cpuPctAvg != null ? `cpu ${Math.round(row.hostLoad.cpuPctAvg)}%` : 'n/a';
        console.log([
            row.case.padEnd(32),
            String(Math.round(row.freshSync.median)).padStart(9),
            String(Math.round(row.freshApp.median)).padStart(13),
            String(Math.round(row.reuseSync.median)).padStart(10),
            `${Math.round(row.freshSync.min)}/${Math.round(row.freshSync.max)}`.padStart(15),
            host.padStart(9)
        ].join(''));
    }

    const cpuAvg = summarize(rows.map((row) => row.hostLoad?.cpuPctAvg).filter((v) => Number.isFinite(v))).median;
    if (!opts.allowBusy && cpuAvg != null && cpuAvg >= opts.busyAbortPct) {
        console.log(`\nWARNING: host cpu averaged ${Math.round(cpuAvg)}%; absolute numbers are load-inflated, compare rows only.`);
    }
}

main();
