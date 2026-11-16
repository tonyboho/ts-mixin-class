import { mixin } from "ts-mixin-class"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

import { Labelled } from "./third-module-base-mixin.js"

// §10.28: this file imports ONLY the mixin. Its required base (`Entity`) is declared in a
// third module the mixin's module does not re-export — the consumer and the transitive
// mixin below still reach it: a typed `.new` with the base's required key, the base's
// statics, the direct-`new` ban. (The type-plane pins live in
// tests/required-base-third-module.t.ts; this is the runtime + stress-corpus half.)
class Ticket implements Labelled {
    public priority: number = 0
}

@mixin()
class Archived implements Labelled {
    public archivedBy: string = ""
}

const ticket   = Ticket.new({ id: "t1", label: "bug", priority: 2 })
const archived = Archived.new({ id: "a1", archivedBy: "ada" })

// Compile-time half.
const ticketConfig: TicketConfig     = { id: "c" }
const archivedConfig: ArchivedConfig = { id: "c", archivedBy: "x" }
const ticketKind: string             = Ticket.kind()

void [ ticketConfig, archivedConfig, ticketKind ]

function typeOnlyChecks(): void {
    // @ts-expect-error the third-module base's required key is enforced on the consumer
    Ticket.new({ priority: 1 })

    // @ts-expect-error …and on the transitive mixin
    Archived.new({ archivedBy: "ada" })

    // @ts-expect-error direct new is banned — construction goes through .new
    new Ticket()
}
void typeOnlyChecks

it("required base declared in a third module", async (t: Test) => {
    t.equal(ticket.id, "t1", "the base's config key is assigned on the consumer")
    t.equal(ticket.describe(), "t1:bug", "the mixin's method sees the configured state")
    t.equal(ticket.priority, 2, "the consumer's own key is assigned")
    t.equal(Ticket.kind(), "entity", "the base's static reaches the consumer")

    t.equal(archived.id, "a1", "the base's config key is assigned on the transitive mixin")
    t.equal(archived.label, "unlabelled", "an omitted optional key keeps its default")
    t.equal(archived.archivedBy, "ada", "the transitive mixin's own key is assigned")

    t.equal(ticket instanceof Labelled, true, "the consumer instance matches the mixin")
    t.equal(archived instanceof Labelled, true, "the transitive mixin's instance matches its dependency")
})
