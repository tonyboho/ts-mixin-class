import type * as ts from "typescript"
import type { TypeScript } from "./util.js"

// `// @ts-ignore` and `// @ts-expect-error` cover the next line that is not blank or a `//`
// comment. The checker applies them to the text it checks, but the emit plane checks the
// REPRINTED file, where the transform has moved or dropped the comments. A directive between
// `@mixin()` and its class, or above a one-line `@mixin() class`, no longer preceded the
// reported line. `tsc` then reported the error the editor suppressed, and missed an unused
// `@ts-expect-error` the editor reported. So the reprinted file's own directives are cleared
// (`attachDiagnosticRemap`), and the diagnostics seam applies the ORIGINAL file's directives to
// the remapped diagnostics with the checker's rule (`applyCommentDirectives`).

// Internal `ts.CommentDirectiveType.ExpectError`.
export const expectErrorDirective = 0
export const unusedExpectErrorCode = 2578
export const unusedExpectErrorText = "Unused '@ts-expect-error' directive."

export type CommentDirective = {
    range : ts.TextRange,
    type  : number
}

type DirectiveSourceFile = ts.SourceFile & { commentDirectives?: CommentDirective[] }

// Internal `SourceFile.commentDirectives`, recorded by the scanner.
export function commentDirectivesOf(file: ts.SourceFile): readonly CommentDirective[] {
    return (file as DirectiveSourceFile).commentDirectives ?? []
}

export function clearCommentDirectives(file: ts.SourceFile): void {
    (file as DirectiveSourceFile).commentDirectives = undefined
}

// The checker's `createCommentDirectivesMap`: a directive is keyed by the line it ends on.
function directivesByLine(
    tsInstance: TypeScript,
    file: ts.SourceFile,
    directives: readonly CommentDirective[]
): Map<number, CommentDirective> {
    return new Map(directives.map((directive) => {
        return [ tsInstance.getLineAndCharacterOfPosition(file, directive.range.end).line, directive ]
    }))
}

// The checker's `markPrecedingCommentDirectiveLine`: the directive must end on a line above the
// position, separated from it only by blank or `//` comment lines.
function precedingDirective(
    tsInstance: TypeScript,
    file: ts.SourceFile,
    byLine: ReadonlyMap<number, CommentDirective>,
    position: number
): CommentDirective | undefined {
    const lineStarts = file.getLineStarts()

    for (let line = tsInstance.getLineAndCharacterOfPosition(file, position).line - 1; line >= 0; line--) {
        const directive = byLine.get(line)

        if (directive !== undefined) {
            return directive
        }

        const lineText = file.text.slice(lineStarts[line], lineStarts[line + 1]).trim()

        if (lineText !== "" && !lineText.startsWith("//")) {
            return undefined
        }
    }

    return undefined
}

export function coveringDirective(
    tsInstance: TypeScript,
    file: ts.SourceFile,
    directives: readonly CommentDirective[],
    position: number
): CommentDirective | undefined {
    return directives.length === 0
        ? undefined
        : precedingDirective(tsInstance, file, directivesByLine(tsInstance, file, directives), position)
}

// The checker's `getMergedBindAndCheckDiagnostics`, for the diagnostics remapped from
// `checkedFile` onto `originalFile`. A covered diagnostic is dropped. With `reportUnused`, an
// `@ts-expect-error` that covers none is reported (TS2578). The checker reports it only for its
// bind-and-check half. Diagnostics that stayed on the checked file pass through, as do those of
// other files.
export function applyCommentDirectives(
    tsInstance: TypeScript,
    checkedFile: ts.SourceFile,
    originalFile: ts.SourceFile,
    diagnostics: ts.Diagnostic[],
    reportUnused: boolean
): ts.Diagnostic[] {
    const directives = commentDirectivesOf(originalFile)

    if (directives.length === 0) {
        return diagnostics
    }

    const byLine = directivesByLine(tsInstance, originalFile, directives)
    const used   = new Set<CommentDirective>()
    const kept   = diagnostics.filter((diagnostic) => {
        if (diagnostic.file === checkedFile || diagnostic.file?.fileName !== originalFile.fileName || diagnostic.start === undefined) {
            return true
        }

        const directive = precedingDirective(tsInstance, originalFile, byLine, diagnostic.start)

        if (directive === undefined) {
            return true
        }

        used.add(directive)

        return false
    })
    const unused = reportUnused
        ? [ ...byLine.values() ].filter((directive) => directive.type === expectErrorDirective && !used.has(directive))
        : []

    if (unused.length === 0) {
        return kept.length === diagnostics.length ? diagnostics : kept
    }

    return [ ...kept, ...unused.map((directive): ts.Diagnostic => ({
        category    : tsInstance.DiagnosticCategory.Error,
        code        : unusedExpectErrorCode,
        file        : originalFile,
        start       : directive.range.pos,
        length      : directive.range.end - directive.range.pos,
        messageText : unusedExpectErrorText
    })) ]
}
