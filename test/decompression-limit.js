'use strict'
// Decompressed data must not be kept in memory beyond what the
// consumer reads, and entries with no body must not pile up in the
// queue. GHSA-9hmx-4f52-v64x
const t = require('tap')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const Parse = require('../lib/parse.js')
const x = require('../lib/extract.js')
const list = require('../lib/list.js')
const makeTar = require('./make-tar.js')

// a test that never ends fails, rather than leaving the rest of the
// tests waiting for it.
const STALL_TIMEOUT = 60000
const failOnStall = t => {
  const timer = setTimeout(() => {
    t.fail('parsing did not end')
    t.end()
  }, STALL_TIMEOUT)
  t.teardown(() => clearTimeout(timer))
}

// 16 MiB that compresses about 25 times: mostly zeros, with one byte
// in each 64 that is not.
const MiB = 1024 * 1024
const data = Buffer.alloc(16 * MiB)
let seed = 1
for (let i = 0; i < data.length; i += 64) {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  data[i] = (seed >> 8) & 0xff
}

const queueOf = p =>
  p[Object.getOwnPropertySymbols(p).find(s => String(s) === 'Symbol(queue)')]

// node versions before 12.19 and 14.10 have no maxOutputLength, so zlib
// makes all of the output of a slice before the ratio is checked.
const hasMaxOutputLength = (() => {
  try {
    zlib.gunzipSync(zlib.gzipSync(Buffer.alloc(1024)), { maxOutputLength: 1 })
  } catch (er) {
    return er.code === 'ERR_BUFFER_TOO_LARGE'
  }
  return false
})()

t.test('the ratio limit stops the decompression early', {
  skip: !hasMaxOutputLength && 'no maxOutputLength on this node version',
}, t => {
  const size = 16 * MiB
  const bomb = makeTar([
    { path: 'bomb', type: 'File', size },
    Buffer.alloc(size),
    '',
    '',
  ])
  const max = 10
  // The output buffer that zlib fills now, and the one before it.
  const slack = 4 * 64 * 1024
  const cases = {
    gzip: [zlib.gzipSync(bomb), {}],
    brotli: [
      zlib.brotliCompressSync(bomb, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 },
      }),
      { brotli: true },
    ],
  }

  // the bytes of the output buffers that zlib makes while fn runs
  const countOutput = fn => {
    const { allocUnsafe } = Buffer
    let bytes = 0
    Buffer.allocUnsafe = n => {
      bytes += n
      return allocUnsafe(n)
    }
    try {
      fn()
    } finally {
      Buffer.allocUnsafe = allocUnsafe
    }
    return bytes
  }

  for (const [name, [data, opt]] of Object.entries(cases)) {
    t.test(name, t => {
      const allowed = data.length * max
      t.ok(allowed < size / 20, 'the archive is a bomb')
      const errors = []
      const p = new Parse(Object.assign({ maxDecompressionRatio: max }, opt))
      p.on('error', er => errors.push(er))
      p.on('entry', e => e.resume())
      // all of the input in one write
      const made = countOutput(() => p.end(data))
      t.equal(errors.length, 1, 'one error')
      t.match(errors[0], {
        tarCode: 'TAR_ABORT',
        message: /^max decompression ratio exceeded: \d+\.\d\d > 10$/,
      })
      t.ok(made <= allowed + slack, `zlib made ${made} bytes of output`)

      // With no limit, all of it is decompressed.
      let seen = 0
      const all = new Parse(Object.assign({
        maxDecompressionRatio: Infinity,
        onentry: e => e.on('data', c => (seen += c.length)),
      }, opt))
      all.on('end', () => {
        t.equal(seen, size)
        t.end()
      })
      all.end(data)
    })
  }
  t.end()
})

t.test('an entry that is not read does not get all of its data', t => {
  const gz = zlib.gzipSync(makeTar([
    { path: 'big', type: 'File', size: data.length },
    data,
    { path: 'after', type: 'File', size: 2 },
    'ok',
    '',
    '',
  ]))

  for (const how of ['paused', 'not read yet']) {
    t.test(how, t => {
      failOnStall(t)
      const p = new Parse()
      const entries = []
      p.on('entry', e => {
        entries.push(e)
        if (how === 'paused') {
          e.pause()
        }
      })
      let drained = false
      p.on('drain', () => (drained = true))
      // all of the input in one write
      t.equal(p.write(gz), false, 'the writer must wait')
      t.equal(entries.length, 1, 'one entry')
      const [big] = entries
      t.ok(big.bufferLength < 4 * MiB,
        `${big.bufferLength} unread bytes are kept`)
      t.equal(drained, false, 'no drain while the entry is not read')

      // when it is read, all of the data comes, in order, and then the
      // writer can go on
      const got = []
      p.on('entry', e => e.on('data', c => got.push(c)))
      p.once('drain', () => p.end())
      p.on('end', () => {
        t.equal(drained, true, 'drain when the input is parsed')
        t.same(entries.map(e => e.path), ['big', 'after'])
        const all = Buffer.concat(got)
        t.equal(all.length, data.length + 2)
        t.ok(all.slice(0, data.length).equals(data), 'the data is right')
        t.equal(all.slice(data.length).toString(), 'ok')
        t.end()
      })
      big.on('data', c => got.push(c))
    })
  }
  t.end()
})

t.test('entries with no body do not pile up in the queue', t => {
  const chunks = [{ path: 'first', type: 'File', size: 1 }, 'x']
  for (let i = 0; i < 20000; i++) {
    chunks.push({ path: `empty-${i}`, type: 'File', size: 0 })
  }
  chunks.push('', '')
  const tar = makeTar(chunks)
  const inputs = {
    uncompressed: tar,
    gzip: zlib.gzipSync(tar),
  }

  for (const [name, input] of Object.entries(inputs)) {
    t.test(name, t => {
      failOnStall(t)
      const p = new Parse()
      let first = null
      let count = 0
      p.on('entry', e => {
        count++
        if (!first) {
          // not read yet
          first = e
        } else {
          e.resume()
        }
      })
      p.end(input)
      t.equal(count, 1, 'the first entry is not read yet')
      const queued = queueOf(p).length
      t.ok(queued <= 1, `${queued} entries and events wait in the queue`)
      p.on('end', () => {
        t.equal(count, 20001, 'all of the entries')
        t.end()
      })
      first.resume()
    })
  }
  t.end()
})

t.test('extract and list an archive that is parsed in slices', t => {
  const entries = [
    { path: 'd/', type: 'Directory' },
    { path: 'd/big', type: 'File', size: data.length },
    data,
  ]
  for (let i = 0; i < 200; i++) {
    entries.push({ path: `d/empty-${i}`, type: 'File', size: 0 })
  }
  entries.push({ path: 'd/small', type: 'File', size: 5 }, 'hello', '', '')
  const dir = t.testdir({})
  const file = path.resolve(dir, 'archive.tgz')
  fs.writeFileSync(file, zlib.gzipSync(makeTar(entries)))

  const check = (t, cwd) => {
    t.ok(fs.readFileSync(path.resolve(cwd, 'd/big')).equals(data), 'big')
    t.equal(fs.readFileSync(path.resolve(cwd, 'd/small'), 'utf8'), 'hello')
    t.equal(fs.readdirSync(path.resolve(cwd, 'd')).length, 202)
  }

  t.test('async', async t => {
    failOnStall(t)
    const cwd = path.resolve(dir, 'async')
    fs.mkdirSync(cwd)
    await x({ file, cwd })
    check(t, cwd)
  })

  t.test('sync', async t => {
    const cwd = path.resolve(dir, 'sync')
    fs.mkdirSync(cwd)
    x({ file, cwd, sync: true })
    check(t, cwd)
  })

  t.test('list', async t => {
    failOnStall(t)
    const paths = []
    await list({ file, onentry: e => paths.push(e.path) })
    t.equal(paths.length, 203)
    t.equal(paths[paths.length - 1], 'd/small')
  })

  t.end()
})
