import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { commandOutput, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"
import type { CommandResult } from "./util.js"

// The checker's own messages that embed a BASE-CLASS NAME are rewritten at the
// `wrapProgramDiagnostics` seam so they name what the USER wrote instead of a generated
// artifact (`__X$base`, `typeof __X$class`, `ClassStatics<typeof R>`) or a collapsed-position
// render (`'}'`, `'typeof }'`, the cast-intersection text). The diagnostic itself — code,
// span, substance — is the checker's, untouched; only the NAME inside the text is mapped
// back. The owner is resolved PRECISELY: the member at the diagnostic span is looked up
// through the class's mixin layers (C3, nearest first) and then the real base chain.

async function buildBothPlanes(
    text: string,
    compilerOptions: Record<string, unknown> = {}
): Promise<{ emit: CommandResult, sourceView: CommandResult }> {
    const run = async (extra: Record<string, unknown>): Promise<CommandResult> => {
        const fixture = await createTypeScriptFixture({
            experimentalDecorators : false,
            compilerOptions        : { ...compilerOptions, ...extra },
            sourceFiles            : [ { fileName: "source.ts", text } ]
        })

        try {
            return await runCommand(
                "node",
                [ path.join(packageRoot, "node_modules", "typescript", "bin", "tsc"), "-p", fixture.tsconfigFile ],
                fixture.directory
            )
        } finally {
            await fixture.dispose()
        }
    }

    return {
        emit       : await run({}),
        sourceView : await run({ noEmit: true })
    }
}

// The overridden member lives on the REAL base (`Machine`), not the mixin — the owner
// resolution must pick the base, even though the mixin layers sit closer to the class.
const realBaseOwner = trimIndent(`
    import { mixin } from "ts-mixin-class"

    @mixin()
    class Greeter {
        greet(): string {
            return "hi"
        }
    }

    class Machine {
        run(): string {
            return "run"
        }
    }

    class Robot extends Machine implements Greeter {
        run(): string {
            return "running"
        }
    }

    void [ new Robot().run(), new Robot().greet() ]
`)

it("TS4114 over a REAL-base member names the base class, not the generated heritage", async (t: Test) => {
    const { emit, sourceView } = await buildBothPlanes(realBaseOwner, { noImplicitOverride: true })

    for (const [ label, result ] of [ [ "emit", emit ], [ "source view", sourceView ] ] as const) {
        const output = commandOutput(result)

        t.ne(result.exitCode, 0, `${label}: the unmarked override is rejected`)
        t.match(output, "TS4114", `${label}: with the override-modifier demand`)
        t.match(output, "base class 'Machine'", `${label}: naming the real base that owns run().\n${output}`)
        t.notMatch(output, "$base", `${label}: no generated base name leaks`)
        t.notMatch(output, "base class '}'", `${label}: no collapsed-position render leaks`)
        t.notMatch(output, "Machine & Greeter", `${label}: no cast-intersection text leaks`)
    }
})

// TS4113: the marked member exists in NO layer, so there is no owner to name — the message
// falls back to the user-level description of the combined base (here the single mixin).
const notInBase = trimIndent(`
    import { mixin } from "ts-mixin-class"

    @mixin()
    class Greeter {
        greet(): string {
            return "hi"
        }
    }

    class Solo implements Greeter {
        override notInBase(): string {
            return "x"
        }
    }

    void new Solo().greet()
`)

it("TS4113 (member not in the base) falls back to the user-level combined-base name", async (t: Test) => {
    const { emit, sourceView } = await buildBothPlanes(notInBase, { noImplicitOverride: true })

    for (const [ label, result ] of [ [ "emit", emit ], [ "source view", sourceView ] ] as const) {
        const output = commandOutput(result)

        t.ne(result.exitCode, 0, `${label}: the stray override marker is rejected`)
        t.match(output, "TS4113", `${label}: with the not-declared-in-base code`)
        t.match(output, "base class 'Greeter'", `${label}: naming the combined base in user terms.\n${output}`)
        t.notMatch(output, "$base", `${label}: no generated base name leaks`)
        t.notMatch(output, "base class '}'", `${label}: no collapsed-position render leaks`)
    }
})

// A construction class declared in a NESTED scope keeps its generated `<Name>Config` alias
// INSIDE the block (a top-level alias is appended as real text past the document end, where
// its name renders natively; inside a block that would shift positions), so a source-view
// message that prints the alias SYMBOL — e.g. TS2315 `Type '{0}' is not generic` — renders
// the collapsed name as `'}'`, while emit prints the real `'PointConfig'`. The span sits on
// the user's own alias reference, so the original text at the span IS the real name.
const nestedAliasSymbolMessage = trimIndent(`
    import { Base } from "ts-mixin-class/base"

    const make = () => {
        class Point extends Base {
            public readonly x!: number

            override initialize(config?: PointConfig<number>): void {
                super.initialize(config)
            }
        }

        return Point.new({ x : 1 })
    }

    void make()
`)

it("a message printing a NESTED class's config-alias symbol names the alias, not the collapsed '}'", async (t: Test) => {
    const { emit, sourceView } = await buildBothPlanes(nestedAliasSymbolMessage)

    for (const [ label, result ] of [ [ "emit", emit ], [ "source view", sourceView ] ] as const) {
        const output = commandOutput(result)

        t.ne(result.exitCode, 0, `${label}: the type-argument misuse is rejected`)
        t.match(output, "TS2315", `${label}: with the not-generic code`)
        t.match(output, "Type 'PointConfig' is not generic", `${label}: naming the config alias.\n${output}`)
        t.notMatch(output, "'}'", `${label}: no collapsed-position render leaks`)
    }
})

// TS2416 fires TWICE by construction: once against the user's own `implements Greeter`
// reference (correct name) and once against the generated heritage (artifact name). The
// rewrite maps the artifact twin onto the same user-level name, which makes the two
// byte-identical — and the seam dedup collapses them to ONE diagnostic.
const incompatibleMember = trimIndent(`
    import { mixin } from "ts-mixin-class"

    @mixin()
    class Greeter {
        greet(): string {
            return "hi"
        }
    }

    class Bad implements Greeter {
        greet(): number {
            return 1
        }
    }

    void Bad
`)

it("the TS2416 artifact twin is renamed onto the user's mixin and deduped away", async (t: Test) => {
    const { emit, sourceView } = await buildBothPlanes(incompatibleMember)

    for (const [ label, result ] of [ [ "emit", emit ], [ "source view", sourceView ] ] as const) {
        const output = commandOutput(result)

        t.ne(result.exitCode, 0, `${label}: the incompatible member is rejected`)
        t.match(output, "base type 'Greeter'", `${label}: naming the mixin.\n${output}`)
        t.notMatch(output, "$base", `${label}: no generated base name leaks`)
        t.notMatch(output, "base type '}'", `${label}: no collapsed-position render leaks`)
        t.is(
            output.split("TS2416").length - 1,
            1,
            `${label}: exactly ONE TS2416 remains after the artifact twin is renamed and deduped`
        )
    }
})

// Source view re-states a mixin's required base (with its type arguments) inside the generated
// `.mix` member type, collapsed off-screen onto the character preceding the mixin. An error in
// those type arguments must be reported once, on the user's heritage — not repeated on the
// unrelated statement before the mixin (`const x = 15`), and never as a name read from that
// gap (`Cannot find name '}'`).
const requiredBaseArgumentErrors = trimIndent(`
    import { mixin } from "ts-mixin-class"

    export class Base<T extends string> { value!: T }

    const x = 15

    @mixin()
    export class Narrowed<T> extends Base<number> {
        own! : T
    }

    @mixin()
    export class Unresolved<T> extends Base<Missing> {
        other! : T
    }

    void x
`)

it("an error in a mixin's required-base type arguments is reported once, on its heritage", async (t: Test) => {
    const { emit, sourceView } = await buildBothPlanes(requiredBaseArgumentErrors)

    for (const [ label, result ] of [ [ "emit", emit ], [ "source view", sourceView ] ] as const) {
        const output = commandOutput(result)

        t.ne(result.exitCode, 0, `${label}: both base references are rejected`)
        t.is(output.split("error TS2344").length - 1, 1, `${label}: ONE constraint violation.\n${output}`)
        t.match(output, "source.ts(8,", `${label}: on the narrowed mixin's heritage line`)
        t.match(output, "Cannot find name 'Missing'", `${label}: the unresolved name`)
        t.notMatch(output, "source.ts(5,", `${label}: nothing on the statement before the mixin`)
        t.notMatch(output, "Cannot find name '}'", `${label}: no collapsed-position render leaks`)
    }
})

// TypeScript prints a class that declares no instance members of its own as its single base in
// relation errors. For a consumer that base is the generated one — `'__Item$base'` in emit, and
// in source view the gap character the collapsed base sits on (`'}'` after a block, `'5'` after
// `const x = 15`). Both planes must print the class itself, wherever the error is reported:
// at module level, inside another consumer's member, inside the class's own static block, in
// the class's own TS2420, and for a consumer whose heritage is already diagnosed.
const memberlessConsumers = trimIndent(`
    import { mixin } from "ts-mixin-class"

    export interface Describable {
        id: string
        describe(): string
    }

    export class Plain {
        value: number = 1
    }

    export class Root {
        root: boolean = true
    }

    @mixin()
    export class Named {
        id: string = "n"
    }

    @mixin()
    export class NeedsRoot extends Root {}

    export class Item implements Named {}

    const x = 15

    export class AfterConst implements Named {}
    export class Explicit extends Plain implements Named {}
    export class Impl implements Named, Describable {}

    export class SelfRef implements Named {
        static {
            const own: Describable = new SelfRef()
            void own
        }
    }

    export class Host implements Named {
        run(): void {
            const other: Describable = new Item()
            const self: Describable = new Host()
            void [ other, self ]
        }
    }

    export class Bad extends Plain implements NeedsRoot {}

    export const item: Describable = new Item()
    export const afterConst: Describable = new AfterConst()
    export const explicit: Describable = new Explicit()
    export const bad: Describable = new Bad()
    void x
`)

it("a consumer without members of its own is named by itself in relation errors", async (t: Test) => {
    const { emit, sourceView } = await buildBothPlanes(memberlessConsumers)
    const relationLines        = (result: CommandResult): string[] => {
        return result.stdout.split("\n").filter((line) => /TS2741|TS2739|TS2420|^ {2}Property/.test(line))
    }

    for (const [ label, result ] of [ [ "emit", emit ], [ "source view", sourceView ] ] as const) {
        const output = commandOutput(result)

        t.ne(result.exitCode, 0, `${label}: the contract is not satisfied`)

        for (const [ line, name ] of [
            [ 49, "Item" ], [ 50, "AfterConst" ], [ 51, "Explicit" ], [ 41, "Item" ], [ 42, "Host" ], [ 34, "SelfRef" ]
        ] as const) {
            t.match(
                output,
                `source.ts(${line},`,
                `${label}: the error on line ${line} is reported`
            )
            t.match(
                output,
                new RegExp(`source\\.ts\\(${line},\\d+\\): error TS2741: Property 'describe' is missing in type '${name}' `),
                `${label}: line ${line} names '${name}'.\n${output}`
            )
        }

        t.match(output, "Property 'describe' is missing in type 'Impl' but required", `${label}: TS2420 names the class`)
        t.match(output, "Type 'Bad' is missing the following properties", `${label}: a diagnosed consumer names itself`)
        t.notMatch(output, "$base", `${label}: no generated base name leaks`)
        t.notMatch(output, /in type '.'|Type '.' is/, `${label}: no collapsed-position render leaks`)
    }

    t.isDeeply(relationLines(sourceView), relationLines(emit), "both planes print the same relation errors")
})
