import { createAndLogin } from '#lib/api/createApi.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwPageContentResponse } from '#lib/types/mediawiki.d.ts';

await runTask('Clean/purge', async () => {
	const api = await createAndLogin('zh', 'abot');

	const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await api.post<MwPageContentResponse>({
		prop: 'revisions',
		titles: 'User:星海子/BotConfig/purge.json',
		rvprop: 'content',
	}, {
		retry: 15,
	});
	const setting = JSON.parse(content || '{}') as {
		group: Array<{ prefix: string; ns: string }>;
		page: string[];
	};

	await Promise.all([
		mapLimit(setting.group, 5, async ({ prefix, ns }) => {
			await api.post({
				action: 'purge',
				generator: 'allpages',
				gapprefix: prefix,
				gapnamespace: ns,
				gaplimit: 'max',
			}, {
				retry: 15,
			}).then(({ data }) => console.log(JSON.stringify(data)));
		}),
		api.post({
			action: 'purge',
			titles: setting.page,
		}, {
			retry: 15,
		}).then(({ data }) => console.log(JSON.stringify(data))),
	]);

});