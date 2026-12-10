import { readFile } from "node:fs/promises"
import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import type { TextPosition } from "./tsserver-editor-util.js"
import { assertResponseBody, positionToLineOffset, runTypeScriptServerRequest } from "./tsserver-util.js"
import { assertSuccessfulCommand, commandOutput, createTypeScriptFixture, packageRoot, requiredFixtureSourceFile, runCommand, trimIndent } from "./util.js"

const models = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"
    import { Indexed } from "./indexed.js"

    export class Graph {
        readonly label = "graph"
    }

    @mixin()
    export class Atom extends Base {
        static graph: Graph | null = null

        get graph(): Graph | null {
            return this.constructor.graph
        }
    }

    @mixin()
    export class Box<V> implements Atom {
        static label: string = "box"
        public value!: V

        describe(): string {
            return this.constructor.label + (this.constructor.graph?.label ?? "")
        }

        checkStatics(): void {
            // @ts-expect-error a nonexistent static member must remain an error
            this.constructor.missing
        }
    }

    @mixin()
    export class Tagged {
        static category: string = "tag"
        public tag!: string
    }

    @mixin()
    export class TaggedBox implements Box<number>, Tagged {
        describeBoth(): string {
            return this.constructor.label + this.constructor.category
        }
    }

    export class Consumer implements Box<number>, Tagged {}

    @mixin()
    export class IndexedMixin extends Indexed {}

    function register<C extends typeof Atom>(model: C): C {
        return class extends model {
            static graph = new Graph()
        }
    }

    export const Registered = register(Atom)
`)

const checks = trimIndent(`
    const box = Box.new({ value: 1 })
    const label: string = box.constructor.label
    const graph: Graph | null = box.constructor.graph
    const value: number = box.value
    const tagged = TaggedBox.new({ value: 1, tag: "a" })
    const category: string = tagged.constructor.category
    const consumer: Consumer = Consumer.new({ value: 1, tag: "a" })
    const combined: string = consumer.constructor.label + consumer.constructor.category
    const indexed: number = new IndexedMixin()["value"]

    function checkTypes(): void {
        // @ts-expect-error the constructor retains its static member types
        const wrong: number = box.constructor.label
        // @ts-expect-error the composed factory requires the full config
        Consumer.new({ value: 1 })
        void wrong
    }

    void [ label, graph, value, category, combined, indexed, checkTypes ]
`)

it("define-style fields report overwrites only for an actual field declaration", async (t: Test) => {
    const mixins = await readFile(path.join(packageRoot, "tests/fixture-suite/src/mixin-declared-constructor.ts"), "utf8")
    const plain  = trimIndent(`
        import { mixin } from "ts-mixin-class"

        @mixin()
        class Marker {}

        class A { x = 1 }
        class B extends A { override x!: number }
    `)
    const cases  = [
        { source: mixins, expected: [] },
        { source: plain, expected: [ { code: 2612, start: positionToLineOffset(plain, plain.indexOf("x!")) } ] }
    ]
    const tsc    = path.join(packageRoot, "node_modules/typescript/bin/tsc")

    for (const { source, expected } of cases) {
        const fixture = await createTypeScriptFixture({
            experimentalDecorators : false,
            compilerOptions        : { target: "ESNext", module: "NodeNext", moduleResolution: "NodeNext", declaration: true, useDefineForClassFields: true },
            sourceFiles            : [ { fileName: "model.ts", text: source } ]
        })

        try {
            const file        = requiredFixtureSourceFile(fixture.sourceFiles, "model.ts")
            const diagnostics = assertResponseBody<{ code: number, start: TextPosition }[]>(t, await runTypeScriptServerRequest(
                fixture.directory,
                file,
                source,
                "semanticDiagnosticsSync",
                { file }
            ))
            t.equal(diagnostics.map(({ code, start }) => ({ code, start })), expected)

            for (const args of [ [], [ "--noEmit" ] ]) {
                const build = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, "--pretty", "false", ...args ], fixture.directory)
                t.equal(build.exitCode === 0, expected.length === 0, commandOutput(build))
                t.equal(
                    build.stdout.match(/^.*error TS\d+:/gm) ?? [],
                    expected.map(({ code, start }) =>
                        `model.ts(${start.line},${start.offset}): error TS${code}:`),
                    commandOutput(build)
                )
            }
        } finally {
            await fixture.dispose()
        }
    }
})

it("mixin instances expose their constructor's statics in both planes and in declarations", async (t: Test) => {
    const sourceText = `${models}\n\n${checks}`
    const fixture    = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { declaration: true, noEmitOnError: true },
        sourceFiles            : [
            { fileName: "models.ts", text: sourceText },
            { fileName: "indexed.ts", text: "export class Indexed { [key: string]: number }" }
        ],
        extraFiles : [ {
            fileName : "check.ts",
            text     : `import { Box, Consumer, Graph, IndexedMixin, TaggedBox } from "./dist/models.js"\n\n${checks}`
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

        t.equal(diagnostics, [], "tsserver typechecks the mixin statics and config")

        const sourceView = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, "--noEmit" ], fixture.directory)
        const emit       = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile ], fixture.directory)

        assertSuccessfulCommand(t, sourceView, "typecheck with --noEmit")
        assertSuccessfulCommand(t, emit, "emit JS and declarations")

        if (emit.exitCode !== 0) {
            return
        }

        const declarationConsumer = await runCommand(
            "node",
            [ tsc, "--ignoreConfig", "--noEmit", "--strict", "--module", "NodeNext", "--moduleResolution", "NodeNext", "check.ts" ],
            fixture.directory
        )

        assertSuccessfulCommand(t, declarationConsumer, "typecheck a separate consumer of the declarations")

        const js = await readFile(path.join(fixture.directory, "dist", "models.js"), "utf8")

        t.notMatch(js, /this(?:\.constructor|\[["']constructor["']\])\s*=|\[["']constructor["']\]\s*[;=]/)

        const runtime = await runCommand(
            "node",
            [ "--input-type=module", "-e", trimIndent(`
            import assert from "node:assert/strict"
            import { Registered } from "./dist/models.js"

            const instance = Registered.new()
            assert.equal(Object.hasOwn(instance, "constructor"), false)
            assert.equal(instance.constructor, Registered)
            assert.equal(instance.graph, Registered.graph)
        `) ],
            fixture.directory
        )

        assertSuccessfulCommand(t, runtime, "the instance keeps the real subclass as its constructor")
    } finally {
        await fixture.dispose()
    }
})

// Every mixin applies its two predecessors, and every mixin declares a static, so the graph
// is a deep chain of diamonds. Comparing two mixin instance types (`interface M27 extends
// M26`, the dependency array handed to `defineMixinClass`) goes through their
// `["constructor"]` statics. Statics written as `Omit<ClassStatics<typeof M26>, …>` let the
// checker compare the alias ARGUMENTS — the dependency VALUES, whose `prototype` leads back to
// the instance types one level lower — so every level opened new pairs until TypeScript gave up
// with TS2321 "Excessive stack depth" on valid code (from depth ~26).
it("a deep diamond of mixins with statics typechecks in both planes", async (t: Test) => {
    const depth  = 30
    const mixins = Array.from({ length: depth }, (_, index) => {
        const dependencies = [ index - 1, index - 2 ].filter((dependency) => dependency >= 0)

        return {
            fileName : `m${index}.ts`,
            text     : [
                `import { mixin } from "ts-mixin-class"`,
                ...dependencies.map((dependency) => `import { M${dependency} } from "./m${dependency}.js"`),
                "",
                "@mixin()",
                `export class M${index}${dependencies.length === 0 ? "" : ` implements ${dependencies.map((dependency) => `M${dependency}`).join(", ")}`} {`,
                `    static ${index === 0 ? "readonly " : ""}tag${index}: number = ${index}`,
                `    value${index}: number = ${index}`,
                "}",
                ""
            ].join("\n")
        }
    })
    const probe   = {
        fileName : "probe.ts",
        text     : trimIndent(`
            import { M0 } from "./m0.js"
            import { M${depth - 2} } from "./m${depth - 2}.js"
            import { M${depth - 1} } from "./m${depth - 1}.js"

            export class Consumer implements M${depth - 1} {}
            export class OtherConsumer implements M${depth - 2} {}

            const instance = new Consumer()
            export const first: number = instance.constructor.tag0
            export const last: number = instance.constructor.tag${depth - 1}
            export const value: number = instance.value0
            export const ancestor: M0 = instance
            export const mixed = [ instance, new OtherConsumer() ]
            export const mixinValues = [ M${depth - 1}, M${depth - 2}, M0 ]

            export function checkTypes(): void {
                // @ts-expect-error an inherited readonly static stays readonly
                instance.constructor.tag0 = 1
                // @ts-expect-error a nonexistent static remains an error
                instance.constructor.missing
            }
        `)
    }
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : false,
        sourceFiles            : [ ...mixins, probe ]
    })
    const tsc     = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

    try {
        assertSuccessfulCommand(t, await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, "--noEmit" ], fixture.directory), "typecheck with --noEmit")
        assertSuccessfulCommand(t, await runCommand("node", [ tsc, "-p", fixture.tsconfigFile ], fixture.directory), "emit JS")
    } finally {
        await fixture.dispose()
    }
})
