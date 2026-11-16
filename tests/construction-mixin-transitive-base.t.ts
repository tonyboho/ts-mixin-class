import { readFile } from "node:fs/promises"
import path from "node:path"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { buildConstructionSource, readConstructionConfigDts } from "./construction-build-util.js"
import { commandOutput, createTypeScriptFixture, packageRoot, runCommand, trimIndent } from "./util.js"

// §7.32: a `@mixin` that reaches the package `Base` ONLY through a consumed mixin
// (`@mixin() class B implements A`, `A extends Base`) is construction-enabled exactly like a
// plain consumer of `A` — "directly or transitively, via a consumed mixin". The mixin path
// gated construction on the mixin's OWN `extends` clause alone, so such a mixin generated no
// `.new` of its own: `B.new` resolved to the consumed mixin's factory (its config, its instance
// type, no type arguments for a generic mixin). Typing only — the runtime was always correct.

const transitiveConstructionMixins = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    @mixin()
    class A extends Base {
        public a: string = ""
    }

    // Reaches \`Base\` only through \`A\`.
    @mixin()
    class B implements A {
        public b: string = ""
    }

    // A plain consumer of the same mixin, for contrast.
    class D implements A {
        public d: string = ""
    }

    const d = D.new({ a: "a", d: "d" })
    const dd: string = d.d

    const b = B.new({ a: "a", b: "b" })
    const typedB: B = b
    const bb: string = b.b
    const ba: string = b.a
    const bConfig: BConfig = { a: "x", b: "y" }

    // The generic form: its \`.new\` carries the mixin's own type parameter.
    @mixin()
    class C<V> implements A {
        public c: V | null = null
    }

    const c = C.new<number>({ a: "a", c: 1 })
    const cc: number | null = c.c
    const inferredC = C.new({ c: "text" })
    const inferredCc: string | null = inferredC.c
    const cConfig: CConfig<boolean> = { c: true }

    // A chain of three: E -> C<V> -> A -> Base.
    @mixin()
    class E<V> implements C<V> {
        public e!: V
    }

    const e = E.new<Date>({ a: "a", c: new Date(0), e: new Date(0) })
    const ee: Date = e.e
    const ec: Date | null = e.c
    const ea: string = e.a

    // The explicit form keeps working.
    @mixin()
    class X extends Base implements A {
        public x: string = ""
    }

    const x = X.new({ a: "a", x: "x" })
    const xx: string = x.x

    // A consumer of the transitive mixin accumulates the whole chain.
    class F implements B {
        public f: string = ""
    }

    const f = F.new({ a: "a", b: "b", f: "f" })
    const fb: string = f.b

    function typeOnlyChecks(): void {
        // @ts-expect-error an unknown config key is rejected
        B.new({ a: "a", nope: 1 })

        // @ts-expect-error direct new is banned — construction goes through .new
        new B()

        // @ts-expect-error the config key is typed by the explicit type argument
        C.new<number>({ c: "text" })

        // @ts-expect-error the chain's required key is enforced
        E.new<Date>({ a: "a" })

        // @ts-expect-error direct new is banned on the generic form too
        new C<number>()
    }

    void typeOnlyChecks
    void [ dd, typedB, bb, ba, bConfig, cc, inferredCc, cConfig, ee, ec, ea, xx, fb ]
`)

it("a mixin reaching Base only through a consumed mixin gets its own typed .new (emit)", async (t: Test) => {
    const result = await buildConstructionSource(transitiveConstructionMixins)

    t.equal(
        result.exitCode,
        0,
        `non-generic, generic, chain-of-three and explicit forms all typecheck.\n${commandOutput(result)}`
    )
})

it("a mixin reaching Base only through a consumed mixin gets its own typed .new (source view)", async (t: Test) => {
    const result = await buildConstructionSource(transitiveConstructionMixins, { noEmit: true })

    t.equal(result.exitCode, 0, `the source-view plane agrees.\n${commandOutput(result)}`)
})

it("the transitive construction mixin publishes its own config alias", async (t: Test) => {
    const dts = await readConstructionConfigDts(trimIndent(`
        import { mixin } from "ts-mixin-class"
        import { Base } from "ts-mixin-class/base"

        @mixin()
        export class A extends Base {
            public a: string = ""
        }

        @mixin()
        export class B implements A {
            public b: string = ""
        }

        @mixin()
        export class C<V> implements A {
            public c: V | null = null
        }
    `))

    t.match(dts, "export type BConfig", `the non-generic mixin exports its alias.\n${dts}`)
    t.match(dts, "export type CConfig<V>", `the generic mixin's alias carries its type parameter.\n${dts}`)
})

// A user construction CLASS as the consumed mixin's required base: the transitive mixin's
// config accumulates that class's keys (required `!` included), like a consumer's.
const transitiveUserBase = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    class Model extends Base {
        public id!: string = ""
    }

    @mixin()
    class Tagged extends Model {
        public tag: string = ""
    }

    @mixin()
    class Audited implements Tagged {
        public author: string = ""
    }

    const audited = Audited.new({ id: "1", tag: "t", author: "me" })
    const auditedId: string = audited.id
    const auditedAuthor: string = audited.author

    function typeOnlyChecks(): void {
        // @ts-expect-error the base class's required key is enforced
        Audited.new({ author: "me" })
    }

    void typeOnlyChecks
    void [ auditedId, auditedAuthor ]
`)

it("a transitive mixin accumulates the config of a user construction base class (emit)", async (t: Test) => {
    const result = await buildConstructionSource(transitiveUserBase)

    t.equal(result.exitCode, 0, `the base class's required key reaches the mixin's .new.\n${commandOutput(result)}`)
})

it("a transitive mixin accumulates the config of a user construction base class (source view)", async (t: Test) => {
    const result = await buildConstructionSource(transitiveUserBase, { noEmit: true })

    t.equal(result.exitCode, 0, `the source-view plane agrees.\n${commandOutput(result)}`)
})

// Edges of the same gate, each with its plain-consumer twin where one exists: an EMPTY
// dependency under a REQUIRED own key (§7.25/§7.31), a GENERIC base threaded through the
// dependency's use site, the mixin's own constructor (manual construction stays possible,
// `.new` stays typed), and a user-owned `static new` (§7.19 — it suppresses the generated one).
const transitiveEdges = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    @mixin()
    class Marker extends Base {
        mark(): string {
            return "m"
        }
    }

    @mixin()
    class Keyed implements Marker {
        public key!: string = ""
    }

    class KeyedConsumer implements Marker {
        public key!: string = ""
    }

    const keyed = Keyed.new({ key: "k" })
    const keyedKey: string = keyed.key
    const keyedConsumer = KeyedConsumer.new({ key: "k" })

    @mixin()
    class Bare implements Marker {
        bare(): string {
            return "b"
        }
    }

    const bare = Bare.new()
    const bareTyped: Bare = bare

    class Model<T> extends Base {
        public item!: T
    }

    @mixin()
    class Stored<T> extends Model<T> {
        public label: string = ""
    }

    @mixin()
    class Versioned<V> implements Stored<V> {
        public version: number = 0
    }

    class VersionedConsumer<V> implements Stored<V> {
        public version: number = 0
    }

    const versioned = Versioned.new<Date>({ item: new Date(0), version: 2 })
    const versionedItem: Date = versioned.item
    const versionedConsumer = VersionedConsumer.new<Date>({ item: new Date(0), version: 2 })
    const versionedConsumerItem: Date = versionedConsumer.item

    @mixin()
    class Counted implements Marker {
        public count: number = 0

        constructor() {
            this.count = 1
        }
    }

    const counted = Counted.new({ count: 5 })
    const countedCount: number = counted.count

    @mixin()
    class Custom implements Marker {
        public title: string = ""

        static new(title: string): Custom {
            return super.new({ title }) as Custom
        }
    }

    const custom = Custom.new("spec")
    const customTitle: string = custom.title

    // The EXPLICIT form of the same factory: was an emit-only TS2417 (the dependency's typed
    // \`new\` constrained the user's signature) while source view and the consumer twin passed.
    @mixin()
    class CustomExplicit extends Base implements Marker {
        public title: string = ""

        static new(title: string): CustomExplicit {
            return super.new({ title }) as CustomExplicit
        }
    }

    class CustomConsumer implements Marker {
        public title: string = ""

        static new(title: string): CustomConsumer {
            return super.new({ title }) as CustomConsumer
        }
    }

    const customExplicit = CustomExplicit.new("spec")
    const customConsumer = CustomConsumer.new("spec")

    void [ customExplicit, customConsumer ]

    function typeOnlyChecks(): void {
        // @ts-expect-error the mixin's own required key is enforced
        Keyed.new()

        // @ts-expect-error the consumer twin enforces it too
        KeyedConsumer.new()

        // @ts-expect-error an empty config stays exact
        Bare.new({ nope: 1 })

        // @ts-expect-error the generic base's required key is enforced
        Versioned.new<Date>({ version: 2 })

        // @ts-expect-error the consumer twin enforces it too
        VersionedConsumer.new<Date>({ version: 2 })

        // @ts-expect-error the generic base's key is typed by the type argument
        Versioned.new<Date>({ item: 5 })
    }

    void typeOnlyChecks
    void [
        keyedKey, keyedConsumer, bareTyped, versionedItem, versionedConsumerItem,
        countedCount, customTitle
    ]
`)

it("transitive construction mixin edges: empty dependency, generic base, own constructor, own static new (emit)", async (t: Test) => {
    const result = await buildConstructionSource(transitiveEdges)

    t.equal(result.exitCode, 0, `every edge matches its plain-consumer twin.\n${commandOutput(result)}`)
})

it("transitive construction mixin edges: empty dependency, generic base, own constructor, own static new (source view)", async (t: Test) => {
    const result = await buildConstructionSource(transitiveEdges, { noEmit: true })

    t.equal(result.exitCode, 0, `the source-view plane agrees.\n${commandOutput(result)}`)
})

// The neighbours a construction class already has: `isolatedDeclarations` (the factory's
// explicit return annotation), a NESTED declaration scope, and the companion-name
// reservation (§7.13 — the transitive mixin now owns `<Name>Config` too).
const exportedTransitive = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    @mixin()
    export class A extends Base {
        public a: string = ""
    }

    @mixin()
    export class B implements A {
        public b: string = ""
    }

    @mixin()
    export class C<V> implements A {
        public c: V | null = null
    }

    @mixin()
    export class Custom implements A {
        public title: string = ""

        static new(title: string): Custom {
            return super.new({ title }) as Custom
        }
    }

    export const b: B = B.new({ a: "a", b: "b" })
    export const c: C<number> = C.new<number>({ c: 1 })
    export const custom: Custom = Custom.new("spec")
`)

it("a transitive construction mixin builds under isolatedDeclarations", async (t: Test) => {
    const result = await buildConstructionSource(exportedTransitive, { declaration: true, isolatedDeclarations: true })

    t.equal(result.exitCode, 0, `the exported factories and values need no inferred types.\n${commandOutput(result)}`)
})

const nestedTransitive = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    function scope(): string {
        @mixin()
        class Inner extends Base {
            public a: string = ""
        }

        @mixin()
        class Outer implements Inner {
            public b: string = ""
        }

        const outer = Outer.new({ a: "a", b: "b" })
        const config: OuterConfig = { b: "b" }

        // @ts-expect-error an unknown config key is rejected
        Outer.new({ nope: 1 })

        return outer.b + String(config.b)
    }

    void scope
`)

it("a transitive construction mixin declared in a nested scope constructs through .new (both planes)", async (t: Test) => {
    const emit       = await buildConstructionSource(nestedTransitive)
    const sourceView = await buildConstructionSource(nestedTransitive, { noEmit: true })

    t.equal(emit.exitCode, 0, `emit.\n${commandOutput(emit)}`)
    t.equal(sourceView.exitCode, 0, `source view.\n${commandOutput(sourceView)}`)
})

const reservedCompanion = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    @mixin()
    class A extends Base {
        public a: string = ""
    }

    type BConfig = { mine: true }

    @mixin()
    class B implements A {
        public b: string = ""
    }

    const mine: BConfig = { mine: true }

    void [ mine, B ]
`)

it("a transitive construction mixin reserves its config companion name (TS990015, both planes)", async (t: Test) => {
    const emit       = await buildConstructionSource(reservedCompanion)
    const sourceView = await buildConstructionSource(reservedCompanion, { noEmit: true })

    t.match(commandOutput(emit), "TS990015", "emit reports the reserved-name collision")
    t.match(commandOutput(sourceView), "TS990015", "source view reports it too")
})

// The `initialize` protocol member (§7.14): a transitive construction mixin applying two
// mixins that each override `initialize` with their own config must not hit TS2320, and may
// type its own override with its own alias.
const transitiveInitializeProtocol = trimIndent(`
    import { mixin } from "ts-mixin-class"
    import { Base } from "ts-mixin-class/base"

    @mixin()
    class P extends Base {
        public p!: string = ""

        override initialize(config: PConfig): void {
            super.initialize(config)
        }
    }

    @mixin()
    class Q extends Base {
        public q!: number = 0

        override initialize(config: QConfig): void {
            super.initialize(config)
        }
    }

    // No own \`extends\`, no own override: the protocol member mediates the merge.
    @mixin()
    class PQ implements P, Q {
        public own: boolean = false
    }

    // Its own override, typed with its own alias.
    @mixin()
    class PQStrict implements P, Q {
        public strict: boolean = false

        override initialize(config: PQStrictConfig): void {
            super.initialize(config)
            this.strict = config.p.length > 0
        }
    }

    const pq = PQ.new({ p: "p", q: 1 })
    const pqOwn: boolean = pq.own
    const strict = PQStrict.new({ p: "p", q: 1 })
    const strictFlag: boolean = strict.strict

    function typeOnlyChecks(): void {
        // @ts-expect-error both contributed required keys are enforced
        PQ.new({ p: "p" })
    }

    void typeOnlyChecks
    void [ pqOwn, strictFlag ]
`)

it("a transitive construction mixin mediates its dependencies' initialize overrides (emit)", async (t: Test) => {
    const result = await buildConstructionSource(transitiveInitializeProtocol)

    t.equal(result.exitCode, 0, `no TS2320 merge conflict, and the own override is typed.\n${commandOutput(result)}`)
})

it("a transitive construction mixin mediates its dependencies' initialize overrides (source view)", async (t: Test) => {
    const result = await buildConstructionSource(transitiveInitializeProtocol, { noEmit: true })

    t.equal(result.exitCode, 0, `the source-view plane agrees.\n${commandOutput(result)}`)
})

// Cross-file: the consumed mixin is imported; the transitive mixin's file never mentions `Base`.
const crossFileSources = [
    {
        fileName : "a.ts",
        text     : trimIndent(`
            import { mixin } from "ts-mixin-class"
            import { Base } from "ts-mixin-class/base"

            @mixin()
            export class A extends Base {
                public a: string = ""
            }
        `)
    },
    {
        fileName : "b.ts",
        text     : trimIndent(`
            import { mixin } from "ts-mixin-class"
            import { A } from "./a.js"

            @mixin()
            export class B implements A {
                public b: string = ""
            }

            @mixin()
            export class C<V> implements A {
                public c: V | null = null
            }
        `)
    },
    // A user construction CLASS as the imported dependency's required base: the transitive
    // mixin's file imports neither the class nor \`Base\` — the base is analysed, never
    // imported (an unused generated import would fail the build under \`noUnusedLocals\`).
    // The dependency's module RE-EXPORTS its base: an imported mixin's required base is
    // resolved through the mixin's own module, for consumers and mixins alike (a base
    // reachable only from a third module is a known gap of both — see TODO.md).
    {
        fileName : "model.ts",
        text     : trimIndent(`
            import { Base } from "ts-mixin-class/base"

            export class Model extends Base {
                public id!: string = ""
            }
        `)
    },
    {
        fileName : "tagged.ts",
        text     : trimIndent(`
            import { mixin } from "ts-mixin-class"
            import { Model } from "./model.js"

            export { Model } from "./model.js"

            @mixin()
            export class Tagged extends Model {
                public tag: string = ""
            }
        `)
    },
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
            import { B, C } from "./b.js"
            import type { BConfig } from "./b.js"
            import { Model } from "./model.js"

            class F implements B {
                public f: string = ""
            }

            const config: BConfig = { a: "a", b: "b" }
            const b = B.new(config)
            const bb: string = b.b
            const c = C.new<number>({ a: "a", c: 1 })
            const cc: number | null = c.c
            const f = F.new({ a: "a", b: "b", f: "f" })
            const audited = Audited.new({ id: "1", author: "me" })
            const auditedId: string = audited.id

            function typeOnlyChecks(): void {
                // @ts-expect-error an unknown config key is rejected
                B.new({ nope: 1 })

                // @ts-expect-error direct new is banned
                new B()

                // @ts-expect-error the imported base class's required key is enforced
                Audited.new({ author: "me" })
            }

            void typeOnlyChecks

            console.log([
                bb, b.a, cc, f.a, f.b, f.f, b instanceof B, f instanceof B,
                auditedId, audited.author, audited instanceof Model
            ].join(" "))
        `)
    }
]

// The corpus's stricter import discipline: an unused or mis-kinded GENERATED import fails.
const strictImports = { noUnusedLocals: true, verbatimModuleSyntax: true }

it("a transitive construction mixin works across files and at runtime (emit)", async (t: Test) => {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { declaration: true, ...strictImports },
        sourceFiles            : crossFileSources
    })

    try {
        const build = await runCommand(
            "node",
            [ path.join(packageRoot, "node_modules", "typescript", "bin", "tsc"), "-p", fixture.tsconfigFile ],
            fixture.directory
        )

        t.equal(build.exitCode, 0, `the cross-file build typechecks.\n${commandOutput(build)}`)

        const run = await runCommand("node", [ path.join(fixture.directory, "dist", "consumer.js") ], fixture.directory)

        t.equal(run.exitCode, 0, `the emitted program runs.\n${commandOutput(run)}`)
        t.equal(
            run.stdout.trim(),
            "b a 1 a b f true true 1 me true",
            "the config reaches every layer of the instance, the imported base class's included"
        )

        const dts = await readFile(path.join(fixture.directory, "dist", "b.d.ts"), "utf8")

        t.match(dts, "export type BConfig", `the imported-dependency mixin exports its alias.\n${dts}`)
    } finally {
        await fixture.dispose()
    }
})

it("a transitive construction mixin works across files (source view)", async (t: Test) => {
    const fixture = await createTypeScriptFixture({
        experimentalDecorators : false,
        compilerOptions        : { noEmit: true, ...strictImports },
        sourceFiles            : crossFileSources
    })

    try {
        const build = await runCommand(
            "node",
            [ path.join(packageRoot, "node_modules", "typescript", "bin", "tsc"), "-p", fixture.tsconfigFile ],
            fixture.directory
        )

        t.equal(build.exitCode, 0, `the source-view plane agrees.\n${commandOutput(build)}`)
    } finally {
        await fixture.dispose()
    }
})
