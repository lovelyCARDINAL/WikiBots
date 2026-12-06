import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';
import { hasAllowedDisplayTitleCharacters } from './lib/display-title-characters.ts';

Parser.config = 'moegirl';

interface DisplayTitlePage {
	pageid: number;
	title: string;
	revisions?: Array<{ content?: string }>;
}

await runTask('Report/badDisplayTitle', async () => {
	const api = await createAndLogin('zh', 'ibot');

	let text = '* 本页面为[[U:星海-interfacebot|机器人]]生成的疑似错误使用{{tlx|标题替换}}模板的条目，完成修复的<b>任何用户</b>都可以<b class="plainlinks">[{{fullurl:{{FULLPAGENAME}}|action=edit}} 编辑下方表格]</b>。\n* 生成时间：{{subst:#time:Y年n月j日 (D) H:i (T)}}｜{{subst:#time:Y年n月j日 (D) H:i (T)|||1}}\n\n* 可能由于以下原因被列入此表：\n** 缺失<code>t=1</code>参数或{{tlx|lang}}标记；\n** 可使用<code>t=1</code>参数或{{tlx|NoteTA}}替代；\n** 花里胡哨、奇怪写法或误判。\n\n{| class="wikitable sortable plainlinks" width=100%\n|-\n! 序号 || 页面ID || 条目名 || style="width:60%"|参数 || style="width:10%"|编辑序言\n';
	let count = 1;
	const seen = new Set<number>();

	for await (const data of paginate<{ query?: { pages?: Record<string, DisplayTitlePage> } }>(api, {
		prop: 'revisions',
		generator: 'embeddedin',
		rvprop: 'content',
		rvsection: '0',
		geititle: 'Template:标题替换',
		geinamespace: '0',
		geifilterredir: 'nonredirects',
		geilimit: '500',
	})) {
		for (const page of Object.values(data.query?.pages || {})) {
			if (!page.revisions?.[0] || seen.has(page.pageid)) {
				continue;
			}
			seen.add(page.pageid);
			const { pageid, title } = page;
			const content = page.revisions[0].content ?? '';
			const wikitext = Parser.parse(content.replaceAll('\n', ''));
			const params = wikitext
				.querySelector<TranscludeToken>('template:regex("name, /^Template:(?:[标標][题題]替[换換]|替[换換][标標][题題])$/")')
				?.getValue() as Record<string, string | undefined> | undefined;
			if (!params || params?.t && !['no', 'n', 'false', '0', '', '¬'].includes(params.t?.trim())) {
				continue;
			}
			const param1 = params?.['1'];
			if (param1) {
				if (hasAllowedDisplayTitleCharacters(param1)) {
					continue;
				}
				const inner = Parser.parse(param1);
				const innerTemp = inner.querySelector('template')?.name;
				if (innerTemp && ['Template:Lang', 'Template:Lj'].includes(innerTemp)) {
					continue;
				}
			} else if (params?.['zh-hans']?.trim() !== title || params?.['zh-cn']?.trim() !== title) {
				continue;
			}
			const output = (() => {
				let result = '';
				for (const key of Object.keys(params)) {
					result += `${key}：<code><nowiki>${params[key]}</nowiki></code><br>`;
				}
				return result.replace(/<br>$/, '');
			})();
			text += `|-\n| ${count} || ${pageid} || [[${title}]] || ${output} || [{{canonicalurl:${title}|action=edit&section=0}} 编辑]\n`;
			count++;
		}
	}
	text += '|}\n\n[[Category:萌娘百科数据报告]][[Category:积压工作]]';

	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		pageid: '573287',
		text,
		summary: '更新数据报告',
		bot: true,
		notminor: true,
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		retry: 50,
	});

});
