(() => {
    window.__oicppBenchUi = function (config, options) {
        const opts = options || {};
        const timeoutMs = opts.timeoutMs || 180000;
        const comparer = window.codeComparer;
        if (!comparer) {
            return Promise.reject(new Error('window.codeComparer is not available'));
        }

        const startedAt = performance.now();
        const elapsed = () => performance.now() - startedAt;
        const taskKey = comparer.normalizeTaskKey(config.testCodePath);
        const task = comparer.getOrCreateTask(taskKey);
        task.state = {
            isRunning: false,
            shouldStop: false,
            currentTest: 0,
            totalTests: config.totalTests,
            statusText: '',
            mode: 'idle',
            errorResult: null,
            warningMessage: null,
            incompleteRun: null,
            completedTests: 0,
            failedTests: 0,
            stopped: false,
            starting: false
        };
        task.config = {
            standardCodePath: config.standardCodePath,
            testCodePath: config.testCodePath,
            generatorPath: config.generatorPath,
            useTestlib: false,
            spjPath: '',
            freopenInputFile: '',
            freopenOutputFile: '',
            threadCount: config.threadCount,
            compareCount: config.totalTests,
            timeLimit: config.timeLimit
        };
        comparer.setActiveTaskKey(taskKey, { syncTestCodePath: true });
        comparer.standardCodePath = config.standardCodePath;
        comparer.testCodePath = config.testCodePath;
        comparer.generatorPath = config.generatorPath;
        comparer.useTestlib = false;
        comparer.spjPath = '';
        comparer.freopenInputFile = '';
        comparer.freopenOutputFile = '';

        const setValue = (id, value) => {
            const element = document.getElementById(id);
            if (element) element.value = String(value);
        };
        setValue('compare-count', config.totalTests);
        setValue('time-limit', config.timeLimit);
        setValue('compare-threads', config.threadCount);
        setValue('compare-freopen-input-file', '');
        setValue('compare-freopen-output-file', '');
        const testlibCheckbox = document.getElementById('compare-use-testlib');
        if (testlibCheckbox && 'checked' in testlibCheckbox) testlibCheckbox.checked = false;

        const phase = {
            compileStart: null,
            compileEnd: null,
            compileFailed: false,
            finishStart: null,
            finishEnd: null
        };
        const result = {
            totalMs: null,
            uiDoneMs: null,
            engineStopWaitMs: null,
            compileMs: null,
            engineMs: null,
            cleanupMs: null,
            uiOverheadMs: null,
            progressTimes: [],
            warnings: [],
            errors: [],
            complete: null,
            completeAt: null,
            firstErrorMs: null,
            errorToCompleteMs: null,
            timedOut: false,
            startError: null,
            snapshot: null,
            phase: null,
            extra: null
        };

        const hadOwnCompile = Object.prototype.hasOwnProperty.call(comparer, 'compilePrograms');
        const origCompile = comparer.compilePrograms;
        const origCompileBound = origCompile.bind(comparer);
        const hadOwnFinish = Object.prototype.hasOwnProperty.call(comparer, 'finishCompareTask');
        const origFinish = comparer.finishCompareTask;
        const origFinishBound = origFinish.bind(comparer);

        let done = false;
        let finishResolved = false;
        let expectEngineStop = false;
        let pendingExtra = null;
        let engineStopGraceTimer = null;
        let resolveRun;
        const unsubs = [];
        let timeoutTimer = null;
        let fallbackTimer = null;

        const cleanup = () => {
            for (const unsubscribe of unsubs) {
                try {
                    if (typeof unsubscribe === 'function') unsubscribe();
                } catch (_) {
                }
            }
            if (hadOwnCompile) comparer.compilePrograms = origCompile;
            else delete comparer.compilePrograms;
            if (hadOwnFinish) comparer.finishCompareTask = origFinish;
            else delete comparer.finishCompareTask;
        };
        const finalize = (extra) => {
            if (done) return;
            done = true;
            clearTimeout(timeoutTimer);
            clearInterval(fallbackTimer);
            if (engineStopGraceTimer) clearTimeout(engineStopGraceTimer);
            cleanup();
            const state = task.state || {};
            const errorResult = state.errorResult || null;
            const snapshot = {
                mode: state.mode ?? null,
                isRunning: !!state.isRunning,
                starting: !!state.starting,
                totalTests: state.totalTests ?? null,
                currentTest: state.currentTest ?? null,
                completedTests: state.completedTests ?? null,
                failedTests: state.failedTests ?? null,
                stopped: !!state.stopped,
                incompleteRun: state.incompleteRun || null,
                warningMessage: state.warningMessage || null,
                errorType: errorResult?.errorType || null,
                errorCode: errorResult?.errorCode || null,
                errorTestNumber: errorResult?.testNumber ?? null,
                errorMessage: errorResult?.errorMessage || null,
                rawErrorMessage: errorResult?.rawErrorMessage || null,
                effectiveThreadCount: task.config?.threadCount ?? null,
                effectiveTotalTests: task.config?.compareCount ?? null,
                effectiveTimeLimit: task.config?.timeLimit ?? null
            };
            result.snapshot = snapshot;
            result.phase = { ...phase };
            result.extra = extra || null;
            result.totalMs = elapsed();
            result.uiDoneMs = phase.finishEnd;
            result.engineStopWaitMs = phase.finishEnd !== null
                ? Math.max(0, result.totalMs - phase.finishEnd)
                : null;
            if (phase.compileStart !== null && phase.compileEnd !== null) {
                result.compileMs = phase.compileEnd - phase.compileStart;
            }
            if (result.completeAt !== null && phase.compileEnd !== null) {
                result.engineMs = result.completeAt - phase.compileEnd;
            }
            if (phase.finishStart !== null && phase.finishEnd !== null) {
                result.cleanupMs = phase.finishEnd - phase.finishStart;
            }
            if (result.compileMs !== null && result.engineMs !== null) {
                result.uiOverheadMs = result.totalMs - result.compileMs - result.engineMs;
            }
            resolveRun(result);
        };
        const tryFinalize = (extra) => {
            if (extra) pendingExtra = { ...(pendingExtra || {}), ...extra };
            if (done || !finishResolved) return;
            if (expectEngineStop && result.completeAt === null) {
                if (!engineStopGraceTimer) {
                    engineStopGraceTimer = setTimeout(() => {
                        if (!done) finalize({ ...(pendingExtra || {}), engineStopTimeout: true });
                    }, 20000);
                }
                return;
            }
            finalize(pendingExtra || undefined);
        };

        comparer.compilePrograms = async function (targetTask) {
            phase.compileStart = elapsed();
            try {
                const compiled = await origCompileBound(targetTask);
                phase.compileEnd = elapsed();
                if (!compiled) phase.compileFailed = true;
                return compiled;
            } catch (error) {
                phase.compileEnd = elapsed();
                phase.compileFailed = true;
                throw error;
            }
        };
        comparer.finishCompareTask = function (targetTask) {
            phase.finishStart = elapsed();
            let promise;
            try {
                promise = origFinishBound(targetTask);
            } catch (error) {
                phase.finishEnd = elapsed();
                finishResolved = true;
                finalize({ finishError: error?.message || String(error) });
                return Promise.reject(error);
            }
            return Promise.resolve(promise).then((value) => {
                phase.finishEnd = elapsed();
                finishResolved = true;
                tryFinalize();
                return value;
            }, (error) => {
                phase.finishEnd = elapsed();
                finishResolved = true;
                finalize({ finishError: error?.message || String(error) });
                throw error;
            });
        };

        return new Promise((resolve) => {
            resolveRun = resolve;
            try {
                unsubs.push(window.electronAPI.onCompareWarning((warning) => {
                    result.warnings.push({
                        timeMs: elapsed(),
                        type: warning?.type || '',
                        code: warning?.code || '',
                        message: warning?.message || ''
                    });
                }));
                unsubs.push(window.electronAPI.onCompareProgress(() => {
                    result.progressTimes.push(elapsed());
                }));
                unsubs.push(window.electronAPI.onCompareError((error) => {
                    const timeMs = elapsed();
                    if (error?.type !== 'engine') expectEngineStop = true;
                    result.errors.push({
                        timeMs,
                        testNumber: error?.testNumber ?? null,
                        type: error?.type || '',
                        code: error?.code || '',
                        message: error?.message || ''
                    });
                    if (result.firstErrorMs === null) result.firstErrorMs = timeMs;
                }));
                unsubs.push(window.electronAPI.onCompareComplete((data) => {
                    result.completeAt = elapsed();
                    result.complete = data;
                    if (result.firstErrorMs !== null) {
                        result.errorToCompleteMs = result.completeAt - result.firstErrorMs;
                    }
                    tryFinalize();
                }));
            } catch (error) {
                result.startError = error?.message || String(error);
                finalize({ listenerError: true });
                return;
            }

            timeoutTimer = setTimeout(() => {
                if (done) return;
                result.timedOut = true;
                Promise.resolve(window.electronAPI.stopCompare()).catch(() => { });
                setTimeout(() => {
                    if (!done) finalize({ timeoutAfterStop: true });
                }, 1000);
            }, timeoutMs);

            fallbackTimer = setInterval(() => {
                if (done || phase.finishStart !== null) return;
                const state = task.state;
                if (!state) return;
                if (state.starting || state.isRunning) return;
                if (state.mode === 'error' || state.mode === 'complete' || state.mode === 'stopped') {
                    if (!result.extra?.fallbackScheduled) {
                        result.extra = { ...(result.extra || {}), fallbackScheduled: true };
                        setTimeout(() => {
                            if (!done && phase.finishStart === null) {
                                finalize({ completedWithoutFinish: true });
                            }
                        }, 120);
                    }
                }
            }, 20);

            try {
                const startPromise = comparer.startComparison();
                if (startPromise && typeof startPromise.then === 'function') {
                    startPromise.catch((error) => {
                        result.startError = error?.stack || error?.message || String(error);
                    });
                }
            } catch (error) {
                result.startError = error?.stack || error?.message || String(error);
                if (!task.state.starting && !task.state.isRunning) {
                    setTimeout(() => {
                        if (!done && phase.finishStart === null) finalize({ startThrow: true });
                    }, 120);
                }
            }
        });
    };
    return 'ui-bench-ready';
})()
