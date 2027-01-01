'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { percentile, summarize } = require('./lib/stats');
const { HostLoadSampler } = require('./lib/host-load');
const { launchApp, prepareSession } = require('./lib/electron-driver');
const { getCompilerVersion, prepareFixtures, resolveCompiler } = require('./lib/compile-fixtures');

const ROOT = path.resolve(__dirname, '..', '..');
const ENGINE_SCRIPT = path.join(__dirname, 'lib', 'renderer', 'engine-bench.js');
const UI_SCRIPT = path.join(__dirname, 'lib', 'renderer', 'ui-bench.js');

function parseArgs(argv) {
    const opts = {
        compiler: null,
        repeats: null,
        warmups: null,
        threads: null,
        suite: 'engine,ui',
        quick: false,
        scenario: null,
        timeoutMs: 120000,
        out: path.join('benchmarks', 'compare', 'results', 'latest.json'),
        keepWork: false,
        verbose: false,
        skipLoadCheck: false,
        preflightSeconds: 5,
        busyAbortPct: 70
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const needValue = () => {
            if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
            return argv[++i];
        };
        switch (arg) {
            case '--compiler':
                opts.compiler = needValue();
                break;
            case '--repeats':
                opts.repeats = parseInt(needValue(), 10);
                break;
            case '--warmups':
                opts.warmups = parseInt(needValue(), 10);
                break;
            case '--threads':
                opts.threads = needValue().split(',').map((value) => parseInt(value.trim(), 10));
                break;
            case '--suite':
                opts.suite = needValue();
                break;
            case '--scenario':
                opts.scenario = needValue().split(',').map((value) => value.trim()).filter(Boolean);
                break;
            case '--quick':
                opts.quick = true;
                break;
            case '--timeout':
                opts.timeoutMs = parseInt(needValue(), 10);
                break;
            case '--out':
                opts.out = needValue();
                break;
            case '--keep-work':
                opts.keepWork = true;
                break;
            case '--skip-load-check':
                opts.skipLoadCheck = true;
                break;
            case '--preflight-seconds':
                opts.preflightSeconds = parseInt(needValue(), 10);
                break;
            case '--busy-abort-pct':
                opts.busyAbortPct = parseInt(needValue(), 10);
                break;
            case '--verbose':
                opts.verbose = true;
                break;
            case '--help':
            case '-h':
                opts.help = true;
                break;
            default:
                throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (opts.repeats !== null && (!Number.isInteger(opts.repeats) || opts.repeats < 1)) {
        throw new Error('--repeats must be a positive integer');
    }
    if (opts.warmups !== null && (!Number.isInteger(opts.warmups) || opts.warmups < 0)) {
        throw new Error('--warmups must be a non-negative integer');
    }
    if (opts.threads !== null) {
        if (!opts.threads.length || opts.threads.some((value) => !Number.isInteger(value) || value < 1)) {
            throw new Error('--threads must be a comma-separated list of positive integers');
        }
        opts.threads = [...new Set(opts.threads)];
    }
    if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1000) {
        throw new Error('--timeout must be an integer in milliseconds (>= 1000)');
    }
    if (!Number.isInteger(opts.preflightSeconds) || opts.preflightSeconds < 1) {
        throw new Error('--preflight-seconds must be a positive integer');
    }
    if (!Number.isInteger(opts.busyAbortPct) || opts.busyAbortPct < 1 || opts.busyAbortPct > 100) {
        throw new Error('--busy-abort-pct must be an integer between 1 and 100');
    }
    return opts;
}

function printHelp() {
    console.log(`Usage: node benchmarks/compare/run.js [options]

Runs real Electron app benchmarks for the compare engine (renderer -> IPC -> preload -> main -> worker)
and the actual CodeComparer panel flow (compile + run + DOM updates).

Options:
  --compiler <path>       C++ compiler path (default: CXX / PATH g++ / clang++)
  --repeats <n>           Measured runs per matrix cell (default: 3, quick: 1)
  --warmups <n>           Warmup runs per matrix cell (default: 1, quick: 0)
  --threads <list>        Override thread list for all scenarios, e.g. 1,2,4,8,12
  --suite <list>          engine,ui or both (default: engine,ui)
  --scenario <list>       Comma-separated scenario names (match-small,match-large,mismatch-small,tle-100ms)
  --quick                 Smaller matrix for smoke testing
  --timeout <ms>          Per-run timeout passed to the renderer (default: 120000)
  --out <path>            JSON report path (default: benchmarks/compare/results/latest.json)
  --keep-work             Keep benchmarks/compare/.work session directory
  --verbose               Print Electron logs and per-run timings
  --skip-load-check       Do not gate the run on measured background CPU load
  --preflight-seconds <n> Background load sampling window before the matrix (default: 5)
  --busy-abort-pct <n>    Abort when preflight average CPU exceeds n percent (default: 70)
  -h, --help              Show this help`);
}

function buildMatrix(opts) {
    const quick = opts.quick;
    const engine = [
        {
            suite: 'engine',
            name: 'match-small',
            fixture: 'matchSmall',
            totalTests: quick ? 30 : 200,
            timeLimit: 2000,
            expect: 'complete',
            threads: opts.threads || (quick ? [1, 4] : [1, 2, 4, 8, 12])
        },
        {
            suite: 'engine',
            name: 'match-large',
            fixture: 'matchLarge',
            totalTests: quick ? 10 : 100,
            timeLimit: 3000,
            expect: 'complete',
            threads: opts.threads || (quick ? [1, 4] : [1, 2, 4, 8, 12])
        },
        {
            suite: 'engine',
            name: 'mismatch-small',
            fixture: 'mismatchSmall',
            totalTests: quick ? 60 : 500,
            timeLimit: 2000,
            expect: 'error',
            expectedCodes: ['mismatch'],
            threads: opts.threads || [1, 4, 12]
        },
        {
            suite: 'engine',
            name: 'tle-100ms',
            fixture: 'tle',
            totalTests: quick ? 20 : 100,
            timeLimit: 100,
            expect: 'error',
            expectedCodes: ['std_timeout', 'test_timeout'],
            threads: opts.threads || [1, 4, 12]
        }
    ];
    const ui = [
        {
            suite: 'ui',
            name: 'match-small',
            fixture: 'matchSmall',
            totalTests: quick ? 30 : 100,
            timeLimit: 2000,
            expect: 'complete',
            threads: opts.threads || (quick ? [1, 4] : [1, 4, 12])
        },
        {
            suite: 'ui',
            name: 'mismatch-small',
            fixture: 'mismatchSmall',
            totalTests: quick ? 60 : 500,
            timeLimit: 2000,
            expect: 'error',
            expectedCodes: ['mismatch'],
            threads: opts.threads || (quick ? [1] : [1, 4, 12])
        }
    ];
    const suites = new Set(opts.suite.split(',').map((item) => item.trim()).filter(Boolean));
    let matrix = [];
    if (suites.has('engine')) matrix = matrix.concat(engine);
    if (suites.has('ui')) matrix = matrix.concat(ui);
    if (opts.scenario) {
        const selected = new Set(opts.scenario);
        matrix = matrix.filter((item) => selected.has(item.name));
    }
    return matrix;
}

async function preflightLoad(load, seconds) {
    const start = Date.now();
    const end = start + seconds * 1000;
    while (Date.now() < end) {
        await load.sampleOnce();
    }
    return load.window(start, Date.now());
}

function intervalSummary(progressTimes) {
    if (!Array.isArray(progressTimes) || progressTimes.length < 2) {
        return { count: 0, p50: null, p95: null };
    }
    const intervals = [];
    for (let i = 1; i < progressTimes.length; i++) {
        const delta = progressTimes[i] - progressTimes[i - 1];
        if (Number.isFinite(delta)) intervals.push(delta);
    }
    if (!intervals.length) return { count: 0, p50: null, p95: null };
    intervals.sort((a, b) => a - b);
    return {
        count: intervals.length,
        p50: percentile(intervals, 0.5),
        p95: percentile(intervals, 0.95)
    };
}

function normalizeEngineRuns(scenario, raw) {
    const complete = raw.complete || {};
    const completed = Number.isFinite(complete.completed) ? complete.completed : 0;
    const failed = Number.isFinite(complete.failed) ? complete.failed : 0;
    const warnings = (raw.warnings || []).map((item) => ({
        code: item.code || item.type || 'warning',
        type: item.type || '',
        message: item.message || ''
    }));
    const errors = (raw.errors || []).map((item) => ({
        timeMs: item.timeMs,
        testNumber: item.testNumber,
        type: item.type,
        code: item.code,
        exitCode: item.exitCode,
        genMs: item.genMs,
        stdMs: item.stdMs,
        testMs: item.testMs
    }));
    const progress = intervalSummary(raw.progressTimes);
    const result = {
        totalMs: raw.totalMs,
        invokeMs: raw.invokeMs,
        completed,
        failed,
        stopped: !!complete.stopped,
        testsPerSec: raw.totalMs > 0 ? (completed / raw.totalMs) * 1000 : null,
        firstErrorMs: raw.firstErrorMs,
        errorToCompleteMs: raw.errorToCompleteMs,
        stopInvokeMs: raw.stopInvokeMs,
        progressIntervalP50Ms: progress.p50,
        progressIntervalP95Ms: progress.p95,
        progressCount: raw.progressTimes ? raw.progressTimes.length : 0,
        warnings,
        errors,
        timedOut: !!raw.timedOut,
        fatal: raw.fatal || null,
        validation: validateEngine(scenario, raw)
    };
    return result;
}

function validateEngine(scenario, raw) {
    const issues = [];
    if (raw.timedOut) issues.push('run timed out');
    if (raw.fatal) issues.push(`fatal: ${raw.fatal}`);
    if (!raw.complete) issues.push('no compare-complete event');
    const complete = raw.complete || {};
    const warnings = raw.warnings || [];
    const unexpectedWarnings = warnings.filter((item) => {
        const code = item.code || item.type || '';
        return code && code !== 'fastspawn_fallback' && code !== 'fastspawn-load-warning';
    });
    if (unexpectedWarnings.length) {
        issues.push(`unexpected warnings: ${unexpectedWarnings.map((item) => item.code || item.type).join(', ')}`);
    }
    if (scenario.expect === 'complete') {
        if ((raw.errors || []).length) {
            issues.push(`unexpected errors: ${raw.errors.map((item) => item.code || item.type).join(', ')}`);
        }
        if (complete.stopped) issues.push('run was stopped unexpectedly');
        if (complete.completed !== scenario.totalTests) {
            issues.push(`completed ${complete.completed} != ${scenario.totalTests}`);
        }
        if (complete.failed !== 0) issues.push(`failed ${complete.failed} != 0`);
    } else if (scenario.expect === 'error') {
        const errors = raw.errors || [];
        if (!errors.length) {
            issues.push('expected an error event but none was received');
        } else {
            const first = errors[0];
            const code = first.code || first.type || '';
            if (scenario.expectedCodes && !scenario.expectedCodes.includes(code)) {
                issues.push(`unexpected error code ${code}`);
            }
            if (raw.firstErrorMs === null) issues.push('missing first error timing');
        }
        if (!complete.stopped) issues.push('expected compare-complete with stopped=true');
    }
    return { ok: issues.length === 0, issues };
}

function normalizeUiRun(scenario, raw) {
    const snapshot = raw.snapshot || {};
    const completed = Number.isFinite(snapshot.completedTests) ? snapshot.completedTests : 0;
    const failed = Number.isFinite(snapshot.failedTests) ? snapshot.failedTests : 0;
    const warnings = (raw.warnings || []).map((item) => ({
        code: item.code || item.type || 'warning',
        type: item.type || '',
        message: item.message || ''
    }));
    const errors = (raw.errors || []).map((item) => ({
        timeMs: item.timeMs,
        testNumber: item.testNumber,
        type: item.type,
        code: item.code
    }));
    const progress = intervalSummary(raw.progressTimes);
    return {
        totalMs: raw.totalMs,
        uiDoneMs: raw.uiDoneMs,
        engineStopWaitMs: raw.engineStopWaitMs,
        compileMs: raw.compileMs,
        engineMs: raw.engineMs,
        cleanupMs: raw.cleanupMs,
        uiOverheadMs: raw.uiOverheadMs,
        completed,
        failed,
        stopped: !!snapshot.stopped,
        testsPerSec: raw.totalMs > 0 ? (completed / raw.totalMs) * 1000 : null,
        firstErrorMs: raw.firstErrorMs,
        errorToCompleteMs: raw.errorToCompleteMs,
        progressIntervalP50Ms: progress.p50,
        progressIntervalP95Ms: progress.p95,
        progressCount: raw.progressTimes ? raw.progressTimes.length : 0,
        warnings,
        errors,
        timedOut: !!raw.timedOut,
        startError: raw.startError || null,
        snapshot,
        phase: raw.phase || null,
        extra: raw.extra || null,
        validation: validateUi(scenario, raw)
    };
}

function validateUi(scenario, raw) {
    const issues = [];
    const snapshot = raw.snapshot || {};
    if (raw.timedOut) issues.push('run timed out');
    if (raw.startError) issues.push(`start error: ${raw.startError}`);
    if (raw.extra?.finishError) issues.push(`finish error: ${raw.extra.finishError}`);
    const warnings = raw.warnings || [];
    const unexpectedWarnings = warnings.filter((item) => {
        const code = item.code || item.type || '';
        return code && code !== 'fastspawn_fallback' && code !== 'fastspawn-load-warning';
    });
    if (unexpectedWarnings.length) {
        issues.push(`unexpected warnings: ${unexpectedWarnings.map((item) => item.code || item.type).join(', ')}`);
    }
    if (scenario.expect === 'complete') {
        if (snapshot.mode !== 'complete') issues.push(`final mode ${snapshot.mode} != complete`);
        if (snapshot.completedTests !== scenario.totalTests) {
            issues.push(`completed ${snapshot.completedTests} != ${scenario.totalTests}`);
        }
        if (snapshot.failedTests !== 0) issues.push(`failed ${snapshot.failedTests} != 0`);
        if (snapshot.errorType || (raw.errors || []).length) {
            issues.push(`unexpected error: ${snapshot.errorCode || snapshot.errorType}`);
        }
    } else if (scenario.expect === 'error') {
        if (snapshot.mode !== 'error') issues.push(`final mode ${snapshot.mode} != error`);
        const code = snapshot.errorCode || snapshot.errorType || '';
        if (scenario.expectedCodes && !scenario.expectedCodes.includes(code)) {
            issues.push(`unexpected error code ${code || '(none)'}`);
        }
        if (!Number.isFinite(raw.firstErrorMs)) issues.push('missing first error timing');
    }
    return { ok: issues.length === 0, issues };
}

function aggregateRuns(scenario, threadCount, runs) {
    const metric = (key) => summarize(runs.map((run) => run[key]));
    const errorExpected = scenario.expect === 'error';
    return {
        suite: scenario.suite,
        scenario: scenario.name,
        fixture: scenario.fixture,
        threadCount,
        effectiveThreadCount: runs.map((run) => run.snapshot?.effectiveThreadCount ?? threadCount).find((value) => value !== null && value !== undefined) || threadCount,
        totalTests: scenario.totalTests,
        timeLimit: scenario.timeLimit,
        expect: scenario.expect,
        repeats: runs.length,
        allValid: runs.every((run) => run.validation.ok),
        metrics: {
            totalMs: metric('totalMs'),
            uiDoneMs: metric('uiDoneMs'),
            engineStopWaitMs: metric('engineStopWaitMs'),
            testsPerSec: metric('testsPerSec'),
            compileMs: metric('compileMs'),
            engineMs: metric('engineMs'),
            cleanupMs: metric('cleanupMs'),
            uiOverheadMs: metric('uiOverheadMs'),
            firstErrorMs: metric('firstErrorMs'),
            errorToCompleteMs: metric('errorToCompleteMs'),
            stopInvokeMs: metric('stopInvokeMs'),
            progressIntervalP50Ms: metric('progressIntervalP50Ms'),
            progressIntervalP95Ms: metric('progressIntervalP95Ms')
        },
        expectedError: errorExpected,
        hostLoad: summarizeHostLoad(runs),
        warnings: runs.flatMap((run) => run.warnings.map((item) => item.code)),
        errorCodes: runs.flatMap((run) => run.errors.map((item) => item.code || item.type)),
        runs
    };
}

function summarizeHostLoad(runs) {
    const windows = runs.map((run) => run.hostLoad).filter(Boolean);
    if (!windows.length) return null;
    const avg = windows.map((item) => item.cpuPctAvg).filter(Number.isFinite);
    const max = windows.map((item) => item.cpuPctMax).filter(Number.isFinite);
    const mem = windows.map((item) => item.freeMemMBMin).filter(Number.isFinite);
    const queue = windows.map((item) => item.queueLengthMax).filter(Number.isFinite);
    return {
        samples: windows.reduce((total, item) => total + (item.samples || 0), 0),
        cpuPctAvg: avg.length ? Math.round(avg.reduce((a, b) => a + b, 0) / avg.length) : null,
        cpuPctMax: max.length ? Math.max(...max) : null,
        freeMemMBMin: mem.length ? Math.min(...mem) : null,
        queueLengthMax: queue.length ? Math.max(...queue) : null
    };
}

function fmtNumber(value, digits = 1) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
    return value.toFixed(digits);
}

function padRight(value, width) {
    const text = String(value);
    return text + ' '.repeat(Math.max(0, width - text.length));
}

function hostLoadLabel(load) {
    if (!load || !Number.isFinite(load.cpuPctAvg)) return '-';
    return `cpu ${load.cpuPctAvg}%`;
}

function printTableCell(row) {
    const group = row.group;
    const metrics = group.metrics;
    const errorMode = group.expectedError;
    const status = group.allValid ? 'ok' : `INVALID (${group.runs.flatMap((run) => run.validation.issues).join('; ')})`;
    const threadLabel = group.effectiveThreadCount !== group.threadCount
        ? `${group.threadCount}->${group.effectiveThreadCount}`
        : String(group.threadCount);
    const keyMetric = errorMode
        ? `err@${fmtNumber(metrics.firstErrorMs?.median, 1)}ms stop+${fmtNumber(metrics.errorToCompleteMs?.median, 1)}ms`
        : `${fmtNumber(metrics.testsPerSec?.median, 1)} tests/s`;
    const parts = [
        padRight(group.suite, 6),
        padRight(group.scenario, 15),
        padRight(threadLabel, 6),
        padRight(group.totalTests, 6),
        padRight(fmtNumber(metrics.totalMs?.median, 1), 10),
        padRight(fmtNumber(metrics.totalMs?.min, 1), 10),
        padRight(fmtNumber(metrics.totalMs?.max, 1), 10),
        padRight(keyMetric, 30),
        padRight(fmtNumber(metrics.compileMs?.median, 1), 9),
        padRight(fmtNumber(metrics.engineMs?.median, 1), 10),
        padRight(hostLoadLabel(group.hostLoad), 16),
        status
    ];
    row.lines.push(parts);
}

function printTable(rows) {
    const headers = ['Suite', 'Scenario', 'Thread', 'Tests', 'Med ms', 'Min ms', 'Max ms', 'Throughput / Error', 'Compile', 'Engine', 'Host load', 'Status'];
    const widths = headers.map((header, index) => {
        const cellWidths = rows.map((row) => String(row.lines[0]?.[index] ?? '').length);
        return Math.max(header.length, ...cellWidths);
    });
    const formatLine = (cells) => cells.map((cell, index) => padRight(cell, widths[index])).join('  ');
    console.log(formatLine(headers));
    console.log(formatLine(widths.map((width) => '-'.repeat(width))));
    for (const row of rows) console.log(formatLine(row.lines[0]));
}

function formatProgressIntervalValidation(run) {
    return {
        progressIntervalP50Ms: run.progressIntervalP50Ms,
        progressIntervalP95Ms: run.progressIntervalP95Ms
    };
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        printHelp();
        return 0;
    }
    const repeats = opts.repeats ?? (opts.quick ? 1 : 3);
    const warmups = opts.warmups ?? (opts.quick ? 0 : 1);
    const compilerPath = resolveCompiler(opts.compiler);
    const compilerVersion = getCompilerVersion(compilerPath);
    const matrix = buildMatrix({ ...opts, repeats, warmups });
    if (!matrix.length) throw new Error('No benchmark scenarios selected');

    const workBase = path.join(__dirname, '.work');
    fs.mkdirSync(workBase, { recursive: true });
    const sessionRoot = fs.mkdtempSync(path.join(workBase, 'session-'));
    const session = prepareSession(sessionRoot);
    let app = null;
    let exitCode = 0;
    const rows = [];
    const report = {
        generatedAt: new Date().toISOString(),
        host: {
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            release: os.release(),
            cpuModel: os.cpus()[0]?.model || null,
            logicalCpus: os.cpus().length,
            totalMemoryBytes: os.totalmem(),
            compiler: {
                path: compilerPath,
                version: compilerVersion
            }
        },
        options: {
            suite: opts.suite,
            scenario: opts.scenario,
            quick: opts.quick,
            repeats,
            warmups,
            timeoutMs: opts.timeoutMs
        },
        hostLoad: null,
        electron: null,
        fixturePrepMs: null,
        results: []
    };
    const load = new HostLoadSampler();

    try {
        console.log('Electron compare benchmark');
        console.log(`Workspace: ${ROOT}`);
        console.log(`Compiler:  ${compilerPath}${compilerVersion ? ` (${compilerVersion})` : ''}`);
        console.log(`Runtime:   Electron via node_modules, isolated session ${path.relative(ROOT, sessionRoot)}`);

        // Load is always sampled (so every measurement carries a load stamp);
        // --skip-load-check only disables the abort gate, not the annotation.
        load.start();
        report.hostLoad = { preflight: null, gated: !opts.skipLoadCheck };
        if (!opts.skipLoadCheck) {
            const pre = await preflightLoad(load, opts.preflightSeconds);
            report.hostLoad = { preflight: pre };
            console.log(`Host load preflight: cpu=${fmtNumber(pre.cpuPctAvg, 0)}% avg/${fmtNumber(pre.cpuPctMax, 0)}% max, free mem=${fmtNumber(pre.freeMemMBMin, 0)} MB, ${pre.samples} samples`);
            if (pre.cpuPctAvg !== null && pre.cpuPctAvg >= opts.busyAbortPct) {
                throw new Error(`Host is too busy to benchmark reliably (cpu ${pre.cpuPctAvg}% >= ${opts.busyAbortPct}%). Close background load or pass --busy-abort-pct / --skip-load-check.`);
            }
        }

        const fixtureStart = Date.now();
        const fixtures = prepareFixtures({ compilerPath, session, root: ROOT });
        report.fixturePrepMs = fixtures.prepMs;
        if (report.hostLoad) report.hostLoad.fixturePrep = load.window(fixtureStart, Date.now());
        if (opts.verbose) console.log(`Fixtures compiled in ${fmtNumber(fixtures.prepMs, 0)} ms`);

        app = await launchApp({
            root: ROOT,
            session,
            compilerPath,
            compilerArgs: '-std=c++17 -O2',
            timeoutMs: 45000
        });
        report.electron = {
            startupMs: app.startupMs,
            versions: app.versions
        };
        console.log(`Electron:  started in ${fmtNumber(app.startupMs, 0)} ms, electron ${app.versions.electron}, chrome ${app.versions.chrome}, node ${app.versions.node}`);

        const engineReady = await app.evaluate(fs.readFileSync(ENGINE_SCRIPT, 'utf8'));
        const uiReady = await app.evaluate(fs.readFileSync(UI_SCRIPT, 'utf8'));
        if (engineReady !== 'engine-bench-ready') throw new Error('engine benchmark script failed to initialize');
        if (uiReady !== 'ui-bench-ready') throw new Error('ui benchmark script failed to initialize');

        for (const scenario of matrix) {
            const fixture = fixtures[scenario.fixture];
            if (!fixture) throw new Error(`Missing fixture mapping: ${scenario.fixture}`);
            for (const threadCount of scenario.threads) {
                const runOne = async () => {
                    const startedAt = Date.now();
                    const measured = await runScenario(scenario, fixture, threadCount);
                    if (report.hostLoad) measured.hostLoad = load.window(startedAt, Date.now());
                    return measured;
                };
                const runScenario = async (scenario, fixture, threadCount) => {
                    if (scenario.suite === 'engine') {
                        const config = {
                            stdExe: fixture.stdExe,
                            testExe: fixture.testExe,
                            generator: fixture.generator,
                            totalTests: scenario.totalTests,
                            timeLimit: scenario.timeLimit,
                            generatorTimeout: 0,
                            threadCount,
                            useTestlib: false,
                            freopen: { inputFile: null, outputFile: null }
                        };
                        const callOpts = {
                            timeoutMs: opts.timeoutMs,
                            stopOnError: true
                        };
                        const raw = await app.evaluate(
                            `window.__oicppBenchEngine(${JSON.stringify(config)}, ${JSON.stringify(callOpts)})`,
                            opts.timeoutMs + 30000
                        );
                        return normalizeEngineRuns(scenario, raw);
                    }
                    const config = {
                        standardCodePath: fixture.standardCodePath,
                        testCodePath: fixture.testCodePath,
                        generatorPath: fixture.generatorPath,
                        totalTests: scenario.totalTests,
                        timeLimit: scenario.timeLimit,
                        threadCount
                    };
                    const callOpts = { timeoutMs: opts.timeoutMs + 60000 };
                    const raw = await app.evaluate(
                        `window.__oicppBenchUi(${JSON.stringify(config)}, ${JSON.stringify(callOpts)})`,
                        opts.timeoutMs + 90000
                    );
                    return normalizeUiRun(scenario, raw);
                };

                if (opts.verbose) {
                    console.log(`\n[${scenario.suite}] ${scenario.name} threads=${threadCount} tests=${scenario.totalTests}`);
                }
                for (let i = 0; i < warmups; i++) {
                    const warm = await runOne();
                    if (!warm.validation.ok) {
                        throw new Error(`Warmup validation failed (${scenario.suite}/${scenario.name}/threads=${threadCount}): ${warm.validation.issues.join('; ')}`);
                    }
                    if (opts.verbose) {
                        console.log(`  warmup ${i + 1}: total=${fmtNumber(warm.totalMs, 1)}ms tests/s=${fmtNumber(warm.testsPerSec, 1)} host=${hostLoadLabel(warm.hostLoad)}`);
                    }
                }
                const runs = [];
                for (let i = 0; i < repeats; i++) {
                    const run = await runOne();
                    if (opts.verbose) {
                        const extra = scenario.expect === 'error'
                            ? ` firstError=${fmtNumber(run.firstErrorMs, 1)}ms stopComplete=${fmtNumber(run.errorToCompleteMs, 1)}ms`
                            : ` tests/s=${fmtNumber(run.testsPerSec, 1)}`;
                        console.log(`  run ${i + 1}: total=${fmtNumber(run.totalMs, 1)}ms${extra} host=${hostLoadLabel(run.hostLoad)} validation=${run.validation.ok ? 'ok' : 'INVALID'}`);
                    }
                    runs.push(run);
                    if (!run.validation.ok) {
                        const detail = {
                            suite: scenario.suite,
                            scenario: scenario.name,
                            threadCount,
                            validation: run.validation,
                            snapshot: run.snapshot || null,
                            fatal: run.fatal || null,
                            startError: run.startError || null,
                            errors: run.errors,
                            timedOut: run.timedOut
                        };
                        throw new Error(`Validation failed: ${JSON.stringify(detail, null, 2)}`);
                    }
                }
                const group = aggregateRuns(scenario, threadCount, runs);
                report.results.push(group);
                const row = { group, lines: [] };
                printTableCell(row);
                rows.push(row);
            }
        }

        printTable(rows);

        const outPath = path.isAbsolute(opts.out) ? opts.out : path.resolve(ROOT, opts.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
        console.log(`\nReport: ${outPath}`);
    } catch (error) {
        exitCode = 1;
        console.error(`\nBenchmark failed: ${error?.stack || error}`);
        if (app) {
            const logs = app.getLogs();
            if (logs) console.error(`\nElectron logs (tail):\n${logs.slice(-4000)}`);
        }
    } finally {
        load.stop();
        if (app) {
            try {
                await app.close();
            } catch (error) {
                console.error(`Failed to close Electron: ${error?.message || error}`);
            }
        }
        if (opts.verbose && app) {
            const logs = app.getLogs();
            if (logs) console.error(`\nElectron logs:\n${logs.slice(-4000)}`);
        }
        if (opts.keepWork) {
            console.log(`Kept work dir: ${sessionRoot}`);
        } else {
            try {
                fs.rmSync(sessionRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
                const remaining = fs.readdirSync(workBase);
                if (!remaining.length) fs.rmdirSync(workBase);
            } catch (error) {
                console.error(`Failed to clean work dir ${sessionRoot}: ${error?.message || error}`);
            }
        }
    }
    return exitCode;
}

if (require.main === module) {
    main().then((code) => {
        process.exitCode = code;
    }).catch((error) => {
        console.error(error?.stack || error);
        process.exitCode = 1;
    });
}

module.exports = { buildMatrix, parseArgs };
