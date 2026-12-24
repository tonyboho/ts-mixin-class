import { mixin } from "ts-mixin-class"

import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"

// Destructured parameters of mixin members: renamings and defaults inside the pattern keep
// their runtime meaning on instance methods, statics and setters.
type Options = { size: number, scale?: number, nested?: { depth: number } }

@mixin()
class Measured {
    total: number = 0

    renamed({ size: s }: Options): number {
        return s
    }

    defaulted({ size, scale = 2 }: Options): number {
        return size * scale
    }

    list([ first = 1, second = 2 ]: number[]): number {
        return first + second
    }

    deep({ nested: { depth: d } = { depth: 7 } }: Options): number {
        return d
    }

    leading({ size: s }: Options = { size: 5 }, extra: number): number {
        return s + extra
    }

    set options({ size: s, scale = 3 }: Options) {
        this.total = s * scale
    }

    static area({ size: s, scale = 4 }: Options): number {
        return s * scale
    }
}

class Shape implements Measured {
}

const shape   = new Shape()
shape.options = { size: 10 }

it("mixin members with destructured parameters", async (t: Test) => {
    t.is(shape.renamed({ size: 3 }), 3, "a renamed binding")
    t.is(shape.defaulted({ size: 3 }), 6, "a default inside the pattern applies")
    t.is(shape.defaulted({ size: 3, scale: 5 }), 15, "a passed value wins over the default")
    t.is(shape.list([ 5 ]), 7, "array pattern defaults")
    t.is(shape.deep({ size: 1 }), 7, "a nested pattern's default")
    t.is(shape.leading(undefined, 1), 6, "a default before a required parameter")
    t.is(shape.total, 30, "a destructuring setter")
    t.is(Shape.area({ size: 2 }), 8, "a static method")
})
