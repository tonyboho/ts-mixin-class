import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { assertSuccessfulCommand, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"

const model = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    @mixin()
    export class Meta extends Base {
        public owner : typeof Row = undefined!
    }

    @mixin()
    export class Row extends Base {
        value : number = 0
        static label : string | undefined = undefined

        static get meta() : Meta {
            return Meta.new({ owner: this })
        }

        static get nested() : Meta {
            const Row = { label: "inner", read() { return this.label } }
            const label: string = this.label ? this.label : Row.read()
            void label
            const owner = (): typeof this => this
            return Meta.new({ owner: owner() })
        }
    }
`)

const consumerSource = trimIndent(`
    import { Meta, Row } from "./dist/model.js"

    const row: Row = Row.new()
    const value: number = row.value
    // @ts-expect-error Meta.new() returns a Meta, which lacks Row.value
    Meta.new({ owner: Meta })
`)

const runtimeChecks = trimIndent(`
    import assert from "node:assert/strict"
    import { Row } from "./dist/model.js"

    class Child extends Row {}
    assert.equal(Row.meta.owner, Row)
    assert.equal(Child.meta.owner, Child)
    assert.equal(Child.nested.owner, Child)
`)

it("a static mixin getter receives the public constructor of the calling class", async (t: Test) => {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : true,
        compilerOptions        : { declaration: true, module: "NodeNext", moduleResolution: "NodeNext" },
        sourceFiles            : [ { fileName: "model.ts", text: model } ],
        extraFiles             : [
            { fileName: "consumer.ts", text: consumerSource },
            { fileName: "verify.mjs", text: runtimeChecks }
        ]
    })
    const tsc     = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

    try {
        for (const args of [ [ "--noEmit" ], [] ]) {
            const result = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, ...args ], fixture.directory)
            assertSuccessfulCommand(t, result, args.length ? "typecheck the source view" : "emit JS and declarations")
        }

        const consumer = await runCommand(
            "node",
            [
                tsc, "--ignoreConfig", "--noEmit", "--strict", "--module", "NodeNext", "consumer.ts"
            ],
            fixture.directory
        )
        assertSuccessfulCommand(t, consumer, "typecheck the published factory signatures")

        const runtime = await runCommand("node", [ "verify.mjs" ], fixture.directory)
        assertSuccessfulCommand(t, runtime, "the getter retains the actual receiver")
    } finally {
        await fixture.dispose()
    }
})
