# MoegirlPedia Workflow Schedule (CST)

## Scheduled

| Time | Frequency / Day | Job | Config |
| --- | --- | --- | --- |
| 00:35 | Daily | [purge](./clean/purge.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 00:35 | Daily | [mainpage-image-protection](./file/mainpageImages.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 00:35 | Daily | [fix-redirect-category](./category/fixRedirect.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 01:35 | Daily | [invisible-character-cm](./clean/invisibleCharacter.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 01:35 | Daily | [watch](./personal/watch.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 01:35 | Daily | [draft-deletion](./clean/draftDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 02:35 | Daily (3x) | [file-info](./file/info.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 02:35 | Daily (3x) | [nulledit-in-category](./category/nulledit.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [userpage-deletion](./clean/userpageDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [redirect-deletion](./clean/redirectDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [invisible-character-zh](./clean/invisibleCharacter.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 04:50 | Daily | [clean-sandbox](./clean/sandbox.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 04:50 | Daily | [broken-redirect-deletion](./clean/brokenRedirectDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 04:50 | Daily | [check-activities](./activity/maintainer.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 05:55 | Mon | [report-most-transcluded-pages](./report/mostTranscludedPages.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Mon | [report-bad-file-name](./report/badFileName.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Tue | [report-short-pages](./report/shortPages.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Tue | [report-broken-file-links](./report/broken-file-links/index.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Wed | [report-need-improve](./report/need-improve/needImprove.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Wed | [report-need-improve-welcome](./report/need-improve/needImproveWelcome.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Thu | [activity-group-leader](./activity/groupLeader.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Thu | [fix-archive-anchor](./anchor/fixArchiveAnchor.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 05:55 | Sun | [report-language-conversion](./report/language-conversion/index.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 06:55 | - | log-archive | - |
| 06:55 | - | talk-archive | - |
| 08:35 | 10th, 25th | [interface-messages](./interface/messages.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 09:35 | Daily | [song-counter](./report/songCounter.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 09:35 | Daily | [url-unquote](./clean/urlUnquote.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 10:35 | Daily (4x) | [userpage-deletion](./clean/userpageDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 10:35 | Daily (4x) | [redirect-deletion](./clean/redirectDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 10:35 | Daily (4x) | [invisible-character-zh](./clean/invisibleCharacter.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 11:35 | Daily | [fix-anchor](./anchor/fixAnchor.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 12:35 | Mon | [blocked-mark-abuser-status](./blocked/markAbuserStatus.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 12:35 | Mon | [blocked-remove-userrights](./blocked/removeUserrights.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 12:35 | Thu | [file-revision-deletion](./file/revisionDelete.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 12:35 | Sat | [category-redirect-template](./category/redirectTemplate.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 13:35 | Mon, Fri | [interface-protect](./interface/protect.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 14:35 | Daily (3x) | [file-info](./file/info.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 14:35 | Daily (3x) | [nulledit-in-category](./category/nulledit.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 15:35 | 1st | [news-subscriber](./news/subscriber.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 2nd | [internal-override-category](./internal/updateOverrideCategory.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 4th | [navbox-fix-name](./navbox/fixName.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 5th | [navbox-article](./navbox/article.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 6th, 21st | [report-bad-display-title](./report/badDisplayTitle.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 7th, 22nd | [report-tentative-title](./report/tentativeTitle.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 8th | [news-protection](./news/protect.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 15:35 | 23rd | [report-need-improve-vtuber](./report/need-improve/needImproveVtuber.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 16:35 | Mon, Fri | [suppress-page-log](./suppress/pageLog.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 16:35 | Tue, Sat | [suppress-revoke-user](./suppress/revokeUser.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 16:35 | Wed, Sun | [suppress-user-log](./suppress/userLog.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 17:35 | Daily (4x) | [userpage-deletion](./clean/userpageDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 17:35 | Daily (4x) | [redirect-deletion](./clean/redirectDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 17:35 | Daily (4x) | [invisible-character-zh](./clean/invisibleCharacter.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 19:35 | 10th, 25th | [activity-group-member](./activity/groupMember.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 20:35 | Tue, Sat | [abuse-filter-update](./abuse-filter/update.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |
| 21:35 | Daily (3x) | [file-info](./file/info.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 21:35 | Daily (3x) | [nulledit-in-category](./category/nulledit.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 22:35 | Daily (4x) | [userpage-deletion](./clean/userpageDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 22:35 | Daily (4x) | [redirect-deletion](./clean/redirectDelete.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 22:35 | Daily (4x) | [invisible-character-zh](./clean/invisibleCharacter.ts) | [moegirl-daily](../../.github/workflows/moegirl-daily.yaml) |
| 23:35 | 10th, 25th | [abuse-filter-global](./abuse-filter/global.ts) | [moegirl-scheduled](../../.github/workflows/moegirl-scheduled.yaml) |

## Continuous & Manual

| Type | Job | Config |
| --- | --- | --- |
| Continuous | topiclist | - |
| Continuous | signature | - |
| Manual | [news-sender](./news/sender.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
| Manual | [personal-test](./personal/test.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
