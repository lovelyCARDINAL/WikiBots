import process from 'node:process';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { loadFixAnchorConfig } from '#lib/wiki/anchor/index.ts';
import { runAnchorRepair } from '#lib/wiki/anchor/repair.ts';
import { getRequestedAnchorPage } from '#lib/wiki/anchor/wiki.ts';
import { deniesBotEdit, withBotSummary, withG5DeleteReason } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';
import {
	QIUWEN_ANCHOR_CONFIG_TITLE,
	QIUWEN_ANCHOR_OPTIONS,
	QIUWEN_ARCHIVE_TEMPLATES,
	QIUWEN_SECTION_LINK_TEMPLATES,
	QIUWEN_SKIP_NAMESPACES,
	QIUWEN_SKIP_LINK_SOURCE_NAMESPACES,
	getQiuwenTeahouseArchiveRoot,
} from './lib/anchor-config.ts';

if (import.meta.main) {
	useQiuwenParser();
	await runTask('qiuwen/anchor/fixAnchor', async () => {
		const targetTitle = getRequestedAnchorPage(process.argv[2]);
		const api = await createAndLogin('qiuwen', 'bot');
		const botConfig = await loadFixAnchorConfig(api, {
			title: QIUWEN_ANCHOR_CONFIG_TITLE,
			defaultArchiveTemplates: QIUWEN_ARCHIVE_TEMPLATES,
		});
		await runAnchorRepair(api, targetTitle, botConfig, {
			anchorOptions: QIUWEN_ANCHOR_OPTIONS,
			sectionLinkTemplates: QIUWEN_SECTION_LINK_TEMPLATES,
			skipNamespaces: QIUWEN_SKIP_NAMESPACES,
			skipLinkSourceNamespaces: QIUWEN_SKIP_LINK_SOURCE_NAMESPACES,
			getAdditionalArchiveRoot: getQiuwenTeahouseArchiveRoot,
			checkpointSite: 'qiuwen',
			deniesEdit: deniesBotEdit,
			formatSummary: withBotSummary,
			formatDeleteReason: withG5DeleteReason,
			removeNoticeTemplate: 'Template:Delete',
		});
	});
}
