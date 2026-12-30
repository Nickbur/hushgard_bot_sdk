<p align="center">
    <img src="docs/icon.png" width="96" height="96" alt="Hushgard">
</p>

<h1 align="center">Hushgard Bot SDK</h1>

<p align="center">
    <strong>Bots that read and write Hushgard chats from your own server.</strong><br>
    A TypeScript SDK for Node.js, with slash commands, buttons, threads and files, all end-to-end encrypted.
</p>

<p align="center">
    <a href="https://hushgard.com"><strong>Hushgard</strong></a>
    &nbsp;/&nbsp;
    <a href="https://docs.burakov.net/hushgard/bots">Docs</a>
    &nbsp;/&nbsp;
    <a href="docs/api.md">API</a>
    &nbsp;/&nbsp;
    <a href="https://github.com/Nickbur/hushgard_crypto/blob/main/PROTOCOL.md">Protocol</a>
    &nbsp;/&nbsp;
    <a href="SECURITY.md">Report a vulnerability</a>
</p>

Hushgard is private chat and calls for organizations, with every message encrypted on the sender's device. This SDK is how a program takes part in those chats. A bot gets keys of its own, an organization admin vouches for them, and members add it to a group or a channel like a person. It decrypts on the machine you run it on, and the organization's Hushgard server still never sees what was said.

With it a bot can:

- read messages and reply in threads;
- send, edit and delete its own messages, with mentions and files;
- take slash commands such as `/deploy staging`;
- put buttons and menus under its messages and get the clicks.

It is a TypeScript library for Node.js 24.16 or newer. Its cryptography is [@nickbur/hushgard-crypto](https://github.com/Nickbur/hushgard_crypto), the same library the Hushgard apps use.

## Install

```bash
npm install @nickbur/hushgard-bot-sdk
```

## Quick start

An organization admin creates a bot account in the Hushgard admin panel and gets a registration token. It works once, for one hour.

Register on the machine that will run the bot:

```bash
export HUSHGARD_NODE_URL=https://chat.example.com
export HUSHGARD_BOT_PASSPHRASE='a long passphrase of your own'
npx hushgard-bot register
```

The command asks for the token without showing it, or reads it from a pipe or from `HUSHGARD_REGISTRATION_TOKEN`; it takes no token as an argument, which would stay in the shell history. It makes the bot's key pair, keeps it in the encrypted file `hushgard-bot.store` and prints the key fingerprint. The admin then endorses the bot in the Hushgard app, after checking that the app shows the same fingerprint. Members can now add the bot to a group or a channel.

A bot that answers `/ping`:

```ts
import { Bot, FileStore } from '@nickbur/hushgard-bot-sdk';

const bot = await Bot.connect({ store: FileStore.fromEnv() });

bot.command('ping', { description: 'Is the bot there?' }, async ({ user, reply }) => {
    await reply({ text: `pong, ${user.name ?? 'stranger'}` });
});

bot.onMessage(async (message) => {
    if (message.mentions.includes(bot.id)) {
        await bot.reply(message, { text: 'I hear you' });
    }
});

process.once('SIGTERM', () => bot.stop());
await bot.start();
```

`start` publishes the command list and handles events until `stop`. It keeps its place in the event stream, so a restart continues where the bot left off.

## A new token

An admin can replace the bot token in the admin panel. The old one stops working at once: the running bot's `start` rejects and says so. The bot's keys stay, so it needs no new endorsement. Stop the bot, give it the new token and start it again:

```bash
npx hushgard-bot set-token
```

The command asks for the token without showing it, or reads it from a pipe or from `HUSHGARD_BOT_TOKEN`. It takes no token as an argument, which would stay in the shell history. The token is checked with the server before it replaces the stored one.

## What an admin does

| Step                  | Where                      | What it means                                                      |
| --------------------- | -------------------------- | ------------------------------------------------------------------ |
| Create the bot        | Admin panel                | Sets its name and gives the registration token                     |
| Endorse its key       | Hushgard app               | Vouches that this key is the bot's, after comparing fingerprints   |
| Add it to chats       | Hushgard app               | Gives the bot the key of that chat                                 |
| Replace its token     | Admin panel                | The old token stops at once; give the new one with `set-token`     |
| Revoke or delete it   | App or admin panel         | The bot leaves every chat and the chats move to new keys           |

A renamed bot, a new bot key or an endorser who is no longer an admin needs a new endorsement. Until then the server gives the bot nothing of any chat: `start` rejects with the code `bot_not_active` and a message that says what to do. Start the bot again after the endorsement.

## Security model

The bot's private keys are made on your server and stay there. The Hushgard server relays ciphertext in both directions.

The SDK does not take the server's word for what it relays:

- A message, command or click reaches your code only if its author's signature verifies and the chat's signed member log says the author is a member.
- A room key is used only when a person who was a member signed it. The bot writes nothing under a key made before someone was removed or left, by the signed member log. A removal the server makes on its own (someone left the organization) is not in that log: for it the bot relies on the server saying a new key is due.
- The member log and the newest key version of each chat are kept on disk for good. A server that rewrites the log or serves an older key is refused, also after it has said that the chat is gone.
- A button click is accepted only for a button your bot put on that message, with a value it offered.
- Commands and clicks run at most once, and one that was refused stays refused. Those that waited more than 10 minutes are not run.

The 10 minutes are counted from the time the sender's app wrote into the command or click, under the sender's signature, so the server can't make an old one look new. The bot also remembers each one it has decided until it is too old to be accepted again. A time more than 2 minutes ahead of the bot's clock is refused too, so keep the clock of the bot's server in sync.

People's public keys come from the server, and the SDK pins one for each person: the first it sees. A different key later is refused and reported until you trust it (`bot.trust`, or `hushgard-bot trust` while the bot is stopped). If that person has signed a change to a chat's member log with the new key, the bot reads and writes nothing in that chat until then. This leaves one gap: a server that was taken over before the bot first saw a person could offer a key of its own for them. Where that matters, give the bot the fingerprints you checked yourself:

```ts
await Bot.connect({ store, trustedKeys: { [userId]: [fingerprintWithoutSpaces] } });
```

For the people you list, only those keys count, and no verifier is asked about them. List an older one too if they used it in the bot's chats.

A `verifier` option replaces pinning with your own check for everyone else.

What the server can still see: who is in a chat, when messages arrive, their size, and that a message is a command or a click. What it says in them stays closed.

The store file holds the bot's keys and token, encrypted with AES-256-GCM under a key derived from your passphrase by Argon2id. Keep the passphrase in the service's environment and the file on a disk only the service reads.

## Examples

Both examples run from a clone of this repository after a build (see [Development](#development)), and both need a registered, endorsed bot and `HUSHGARD_BOT_PASSPHRASE`.

### [RSS bot](examples/rss-bot/)

Posts what is new in RSS and Atom feeds into one channel. `/feeds` lists them.

```bash
export HUSHGARD_CHANNEL_ID=the-channel-id
export RSS_FEEDS=https://example.com/feed.xml,https://example.org/releases.atom
node examples/rss-bot/main.ts
```

| Variable               | Meaning                                              |
| ---------------------- | ---------------------------------------------------- |
| `HUSHGARD_CHANNEL_ID`  | The channel to post in (the bot has to be in it)     |
| `RSS_FEEDS`            | Feed addresses, separated by commas                  |
| `RSS_INTERVAL_SECONDS` | How often to check, 300 by default, at least 60      |

On its first run the bot notes what each feed already holds and posts only what appears afterwards. From one feed it posts at most 10 items at a time, with long titles shortened.

The addresses in `RSS_FEEDS` are trusted, an internal one included. A redirect to another host is followed only to a public address, so a feed can't point the bot at your own network.

### [Deploy bot](examples/deploy-bot/)

`/deploy staging` asks with Confirm and Cancel buttons. After a confirmation the bot runs your script or calls your webhook and reports the outcome in the thread.

```bash
export DEPLOY_ENVS=staging,production
export DEPLOYERS=user-id:fingerprint-without-spaces,another-id:fingerprint
export DEPLOY_COMMAND=/opt/deploy/run.sh
node examples/deploy-bot/main.ts
```

| Variable                 | Meaning                                                              |
| ------------------------ | -------------------------------------------------------------------- |
| `DEPLOY_ENVS`            | The environments `/deploy` accepts                                   |
| `DEPLOYERS`              | Who may ask and confirm, as `userId:fingerprint` pairs               |
| `DEPLOY_COMMAND`         | A script, run as `run.sh <environment>` without a shell              |
| `DEPLOY_WEBHOOK_URL`     | Instead of a script: a URL that gets the request as a JSON `POST`    |
| `DEPLOY_WEBHOOK_SECRET`  | Signs the webhook body in `x-signature-256` (HMAC-SHA256)            |
| `DEPLOY_TIMEOUT_SECONDS` | 900 by default                                                       |

A person's fingerprint is on the Security page of their Hushgard app. To learn a user id, have the person send `/deploy`: the bot refuses and names their id. The script gets `DEPLOY_REQUEST_ID`, `DEPLOY_REQUESTED_BY` and `DEPLOY_CONFIRMED_BY`, and none of the bot's own `HUSHGARD_*` variables.

## Limits

- Bots work in groups and channels. Direct chats, high-security chats and chats with outside people don't take them.
- A bot sees a chat only after a member adds it, and reads older messages only for the key versions it was given.
- View once messages never reach a bot.
- One process per bot. Two processes on one bot would both run its commands.
- The server keeps unread events for 7 days. A bot that was away longer reads the missed messages from the chats.
- The server allows 600 requests and 120 writes a minute for each bot by default. The SDK waits when told to.
- Files up to 100 MB, the server's default limit.
- A command is recorded before its handler runs, so a crash in the middle does not run it again. The person sends it once more.

## Development

You need Node.js 24.16 or newer. The crypto library comes from npm.

```bash
git clone https://github.com/Nickbur/hushgard_bot_sdk.git
cd hushgard_bot_sdk && npm install && npm run build
```

`npm run build` is the gate: formatting, lint, a check on text, types, tests with coverage thresholds (90% for every metric, 80% for every file), then the compile to `dist/`. `npm run fix` applies the Prettier and ESLint fixes.

Bug reports go to [GitHub issues](https://github.com/Nickbur/hushgard_bot_sdk/issues). A pull request is merged after you sign the [Contributor License Agreement](CLA.md), and [CONTRIBUTING.md](CONTRIBUTING.md) lists what a change has to meet. Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes.

## Releasing

`package.json` names an exact release of `@nickbur/hushgard-crypto`. A change that needs something the crypto library hasn't released yet waits for that release. I release by tagging `vX.Y.Z`. The [release workflow](.github/workflows/release.yml) stops unless the tag matches `package.json` and the dependency is a published version, runs the whole build and publishes to npm with [provenance](https://docs.npmjs.com/generating-provenance-statements).

## License

[Apache License 2.0](LICENSE), copyright Mykola Burakov.

The SDK depends on `@nickbur/hushgard-crypto`, which is under the AGPL-3.0 with an [additional permission](https://github.com/Nickbur/hushgard_crypto/blob/main/LICENSE-ADDITIONAL-PERMISSION.md): a program that uses the library unmodified to talk to Hushgard servers, your bot for example, can carry a license of its own. A modified copy of the crypto library stays under the AGPL.

The Hushgard apps, server software and services are separate products and aren't part of this repository. I build them: [hushgard.com](https://hushgard.com), [burakov.net](https://burakov.net).

<p align="center">
    <sub>Made by <a href="https://burakov.net">burakov</a> / <a href="https://hushgard.com">Hushgard</a> / <a href="https://github.com/Nickbur/hushgard_crypto">Crypto library</a> / <a href="https://github.com/Nickbur/hushgard_bot_sdk/issues">Issues</a></sub>
</p>
