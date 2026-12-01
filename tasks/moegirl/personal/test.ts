import { MediaWikiApi } from 'wiki-saikou';
import { loginWithBotPassword } from '#lib/api/createApi.ts';
import config from '#lib/config/index.ts';
import { runTask } from '#lib/runtime/runTask.ts';

const api = new MediaWikiApi({
	baseURL: config.moegirl.sites.zh.api,
	fexiosConfigs: {
		headers: { 'user-agent': config.moegirl.useragent },
	},
});

await runTask('Personal/test', async () => {
	await loginWithBotPassword(api, config.moegirl.sites.zh.bot.name, config.moegirl.sites.zh.bot.password, 5);

	await api.postWithToken('csrf', {
		action: 'edit',
		title: 'User:星海子/test/001',
		text: `${new Date().toISOString()}`,
		summary: 'Github Actions Test',
		bot: true,
		minor: true,
		tags: 'Bot',
	}, {
		retry: 5,
		noCache: true,
	}).then(({ data }) => console.log(JSON.stringify(data)));
});
