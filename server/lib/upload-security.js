const path = require('path');

const VIDEO_EXT_RE = /\.(mp4|webm|m4v|mov|mkv)$/i;

function isAllowedVideoUpload(file) {
  if (!file) return false;
  return String(file.mimetype || '').startsWith('video/')
    && VIDEO_EXT_RE.test(String(file.originalname || ''));
}

function resolveUploadFile(uploadsDir, filename) {
  const name = String(filename || '');
  if (!name || name.includes('\0') || path.basename(name) !== name) return null;

  const root = path.resolve(uploadsDir);
  const target = path.resolve(root, name);
  return path.dirname(target) === root ? target : null;
}

module.exports = { isAllowedVideoUpload, resolveUploadFile, VIDEO_EXT_RE };
