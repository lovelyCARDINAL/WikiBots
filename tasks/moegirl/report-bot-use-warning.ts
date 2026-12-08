import { resolve } from 'node:path';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import excludedPages from '../../data/moegirl/bot-use-warning-exclude.json' with { type: 'json' };
import { scanMoegirlDependencies } from './lib/bot-use-warning-scan.ts';
import { buildWarningNotice, collectMissingWarnings, type WarningExclusions } from './lib/bot-use-warning.ts';

const talkTitle = 'User talk:星海子';
const sectionTitle = '机器人依赖页面缺少使用提示';

export async function auditBotUseWarning(api: MediaWikiApi, references: readonly string[], excluded?: WarningExclusions): Promise<void> {
	const pages = await collectMissingWarnings(api, references, excluded);
	if (!pages.length) {
		console.log('没有缺少机器人使用提示的依赖页。');
		return;
	}
	const { marker, text } = buildWarningNotice(pages);
	const { data } = await api.post<{
		query?: { pages?: Array<{
			redirect?: boolean;
			revisions?: Array<{ revid: number; slots?: { main?: { content?: string } } }>;
		}> };
	}>({ titles: talkTitle, prop: 'info|revisions', rvslots: 'main', rvprop: 'ids|content', formatversion: 2 });
	const talk = data.query?.pages?.[0];
	const revision = talk?.revisions?.[0];
	const content = revision?.slots?.main?.content;
	if (talk?.redirect || !revision?.revid || typeof content !== 'string') {
		throw new Error(`无法核对 ${talkTitle} 的当前内容，未发送通知`);
	}
	if (content.includes(marker)) {
		console.log('同一批缺标页面已经通知过。');
		return;
	}
	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		title: talkTitle,
		section: 'new',
		sectiontitle: sectionTitle,
		summary: sectionTitle,
		text,
		baserevid: revision.revid,
		nocreate: true,
		notminor: true,
		bot: true,
		tags: 'Bot',
		watchlist: 'nochange',
	}, { retry: 1, required: true, skipEditConflict: true });
}

if (import.meta.main) {
	await runTask('Report/botUseWarning', async () => {
		const references = scanMoegirlDependencies(resolve(import.meta.dirname, '../..'), excludedPages.sourcePaths);
		console.log(`从源码扫描到 ${references.length} 个固定引用。`);
		await auditBotUseWarning(await createAndLogin('zh', 'bot'), references, excludedPages);
	});
}
