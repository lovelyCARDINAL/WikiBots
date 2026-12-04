# Qiuwen Baike / 求闻百科 Workflow Schedule (CST)

## Scheduled

| Time | Frequency / Day | Job | Config |
| --- | --- | --- | --- |
| 00:35 | Daily | [fix-redirect-category](./category/fixRedirect.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 01:35 | Daily | [nulledit-in-category](./category/nulledit.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 02:35 | Daily | [fix-anchor](./anchor/fixAnchor.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Thu | [fix-archive-anchor](./anchor/fixArchiveAnchor.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 03:55 | Fri | [report-language-conversion](./report/language-conversion/index.ts) | [qiuwen](../../.github/workflows/qiuwen.yaml) |
| 06:55 | Wed | [nulledit-by-template](./template/nulledit.ts) | [nulleditByTemplate.json](https://www.qiuwenbaike.cn/wiki/User:星海/Bot/nulleditByTemplate.json) |
