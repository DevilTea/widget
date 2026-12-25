/**
 * The value re-encoding the LLM profile uses for config values, shared by the flat/tree converters and the schema
 * emitter (which needs `recursiveTypeNames`).
 *
 * - a dictionary (`Record<string, T>`) is a list of `{ key, value }` entries, and a dictionary that is a member of a
 *   union is the object `{ entries: [...] }` holding that list, so it cannot be mistaken for an array member or for a
 *   value that fits no member;
 * - an untyped value, or a value of a recursive named type, is JSON text;
 * - everything else keeps its shape, and a value that does not fit the declared shape passes through unchanged,
 *   except at a dictionary, where it is JSON text (an array there would read as an entry list).
 *
 * `decode(encode(value, shape), shape)` equals `value` for every JSON value, so a wrong value stays wrong and Core
 * diagnoses it. The known exceptions are in `AGENTS.md` ("Known limits").
 */

import type { Shape, ShapeProperty, SystemIr } from './ir'

/** The names of the named types that reach themselves, which the LLM profile cannot express with `$ref`. */
export function recursiveTypeNames(ir: SystemIr): Set<string> {
	const recursive = new Set<string>()
	const reaches = (shape: Shape, target: string, seen: Set<string>): boolean => {
		switch (shape.kind) {
			case 'ref':
				if (shape.name === target)
					return true
				if (seen.has(shape.name) || ir.types[shape.name] === undefined)
					return false
				seen.add(shape.name)
				return reaches(ir.types[shape.name]!.shape, target, seen)
			case 'array':
				return reaches(shape.items, target, seen)
			case 'record':
				return reaches(shape.value, target, seen)
			case 'union':
				return shape.members.some(member => reaches(member, target, seen))
			case 'object':
				return shape.properties.some(property => reaches(property.shape, target, seen)) || (shape.additional !== undefined && reaches(shape.additional, target, seen))
			default:
				return false
		}
	}
	for (const [name, type] of Object.entries(ir.types)) {
		if (reaches(type.shape, name, new Set()))
			recursive.add(name)
	}
	return recursive
}

type EntryList = readonly { readonly key: string, readonly value: unknown }[]

/** The flat form of a dictionary: `[{ key, value }]`, each key a string. */
function isEntryList(value: unknown): value is EntryList {
	return Array.isArray(value) && value.every(entry => isPlainObject(entry) && typeof entry.key === 'string' && Object.hasOwn(entry, 'value'))
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Sets an own property; `__proto__` must become an own property, never the prototype. */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

export interface ValueEncoding {
	/** Authored value -> LLM-profile value. */
	encode: (value: unknown, shape: Shape) => unknown
	/** LLM-profile value -> authored value. */
	decode: (value: unknown, shape: Shape) => unknown
}

/** Whether the LLM profile writes a value of `shape` as JSON text: an untyped value, or one of a recursive or unknown named type. */
export function isOpaqueShape(ir: SystemIr, recursive: ReadonlySet<string>, shape: Shape): boolean {
	return shape.kind === 'unknown' || (shape.kind === 'ref' && (recursive.has(shape.name) || ir.types[shape.name] === undefined))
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
	 * The members of a union with those of a member that is itself a union in its place: a named union stays a `ref` in
	 * the union it is written in. A recursive type is opaque, so this ends.
	 */
	function membersOf(members: readonly Shape[]): Shape[] {
		return members.flatMap((member) => {
			const shape = resolve(member)
			return shape.kind === 'union' ? membersOf(shape.members) : [member]
		})
	}

	/** The literal values a property admits when it is a discriminant (a literal or a union of literals), else `null`. */
	function literalsOf(property: ShapeProperty): readonly (string | number | boolean)[] | null {
		const shape = resolve(property.shape)
		if (shape.kind === 'literal')
			return [shape.value]
		if (shape.kind === 'union') {
			const values: (string | number | boolean)[] = []
			for (const member of membersOf(shape.members)
				.map(resolve)) {
				if (member.kind !== 'literal')
					return null
				values.push(member.value)
			}
			return values
		}
		return null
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
					const literals = literalsOf(property)
					return literals === null || literals.includes(value[property.name] as string | number | boolean)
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
	 * The union member `value` belongs to, looking into named unions: the first member that matches. For an object value, a member that declares
	 * every key of it comes first, then a dictionary or JSON text, then an object type with an index signature. A
	 * dictionary must come before an object type with an index signature: in the flat form the dictionary is
	 * `{ entries }`, which such an object type would also take, so the other order would decode a different member.
	 */
	function memberOf(value: unknown, members: readonly Shape[], flat: boolean): Shape | undefined {
		const candidates = membersOf(members)
			.filter(member => matchesMember(value, member, flat))
		if (candidates.length <= 1 || !isPlainObject(value))
			return candidates[0]
		const keys = Object.keys(value)
		const resolved = candidates.map(resolve)
		const declaresEvery = resolved.findIndex(shape => shape.kind === 'object' && keys.every(key => shape.properties.some(property => property.name === key)))
		if (declaresEvery !== -1)
			return candidates[declaresEvery]
		// A dictionary and JSON text take any object whole (a dictionary is a candidate in the flat form only as `{ entries }`).
		const whole = candidates.findIndex((candidate, index) => resolved[index]!.kind === 'record' || isOpaque(candidate))
		if (whole !== -1)
			return candidates[whole]
		const indexed = resolved.findIndex(shape => shape.kind === 'object' && shape.additional !== undefined)
		return candidates[indexed === -1 ? 0 : indexed]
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
					// The inverse of the line above. Text that holds an object stays text: no dictionary is written so.
					const parsed = parseJsonText(value)
					return isPlainObject(parsed) ? value : parsed
				}
				if (!isEntryList(value))
					return value
				const result: Record<string, unknown> = {}
				for (const entry of value)
					setOwn(result, entry.key, convert(entry.value, resolved.value, flat))
				return result
			}
			case 'union': {
				const member = memberOf(value, resolved.members, flat)
				if (member === undefined)
					return value
				if (resolve(member).kind !== 'record')
					return convert(value, member, flat)
				// A dictionary among the members: its entry list is held by `{ entries }`.
				return flat
					? convert((value as { [UNION_ENTRIES_KEY]: EntryList })[UNION_ENTRIES_KEY], member, flat)
					: { [UNION_ENTRIES_KEY]: convert(value, member, flat) }
			}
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

	return {
		encode: (value, shape) => convert(value, shape, false),
		decode: (value, shape) => convert(value, shape, true),
	}
}
