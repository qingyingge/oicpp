(() => {
    window.__oicppBenchEngine = function (config, options) {
        const opts = options || {};
        const timeoutMs = opts.timeoutMs || 120000;
        const stopOnError = opts.stopOnError !== false;
        const startedAt = performance.now();
        const result = {
            totalMs: null,
            invokeMs: null,
            startResponse: null,
            progressTimes: [],
            warnings: [],
            errors: [],
            complete: null,
            firstErrorMs: null,
            errorToCompleteMs: null,
            stopInvokeMs: null,
            stopError: null,
            timedOut: false,
            timeoutAfterStop: false,
            fatal: null
        };

        return new Promise((resolve) => {
            let done = false;
            let stopTriggered = false;
            let stopStart = null;
            const unsubs = [];
            let timer = null;

            const cleanup = () => {
                for (const unsubscribe of unsubs) {
                    try {
                        if (typeof unsubscribe === 'function') unsubscribe();
                    } catch (_) {
                    }
                }
            };
            const finalize = (extra) => {
                if (done) return;
                done = true;
                if (timer) clearTimeout(timer);
                cleanup();
                result.totalMs = performance.now() - startedAt;
                if (extra) Object.assign(result, extra);
                resolve(result);
            };
            const triggerStop = () => {
                if (stopTriggered) return;
                stopTriggered = true;
                stopStart = performance.now();
                try {
                    Promise.resolve(window.electronAPI.stopCompare()).then(() => {
                        result.stopInvokeMs = performance.now() - stopStart;
                    }, (error) => {
                        result.stopError = error?.message || String(error);
                    });
                } catch (error) {
                    result.stopError = error?.message || String(error);
                }
            };

            timer = setTimeout(() => {
                if (done) return;
                result.timedOut = true;
                triggerStop();
                setTimeout(() => {
                    if (!done) finalize({ timeoutAfterStop: true });
                }, 1000);
            }, timeoutMs);

            try {
                unsubs.push(window.electronAPI.onCompareWarning((warning) => {
                    result.warnings.push({
                        timeMs: performance.now() - startedAt,
                        type: warning?.type || '',
                        code: warning?.code || '',
                        message: warning?.message || '',
                        completed: warning?.completed ?? null,
                        total: warning?.total ?? null,
                        missing: warning?.missing ?? null
                    });
                }));
                unsubs.push(window.electronAPI.onCompareProgress(() => {
                    result.progressTimes.push(performance.now() - startedAt);
                }));
                unsubs.push(window.electronAPI.onCompareError((error) => {
                    const timeMs = performance.now() - startedAt;
                    result.errors.push({
                        timeMs,
                        testNumber: error?.testNumber ?? null,
                        type: error?.type || '',
                        code: error?.code || '',
                        message: error?.message || '',
                        exitCode: error?.exitCode ?? null,
                        genMs: error?.genMs ?? null,
                        stdMs: error?.stdMs ?? null,
                        testMs: error?.testMs ?? null
                    });
                    if (result.firstErrorMs === null) result.firstErrorMs = timeMs;
                    if (stopOnError) triggerStop();
                }));
                unsubs.push(window.electronAPI.onCompareComplete((data) => {
                    const timeMs = performance.now() - startedAt;
                    if (result.firstErrorMs !== null) {
                        result.errorToCompleteMs = timeMs - result.firstErrorMs;
                    }
                    result.complete = data;
                    finalize();
                }));
            } catch (error) {
                result.fatal = error?.message || String(error);
                finalize();
                return;
            }

            const invokeStart = performance.now();
            Promise.resolve(window.electronAPI.startCompare(config)).then((response) => {
                result.invokeMs = performance.now() - invokeStart;
                result.startResponse = response;
            }, (error) => {
                result.fatal = error?.message || String(error);
                finalize();
            });
        });
    };
    return 'engine-bench-ready';
})()
