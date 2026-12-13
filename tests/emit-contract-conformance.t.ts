import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { commandOutput, createTypeScriptFixture, packageRoot, runCommand } from "./util.js"
import type { CommandResult, TypeScriptFixture } from "./util.js"

// A `@mixin` class that `implements` a contract but is *missing* a required member must
// be flagged by `tsc` (emit), not only by `tsc --noEmit` / the IDE (source view).
//
// The emit path lowers the mixin to a value cast `const X = defineMixinClass(...) as
// unknown as <type>`. The `as unknown as` double-cast erases the structural check
// between the runtime mixin body and the `implements` contract, and the generated
// `interface X extends Contract` *inherits* the contract's members instead of checking
// the class against them — so `tsc` stayed green while the IDE reported the violation
// (the documented "coverage gap"). The fix puts the mixin's `implements` clause on the
// factory's inner runtime class (`class __X$class extends base implements Contract {…}`),
// which is type-only (erased in JS) but makes the checker verify the real body. It works
// uniformly for generic and non-generic mixins, and lands the same TS2420 the IDE does,
// on the same source line.

async function runBoth(text: string): Promise<{ emit: CommandResult, ide: CommandResult, fixture: TypeScriptFixture }> {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : true,
        sourceFiles            : [ { fileName: "source.ts", text } ]
    })
    const tsc     = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

    const emit = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile ], fixture.directory)
    const ide  = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, "--noEmit" ], fixture.directory)

    return { emit, ide, fixture }
}

// The source line of any diagnostic whose (possibly multi-line) message names the missing
// contract member. The member name lands on an indented continuation line (`Property
// 'greet' is missing…`), so the whole diagnostic block is captured.
function missingMemberDiagnosticLine(result: CommandResult, member: string): number | undefined {
    const output = commandOutput(result)

    for (const match of output.matchAll(/source\.ts\((\d+),\d+\): error TS\d+:[^\n]*(?:\n\s+[^\n]*)*/g)) {
        if (match[0].includes(`'${member}'`)) {
            return Number(match[1])
        }
    }

    return undefined
}

const nonGenericMissing = `import { mixin } from "ts-mixin-class"

export interface Greeter {
    greet(): string
}

@mixin()
export class GreeterMixin implements Greeter {
    name: string = "world"
}
`

const genericMissing = `import { mixin } from "ts-mixin-class"

export interface Container<T> {
    get(): T
    describe(): string
}

@mixin()
export class Box<T> implements Container<T> {
    item!: T
    get(): T { return this.item }
}
`

const genericSatisfied = `import { mixin } from "ts-mixin-class"

export interface Container<T> {
    get(): T
    describe(): string
}

@mixin()
export class Box<T> implements Container<T> {
    item!: T
    get(): T { return this.item }
    describe(): string { return "box" }
}
`

it("emit (tsc) flags a non-generic mixin that does not satisfy its implements contract", async (t: Test) => {
    const classLine              = nonGenericMissing.split("\n").findIndex((line) => line.includes("class GreeterMixin")) + 1
    const { emit, ide, fixture } = await runBoth(nonGenericMissing)

    try {
        t.equal(
            missingMemberDiagnosticLine(ide, "greet"),
            classLine,
            `source-view (--noEmit) should flag the missing 'greet' member on line ${classLine}\n${commandOutput(ide)}`
        )
        t.equal(
            missingMemberDiagnosticLine(emit, "greet"),
            classLine,
            `emit (tsc) should also flag the missing 'greet' member on line ${classLine}, not stay silent\n${commandOutput(emit)}`
        )
        // The check runs on the factory's runtime class; the message names the mixin.
        t.match(commandOutput(emit), "Class 'GreeterMixin' incorrectly implements interface 'Greeter'", "emit names the mixin")
        t.notMatch(commandOutput(emit), "__GreeterMixin$class", "the generated class name stays out of the message")
    } finally {
        await fixture.dispose()
    }
})

it("emit (tsc) flags a GENERIC mixin that does not satisfy its implements contract", async (t: Test) => {
    const classLine              = genericMissing.split("\n").findIndex((line) => line.includes("class Box")) + 1
    const { emit, ide, fixture } = await runBoth(genericMissing)

    try {
        t.equal(
            missingMemberDiagnosticLine(ide, "describe"),
            classLine,
            `source-view (--noEmit) should flag the missing 'describe' member on line ${classLine}\n${commandOutput(ide)}`
        )
        t.equal(
            missingMemberDiagnosticLine(emit, "describe"),
            classLine,
            `emit (tsc) should also flag the missing 'describe' member on line ${classLine} for a generic mixin, ` +
                `not stay silent\n${commandOutput(emit)}`
        )
    } finally {
        await fixture.dispose()
    }
})

it("emit (tsc) does NOT flag a mixin that does satisfy its implements contract", async (t: Test) => {
    const { emit, fixture } = await runBoth(genericSatisfied)

    try {
        t.notMatch(
            commandOutput(emit),
            /error TS/,
            `emit (tsc) should be clean for a mixin that satisfies its contract (no false positive)\n${commandOutput(emit)}`
        )
    } finally {
        await fixture.dispose()
    }
})

// The contract is a CHECK, never a source of members — as on any class. Emit used to
// extend the contract in the generated `interface X`, so the instance type carried members
// the body never declared: optional contract members typechecked in `tsc` and failed in
// the editor (valid code), and a missing required member was reported only on the mixin,
// never where an instance is used as the contract.
function diagnosticLines(result: CommandResult): string[] {
    return [ ...commandOutput(result).matchAll(/source\.ts\((\d+),(\d+)\): error (TS\d+)/g) ]
        .map((match) => `${match[1]}:${match[2]} ${match[3]}`)
}

const optionalContract = `import { mixin } from "ts-mixin-class"

export interface Labeled {
    id: string
    label?: string
    format?(): string
}

@mixin()
export class Named implements Labeled {
    id: string = "n"
}

export class Item implements Named {}

export const asLabeled: Labeled = new Item()
export const label: string | undefined = new Item().label
export const formatted: string | undefined = new Item().format?.()
`

it("a contract's optional members do not become members of the mixin in either mode", async (t: Test) => {
    const lines                  = optionalContract.split("\n")
    const labelLine              = lines.findIndex((line) => line.includes("new Item().label")) + 1
    const formatLine             = lines.findIndex((line) => line.includes("new Item().format")) + 1
    const { emit, ide, fixture } = await runBoth(optionalContract)

    try {
        t.equal(
            diagnosticLines(ide).map((line) => line.split(":")[0]),
            [ String(labelLine), String(formatLine) ],
            `source view rejects the undeclared optional members, like plain TypeScript\n${commandOutput(ide)}`
        )
        t.equal(diagnosticLines(emit), diagnosticLines(ide), `emit reports exactly the same\n${commandOutput(emit)}`)
    } finally {
        await fixture.dispose()
    }
})

const missingAtUseSite = `import { mixin } from "ts-mixin-class"

export interface Describable {
    describe(): string
}

@mixin()
export class Named implements Describable {
    id: string = "n"
}

export class Item implements Named {}

export const asDescribable: Describable = new Item()
export const text: string = new Item().describe()
`

it("emit reports a missing contract member where the instance is used, like source view", async (t: Test) => {
    const { emit, ide, fixture } = await runBoth(missingAtUseSite)

    try {
        t.equal(diagnosticLines(ide).length, 3, `source view: the mixin and both use sites\n${commandOutput(ide)}`)
        t.equal(diagnosticLines(emit), diagnosticLines(ide), `emit reports the same lines and codes\n${commandOutput(emit)}`)
    } finally {
        await fixture.dispose()
    }
})
