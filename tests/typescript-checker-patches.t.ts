import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { commandOutput, createTypeScriptFixture, packageRoot, runCommand } from "./util.js"
import type { CommandResult, TypeScriptFixtureSourceFile } from "./util.js"

// The runtime workaround for https://github.com/microsoft/TypeScript/issues/63560
// (`src/typescript-checker-patches.ts`). The checker concatenates the `declarations` of every
// constituent of a synthetic intersection property without removing duplicates, and the
// generated statics intersections meet each declaration once per path through the mixin graph.
// In this graph every mixin applies its two predecessors, so the number of paths grows like
// the Fibonacci sequence: at depth 33 the unpatched source view spends ~1.1 GB on those arrays
// (and runs out of memory a few levels deeper), the patched one ~0.2 GB. The declarations that
// pile up here are the user statics: without them this graph stays at ~0.18 GB unpatched.
// Depth 34 would need ~1.8 GB, past the default heap of a small CI runner.

const tscBinary = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")
const depth     = 33

function diamondSources(): TypeScriptFixtureSourceFile[] {
    const mixins = Array.from({ length: depth }, (_, index): TypeScriptFixtureSourceFile => {
        const dependencies = [ index - 1, index - 2 ].filter((dependency) => dependency >= 0)

        return {
            fileName : `m${index}.ts`,
            text     : [
                `import { mixin } from "ts-mixin-class"`,
                ...dependencies.map((dependency) => `import { M${dependency} } from "./m${dependency}.js"`),
                "",
                "@mixin()",
                `export class M${index}${dependencies.length === 0 ? "" : ` implements ${dependencies.map((dependency) => `M${dependency}`).join(", ")}`} {`,
                `    static tag${index}: number = ${index}`,
                `    value${index}: number = ${index}`,
                "}",
                ""
            ].join("\n")
        }
    })

    return [
        ...mixins,
        {
            fileName : "consumer.ts",
            text     : [
                `import { M${depth - 1} } from "./m${depth - 1}.js"`,
                "",
                `export class Consumer implements M${depth - 1} {}`,
                "",
                "export const probe: number = new Consumer().value0",
                ""
            ].join("\n")
        }
    ]
}

async function checkSourceView(patchDisabled: boolean): Promise<{ result: CommandResult, memoryKb: number }> {
    const fixture  = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { noEmit: true },
        sourceFiles            : diamondSources()
    })
    const previous = process.env["TS_MIXIN_DISABLE_TYPESCRIPT_PATCHES"]

    try {
        // The child compiler inherits the environment; the patch reads the switch when it
        // installs.
        if (patchDisabled) {
            process.env["TS_MIXIN_DISABLE_TYPESCRIPT_PATCHES"] = "1"
        } else {
            delete process.env["TS_MIXIN_DISABLE_TYPESCRIPT_PATCHES"]
        }

        const result = await runCommand("node", [ tscBinary, "-p", fixture.tsconfigFile, "--extendedDiagnostics" ], fixture.directory)
        const memory = /^Memory used:\s+(\d+)K$/m.exec(result.stdout)

        return { result, memoryKb: memory === null ? Number.NaN : Number(memory[1]) }
    } finally {
        if (previous === undefined) {
            delete process.env["TS_MIXIN_DISABLE_TYPESCRIPT_PATCHES"]
        } else {
            process.env["TS_MIXIN_DISABLE_TYPESCRIPT_PATCHES"] = previous
        }

        await fixture.dispose()
    }
}

it("deduplicated statics declarations keep a diamond mixin graph cheap in source view", async (t: Test) => {
    const patched = await checkSourceView(false)

    t.equal(patched.result.exitCode, 0, `the patched source view checks cleanly.\n${commandOutput(patched.result)}`)
    t.isLess(patched.memoryKb, 400_000, `the patched source view stays small (${patched.memoryKb}K)`)

    // The same graph without the patch: proves the fixture still reaches the upstream bug.
    // If this starts failing, the pinned TypeScript has the fix and the patch can go.
    const unpatched = await checkSourceView(true)

    t.equal(unpatched.result.exitCode, 0, `the unpatched source view still completes at this depth.\n${commandOutput(unpatched.result)}`)
    t.isGreater(unpatched.memoryKb, 800_000, `the unpatched source view accumulates duplicate declarations (${unpatched.memoryKb}K)`)
})
