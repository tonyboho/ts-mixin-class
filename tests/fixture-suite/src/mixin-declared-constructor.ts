import { mixin } from "ts-mixin-class"
import { Base } from "ts-mixin-class/base"

@mixin()
export class Parent extends Base {}

@mixin()
export class Child implements Parent {}
