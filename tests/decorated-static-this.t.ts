import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { commandOutput, createTypeScriptFixture, packageRoot, requiredFixtureSourceFile, runCommand, trimIndent } from "./util.js"
import { assertResponseBody, runTypeScriptServerRequest } from "./tsserver-util.js"

type SemanticDiagnostic = {
    code  : number,
    start : { line: number, offset: number },
    text  : string
}

// TS2816 ("Cannot use 'this' in a static property initializer of a decorated class") under
// `experimentalDecorators` exists because a class decorator may replace the class after the
// initializer ran. `@mixin()` is removed by the transform and replaces nothing, so it alone
// must not trigger the error; a user decorator on the mixin must, as on any class. Both
// planes must agree, `@ts-ignore` / `@ts-expect-error` included.

const counter = trimIndent(`
    import { mixin } from "ts-mixin-class"

    @mixin()
    export class Counter {
        static start: number = 10
        static next: number = this.start + 1
        static viaArrow: () => number = () => this.start
        static ownThis: () => unknown = function (this: unknown): unknown {
            return this
        }
        // @ts-expect-error -- stale: nothing to suppress
        static stale: number = this.start
        // @ts-expect-error -- used by the type error on the same line
        static mistyped: string = this.start

        count: number = 0
    }

    export class Clicks implements Counter {}
`)

// In a file of its own: its only errors are the ones the transformer adds in emit, so a
// restarted incremental build reads them back from the build info.
const tagged = trimIndent(`
    import { mixin } from "ts-mixin-class"

    function tagged<T extends Function>(target: T): T {
        return target
    }

    @tagged
    @mixin()
    export class Tagged {
        static start: number = 10
        static next: number = this.start + 1
        static viaArrow: () => number = () => this.start
        static ownThis: () => unknown = function (this: unknown): unknown {
            return this
        }
        // @ts-expect-error -- suppresses the decorated-class error
        static suppressed: number = this.start
        // @ts-ignore -- suppresses the decorated-class error
        static ignored: number = this.start

        count: number = 0
    }
`)

const main = trimIndent(`
    import { Clicks, Counter } from "./counter.js"
    import { Tagged } from "./tagged.js"

    console.log(Counter.next, Counter.viaArrow(), Clicks.next, Tagged.next)
`)

// The 1-based line of the first `marker`.
function lineOf(text: string, marker: string): number {
    return text.slice(0, text.indexOf(marker)).split("\n").length
}

const expected = [
    { file: "counter.ts", line: lineOf(counter, "// @ts-expect-error -- stale"), column: 5, code: 2578 },
    { file: "tagged.ts", line: lineOf(tagged, "static next"), column: 27, code: 2816 },
    { file: "tagged.ts", line: lineOf(tagged, "static viaArrow"), column: 43, code: 2816 }
]

const messages = new Map([
    [ 2578, "Unused '@ts-expect-error' directive." ],
    [ 2816, "Cannot use 'this' in a static property initializer of a decorated class." ]
])

async function createFixture() {
    return createTypeScriptFixture({
        experimentalDecorators : true,
        compilerOptions        : { strict: true },
        sourceFiles            : [
            { fileName: "counter.ts", text: counter },
            { fileName: "tagged.ts", text: tagged },
            { fileName: "main.ts", text: main }
        ]
    })
}

it("TS2816 on a @mixin depends on the user's decorators, the same in both planes", async (t: Test) => {
    const fixture = await createFixture()
    const tsc     = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

    try {
        const build      = (...args: string[]) => runCommand("node", [ tsc, "-p", fixture.tsconfigFile, "--pretty", "false", ...args ], fixture.directory)
        const sourceView = await build("--noEmit")
        const emit       = await build()
        // The builder program asks for a file's checker and program diagnostics separately;
        // the second run starts from the build info the first one wrote.
        const incremental = await build("--incremental")
        const restarted   = await build("--incremental")
        const lines       = expected.map(({ file, line, column, code }) => {
            return `${file}(${line},${column}): error TS${code}: ${messages.get(code)}`
        }).sort()

        for (const [ label, result ] of [
            [ "source view", sourceView ], [ "emit", emit ], [ "incremental emit", incremental ], [ "restarted incremental emit", restarted ]
        ] as const) {
            t.isDeeply(
                result.stdout.split("\n").filter((line) => line.includes(": error TS")).sort(),
                lines,
                `${label}: exactly the expected errors.\n${commandOutput(result)}`
            )
        }

        const run = await runCommand("node", [ "dist/main.js" ], fixture.directory)

        t.is(run.stdout.trim(), "11 10 11 11", `the initializers see the class at runtime.\n${commandOutput(run)}`)
    } finally {
        await fixture.dispose()
    }
})

it("the editor reports the same TS2816 and unused-directive errors", async (t: Test) => {
    const fixture = await createFixture()

    try {
        for (const [ fileName, text ] of [ [ "counter.ts", counter ], [ "tagged.ts", tagged ] ] as const) {
            const sourceFile  = requiredFixtureSourceFile(fixture.sourceFiles, fileName)
            const diagnostics = assertResponseBody<SemanticDiagnostic[]>(
                t,
                await runTypeScriptServerRequest(fixture.directory, sourceFile, text, "semanticDiagnosticsSync", { file: sourceFile })
            )

            t.isDeeply(
                diagnostics.map((diagnostic) => `${diagnostic.start.line},${diagnostic.start.offset} TS${diagnostic.code}`).sort(),
                expected.filter((entry) => entry.file === fileName).map(({ line, column, code }) => `${line},${column} TS${code}`).sort(),
                `${fileName}: exactly the build's errors.\n${diagnostics.map((diagnostic) => diagnostic.text).join("\n")}`
            )
        }
    } finally {
        await fixture.dispose()
    }
})
