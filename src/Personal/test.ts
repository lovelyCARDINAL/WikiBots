import { MediaWikiApi } from 'wiki-saikou';
import { runTask } from '../utils/common/runTask.ts';
import config from '../utils/core/config.ts';
import { loginWithBotPassword } from '../utils/core/createApi.ts';

const api = new MediaWikiApi({
	baseURL: config.zh.api,
	fexiosConfigs: {
		headers: { 'user-agent': config.useragent },
	},
});

await runTask('Personal/test', async () => {
	await loginWithBotPassword(api, config.zh.bot.name, config.zh.bot.password, 5);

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
