import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { deniesBotEdit } from '#lib/wiki/bots.ts';
import { getNoteTAJobHandoff } from '#lib/wiki/language-conversion/job-handoff.ts';
import { runLanguageConversionInspection } from '#lib/wiki/language-conversion/run.ts';

Parser.config = 'moegirl';

await runTask('Report/checkLanguageConversion', async () => {
	const api = await createAndLogin('zh', 'abot');

	await runLanguageConversionInspection(api, {
		handoff: getNoteTAJobHandoff(),
		useHighRevisionReadLimit: true,
		conversionListPage: '萌娘百科:字词转换处理报告/各页面包含字词',
		duplicatedReportPage: '萌娘百科:字词转换处理报告/重复字词报告',
		reportOptions: {
			introPrefix: '[[U:星海-adminbot|机器人]]',
		},
		noteTAOptions: {
			deniesEdit: (content, notification) => deniesBotEdit(content, '星海-adminbot', notification),
		},
	});
});
