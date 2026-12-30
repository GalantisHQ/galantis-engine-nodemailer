[![Galantis Engine for Nodemailer](https://raw.githubusercontent.com/GalantisHQ/galantis-engine-nodemailer/main/.github/cover.png)](https://www.galantis.com/engine/nodemailer)

# Galantis Engine for Nodemailer

[![npm version](https://img.shields.io/npm/v/nodemailer-galantis-transport?label=npm&color=143cff)](https://www.npmjs.com/package/nodemailer-galantis-transport) [![License: MIT](https://img.shields.io/badge/license-MIT-143cff)](LICENSE)

[Guide for Nodemailer](https://www.galantis.com/engine/nodemailer) · [Documentation](https://www.galantis.com/engine/docs) · [Get an API key](https://console.engine.galantis.com/sign-up)

A Nodemailer transport that sends each email with one HTTPS call to [Galantis Engine](https://www.galantis.com/engine), one API for email and WhatsApp. You keep Nodemailer, and your email also leaves from a host that blocks the mail ports.

For Nodemailer 10 and 11, on Node 20 and later. No other package comes with it.

```bash
npm install nodemailer nodemailer-galantis-transport
```

```js
import nodemailer from 'nodemailer'
import { galantis } from 'nodemailer-galantis-transport'

const transporter = nodemailer.createTransport(
  galantis({ apiKey: process.env.GALANTIS_API_KEY }),
)

const info = await transporter.sendMail({
  to: 'delivered@test.galantisemail.com',
  subject: 'Your order 1001 is packed',
  text: 'It leaves today.',
})
console.log(info.messageId)
```

[Sign up](https://console.engine.galantis.com/sign-up) and you get a sandbox key: no domain, no card. Put it in `GALANTIS_API_KEY`. The address above is [a test address](https://www.galantis.com/engine/sandbox), and nothing leaves.

To write to people, take a production key and add `from: 'Your Shop <orders@news.yourshop.com>'`, on a domain you verified. `const { galantis } = require('nodemailer-galantis-transport')` works too.

## Options

| Option | What it is |
| --- | --- |
| `apiKey` | The key of your project. Without one your app starts, and each email is an error |
| `category` | What your emails are for: `transactional` if you leave it out. The others are `authentication` and `marketing` |
| `timeout` | Milliseconds for one attempt. 30,000 if you leave it out |
| `maxRetries` | How often a call is made again when the connection or our API fails. Twice if you leave it out |
| `baseUrl` | Another address of the API, for a test |

`await transporter.verify()` checks the key and that it may send. It sends nothing, and it does not check `from`.

## What goes through

| In Nodemailer | What happens |
| --- | --- |
| `from` | One address on a domain you verified. Left out, it is your default sender |
| `to` | One person. Two are an error: put the others in `cc`, or call `sendMail` once for each |
| `cc`, `bcc` | At most 10 together. Each copy counts as an email of its own. If one address is refused, nobody gets the email |
| `subject`, `text`, `html`, `replyTo` | As you wrote them. A file, a link or a stream is read first |
| `attachments` | Up to 20 files, 10 MB together: `content`, `path`, `href` or a stream |
| `cid` | A picture in your html: `<img src="cid:logo">`. `attachDataUrls` works too |
| `headers` | Names that start with `X-`, with one value each |
| `inReplyTo`, `references`, `priority` | Go as the headers `In-Reply-To`, `References` and `Importance` |
| `icalEvent`, `list`, `raw`, `alternatives`, `amp`, `envelope`, `sender`, `dkim` | An error that says what to do instead |

## What you get back

| In `info` | What it is |
| --- | --- |
| `messageId` | The id of the email at Galantis Engine. Your console and your webhooks know it by this. The `Message-ID` header in the email is another one, and we write it |
| `accepted` | Everybody in `to`, `cc` and `bcc` |
| `rejected` | Always empty: an email goes to all of them, or `sendMail` throws |
| `response` | `queued`, which means that we took it. A bounce comes later, on your webhook |
| `replayed` | `true` if we had this email already and did not send it again |

## Sent again, not twice

Inside one `sendMail` a broken connection is tried again, and the person gets the email once. When your own code calls `sendMail` again, Nodemailer makes a new `Message-ID`, so that is a new email. Set a `messageId` of your own, based on what the email is about, and we send it once in 24 hours:

```js
await transporter.sendMail({
  messageId: '<order-1001-packed@yourshop.com>',
  // from, to, subject, text
})
```

The same `messageId` for another person is another email. The same one with other words is an error.

## Per email

Three headers are for us, and the person who gets the email doesn't see them:

| Header | What it does |
| --- | --- |
| `X-Galantis-Category` | What this one email is for, such as `authentication` for a login code |
| `X-Galantis-Idempotency-Key` | Your own key in place of `messageId`, in 8 to 128 signs |
| `X-Galantis-Tag-<name>` | A label you find the email by |

## When an email does not go

`sendMail` throws a `GalantisError`:

```js
try {
  await transporter.sendMail(email)
} catch (error) {
  console.log(error.code)      // EENVELOPE
  console.log(error.reason)    // recipient_suppressed
  console.log(error.fix)       // These e-mails to this address are stopped. Stop sending them: …
  console.log(error.permanent) // true: the same email will not go later either
}
```

| `code` | What it is about |
| --- | --- |
| `EAUTH` | The key |
| `EENVELOPE` | `from`, or a person in `to`, `cc` or `bcc` |
| `EMESSAGE` | The rest of the email, your plan, or our API asking you to wait |
| `ECONNECTION`, `ETIMEDOUT` | We were not reached, or the answer did not come |
| `ECONFIG` | `baseUrl` |

`error.docsUrl` is the page that explains the reason. `error.id` is the id of an email we refused.

## Why not SMTP?

This package sends over HTTPS. So your email also leaves from a host that blocks the mail ports, and your code can read why an email was refused.

## Work on the package

`npm install`, then `npm run check`. The tests run against a server on your own machine that holds each email to the description of our API.

## Documentation and help

- [Galantis Engine for Nodemailer](https://www.galantis.com/engine/nodemailer): how it works, with examples
- [Documentation](https://www.galantis.com/engine/docs) and [every error with its fix](https://www.galantis.com/engine/messaging/errors)
- For AI assistants and coding agents: [llms.txt](https://www.galantis.com/engine/llms.txt). Every page of the documentation is also there as Markdown: add `.md` to its address
- Questions: support@galantis.com, or [an issue on GitHub](https://github.com/GalantisHQ/galantis-engine-nodemailer/issues)

## License

[MIT](LICENSE). Galantis is a trade name of DigiFist BV, Antwerp, Belgium. This package is made by Galantis, not by Nodemailer.
