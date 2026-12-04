import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { collectEmbeddedPages } from '#lib/wiki/embeddedIn.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';

Parser.config = 'moegirl';

await runTask('draft/VocaloidSongbox', async () => {
	const api = await createAndLogin('zh', 'abot');
	const pages = await collectEmbeddedPages(api, 'Template:VOCALOID Songbox Introduction');

	await mapLimit(pages, 5, async ({ title, revisions: [{ content }] }) => {
		if (title !== 'Undefined') {
			return; // Test only
		}
		const parser = Parser.parse(content);
		const templates = parser.querySelectorAll<TranscludeToken>('template#Template:VOCALOID_Songbox_Introduction');
		if (templates.length === 0) {
			return;
		}
		for (const temp of templates) {
			let i = 1;
			for (const arg of temp.getAllArgs()) {
				arg.escape();
				if (!/^(lbgcolor|ltcolor|rbdcolor|args|LDC|ldc|author|anchor|授权信息|list\d+|group\d+|d+)$/.test(arg.name)) {
					if (i === 1) {
						console.log(`处理 ${title} 中！`); // 不知道为什么遇到[[Undefined]]后续会报错
					}
					let group = `group${i}`;
					while (temp.hasArg(group)) {
						group = `group${++i}`;
					}
					temp.setValue(group, `${arg.name}\n`);
					temp.setValue(`list${i++}`, `${arg.value}\n`);
					temp.removeArg(arg.name);
				}
			}
		}
		const text = parser.toString();
		if (text !== content) {
			await api.postWithToken('csrf', {
				action: 'edit',
				title,
				text,
				summary: '修复{{[[T:VOCALOID Songbox Introduction|VOCALOID Songbox Introduction]]}}参数乱序问题',
				bot: true,
				notminor: true,
				tags: 'Bot',
				watchlist: 'nochange',
			}, {
				retry: 50,
				noCache: true,
			}).then(({ data }) => console.log(JSON.stringify(data)));
		}
	});

});