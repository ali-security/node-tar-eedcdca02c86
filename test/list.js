'use strict'
const t = require('tap')
const list = require('../lib/list.js')
const path = require('path')
const fs = require('fs')
const mutateFS = require('mutate-fs')
const makeTar = require('./make-tar.js')
const Pax = require('../lib/pax.js')

t.test('basic', t => {
  const file = path.resolve(__dirname, 'fixtures/tars/long-paths.tar')
  const expect = require('./fixtures/parse/long-paths.json').filter(
    e => Array.isArray(e) && e[0] === 'entry'
  ).map(e => e[1].path)

  const check = (actual, t) => {
    t.same(actual, expect)
    return Promise.resolve(null)
  }

  ;[1000, null].forEach(maxReadSize => {
    t.test('file maxReadSize=' + maxReadSize, t => {
      t.test('sync', t => {
        const actual = []
        const onentry = entry => actual.push(entry.path)
        list({
          file: file,
          sync: true,
          onentry: onentry,
          maxReadSize: maxReadSize,
        })
        return check(actual, t)
      })

      t.test('async promise', t => {
        const actual = []
        const onentry = entry => actual.push(entry.path)
        return list({
          file: file,
          onentry: onentry,
          maxReadSize: maxReadSize,
        }).then(_ => check(actual, t))
      })

      t.test('async cb', t => {
        const actual = []
        const onentry = entry => actual.push(entry.path)
        list({
          file: file,
          onentry: onentry,
          maxReadSize: maxReadSize,
        }, er => {
          if (er) {
            throw er
          }
          check(actual, t)
          t.end()
        })
      })
      t.end()
    })
  })

  t.test('stream', t => {
    t.test('sync', t => {
      const actual = []
      const onentry = entry => actual.push(entry.path)
      const l = list({ sync: true, onentry: onentry })
      l.end(fs.readFileSync(file))
      return check(actual, t)
    })

    t.test('async', t => {
      const actual = []
      const onentry = entry => actual.push(entry.path)
      const l = list()
      l.on('entry', onentry)
      l.on('end', _ => check(actual, t).then(_ => t.end()))
      fs.createReadStream(file).pipe(l)
    })
    t.end()
  })

  t.test('no onentry function', t => list({ file: file }))

  t.test('limit to specific files', t => {
    const fileList = [
      'long-path/r/e/a/l/l/y/-/d/e/e/p/-/f/o/l/d/e/r/-/p/a/t',
      '170-byte-filename-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc///',
    ]

    const expect = [
      '170-byte-filename-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      'long-path/r/e/a/l/l/y/-/d/e/e/p/-/f/o/l/d/e/r/-/p/a/t/',
      'long-path/r/e/a/l/l/y/-/d/e/e/p/-/f/o/l/d/e/r/-/p/a/t/h/',
      'long-path/r/e/a/l/l/y/-/d/e/e/p/-/f/o/l/d/e/r/-/p/a/t/h/a.txt',
      'long-path/r/e/a/l/l/y/-/d/e/e/p/-/f/o/l/d/e/r/-/p/a/t/h/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      'long-path/r/e/a/l/l/y/-/d/e/e/p/-/f/o/l/d/e/r/-/p/a/t/h/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      'long-path/r/e/a/l/l/y/-/d/e/e/p/-/f/o/l/d/e/r/-/p/a/t/h/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      'long-path/r/e/a/l/l/y/-/d/e/e/p/-/f/o/l/d/e/r/-/p/a/t/h/Ω.txt',
    ]

    t.test('no filter function', t => {
      const check = _ => t.same(actual, expect)
      const actual = []
      return list({
        file: file,
        onentry: entry => actual.push(entry.path),
      }, fileList).then(check)
    })

    t.test('no filter function, stream', t => {
      const check = _ => t.same(actual, expect)
      const actual = []
      const onentry = entry => actual.push(entry.path)
      fs.createReadStream(file).pipe(list(fileList)
        .on('entry', onentry)
        .on('end', _ => {
          check()
          t.end()
        }))
    })

    t.test('filter function', t => {
      const check = _ => t.same(actual, expect.slice(0, 1))
      const actual = []
      return list({
        file: file,
        filter: path => path === expect[0],
        onentry: entry => actual.push(entry.path),
      }, fileList).then(check)
    })

    return t.test('list is unmunged', t => {
      t.same(fileList, [
        'long-path/r/e/a/l/l/y/-/d/e/e/p/-/f/o/l/d/e/r/-/p/a/t',
        '170-byte-filename-cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc///',
      ])
      t.end()
    })
  })

  t.end()
})

t.test('bad args', t => {
  t.throws(_ => list({ file: __filename, sync: true }, _ => _),
    new TypeError('callback not supported for sync tar functions'))
  t.throws(_ => list(_ => _),
    new TypeError('callback only supported with file option'))
  t.end()
})

t.test('stat fails', t => {
  const poop = new Error('poop')
  t.teardown(mutateFS.statFail(poop))
  t.test('sync', t => {
    t.plan(1)
    t.throws(_ => list({ file: __filename, sync: true }), poop)
  })
  t.test('cb', t => {
    t.plan(1)
    list({ file: __filename }, er => t.equal(er, poop))
  })
  t.test('promise', t => {
    t.plan(1)
    list({ file: __filename }).catch(er => t.equal(er, poop))
  })
  t.end()
})

t.test('read fail', t => {
  t.test('sync', t => {
    const poop = new Error('poop')
    t.teardown(mutateFS.fail('read', poop))
    t.plan(1)
    t.throws(_ => list({
      file: __filename,
      sync: true,
      maxReadSize: 10,
    }), poop)
  })
  t.test('cb', t => {
    const poop = new Error('poop')
    t.teardown(mutateFS.fail('read', poop))
    t.plan(1)
    list({ file: __filename }, er => t.equal(er, poop))
  })
  t.test('promise', t => {
    const poop = new Error('poop')
    t.teardown(mutateFS.fail('read', poop))
    t.plan(1)
    list({ file: __filename }).catch(er => t.equal(er, poop))
  })
  t.end()
})

t.test('noResume option', t => {
  const file = path.resolve(__dirname, 'fixtures/tars/file.tar')
  t.test('sync', t => {
    let e
    list({
      file: file,
      onentry: entry => {
        e = entry
        process.nextTick(_ => {
          t.notOk(entry.flowing)
          entry.resume()
        })
      },
      sync: true,
      noResume: true,
    })
    t.ok(e)
    t.notOk(e.flowing)
    e.on('end', _ => t.end())
  })

  t.test('async', t => list({
    file: file,
    onentry: entry => {
      process.nextTick(_ => {
        t.notOk(entry.flowing)
        entry.resume()
      })
    },
    noResume: true,
  }))

  t.end()
})

t.test('files filter looks at each parent directory', t => {
  const filter = list(['x', '/abs/dir', 'p//q']).filter
  t.equal(filter('x/y', {}), true)
  const deep = 'a/'.repeat(150) + 'b'
  t.equal(filter('x/' + deep, {}), true)
  t.equal(filter('/abs/dir/' + deep, {}), true)
  t.equal(filter('y/' + deep, {}), false)
  t.equal(filter('/abs/' + deep, {}), false)
  t.equal(filter('p//q/r', {}), true)
  t.equal(filter('p/q/r', {}), false)

  const pax = p => new Pax({ path: p }, false).encode()
  const input = makeTar([
    pax('x/' + deep),
    { path: 'f', type: 'File', size: 4 },
    'deep',
    pax('y/' + deep),
    { path: 'g', type: 'File', size: 0 },
    '',
    '',
  ])

  t.test('stream', t => {
    const found = []
    list({ onentry: entry => found.push(entry.path) }, ['x']).end(input)
    t.strictSame(found, ['x/' + deep])
    t.end()
  })

  t.test('file sync', t => {
    const dir = t.testdir({ 'deep.tar': input })
    const found = []
    list({
      file: path.resolve(dir, 'deep.tar'),
      sync: true,
      onentry: entry => found.push(entry.path),
    }, ['x'])
    t.strictSame(found, ['x/' + deep])
    t.end()
  })

  t.test('file async', t => {
    const dir = t.testdir({ 'deep.tar': input })
    const found = []
    return list({
      file: path.resolve(dir, 'deep.tar'),
      onentry: entry => found.push(entry.path),
    }, ['x']).then(() => t.strictSame(found, ['x/' + deep]))
  })

  t.end()
})

t.test('files filter of a very long path is fast', t => {
  const filter = list(['x']).filter
  const long = 'a/'.repeat(500000)
  t.equal(filter('x/' + long + 'b', {}), true)
  t.equal(filter('y/' + long + 'b', {}), false)
  t.equal(filter('/x/' + long + 'b', {}), false)
  t.end()
})

t.test('files filter of a very deep archive path does not recurse', t => {
  // a GNU long path of 100000 levels is still under maxMetaEntrySize
  const deep = 'a/'.repeat(100000) + 'b'
  const longPath = p => [
    { path: '././@LongLink', type: 'NextFileHasLongPath', size: p.length },
    p,
  ]
  const input = makeTar([
    ...longPath('y/' + deep),
    { path: 'placeholder-y', type: 'File', size: 1 },
    'y',
    ...longPath('x/' + deep),
    { path: 'placeholder-x', type: 'File', size: 1 },
    'x',
    '',
    '',
  ])
  const found = []
  list({ onentry: entry => found.push(entry.path) }, ['x']).end(input)
  t.strictSame(found, ['x/' + deep])
  t.end()
})
