import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { assertSuccessfulCommand, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"

it("published construction classes share the same constructor brand", async (t: Test) => {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { declaration: true, emitDeclarationOnly: true },
        sourceFiles            : [ {
            fileName : "models.ts",
            text     : trimIndent(`
                import { Base } from "ts-mixin-class/base"

                export class Entity extends Base {
                    public id!: string
                }

                export class Task extends Entity {}
            `)
        } ],
        extraFiles : [ {
            fileName : "check.ts",
            text     : trimIndent(`
                import { Entity, Task } from "./dist/models.js"

                type EntityArg = ConstructorParameters<typeof Entity>[0]
                type TaskArg = ConstructorParameters<typeof Task>[0]

                type Assert<T extends true> = T
                type Forward = Assert<[TaskArg] extends [EntityArg] ? true : false>
                type Reverse = Assert<[EntityArg] extends [TaskArg] ? true : false>

                Task.new({ id: "a" })

                // @ts-expect-error the factory requires a config with id
                Task.new()
            `)
        } ]
    })
    const tsc     = path.join(packageRoot, "node_modules", "typescript", "bin", "tsc")

    try {
        const emit = await runCommand("node", [ tsc, "-p", fixture.tsconfigFile ], fixture.directory)

        assertSuccessfulCommand(t, emit, "emit the model declarations")

        if (emit.exitCode === 0) {
            const check = await runCommand(
                "node",
                [ tsc, "--ignoreConfig", "--noEmit", "--strict", "--module", "NodeNext", "--moduleResolution", "NodeNext", "check.ts" ],
                fixture.directory
            )

            assertSuccessfulCommand(t, check, "check constructor brand compatibility and factory calls from the declarations")
        }
    } finally {
        await fixture.dispose()
    }
})
