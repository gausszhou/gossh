// Transpile a pure TypeScript helper from src/ and import it as ESM.
// Shared by the lightweight Node unit tests, which run without browser
// globals and without a test framework.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
