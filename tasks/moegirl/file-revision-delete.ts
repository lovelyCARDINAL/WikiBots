import process from 'node:process';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertRevisionDeleteSuccess, warnPageProtection } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { getTimeData, editTimeData } from '#lib/runtime/lastTime.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';

await runTask('File/revisionDelete', async () => {
	const api = await createAndLogin('cm', 'abot');

	const lastTime = await getTimeData('file-revision-deletion');
	const leend = lastTime['file-revision-deletion'],
		lestart = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
	if (Date.parse(lestart) <= Date.parse(leend)) {
		return;
	}

	const idlist = await (async () => {
		const result: Array<{ pageid?: number }> = [];
		for await (const data of paginate(api, {
			list: 'logevents',
			leprop: 'ids',
			leaction: 'upload/overwrite',
			lestart,
			leend,
		})) {
			if (data?.query?.logevents) {
				result.push(...data.query.logevents);
			}
		}
		return result.map((item) => item.pageid).filter((id): id is number => typeof id === 'number' && id !== 0);
	})();

	const idslist = splitAndJoin([...new Set(idlist)], 500);

	interface ArchivePage {
		title: string;
		imageinfo?: Array<{ filehidden?: boolean; archivename?: string }>;
	}
	const archiveBatches = await mapLimit(idslist, 3, async (ids) => {
		const archives: Array<[string, string]> = [];
		for await (const { query } of paginate<{
			query?: { pages?: ArchivePage[] };
		}>(api, {
			prop: 'imageinfo',
			pageids: ids,
			iiprop: 'archivename',
			iilimit: 'max',
			redirects: true,
		})) {
			for (const { title, imageinfo } of query?.pages ?? []) {
				for (const { filehidden, archivename } of imageinfo ?? []) {
					const archiveId = /^\d+/.exec(archivename ?? '')?.[0];
					if (!filehidden && archiveId) {
						archives.push([title, archiveId]);
					}
				}
			}
		}
		return archives;
	});
	const archivesByTitle = new Map<string, Set<string>>();
	for (const batch of archiveBatches) {
		for (const [title, archiveId] of batch) {
			const ids = archivesByTitle.get(title) ?? new Set<string>();
			ids.add(archiveId);
			archivesByTitle.set(title, ids);
		}
	}
	await mapLimit([...archivesByTitle], 5, async ([target, archiveIds]) => {
		for (const ids of splitAndJoin([...archiveIds], 500)) {
			try {
				const { data } = await api.postWithToken<{
					revisiondelete?: {
						status?: string;
						items?: Array<{ status: string; archivename: string; timestamp: string }>;
					};
				}>('csrf', {
					action: 'revisiondelete',
					target,
					ids,
					type: 'oldimage',
					hide: 'content',
					reason: '删除长期未使用的旧版本文件',
					tags: 'Bot',
				}, {
					retry: 50,
				});
				console.log(JSON.stringify(data.revisiondelete?.items
					?.map(({ status, archivename, timestamp }) => ({ status, archivename, timestamp }))));
				assertRevisionDeleteSuccess(data, ids.split('|').length);
			} catch (error) {
				if (warnPageProtection(error, `revisiondelete(${target})`)) {
					continue;
				}
				const reason = error instanceof Error ? error.message : String(error);
				recordWriteFailure(`revisiondelete(${target})`, reason);
				console.error(`revisiondelete(${target}) 执行失败:`, reason);
				process.exitCode = 1;
			}
		}
	});

	if (!process.exitCode) {
		await editTimeData('file-revision-deletion', lestart);
	}

});
