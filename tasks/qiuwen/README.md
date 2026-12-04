# Qiuwen Baike / 求闻百科 Workflow Schedule (CST)

## Scheduled

| Time | Frequency / Day | Job | Config |
| --- | --- | --- | --- |
| 00:35 | Daily | [fix-redirect-category](./category-redirect-fix.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 01:35 | Daily | [nulledit-in-category](./nulledit-in-category.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 02:35 | Daily | [fix-anchor](./anchor-fix.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Wed | [nulledit-by-template](./nulledit-by-template.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Thu | [fix-archive-anchor](./anchor-fix-archive.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Fri | [report-language-conversion](./language-conversion.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
