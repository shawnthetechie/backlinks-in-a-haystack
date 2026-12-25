# Backlinks in a Haystack

If you run a website, you get these emails: "Would you like to swap links?" I ignored most of mine because I was too lazy to deal with them. About 80% of the sites are trash. The other 20% can be real gold, but you have to dig through the trash to find out which is which.

So I built a bot that digs. It finds the offers in your Gmail, checks the websites behind them, asks for a list if there isn't one, picks the pages that fit, makes sure their link is really there, puts yours into your blog post, and tells you when theirs quietly disappears.

It runs on your own computer, with your own accounts and keys. Out of the box it only prepares things: answers wait as drafts in Gmail, and your site changes only after you've seen the change and said yes. Three switches put it on autopilot. I'd leave them off until you've watched it work for a while.

```
2  Claire: They want a link to a page you shouldn't link to. https://luckyreels.example/bonus is about gambling
3  Kim: buzzdaily.example: it looks like a site made for selling links: dog food, forex and casino articles side by side
4  Marta: They named no site, so the answer asks for their list. Waiting in your drafts.
5  Owen: Agreed: their link on opsnotes.example/blog/incident-communication, then yours on
   harborlamp.example/blog/on-call-rotation. Waiting in your drafts.
```

After `npm install`, `npm run demo` plays a whole swap with invented emails, without any account.

## Demo vs. real inbox

This is version 0.1. The demo works, which tells you very little about the first real inbox. So here's the line:

- **Tried for real:** checking websites, on 120 of them, and editing posts, on a WordPress 7.2 and a Ghost 6.85 install.
- **Only tested against imitations** that I built from each service's documentation: Gmail, the Claude API, Jev, GitHub, the metrics services and the social channels.

## Read this first: Google and link swaps

Google calls it [link spam](https://developers.google.com/search/docs/essentials/spam-policies) when links are made "primarily for the purpose of manipulating search rankings". Its examples include "Excessive link exchanges ("Link to me and I'll link to you")" and "Using automated programs or services to create links to your site". It gives no number for "excessive".

Google says it finds such links at scale and [cancels them out](https://developers.google.com/search/help/office-hours/2022/november). It can also take [manual action](https://support.google.com/webmasters/answer/9044175) against a site. And in April 2026, Google's John Mueller [wrote](https://bsky.app/profile/johnmu.com/post/3mj34mc3wws2u) about sites that link out "in a way that's not very helpful or aligned with our policies": "we may end up ignoring all links out from that site." That includes the good ones.

So I built this for a few swaps between related sites whose readers get something out of it. If you want to collect links by the hundred, this is the wrong tool. By default it agrees to 4 swaps a month and puts one swapped link on a page. It places links only in the text of an article where they help a reader, never on partner pages, in footers or hidden. It pays nobody and asks nobody for money, and it never asks a partner to remove `nofollow`.

With `swap.link_rel: nofollow`, your links are marked so that Google generally doesn't follow them. That's the careful choice, and it makes a swap about visitors instead of rankings. None of this makes a swap allowed. It's your site, so it's your call.

## What happens to an email

```mermaid
flowchart TD
    offer["Finds a swap offer in your Gmail"] -- "names a site" --> check["Checks the sites behind it"]
    offer -- "names none" --> ask["Drafts a reply asking for their list"]
    ask -- "they answer" --> check
    check -- "trash, or they want money" --> junk["Files it as junk, no reply"]
    check -- "good or maybe" --> pages["Picks a page on both sites, drafts the reply"]
    pages --> send("You read the draft and send it")
    send --> look["Looks for their link"]
    look -- "not there" --> remind["Drafts one reminder, gives up after 21 days"]
    look -- "it's up" --> approve("You see the change to your post and say yes")
    approve --> weekly["Puts your link up, checks both every week"]
    weekly -- "theirs is gone" --> gone["Drafts an email asking what happened"]
    classDef you fill:#ffd54f,stroke:#b28704,color:#1f2328
    class send,approve you
```

Yellow is you. Every draft waits in Gmail until you send it. On autopilot those steps happen without you, unless the tool has doubts. With `cms: manual`, which is the default, you add the link yourself and the tool tells you what to put where.

1. **Finding.** Gmail's search looks for the usual words in nine languages. With [Jev](https://typesafe.ai), a model made for quick decisions, the tool looks at the first lines of every email instead and also finds offers that avoid those words. It only skips what Gmail files under Social or Forums.
2. **Reading.** Claude reports what the person wants. It gets no tools and can't write to anybody. What happens next is up to plain old code in [`src/deal/next.ts`](src/deal/next.ts).
3. **Checking the sites.** The offered sites are [opened and judged](#how-a-website-is-checked), up to 12 per email. Lists in the email or in a public Google Sheet are read. If there is no list, the answer asks for one.
4. **Choosing the pages.** The tool compares articles on both sites and picks the one where a link to you would help a reader. If nothing fits, it says so.
5. **Agreeing.** The answer names that article and your page, and asks which page of theirs you should link to. That page is checked too, so that no casino comes in through the back door.
6. **Checking their link.** The tool opens their page and looks. It also notices when a link is hidden, marked `nofollow`, or on a page that search engines aren't allowed to read.
7. **Adding yours.** A few words in your article become the link, or one short sentence is added. `haystack undo` takes it out again and leaves everything else as it is.
8. **Looking after it.** Both links are checked every week. If theirs is missing and still gone two days later, the tool asks what happened.
9. **Sharing, if you like.** The tool can recommend the partner's article in your social channels. That can bring it readers and help search engines find it sooner. It doesn't raise the page's authority: links on social networks hardly count for that.

A social post of yours can also be what partners link to. Add it to `link_targets` with a line that says what it's about.

## Setting it up

You need [Node.js](https://nodejs.org) 22.18 or newer, the Gmail account that gets the offers, a Claude API account, and a site with a few articles, because that's where the links go.

**1. Install.**

```sh
git clone https://github.com/shawnthetechie/backlinks-in-a-haystack.git
cd backlinks-in-a-haystack
npm install
npm run build
npm link
```

If `npm link` ends with `EACCES`, your Node.js was installed for all users: run `sudo npm link`. Whenever you update or change the code, run `npm install` and `npm run build` again.

Then make a folder for your settings, go there and run `haystack init`. It writes `haystack.yaml`, where every setting is explained, and `.env` for your keys. Run all other commands in that folder too.

**2. Connect Gmail.** You create a small Google app that only you can use, so your emails pass through nobody else's.

1. Turn on [2-Step Verification](https://myaccount.google.com/signinoptions/twosv). Google Cloud requires it.
2. Open [Google's setup page for a personal app](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true), signed in with the Gmail account that gets the offers. The link comes from [Google's guide](https://developers.google.com/workspace/guides/workspace-cli) and is preset for a desktop app and an AI agent. Leave both as they are.
3. Create a new project there, click "Create Client" and download the JSON file.
4. Run `haystack login ~/Downloads/client_secret_….json`, then delete the file. If the tool should only look and not write, add `--read-only` to that command.

**3. Connect Claude.** Install [Anthropic's `ant` tool](https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart) and sign in with it:

```sh
ant auth login
```

Or skip the tool and put an [API key](https://platform.claude.com/settings/keys) into `.env`, as `ANTHROPIC_API_KEY`.

**4. Look around.** `haystack scan` shows what the tool would do with the offers of the last 30 days. It writes, sends and changes nothing, but it asks Claude about every offer, so it costs about as much as a run.

**5. Start.** `haystack run` reads the offers and puts the answers into your drafts. In a Google Workspace account, Google may ask first whether the tool may read emails from outside your organization, so do the first run in a terminal where you can answer.

## Every day

| | |
|---|---|
| `haystack run` | reads new offers and moves every deal forward |
| `haystack watch` | does a run every hour until you stop it. Change a setting or a key, and the next run picks it up |
| `haystack deals` | lists your deals. With a number, it shows one with its history |
| `haystack approve 5` | tells you if their link isn't there yet, shows the change to your article, and puts your link up when you say yes |
| `haystack undo 5` | takes your link down again and leaves the email alone from then on. It doesn't tell the partner. With `cms: manual`, take the link out yourself first |
| `haystack skip 5` | leaves this email alone for good |
| `haystack share 5` | recommends the partner's article in your channels |
| `haystack check acme.com` | checks a website without any email |
| `haystack logout` | disconnects Gmail and deletes everything the tool has stored |

In Gmail, the threads carry the labels "Haystack/Needs you", "In progress", "Done" and "Junk". Change a draft as you like before you send it: the tool doesn't touch a draft that you've edited. If you delete the draft of an answer, it takes that as a no and drops the swap, until they write again. If you delete a reminder, there's just no reminder.

## Autopilot

```yaml
autopilot:
  send_replies: true    # answers go out by themselves
  edit_my_site: true    # your link goes up without asking, once theirs is there
  share_posts: true     # the partner's article is recommended in your channels
```

When an email is about to go out, Google asks you whether the tool may send it. So do the first run with `send_replies` in a terminal where you can answer, and choose "Always allow this tool". That lasts 90 days. When nobody answers, the email waits in your drafts, and the next run in a terminal asks again.

Some things still wait for you:

- a site or a page the tool has doubts about
- a question the answer would leave open
- partners who want your link up first
- a link of theirs that search engines won't count
- text in an email that tries to give orders to an AI
- an email that wants its answer sent to somebody else's address
- a thread in which you've written yourself, or deleted the last draft

The tool only answers people who wrote to you first. It never writes to anybody else, holds itself to about 10 emails a day, reminds a silent partner once, and uses the fixed texts in [`src/deal/letters.ts`](src/deal/letters.ts). For other languages, Claude translates them. It sees numbers in place of names, addresses and link texts, so nothing a stranger wrote gets into that question.

Every email that goes out by itself starts with "This email was written by an AI assistant for …". The EU's AI Act has required such a notice since August 2026, also from open-source tools, so there's no switch for it. Drafts don't have the line, except for an email that Google held back. If you send that one yourself, you can delete it. That's how I read the law. I'm not your lawyer.

## How a website is checked

The tool opens the front page, up to six articles from different times and up to two pages that sell space. It looks at:

- **what the site is about.** Gambling, adult content, loans, crypto, pharmacies, essay writing and piracy are out by default.
- **what it says about itself.** A title on one of those topics settles it, and so do enough articles, whatever Claude makes of the site.
- **who runs it.** Claude looks for the marks of a site made for selling links: unrelated subjects side by side, no named people, paid links to shops and casinos in the articles.
- **where it links to.** Links to two sites on those topics are enough for a no, and one makes it a maybe.
- **how many posts mention casinos**, on WordPress sites that give that number to anybody who asks.
- **whether its readers are yours**, how old the domain is, and whether it forwards somewhere else.
- **authority and traffic**, if you connect one of these services:

| `metrics` | What you get | What it costs (December 2026) |
|---|---|---|
| `ahrefs_free` | Domain Rating | nothing, a free Ahrefs account is enough |
| `ahrefs` | Domain Rating and traffic | any plan with API access, from $129 a month |
| `semrush` | Authority Score and desktop traffic in one country | the API plan, $599 a month |
| `dataforseo` | rank and traffic | prepaid from $50, about 4 cents per email, up to 11 if the list is long |

A site ends up as good, junk or maybe. On a maybe, the tool prepares everything and leaves the last word to you.

**How well does that work?** I ran it on 120 real websites in December 2026, without a metrics service. Claude Opus 5.6 answered the prompts inside Claude Code, not through the API.

| | good | maybe | junk |
|---|---|---|---|
| 60 sites from public price lists of link sellers, half of them open to casino links | 0 | 17 | 43 |
| 30 personal blogs | 21 | 9 | 0 |
| 30 startups | 4 | 26 | 0 |

The startups are nearly all a "maybe" because their readers have nothing to do with the site I made up for the test, which was about status pages. I tuned the rules on some of the same sites, so expect somewhat worse results on others. The check is weaker on sites that don't run on WordPress. And don't trust high authority on its own. It's the number link sellers advertise with.

## Your blog

| `cms` | How it works |
|---|---|
| `wordpress` | self-hosted WordPress 5.6 or newer, with an [application password](https://make.wordpress.org/core/2020/11/05/application-passwords-integration-guide/) of an Editor or Administrator |
| `ghost` | Ghost 5 or newer, with the Admin API key of a custom integration. On Ghost's own hosting, that takes the Publisher plan or a higher one. If the editor isn't at the same address as your site, put its address into `admin_url` |
| `github` | posts as Markdown files on GitHub. Every change, `undo` included, becomes a pull request for you to merge. With `pull_request: false` it is committed directly. `branch` is for a branch other than the default one |
| `manual` | the tool tells you what to add and where, and notices when it's there |

Page builders keep their own copy of a text. If your page shows something other than what's in its editor, the tool changes nothing and asks you to add the link by hand. If a change doesn't show up on the page, the tool takes it back out.

## Your channels

`bluesky` posts directly. `buffer` puts the post into the queue of [Buffer](https://buffer.com), which reaches LinkedIn, X, Threads, Facebook pages, Mastodon and others. Its free plan is enough. `webhook` sends the post to any address, such as Zapier, Make or n8n. It doesn't post to X or LinkedIn directly, because X charges for every post with a link and LinkedIn's terms forbid automated posting through its API.

## Where your data goes

There's no server of mine behind this, and nothing phones home. Your data goes to the services that do the work:

| Who | What they see |
|---|---|
| Anthropic | the email threads that may be link offers, samples of the checked websites, your description of your site, titles and descriptions of articles on both sites, and the full article that gets a link |
| TypeSafe AI or OpenRouter, only with `finder: jev` | sender, subject and first lines of every new email |
| Your metrics service, if you use one | the names of the offered sites, on a long list also those that never get checked |
| GitHub, Bluesky, Buffer or your webhook, if you use them | the changed article, or the posts that recommend a partner |
| Cloudflare's DNS and the domain registries | the names of the checked sites, and Cloudflare also the names of sites they link to |
| The checked websites | visits from your internet address |

Emails go only through Google's own [Gmail MCP server](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server), which Google's [terms](https://workspace.google.com/terms/ai-tools/) require of AI tools. Google will enforce that from February 2027.

The sign-in, your deals and their history are in the folder `.haystack`. It isn't encrypted. On Linux and macOS, only your user account can open it. Deals that ended are deleted 90 days after the last thing that happened in them, unless your link to them is still up. For emails you skipped or that weren't about links, only Gmail's number for the thread stays, so the tool keeps leaving them alone.

## What Claude costs

With Claude Opus 5.6, I estimate 2 to 3 cents per question, going by the length of the prompts. I haven't measured it on a real bill. An email that turns out to be no offer takes one question, a finished swap six to eight, and every further site on a list one more. Each answer in another language adds one as well. Haiku 5.5 costs about a fortieth. After 300 questions in a day the tool stops until the next one (`limits.questions_per_day`), so a flood of emails costs something like $6 to $9 a day, more if they're long, and not an open-ended bill. To see how well it reads the sample emails, run `npm run try-prompts -- --model claude-haiku-5-5` in the copy of this repository, with your key in a `.env` there.

Opus 5.6 needs an account with the usual 30-day data retention.

## What it can't do

- Open attachments. Google doesn't let AI tools do that, so the answer asks partners to paste their list.
- See emails in the spam folder.
- Notice every trick. A partner who hides a link with a class from their own stylesheet gets away with it. So does a page with normal text that redirects its readers with a script.
- Vouch for a new sentence in your post. Claude writes it from the title and description of the partner's page, not from the whole page, and with `edit_my_site` it goes up unseen. `haystack undo` takes it out again.
- Edit Webflow, Wix, Squarespace or Notion. Use `cms: manual` there.
- Promise that a link helps your ranking, or that Google won't mind.

## Working on it

| | |
|---|---|
| `npm test` | runs all the tests, offline, in well under a minute |
| `npm run demo` | plays a whole swap in an invented world |
| `npm run try-prompts` | asks the real Claude about 45 sample emails, for about a dollar with Opus 5.6 |

`HAYSTACK_DEBUG=1` prints full errors. The code is TypeScript that Node runs directly:

| | |
|---|---|
| `src/commands.ts` | what you see and decide in the terminal |
| `src/deal/next.ts` | decides what a deal needs next. It can't write to anybody |
| `src/deal/tell.ts` | every email to a partner is written here |
| `src/deal/place.ts` | every change to your site goes through here |
| `src/llm/tasks.ts` | everything Claude is asked, with the format of each answer |
| `src/vet/` | checks websites. Add another metrics service in `metrics.ts` |
| `src/cms/` | edits posts. Another system needs two functions, `load` and `save` |
| `src/mail/` | talks to Gmail |
| `src/web/` | opens pages that strangers chose, and only on the public internet |
| `src/world.ts` | the invented Gmail, web and blog of the demo and the tests |

The sample emails in `test/samples` are invented. If you send me more, please invent those too.

## Credits

[HaGeZi's DNS blocklists](https://github.com/hagezi/dns-blocklists) (GPL-3.0) know the gambling sites. The list is downloaded to your computer once a week and isn't part of this package. Domain Rating comes from [Ahrefs](https://ahrefs.com/).

[MIT license](LICENSE)
