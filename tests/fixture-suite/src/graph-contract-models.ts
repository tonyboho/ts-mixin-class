import { mixin } from "ts-mixin-class"
import { Base } from "ts-mixin-class/base"

@mixin()
export class Atom extends Base {
    static graph : Graph = null!

    get graph() : Graph | null { return this.constructor.graph }
}

@mixin()
export class Box<V> implements Atom {
    public value : V = undefined!
    read() : V { return this.value }
}

@mixin()
export class Calculation<V> implements Atom {
    public compute : () => V = null!
    calculate() : V { return this.compute() }
}

export type AtomClasses = { boxClass : typeof Box, calculationClass : typeof Calculation }

@mixin()
export class Graph extends Base {
    registerAtomClasses<T extends AtomClasses>(classes : T) : T { return classes }
}
