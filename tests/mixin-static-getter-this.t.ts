import { readFile } from "node:fs/promises"
import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { assertSuccessfulCommand, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"

const consumerSource = trimIndent(`
    import { Meta, Row } from "./dist/model.js"

    const row: Row = Row.new()
    const value: number = row.value
    const made: Meta = Row.make()
    const copy: string | undefined = Row.labelCopy
    void [ made, copy ]
    // @ts-expect-error Meta.new() returns a Meta, which lacks Row.value
    Meta.new({ owner: Meta })
`)

const runtimeChecks = trimIndent(`
    import assert from "node:assert/strict"
    import { Row } from "./dist/model.js"

    class Child extends Row {}
    assert.equal(Row.meta.owner, Row)
    assert.equal(Row.title, "row")
    assert.equal(Child.meta.owner, Child)
    assert.equal(Child.nested.owner, Child)
    assert.equal(Child.make().owner, Child)
    assert.equal(Child.withOwner().owner, Child)
    assert.equal(Row.registered.owner, Row)
    Child.register = Row.meta
    assert.equal(Child.registered.owner, Child)
`)

it("every static mixin context receives the public constructor of the calling class", async (t: Test) => {
    const model   = await readFile(path.join(packageRoot, "tests", "fixture-suite", "src", "mixin-static-getter-receiver.ts"), "utf8")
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

// Static FIELD INITIALIZERS have no body to bind the receiver in; the emit plane casts each
// `this` in place. Standard decorators only: under `experimentalDecorators` the source view's
// real (decorated) class rejects `this` in a static initializer (TS2816), while emit accepts it.
const fieldInitializerModel = trimIndent(`
    import { Base, mixin } from "ts-mixin-class"

    export class Meta extends Base {
        public owner : typeof Row = undefined!
    }

    @mixin()
    export class Row extends Base {
        static label : string = "row"
        static ownMeta : () => Meta = () => Meta.new({ owner: this })
        static ownLabel : string = this.label
    }
`)

const fieldInitializerChecks = trimIndent(`
    import assert from "node:assert/strict"
    import { Row } from "./dist/model.js"

    assert.equal(Row.ownMeta().owner, Row)
    assert.equal(Row.ownLabel, "row")
`)

it("a static field initializer of a mixin receives its public constructor", async (t: Test) => {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { declaration: true, module: "NodeNext", moduleResolution: "NodeNext" },
        sourceFiles            : [ { fileName: "model.ts", text: fieldInitializerModel } ],
        extraFiles             : [ { fileName: "verify.mjs", text: fieldInitializerChecks } ]
    })
    const tsc     = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

    try {
        for (const args of [ [ "--noEmit" ], [] ]) {
            const result = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, ...args ], fixture.directory)
            assertSuccessfulCommand(t, result, args.length ? "typecheck the source view" : "emit JS and declarations")
        }

        const runtime = await runCommand("node", [ "verify.mjs" ], fixture.directory)
        assertSuccessfulCommand(t, runtime, "the initializer retains the actual receiver")
    } finally {
        await fixture.dispose()
    }
})
