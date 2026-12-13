import { readFile, readdir } from "node:fs/promises"
import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { commandOutput, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"
import type { TypeScriptFixtureSourceFile } from "./util.js"

// A PUBLISHED mixin that implements a plain interface. Before 0.0.20 the emitted instance
// interface extended every `implements` entry (`interface Named extends Labeled`), and the
// declaration reader took the first heritage name that is not a mixin for the required
// base — for a mixin without `extends`, the contract. Every consumer then failed in both
// modes with TS2693 (`'Named$requiredBase' only refers to a type`). The interface now
// extends the base and the mixins only, and the reader takes the base from the
// `RuntimeMixinClass<Base>` marker, so packages built by older versions read correctly too.

const tscBinary   = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")
const packageName = "contracts"

const library = trimIndent(`
    import { mixin } from "ts-mixin-class"

    export interface Labeled {
        id: string
    }

    export class Root {
        root: string = "root"
    }

    @mixin()
    export class Named implements Labeled {
        id: string = "named"

        hello(): string {
            return "hi " + this.id
        }
    }

    @mixin()
    export class Rooted extends Root implements Labeled {
        id: string = "rooted"
    }
`)

const consumer = trimIndent(`
    import { Named, Root, Rooted, type Labeled } from "${packageName}/lib"

    class Item implements Named {}

    class Holder extends Root implements Rooted {}

    const asLabeled: Labeled = new Item()

    console.log([ new Item().hello(), asLabeled.id, new Holder().root, new Holder().id ].join(" "))
`)

// Builds the library through the transformer and re-roots its `dist` under
// `node_modules/<packageName>/`, so the consumer reads generated `.d.ts` only.
async function buildPackage(t: Test): Promise<TypeScriptFixtureSourceFile[]> {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { declaration: true },
        sourceFiles            : [ { fileName: "lib.ts", text: library } ]
    })

    try {
        const build = await runCommand("node", [ tscBinary, "-p", fixture.tsconfigFile ], fixture.directory)

        t.isStrict(build.exitCode, 0, `The package compiles:\n${commandOutput(build)}`)

        const distDirectory = path.join(fixture.directory, "dist")
        const names         = await readdir(distDirectory)

        return [
            {
                fileName : `node_modules/${packageName}/package.json`,
                text     : JSON.stringify({
                    name    : packageName,
                    version : "0.0.0",
                    type    : "module",
                    exports : { "./lib": { types: "./lib.d.ts", default: "./lib.js" } }
                })
            },
            ...await Promise.all(names.map(async (name) => ({
                fileName : `node_modules/${packageName}/${name}`,
                text     : await readFile(path.join(distDirectory, name), "utf8")
            })))
        ]
    } finally {
        await fixture.dispose()
    }
}

async function consume(t: Test, packageFiles: TypeScriptFixtureSourceFile[], label: string): Promise<void> {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : false,
        extraFiles             : packageFiles,
        sourceFiles            : [ { fileName: "consumer.ts", text: consumer } ]
    })

    try {
        const sourceView = await runCommand("node", [ tscBinary, "--noEmit", "-p", fixture.tsconfigFile ], fixture.directory)

        t.isStrict(sourceView.exitCode, 0, `${label}: source view accepts the consumer\n${commandOutput(sourceView)}`)

        const emit = await runCommand("node", [ tscBinary, "-p", fixture.tsconfigFile ], fixture.directory)

        t.isStrict(emit.exitCode, 0, `${label}: emit accepts the consumer\n${commandOutput(emit)}`)

        const run = await runCommand("node", [ path.join(fixture.directory, "dist", "consumer.js") ], fixture.directory)

        t.isStrict(run.stdout.trim(), "hi named named root rooted", `${label}: the consumer runs\n${commandOutput(run)}`)
    } finally {
        await fixture.dispose()
    }
}

function declarationFile(packageFiles: TypeScriptFixtureSourceFile[]): TypeScriptFixtureSourceFile {
    const file = packageFiles.find((candidate) => candidate.fileName.endsWith("/lib.d.ts"))

    if (file === undefined) {
        throw new Error("The package publishes no lib.d.ts")
    }

    return file
}

it("a published mixin that implements an interface can be consumed, including from an older emit", async (t: Test) => {
    const packageFiles = await buildPackage(t)
    const published    = declarationFile(packageFiles).text

    t.match(published, /export interface Named \{/, "the instance interface does not extend the contract")
    t.match(published, /export interface Rooted extends Root \{/, "it extends the required base only")

    await consume(t, packageFiles, "current emit")

    // The published shape of 0.0.19 and earlier: the contract rides in the interface heritage.
    const olderText = published
        .replace("export interface Named {", "export interface Named extends Labeled {")
        .replace("export interface Rooted extends Root {", "export interface Rooted extends Root, Labeled {")

    t.isNot(olderText, published, "the older heritage shape is reproduced")

    await consume(
        t,
        packageFiles.map((file) => file.fileName.endsWith("/lib.d.ts") ? { ...file, text: olderText } : file),
        "older emit"
    )
})
