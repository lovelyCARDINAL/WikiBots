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

All monthly slots start at 22:20. Tasks connected by an arrow run in order.

| First run (day of month) | Second run (day of month) | Task |
| --- | --- | --- |
| 1 | 15 | 🟢 [news-subscriber](./news-subscriber.ts) → 🟢 [report-bot-use-warning](./report-bot-use-warning.ts) |
| 2 | 16 | 🔴 [update-override-category](./internal/update-override-category.ts) → 🔴 [file-info-archive](./file-info-archive.ts) |
| 3 | 17 | 🔴 [interface-visibility](./interface-visibility.ts) → 🔴 [interface-titlelist-sync](./interface-titlelist-sync.ts) |
| 4 | 18 | — |
| 5 | 19 | 🔵 [navbox-fix-name](./navbox-fix-name.ts) → 🔵 [navbox-in-article](./navbox-in-article.ts) |
| 6 | 20 | 🔴 [report-bad-display-title](./report-bad-display-title.ts) |
| 7 | 21 | 🔴 [report-tentative-title](./report-tentative-title.ts) |
| 8 | 22 | 🔴 [news-protection](./news-protection.ts) |
| 9 | 23 | 🔴 [report-language-tags](./report-language-tags.ts) |
| 10 | 24 | 🔵 [interface-messages-sync](./interface-messages-sync.ts) → 🔴 [interface-messages-maintenance](./interface-messages-maintenance.ts) |
| 11 | 25 | 🔴 [activity-group-member](./activity-group-member.ts) |
| 12 | 26 | 🔴 [abuse-filter-sync](./abuse-filter-sync.ts) → 🔴 [abuse-filter-messages-maintenance](./abuse-filter-messages-maintenance.ts) |
| 13 | 27 | 🔴 [report-need-improve-vtuber](./report-need-improve-vtuber.ts) |
| 14 | 28 | 🔴 [font-maintenance](./font-maintenance.ts) |

Archive tasks previously listed at 06:55: 🔴 `log-archive` and 🔴 `talk-archive`. Their scheduling source and frequency are unconfirmed.

## Continuous & Manual

| Type | Job | Config |
| --- | --- | --- |
| Continuous | 🔴 topiclist | - |
| Continuous | 🔴 signature | - |
| Manual | 🔴 [announce-deploy](./announce-deploy.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
| Manual | 🔵 [interface-deploy](./interface-deploy.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
| Manual | 🟢 [news-sender](./news-sender.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
| Manual | 🔴 [silver-palace-images](./silver-palace-images.ts) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |
| Manual | 🟢 [test](./test.ts) (queued) | [moegirl-manual](../../.github/workflows/moegirl-manual.yaml) |

### Silver Palace images

The manual `silver-palace-images` task reads public [SilverPalaceWiki](https://github.com/mc-ctrl/SilverPalaceWiki) data and a pinned Git tree. It imports selected WebP files to Commons with the admin bot, preferring full resolution:

- Character art: `SilverPalace-Character-Type[-Skin].webp`, with Bust, Gacha, Portrait and FullBody (no alternate outfit Gacha).
- Persona: `SilverPalace-Character-Persona[-Stage].webp`; art shared by stages has no stage suffix. The detective's shared art belongs to both protagonist categories.
- Memoir: `SilverPalace-Character-Memoir-Event[-Munin/-Hugin].webp`; identical protagonist variants use one file without suffix, categorized only by the associated character.
- Motive: `SilverPalace-Motive-Name-Icon/Artwork[-Ascended].webp` (Icon or Artwork), categorized under 白银之城动机. The two detective variants of The Lucidity Mystery use a final -Munin/-Hugin suffix (after -Ascended for ascended art); other duplicate motive names use the motive ID before the type.
- Named affinity location: `SilverPalace-Location-Name.webp`, categorized under 白银之城地点.
- Identity and combat element: `SilverPalace-Identity-Name.webp` and `SilverPalace-Element-Name.webp`; identity gold emblems and colored combat element icons, categorized under 白银之城标志.

The character category follows the Chinese game name, except `格林(白银之城)` and `菲斯(白银之城)`. Missing character categories are created with `{{虚拟角色/作|白银之城}}`, while missing motive, location and emblem categories use `[[分类:白银之城]]`. The parent categories must already exist. The [checkpoint](../../data/moegirl/silver-palace-images.json) stores the upstream blob SHA, Commons SHA-1 and ownership. Identical existing files are skipped, including human uploads; only a verified previous bot upload may be updated. File descriptions and upload summaries contain only the file categories and `{{Copyright}}` in their respective sections. The task never overwrites human/unmanaged uploads, renames or deletes files, or rewrites article image links.

The manual workflow uploads when triggered. Locally: `npm run bot -- silver-palace-images`. The Commons admin bot (`CM_ABOT`) needs upload/reupload permissions. The sync also requires a GitHub token with repository contents write access for the checkpoint. The game artwork is not licensed under the upstream site's GPL code license: newly uploaded descriptions use the site's `{{Copyright}}` notice. The pinned upstream commit is reported in the run summary, not on the file page.
