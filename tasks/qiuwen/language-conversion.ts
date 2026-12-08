import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { getNoteTAJobHandoff } from '#lib/wiki/language-conversion/job-handoff.ts';
import { runLanguageConversionInspection } from '#lib/wiki/language-conversion/run.ts';
import { deniesBotEdit, withBotSummary, withG5DeleteReason } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

useQiuwenParser();

if (import.meta.main) {
	await runTask('qiuwen/report/languageConversion', async () => {
		const api = await createAndLogin('qiuwen', 'bot');

		await runLanguageConversionInspection(api, {
			handoff: getNoteTAJobHandoff(),
			useHighRevisionReadLimit: true,
			conversionListPage: 'User:星海/Bot/字词转换处理报告/各页面包含字词',
			duplicatedReportPage: 'User:星海/Bot/字词转换处理报告/重复字词报告',
			unregisteredTemplate: 'Template:Unregistered CGroup',
			reportOptions: {
				deniesEdit: deniesBotEdit,
				introPrefix: '机器人',
				categories: [],
				allowCreate: true,
				tags: null,
				formatSummary: withBotSummary,
			},
			noteTAOptions: {
				deniesEdit: deniesBotEdit,
				tags: null,
				formatSummary: withBotSummary,
				formatDeleteReason: withG5DeleteReason,
			},
		});
	});
}
