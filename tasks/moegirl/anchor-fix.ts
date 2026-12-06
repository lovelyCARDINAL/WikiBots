import process from 'node:process';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { loadFixAnchorConfig } from '#lib/wiki/anchor/index.ts';
import { runAnchorRepair } from '#lib/wiki/anchor/repair.ts';
import { getRequestedAnchorPage } from '#lib/wiki/anchor/wiki.ts';
import { deniesBotEdit } from '#lib/wiki/bots.ts';
import { MOEGIRL_SKIP_NAMESPACES } from './lib/anchor-config.ts';

if (import.meta.main) {
	Parser.config = 'moegirl';
	await runTask('Clean/fixAnchor', async () => {
		const targetTitle = getRequestedAnchorPage(process.argv[2]);
		const api = await createAndLogin('zh', 'abot');
		await runAnchorRepair(api, targetTitle, await loadFixAnchorConfig(api), {
			skipNamespaces: MOEGIRL_SKIP_NAMESPACES,
			windowedCheckpoint: true,
			maxBacklinks: 5000,
			deniesEdit: (content, notification) => deniesBotEdit(content, '星海-adminbot', notification),
			removeNoticeTemplate: 'Template:即将删除',
			tags: 'Bot',
		});
	});
}
