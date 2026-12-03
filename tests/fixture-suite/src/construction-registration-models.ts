import { Base, mixin } from "ts-mixin-class"

@mixin()
export class Atom extends Base {
    static graph: string = "default"

    get graph(): string {
        return this.constructor.graph
    }
}

@mixin()
export class Box<Value> implements Atom {
    static label: string = "box"
    public value!: Value

    describe(): string {
        return this.constructor.label + ":" + this.constructor.graph
    }
}

@mixin()
export class Tagged {
    static category: string = "tag"
    public tag!: string
}

@mixin()
export class TaggedBox implements Box<number>, Tagged {
    describeTag(): string {
        return this.constructor.category + ":" + this.constructor.label
    }
}
