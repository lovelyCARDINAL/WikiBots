# Qiuwen Baike / 求闻百科 Workflow Schedule (CST)

## Scheduled

| Time | Frequency / Day | Job | Config |
| --- | --- | --- | --- |
| 00:35 | Daily | [category-redirect-fix](./category-redirect-fix.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 01:35 | Daily | [nulledit-in-category](./nulledit-in-category.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 02:35 | Daily | [anchor-fix](./anchor-fix.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Wed | [nulledit-by-template](./nulledit-by-template.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Thu | [anchor-fix-archive](./anchor-fix-archive.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Fri | [language-conversion](./language-conversion.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |


## Manual

| Job | Workflow |
| --- | --- |
| [update-navbox-wrappers](./internal/update-navbox-wrappers.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |

Create `User:星海/Bot/navboxWrappers.json` as a JSON object (`{}` to start; full template titles map to caller parameter names). The manual task updates that registry and publishes the derived redirect and variant index in `data/qiuwen/navboxWrappers.json`. It does not edit templates.
