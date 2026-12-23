// @vitest-environment happy-dom
/** What the Lab's views say about a watcher, rendered. The projections behind them have their own tests. */

import type { InspectionNodeId } from '@deviltea/widget-core/inspection'
import type { WhySentence } from '../explain/why'
import type { GraphEdgeData } from '../graph/vue-flow'
import type { LabProblem, LabProblemCycle } from '../lab/problems'
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { createLabI18nStore, LabI18nKey } from '../composables/use-lab-i18n'
import AuthorProblems from './author/AuthorProblems.vue'
import RelationsView from './dependencies/relations/RelationsView.vue'
import ExplainWhyList from './explain/ExplainWhyList.vue'
import GraphEdgeDetails from './graph/GraphEdgeDetails.vue'

const nodeId = 1 as InspectionNodeId

function provided(locale: 'en' | 'zh-TW' = 'en') {
	const i18n = createLabI18nStore()
	i18n.setLocale(locale)
	return { provide: { [LabI18nKey as symbol]: i18n } }
}

describe('a watcher in Relations', () => {
	const watcher = { nodeId, clusterId: 'cluster:1', widgetId: 'w', widgetType: 'W', kind: 'watcher' as const, name: 'sync' }

	it('has the badge R and says that it is immediate', () => {
		const render = (immediate: boolean) => mount(RelationsView, {
			props: { model: { mode: 'member', selectedMember: { ...watcher, immediate }, usedBy: [], dependsOn: [], totalUsedByCount: 0, totalDependsOnCount: 0 } },
			global: provided(),
		})
		expect(render(true)
			.get('.relations-kind-badge--watcher')
			.text())
			.toBe('R')
		expect(render(true)
			.find('[data-testid="relations-immediate"]')
			.exists())
			.toBe(true)
		expect(render(false)
			.find('[data-testid="relations-immediate"]')
			.exists())
			.toBe(false)
	})
})

describe('a watcher in the edge details of the Graph', () => {
	const edge: GraphEdgeData = {
		arrow: 'muted',
		operation: 'reads',
		path: ['from'],
		reference: { target: { type: 'self' }, operation: { type: 'state-get', key: 'from' } } as unknown as GraphEdgeData['reference'],
	}

	it('is said to be triggered by the edge only when its `on` picked the dependency', () => {
		const render = (triggers: boolean) => mount(GraphEdgeDetails, {
			props: { edge: { ...edge, triggers } },
			global: provided(),
		})
		expect(render(true)
			.get('[data-testid="graph-edge-triggers"]')
			.text())
			.toBe('triggers the watcher')
		expect(render(false)
			.find('[data-testid="graph-edge-triggers"]')
			.exists())
			.toBe(false)
	})
})

describe('a watcher in Explain', () => {
	const sentence = (operation: WhySentence['operation'], name: string): WhySentence => ({
		key: operation,
		ownerKind: 'watcher',
		owner: 'sync',
		operation,
		target: { nodeId, widgetId: 'other', widgetType: 'Other' },
		members: [{ type: 'state', name }],
		fields: [],
	})

	it('runs when a trigger changes, and reads and writes the rest', () => {
		const wrapper = mount(ExplainWhyList, {
			props: { live: null, sentences: [sentence('watches', 'from'), sentence('reads', 'scale'), sentence('writes', 'to')] },
			global: provided(),
		})
		expect(wrapper.findAll('[data-testid="explain-why-sentence"]')
			.map(item => item.text()))
			.toEqual(['sync runs when #other\'s from changes', 'sync reads #other\'s scale', 'sync writes #other\'s to'])
	})
})

describe('a loop of watchers in Problems', () => {
	const cycle: LabProblemCycle = { id: 'cycle-0', code: 'watcher-cycle', members: ['one.forth', 'one.back'] }
	const problem = (key: string): LabProblem => ({
		key,
		kind: 'diagnostic',
		code: 'watcher-cycle',
		message: 'A loop:\n  one\n  two',
		locationLabel: null,
		nodeId: null,
		sourcePath: null,
		configPath: null,
		widgetLevel: false,
		syntaxSourceText: null,
		cycle,
	})

	it('is one entry with the code of its diagnostics and a note in the language of the Lab', () => {
		const render = (locale: 'en' | 'zh-TW') => mount(AuthorProblems, {
			props: { problems: [problem('a'), problem('b')], textDiffers: false },
			global: provided(locale),
		})
		const group = render('en')
			.get('[data-testid="problem-group"]')
		expect(group.text())
			.toContain('watcher-cycle')
		expect(group.text())
			.toContain('one.forth, one.back')
		expect(group.text())
			.toContain('Core reports this loop at its watchers; show those 2 diagnostics')
		// Core puts one step of the loop on each line of the message, and the row keeps the lines.
		expect(render('en')
			.findAll('[data-testid="problem-row"] .whitespace-pre-line')
			.map(row => row.text()))
			.toEqual(['A loop:\n  one\n  two', 'A loop:\n  one\n  two'])
		expect(render('zh-TW')
			.get('[data-testid="problem-group"]')
			.text())
			.toContain('Core 在循環中的 watchers 上回報；展開這 2 則 diagnostics')
	})
})
