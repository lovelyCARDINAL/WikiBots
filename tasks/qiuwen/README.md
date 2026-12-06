# Qiuwen Baike / 求闻百科 Workflow Schedule (CST)

## Scheduled

| Time | Frequency / Day | Job | Config |
| --- | --- | --- | --- |
| 00:35 | Daily | [category-redirect-fix](./category-redirect-fix.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 01:35 | Daily | [nulledit-in-category](./nulledit-in-category.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 02:35 | Daily | [anchor-fix](./anchor-fix.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 23:55 | Tue | [navbox-fix-name](./navbox-fix-name.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Wed | [nulledit-by-template](./nulledit-by-template.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Thu | [anchor-fix-archive](./anchor-fix-archive.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Fri | [language-conversion](./language-conversion.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 23:35 | Monthly, 2nd | [update-navbox-wrappers](./internal/update-navbox-wrappers.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |

[navbox-fix-name](./navbox-fix-name.ts) 也可手动运行。

For manual `nulledit-in-category`, choose `nulledit_depth` from `0` to `5` to include page and file members up to that subcategory depth. The default `0` preserves direct members only; built-in empty-category checks are unchanged.
