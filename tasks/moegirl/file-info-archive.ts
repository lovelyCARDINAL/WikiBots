import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import {
	alreadyArchived, appendFileInfoArchive, archiveLimit, archiveRowCount,
	readFileInfoArchive, readFileInfoMain, renderFileInfoMain, resolveCutoffRows, retentionMs,
} from './lib/file-info-archive.ts';

const title = 'User:星海子/BotLog/FileInfo';

interface Revision {
	revid: number;
	timestamp: string;
	content?: string;
	slots?: { main?: { content?: string } };
}

async function readRevision(api: MediaWikiApi, name: string, cutoff?: string) {
	const { data } = await api.post<{ query?: { pages?: Array<{ revisions?: Revision[] }> } }>({
		action: 'query',
		titles: name,
		prop: 'revisions',
		rvprop: 'ids|content|timestamp',
		rvslots: 'main',
		rvlimit: 1,
		...cutoff ? { rvstart: cutoff } : {},
	});
	const revision = data.query?.pages?.[0]?.revisions?.[0];
	const text = revision?.slots?.main?.content ?? revision?.content;
	if (!revision?.revid || !revision.timestamp || typeof text !== 'string') {
		throw new Error(`Could not read FileInfo revision: ${name}`);
	}
	return { id: revision.revid, text, timestamp: revision.timestamp };
}

async function* recentSnapshots(api: MediaWikiApi, cutoff: string, latest: Awaited<ReturnType<typeof readRevision>>) {
	for await (const { query } of paginate<{ query?: { pages?: Array<{ revisions?: Revision[] }> } }>(api, {
		titles: title,
		prop: 'revisions',
		rvprop: 'ids|content',
		rvslots: 'main',
		rvstart: cutoff,
		rvend: latest.timestamp,
		rvdir: 'newer',
		rvlimit: 5,
	})) {
		const revisions = query?.pages?.[0]?.revisions;
		if (!revisions) {
			throw new Error('Could not read FileInfo revision history');
		}
		for (const revision of revisions) {
			if (revision.revid >= latest.id) {
				return;
			}
			const text = revision.slots?.main?.content ?? revision.content;
			if (typeof text !== 'string') {
				throw new Error('Could not read an intermediate FileInfo revision');
			}
			yield readFileInfoMain(text);
		}
	}
}

async function save(api: MediaWikiApi, name: string, text: string, base?: number) {
	const response = await safePostWithToken<{ edit?: { result?: string; newrevid?: number; oldrevid?: number } }>(api, 'csrf', {
		action: 'edit',
		title: name,
		text,
		summary: '存档文件上传信息检测日志',
		...base ? { baserevid: base, nocreate: true } : { createonly: true },
		tags: 'Bot',
		bot: true,
		watchlist: 'nochange',
	}, { required: true });
	if (response?.data.edit?.result !== 'Success') {
		throw new Error(`FileInfo archive edit did not succeed: ${name}`);
	}
	return response.data.edit.newrevid ?? response.data.edit.oldrevid;
}

async function listArchiveVolumes(api: MediaWikiApi): Promise<number[]> {
	const archives: number[] = [];
	for await (const { query } of paginate<{ query?: { allpages?: Array<{ title: string }> } }>(api, {
		list: 'allpages',
		apnamespace: 2,
		apprefix: `${title.slice('User:'.length)}/存档`,
		aplimit: 'max',
	})) {
		if (!query?.allpages) {
			throw new Error('Could not list FileInfo archive pages');
		}
		for (const page of query.allpages) {
			const number = Number(/\/存档([1-9]\d*)$/.exec(page.title)?.[1]);
			if (Number.isSafeInteger(number)) {
				archives.push(number);
			}
		}
	}
	archives.sort((a, b) => a - b);
	return archives;
}

async function archiveFileInfo(api: MediaWikiApi, now = Date.now()) {
	const main = await readRevision(api, title);
	const current = readFileInfoMain(main.text);
	if (!current.rows.length) {
		return;
	}
	const cutoff = new Date(now - retentionMs).toISOString();
	const past = await readRevision(api, title, cutoff);
	const expired = await resolveCutoffRows(current, readFileInfoMain(past.text), recentSnapshots(api, cutoff, main));
	const count = archiveRowCount(current.rows.length, expired);
	if (!count) {
		return;
	}

	const archives = await listArchiveVolumes(api);
	let volume = archives.at(-1) ?? 1;
	const last = archives.length ? await readRevision(api, `${title}/存档${volume}`) : undefined;
	let archive = last && readFileInfoArchive(last.text);

	const first = current.first ?? (archive?.last ?? 0) + 1;
	const skip = alreadyArchived(archive, first, current.rows, count);
	let mainRev = main.id;
	if (current.first === null) {
		// Save the starting sequence before copying anything, so retries can recognize copied rows.
		const id = await save(api, title, `<!-- FileInfo first row: ${first} -->\n${main.text}`, main.id);
		if (!id) {
			throw new Error('Missing main revision after initializing FileInfo numbering');
		}
		mainRev = id;
	}

	let base = last?.id;
	for (let start = skip; start < count;) {
		if (archive?.count === archiveLimit) {
			volume++;
			base = undefined;
			archive = undefined;
		}
		const end = Math.min(count, start + archiveLimit - (archive?.count ?? 0));
		const text = appendFileInfoArchive(archive?.body, first, current.rows, start, end);
		await save(api, `${title}/存档${volume}`, text, base);
		if (!base) {
			archives.push(volume);
		}
		start = end;
		if (start < count) {
			volume++;
			archive = undefined;
			base = undefined;
		}
	}

	await save(api, title, renderFileInfoMain(current.header, first + count, current.rows.slice(count), archives), mainRev);
	console.log(`FileInfo: archived ${count} rows, kept ${current.rows.length - count}`);
}

if (import.meta.main) {
	await runTask('File/info archive', async () => archiveFileInfo(await createAndLogin('zh', 'abot')));
}
