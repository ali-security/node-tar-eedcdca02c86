'use strict'
const t = require('tap')
const fs = require('fs')
const { resolve } = require('path')
const Header = require('../lib/header.js')
const Pax = require('../lib/pax.js')
const x = require('../lib/extract.js')
const normPath = require('../lib/normalize-windows-path.js')
const stripAbsolutePath = require('../lib/strip-absolute-path.js')

const targetSym = '/some/absolute/path'
const absoluteWithDotDot = '/../a/target'

// windows reports symlink targets with \ separators
const slash = p => p.replace(/\\/g, '/')

const block = h => {
  const buf = Buffer.alloc(512)
  new Header(h).encode(buf, 0)
  return buf
}

const getExploitTar = dir => {
  const chunks = []

  // the linkpath can be longer than a plain header can hold, so it is
  // put in a pax header as well.
  const hardLinkpath = resolve(dir, 'secret.txt')
  chunks.push(new Pax({
    path: 'exploit_hard',
    linkpath: hardLinkpath,
  }).encode())
  chunks.push(block({
    path: 'exploit_hard',
    type: 'Link',
    size: 0,
    linkpath: hardLinkpath,
  }))

  chunks.push(block({
    path: 'exploit_sym',
    type: 'SymbolicLink',
    size: 0,
    linkpath: targetSym,
  }))

  chunks.push(block({
    path: 'secret.txt',
    type: 'SymbolicLink',
    linkpath: '../secret.txt',
  }))

  chunks.push(block({
    path: 'a/',
    type: 'Directory',
    mode: 0o755,
  }))

  chunks.push(block({
    path: 'a/link',
    type: 'SymbolicLink',
    linkpath: absoluteWithDotDot,
  }))

  chunks.push(Buffer.alloc(1024))
  return Buffer.concat(chunks)
}

const extract = async (t, sync) => {
  const dir = t.testdir({
    'secret.txt': 'ORIGINAL DATA',
    out: {},
  })
  const out = resolve(dir, 'out')
  const file = resolve(dir, 'exploit.tar')
  fs.writeFileSync(file, getExploitTar(dir))
  const warnings = []
  await x({
    cwd: out,
    file,
    sync,
    preservePaths: false,
    onwarn: (c, m) => warnings.push([c, m]),
  })
  return { dir, out, warnings }
}

for (const sync of [false, true]) {
  t.test(sync ? 'sync' : 'async', async t => {
    t.test('hardlink escape does not clobber target', async t => {
      const { dir, out } = await extract(t, sync)
      fs.writeFileSync(resolve(out, 'exploit_hard'), 'OVERWRITTEN')
      t.equal(
        fs.readFileSync(resolve(dir, 'secret.txt'), 'utf8'),
        'ORIGINAL DATA'
      )
    })

    t.test('symlink escapes are sanitized', async t => {
      const { out } = await extract(t, sync)
      const target = fs.readlinkSync(resolve(out, 'exploit_sym'))
      t.not(target, targetSym)
      t.equal(slash(target), 'some/absolute/path')
      t.throws(() => fs.lstatSync(resolve(out, 'secret.txt')), {
        code: 'ENOENT',
      })
    })

    t.test('absolute symlink with .. has prefix stripped', async t => {
      const { out } = await extract(t, sync)
      t.equal(
        slash(fs.readlinkSync(resolve(out, 'a/link'))),
        '../a/target',
        'symlink target should be normalized'
      )
    })

    t.test('warnings', async t => {
      const { dir, warnings } = await extract(t, sync)
      const [hardRoot] = stripAbsolutePath(
        normPath(resolve(dir, 'secret.txt')))
      // the order of async warnings can vary
      const found = warnings.map(([c, m]) =>
        [c, /^ENOENT/.test(m) ? 'ENOENT' : m]).sort()
      t.strictSame(found, [
        // the hardlink target is now inside the cwd, where it is missing
        ['TAR_ENTRY_ERROR', 'ENOENT'],
        ['TAR_ENTRY_ERROR', 'linkpath escapes extraction directory'],
        ['TAR_ENTRY_INFO', 'stripping / from absolute linkpath'],
        ['TAR_ENTRY_INFO', 'stripping / from absolute linkpath'],
        ['TAR_ENTRY_INFO', `stripping ${hardRoot} from absolute linkpath`],
      ].sort())
    })
  })
}
