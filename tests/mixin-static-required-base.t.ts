import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { assertResponseBody, runTypeScriptServerRequest } from "./tsserver-util.js"
import { assertSuccessfulCommand, createTypeScriptFixture, packageRoot, requiredFixtureSourceFile, runCommand, trimIndent } from "./util.js"

const models = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    @mixin()
    export class Parent extends Base {}

    @mixin()
    export class Child<T> implements Parent {
        value!: T
    }

    @mixin()
    export class Keyed implements Parent {
        public id!: string
    }
`)

const registration = trimIndent(`
    const parent: typeof Parent = Child

    function register<C extends typeof Parent>(model: C): C {
        return model
    }

    const Registered = register(Child)
    const value: number = Registered.new<number>().value

    // @ts-expect-error the registered mixin retains its generic instance type
    const text: string = Registered.new<number>().value

    // @ts-expect-error direct construction is disabled
    new Child<number>()

    Keyed.new({ id: "a" })
    // @ts-expect-error id is required
    Keyed.new()

    void [ parent, value, text ]
`)

it("a mixin value exposes its inherited required base in all compiler modes and in published declarations", async (t: Test) => {
    const sourceText = `${models}\n\n${registration}`
    const fixture    = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { declaration: true },
        sourceFiles            : [ { fileName: "models.ts", text: sourceText } ],
        extraFiles             : [ {
            fileName : "check.ts",
            text     : `import { Child, Keyed, Parent } from "./dist/models.js"\n\n${registration}`
        } ]
    })
    const tsc        = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

    try {
        const file        = requiredFixtureSourceFile(fixture.sourceFiles, "models.ts")
        const diagnostics = assertResponseBody<unknown[]>(t, await runTypeScriptServerRequest(
            fixture.directory,
            file,
            sourceText,
            "semanticDiagnosticsSync",
            { file }
        ))

        t.equal(diagnostics, [], "tsserver accepts the mixin assignment and registration")

        for (const args of [ [ "--noEmit" ], [ "--declaration", "false" ], [] ]) {
            const result = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, ...args ], fixture.directory)

            assertSuccessfulCommand(t, result, args.length === 0 ? "emit JS and declarations" : `tsc ${args.join(" ")}`)
        }

        const consumer = await runCommand(
            "node",
            [ tsc, "--ignoreConfig", "--noEmit", "--strict", "--module", "NodeNext", "--moduleResolution", "NodeNext", "check.ts" ],
            fixture.directory
        )

        assertSuccessfulCommand(t, consumer, "typecheck a separate consumer of the generated declarations")
    } finally {
        await fixture.dispose()
    }
})
