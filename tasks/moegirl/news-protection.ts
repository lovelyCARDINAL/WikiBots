import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchPaginatedPages } from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { type Protection, protectionUpdate } from './lib/protection-update.ts';

const prefixes = ['萌娘百科月报/20', '萌娘百科月报/月饼/20'];
const levels = { edit: 'patrolleredit', move: 'sysop' };
interface ArchivePage {
	pageid: number;
	ns: number;
	title: string;
	missing?: boolean;
	invalid?: boolean;
	protection?: Protection[];
}

function isValidProjectPage({ ns, pageid, title, invalid, missing }: ArchivePage): boolean {
	const projectPage = ns === 4 && Number.isSafeInteger(pageid) && pageid > 0;
	return projectPage && typeof title === 'string' && !invalid && !missing;
}

export async function protectNewsArchives(api: MediaWikiApi, now = new Date()): Promise<void> {
	const month = `${now.getFullYear()}年${now.getMonth() + 1}月`;
	const pages = (await Promise.all(prefixes.map((prefix) => fetchPaginatedPages<ArchivePage>(api, {
		generator: 'allpages',
		gapnamespace: 4,
		gapprefix: prefix,
		gaplimit: 'max',
		prop: 'info',
		inprop: 'protection',
		formatversion: 2,
	}, { retry: 15 })))).flat();

	const candidates = new Map(pages.filter((page) => isValidProjectPage(page) && !page.title.includes(month)).map((page) => [page.pageid, page]));

	await mapLimit([...candidates.values()], 5, async ({ pageid, title, protection }) => {
		if (!Array.isArray(protection)) {
			throw new Error(`无法确认 ${title} 的现有保护`);
		}
		const update = protectionUpdate(protection, levels);
		if (!update) {
			return;
		}
		// MediaWiki only permits cascading protection at configured levels. Do not
		// silently remove cascade when lowering an existing edit restriction.
		if (protection.some((rule) => !rule.source && rule.cascade && rule.type === 'edit' && rule.level !== levels.edit)) {
			console.warn(`跳过 ${title}：统一编辑保护可能移除现有级联保护，需人工处理。`);
			return;
		}
		await safePostWithToken(api, 'csrf', {
			action: 'protect',
			pageid,
			...update,
			reason: '月报存档',
			tags: 'Bot',
			watchlist: 'nochange',
		}, { retry: 50 });
	});
}

if (import.meta.main) {
	await runTask('News/protect', async () => protectNewsArchives(await createAndLogin('zh', 'abot')));
}
