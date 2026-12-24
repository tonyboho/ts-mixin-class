import type * as ts from "typescript"
import { preserveTextRange } from "./text-range.js"
import { cloneNode, type TypeScript } from "./util.js"

// The parameters of a signature without a body (an interface member, a type literal member, a
// constructor type), copied from an implementation.
//
// A parameter with a default becomes optional. Before a required parameter it cannot
// (TS1016): there it accepts `undefined` but still occupies an argument.
//
// `clone` supplies the copies: the plane that shares nodes and the one that must not
// (AGENTS.md, source-view invariant #1) clone differently.
export function bodylessSignatureParameters(
    tsInstance: TypeScript,
    signature: ts.SignatureDeclaration,
    clone: <Node extends ts.Node>(node: Node) => Node,
    cloneType: (type: ts.TypeNode) => ts.TypeNode = clone
): ts.ParameterDeclaration[] {
    const factory          = tsInstance.factory
    const { parameters }   = signature
    const requiredCount    = parameters.reduce(
        (count, param, i) =>
            param.initializer || param.questionToken || param.dotDotDotToken ? count : i + 1,
        0
    )
    const acceptsUndefined = (index: number): boolean =>
        parameters[index].initializer !== undefined && index < requiredCount
    const names            = bodylessParameterNames(tsInstance, signature, clone, acceptsUndefined)

    return parameters.map((param, i) => {
        const type     = param.type === undefined
            ? factory.createKeywordTypeNode(tsInstance.SyntaxKind.AnyKeyword)
            : cloneType(param.type)
        const optional = param.questionToken !== undefined || param.initializer !== undefined && i >= requiredCount

        return factory.createParameterDeclaration(
            undefined,
            param.dotDotDotToken === undefined ? undefined : clone(param.dotDotDotToken),
            names[i],
            optional ? factory.createToken(tsInstance.SyntaxKind.QuestionToken) : undefined,
            // A pattern kept for a `typeof` cannot destructure `undefined`.
            acceptsUndefined(i) && tsInstance.isIdentifier(names[i])
                ? factory.createUnionTypeNode([ type, factory.createKeywordTypeNode(tsInstance.SyntaxKind.UndefinedKeyword) ])
                : type
        )
    })
}

// A destructuring pattern is legal in such a signature, but two things inside it are not:
// - an initializer (`{ b = 1 }`, `[ a = 1 ]`) is TS2371;
// - a renaming (`{ a: x }`) is TS2842, unless the signature itself refers to it (`typeof x`).
//
// Initializers are dropped, as declaration emit does. A renaming becomes the shorthand `{ a }`,
// or goes away together with its element when the key cannot be a binding name of its own; a
// pattern left with nothing to bind becomes a plain name. So does a pattern that would
// destructure `undefined` without its default (TS2339): a nested `{ o: { a } = {…} }` becomes
// `{ o }`, a whole parameter a plain name. Whatever the signature refers to stays: replacing
// it would leave the `typeof` unresolved.
function bodylessParameterNames(
    tsInstance: TypeScript,
    signature: ts.SignatureDeclaration,
    clone: <Node extends ts.Node>(node: Node) => Node,
    acceptsUndefined: (index: number) => boolean
): ts.BindingName[] {
    const names = signature.parameters.map((parameter) => clone(parameter.name))

    if (names.every((name) => tsInstance.isIdentifier(name))) {
        return names
    }

    const factory    = tsInstance.factory
    const referenced = typeQueryNames(tsInstance, signature)
    // A name introduced here must neither repeat a parameter nor capture a `typeof` that
    // means a declaration outside the signature.
    const taken = new Set([
        ...referenced,
        ...names.flatMap((name) => collectBoundNames(tsInstance, name))
    ])

    const isReferenced = (name: ts.BindingName): boolean =>
        collectBoundNames(tsInstance, name).some((bound) => referenced.has(bound))

    const claim = (name: string): boolean => !taken.has(name) && taken.add(name) !== undefined

    // Undefined when nothing the pattern bound is left. A pattern the user wrote empty stays.
    const bindingName = (name: ts.BindingName): ts.BindingName | undefined => {
        if (tsInstance.isIdentifier(name) || name.elements.length === 0) {
            return name
        }

        if (tsInstance.isArrayBindingPattern(name)) {
            // Positions matter: a dropped element leaves a hole.
            const elements = name.elements.map((element) => tsInstance.isOmittedExpression(element)
                ? element
                : bindingElement(element) ?? factory.createOmittedExpression())

            return elements.every((element) => tsInstance.isOmittedExpression(element)) &&
                !name.elements.every((element) => tsInstance.isOmittedExpression(element))
                ? undefined
                : factory.updateArrayBindingPattern(name, elements)
        }

        const elements = name.elements.flatMap((element) => bindingElement(element) ?? [])

        return elements.length === 0 ? undefined : factory.updateObjectBindingPattern(name, elements)
    }

    const bindingElement = (element: ts.BindingElement): ts.BindingElement | undefined => {
        const { propertyName } = element
        const illegal          = tsInstance.isIdentifier(element.name)
            ? propertyName !== undefined
            : element.initializer !== undefined

        if (illegal && !isReferenced(element.name)) {
            collectBoundNames(tsInstance, element.name).forEach((name) => taken.delete(name))

            // The shorthand takes the key's range, not the element's: an error on an unknown key is
            // reported for the member and for this copy, and `tsc` merges only identical ones.
            return propertyName !== undefined && isBindableKey(tsInstance, propertyName) && claim(propertyName.text)
                ? preserveTextRange(
                    tsInstance,
                    factory.createBindingElement(undefined, undefined, cloneNode(tsInstance, propertyName)),
                    propertyName
                )
                : undefined
        }

        const name = bindingName(element.name)

        return name === undefined
            ? undefined
            : factory.updateBindingElement(element, element.dotDotDotToken, propertyName, name, undefined)
    }

    const plainName = (index: number): ts.Identifier => {
        let name = `arg${index}`

        while (!claim(name)) {
            name = `_${name}`
        }

        return factory.createIdentifier(name)
    }

    return names.map((name, index) =>
        !tsInstance.isIdentifier(name) && acceptsUndefined(index) && !isReferenced(name)
            ? plainName(index)
            : bindingName(name) ?? plainName(index))
}

// The names a `typeof` in the signature's own types starts from.
function typeQueryNames(tsInstance: TypeScript, signature: ts.SignatureDeclaration): Set<string> {
    const names = new Set<string>()
    const visit = (node: ts.Node): void => {
        if (tsInstance.isTypeQueryNode(node) && !tsInstance.isImportTypeNode(node.exprName)) {
            let name = node.exprName

            while (tsInstance.isQualifiedName(name)) {
                name = name.left
            }

            names.add(name.text)
        }

        tsInstance.forEachChild(node, visit)
    }

    signature.typeParameters?.forEach(visit)
    signature.parameters.forEach((parameter) => parameter.type !== undefined && visit(parameter.type))

    if (signature.type !== undefined) {
        visit(signature.type)
    }

    return names
}

function collectBoundNames(tsInstance: TypeScript, name: ts.BindingName): string[] {
    return tsInstance.isIdentifier(name)
        ? [ name.text ]
        : name.elements.flatMap((element) => tsInstance.isOmittedExpression(element)
            ? []
            : collectBoundNames(tsInstance, element.name))
}

// Whether a property key may also be a parameter name in a class body, which is strict code:
// `{ default: x }` has no shorthand form.
function isBindableKey(tsInstance: TypeScript, key: ts.PropertyName): key is ts.Identifier {
    if (!tsInstance.isIdentifier(key) || [ "arguments", "await", "eval" ].includes(key.text)) {
        return false
    }

    const keyword = tsInstance.identifierToKeywordKind(key)

    return keyword === undefined || keyword > tsInstance.SyntaxKind.LastFutureReservedWord
}
