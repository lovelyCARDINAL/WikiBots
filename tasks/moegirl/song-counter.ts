import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchReadableRevisionPages, REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { collectSongCountTitles, updateSongCount, type SongCountData } from './lib/song-counter.ts';

await runTask('Report/songCounter', async () => {
	const api = await createAndLogin('zh', 'ibot');

	const { data: configRes } = await api.post<{
		query?: { pages?: Array<{ revisions?: Array<{ content?: string }> }> };
	}>({
		prop: 'revisions',
		titles: 'Module:VOCALOID_Song_Counter/data.json',
		rvprop: 'content',
	}, {
		retry: 15,
	});
	const setPage = configRes?.query?.pages?.[0]?.revisions?.[0]?.content;
	if (!setPage) {
		throw new Error('Missing Module:VOCALOID_Song_Counter/data.json');
	}
	const setData: SongCountData = JSON.parse(setPage);
	const titles = collectSongCountTitles(setData);

	for (const chunk of splitAndJoin(titles, REVISION_CONTENT_BATCH_SIZE)) {
		const pages = await fetchReadableRevisionPages<{ title: string; revisions?: Array<{ content?: string }> }>(api, {
			prop: 'revisions',
			titles: chunk,
			rvprop: 'content',
		}, {
			retry: 15,
		});

		for (const { title, revisions } of pages) {
			const content = revisions?.[0]?.content;
			if (!content) {
				continue;
			}
			updateSongCount(setData, title, content);
		}
	}
	
	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		title: 'Module:VOCALOID_Song_Counter/data.json',
		text: JSON.stringify(setData),
		summary: '更新歌曲统计数据',
		bot: true,
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		required: true,
		retry: 50,
	});
	
});
