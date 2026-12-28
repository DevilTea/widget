/**
 * IR extraction: walks `typeof <system>` -> `WidgetSystem<[...plugins]>` -> each `WidgetPlugin<Type, Interfaces>`
 * with the TypeScript checker and reads the shape of the Interfaces members. JSDoc is not read: the prose comes from
 * `plugin.docs` (Core 0.4), which `applyRuntimeFacts` fills in from the runtime import (`prose.ts`).
 *
 * Slots are the record `{ name: Expected }`, where `Expected` is a union of plugin types, a
 * `WidgetContract<Shape, Types>` or `WidgetChild`. A string typed `WidgetRef<Types>` (Core's brand) is a string shape
 * that names `Types`.
 */

import type { Capability, EventIr, MemberIr, MethodIr, NamedType, PluginIr, PositionIr, ReasonIr, RuntimeFacts, Shape, ShapeProperty, SlotIr, StateIr, SystemIr } from './ir'
import { dirname, relative, resolve } from 'node:path'
import process from 'node:process'
import ts from 'typescript'
import { addTypeNames } from './encoding'
import { CAPABILITIES, emptyDoc } from './ir'
import { applyPluginDocs } from './prose'

export interface ExtractOptions {
	/** The module that exports the System. */
	modulePath: string
	/** The name of the exported System. */
	exportName: string
	/** The tsconfig the module is compiled with. Defaults to the nearest `tsconfig.json` above the module. */
	tsconfigPath?: string
	/** A tsconfig whose `compilerOptions.paths` are added on top (for example to resolve workspace packages to source). */
	sourceTsconfigPath?: string
	/** The runtime facts to cross-check against. Without them the names are not checked and `authorWritable` is `null`. */
	runtime?: RuntimeFacts
	/** Paths in the IR are relative to this directory. Defaults to the working directory. */
	cwd?: string
	/** Creates the TypeScript program (a seam for tests that count programs). Defaults to `ts.createProgram`. */
	createProgram?: (options: ts.CreateProgramOptions) => ts.Program
}

const TYPE_FORMAT = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope
const MAX_DEPTH = 16
/** How deep the walks of named types nest, each from a member of the one before; the walk of one below that waits. */
const MAX_NESTED_WALKS = 20

function readPaths(tsconfigPath: string, readFile: ReadFile): Record<string, string[]> {
	const { config, error } = ts.readConfigFile(tsconfigPath, readFile)
	if (error !== undefined)
		throw new Error(`Cannot read ${tsconfigPath}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`)
	const paths = (config as { compilerOptions?: { paths?: Record<string, string[]> } }).compilerOptions?.paths ?? {}
	const base = dirname(tsconfigPath)
	return Object.fromEntries(Object.entries(paths)
		.map(([key, targets]) => [key, targets.map(target => resolve(base, target))]))
}

type ReadFile = (path: string) => string | undefined

export interface ProgramConfig {
	compilerOptions: ts.CompilerOptions
	/** The tsconfig files the options come from: `tsconfigPath` (or the one found), the files it extends, and `sourceTsconfigPath`. */
	configFiles: string[]
	/** The tsconfig used (given or found); `undefined` when there is none and the defaults apply. */
	tsconfigPath: string | undefined
}

/**
 * Reads the compiler options for the System's module.
 *
 * Throws when the tsconfig does not list the module among its root files (a solution file such as
 * `{ "files": [], "references": [...] }` lists none) or compiles without `strictNullChecks`: either would produce wrong
 * documentation silently (without `strictNullChecks` every `| null` is erased, so an omittable config or a failing
 * value reads as required). Pass the tsconfig the module is compiled with, for an application usually
 * `tsconfig.app.json`.
 */

export function readProgramConfig(options: Pick<ExtractOptions, 'modulePath' | 'tsconfigPath' | 'sourceTsconfigPath'>): ProgramConfig {
	return readProgramConfigWith(options, ts.sys.readFile)
}

/** {@link readProgramConfig}, reading the files through `readFile`. */
export function readProgramConfigWith(options: Pick<ExtractOptions, 'modulePath' | 'tsconfigPath' | 'sourceTsconfigPath'>, readFile: ReadFile): ProgramConfig {
	const modulePath = resolve(options.modulePath)
	const tsconfigPath = options.tsconfigPath !== undefined
		? resolve(options.tsconfigPath)
		: ts.findConfigFile(dirname(modulePath), ts.sys.fileExists)
	let compilerOptions: ts.CompilerOptions = { strict: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ESNext }
	const configFiles: string[] = []
	if (tsconfigPath !== undefined) {
		const parsed = ts.getParsedCommandLineOfConfigFile(tsconfigPath, {}, { ...ts.sys, readFile, onUnRecoverableConfigFileDiagnostic: () => {} })
		if (parsed === undefined)
			throw new Error(`Cannot parse ${tsconfigPath}.`)
		compilerOptions = parsed.options
		if (!parsed.fileNames.some(file => resolve(file) === modulePath))
			throw new Error(`${tsconfigPath} does not include ${modulePath} (${parsed.fileNames.length === 0 ? 'it has no root files: a solution tsconfig?' : 'not in its files or include'}). Pass the tsconfig the module is compiled with (for an application, usually tsconfig.app.json).`)
		if (!(compilerOptions.strictNullChecks ?? compilerOptions.strict ?? false))
			throw new Error(`${tsconfigPath} compiles without strictNullChecks, which erases every "| null" from the types. Enable "strict" (or "strictNullChecks"), or pass the tsconfig the module is compiled with.`)
		configFiles.push(tsconfigPath, ...((compilerOptions.configFile as ts.TsConfigSourceFile | undefined)?.extendedSourceFiles ?? []))
	}
	if (options.sourceTsconfigPath !== undefined) {
		const sourceTsconfigPath = resolve(options.sourceTsconfigPath)
		configFiles.push(sourceTsconfigPath)
		compilerOptions = { ...compilerOptions, paths: { ...compilerOptions.paths, ...readPaths(sourceTsconfigPath, readFile) } }
	}
	return { compilerOptions, configFiles: [...new Set(configFiles.map(file => resolve(file)))], tsconfigPath }
}

/**
 * Parsed source files kept from one program to the next, so that building the program again (a regeneration after an
 * edit) parses only the files whose text changed. A file is read on every build and its parse is reused only when the
 * text is the same; a change of the compiler options drops every parse, and `retain` drops the files a program no
 * longer has. A kept file carries its parse and its binding (TypeScript binds a file once, from its text and the
 * compiler options, which the cache keys by); every program is built and checked from scratch. Internal: not part of
 * the package's API.
 */
export interface SourceFileCache {
	/**
	 * A compiler host for `compilerOptions` that returns the kept parse of a file whose text is unchanged. TypeScript reads
	 * the other files (each `package.json`) through `readFile`.
	 */
	hostFor: (compilerOptions: ts.CompilerOptions, readFile?: ReadFile) => ts.CompilerHost
	/** Keeps the parses of the files of `program` only. */
	retain: (program: ts.Program) => void
}

export function createSourceFileCache(): SourceFileCache {
	let optionsKey: string | undefined
	let parses = new Map<string, ts.SourceFile>()
	return {
		hostFor(compilerOptions, readFile = ts.sys.readFile) {
			// `configFile` is the parsed tsconfig (a syntax tree with parent links); its content is in the other options.
			const key = JSON.stringify(compilerOptions, (name, value: unknown) => name === 'configFile' ? undefined : value)
			if (key !== optionsKey) {
				optionsKey = key
				parses = new Map()
			}
			const base = ts.createCompilerHost(compilerOptions)
			return {
				...base,
				readFile,
				getSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) {
					const parseKey = typeof languageVersionOrOptions === 'object'
						? `${fileName}\0${languageVersionOrOptions.languageVersion}:${languageVersionOrOptions.impliedNodeFormat}:${languageVersionOrOptions.jsDocParsingMode}`
						: `${fileName}\0${languageVersionOrOptions}`
					const kept = parses.get(parseKey)
					if (kept !== undefined && shouldCreateNewSourceFile !== true && base.readFile(fileName) === kept.text)
						return kept
					const sourceFile = base.getSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile)
					if (sourceFile === undefined)
						parses.delete(parseKey)
					else
						parses.set(parseKey, sourceFile)
					return sourceFile
				},
			}
		},
		retain(program) {
			const files = new Set(program.getSourceFiles())
			for (const [parseKey, sourceFile] of parses) {
				if (!files.has(sourceFile))
					parses.delete(parseKey)
			}
		},
	}
}

/** Builds the TypeScript program over the System's module. This is the expensive step a cache hit skips. */
export function createExtractionProgram(options: ExtractOptions, config: ProgramConfig = readProgramConfig(options)): ts.Program {
	return createExtractionProgramWith(options, config, undefined)
}

/**
 * {@link createExtractionProgram} for the docs cache: with `sourceFiles`, the program reuses the parses of the files that
 * did not change since the last program built with it.
 */
export function createExtractionProgramWith(options: ExtractOptions, config: ProgramConfig, sourceFiles: SourceFileCache | undefined, readFile?: ReadFile): ts.Program {
	const create = options.createProgram ?? ts.createProgram
	const compilerOptions = { ...config.compilerOptions, noEmit: true }
	const program = create({
		rootNames: [resolve(options.modulePath)],
		options: compilerOptions,
		...(sourceFiles === undefined ? {} : { host: sourceFiles.hostFor(compilerOptions, readFile) }),
	})
	sourceFiles?.retain(program)
	return program
}

export function extractIr(options: ExtractOptions): SystemIr {
	return extractIrFromProgram(createExtractionProgram(options), options)
}

/** Reads the IR from a program built by `createExtractionProgram`. */
export function extractIrFromProgram(program: ts.Program, options: ExtractOptions): SystemIr {
	const cwd = options.cwd ?? process.cwd()
	const modulePath = resolve(options.modulePath)
	const checker = program.getTypeChecker()
	const sourceFile = program.getSourceFile(modulePath)
	if (sourceFile === undefined)
		throw new Error(`${modulePath} is not part of the program.`)
	const moduleSymbol = checker.getSymbolAtLocation(sourceFile)
	const systemSymbol = moduleSymbol === undefined
		? undefined
		: checker.getExportsOfModule(moduleSymbol)
				.find(symbol => symbol.name === options.exportName)
	if (systemSymbol === undefined)
		throw new Error(`${modulePath} has no export "${options.exportName}".`)

	const types: Record<string, NamedType> = {}
	const namedByDeclaration = new Map<ts.Node, string>()

	const textOf = (type: ts.Type): string => checker.typeToString(type, undefined, TYPE_FORMAT)

	/**
	 * The plugin types of a `WidgetRef<Types>` (Core: `string & { readonly [widgetRefTypes]?: Types }`), read the way
	 * `WidgetRefTypesOf` reads them: the type of the brand property, without `undefined`. `null` for any other type, and
	 * for a reference whose `Types` are not string literals (`WidgetRef<string>` names no type: a plain string).
	 */
	function widgetRefTypesOf(type: ts.Type): string[] | null {
		if (!type.isIntersection() || !type.types.some(member => (member.flags & ts.TypeFlags.String) !== 0))
			return null
		for (const member of type.types) {
			if (!(member.flags & ts.TypeFlags.Object))
				continue
			for (const property of checker.getPropertiesOfType(member)) {
				const declaration = property.valueDeclaration ?? property.declarations?.[0]
				if (declaration === undefined || !ts.isPropertySignature(declaration) || !ts.isComputedPropertyName(declaration.name))
					continue
				const expression = declaration.name.expression
				if (!ts.isIdentifier(expression) || expression.text !== 'widgetRefTypes')
					continue
				const brand = checker.getTypeOfSymbol(property)
				const names = (brand.isUnion() ? brand.types : [brand]).filter(name => !(name.flags & ts.TypeFlags.Undefined))
				if (names.length === 0 || !names.every(name => (name.flags & ts.TypeFlags.StringLiteral) !== 0))
					return null
				return names.map(name => (name as ts.StringLiteralType).value)
			}
		}
		return null
	}

	/** The user-declared interface or alias `type` is an instance of, when it has one and takes no type arguments. */
	function namedDeclarationOf(type: ts.Type): { symbol: ts.Symbol, declaration: ts.InterfaceDeclaration | ts.TypeAliasDeclaration } | null {
		const symbol = type.aliasSymbol ?? type.getSymbol()
		if (symbol === undefined)
			return null
		if (type.aliasSymbol !== undefined ? (type.aliasTypeArguments?.length ?? 0) > 0 : ((type as ts.TypeReference).typeArguments?.length ?? 0) > 0)
			return null
		const declaration = symbol.declarations?.find((candidate): candidate is ts.InterfaceDeclaration | ts.TypeAliasDeclaration => ts.isInterfaceDeclaration(candidate) || ts.isTypeAliasDeclaration(candidate))
		if (declaration === undefined)
			return null
		const file = declaration.getSourceFile()
		if (program.isSourceFileDefaultLibrary(file) || program.isSourceFileFromExternalLibrary(file) || file.fileName.includes('/node_modules/'))
			return null
		return { symbol, declaration }
	}

	function declarationText(declaration: ts.Node): string {
		const file = declaration.getSourceFile()
		const comments = ts.getLeadingCommentRanges(file.text, declaration.getFullStart()) ?? []
		const jsdoc = comments.map(range => file.text.slice(range.pos, range.end))
			.filter(text => text.startsWith('/**'))
			.at(-1)
		return `${jsdoc === undefined ? '' : `${jsdoc}\n`}${declaration.getText(file)}`
	}

	// In the scope of a library file there are only global names.
	const libraryFile = program.getSourceFiles()
		.find(file => program.isSourceFileDefaultLibrary(file))
	const globalInterfaces = libraryFile === undefined ? [] : checker.getSymbolsInScope(libraryFile, ts.SymbolFlags.Interface)
	const globalType = (name: string): ts.Type | undefined => {
		const symbol = globalInterfaces.find(candidate => candidate.name === name)
		return symbol === undefined ? undefined : checker.getDeclaredTypeOfSymbol(symbol)
	}
	const errorType = globalType('Error')
	const functionType = globalType('Function')

	/**
	 * The built-in objects, as Core lists them: the members of the type `BuiltInLeaf` of its `docs.ts`. It is not exported,
	 * but the program contains Core's types, since the System is made with them.
	 */
	const readBuiltInObjects = (): ts.Type[] => {
		for (const { statements } of program.getSourceFiles()) {
			const aliases = new Map(statements.filter(ts.isTypeAliasDeclaration)
				.map(({ name, type }) => [name.text, type]))
			const list = aliases.get('BuiltInLeaf')
			if (list !== undefined && ts.isUnionTypeNode(list) && aliases.has('IsBuiltInLeaf')) {
				return list.types.map(node => checker.getTypeFromTypeNode(node))
					// One that the `lib` of the tsconfig does not have.
					.filter(type => !(type.flags & ts.TypeFlags.Any))
			}
		}
		throw new Error('The program does not contain the types of @deviltea/widget-core.')
	}
	let builtInObjects: ts.Type[] | undefined

	/** Whether Core documents a value of `type` by its description only: the rule of `IsBuiltInLeaf` in its `docs.ts`. */
	function isBuiltInObject(type: ts.Type): boolean {
		builtInObjects ??= readBuiltInObjects()
		return builtInObjects.some(target => checker.isTypeAssignableTo(type, target))
			|| (errorType !== undefined && type.getProperty('stack') !== undefined && checker.isTypeAssignableTo(type, errorType))
			|| (functionType !== undefined && checker.isTypeAssignableTo(type, functionType) && checker.isTypeAssignableTo(functionType, type))
	}

	function baseTypesOf(type: ts.Type): readonly ts.Type[] {
		const target = (type as ts.TypeReference).target ?? type
		return target.isClassOrInterface() ? checker.getBaseTypes(target) : []
	}

	/** Whether `type` is an array or a tuple, or a class or interface that extends one. */
	function isList(type: ts.Type): boolean {
		return checker.isArrayType(type) || checker.isTupleType(type) || baseTypesOf(type)
			.some(isList)
	}

	/** Whether a value of the type can be written with this property: not with a symbol key, nor a class's private member. */
	function isWritable(property: ts.Symbol): boolean {
		// How TypeScript names the property of a `unique symbol`, and a `#private` one.
		if (/^__[@#]/.test(String(property.escapedName)))
			return false
		const { valueDeclaration } = property
		return valueDeclaration === undefined || (ts.getCombinedModifierFlags(valueDeclaration) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) === 0
	}

	/** The type of the keys that are not named: the string index signature's, which covers the others, or any of theirs. */
	function indexShapeOf(type: ts.Type, depth: number): Shape | null {
		// The keys of a value are strings, also where the type says a number, a template literal or a branded string.
		// `typeof Level` of a numeric enum: that a number gives the name back is no key to write.
		if (((type.getSymbol()?.flags ?? 0) & ts.SymbolFlags.Enum) !== 0)
			return null
		const all = checker.getIndexInfosOfType(type)
			.filter(info => !(info.keyType.flags & ts.TypeFlags.ESSymbolLike))
		const covering = all.find(info => info.keyType.flags & ts.TypeFlags.String)
		const shapes = new Map<string, Shape>()
		for (const info of covering === undefined ? all : [covering]) {
			const shape = shapeOf(info.type, depth + 1)
			for (const member of shape.kind === 'union' ? shape.members : [shape])
				shapes.set(JSON.stringify(member), member)
		}
		const members = [...shapes.values()]
		return members.length === 0 ? null : members.length === 1 ? members[0]! : { kind: 'union', members }
	}

	/**
	 * Whether `type` is mapped over a type parameter of a generic Method (`Partial<T>`, `Record<K, Row>`, `Pick<Row, K>`) and
	 * TypeScript does not say what that is for its constraint: it knows no key, or of a union only the keys that all members have.
	 */
	function isMappedOverParameter(type: ts.Type, properties: readonly ts.Symbol[]): boolean {
		const isObject = (part: ts.Type): boolean => (part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) !== 0
		const isOpen = (part: ts.Type): boolean => {
			if ((part.flags & ts.TypeFlags.Index) !== 0)
				return isOpen((part as ts.IndexType).type)
			if ((part.flags & ts.TypeFlags.InstantiableNonPrimitive) !== 0) {
				const constraint = checker.getBaseConstraintOfType(part)
				return properties.length === 0 || (constraint !== undefined && constraint.isUnion() && constraint.types.filter(isObject).length > 1)
			}
			return (part.isUnionOrIntersection() && part.types.some(isOpen)) || part.aliasTypeArguments?.some(isOpen) === true
		}
		const declaration = type.symbol?.declarations?.find(ts.isMappedTypeNode)
		if (declaration === undefined || checker.getIndexInfosOfType(type).length > 0)
			return false
		// What it maps over, with the type arguments of the alias or the interface around it in place. TypeScript keeps it on
		// the type when it lists the properties, but does not publish it.
		const { constraintType } = type as { constraintType?: ts.Type }
		if (constraintType !== undefined)
			return isOpen(constraintType)
		const keys = declaration.typeParameter.constraint
		return type.aliasTypeArguments === undefined ? keys !== undefined && isOpen(checker.getTypeAtLocation(keys)) : type.aliasTypeArguments.some(isOpen)
	}

	function structuralShape(type: ts.Type, depth: number): Shape {
		if (depth > MAX_DEPTH)
			return { kind: 'unknown' }
		const flags = type.flags
		if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))
			return { kind: 'unknown' }
		if (flags & ts.TypeFlags.StringLiteral)
			return { kind: 'literal', value: (type as ts.StringLiteralType).value }
		if (flags & ts.TypeFlags.NumberLiteral)
			return { kind: 'literal', value: (type as ts.NumberLiteralType).value }
		if (flags & ts.TypeFlags.BooleanLiteral)
			return { kind: 'literal', value: textOf(type) === 'true' }
		if (flags & ts.TypeFlags.String)
			return { kind: 'string' }
		if (flags & ts.TypeFlags.Number)
			return { kind: 'number' }
		if (flags & ts.TypeFlags.Boolean)
			return { kind: 'boolean' }
		if (flags & ts.TypeFlags.Null)
			return { kind: 'null' }
		if (type.isUnion()) {
			const members = writtenMembersOf(type)
				.filter(member => !(member.flags & ts.TypeFlags.Undefined))
				.map(member => shapeOf(member, depth + 1))
				.flatMap(shape => shape.kind === 'union' ? shape.members : [shape])
			const hasTrue = members.some(member => member.kind === 'literal' && member.value === true)
			const hasFalse = members.some(member => member.kind === 'literal' && member.value === false)
			const merged = hasTrue && hasFalse
				? [...members.filter(member => !(member.kind === 'literal' && typeof member.value === 'boolean')), { kind: 'boolean' } as Shape]
				: members
			return merged.length === 1 ? merged[0]! : { kind: 'union', members: merged }
		}
		if (checker.isTupleType(type)) {
			const elements = checker.getTypeArguments(type as ts.TypeReference)
				.map(element => shapeOf(element, depth + 1))
			// A type that stands at several positions is one type of the items (`[Point, Point]`, `[Point, Point | null]`).
			const members = elements.flatMap(shape => shape.kind === 'union' ? shape.members : [shape])
			const distinct = new Map(members.map(member => [JSON.stringify(member), member]))
			const items = distinct.size === members.length ? elements : [...distinct.values()]
			// The empty tuple has items of no type: a union without members (see `isEmptyTuple` in `schema.ts`).
			return { kind: 'array', items: items.length === 1 ? items[0]! : { kind: 'union', members: items } }
		}
		if (checker.isArrayType(type))
			return { kind: 'array', items: shapeOf(checker.getTypeArguments(type as ts.TypeReference)[0]!, depth + 1) }
		if (type.isIntersection()) {
			// `string & {}` (which keeps the literals beside it in the editor's completions), or a branded primitive or
			// array: the value is the primitive or the array.
			const branded = type.types.find(member => member.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike) || isList(member))
			if (branded !== undefined)
				return shapeOf(branded, depth + 1)
		}
		if (isBuiltInObject(type))
			return { kind: 'unknown' }
		const item = checker.getIndexInfoOfType(type, ts.IndexKind.Number)
		if (item !== undefined && isList(type))
			return { kind: 'array', items: shapeOf(item.type, depth + 1) }
		if (flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) {
			if (type.getCallSignatures().length > 0)
				return { kind: 'unknown' }
			const properties = checker.getPropertiesOfType(type)
				.filter(isWritable)
			if (isMappedOverParameter(type, properties))
				return { kind: 'unknown' }
			const index = indexShapeOf(type, depth)
			if (properties.length === 0 && index !== null)
				return { kind: 'record', value: index }
			const object: Shape = { kind: 'object', properties: properties.map(property => propertyOf(property, depth)) }
			// Named properties and an index signature: the other keys take the index signature's values.
			if (index !== null)
				object.additional = index
			return object
		}
		return { kind: 'unknown' }
	}

	function propertyOf(property: ts.Symbol, depth: number): ShapeProperty {
		const type = checker.getTypeOfSymbol(property)
		const shape = writtenShape(property, type, depth + 1) ?? shapeOf(type, depth + 1)
		const declaration = property.valueDeclaration
		if (declaration !== undefined && (ts.isPropertySignature(declaration) || ts.isPropertyDeclaration(declaration)) && declaration.type !== undefined)
			orderWidgetRefs(shape, declaration.type)
		return {
			name: property.name,
			optional: (property.flags & ts.SymbolFlags.Optional) !== 0,
			shape,
			doc: emptyDoc(),
		}
	}

	/**
	 * Puts the types of the widget references in `shape` in the order they are written in `node` (`WidgetRef<'A' | 'B'>`):
	 * the checker orders a union's members by when each literal type was first created, which is not the written order.
	 */
	function orderWidgetRefs(shape: Shape, node: ts.TypeNode): void {
		const written: string[] = []
		const collect = (child: ts.Node): void => {
			if (ts.isTypeReferenceNode(child) && ts.isIdentifier(child.typeName) && child.typeName.text === 'WidgetRef') {
				child.typeArguments?.forEach(function literals(argument: ts.Node): void {
					if (ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal))
						written.push(argument.literal.text)
					ts.forEachChild(argument, literals)
				})
			}
			ts.forEachChild(child, collect)
		}
		collect(node)
		if (written.length === 0)
			return
		const rank = (name: string): number => written.includes(name) ? written.indexOf(name) : written.length
		const visit = (current: Shape): void => {
			if (current.kind === 'string' && current.widgetRef !== undefined)
				current.widgetRef.sort((a, b) => rank(a) - rank(b))
			else if (current.kind === 'union')
				current.members.forEach(visit)
			else if (current.kind === 'array')
				visit(current.items)
			else if (current.kind === 'record')
				visit(current.value)
		}
		visit(shape)
	}

	/**
	 * The members of a union. Of one without a name, the unions with a name that it was written with (`Either` of
	 * `(Either | null)[]`): the checker flattens them, but keeps them, for its own messages, in `origin`. That is not part of
	 * its public API (typescript@5): without it, or when they overlap, these are the flattened members. The names in a
	 * union that is a named type itself are not looked for (`type Condition = LeafCondition | ...`).
	 */
	function writtenMembersOf(type: ts.UnionType): ts.Type[] {
		const { origin } = type as { origin?: ts.Type }
		return origin !== undefined && origin.isUnion() && namedDeclarationOf(type) === null ? origin.types : type.types
	}

	function withoutUndefined(type: ts.Type): ts.Type[] {
		return (type.isUnion() ? type.types : [type]).filter(member => !(member.flags & ts.TypeFlags.Undefined))
	}

	/**
	 * The shape of a property written as a union (`boolean | Condition`) or declared optional (`visibleWhen?: Condition`),
	 * read from its type annotation. The checker flattens such a union (and adds `undefined` to an optional property), so
	 * the property's type no longer names `Condition` and it would be expanded inline; the annotation keeps the name.
	 * `null` when the annotation is not the property's type (an instantiated generic member, for example).
	 */
	function writtenShape(property: ts.Symbol, type: ts.Type, depth: number): Shape | null {
		return shapeOfAnnotation(annotationOf(property), type, depth, (property.flags & ts.SymbolFlags.Optional) !== 0)
	}

	function annotationOf({ valueDeclaration }: ts.Symbol): ts.TypeNode | undefined {
		return valueDeclaration !== undefined && (ts.isPropertySignature(valueDeclaration) || ts.isPropertyDeclaration(valueDeclaration) || ts.isParameter(valueDeclaration))
			? valueDeclaration.type
			: undefined
	}

	/** {@link writtenShape} for the annotation of anything that has the type `type`. */
	function shapeOfAnnotation(node: ts.TypeNode | undefined, type: ts.Type, depth: number, isOptional = false): Shape | null {
		if (node === undefined)
			return null
		while (ts.isParenthesizedTypeNode(node))
			node = node.type
		if (!ts.isUnionTypeNode(node) && !isOptional)
			return null
		// `Row | unknown` is `unknown`.
		if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))
			return null
		const written = withoutUndefined(checker.getTypeFromTypeNode(node))
		const actual = withoutUndefined(type)
		if (written.length !== actual.length || !written.every(member => actual.includes(member)))
			return null
		return shapeOfNode(node, depth)
	}

	/** The members of a union as written, those of a union in parentheses included. */
	function memberNodesOf(node: ts.TypeNode): ts.TypeNode[] {
		while (ts.isParenthesizedTypeNode(node))
			node = node.type
		return ts.isUnionTypeNode(node) ? node.types.flatMap(memberNodesOf) : [node]
	}

	function shapeOfNode(node: ts.TypeNode, depth: number): Shape {
		const type = checker.getTypeFromTypeNode(node)
		const all = withoutUndefined(type)
		const written = memberNodesOf(node)
			.map(member => checker.getTypeFromTypeNode(member))
			.map(member => ({ type: member, parts: withoutUndefined(member) }))
			// `never`, an alias of `undefined`, or `'a'` beside `string`.
			.filter(({ parts }) => parts.some(part => all.includes(part)))
		// `Row` beside `Row | Span`, or written twice.
		const kept = written.filter(({ parts }, index) => !written.some((other, at) => at !== index
			&& (parts.length < other.parts.length || (parts.length === other.parts.length && at < index))
			&& parts.every(part => other.parts.includes(part))))
		if (kept.length < 2)
			return shapeOf(kept[0]?.type ?? type, depth)
		const members = kept.map(member => shapeOf(member.type, depth + 1))
			.flatMap(shape => shape.kind === 'union' ? shape.members : [shape])
		const hasTrue = members.some(member => member.kind === 'literal' && member.value === true)
		const hasFalse = members.some(member => member.kind === 'literal' && member.value === false)
		const merged = hasTrue && hasFalse
			? [...members.filter(member => !(member.kind === 'literal' && typeof member.value === 'boolean')), { kind: 'boolean' } as Shape]
			: members
		return merged.length === 1 ? merged[0]! : { kind: 'union', members: merged }
	}

	/**
	 * Begins the walk of a member's type, or of a named type. Nothing is kept from one to another, so that a shape does
	 * not depend on what was walked before.
	 */
	function createWalk() {
		return {
			/** The types without a name that the walk has entered and that may belong to a cycle (Tarjan's algorithm). */
			open: [] as ts.Type[],
			/** The position of each of them in `open`. */
			positions: new Map<ts.Type, number>(),
			/** The lowest position reached from the type the walk is in. */
			lowest: Number.POSITIVE_INFINITY,
			/** The types of the cycles it found: untyped wherever it reaches them. */
			cyclic: new Set<ts.Type>(),
		}
	}
	let walk = createWalk()
	let nestedWalks = 0
	const waiting: (() => void)[] = []

	/** The shape of `type`; a user-declared named type is registered in `types` and referenced by name. */
	function shapeOf(type: ts.Type, depth = 0): Shape {
		// A widget reference is a string, also behind an alias of its own: it never becomes a named type.
		const widgetRef = widgetRefTypesOf(type)
		if (widgetRef !== null)
			return { kind: 'string', widgetRef }
		// `T` of a generic Method is what it extends, as Core's types infer it.
		if (type.flags & ts.TypeFlags.InstantiableNonPrimitive) {
			const constraint = checker.getBaseConstraintOfType(type)
			return constraint === undefined || constraint === type ? { kind: 'unknown' } : shapeOf(constraint, depth)
		}
		// An alias of `Row | undefined` is `Row`: no output shows the `undefined`, and the docs there are those of `Row`.
		const present = type.isUnion() ? withoutUndefined(type) : []
		if (present.length === 1 && namedDeclarationOf(present[0]!) !== null)
			return shapeOf(present[0]!, depth)
		const named = namedDeclarationOf(type)
		if (named === null) {
			// A recursive type without a name of its own (one from a dependency, such as Core's `JsonValue`) cannot be
			// referenced: the whole type is untyped instead of being expanded to the depth limit. So is every other type
			// of the same cycle, whichever of them is reached first.
			if (walk.cyclic.has(type))
				return { kind: 'unknown' }
			const { open, positions } = walk
			const known = positions.get(type)
			if (known !== undefined) {
				walk.lowest = Math.min(walk.lowest, known)
				return { kind: 'unknown' }
			}
			const position = open.push(type) - 1
			positions.set(type, position)
			const outer = walk.lowest
			walk.lowest = Number.POSITIVE_INFINITY
			const shape = structuralShape(type, depth)
			const reached = walk.lowest
			walk.lowest = reached < position ? Math.min(outer, reached) : outer
			// Its cycle began above it, where the result is discarded.
			if (reached < position)
				return { kind: 'unknown' }
			for (const member of open.splice(position)) {
				positions.delete(member)
				if (reached === position)
					walk.cyclic.add(member)
			}
			return reached === position ? { kind: 'unknown' } : shape
		}
		const existing = namedByDeclaration.get(named.declaration)
		if (existing !== undefined)
			return { kind: 'ref', name: existing }
		let name = named.symbol.name
		for (let suffix = 2; name in types; suffix++)
			name = `${named.symbol.name}${suffix}`
		namedByDeclaration.set(named.declaration, name)
		// Registered before the walk so a recursive type refers to itself instead of looping.
		const entry: NamedType = {
			name,
			text: declarationText(named.declaration),
			file: relative(cwd, named.declaration.getSourceFile().fileName),
			shape: { kind: 'unknown' },
			doc: emptyDoc(),
		}
		types[name] = entry
		// A walk of its own, so that the shape does not depend on where the type is reached first.
		const walkEntry = (): void => {
			const outer = walk
			walk = createWalk()
			++nestedWalks
			entry.shape = structuralShape(type, 0)
			--nestedWalks
			walk = outer
		}
		if (nestedWalks < MAX_NESTED_WALKS)
			walkEntry()
		else
			waiting.push(walkEntry)
		return { kind: 'ref', name }
	}

	function nonNullable(type: ts.Type): { type: ts.Type, hadNull: boolean } {
		const hadNull = type.isUnion() && type.types.some(member => (member.flags & ts.TypeFlags.Null) !== 0)
		return { type: checker.getNonNullableType(type), hadNull }
	}

	function membersOf(interfaces: ts.Type, section: string): { symbol: ts.Symbol, type: ts.Type }[] | null {
		const property = interfaces.getProperty(section)
		if (property === undefined || (property.flags & ts.SymbolFlags.Optional) !== 0)
			return null
		return checker.getPropertiesOfType(checker.getTypeOfSymbol(property))
			.map(symbol => ({ symbol, type: checker.getTypeOfSymbol(symbol) }))
	}

	/** The string literal values of `type` (a literal or a union of literals), or `null` when it is anything else. */
	function literalNames(type: ts.Type): string[] | null {
		const members = type.isUnion() ? type.types : [type]
		if (!members.every(member => (member.flags & ts.TypeFlags.StringLiteral) !== 0))
			return null
		return members.map(member => (member as ts.StringLiteralType).value)
	}

	/** `[Shape, Types]` when `type` is a `WidgetContract<Shape, Types>` (`WidgetChild` included), otherwise `null`. */
	function contractArguments(type: ts.Type): readonly [ts.Type, ts.Type] | null {
		const symbol = type.getSymbol()
		if (symbol?.name !== 'WidgetContract' || !(type.flags & ts.TypeFlags.Object) || !((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference))
			return null
		const [shape, types] = checker.getTypeArguments(type as ts.TypeReference)
		return shape === undefined || types === undefined ? null : [shape, types]
	}

	function slotOf(pluginType: string, symbol: ts.Symbol): SlotIr {
		const type = checker.getTypeOfSymbol(symbol)
		const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0]
		const expectationText = declaration !== undefined && ts.isPropertySignature(declaration) && declaration.type !== undefined
			? declaration.type.getText()
			: textOf(type)
		const slot: SlotIr = { name: symbol.name, doc: emptyDoc(), expected: null, contract: null, expectationText }
		const names = literalNames(type)
		if (names !== null) {
			slot.expected = names
			return slot
		}
		const contract = contractArguments(type)
		if (contract === null)
			throw new Error(`${pluginType}.slots.${symbol.name}: expected a union of plugin types, a WidgetContract or WidgetChild, got ${textOf(type)}.`)
		const [shape, types] = contract
		if (!(types.flags & ts.TypeFlags.Never)) {
			const expected = literalNames(types)
			if (expected === null)
				throw new Error(`${pluginType}.slots.${symbol.name}: the Types of the WidgetContract must be plugin type literals, got ${textOf(types)}.`)
			slot.expected = expected
		}
		if (checker.getPropertiesOfType(shape).length > 0)
			slot.contract = textOf(shape)
		return slot
	}

	/** How the return type of a Method that returns no value is shown (as in Core's `IsNoValue`), or `null` when it returns one. */
	function noValueText(type: ts.Type): string | null {
		const flags = (type.isUnion() ? type.types : [type]).map(member => member.flags)
		if (!flags.every(flag => (flag & (ts.TypeFlags.VoidLike | ts.TypeFlags.Never)) !== 0))
			return null
		if (flags.some(flag => (flag & ts.TypeFlags.Void) !== 0))
			return 'void'
		return flags.some(flag => (flag & ts.TypeFlags.Undefined) !== 0) ? 'undefined' : 'never'
	}

	function hasCapability(interfaces: ts.Type, capability: Capability): boolean {
		const property = interfaces.getProperty(capability)
		return property !== undefined && (property.flags & ts.SymbolFlags.Optional) === 0
	}

	function extractPlugin(pluginType: ts.Type): PluginIr {
		const [typeArgument, interfaces] = pluginType.aliasTypeArguments ?? checker.getTypeArguments(pluginType as ts.TypeReference)
		if (typeArgument === undefined || interfaces === undefined || !(typeArgument.flags & ts.TypeFlags.StringLiteral))
			throw new Error(`Cannot read the plugin type and Interfaces of ${textOf(pluginType)}: expected WidgetPlugin<'Literal', Interfaces>.`)
		const type = (typeArgument as ts.StringLiteralType).value
		const refs = new Set<string>()
		const track = (memberType: ts.Type, annotation?: ts.TypeNode): Shape => {
			walk = createWalk()
			const shape = shapeOfAnnotation(annotation, memberType, 0, true) ?? shapeOf(memberType)
			while (waiting.length > 0)
				waiting.pop()!()
			addTypeNames(shape, refs)
			// Grows while it is walked.
			for (const name of refs)
				addTypeNames(types[name]!.shape, refs)
			return shape
		}
		/** The positions of a tuple; `node` is its annotation, for the elements that have no label. */
		const positionsOf = (tuple: ts.Type, node: ts.TypeNode | undefined): PositionIr<{ label: string | null, optional: boolean }>[] => {
			const { labeledElementDeclarations: labels, elementFlags } = (tuple as ts.TupleTypeReference).target
			const elements = node !== undefined && ts.isTupleTypeNode(node) ? node.elements : undefined
			return checker.getTypeArguments(tuple as ts.TypeReference)
				.map((element, index) => {
					const label = labels?.[index]
					const flags = elementFlags[index]!
					const isRest = (flags & ts.ElementFlags.Rest) !== 0
					const text = textOf(element)
					const shape = track(element, isRest ? undefined : label?.type ?? elements?.[index])
					return {
						label: label === undefined ? null : label.name.getText(),
						typeText: isRest ? `${/^[\w.]+$/.test(text) ? text : `(${text})`}[]` : text,
						optional: (flags & ts.ElementFlags.Optional) !== 0,
						shape: isRest ? { kind: 'array', items: shape } : shape,
						doc: '',
						...(isRest ? { rest: true as const } : {}),
					}
				})
		}
		/** The members of the type as they are shown side by side in a union. */
		const memberTextsOf = (element: ts.Type): string[] => {
			if (element.isUnion()) {
				const text = textOf(element)
				const ends = [...text.matchAll(/ \| (?:undefined|null)(?=$| \| (?:undefined|null)(?:$| \|))/g)]
				return ends.length === 0 ? [text] : [text.slice(0, ends[0]!.index), ...ends.map(([end]) => end.slice(3))]
			}
			const text = textOf(element)
			const isFunction = element.getCallSignatures().length + element.getConstructSignatures().length > 0 && text.includes('=>') && !text.startsWith('{')
			return [isFunction ? `(${text})` : text]
		}
		/** The positions of a payload written as a union of tuples: the first ones together, the second ones, and so on. */
		const positionsOfAny = (tuples: readonly ts.Type[]): Pick<EventIr, 'payload' | 'shortest'> => {
			const all = tuples.map(tuple => positionsOf(tuple, undefined))
			const shortest = Math.min(...all.map(positions => positions.length))
			const unique = <Value>(values: Value[]): Value[] => [...new Map(values.map(value => [JSON.stringify(value), value]))
				.values()]
			const payload = Array.from({ length: Math.max(...all.map(positions => positions.length)) }, (_, index): EventIr['payload'][number] => {
				const here = all.flatMap(positions => positions.slice(index, index + 1))
				const labels = unique(here.map(({ label }) => label))
				const shapes = unique(here.map(({ shape }) => shape))
				const texts = unique([
					...tuples.flatMap(tuple => checker.getTypeArguments(tuple as ts.TypeReference)
						.slice(index, index + 1)
						.flatMap(memberTextsOf)),
					...(index < shortest ? [] : ['undefined']),
				])
				const isEmpty = (text: string): boolean => text === 'null' || text === 'undefined'
				return {
					label: labels.length === 1 ? labels[0]! : null,
					typeText: texts.length === 1 ? here[0]!.typeText : [...texts.filter(text => !isEmpty(text)), ...texts.filter(isEmpty)].join(' | '),
					shape: shapes.length === 1 ? shapes[0]! : { kind: 'union', members: shapes },
					doc: '',
				}
			})
			return { payload, shortest }
		}
		const interfacesSymbol = interfaces.aliasSymbol ?? interfaces.getSymbol()
		const plugin: PluginIr = {
			type,
			interfacesName: interfacesSymbol === undefined || interfacesSymbol.name.startsWith('__') ? null : interfacesSymbol.name,
			doc: emptyDoc(),
			capabilities: Object.fromEntries(CAPABILITIES.map(capability => [capability, hasCapability(interfaces, capability)])) as Record<Capability, boolean>,
			config: null,
			slots: [],
			state: [],
			properties: [],
			methods: [],
			watchers: [],
			events: [],
			reasons: null,
			typeNames: [],
		}

		const configProperty = interfaces.getProperty('config')
		if (configProperty !== undefined && !(configProperty.flags & ts.SymbolFlags.Optional)) {
			const configType = checker.getTypeOfSymbol(configProperty)
			const raw = configType.getProperty('raw')
			const resolved = configType.getProperty('resolved')
			if (raw === undefined || resolved === undefined)
				throw new Error(`${type}: config must declare both raw and resolved.`)
			const rawType = checker.getTypeOfSymbol(raw)
			const resolvedType = checker.getTypeOfSymbol(resolved)
			const { type: rawValue, hadNull } = nonNullable(rawType)
			const resolvedShape = track(resolvedType)
			plugin.config = {
				doc: emptyDoc(),
				rawText: textOf(rawType),
				resolvedText: textOf(resolvedType),
				rawShape: track(rawValue),
				resolvedShape,
				omittable: hadNull,
			}
		}

		const slotsProperty = interfaces.getProperty('slots')
		if (slotsProperty !== undefined && !(slotsProperty.flags & ts.SymbolFlags.Optional)) {
			const slotsType = checker.getTypeOfSymbol(slotsProperty)
			// `slots: never` is the explicit-empty spelling: no properties. A string type is the 0.2 union form.
			if (!(slotsType.flags & ts.TypeFlags.Never) && (slotsType.flags & ts.TypeFlags.StringLike || (slotsType.isUnion() && slotsType.types.some(member => member.flags & ts.TypeFlags.StringLike))))
				throw new Error(`${type}.slots is a union of names (${textOf(slotsType)}); Core 0.3 declares slots as a record { name: Expected }.`)
			plugin.slots = (slotsType.flags & ts.TypeFlags.Never)
				? []
				: checker.getPropertiesOfType(slotsType)
						.map(symbol => slotOf(type, symbol))
		}

		plugin.state = (membersOf(interfaces, 'state') ?? []).map(({ symbol, type: memberType }): StateIr => {
			return { name: symbol.name, typeText: textOf(memberType), shape: track(memberType, annotationOf(symbol)), doc: emptyDoc(), authorWritable: null }
		})
		plugin.properties = (membersOf(interfaces, 'properties') ?? []).map(({ symbol, type: memberType }): MemberIr => {
			return { name: symbol.name, typeText: textOf(memberType), shape: track(memberType, annotationOf(symbol)), doc: emptyDoc() }
		})
		plugin.methods = (membersOf(interfaces, 'methods') ?? []).map(({ symbol, type: memberType }): MethodIr => {
			// Of an overloaded one the last, as Core's types take it.
			const signature = checker.getSignaturesOfType(memberType, ts.SignatureKind.Call)
				.at(-1)
			if (signature === undefined)
				throw new Error(`${type}.methods.${symbol.name} is not callable.`)
			const params = signature.getParameters()
				.flatMap((parameter): MethodIr['params'] => {
					const parameterType = checker.getTypeOfSymbol(parameter)
					const declaration = parameter.valueDeclaration
					const isParameter = declaration !== undefined && ts.isParameter(declaration)
					if (isParameter && declaration.dotDotDotToken !== undefined) {
						if (checker.isTupleType(parameterType)) {
							return positionsOf(parameterType, undefined)
								.map(({ label, optional, ...position }, index) => ({ name: label ?? `${parameter.name}_${index}`, optional, ...position }))
						}
						return [{ name: parameter.name, typeText: textOf(parameterType), optional: false, doc: '', shape: track(parameterType), rest: true }]
					}
					return [{ name: parameter.name, typeText: textOf(parameterType), optional: isParameter && checker.isOptionalParameter(declaration), doc: '', shape: track(parameterType, annotationOf(parameter)) }]
				})
			const returnType = signature.getReturnType()
			const returnShape = track(returnType, signature.getDeclaration()?.type)
			const returnText = noValueText(returnType) ?? textOf(returnType)
			return {
				name: symbol.name,
				signature: `${symbol.name}(${params.map(param => `${param.rest === true ? '...' : ''}${param.name}${param.optional ? '?' : ''}: ${param.typeText}`)
					.join(', ')}): ${returnText}`,
				params,
				returnText,
				returnShape,
				returnsDoc: '',
				doc: emptyDoc(),
			}
		})
		plugin.watchers = (membersOf(interfaces, 'watchers') ?? []).map(({ symbol }) => ({ name: symbol.name, doc: emptyDoc() }))
		plugin.events = (membersOf(interfaces, 'events') ?? []).map(({ symbol, type: memberType }): EventIr => {
			return {
				name: symbol.name,
				...(memberType.isUnion() && memberType.types.every(tuple => checker.isTupleType(tuple))
					? positionsOfAny(memberType.types)
					: {
							payload: checker.isTupleType(memberType)
								? positionsOf(memberType, annotationOf(symbol))
										.map(({ optional: _optional, ...position }) => position)
								: [],
						}),
				doc: emptyDoc(),
			}
		})
		const reasons = membersOf(interfaces, 'reasons')
		if (reasons !== null) {
			plugin.reasons = reasons.map(({ symbol, type: memberType }): ReasonIr => {
				const payload = (memberType.flags & ts.TypeFlags.Void) !== 0 ? null : { typeText: textOf(memberType), shape: track(memberType, annotationOf(symbol)) }
				return { name: symbol.name, payload, doc: emptyDoc() }
			})
		}
		plugin.typeNames = [...refs].sort()
		return plugin
	}

	const systemType = checker.getTypeOfSymbol(systemSymbol)
	const pluginsProperty = systemType.getProperty('plugins')
	if (pluginsProperty === undefined)
		throw new Error(`Export "${options.exportName}" is not a WidgetSystem: it has no "plugins".`)
	const pluginsType = checker.getTypeOfSymbol(pluginsProperty)
	if (!checker.isTupleType(pluginsType)) {
		throw new Error(`The plugins of "${options.exportName}" are not a tuple (${textOf(pluginsType)
			.slice(0, 120)}), so its plugin types cannot be enumerated. Declare the plugin list \`as const\`.`)
	}
	const plugins = checker.getTypeArguments(pluginsType as ts.TypeReference)
		.map(extractPlugin)

	const ir: SystemIr = {
		irVersion: 3,
		system: options.exportName,
		module: relative(cwd, modulePath),
		plugins,
		types: Object.fromEntries(Object.entries(types)
			.sort(([a], [b]) => a.localeCompare(b))),
		mismatches: [],
		prose: false,
		docsIssues: [],
		docsCount: { descriptions: 0, documented: 0 },
	}
	if (options.runtime !== undefined)
		applyRuntimeFacts(ir, options.runtime)
	return ir
}

function compareNames(label: string, fromTypes: readonly string[], fromRuntime: readonly string[], mismatches: string[]): void {
	const missing = fromTypes.filter(name => !fromRuntime.includes(name))
	const extra = fromRuntime.filter(name => !fromTypes.includes(name))
	if (missing.length > 0)
		mismatches.push(`${label}: declared in the types but not at runtime: ${missing.join(', ')}.`)
	if (extra.length > 0)
		mismatches.push(`${label}: declared at runtime but not in the types: ${extra.join(', ')}.`)
}

/**
 * Fills the runtime-only facts and records every difference between the types and the runtime in `ir.mismatches`:
 * capability presence (all seven), and the names of slots, State, Properties and Events. Method and watcher names are
 * not compared here: neither the catalog nor `inspectPlugin` lists them (`plugin.docs` does; `applyPluginDocs`
 * compares them). The runtime-only facts are `authorWritable` and the prose, which `applyPluginDocs` reads from
 * `plugin.docs`.
 */
export function applyRuntimeFacts(ir: SystemIr, runtime: RuntimeFacts): void {
	const mismatches = ir.mismatches
	compareNames('plugin types', ir.plugins.map(plugin => plugin.type), runtime.plugins.map(plugin => plugin.type), mismatches)
	for (const plugin of ir.plugins) {
		const facts = runtime.plugins.find(candidate => candidate.type === plugin.type)
		if (facts === undefined)
			continue
		for (const capability of CAPABILITIES) {
			if (plugin.capabilities[capability] !== facts.capabilities[capability])
				mismatches.push(`${plugin.type}.${capability}: the types ${plugin.capabilities[capability] ? 'declare' : 'do not declare'} the capability but the runtime ${facts.capabilities[capability] ? 'does' : 'does not'}.`)
		}
		if (plugin.capabilities.slots && facts.slots !== null)
			compareNames(`${plugin.type}.slots`, plugin.slots.map(slot => slot.name), facts.slots, mismatches)
		if (plugin.capabilities.state && facts.state !== null)
			compareNames(`${plugin.type}.state`, plugin.state.map(member => member.name), facts.state.map(member => member.name), mismatches)
		if (plugin.capabilities.properties && facts.properties !== null)
			compareNames(`${plugin.type}.properties`, plugin.properties.map(member => member.name), facts.properties, mismatches)
		if (plugin.capabilities.events && facts.events !== null)
			compareNames(`${plugin.type}.events`, plugin.events.map(member => member.name), facts.events, mismatches)
		for (const member of plugin.state)
			member.authorWritable = facts.state?.find(candidate => candidate.name === member.name)?.authorWritable ?? null
	}
	applyPluginDocs(ir, runtime)
}
