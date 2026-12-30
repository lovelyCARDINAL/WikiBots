import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeVtuberPage } from '#moegirl/report-need-improve-vtuber.ts';

test('VTuber report merges continuation, honors excluded categories and keeps first revision', () => {
	const pages: Parameters<typeof mergeVtuberPage>[0] = new Map();
	const override = new Set(['Category:Ignore']);
	mergeVtuberPage(pages, {
		pageid: 4, title: 'Example', categories: [{ title: 'Category:Ignore' }, { title: 'Category:A' }],
		revisions: [{ timestamp: '2026-12-30T00:00:00Z', content: '{{急需改进|理由}}', size: 20 }],
	}, override);
	mergeVtuberPage(pages, { pageid: 4, title: 'Example', categories: [{ title: 'Category:B' }, { title: 'Category:A' }] }, override);
	assert.deepEqual(pages.get(4), { title: 'Example', timestamp: '2026-12-30T00:00:00Z', size: 20, reason: '理由', categories: new Set(['Category:A', 'Category:B']) });
});
