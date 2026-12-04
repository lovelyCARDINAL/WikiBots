import process from 'node:process';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { runArchiveAnchorRepair } from '#lib/wiki/anchor/archive.ts';
import { loadFixAnchorConfig } from '#lib/wiki/anchor/index.ts';
import { getRequestedAnchorPage } from '#lib/wiki/anchor/wiki.ts';
import { deniesBotEdit } from '#lib/wiki/bots.ts';
import { MOEGIRL_SKIP_NAMESPACES } from './lib/anchor-config.ts';

if (import.meta.main) {
	Parser.config = 'moegirl';
	await runTask('Clean/fixArchiveAnchor', async () => {
		const requestedTitle = getRequestedAnchorPage(process.argv[2]);
		const api = await createAndLogin('zh', 'abot');
		await runArchiveAnchorRepair(api, requestedTitle, await loadFixAnchorConfig(api), {
			skipNamespaces: MOEGIRL_SKIP_NAMESPACES,
			deniesEdit: (content) => deniesBotEdit(content, '星海-adminbot'),
			tags: 'Bot',
		});
	});
}
