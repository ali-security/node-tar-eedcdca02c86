'use strict'

// this[BUFFER] is the remainder of a chunk if we're waiting for
// the full 512 bytes of a header to come in.  We will Buffer.concat()
// it to the next write(), which is a mem copy, but a small one.
//
// this[QUEUE] is a Yallist of entries that haven't been emitted
// yet this can only get filled up if the user keeps write()ing after
// a write() returns false, or does a write() with more than one entry
//
// We don't buffer chunks, we always parse them and either create an
// entry, or push it into the active entry.  The ReadEntry class knows
// to throw data away if .ignore=true
//
// Shift entry off the buffer when it emits 'end', and emit 'entry' for
// the next one in the list.
//
// At any time, we're pushing body chunks into the entry at WRITEENTRY,
// and waiting for 'end' on the entry at READENTRY
//
// ignored entries get .resume() called on them straight away

const warner = require('./warn-mixin.js')
const Header = require('./header.js')
const EE = require('events')
const Yallist = require('yallist')
const maxMetaEntrySize = 1024 * 1024
const Entry = require('./read-entry.js')
const Pax = require('./pax.js')
const zlib = require('minizlib')
const { nextTick } = require('process')

const gzipHeader = Buffer.from([0x1f, 0x8b])
const STATE = Symbol('state')
const WRITEENTRY = Symbol('writeEntry')
const READENTRY = Symbol('readEntry')
const NEXTENTRY = Symbol('nextEntry')
const PROCESSENTRY = Symbol('processEntry')
const EX = Symbol('extendedHeader')
const GEX = Symbol('globalExtendedHeader')
const META = Symbol('meta')
const EMITMETA = Symbol('emitMeta')
const BUFFER = Symbol('buffer')
const QUEUE = Symbol('queue')
const ENDED = Symbol('ended')
const EMITTEDEND = Symbol('emittedEnd')
const EMIT = Symbol('emit')
const UNZIP = Symbol('unzip')
const CONSUMECHUNK = Symbol('consumeChunk')
const CONSUMECHUNKSUB = Symbol('consumeChunkSub')
const CONSUMEBODY = Symbol('consumeBody')
const CONSUMEMETA = Symbol('consumeMeta')
const CONSUMEHEADER = Symbol('consumeHeader')
const CONSUMING = Symbol('consuming')
const BUFFERCONCAT = Symbol('bufferConcat')
const MAYBEEND = Symbol('maybeEnd')
const WRITING = Symbol('writing')
const ABORTED = Symbol('aborted')
const DONE = Symbol('onDone')
const SAW_VALID_ENTRY = Symbol('sawValidEntry')
const SAW_NULL_BLOCK = Symbol('sawNullBlock')
const SAW_EOF = Symbol('sawEOF')
const CLOSESTREAM = Symbol('closeStream')
const MAX_DECOMPRESSION_RATIO = 1000
const COMPRESSEDBYTESREAD = Symbol('compressedBytesRead')
const DECOMPRESSEDBYTESREAD = Symbol('decompressedBytesRead')
const CHECKDECOMPRESSIONRATIO = Symbol('checkDecompressionRatio')
const HELD = Symbol('held')
const PUMP = Symbol('pump')
const PUMPING = Symbol('pumping')
const FEED = Symbol('feed')
const STALLED = Symbol('stalled')
const HOLDHEADER = Symbol('holdHeader')
const ENDPENDING = Symbol('endPending')
const NEEDDRAIN = Symbol('needDrain')
const DRAINWAIT = Symbol('drainWait')
const ZLIB = Symbol('zlib')
const SETLIMIT = Symbol('setLimit')

// Compressed input is decompressed in slices of this size, and only
// while the consumer reads the entries. Then the output that is kept
// in memory at once is the output of one slice, and not of all the
// input of a write().
const SLICE = 16 * 1024

// minizlib keeps the zlib object of node in a property with a symbol
// key. Its _maxOutputLength stops the output of one write. It is not
// there on node versions that do not have the maxOutputLength option.
const zlibHandle = stream => {
  for (const s of Object.getOwnPropertySymbols(stream)) {
    const h = stream[s]
    if (h && typeof h._processChunk === 'function') {
      return h
    }
  }
  return null
}

const noop = _ => true

module.exports = warner(class Parser extends EE {
  constructor (opt) {
    opt = opt || {}
    super(opt)

    this.file = opt.file || ''

    // set to boolean false when an entry starts.  1024 bytes of \0
    // is technically a valid tarball, albeit a boring one.
    this[SAW_VALID_ENTRY] = null

    // these BADARCHIVE errors can't be detected early. listen on DONE.
    this.on(DONE, _ => {
      if (this[STATE] === 'begin' || this[SAW_VALID_ENTRY] === false) {
        // either less than 1 block of data, or all entries were invalid.
        // Either way, probably not even a tarball.
        this.warn('TAR_BAD_ARCHIVE', 'Unrecognized archive format')
      }
    })

    if (opt.ondone) {
      this.on(DONE, opt.ondone)
    } else {
      this.on(DONE, _ => {
        this.emit('prefinish')
        this.emit('finish')
        this.emit('end')
      })
    }

    this.strict = !!opt.strict
    this.maxDecompressionRatio =
      typeof opt.maxDecompressionRatio === 'number'
        ? opt.maxDecompressionRatio
        : MAX_DECOMPRESSION_RATIO
    this.maxMetaEntrySize = opt.maxMetaEntrySize || maxMetaEntrySize
    this.filter = typeof opt.filter === 'function' ? opt.filter : noop
    // Unlike gzip, brotli doesn't have any magic bytes to identify it
    // Users need to explicitly tell us they're extracting a brotli file
    // Or we infer from the file extension
    const isTBR = (opt.file && (
        opt.file.endsWith('.tar.br') || opt.file.endsWith('.tbr')))
    // if it's a tbr file it MIGHT be brotli, but we don't know until
    // we look at it and verify it's not a valid tar file.
    this.brotli = !opt.gzip && opt.brotli !== undefined ? opt.brotli
      : isTBR ? undefined
      : false

    // have to set this so that streams are ok piping into it
    this.writable = true
    this.readable = false

    this[QUEUE] = new Yallist()
    this[BUFFER] = null
    this[READENTRY] = null
    this[WRITEENTRY] = null
    this[STATE] = 'begin'
    this[META] = ''
    this[EX] = null
    this[GEX] = null
    this[ENDED] = false
    this[UNZIP] = null
    this[ABORTED] = false
    this[SAW_NULL_BLOCK] = false
    this[SAW_EOF] = false
    this[COMPRESSEDBYTESREAD] = 0
    this[DECOMPRESSEDBYTESREAD] = 0
    // the input that is not parsed yet, because the consumer does not
    // read the entries yet. GHSA-9hmx-4f52-v64x
    this[HELD] = []
    this[PUMPING] = false
    this[ENDPENDING] = false
    this[NEEDDRAIN] = false
    this[DRAINWAIT] = null
    this[ZLIB] = null

    this.on('end', () => this[CLOSESTREAM]())

    if (typeof opt.onwarn === 'function') {
      this.on('warn', opt.onwarn)
    }
    if (typeof opt.onentry === 'function') {
      this.on('entry', opt.onentry)
    }
  }

  [CONSUMEHEADER] (chunk, position) {
    if (this[SAW_VALID_ENTRY] === null) {
      this[SAW_VALID_ENTRY] = false
    }
    let header
    try {
      header = new Header(chunk, position, this[EX], this[GEX])
    } catch (er) {
      return this.warn('TAR_ENTRY_INVALID', er)
    }

    if (header.nullBlock) {
      if (this[SAW_NULL_BLOCK]) {
        this[SAW_EOF] = true
        // ending an archive with no entries.  pointless, but legal.
        if (this[STATE] === 'begin') {
          this[STATE] = 'header'
        }
        this[EMIT]('eof')
      } else {
        this[SAW_NULL_BLOCK] = true
        this[EMIT]('nullBlock')
      }
    } else {
      if (this[SAW_NULL_BLOCK] && header.cksumValid) {
        // Other tar programs stop reading at a lone null block.
        this.warn('TAR_BAD_ARCHIVE', 'entry after a lone null block', {
          header,
        })
      }
      this[SAW_NULL_BLOCK] = false
      if (!header.cksumValid) {
        this.warn('TAR_ENTRY_INVALID', 'checksum failure', { header })
      } else if (!header.path) {
        this.warn('TAR_ENTRY_INVALID', 'path is required', { header })
      } else {
        const type = header.type
        if (/^(Symbolic)?Link$/.test(type) && !header.linkpath) {
          this.warn('TAR_ENTRY_INVALID', 'linkpath required', { header })
        } else if (!/^(Symbolic)?Link$/.test(type) && header.linkpath) {
          this.warn('TAR_ENTRY_INVALID', 'linkpath forbidden', { header })
        } else {
          const entry = this[WRITEENTRY] = new Entry(header, this[EX], this[GEX])

          // we do this for meta & ignored entries as well, because they
          // are still valid tar, or else we wouldn't know to ignore them
          if (!this[SAW_VALID_ENTRY]) {
            if (entry.remain) {
              // this might be the one!
              const onend = () => {
                if (!entry.invalid) {
                  this[SAW_VALID_ENTRY] = true
                }
              }
              entry.on('end', onend)
            } else {
              this[SAW_VALID_ENTRY] = true
            }
          }

          if (entry.meta) {
            if (entry.size > this.maxMetaEntrySize) {
              entry.ignore = true
              this[EMIT]('ignoredEntry', entry)
              this[STATE] = 'ignore'
              entry.resume()
            } else if (entry.size > 0) {
              this[META] = ''
              entry.on('data', c => this[META] += c)
              this[STATE] = 'meta'
            }
          } else {
            this[EX] = null
            entry.ignore = entry.ignore || !this.filter(entry.path, entry)

            if (entry.ignore) {
              // probably valid, just not something we care about
              this[EMIT]('ignoredEntry', entry)
              this[STATE] = entry.remain ? 'ignore' : 'header'
              entry.resume()
            } else {
              if (entry.remain) {
                this[STATE] = 'body'
              } else {
                this[STATE] = 'header'
                entry.end()
              }

              if (!this[READENTRY]) {
                this[QUEUE].push(entry)
                this[NEXTENTRY]()
              } else {
                this[QUEUE].push(entry)
              }
            }
          }
        }
      }
    }
  }

  [CLOSESTREAM] () {
    nextTick(() => this.emit('close'))
  }

  [PROCESSENTRY] (entry) {
    let go = true

    if (!entry) {
      this[READENTRY] = null
      go = false
    } else if (Array.isArray(entry)) {
      this.emit.apply(this, entry)
    } else {
      this[READENTRY] = entry
      this.emit('entry', entry)
      if (!entry.emittedEnd) {
        entry.on('end', _ => this[NEXTENTRY]())
        go = false
      }
    }

    return go
  }

  [NEXTENTRY] () {
    do {} while (this[PROCESSENTRY](this[QUEUE].shift()))

    // the queue is shorter now, so parse the input that waited for it
    this[PUMP]()

    if (!this[QUEUE].length) {
      // At this point, there's nothing in the queue, but we may have an
      // entry which is being consumed (readEntry).
      // If we don't, then we definitely can handle more data.
      // If we do, and either it's flowing, or it has never had any data
      // written to it, then it needs more.
      // The only other possibility is that it has returned false from a
      // write() call, so we wait for the next drain to continue.
      const re = this[READENTRY]
      const drainNow = !re || re.flowing || re.size === re.remain
      if (drainNow) {
        // with held input, [PUMP] emits 'drain' when it is all parsed
        if (!this[WRITING] && !this[HELD].length) {
          this.emit('drain')
        }
      } else {
        re.once('drain', _ => !this[HELD].length && this.emit('drain'))
      }
    }
  }

  [CONSUMEBODY] (chunk, position) {
    // write up to but no  more than writeEntry.blockRemain
    const entry = this[WRITEENTRY]
    const br = entry.blockRemain
    const c = (br >= chunk.length && position === 0) ? chunk
      : chunk.slice(position, position + br)

    entry.write(c)

    if (!entry.blockRemain) {
      this[STATE] = 'header'
      this[WRITEENTRY] = null
      entry.end()
    }

    return c.length
  }

  [CONSUMEMETA] (chunk, position) {
    const entry = this[WRITEENTRY]
    const ret = this[CONSUMEBODY](chunk, position)

    // if we finished, then the entry is reset
    if (!this[WRITEENTRY]) {
      this[EMITMETA](entry)
    }

    return ret
  }

  [EMIT] (ev, data, extra) {
    if (!this[QUEUE].length && !this[READENTRY]) {
      this.emit(ev, data, extra)
    } else {
      this[QUEUE].push([ev, data, extra])
    }
  }

  [EMITMETA] (entry) {
    this[EMIT]('meta', this[META])
    switch (entry.type) {
      case 'ExtendedHeader':
      case 'OldExtendedHeader':
        this[EX] = Pax.parse(this[META], this[EX], false)
        break

      case 'GlobalExtendedHeader':
        this[GEX] = Pax.parse(this[META], this[GEX], true)
        break

      case 'NextFileHasLongPath':
      case 'OldGnuLongPath':
        this[EX] = this[EX] || Object.create(null)
        if (this[EX].path === null || this[EX].path === undefined) {
          this[EX].path = this[META].replace(/\0.*/s, '')
        }
        break

      case 'NextFileHasLongLinkpath':
        this[EX] = this[EX] || Object.create(null)
        if (this[EX].linkpath === null || this[EX].linkpath === undefined) {
          this[EX].linkpath = this[META].replace(/\0.*/s, '')
        }
        break

      /* istanbul ignore next */
      default: throw new Error('unknown meta: ' + entry.type)
    }
  }

  abort (error) {
    if (this[ABORTED]) {
      return
    }
    if (this[UNZIP]) {
      // fully nerf the decompressor and close its underlying binding
      const u = this[UNZIP]
      u.write = () => true
      u.end = () => u
      u.emit = () => false
      if (typeof u.destroy === 'function') {
        u.destroy()
      }
    }
    this[HELD].length = 0
    this[ABORTED] = true
    this.emit('abort', error)
    // always throws, even in non-strict mode
    this.warn('TAR_ABORT', error, { recoverable: false })
  }

  [CHECKDECOMPRESSIONRATIO] (length) {
    this[DECOMPRESSEDBYTESREAD] += length
    const ratio = this[DECOMPRESSEDBYTESREAD] / this[COMPRESSEDBYTESREAD]
    if (ratio > this.maxDecompressionRatio) {
      this.abort(new Error(`max decompression ratio exceeded: ${
        ratio.toFixed(2)} > ${this.maxDecompressionRatio}`))
      return false
    }
    return true
  }

  // Give zlib the output that the ratio allows for the input so far.
  // Then it stops in the slice that makes too much, before it makes
  // all of its output.
  [SETLIMIT] () {
    if (this[ZLIB]) {
      this[ZLIB]._maxOutputLength = Math.max(0,
        this.maxDecompressionRatio * this[COMPRESSEDBYTESREAD] -
        this[DECOMPRESSEDBYTESREAD])
    }
  }

  // true when the next block is a header, and an entry or an event that
  // the consumer has not read yet waits in the queue. Then the header
  // is not parsed, so the queue does not grow without limit, for
  // example with many entries that have no body.
  [HOLDHEADER] () {
    return !!this[QUEUE].length &&
      (this[STATE] === 'header' || this[STATE] === 'begin')
  }

  // true when more input would only be kept in memory: an entry or an
  // event waits in the queue, or the entry that is read now has more
  // unread data than a slice.
  [STALLED] () {
    const re = this[READENTRY]
    return !!this[QUEUE].length ||
      !!re && !re.flowing && re.bufferLength >= SLICE
  }

  // parse the held input, while the consumer reads the entries
  [PUMP] () {
    if (this[PUMPING]) {
      return
    }
    this[PUMPING] = true
    const writing = this[WRITING]
    this[WRITING] = true
    try {
      while (!this[ABORTED]) {
        if (this[STALLED]()) {
          // input that is not compressed takes no more memory when it
          // is parsed, so it waits only when the next block is a header.
          if (!this[UNZIP] && this[HELD].length && !this[HOLDHEADER]()) {
            this[FEED]()
          } else {
            break
          }
        } else if (this[BUFFER] &&
            this[BUFFER].length >= 512 &&
            !this[SAW_EOF]) {
          // the blocks that waited for the queue
          this[CONSUMECHUNK]()
        } else if (this[HELD].length) {
          this[FEED]()
        } else {
          break
        }
      }

      // end only when all of the input is parsed
      if (!this[HELD].length && !this[ABORTED]) {
        if (this[ENDPENDING]) {
          this[ENDPENDING] = false
          this[SETLIMIT]()
          this[UNZIP].end()
        } else if (this[ENDED]) {
          this[CONSUMECHUNK]()
        }
      }
    } finally {
      this[WRITING] = writing
      this[PUMPING] = false
    }

    if (this[ABORTED]) {
      return
    }
    const re = this[READENTRY]
    if (re && !this[QUEUE].length && this[STALLED]() &&
        this[DRAINWAIT] !== re) {
      // wait for the entry that is read now to want more data
      this[DRAINWAIT] = re
      re.once('drain', () => {
        if (this[DRAINWAIT] === re) {
          this[DRAINWAIT] = null
        }
        this[PUMP]()
      })
    }
    if (!this[HELD].length && this[NEEDDRAIN]) {
      this[NEEDDRAIN] = false
      this.emit('drain')
    }
  }

  // parse the next held chunk, or the next slice of it if it is
  // compressed
  [FEED] () {
    let chunk = this[HELD][0]
    if (this[UNZIP]) {
      if (chunk.length > SLICE) {
        this[HELD][0] = chunk.slice(SLICE)
        chunk = chunk.slice(0, SLICE)
      } else {
        this[HELD].shift()
      }
      this[COMPRESSEDBYTESREAD] += chunk.length
      this[SETLIMIT]()
      this[UNZIP].write(chunk)
    } else {
      this[HELD].shift()
      this[CONSUMECHUNK](chunk)
    }
  }

  write (chunk) {
    if (this[ABORTED]) {
      return
    }

    // first write, might be gzipped
    const needSniff = this[UNZIP] === null ||
      this.brotli === undefined && this[UNZIP] === false
    if (needSniff && chunk) {
      if (this[BUFFER]) {
        chunk = Buffer.concat([this[BUFFER], chunk])
        this[BUFFER] = null
      }
      if (chunk.length < gzipHeader.length) {
        this[BUFFER] = chunk
        return true
      }

      // look for gzip header
      for (let i = 0; this[UNZIP] === null && i < gzipHeader.length; i++) {
        if (chunk[i] !== gzipHeader[i]) {
          this[UNZIP] = false
        }
      }

      const maybeBrotli = this.brotli === undefined
      if (this[UNZIP] === false && maybeBrotli) {
        // read the first header to see if it's a valid tar file. If so,
        // we can safely assume that it's not actually brotli, despite the
        // .tbr or .tar.br file extension.
        // if we ended before getting a full chunk, yes, def brotli
        if (chunk.length < 512) {
          if (this[ENDED]) {
            this.brotli = true
          } else {
            this[BUFFER] = chunk
            return true
          }
        } else {
          // if it's tar, it's pretty reliably not brotli, chances of
          // that happening are astronomical.
          try {
            new Header(chunk.slice(0, 512))
            this.brotli = false
          } catch (_) {
            this.brotli = true
          }
        }
      }

      if (this[UNZIP] === null || (this[UNZIP] === false && this.brotli)) {
        const ended = this[ENDED]
        this[ENDED] = false
        this[UNZIP] = this[UNZIP] === null
          ? new zlib.Unzip()
          : new zlib.BrotliDecompress()
        this[ZLIB] = zlibHandle(this[UNZIP])
        this[UNZIP].on('data', chunk => {
          if (this[CHECKDECOMPRESSIONRATIO](chunk.length)) {
            this[CONSUMECHUNK](chunk)
          }
        })
        this[UNZIP].on('error', er => {
          if (er && er.code === 'ERR_BUFFER_TOO_LARGE' && this[ZLIB]) {
            // zlib stopped at the limit of [SETLIMIT], so it made at
            // least one byte more than the ratio allows.
            this[CHECKDECOMPRESSIONRATIO](
              Math.floor(this[ZLIB]._maxOutputLength) + 1)
          }
          this.abort(er)
        })
        this[UNZIP].on('end', _ => {
          this[ENDED] = true
          this[CONSUMECHUNK]()
        })
        // the decompressor ends when the held input is all written to it
        this[ENDPENDING] = ended
      }
    }

    // Hold the input, and parse it while the consumer reads the
    // entries. GHSA-9hmx-4f52-v64x
    this[NEEDDRAIN] = false
    if (chunk && chunk.length) {
      this[HELD].push(chunk)
    }
    this[PUMP]()

    // return false if there's held input or a queue, or if the current
    // entry isn't flowing
    const ret =
      this[HELD].length ? false :
      this[QUEUE].length ? false :
      this[READENTRY] ? this[READENTRY].flowing :
      true

    if (this[HELD].length) {
      // The writer can use the buffer again when write() returns, so
      // keep a copy of the part that is not parsed yet. The 'drain'
      // event comes when the held input is parsed.
      const last = this[HELD].length - 1
      this[HELD][last] = Buffer.from(this[HELD][last])
      this[NEEDDRAIN] = true
    } else if (!ret && !this[QUEUE].length) {
      // if we have no queue, then that means a clogged READENTRY
      this[READENTRY].once('drain', _ => this.emit('drain'))
    }

    return ret
  }

  [BUFFERCONCAT] (c) {
    if (c && !this[ABORTED]) {
      this[BUFFER] = this[BUFFER] ? Buffer.concat([this[BUFFER], c]) : c
    }
  }

  [MAYBEEND] () {
    if (this[ENDED] &&
        !this[EMITTEDEND] &&
        !this[ABORTED] &&
        !this[CONSUMING] &&
        // input that waits for the consumer is not parsed yet
        !this[HELD].length &&
        !(this[HOLDHEADER]() &&
          this[BUFFER] &&
          this[BUFFER].length >= 512 &&
          !this[SAW_EOF])) {
      this[EMITTEDEND] = true
      const entry = this[WRITEENTRY]
      if (entry && entry.blockRemain) {
        // truncated, likely a damaged file
        const have = this[BUFFER] ? this[BUFFER].length : 0
        this.warn('TAR_BAD_ARCHIVE', `Truncated input (needed ${
          entry.blockRemain} more bytes, only ${have} available)`, { entry })
        if (this[BUFFER]) {
          entry.write(this[BUFFER])
        }
        entry.end()
      }
      this[EMIT](DONE)
    }
  }

  [CONSUMECHUNK] (chunk) {
    if (this[CONSUMING]) {
      this[BUFFERCONCAT](chunk)
    } else if (!chunk && !this[BUFFER]) {
      this[MAYBEEND]()
    } else {
      this[CONSUMING] = true
      if (this[BUFFER]) {
        this[BUFFERCONCAT](chunk)
        const c = this[BUFFER]
        this[BUFFER] = null
        this[CONSUMECHUNKSUB](c)
      } else {
        this[CONSUMECHUNKSUB](chunk)
      }

      while (this[BUFFER] &&
          this[BUFFER].length >= 512 &&
          !this[ABORTED] &&
          !this[SAW_EOF] &&
          !this[HOLDHEADER]()) {
        const c = this[BUFFER]
        this[BUFFER] = null
        this[CONSUMECHUNKSUB](c)
      }
      this[CONSUMING] = false
    }

    if (!this[BUFFER] || this[ENDED]) {
      this[MAYBEEND]()
    }
  }

  [CONSUMECHUNKSUB] (chunk) {
    // we know that we are in CONSUMING mode, so anything written goes into
    // the buffer.  Advance the position and put any remainder in the buffer.
    let position = 0
    const length = chunk.length
    while (position + 512 <= length &&
        !this[ABORTED] &&
        !this[SAW_EOF] &&
        !this[HOLDHEADER]()) {
      switch (this[STATE]) {
        case 'begin':
        case 'header':
          this[CONSUMEHEADER](chunk, position)
          position += 512
          break

        case 'ignore':
        case 'body':
          position += this[CONSUMEBODY](chunk, position)
          break

        case 'meta':
          position += this[CONSUMEMETA](chunk, position)
          break

        /* istanbul ignore next */
        default:
          throw new Error('invalid state: ' + this[STATE])
      }
    }

    if (position < length) {
      if (this[BUFFER]) {
        this[BUFFER] = Buffer.concat([chunk.slice(position), this[BUFFER]])
      } else {
        this[BUFFER] = chunk.slice(position)
      }
    }
  }

  end (chunk) {
    if (!this[ABORTED]) {
      if (this[UNZIP]) {
        // the compressed bytes are counted when they are decompressed
        if (chunk && chunk.length) {
          this[HELD].push(chunk)
        }
        // end the decompressor when the held input is all written to it
        this[ENDPENDING] = true
        this[PUMP]()
      } else {
        this[ENDED] = true
        if (this.brotli === undefined) chunk = chunk || Buffer.alloc(0)
        this.write(chunk)
      }
    }
  }
})
