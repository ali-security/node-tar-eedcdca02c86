// on windows, either \ or / are valid directory separators.
// on unix, \ is a valid character in filenames.
// so, on windows, and only on windows, we replace all \ chars with /,
// so that we can use / as our one and only directory separator char.
// paths are always returned as strings, so a non-string value can't be
// mistaken for one, but a missing (null or undefined) path stays missing.

const platform = process.env.TESTING_TAR_FAKE_PLATFORM || process.platform
module.exports = platform !== 'win32'
  ? p => p === null || p === undefined ? p : String(p)
  : p => p === null || p === undefined ? p : String(p).replace(/\\/g, '/')
