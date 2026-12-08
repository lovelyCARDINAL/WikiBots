import { resolve } from 'node:path';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import excludedPages from '../../data/moegirl/bot-use-warning-exclude.json' with { type: 'json' };
import { scanMoegirlDependencyRoles, type WarningRole } from './lib/bot-use-warning-scan.ts';
import { buildWarningNotice, planWarningEdits, type WarningExclusions } from './lib/bot-use-warning.ts';

const talkTitle = 'User talk:星海子';
const sectionTitle = '机器人使用提示需要人工处理';

export async function syncBotUseWarning(
	api: MediaWikiApi, references: ReadonlyMap<string, ReadonlySet<WarningRole>>, excluded?: WarningExclusions,
): Promise<void> {
	const { edits, blocked } = await planWarningEdits(api, references, excluded);
	const pages = [...blocked];
	let updated = 0;
	for (const { page, desired, revid, text } of edits) {
		const result = await safePostWithToken(api, 'csrf', {
			action: 'edit',
			title: page.title,
			text,
			summary: '同步 WikiBots 的机器人使用提示',
			baserevid: revid,
			nocreate: true,
			bot: true,
			tags: 'Bot',
			watchlist: 'nochange',
		}, { retry: 1, skipEditConflict: true });
		if (result) {
			updated++;
		} else {
			pages.push({ page, desired });
		}
	}
	console.log(`同步了 ${updated} 页机器人使用提示，${pages.length} 页需要人工处理。`);
	if (!pages.length) {
		return;
	}
	const text = buildWarningNotice(pages);
	const { data } = await api.post<{
		query?: { pages?: Array<{ redirect?: boolean; lastrevid?: number }> };
	}>({ titles: talkTitle, prop: 'info', formatversion: 2 });
	const talk = data.query?.pages?.[0];
	if (talk?.redirect || !talk?.lastrevid) {
		throw new Error(`无法核对 ${talkTitle}，未发送通知`);
	}
	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		title: talkTitle,
		section: 'new',
		sectiontitle: sectionTitle,
		summary: sectionTitle,
		text,
		baserevid: talk.lastrevid,
		nocreate: true,
		notminor: true,
		bot: true,
		tags: 'Bot',
		watchlist: 'nochange',
	}, { retry: 1, required: true, skipEditConflict: true });
}

if (import.meta.main) {
	await runTask('Sync/botUseWarning', async () => {
		const references = scanMoegirlDependencyRoles(resolve(import.meta.dirname, '../..'), excludedPages.sourcePaths);
		console.log(`从源码扫描到 ${references.size} 个固定引用。`);
		await syncBotUseWarning(await createAndLogin('zh', 'bot'), references, excludedPages);
	});
}
