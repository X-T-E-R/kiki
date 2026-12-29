'use strict';

const fs = require('node:fs');
const path = require('node:path');

let loadAttempted = false;
let nativeBinding = null;
let nativeLoadError = null;

function resolvePrebuildPath() {
  return path.join(__dirname, 'prebuilds', `${process.platform}-${process.arch}`, 'search-native.node');
}

function loadNativeBinding() {
  if (loadAttempted) return nativeBinding;
  loadAttempted = true;
  const candidate = resolvePrebuildPath();
  if (!fs.existsSync(candidate)) {
    const err = new Error(`Native search binding not found for ${process.platform}-${process.arch}: ${candidate}`);
    err.code = 'SEARCH_NATIVE_UNAVAILABLE';
    nativeLoadError = err;
    return null;
  }
  try {
    const loaded = require(candidate);
    if (
      loaded === null ||
      typeof loaded !== 'object' ||
      typeof loaded.grepNative !== 'function' ||
      typeof loaded.globNative !== 'function' ||
      typeof loaded.SearchCancelToken !== 'function'
    ) {
      const err = new Error(`Native search binding at ${candidate} is missing required exports`);
      err.code = 'SEARCH_NATIVE_UNAVAILABLE';
      nativeLoadError = err;
      return null;
    }
    nativeBinding = loaded;
    return nativeBinding;
  } catch (error) {
    const err = new Error(
      `Failed to load native search binding for ${process.platform}-${process.arch}: ${error instanceof Error ? error.message : String(error)}`,
      { error },
    );
    err.code = 'SEARCH_NATIVE_UNAVAILABLE';
    nativeLoadError = err;
    return null;
  }
}

function requireNativeBinding() {
  const binding = loadNativeBinding();
  if (binding === null) {
    throw nativeLoadError ?? Object.assign(new Error('Native search binding is unavailable'), {
      code: 'SEARCH_NATIVE_UNAVAILABLE',
    });
  }
  return binding;
}

exports.isNativeSearchAvailable = function isNativeSearchAvailable() {
  return loadNativeBinding() !== null;
};

exports.getNativeSearchLoadError = function getNativeSearchLoadError() {
  loadNativeBinding();
  return nativeLoadError;
};

exports.grepNative = async function grepNative(options, signal) {
  const binding = requireNativeBinding();
  if (signal?.aborted) {
    return { aborted: true, timedOut: false, bufferTruncated: false };
  }
  const token = new binding.SearchCancelToken();
  const onAbort = () => {
    token.cancel();
  };
  if (signal !== undefined) {
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      token.cancel();
    }
  }
  try {
    return await binding.grepNative(options, token);
  } finally {
    if (signal !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
};

exports.globNative = async function globNative(options, signal) {
  const binding = requireNativeBinding();
  if (signal?.aborted) {
    return { aborted: true, timedOut: false, paths: [] };
  }
  const token = new binding.SearchCancelToken();
  const onAbort = () => {
    token.cancel();
  };
  if (signal !== undefined) {
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      token.cancel();
    }
  }
  try {
    return await binding.globNative(options, token);
  } finally {
    if (signal !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
};
