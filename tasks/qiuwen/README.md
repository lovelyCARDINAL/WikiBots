# Qiuwen Baike / 求闻百科 Workflow Schedule (CST)

## Scheduled

| Time | Frequency / Day | Job | Config |
| --- | --- | --- | --- |
| 00:35 | Daily | [fix-redirect-category](./category/fixRedirect.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 02:35 | Daily | [nulledit-in-category](./category/nulledit.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:35 | Daily | [invisible-character](./clean/invisibleCharacter.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 05:55 | Thu | [fix-archive-anchor](./anchor/fixArchiveAnchor.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 05:55 | Sun | [report-language-conversion](./report/language-conversion/index.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 11:35 | Daily | [fix-anchor](./anchor/fixAnchor.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
