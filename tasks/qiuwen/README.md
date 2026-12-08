# Qiuwen Baike / 求闻百科 Workflow Schedule

All times are China Standard Time (UTC+8) and refer to planned trigger times. GitHub Actions may start runs later.

[Workflow configuration](../../.github/workflows/qiuwen.yaml)

## Daily Schedule

| Time | Tasks |
| --- | --- |
| 00:10 | [category-redirect-fix](./category-redirect-fix.ts) |
| 05:40 | [nulledit-in-category](./nulledit-in-category.ts) |
| 08:10 | [anchor-fix](./anchor-fix.ts) |
| 20:10 | See the [weekly schedule](#weekly-schedule) |
| 22:40 | See the [monthly schedule](#monthly-schedule) |

## Weekly Schedule

| Day | 20:10 |
| --- | --- |
| Tuesday | [navbox-fix-name](./navbox-fix-name.ts) |
| Wednesday | [nulledit-by-template](./nulledit-by-template.ts) |
| Thursday | [anchor-fix-archive](./anchor-fix-archive.ts) |
| Friday | [language-conversion](./language-conversion.ts) |

## Monthly Schedule

| Days of the month | 22:40 |
| --- | --- |
| 2 and 17 | [update-navbox-wrappers](./internal/update-navbox-wrappers.ts) |

All eight scheduled tasks can also be run manually.
