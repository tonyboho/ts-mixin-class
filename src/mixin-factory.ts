import type * as ts from "typescript"
import { fillMissedInitializers } from "./construction-initializers.js"
import { addSyntheticSuperCallToConstructors } from "./consumer-constructors.js"
import {
    type FileMixinContext,
    type ResolvedMixinRef,
    type TransformOptions
} from "./model.js"
import {
    anyConstructorLocalName,
    classStaticsLocalName,
    constructionMixinClassValueLocalName,
    metadataBaseLocalName,
    mixinClassValueLocalName,
    mixinFactoryLocalName,
    generatedName,
    mixinRuntimeClassSuffix,
    runtimeMixinClassLocalName
} from "./naming.js"
import { implementsTypes, requiredBaseType } from "./heritage.js"
import { isNamedClassElement } from "./util.js"
import { brandedConstructSignatureType, permissiveStaticNewType } from "./construction-brand.js"
import {
    cloneExpressionWithTypeArguments,
    heritageTypeToTypeReference,
    intersectionOrSingle,
    rewriteTypeReferences
} from "./expand-util.js"
import { dottedNameToEntityName, expressionToEntityName } from "./entity-name.js"
import { createMixinApplySignature } from "./mixin-apply-type.js"
import { addMixinConstructorMember } from "./mixin-instance-constructor.js"
import {
    isSupportedMixinClassMember
} from "./mixin-diagnostics.js"
import {
    localMixinHeritageTypes,
    localMixinRefs
} from "./mixin-refs.js"
import { reduceTransitiveMixinHeritageTypes } from "./transitive-heritage-workaround.js"
import { bindsOwnThis, cloneNode, deepCloneNode, hasModifier, propertyNameText, stripVarianceAnnotations } from "./util.js"
import { preserveTextRange } from "./text-range.js"
import type { TypeScript } from "./util.js"

// The EMIT-plane builders of a mixin's three-declaration expansion: the runtime FACTORY
// expression (`const __X$mixin = function (base) { class __X$class extends base {...} ... }`,
// with its statics bag and isolated-declarations return annotation), the branded VALUE CAST
// (`const X = __X$mixin(Object) as unknown as ...`, incl. the RuntimeMixinClass metadata
// type), and the shared heritage/base-parameter tail. The orchestrator and the source-view
// plane live in `mixin-expand.ts` / `mixin-source-view.ts`.

export function createMixinFactory(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    declaration: ts.ClassDeclaration,
    typeParameters: ts.TypeParameterDeclaration[] | undefined,
    className: string,
    context: FileMixinContext,
    options: TransformOptions,
    declaresConstructor: boolean,
    hasCompositeAccessors: boolean,
    replaceDependencyStaticNew = false
): { expression: ts.FunctionExpression, receiverAlias?: ts.TypeAliasDeclaration } {
    const factory = tsInstance.factory

    // The runtime class is a named DECLARATION (`class __X$class extends base { … }` +
    // `return __X$class`), NOT a `return class …` expression: legacy `experimentalDecorators`
    // are invalid on class-EXPRESSION members (TS1206), so a declaration is the only shape
    // that keeps a mixin's member decorators legal in both decorator modes. The synthetic
    // name never leaks — self-references inside the body still bind to the OUTER mixin const
    // (no shadowing), and the runtime renames every application via `setClassName`.
    //
    // Both the declaration and its name are pinned to the mixin's source name: TS2420
    // ("incorrectly implements") on a class declaration is reported at the class NAME, so the
    // pin places it on the mixin's declaration line — without it the synthetic (pos -1) name
    // has no real position for the diagnostic (and the emit source map would drift the class
    // onto whatever entry happens to precede it).
    const runtimeClassName = generatedName(className, mixinRuntimeClassSuffix)
    const runtimeMembers   = mixinRuntimeMembers(tsInstance, sourceFile, declaration, options)
    const receiverType     = factory.createUniqueName("__MixinStaticReceiver")
    const members          = tsInstance.visitNodes(
        runtimeMembers,
        (member) => typeStaticReceiver(tsInstance, member as ts.ClassElement, receiverType),
        tsInstance.isClassElement
    )
    // Bind the public name outside the factory parameter and all member-local scopes.
    const receiverAlias = members !== runtimeMembers
        ? factory.createTypeAliasDeclaration(undefined, receiverType, undefined, factory.createTypeQueryNode(factory.createIdentifier(className)))
        : undefined
    const runtimeClass  = preserveTextRange(
        tsInstance,
        factory.createClassDeclaration(
            undefined,
            preserveTextRange(
                tsInstance,
                factory.createIdentifier(runtimeClassName),
                declaration.name ?? declaration
            ),
            undefined,
            mixinFactoryHeritageClauses(tsInstance, declaration),
            declaresConstructor ? addMixinConstructorMember(tsInstance, sourceFile, declaration, members, runtimeClassName) : members
        ),
        declaration.name ?? declaration
    )

    // An anonymous class over an intersection can inherit a merged accessor that TS 6 cannot
    // serialize (the synthesized symbol has no parent). Name the public instance and statics
    // in that case as well as under `isolatedDeclarations` (where the
    // inferred return is a TS9007 on the exported factory). Keep other results inferred: the
    // inherited-statics tail references dependency VALUE types whose own annotations nest
    // further — `Omit<ClassStatics<…>>` chains that hit the checker's instantiation-depth
    // ceiling (TS2589) on deep dependency windows. The default inferred `typeof __X$class`
    // is a flat class type with none of that nesting.
    const returnAnnotation = options.isolatedDeclarations || hasCompositeAccessors
        ? createFactoryReturnType(tsInstance, declaration, typeParameters, context)
        : undefined

    const expression = factory.createFunctionExpression(
        undefined,
        undefined,
        undefined,
        typeParameters?.map((typeParameter) => stripVarianceAnnotations(tsInstance, typeParameter)),
        [ createBaseParameter(tsInstance, declaration, context, replaceDependencyStaticNew) ],
        returnAnnotation,
        factory.createBlock(
            [
                runtimeClass,
                // Under the annotation the return is CAST to it (built fresh — AST nodes are
                // single-parent): checking `typeof __X$class` against `AnyConstructor<X>`
                // structurally would reject a mixin whose interface gained TRUSTED members through
                // declaration merging (the class legitimately does not implement them); the real
                // body-vs-contract checking lives on the runtime class's own `implements` clause.
                factory.createReturnStatement(returnAnnotation === undefined
                    ? factory.createIdentifier(runtimeClassName)
                    : factory.createAsExpression(
                        factory.createAsExpression(
                            factory.createIdentifier(runtimeClassName),
                            factory.createKeywordTypeNode(tsInstance.SyntaxKind.UnknownKeyword)
                        ),
                        createFactoryReturnType(tsInstance, declaration, typeParameters, context)
                    ))
            ],
            true
        )
    )

    return { expression, receiverAlias }
}

// The factory's EXPLICIT return annotation: `AnyConstructor<X<T>> & { …own statics… } &
// ClassStatics<typeof Req> & Omit<ClassStatics<typeof Dep>, …>`. Written out so the exported
// factory satisfies `isolatedDeclarations` (an inferred return type is TS9007 on every
// `@mixin` under that option). The annotation must restate everything the inferred
// `typeof __X$class` carried, because the value cast reads statics through
// `ReturnType<typeof __X$mixin>`: the instance side (the generated `interface X`), the
// mixin's OWN statics (a faithful literal from the declared members — possible because mixin
// members require explicit annotations), and the statics inherited from the required base /
// dependencies (the same nodes as the base parameter's tail).
function createFactoryReturnType(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration,
    typeParameters: ts.TypeParameterDeclaration[] | undefined,
    context: FileMixinContext
): ts.TypeNode {
    const factory      = tsInstance.factory
    const instanceType = factory.createTypeReferenceNode(
        declaration.name === undefined ? "never" : declaration.name.text,
        typeParameters?.map((typeParameter) => factory.createTypeReferenceNode(typeParameter.name, undefined))
    )
    // A mixin declaring its OWN constructor keeps its real construct signature in the
    // annotation (`new (tag?: string) => X`), like the inferred type did — downstream
    // `ConstructorParameters<ReturnType<…>>` readers stay accurate. A parameter with an
    // initializer surfaces as OPTIONAL, exactly as inference rendered it.
    const ownConstructor = declaration.members.find(
        (member): member is ts.ConstructorDeclaration => tsInstance.isConstructorDeclaration(member)
    )
    const head           = ownConstructor === undefined
        ? factory.createTypeReferenceNode(anyConstructorLocalName, [ instanceType ])
        : factory.createParenthesizedType(factory.createConstructorTypeNode(
            undefined,
            undefined,
            factorySignatureParameters(tsInstance, ownConstructor.parameters),
            instanceType
        ))
    return intersectionOrSingle(tsInstance, [ head, ...factoryStaticTypes(tsInstance, declaration, context, "mapped") ])
}

// The constructor property references the declared statics independently of the mixin value:
// inferring that value can itself require checking an atom whose graph is this mixin.
//
// The dependency statics are inline mapped types, not `Omit<ClassStatics<typeof Dep>, …>`.
// Comparing two mixin instance types compares their constructor properties; for two
// instantiations of one ALIAS the checker compares the alias arguments — the dependency
// values, whose `prototype` leads back to the instance types one level lower. Each level of
// a diamond-shaped graph opened new pairs, and from ~26 levels the checker gave up with
// TS2321 "Excessive stack depth" on valid code. An inline mapped type has no alias, so it is
// compared member by member. Iterating `keyof typeof Dep` keeps `readonly` and `?`.
export function createFactoryStaticsType(tsInstance: TypeScript, declaration: ts.ClassDeclaration, context: FileMixinContext): ts.TypeNode {
    const parts = factoryStaticTypes(tsInstance, declaration, context, "mapped")

    return parts.length === 0 ? tsInstance.factory.createKeywordTypeNode(tsInstance.SyntaxKind.ObjectKeyword) : intersectionOrSingle(tsInstance, parts)
}

function factoryStaticTypes(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration,
    context: FileMixinContext,
    dependencyStatics: DependencyStaticsForm = "omit"
): ts.TypeNode[] {
    const own = createFactoryStaticsLiteral(tsInstance, declaration)

    return [
        ...(own.members.length === 0 ? [] : [ own ]),
        ...baseStaticsTypes(tsInstance, declaration, context, ownStaticMemberNames(tsInstance, declaration), [], dependencyStatics)
    ]
}

// The names of the class's own statics — the keys its static side SHADOWS in whatever it
// inherits (used to Omit them from the annotation's inherited-statics tail).
function ownStaticMemberNames(tsInstance: TypeScript, declaration: ts.ClassDeclaration): string[] {
    return declaration.members.flatMap((member) => {
        if (!hasModifier(tsInstance, member, tsInstance.SyntaxKind.StaticKeyword) ||
            member.name === undefined ||
            !(tsInstance.isIdentifier(member.name) || tsInstance.isStringLiteral(member.name))
        ) {
            return []
        }

        return [ member.name.text ]
    })
}

// A default before a required parameter accepts undefined but still occupies an argument.
function factorySignatureParameters(
    tsInstance: TypeScript,
    parameters: readonly ts.ParameterDeclaration[],
    cloneType: (type: ts.TypeNode) => ts.TypeNode = (type) => deepCloneNode(tsInstance, type)
): ts.ParameterDeclaration[] {
    const factory       = tsInstance.factory
    const requiredCount = parameters.reduce(
        (count, param, i) =>
            param.initializer || param.questionToken || param.dotDotDotToken ? count : i + 1,
        0
    )

    return parameters.map((param, i) => {
        const type      = param.type === undefined
            ? factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword)
            : cloneType(param.type)
        const defaulted = param.initializer !== undefined

        return factory.createParameterDeclaration(
            undefined,
            param.dotDotDotToken === undefined ? undefined : deepCloneNode(tsInstance, param.dotDotDotToken),
            deepCloneNode(tsInstance, param.name),
            param.questionToken || (defaulted && i >= requiredCount) ? factory.createToken(tsInstance.SyntaxKind.QuestionToken) : undefined,
            defaulted && i < requiredCount ? factory.createUnionTypeNode([ type, factory.createKeywordTypeNode(tsInstance.SyntaxKind.UndefinedKeyword) ]) : type
        )
    })
}

// Clones a static member's annotation for a TYPE context. Inside the class body a static
// annotation may name the class through `typeof this` (`static copy: typeof this.label`),
// which has no meaning in the type literal the statics are copied into (TS2683 — and in
// source view the error lands on an off-screen generated node). An own static with its own
// annotation resolves to that annotation (a deeper name to an indexed access into it); the
// class itself and inherited statics cannot be named here without the cycle that the
// declared-statics surface exists to avoid, so they degrade to `any`.
function staticAnnotationCloner(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration
): (type: ts.TypeNode) => ts.TypeNode {
    const factory   = tsInstance.factory
    const annotated = new Map<string, ts.TypeNode>()
    const resolving = new Set<string>()

    for (const member of declaration.members) {
        const name = member.name === undefined ? undefined : propertyNameText(tsInstance, member.name)

        if (name !== undefined && hasModifier(tsInstance, member, tsInstance.SyntaxKind.StaticKeyword) &&
            (tsInstance.isPropertyDeclaration(member) || tsInstance.isGetAccessorDeclaration(member)) &&
            member.type !== undefined && !annotated.has(name)
        ) {
            annotated.set(name, member.type)
        }
    }

    const thisPath = (name: ts.EntityName): string[] | undefined => {
        if (tsInstance.isIdentifier(name)) {
            return name.text === "this" ? [] : undefined
        }

        const left = thisPath(name.left)

        return left === undefined ? undefined : [ ...left, name.right.text ]
    }
    const resolve = (path: string[]): ts.TypeNode => {
        const [ head, ...rest ] = path
        const type              = head === undefined ? undefined : annotated.get(head)

        if (head === undefined || type === undefined || resolving.has(head)) {
            return factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword)
        }

        resolving.add(head)

        const resolved = clone(type)

        resolving.delete(head)

        return rest.reduce<ts.TypeNode>(
            (objectType, key) => factory.createIndexedAccessTypeNode(
                objectType,
                factory.createLiteralTypeNode(factory.createStringLiteral(key))
            ),
            resolved
        )
    }
    const clone = (type: ts.TypeNode): ts.TypeNode => {
        const result = tsInstance.transform(deepCloneNode(tsInstance, type), [ (context) => {
            const visit: ts.Visitor = (node) => {
                const path = tsInstance.isTypeQueryNode(node) && node.typeArguments === undefined
                    ? thisPath(node.exprName)
                    : undefined

                return path === undefined ? tsInstance.visitEachChild(node, visit, context) : resolve(path)
            }

            return (root) => visit(root) as ts.TypeNode
        } ])
        const cloned = result.transformed[0]

        result.dispose()

        return cloned
    }

    return clone
}

// The mixin's OWN static surface as a type literal, member for member. A static named `new`
// gets a STRING-LITERAL member name: the emit plane REPRINTS the tree to text, and a reparsed
// `new(…): X` inside a type literal is a CONSTRUCT signature, not a method named "new" —
// `"new"(…): X` survives the round-trip. Accessors keep their get/set shape (a get-only static
// stays read-only through `typeof Mixin`); an auto-accessor is a plain writable property.
function createFactoryStaticsLiteral(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration
): ts.TypeLiteralNode {
    const factory = tsInstance.factory

    const memberName = (name: ts.PropertyName): ts.PropertyName => {
        if (tsInstance.isIdentifier(name) && name.text === "new") {
            return factory.createStringLiteral("new")
        }

        return deepCloneNode(tsInstance, name)
    }
    const staticType = staticAnnotationCloner(tsInstance, declaration)
    const memberType = (type: ts.TypeNode | undefined): ts.TypeNode => type === undefined
        ? factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword)
        : staticType(type)

    return factory.createTypeLiteralNode(declaration.members.flatMap((member, index): ts.TypeElement[] => {
        if (!hasModifier(tsInstance, member, tsInstance.SyntaxKind.StaticKeyword) ||
            member.name === undefined ||
            tsInstance.isPrivateIdentifier(member.name)
        ) {
            return []
        }

        if (tsInstance.isPropertyDeclaration(member)) {
            const readonly = !hasModifier(tsInstance, member, tsInstance.SyntaxKind.AccessorKeyword) &&
                hasModifier(tsInstance, member, tsInstance.SyntaxKind.ReadonlyKeyword)

            return [ factory.createPropertySignature(
                readonly ? [ factory.createToken(tsInstance.SyntaxKind.ReadonlyKeyword) ] : undefined,
                memberName(member.name),
                member.questionToken === undefined ? undefined : deepCloneNode(tsInstance, member.questionToken),
                memberType(member.type)
            ) ]
        }

        if (tsInstance.isMethodDeclaration(member)) {
            // Only the preceding overload signatures are callable. TypeScript independently
            // checks adjacency, names and implementation compatibility in the class body.
            const previous = declaration.members[index - 1]
            if (member.body && previous && tsInstance.isMethodDeclaration(previous) && !previous.body &&
                hasModifier(tsInstance, previous, tsInstance.SyntaxKind.StaticKeyword)) {
                return []
            }

            return [ factory.createMethodSignature(
                undefined,
                memberName(member.name),
                member.questionToken === undefined ? undefined : deepCloneNode(tsInstance, member.questionToken),
                member.typeParameters?.map((typeParameter) => deepCloneNode(tsInstance, typeParameter)),
                factorySignatureParameters(tsInstance, member.parameters, staticType),
                memberType(member.type)
            ) ]
        }

        if (tsInstance.isGetAccessorDeclaration(member)) {
            return [ factory.createGetAccessorDeclaration(
                undefined,
                memberName(member.name),
                [],
                memberType(member.type),
                undefined
            ) ]
        }

        if (tsInstance.isSetAccessorDeclaration(member)) {
            return [ factory.createSetAccessorDeclaration(
                undefined,
                memberName(member.name),
                factorySignatureParameters(tsInstance, member.parameters, staticType),
                undefined
            ) ]
        }

        return []
    }))
}

// Heritage of the factory's inner runtime class: `extends base`, plus the mixin's own
// `implements` contracts. The `implements` clause is type-only (erased in JS), so it
// adds no runtime code — but it makes the checker verify the *real* runtime body against
// each contract, the check the value-cast (`as unknown as`) otherwise erases. `base` is
// typed `AnyConstructor<RequiredBase & deps>`, so members the contract inherits from the
// required base / dependencies are satisfied through `extends base`, exactly as source
// view's real class is. Works uniformly for generic and non-generic mixins (the mixin's
// type parameters are in scope inside the factory).
function mixinFactoryHeritageClauses(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration
): ts.HeritageClause[] {
    const factory       = tsInstance.factory
    const contracts     = implementsTypes(tsInstance, declaration)
    const extendsClause = factory.createHeritageClause(tsInstance.SyntaxKind.ExtendsKeyword, [
        factory.createExpressionWithTypeArguments(factory.createIdentifier("base"), undefined)
    ])

    if (contracts.length === 0) {
        return [ extendsClause ]
    }

    return [
        extendsClause,
        factory.createHeritageClause(
            tsInstance.SyntaxKind.ImplementsKeyword,
            contracts.map((contract) => cloneExpressionWithTypeArguments(tsInstance, contract))
        )
    ]
}

// The factory's inner class inherits the base parameter's statics, so its own static type is
// not the public mixin type callers see (that one carries the generated `.new`, the
// construction brand and `mix`). In source view the mixin stays a real class and `this` in a
// static context IS the public type, so emit must give the receiver the same type — otherwise
// passing `this` where `typeof Mixin` is expected passes `tsc --noEmit` and fails `tsc`.
// Every static context can run on the public mixin or a subclass: methods, accessors and
// static blocks bind ONE receiver at the top of their body (a single binding keeps control-flow
// narrowing across repeated reads of its properties); field initializers and parameter
// defaults have no body to bind in, so each `this` there is cast in place.
function typeStaticReceiver(
    tsInstance: TypeScript,
    member: ts.ClassElement,
    receiverType: ts.Identifier
): ts.ClassElement {
    const factory = tsInstance.factory

    if (tsInstance.isClassStaticBlockDeclaration(member)) {
        const body = bindStaticReceiver(tsInstance, member.body, receiverType)

        return body === member.body ? member : factory.updateClassStaticBlockDeclaration(member, body)
    }

    if (!hasModifier(tsInstance, member, tsInstance.SyntaxKind.StaticKeyword)) {
        return member
    }

    if (tsInstance.isPropertyDeclaration(member)) {
        const initializer = member.initializer === undefined
            ? undefined
            : castStaticReceiver(tsInstance, member.initializer, receiverType)

        return initializer === member.initializer
            ? member
            : factory.updatePropertyDeclaration(
                member,
                member.modifiers,
                member.name,
                member.questionToken ?? member.exclamationToken,
                member.type,
                initializer
            )
    }

    if (!tsInstance.isMethodDeclaration(member) && !tsInstance.isAccessor(member)) {
        return member
    }

    const parameters = tsInstance.visitNodes(
        member.parameters,
        (node) => {
            const parameter   = node as ts.ParameterDeclaration
            const initializer = parameter.initializer === undefined
                ? undefined
                : castStaticReceiver(tsInstance, parameter.initializer, receiverType)

            return initializer === parameter.initializer
                ? parameter
                : factory.updateParameterDeclaration(
                    parameter,
                    parameter.modifiers,
                    parameter.dotDotDotToken,
                    parameter.name,
                    parameter.questionToken,
                    parameter.type,
                    initializer
                )
        },
        tsInstance.isParameter
    )
    const body = member.body === undefined ? undefined : bindStaticReceiver(tsInstance, member.body, receiverType)

    if (parameters === member.parameters && body === member.body) {
        return member
    }

    if (tsInstance.isMethodDeclaration(member)) {
        return factory.updateMethodDeclaration(
            member,
            member.modifiers,
            member.asteriskToken,
            member.name,
            member.questionToken,
            member.typeParameters,
            parameters,
            member.type,
            body
        )
    }

    return tsInstance.isGetAccessorDeclaration(member)
        ? factory.updateGetAccessorDeclaration(member, member.modifiers, member.name, parameters, member.type, body)
        : factory.updateSetAccessorDeclaration(member, member.modifiers, member.name, parameters, body)
}

// `const __receiver = this as Receiver`, inserted after the directive prologue, with every
// `this` of the body's own scope read through it.
function bindStaticReceiver(tsInstance: TypeScript, body: ts.Block, receiverType: ts.Identifier): ts.Block {
    const factory   = tsInstance.factory
    const receiver  = factory.createUniqueName("__receiver")
    const reference = (node: ts.Node) => preserveTextRange(tsInstance, cloneNode(tsInstance, receiver), node)
    // In a type query TypeScript parses `this` as an identifier, including in `typeof this.key`.
    const typeQueryName = (name: ts.EntityName): ts.EntityName => tsInstance.isQualifiedName(name)
        ? factory.updateQualifiedName(name, typeQueryName(name.left), name.right)
        : reference(name)

    const rewritten = replaceStaticThis(tsInstance, body, reference, (query, visit) => {
        return factory.updateTypeQueryNode(query, typeQueryName(query.exprName), tsInstance.visitNodes(query.typeArguments, visit, tsInstance.isTypeNode))
    })

    if (rewritten === body) {
        return body
    }

    const binding        = factory.createVariableStatement(undefined, factory.createVariableDeclarationList(
        [
            factory.createVariableDeclaration(
                receiver,
                undefined,
                undefined,
                factory.createAsExpression(factory.createThis(), factory.createTypeReferenceNode(receiverType))
            )
        ],
        tsInstance.NodeFlags.Const
    ))
    const statements     = [ ...rewritten.statements ]
    const firstStatement = statements.findIndex((statement) =>
        !tsInstance.isExpressionStatement(statement) || !tsInstance.isStringLiteral(statement.expression))

    statements.splice(firstStatement === -1 ? statements.length : firstStatement, 0, binding)

    return factory.updateBlock(rewritten, statements)
}

// `(this as Receiver)` for every `this` of the enclosing static scope; `typeof this.a.b`
// becomes `Receiver["a"]["b"]` (an instantiation expression keeps its query unchanged).
function castStaticReceiver<Node extends ts.Node>(tsInstance: TypeScript, node: Node, receiverType: ts.Identifier): Node {
    const factory        = tsInstance.factory
    const receiverTypeOf = (name: ts.EntityName): ts.TypeNode => tsInstance.isQualifiedName(name)
        ? factory.createIndexedAccessTypeNode(
            receiverTypeOf(name.left),
            factory.createLiteralTypeNode(factory.createStringLiteral(name.right.text))
        )
        : factory.createTypeReferenceNode(receiverType)

    return replaceStaticThis(
        tsInstance,
        node,
        (keyword) => factory.createParenthesizedExpression(factory.createAsExpression(
            preserveTextRange(tsInstance, factory.createThis(), keyword),
            factory.createTypeReferenceNode(receiverType)
        )),
        (query, visit) => query.typeArguments === undefined
            ? receiverTypeOf(query.exprName)
            : factory.updateTypeQueryNode(query, query.exprName, tsInstance.visitNodes(query.typeArguments, visit, tsInstance.isTypeNode))
    )
}

// Rewrites the `this` that belongs to the scope `node` is evaluated in. A non-arrow function
// (or a nested class body) has its own `this`; only the parts of it evaluated in the
// enclosing scope — computed names and heritage expressions — are visited.
function replaceStaticThis<Node extends ts.Node>(
    tsInstance: TypeScript,
    node: Node,
    expression: (keyword: ts.Node) => ts.Expression,
    typeQuery: (query: ts.TypeQueryNode, visit: ts.Visitor) => ts.TypeNode
): Node {
    const thisRooted = (name: ts.EntityName): boolean => tsInstance.isQualifiedName(name)
        ? thisRooted(name.left)
        : name.text === "this"

    const result = tsInstance.transform(node, [ (context) => {
        const visitComputedNames: ts.Visitor = (child) => {
            return tsInstance.isComputedPropertyName(child) ? visit(child) : child
        }
        const visit: ts.Visitor              = (current) => {
            if (current.kind === tsInstance.SyntaxKind.ThisKeyword) {
                return expression(current)
            }
            if (tsInstance.isTypeQueryNode(current) && thisRooted(current.exprName)) {
                return typeQuery(current, visit)
            }
            if (tsInstance.isClassLike(current)) {
                return tsInstance.visitEachChild(
                    current,
                    (child) => {
                        return tsInstance.isHeritageClause(child)
                            ? visit(child)
                            : tsInstance.isClassElement(child)
                                ? tsInstance.visitEachChild(child, visitComputedNames, context)
                                : child
                    },
                    context
                )
            }
            if (bindsOwnThis(tsInstance, current)) {
                return tsInstance.visitEachChild(current, visitComputedNames, context)
            }

            return tsInstance.visitEachChild(current, visit, context)
        }

        return (root) => visit(root) as Node
    } ])
    const rewritten = result.transformed[0]

    result.dispose()

    return rewritten
}

function mixinRuntimeMembers(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    declaration: ts.ClassDeclaration,
    options: TransformOptions
): ts.NodeArray<ts.ClassElement> {
    const members = tsInstance.factory.createNodeArray(declaration.members.filter((member) => {
        if (hasModifier(tsInstance, member, tsInstance.SyntaxKind.AbstractKeyword) ||
            hasModifier(tsInstance, member, tsInstance.SyntaxKind.PrivateKeyword) ||
            hasModifier(tsInstance, member, tsInstance.SyntaxKind.ProtectedKeyword) ||
            isNamedClassElement(member) && tsInstance.isPrivateIdentifier(member.name)
        ) {
            return false
        }

        return isSupportedMixinClassMember(tsInstance, member)
    }))

    // The mixin's own constructor is preserved (the declaration is allowed). The factory wraps it
    // as `class extends base`, so a constructor written without `super()` (the source mixin has no
    // `extends`) needs a synthetic no-arg `super()` to be a valid derived constructor and to chain
    // through the linearized bases — the same convention as consumer constructors.
    const withSuper = addSyntheticSuperCallToConstructors(tsInstance, sourceFile, members, true)

    return fillMissedInitializers(tsInstance, withSuper, options)
}

export function asMixinFactory(tsInstance: TypeScript, expression: ts.Expression): ts.Expression {
    return tsInstance.factory.createAsExpression(
        tsInstance.factory.createAsExpression(
            expression,
            tsInstance.factory.createKeywordTypeNode(tsInstance.SyntaxKind.UnknownKeyword)
        ),
        tsInstance.factory.createTypeReferenceNode(mixinFactoryLocalName, undefined)
    )
}

// Static type cast for a mixin value. Non-generic mixins use the shared
// `MixinClassValue<Instance, typeof factory[, RequiredBase]>` alias (collapsing
// the constructor + ClassStatics + `mix` intersection that otherwise dominates
// emitted output). `& RuntimeMixinClass` stays a visible sibling so the .d.ts
// mixin marker is unchanged. Generic mixins keep the inline form, since their
// constructor and `mix` capture the mixin's own type parameters.
export function createMixinValueCastType(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration,
    ref: ResolvedMixinRef,
    typeParameters: ts.TypeParameterDeclaration[] | undefined,
    dependencyRefs: ResolvedMixinRef[],
    constructionNewType?: ts.TypeNode
): ts.TypeNode {
    const factory           = tsInstance.factory
    const instanceType      = factory.createTypeReferenceNode(
        ref.className,
        typeParameters?.map((typeParameter) => {
            return factory.createTypeReferenceNode(typeParameter.name, undefined)
        })
    )
    const factoryReturnType = factory.createTypeReferenceNode("ReturnType", [
        factory.createTypeQueryNode(factory.createIdentifier(ref.localFactoryName))
    ])
    const requiredBase      = requiredBaseType(tsInstance, declaration)
    const metadataTypes     = createMixinMetadataTypes(tsInstance, declaration, dependencyRefs)

    if (typeParameters !== undefined) {
        // A generic CONSTRUCTION mixin: the generated `"new"<T>` comes first (so it wins over
        // anything inherited), and the permissive construct is swapped for the branded one —
        // direct `new Mixin<T>()` is a type error, exactly like the non-generic form below.
        const constructSignature = constructionNewType !== undefined
            ? factory.createParenthesizedType(brandedConstructSignatureType(
                tsInstance,
                instanceType,
                typeParameters.map((typeParameter) => stripVarianceAnnotations(tsInstance, typeParameter))
            ))
            : factory.createParenthesizedType(factory.createConstructorTypeNode(
                undefined,
                typeParameters.map((typeParameter) => stripVarianceAnnotations(tsInstance, typeParameter)),
                [ factory.createParameterDeclaration(
                    undefined,
                    factory.createToken(tsInstance.SyntaxKind.DotDotDotToken),
                    "args",
                    undefined,
                    factory.createArrayTypeNode(factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword))
                ) ],
                instanceType
            ))

        // A generic CONSTRUCTION mixin drops the `new` inherited through the factory statics
        // (the base parameter carries the required base's static side, so `ReturnType<factory>`
        // inherits the permissive `Base.new` — it would win overload fallback next to the
        // generated `"new"<T>`), mirroring the non-generic `ConstructionMixinClassValue` omit.
        const factoryStatics = factory.createTypeReferenceNode(classStaticsLocalName, [ factoryReturnType ])
        // Like a native generic class, Box<T> has a single prototype of type Box<any>.
        const prototypeType = factory.createTypeReferenceNode(
            ref.className,
            typeParameters.map(() => factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword))
        )

        return factory.createIntersectionTypeNode([
            ...(constructionNewType !== undefined ? [ constructionNewType ] : []),
            constructSignature,
            constructionNewType === undefined
                ? factoryStatics
                : factory.createTypeReferenceNode("Omit", [
                    factoryStatics,
                    factory.createLiteralTypeNode(factory.createStringLiteral("new"))
                ]),
            factory.createTypeLiteralNode([ factory.createPropertySignature(
                [ factory.createToken(tsInstance.SyntaxKind.ReadonlyKeyword) ],
                "mix",
                undefined,
                createMixinApplySignature(tsInstance, declaration, typeParameters, instanceType, factoryReturnType)
            ) ]),
            ...metadataTypes,
            factory.createTypeLiteralNode([ factory.createPropertySignature(
                [ factory.createToken(tsInstance.SyntaxKind.ReadonlyKeyword) ],
                "prototype",
                undefined,
                prototypeType
            ) ])
        ])
    }

    const requiredBaseArgs = requiredBase === undefined
        ? []
        : [ heritageTypeToTypeReference(tsInstance, requiredBase) ]

    // A construction (Base-deriving) mixin: direct `new Mixin(...)` is a type error (construction
    // goes through the static `.new`), exactly like a construction consumer. The bare construct
    // signature is dropped (`ConstructionMixinClassValue`) and a poisoned, brand-carrying construct
    // is added instead. A base-less / required-base (non-package-Base) mixin keeps the permissive
    // `MixinClassValue` construct, so its direct `new` stays allowed.
    if (constructionNewType !== undefined) {
        return factory.createIntersectionTypeNode([
            // The mixin's own static `.new` comes first so it wins over the `Base.new` inherited
            // through the value, and the branded construct poisons `new Mixin(...)`.
            constructionNewType,
            brandedConstructSignatureType(tsInstance, instanceType),
            factory.createTypeReferenceNode(constructionMixinClassValueLocalName, [
                instanceType,
                factory.createTypeQueryNode(factory.createIdentifier(ref.localFactoryName)),
                ...requiredBaseArgs
            ]),
            ...metadataTypes
        ])
    }

    return factory.createIntersectionTypeNode([
        factory.createTypeReferenceNode(mixinClassValueLocalName, [
            instanceType,
            factory.createTypeQueryNode(factory.createIdentifier(ref.localFactoryName)),
            ...requiredBaseArgs
        ]),
        ...metadataTypes
    ])
}

// The mixin value's own metadata statics, shared by both planes: its `RuntimeMixinClass`
// marker plus, for a mixin with no own `extends`, a `[base]` property recovered from the
// direct dependencies. Neither plane inherits the dependencies' markers through their
// statics: the emit factory strips them for declaration emit (TS4023/TS4025), and source
// view strips them so its value type matches. The inherited `[base]` is written as indexed
// access into the dependency values, so it is nameable even when their required base is
// private. The bare own marker stays: the declaration reader follows the published
// interface edges to resolve transitive base constraints.
export function createMixinMetadataTypes(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration,
    dependencyRefs: readonly ResolvedMixinRef[]
): ts.TypeNode[] {
    const factory                      = tsInstance.factory
    const inheritedBaseTypes           = requiredBaseType(tsInstance, declaration) === undefined
        ? dependencyRefs.flatMap(({ localValueName }) => localValueName === undefined ? [] : [
            factory.createIndexedAccessTypeNode(
                factory.createTypeQueryNode(dottedNameToEntityName(tsInstance, localValueName)),
                factory.createTypeQueryNode(factory.createIdentifier(metadataBaseLocalName))
            )
        ])
        : []
    const metadataTypes: ts.TypeNode[] = [ createRuntimeMixinClassType(tsInstance, declaration) ]

    if (inheritedBaseTypes.length > 0) {
        metadataTypes.push(factory.createTypeLiteralNode([
            factory.createPropertySignature(
                [ factory.createToken(tsInstance.SyntaxKind.ReadonlyKeyword) ],
                factory.createComputedPropertyName(factory.createIdentifier(metadataBaseLocalName)),
                undefined,
                intersectionOrSingle(tsInstance, inheritedBaseTypes)
            )
        ]))
    }

    return metadataTypes
}

export function createRuntimeMixinClassType(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration
): ts.TypeReferenceNode {
    const requiredBase = requiredBaseType(tsInstance, declaration)

    return tsInstance.factory.createTypeReferenceNode(
        runtimeMixinClassLocalName,
        requiredBase === undefined
            ? undefined
            // The required-base argument is only the `[base]` marker of
            // `RuntimeMixinClass` (consumer enforcement lives in the generated
            // `interface … extends RequiredBase`, the `mix` signature, and
            // consumer-diagnostics — not here). A required base that forwards the
            // mixin's own type parameter (`@mixin class M<T> extends Base<T>`) would
            // otherwise leak `T` into a position with no enclosing generic scope:
            // emit's top-level value-cast intersection (TS2304 "Cannot find name 'T'")
            // and source view's `$base` base-class *expression* (TS2562 "Base class
            // expressions cannot reference class type parameters"). Erase forwarded
            // type-parameter references to `any` so the marker stays well-formed in
            // both paths; non-forwarded arguments (`Base<string>`) keep their precision.
            : [ eraseOwnTypeParameterReferences(
                tsInstance,
                heritageTypeToTypeReference(tsInstance, requiredBase),
                declaration.typeParameters
            ) ]
    )
}

// Replace every bare reference to one of `typeParameters` inside `typeNode` with
// `any`. Used to keep the mixin's own type parameters out of type positions that
// cannot bind them (see createRuntimeMixinClassType).
function eraseOwnTypeParameterReferences(
    tsInstance: TypeScript,
    typeNode: ts.TypeNode,
    typeParameters: ts.NodeArray<ts.TypeParameterDeclaration> | undefined
): ts.TypeNode {
    if (typeParameters === undefined || typeParameters.length === 0) {
        return typeNode
    }

    const names = new Set(typeParameters.map((typeParameter) => typeParameter.name.text))

    return rewriteTypeReferences(tsInstance, typeNode, (name) =>
        names.has(name) ? tsInstance.factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword) : undefined)
}

// The emitted instance interface extends the required base and the applied MIXINS only.
// A plain contract in `implements` is a check, as on any class: the factory's runtime class
// carries the same `implements` clause (TS2420 on a missing member), while extending the
// contract here would give the instance type members its body never declared — optional
// ones on valid code, and a missing required one published in the `.d.ts` of a build that
// failed. It would also put the contract where the declaration reader looks for the
// required base.
export function interfaceHeritageClauses(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration,
    context: FileMixinContext
): ts.HeritageClause[] | undefined {
    const requiredBase = requiredBaseType(tsInstance, declaration)
    const types        = [
        ...(requiredBase === undefined ? [] : [ cloneExpressionWithTypeArguments(tsInstance, requiredBase) ]),
        ...reduceTransitiveMixinHeritageTypes(tsInstance, context, localMixinHeritageTypes(tsInstance, declaration, context))
    ]

    if (types.length === 0) {
        return undefined
    }

    return [ tsInstance.factory.createHeritageClause(tsInstance.SyntaxKind.ExtendsKeyword, types) ]
}

export function exportModifiersOf(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration
): ts.Modifier[] | undefined {
    if (!hasModifier(tsInstance, declaration, tsInstance.SyntaxKind.ExportKeyword) ||
        hasModifier(tsInstance, declaration, tsInstance.SyntaxKind.DefaultKeyword)
    ) {
        return undefined
    }

    return [ tsInstance.factory.createToken(tsInstance.SyntaxKind.ExportKeyword) ]
}

// Factory base parameter: the INSTANCE side (`AnyConstructor`, or
// `AnyConstructor<Req & Dep1<...>>`) intersected with the STATIC sides of the required base
// and the dependencies (`& ClassStatics<typeof Req> & Omit<ClassStatics<typeof Dep>, "mix">`),
// mirroring the source-view `$base` cast. The instance side gives the body typed
// `super.<member>` / `this.<member>` access; the static side gives a `static` body typed
// `super.<baseStatic>` access AND turns on the checker's static-side extends check (TS2417) —
// both exactly as source view always had them. A dependency's framework `mix` is excluded for
// the same reason as in the source-view cast: the mixin's own value provides its own `.mix`.
// The static side uses `typeof <value>`, so statics never thread the mixin's type parameters
// (a class's static side cannot reference them anyway — TS2302) — a generic required base
// contributes its raw uninstantiated static side.
//
// `replaceDependencyStaticNew` — a construction mixin declaring its OWN `static new`: the
// DEPENDENCIES' typed `new` is dropped from their statics (the consumer rule — Construction
// invariant #3 — applied to a mixin: a dependency's `new(props?: DepConfig)` would TS2417
// against the user's factory signature). `super.new(...)` in that factory then resolves to
// the required base's `new`; with no required base of its own (the mixin reaches `Base`
// through a dependency) the permissive stand-in takes its place.
function createBaseParameter(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration,
    context: FileMixinContext,
    replaceDependencyStaticNew = false
): ts.ParameterDeclaration {
    const factory            = tsInstance.factory
    const requiredBase       = requiredBaseType(tsInstance, declaration)
    const dependencyHeritage = localMixinHeritageTypes(tsInstance, declaration, context)

    const dependencyTypes = [
        ...(requiredBase === undefined
            ? []
            : [ heritageTypeToTypeReference(tsInstance, requiredBase) ]),
        ...dependencyHeritage.map((heritageType) => heritageTypeToTypeReference(tsInstance, heritageType))
    ]

    const baseInstanceType =
        dependencyTypes.length === 0 ? undefined :
        dependencyTypes.length === 1 ? dependencyTypes[0] :
            factory.createIntersectionTypeNode(dependencyTypes)

    const constructorType = factory.createTypeReferenceNode(
        anyConstructorLocalName,
        baseInstanceType === undefined ? undefined : [ baseInstanceType ]
    )

    const staticsTypes = [
        ...baseStaticsTypes(tsInstance, declaration, context, [], replaceDependencyStaticNew ? [ "new" ] : []),
        ...(replaceDependencyStaticNew && requiredBase === undefined ? [ permissiveStaticNewType(tsInstance) ] : [])
    ]

    return factory.createParameterDeclaration(
        undefined,
        undefined,
        "base",
        undefined,
        staticsTypes.length === 0
            ? constructorType
            : factory.createIntersectionTypeNode([ constructorType, ...staticsTypes ])
    )
}

// The STATIC sides the factory's base parameter carries — the required base's statics plus
// each dependency's — shared verbatim by the factory's RETURN annotation (the runtime class
// inherits exactly these through `extends base`, so the annotation must re-state them or the
// mixin value would lose the inherited statics).
function baseStaticsTypes(
    tsInstance: TypeScript,
    declaration: ts.ClassDeclaration,
    context: FileMixinContext,
    // Keys to EXCLUDE from the inherited statics — the class's own static names, when the
    // caller models class-semantics SHADOWING (the return annotation). The base parameter
    // passes none: inside the factory `super.<baseStatic>` must keep seeing the base's own.
    shadowedNames: readonly string[] = [],
    // Keys to exclude from the DEPENDENCY statics only (the required base keeps them) —
    // see `createBaseParameter`'s `replaceDependencyStaticNew`.
    dependencyShadowedNames: readonly string[] = [],
    // How a dependency's statics are written — see `createFactoryStaticsType`.
    dependencyStatics: DependencyStaticsForm = "omit"
): ts.TypeNode[] {
    const factory            = tsInstance.factory
    const requiredBase       = requiredBaseType(tsInstance, declaration)
    const dependencyHeritage = localMixinHeritageTypes(tsInstance, declaration, context)
    // Built FRESH per use site — a type node cannot appear in two tree positions.
    const shadowedLiterals           = (): ts.TypeNode[] => shadowedNames.map((name) => {
        return factory.createLiteralTypeNode(factory.createStringLiteral(name))
    })
    const dependencyShadowedLiterals = (): ts.TypeNode[] => dependencyShadowedNames
        .filter((name) => !shadowedNames.includes(name))
        .map((name) => factory.createLiteralTypeNode(factory.createStringLiteral(name)))

    return [
        ...(requiredBase === undefined
            ? []
            : [ wrapInOmit(
                tsInstance,
                factory.createTypeReferenceNode(classStaticsLocalName, [
                    factory.createTypeQueryNode(expressionToEntityName(tsInstance, requiredBase.expression))
                ]),
                shadowedLiterals()
            ) ]),
        // A dependency's statics also drop the framework marker symbols (`keyof
        // RuntimeMixinClass`): the class inside the factory inherits its static side from this
        // parameter type, and DECLARATION emit expands that static side structurally — a
        // symbol-keyed marker there needs the runtime module's `factory`/`requirements`/`base`
        // names, which the user's file cannot name (TS4023/TS4025 on the exported factory).
        ...localMixinRefs(tsInstance, context, dependencyHeritage)
            .filter((ref) => ref.localValueName !== undefined)
            .map((ref) => {
                const value   = (): ts.TypeQueryNode =>
                    factory.createTypeQueryNode(dottedNameToEntityName(tsInstance, ref.localValueName as string))
                const omitted = [
                    factory.createLiteralTypeNode(factory.createStringLiteral("mix")),
                    factory.createTypeOperatorNode(
                        tsInstance.SyntaxKind.KeyOfKeyword,
                        factory.createTypeReferenceNode(runtimeMixinClassLocalName, undefined)
                    ),
                    ...shadowedLiterals(),
                    ...dependencyShadowedLiterals()
                ]

                return dependencyStatics === "omit"
                    ? factory.createTypeReferenceNode("Omit", [
                        factory.createTypeReferenceNode(classStaticsLocalName, [ value() ]),
                        factory.createUnionTypeNode(omitted)
                    ])
                    : mappedStaticsType(tsInstance, value, omitted)
            })
    ]
}

type DependencyStaticsForm = "omit" | "mapped"

// `{ [P in keyof typeof Dep as Exclude<P, "prototype" | omitted>]: (typeof Dep)[P] }`
function mappedStaticsType(
    tsInstance: TypeScript,
    value: () => ts.TypeQueryNode,
    omitted: readonly ts.TypeNode[]
): ts.MappedTypeNode {
    const factory = tsInstance.factory
    const key     = "Key"

    return factory.createMappedTypeNode(
        undefined,
        factory.createTypeParameterDeclaration(
            undefined,
            key,
            factory.createTypeOperatorNode(tsInstance.SyntaxKind.KeyOfKeyword, value())
        ),
        factory.createTypeReferenceNode("Exclude", [
            factory.createTypeReferenceNode(key, undefined),
            factory.createUnionTypeNode([
                factory.createLiteralTypeNode(factory.createStringLiteral("prototype")),
                ...omitted
            ])
        ]),
        undefined,
        factory.createIndexedAccessTypeNode(value(), factory.createTypeReferenceNode(key, undefined)),
        undefined
    )
}

// `Omit<type, k1 | k2 | …>`, or the type untouched when there is nothing to omit.
function wrapInOmit(
    tsInstance: TypeScript,
    type: ts.TypeNode,
    keys: readonly ts.TypeNode[]
): ts.TypeNode {
    if (keys.length === 0) {
        return type
    }

    const factory = tsInstance.factory

    return factory.createTypeReferenceNode("Omit", [
        type,
        keys.length === 1 ? keys[0] : factory.createUnionTypeNode([ ...keys ])
    ])
}
