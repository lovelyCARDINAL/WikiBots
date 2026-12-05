# MoegirlPedia Workflow Schedule (CST)

## Scheduled

| Time | Frequency / Day | Job | Config |
| --- | --- | --- | --- |
| 00:35 | Daily | [purge](./purge.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 00:35 | Daily | [homepage-image-protection](./homepage-image-protection.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 00:35 | Daily | [category-redirect-fix](./category-redirect-fix.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 01:35 | Daily | [invisible-character-cm](./invisible-character.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 01:35 | Daily | [watch](./watch.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 01:35 | Daily | [delete-draft](./delete-draft.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 02:35 | Daily (3x) | [file-info](./file-info.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 02:35 | Daily (3x) | [nulledit-in-category](./nulledit-in-category.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [delete-userpage](./delete-userpage.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [delete-redirect](./delete-redirect.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [invisible-character-zh](./invisible-character.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 04:50 | Daily | [sandbox-clean](./sandbox-clean.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 04:50 | Daily | [delete-broken-redirect](./delete-broken-redirect.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 04:50 | Daily | [activity-maintainer](./activity-maintainer.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 05:55 | Mon | [report-most-transcluded-pages](./report-most-transcluded-pages.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Mon | [report-bad-file-name](./report-bad-file-name.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Tue | [report-short-pages](./report-short-pages.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Tue | [report-broken-file-links](./report-broken-file-links.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Wed | [report-need-improve](./report-need-improve.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Wed | [report-need-improve-welcome](./report-need-improve-welcome.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Thu | [activity-group-leader](./activity-group-leader.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Thu | [anchor-fix-archive](./anchor-fix-archive.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Sun | [language-conversion](./language-conversion.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 06:55 | - | log-archive | - |
| 06:55 | - | talk-archive | - |
| 08:35 | 10th, 25th | [interface-messages-sync](./interface-messages-sync.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 09:35 | Daily | [song-counter](./song-counter.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 09:35 | Daily | [url-unquote](./url-unquote.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 10:35 | Daily (4x) | [delete-userpage](./delete-userpage.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 10:35 | Daily (4x) | [delete-redirect](./delete-redirect.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 10:35 | Daily (4x) | [invisible-character-zh](./invisible-character.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 11:35 | Daily | [anchor-fix](./anchor-fix.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 12:35 | Mon | [blocked-mark-abuser-status](./blocked-mark-abuser-status.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 12:35 | Mon | [blocked-remove-userrights](./blocked-remove-userrights.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 12:35 | Thu | [file-revision-delete](./file-revision-delete.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 12:35 | Sat | [category-redirect-add-template](./category-redirect-add-template.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 13:35 | Mon, Fri | [interface-protection](./interface-protection.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 14:35 | Daily (3x) | [file-info](./file-info.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 14:35 | Daily (3x) | [nulledit-in-category](./nulledit-in-category.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 15:35 | 1st | [news-subscriber](./news-subscriber.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 2nd | [update-override-category](./internal/update-override-category.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 4th | [navbox-fix-name](./navbox-fix-name.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 5th | [navbox-in-article](./navbox-in-article.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 6th, 21st | [report-bad-display-title](./report-bad-display-title.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 7th, 22nd | [report-tentative-title](./report-tentative-title.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 8th | [news-protection](./news-protection.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 23rd | [report-need-improve-vtuber](./report-need-improve-vtuber.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 16:35 | Mon, Fri | [suppress-page-log](./suppress-page-log.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 16:35 | Tue, Sat | [suppress-revoke-user](./suppress-revoke-user.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 16:35 | Wed, Sun | [suppress-user-log](./suppress-user-log.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 17:35 | Daily (4x) | [delete-userpage](./delete-userpage.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 17:35 | Daily (4x) | [delete-redirect](./delete-redirect.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 17:35 | Daily (4x) | [invisible-character-zh](./invisible-character.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 19:35 | 10th, 25th | [activity-group-member](./activity-group-member.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 20:35 | Tue, Sat | [abuse-filter-update](./abuse-filter-update.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 21:35 | Daily (3x) | [file-info](./file-info.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 21:35 | Daily (3x) | [nulledit-in-category](./nulledit-in-category.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 22:35 | Daily (4x) | [delete-userpage](./delete-userpage.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 22:35 | Daily (4x) | [delete-redirect](./delete-redirect.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 22:35 | Daily (4x) | [invisible-character-zh](./invisible-character.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 23:35 | 10th, 25th | [abuse-filter-sync](./abuse-filter-sync.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |

## Continuous & Manual

| Type | Job | Config |
| --- | --- | --- |
| Continuous | topiclist | - |
| Continuous | signature | - |
| Manual | [interface-deploy](./interface-deploy.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
| Manual | [news-sender](./news-sender.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
| Manual | [test](./test.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |


### 界面备用部署

仅在界管库的外部部署不可用时，在 WikiBots 的 `main` 分支打开
[moegirl-manual](../../.github/workflows/moegirl-manual.yaml)，选择 `interface-deploy`。

- `site` 默认 `all`（中文站和共享站），也可选 `zh` 或 `commons`。
- `page` 留空时扫描所选站点的全部已映射资源，或者填写一个精确页面名（如 `MediaWiki:Common.js`）。范围包括小工具、全站及用户组的 JS/CSS/JSON 和 `Gadgets-definition`；不清空、不删除页面。定义按 YAML 生成，先写资源，再批量复核定义引用的全部资源，最后才发布，且不覆盖无法识别的源文本或移除现有小工具定义。只选定义页时，先核对小工具资源已同步。Widget 暂不纳入发布。
- `apply` 默认关闭，只预览变化。预览固定界管库 `master` 的提交，完整检出 Git 历史，按上游声明的 Node.js 版本执行 `npm ci && npm run build`，再读出站内基准版本；仅 `_addText` 或已识别的 GHIA JSON 根级 `__WARNING__` 变化不提交；对 GHIA 的固定警告、署名与 `<pre>` 包装，比较时只看正文；真正更新已有 GHIA 页面时保留包装并更新来源提交，已迁到包构建的文件链接到实际源码包；署名为发布用的 `星海-interfacebot`，同时兼容两站模板。写入前再次核对上游提交，已有页面用 `baserevid`，新页用 `createonly`。已有重定向或不支持的内容模型会阻止生成计划。
- 真正发布前，先暂停外部部署并检查没有待执行的旧任务。Actions 的并发组无法限制外部端。勾选 `apply` 后，GitHub Actions 会先完成预览，然后进入 `moegirl-interface-fallback` 环境审批。启用前由管理员配置环境分支保护（只准 `main`）和必需审查者，并设置环境变量 `MOEGIRL_INTERFACE_FALLBACK_ENABLED=true`。在该环境中设置 `ZH_INTERFACE_DEPLOY_BOT`、`CM_INTERFACE_DEPLOY_BOT` 为各站已配置界面机器人账号的 BotPassword，不使用仓库级写入密码。部署完成后再恢复外部端。

- 发布前会批量复核基准版本，已是目标内容的页面不重写；发布中发现上游提交变动或单页写入失败就停止，不自动回滚。检查已写入和未确认清单，再重新预览。

- 退役标记：每次运行时自动按所选站点查找有 Git 移除记录且与线上 GHIA 来源匹配的旧资源；填页面名时只检查该页；单独选择定义页不扫描退役资源。缺失页、重定向、没有 GHIA 包装、仍在发布清单或站内定义中的文件都不打标。默认只预览，批准且成功发布后，用 UTC 记录实际写入的 `unusedAt`；不延长旧标记。到期由原外部清理端按标记删页，备用任务本身不会删除。
