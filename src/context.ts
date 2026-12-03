import path from "node:path"
import type * as ts from "typescript"
import {
    type ImportMap,
    registryKey,
    type CrossFileContext,
    type FileMixinContext,
    type MixinDecoratorImports,
    type NativeMixinDiagnostic,
    type RegisteredMixin,
    type ResolvedMixinRef,
    type TransformOptions
} from "./model.js"
import { generatedName, mixinFactorySuffix, mixinValueSuffix } from "./naming.js"
import { normalizePath } from "./util.js"
import { buildImportedNameMap } from "./import-map.js"
import { getSourceFileFacts, type ClassFacts, type SourceFileFacts } from "./source-file-facts.js"
import { hasModifier } from "./util.js"
import type { TypeScript } from "./util.js"


// The module a file of the program imports a registered mixin's (non-package) required
// base FROM. The base's recorded ORIGIN wins — the module the mixin's own file imports it
// from, respelled for `sourceFile` — whenever that spelling resolves back to the origin:
// the mixin's module need not re-export its base. Otherwise the mixin's own module
// (`mixinSpecifier`), where a locally declared base lives and where a base is looked for
// when no origin is recorded (a published `.d.ts` mixin).
function requiredBaseModule(
    sourceFile: ts.SourceFile,
    crossFile: CrossFileContext,
    registered: RegisteredMixin,
    requiredBaseName: string,
    mixinResolvedFileName: string,
    mixinSpecifier: string
): { resolvedFileName: string, specifier: string, importedName: string } {
    const origin = registered.requiredBaseOrigin

    if (origin !== undefined && normalizePath(origin.fileName) !== normalizePath(sourceFile.fileName)) {
        // A relative path is recomputed against the importing file, keeping the written
        // extension style (`./model.js` under NodeNext vs a bare `./model`).
        const specifier = origin.specifier.startsWith(".")
            ? relativeImportSpecifier(sourceFile.fileName, origin.fileName) +
                (/\.[cm]?[jt]sx?$/.exec(origin.specifier)?.[0] ?? "")
            : origin.specifier
        const resolved  = crossFile.resolveModuleFileName(specifier, sourceFile.fileName)

        if (resolved !== undefined && normalizePath(resolved) === normalizePath(origin.fileName)) {
            return { resolvedFileName: resolved, specifier, importedName: origin.exportedName }
        }
    }

    return { resolvedFileName: mixinResolvedFileName, specifier: mixinSpecifier, importedName: requiredBaseName }
}

function importedRequiredBaseRef(
    sourceFile: ts.SourceFile,
    crossFile: CrossFileContext,
    importMap: ImportMap | undefined,
    registered: RegisteredMixin,
    mixinResolvedFileName: string,
    mixinSpecifier: string,
    fallbackLocalName: string,
    packageName: string
): ResolvedMixinRef["requiredBase"] {
    if (registered.requiredBaseName === undefined) {
        return undefined
    }

    // A mixin whose required base is the package `Base` carries it from the
    // package, not from the mixin's own module (which does not re-export `Base`).
    if (registered.requiredBaseIsPackageBase) {
        return packageBaseRequiredBaseRef(packageName, fallbackLocalName)
    }

    const baseModule = requiredBaseModule(
        sourceFile,
        crossFile,
        registered,
        registered.requiredBaseName,
        mixinResolvedFileName,
        mixinSpecifier
    )

    // The file already imports the base itself: reuse its binding, no generated import.
    // Never a TYPE-ONLY binding — source view names the base as a VALUE in the generated
    // heritage (TS1361); the generated alias import below is a value import.
    for (const [ localName, imported ] of importMap ?? []) {
        if (imported.namespace !== true &&
            !imported.typeOnly &&
            normalizePath(imported.resolvedFileName) === normalizePath(baseModule.resolvedFileName) &&
            imported.importedName === baseModule.importedName
        ) {
            return {
                localName,
                import        : undefined,
                isPackageBase : false
            }
        }
    }

    // A published construction mixin whose base this file CANNOT import — the base lives
    // in a module of the package that nothing reachable re-exports, and its path is
    // package-internal. The mixin's own published testimony (`constructionEnabled`) says
    // the base descends from the package `Base`, which IS always importable: it stands in
    // as the type-level base, so the consumer is construction-enabled. Nothing is lost —
    // the base's config keys ride the mixin's published `<Name>Config` / meta, its
    // instance members the mixin's interface, its statics the mixin's statics; the
    // runtime selects the REAL base through the required-base plan either way. An
    // importable base keeps the precise route above.
    if (registered.constructionEnabled === true &&
        !crossFile.requiredBases.canImportBase(baseModule.resolvedFileName, baseModule.importedName)
    ) {
        return packageBaseRequiredBaseRef(packageName, fallbackLocalName)
    }

    return {
        localName : fallbackLocalName,
        import    : {
            specifier    : baseModule.specifier,
            importedName : baseModule.importedName,
            localName    : fallbackLocalName
        },
        isPackageBase : false
    }
}

function registeredStaticNames(registered: RegisteredMixin): ReadonlySet<string> | undefined {
    return registered.staticNames === undefined ? undefined : new Set(registered.staticNames)
}

function packageBaseRequiredBaseRef(
    packageName: string,
    localName: string
): NonNullable<ResolvedMixinRef["requiredBase"]> {
    return {
        localName,
        import : {
            specifier    : `${packageName}/base`,
            importedName : "Base",
            localName
        },
        isPackageBase : true
    }
}

export function buildFileMixinContext(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    imports: MixinDecoratorImports,
    options: TransformOptions,
    crossFile?: CrossFileContext,
    facts = getSourceFileFacts(tsInstance, sourceFile, options),
    nativeDiagnostics: NativeMixinDiagnostic[] = []
): FileMixinContext {
    const context: FileMixinContext = {
        classScopesByName  : facts.classScopesByName,
        byLocalName        : new Map(),
        byKey              : new Map(),
        byDeclaration      : new Map(),
        usedFactoryImports : new Map(),
        crossFile,
        // Share the program-wide linearization index when cross-file context is
        // available; otherwise fall back to a file-local cache (still reused
        // across multiple consumers in the same file).
        linearizationCache : crossFile?.linearizationCache ?? new Map(),
        nativeDiagnostics
    }

    addLocalMixinRefs(tsInstance, sourceFile, imports, facts, context)

    if (crossFile !== undefined) {
        addImportedMixinRefs(tsInstance, sourceFile, crossFile, facts, context, options)
    }

    addSameFileDependencies(facts, context)

    if (crossFile !== undefined) {
        addTransitiveRegistryClosure(sourceFile, crossFile, context, options)
    }

    return context
}

function addLocalMixinRefs(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    imports: MixinDecoratorImports,
    facts: SourceFileFacts,
    context: FileMixinContext
): void {
    if (imports.identifiers.size === 0 && imports.namespaces.size === 0) {
        return
    }

    const register = (classFacts: ClassFacts): void => {
        if (!classFacts.hasMixinDecorator || classFacts.name === undefined) {
            return
        }

        const name                  = classFacts.name
        const ref: ResolvedMixinRef = {
            key                  : registryKey(sourceFile.fileName, name),
            className            : name,
            localValueName       : name,
            localFactoryName     : generatedName(name, mixinFactorySuffix),
            factoryImport        : undefined,
            requiredBase         : undefined,
            dependencies         : [],
            declaration          : classFacts.declaration,
            configProperties     : classFacts.configProperties,
            missingRuntimeImport : undefined
        }

        // Always keyed by its own declaration, so a nested mixin is detected and expanded from
        // ITS node even when a same-named mixin already claimed `byLocalName` / `byKey` (which
        // stay first-name-wins, since a same-file by-name reference can only resolve one).
        context.byDeclaration.set(classFacts.declaration, ref)

        if (!context.byLocalName.has(name)) {
            context.byLocalName.set(name, ref)
            context.byKey.set(ref.key, ref)
        }
    }

    for (const classFacts of facts.classes) {
        register(classFacts)
    }

    // Nested `@mixin` declarations (inside a function body / block) are indexed by declaration
    // only — not in `facts.classes` — so register them here too, making a nested mixin usable
    // within its own scope. A name already taken by a top-level mixin wins (the `has` guard);
    // scope-precise resolution for same-named nested mixins is a separate concern.
    if (facts.hasNestedClasses) {
        const topLevel = new Set(facts.classes.map((classFacts) => classFacts.declaration))

        for (const classFacts of facts.classesByDeclaration.values()) {
            if (!topLevel.has(classFacts.declaration)) {
                register(classFacts)
            }
        }

        addNamespaceMemberRefs(tsInstance, sourceFile, context)
    }
}

// A TOP-LEVEL namespace exposes its EXPORTED `@mixin` members under QUALIFIED names
// (`namespace NS { @mixin() export class Tagger }` → `implements NS.Tagger`): register a
// derived by-name ref keyed by the dotted text. Its value expression is the dotted access —
// the expansion inside the ModuleBlock keeps the export modifiers on the generated factory /
// value consts, so `NS.Tagger` is a real runtime value and `typeof NS.Tagger` a real type.
// The derived ref's factory name is never consumed (only a mixin's OWN expansion references
// its factory, resolved by declaration); dependencies get their own array so the same-file
// dependency pass fills the base and derived refs independently.
function addNamespaceMemberRefs(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    context: FileMixinContext
): void {
    for (const statement of sourceFile.statements) {
        if (!tsInstance.isModuleDeclaration(statement) ||
            !tsInstance.isIdentifier(statement.name) ||
            statement.body === undefined ||
            !tsInstance.isModuleBlock(statement.body)
        ) {
            continue
        }

        for (const member of statement.body.statements) {
            if (!tsInstance.isClassDeclaration(member)) {
                continue
            }

            const ref = context.byDeclaration.get(member)

            if (ref === undefined || !hasModifier(tsInstance, member, tsInstance.SyntaxKind.ExportKeyword)) {
                continue
            }

            const dotted = `${statement.name.text}.${ref.className}`

            if (!context.byLocalName.has(dotted)) {
                const derived: ResolvedMixinRef = {
                    ...ref,
                    localValueName : dotted,
                    dependencies   : [ ...ref.dependencies ]
                }

                context.byLocalName.set(dotted, derived)
                // The by-KEY entry feeds linearized VALUE emission (chain members, statics
                // bags) for consumers anywhere in the file — the QUALIFIED name is the one
                // valid both inside the namespace (a namespace can reference itself) and
                // outside it, so it replaces the member's bare-name entry.
                context.byKey.set(ref.key, derived)
            }
        }
    }
}

function addImportedMixinRefs(
    tsInstance: TypeScript,
    sourceFile: ts.SourceFile,
    crossFile: CrossFileContext,
    facts: SourceFileFacts,
    context: FileMixinContext,
    options: TransformOptions
): void {
    const importMap = buildImportedNameMap(tsInstance, sourceFile, crossFile.resolveModuleFileName, facts)

    for (const importFacts of facts.imports) {
        if (importFacts.localNames.length === 0) {
            continue
        }

        for (const localName of importFacts.localNames) {
            const imported = importMap.get(localName)

            if (imported === undefined || context.byLocalName.has(localName)) {
                continue
            }

            const registered = crossFile.registry.get(registryKey(imported.resolvedFileName, imported.importedName))

            if (registered === undefined) {
                continue
            }

            const localValueName = imported.typeOnly ? generatedName(localName, mixinValueSuffix) : localName

            if (imported.typeOnly) {
                const importedValueName = registered.defaultExport ? "default" : registered.name

                context.usedFactoryImports.set(
                    `${importFacts.specifier}:${importedValueName}:${localValueName}`,
                    {
                        specifier    : importFacts.specifier,
                        importedName : importedValueName,
                        localName    : localValueName
                    }
                )
            }

            const requiredBase = importedRequiredBaseRef(
                sourceFile,
                crossFile,
                importMap,
                registered,
                imported.resolvedFileName,
                importFacts.specifier,
                localName + "$requiredBase",
                options.packageName
            )

            const ref: ResolvedMixinRef = {
                key              : registryKey(registered.fileName, registered.name),
                className        : registered.name,
                localValueName,
                localFactoryName : generatedName(localName, mixinFactorySuffix),
                factoryImport    : {
                    specifier    : importFacts.specifier,
                    importedName : generatedName(registered.name, mixinFactorySuffix)
                },
                requiredBase,
                dependencies      : registered.dependencies,
                declaration       : undefined,
                staticNames       : registeredStaticNames(registered),
                configProperties  : registered.configProperties,
                // Route when the import resolves to the DECLARING module, or to a barrel
                // the registry flagged as forwarding the `<Name>Config` alias (an
                // `export *` chain / explicit listing — `configAliasReExported`); a named
                // re-export barrel forwards the mixin value but not its alias, so it
                // stays on the fact route.
                configAliasImport : registered.configAliasAvailable === true &&
                    (
                        normalizePath(imported.resolvedFileName) === normalizePath(registered.fileName) ||
                        registered.configAliasReExported === true
                    )
                    ? {
                        specifier         : importFacts.specifier,
                        importedName      : `${registered.name}Config`,
                        generic           : registered.generic === true,
                        inventoryComplete : registered.configInventoryComplete === true,
                        metaAvailable     : registered.configMetaAvailable === true
                    }
                    : undefined,
                missingRuntimeImport : crossFile.canImportRuntimeValue?.(registered.fileName) === false
                    ? {
                        specifier    : importFacts.specifier,
                        importedName : registered.defaultExport ? "default" : registered.name
                    }
                    : undefined
            }

            context.byLocalName.set(localName, ref)
            context.byKey.set(ref.key, ref)
        }
    }

    addQualifiedMixinRefs(sourceFile, facts, importMap, crossFile, context, options)
}

// QUALIFIED references through a NAMESPACE import: `import * as lib from "./logger"` +
// `implements lib.Logger`. Only the dotted names some class in the file actually references
// are registered (the namespace exposes the module's whole surface — enumerating it would
// drag every mixin of the module into the context). The ref is keyed in `byLocalName` by the
// DOTTED text; its value expression is the property access off the namespace object (the
// dotted `localValueName` — `mixinValueIdentifier` / the type-query sites build the
// qualified forms from it), while the factory imports under a sanitized local alias exactly
// like a named import.
function addQualifiedMixinRefs(
    sourceFile: ts.SourceFile,
    facts: SourceFileFacts,
    importMap: ImportMap,
    crossFile: CrossFileContext,
    context: FileMixinContext,
    options: TransformOptions
): void {
    const referenced = new Set<string>()

    for (const classFacts of facts.classesByDeclaration.values()) {
        for (const dotted of classFacts.implementsQualifiedNames) {
            referenced.add(dotted)
        }
    }

    for (const dotted of referenced) {
        const separator = dotted.indexOf(".")

        // Only the two-level `namespace.Member` form resolves (deeper chains would need
        // nested-namespace modelling); the binding must be a namespace import.
        if (separator < 0 || dotted.indexOf(".", separator + 1) >= 0 || context.byLocalName.has(dotted)) {
            continue
        }

        const namespaceName = dotted.slice(0, separator)
        const memberName    = dotted.slice(separator + 1)
        const binding       = importMap.get(namespaceName)

        if (binding?.namespace !== true) {
            continue
        }

        const specifier = facts.imports.find((importFacts) => importFacts.namespaceName === namespaceName)?.specifier

        if (specifier === undefined) {
            continue
        }

        const registered = crossFile.registry.get(registryKey(binding.resolvedFileName, memberName))

        if (registered === undefined) {
            continue
        }

        // Local alias base for generated names (the factory import alias etc.) — the dotted
        // text itself is not an identifier.
        const aliasBase      = `${namespaceName}$${memberName}`
        const localValueName = binding.typeOnly ? generatedName(aliasBase, mixinValueSuffix) : dotted

        if (binding.typeOnly) {
            const importedValueName = registered.defaultExport ? "default" : registered.name

            context.usedFactoryImports.set(
                `${specifier}:${importedValueName}:${localValueName}`,
                {
                    specifier,
                    importedName : importedValueName,
                    localName    : localValueName
                }
            )
        }

        const requiredBase = importedRequiredBaseRef(
            sourceFile,
            crossFile,
            importMap,
            registered,
            binding.resolvedFileName,
            specifier,
            aliasBase + "$requiredBase",
            options.packageName
        )

        const ref: ResolvedMixinRef = {
            key              : registryKey(registered.fileName, registered.name),
            className        : registered.name,
            localValueName,
            localFactoryName : generatedName(aliasBase, mixinFactorySuffix),
            factoryImport    : {
                specifier,
                importedName : generatedName(registered.name, mixinFactorySuffix)
            },
            requiredBase,
            dependencies      : registered.dependencies,
            declaration       : undefined,
            staticNames       : registeredStaticNames(registered),
            configProperties  : registered.configProperties,
            // Declaring-module-or-forwarding-barrel check — see the named-import site above.
            configAliasImport : registered.configAliasAvailable === true &&
                (
                    normalizePath(binding.resolvedFileName) === normalizePath(registered.fileName) ||
                    registered.configAliasReExported === true
                )
                ? {
                    specifier,
                    importedName      : `${registered.name}Config`,
                    generic           : registered.generic === true,
                    inventoryComplete : registered.configInventoryComplete === true,
                    metaAvailable     : registered.configMetaAvailable === true
                }
                : undefined,
            missingRuntimeImport : crossFile.canImportRuntimeValue?.(registered.fileName) === false
                ? {
                    specifier,
                    importedName : registered.defaultExport ? "default" : registered.name
                }
                : undefined
        }

        context.byLocalName.set(dotted, ref)

        if (!context.byKey.has(ref.key)) {
            context.byKey.set(ref.key, ref)
        }
    }
}

function addSameFileDependencies(
    facts: SourceFileFacts,
    context: FileMixinContext
): void {
    for (const ref of context.byLocalName.values()) {
        if (ref.declaration === undefined) {
            continue
        }

        const classFacts = facts.classesByDeclaration.get(ref.declaration)

        if (classFacts === undefined) {
            continue
        }

        // QUALIFIED dependency names (`implements lib.Named`) resolve through the same
        // by-name map — imported namespace members and local-namespace members are both
        // keyed by their dotted text (registered before this pass runs).
        for (const dependencyName of [
            ...classFacts.implementsIdentifierNames,
            ...classFacts.implementsQualifiedNames
        ]) {
            const dependency = context.byLocalName.get(dependencyName)

            if (dependency !== undefined) {
                ref.dependencies.push(dependency.key)
            }
        }
    }
}

function addTransitiveRegistryClosure(
    sourceFile: ts.SourceFile,
    crossFile: CrossFileContext,
    context: FileMixinContext,
    options: TransformOptions
): void {
    const queue = [ ...context.byKey.values() ].flatMap((ref) => ref.dependencies)

    while (queue.length > 0) {
        const key = queue.pop()

        if (key === undefined || context.byKey.has(key)) {
            continue
        }

        const registered = crossFile.registry.get(key)

        if (registered === undefined) {
            continue
        }

        const specifier = relativeImportSpecifier(sourceFile.fileName, registered.fileName)

        context.byKey.set(key, {
            key,
            className        : registered.name,
            localValueName   : undefined,
            localFactoryName : generatedName(registered.name, mixinFactorySuffix),
            factoryImport    : {
                specifier,
                importedName : generatedName(registered.name, mixinFactorySuffix)
            },
            // A TRANSITIVE dependency the file does not import: no binding of the file's
            // own is looked up (`importMap` undefined) — the base always rides a generated
            // alias import.
            requiredBase : importedRequiredBaseRef(
                sourceFile,
                crossFile,
                undefined,
                registered,
                registered.fileName,
                specifier,
                registered.name + "$requiredBase",
                options.packageName
            ),
            dependencies         : registered.dependencies,
            declaration          : undefined,
            staticNames          : registeredStaticNames(registered),
            configProperties     : registered.configProperties,
            missingRuntimeImport : crossFile.canImportRuntimeValue?.(registered.fileName) === false
                ? {
                    specifier,
                    importedName : registered.defaultExport ? "default" : registered.name
                }
                : undefined
        })

        queue.push(...registered.dependencies)
    }
}

function relativeImportSpecifier(fromFileName: string, toFileName: string): string {
    const relative = path.posix.relative(
        path.posix.dirname(normalizePath(fromFileName)),
        normalizePath(toFileName)
    )

    const withoutExtension = relative
        .replace(/\.[cm]?tsx?$/, "")

    return withoutExtension.startsWith(".") ? withoutExtension : "./" + withoutExtension
}
