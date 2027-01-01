'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const FIXTURE_SOURCES = [
    'generator_small.cpp',
    'generator_large.cpp',
    'std_small.cpp',
    'mismatch_small.cpp',
    'std_large.cpp',
    'tle.cpp'
];

function isExecutableFile(filePath) {
    try {
        fs.accessSync(filePath, fs.constants.F_OK);
        return true;
    } catch (_) {
        return false;
    }
}

function findOnPath(name, env = process.env) {
    const pathValue = env.PATH || env.Path || '';
    const dirs = pathValue.split(path.delimiter).filter(Boolean);
    const extensions = process.platform === 'win32'
        ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    const names = path.extname(name) ? [name] : extensions.map((ext) => name + ext.toLowerCase());
    for (const dir of dirs) {
        for (const candidateName of names) {
            const candidate = path.join(dir, candidateName);
            if (isExecutableFile(candidate)) return candidate;
            const upperExt = candidateName.replace(/\.[^.]+$/, (m) => m.toUpperCase());
            const upperCandidate = path.join(dir, upperExt);
            if (upperCandidate !== candidate && isExecutableFile(upperCandidate)) {
                return upperCandidate;
            }
            const originalName = path.join(dir, candidateName.replace(/\.[^.]+$/, (m) => m));
            if (originalName !== candidate && isExecutableFile(originalName)) return originalName;
        }
    }
    return null;
}

function resolveCompiler(explicitCompiler, env = process.env) {
    if (explicitCompiler) {
        const resolved = path.isAbsolute(explicitCompiler)
            ? explicitCompiler
            : (explicitCompiler.includes(path.sep) || explicitCompiler.includes('/')
                ? path.resolve(explicitCompiler)
                : findOnPath(explicitCompiler, env));
        if (!resolved || !isExecutableFile(resolved)) {
            throw new Error(`Compiler not found: ${explicitCompiler}`);
        }
        return resolved;
    }
    const candidates = [env.CXX, 'g++', 'clang++', 'c++'].filter(Boolean);
    for (const candidate of candidates) {
        const found = candidate.includes(path.sep) || candidate.includes('/')
            ? path.resolve(candidate)
            : findOnPath(candidate, env);
        if (found && isExecutableFile(found)) return found;
    }
    throw new Error('No C++ compiler found. Pass --compiler <path> or set CXX.');
}

function getCompilerVersion(compilerPath) {
    const result = spawnSync(compilerPath, ['--version'], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true
    });
    const text = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    return text ? text.split(/\r?\n/)[0] : null;
}

function compileFixture({ compilerPath, fixturesDir, outputDir, sourceName, outputName, tempDir }) {
    const sourcePath = path.join(fixturesDir, sourceName);
    const outputPath = path.join(outputDir, outputName);
    const env = {
        ...process.env,
        TEMP: tempDir,
        TMP: tempDir,
        TMPDIR: tempDir
    };
    const result = spawnSync(compilerPath, [
        '-std=c++17',
        '-O2',
        '-o',
        outputPath,
        sourcePath
    ], {
        cwd: fixturesDir,
        env,
        encoding: 'utf8',
        timeout: 120000,
        windowsHide: true
    });
    if (result.error) {
        throw new Error(`Fixture compile failed (${sourceName}): ${result.error.message}`);
    }
    if (result.status !== 0 || !fs.existsSync(outputPath)) {
        throw new Error(`Fixture compile failed (${sourceName}):\n${result.stdout}\n${result.stderr}`);
    }
    return outputPath;
}

function prepareFixtures({ compilerPath, session, root }) {
    const fixturesDir = path.join(root, 'benchmarks', 'compare', 'fixtures');
    const outputDir = session.bin;
    const startedAt = Date.now();
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const outputs = {};
    for (const source of FIXTURE_SOURCES) {
        const name = source.replace(/\.cpp$/, '');
        outputs[name] = compileFixture({
            compilerPath,
            fixturesDir,
            outputDir,
            sourceName: source,
            outputName: name + suffix,
            tempDir: session.temp
        });
    }
    const copy = (from, to) => {
        const target = path.join(outputDir, to + suffix);
        fs.copyFileSync(outputs[from], target);
        outputs[to] = target;
    };
    copy('std_small', 'test_small');
    copy('std_large', 'test_large');

    const resolve = (name) => outputs[name];
    return {
        compilerPath,
        prepMs: Date.now() - startedAt,
        outputs,
        matchSmall: {
            standardCodePath: path.join(fixturesDir, 'std_small.cpp'),
            testCodePath: path.join(fixturesDir, 'std_small.cpp'),
            generatorPath: path.join(fixturesDir, 'generator_small.cpp'),
            stdExe: resolve('std_small'),
            testExe: resolve('test_small'),
            generator: resolve('generator_small')
        },
        mismatchSmall: {
            standardCodePath: path.join(fixturesDir, 'std_small.cpp'),
            testCodePath: path.join(fixturesDir, 'mismatch_small.cpp'),
            generatorPath: path.join(fixturesDir, 'generator_small.cpp'),
            stdExe: resolve('std_small'),
            testExe: resolve('mismatch_small'),
            generator: resolve('generator_small')
        },
        matchLarge: {
            standardCodePath: path.join(fixturesDir, 'std_large.cpp'),
            testCodePath: path.join(fixturesDir, 'std_large.cpp'),
            generatorPath: path.join(fixturesDir, 'generator_large.cpp'),
            stdExe: resolve('std_large'),
            testExe: resolve('test_large'),
            generator: resolve('generator_large')
        },
        tle: {
            standardCodePath: path.join(fixturesDir, 'tle.cpp'),
            testCodePath: path.join(fixturesDir, 'std_small.cpp'),
            generatorPath: path.join(fixturesDir, 'generator_small.cpp'),
            stdExe: resolve('tle'),
            testExe: resolve('test_small'),
            generator: resolve('generator_small')
        }
    };
}

module.exports = {
    getCompilerVersion,
    prepareFixtures,
    resolveCompiler
};
