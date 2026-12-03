import type * as ts from "typescript"

import { hasConstructionBrand } from "./construction-brand.js"
import type { TypeScript } from "./util.js"

export const sourceViewFactories = new WeakSet<ts.MethodDeclaration>()

// Resolve user expressions in the checked tree. TS2345 spans the argument, while
// TS2322 on a variable initializer spans the variable name.
function comparisonExpression(
    tsInstance: TypeScript,
    file: ts.SourceFile,
    start: number,
    code: number
): ts.Expression | undefined {
    const visit = (node: ts.Node): ts.Expression | undefined => {
        if (start < node.pos || start >= node.end) {
            return undefined
        }

        if (code === 2322 && (tsInstance.isVariableDeclaration(node) || tsInstance.isPropertyDeclaration(node) ||
            tsInstance.isParameter(node)) && node.name.getStart(file) === start) {
            return node.initializer
        }

        if (code === 2322 && tsInstance.isBinaryExpression(node) &&
            node.operatorToken.kind === tsInstance.SyntaxKind.EqualsToken && node.left.getStart(file) === start) {
            return node.right
        }

        return tsInstance.forEachChild(node, visit) ?? (
            code === 2345 && (tsInstance.isCallExpression(node) || tsInstance.isNewExpression(node))
                ? node.arguments?.find((argument) => argument.getStart(file) === start)
                : undefined
        )
    }

    return visit(file)
}

function factoryDisplay(
    tsInstance: TypeScript,
    checker: ts.TypeChecker,
    type: ts.Type,
    file: ts.SourceFile
): { shown: string, corrected: string } {
    const shown     = checker.typeToString(type)
    const signature = type.getCallSignatures()[0]
    const generated = signature?.declaration

    if (generated === undefined || !tsInstance.isMethodDeclaration(generated) ||
        !sourceViewFactories.has(generated) || signature.typeParameters === undefined) {
        return { shown, corrected: shown }
    }

    // TypeScript renders a symbol's name from its declaration's source span. The
    // generated overload sits on a small synthetic range, so the display tree may
    // spell the type parameters using unrelated text even though their symbols are
    // correct. Recover those names by symbol on the CHECKER'S DISPLAY TREE only.
    const parameters = new Set(signature.typeParameters.map((parameter) => parameter.getSymbol()))
    const display    = checker.typeToTypeNode(type, undefined, tsInstance.NodeBuilderFlags.IgnoreErrors |
        tsInstance.NodeBuilderFlags.AllowUniqueESSymbolType | tsInstance.NodeBuilderFlags.UseAliasDefinedOutsideCurrentScope)

    if (display === undefined) {
        return { shown, corrected: shown }
    }

    const copy = tsInstance.transform(display, [ (context) => {
        const visit: ts.Visitor = (node) => {
            if (tsInstance.isIdentifier(node)) {
                const symbol = (node as ts.Identifier & { symbol?: ts.Symbol }).symbol

                if (symbol !== undefined && parameters.has(symbol)) {
                    return tsInstance.factory.createIdentifier(symbol.getName())
                }
            }

            return tsInstance.visitEachChild(node, visit, context)
        }

        return (node) => tsInstance.visitNode(node, visit, tsInstance.isTypeNode) ?? node
    } ])

    try {
        const printer   = tsInstance.createPrinter({ removeComments: true })
        const corrected = printer.printNode(tsInstance.EmitHint.Unspecified, copy.transformed[0], file)

        return { shown, corrected }
    } finally {
        copy.dispose()
    }
}

// Both factories must have exactly one config parameter. An empty generated config
// has no named fields and rejects values at every string (including numeric) and symbol key.
function requiredConfigHint(tsInstance: TypeScript, checker: ts.TypeChecker, source: ts.Type, target: ts.Type): string | undefined {
    const config = (constructor: ts.Type, optional: boolean) => {
        const factory = constructor.getProperty("new")

        if (factory === undefined || !hasConstructionBrand(tsInstance, checker, constructor)) {
            return undefined
        }

        const signatures = checker.getTypeOfSymbol(factory).getCallSignatures()
        const signature  = signatures[0]
        const parameter  = signature?.parameters[0]
        const declared   = parameter?.valueDeclaration

        if (signatures.length !== 1 || signature.parameters.length !== 1 || declared === undefined ||
            !tsInstance.isParameter(declared) || declared.dotDotDotToken !== undefined ||
            (declared.questionToken !== undefined || declared.initializer !== undefined) !== optional) {
            return undefined
        }

        const name = constructor.getConstructSignatures()[0].getReturnType().getSymbol()?.getName()
        const type = checker.getTypeOfSymbol(parameter)

        return name === undefined ? undefined : { name, type: optional ? type.getNonNullableType() : type }
    }
    const base  = config(target, true)
    const child = config(source, false)

    if (base === undefined || child === undefined || !(child.type.flags & (tsInstance.TypeFlags.Object | tsInstance.TypeFlags.Intersection)) ||
        base.type.getProperties().length !== 0) {
        return undefined
    }

    const indexes = checker.getIndexInfosOfType(base.type)
    const empty   = indexes.some(({ keyType }) => keyType.flags & tsInstance.TypeFlags.String) &&
        indexes.some(({ keyType }) => keyType.flags & tsInstance.TypeFlags.ESSymbol) &&
        indexes.every(({ type }) => type.flags & (tsInstance.TypeFlags.Never | tsInstance.TypeFlags.Undefined))

    const keys = child.type.getProperties().filter((key) => !(key.flags & tsInstance.SymbolFlags.Optional))
        .map((key) => `'${checker.symbolToString(key)}'`)

    return empty && keys.length > 0
        ? `A value of type 'typeof ${base.name}' allows .new() without arguments, but ` +
            `${child.name}.new() requires a config with ${keys.length === 1 ? "key" : "keys"} ${keys.join(", ")}.`
        : undefined
}

function comparesProperty(chain: ts.DiagnosticMessageChain): boolean {
    return chain.code === 2326 || chain.next?.some(comparesProperty) === true
}

export function rewriteConstructionFactoryComparison<Diagnostic extends ts.Diagnostic>(
    tsInstance: TypeScript,
    program: ts.Program,
    diagnostic: Diagnostic
): Diagnostic {
    const { code, file, start, messageText } = diagnostic

    if ((code !== 2345 && code !== 2322) || file === undefined || start === undefined ||
        typeof messageText === "string" || !messageText.next?.some(comparesProperty)) {
        return diagnostic
    }

    const expression = comparisonExpression(tsInstance, file, start, code)

    if (expression === undefined) {
        return diagnostic
    }

    const checker    = program.getTypeChecker()
    const contextual = checker.getContextualType(expression)
    const sourceType = checker.getTypeAtLocation(expression)
    const targetType = contextual === undefined ? undefined : (checker.getBaseConstraintOfType(contextual) ?? contextual).getNonNullableType()
    const source     = sourceType.getProperty("new")
    const target     = targetType?.getProperty("new")

    if (source === undefined || target === undefined || targetType === undefined) {
        return diagnostic
    }

    const generated = (symbol: ts.Symbol): boolean => symbol.declarations?.some((declaration) =>
        tsInstance.isMethodDeclaration(declaration) && sourceViewFactories.has(declaration)) === true

    const sourceFactory = checker.getTypeOfSymbol(source)
    const targetFactory = checker.getTypeOfSymbol(target)
    const hint          = requiredConfigHint(tsInstance, checker, sourceType, targetType)

    if (hint === undefined && !generated(source) && !generated(target)) {
        return diagnostic
    }

    const shownName     = `Types of property '${checker.symbolToString(target)}' are incompatible.`
    const sourceDisplay = factoryDisplay(tsInstance, checker, sourceFactory, file)
    const targetDisplay = factoryDisplay(tsInstance, checker, targetFactory, file)

    // The property text can collide with an unrelated collapsed span. Also
    // require the diagnostic to compare the exact factory signatures we found.
    const comparison = `Type '${sourceDisplay.shown}' is not assignable to type '${targetDisplay.shown}'.`
    const corrected  = `Type '${sourceDisplay.corrected}' is not assignable to type '${targetDisplay.corrected}'.`
    let matched      = false
    const rewrite    = (chain: ts.DiagnosticMessageChain): ts.DiagnosticMessageChain => {
        if (chain.code !== 2326 && chain.next?.some(comparesProperty)) {
            return { ...chain, next: chain.next.map(rewrite) }
        }

        if (chain.code !== 2326 || chain.messageText !== shownName || chain.next === undefined) {
            return chain
        }

        const details = chain.next.map((detail) => detail.code === 2322 && detail.messageText === comparison
            ? { ...detail, messageText: corrected }
            : detail)

        if (!details.some((detail, index) => detail !== chain.next?.[index])) {
            return chain
        }

        matched = true

        return { ...chain, messageText: "Types of property 'new' are incompatible.", next: details }
    }
    const next = messageText.next.map(rewrite)

    if (!matched) {
        return diagnostic
    }

    const summary = hint === undefined ? messageText.messageText : `${hint} ${messageText.messageText}`

    return { ...diagnostic, messageText: { ...messageText, messageText: summary, next } }
}
