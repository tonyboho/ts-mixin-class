import { mixin } from "ts-mixin-class"
import { Base } from "ts-mixin-class/base"

@mixin()
export class Meta extends Base {
    public owner : typeof Row = undefined!
}

@mixin()
export class Row extends Base {
    value : number = 0
    static label : string | undefined = undefined

    static get meta() : Meta {
        return Meta.new({ owner: this })
    }

    static get nested() : Meta {
        const Row = { label: "inner", read() { return this.label } }
        const label: string = this.label ? this.label : Row.read()
        void label
        const owner = (): typeof this => this
        return Meta.new({ owner: owner() })
    }
}
