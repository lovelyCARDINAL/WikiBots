import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { DAY_MS } from '#lib/runtime/date.ts';
import { maintainerTime, renderContribRows, renderInterfaceAdminRow, timestampCST } from '#moegirl/lib/maintainer-helper.ts';

const user = 'Example';
const daysAgo = (days: number): string => new Date(Date.parse(maintainerTime[0]) - days * DAY_MS).toISOString();
const counts = (recent: number) => ({ all: 50, '365d': 30, '180d': recent });
const history = {
	generatedAt: maintainerTime[0],
	since: { '365d': maintainerTime[365], '180d': maintainerTime[180] },
	users: { 'U:Example': { 'interface': counts(3), widget: counts(2), lastInterfaceAdminEdit: daysAgo(210) } },
};

const stubApi = (timestamp?: string): MediaWikiApi => ({
	post: (params: MwApiParams) => {
		assert.equal(params.ucnamespace, '8|274');
		assert.equal(params.ucend, maintainerTime[365]);
		return Promise.resolve({ data: { query: { usercontribs: timestamp ? [{ ns: 274, title: 'Widget:Test', timestamp }] : [] } } });
	},
}) as unknown as MediaWikiApi;

test('activity adds both 180-day GitHub buckets to site edits and keeps the site edit time', async () => {
	const timestamp = daysAgo(2);
	const row = await renderInterfaceAdminRow(user, [{ user, title: 'Widget:Test', ns: 274, timestamp }], history, stubApi(), stubApi());
	assert.match(row, /data-sort-value="6"\|6次/);
	assert.ok(row.includes(timestampCST(timestamp)));
});

test('activity does not mistake the generation time for an edit or skip the older site lookup', async () => {
	const timestamp = daysAgo(200);
	const row = await renderInterfaceAdminRow(user, [], history, stubApi(), stubApi(timestamp));
	assert.match(row, /data-sort-value="5"\|5次/);
	assert.ok(row.includes(timestampCST(timestamp)));
	assert.ok(!row.includes(timestampCST(history.generatedAt)));
	const noSiteEdit = await renderInterfaceAdminRow(user, [], history, stubApi(), stubApi());
	assert.ok(noSiteEdit.includes(timestampCST(daysAgo(210))));
});

test('activity continues with site edits when GHIA data is unavailable', async () => {
	const timestamp = daysAgo(2);
	const row = await renderInterfaceAdminRow(user, [{ user, title: 'Widget:Test', ns: 274, timestamp }], {}, stubApi(), stubApi());
	assert.match(row, /data-sort-value="1"/);
	assert.ok(row.includes(timestampCST(timestamp)));
});

test('365-day activity uses the latest qualifying edit, not newer JSON or 180-day counts', async () => {
	const recent = daysAgo(10);
	const qualifying = daysAgo(190);
	const fallbackApi = {
		post: (params: MwApiParams) => Promise.resolve({
			data: params.uccontinue
				? { query: { usercontribs: [{ ns: 8, title: 'MediaWiki:Example.css', timestamp: qualifying }] } }
				: {
					'continue': { uccontinue: 'more' },
					query: { usercontribs: [{ ns: 8, title: 'MediaWiki:Example.json', timestamp: daysAgo(185) }] },
				},
		}),
	} as unknown as MediaWikiApi;
	const row = await renderInterfaceAdminRow(user, [{ user, ns: 8, title: 'MediaWiki:Example.json', timestamp: recent }], {
		users: { 'U:Example': { 'interface': counts(0), widget: counts(0), lastInterfaceAdminEdit: daysAgo(210) } },
	}, fallbackApi, stubApi());
	assert.match(row, /data-sort-value="1"/);
	assert.ok(row.includes(timestampCST(qualifying)));
});

test('GHIA activity from days 181–365 qualifies even with no site edit and a zero 180-day count', async () => {
	const datetime = daysAgo(260);
	const row = await renderInterfaceAdminRow(user, [], {
		users: { 'U:Example': { 'interface': counts(0), widget: counts(0), lastInterfaceAdminEdit: datetime } },
	}, stubApi(), stubApi());
	assert.match(row, /data-sort-value="0"/);
	assert.ok(row.includes(timestampCST(datetime)));
});

test('GHIA accepts the producer’s Beijing timestamp on the inclusive 365-day boundary', async () => {
	const render = (lastInterfaceAdminEdit: string) => renderInterfaceAdminRow(user, [], {
		users: { 'U:Example': { lastInterfaceAdminEdit } },
	}, stubApi(), stubApi());
	const atCutoff = Math.ceil(Date.parse(maintainerTime[365]) / 1000) * 1000;
	const boundary = new Date(atCutoff + 8 * 60 * 60 * 1000).toISOString().replace('.000Z', '+08:00');
	assert.ok((await render(boundary)).includes(timestampCST(atCutoff)));
	assert.match(await render(new Date(Date.parse(boundary) - 1000).toISOString()), /未查到专项编辑/);
});

test('maintainer and technical rows keep usernames and timestamps on one line', async () => {
	const user = 'AnnAngela';
	const timestamp = new Date().toISOString();
	const edit = { user, title: 'Widget:Test', ns: 274, timestamp };
	const rows = [
		renderContribRows([user], [edit], 3),
		await renderInterfaceAdminRow(user, [edit], {}, stubApi(), stubApi()),
	];
	for (const row of rows) {
		assert(row.includes('| style="white-space: nowrap" | {{#Avatar:AnnAngela'));
		assert(row.includes(`|| style="white-space: nowrap" | ${timestampCST(timestamp)}`));
	}
});
