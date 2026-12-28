import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { after, before, beforeEach, describe, test } from 'node:test'

import type { SendMailOptions } from 'nodemailer'

import { galantis, GalantisError, type GalantisOptions } from '../dist/index.js'
import { error, ID, refused, standIn } from './stand-in.mts'

// `npm run test:10` runs the same tests with Nodemailer 10.
const { default: nodemailer } = (await import(process.env.NODEMAILER ?? 'nodemailer')) as typeof import('nodemailer')

let api: Awaited<ReturnType<typeof standIn>>
before(async () => {
  api = await standIn()
})
after(() => api.close())
beforeEach(() => api.reset())

const transporter = (options: Partial<GalantisOptions> = {}, defaults: SendMailOptions = {}) =>
  nodemailer.createTransport(galantis({ apiKey: 'gk_test', baseUrl: api.baseUrl, ...options }), defaults)
const order: SendMailOptions = {
  from: 'Your Shop <orders@news.yourshop.com>',
  to: 'Ada <ada@example.com>',
  subject: 'Your order 1001 is packed',
  text: 'It leaves today.',
}
const send = (more: SendMailOptions = {}, options: Partial<GalantisOptions> = {}) =>
  transporter(options).sendMail({ ...order, ...more })
const body = (at = 0) => api.calls[at]?.body ?? {}
const key = (at = 0) => api.calls[at]?.headers['idempotency-key']
const picture = Buffer.from('89504e470d0a1a0a', 'hex')

const isError = (code: string, reason: string, words: RegExp, permanent = true) => (thrown: unknown) => {
  assert.ok(thrown instanceof GalantisError, String(thrown))
  assert.deepEqual([thrown.code, thrown.reason, thrown.permanent], [code, reason, permanent])
  assert.match(thrown.message, words)
  assert.ok(thrown.message.includes(thrown.fix))
  return true
}

test('an email goes in one call, and the answer is that of a transport', async () => {
  const info = await send()
  assert.deepEqual(body(), {
    channel: 'email',
    to: 'ada@example.com',
    from: 'Your Shop <orders@news.yourshop.com>',
    subject: 'Your order 1001 is packed',
    text: 'It leaves today.',
    category: 'transactional',
  })
  assert.deepEqual(info, {
    messageId: ID,
    envelope: { from: 'orders@news.yourshop.com', to: ['ada@example.com'] },
    accepted: ['ada@example.com'],
    rejected: [],
    response: 'queued',
    replayed: false,
  })
  assert.equal(api.calls.length, 1)
})

test('each call says which package and version it comes from', async () => {
  await send()
  const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(api.calls[0]?.headers['galantis-client'], `nodemailer/${version}`)
  assert.equal(name, 'nodemailer-galantis-transport')
  assert.equal(galantis({ apiKey: 'gk_test' }).version, version)
})

test('it works with require and with a callback', async () => {
  const loaded = createRequire(import.meta.url)('../dist/index.js') as typeof import('../dist/index.js')
  const mailer = nodemailer.createTransport(loaded.galantis({ apiKey: 'gk_test', baseUrl: api.baseUrl }))
  const id = await new Promise((done, fail) =>
    mailer.sendMail(order, (failed, info) => (failed ? fail(failed) : done(info.messageId))),
  )
  assert.equal(id, ID)
  const refusal = await new Promise((done) => mailer.sendMail({ ...order, to: '' }, (failed) => done(failed)))
  assert.ok(refusal instanceof Error)
})

describe('the people', () => {
  test('cc, bcc and replyTo go along, and all are accepted', async () => {
    const info = await send({
      cc: ['Sam <sam@example.com>', { name: 'Kim', address: 'kim@example.com' }],
      bcc: 'archive@yourshop.com',
      replyTo: '"Help, Your Shop" <help@yourshop.com>',
    })
    assert.deepEqual(body().cc, ['sam@example.com', 'kim@example.com'])
    assert.deepEqual(body().bcc, ['archive@yourshop.com'])
    assert.equal(body().reply_to, '"Help, Your Shop" <help@yourshop.com>')
    assert.deepEqual(info.accepted, ['ada@example.com', 'sam@example.com', 'kim@example.com', 'archive@yourshop.com'])
  })

  test('two people in to are an error that says where the second goes', async () => {
    await assert.rejects(
      send({ to: ['ada@example.com', 'sam@example.com'] }),
      isError('EENVELOPE', 'email_invalid', /2 people in `to`.*`cc`.*once for each person/),
    )
    assert.equal(api.calls.length, 0)
  })

  test('nobody in to is an error', () =>
    assert.rejects(
      send({ to: undefined, bcc: 'sam@example.com' }),
      isError('EENVELOPE', 'email_invalid', /nobody in `to`/),
    ))

  test('two addresses to answer to are an error', () =>
    assert.rejects(send({ replyTo: 'a@yourshop.com, b@yourshop.com' }), isError('EENVELOPE', 'email_invalid', /`replyTo`/)))

  test('without a from the API takes your default sender', async () => {
    await send({ from: undefined })
    assert.equal('from' in body(), false)
  })
})

describe('the category', () => {
  test('comes from the options', async () => {
    await send({}, { category: 'authentication' })
    assert.equal(body().category, 'authentication')
  })

  test('one email can say another, in a header that does not travel', async () => {
    await send({ headers: { 'X-Galantis-Category': 'marketing', 'X-Order': 1001, 'X-None': undefined } as never }, { category: 'authentication' })
    assert.equal(body().category, 'marketing')
    assert.deepEqual(body().headers, { 'X-Order': '1001' })
  })
})

describe('files', () => {
  test('a Buffer, a text, a base64 text, a stream and a path go as their bytes', async () => {
    await send({
      attachments: [
        { filename: 'a.bin', content: Buffer.from('one') },
        { filename: 'b.txt', content: 'twö' },
        { filename: 'c.pdf', content: Buffer.from('three').toString('base64'), encoding: 'base64' },
        { filename: 'd.csv', content: Readable.from([Buffer.from('four')]), contentType: 'text/csv; charset=utf-8' },
        { path: new URL('./schema.json', import.meta.url).pathname.replaceAll('%20', ' ') },
      ],
    })
    const files = body().attachments as Record<string, string>[]
    const read = files.map(({ content }) => Buffer.from(content ?? '', 'base64').toString())
    assert.deepEqual(read.slice(0, 4), ['one', 'twö', 'three', 'four'])
    assert.equal(read[4], readFileSync(new URL('./schema.json', import.meta.url), 'utf8'))
    assert.deepEqual(files.map(({ filename }) => filename), ['a.bin', 'b.txt', 'c.pdf', 'd.csv', 'schema.json'])
    // A type that Nodemailer guesses is not sent: the API reads the file itself.
    assert.deepEqual(files.map((file) => file.content_type), [undefined, undefined, undefined, 'text/csv; charset=utf-8', undefined])
  })

  test('disableFileAccess holds', async () => {
    await assert.rejects(send({ disableFileAccess: true, attachments: [{ path: '/etc/hosts' }] }), /File access rejected/)
    assert.equal(api.calls.length, 0)
  })

  test('a picture in the html goes with its cid', async () => {
    await send({ html: '<img src="cid:logo">', attachments: [{ filename: 'logo.png', content: picture, cid: 'logo' }] })
    assert.equal(body().html, '<img src="cid:logo">')
    assert.equal(body().attachments[0].content_id, 'logo')
  })

  test('an empty file is an error', async () => {
    for (const content of ['', Buffer.alloc(0)])
      await assert.rejects(send({ attachments: [{ filename: 'a.txt', content }] }), isError('EMESSAGE', 'email_invalid', /`a.txt` is empty/))
    assert.equal(api.calls.length, 0)
  })
})

describe('sent again', () => {
  test('with the same messageId the person gets it once', async () => {
    const mail = { messageId: '<order-1001-packed@yourshop.com>', attachments: [{ filename: 'a.txt', content: 'one' }] }
    assert.equal((await send(mail)).replayed, false)
    assert.equal((await send(mail)).replayed, true)
    assert.equal(key(0), key(1))
    // A digest, as an id can hold an address.
    assert.match(String(key()), /^[0-9a-f]{64}$/)
    assert.equal(api.sent(), 1)
  })

  test('a picture that stands in the html as data does not make it another email', async () => {
    const data = `<img src="data:image/png;base64,${picture.toString('base64')}">`
    const mail = { messageId: '<order-1001-packed@yourshop.com>', attachDataUrls: true, html: data + data }
    await send(mail)
    assert.equal((await send(mail)).replayed, true)
    const [file, ...others] = body().attachments
    assert.equal(others.length, 0)
    assert.equal(body().html, `<img src="cid:${file.content_id}">`.repeat(2))
  })

  test('one messageId for two people is two emails', async () => {
    await send({ headers: { 'Message-ID': '<order-1001@yourshop.com>' } })
    await send({ messageId: '<order-1001@yourshop.com>', to: 'sam@example.com' })
    assert.notEqual(key(0), key(1))
    assert.equal('headers' in body(), false)
  })

  test('without a messageId each sendMail is an email of its own', async () => {
    await send()
    await send()
    assert.notEqual(key(0), key(1))
    assert.equal(api.sent(), 2)
  })

  test('a key of your own goes as it is, and one in another form is an error', async () => {
    await send({ messageId: '<a@yourshop.com>', headers: { 'X-Galantis-Idempotency-Key': 'order-1001-packed' } })
    assert.equal(key(), 'order-1001-packed')
    await assert.rejects(
      send({ headers: { 'X-Galantis-Idempotency-Key': 'short' } }),
      isError('EMESSAGE', 'email_invalid', /8 to 128/),
    )
  })

  test('a connection that broke is tried again under the same key', async () => {
    api.next.push('cut')
    const info = await send()
    assert.equal(info.replayed, true)
    assert.equal(key(0), key(1))
    assert.equal(api.sent(), 1)
  })
})

describe('headers', () => {
  test('inReplyTo, references, priority and tags go where the API has them', async () => {
    await send({
      inReplyTo: '<one@example.com>',
      references: ['<one@example.com>', '<two@example.com>'],
      priority: 'high',
      headers: { 'X-Galantis-Tag-order': '1001' },
    })
    assert.deepEqual(body().headers, {
      'In-Reply-To': '<one@example.com>',
      References: '<one@example.com> <two@example.com>',
      Importance: 'high',
    })
    assert.deepEqual(body().tags, [{ name: 'order', value: '1001' }])
  })

  test('a header with two values, or one of ours we do not know, is an error', async () => {
    await assert.rejects(send({ headers: { 'X-A': ['1', '2'] } }), isError('EMESSAGE', 'email_invalid', /2 values/))
    await assert.rejects(send({ headers: { 'X-Galantis-Kategorie': 'a' } }), isError('EMESSAGE', 'email_invalid', /no header of this/))
    await assert.rejects(send({ headers: { 'X-A': '1', 'x-a': '2' } }), isError('EMESSAGE', 'email_invalid', /stands twice/))
  })
})

test('what the API has no field for is an error that names it, and not left out in silence', async () => {
  const fields: SendMailOptions = {
    alternatives: [{ content: 'a', contentType: 'text/x-a' }],
    amp: '<html amp4email></html>',
    dkim: { domainName: 'yourshop.com', keySelector: 'a', privateKey: 'b' },
    envelope: { from: 'a@yourshop.com', to: 'b@example.com' },
    icalEvent: { content: 'BEGIN:VCALENDAR' },
    list: { unsubscribe: 'https://yourshop.com' },
    raw: 'Subject: a\r\n\r\nb',
    sender: 'a@yourshop.com',
    watchHtml: '<b>a</b>',
  }
  for (const [field, value] of Object.entries(fields))
    await assert.rejects(send({ [field]: value }), isError('EMESSAGE', 'email_invalid', new RegExp(`no field for \`${field}\``)))
  await assert.rejects(send({ attachments: [{ raw: 'a' }] }), isError('EMESSAGE', 'email_invalid', /`raw`/))
  await assert.rejects(send({ text: undefined }), isError('EMESSAGE', 'email_invalid', /no words/))
  assert.equal(api.calls.length, 0)
})

describe('a refusal', () => {
  test('of a person is an EENVELOPE with our reason, the fix and the id', async () => {
    await assert.rejects(send({ to: 'suppressed@test.galantisemail.com' }), (thrown: GalantisError) => {
      isError('EENVELOPE', 'recipient_suppressed', /^recipient_suppressed: Stop sending to this address\. https:/)(thrown)
      assert.deepEqual([thrown.id, thrown.status], [ID, 202])
      return true
    })
  })

  test('of a copy says which one', async () => {
    api.next.push(refused('suppression', 'recipient_suppressed', 'Stop.', { refused_recipient: '/bcc/0' }))
    await assert.rejects(send({ bcc: 'sam@example.com' }), isError('EENVELOPE', 'recipient_suppressed', /`\/bcc\/0`, and nobody/))
  })

  test('of your plan is an EMESSAGE', async () => {
    api.next.push(refused('entitlement', 'engine_plan_limit_reached', 'Choose a larger plan.'))
    await assert.rejects(send(), isError('EMESSAGE', 'engine_plan_limit_reached', /larger plan/))
  })

  test('of the sender is an EENVELOPE, and of the key an EAUTH', async () => {
    api.next.push(error(422, 'validation_failed', 'sending_domain_unverified', 'Verify the domain.', '/from'))
    await assert.rejects(send(), isError('EENVELOPE', 'sending_domain_unverified', /Verify the domain/))
    await assert.rejects(send({}, { apiKey: 'gk_other' }), isError('EAUTH', 'unauthenticated', /Copy the key/))
    assert.equal(api.calls.length, 2)
  })

  test('that can pass is tried again, and says so when it does not', async () => {
    const busy = { ...error(503, 'service_unavailable', 'busy', 'Send it again.'), headers: { 'Retry-After': '0' } }
    api.next.push(busy)
    assert.equal((await send()).response, 'queued')
    api.next.push(busy, busy)
    await assert.rejects(send({}, { maxRetries: 1 }), isError('EMESSAGE', 'busy', /again/, false))
  })

  test('that asks to wait for long is an error at once', async () => {
    api.next.push({ ...error(429, 'too_many_requests', 'rate_limited', 'Wait.'), headers: { 'Retry-After': '900' } })
    await assert.rejects(send(), isError('EMESSAGE', 'rate_limited', /Wait/, false))
    assert.equal(api.calls.length, 1)
  })

  test('from something that is not our API is no refusal', async () => {
    for (const other of ['<html>', { ok: true }]) {
      api.next.push({ status: 200, body: other })
      await assert.rejects(send(), isError('ECONNECTION', 'answer_unreadable', /not one of the API/))
    }
    api.next.push({ status: 404, body: '<html>' })
    await assert.rejects(send(), isError('ECONNECTION', 'answer_unreadable', /not one of the API/))
    api.next.push({ status: 302, body: '', headers: { Location: 'https://example.com' } })
    await assert.rejects(send(), isError('ECONNECTION', 'answer_unreadable', /302/))
  })

  test('no answer is an ECONNECTION', async () => {
    const options = { baseUrl: 'http://127.0.0.1:1', maxRetries: 0 }
    await assert.rejects(send({}, options), isError('ECONNECTION', 'connection_failed', /not reached/, false))
  })
})

describe('the options', () => {
  test('without a key the app starts, and each email is an error', async () => {
    const mailer = transporter({ apiKey: undefined })
    await assert.rejects(mailer.sendMail(order), isError('EAUTH', 'key_missing', /GALANTIS_API_KEY/))
  })

  test('a key goes over plain http to no other machine', () =>
    assert.rejects(send({}, { baseUrl: 'http://example.com' }), isError('ECONFIG', 'options_invalid', /https/)))
})

describe('verify', () => {
  test('is true for a key that may send, and sends nothing', async () => {
    assert.equal(await transporter().verify(), true)
    assert.equal(await new Promise((done) => transporter().verify((_failed: unknown, good: unknown) => done(good))), true)
    assert.deepEqual(api.calls.map(({ method, url }) => `${method} ${url}`), Array(2).fill('GET /api/v1/auth/credential'))
    assert.equal(api.sent(), 0)
  })

  test('is an error for a wrong key, and for one that may not send', async () => {
    await assert.rejects(transporter({ apiKey: 'gk_other' }).verify(), isError('EAUTH', 'unauthenticated', /Copy the key/))
    api.allow(['messages:read'])
    await assert.rejects(transporter().verify(), isError('EAUTH', 'insufficient_scope', /`messages:send`/))
  })
})
