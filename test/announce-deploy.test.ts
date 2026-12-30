import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi } from 'wiki-saikou';
import { buildAllnoticeBotContent, resolveAnnounceSkin } from '../tasks/moegirl/announce-deploy.ts';
import {
	ALLNOTICE_BOT_TITLE,
	ALLNOTICE_CUSTOM_TITLE,
	classifyDiscussingProposals,
	classifyRightsApplications,
	collectAdminNotices,
	collectAnnouncements,
	collectRecentArchiveProposals,
	FAILED_PROPOSAL_WINDOW_DAYS,
	formatAllnoticeReport,
	getAllnoticeTargetTitle,
	getEditSummaryForSkin,
	getReportTitleForSkin,
	MOESKIN_ALLNOTICE_TITLE,
	normalizeAnnounceSkin,
	parseCustomConfig,
	PASSED_PROPOSAL_WINDOW_DAYS,
	PROPOSAL_FAILED_PREFIX,
	PROPOSAL_PASSED_PREFIX,
	renderAllnoticeBot,
	renderAllnoticeForSkin,
	renderMoeskinAllnotice,
	RIGHTS_BOARD_TITLE,
	type DiscussionToolsItem,
} from '../tasks/moegirl/lib/announce-deploy.ts';

test('collectAnnouncements handles pinned, 7-day CST expiry, and custom.json overrides', () => {
	const titles = [
		'萌娘百科:公告/【置顶】重要公告(2026.11.20)',
		'萌娘百科:公告/关于调整萌娘百科官方群组验证方式的公告(2026.11.20)',
		'萌娘百科:公告/旧公告(2026.11.10)',
	];
	const custom = parseCustomConfig(JSON.stringify({
		linkDisplayText: {
			'萌娘百科:公告/【置顶】重要公告(2026.11.20)': '自定义置顶标题',
		},
		announcementIntro: '<span>前导</span>',
		announcementOutro: '<span>尾注</span>',
	}));

	const beforeExpiry = Date.parse('2026-11-26T15:59:59Z'); // 2026-11-26 23:59:59 CST
	const active = collectAnnouncements(titles, custom, beforeExpiry);
	assert.deepEqual(active.pinnedAnnouncements, [
		'[[萌娘百科:公告/【置顶】重要公告(2026.11.20)#|自定义置顶标题]]',
	]);
	assert.deepEqual(active.newAnnouncements, [
		'[[萌娘百科:公告/关于调整萌娘百科官方群组验证方式的公告(2026.11.20)#|关于调整萌娘百科官方群组验证方式的公告]]',
	]);

	const afterExpiry = Date.parse('2026-11-26T16:01:23Z'); // 2026-11-27 00:01:23 CST
	const expired = collectAnnouncements(titles, custom, afterExpiry);
	assert.deepEqual(expired.pinnedAnnouncements, [
		'[[萌娘百科:公告/【置顶】重要公告(2026.11.20)#|自定义置顶标题]]',
	]);
	assert.deepEqual(expired.newAnnouncements, []);

	const rendered = renderAllnoticeBot({
		...active,
		newNotices: [],
		discussing: [],
		voting: [],
		voted: [],
		passedRecently: [],
		failedRecently: [],
	}, custom);
	assert.ok(rendered.includes('<div><span>前导</span><span id="topNotice-pinnedAnnouncement">置顶公告：[[萌娘百科:公告/【置顶】重要公告(2026.11.20)#|自定义置顶标题]]</span> {{!}} <span id="topNotice-newAnnouncement">7日内新公告：[[萌娘百科:公告/关于调整萌娘百科官方群组验证方式的公告(2026.11.20)#|关于调整萌娘百科官方群组验证方式的公告]]</span><span>尾注</span></div>'));
});

test('collectAdminNotices tracks nested reply timestamps and ignores invalid notices', () => {
	const threads: DiscussionToolsItem[] = [
		{
			type: 'heading',
			headingLevel: 2,
			id: 'h-关于近期技术性更新的通告(2026.09.23)-20260923011200',
			html: '<span id="x"></span>关于近期技术性更新的通告(2026.09.23)',
			replies: [
				{
					timestamp: '2026-09-23T01:12:00Z',
					replies: [
						{ timestamp: '2026-11-17T08:41:00Z' },
					],
				},
			],
		},
		{
			type: 'heading',
			headingLevel: 2,
			id: 'h-【失效】关于启用新版上传界面的通告(2026.11.12)-20261112082300',
			html: '【失效】关于启用新版上传界面的通告(2026.11.12)',
			replies: [{ timestamp: '2026-11-12T08:23:00Z' }],
		},
		{
			type: 'heading',
			headingLevel: 2,
			id: 'h-关于解散萌百Acacia游戏编辑组的通告(2026.11.19)-20261119085900',
			html: '关于解散萌百Acacia游戏编辑组的通告(2026.11.19)',
			replies: [{ timestamp: '2026-11-19T08:59:00Z' }],
		},
	];

	const activeAtNov21 = collectAdminNotices(threads, Date.parse('2026-11-21T19:40:16Z'));
	assert.deepEqual(activeAtNov21, [
		'[[萌娘百科:管理员通告版#h-关于近期技术性更新的通告(2026.09.23)-20260923011200|关于近期技术性更新的通告]]',
		'[[萌娘百科:管理员通告版#h-关于解散萌百Acacia游戏编辑组的通告(2026.11.19)-20261119085900|关于解散萌百Acacia游戏编辑组的通告]]',
	]);

	const activeAtNov24 = collectAdminNotices(threads, Date.parse('2026-11-24T08:50:16Z'));
	assert.deepEqual(activeAtNov24, [
		'[[萌娘百科:管理员通告版#h-关于解散萌百Acacia游戏编辑组的通告(2026.11.19)-20261119085900|关于解散萌百Acacia游戏编辑组的通告]]',
	]);
});

test('proposals transition across discussing, voting, voted, passedRecently (7d), and failedRecently (3d)', () => {
	const voteStartSec = Math.floor(Date.parse('2026-06-10T08:32:22Z') / 1000);
	const pages = [
		{
			title: '萌娘百科 talk:提案/讨论中提案/关于新编辑组指引的第二修正案',
			content: '== 讨论区 ==\n<!-- {{subst:投票|days=7}} -->',
		},
		{
			title: '萌娘百科 talk:提案/讨论中提案/关于作品角色条目萌战内容编辑指引的提案',
			content: `== 投票区 ==\n{{投票/safety|days=7|REVISIONUSER=Nuoyfangzou|UTCStartTime=${voteStartSec}}}`,
		},
	];

	const duringVote = classifyDiscussingProposals(pages, Date.parse('2026-06-16T04:01:07Z'));
	assert.deepEqual(duringVote, {
		discussing: ['[[萌娘百科 talk:提案/讨论中提案/关于新编辑组指引的第二修正案#|关于新编辑组指引的第二修正案]]'],
		voting: ['[[萌娘百科 talk:提案/讨论中提案/关于作品角色条目萌战内容编辑指引的提案#|关于作品角色条目萌战内容编辑指引的提案]]'],
		voted: [],
	});

	const afterVote = classifyDiscussingProposals(pages, Date.parse('2026-06-17T08:40:19Z'));
	assert.deepEqual(afterVote, {
		discussing: ['[[萌娘百科 talk:提案/讨论中提案/关于新编辑组指引的第二修正案#|关于新编辑组指引的第二修正案]]'],
		voting: [],
		voted: ['[[萌娘百科 talk:提案/讨论中提案/关于作品角色条目萌战内容编辑指引的提案|关于作品角色条目萌战内容编辑指引的提案]]'],
	});

	const passed = collectRecentArchiveProposals(
		['萌娘百科 talk:提案/已通过提案/关于作品角色条目萌战内容编辑指引的提案(2026.06.17)'],
		PROPOSAL_PASSED_PREFIX,
		PASSED_PROPOSAL_WINDOW_DAYS,
		Date.parse('2026-06-17T20:40:10Z'),
	);
	assert.deepEqual(passed, [
		'[[萌娘百科 talk:提案/已通过提案/关于作品角色条目萌战内容编辑指引的提案(2026.06.17)|关于作品角色条目萌战内容编辑指引的提案]]',
	]);
	assert.deepEqual(
		collectRecentArchiveProposals(
			['萌娘百科 talk:提案/已通过提案/关于作品角色条目萌战内容编辑指引的提案(2026.06.17)'],
			PROPOSAL_PASSED_PREFIX,
			PASSED_PROPOSAL_WINDOW_DAYS,
			Date.parse('2026-06-23T16:01:08Z'),
		),
		[],
	);

	const failedActive = collectRecentArchiveProposals(
		['萌娘百科 talk:提案/未通过提案/关于新编辑组指引的第二修正案(2026.07.16)'],
		PROPOSAL_FAILED_PREFIX,
		FAILED_PROPOSAL_WINDOW_DAYS,
		Date.parse('2026-07-16T07:20:12Z'),
	);
	assert.deepEqual(failedActive, [
		'[[萌娘百科 talk:提案/未通过提案/关于新编辑组指引的第二修正案(2026.07.16)|关于新编辑组指引的第二修正案]]',
	]);
	assert.deepEqual(
		collectRecentArchiveProposals(
			['萌娘百科 talk:提案/未通过提案/关于新编辑组指引的第二修正案(2026.07.16)'],
			PROPOSAL_FAILED_PREFIX,
			FAILED_PROPOSAL_WINDOW_DAYS,
			Date.parse('2026-07-18T16:01:44Z'),
		),
		[],
	);
});

test('classifyRightsApplications mirrors historical 权限变更 states including MarkAsResolved and Saved', () => {
	const saoStartSec = 1785123105; // 2026-07-27T03:31:45Z -> ends 2026-08-03T03:31:45Z
	const wikitext = [
		'== 机器用户申请 - User:W17 ==\n申请者：{{user|W07}}',
		'== 技术编辑员申请 - User:Someone ==\n申请用户组：技术编辑员',
		'== 弹劾管理员用户:没有羽翼的格雷塔 ==\n=== 联署区 ===',
		'== 界面管理员申请 - User:没有羽翼的格雷塔 ==\n=== 投票区 ===\n<!-- 保留这条注释：维护人员使用{{subst:投票|days=7}}在替换此注释以开始投票。-->\n{{MarkAsResolved|time=20261118|status=a|archive-offset=3}}',
		`== 管理员申请 - User:SaoMikoto ==\n=== 投票区 ===\n{{投票/safety|days=7|REVISIONUSER=SaoMikoto|UTCStartTime=${saoStartSec}}}`,
		'== 界面管理员申请 - User:Leranjun ==\n{{Saved|link=archive|title=x}}',
		'== 界面管理员复职申请 - User:Legacy ==\n=== 讨论区 ===',
		'== 管理员申请 - U:AliasUser ==\n=== 讨论区 ===',
		'== 管理员申请 - User:TestUser ==\n=== 讨论区 ===\n<!-- {{subst:投票|days=7}} -->',
	].join('\n');

	const parseSections = [
		{ level: '2', linkAnchor: '机器用户申请_-_User:W17' },
		{ level: '2', linkAnchor: '技术编辑员申请_-_User:Someone' },
		{ level: '2', linkAnchor: '弹劾管理员用户:没有羽翼的格雷塔' },
		{ level: '2', linkAnchor: '界面管理员申请_-_User:没有羽翼的格雷塔' },
		{ level: '2', linkAnchor: '管理员申请_-_User:SaoMikoto' },
		{ level: '2', linkAnchor: '界面管理员申请_-_User:Leranjun' },
		{ level: '2', linkAnchor: '界面管理员复职申请_-_User:Legacy' },
		{ level: '2', linkAnchor: '管理员申请_-_U:AliasUser' },
		{ level: '2', linkAnchor: '管理员申请_-_User:TestUser' },
	];

	const duringSaoVote = classifyRightsApplications(wikitext, Date.parse('2026-07-28T00:00:00Z'), parseSections);
	assert.deepEqual(duringSaoVote, {
		discussing: ['[[萌娘百科_talk:讨论版/权限变更#管理员申请_-_User:TestUser|TestUser的管理员申请]]'],
		voting: ['[[萌娘百科_talk:讨论版/权限变更#管理员申请_-_User:SaoMikoto|SaoMikoto的管理员申请]]'],
		voted: ['[[萌娘百科_talk:讨论版/权限变更#界面管理员申请_-_User:没有羽翼的格雷塔|没有羽翼的格雷塔的界面管理员申请]]'],
	});

	const afterSaoVote = classifyRightsApplications(wikitext, Date.parse('2026-08-03T03:40:13Z'), parseSections);
	assert.deepEqual(afterSaoVote.voting, []);
	assert.deepEqual(afterSaoVote.voted, [
		'[[萌娘百科_talk:讨论版/权限变更#界面管理员申请_-_User:没有羽翼的格雷塔|没有羽翼的格雷塔的界面管理员申请]]',
		'[[萌娘百科_talk:讨论版/权限变更#管理员申请_-_User:SaoMikoto|SaoMikoto的管理员申请]]',
	]);
});

test('renderAllnoticeBot matches historical MediaWiki:Allnotice/bot format exactly', () => {
	const actual = renderAllnoticeBot({
		pinnedAnnouncements: [],
		newAnnouncements: ['[[萌娘百科:公告/关于调整萌娘百科官方群组验证方式的公告(2026.11.20)#|关于调整萌娘百科官方群组验证方式的公告]]'],
		newNotices: [
			'[[萌娘百科:管理员通告版#h-关于近期技术性更新的通告(2026.09.23)-20260923011200|关于近期技术性更新的通告]]',
			'[[萌娘百科:管理员通告版#h-关于解散萌百Acacia游戏编辑组的通告(2026.11.19)-20261119085900|关于解散萌百Acacia游戏编辑组的通告]]',
		],
		discussing: [],
		voting: [],
		voted: ['[[萌娘百科_talk:讨论版/权限变更#界面管理员申请_-_User:没有羽翼的格雷塔|没有羽翼的格雷塔的界面管理员申请]]'],
		passedRecently: [],
		failedRecently: [],
	});

	const expectedRev8768113 = '<!--\n\n    机器人自动维护，请勿修改！！！\n\n--><div><span id="topNotice-newAnnouncement">7日内新公告：[[萌娘百科:公告/关于调整萌娘百科官方群组验证方式的公告(2026.11.20)#|关于调整萌娘百科官方群组验证方式的公告]]</span></div><div><span id="topNotice-newNotice">7日内新通告：[[萌娘百科:管理员通告版#h-关于近期技术性更新的通告(2026.09.23)-20260923011200|关于近期技术性更新的通告]] {{!}} [[萌娘百科:管理员通告版#h-关于解散萌百Acacia游戏编辑组的通告(2026.11.19)-20261119085900|关于解散萌百Acacia游戏编辑组的通告]]</span></div><div id="topNotice" class="scrollDiv"><div id="topNotice-discussing"></div><div id="topNotice-voting"></div><div id="topNotice-voted">[[萌娘百科_talk:讨论版/权限变更#界面管理员申请_-_User:没有羽翼的格雷塔|没有羽翼的格雷塔的界面管理员申请]]投票已结束，点击查看结果！</div><div id="topNotice-passedRecently"></div><div id="topNotice-failedRecently"></div></div><!--\n\n    机器人自动维护，请勿修改！！！\n\n-->';
	assert.equal(actual, expectedRev8768113);
	assert.equal(renderAllnoticeForSkin('vector2022', {
		pinnedAnnouncements: [],
		newAnnouncements: ['[[萌娘百科:公告/关于调整萌娘百科官方群组验证方式的公告(2026.11.20)#|关于调整萌娘百科官方群组验证方式的公告]]'],
		newNotices: [
			'[[萌娘百科:管理员通告版#h-关于近期技术性更新的通告(2026.09.23)-20260923011200|关于近期技术性更新的通告]]',
			'[[萌娘百科:管理员通告版#h-关于解散萌百Acacia游戏编辑组的通告(2026.11.19)-20261119085900|关于解散萌百Acacia游戏编辑组的通告]]',
		],
		discussing: [],
		voting: [],
		voted: ['[[萌娘百科_talk:讨论版/权限变更#界面管理员申请_-_User:没有羽翼的格雷塔|没有羽翼的格雷塔的界面管理员申请]]'],
		passedRecently: [],
		failedRecently: [],
	}), expectedRev8768113);
});

test('skin parameter defaults to moeskin, supports vector2022, and rejects flags like --dry-run', () => {
	assert.equal(resolveAnnounceSkin([], undefined), 'moeskin');
	assert.equal(resolveAnnounceSkin(['moeskin'], undefined), 'moeskin');
	assert.equal(resolveAnnounceSkin(['vector2022'], undefined), 'vector2022');
	assert.equal(resolveAnnounceSkin(['--skin', 'vector2022'], undefined), 'vector2022');
	assert.equal(resolveAnnounceSkin(['--skin=moeskin'], undefined), 'moeskin');
	assert.equal(resolveAnnounceSkin([], 'vector2022'), 'vector2022');
	assert.equal(normalizeAnnounceSkin('moeskin'), 'moeskin');
	assert.equal(getAllnoticeTargetTitle('vector2022'), ALLNOTICE_BOT_TITLE);
	assert.equal(getAllnoticeTargetTitle('moeskin'), MOESKIN_ALLNOTICE_TITLE);
	assert.equal(getEditSummaryForSkin('vector2022'), '维护公告、提案和申请通告（备用）');
	assert.equal(getEditSummaryForSkin('moeskin'), '维护公告、提案和申请通告（测试）');
	assert.equal(getReportTitleForSkin('vector2022'), 'Vector2022公告备用部署报告');
	assert.equal(getReportTitleForSkin('moeskin'), 'Moeskin公告测试部署报告');
	assert.throws(() => resolveAnnounceSkin(['--dry-run'], undefined), /不支持的参数/);
	assert.throws(() => normalizeAnnounceSkin('monobook'), /不支持的 skin 参数/);
});

test('renderMoeskinAllnotice preserves announcements, human edits, manual entries, comments, and routes passed/failed to voted', () => {
	const currentContent = `<div id="topNotice-pinnedAnnouncement"><h2>公告</h2><ul>
<li>[[萌娘百科:公告/旧公告(2026.09.14)|旧公告]]</li>
<li>[[萌娘百科:公告/保留自定义公告(2026.12.20)#mw-page-base|人为改过的公告标题]]</li>
<li>[[萌娘百科:管理员通告版#h-已过期通告-20261201000000|已过期通告]]</li>
<li>[[萌娘百科:管理员通告版#h-有效通告-20261220000000|人为微调过的通告名称]]</li>
</ul></div>
<div id="topNotice">
<div id="topNotice-discussing"><h2>讨论中事项</h2><ul>
<li>[[萌娘百科 talk:提案/讨论中提案/改名提案|人为改过的提案名]]</li>
<li>[[萌娘百科 talk:提案/讨论中提案/已失效提案|即将移除的提案]]</li>
<li>[[萌娘百科_talk:讨论版/权限变更#弹劾管理员用户:示例|对管理员示例的弹劾]]</li>
</ul></div>
<!--<div id="topNotice-voting"><h2>投票中事项</h2><ul>
<li>[[萌娘百科_talk:讨论版/权限变更#管理员申请_-_User:Old|Old的管理员申请]]</li>
</ul></div>
<div id="topNotice-voted"><h2>已结束投票</h2><ul>
<li>[[萌娘百科_talk:提案/已通过提案/旧提案(2026.05.18)|旧提案]]</li>
</ul></div>-->
<hr></div> __NOTOC__`;

	const custom = parseCustomConfig(JSON.stringify({
		linkDisplayText: {
			'萌娘百科:公告/新公告(2026.12.22)': '自定义新公告显示',
		},
	}));

	const next = renderMoeskinAllnotice({
		pinnedAnnouncements: [],
		newAnnouncements: [
			'[[萌娘百科:公告/保留自定义公告(2026.12.20)#|保留自定义公告]]',
			'[[萌娘百科:公告/新公告(2026.12.22)#|新公告]]',
		],
		newNotices: [
			'[[萌娘百科:管理员通告版#h-有效通告-20261220000000|有效通告]]',
			'[[萌娘百科:管理员通告版#h-新通告-20261222000000|新通告]]',
		],
		discussing: [],
		voting: ['[[萌娘百科 talk:提案/讨论中提案/改名提案#|改名提案]]'],
		voted: [],
		passedRecently: ['[[萌娘百科 talk:提案/已通过提案/已过提案(2026.12.21)|已过提案]]'],
		failedRecently: ['[[萌娘百科 talk:提案/未通过提案/未过提案(2026.12.21)|未过提案]]'],
	}, custom, currentContent);

	assert.equal(next, `<div id="topNotice-pinnedAnnouncement"><h2>公告</h2><ul>
<li>[[萌娘百科:公告/旧公告(2026.09.14)|旧公告]]</li>
<li>[[萌娘百科:公告/保留自定义公告(2026.12.20)#mw-page-base|人为改过的公告标题]]</li>
<li>[[萌娘百科:公告/新公告(2026.12.22)|自定义新公告显示]]</li>
<li>[[萌娘百科:管理员通告版#h-有效通告-20261220000000|人为微调过的通告名称]]</li>
<li>[[萌娘百科:管理员通告版#h-新通告-20261222000000|新通告]]</li>
</ul></div>
<div id="topNotice">
<div id="topNotice-discussing"><h2>讨论中事项</h2><ul>
<li>[[萌娘百科_talk:讨论版/权限变更#弹劾管理员用户:示例|对管理员示例的弹劾]]</li>
</ul></div>
<div id="topNotice-voting"><h2>投票中事项</h2><ul>
<li>[[萌娘百科 talk:提案/讨论中提案/改名提案|人为改过的提案名]]</li>
</ul></div>
<div id="topNotice-voted"><h2>已结束投票</h2><ul>
<li>[[萌娘百科 talk:提案/已通过提案/已过提案(2026.12.21)|已过提案]]</li>
<li>[[萌娘百科 talk:提案/未通过提案/未过提案(2026.12.21)|未过提案]]</li>
</ul></div>
<hr></div> __NOTOC__`);

	// Empty groups preserve existing HTML comment blocks untouched when all groups inside remain empty.
	const withEmptyComments = renderMoeskinAllnotice({
		pinnedAnnouncements: [],
		newAnnouncements: [],
		newNotices: [],
		discussing: [],
		voting: [],
		voted: [],
		passedRecently: [],
		failedRecently: [],
	}, {}, currentContent);

	assert.ok(withEmptyComments.includes('<!--<div id="topNotice-voting"><h2>投票中事项</h2><ul>\n<li>[[萌娘百科_talk:讨论版/权限变更#管理员申请_-_User:Old|Old的管理员申请]]</li>\n</ul></div>\n<div id="topNotice-voted"><h2>已结束投票</h2><ul>\n<li>[[萌娘百科_talk:提案/已通过提案/旧提案(2026.05.18)|旧提案]]</li>\n</ul></div>-->'));
	assert.ok(withEmptyComments.includes('<div id="topNotice-discussing"><h2>讨论中事项</h2><ul>\n<li>[[萌娘百科_talk:讨论版/权限变更#弹劾管理员用户:示例|对管理员示例的弹劾]]</li>\n</ul></div>'));
});

test('fail-closed checks reject malformed custom.json, unexpected moeskin HTML, and degraded API payloads', async () => {
	assert.throws(() => parseCustomConfig('{bad json'), /custom\.json/);
	assert.throws(() => parseCustomConfig('["not-an-object"]'), /custom\.json/);

	assert.throws(() => renderMoeskinAllnotice({
		pinnedAnnouncements: [],
		newAnnouncements: [],
		newNotices: [],
		discussing: [],
		voting: [],
		voted: [],
		passedRecently: [],
		failedRecently: [],
	}, {}, '<div>unrecognized manual layout</div>'), /Moeskin-allnotice/);

	const customAttrsContent = `<!-- header -->
<div class="box" id='topNotice-pinnedAnnouncement'><h2>公告</h2><ul>
<li>[[萌娘百科:公告/旧公告(2026.09.14)|旧公告]]</li>
<!-- inner-ul-comment -->
</ul></div><!-- between -->
<div class="wrap" id='topNotice'><!-- notice-prefix -->
<div id="topNotice-discussing"><h2>讨论中事项</h2><ul>
<li>[[萌娘百科_talk:讨论版/权限变更#%E7%AE%A1%E7%90%86%E5%91%98%E7%94%B3%E8%AF%B7_-_User%3ADup_2|Dup第二轮]]</li>
</ul></div>
<hr /></div> __NOTOC__[[Category:公告]]`;

	const preserved = renderMoeskinAllnotice({
		pinnedAnnouncements: [],
		newAnnouncements: [],
		newNotices: [],
		discussing: [],
		voting: [],
		voted: [],
		passedRecently: [],
		failedRecently: [],
	}, {}, customAttrsContent);

	assert.ok(preserved.startsWith('<!-- header -->\n<div class="box" id=\'topNotice-pinnedAnnouncement\'>'));
	assert.ok(preserved.includes('<!-- inner-ul-comment -->'));
	assert.ok(preserved.includes('<!-- between -->'));
	assert.ok(preserved.includes('<!-- notice-prefix -->'));
	assert.ok(preserved.endsWith('<hr /></div> __NOTOC__[[Category:公告]]'));
	// Percent-encoded duplicate section anchor was recognized as bot-tracked and removed once no longer active.
	assert.ok(!preserved.includes('Dup_2'));

	function createMockApi(overrides: Partial<{
		warnings: unknown;
		missingTarget: boolean;
		missingRights: boolean;
		badAllpages: boolean;
		badThreads: boolean;
		badSections: boolean;
		splitRevisionsByContinue: boolean;
	}> = {}): MediaWikiApi {
		return {
			post: (params: Record<string, unknown>) => {
				const extra = overrides.warnings ? { warnings: overrides.warnings } : {};
				if (params.action === 'discussiontoolspageinfo') {
					return Promise.resolve({
						data: overrides.badThreads
							? { ...extra, discussiontoolspageinfo: {} }
							: { ...extra, discussiontoolspageinfo: { threaditemshtml: [] } },
					});
				}
				if (params.action === 'parse') {
					return Promise.resolve({
						data: overrides.badSections
							? { ...extra, parse: {} }
							: { ...extra, parse: { sections: [] } },
					});
				}
				if (params.list === 'allpages') {
					return Promise.resolve({
						data: overrides.badAllpages
							? { ...extra, query: {} }
							: { ...extra, query: { allpages: [] } },
					});
				}
				const titles = Array.isArray(params.titles) ? params.titles as string[] : [];
				if (overrides.splitRevisionsByContinue) {
					const isSecondChunk = params.rvcontinue === 'next-rev';
					const pages = titles.map((rawTitle) => {
						const title = rawTitle.replaceAll('_', ' ');
						if (title === ALLNOTICE_CUSTOM_TITLE) {
							return { title, missing: true };
						}
						if (!isSecondChunk && title === RIGHTS_BOARD_TITLE.replaceAll('_', ' ')) {
							return { title };
						}
						if (isSecondChunk && title === MOESKIN_ALLNOTICE_TITLE) {
							return { title };
						}
						return {
							title,
							revisions: [{ revid: title === MOESKIN_ALLNOTICE_TITLE ? 200 : 300, slots: { main: { content: '' } } }],
						};
					});
					return Promise.resolve({
						data: {
							...extra,
							...isSecondChunk ? {} : { 'continue': { rvcontinue: 'next-rev', 'continue': '||' } },
							query: { pages },
						},
					});
				}
				const pages = titles.map((rawTitle) => {
					const title = rawTitle.replaceAll('_', ' ');
					if (title === MOESKIN_ALLNOTICE_TITLE && overrides.missingTarget) {
						return { title, missing: true };
					}
					if (title === RIGHTS_BOARD_TITLE.replaceAll('_', ' ') && overrides.missingRights) {
						return { title, missing: true };
					}
					if (title === ALLNOTICE_CUSTOM_TITLE) {
						return { title, missing: true };
					}
					return {
						title,
						revisions: [{ revid: 100, slots: { main: { content: '' } } }],
					};
				});
				return Promise.resolve({ data: { ...extra, query: { pages } } });
			},
		} as unknown as MediaWikiApi;
	}

	await assert.doesNotReject(() => buildAllnoticeBotContent(createMockApi({ warnings: { main: 'benign deprecation warning' } }), 'moeskin'));
	const continuedResult = await buildAllnoticeBotContent(createMockApi({ splitRevisionsByContinue: true }), 'moeskin');
	assert.equal(continuedResult.currentRevId, 200);
	await assert.rejects(() => buildAllnoticeBotContent(createMockApi({ warnings: { result: 'This result was truncated' } }), 'moeskin'), /截断/);
	await assert.rejects(() => buildAllnoticeBotContent(createMockApi({ missingTarget: true }), 'moeskin'), /baserevid/);
	await assert.rejects(() => buildAllnoticeBotContent(createMockApi({ missingRights: true }), 'moeskin'), /权限变更/);
	await assert.rejects(() => buildAllnoticeBotContent(createMockApi({ badAllpages: true }), 'moeskin'), /allpages/);
	await assert.rejects(() => buildAllnoticeBotContent(createMockApi({ badThreads: true }), 'moeskin'), /threaditemshtml/);
	await assert.rejects(() => buildAllnoticeBotContent(createMockApi({ badSections: true }), 'moeskin'), /parse\.sections/);
});

test('handles multi-round votes, entity/wikilink edge cases, and template-shifted parse sections', () => {
	const endedStart = Math.floor(Date.parse('2026-06-01T00:00:00Z') / 1000);
	const activeStart = Math.floor(Date.parse('2026-06-15T00:00:00Z') / 1000);
	const multiRound = classifyDiscussingProposals([{
		title: '萌娘百科 talk:提案/讨论中提案/重开投票提案',
		content: [
			`{{投票/safety|days=7|UTCStartTime=${endedStart}}}`,
			`{{投票/safety|days=7|UTCStartTime=${activeStart}}}`,
		].join('\n'),
	}], Date.parse('2026-06-16T00:00:00Z'));
	assert.deepEqual(multiRound.voting, ['[[萌娘百科 talk:提案/讨论中提案/重开投票提案#|重开投票提案]]']);
	assert.deepEqual(multiRound.voted, []);

	const notices = collectAdminNotices([{
		type: 'heading',
		headingLevel: 2,
		id: 'h-含[方括号]|与&#x99999999;通告(2026.12.20)-20261220010000',
		html: '含&amp;lt;标签&amp;gt;&#x99999999;与[1]的通告(2026.12.20)',
		replies: [{ timestamp: '2026-12-20T01:00:00Z' }],
	}], Date.parse('2026-12-21T00:00:00Z'));
	assert.deepEqual(notices, [
		'[[萌娘百科:管理员通告版#h-含%5B方括号%5D%7C与&#x99999999;通告(2026.12.20)-20261220010000|含&lt;标签&gt;\uFFFD与[1]的通告]]',
	]);

	// parseSections contains an extra level-2 heading from a transcluded template before actual sections.
	const rights = classifyRightsApplications([
		'== 管理员申请 - User:DupUser ==\n=== 讨论区 ===',
		`== 管理员申请 - User:DupUser ==\n=== 投票区 ===\n{{投票/safety|days=7|UTCStartTime=${activeStart}}}`,
	].join('\n'), Date.parse('2026-06-16T00:00:00Z'), [
		{ level: '2', line: '页顶模板展开的二级标题', linkAnchor: '页顶模板展开的二级标题' },
		{ level: '2', line: '管理员申请 - User:DupUser', linkAnchor: '管理员申请_-_User:DupUser' },
		{ level: '2', line: '管理员申请 - User:DupUser', linkAnchor: '管理员申请_-_User:DupUser_2' },
	]);
	assert.deepEqual(rights.discussing, ['[[萌娘百科_talk:讨论版/权限变更#管理员申请_-_User:DupUser|DupUser的管理员申请]]']);
	assert.deepEqual(rights.voting, ['[[萌娘百科_talk:讨论版/权限变更#管理员申请_-_User:DupUser_2|DupUser的管理员申请]]']);
});

test('parseMoeskinContent skips commented-out legacy outer containers and formatAllnoticeReport summarizes section diffs with oldid', () => {
	const commentedOuterContent = `<!--<div id="topNotice-pinnedAnnouncement"><h2>旧公告</h2><ul>
<li>[[萌娘百科:公告/很久以前的公告(2024.01.01)|旧]]</li>
</ul></div>
<div id="topNotice"></div>-->
<div id="topNotice-pinnedAnnouncement"><h2>公告</h2><ul>
<li>[[萌娘百科:公告/保留公告(2026.12.01)|保留公告]]</li>
</ul></div>
<div id="topNotice">
<div id="topNotice-voting"><h2>投票中事项</h2><ul>
<li>[[萌娘百科 talk:提案/讨论中提案/A|A]]</li>
<li>[[萌娘百科 talk:提案/讨论中提案/B|B]]</li>
</ul></div>
<hr></div> __NOTOC__`;

	const nextMoeskin = renderMoeskinAllnotice({
		pinnedAnnouncements: [],
		newAnnouncements: [],
		newNotices: ['[[萌娘百科:管理员通告版#h-新通告(2026.12.22)-20261222010000|新通告]]'],
		discussing: [],
		voting: [],
		voted: [],
		passedRecently: [],
		failedRecently: [],
	}, {}, commentedOuterContent);

	assert.ok(nextMoeskin.includes('<h2>旧公告</h2>'));
	assert.ok(nextMoeskin.includes('<li>[[萌娘百科:公告/保留公告(2026.12.01)|保留公告]]</li>'));
	assert.ok(nextMoeskin.includes('<li>[[萌娘百科:管理员通告版#h-新通告(2026.12.22)-20261222010000|新通告]]</li>'));

	const report = formatAllnoticeReport({
		skin: 'moeskin',
		targetTitle: MOESKIN_ALLNOTICE_TITLE,
		beforeContent: commentedOuterContent,
		afterContent: nextMoeskin,
		changed: true,
		revId: 8825000,
		oldRevId: 8824150,
	}).join('\n');

	assert.ok(report.includes('## Moeskin公告测试部署报告'));
	assert.ok(report.includes('- 公告：1\n- 7日内新通告：1（+1）\n- 讨论中事项：0\n- 投票中事项：0（-2）\n- 已结束投票：0'));
	assert.ok(report.includes('#### 7日内新通告\n- 新增：新通告'));
	assert.ok(report.includes('#### 投票中事项\n- 移除：A\n- 移除：B'));
	assert.ok(report.includes('[oldid=8825000](<https://mzh.moegirl.org.cn/index.php?oldid=8825000>) · [diff](<https://mzh.moegirl.org.cn/index.php?diff=8825000&oldid=8824150>)'));
});

test('CST dates and vote intervals include their start, never the future', () => {
	const start = Date.parse('2026-12-23T16:00:00Z'); // 12/24 midnight in China
	const titles = ['萌娘百科:公告/普通公告(2026.12.24)', '萌娘百科:公告/【置顶】公告(2026.12.24)'];
	assert.deepEqual(collectAnnouncements(titles, {}, start - 1), { pinnedAnnouncements: [], newAnnouncements: [] });
	assert.equal(collectAnnouncements(titles, {}, start).newAnnouncements.length, 1);
	assert.equal(collectAnnouncements(titles, {}, start).pinnedAnnouncements.length, 1);
	assert.equal(collectAnnouncements(['萌娘百科:公告/【置顶】无日期'], {}, start - 1).pinnedAnnouncements.length, 1);
	for (const [prefix, days] of [ [PROPOSAL_PASSED_PREFIX, 7], [PROPOSAL_FAILED_PREFIX, 3] ] as const) {
		const archive = [`${prefix}示例(2026.12.24)`];
		assert.deepEqual(collectRecentArchiveProposals(archive, prefix, days, start - 1), []);
		assert.equal(collectRecentArchiveProposals(archive, prefix, days, start).length, 1);
		assert.deepEqual(collectRecentArchiveProposals(archive, prefix, days, start + days * 86_400_000), []);
	}
	const future = `{{投票/safety|days=1|UTCStartTime=${start / 1_000}}}`;
	const title = '萌娘百科 talk:提案/讨论中提案/投票';
	const round = [{ title, content: future }];
	assert.equal(classifyDiscussingProposals(round, start - 1).discussing.length, 1);
	assert.equal(classifyDiscussingProposals(round, start).voting.length, 1);
	assert.equal(classifyDiscussingProposals(round, start + 86_400_000).voted.length, 1);
	const ended = `{{投票/safety|days=1|UTCStartTime=${start / 1_000 - 172_800}}}`;
	assert.equal(classifyDiscussingProposals([{ title, content: ended + future }], start - 1).voted.length, 1);

	const thread = { type: 'heading', headingLevel: 2, id: 'h-测试', html: '测试' };
	const nextReply = { timestamp: new Date(start).toISOString() };
	assert.deepEqual(collectAdminNotices([{ ...thread, replies: [nextReply] }], start - 1), []);
	assert.equal(collectAdminNotices([{ ...thread, replies: [nextReply, { timestamp: new Date(start - 5).toISOString() }] }], start - 1).length, 1);
});

test('MoeSkin preserves manual group notes on expiry or aborts on unknown list content', () => {
	const items = { pinnedAnnouncements: [], newAnnouncements: [], newNotices: [], discussing: [], voting: [], voted: [], passedRecently: [], failedRecently: [] };
	const shell = (group: string) => '<div id="topNotice-pinnedAnnouncement"><h2>公告</h2><ul></ul></div>'
		+ `<div id="topNotice"><div id="topNotice-discussing"><h2>讨论中事项</h2>${group}</div><hr></div>`;
	const expired = '<li>[[萌娘百科 talk:提案/讨论中提案/旧提案|旧提案]]</li>';
	for (const [group, note] of [
		[`<p>人工说明</p><ul>${expired}</ul>`, '<p>人工说明</p>'],
		[`<ul>${expired}<!--编者注--></ul>`, '<!--编者注-->'],
	]) {
		const next = renderAllnoticeForSkin('moeskin', items, {}, shell(group));
		assert.ok(next.includes(note));
		assert.ok(!next.includes(expired));
		assert.equal(renderAllnoticeForSkin('moeskin', items, {}, next), next);
	}
	for (const unknown of ['<p>无列表</p>', '<ul><p>说明</p></ul>', `<ul>${expired}说明</ul>`]) {
		assert.throws(() => renderAllnoticeForSkin('moeskin', items, {}, shell(unknown)), /topNotice-discussing.*中止/);
	}
});

test('MoeSkin distinguishes partial activation of commented groups from standalone notes and duplicate active groups', () => {
	const items = { pinnedAnnouncements: [], newAnnouncements: [], newNotices: [], discussing: [], voting: ['[[萌娘百科 talk:提案/讨论中提案/新提案|新提案]]'], voted: [], passedRecently: [], failedRecently: [] };
	const discussing = '<div id="topNotice-discussing"><h2>讨论中事项</h2><ul></ul></div>';
	const voting = '<div id="topNotice-voting"><h2>投票中事项</h2><ul></ul></div>';
	const voted = '<div id="topNotice-voted"><h2>已结束投票</h2><ul></ul></div>';
	const note = '<!--独立编者注-->';
	const shell = (body: string) => '<div id="topNotice-pinnedAnnouncement"><h2>公告</h2><ul></ul></div>'
		+ `\n<div id="topNotice">\n${body}\n<hr></div>`;
	const next = renderAllnoticeForSkin('moeskin', items, {}, shell(`${discussing}\n${note}\n<!--${voting}\n${voted}-->`));
	assert.ok(next.includes('<div id="topNotice-voting"><h2>投票中事项</h2><ul>\n<li>[[萌娘百科 talk:提案/讨论中提案/新提案|新提案]]</li>\n</ul></div>'));
	assert.ok(next.includes(`<!--${voted}-->`));
	assert.equal(next.split(note).length, 2);
	assert.equal(renderAllnoticeForSkin('moeskin', items, {}, next), next);
	assert.throws(() => renderAllnoticeForSkin('moeskin', items, {}, shell(`${discussing}\n${discussing}`)), /topNotice-discussing.*中止/);
});
