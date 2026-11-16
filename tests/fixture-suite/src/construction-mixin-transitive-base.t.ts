import { Base, mixin } from "ts-mixin-class"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

// §7.32: a `@mixin` that reaches the package `Base` ONLY through a mixin it applies is
// construction-enabled like a plain consumer of that mixin — its own typed `.new`, its own
// `<Name>Config`, the direct-`new` ban, the `initialize` protocol. (The type-plane pins live
// in tests/construction-mixin-transitive-base.t.ts; this is the runtime + stress-corpus half.)
@mixin()
class Identified extends Base {
    public id!: string = ""

    log: string[] = []

    override initialize(config: IdentifiedConfig): void {
        super.initialize(config)
        this.log.push(`identified:${config.id}`)
    }
}

// No `extends` of its own: `Base` comes through `Identified`.
@mixin()
class Audited implements Identified {
    public author: string = "nobody"

    override initialize(config: AuditedConfig): void {
        super.initialize(config)
        this.log.push(`audited:${config.author ?? "default"}`)
    }

    describe(): string {
        return `${this.id} by ${this.author}`
    }
}

// The generic form, and a chain of three through it.
@mixin()
class Valued<V> implements Identified {
    public value: V | null = null
}

@mixin()
class Ranked<V> implements Valued<V> {
    public rank!: number = 0
}

// A consumer of the transitive mixin accumulates the whole chain.
class Report implements Audited {
    public title: string = ""
}

const audited  = Audited.new({ id: "a1", author: "ada" })
const defaults = Audited.new({ id: "a2" })
const valued   = Valued.new<number>({ id: "v1", value: 42 })
const inferred = Valued.new({ id: "v2", value: "text" })
const ranked   = Ranked.new<Date>({ id: "r1", value: new Date(0), rank: 3 })
const report   = Report.new({ id: "d1", author: "eve", title: "q3" })

// Compile-time half: every `.new` returns the mixin's OWN instance type.
const auditedTyped: Audited               = audited
const valuedValue: number | null          = valued.value
const inferredValue: string | null        = inferred.value
const rankedValue: Date | null            = ranked.value
const auditedConfig: AuditedConfig        = { id: "c", author: "x" }
const rankedConfig: RankedConfig<boolean> = { id: "c", rank: 1, value: true }

void [ auditedTyped, valuedValue, inferredValue, rankedValue, auditedConfig, rankedConfig ]

function typeOnlyChecks(): void {
    // @ts-expect-error the dependency's required key is enforced on the transitive mixin
    Audited.new({ author: "ada" })

    // @ts-expect-error an unknown config key is rejected
    Audited.new({ id: "a", nope: 1 })

    // @ts-expect-error direct new is banned — construction goes through .new
    new Audited()

    // @ts-expect-error the config key is typed by the explicit type argument
    Valued.new<number>({ id: "v", value: "text" })

    // @ts-expect-error the chain-of-three's own required key is enforced
    Ranked.new<Date>({ id: "r" })
}
void typeOnlyChecks

it("construction mixin reaching Base through a consumed mixin", async (t: Test) => {
    t.equal(audited.id, "a1", "the dependency's config key is assigned")
    t.equal(audited.author, "ada", "the mixin's own config key is assigned")
    t.equal(audited.describe(), "a1 by ada", "the mixin's own method sees the configured state")
    t.equal(defaults.author, "nobody", "an omitted optional key keeps the initializer default")

    t.equal(
        audited.log,
        [ "identified:a1", "audited:ada" ],
        "the cooperative initialize chain runs dependency-first, each layer once"
    )

    t.equal(valued.value, 42, "the generic form assigns its typed key")
    t.equal(inferred.value, "text", "the inferred instantiation assigns its key")
    t.equal(ranked.rank, 3, "the chain of three assigns its own required key")
    t.equal(ranked.id, "r1", "…and the key from the far end of the chain")

    t.equal(report.title, "q3", "a consumer of the transitive mixin constructs through its own .new")
    t.equal(report.describe(), "d1 by eve", "…with the whole chain's config applied")

    t.equal(audited instanceof Audited, true, "the standalone instance matches the mixin class")
    t.equal(audited instanceof Identified, true, "…and the consumed mixin")
    t.equal(audited instanceof Base, true, "…and sits on the construction chain")
    t.equal(report instanceof Audited, true, "the consumer instance matches the transitive mixin")
})
