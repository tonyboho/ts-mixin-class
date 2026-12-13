import type * as ts from "typescript"
import { collectMixinDecoratorImports, hasMixinDecorator, userClassDecorators } from "./decorators.js"
import type { TransformOptions } from "./model.js"
import { hasModifier, isDeclarationFileName } from "./util.js"
import type { TypeScript } from "./util.js"

// TS2816 — `this` in a static property initializer of a class with LEGACY decorators: a class
// decorator may replace the class, and the initializer would still see the original. On a
// `@mixin` class the planes disagree with each other and with that rationale:
//
// - Source view keeps a real class with `@mixin()` over it, so the checker reports TS2816 for
//   every such `this`. But `@mixin()` is not a runtime decorator — the transform removes it
//   and nothing replaces the class. When it is the only class decorator, the error is false
//   and is dropped here.
// - Emit turns the class into a factory whose runtime class carries no decorators (the
//   user's own are re-applied to the finished value), so the checker never reports TS2816.
//   With a user class decorator the rationale holds — the initializer runs before that
//   decorator can replace the class — and the error is added here, at the same `this`.
//
// Both corrections keep `@ts-ignore` / `@ts-expect-error` behaving as if the checker had
// decided so itself. The added emit error is suppressed by a directive covering its line, and
// the emit checker's "Unused '@ts-expect-error' directive" (TS2578) for that directive is
// dropped (in source view the checker's own TS2816 uses it). A dropped source-view error has
// already used the `@ts-expect-error` above it when the checker filtered its diagnostics; the
// directive is reported as unused unless another of the checker's diagnostics uses it, as
// emit does.

const decoratedStaticThisCode = 2816
const unusedExpectErrorCode   = 2578
const decoratedStaticThisText = "Cannot use 'this' in a static property initializer of a decorated class."
const unusedExpectErrorText   = "Unused '@ts-expect-error' directive."

// Internal `ts.CommentDirectiveType.ExpectError`.
const expectErrorDirective = 0

type CommentDirective = {
    range : ts.TextRange,
    type  : number
}

type ThisSite = {
    start         : number,
    // The class has user decorators besides `@mixin()`.
    userDecorated : boolean
}

export function adjustDecoratedStaticThisDiagnostics(
    tsInstance: TypeScript,
    diagnostics: ts.Diagnostic[],
    checkedProgram: ts.Program,
    checkedFiles: readonly ts.SourceFile[],
    originalProgram: ts.Program,
    options: TransformOptions,
    sourceView: boolean
): ts.Diagnostic[] {
    if (!options.experimentalDecorators || originalProgram.getCompilerOptions().noCheck === true) {
        return diagnostics
    }

    let adjusted = diagnostics

    for (const checkedFile of checkedFiles) {
        const originalFile = originalProgram.getSourceFile(checkedFile.fileName)

        // `// @ts-nocheck` turns semantic checking off for the file.
        if (originalFile === undefined || isDeclarationFileName(originalFile.fileName) ||
            (originalFile as ts.SourceFile & { checkJsDirective?: { enabled: boolean } }).checkJsDirective?.enabled === false
        ) {
            continue
        }

        const sites = staticInitializerThisSites(tsInstance, originalFile, options)

        if (sites.length > 0) {
            adjusted = sourceView
                ? dropFalseDiagnostics(tsInstance, adjusted, checkedProgram, checkedFile, originalFile, sites)
                : addMissingDiagnostics(tsInstance, adjusted, originalFile, sites)
        }
    }

    return adjusted
}

// Source view keeps the original positions, so the checked file's diagnostics and the
// original file's directives line up directly.
function dropFalseDiagnostics(
    tsInstance: TypeScript,
    diagnostics: ts.Diagnostic[],
    checkedProgram: ts.Program,
    checkedFile: ts.SourceFile,
    file: ts.SourceFile,
    sites: readonly ThisSite[]
): ts.Diagnostic[] {
    const falseStarts = new Set(sites.filter((site) => !site.userDecorated).map((site) => site.start))

    if (falseStarts.size === 0) {
        return diagnostics
    }

    const isFalse = (diagnostic: ts.Diagnostic): boolean => {
        return diagnostic.code === decoratedStaticThisCode &&
            diagnostic.file?.fileName === file.fileName &&
            diagnostic.start !== undefined &&
            falseStarts.has(diagnostic.start)
    }

    // A `@ts-expect-error` used only by false errors is unused, as in emit. The checker's own
    // diagnostics, before directives filtered them, tell which other error uses it.
    const directives   = commentDirectivesOf(file)
    const expectations = new Map<number, CommentDirective>()

    for (const start of falseStarts) {
        const directive = coveringDirective(tsInstance, checkedFile, directives, start)

        if (directive?.type === expectErrorDirective) {
            expectations.set(directive.range.pos, directive)
        }
    }

    if (expectations.size > 0) {
        // Internal `TypeChecker.getDiagnostics`: the file's check diagnostics, cached by the
        // checker, before `getSemanticDiagnostics` applies the directives.
        const checker    = checkedProgram.getTypeChecker() as ts.TypeChecker & {
            getDiagnostics(sourceFile: ts.SourceFile): readonly ts.Diagnostic[]
        }
        const unfiltered = [
            ...(checkedFile as ts.SourceFile & { bindDiagnostics?: ts.Diagnostic[] }).bindDiagnostics ?? [],
            ...checker.getDiagnostics(checkedFile)
        ]

        for (const diagnostic of unfiltered) {
            if (diagnostic.start !== undefined && !isFalse(diagnostic)) {
                const directive = coveringDirective(tsInstance, checkedFile, directives, diagnostic.start)

                if (directive !== undefined) {
                    expectations.delete(directive.range.pos)
                }
            }
        }
    }

    return [
        ...diagnostics.filter((diagnostic) => !isFalse(diagnostic)),
        ...[ ...expectations.values() ].map((directive): ts.Diagnostic => ({
            category    : tsInstance.DiagnosticCategory.Error,
            code        : unusedExpectErrorCode,
            file,
            start       : directive.range.pos,
            length      : directive.range.end - directive.range.pos,
            messageText : unusedExpectErrorText
        }))
    ]
}

function addMissingDiagnostics(
    tsInstance: TypeScript,
    diagnostics: ts.Diagnostic[],
    file: ts.SourceFile,
    sites: readonly ThisSite[]
): ts.Diagnostic[] {
    const added: ts.Diagnostic[] = []
    const usedExpectations       = new Set<number>()
    const directives             = commentDirectivesOf(file)
    const reported               = new Set(diagnostics.flatMap((diagnostic) => {
        return diagnostic.code === decoratedStaticThisCode && diagnostic.file?.fileName === file.fileName
            ? [ diagnostic.start ]
            : []
    }))

    for (const site of sites) {
        if (!site.userDecorated || reported.has(site.start)) {
            continue
        }

        const directive = coveringDirective(tsInstance, file, directives, site.start)

        if (directive !== undefined) {
            if (directive.type === expectErrorDirective) {
                usedExpectations.add(directive.range.pos)
            }

            continue
        }

        added.push({
            category    : tsInstance.DiagnosticCategory.Error,
            code        : decoratedStaticThisCode,
            file,
            start       : site.start,
            length      : "this".length,
            messageText : decoratedStaticThisText
        })
    }

    if (added.length === 0 && usedExpectations.size === 0) {
        return diagnostics
    }

    const kept = diagnostics.filter((diagnostic) => {
        return diagnostic.code !== unusedExpectErrorCode ||
            diagnostic.file?.fileName !== file.fileName ||
            diagnostic.start === undefined ||
            !usedExpectations.has(diagnostic.start)
    })

    return [ ...kept, ...added ]
}

// Internal `SourceFile.commentDirectives`, recorded by the scanner.
function commentDirectivesOf(file: ts.SourceFile): readonly CommentDirective[] {
    return (file as ts.SourceFile & { commentDirectives?: CommentDirective[] }).commentDirectives ?? []
}

// The checker's rule (`markPrecedingCommentDirectiveLine`): the directive must end on a line
// above the diagnostic, separated from it only by blank or `//` comment lines.
function coveringDirective(
    tsInstance: TypeScript,
    file: ts.SourceFile,
    directives: readonly CommentDirective[],
    position: number
): CommentDirective | undefined {
    if (directives.length === 0) {
        return undefined
    }

    const lineStarts = file.getLineStarts()
    const byLine     = new Map(directives.map((directive) => {
        return [ tsInstance.getLineAndCharacterOfPosition(file, directive.range.end).line, directive ]
    }))

    for (let line = tsInstance.getLineAndCharacterOfPosition(file, position).line - 1; line >= 0; line--) {
        const directive = byLine.get(line)

        if (directive !== undefined) {
            return directive
        }

        const lineText = file.text.slice(lineStarts[line], lineStarts[line + 1]).trim()

        if (lineText !== "" && !/^\/\/.*$/.test(lineText)) {
            return undefined
        }
    }

    return undefined
}

// Every `this` whose checker container is a static property initializer of a `@mixin` class,
// found top-down (the original file need not carry parent pointers). An arrow function keeps
// the outer `this`; a nested function, accessor, method, static block or class member starts
// its own. A nested class EXPRESSION is no container itself: `this` in its heritage still
// belongs to the initializer.
function staticInitializerThisSites(
    tsInstance: TypeScript,
    file: ts.SourceFile,
    options: TransformOptions
): ThisSite[] {
    if (!file.text.includes("this") || !file.text.includes("static")) {
        return []
    }

    const imports = collectMixinDecoratorImports(tsInstance, file, options)

    if (imports.identifiers.size === 0 && imports.namespaces.size === 0) {
        return []
    }

    const sites: ThisSite[] = []

    const collectThis = (node: ts.Node, userDecorated: boolean): void => {
        if (node.kind === tsInstance.SyntaxKind.ThisKeyword) {
            sites.push({ start: node.getStart(file), userDecorated })
            return
        }

        if (tsInstance.isClassExpression(node)) {
            node.heritageClauses?.forEach((clause) => collectThis(clause, userDecorated))
            return
        }

        if (tsInstance.isFunctionLike(node) && !tsInstance.isArrowFunction(node)) {
            return
        }

        tsInstance.forEachChild(node, (child) => collectThis(child, userDecorated))
    }

    const visit = (node: ts.Node): void => {
        if (tsInstance.isClassDeclaration(node) && hasMixinDecorator(tsInstance, node, imports, options)) {
            const userDecorated = userClassDecorators(tsInstance, node, imports, options).length > 0

            for (const member of node.members) {
                if (tsInstance.isPropertyDeclaration(member) && member.initializer !== undefined &&
                    hasModifier(tsInstance, member, tsInstance.SyntaxKind.StaticKeyword)
                ) {
                    collectThis(member.initializer, userDecorated)
                }
            }
        }

        tsInstance.forEachChild(node, visit)
    }

    visit(file)

    return sites
}
