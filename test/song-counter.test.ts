import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectSongCountTitles, updateSongCount, type SongCountData } from '#moegirl/lib/song-counter.ts';

test('song counter expands configured root, section and platform pages without duplicates', () => {
	const data: SongCountData = {
		普通歌手: 0,
		复合歌手: { root: 0, section: { 官方: 0 }, bilibili投稿: 0, YouTube投稿: { 2026: 0, 2027: 0 }, 梗曲相关: { 梗曲: 0 }, 其他: 0 },
		仅子页: { 第一页: 0, 第二页: 0 },
		'歌曲/Ego': 0,
	};
	assert.deepEqual(collectSongCountTitles(data), [
		'普通歌手', '复合歌手', '复合歌手/bilibili投稿', '复合歌手/YouTube投稿/2026', '复合歌手/YouTube投稿/2027', '复合歌手/梗曲相关', '复合歌手/其他',
		'仅子页/第一页', '仅子页/第二页', '歌曲/Ego',
	]);
});

test('song counting preserves configured structure, skips nocount and ignores untargeted sections', () => {
	const data: SongCountData = {
		普通歌手: 0,
		复合歌手: { root: 0, section: { 官方: 99 }, bilibili投稿: 0, YouTube投稿: { 2026: 0 }, 梗曲相关: { 梗曲: 0, 未出现: 77 }, 其他: 0 },
		章节歌手: { section: { 官方: 0, 未出现: 42 } },
		'歌曲/Ego': { YouTube投稿: { 2026: 0 } },
	};
	const song = '{{Temple Song}}';
	const content = `${song}\n{{China Temple Song|nocount=true}}\n{{China Legendary Song}}\n{{Unrelated}}`;
	updateSongCount(data, '普通歌手', content);
	updateSongCount(data, '复合歌手', content);
	updateSongCount(data, '复合歌手/bilibili投稿', content);
	updateSongCount(data, '复合歌手/YouTube投稿/2026', song);
	updateSongCount(data, '复合歌手/其他', song);
	updateSongCount(data, '复合歌手/梗曲相关', `${song}\n== 梗曲 ==\n${song}\n== 未配置 ==\n${song}`);
	updateSongCount(data, '章节歌手', `${song}\n== 官方 ==\n${song}\n${song}\n== 未配置 ==\n${song}`);
	updateSongCount(data, '歌曲/Ego/YouTube投稿/2026', song);
	assert.deepEqual(data, {
		普通歌手: 2,
		复合歌手: { root: 2, section: { 官方: 99 }, bilibili投稿: 2, YouTube投稿: { 2026: 1 }, 梗曲相关: { 梗曲: 1, 未出现: 77 }, 其他: 1 },
		章节歌手: { section: { 官方: 2, 未出现: 42 } },
		'歌曲/Ego': { YouTube投稿: { 2026: 1 } },
	});
});
