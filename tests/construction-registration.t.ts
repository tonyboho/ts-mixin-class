import { writeFile } from "node:fs/promises"
import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { assertResponseBody, openTsServerSession, positionToLineOffset } from "./tsserver-util.js"
import { assertSuccessfulCommand, createTypeScriptFixture, packageRoot, requiredFixtureSourceFile, runCommand, trimIndent } from "./util.js"

const nameField = "    public name: string = ''\n"
const models    = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    @mixin()
    export class Atom extends Base {
        static graph: boolean = false
        public name: string = ''
    }

    @mixin()
    export class Box<V> implements Atom {
        public value!: V | undefined
    }
`)

const registration = trimIndent(`
    import type { ConstructorWithoutFactory } from "ts-mixin-class"

    function register<C extends ConstructorWithoutFactory<typeof Atom>>(ctor: C): C {
        // @ts-expect-error registration cannot assume a callable factory
        type Factory = C["new"]
        return class extends ctor { static graph = true }
    }

    const RegisteredBox = register(Box)
    export const registered: typeof Box = RegisteredBox
    export const box: Box<number> = RegisteredBox.new<number>({ value: 1 })
    // @ts-expect-error registration preserves the generic return type
    const wrong: Box<string> = RegisteredBox.new<number>({ value: 1 })

    Atom.new()
    Atom.new({})
    // @ts-expect-error Atom rejects unknown config keys
    Atom.new({ extra: 1 })
    // @ts-expect-error Box requires its config argument
    RegisteredBox.new<number>()
    // @ts-expect-error Box requires value even when its type permits undefined
    RegisteredBox.new<number>({})
    // @ts-expect-error registration preserves the construction brand
    new RegisteredBox<number>()
`)

type ServerDiagnostic = { code: number, start: { line: number, offset: number }, text: string }

it("registers a constructor with a required factory config after its base loses its last key", async (t: Test) => {
    const sourceImport = 'import { Atom, Box } from "./models.js"'
    const consumer     = `${sourceImport}\n\n${registration}`
    const unsafe       = trimIndent(`
        function registerFactory<C extends typeof Atom>(ctor: C): C {
            ctor.new()
            return ctor
        }

        declare function field(ctor?: typeof Atom): void
        registerFactory(Box)
        field(Box)
        class Metadata { atomClass: typeof Atom = Box }
    `)
    const hint         = "A value of type 'typeof Atom' allows .new() without arguments, but Box.new() requires a config with key 'value'."
    const editorText   = `${consumer}\n\n${unsafe}`
    const published    = `${sourceImport.replace("./models.js", "./dist/models.js")}\n\n${registration}`
    const fixture      = await createTypeScriptFixture({
        experimentalDecorators : true,
        compilerOptions        : { declaration: true, module: "NodeNext", moduleResolution: "NodeNext" },
        transformerOptions     : { fillMissedInitializersWith: "undefined" },
        sourceFiles            : [
            { fileName: "models.ts", text: models },
            { fileName: "registration.ts", text: consumer }
        ],
        extraFiles : [
            { fileName: "published.ts", text: published },
            { fileName: "published-plain.ts", text: published.replace("return class extends ctor { static graph = true }", "return ctor") },
            {
                fileName : "tsconfig.published.json",
                text     : JSON.stringify({ extends: "./tsconfig.json", files: [ "published.ts" ] })
            }
        ]
    })
    const tsc          = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")
    const modelFile    = requiredFixtureSourceFile(fixture.sourceFiles, "models.ts")
    const consumerFile = requiredFixtureSourceFile(fixture.sourceFiles, "registration.ts")
    const session      = openTsServerSession(fixture.directory)

    try {
        await session.open(modelFile, models)
        await session.open(consumerFile, editorText)

        const diagnose = async (file: string): Promise<ServerDiagnostic[]> => {
            const syntax = await session.request("syntacticDiagnosticsSync", { file })

            t.equal(assertResponseBody(t, syntax), [], `syntactic diagnostics for ${path.basename(file)}`)

            return assertResponseBody(t, await session.request("semanticDiagnosticsSync", { file }))
        }
        const position = models.indexOf(nameField)
        const start    = positionToLineOffset(models, position)
        const end      = positionToLineOffset(models, position + nameField.length)
        const update   = async (changeEnd: typeof end, newText: string): Promise<void> => {
            const result = await session.request("updateOpen", {
                changedFiles : [ { fileName: modelFile, textChanges: [ { start, end: changeEnd, newText } ] } ]
            })

            t.true(result.success, "the server applied the model edit")
        }

        t.equal(await diagnose(modelFile), [], "model with name")
        t.equal(await diagnose(consumerFile), [], "registration with name")

        await update(end, "")

        t.equal(await diagnose(modelFile), [], "model without name")

        const incompatible = [
            { code: 2345, start: positionToLineOffset(editorText, editorText.lastIndexOf("registerFactory(Box)") + "registerFactory(".length) },
            { code: 2345, start: positionToLineOffset(editorText, editorText.lastIndexOf("field(Box)") + "field(".length) },
            { code: 2322, start: positionToLineOffset(editorText, editorText.lastIndexOf("atomClass: typeof Atom")) }
        ]
        const diagnostics  = await diagnose(consumerFile)

        t.equal(diagnostics.map(({ code, start }) => ({ code, start })), incompatible, "only the full factory constraints fail")

        for (const diagnostic of diagnostics) {
            t.match(diagnostic.text, /Types of property '["']?new["']?' are incompatible/)
            t.match(diagnostic.text, "<V>(props: BoxConfig<V>) => Box<V>")
            t.match(diagnostic.text, hint)
        }

        await update(start, nameField)

        t.equal(await diagnose(modelFile), [], "model after restore")
        t.equal(await diagnose(consumerFile), [], "registration after restore in the same session")

        await writeFile(modelFile, models.replace(nameField, ""))

        for (const args of [ [ "--noEmit" ], [] ]) {
            const result = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, ...args ], fixture.directory)

            assertSuccessfulCommand(t, result, args.length === 0 ? "emit JS and declarations" : "tsc --noEmit")
        }

        const declarationSubclass = await runCommand("node", [ tsc, "-p", "tsconfig.published.json", "--noEmit" ], fixture.directory)

        assertSuccessfulCommand(t, declarationSubclass, "register a subclass of the published model")

        const plainDeclarationConsumer = await runCommand(
            "node",
            [ tsc, "--ignoreConfig", "--noEmit", "--strict", "--module", "NodeNext", "published-plain.ts" ],
            fixture.directory
        )

        assertSuccessfulCommand(t, plainDeclarationConsumer, "use the factory types in a plain declaration consumer")

        const otherFactory = trimIndent(`
            import { mixin, Base } from "ts-mixin-class"

            @mixin()
            class Named extends Base { public label?: string }
            const named: typeof Named = Box

            class Plain {
                static new(props?: Partial<Record<PropertyKey, never>>): Plain { return new Plain() }
            }

            const plain: typeof Plain = Box
        `)

        await writeFile(consumerFile, `${editorText}\n\n${otherFactory}`)

        for (const args of [ [ "--noEmit" ], [] ]) {
            const result = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile, "--pretty", "false", ...args ], fixture.directory)

            t.notEqual(result.exitCode, 0, "incompatible factories still fail")
            t.equal(Array.from(result.stdout.matchAll(/error TS(2322|2345):/g)).length, 5, result.stdout)
            t.equal(result.stdout.split(hint).length - 1, 3, "registration and metadata explain the required key")
            t.notMatch(result.stdout, "typeof Named' allows .new()", "a nonempty config keeps its own diagnostic")
            t.notMatch(result.stdout, "typeof Plain' allows .new()", "a user-defined factory keeps its own diagnostic")
        }
    } finally {
        await session.close()
        await fixture.dispose()
    }
})
