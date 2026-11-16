import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { commandOutput, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"
import type { TypeScriptFixtureSourceFile } from "./util.js"

// §10.28: an IMPORTED mixin whose required base is declared in a THIRD module — the mixin's
// module merely imports it, it does not re-export it. The registry recorded the base as a
// bare NAME and every reader paired that name with the MIXIN's module, where no such export
// exists: the implicit required base was dropped at the type level, so a consumer of a
// CONSTRUCTION base — and a transitive mixin over it — was not construction-enabled (no
// `.new` at all). The runtime was always correct, and a non-construction base already
// composed (its members and statics ride the mixin's own types). The registry now records
// where the mixin's file imports the base FROM.

const tscBinary = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")
// The corpus's stricter import discipline: an unused or mis-kinded GENERATED import fails.
const strictImports = { noUnusedLocals: true, verbatimModuleSyntax: true }

async function buildBothPlanes(
    t: Test,
    sourceFiles: TypeScriptFixtureSourceFile[],
    options: { compilerOptions?: Record<string, unknown>, run?: string, expectedOutput?: string } = {}
): Promise<void> {
    for (const plane of [ "emit", "source view" ] as const) {
        const fixture = await createTypeScriptFixture({
            experimentalDecorators : false,
            compilerOptions        : {
                ...strictImports,
                ...options.compilerOptions,
                ...(plane === "source view" ? { noEmit: true } : {})
            },
            sourceFiles
        })

        try {
            const build = await runCommand("node", [ tscBinary, "-p", fixture.tsconfigFile ], fixture.directory)

            t.equal(build.exitCode, 0, `${plane}: the build typechecks.\n${commandOutput(build)}`)

            if (plane === "emit" && options.run !== undefined) {
                const run = await runCommand("node", [ path.join(fixture.directory, "dist", options.run) ], fixture.directory)

                t.equal(run.exitCode, 0, `the emitted program runs.\n${commandOutput(run)}`)
                t.equal(run.stdout.trim(), options.expectedOutput, "the runtime agrees with the types")
            }
        } finally {
            await fixture.dispose()
        }
    }
}

const model = {
    fileName : "model.ts",
    text     : trimIndent(`
        import { Base } from "ts-mixin-class/base"

        export class Model extends Base {
            public id!: string = ""

            static kind(): string {
                return "model"
            }
        }
    `)
}

// Imports its required base from a third module and does NOT re-export it.
const tagged = {
    fileName : "tagged.ts",
    text     : trimIndent(`
        import { mixin } from "ts-mixin-class"
        import { Model } from "./model.js"

        @mixin()
        export class Tagged extends Model {
            public tag: string = ""
        }
    `)
}

it("a consumer of an imported mixin whose construction base lives in a third module gets .new", async (t: Test) => {
    await buildBothPlanes(
        t,
        [
            model,
            tagged,
            {
                fileName : "consumer.ts",
                text     : trimIndent(`
                import { Tagged } from "./tagged.js"

                class Doc implements Tagged {
                    public title: string = ""
                }

                const doc = Doc.new({ id: "1", tag: "g", title: "t" })
                const config: DocConfig = { id: "2" }
                const id: string = doc.id

                function typeOnlyChecks(): void {
                    // @ts-expect-error the third-module base's required key is enforced
                    Doc.new({ title: "t" })

                    // @ts-expect-error an unknown config key is rejected
                    Doc.new({ id: "1", nope: 1 })

                    // @ts-expect-error direct new is banned — construction goes through .new
                    new Doc()
                }

                void typeOnlyChecks

                // The base's own statics reach the consumer through the implicit base.
                console.log([ id, doc.tag, doc.title, config.id, Doc.kind(), doc instanceof Tagged ].join(" "))
            `)
            }
        ],
        { run: "consumer.js", expectedOutput: "1 g t 2 model true" }
    )
})

it("a transitive mixin over an imported mixin whose construction base lives in a third module gets .new", async (t: Test) => {
    await buildBothPlanes(
        t,
        [
            model,
            tagged,
            {
                fileName : "audited.ts",
                text     : trimIndent(`
                import { mixin } from "ts-mixin-class"
                import { Tagged } from "./tagged.js"

                @mixin()
                export class Audited implements Tagged {
                    public author: string = ""
                }
            `)
            },
            {
                fileName : "consumer.ts",
                text     : trimIndent(`
                import { Audited } from "./audited.js"
                import { Model } from "./model.js"

                // The consumer's own import of the base is reused, never doubled.
                class Report implements Audited {
                    public title: string = ""
                }

                const audited = Audited.new({ id: "1", author: "me" })
                const report = Report.new({ id: "2", author: "you", title: "q3" })

                function typeOnlyChecks(): void {
                    // @ts-expect-error the third-module base's required key is enforced
                    Audited.new({ author: "me" })

                    // @ts-expect-error …and reaches the consumer of the transitive mixin
                    Report.new({ title: "q3" })
                }

                void typeOnlyChecks

                console.log([
                    audited.id, audited.author, report.id, report.title,
                    audited instanceof Model, report instanceof Model
                ].join(" "))
            `)
            }
        ],
        { run: "consumer.js", expectedOutput: "1 me 2 q3 true true" }
    )
})

it("the third-module base is found through a RENAMED import, from a consumer in another directory", async (t: Test) => {
    await buildBothPlanes(
        t,
        [
            { fileName: "lib/model.ts", text: model.text },
            {
                fileName : "lib/mixins/tagged.ts",
                text     : trimIndent(`
                import { mixin } from "ts-mixin-class"
                import { Model as Entity } from "../model.js"

                @mixin()
                export class Tagged extends Entity {
                    public tag: string = ""
                }
            `)
            },
            {
                fileName : "app/consumer.ts",
                text     : trimIndent(`
                import { Tagged } from "../lib/mixins/tagged.js"

                class Doc implements Tagged {
                    public title: string = ""
                }

                const doc = Doc.new({ id: "1", title: "t" })

                function typeOnlyChecks(): void {
                    // @ts-expect-error the third-module base's required key is enforced
                    Doc.new({ title: "t" })
                }

                void typeOnlyChecks

                console.log([ doc.id, doc.title, Doc.kind() ].join(" "))
            `)
            }
        ],
        { run: "app/consumer.js", expectedOutput: "1 t model" }
    )
})

it("a NON-construction third-module base hands its statics and instance type to the consumer", async (t: Test) => {
    await buildBothPlanes(
        t,
        [
            {
                fileName : "shape.ts",
                text     : trimIndent(`
                export class Shape {
                    sides: number = 0

                    static family(): string {
                        return "shape"
                    }
                }
            `)
            },
            {
                fileName : "rounded.ts",
                text     : trimIndent(`
                import { mixin } from "ts-mixin-class"
                import { Shape } from "./shape.js"

                @mixin()
                export class Rounded extends Shape {
                    radius: number = 1
                }
            `)
            },
            {
                fileName : "consumer.ts",
                text     : trimIndent(`
                import { Rounded } from "./rounded.js"
                import type { Shape } from "./shape.js"

                class Circle implements Rounded {
                }

                const circle = new Circle()
                const asShape: Shape = circle

                console.log([ Circle.family(), asShape.sides, circle.radius ].join(" "))
            `)
            }
        ],
        { run: "consumer.js", expectedOutput: "shape 0 1" }
    )
})

it("a third-module base imported through a NON-RELATIVE specifier is imported by that specifier", async (t: Test) => {
    // Type-plane only: a `paths` alias has no runtime resolution without a loader.
    await buildBothPlanes(
        t,
        [
            { fileName: "models/model.ts", text: model.text },
            {
                fileName : "mixins/tagged.ts",
                text     : trimIndent(`
                import { mixin } from "ts-mixin-class"
                import { Model } from "@models/model"

                @mixin()
                export class Tagged extends Model {
                    public tag: string = ""
                }
            `)
            },
            {
                fileName : "app/consumer.ts",
                text     : trimIndent(`
                import { Tagged } from "../mixins/tagged.js"

                class Doc implements Tagged {
                    public title: string = ""
                }

                const doc = Doc.new({ id: "1", title: "t" })
                const kind: string = Doc.kind()

                function typeOnlyChecks(): void {
                    // @ts-expect-error the third-module base's required key is enforced
                    Doc.new({ title: "t" })
                }

                void [ doc, kind, typeOnlyChecks ]
            `)
            }
        ],
        { compilerOptions: { paths: { "@models/*": [ "./models/*" ] } } }
    )
})

// NodeNext requires the extension on a relative specifier: the generated import keeps the
// style the mixin's own file wrote (`./model.js`), recomputed against the consumer.
it("the third-module base import keeps the written extension under NodeNext", async (t: Test) => {
    await buildBothPlanes(
        t,
        [
            { fileName: "lib/model.ts", text: model.text },
            {
                fileName : "lib/tagged.ts",
                text     : trimIndent(`
                import { mixin } from "ts-mixin-class"
                import { Model } from "./model.js"

                @mixin()
                export class Tagged extends Model {
                    public tag: string = ""
                }
            `)
            },
            {
                fileName : "consumer.ts",
                text     : trimIndent(`
                import { Tagged } from "./lib/tagged.js"

                class Doc implements Tagged {
                    public title: string = ""
                }

                const doc = Doc.new({ id: "1", title: "t" })

                function typeOnlyChecks(): void {
                    // @ts-expect-error the third-module base's required key is enforced
                    Doc.new({ title: "t" })
                }

                void typeOnlyChecks

                console.log([ doc.id, doc.title, Doc.kind() ].join(" "))
            `)
            }
        ],
        {
            compilerOptions : { module: "NodeNext", moduleResolution: "NodeNext" },
            run             : "consumer.js",
            expectedOutput  : "1 t model"
        }
    )
})

// The base stays PRIVATE to the mixin's module (declared there, not exported): it cannot be
// imported from anywhere, so the type-level base is still dropped and the runtime plan
// supplies it — unchanged behavior, pinned so the origin lookup never invents an import.
it("a required base PRIVATE to the mixin's own module still composes without an import", async (t: Test) => {
    await buildBothPlanes(
        t,
        [
            {
                fileName : "sealed.ts",
                text     : trimIndent(`
                import { mixin } from "ts-mixin-class"

                class Hidden {
                    secret: number = 7
                }

                @mixin()
                export class Sealed extends Hidden {
                    label: string = "sealed"
                }
            `)
            },
            {
                fileName : "consumer.ts",
                text     : trimIndent(`
                import { Sealed } from "./sealed.js"

                class Vault implements Sealed {
                }

                const vault = new Vault()

                console.log([ vault.secret, vault.label ].join(" "))
            `)
            }
        ],
        { run: "consumer.js", expectedOutput: "7 sealed" }
    )
})
