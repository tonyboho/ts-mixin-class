import { it } from "@bryntum/siesta/nodejs.js"
import type { Test } from "@bryntum/siesta/nodejs.js"
import { mixin } from "ts-mixin-class"
import type { ConstructorWithoutFactory } from "ts-mixin-class"
import { Atom, Box, Tagged, TaggedBox } from "./construction-registration-models.js"

@mixin()
class Reader<Value> implements Atom {
    read(value: Value): Value {
        return value
    }
}

class Consumer implements Box<number>, Tagged {}

function register<C extends typeof Atom>(model: C): C {
    return class extends model {
        static graph = "registered"
    }
}

function registerWithConfig<C extends ConstructorWithoutFactory<typeof Atom>>(model: C): C {
    return class extends model {
        static graph = "configured"
    }
}

const compatible: typeof Atom = Reader
const RegisteredReader = register(Reader)
const RegisteredBox = registerWithConfig(Box)

it("registered subclasses retain their generic factories and their own statics", (t: Test) => {
    const reader = RegisteredReader.new<number>()
    const value: number = reader.read(42)
    t.is(value, 42)
    t.is(reader.graph, "registered")
    t.is(compatible.graph, "default")

    const box = RegisteredBox.new<number>({ value: 1 })
    const stored: number = box.value
    t.is(stored, 1)
    t.is(box.constructor, RegisteredBox)
    t.is(box.describe(), "box:configured")

    const tagged = TaggedBox.new({ value: 2, tag: "a" })
    t.is(tagged.tag, "a")
    t.is(tagged.describeTag(), "tag:box")

    const consumer = Consumer.new({ value: 3, tag: "b" })
    t.is(consumer.constructor.label, "box")
    t.is(consumer.constructor.category, "tag")
})

function checkFactoryTypes(): void {
    // @ts-expect-error Box needs a config even though Atom.new() accepts no arguments.
    const incompatible: typeof Atom = Box
    // @ts-expect-error registration preserves the required value.
    RegisteredBox.new<number>()
    // @ts-expect-error registration preserves the generic result.
    const wrong: string = RegisteredReader.new<number>().read(1)
    void [ incompatible, wrong ]
}
void checkFactoryTypes
