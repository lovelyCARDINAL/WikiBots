import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { runLanguageConversionInspection } from '#lib/wiki/language-conversion/run.ts';

Parser.config = 'moegirl';

await runTask('Report/checkLanguageConversion', async () => {
	const api = await createAndLogin('zh', 'ibot');

	await runLanguageConversionInspection(api, {
		conversionListPage: '萌娘百科:字词转换处理报告/各页面包含字词',
		duplicatedReportPage: '萌娘百科:字词转换处理报告/重复字词报告',
	});
});
