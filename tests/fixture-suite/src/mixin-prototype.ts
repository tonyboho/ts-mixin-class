import { mixin } from "ts-mixin-class"
import { Base } from "ts-mixin-class/base"

@mixin()
export class Entity extends Base {
    duration() : number { return 1 }
}

export function known<C extends typeof Entity>(model : C) {
    return model.prototype.duration()
}

export function lookup<C extends typeof Entity>(model : C, name : string) {
    // @ts-expect-error Entity has no string index signature
    return model.prototype[name]
}

@mixin()
export class Box<Value extends object> implements Entity {
    value : Value = undefined!
}

@mixin()
export class Scores {
    [name : string] : number
}
