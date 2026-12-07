const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { isAllowedVideoUpload, resolveUploadFile } = require('../lib/upload-security');

test('video upload requires both a video MIME type and an allowed extension', () => {
  assert.equal(isAllowedVideoUpload({ mimetype: 'video/mp4', originalname: 'episode.mp4' }), true);
  assert.equal(isAllowedVideoUpload({ mimetype: 'video/mp4', originalname: 'episode.exe' }), false);
  assert.equal(isAllowedVideoUpload({ mimetype: 'application/octet-stream', originalname: 'episode.mp4' }), false);
});

test('upload paths cannot escape the uploads directory', () => {
  const root = path.resolve('server', 'uploads');
  assert.equal(resolveUploadFile(root, 'episode.mp4'), path.join(root, 'episode.mp4'));
  assert.equal(resolveUploadFile(root, '../episode.mp4'), null);
  assert.equal(resolveUploadFile(root, '..\\episode.mp4'), null);
  assert.equal(resolveUploadFile(root, 'nested/episode.mp4'), null);
});
