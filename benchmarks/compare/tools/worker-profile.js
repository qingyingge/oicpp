'use strict';

/**
 * Worker hot-path profiler.
 *
 * Drives the real src/main-process/compare-worker.js directly in a Worker thread and records
 * every progress/error message the worker emits, including the per-test genMs/stdMs/testMs the
 * worker already measures. This isolates the worker hot path from IPC, UI and compilation, so
 * the remaining wall time can be attributed: generator launch, std/test launch, program runtime,
 * and the idle gap that is pure harness overhead.
 *
 * Usage: node benchmarks/compare/tools/worker-profile.js --gen <exe> --std <exe> --test <exe>
 *        [--tests 100] [--threads 1,4,12] [--time-limit 2000] [--allow-busy]
 */

const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');

const { HostLoadSampler } = require('../lib/host-load');
const { percentile, summarize } = require('../lib/stats');
const { prepareFixtures, resolveCompiler } = require('../lib/compile-fixtures');

const WORKER_PATH = path.resolve(__dirname, '..', '..', '..', 'src', 'main-process', 'compare-worker.js');

function parseArgs(argv) {
    const opts = {
        tests: 100,
        threads: [1, 4, 12],
        timeLimit: 2000,
        generatorTimeout: 2000,
        compiler: null,
        out: null,
        busyAbortPct: 40,
        allowBusy: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const needValue = () => {
            if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
            return argv[++i];
        };
        switch (arg) {
            case '--tests': opts.tests = Math.max(1, parseInt(needValue(), 10) || 100); break;
            case '--threads': opts.threads = needValue().split(',').map((v) => parseInt(v.trim(), 10)).filter((v) => v > 0); break;
            case '--time-limit': opts.timeLimit = parseInt(needValue(), 10); break;
            case '--generator-timeout': opts.generatorTimeout = parseInt(needValue(), 10); break;
            case '--compiler': opts.compiler = needValue(); break;
            case '--out': opts.out = needValue(); break;
            case '--busy-abort-pct': opts.busyAbortPct = parseFloat(needValue()); break;
            case '--allow-busy': opts.allowBusy = true; break;
            case '--help':
                console.log([
                    'Usage: node benchmarks/compare/tools/worker-profile.js [options]',
                    '  --tests <n>            tests per run (default 100)',
                    '  --threads <list>       worker counts to profile (default 1,4,12)',
                    '  --time-limit <ms>      per-program time limit (default 2000)',
                    '  --generator-timeout <ms> generator time limit (default 2000)',
                    '  --compiler <path>      compiler for fixtures (default: auto)',
                    '  --out <path>           write JSON report',
                    '  --busy-abort-pct <n>   refuse to measure on a busier host (default 40)',
                    '  --allow-busy           measure anyway'
                ].join('\n'));
                process.exit(0);
                break;
            default: throw new Error(`Unknown option: ${arg}`);
        }
    }
    return opts;
}

function profileRun({ workerPath, gen, stdPath, testPath, tests, threadCount, timeLimit, generatorTimeout }) {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const perTest = [];
        const errors = [];
        const warnings = [];
        const workerDones = [];
        const workers = [];
        const perThread = Math.ceil(tests / threadCount);
        let settled = 0;
        let finished = false;
        let firstErrorAt = null;

        const finish = (extra) => {
            if (finished) return;
            finished = true;
            const totalMs = Date.now() - startedAt;
            for (const w of workers) {
                try { w.terminate(); } catch (_) { }
            }
            resolve({ totalMs, perTest, errors, warnings, workerDones, firstErrorAt, ...extra });
        };

        const failHard = (message) => {
            for (const w of workers) {
                try { w.terminate(); } catch (_) { }
            }
            reject(new Error(message));
        };

        let stopSent = false;
        const sendStop = () => {
            if (stopSent) return;
            stopSent = true;
            for (const w of workers) {
                try { w.postMessage({ type: 'stop' }); } catch (_) { }
            }
        };

        for (let t = 0; t < threadCount; t++) {
            const startIdx = t * perThread + 1;
            const count = Math.min(perThread, tests - startIdx + 1);
            if (count <= 0) continue;
            const worker = new Worker(workerPath);
            workers.push(worker);
            worker.on('message', (msg) => {
                if (msg.type === 'progress') {
                    perTest.push({
                        testIndex: msg.testIndex,
                        genMs: msg.genMs ?? null,
                        stdMs: msg.stdMs ?? null,
                        testMs: msg.testMs ?? null,
                        genLen: msg.genLen ?? null,
                        atMs: Date.now() - startedAt
                    });
                } else if (msg.type === 'error') {
                    errors.push({
                        testIndex: msg.testIndex,
                        kind: msg.kind,
                        code: msg.code,
                        genMs: msg.genMs ?? null,
                        stdMs: msg.stdMs ?? null,
                        testMs: msg.testMs ?? null,
                        atMs: Date.now() - startedAt
                    });
                    if (errors.length === 1) {
                        firstErrorAt = Date.now() - startedAt;
                        sendStop();
                    }
                } else if (msg.type === 'fastspawn-load-warning') {
                    warnings.push({ code: 'fastspawn_fallback', message: msg.message });
                } else if (msg.type === 'done') {
                    workerDones.push(Date.now() - startedAt);
                    settled++;
                    if (settled >= workers.length) finish({});
                }
            });
            worker.on('error', (err) => failHard(`worker error: ${err.message}`));
            worker.on('exit', (code) => {
                if (!finished && code !== 0) failHard(`worker exited with code ${code}`);
            });
            worker.postMessage({
                type: 'run-tests',
                startIdx, count,
                gen, stdPath, testPath,
                timeout: timeLimit,
                generatorTimeout
            });
        }
    });
}

function describeTiming(values) {
    const clean = values.filter((v) => Number.isFinite(v));
    if (!clean.length) return { count: 0, min: null, median: null, p95: null, max: null, sum: null };
    return {
        count: clean.length,
        min: summarize(clean).min,
        median: summarize(clean).median,
        p95: percentile(clean, 0.95),
        max: summarize(clean).max,
        sum: Math.round(clean.reduce((a, b) => a + b, 0))
    };
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!fs.existsSync(WORKER_PATH)) throw new Error(`worker not found: ${WORKER_PATH}`);

    const load = new HostLoadSampler();
    load.start();
    const before = await load.sampleOnce();
    console.log(`Host load preflight: cpu avg=${before.cpuPct}% free mem=${before.freeMemMB}MB queue=${before.queueLength}`);
    if (!opts.allowBusy && before.cpuPct !== null && before.cpuPct >= opts.busyAbortPct) {
        console.log(`Aborted: host too busy (${before.cpuPct}% >= ${opts.busyAbortPct}%). Close background work, or pass --allow-busy.`);
        load.stop();
        process.exitCode = 1;
        return;
    }

    const root = path.resolve(__dirname, '..', '..', '..');
    const compilerPath = resolveCompiler(opts.compiler);
    const workDir = path.join(root, 'benchmarks', 'compare', '.work', 'worker-profile');
    fs.mkdirSync(workDir, { recursive: true });
    const fakeSession = { bin: path.join(workDir, 'bin'), temp: path.join(workDir, 'tmp') };
    fs.mkdirSync(fakeSession.bin, { recursive: true });
    fs.mkdirSync(fakeSession.temp, { recursive: true });
    const fixtures = prepareFixtures({ compilerPath, session: fakeSession, root });
    console.log(`Fixtures: ${fixtures.outputs ? Object.keys(fixtures.outputs).join(', ') : '(none)'} (compiled in ${fixtures.prepMs} ms)`);

    const suites = [
        { name: 'match-small', fixture: fixtures.matchSmall, timeLimit: opts.timeLimit },
        { name: 'match-large', fixture: fixtures.matchLarge, timeLimit: 3000 },
        { name: 'mismatch-small', fixture: fixtures.mismatchSmall, timeLimit: opts.timeLimit },
        { name: 'tle-100ms', fixture: fixtures.tle, timeLimit: 100 }
    ];

    const report = { hostLoad: { preflight: before }, runs: [] };
    for (const suite of suites) {
        const timeLimit = suite.timeLimit ?? opts.timeLimit;
        for (const threadCount of opts.threads) {
            const runStart = Date.now();
            const result = await profileRun({
                workerPath: WORKER_PATH,
                gen: suite.fixture.generator,
                stdPath: suite.fixture.stdExe,
                testPath: suite.fixture.testExe,
                tests: suite.tests ?? opts.tests,
                threadCount,
                timeLimit,
                generatorTimeout: opts.generatorTimeout
            });
            const window = load.window(runStart, Date.now());
            const gen = describeTiming(result.perTest.map((t) => t.genMs));
            const std = describeTiming(result.perTest.map((t) => t.stdMs));
            const test = describeTiming(result.perTest.map((t) => t.testMs));
            const perTestWall = [];
            for (let i = 1; i < result.perTest.length; i++) {
                perTestWall.push(result.perTest[i].atMs - result.perTest[i - 1].atMs);
            }
            const row = {
                suite: suite.name,
                threadCount,
                tests: suite.tests ?? opts.tests,
                timeLimit,
                totalMs: result.totalMs,
                firstErrorAtMs: result.firstErrorAt ?? null,
                progressCount: result.perTest.length,
                errorCount: result.errors.length,
                genMs: gen,
                stdMs: std,
                testMs: test,
                testsPerSec: result.totalMs > 0 ? (result.perTest.length / result.totalMs) * 1000 : null,
                progressInterval: summarize(perTestWall),
                hostLoad: window
            };
            report.runs.push(row);
            const busySum = (gen.sum + std.sum + test.sum);
            console.log(
                `${suite.name.padEnd(15)} threads=${String(threadCount).padStart(2)} `
                + `total=${String(result.totalMs).padStart(6)}ms `
                + `gen med=${gen.median} sum=${gen.sum}ms `
                + `std med=${std.median} sum=${std.sum}ms `
                + `test med=${test.median} sum=${test.sum}ms `
                + `program-sum/total=${((busySum / 1000) / (result.totalMs / 1000)).toFixed(2)}x host=${window.cpuPctAvg}%`
            );
        }
    }

    const after = await load.sampleOnce();
    report.hostLoad.after = after;
    console.log(`Host load after: cpu avg=${after.cpuPct}%`);
    load.stop();

    if (opts.out) {
        fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
        fs.writeFileSync(path.resolve(opts.out), JSON.stringify(report, null, 2));
        console.log(`Report: ${path.resolve(opts.out)}`);
    }
}

main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
});
