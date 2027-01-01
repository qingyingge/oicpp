'use strict';

/**
 * compile-parallel.js — 对拍面板编译阶段的并行收益 A/B
 * 面板 compilePrograms 现在串行编译 std -> test -> generator（三次 g++）。
 * 这里用同一批夹具、同一主机负载采样，交替测量：
 *   serial   : 三次 spawnSync 依次执行（等价当前面板行为）
 *   parallel : 三次同时 spawn（等价并行化 compilePrograms）
 * 每轮交替一次，抵消主机负载漂移；另外测 g++ 纯启动成本与空文件编译，分离启动开销与实际编译量。
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const { summarize } = require('../lib/stats');
const { HostLoadSampler } = require('../lib/host-load');
const { resolveCompiler } = require('../lib/compile-fixtures');

const FIXTURES = path.join(ROOT, 'benchmarks', 'compare', 'fixtures');
const WORK = path.join(ROOT, 'benchmarks', 'compare', '.work', 'compile-parallel');
const ARGS = ['-std=c++17', '-O2'];

function parseArgs(argv) {
    const opts = { rounds: 4, compiler: null, allowBusy: false, busyAbortPct: 60 };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const value = () => argv[++i];
        if (arg === '--rounds') opts.rounds = parseInt(value(), 10);
        else if (arg === '--compiler') opts.compiler = value();
        else if (arg === '--allow-busy') opts.allowBusy = true;
        else if (arg === '--busy-abort-pct') opts.busyAbortPct = parseFloat(value());
        else if (arg === '--help') {
            console.log('Usage: node benchmarks/compare/tools/compile-parallel.js [--rounds 4] [--compiler <path>] [--allow-busy] [--busy-abort-pct 60]');
            process.exit(0);
        }
    }
    if (!Number.isInteger(opts.rounds) || opts.rounds < 1) opts.rounds = 4;
    return opts;
}

function compileSpawn({ compilerPath, source, output }) {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const child = spawn(compilerPath, [source, ...ARGS, '-o', output], {
            cwd: FIXTURES,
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
                reject(new Error(`compile failed (${source}) exit ${code}: ${stderr.slice(0, 200)}`));
                return;
            }
            resolve(Date.now() - startedAt);
        });
    });
}

function compileBlocking({ compilerPath, source, output }) {
    const startedAt = Date.now();
    const result = spawnSync(compilerPath, [source, ...ARGS, '-o', output], {
        cwd: FIXTURES,
        encoding: 'utf8',
        timeout: 120000,
        windowsHide: true
    });
    const ms = Date.now() - startedAt;
    if (result.error || result.status !== 0) {
        throw new Error(`compile failed (${source}): ${result?.error?.message || result?.stderr || `exit ${result?.status}`}`);
    }
    return ms;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const compilerPath = resolveCompiler(opts.compiler);
    fs.mkdirSync(WORK, { recursive: true });

    const sources = [
        { name: 'std', file: path.join(FIXTURES, 'std_small.cpp') },
        { name: 'test', file: path.join(FIXTURES, 'mismatch_small.cpp') },
        { name: 'gen', file: path.join(FIXTURES, 'generator_small.cpp') }
    ];

    // 空文件与最小文件：分离 g++ 启动成本与编译量
    const emptyPath = path.join(WORK, 'empty.cpp');
    fs.writeFileSync(emptyPath, 'int main(){return 0;}\n');
    const startupOnly = [];
    const startupNoHide = [];
    for (let i = 0; i < opts.rounds; i++) {
        startupOnly.push(compileBlocking({ compilerPath, source: emptyPath, output: path.join(WORK, `empty_${Date.now()}_${i}.exe`) }));
        startupNoHide.push(await compileSpawn({ compilerPath, source: emptyPath, output: path.join(WORK, `empty_spawn_${Date.now()}_${i}.exe`) }));
    }

    const serial = [];
    const parallel = [];
    const perFixture = { std: [], test: [], gen: [] };
    const serialWindows = [];
    const parallelWindows = [];

    const load = new HostLoadSampler();
    load.start();

    for (let r = 0; r < opts.rounds; r++) {
        // 交替顺序：先 serial 后 parallel，再反过来，抵消负载漂移
        const order = r % 2 === 0 ? ['serial', 'parallel'] : ['parallel', 'serial'];
        for (const mode of order) {
            const stamp = Date.now();
            if (mode === 'serial') {
                const startedAt = Date.now();
                for (const s of sources) {
                    const ms = compileBlocking({ compilerPath, source: s.file, output: path.join(WORK, `s_${s.name}_${stamp}.exe`) });
                    perFixture[s.name].push(ms);
                }
                serial.push(Date.now() - startedAt);
                serialWindows.push(load.window(startedAt, Date.now()));
            }
            else {
                const startedAt = Date.now();
                const msPer = await Promise.all(sources.map((s) => compileSpawn({ compilerPath, source: s.file, output: path.join(WORK, `p_${s.name}_${stamp}.exe`) })));
                msPer.forEach((ms, idx) => perFixture[sources[idx].name].push(ms));
                parallel.push(Date.now() - startedAt);
                parallelWindows.push(load.window(startedAt, Date.now()));
            }
        }
    }
    load.stop();

    const s = summarize(serial);
    const p = summarize(parallel);
    const avgCpu = (windows) => {
        const vals = windows.map((w) => w && w.cpuPctAvg).filter((v) => Number.isFinite(v));
        return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
    };
    console.log(`Compiler: ${compilerPath}`);
    console.log(`Rounds: ${opts.rounds} (alternating serial/parallel)`);
    console.log('');
    console.log(`g++ trivial-file compile  spawnSync med ${Math.round(summarize(startupOnly).median)}ms  min ${Math.round(summarize(startupOnly).min)}ms`);
    console.log(`g++ trivial-file compile  appSpawn    med ${Math.round(summarize(startupNoHide).median)}ms  min ${Math.round(summarize(startupNoHide).min)}ms`);
    console.log('');
    console.log(`3-fixture serial   med ${Math.round(s.median)}ms  min ${Math.round(s.min)}ms  max ${Math.round(s.max)}ms  host cpu avg ${avgCpu(serialWindows)}%`);
    console.log(`3-fixture parallel med ${Math.round(p.median)}ms  min ${Math.round(p.min)}ms  max ${Math.round(p.max)}ms  host cpu avg ${avgCpu(parallelWindows)}%`);
    console.log(`saving (median)      ${Math.round(s.median - p.median)}ms  (${((1 - p.median / s.median) * 100).toFixed(1)}%)`);
    console.log('');
    for (const key of Object.keys(perFixture)) {
        const d = summarize(perFixture[key]);
        console.log(`  ${key.padEnd(6)} med ${String(Math.round(d.median)).padStart(5)}ms  min ${Math.round(d.min)}ms  max ${Math.round(d.max)}ms`);
    }

    const cpuAvg = summarize([...serialWindows, ...parallelWindows].map((w) => w.cpuPctAvg)).median;
    if (!opts.allowBusy && Number.isFinite(cpuAvg) && cpuAvg >= opts.busyAbortPct) {
        console.log(`\nNOTE: host cpu averaged ${Math.round(cpuAvg)}% (high). Ratios remain usable, absolutes are inflated.`);
    }
}

main();
