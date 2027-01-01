'use strict';

function percentile(sorted, p) {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * p;
    const base = Math.floor(pos);
    const rest = pos - base;
    if (sorted[base + 1] === undefined) return sorted[base];
    return sorted[base] + (sorted[base + 1] - sorted[base]) * rest;
}

function summarize(values) {
    const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
    if (!nums.length) return null;
    const sorted = [...nums].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, value) => acc + value, 0);
    const mean = sum / sorted.length;
    const variance = sorted.reduce((acc, value) => acc + (value - mean) ** 2, 0) / sorted.length;
    return {
        count: sorted.length,
        min: sorted[0],
        max: sorted[sorted.length - 1],
        mean,
        median: percentile(sorted, 0.5),
        p95: percentile(sorted, 0.95),
        stddev: Math.sqrt(variance)
    };
}

module.exports = { percentile, summarize };
