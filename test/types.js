'use strict'
// not much to test here, just 2 maps.
const t = require('tap')
const types = require('../lib/types.js')
t.equal(types.name.get('0'), 'File')
t.equal(types.code.get('File'), '0')

// only file system entries can be the subject of extended headers
for (const code of ['0', '', '1', '2', '3', '4', '5', '6', '7', 'D']) {
  t.ok(types.normalFsTypes.has(code), `${code} is a normal fs type`)
}
for (const code of ['g', 'x', 'X', 'K', 'L', 'N', 'A', 'I', 'M', 'S', 'V']) {
  t.notOk(types.normalFsTypes.has(code), `${code} is not a normal fs type`)
}
