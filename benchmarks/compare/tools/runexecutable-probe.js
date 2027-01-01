'use strict';

/**
 * runexecutable-probe.js — 验证 consolepauser 后台构建改动没有破坏 runExecutable（popup 运行路径）
 * 在隔离会话里连续两次 runExecutable：第一次应等待后台构建完成并成功；第二次应直接命中现成文件。
 */

const path = require('path');
const { launchApp, prepareSession } = require('../lib/electron-driver');
const { resolveCompiler } = require('../lib/compile-fixtures');

async function main() {
    const root = path.resolve(__dirname, '..', '..', '..');
    const session = prepareSession(path.join(root, 'benchmarks', 'compare', '.work', 'runexec-session'));
    const app = await launchApp({ root, session, compilerPath: resolveCompiler(null) });
    try {
        // assertExecutableAllowed 只放行工作区、~/.oicpp、os.tmpdir() 下的可执行文件；
        // 隔离会话的 HOME 就是 session.home，所以把探针 exe 复制到 session 的 .oicpp 下
        const fs = require('fs');
        const fixtureDir = path.join(session.oicpp, 'probe');
        fs.mkdirSync(fixtureDir, { recursive: true });
        const exe = path.join(fixtureDir, 'gen.exe');
        fs.copyFileSync(path.join(root, 'benchmarks', 'compare', '.work', 'probe', 'gen.exe'), exe);
        const results = [];
        for (let i = 1; i <= 2; i++) {
            const startedAt = Date.now();
            const res = await app.evaluate(`window.electronAPI.runExecutable({ executablePath: ${JSON.stringify(exe)}, workingDirectory: ${JSON.stringify(fixtureDir)} }).then(r => ({ success: !!r.success, mode: r.mode || null, error: r.error || null }))`);
            results.push({ run: i, ms: Date.now() - startedAt, ...res });
        }
        console.log(JSON.stringify(results, null, 2));
    }
    finally {
        await app.close();
    }
}

main().catch((err) => { console.error(err); process.exit(1); });
