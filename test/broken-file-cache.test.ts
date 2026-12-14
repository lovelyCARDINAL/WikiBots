import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { type CacheEntry, resolveMissingFiles } from '#moegirl/lib/broken-file-links-client.ts';

const title = 'File:Example.png';
const old = { status: '未知', time: '2025-01-01T00:00:00Z' };

for (const [label, entry, logs, expectRead, expectRefresh] of [
	['stable refresh', old, [], true, true],
	['valid hit', { ...old, time: new Date().toISOString() }, [], false, false],
	['stale fallback', old, undefined, true, false],
	['uncached failure', undefined, undefined, true, false],
	['legacy failure marker', { status: '⚠️ 查询失败（下次运行会重试）', time: new Date().toISOString() }, [], true, true],
] as const) {
	test(`broken file cache: ${label}`, async () => {
		let reads = 0;
		const api = {
			post: (params: MwApiParams) => {
				if (params.list === 'logevents') {
					reads++;
					return Promise.resolve({ data: { query: { logevents: logs } } });
				}
				return Promise.resolve({ data: { query: { pages: { '-1': { title, missing: true } } } } });
			},
		} as unknown as MediaWikiApi;
		const cache: Record<string, CacheEntry> = entry ? { [title]: entry } : {};
		const report: Record<string, string> = {};
		const before = Date.now();
		await resolveMissingFiles(title, report, cache, api);
		assert.equal(reads, Number(expectRead));
		if (expectRefresh) {
			assert.ok(Date.parse(cache[title].time ?? '') >= before);
			assert.equal(cache[title].status, '未知');
		} else {
			assert.deepEqual(cache[title], entry);
		}
		assert.equal(report[title], entry || expectRefresh ? '未知' : '⚠️ 查询失败（下次运行会重试）');
	});
}
