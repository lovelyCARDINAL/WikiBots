import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { deleteObsoleteBrokenFileVolumes } from '#moegirl/lib/broken-file-links-cleanup.ts';
import {
	brokenFileVolumeMarker,
	brokenFileVolumePrefix,
	buildIndexText,
	countDistinctBrokenFiles,
	groupByType,
	legacyBrokenFileVolumeHeader,
	packVolumes,
	renderBlock,
	volumeText,
	volumeTitle,
} from '#moegirl/lib/broken-file-links-format.ts';

const bot = 'AdminBot';
const formerBot = 'InterfaceBot';
const page = (pageid: number, suffix: string) => ({ pageid, ns: 4, title: brokenFileVolumePrefix + suffix });

test('Broken file volumes use flat numbered titles, including single volumes and navigation', () => {
	const first = volumeTitle('图像', 1);
	const second = volumeTitle('图像', 2);
	assert.equal(first, `${brokenFileVolumePrefix}图像1`);
	assert.equal(second, `${brokenFileVolumePrefix}图像2`);
	const input = { type: '图像', indexTitle: '索引', blocks: [] };
	assert.ok(volumeText({ ...input, index: 1, total: 1 }).startsWith(`${brokenFileVolumeMarker}\n`));
	assert.ok(volumeText({ ...input, index: 1, total: 2 }).includes(`[[${second}|下一卷 →]]`));
	assert.ok(volumeText({ ...input, index: 2, total: 2 }).includes(`[[${first}|← 上一卷]]`));
	const index = buildIndexText({
		stats: [{ type: '图像', files: 2, pages: 2, volumes: [first, second] }],
		totalPages: 2,
		totalFiles: 2,
	});
	assert.ok(index.includes(`[[${first}|1]] · [[${second}|2]]`));
});

test('Cleanup only deletes obsolete report volumes with confirmed bot-only history', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const pages = [
		page(1, '图像1'), page(2, '图像 1'), page(3, '音频'), page(4, '图像3'),
		page(5, '文档2'), page(6, '字体2'), page(7, '其他2'), page(8, '视频/2'),
		page(9, '图像副本'), page(10, '图像01'),
	];
	const queried: number[] = [];
	const deleted: number[] = [];
	const api = {
		post(params: MwApiParams) {
			if (params.list === 'allpages') {
				assert.equal(params.apprefix, '受损文件详细信息/');
				assert.equal(params.apnamespace, '4');
				return { data: { query: { allpages: pages } } };
			}
			const id = Number(params.pageids);
			const selected = pages.find(({ pageid }) => pageid === id);
			assert.ok(selected);
			const user = id === 2 || id === 3 ? formerBot : bot;
			if (params.rvprop === 'ids|user') {
				queried.push(id);
				const revisions = id === 5 ? [{ revid: 19, user: 'Editor' }] : [{ revid: 20, user }];
				return { data: { query: { pages: [{ ...selected, revisions }] } } };
			}
			const content = id === 6 ? 'Unrelated content'
				: id === 2 || id === 3 ? `${legacyBrokenFileVolumeHeader}图像）\nData` : `${brokenFileVolumeMarker}\nData`;
			return { data: { query: {
				userinfo: { name: bot },
				pages: [{ ...selected, revisions: [{ revid: id === 7 ? 21 : 20, user, content }] }],
			} } };
		},
		postWithToken(_token: string, params: MwApiParams) {
			assert.equal(params.action, 'delete');
			assert.equal(params.assertuser, bot);
			const id = Number(params.pageid);
			deleted.push(id);
			return { data: { 'delete': { title: pages.find(({ pageid }) => pageid === id)?.title, logid: 21 } } };
		},
	} as unknown as MediaWikiApi;
	await deleteObsoleteBrokenFileVolumes(api, new Set([pages[0].title]), `${bot}@password`, `${formerBot}@password`);
	assert.deepEqual(queried, [2, 3, 4, 5, 6, 7]);
	assert.deepEqual(deleted, [2, 3, 4]);
});

test('A partial obsolete volume listing cannot cause a deletion', async () => {
	let requests = 0;
	const api = {
		post() {
			requests++;
			return requests === 1
				? { data: { 'continue': { 'continue': '-||', apcontinue: 'next' }, query: { allpages: [page(1, '图像 1')] } } }
				: { data: { warnings: { allpages: 'Incomplete result' } } };
		},
		postWithToken: () => assert.fail('Unexpected deletion'),
	} as unknown as MediaWikiApi;
	await assert.rejects(deleteObsoleteBrokenFileVolumes(api, new Set(), bot, formerBot), /未确认旧受损文件报告分卷列表/u);
	assert.equal(requests, 2);
});

test('broken file totals deduplicate titles across pages without dropping reference rows', () => {
	const groups = groupByType({
		1: { title: 'A', ns: 0, images: { 'File:Same.png': 'missing', 'File:Sound.ogg': 'missing' } },
		2: { title: 'B', ns: 0, images: { 'File:Same.png': 'missing', 'File:Other.png': 'missing' } },
	});
	const images = groups.get('图像')!;
	assert.equal(countDistinctBrokenFiles(images), 2);
	assert.equal(images.flatMap(({ files }) => files).length, 3);
	assert.equal([...groups.values()].reduce((total, rows) => total + countDistinctBrokenFiles(rows), 0), 3);
});

test('Broken file volumes cap data rows, splitting an oversized page without losing files', () => {
	const row = (title: string, count: number) => ({
		title, ns: 0,
		files: Array.from({ length: count }, (_, i) => ({ name: `File:${title}-${i}.png`, status: 'missing' })),
	});
	const countRows = (blocks: string[]) => blocks.join('').split('\n|-\n').length - 1;
	const first = row('A', 999);
	const second = row('B', 2);
	assert.deepEqual(packVolumes([first, second], 496_000).map(countRows), [999, 2]);

	const oversized = row('C', 1_001);
	const volumes = packVolumes([oversized], 496_000);
	assert.deepEqual(volumes.map(countRows), [1_000, 1]);
	assert.equal(volumes[0][0], renderBlock({ ...oversized, files: oversized.files.slice(0, 1_000) }));
	assert.equal(volumes[1][0], renderBlock({ ...oversized, files: oversized.files.slice(1_000) }));

	const small = row('D', 1);
	assert.equal(packVolumes([small, small], Buffer.byteLength(renderBlock(small))).length, 2);
});
