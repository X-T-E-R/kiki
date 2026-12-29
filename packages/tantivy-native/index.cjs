'use strict';

const fs = require('node:fs');
const path = require('node:path');

let cachedBinding;
let cachedError = null;
let loadAttempted = false;

function prebuildPath() {
  return path.join(__dirname, 'prebuilds', `${process.platform}-${process.arch}`, 'tantivy-native.node');
}

function loadBinding() {
  if (loadAttempted) return cachedBinding ?? null;
  loadAttempted = true;
  const candidate = prebuildPath();
  if (!fs.existsSync(candidate)) {
    cachedError = `tantivy-native prebuild not found for ${process.platform}-${process.arch}: ${candidate}`;
    return null;
  }
  try {
    cachedBinding = require(candidate);
    cachedError = null;
    return cachedBinding;
  } catch (error) {
    cachedError = error instanceof Error ? error.message : String(error);
    return null;
  }
}

exports.prebuildPath = prebuildPath;

exports.isAvailable = () => loadBinding() !== null;

exports.loadError = () => {
  loadBinding();
  return cachedError;
};

exports.openIndex = async (dir, options) => {
  const native = loadBinding();
  if (!native) {
    throw new Error(cachedError ?? 'tantivy-native binding is unavailable');
  }
  return native.openIndex(dir, options);
};
