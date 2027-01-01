"use strict";
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
/**
 * Windows 上 taskkill /T 的启动成本是常数级的（实测本机 ~3.3s，即使目标 PID 不存在；
 * 去掉 /T 仍 ~1.6s），并且 spawnSync 会把它变成对拍热路径上的硬阻塞：
 * 超时 kill、stop 扇出（每个 worker 多个活跃进程串行 taskkill）都被它拖到秒级。
 * 策略：先用 TerminateProcess（Node child.kill）秒掉直接子进程（2-20ms），
 * 任务树扫描降级为异步兜底 —— 仅在子孙进程可能在父进程死后继续运行时才付出，
 * 且不再阻塞调用方。对拍里的 std/test/gen 都是短命叶子进程，几乎用不到这条兜底。
 */
function killChildDirect(child, signal = 'SIGKILL') {
    try {
        child.kill?.(signal);
    }
    catch (_) { }
}
function scheduleTaskkillTreeFallback(child) {
    let taskkillPath = 'taskkill.exe';
    try {
        const sysRoot = process.env.SystemRoot || 'C:\\Windows';
        const candidate = sysRoot + '\\System32\\taskkill.exe';
        if (fs.existsSync(candidate))
            taskkillPath = candidate;
    }
    catch (_) { }
    let swept = false;
    const sweep = () => {
        if (swept)
            return;
        swept = true;
        try {
            const killer = spawn(taskkillPath, ['/PID', String(child.pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore'
            });
            killer.on('error', () => { });
            killer.unref?.();
        }
        catch (_) { }
    };
    // 先让 TerminateProcess 生效片刻；若进程树没有随之解体（子孙还挂在系统里），
    // 才异步补一发 taskkill /T。用 exit（句柄关闭，子孙已随 job 终止）作为
    // 「不需要兜底」的信号，close（stdio 全部结束）只用于让兜底定时器自然退役。
    const grace = setTimeout(sweep, 300);
    if (typeof grace.unref === 'function')
        grace.unref();
    const retire = () => {
        clearTimeout(grace);
    };
    child.once?.('exit', retire);
    child.once?.('close', retire);
}
function terminateProcessTree(child, signal = 'SIGKILL') {
    if (!child || !child.pid)
        return;
    if (process.platform === 'win32') {
        killChildDirect(child, signal);
        scheduleTaskkillTreeFallback(child);
        return;
    }
    try {
        process.kill(-child.pid, signal);
        return;
    }
    catch (_) { }
    killChildDirect(child, signal);
}
function detachedSpawnOptions() {
    return process.platform !== 'win32' ? { detached: true } : {};
}
function getResourceLimitedSpawn(executablePath, args = [], memoryLimitMb = 0) {
    const limitMb = Number(memoryLimitMb);
    if (process.platform !== 'linux' || !Number.isFinite(limitMb) || limitMb <= 0) {
        return null;
    }
    const prlimitPath = ['/usr/bin/prlimit', '/bin/prlimit'].find((candidate) => fs.existsSync(candidate));
    if (!prlimitPath)
        return null;
    const limitBytes = Math.max(1, Math.floor(limitMb * 1024 * 1024));
    return {
        command: prlimitPath,
        args: ['--as', String(limitBytes), '--', executablePath, ...args],
        hardMemoryLimit: true,
        limitBytes
    };
}
module.exports = {
    detachedSpawnOptions,
    getResourceLimitedSpawn,
    terminateProcessTree
};
