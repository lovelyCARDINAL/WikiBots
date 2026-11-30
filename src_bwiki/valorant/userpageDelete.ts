import process from 'process';
import mapLimit from '../../src/utils/common/concurrency.ts';
import { BotMediaWikiApi } from '../../src/utils/core/mediaWikiApi.ts';
import paginate from '../../src/utils/core/paginate.ts';
import config from '../utils/config.ts';

const api = new BotMediaWikiApi({
	baseURL: config.valorant.api,
	fexiosConfigs: {
		headers: {
			cookie: 'SESSDATA=INVALID',
			'user-agent': config.useragent,
		},
	},
});

async function pageDelete(pageid: number): Promise<void> {
	const { data } = await api.postWithToken('csrf', {
		action: 'delete',
		pageid,
		reason: '自动删除悬挂{{[[Template:ns2d|ns2d]]}}的用户页面',
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		retry: 50,
		noCache: true,
	});
	console.log(JSON.stringify(data));
}

(async () => {
	console.log(`Start time: ${new Date().toISOString()}`);

	if (!config.valorant.bot.password) {
		throw new Error('Missing BWIKI_VALORANT_BOT');
	}

	await api.login(
		config.valorant.bot.name,
		config.valorant.bot.password,
		undefined,
		{ retry: 25, noCache: true },
	).then(console.log);

	const pageids = new Set<number>();
	for await (const data of paginate<{
		query?: { pages?: Array<{ transcludedin?: Array<{ pageid: number }> }> };
	}>(api, {
		prop: 'transcludedin',
		titles: 'Template:Ns2d',
		tiprop: 'pageid',
		tinamespace: '2',
		tilimit: 'max',
	})) {
		for (const { transcludedin } of data.query?.pages ?? []) {
			for (const { pageid } of transcludedin ?? []) {
				pageids.add(pageid);
			}
		}
	}
	if (pageids.size === 0) {
		console.log('The pages that embed the {{ns2d}} do not exist currently.');
	} else {
		await mapLimit([...pageids], 3, async (pageid) => {
			try {
				await pageDelete(pageid);
			} catch (error) {
				console.error(`Failed to delete page ${pageid}:`, error instanceof Error ? error.message : String(error));
				process.exitCode = 1;
			}
		});
	}

	console.log(`End time: ${new Date().toISOString()}`);
})();
