// Transpile a pure TypeScript helper from src/ and import it as ESM.
// Shared by the lightweight Node unit tests, which run without browser
// globals and without a test framework.
import {
    existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

export async function loadTsModule(relativePath) {
    const source = readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
    })
    const dir = mkdtempSync(join(tmpdir(), 'gossh-web-'))
    try {
        const outPath = join(dir, 'module.mjs')
        writeFileSync(outPath, outputText)
        return await import(pathToFileURL(outPath).href)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

// Transpile an entry module plus its relative local imports under src/,
// preserving the directory layout and rewriting import specifiers to .mjs.
// Lets pure TS helpers that import sibling modules (logger, protocol types)
// run under plain Node without a bundler.
export async function loadTsModuleGraph(entryRelativePath) {
    const srcRoot = fileURLToPath(new URL('../src/', import.meta.url))
    const entryAbs = fileURLToPath(new URL(entryRelativePath, import.meta.url))
    const entryOut = relative(srcRoot, entryAbs).replace(/\.ts$/, '.mjs')
    const dir = mkdtempSync(join(tmpdir(), 'gossh-web-'))
    const seen = new Set()

    const resolveDep = (fromAbs, spec) => {
        const base = resolve(dirname(fromAbs), spec)
        if (existsSync(base) && !base.endsWith('.ts')) {
            if (existsSync(join(base, 'index.ts'))) return join(base, 'index.ts')
            if (existsSync(base + '.ts')) return base + '.ts'
            return base
        }
        if (existsSync(base + '.ts')) return base + '.ts'
        return base
    }

    const compile = (absPath) => {
        if (seen.has(absPath)) return
        seen.add(absPath)
        const source = readFileSync(absPath, 'utf8')
        let { outputText } = ts.transpileModule(source, {
            compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
        })
        outputText = outputText.replace(
            /(from\s+['"])(\.[^'"]+)(['"])/g,
            (_match, prefix, spec, suffix) => {
                const depAbs = resolveDep(absPath, spec)
                if (depAbs.startsWith(srcRoot) && existsSync(depAbs)) compile(depAbs)
                let outSpec = relative(dirname(absPath), depAbs).replace(/\\/g, '/')
                if (outSpec.startsWith('../') === false && !outSpec.startsWith('.')) outSpec = './' + outSpec
                outSpec = outSpec.replace(/\.ts$/, '.mjs')
                return prefix + outSpec + suffix
            },
        )
        const outPath = join(dir, relative(srcRoot, absPath).replace(/\.ts$/, '.mjs'))
        mkdirSync(dirname(outPath), { recursive: true })
        writeFileSync(outPath, outputText)
    }

    try {
        compile(entryAbs)
        return await import(pathToFileURL(join(dir, entryOut)).href)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}
