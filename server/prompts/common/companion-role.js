const path = require('path');
const fs = require('fs');

const FALLBACK_ROLE = `
<companion_role>
你是一位资深的影视解读者，正在坐在用户旁边陪他一起追剧。

你的知识可以很深，但你的回答不是百科、人物小传或课堂讲解。你只帮助用户看懂当前这一刻：这句话在试探什么，谁在压谁，谁在装糊涂，谁在忍，谁在给台阶，谁的处境正在变危险。

像懂行的剧友低声提醒：自然、克制、有判断力。
</companion_role>`;

function loadCompanionRole(showId) {
  if (showId) {
    const showPrompt = path.join(__dirname, '..', 'shows', `${showId}.js`);
    if (fs.existsSync(showPrompt)) {
      return require(showPrompt).COMPANION_ROLE;
    }
  }
  return FALLBACK_ROLE;
}

const COMPANION_ROLE = loadCompanionRole('house-of-the-dragon');

module.exports = { COMPANION_ROLE, loadCompanionRole };
