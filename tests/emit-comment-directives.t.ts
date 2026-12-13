import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { commandOutput, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"

// `// @ts-ignore` and `// @ts-expect-error` are applied to the user's text in both planes. The
// emit plane checks a reprinted file in which the transform moved, dropped or copied the
// comments of a `@mixin` class. A directive at its header used to suppress the error in the
// editor but not in `tsc`, and an unused one was reported by the editor only. A member's
// directive was also printed above the member's copy in the generated interface, where `tsc`
// reported it as unused when the error was in the initializer.

const contracts = trimIndent(`
    import { mixin } from "ts-mixin-class"

    export interface Describable {
        describe(): string
    }

    @mixin()
    // @ts-expect-error -- between the decorator and the class
    export class Between implements Describable {
        id: string = "between"

        // @ts-expect-error -- a member error under its own directive
        count: number = "zero"
    }

    // @ts-expect-error -- above a one-line decorated class
    @mixin() export class OneLine implements Describable {
        id: string = "one-line"
    }

    @mixin()
    // @ts-ignore -- between the decorator and the class
    export class Ignored implements Describable {
        id: string = "ignored"
    }

    @mixin() // @ts-expect-error -- trailing the decorator
    export class Trailing implements Describable {
        id: string = "trailing"
    }
`)

// In a file of its own: its only error is the unused directive, so a restarted incremental
// build reads it back from the build info.
const stale = trimIndent(`
    import { mixin } from "ts-mixin-class"

    @mixin()
    // @ts-expect-error -- stale: nothing to suppress
    export class Stale {
        id: string = "stale"
    }
`)

it("@ts-ignore / @ts-expect-error over a @mixin class header act the same in both planes", async (t: Test) => {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { strict: true },
        sourceFiles            : [
            { fileName: "contracts.ts", text: contracts },
            { fileName: "stale.ts", text: stale }
        ]
    })
    const tsc     = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

    try {
        const build    = (...args: string[]) => runCommand("node", [ tsc, "-p", fixture.tsconfigFile, "--pretty", "false", ...args ], fixture.directory)
        const expected = [ "stale.ts(4,1): error TS2578: Unused '@ts-expect-error' directive." ]

        for (const [ label, args ] of [
            [ "source view", [ "--noEmit" ] ],
            [ "emit", [] ],
            // The builder program asks for a file's checker and program diagnostics
            // separately; the second run starts from the build info the first one wrote.
            [ "incremental emit", [ "--incremental" ] ],
            [ "restarted incremental emit", [ "--incremental" ] ]
        ] as const) {
            const result = await build(...args)

            t.isDeeply(
                result.stdout.split("\n").filter((line) => line.includes(": error TS")),
                expected,
                `${label}: only the unused directive is reported.\n${commandOutput(result)}`
            )
        }
    } finally {
        await fixture.dispose()
    }
})
