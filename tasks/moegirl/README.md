# MoegirlPedia / 萌娘百科 Workflow Schedule

All times are China Standard Time (UTC+8) and refer to planned trigger times. GitHub Actions may start runs later.

**Account roles** 🟢 Bot, 🔴 Admin bot, 🔵 Interface bot, 🟣 Oversight bot, ⚪ Personal account. An arrow (→) shows the order of tasks within a run.

## Daily Schedule

[Daily workflow](../../.github/workflows/moegirl-daily.yaml)

| Time | Tasks |
| --- | --- |
| 00:50 | 🟢 [invisible-character-cm](./invisible-character.ts) → ⚪ [watch](./watch.ts) → 🔴 [delete-draft](./delete-draft.ts) |
| 01:20 | 🔴 [delete-broken-redirect](./delete-broken-redirect.ts) → 🔵 [activity-maintainer](./activity-maintainer.ts) |
| 02:20 | 🔴 [delete-userpage](./delete-userpage.ts) → 🔴 [delete-redirect](./delete-redirect.ts) |
| 03:20 | 🟢 [file-info](./file-info.ts) → 🟢 [nulledit-in-category](./nulledit-in-category.ts) |
| 04:20 | 🟢 [invisible-character](./invisible-character.ts), 🔴 [sandbox-clean](./sandbox-clean.ts) |
| 04:50 | See the [weekly schedule](#weekly-schedule) |
| 07:20 | 🔴 [delete-userpage](./delete-userpage.ts) → 🔴 [delete-redirect](./delete-redirect.ts) |
| 07:50 | 🟢 [category-redirect-fix](./category-redirect-fix.ts) |
| 09:20 | 🔵 [song-counter](./song-counter.ts) → 🟢 [url-unquote](./url-unquote.ts) |
| 10:20 | See the [weekly schedule](#weekly-schedule) |
| 11:20 | 🟢 [file-info](./file-info.ts) → 🟢 [nulledit-in-category](./nulledit-in-category.ts) |
| 12:20 | 🔴 [delete-userpage](./delete-userpage.ts) → 🔴 [delete-redirect](./delete-redirect.ts) → 🟢 [invisible-character](./invisible-character.ts) |
| 13:20 | 🔴 [anchor-fix](./anchor-fix.ts) |
| 15:20 | 🔴 [delete-userpage](./delete-userpage.ts) → 🔴 [delete-redirect](./delete-redirect.ts) → 🔴 [sandbox-clean](./sandbox-clean.ts) |
| 15:50 | See the [weekly schedule](#weekly-schedule) |
| 18:20 | 🟢 [file-info](./file-info.ts) → 🟢 [nulledit-in-category](./nulledit-in-category.ts) |
| 18:50 | 🔴 [purge](./purge.ts) → 🔴 [homepage-image-protection](./homepage-image-protection.ts) → 🟢 [category-redirect-fix](./category-redirect-fix.ts) |
| 20:20 | 🟢 [invisible-character](./invisible-character.ts) |
| 21:50 | 🔴 [delete-userpage](./delete-userpage.ts) → 🔴 [delete-redirect](./delete-redirect.ts) |
| 22:20 | See the [monthly schedule](#monthly-schedule) |

## Weekly Schedule

[Scheduled workflow](../../.github/workflows/moegirl-scheduled.yaml)

| Day | 04:50 | 10:20 | 15:50 |
| --- | --- | --- | --- |
| Monday | 🔴 [report-most-transcluded-pages](./report-most-transcluded-pages.ts) → 🔴 [report-bad-file-name](./report-bad-file-name.ts) | 🔴 [interface-protection](./interface-protection.ts) | 🟣 [suppress-page-log](./suppress-page-log.ts) |
| Tuesday | 🔴 [report-short-pages](./report-short-pages.ts) → 🔴 [report-broken-file-links](./report-broken-file-links.ts) | 🔴 [abuse-filter-update](./abuse-filter-update.ts) | 🟣 [suppress-revoke-user](./suppress-revoke-user.ts) |
| Wednesday | 🔴 [report-need-improve](./report-need-improve.ts) → 🔴 [report-need-improve-welcome](./report-need-improve-welcome.ts) | 🔴 [blocked-mark-abuser-status](./blocked-mark-abuser-status.ts) → 🔴 [blocked-remove-userrights](./blocked-remove-userrights.ts) | 🟣 [suppress-user-log](./suppress-user-log.ts) |
| Thursday | 🔵 [activity-group-leader](./activity-group-leader.ts) → 🔴 [anchor-fix-archive](./anchor-fix-archive.ts) | 🔴 [file-revision-delete](./file-revision-delete.ts) | — |
| Friday | — | 🔴 [interface-protection](./interface-protection.ts) | 🟣 [suppress-page-log](./suppress-page-log.ts) |
| Saturday | 🟢 [category-redirect-add-template](./category-redirect-add-template.ts) | 🔴 [abuse-filter-update](./abuse-filter-update.ts) | 🟣 [suppress-revoke-user](./suppress-revoke-user.ts) |
| Sunday | 🔴 [language-conversion](./language-conversion.ts) | — | 🟣 [suppress-user-log](./suppress-user-log.ts) |

## Monthly Schedule

All monthly tasks are scheduled at 22:20.

| First run (day of month) | Second run (day of month) | Task |
| --- | --- | --- |
| 1 | 16 | 🟢 [news-subscriber](./news-subscriber.ts) |
| 2 | 17 | 🔴 [update-override-category](./internal/update-override-category.ts) |
| 3 | 18 | 🔴 [interface-visibility](./interface-visibility.ts) |
| 4 | 19 | 🔵 [navbox-fix-name](./navbox-fix-name.ts) |
| 5 | 20 | 🔵 [navbox-in-article](./navbox-in-article.ts) |
| 6 | 21 | 🔴 [report-bad-display-title](./report-bad-display-title.ts) |
| 7 | 22 | 🔴 [report-tentative-title](./report-tentative-title.ts) |
| 8 | 23 | 🔴 [news-protection](./news-protection.ts) |
| 9 | 24 | 🔴 [report-language-tags](./report-language-tags.ts) |
| 10 | 25 | 🔵 [interface-messages-sync](./interface-messages-sync.ts) → [gadget-message-maintenance](./gadget-message-maintenance.ts) |
| 11 | 26 | 🔴 [activity-group-member](./activity-group-member.ts) |
| 12 | 27 | 🔴 [abuse-filter-sync](./abuse-filter-sync.ts) |
| 13 | 28 | 🔴 [report-need-improve-vtuber](./report-need-improve-vtuber.ts) |
| 14 | 29 | 🟢 [report-bot-use-warning](./report-bot-use-warning.ts) |
| 15 | 30 | 🔴 [font-maintenance](./font-maintenance.ts) |

The second Bot-use warning update is skipped in February in non-leap years.

Archive tasks previously listed at 06:55: 🔴 `log-archive` and 🔴 `talk-archive`. Their scheduling source and frequency are unconfirmed.

## Continuous & Manual

| Type | Job | Config |
| --- | --- | --- |
| Continuous | 🔴 topiclist | - |
| Continuous | 🔴 signature | - |
| Manual | 🔵 [interface-messages-sync](./interface-messages-sync.ts), 🔴 [gadget-message-maintenance](./gadget-message-maintenance.ts) (independent entries) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| Manual | 🔵 [interface-deploy](./interface-deploy.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
| Manual | 🟢 [news-sender](./news-sender.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
| Manual | 🟢 [test](./test.ts) (queued) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
