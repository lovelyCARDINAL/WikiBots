import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { DAY_MS } from '#lib/runtime/date.ts';
import { maintainerTime, renderInterfaceAdminRow, timestampCST } from '#moegirl/lib/maintainer-helper.ts';

const user = 'Example';
const daysAgo = (days: number): string => new Date(Date.parse(maintainerTime[0]) - days * DAY_MS).toISOString();
const counts = (recent: number) => ({ all: 50, '365d': 30, '180d': recent });
const history = {
	generatedAt: maintainerTime[0],
	since: { '365d': maintainerTime[365], '180d': maintainerTime[180] },
	users: { 'U:Example': { 'interface': counts(3), widget: counts(2) } },
};

const stubApi = (timestamp?: string): MediaWikiApi => ({
	post: (params: MwApiParams) => {
		assert.equal(params.ucnamespace, '8|274');
		assert.equal(params.ucend, maintainerTime[365]);
		return Promise.resolve({ data: { query: { usercontribs: timestamp ? [{ timestamp }] : [] } } });
	},
}) as unknown as MediaWikiApi;

test('activity adds both 180-day GitHub buckets to site edits and keeps the site edit time', async () => {
	const timestamp = daysAgo(2);
	const row = await renderInterfaceAdminRow(user, [{ user, title: 'Widget:Test', ns: 274, timestamp }], history, stubApi(), stubApi());
	assert.match(row, /data-sort-value="6"\|6次/);
	assert.ok(row.includes(timestampCST(timestamp)));
});

test('activity does not mistake the generation time for an edit or skip the older site lookup', async () => {
	const timestamp = daysAgo(230);
	const row = await renderInterfaceAdminRow(user, [], history, stubApi(), stubApi(timestamp));
	assert.match(row, /data-sort-value="5"\|5次/);
	assert.ok(row.includes(timestampCST(timestamp)));
	assert.ok(!row.includes(timestampCST(history.generatedAt)));
	const noSiteEdit = await renderInterfaceAdminRow(user, [], history, stubApi(), stubApi());
	assert.match(noSiteEdit, /无相关站内编辑/);
});

test('activity still accepts legacy GHIA commit rows and ignores old counts', async () => {
	const datetime = daysAgo(10);
	const row = await renderInterfaceAdminRow(user, [], {
		'U:Example': [{ datetime, changedFiles: 3 }, { datetime: daysAgo(200), changedFiles: 20 }],
	}, stubApi(), stubApi());
	assert.match(row, /data-sort-value="3"\|3次/);
	assert.ok(row.includes(timestampCST(datetime)));
});
