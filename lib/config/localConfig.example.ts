import { defineLocalConfig } from './default.ts';

export default defineLocalConfig({
	ghaccess: '',
	moegirl: {
		useragent: 'Hoshimi-bot (Local)',
		password: '',
		sites: {
			zh: {
				bot: { password: '' },
				abot: { password: '' },
				ibot: { password: '' },
				main: { password: '' },
			},
		},
	},
	bwiki: {
		sites: {
			valorant: {
				bot: { password: '' },
			},
		},
	},
	qiuwen: {
		bot: { password: '' },
	},
});
