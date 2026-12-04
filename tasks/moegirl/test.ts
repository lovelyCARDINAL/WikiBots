import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';

await runTask('Personal/test', async () => {
	const api = await createAndLogin('zh', 'bot', 5);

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
