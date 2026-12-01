# Workflow Schedule (CST)

## Scheduled

| Time | Frequency / Day | Job | Config |
| --- | --- | --- | --- |
| 00:35 | Daily | [purge](../../tasks/moegirl/clean/purge.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 00:35 | Daily | [mainpage-image-protection](../../tasks/moegirl/file/mainpageImages.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 00:35 | Daily | [fix-redirect-category](../../tasks/moegirl/category/fixRedirect.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 01:35 | Daily | [invisible-character-cm](../../tasks/moegirl/clean/invisibleCharacter.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 01:35 | Daily | [watch](../../tasks/moegirl/personal/watch.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 01:35 | Daily | [draft-deletion](../../tasks/moegirl/clean/draftDelete.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 02:35 | Daily (3x) | [file-info](../../tasks/moegirl/file/info.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 02:35 | Daily (3x) | [nulledit-in-category](../../tasks/moegirl/category/nulledit.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [userpage-deletion](../../tasks/moegirl/clean/userpageDelete.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [redirect-deletion](../../tasks/moegirl/clean/redirectDelete.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [invisible-character-zh](../../tasks/moegirl/clean/invisibleCharacter.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 03:35 | Daily (4x) | [valorant-userpage-deletion](../../tasks/bwiki/valorant/userpageDelete.ts) | [bwiki](./bwiki.yaml) |
| 04:50 | Daily | [clean-sandbox](../../tasks/moegirl/clean/sandbox.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 04:50 | Daily | [broken-redirect-deletion](../../tasks/moegirl/clean/brokenRedirectDelete.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 04:50 | Daily | [check-activities](../../tasks/moegirl/activity/maintainer.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 05:55 | Mon | [report-most-transcluded-pages](../../tasks/moegirl/report/mostTranscludedPages.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Mon | [report-bad-file-name](../../tasks/moegirl/report/badFileName.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Tue | [report-short-pages](../../tasks/moegirl/report/shortPages.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Tue | [report-broken-file-links](../../tasks/moegirl/report/broken-file-links/index.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Wed | [report-need-improve](../../tasks/moegirl/report/need-improve/needImprove.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Wed | [report-need-improve-welcome](../../tasks/moegirl/report/need-improve/needImproveWelcome.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Thu | [activity-group-leader](../../tasks/moegirl/activity/groupLeader.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Thu | [fix-archive-anchor](../../tasks/moegirl/anchor/fixArchiveAnchor.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 05:55 | Sun | [report-language-conversion](../../tasks/moegirl/report/language-conversion/index.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 06:55 | - | log-archive | - |
| 06:55 | - | talk-archive | - |
| 08:35 | 10th, 25th | [interface-messages](../../tasks/moegirl/interface/messages.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 09:35 | Daily | [song-counter](../../tasks/moegirl/report/songCounter.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 09:35 | Daily | [url-unquote](../../tasks/moegirl/clean/urlUnquote.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 10:35 | Daily (4x) | Same as 03:35 | [moegirl-daily](./moegirl-daily.yaml) / [bwiki](./bwiki.yaml) |
| 11:35 | Daily | [fix-anchor](../../tasks/moegirl/anchor/fixAnchor.ts) | [moegirl-daily](./moegirl-daily.yaml) |
| 12:35 | Mon | [blocked-mark-abuser-status](../../tasks/moegirl/blocked/markAbuserStatus.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 12:35 | Mon | [blocked-remove-userrights](../../tasks/moegirl/blocked/removeUserrights.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 12:35 | Thu | [file-revision-deletion](../../tasks/moegirl/file/revisionDelete.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 12:35 | Sat | [category-redirect-template](../../tasks/moegirl/category/redirectTemplate.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 13:35 | Mon, Fri | [interface-protect](../../tasks/moegirl/interface/protect.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 14:35 | Daily (3x) | Same as 02:35 | [moegirl-daily](./moegirl-daily.yaml) |
| 15:35 | 1st | [news-subscriber](../../tasks/moegirl/news/subscriber.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 2nd | [internal-override-category](../../tasks/moegirl/internal/updateOverrideCategory.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 4th | [navbox-fix-name](../../tasks/moegirl/navbox/fixName.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 5th | [navbox-article](../../tasks/moegirl/navbox/article.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 6th, 21st | [report-bad-display-title](../../tasks/moegirl/report/badDisplayTitle.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 7th, 22nd | [report-tentative-title](../../tasks/moegirl/report/tentativeTitle.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 8th | [news-protection](../../tasks/moegirl/news/protect.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 15:35 | 23rd | [report-need-improve-vtuber](../../tasks/moegirl/report/need-improve/needImproveVtuber.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 16:35 | Mon, Fri | [suppress-page-log](../../tasks/moegirl/suppress/pageLog.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 16:35 | Tue, Sat | [suppress-revoke-user](../../tasks/moegirl/suppress/revokeUser.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 16:35 | Wed, Sun | [suppress-user-log](../../tasks/moegirl/suppress/userLog.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 17:35 | Daily (4x) | Same as 03:35 | [moegirl-daily](./moegirl-daily.yaml) / [bwiki](./bwiki.yaml) |
| 19:35 | 10th, 25th | [activity-group-member](../../tasks/moegirl/activity/groupMember.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 20:35 | Tue, Sat | [abuse-filter-update](../../tasks/moegirl/abuse-filter/update.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |
| 21:35 | Daily (3x) | Same as 02:35 | [moegirl-daily](./moegirl-daily.yaml) |
| 22:35 | Daily (4x) | Same as 03:35 | [moegirl-daily](./moegirl-daily.yaml) / [bwiki](./bwiki.yaml) |
| 23:35 | 10th, 25th | [abuse-filter-global](../../tasks/moegirl/abuse-filter/global.ts) | [moegirl-scheduled](./moegirl-scheduled.yaml) |

## Continuous & Manual

| Type | Job | Config |
| --- | --- | --- |
| Continuous | topiclist | - |
| Continuous | signature | - |
| Manual | [news-sender](../../tasks/moegirl/news/sender.ts) | [moegirl-manual](./moegirl-manual.yaml) |
| Manual | [personal-test](../../tasks/moegirl/personal/test.ts) | [moegirl-manual](./moegirl-manual.yaml) |
