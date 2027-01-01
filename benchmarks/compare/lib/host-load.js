'use strict';

/**
 * Background load sampler.
 *
 * Benchmark numbers on a shared desktop machine are meaningless without knowing how busy
 * the machine was while measuring, so the harness keeps one long-lived `typeperf` process
 * alive and parses its per-second samples. Spawning typeperf per sample is not viable:
 * its own startup costs about 2s, which would both distort the measurement and make a
 * 1-second sampling cadence impossible.
 */

const { spawn } = require('child_process');
const os = require('os');

const COUNTERS = [
    '\\Processor(_Total)\\% Processor Time',
    '\\Memory\\Available MBytes',
    '\\System\\Processor Queue Length'
];

function parseSampleLine(line) {
    // typeperf emits: "01/01/2027 15:40:39.182","75.846788","4561.000000","1.000000"
    const cells = line.match(/"([^"]*)"/g);
    if (!cells || cells.length < 3) return null;
    const values = cells.slice(1).map((cell) => parseFloat(cell.replace(/^"|"$/g, '')));
    const cpuPct = values[0];
    const freeMemMB = values[1];
    const queueLength = values[2];
    if (!Number.isFinite(cpuPct) || !Number.isFinite(freeMemMB)) return null;
    return {
        at: Date.now(),
        cpuPct: Math.round(cpuPct),
        freeMemMB: Math.round(freeMemMB),
        queueLength: Number.isFinite(queueLength) ? Math.round(queueLength) : null
    };
}

class HostLoadSampler {
    constructor() {
        this.samples = [];
        this.child = null;
        this.fallbackTimer = null;
    }

    start() {
        if (process.platform === 'win32') {
            try {
                const child = spawn('typeperf.exe', [...COUNTERS, '-sc', '100000', '-y'], {
                    stdio: ['ignore', 'pipe', 'pipe'],
                    windowsHide: true
                });
                let pending = '';
                child.stdout.on('data', (chunk) => {
                    pending += chunk.toString();
                    const lines = pending.split(/\r?\n/);
                    pending = lines.pop() ?? '';
                    for (const line of lines) {
                        if (!line.trim() || line.startsWith('"(')) continue;
                        const sample = parseSampleLine(line);
                        if (sample) this._push(sample);
                    }
                });
                child.on('error', () => { this._startFallback(); });
                child.on('close', () => {
                    this.child = null;
                    if (this._running) this._startFallback();
                });
                this.child = child;
                this._running = true;
                return;
            } catch (_) {
                // fall through to the coarse path
            }
        }
        this._startFallback();
    }

    _startFallback() {
        if (this.child) {
            try { this.child.kill(); } catch (_) { }
            this.child = null;
        }
        if (this.fallbackTimer) return;
        this._running = true;
        const tick = () => {
            if (!this._running) return;
            this._push(this._coarseSample());
            this.fallbackTimer = setTimeout(tick, 2000);
        };
        this.fallbackTimer = setTimeout(tick, 0);
    }

    _coarseSample() {
        const cpus = os.cpus() || [];
        const load = typeof os.loadavg === 'function' ? os.loadavg() : [];
        return {
            at: Date.now(),
            cpuPct: load.length && cpus.length ? Math.min(100, Math.round((load[0] / cpus.length) * 100)) : null,
            freeMemMB: Math.round(os.freemem() / 1024 / 1024),
            queueLength: null
        };
    }

    _push(sample) {
        if (!sample || sample.cpuPct === null) return;
        this.samples.push(sample);
        if (this.samples.length > 60000) this.samples.shift();
    }

    async sampleOnce() {
        // With the long-lived sampler running, a "sample" is just waiting for the next tick.
        if (this.child) {
            const before = this.samples.length;
            for (let i = 0; i < 40 && this.samples.length === before; i++) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            return this.samples[this.samples.length - 1] ?? null;
        }
        if (this._running) {
            const before = this.samples.length;
            for (let i = 0; i < 30 && this.samples.length === before; i++) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            return this.samples[this.samples.length - 1] ?? null;
        }
        const sample = this._coarseSample();
        this._push(sample);
        return sample;
    }

    stop() {
        this._running = false;
        if (this.fallbackTimer) {
            clearTimeout(this.fallbackTimer);
            this.fallbackTimer = null;
        }
        if (this.child) {
            try { this.child.kill(); } catch (_) { }
            this.child = null;
        }
    }

    window(fromMs, toMs) {
        const inWindow = this.samples.filter((s) => s.at >= fromMs && s.at <= toMs);
        if (!inWindow.length) {
            return { samples: 0, cpuPctAvg: null, cpuPctMax: null, freeMemMBMin: null, queueLengthMax: null };
        }
        const cpu = inWindow.map((s) => s.cpuPct).filter(Number.isFinite);
        const mem = inWindow.map((s) => s.freeMemMB).filter(Number.isFinite);
        const queue = inWindow.map((s) => s.queueLength).filter(Number.isFinite);
        return {
            samples: inWindow.length,
            cpuPctAvg: cpu.length ? Math.round(cpu.reduce((a, b) => a + b, 0) / cpu.length) : null,
            cpuPctMax: cpu.length ? Math.max(...cpu) : null,
            freeMemMBMin: mem.length ? Math.min(...mem) : null,
            queueLengthMax: queue.length ? Math.max(...queue) : null
        };
    }
}

module.exports = { HostLoadSampler };
