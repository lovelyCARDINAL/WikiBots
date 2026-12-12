import process from 'node:process';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { runArchiveAnchorRepair } from '#lib/wiki/anchor/archive.ts';
import { loadFixAnchorConfig } from '#lib/wiki/anchor/index.ts';
import { getRequestedAnchorPage } from '#lib/wiki/anchor/wiki.ts';
import { deniesBotEdit, withBotSummary } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';
import {
	QIUWEN_ANCHOR_CONFIG_TITLE,
	QIUWEN_ANCHOR_OPTIONS,
	QIUWEN_ARCHIVE_TEMPLATES,
	QIUWEN_SECTION_LINK_TEMPLATES,
	QIUWEN_SKIP_NAMESPACES,
	getQiuwenTeahouseArchiveRoot,
} from './lib/anchor-config.ts';

if (import.meta.main) {
	useQiuwenParser();
	await runTask('qiuwen/anchor/fixArchiveAnchor', async () => {
		const requestedTitle = getRequestedAnchorPage(process.argv[2]);
		const api = await createAndLogin('qiuwen', 'bot');
		const botConfig = await loadFixAnchorConfig(api, {
			title: QIUWEN_ANCHOR_CONFIG_TITLE,
			defaultArchiveTemplates: QIUWEN_ARCHIVE_TEMPLATES,
		});
		await runArchiveAnchorRepair(api, requestedTitle, botConfig, {
			anchorOptions: QIUWEN_ANCHOR_OPTIONS,
			sectionLinkTemplates: QIUWEN_SECTION_LINK_TEMPLATES,
			skipNamespaces: QIUWEN_SKIP_NAMESPACES,
			getAdditionalArchiveRoot: getQiuwenTeahouseArchiveRoot,
			deniesEdit: deniesBotEdit,
			formatSummary: withBotSummary,
		});
	});
}
