import type { DiagnosticPath, JsonCompatibilityReason } from './diagnostic'
import type { JsonValue } from './json'
import { findFirstJsonViolation, jsonEqual, MAX_JSON_DEPTH, sameValueZero } from './json'

export type SourcePath = readonly (string | number)[] | string

export type SourcePatchOperation
	= | { readonly op: 'add', readonly path: SourcePath, readonly value: JsonValue }
		| { readonly op: 'remove', readonly path: SourcePath }
		| { readonly op: 'replace', readonly path: SourcePath, readonly value: JsonValue }
		| { readonly op: 'move', readonly from: SourcePath, readonly path: SourcePath }
		| { readonly op: 'copy', readonly from: SourcePath, readonly path: SourcePath }
		| { readonly op: 'test', readonly path: SourcePath, readonly value: JsonValue }

/**
 * An RFC 6902-style patch over JSON-domain authored source. Arrays are addressed only by canonical
 * index (append is the JSON Pointer `/items/-` only). `test` and no-op detection compare numbers by
 * SameValueZero (`0` equals `-0`), and explicit `add`/`replace` operands write `-0` as `+0`.
 */
export type SourcePatch = readonly SourcePatchOperation[]

/**
 * Operation failure codes. `invalid-array-index` covers any non-canonical-index segment on an Array
 * parent (`'length'`, `'foo'`, `'01'`, structured `'-'`) in both path forms. `invalid-operation` is a
 * patch that is not an Array, or an operation that is not an object or has an unknown `op`.
 * `json-incompatible-value` is an `add`/`replace`/`test` operand outside Core's JSON domain (including one
 * nested deeper than `MAX_JSON_DEPTH`); `max-depth-exceeded` is a path with more than `MAX_JSON_DEPTH + 2`
 * segments (the longest path of a node a Blueprint materializes) or a `copy`/`move` source value nested
 * deeper than `MAX_JSON_DEPTH`; `source-access-failed` concerns unsafe
 * access to source material only.
 */
export type SourcePatchOperationFailureCode
	= | 'invalid-path'
		| 'invalid-operation'
		| 'path-not-found'
		| 'path-not-traversable'
		| 'invalid-array-index'
		| 'invalid-move-target'
		| 'max-depth-exceeded'
		| 'test-failed'
		| 'json-incompatible-value'
		| 'source-access-failed'

export interface SourcePatchOperationFailure {
	readonly code: SourcePatchOperationFailureCode
	readonly operationIndex: number
	readonly message: string
	/**
	 * Only for `json-incompatible-value`: where in the operand (`value`) the first offending part is, relative
	 * to the operand root (`[]` for the operand itself), like a Blueprint diagnostic of the same code.
	 */
	readonly path?: DiagnosticPath
	/** Only for `json-incompatible-value`: why that part is outside the JSON domain, when known. */
	readonly reason?: JsonCompatibilityReason
}

interface ParsedPath {
	readonly segments: readonly (string | number)[]
	readonly append: boolean
	readonly pointer: boolean
}

interface PatchError {
	readonly code: SourcePatchOperationFailureCode
	readonly message: string
	readonly path?: DiagnosticPath
	readonly reason?: JsonCompatibilityReason
}

type PatchResult<T> = { readonly ok: true, readonly value: T } | { readonly ok: false, readonly error: PatchError }

const PATCH_ERROR_MESSAGES: Record<SourcePatchOperationFailureCode, string> = {
	'invalid-path': 'The SourcePath is malformed.',
	'invalid-operation': 'The SourcePatch operation is malformed.',
	'path-not-found': 'The SourcePath does not identify an existing location.',
	'path-not-traversable': 'The SourcePath passes through a non-traversable value.',
	'invalid-array-index': 'The SourcePath contains an invalid Array index.',
	'invalid-move-target': 'The move destination is invalid relative to its source.',
	'max-depth-exceeded': 'The SourcePatch path or the addressed value is nested deeper than the maximum JSON depth.',
	'test-failed': 'The test operation did not match the addressed value.',
	'json-incompatible-value': 'The SourcePatch operand is outside the JSON value domain.',
	'source-access-failed': 'The source could not be inspected safely.',
}

function failure(code: SourcePatchOperationFailureCode, message = PATCH_ERROR_MESSAGES[code]): PatchResult<never> {
	return { ok: false, error: { code, message } }
}

/**
 * The most segments a SourcePatch path may have: the longest source path of a widget node a Blueprint
 * materializes. Recovery stops at a node nested inside `MAX_JSON_DEPTH` or more containers, and that node is
 * three segments (`slots`, slot name, index) below a parent nested inside fewer, so its path has at most
 * `MAX_JSON_DEPTH + 2` segments. Removing or replacing exactly that node must stay possible.
 */
const MAX_PATH_SEGMENTS = MAX_JSON_DEPTH + 2

function parsePath(path: unknown): PatchResult<ParsedPath> {
	const parsed = parsePathSegments(path)
	// A path addresses a value nested inside that many containers, and the recursive rebuild below must stay
	// bounded.
	if (parsed.ok && parsed.value.segments.length > MAX_PATH_SEGMENTS)
		return failure('max-depth-exceeded')
	return parsed
}

function parsePathSegments(path: unknown): PatchResult<ParsedPath> {
	if (typeof path === 'string') {
		if (path === '')
			return { ok: true, value: { segments: [], append: false, pointer: true } }
		if (!path.startsWith('/'))
			return failure('invalid-path')

		const rawSegments = path.slice(1)
			.split('/')
		const segments: string[] = []
		for (const rawSegment of rawSegments) {
			let segment = ''
			for (let index = 0; index < rawSegment.length; index++) {
				const character = rawSegment[index]
				if (character !== '~') {
					segment += character
					continue
				}
				const escape = rawSegment[++index]
				if (escape === '0')
					segment += '~'
				else if (escape === '1')
					segment += '/'
				else
					return failure('invalid-path')
			}
			segments.push(segment)
		}
		return { ok: true, value: { segments, append: segments.at(-1) === '-', pointer: true } }
	}

	if (!Array.isArray(path))
		return failure('invalid-path')

	const segments: (string | number)[] = []
	for (const segment of path) {
		if (typeof segment === 'string')
			segments.push(segment)
		else if (typeof segment === 'number' && Number.isFinite(segment))
			segments.push(segment)
		else
			return failure('invalid-path')
	}
	return { ok: true, value: { segments, append: false, pointer: false } }
}

type StructuralContainerKind = 'array' | 'object' | 'opaque'

function inspectStructuralContainer(value: unknown): PatchResult<StructuralContainerKind> {
	if (typeof value !== 'object' || value === null)
		return { ok: true, value: 'opaque' }
	try {
		if (Array.isArray(value))
			return { ok: true, value: 'array' }
		const prototype = Object.getPrototypeOf(value)
		return { ok: true, value: prototype === Object.prototype || prototype === null ? 'object' : 'opaque' }
	}
	catch {
		return failure('source-access-failed')
	}
}

function isCanonicalArrayIndex(key: string): boolean {
	return /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < 4_294_967_295
}

/**
 * Arrays have only index members: after path normalization, any segment that is not a canonical
 * index fails `invalid-array-index` in both path forms. `null` means the JSON Pointer append
 * position and is only returned when the caller allows it (callers pass `allowAppend` only for a
 * final JSON Pointer `-` on an add-like operation).
 */
function getArrayIndex(segment: string | number, allowAppend = false): PatchResult<number | null> {
	const key = String(segment)
	if (key === '-' && allowAppend)
		return { ok: true, value: null }
	if (key === '-' || !isCanonicalArrayIndex(key))
		return failure('invalid-array-index')
	return { ok: true, value: Number(key) }
}

function ownDescriptor(container: object, key: string): PatchResult<PropertyDescriptor | undefined> {
	try {
		return { ok: true, value: Object.getOwnPropertyDescriptor(container, key) }
	}
	catch {
		return failure('source-access-failed')
	}
}

function readOwn(container: object, key: string): PatchResult<{ readonly descriptor: PropertyDescriptor, readonly value: unknown }> {
	const descriptor = ownDescriptor(container, key)
	if (!descriptor.ok)
		return descriptor
	if (descriptor.value === undefined)
		return failure('path-not-found')
	if (!('value' in descriptor.value))
		return failure('path-not-traversable', 'The addressed source property is accessor-backed.')
	return { ok: true, value: { descriptor: descriptor.value, value: descriptor.value.value } }
}

function readArrayLength(array: object): PatchResult<number> {
	const descriptor = ownDescriptor(array, 'length')
	if (!descriptor.ok)
		return descriptor
	if (descriptor.value === undefined || !('value' in descriptor.value) || typeof descriptor.value.value !== 'number')
		return failure('source-access-failed')
	return { ok: true, value: descriptor.value.value }
}

function readAt(source: unknown, path: ParsedPath): PatchResult<unknown> {
	let current = source
	for (let index = 0; index < path.segments.length; index++) {
		const segment = path.segments[index]!
		const key = String(segment)
		const container = inspectStructuralContainer(current)
		if (!container.ok)
			return container
		if (container.value === 'opaque')
			return failure('path-not-traversable')
		if (container.value === 'array') {
			const indexResult = getArrayIndex(segment)
			if (!indexResult.ok)
				return indexResult
			const length = readArrayLength(current as object)
			if (!length.ok)
				return length
			if (indexResult.value !== null && indexResult.value >= length.value)
				return failure('invalid-array-index')
		}
		const result = readOwn(current as object, key)
		if (!result.ok)
			return result
		current = result.value.value
	}
	return { ok: true, value: current }
}

function ownEntries(container: object): PatchResult<readonly (readonly [PropertyKey, PropertyDescriptor])[]> {
	try {
		const entries: Array<readonly [PropertyKey, PropertyDescriptor]> = []
		for (const key of Reflect.ownKeys(container)) {
			const descriptor = Object.getOwnPropertyDescriptor(container, key)
			if (descriptor === undefined)
				return failure('source-access-failed')
			entries.push([key, descriptor])
		}
		return { ok: true, value: entries }
	}
	catch {
		return failure('source-access-failed')
	}
}

function define(target: object, key: PropertyKey, descriptor: PropertyDescriptor): PatchResult<void> {
	try {
		Object.defineProperty(target, key, descriptor)
		return { ok: true, value: undefined }
	}
	catch {
		return failure('source-access-failed')
	}
}

function createContainer(source: object, lengthDelta = 0): PatchResult<object> {
	try {
		if (Array.isArray(source)) {
			const array: unknown[] = []
			array.length = source.length + lengthDelta
			return { ok: true, value: array }
		}
		return { ok: true, value: Object.create(Object.getPrototypeOf(source)) }
	}
	catch {
		return failure('source-access-failed')
	}
}

function rebuildObject(
	container: object,
	segment: string | number,
	action: 'add' | 'remove' | 'replace',
	value?: unknown,
	pointer = true,
	allowArrayAppend = false,
): PatchResult<object> {
	const entries = ownEntries(container)
	if (!entries.ok)
		return entries

	const containerKind = inspectStructuralContainer(container)
	if (!containerKind.ok)
		return containerKind
	const isArray = containerKind.value === 'array'
	const arrayLength = isArray ? readArrayLength(container) : { ok: true as const, value: 0 }
	if (!arrayLength.ok)
		return arrayLength
	const key = String(segment)
	const append = isArray && pointer && segment === '-' && allowArrayAppend
	const effectiveKey = append ? String(arrayLength.value) : key
	const arrayIndexResult = isArray
		? getArrayIndex(segment, append)
		: { ok: true as const, value: null }
	if (!arrayIndexResult.ok)
		return arrayIndexResult
	const arrayIndex = append ? arrayLength.value : arrayIndexResult.value
	if (isArray && arrayIndex !== null) {
		if (action === 'add' && arrayIndex > arrayLength.value)
			return failure('invalid-array-index')
		if (action !== 'add' && arrayIndex >= arrayLength.value)
			return failure('invalid-array-index')
	}
	const exists = entries.value.some(([entryKey]) => entryKey === effectiveKey)
	if (action !== 'add' && !exists)
		return failure('path-not-found')

	// Adding a member that is there replaces it (RFC 6902). Its old descriptor must not be copied first: that of a frozen
	// object cannot be redefined.
	const isReplacement = action === 'replace' || (action === 'add' && exists && arrayIndex === null)
	// Exact for a replacement too: a hole at the end is no entry, so nothing below would restore the length.
	const lengthDelta = arrayIndex === null || action === 'replace' ? 0 : action === 'add' ? 1 : -1
	const target = createContainer(container, lengthDelta)
	if (!target.ok)
		return target

	const replacement: PropertyDescriptor = {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	}
	for (const [entryKey, descriptor] of entries.value) {
		if (entryKey === 'length' && isArray)
			continue
		if (action === 'remove' && entryKey === effectiveKey)
			continue
		if (isReplacement && entryKey === effectiveKey) {
			// Keep the member where it is: a replaced member, and every ancestor
			// that `modifyAt` rebuilds with a replace, stays in its position.
			const result = define(target.value, entryKey, replacement)
			if (!result.ok)
				return result
			continue
		}

		let outputKey = entryKey
		if (isArray && typeof entryKey === 'string' && arrayIndex !== null && isCanonicalArrayIndex(entryKey)) {
			const entryIndex = Number(entryKey)
			if (action === 'add' && entryIndex >= arrayIndex)
				outputKey = String(entryIndex + 1)
			else if (action === 'remove' && entryIndex > arrayIndex)
				outputKey = String(entryIndex - 1)
			else if (action === 'remove' && entryIndex === arrayIndex)
				continue
		}

		const result = define(target.value, outputKey, descriptor)
		if (!result.ok)
			return result
	}

	if (action === 'add' && !isReplacement) {
		const result = define(target.value, isArray && arrayIndex !== null ? String(arrayIndex) : effectiveKey, replacement)
		if (!result.ok)
			return result
	}

	return { ok: true, value: target.value }
}

function modifyAt(
	source: unknown,
	path: ParsedPath,
	modify: (container: object, segment: string | number) => PatchResult<object>,
): PatchResult<unknown> {
	if (path.segments.length === 0)
		return modify({ value: source } as object, 'value')

	function visit(container: unknown, index: number): PatchResult<object> {
		const containerKind = inspectStructuralContainer(container)
		if (!containerKind.ok)
			return containerKind
		if (containerKind.value === 'opaque')
			return failure('path-not-traversable')
		const segment = path.segments[index]!
		const key = String(segment)
		if (index === path.segments.length - 1)
			return modify(container as object, segment)
		if (containerKind.value === 'array') {
			const indexResult = getArrayIndex(segment)
			if (!indexResult.ok)
				return indexResult
			const length = readArrayLength(container as object)
			if (!length.ok)
				return length
			if (indexResult.value !== null && indexResult.value >= length.value)
				return failure('invalid-array-index')
		}
		const child = readOwn(container as object, key)
		if (!child.ok)
			return child
		const next = visit(child.value.value, index + 1)
		if (!next.ok)
			return next
		return rebuildObject(container as object, segment, 'replace', next.value, path.pointer)
	}

	const result = visit(source, 0)
	return result
}

function modifyRoot(source: unknown, value: unknown): PatchResult<unknown> {
	void source
	return { ok: true, value }
}

/**
 * Structurally copies `value`. With `canonicalizeNegativeZero` (explicit `add`/`replace` operands),
 * every `-0` at any depth is written as `+0`; `copy`/`move` relocate existing material unchanged.
 */
function copyValue(value: unknown, canonicalizeNegativeZero = false): PatchResult<unknown> {
	const canonical = (primitive: unknown): unknown => canonicalizeNegativeZero && Object.is(primitive, -0) ? 0 : primitive
	if (value === null || typeof value !== 'object')
		return { ok: true, value: canonical(value) }
	const containerKind = inspectStructuralContainer(value)
	if (!containerKind.ok)
		return containerKind
	if (containerKind.value === 'opaque')
		return { ok: true, value }

	const seen = new WeakMap<object, object>()
	// `depth` is the nesting level of `current`'s own container; bounded so a deep source cannot exhaust the stack.
	function clone(current: object, depth: number): PatchResult<object> {
		const previous = seen.get(current)
		if (previous !== undefined)
			return { ok: true, value: previous }
		if (depth > MAX_JSON_DEPTH)
			return failure('max-depth-exceeded')
		const result = createContainer(current)
		if (!result.ok)
			return result
		seen.set(current, result.value)
		const entries = ownEntries(current)
		if (!entries.ok)
			return entries
		const currentKind = inspectStructuralContainer(current)
		if (!currentKind.ok)
			return currentKind
		for (const [key, descriptor] of entries.value) {
			if (key === 'length' && currentKind.value === 'array')
				continue
			if (!('value' in descriptor))
				return failure('path-not-traversable', 'Accessor-backed source properties cannot be copied.')
			const child = descriptor.value
			let copied: PatchResult<unknown> = { ok: true, value: canonical(child) }
			if (child !== null && typeof child === 'object') {
				const childKind = inspectStructuralContainer(child)
				if (!childKind.ok)
					return childKind
				if (childKind.value !== 'opaque')
					copied = clone(child, depth + 1)
			}
			if (!copied.ok)
				return copied
			const defined = define(result.value, key, { ...descriptor, value: copied.value })
			if (!defined.ok)
				return defined
		}
		return result
	}

	return clone(value, 1)
}

function structurallyEqual(left: unknown, right: unknown): boolean {
	// The pairs compared so far. One that comes up again is equal or being compared: a difference ends the comparison.
	const compared = new WeakMap<object, WeakSet<object>>()

	function equal(currentLeft: unknown, currentRight: unknown, depth: number): boolean {
		if (sameValueZero(currentLeft, currentRight))
			return true
		if (typeof currentLeft !== 'object' || currentLeft === null || typeof currentRight !== 'object' || currentRight === null)
			return false
		const leftKind = inspectStructuralContainer(currentLeft)
		const rightKind = inspectStructuralContainer(currentRight)
		if (!leftKind.ok || !rightKind.ok)
			return false
		if (leftKind.value === 'opaque' || rightKind.value === 'opaque')
			return false
		// A patch makes new containers along its path, and below that the operand's: what is deeper is shared (identical).
		if (depth > MAX_PATH_SEGMENTS + MAX_JSON_DEPTH)
			return false

		const partners = compared.get(currentLeft)
		if (partners === undefined)
			compared.set(currentLeft, new WeakSet([currentRight]))
		else if (partners.has(currentRight))
			return true
		else
			partners.add(currentRight)

		try {
			// Compare JSON-domain kinds, never prototypes: a plain object and a null-prototype object with the
			// same members are the same JSON value (`jsonEqual`, and so `test`, already agree).
			if (leftKind.value !== rightKind.value)
				return false

			const leftKeys = Reflect.ownKeys(currentLeft)
			const rightKeys = Reflect.ownKeys(currentRight)
			if (leftKeys.length !== rightKeys.length)
				return false

			for (const key of leftKeys) {
				if (!Object.hasOwn(currentRight, key))
					return false
				const leftDescriptor = Object.getOwnPropertyDescriptor(currentLeft, key)
				const rightDescriptor = Object.getOwnPropertyDescriptor(currentRight, key)
				if (leftDescriptor === undefined || rightDescriptor === undefined)
					return false

				const leftData = 'value' in leftDescriptor
				const rightData = 'value' in rightDescriptor
				if (leftData !== rightData)
					return false
				if (leftData) {
					if (!equal(leftDescriptor.value, rightDescriptor.value, depth + 1))
						return false
				}
				else if (leftDescriptor.get !== rightDescriptor.get || leftDescriptor.set !== rightDescriptor.set) {
					return false
				}
			}
			return true
		}
		catch {
			return false
		}
	}

	return equal(left, right, 1)
}

function samePathSegment(left: string | number, right: string | number): boolean {
	return String(left) === String(right)
}

function isPrefix(prefix: readonly (string | number)[], value: readonly (string | number)[]): boolean {
	return prefix.length < value.length && prefix.every((segment, index) => samePathSegment(segment, value[index]!))
}

function samePath(left: readonly (string | number)[], right: readonly (string | number)[]): boolean {
	return left.length === right.length && left.every((segment, index) => samePathSegment(segment, right[index]!))
}

function operationError(index: number, error: PatchError): SourcePatchOperationFailure {
	return Object.freeze({
		code: error.code,
		operationIndex: index,
		message: error.message,
		...(error.path === undefined ? {} : { path: error.path }),
		...(error.reason === undefined ? {} : { reason: error.reason }),
	})
}

/**
 * `null` when `value` is inside Core's JSON domain; otherwise the failure locating the first offending part
 * of the operand (the same facts the Blueprint reports for the same code).
 */
function operandFailure(value: unknown): PatchError | null {
	const first = findFirstJsonViolation(value)
	if (first === null)
		return null
	return {
		code: 'json-incompatible-value',
		message: PATCH_ERROR_MESSAGES['json-incompatible-value'],
		path: Object.freeze([...first.path]),
		...(first.code === 'json-incompatible-value' ? { reason: first.reason } : {}),
	}
}

const PATCH_OPERATIONS: ReadonlySet<unknown> = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test'])

interface InternalAppliedSourcePatch {
	readonly changed: boolean
	readonly source: unknown
}

type InternalApplySourcePatchResult
	= { readonly ok: true, readonly value: InternalAppliedSourcePatch }
		| { readonly ok: false, readonly failure: SourcePatchOperationFailure }

export function applySourcePatch(source: unknown, patch: SourcePatch): InternalApplySourcePatchResult {
	if (!Array.isArray(patch))
		return { ok: false, failure: operationError(0, { code: 'invalid-operation', message: 'SourcePatch must be an array.' }) }

	let working = source
	for (let operationIndex = 0; operationIndex < patch.length; operationIndex++) {
		const operation = patch[operationIndex] as unknown
		if (typeof operation !== 'object' || operation === null || !('op' in operation) || !PATCH_OPERATIONS.has((operation as { op?: unknown }).op))
			return { ok: false, failure: operationError(operationIndex, { code: 'invalid-operation', message: 'SourcePatch operation is malformed.' }) }

		const op = (operation as { op?: unknown }).op
		const pathResult = parsePath((operation as { path?: unknown }).path)
		if (!pathResult.ok)
			return { ok: false, failure: operationError(operationIndex, pathResult.error) }
		const path = pathResult.value

		let next: PatchResult<unknown>
		switch (op) {
			case 'add':
			case 'replace': {
				const value = (operation as { value?: unknown }).value
				const operandProblem = operandFailure(value)
				if (operandProblem !== null)
					return { ok: false, failure: operationError(operationIndex, operandProblem) }
				const copied = copyValue(value, true)
				if (!copied.ok)
					return { ok: false, failure: operationError(operationIndex, copied.error) }
				if (path.segments.length === 0)
					next = modifyRoot(working, copied.value)
				else
					next = modifyAt(working, path, (container, segment) => rebuildObject(container, segment, op, copied.value, path.pointer, op === 'add' && path.append))
				break
			}
			case 'remove':
				if (path.segments.length === 0)
					return { ok: false, failure: operationError(operationIndex, { code: 'invalid-path', message: PATCH_ERROR_MESSAGES['invalid-path'] }) }
				else
					next = modifyAt(working, path, (container, segment) => rebuildObject(container, segment, 'remove', undefined, path.pointer))
				break
			case 'test': {
				const value = (operation as { value?: unknown }).value
				const operandProblem = operandFailure(value)
				if (operandProblem !== null)
					return { ok: false, failure: operationError(operationIndex, operandProblem) }
				const actual = readAt(working, path)
				if (!actual.ok)
					return { ok: false, failure: operationError(operationIndex, actual.error) }
				if (!jsonEqual(actual.value, value))
					return { ok: false, failure: operationError(operationIndex, { code: 'test-failed', message: PATCH_ERROR_MESSAGES['test-failed'] }) }
				next = { ok: true, value: working }
				break
			}
			case 'copy':
			case 'move': {
				const fromResult = parsePath((operation as { from?: unknown }).from)
				if (!fromResult.ok)
					return { ok: false, failure: operationError(operationIndex, fromResult.error) }
				const from = fromResult.value
				if (op === 'move' && isPrefix(from.segments, path.segments))
					return { ok: false, failure: operationError(operationIndex, { code: 'invalid-move-target', message: PATCH_ERROR_MESSAGES['invalid-move-target'] }) }
				const sourceValue = readAt(working, from)
				if (!sourceValue.ok)
					return { ok: false, failure: operationError(operationIndex, sourceValue.error) }
				if (op === 'move' && samePath(from.segments, path.segments)) {
					next = { ok: true, value: working }
					break
				}
				const copied = copyValue(sourceValue.value)
				if (!copied.ok)
					return { ok: false, failure: operationError(operationIndex, copied.error) }
				if (op === 'copy') {
					next = path.segments.length === 0
						? modifyRoot(working, copied.value)
						: modifyAt(working, path, (container, segment) => rebuildObject(container, segment, 'add', copied.value, path.pointer, path.append))
					break
				}

				const removed = from.segments.length === 0
					? failure('invalid-path')
					: modifyAt(working, from, (container, segment) => rebuildObject(container, segment, 'remove', undefined, from.pointer))
				if (!removed.ok) {
					return { ok: false, failure: operationError(operationIndex, removed.error) }
				}
				next = path.segments.length === 0
					? modifyRoot(removed.value, copied.value)
					: modifyAt(removed.value, path, (container, segment) => rebuildObject(container, segment, 'add', copied.value, path.pointer, path.append))
				break
			}
			default:
				return { ok: false, failure: operationError(operationIndex, { code: 'invalid-operation', message: 'SourcePatch operation is malformed.' }) }
		}

		if (!next.ok)
			return { ok: false, failure: operationError(operationIndex, next.error) }
		working = next.value
	}

	return { ok: true, value: { changed: !structurallyEqual(source, working), source: working } }
}
