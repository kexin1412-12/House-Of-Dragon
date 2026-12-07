const { IDENTITY_LAYER } = require('./identity');
const { GROUNDING_LAYER } = require('./grounding');
const { ANALYSIS_LAYER } = require('./analysis');
const { STYLE_LAYER } = require('./style');
const { LITERARY_LAYER } = require('./literary');
const { buildVisionUserContent } = require('./user');
const { buildCompanionCorePrompt } = require('../common/companion-core');
const { compilePrompt } = require('../prompt-compiler');

function buildVisionSystemPrompt(options = {}) {
  return compilePrompt({
    task: 'vision_companion',
    ...options,
    coreAddendum: [
      buildCompanionCorePrompt(),
      IDENTITY_LAYER,
      GROUNDING_LAYER,
      ANALYSIS_LAYER,
      LITERARY_LAYER,
      STYLE_LAYER,
    ].join('\n'),
  }).system;
}

module.exports = {
  buildVisionSystemPrompt,
  buildVisionUserContent,
};
