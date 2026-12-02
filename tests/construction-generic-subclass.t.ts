import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { assertResponseBody, runTypeScriptServerRequest } from "./tsserver-util.js"
import { commandOutput, createTypeScriptFixture, packageRoot, requiredFixtureSourceFile, runCommand, trimIndent } from "./util.js"

const sourceText = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import type { ConstructorWithoutFactory } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    @mixin()
    class Atom extends Base {}

    @mixin()
    class Box<T> implements Atom {
        read(): T {
            throw new Error("not evaluated by the test")
        }
    }

    const graph = {}

    function register<C extends typeof Atom>(model: C): C {
        return class extends model {
            static graph = graph
        }
    }

    const RegisteredBox = register(Box)
    const value: number = RegisteredBox.new<number>().read()

    // @ts-expect-error registration preserves the generic return type
    const text: string = RegisteredBox.new<number>().read()

    class Plain {
        constructor(id: string) {}
    }

    function registerPlain<C extends typeof Plain>(model: C) {
        return class extends model {} // plain constructor
    }

    function registerPlainTuple<C extends ConstructorWithoutFactory<typeof Plain>>(model: C) {
        return class extends model {} // plain constructor tuple
    }

    class Lookalike {
        constructor(use_the_static_new_factory: { readonly other: never }) {}
    }

    function registerLookalike<C extends typeof Lookalike>(model: C) {
        return class extends model {} // user parameter
    }

    function registerWithConstructor<C extends typeof Atom>(model: C) {
        return class extends model { // explicit constructor
            constructor(id: string) {
                super(id as never)
            }
        }
    }

    new Box<number>({ id: "a" }) // direct construction

    void [ value, text ]
`)

it("suppresses TS2545 only for an inherited construction brand", async (t: Test) => {
    const fixture  = await createTypeScriptFixture({
        experimentalDecorators : false,
        sourceFiles            : [ { fileName: "source.ts", text: sourceText } ]
    })
    const tsc      = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")
    const expected = [
        [ "plain constructor", 2545 ],
        [ "plain constructor tuple", 2545 ],
        [ "user parameter", 2545 ],
        [ "explicit constructor", 2545 ],
        [ "direct construction", 2353 ]
    ].map(([ marker, code ]) => [
        sourceText.split("\n").findIndex((line) => line.includes(`// ${marker}`)) + 1,
        code
    ])

    try {
        const file        = requiredFixtureSourceFile(fixture.sourceFiles, "source.ts")
        const diagnostics = assertResponseBody<Array<{ start: { line: number }, code: number }>>(
            t,
            await runTypeScriptServerRequest(fixture.directory, file, sourceText, "semanticDiagnosticsSync", { file })
        )

        t.equal(diagnostics.map((diagnostic) => [ diagnostic.start.line, diagnostic.code ]), expected, "tsserver diagnostics")

        for (const args of [ [], [ "--noEmit" ] ]) {
            const result = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, ...args ], fixture.directory)
            const found  = Array.from(result.stdout.matchAll(/source\.ts\((\d+),\d+\): error TS(\d+):/g), ([ , line, code ]) =>
                [ Number(line), Number(code) ])

            t.equal(found, expected, `tsc ${args.join(" ")} diagnostics\n${commandOutput(result)}`)
        }
    } finally {
        await fixture.dispose()
    }
})
