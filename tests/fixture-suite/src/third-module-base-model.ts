import { Base } from "ts-mixin-class"

// §10.28: the construction base of the mixin in `third-module-base-mixin.ts`. It lives in
// its OWN module, and the mixin's module does not re-export it.
export class Entity extends Base {
    public id!: string = ""

    static kind(): string {
        return "entity"
    }
}
