import { mixin } from "ts-mixin-class"
import { Base } from "ts-mixin-class/base"
import { Atom, Box, Calculation, Graph } from "./graph-contract.js"

@mixin()
export class StoredAtom<V> implements Atom {
    static graph : Engine = null!
    public value : V = undefined!
    outgoing : Formula<unknown>[] = []
}

@mixin()
export class Storage<V> implements StoredAtom<V>, Box<V> {
    read() : V { return this.value }
}

@mixin()
export class Formula<V> implements StoredAtom<V>, Calculation<V> {}

interface Linked<N> {
    outgoing : Iterable<N>
}

@mixin()
export class Nodes<N extends Linked<N>, Reader extends N = N> extends Base {
    nodes : N[] = []
    active : Reader | null = null
}

@mixin()
export class Engine implements Nodes<StoredAtom<unknown>, Formula<unknown>>, Graph {
    initialize(props? : unknown) : void {
        super.initialize(props)
        this.registerAtomClasses({ boxClass: Storage, calculationClass: Formula })
    }
}
