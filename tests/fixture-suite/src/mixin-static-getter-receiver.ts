import { mixin } from "ts-mixin-class"
import { Base } from "ts-mixin-class/base"

@mixin()
export class Meta extends Base {
    public owner : typeof Row = undefined!
}

// Every static context of a mixin receives the public constructor of the calling class:
// the emit plane must type `this` there exactly as the source view's real class does. The
// static FIELD INITIALIZER (`title`) is legal under `experimentalDecorators` too, which this
// corpus is also built with: `@mixin()` replaces nothing, so it does not make the class
// "decorated" for TS2816.
@mixin()
export class Row extends Base {
    value : number = 0
    static label : string | undefined = undefined
    static labelCopy : typeof this.label = undefined
    static title : string = this.label ?? "row"
    static registered : Meta | undefined = undefined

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

    static make() : Meta {
        const label : string = this.label ? this.label : "row"
        void label
        return Meta.new({ owner: this })
    }

    static withOwner(owner : typeof Row = this) : Meta {
        return Meta.new({ owner })
    }

    static set register(meta : Meta) {
        this.registered = meta.owner === this ? meta : Meta.new({ owner: this })
    }

    static {
        this.registered = Meta.new({ owner: this })
    }
}
