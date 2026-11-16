import { mixin } from "ts-mixin-class"

import { Entity } from "./third-module-base-model.js"

// §10.28: imports its required base from a third module and does NOT re-export it.
@mixin()
export class Labelled extends Entity {
    public label: string = "unlabelled"

    describe(): string {
        return `${this.id}:${this.label}`
    }
}
