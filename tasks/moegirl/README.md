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
| 08:15 | 1st, 16th | [report-language-tags](./report-language-tags.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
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
| 15:35 | 3rd | [interface-visibility](./interface-visibility.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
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
| Manual | [test](./test.ts) (queued) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
