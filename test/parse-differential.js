'use strict'
// The parser must read an archive in the same way as other tar
// programs, so that a check of the archive with one tool holds for
// the other. These cases come from security reports.
const t = require('tap')
const fs = require('fs')
const { resolve } = require('path')
const create = require('../lib/create.js')
const Header = require('../lib/header.js')
const list = require('../lib/list.js')
const Parser = require('../lib/parse.js')
const Pax = require('../lib/pax.js')

const hdr = h => {
  const block = Buffer.alloc(512)
  new Header(Object.assign({ mode: 0o644, size: 0, uid: 501 }, h))
    .encode(block, 0)
  return block
}
const pad = data =>
  Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])
const ent = (h, body = '') => {
  const data = Buffer.from(body)
  return Buffer.concat([hdr(Object.assign({ size: data.length }, h)), pad(data)])
}
const file = (path, body = '') => ent({ path, type: 'File' }, body)
// One PAX record: "<length> <key>=<value>\n"
const rec = (k, v) => {
  const tail = Buffer.from(` ${k}=${v}\n`)
  let n = tail.length + 1
  while (String(n).length + tail.length !== n) {
    n = String(n).length + tail.length
  }
  return Buffer.concat([Buffer.from(String(n)), tail])
}
const pax = (kv, global = false) =>
  ent(
    {
      path: 'PaxHeader/p',
      type: global ? 'GlobalExtendedHeader' : 'ExtendedHeader',
    },
    Buffer.concat(kv.map(([k, v]) => rec(k, v)))
  )
const longPath = name =>
  ent({ path: '././@LongLink', type: 'NextFileHasLongPath' }, name + '\0')
const longLink = name =>
  ent(
    { path: '././@LongLink', type: 'NextFileHasLongLinkpath' },
    name + '\0'
  )
const EOA = Buffer.alloc(1024)

const parse = (chunks, strict = false) =>
  new Promise((res, rej) => {
    const entries = []
    const warnings = []
    const p = new Parser({
      strict,
      onwarn: (code, message) => {
        warnings.push([code, String(message)])
      },
      onentry: e => {
        entries.push({
          path: e.path,
          size: e.size,
          linkpath: e.linkpath,
          uid: e.uid,
          mtime: e.mtime,
        })
        e.resume()
      },
    })
    p.on('error', rej)
    p.on('end', () => res({ entries, warnings }))
    p.end(Buffer.concat(chunks.concat(EOA)))
  })
const paths = async chunks =>
  (await parse(chunks)).entries.map(e => e.path)

t.test('pending PAX fields apply to the next file entry only', async t => {
  t.test('PAX size=0 does not change a GNU long name entry', async t => {
    t.strictSame(
      await paths([
        pax([['size', '0']]),
        hdr({
          path: '././@LongLink',
          type: 'NextFileHasLongPath',
          size: 512,
        }),
        hdr({ path: 'payload-only.txt', type: 'File' }),
        file('real.txt'),
      ]),
      ['payload-only.txt']
    )
  })

  t.test('a large PAX size does not drop a GNU long name', async t => {
    const size = 1024 * 1024 + 1
    const { entries } = await parse([
      pax([['size', String(size)]]),
      longPath('long-name.txt'),
      file('raw-name.txt', 'a'.repeat(size)),
    ])
    t.equal(entries.length, 1)
    t.equal(entries[0].path, 'long-name.txt')
    t.equal(entries[0].size, size)
  })

  for (const type of [
    'ExtendedHeader',
    'GlobalExtendedHeader',
    'NextFileHasLongLinkpath',
  ]) {
    // a size bigger than maxMetaEntrySize would make the parser skip
    // the rest of the archive as the body of the meta entry
    for (const size of ['0', String(1024 * 1024 + 1)]) {
      t.test(`PAX size=${size} does not change a ${type} entry`, async t => {
        t.strictSame(
          await paths([
            pax([['size', size]]),
            hdr({ path: 'meta', type, size: 512 }),
            // The body of the meta entry. It is an entry if the parser
            // uses the PAX size for the meta entry.
            hdr({ path: 'hidden.txt', type: 'File' }),
            ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
          ]),
          ['l']
        )
      })
    }
  }

  t.test('a local size wins over a global size', async t => {
    const { entries } = await parse([
      pax([['size', '512']]),
      pax([['size', '0']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 512 }),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ])
    t.equal(entries.length, 1)
    t.equal(entries[0].path, 'carrier.txt')
    t.equal(entries[0].size, 512)
  })

  // the body of carrier.txt is a null block, then a header. If the
  // global size of 512 is used, then hidden.txt is an entry.
  const sizeConflict = [
    pax([['size', '1024']]),
    pax([['size', '512']], true),
    hdr({ path: 'carrier.txt', type: 'File', size: 1024 }),
    Buffer.alloc(512),
    hdr({ path: 'hidden.txt', type: 'File' }),
  ]

  t.test('a local size wins over a non-zero global size', async t => {
    const { entries } = await parse(sizeConflict)
    t.strictSame(entries.map(e => [e.path, e.size]), [['carrier.txt', 1024]])
  })

  t.test('an extended size does not change a directory entry', async t => {
    // the Header sets the size of a directory to 0, so its body is empty
    const { entries } = await parse([
      pax([['size', '512']]),
      hdr({ path: 'd/', type: 'Directory' }),
      file('f', 'x'),
    ])
    t.strictSame(entries.map(e => [e.path, e.size]), [['d/', 0], ['f', 1]])
  })

  const repack = async (t, chunks) => {
    const dir = t.testdir()
    const input = resolve(dir, 'in.tar')
    const output = resolve(dir, 'out.tar')
    fs.writeFileSync(input, Buffer.concat(chunks.concat(EOA)))
    const seen = []
    await create(
      {
        file: output,
        filter: p => {
          seen.push(p)
          return p !== 'hidden.txt'
        },
      },
      ['@' + input]
    )
    const written = []
    await list({ file: output, onentry: e => written.push(e.path) })
    t.strictSame(seen, ['carrier.txt'])
    t.strictSame(written, ['carrier.txt'])
  }

  t.test('a filter sees each entry that a repack writes', t =>
    repack(t, [
      pax([['size', '512']]),
      pax([['size', '0']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 512 }),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ]))

  t.test('a filter sees each entry that a repack writes, global size',
    t => repack(t, sizeConflict))

  t.test('a local value wins over a global value', async t => {
    const { entries } = await parse([
      pax([['uid', '1']]),
      pax([['uid', '2']], true),
      file('f'),
    ])
    t.equal(entries.length, 1)
    t.equal(entries[0].path, 'f')
    t.equal(entries[0].uid, 1)
  })

  t.test('a global linkpath is ignored', async t => {
    const { entries } = await parse([
      pax([['linkpath', '../../etc/passwd']], true),
      file('f'),
      ent({ path: 'l', type: 'SymbolicLink', linkpath: 'safe' }),
    ])
    t.strictSame(entries.map(e => [e.path, e.linkpath]), [
      ['f', ''],
      ['l', 'safe'],
    ])
  })
})

t.test('PAX records are framed by their length', async t => {
  t.test('a newline in a value does not start a record', async t => {
    t.strictSame(
      await paths([
        pax([['comment', 'x\n24 path=forged-name.txt']]),
        file('carrier.txt', 'DATA'),
      ]),
      ['carrier.txt']
    )
  })

  t.test('a path with a newline survives encode and parse', async t => {
    const path = 'é\n21 path=package.json\n'
    const parsed = Pax.parse(new Pax({ path }).encodeBody())
    t.equal(parsed.path, path)
  })

  for (const [name, body] of Object.entries({
    'no length': 'path=a\n',
    'length too long': '99 path=a\n',
    'length too short': '3 path=a\n',
    'no newline at the end of the record': '9 path=ab',
  })) {
    t.test(`stop at a record with ${name}`, async t => {
      const parsed = Pax.parse(
        rec('comment', 'ok') + body + rec('path', 'later')
      )
      t.equal(parsed.comment, 'ok')
      // an unset field is null
      t.equal(parsed.path, null)
    })
  }
})

t.test('a NUL ends a name, also before a line break', async t => {
  for (const br of ['\n', '\r', ' ', ' ']) {
    const name = `a\0b${br}c\0d`
    const code = br.codePointAt(0).toString(16)
    t.test(`GNU long path, break U+${code}`, async t => {
      t.strictSame(await paths([longPath(name), file('f')]), ['a'])
    })
    t.test(`GNU long linkpath, break U+${code}`, async t => {
      const { entries } = await parse([
        longLink(name),
        ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
      ])
      t.strictSame(entries.map(e => [e.path, e.linkpath]), [['l', 'a']])
    })
    t.test(`PAX path, break U+${code}`, async t => {
      t.strictSame(await paths([pax([['path', name]]), file('f')]), ['a'])
    })
    t.test(`ustar name, break U+${code}`, async t => {
      const block = hdr({ path: 'f', type: 'File' })
      block.write(name, 0)
      // write the checksum again for the new name
      block.fill(' ', 148, 156)
      const sum = block.reduce((a, b) => a + b, 0)
      block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
      t.strictSame(await paths([block]), ['a'])
    })
  }
})

t.test('PAX numbers are decimal digits only', async t => {
  t.test('a size with a leading zero is decimal', async t => {
    const { entries } = await parse([
      pax([['size', '0512']]),
      hdr({ path: 'README.md', type: 'File' }),
      hdr({ path: 'cover', type: 'File' }),
    ])
    t.strictSame(entries.map(e => [e.path, e.size]), [['README.md', 512]])
  })

  for (const v of ['Infinity', '1e30', '-5', '1.5', 'abc', '0x10', '']) {
    t.test(`ignore uid=${JSON.stringify(v)}`, async t => {
      const { entries } = await parse([pax([['uid', v]]), file('f')])
      t.equal(entries.length, 1)
      t.equal(entries[0].path, 'f')
      // t.same is a loose compare, so check the value strictly
      t.equal(entries[0].uid, 501)
    })
  }

  t.test('ignore a time that is not a number', async t => {
    const mtime = new Date('2001-02-03T04:05:06Z')
    const { entries } = await parse([
      pax([['mtime', 'abc']]),
      ent({ path: 'f', type: 'File', mtime }),
    ])
    t.equal(entries.length, 1)
    t.equal(entries[0].path, 'f')
    t.equal(entries[0].mtime.getTime(), mtime.getTime())
  })

  t.test('repack an archive that has uid=Infinity', async t => {
    const dir = t.testdir()
    const input = resolve(dir, 'in.tar')
    const output = resolve(dir, 'out.tar')
    fs.writeFileSync(
      input,
      Buffer.concat([
        pax([['uid', 'Infinity']]),
        file('a.txt', 'hello'),
        EOA,
      ])
    )
    await create({ file: output }, ['@' + input])
    const written = []
    await list({ file: output, onentry: e => written.push(e.path) })
    t.strictSame(written, ['a.txt'])
  })
})

t.test('an entry after a lone null block', async t => {
  const chunks = [
    file('index.js', 'first\n'),
    Buffer.alloc(512),
    file('index.js', 'second\n'),
  ]
  t.test('is read, with a warning', async t => {
    const { entries, warnings } = await parse(chunks)
    t.strictSame(entries.map(e => [e.path, e.size]), [
      ['index.js', 6],
      ['index.js', 7],
    ])
    t.strictSame(warnings, [
      ['TAR_BAD_ARCHIVE', 'entry after a lone null block'],
    ])
  })
  t.test('is an error in strict mode', async t => {
    await t.rejects(parse(chunks, true), {
      message: 'TAR_BAD_ARCHIVE: entry after a lone null block',
      tarCode: 'TAR_BAD_ARCHIVE',
    })
  })
})

t.test('a PAX name wins over a GNU long name', async t => {
  const link = ent({ path: 'l', type: 'SymbolicLink', linkpath: 'hdr' })
  t.test('PAX path, then GNU long path', async t => {
    t.strictSame(
      await paths([pax([['path', 'pax']]), longPath('gnu'), file('f')]),
      ['pax']
    )
  })
  t.test('GNU long path, then PAX path', async t => {
    t.strictSame(
      await paths([longPath('gnu'), pax([['path', 'pax']]), file('f')]),
      ['pax']
    )
  })
  t.test('PAX linkpath, then GNU long linkpath', async t => {
    const { entries } = await parse([
      pax([['linkpath', 'pax']]),
      longLink('gnu'),
      link,
    ])
    t.strictSame(entries.map(e => [e.path, e.linkpath]), [['l', 'pax']])
  })
  t.test('GNU long linkpath, then PAX linkpath', async t => {
    const { entries } = await parse([
      longLink('gnu'),
      pax([['linkpath', 'pax']]),
      link,
    ])
    t.strictSame(entries.map(e => [e.path, e.linkpath]), [['l', 'pax']])
  })
  t.test('GNU long path with a PAX header that has no path', async t => {
    t.strictSame(
      await paths([pax([['uid', '7']]), longPath('gnu'), file('f')]),
      ['gnu']
    )
  })
})
