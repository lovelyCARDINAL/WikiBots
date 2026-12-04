import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { withBotSummary } from '#qiuwen/lib/bot.ts';

const CONFIG_TITLE = 'User:星海/Bot/nulleditByTemplate.json';
const DAY_MS = 86_400_000;

interface Rule {
	templates: string[];
	namespaces: number[];
	minAgeDays?: number;
	excludeCategories: string[];
}

interface TranscludingPage {
	pageid: number;
	ns: number;
	missing?: boolean;
	revisions?: Array<{ timestamp?: string }>;
	categories?: Array<{ title: string }>;
}

function titleList(value: unknown, prefix: string): string[] {
	if (!Array.isArray(value) || !value.every((title): title is string => typeof title === 'string' && title.trim().startsWith(prefix)
		&& title.trim().length > prefix.length && !title.includes('|') && !title.includes('\u001f'))) {
		throw new TypeError(`Expected an array of ${prefix} titles`);
	}
	return [...new Set(value.map((title) => title.trim()))];
}

function parseRules(config: unknown): Rule[] {
	if (!Array.isArray(config)) {
		throw new TypeError('Expected an array of null-edit rules');
	}
	return config.map((entry: unknown) => {
		if (!entry || typeof entry !== 'object') {
			throw new TypeError('Expected a null-edit rule object');
		}
		const { templates, namespaces, minAgeDays, excludeCategories = [] } = entry as Record<string, unknown>;
		const templateTitles = titleList(templates, 'Template:');
		if (!templateTitles.length || !Array.isArray(namespaces) || !namespaces.length
			|| !namespaces.every((ns): ns is number => typeof ns === 'number' && Number.isSafeInteger(ns) && ns >= 0)) {
			throw new TypeError('Each null-edit rule needs templates and nonempty namespaces');
		}
		if (minAgeDays !== undefined && (typeof minAgeDays !== 'number' || !Number.isSafeInteger(minAgeDays * DAY_MS)
			|| !Number.isInteger(minAgeDays) || minAgeDays < 0)) {
			throw new TypeError('minAgeDays must be a nonnegative integer');
		}
		return {
			templates: templateTitles,
			namespaces: [...new Set(namespaces)],
			minAgeDays,
			excludeCategories: titleList(excludeCategories, 'Category:'),
		};
	});
}

async function selectPages(api: MediaWikiApi, rule: Rule): Promise<number[]> {
	const { templates, namespaces, minAgeDays, excludeCategories } = rule;
	const candidates = new Set<number>();
	const excluded = new Set<number>();
	const props = [
		...minAgeDays === undefined ? [] : ['revisions'],
		...excludeCategories.length ? ['categories'] : [],
	];
	let cutoff: number | undefined;
	for await (const data of paginate<{
		curtimestamp?: string;
		query?: { pages?: TranscludingPage[] };
	}>(api, {
		action: 'query',
		generator: 'transcludedin',
		titles: templates.join('|'),
		gtinamespace: namespaces.join('|'),
		gtishow: '!redirect',
		gtilimit: 'max',
		...props.length ? { prop: props.join('|') } : {},
		formatversion: 2,
		...minAgeDays === undefined ? {} : { rvprop: 'timestamp', curtimestamp: true },
		...excludeCategories.length ? { clcategories: excludeCategories.join('|'), cllimit: 'max' } : {},
	}, { noCache: true })) {
		if (data.warnings) {
			throw new Error(`MediaWiki warned while querying template transclusions: ${JSON.stringify(data.warnings)}`);
		}
		if (minAgeDays !== undefined && cutoff === undefined) {
			const now = Date.parse(data.curtimestamp ?? '');
			if (!Number.isFinite(now)) {
				throw new Error('Missing server timestamp for null-edit age filter');
			}
			cutoff = now - minAgeDays * DAY_MS;
		}
		for (const page of data.query?.pages ?? []) {
			if (!Number.isSafeInteger(page.pageid) || page.pageid <= 0 || page.missing
				|| !namespaces.includes(page.ns)) {
				continue;
			}
			// With clcategories, any returned category is an exclusion. Keep this across continuation responses.
			if (page.categories?.length) {
				excluded.add(page.pageid);
			}
			if (cutoff === undefined || Date.parse(page.revisions?.[0]?.timestamp ?? '') <= cutoff) {
				candidates.add(page.pageid);
			}
		}
	}
	return [...candidates].filter((pageid) => !excluded.has(pageid));
}

export async function nulleditByTemplate(api: MediaWikiApi, config: unknown): Promise<void> {
	const pageids = new Set<number>();
	for (const rule of parseRules(config)) {
		for (const pageid of await selectPages(api, rule)) {
			pageids.add(pageid);
		}
	}
	console.log(`按模板空编辑：${pageids.size} 个页面`);
	for (const pageid of pageids) {
		await safePostWithToken(api, 'csrf', {
			action: 'edit',
			pageid,
			appendtext: '',
			minor: true,
			bot: true,
			nocreate: true,
			summary: withBotSummary('空编辑以刷新分类表'),
			watchlist: 'nochange',
		}, { noCache: true, skipProtectedPage: true });
	}
}

export async function runNulleditByTemplate(api: MediaWikiApi): Promise<void> {
	const { data } = await api.post<{
		query?: { pages?: Array<{
			missing?: boolean;
			revisions?: Array<{ slots?: { main?: { contentmodel?: string; content?: string } } }>;
		}> };
	}>({
		action: 'query',
		prop: 'revisions',
		titles: CONFIG_TITLE,
		rvprop: 'contentmodel|content',
		rvslots: 'main',
		formatversion: 2,
	}, { noCache: true });
	const page = data?.query?.pages?.[0];
	if (!page || page.missing) {
		throw new Error(`Missing configuration page: ${CONFIG_TITLE}`);
	}
	const slot = page.revisions?.[0]?.slots?.main;
	if (slot?.contentmodel !== 'json' || typeof slot.content !== 'string') {
		throw new Error(`Expected readable JSON content at ${CONFIG_TITLE}`);
	}
	let config: unknown;
	try {
		config = JSON.parse(slot.content) as unknown;
	} catch (cause) {
		throw new Error(`Invalid JSON at ${CONFIG_TITLE}`, { cause });
	}
	await nulleditByTemplate(api, config);
}

if (import.meta.main) {
	await runTask('qiuwen/template/nulledit', async () => {
		await runNulleditByTemplate(await createAndLogin('qiuwen', 'bot'));
	});
}
