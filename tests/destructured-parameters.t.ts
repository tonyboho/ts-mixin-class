import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { commandOutput, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"

// DESTRUCTURED parameters of mixin members. The member's parameters are copied into signatures
// without a body (the generated interface, the declared statics, the factory's return annotation),
// where an initializer inside a pattern is TS2371 and a renaming nothing refers to is TS2842.
// The copies must be legal there while the member itself stays exactly as written.

const tsc = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

const modes: Record<string, Record<string, unknown>> = {
    "emit"                   : { declaration: true },
    "emit, no declaration"   : { declaration: false },
    "isolatedDeclarations"   : { declaration: true, isolatedDeclarations: true },
    "source view (--noEmit)" : { noEmit: true }
}

// The error lines of every mode, by mode name.
async function diagnostics(text: string): Promise<Record<string, string[]>> {
    return Object.fromEntries(await Promise.all(Object.entries(modes).map(async ([ mode, compilerOptions ]) => {
        const fixture = await createTypeScriptFixture({
            experimentalDecorators : false,
            compilerOptions,
            sourceFiles            : [ { fileName: "source.ts", text: trimIndent(text) } ]
        })

        try {
            const result = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile ], fixture.directory)

            return [ mode, commandOutput(result).split("\n").filter((line) => line.includes("error TS")) ] as const
        } finally {
            await fixture.dispose()
        }
    })))
}

async function assertCompiles(t: Test, text: string): Promise<void> {
    for (const [ mode, errors ] of Object.entries(await diagnostics(text))) {
        t.isDeeply(errors, [], `${mode}: no errors`)
    }
}

const members = (modifier: string) => `
    ${modifier} renamed({ a: x }: P): number { return x }
    ${modifier} sameName({ a: a }: P): number { return a }
    ${modifier} defaulted({ a, b = 1 }: P): number { return a + b }
    ${modifier} renamedDefault({ a: x, b: y = 1 }: P): number { return x + y }
    ${modifier} array([ a = 1, , b = 2 ]: number[]): number { return a + b }
    ${modifier} rest({ a: x, ...others }: P): number { return x + (others.b ?? 0) }
    ${modifier} plainForms({ a, b }: P, [ c ]: number[], { o: { a: _ } = { a: 1 } }: P): number { return a + (b ?? c) }
    ${modifier} nested({ o: { a: x, c = 3 } = { a: 1 } }: P): number { return x + c }
    ${modifier} nestedInArray([ { a: x } = { a: 1 }, z ]: [ P?, number? ]): number { return x + (z ?? 0) }
    ${modifier} wholeDefault({ a: x, b = 1 }: P = { a: 1 }): number { return x + b }
    ${modifier} variadic(...[ x = 1, y = 2 ]: number[]): number { return x + y }
    ${modifier} set value({ a: x, b = 1 }: P) { void [ x, b ] }
`

// Keys that have no shorthand form, or whose shorthand would clash with another name.
const awkwardMembers = (modifier: string) => `
    ${modifier} quoted({ "a-b": x = 0 }: P): number { return x }
    ${modifier} computed({ [key]: x, 0: y }: P & number[]): number { return x + y }
    ${modifier} reserved({ default: x = 0 }: P): number { return x }
    ${modifier} twice({ a: x }: P, { a: y }: P): number { return x + y }
    ${modifier} takenByParameter({ a: x }: P, a: number): number { return x + a }
    ${modifier} takenPlainName({ "a-b": x = 0 }: P, arg0: number): number { return x + arg0 }
    ${modifier} swapped({ a: b = 1, b: a = 2 }: P): number { return a + b }
`

const prelude = `
    import { mixin } from "ts-mixin-class"

    export type P = {
        a: number, b?: number, "a-b"?: number, default?: number, o?: { a: number, c?: number }
    }
    const key = "a"
`

it("every destructured parameter form compiles on instance members and setters", async (t: Test) => {
    await assertCompiles(t, `
        ${prelude}
        @mixin()
        export class Exported { ${members("")} ${awkwardMembers("")} }

        @mixin()
        class Local { ${members("")} }

        export class Consumer implements Exported {}
        void [ Local, new Consumer().renamed({ a: 1 }) ]
    `)
})

it("every destructured parameter form compiles on static members and setters", async (t: Test) => {
    await assertCompiles(t, `
        ${prelude}
        @mixin()
        export class Exported { ${members("static")} ${awkwardMembers("static")} }

        @mixin()
        class Local { ${members("static")} }

        export class Consumer implements Exported {}
        void [ Local, Consumer.renamed({ a: 1 }) ]
    `)
})

it("a mixin's own constructor may destructure its parameters", async (t: Test) => {
    await assertCompiles(t, `
        ${prelude}
        @mixin()
        export class Constructed {
            total: number
            constructor({ a: x, b = 1 }: P = { a: 1 }) { this.total = x + b }
        }
    `)
})

it("a \`typeof\` in the signature keeps the meaning it has in the member", async (t: Test) => {
    const signatures = (modifier: string) => `
        ${modifier} binding({ a: x, b: y }: P, z: typeof x): typeof x { return x + z + (y ?? 0) }
        ${modifier} outer({ a: x }: P, y: typeof a): string { return y + x }
        ${modifier} rest({ a: x, ...others }: P, y: typeof others): number { return x + (y.b ?? 0) }
    `
    const errors = await diagnostics(`
        ${prelude}
        const a = "outer"

        @mixin()
        export class Queries { ${signatures("")} }

        @mixin()
        export class StaticQueries { ${signatures("static")} }

        class Consumer implements Queries, StaticQueries {}

        for (const target of [ new Consumer() ]) {
            target.binding({ a: 1 }, 2)
            target.outer({ a: 1 }, "outer")
            target.rest({ a: 1 }, { b: 1 })
            target.binding({ a: 1 }, "2")
            target.outer({ a: 1 }, "other")
        }
        Consumer.binding({ a: 1 }, 2)
        Consumer.outer({ a: 1 }, "outer")
        Consumer.rest({ a: 1 }, { b: 1 })
        Consumer.binding({ a: 1 }, "2")
        Consumer.outer({ a: 1 }, "other")
    `)

    for (const [ mode, lines ] of Object.entries(errors)) {
        t.is(lines.length, 4, `${mode}: exactly the four wrong arguments\n${lines.join("\n")}`)
        t.is(lines.filter((line) => line.includes("TS2345")).length, 4, `${mode}: argument errors`)
        t.isDeeply(lines, errors["emit"], `${mode}: the same errors as emit`)
    }
})

it("a default before a required parameter accepts undefined and stays an argument", async (t: Test) => {
    const signatures = (modifier: string) => `
        ${modifier} plain(p: P = { a: 1 }, q: number): number { return p.a + q }
        ${modifier} pattern({ a: x }: P = { a: 1 }, q: number): number { return x + q }
        ${modifier} queried({ a: x }: P = { a: 1 }, q: typeof x): number { return x + q }
    `

    await assertCompiles(t, `
        ${prelude}
        @mixin()
        export class Defaults { ${signatures("")} }

        @mixin()
        export class StaticDefaults { ${signatures("static")} }

        class Consumer implements Defaults, StaticDefaults {}

        new Consumer().plain(undefined, 1)
        new Consumer().pattern(undefined, 1)
        Consumer.plain(undefined, 1)
        Consumer.pattern(undefined, 1)
        // @ts-expect-error the second argument is required
        new Consumer().pattern({ a: 1 })
        // @ts-expect-error the second argument is required
        Consumer.pattern({ a: 1 })
    `)
})

it("a wrong pattern the user wrote is still reported, once, where it is", async (t: Test) => {
    const errors = await diagnostics(`
        ${prelude}
        @mixin()
        export class Broken {
            missing({ nope: x = 1 }: P): number { return x }

            overloaded({ a: number }: P): number
            overloaded(p: P): number { return p.a }
        }
    `)

    for (const [ mode, lines ] of Object.entries(errors)) {
        t.is(lines.length, 2, `${mode}: two errors\n${lines.join("\n")}`)
        t.match(lines[0], "TS2339", `${mode}: the unknown property`)
        t.match(lines[1], "TS2842", `${mode}: a renaming in a body-less overload, as in any class`)
        t.isDeeply(lines, errors["emit"], `${mode}: the same errors as emit`)
    }
})
