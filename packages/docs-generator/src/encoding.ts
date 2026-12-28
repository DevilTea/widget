/**
 * The value re-encoding the LLM profile uses for config values, shared by the flat/tree converters and the schema
 * emitter (which needs `recursiveTypeNames`).
 *
 * - a dictionary (`Record<string, T>`) is a list of `{ key, value }` entries, and a dictionary that is a member of a
 *   union is the object `{ entries: [...] }` holding that list, so it cannot be mistaken for an array member or for a
 *   value that fits no member;
 * - an untyped value, or a value of a recursive named type, is JSON text;
 * - everything else keeps its shape, and a value that does not fit the declared shape passes through unchanged,
 *   except at a dictionary, where it is JSON text (an array there would read as an entry list);
 * - a value of a union is written as the member it fits at every depth, and in another way if that would not read back
 *   as the value and another way does (`encodeUnion`).
 *
 * `decode(encode(value, shape), shape)` equals `value`, whether or not the value fits the shape, so a wrong value stays
 * wrong and Core diagnoses it. The exceptions, all in a union that no literal tells apart, are in `AGENTS.md` ("Known
 * limits").
 */

import type { Shape, ShapeProperty, SystemIr } from './ir'

/** Adds the named types that `shape` names to `into`, not those that these name in turn. */
export function addTypeNames(shape: Shape, into: Set<string>): void {
	switch (shape.kind) {
		case 'ref':
			into.add(shape.name)
			return
		case 'array':
			addTypeNames(shape.items, into)
			return
		case 'record':
			addTypeNames(shape.value, into)
			return
		case 'union':
			shape.members.forEach(member => addTypeNames(member, into))
			return
		case 'object':
			shape.properties.forEach(property => addTypeNames(property.shape, into))
			if (shape.additional !== undefined)
				addTypeNames(shape.additional, into)
	}
}

/** The names of the named types that reach themselves, which the LLM profile cannot express with `$ref`. */
export function recursiveTypeNames(ir: SystemIr): Set<string> {
	const named = new Map(Object.entries(ir.types)
		.map(([name, type]) => {
			const names = new Set<string>()
			addTypeNames(type.shape, names)
			return [name, names]
		}))
	const recursive = new Set<string>()
	for (const [name, names] of named) {
		// Grows while it is walked.
		const reached = new Set(names)
		for (const other of reached) {
			named.get(other)
				?.forEach(next => reached.add(next))
		}
		if (reached.has(name))
			recursive.add(name)
	}
	return recursive
}

type EntryList = readonly { readonly key: string, readonly value: unknown }[]

/**
 * The flat form of a dictionary: `[{ key, value }]`, each key a string that occurs once. A list with a repeated key, or
 * with something beside `key` and `value`, is none: read as a dictionary, it would lose that part without a word.
 */
function isEntryList(value: unknown): value is EntryList {
	if (!Array.isArray(value))
		return false
	const keys = new Set<string>()
	return value.every((entry) => {
		if (!isPlainObject(entry) || typeof entry.key !== 'string' || !Object.hasOwn(entry, 'value') || Object.keys(entry).length !== 2 || keys.has(entry.key))
			return false
		keys.add(entry.key)
		return true
	})
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Sets an own property; `__proto__` must become an own property, never the prototype. */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

/** Whether two JSON values are equal, key order included. */
function isSame(a: unknown, b: unknown): boolean {
	if (Object.is(a, b))
		return true
	if (Array.isArray(a))
		return Array.isArray(b) && a.length === b.length && a.every((item, index) => isSame(item, b[index]))
	if (!isPlainObject(a) || !isPlainObject(b))
		return false
	const keys = Object.keys(a)
	const others = Object.keys(b)
	return keys.length === others.length && keys.every((key, index) => key === others[index] && isSame(a[key], b[key]))
}

export interface ValueEncoding {
	/** Authored value -> LLM-profile value. */
	encode: (value: unknown, shape: Shape) => unknown
	/** LLM-profile value -> authored value. */
	decode: (value: unknown, shape: Shape) => unknown
}

/** Whether the LLM profile writes a value of `shape` as JSON text: an untyped value, one of a recursive or unknown named type, or one of a type that only names such a type. */
export function isOpaqueShape(ir: SystemIr, recursive: ReadonlySet<string>, shape: Shape): boolean {
	return shape.kind === 'unknown' || (shape.kind === 'ref' && (recursive.has(shape.name) || ir.types[shape.name] === undefined || isOpaqueShape(ir, recursive, ir.types[shape.name]!.shape)))
}

/** The shape behind the named types `shape` refers to, stopping at an opaque one. */
export function resolveShape(ir: SystemIr, recursive: ReadonlySet<string>, shape: Shape): Shape {
	let current = shape
	while (current.kind === 'ref' && !isOpaqueShape(ir, recursive, current))
		current = ir.types[current.name]!.shape
	return current
}

/** The key of the object that holds a dictionary's entry list where the dictionary is a member of a union. */
export const UNION_ENTRIES_KEY = 'entries'

export function createValueEncoding(ir: SystemIr): ValueEncoding {
	const recursive = recursiveTypeNames(ir)
	const isOpaque = (shape: Shape): boolean => isOpaqueShape(ir, recursive, shape)
	const resolve = (shape: Shape): Shape => resolveShape(ir, recursive, shape)

	/**
	 * What was found out about the objects of the value being converted, by the union they are a value of. Every level of a
	 * nested union asks about the levels below once per member, which without this takes exponential time in the depth.
	 * One conversion long: between two of them the caller may change its objects.
	 */
	let fitted: WeakMap<object, Map<Shape, boolean>>[] = []
	/** The member `encodeUnion` wrote an object as, or `null` when it is written as it is. */
	let written = new WeakMap<object, Map<readonly Shape[], Shape | null>>()

	function forget(): void {
		fitted = [new WeakMap(), new WeakMap(), new WeakMap()]
		written = new WeakMap()
	}

	const flattened = new WeakMap<readonly Shape[], readonly Shape[]>()

	/**
	 * The members of a union with those of a member that is itself a union in its place: a named union stays a `ref` in
	 * the union it is written in. A recursive type is opaque, so this ends.
	 */
	function membersOf(members: readonly Shape[]): readonly Shape[] {
		let all = flattened.get(members)
		if (all === undefined) {
			all = members.flatMap((member) => {
				const shape = resolve(member)
				return shape.kind === 'union' ? membersOf(shape.members) : [member]
			})
			flattened.set(members, all)
		}
		return all
	}

	const literals = new WeakMap<ShapeProperty, ReturnType<typeof readLiterals>>()

	/** The literal values (`null` included) a property admits when it is a discriminant (a literal or a union of literals), else `null`. */
	function literalsOf(property: ShapeProperty): ReturnType<typeof readLiterals> {
		let values = literals.get(property)
		if (values === undefined) {
			values = readLiterals(property)
			literals.set(property, values)
		}
		return values
	}

	function readLiterals(property: ShapeProperty): readonly (string | number | boolean | null)[] | null {
		const values: (string | number | boolean | null)[] = []
		for (const member of membersOf([property.shape])
			.map(resolve)) {
			if (member.kind === 'literal')
				values.push(member.value)
			else if (member.kind === 'null')
				values.push(null)
			else
				return null
		}
		return values
	}

	/**
	 * Whether `value` could be an instance of `shape`, shallowly: the JSON type fits, and for an object every
	 * required key is present and every discriminant property has one of its literal values. `flat` says which
	 * of the two encodings `value` is in.
	 */
	function matches(value: unknown, shape: Shape, flat: boolean): boolean {
		if (isOpaque(shape))
			return flat ? typeof value === 'string' : true
		const resolved = resolve(shape)
		switch (resolved.kind) {
			case 'string':
				return typeof value === 'string'
			case 'number':
				return typeof value === 'number'
			case 'boolean':
				return typeof value === 'boolean'
			case 'null':
				return value === null
			case 'literal':
				return value === resolved.value
			case 'array':
				return Array.isArray(value)
			case 'record':
				// Reached in the tree form only: in the flat form a dictionary is a union member, held by `{ entries }`.
				return isPlainObject(value)
			case 'object':
				return isPlainObject(value) && resolved.properties.every((property) => {
					if (!Object.hasOwn(value, property.name))
						return property.optional
					const admitted = literalsOf(property)
					return admitted === null || admitted.includes(value[property.name] as string | number | boolean | null)
				})
			case 'union':
				return resolved.members.some(member => matchesMember(value, member, flat))
			default:
				return true
		}
	}

	/** `matches` for a member of a union, where the flat form of a dictionary is `{ entries: [...] }`. */
	function matchesMember(value: unknown, member: Shape, flat: boolean): boolean {
		if (flat && resolve(member).kind === 'record')
			return isWrappedEntries(value)
		return matches(value, member, flat)
	}

	/**
	 * Whether `value` is an instance of `shape` at every depth: in the tree form what the full schema accepts, in the
	 * `flat` form what the LLM schema accepts, where JSON text must also hold a value of its type. An index signature is
	 * taken as declared in both. `lenient` also takes the flat form of a value that is wrong at a dictionary: its JSON text.
	 */
	function fits(value: unknown, shape: Shape, flat: boolean, lenient = false): boolean {
		if (isOpaque(shape)) {
			if (flat) {
				if (typeof value !== 'string')
					return false
				const parsed = parseJsonText(value)
				return parsed !== value && fits(parsed, shape, false)
			}
			const type = shape.kind === 'ref' ? ir.types[shape.name] : undefined
			return type === undefined || fits(value, type.shape, false)
		}
		const resolved = resolve(shape)
		switch (resolved.kind) {
			case 'array':
				return Array.isArray(value) && value.every(item => fits(item, resolved.items, flat, lenient))
			case 'record':
				if (lenient && typeof value === 'string')
					return decodeMisfit(value) !== value
				return flat
					? isEntryList(value) && value.every(entry => fits(entry.value, resolved.value, flat, lenient))
					: isPlainObject(value) && Object.values(value)
						.every(entry => fits(entry, resolved.value, flat))
			case 'union': {
				const known = typeof value === 'object' && value !== null ? recordOf(fitted[!flat ? 0 : lenient ? 2 : 1]!, value) : undefined
				let answer = known?.get(resolved)
				if (answer === undefined) {
					// The shallow test first: a literal settles most members without a look inside.
					answer = membersOf(resolved.members)
						.some(member => matchesMember(value, member, flat) && fitsMember(value, member, flat, lenient))
					known?.set(resolved, answer)
				}
				return answer
			}
			case 'object':
				return isPlainObject(value)
					&& resolved.properties.every(property => property.optional || Object.hasOwn(value, property.name))
					&& Object.entries(value)
						.every(([key, entry]) => {
							const declared = resolved.properties.find(property => property.name === key)?.shape ?? resolved.additional
							return declared !== undefined && fits(entry, declared, flat, lenient)
						})
			default:
				return matches(value, resolved, flat)
		}
	}

	/** `fits` for a member of a union, where the flat form of a dictionary is `{ entries: [...] }`. */
	function fitsMember(value: unknown, member: Shape, flat: boolean, lenient = false): boolean {
		if (flat && resolve(member).kind === 'record')
			return isWrappedEntries(value) && fits(value[UNION_ENTRIES_KEY], member, flat, lenient)
		return fits(value, member, flat, lenient)
	}

	/**
	 * The union members `value` may belong to, looking into named unions, the likeliest first: a member it fits at every
	 * depth, then (in the flat form) one it fits but for JSON text at a dictionary, then one it matches only shallowly.
	 * Among those of an object value, a member that declares every key of it comes first, then a dictionary or JSON text,
	 * then an object type with an index signature: in the flat form a dictionary is `{ entries }`, which such an object
	 * type would also take. JSON text of an object or an array comes before a string: the only way to write such a value.
	 */
	function candidatesOf(value: unknown, members: readonly Shape[], flat: boolean): Shape[] {
		const candidates = membersOf(members)
			.filter(member => matchesMember(value, member, flat))
		if (candidates.length <= 1)
			return candidates
		const keys = isPlainObject(value) ? Object.keys(value) : null
		const rankOf = (candidate: Shape): number => {
			const misfit = fitsMember(value, candidate, flat) ? 0 : flat && fitsMember(value, candidate, flat, true) ? 4 : 8
			if (keys === null)
				return misfit === 0 && flat && isOpaque(candidate) && isClearlyText(value) ? -1 : misfit
			const shape = resolve(candidate)
			if (shape.kind === 'object' && keys.every(key => shape.properties.some(property => property.name === key)))
				return misfit
			if (shape.kind === 'record' || isOpaque(candidate))
				return misfit + 1
			return misfit + (shape.kind === 'object' && shape.additional !== undefined ? 2 : 3)
		}
		return candidates.map(candidate => ({ candidate, rank: rankOf(candidate) }))
			.sort((a, b) => a.rank - b.rank)
			.map(({ candidate }) => candidate)
	}

	/**
	 * Whether a value that can be a string or JSON text is taken for the text: that of an object or an array, and of a string,
	 * so that a string which looks like such text can be written as one. `5` and `null` stay strings if the string comes first.
	 */
	function isClearlyText(value: unknown): boolean {
		const parsed = parseJsonText(value)
		return (typeof parsed === 'object' && parsed !== null) || (typeof parsed === 'string' && parsed !== value)
	}

	/**
	 * The flat form of a value of a union: that of the first candidate that `decodeUnion` reads back as the value (it
	 * sees the flat form only, and may take it for another member's), or else the value itself if that is read back. When
	 * nothing is, that of the likeliest candidate, which reads as another value.
	 */
	function encodeUnion(value: unknown, members: readonly Shape[]): unknown {
		const known = typeof value === 'object' && value !== null ? recordOf(written, value) : undefined
		const decided = known?.get(members)
		if (decided !== undefined)
			return encodeAs(value, decided)
		const candidates = candidatesOf(value, members, false)
		for (const member of [...candidates, null]) {
			const encoded = encodeAs(value, member)
			if (isSame(decodeUnion(encoded, members), value)) {
				known?.set(members, member)
				return encoded
			}
		}
		const likeliest = candidates[0] ?? null
		known?.set(members, likeliest)
		return encodeAs(value, likeliest)
	}

	/** The flat form of a value of the union member `member`, a dictionary's entry list held by `{ entries }`; for `null`, the value. */
	function encodeAs(value: unknown, member: Shape | null): unknown {
		if (member === null)
			return value
		const converted = convert(value, member, false)
		return resolve(member).kind === 'record' ? { [UNION_ENTRIES_KEY]: converted } : converted
	}

	function decodeUnion(value: unknown, members: readonly Shape[]): unknown {
		const member = candidatesOf(value, members, true)[0]
		if (member === undefined)
			return value
		return resolve(member).kind === 'record'
			? convert((value as { [UNION_ENTRIES_KEY]: EntryList })[UNION_ENTRIES_KEY], member, true)
			: convert(value, member, true)
	}

	/** `{ entries }` holding an entry list. Anything else is no dictionary, so a wrong wrapper stays as it was written. */
	function isWrappedEntries(value: unknown): value is { [UNION_ENTRIES_KEY]: EntryList } {
		if (!isPlainObject(value))
			return false
		const keys = Object.keys(value)
		return keys.length === 1 && keys[0] === UNION_ENTRIES_KEY && isEntryList(value[UNION_ENTRIES_KEY])
	}

	function parseJsonText(value: unknown): unknown {
		if (typeof value !== 'string')
			return value
		try {
			return JSON.parse(value)
		}
		catch {
			return value
		}
	}

	/** The value that JSON text at a dictionary stands for. Text that holds an object stays text: no dictionary is written so. */
	function decodeMisfit(text: string): unknown {
		const parsed = parseJsonText(text)
		return isPlainObject(parsed) ? text : parsed
	}

	function convert(value: unknown, shape: Shape, flat: boolean): unknown {
		if (isOpaque(shape))
			return flat ? parseJsonText(value) : JSON.stringify(value)
		const resolved = resolve(shape)
		switch (resolved.kind) {
			case 'array':
				return Array.isArray(value) ? value.map(item => convert(item, resolved.items, flat)) : value
			case 'record': {
				if (!flat) {
					if (isPlainObject(value)) {
						return Object.entries(value)
							.map(([key, entry]) => ({ key, value: convert(entry, resolved.value, flat) }))
					}
					// A value that is not a dictionary is JSON text: written as it is, an array would read as entries.
					return JSON.stringify(value) ?? value
				}
				if (typeof value === 'string') {
					return decodeMisfit(value)
				}
				if (!isEntryList(value))
					return value
				const result: Record<string, unknown> = {}
				for (const entry of value)
					setOwn(result, entry.key, convert(entry.value, resolved.value, flat))
				return result
			}
			case 'union':
				return flat ? decodeUnion(value, resolved.members) : encodeUnion(value, resolved.members)
			case 'object': {
				if (!isPlainObject(value))
					return value
				const declared = new Map(resolved.properties.map(property => [property.name, property]))
				const result: Record<string, unknown> = {}
				// Key order is kept, a missing optional property stays missing, an explicit null stays null, an
				// undeclared key takes the index signature's shape when there is one and passes through otherwise.
				const additional = resolved.additional
				for (const [key, entry] of Object.entries(value)) {
					const property = declared.get(key)
					setOwn(result, key, property !== undefined ? convert(entry, property.shape, flat) : additional !== undefined ? convert(entry, additional, flat) : entry)
				}
				return result
			}
			default:
				return value
		}
	}

	const start = (value: unknown, shape: Shape, flat: boolean): unknown => {
		forget()
		return convert(value, shape, flat)
	}
	return {
		encode: (value, shape) => start(value, shape, false),
		decode: (value, shape) => start(value, shape, true),
	}
}

/** The record of `value` in `records`, an empty one at first. */
function recordOf<Key, Value>(records: WeakMap<object, Map<Key, Value>>, value: object): Map<Key, Value> {
	let record = records.get(value)
	if (record === undefined) {
		record = new Map()
		records.set(value, record)
	}
	return record
}
