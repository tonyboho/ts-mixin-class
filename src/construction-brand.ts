import type * as ts from "typescript"
import { extendsClause } from "./heritage.js"
import { preserveTextRange } from "./text-range.js"
import { hasModifier } from "./util.js"
import type { TypeScript } from "./util.js"

// The construction "brand": the poisoned (or permissive) construct signature that makes a
// direct `new X(...)` a type error while construction runs through the generated static
// `new` factory. Shared by both planes and both class kinds — the consumer's `$base` cast
// head, the navigable fast-path cast, the construction-mixin value cast and the
// manual-constructor parameter branding all reuse the one signature builder, so the
// disabled-`new` message and behaviour stay identical everywhere.

// The brand parameter's name doubles as the TEXTUAL MARKER of a published construction
// class: a SECOND-generation `.d.ts` (a package built on top of another construction
// package) may never mention the transformer package itself, so the registry's cheap
// text prefilter admits declaration files by this generated invariant too.
export const constructionBrandParameterName = "use_the_static_new_factory"
const constructionBrandPropertyName = "Direct construction is disabled. Use the static .new() factory."
// The earlier emitted marker used the class name twice in its guidance property.
const legacyConstructionBrandPropertyName = new RegExp(
    /^Use `([^`]+)\.new\(\{ \.\.\. \}\)` to construct - direct `new \1\(\.\.\.\)` is disabled; /.source +
    /construction runs through the generated static `new` factory$/.source
)

// TS2545 is attached to the class name (or the class token of an anonymous expression).
// Resolve it in the checked tree, while its position still refers to that tree.
function classAtMixinConstructorDiagnostic(
    tsInstance: TypeScript,
    file: ts.SourceFile,
    start: number
): ts.ClassLikeDeclaration | undefined {
    const visit = (node: ts.Node): ts.ClassLikeDeclaration | undefined => {
        if (start < node.pos || start >= node.end) {
            return undefined
        }

        if (tsInstance.isClassLike(node) && (node.name ?? node).getStart(file) === start) {
            return node
        }

        return tsInstance.forEachChild(node, visit)
    }

    return visit(file)
}

export function isInheritedConstructionBrandDiagnostic(
    tsInstance: TypeScript,
    program: ts.Program,
    diagnostic: ts.Diagnostic
): boolean {
    if (diagnostic.code !== 2545 || diagnostic.file === undefined || diagnostic.start === undefined) {
        return false
    }

    const subclass = classAtMixinConstructorDiagnostic(tsInstance, diagnostic.file, diagnostic.start)
    const base     = subclass === undefined ? undefined : extendsClause(tsInstance, subclass)?.types[0]

    if (base === undefined || subclass === undefined ||
        subclass.members.some((member) => tsInstance.isConstructorDeclaration(member))) {
        return false
    }

    const checker    = program.getTypeChecker()
    const constraint = checker.getBaseConstraintOfType(checker.getTypeAtLocation(base.expression))
    return constraint !== undefined && hasConstructionBrand(tsInstance, checker, constraint)
}

export function hasConstructionBrand(tsInstance: TypeScript, checker: ts.TypeChecker, type: ts.Type): boolean {
    const signatures = type.getConstructSignatures()

    if (signatures.length !== 1 || signatures[0].parameters.length !== 1) {
        return false
    }

    const parameter = signatures[0].parameters[0]
    const declared  = parameter.valueDeclaration

    if (declared === undefined || !tsInstance.isParameter(declared) ||
        declared.questionToken !== undefined || declared.initializer !== undefined) {
        return false
    }

    let argumentType = checker.getTypeOfSymbol(parameter)

    if (declared.dotDotDotToken !== undefined) {
        // ConstructorWithoutFactory reuses the branded signature via ConstructorParameters.
        // The rest tuple must still describe the same single required, named parameter.
        if (!checker.isTupleType(argumentType)) {
            return false
        }

        const tuple = argumentType as ts.TupleTypeReference
        const label = tuple.target.labeledElementDeclarations?.[0]?.name

        if (tuple.target.elementFlags.length !== 1 || tuple.target.elementFlags[0] !== tsInstance.ElementFlags.Required ||
            label === undefined || !tsInstance.isIdentifier(label) || label.text !== constructionBrandParameterName) {
            return false
        }

        argumentType = checker.getTypeArguments(tuple)[0]
    } else if (parameter.name !== constructionBrandParameterName) {
        return false
    }

    const properties = checker.getPropertiesOfType(argumentType)
    const marker     = properties[0]
    const property   = marker?.valueDeclaration

    return properties.length === 1 &&
        (marker.name === constructionBrandPropertyName || legacyConstructionBrandPropertyName.test(marker.name)) &&
        property !== undefined && tsInstance.isPropertySignature(property) && property.questionToken === undefined &&
        hasModifier(tsInstance, property, tsInstance.SyntaxKind.ReadonlyKeyword) &&
        (checker.getTypeOfSymbol(marker).flags & tsInstance.TypeFlags.Never) !== 0
}

// Describes the construct signature a construction consumer's `$base` cast head should
// carry. `branded` consumers (the cooperative `initialize` pattern, no own constructor)
// get a poisoned construct so `new Consumer(...)` is a type error; an unbranded
// construction consumer (one that declares its own constructor, opting into manual
// construction) gets a permissive `new (...args)` construct instead, so its
// `super(...)` call keeps working even when the base is itself a branded construction
// class (whose `typeof Base` construct would otherwise require the brand argument).
export type ConstructionBrand = {
    branded                 : boolean,
    // Also omit the inherited `static new` from the base-statics head: set when this
    // class's `.new` parameter is REQUIRED while the provably-empty base's `.new` takes
    // the exact-empty idiom (§7.25) — assignable in neither bivariance direction, so the
    // inherited member would be a guaranteed TS2417. The class declares its own
    // `static new`, so omitting loses nothing.
    omitInheritedStaticNew? : boolean
}

// The "construction base head" used in a construction consumer's `$base` cast. The
// base's statics are kept (inline `Omit<typeof Base, "prototype">` drops the public
// construct signature), and a single construct signature is added back: BRANDED so that
// `new Consumer(...)` is a type error, or permissive (`new (...args: any[])`) for a
// manual-constructor consumer. The construct returns the base instance so the generated
// `$base` class can still `extends` the cast. The brand is only a parameter type, not a
// `protected` constructor, so the class value stays assignable to a public
// `AnyConstructor` slot (`.mix(...)`, `instanceof`-style helpers keep working).
export function constructionHeadType(
    tsInstance: TypeScript,
    baseEntity: ts.EntityName,
    construction: ConstructionBrand,
    // The construct signature's return (instance) type: the precise base heritage type
    // (`Base`, `GenericBase<T>`, `GenericBase<string>`). The emit `$base` interface does
    // not re-extend a base without type arguments, so the consumer's base instance
    // members (e.g. `initialize`, the base's own fields) flow only through this return —
    // `object` would drop them. For a generic base the type argument matches the `$base`
    // interface's own `extends GenericBase<T>`, so the two agree (no `unknown`).
    instanceReturnType: ts.TypeNode,
    // Makes the construct signature generic — the navigable fast path of a GENERIC
    // consumer threads the consumer's type parameters through the signature (the
    // instance return references them; declaring them on the signature keeps them out
    // of the base expression scope, dodging TS2562).
    typeParameters?: readonly ts.TypeParameterDeclaration[]
): ts.TypeNode {
    const factory = tsInstance.factory

    return factory.createIntersectionTypeNode([
        constructionConstructSignatureType(tsInstance, construction, instanceReturnType, typeParameters),
        // Inline `Omit<typeof Base, "prototype">` (not the `ClassStatics` alias) so the
        // construction-base path, which does not request generated imports, needs none:
        // `Omit` is a global lib utility. This keeps the base's statics while the mapped
        // type drops the public construct signature, leaving the one added above as the
        // only construct signature. For a provably-empty base under a required-config
        // class (see ConstructionBrand) the inherited `static new` is replaced by a
        // permissive `"new"(props?: any): unknown` member: the exact-empty parameter
        // would TS2417 against the subclass's required one, while the replacement stays
        // bivariance-compatible with any config AND keeps the generated implementation
        // overload's `super.new(props)` forwarding typed.
        ...(construction.omitInheritedStaticNew === true
            ? [
                factory.createTypeReferenceNode("Omit", [
                    factory.createTypeQueryNode(baseEntity),
                    factory.createUnionTypeNode([
                        factory.createLiteralTypeNode(factory.createStringLiteral("prototype")),
                        factory.createLiteralTypeNode(factory.createStringLiteral("new"))
                    ])
                ]),
                permissiveStaticNewType(tsInstance)
            ]
            : [
                factory.createTypeReferenceNode("Omit", [
                    factory.createTypeQueryNode(baseEntity),
                    factory.createLiteralTypeNode(factory.createStringLiteral("prototype"))
                ])
            ])
    ])
}

// `{ "new"(props?: any): unknown }` — the stand-in for an inherited `static new` that
// must not constrain the class's own one. Bivariance-compatible with ANY own `new`
// (the generated typed overloads or a user-written factory), while a `super.new(props)`
// forward — the generated implementation overload's body, or a user factory delegating
// up — still resolves. Its shape matches the package `Base.new` a consumer's own head
// resolves `super.new` to (untyped props), so nothing is lost against the consumer path.
export function permissiveStaticNewType(tsInstance: TypeScript): ts.TypeNode {
    const factory = tsInstance.factory

    return factory.createTypeLiteralNode([
        factory.createMethodSignature(
            undefined,
            factory.createStringLiteral("new"),
            undefined,
            undefined,
            [ factory.createParameterDeclaration(
                undefined,
                undefined,
                "props",
                factory.createToken(tsInstance.SyntaxKind.QuestionToken),
                factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword)
            ) ],
            factory.createKeywordTypeNode(tsInstance.SyntaxKind.UnknownKeyword)
        )
    ])
}

// `new (use_the_static_new_factory: { readonly "<guidance>": never }) => <returnType>`
// when branded, else a permissive `new (...args: any[]) => <returnType>`. Optional
// `typeParameters` make the construct signature generic (`new <T>(...) => Repo<T>` — a
// generic construction mixin's poisoned construct must bind the instance type's parameter).
function constructionConstructSignatureType(
    tsInstance: TypeScript,
    construction: ConstructionBrand,
    returnType: ts.TypeNode,
    typeParameters?: readonly ts.TypeParameterDeclaration[]
): ts.TypeNode {
    const factory = tsInstance.factory

    const parameter = construction.branded
        ? factory.createParameterDeclaration(
            undefined,
            undefined,
            constructionBrandParameterName,
            undefined,
            constructorBrandType(tsInstance)
        )
        : factory.createParameterDeclaration(
            undefined,
            factory.createToken(tsInstance.SyntaxKind.DotDotDotToken),
            "args",
            undefined,
            factory.createArrayTypeNode(factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword))
        )

    return factory.createConstructorTypeNode(undefined, typeParameters, [ parameter ], returnType)
}

// The poisoned construct signature `new (use_the_static_new_factory: { readonly "<guidance>": never })
// => returnType` on its own, for callers (the construction-mixin value cast) that brand `new` without
// the consumer's `Omit<typeof Base, "prototype">` statics head. Reuses the consumer brand verbatim so
// the disabled-`new` message and behaviour are identical across the mixin and consumer planes.
export function brandedConstructSignatureType(
    tsInstance: TypeScript,
    returnType: ts.TypeNode,
    typeParameters?: readonly ts.TypeParameterDeclaration[]
): ts.TypeNode {
    return constructionConstructSignatureType(tsInstance, { branded: true }, returnType, typeParameters)
}

// Prepend a poisoned, REQUIRED first parameter to a class's own constructor so an external
// `new X(...)` is a type error (it must supply the brand, which has no constructible value), while
// the constructor's own `super()` — targeting the UNBRANDED `$base` — and the static `.new()` keep
// type-checking. Used for a construction class that declares its OWN constructor, where branding the
// `$base` head would instead break that `super()`. The constructor stays public, so the class value
// remains assignable to a public `AnyConstructor` slot (`.mix(...)`), unlike a `protected` ctor.
//
// Inserts visible text into the constructor's parameter list, so it is EMIT-only: the emit path
// reprints and remaps diagnostics, absorbing the shift, whereas source view is position-preserving
// and the inserted parameter would drift the constructor body's navigation.
export function brandConstructorParameter(
    tsInstance: TypeScript,
    members: ts.NodeArray<ts.ClassElement>
): ts.NodeArray<ts.ClassElement> {
    const factory = tsInstance.factory
    let changed   = false

    const updated = members.map((member) => {
        if (!tsInstance.isConstructorDeclaration(member)) {
            return member
        }

        changed = true

        return factory.updateConstructorDeclaration(
            member,
            member.modifiers,
            [
                factory.createParameterDeclaration(
                    undefined,
                    undefined,
                    constructionBrandParameterName,
                    undefined,
                    constructorBrandType(tsInstance)
                ),
                ...member.parameters
            ],
            member.body
        )
    })

    return changed
        ? preserveTextRange(tsInstance, factory.createNodeArray(updated), members)
        : members
}

function constructorBrandType(tsInstance: TypeScript): ts.TypeNode {
    const factory = tsInstance.factory

    // A single property key keeps the constructor parameter structurally compatible across classes.
    return factory.createTypeLiteralNode([
        factory.createPropertySignature(
            [ factory.createToken(tsInstance.SyntaxKind.ReadonlyKeyword) ],
            factory.createStringLiteral(constructionBrandPropertyName),
            undefined,
            factory.createKeywordTypeNode(tsInstance.SyntaxKind.NeverKeyword)
        )
    ])
}
