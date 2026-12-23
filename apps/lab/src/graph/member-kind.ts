/**
 * The one-letter badge of a member kind in the Graph and Relations. A watcher is `R` (it *reacts* to a change), because
 * `W` already marks a Method that writes State.
 */
import type { GraphVertexKind } from './types'

const LETTERS: Readonly<Record<GraphVertexKind, string>> = { state: 'S', property: 'P', method: 'M', watcher: 'R' }

export function memberKindShort(kind: GraphVertexKind): string {
	return LETTERS[kind]
}
