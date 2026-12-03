import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import type { QuickInfoBody, TextSpan } from "./tsserver-editor-util.js"
import { assertResponseBody, openTsServerSession, positionToLineOffset } from "./tsserver-util.js"
import { assertSuccessfulCommand, commandOutput, createTypeScriptFixture, packageRoot, requiredFixtureSourceFile, runCommand, trimIndent } from "./util.js"

const consumer = trimIndent(`
    import { Box, Entity, Scores, known } from "./dist/model.js"

    const duration: number = known(Entity)
    // @ts-expect-error known returns number
    const text: string = known(Entity)
    const inherited: number = Box.prototype.duration()
    // @ts-expect-error the generic prototype retains the inherited method's return type
    const boxed: string = Box.prototype.duration()
    const score: number = Scores.prototype["points"]
    // @ts-expect-error the index signature returns number
    const label: string = Scores.prototype["points"]
    // @ts-expect-error a class prototype is readonly
    Entity.prototype = Entity.new()
`)

it("mixin prototypes preserve instance members and index signatures during emit", async (t: Test) => {
    const model   = await readFile(path.join(packageRoot, "tests/fixture-suite/src/mixin-prototype.ts"), "utf8")
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : true,
        compilerOptions        : { declaration: true, module: "NodeNext", moduleResolution: "NodeNext" },
        transformerOptions     : { fillMissedInitializersWith: "undefined" },
        sourceFiles            : [ { fileName: "model.ts", text: model } ],
        extraFiles             : [ { fileName: "consumer.ts", text: consumer } ]
    })
    const tsc     = path.join(packageRoot, "node_modules/typescript/bin/tsc")

    try {
        const build = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile ], fixture.directory)
        assertSuccessfulCommand(t, build, "emit declarations for the fixture")

        const imported = await runCommand("node", [ tsc, "--ignoreConfig", "--noEmit", "--strict", "--module", "NodeNext", "consumer.ts" ], fixture.directory)
        assertSuccessfulCommand(t, imported, "typecheck the inferred results from the declarations")

        const file   = requiredFixtureSourceFile(fixture.sourceFiles, "model.ts")
        const source = model.replace(/^ *\/\/ @ts-expect-error[^\n]*\n/m, "")
        await writeFile(file, source)

        const access   = "model.prototype[name]"
        const position = source.indexOf(access)
        const start    = positionToLineOffset(source, position)
        const end      = positionToLineOffset(source, position + access.length)

        for (const args of [ [], [ "--noEmit" ] ]) {
            const result = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, "--pretty", "false", ...args ], fixture.directory)
            t.notEqual(result.exitCode, 0, commandOutput(result))
            t.equal(result.stdout.match(/^.*error TS\d+:/gm), [ `model.ts(${start.line},${start.offset}): error TS7053:` ], commandOutput(result))
        }

        const session = openTsServerSession(fixture.directory)
        try {
            await session.open(file, source)
            const hover = assertResponseBody<QuickInfoBody>(t, await session.request("quickinfo", {
                file, ...positionToLineOffset(source, source.indexOf("prototype"))
            }))
            t.equal(hover.displayString, "(property) Entity.prototype: Entity")

            const diagnostics = assertResponseBody<(TextSpan & { code: number })[]>(t, await session.request("semanticDiagnosticsSync", { file }))
            t.equal(diagnostics.map(({ code, start, end }) => ({ code, start, end })), [ { code: 7053, start, end } ])
        } finally {
            await session.close()
        }
    } finally {
        await fixture.dispose()
    }
})
