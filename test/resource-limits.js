'use strict'
// A small archive must not use memory or CPU without limit, stop
// the extraction, or crash the process. GHSA-343g-5v7x-x325,
// GHSA-25mm-r35j-6hgm, GHSA-72fp-85cc-g945.
const t = require('tap')
const fs = require('fs')
const { resolve } = require('path')
const Header = require('../lib/header.js')
const Unpack = require('../lib/unpack.js')
const UnpackSync = Unpack.Sync

const ent = (h, body = '') => {
  const data = Buffer.from(body)
  const block = Buffer.alloc(512)
  new Header(Object.assign({ mode: 0o644 }, h, { size: data.length }))
    .encode(block, 0)
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([block, data, pad])
}
const longLink = name =>
  ent(
    { path: '././@LongLink', type: 'NextFileHasLongLinkpath' },
    name + '\0'
  )
const EOA = Buffer.alloc(1024)

// an extraction that never ends fails the test, rather than leaving
// the rest of the tests waiting for it.
const STALL_TIMEOUT = 10000

const unpack = (t, chunks, sync, opt = {}) =>
  new Promise((res, rej) => {
    const cwd = opt.cwd || t.testdir()
    const warnings = []
    const timer = setTimeout(() =>
      rej(new Error('extraction did not end')), STALL_TIMEOUT)
    const u = new (sync ? UnpackSync : Unpack)(Object.assign({}, opt, {
      cwd,
      onwarn: (code, message) => {
        warnings.push([code, String(message)])
      },
    }))
    u.on('error', er => {
      clearTimeout(timer)
      rej(er)
    })
    u.on('end', () => {
      clearTimeout(timer)
      res({ cwd, warnings })
    })
    u.end(Buffer.concat(chunks.concat(EOA)))
  })

for (const sync of [false, true]) {
  t.test(sync ? 'sync' : 'async', async t => {
    t.test('reject a linkpath that is too deep', async t => {
      const { cwd, warnings } = await unpack(
        t,
        [
          longLink(new Array(1025).join('a/') + 'x'),
          ent({ path: 'ln', type: 'SymbolicLink', linkpath: 'p' }),
        ],
        sync
      )
      t.strictSame(warnings, [
        ['TAR_ENTRY_ERROR', 'linkpath excessively deep'],
      ])
      t.strictSame(fs.readdirSync(cwd), [])
    })

    t.test('a linkpath at the depth limit is allowed', async t => {
      const { cwd, warnings } = await unpack(
        t,
        [
          longLink(new Array(4).join('a/') + 'x'),
          ent({ path: 'ln', type: 'SymbolicLink', linkpath: 'p' }),
        ],
        sync,
        { maxDepth: 4 }
      )
      t.strictSame(warnings, [])
      t.ok(fs.lstatSync(resolve(cwd, 'ln')).isSymbolicLink())
    })

    const related = {
      'a link to its parent directory': {
        path: 'a/b',
        type: 'Link',
        linkpath: 'a',
      },
      'a symlink to its child': {
        path: 'a',
        type: 'SymbolicLink',
        linkpath: 'a/b',
      },
      'a symlink to its parent directory': {
        path: 'a/b',
        type: 'SymbolicLink',
        linkpath: 'a',
      },
      'a symlink to its own path': {
        path: 'a',
        type: 'SymbolicLink',
        linkpath: './a',
      },
    }
    for (const [name, header] of Object.entries(related)) {
      t.test(`extraction continues after ${name}`, async t => {
        const { cwd } = await unpack(
          t,
          [ent(header), ent({ path: 'after.txt', type: 'File' }, 'ok')],
          sync
        )
        t.equal(fs.readFileSync(resolve(cwd, 'after.txt'), 'utf8'), 'ok')
      })
    }

    t.test('the stream ends after an entry that fails', async t => {
      const { cwd, warnings } = await unpack(
        t,
        [
          ent({ path: 'l', type: 'Link', linkpath: 'missing' }),
          ent({ path: 'after.txt', type: 'File' }, 'ok'),
        ],
        sync
      )
      t.equal(warnings.length, 1)
      t.equal(warnings[0][0], 'TAR_ENTRY_ERROR')
      t.match(warnings[0][1], /^ENOENT/)
      t.equal(fs.readFileSync(resolve(cwd, 'after.txt'), 'utf8'), 'ok')
    })

    t.test('the stream ends after an entry that is skipped', async t => {
      const cwd = t.testdir({ f: 'old' })
      const { warnings } = await unpack(
        t,
        [ent({ path: 'f', type: 'File' }, 'new')],
        sync,
        { cwd, keep: true }
      )
      t.strictSame(warnings, [])
      t.equal(fs.readFileSync(resolve(cwd, 'f'), 'utf8'), 'old')
    })
  })
}
