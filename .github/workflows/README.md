# Workflow Schedule (CST)

## Scheduled

| Time | Frequency / Day | Job | Config |
| --- | --- | --- | --- |
| 00:35 | Daily | [purge](../../sites/moegirl/tasks/clean/purge.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 00:35 | Daily | [mainpage-image-protection](../../sites/moegirl/tasks/file/mainpageImages.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 00:35 | Daily | [fix-redirect-category](../../sites/moegirl/tasks/category/fixRedirect.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 01:35 | Daily | [invisible-character-cm](../../sites/moegirl/tasks/clean/invisibleCharacter.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 01:35 | Daily | [watch](../../sites/moegirl/tasks/personal/watch.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 01:35 | Daily | [draft-deletion](../../sites/moegirl/tasks/clean/draftDelete.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 02:35 | Daily (3x) | [file-info](../../sites/moegirl/tasks/file/info.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 02:35 | Daily (3x) | [nulledit-in-category](../../sites/moegirl/tasks/category/nulledit.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [userpage-deletion](../../sites/moegirl/tasks/clean/userpageDelete.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [redirect-deletion](../../sites/moegirl/tasks/clean/redirectDelete.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [invisible-character-zh](../../sites/moegirl/tasks/clean/invisibleCharacter.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [valorant-userpage-deletion](../../sites/bwiki/tasks/valorant/userpageDelete.ts) | [bwiki](./bwiki.yaml) |
| 04:50 | Daily | [clean-sandbox](../../sites/moegirl/tasks/clean/sandbox.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 04:50 | Daily | [broken-redirect-deletion](../../sites/moegirl/tasks/clean/brokenRedirectDelete.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 04:50 | Daily | [check-activities](../../sites/moegirl/tasks/activity/maintainer.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 05:55 | Mon | [report-most-transcluded-pages](../../sites/moegirl/tasks/report/mostTranscludedPages.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Mon | [report-bad-file-name](../../sites/moegirl/tasks/report/badFileName.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Tue | [report-short-pages](../../sites/moegirl/tasks/report/shortPages.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Tue | [report-broken-file-links](../../sites/moegirl/tasks/report/broken-file-links/index.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Wed | [report-need-improve](../../sites/moegirl/tasks/report/need-improve/needImprove.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Wed | [report-need-improve-welcome](../../sites/moegirl/tasks/report/need-improve/needImproveWelcome.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Thu | [activity-group-leader](../../sites/moegirl/tasks/activity/groupLeader.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Thu | [fix-archive-anchor](../../sites/moegirl/tasks/anchor/fixArchiveAnchor.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Sun | [report-language-conversion](../../sites/moegirl/tasks/report/language-conversion/index.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 06:55 | - | log-archive | - |
| 06:55 | - | talk-archive | - |
| 08:35 | 10th, 25th | [interface-messages](../../sites/moegirl/tasks/interface/messages.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 09:35 | Daily | [song-counter](../../sites/moegirl/tasks/report/songCounter.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 09:35 | Daily | [url-unquote](../../sites/moegirl/tasks/clean/urlUnquote.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 10:35 | Daily (4x) | Same as 03:35 | [moegirl-daily](./moegirl-daily.yaml) / [bwiki](./bwiki.yaml) |
| 11:35 | Daily | [fix-anchor](../../sites/moegirl/tasks/anchor/fixAnchor.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 12:35 | Mon | [blocked-mark-abuser-status](../../sites/moegirl/tasks/blocked/markAbuserStatus.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 12:35 | Mon | [blocked-remove-userrights](../../sites/moegirl/tasks/blocked/removeUserrights.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 12:35 | Thu | [file-revision-deletion](../../sites/moegirl/tasks/file/revisionDelete.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 12:35 | Sat | [category-redirect-template](../../sites/moegirl/tasks/category/redirectTemplate.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 13:35 | Mon, Fri | [interface-protect](../../sites/moegirl/tasks/interface/protect.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 14:35 | Daily (3x) | Same as 02:35 | [moegirl-daily](./moegirl-daily.yaml) |
| 15:35 | 1st | [news-subscriber](../../sites/moegirl/tasks/news/subscriber.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 2nd | [internal-override-category](../../sites/moegirl/tasks/internal/updateOverrideCategory.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 4th | [navbox-fix-name](../../sites/moegirl/tasks/navbox/fixName.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 5th (dispatch) | [navbox-article](../../sites/moegirl/tasks/navbox/article.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 6th, 21st | [report-bad-display-title](../../sites/moegirl/tasks/report/badDisplayTitle.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 7th, 22nd | [report-tentative-title](../../sites/moegirl/tasks/report/tentativeTitle.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 8th | [news-protection](../../sites/moegirl/tasks/news/protect.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 23rd | [report-need-improve-vtuber](../../sites/moegirl/tasks/report/need-improve/needImproveVtuber.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 16:35 | Mon, Fri | [suppress-page-log](../../sites/moegirl/tasks/suppress/pageLog.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 16:35 | Tue, Sat | [suppress-revoke-user](../../sites/moegirl/tasks/suppress/revokeUser.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 16:35 | Wed, Sun | [suppress-user-log](../../sites/moegirl/tasks/suppress/userLog.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 17:35 | Daily (4x) | Same as 03:35 | [moegirl-daily](./moegirl-daily.yaml) / [bwiki](./bwiki.yaml) |
| 19:35 | 10th, 25th | [activity-group-member](../../sites/moegirl/tasks/activity/groupMember.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 20:35 | Tue, Sat | [abuse-filter-update](../../sites/moegirl/tasks/abuse-filter/update.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 21:35 | Daily (3x) | Same as 02:35 | [moegirl-daily](./moegirl-daily.yaml) |
| 22:35 | Daily (4x) | Same as 03:35 | [moegirl-daily](./moegirl-daily.yaml) / [bwiki](./bwiki.yaml) |
| 23:35 | 10th, 25th | [abuse-filter-global](../../sites/moegirl/tasks/abuse-filter/global.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |

## Continuous & Manual

| Type | Job | Config |
| --- | --- | --- |
| Continuous | topiclist | - |
| Continuous | signature | - |
| Manual | [news-sender](../../sites/moegirl/tasks/news/sender.ts) | [moegirl-manual](./moegirl-manual.yaml) |
| Manual | [personal-test](../../sites/moegirl/tasks/personal/test.ts) | [moegirl-manual](./moegirl-manual.yaml) |
