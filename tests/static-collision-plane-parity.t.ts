import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { commandOutput, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"
import type { TypeScriptFixtureSourceFile } from "./util.js"

// §11.17: the static member collision check is ONE rule in both planes, decided by the
// `staticCollisionCheck` option:
//
//   - "never" (the default): a shared static name collides when the two member types cannot
//     intersect (`string` vs `number`); method-shaped and object-typed members that do
//     intersect are accepted;
//   - "strict": a shared static name collides unless the two member types are identical;
//   - false: the check is off.
//
// Source view used to decide by NAME alone — any shared static name between two same-file
// mixins was an error whatever the types and whatever the option said — and skipped mixins
// declared in another file entirely. So `tsc` and `tsc --noEmit` (and the editor) disagreed
// on the same code. Every case here runs in both planes and compares the diagnostics.

const tscBinary = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

type Mode = "default" | "never" | "strict" | false

async function diagnosticsOf(
    sourceFiles: TypeScriptFixtureSourceFile[],
    plane: "emit" | "source view",
    mode: Mode,
    compilerOptions: Record<string, unknown> = {}
): Promise<string[]> {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { ...compilerOptions, ...(plane === "source view" ? { noEmit: true } : {}) },
        transformerOptions     : mode === "default" ? undefined : { staticCollisionCheck: mode },
        sourceFiles
    })

    try {
        const result = await runCommand("node", [ tscBinary, "-p", fixture.tsconfigFile ], fixture.directory)

        // One entry per diagnostic: its head line (`file(line,col): error TSxxxx: message`).
        const diagnostics = commandOutput(result)
            .split("\n")
            .filter((line) => /^\S+\(\d+,\d+\): error TS\d+/.test(line))
            .sort()

        // A failed run with no diagnostic line is a compiler CRASH — never let it read as
        // "no diagnostics".
        if (result.exitCode !== 0 && diagnostics.length === 0) {
            throw new Error(`${plane}: the compiler failed without a diagnostic.\n${commandOutput(result)}`)
        }

        return diagnostics
    } finally {
        await fixture.dispose()
    }
}

// Runs one scenario under one mode in BOTH planes: the planes must report the same
// diagnostics, and a collision is reported exactly when `expectCollision` says so.
async function assertPlanesAgree(
    t: Test,
    description: string,
    sourceFiles: TypeScriptFixtureSourceFile[],
    mode: Mode,
    expectCollision: string | false
): Promise<void> {
    const emit       = await diagnosticsOf(sourceFiles, "emit", mode)
    const sourceView = await diagnosticsOf(sourceFiles, "source view", mode)
    const label      = `${description} [staticCollisionCheck: ${String(mode)}]`

    t.equal(sourceView, emit, `${label}: tsc and tsc --noEmit report the same diagnostics`)

    const collisions = emit.filter((line) => line.includes("Static mixin member collision"))

    if (expectCollision === false) {
        t.equal(emit, [], `${label}: no diagnostics at all`)
    } else {
        t.equal(collisions.length, 1, `${label}: exactly one collision is reported.\n${emit.join("\n")}`)
        t.match(collisions[0] ?? "", expectCollision, `${label}: the diagnostic names the colliding member`)
    }
}

function sameFile(leftMember: string, rightMember: string): TypeScriptFixtureSourceFile[] {
    return [ {
        fileName : "source.ts",
        text     : trimIndent(`
            import { mixin } from "ts-mixin-class"

            @mixin()
            class Left {
                ${leftMember}
            }

            @mixin()
            class Right {
                ${rightMember}
            }

            class Consumer implements Left, Right {
            }

            void Consumer
        `)
    } ]
}

function crossFile(leftMember: string, rightMember: string): TypeScriptFixtureSourceFile[] {
    return [
        {
            fileName : "mixins.ts",
            text     : trimIndent(`
                import { mixin } from "ts-mixin-class"

                @mixin()
                export class Left {
                    ${leftMember}
                }

                @mixin()
                export class Right {
                    ${rightMember}
                }
            `)
        },
        {
            fileName : "source.ts",
            text     : trimIndent(`
                import { Left, Right } from "./mixins.js"

                class Consumer implements Left, Right {
                }

                void Consumer
            `)
        }
    ]
}

// Member-type shapes × the rule each mode applies to them.
const shapes = [
    {
        description : "incompatible field types (string vs number)",
        left        : 'static tag: string = "left"',
        right       : "static tag: number = 1",
        collides    : { default: true, never: true, strict: true }
    },
    {
        description : "intersectable object field types ({ a } vs { b })",
        left        : 'static tag: { a: string } = { a: "" }',
        right       : 'static tag: { b: string } = { b: "" }',
        collides    : { default: false, never: false, strict: true }
    },
    {
        description : "method-shaped members with different signatures",
        left        : 'static tag(): string { return "left" }',
        right       : "static tag(): number { return 1 }",
        collides    : { default: false, never: false, strict: true }
    },
    {
        description : "identical member types",
        left        : 'static tag: string = "left"',
        right       : 'static tag: string = "right"',
        collides    : { default: false, never: false, strict: false }
    }
] as const

for (const [ layoutName, layout ] of [ [ "same file", sameFile ], [ "mixins in another file", crossFile ] ] as const) {
    for (const shape of shapes) {
        it(`${layoutName}: ${shape.description}`, async (t: Test) => {
            const sourceFiles = layout(shape.left, shape.right)

            for (const mode of [ "default", "never", "strict" ] as const) {
                await assertPlanesAgree(
                    t,
                    `${layoutName}, ${shape.description}`,
                    sourceFiles,
                    mode,
                    shape.collides[mode] ? "tag" : false
                )
            }

            await assertPlanesAgree(t, `${layoutName}, ${shape.description}`, sourceFiles, false, false)
        })
    }
}

// The consumer's own BASE class is a static source too — local or imported.
it("a collision between the consumer's base and a mixin is one rule in both planes", async (t: Test) => {
    const localBase    = [ {
        fileName : "source.ts",
        text     : trimIndent(`
            import { mixin } from "ts-mixin-class"

            class Shape {
                static tag: string = "shape"
            }

            @mixin()
            class Rounded {
                static tag: number = 1
            }

            class Consumer extends Shape implements Rounded {
            }

            void Consumer
        `)
    } ]
    const importedBase = [
        {
            fileName : "shape.ts",
            text     : trimIndent(`
                export class Shape {
                    static tag: string = "shape"
                }
            `)
        },
        {
            fileName : "rounded.ts",
            text     : trimIndent(`
                import { mixin } from "ts-mixin-class"

                @mixin()
                export class Rounded {
                    static tag: number = 1
                }
            `)
        },
        {
            fileName : "source.ts",
            text     : trimIndent(`
                import { Rounded } from "./rounded.js"
                import { Shape } from "./shape.js"

                class Consumer extends Shape implements Rounded {
                }

                void Consumer
            `)
        }
    ]

    await assertPlanesAgree(t, "local base vs mixin", localBase, "default", "tag")
    // An imported PLAIN class has no registry entry: its static names are unknown, so the
    // pair is still decided by the checker but the message cannot name the member.
    await assertPlanesAgree(t, "imported base vs imported mixin", importedBase, "default", "combines Shape and Rounded")
    await assertPlanesAgree(t, "imported base vs imported mixin", importedBase, false, false)
})

// Statics that merely COEXIST never collide, in any mode: distinct names, the framework's
// own statics (`mix`, the generated `new` of construction mixins), and a dependency shared
// by two mixins (the same member reached twice).
it("coexisting statics are accepted in every mode, in both planes", async (t: Test) => {
    const sourceFiles = [
        {
            fileName : "mixins.ts",
            text     : trimIndent(`
                import { Base, mixin } from "ts-mixin-class"

                @mixin()
                export class Shared {
                    static shared: string = "shared"
                }

                @mixin()
                export class Left extends Base implements Shared {
                    public left: string = ""

                    static leftOnly: string = "left"
                }

                @mixin()
                export class Right extends Base implements Shared {
                    public right!: number = 0

                    static rightOnly: number = 1
                }
            `)
        },
        {
            fileName : "source.ts",
            text     : trimIndent(`
                import { Left, Right } from "./mixins.js"

                class Consumer implements Left, Right {
                }

                const consumer = Consumer.new({ right: 1 })
                const shared: string = Consumer.shared
                const leftOnly: string = Consumer.leftOnly
                const rightOnly: number = Consumer.rightOnly

                void [ consumer, shared, leftOnly, rightOnly ]
            `)
        }
    ]

    for (const mode of [ "default", "strict", false ] as const) {
        await assertPlanesAgree(t, "coexisting statics", sourceFiles, mode, false)
    }
})

// The source-view checks ride a generated carrier statement. On VALID code it must stay
// invisible to every compiler option: a named carrier was a false TS6196 under
// `noUnusedLocals`, and — having no parse-tree node — crashed declaration emit under
// `declaration: true` (in the editor: no diagnostics at all). The §7.27 instance-member
// check used the same carrier and failed the same way; both are pinned here.
it("the source-view collision carriers are invisible on valid code under strict compiler options", async (t: Test) => {
    const strictOptions = { noUnusedLocals: true, noUnusedParameters: true, declaration: true }
    const shapes        = {
        "compatible same-named statics" : trimIndent(`
            import { mixin } from "ts-mixin-class"

            @mixin()
            class Left {
                static tag: string = "left"
            }

            @mixin()
            class Right {
                static tag: string = "right"
            }

            export class Consumer implements Left, Right {
            }
        `),
        "compatible same-named instance members on the navigable fast path" : trimIndent(`
            import { mixin } from "ts-mixin-class"

            class Root {
                root: number = 0
            }

            @mixin()
            class Left {
                shared(): string {
                    return "left"
                }
            }

            @mixin()
            class Right {
                shared(): string {
                    return "right"
                }
            }

            export class Consumer extends Root implements Left, Right {
            }
        `)
    }

    for (const [ description, text ] of Object.entries(shapes)) {
        const sourceFiles = [ { fileName: "source.ts", text } ]

        for (const plane of [ "emit", "source view" ] as const) {
            t.equal(
                await diagnosticsOf(sourceFiles, plane, "default", strictOptions),
                [],
                `${description}: ${plane} reports nothing`
            )
        }
    }
})
