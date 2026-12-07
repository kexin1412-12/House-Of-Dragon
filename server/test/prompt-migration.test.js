const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { voiceConfigFor, voicesFor } = require('../prompts/voices');

const SERVER = path.join(__dirname, '..');
const FORBIDDEN_CORE = /龙之家族|House of the Dragon|Game of Thrones|HBO|马丁|维斯特洛|坦格利安|黑党|绿党|月亮茶|铁王座|罗德里克|冬狼军|北境|龙火|S01E05/;

test('all reusable Core Prompts are show-agnostic', () => {
  const coreDir = path.join(SERVER, 'prompts', 'core');
  for (const filename of fs.readdirSync(coreDir).filter(name => name.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(coreDir, filename), 'utf8');
    assert.doesNotMatch(text, FORBIDDEN_CORE, filename);
  }
});

test('shared prompt modules outside Core are also show-agnostic', () => {
  const roots = [path.join(SERVER, 'prompts', 'common'), path.join(SERVER, 'prompts', 'vision')];
  const files = [
    path.join(SERVER, 'prompts', 'answer-spec.js'),
    path.join(SERVER, 'prompts', 'dialogue.js'),
  ];
  for (const root of roots) {
    for (const filename of fs.readdirSync(root)) {
      if (filename.endsWith('.js') || filename.endsWith('.md')) files.push(path.join(root, filename));
    }
  }
  for (const file of files) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), FORBIDDEN_CORE, file);
  }
});

test('runtime agent source has no show-specific prompt language', () => {
  const files = [
    'agent.js',
    path.join('lib', 'face-recognition.js'),
    path.join('lib', 'scene_analyst', 'agent.js'),
    path.join('lib', 'scene_analyst', 'hotspot_agent.js'),
  ];
  for (const filename of files) {
    const text = fs.readFileSync(path.join(SERVER, filename), 'utf8');
    assert.doesNotMatch(text, FORBIDDEN_CORE, filename);
    assert.match(text, /compilePrompt|buildDialogueSystemPrompt|buildVisionSystemPrompt/, filename);
  }
});

test('show-specific inner voices come from show config with a generic fallback', () => {
  const show = voiceConfigFor('house-of-the-dragon');
  const generic = voiceConfigFor('new-show');
  assert.deepEqual(show.stances.palette, ['王者', '血亲', '审慎', '火焰']);
  assert.deepEqual(generic.stances.palette, ['质疑', '共情', '审慎', '行动']);
  assert.equal(voicesFor('rhaenyra_targaryen', 'house-of-the-dragon')[0].name, '王座算计');
  assert.equal(voicesFor('someone', 'new-show')[0].name, '权衡');
});
