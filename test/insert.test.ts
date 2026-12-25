import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { CannotInsert, type Edit, insertLink, linksTo, paragraphsOf, type PostFormat, shownOn, undoChange } from '../src/cms/insert.ts'

const HREF = 'https://partner.example/guide?a=1&b=2'

/** Finds the paragraph that holds `words`, so the tests don't depend on numbering. */
function idOf(format: PostFormat, raw: string, words: string): number {
  const found = paragraphsOf(format, raw).find(({ text }) => text.includes(words))
  assert.ok(found, `no paragraph offers "${words}"`)
  return found.id
}

function linkWords(format: PostFormat, raw: string, words: string, rel = '') {
  return insertLink(format, raw, { kind: 'link_words', paragraph: idOf(format, raw, words), words }, HREF, rel)
}

const sentence = (paragraph: number, change: Partial<Extract<Edit, { kind: 'add_sentence' }>> = {}): Edit => ({
  kind: 'add_sentence', paragraph, before: 'If you bill abroad, this ', anchor: 'guide to foreign invoices', after: ' covers the tax side.', ...change,
})

const gutenberg = `<!-- wp:heading -->
<h2 class="wp-block-heading">Late payment letters that work on every client you have ever met</h2>
<!-- /wp:heading -->

<!-- wp:paragraph -->
<p>Most late invoices are not bad faith. People forget &amp; people travel. A friendly payment reminder fixes <strong>nine out of ten</strong> of them.</p>
<!-- /wp:paragraph -->

<!-- wp:paragraph -->
<p>Our <a href="/templates">reminder templates</a> are free to copy, and each payment reminder is one short mail that you can send today:</p>
<!-- /wp:paragraph -->

<!-- wp:code -->
<pre class="wp-block-code"><code>Dear client, this is a friendly payment reminder about invoice 1042, due last week.</code></pre>
<!-- /wp:code -->`

describe('HTML posts', () => {
  test('linking words changes those words and nothing else', () => {
    const { raw, change } = linkWords('html', gutenberg, 'friendly payment reminder')
    const link = '<a href="https://partner.example/guide?a=1&amp;b=2">friendly payment reminder</a>'
    assert.equal(raw, gutenberg.replace('A friendly payment reminder fixes', `A ${link} fixes`))
    assert.deepEqual(change, { before: 'friendly payment reminder', after: link })
  })

  test('headings, code and lead-ins are not offered for new sentences', () => {
    const offered = paragraphsOf('html', gutenberg)
    assert.equal(offered.length, 2)
    assert.deepEqual(offered.map(({ canAdd }) => canAdd), [true, false])
    assert.throws(() => insertLink('html', gutenberg, sentence(2), HREF), /full sentence/)
  })

  test('a new sentence goes at the end of the paragraph, inside its tag', () => {
    const { raw } = insertLink('html', gutenberg, sentence(1), HREF)
    assert.match(raw, /<\/strong> of them\. If you bill abroad, this <a href="[^"]+">guide to foreign invoices<\/a> covers the tax side\.<\/p>/)
    const padded = sentence(1, { before: '  If you bill abroad, this ', after: ' covers the tax side.  ' })
    assert.equal(insertLink('html', gutenberg, padded, HREF).raw, raw, 'one space is enough')
  })

  test('words inside an existing link are refused', () => {
    assert.throws(() => linkWords('html', gutenberg, 'reminder templates'), CannotInsert)
  })

  test('words that appear twice are refused instead of guessed', () => {
    const raw = '<p>Send an invoice early. Every invoice that goes out late is paid late, and that costs you money.</p>'
    assert.throws(() => linkWords('html', raw, 'invoice'), /more than once/)
  })

  test('a whole paragraph is no text for a link', () => {
    const words = 'Freelancers who track their prepayments well tend to be calmer people when the tax year ends'
    assert.throws(() => linkWords('html', `<p>${words}.</p>`, words), /1 to 90 characters/)
    assert.match(linkWords('html', `<p>${words}.</p>`, words.slice(0, 82)).raw, /tax<\/a> year ends\.<\/p>$/)
  })

  test('part of a longer word does not match', () => {
    const raw = '<p>Freelancers who track their prepayments well tend to be calmer people when the tax year ends.</p>'
    assert.throws(() => insertLink('html', raw, { kind: 'link_words', paragraph: 1, words: 'payments' }, HREF), /does not appear/)
  })

  test('phrases with hyphens, brackets and line breaks are found', () => {
    const raw = '<p>Use the follow-up rule (three\n  short mails) when a client goes quiet for longer than a couple of weeks.</p>'
    assert.match(linkWords('html', raw, 'follow-up rule').raw, /<a [^>]+>follow-up rule<\/a>/)
    assert.match(insertLink('html', raw, { kind: 'link_words', paragraph: 1, words: 'three short mails' }, HREF).raw, /<a [^>]+>three\n {2}short mails<\/a>/)
  })

  test('older WordPress posts without <p> tags work too', () => {
    const raw = 'Most freelancers wait <em>far</em> too long before they send the first reminder.\r\n\r\n[gallery ids="1,2"] This paragraph belongs to a shortcode and has to stay untouched at all times.\r\n\r\n<h2>Next</h2>\r\nA clear due date on the invoice does more than any reminder you could write later.'
    assert.deepEqual(paragraphsOf('html', raw).map(({ text }) => text.slice(0, 16)), ['Most freelancers', 'A clear due date'])
    const { raw: added } = insertLink('html', raw, sentence(1), HREF)
    assert.match(added, /first reminder\. If you bill abroad, this <a [^>]+>guide to foreign invoices<\/a> covers the tax side\.\r\n\r\n\[gallery/)
    assert.match(linkWords('html', raw, 'clear due date').raw, /\r\nA <a [^>]+>clear due date<\/a> on the invoice/)
  })

  test('a rel value is written when asked for', () => {
    assert.match(linkWords('html', gutenberg, 'friendly payment reminder', 'sponsored').raw, /" rel="sponsored">friendly/)
  })

  test('one aligned paragraph with a tag does not hide the others in an old post', () => {
    const raw = 'Most freelancers wait far too long before they send the first reminder.\n\n<p style="text-align: center;">This post contains affiliate links, and we may earn something from them.</p>\n\nA clear due date on the invoice does more than any reminder you could write later.'
    assert.deepEqual(paragraphsOf('html', raw).map(({ text }) => text.slice(0, 9)), ['Most free', 'This post', 'A clear d'])
  })

  test('text that a plugin keeps a second time is left alone, and paragraphs inside its containers are not', () => {
    const faq = '<!-- wp:yoast/faq-block {"questions":[{"jsonAnswer":["Send the first payment reminder three days after."]}]} -->\n<div><p class="schema-faq-answer">Send the first payment reminder three days after the due date of the invoice.</p></div>\n<!-- /wp:yoast/faq-block -->'
    const container = '<!-- wp:kadence/column {"id":1} --><div><!-- wp:spacer /--><!-- wp:paragraph --><p>Inside a container of a plugin, a normal paragraph is still a normal paragraph.</p><!-- /wp:paragraph --></div><!-- /wp:kadence/column -->'
    assert.deepEqual(paragraphsOf('html', faq), [])
    assert.deepEqual(paragraphsOf('html', `${faq}\n${container}\n${faq}`).map(({ text }) => text.slice(0, 18)), ['Inside a container'])
  })

  test('shortcodes keep what is between them, unless they only make a layout', () => {
    const between = 'This paragraph stands between two shortcodes, with an empty line on both sides.'
    assert.deepEqual(paragraphsOf('html', `[code lang="php"]\n\n${between}\n\n[/code]`), [])
    assert.equal(paragraphsOf('html', `[vc_column_text]\n\n${between}\n\n[/vc_column_text]`).length, 1)
  })

  test('an old post with entities is recognised on its page', () => {
    const raw = 'Vous &ecirc;tes pr&ecirc;t&nbsp;? Voici comment relancer un client qui ne paie pas sa facture&nbsp;: restez poli.\n\nUn rappel amical suffit presque toujours&nbsp;! Les gens oublient, et les gens voyagent pendant l&rsquo;&eacute;t&eacute;.'
    const shown = 'Vous êtes prêt ? Voici comment relancer un client qui ne paie pas sa facture : restez poli.\nUn rappel amical suffit presque toujours ! Les gens oublient, et les gens voyagent pendant l’été.'
    const paragraphs = paragraphsOf('html', raw)
    assert.deepEqual([paragraphs.length, shownOn(shown, paragraphs).length], [2, 2])
  })

  test('entities count as the signs they stand for, and their names are no words', () => {
    const raw = '<p>Every research &amp; development team&nbsp;lead knows this &copy; sign, and nobody can say what it is for.</p>'
    assert.match(linkWords('html', raw, 'research & development').raw, />research &amp; development<\/a>/)
    assert.match(insertLink('html', raw, { kind: 'link_words', paragraph: 1, words: 'team lead' }, HREF).raw, />team&nbsp;lead<\/a>/)
    assert.throws(() => insertLink('html', raw, { kind: 'link_words', paragraph: 1, words: 'copy' }, HREF), /does not appear/)
    const added = insertLink('html', raw, sentence(1, { before: 'The "R&D" ' }), HREF)
    assert.match(added.raw, /for\. The "R&amp;D" <a /, 'the WordPress editor would write it the same way')
  })

  test('languages without spaces between words', () => {
    const raw = '<p>請求書の支払いが遅れたときは、まず丁寧な支払い確認メールを送りましょう。相手が忘れているだけのことも多く、すぐに解決する場合がほとんどです。</p>'
    assert.match(linkWords('html', raw, '支払い確認メール').raw, /丁寧な<a [^>]+>支払い確認メール<\/a>を送り/)
    assert.match(insertLink('html', raw, sentence(1, { before: '詳しくは', anchor: '請求書の書き方', after: 'をご覧ください。' }), HREF).raw, /ほとんどです。詳しくは<a [^>]+>請求書の書き方<\/a>をご覧ください。<\/p>/)
  })

  test('an address cannot smuggle in shortcodes or template code', () => {
    const { raw } = insertLink('html', gutenberg, sentence(1), 'https://partner.example/a?x=[gallery]&y={{evil}}&z={%25raw%25}|`^')
    assert.ok(raw.includes('href="https://partner.example/a?x=%5Bgallery%5D&amp;y=%7B%7Bevil%7D%7D&amp;z=%7B%25raw%25%7D%7C%60%5E"'))
  })
})

const markdown = `---
title: Late payment letters
description: A friendly payment reminder fixes most late invoices, and here is how to write one yourself.
---

import Box from './Box.astro'

# A friendly payment reminder fixes most late invoices in the end

Most late invoices are not bad faith. A friendly payment reminder
fixes nine out of ten of them, see [our templates](/templates) or run \`send payment reminder\` yourself.

A line of dashes under this text turns it into a heading, so it is no place for links.
---

- A list item about a payment reminder is not a paragraph, so nothing should be added to it here.

<Box>
A friendly payment reminder inside a component is not ours to edit, whatever it says in here.
</Box>

\`\`\`text
A friendly payment reminder inside a code block must never be touched by anything we do.

Still inside the code block, even after a blank line, so this is not a paragraph either.
\`\`\`

The last paragraph ends the post with a full sentence, which leaves room for one more.
`

describe('Markdown posts', () => {
  test('only real prose is offered', () => {
    assert.deepEqual(paragraphsOf('markdown', markdown).map(({ text }) => text.split(' ').slice(0, 3).join(' ')), ['Most late invoices', 'The last paragraph'])
  })

  test('linking words changes those words and nothing else', () => {
    const { raw } = linkWords('markdown', markdown, 'nine out of ten')
    assert.equal(raw, markdown.replace('nine out of ten', `[nine out of ten](${HREF})`))
  })

  test('existing links and inline code are left alone', () => {
    const paragraph = idOf('markdown', markdown, 'Most late invoices')
    for (const words of ['our templates', 'send payment reminder']) {
      assert.throws(() => insertLink('markdown', markdown, { kind: 'link_words', paragraph, words }, HREF), CannotInsert)
    }
  })

  test('a new sentence and brackets in the address', () => {
    const { raw } = insertLink('markdown', markdown, sentence(idOf('markdown', markdown, 'The last')), 'https://partner.example/Bill_(law)')
    assert.ok(raw.endsWith('one more. If you bill abroad, this [guide to foreign invoices](https://partner.example/Bill_%28law%29) covers the tax side.\n'))
  })

  const PROSE = 'A friendly payment reminder in this place is long enough to be offered as prose.'
  const offered = (raw: string) => paragraphsOf('markdown', raw).length

  for (const [what, before, after] of [
    ['a comment', '<!-- old:', '-->'], ['an MDX comment', '{/*', '*/}'], ['a <pre> block', '<pre>', '</pre>'], ['a component', '<CodeBlock title="a > b">', '</CodeBlock>'],
    ['a Liquid block', '{% highlight js %}', '{% endhighlight %}'], ['a Hugo shortcode', '{{< highlight go >}}', '{{< /highlight >}}'], ['a tilde fence', '~~~js', '~~~~'],
    ['a longer fence', '````md\n```js', '```\nx\n````'], ['a directive', ':::note', ':::'], ['frontmatter with an invisible mark', '\uFEFF---\nexcerpt: >', '---'], ['TOML with a space', '+++ \na = """', '"""\n+++ '],
  ] as const) {
    test(`nothing is offered from ${what} with empty lines in it`, () => {
      assert.equal(offered(`${before}\n\n${PROSE}\n\n${after}\n\nShort end.\n`), 0)
      assert.equal(offered(`${before}\n\n${PROSE}\n\n${after}\n\n${PROSE}\n`), 1, 'what follows is prose again')
      assert.equal(offered(`${before}\r\n\r\n${PROSE}\r\n\r\n${after}\r\n\r\n${PROSE}\r\n`), 1, 'with Windows line ends too')
    })
  }

  test('a "<!--" in code starts no comment, and three backticks in one line start no code block', () => {
    assert.equal(offered(`Write \`<!--\` to start a comment, and nothing else will happen on this page.\n\n${PROSE}`), 2)
    assert.equal(offered(`\`\`\`npm install x\`\`\`\n\n${PROSE}\n\n\`\`\`js\n\n${PROSE}\n\n\`\`\`\n`), 1)
  })

  test('what stands right below a closing tag, or in code within a list, is no prose', () => {
    const prose = 'This paragraph has more than enough words to take a link in it, and it ends like one.'
    for (const raw of [`<details>\n\nSome text.\n\n</details>\n${prose}`, `1. \`\`\`sh\n   echo one\n\n   ${prose}\n   \`\`\`\n`]) assert.deepEqual(paragraphsOf('markdown', raw), [], raw)
    assert.equal(paragraphsOf('markdown', `<details>\n\nSome text.\n\n</details>\n\n${prose}`).length, 1)
  })

  test('words with half of a pair of stars are refused', () => {
    const raw = 'A friendly reminder fixes **nine out of ten** of them, and the_rest needs a call from somebody who knows them.'
    for (const words of ['nine out of ten** of them', 'fixes **nine out of ten']) assert.throws(() => insertLink('markdown', raw, { kind: 'link_words', paragraph: 1, words }, HREF), CannotInsert, words)
    assert.match(insertLink('markdown', raw, { kind: 'link_words', paragraph: 1, words: '**nine out of ten**' }, HREF).raw, /\[\*\*nine out of ten\*\*\]\(/)
  })

  test('tables and definitions are no prose', () => {
    for (const raw of [`${PROSE} | b\n--- | ---\n${PROSE} | d`, `${PROSE}\n: ${PROSE}`, `!!! note\n${PROSE}`, `$$\n${PROSE}\n$$`]) assert.equal(offered(raw), 0, raw)
  })

  test('words inside a link, a component or a keyboard key are refused', () => {
    for (const piece of ['<a href="https://x.example" target="_blank">WORDS that work</a>', '<Link to="/x">WORDS that work</Link>', '<kbd>WORDS</kbd>', '[![pic](/a.png) WORDS](https://x.example)', '[WORDS that [1] work](/x)', '`` a ` WORDS ``', '{WORDS}']) {
      const raw = `We keep a list of ${piece.replace('WORDS', 'payment letters')} for every kind of client, and it is free for all.`
      assert.throws(() => insertLink('markdown', raw, { kind: 'link_words', paragraph: 1, words: 'payment letters' }, HREF), CannotInsert, piece)
    }
  })

  test('signs around the words that would change their meaning', () => {
    const at = (text: string, words: string) => insertLink('markdown', text.padEnd(70, '.'), { kind: 'link_words', paragraph: 1, words }, HREF).raw
    assert.throws(() => at('Wow!payment letters are the best thing to happen to invoices', 'payment letters'), /because of the signs around it/)
    assert.throws(() => at('まず丁寧な**支払い確認メール**を送りましょう。相手が忘れているだけのことも多く、すぐに解決する場合がほとんどです', '支払い確認メール'), /because of the signs around it/)
    assert.match(at('Send **payment letters** early, because waiting longer looks like a suggestion', 'payment letters'), /^Send \*\*\[payment letters\]\(https:[^)]+\)\*\* early/)
  })

  test('rel is written as HTML, because Markdown has no words for it', () => {
    assert.match(linkWords('markdown', markdown, 'nine out of ten', 'nofollow').raw, /<a href="https:\/\/partner\.example\/guide\?a=1&amp;b=2" rel="nofollow">nine out of ten<\/a>/)
  })
})

const text = (value: string, format = 0) => ({ detail: 0, format, mode: 'normal', style: '', text: value, type: 'extended-text', version: 1 })
const block = (type: string, children: unknown[]) => ({ children, direction: 'ltr', format: '', indent: 0, type, version: 1 })
const lexical = JSON.stringify({
  root: block('root', [
    block('extended-heading', [text('A friendly payment reminder fixes most late invoices in the end')]),
    block('paragraph', [text('Most late invoices are not bad faith. A friendly '), text('payment reminder', 1), text(' fixes nine out of ten of them, or run '), text('send reminder now', 16), text('.')]),
  ]),
})

describe('Ghost posts', () => {
  test('linking words splits one text node and keeps its style', () => {
    const { raw } = linkWords('lexical', lexical, 'payment reminder')
    const children = JSON.parse(raw).root.children[1].children
    assert.deepEqual(children.map((node: { type: string }) => node.type), ['extended-text', 'link', 'extended-text', 'extended-text', 'extended-text'])
    assert.equal(children[1].url, HREF)
    assert.equal(children[1].children[0].format, 1)
  })

  test('code is refused and sentences are added at the end', () => {
    assert.throws(() => linkWords('lexical', lexical, 'send reminder now'), CannotInsert)
    const children = JSON.parse(insertLink('lexical', lexical, sentence(1), HREF).raw).root.children[1].children
    assert.equal(children.at(-2).children[0].text, 'guide to foreign invoices')
    assert.equal(children.at(-1).text, ' covers the tax side.')
  })

  test('only paragraphs of some length without template code are offered, and a line break is a space', () => {
    const words = 'Most late invoices are not bad faith, and a friendly payment reminder fixes nine out of ten.'
    const post = (...children: object[]) => JSON.stringify({ root: { children: [block('paragraph', children)] } })
    assert.deepEqual(paragraphsOf('lexical', post(text(words.slice(0, 37)), { type: 'linebreak', version: 1 }, text(words.slice(38)))).map(({ text }) => text), [words])
    assert.deepEqual(paragraphsOf('lexical', post(text('Pay up.'))), [])
    assert.deepEqual(paragraphsOf('lexical', post(text(`${words} {{price}}`))), [])
  })

  test('undo works after the editor has written the post anew', () => {
    type Loose = { [key: string]: unknown; text?: string; format?: number; type?: string; children?: Loose[] }
    /** Other key order, and neighbouring texts of the same style joined, as Ghost's editor does it. */
    const resaved = (node: Loose): Loose => {
      const children: Loose[] = []
      for (const child of (node.children ?? []).map(resaved)) {
        const last = children.at(-1)
        if (last?.text !== undefined && child.text !== undefined && last.format === child.format) last.text += child.text
        else children.push(child)
      }
      return Object.fromEntries(Object.entries({ ...node, ...(node.children && { children }) }).reverse())
    }
    const same = (a: string, b: string) => assert.deepEqual(resaved(JSON.parse(a).root), resaved(JSON.parse(b).root))
    for (const { raw, change } of [linkWords('lexical', lexical, 'payment reminder'), linkWords('lexical', lexical, 'fixes nine out of ten'), insertLink('lexical', lexical, sentence(1), HREF)]) {
      const later = JSON.stringify({ root: resaved(JSON.parse(raw).root) })
      same(undoChange('lexical', later, change), lexical)
      const typo = (text: string) => text.replace('Most late invoices', 'Nearly all late invoices')
      same(undoChange('lexical', typo(later), change), typo(lexical))
      assert.throws(() => undoChange('lexical', later.replaceAll('nine', 'eight').replaceAll('foreign', 'other').replaceAll('payment reminder', 'nudge'), change), CannotInsert)
    }
  })

  test('a link in a text that runs from right to left does so too', () => {
    const raw = lexical.replaceAll('"ltr"', '"rtl"')
    assert.equal(JSON.parse(linkWords('lexical', raw, 'payment reminder').raw).root.children[1].children[1].direction, 'rtl')
  })
})

describe('every format', () => {
  const posts = { html: gutenberg, markdown, lexical } as const
  for (const [format, raw] of Object.entries(posts) as [PostFormat, string][]) {
    test(`${format}: undo gives back the original, byte for byte`, () => {
      for (const { id, text: words, canAdd } of paragraphsOf(format, raw)) {
        if (canAdd) {
          const added = insertLink(format, raw, sentence(id), HREF)
          assert.equal(undoChange(format, added.raw, added.change), raw)
        }
        for (const phrase of words.match(/\b\w+ \w+ \w+\b/g) ?? []) {
          let linked
          try {
            linked = insertLink(format, raw, { kind: 'link_words', paragraph: id, words: phrase }, HREF)
          } catch (error) {
            assert.ok(error instanceof CannotInsert)
            continue
          }
          assert.equal(undoChange(format, linked.raw, linked.change), raw)
        }
      }
    })

    test(`${format}: a link is recognised by its whole address`, () => {
      for (const href of [HREF, 'https://partner.example/', 'https://partner.example/Bill_(law)']) {
        const id = paragraphsOf(format, raw).find(({ canAdd }) => canAdd)!.id
        const linked = insertLink(format, raw, sentence(id), href).raw
        assert.deepEqual([linksTo({ format, raw }, href), linksTo({ format, raw: linked }, href)], [false, true], href)
        assert.equal(linksTo({ format, raw: linked }, href.slice(0, -2)), false, 'the start of a longer address is another address')
      }
    })

    test(`${format}: text that could break out of the sentence is refused`, () => {
      const id = paragraphsOf(format, raw).find(({ canAdd }) => canAdd)!.id
      for (const bad of ['<script>x</script>', 'a](https://casino.example) [b', '{evil}', 'line\nbreak', '`code`', '']) {
        assert.throws(() => insertLink(format, raw, sentence(id, { anchor: bad }), HREF), CannotInsert)
      }
      for (const address of ['https://casino.example', 'www.casino.example', 'casino.example']) {
        assert.throws(() => insertLink(format, raw, sentence(id, { after: `, or ${address} for more.` }), HREF), /must not contain a web address/, address)
      }
      assert.throws(() => insertLink(format, raw, sentence(id), 'javascript:alert(1)'), CannotInsert)
    })
  }

  for (const [format, raw] of Object.entries(posts) as [PostFormat, string][]) {
    const free = () => paragraphsOf(format, raw).find(({ canAdd }) => canAdd)!.id

    test(`${format}: a rel value is written for both kinds of links`, () => {
      const words = /\b\w+ \w+ \w+\b/.exec(paragraphsOf(format, raw).find(({ id }) => id === free())!.text)![0]
      for (const edit of [sentence(free()), { kind: 'link_words', paragraph: free(), words } as Edit]) assert.match(insertLink(format, raw, edit, HREF, 'nofollow').raw, /rel="nofollow"|"rel":"nofollow"/)
    })

    test(`${format}: sentences that are too long or that are none are refused`, () => {
      for (const bad of [{ after: `${' x'.repeat(200)}.` }, { anchor: 'x'.repeat(91) }, { anchor: ' guide' }, { after: ' as well' }]) {
        assert.throws(() => insertLink(format, raw, sentence(free(), bad), HREF), CannotInsert, JSON.stringify(bad))
      }
    })

    test(`${format}: undo does not guess between two links that look the same`, () => {
      const { raw: linked, change } = insertLink(format, raw, sentence(free()), HREF)
      const twice = format === 'lexical'
        ? JSON.stringify({ root: { ...JSON.parse(linked).root, children: [...JSON.parse(linked).root.children, ...JSON.parse(linked).root.children] } })
        : `${linked}\n\n${linked}`
      assert.throws(() => undoChange(format, twice, change), CannotInsert)
    })
  }

  test('signs that mean something in HTML are written so that they show', () => {
    const { raw } = insertLink('html', gutenberg, sentence(1, { before: 'Our Q&A and ', anchor: 'the R&D guide', after: ' help as well.' }), HREF)
    assert.match(raw, /Our Q&amp;A and <a href="[^"]+">the R&amp;D guide<\/a> help as well\./)
  })

  test('only running text takes a link, not what stands in a box', () => {
    const long = '<p>Most late invoices are not bad faith, and a friendly payment reminder fixes nine out of ten.</p>'
    for (const tag of ['aside', 'blockquote', 'footer', 'form', 'header', 'nav', 'figure', 'pre', 'template', 'noscript']) {
      assert.equal(paragraphsOf('html', `${long}<${tag}>${long}</${tag}>`).length, 1, tag)
    }
    assert.equal(paragraphsOf('html', `${long}<table><tr><td>${long}</td></tr></table>`).length, 1)
    for (const code of ['{{ price }}', '{% if x %}']) assert.equal(paragraphsOf('html', long.replace('.</p>', ` ${code}.</p>`)).length, 0, code)
    assert.equal(paragraphsOf('html', '<p>Call us today and save.</p>').length, 0, 'a short line is no paragraph')
    for (const inside of ['<button>Buy now</button>', '<iframe src="https://video.example/"></iframe>']) assert.equal(paragraphsOf('html', long.replace('</p>', `${inside}</p>`)).length, 0, inside)
    assert.equal(paragraphsOf('html', long.replace('faith, ', 'faith,<br>'))[0]!.text, long.slice(3, -4))
    assert.equal(paragraphsOf('html', long.replace('friendly', '<b>friend</b><i>ly</i>'))[0]!.text, long.slice(3, -4))
  })

  test('a link is recognised when its address ends or goes on in an odd way', () => {
    for (const path of ["what's-new", 'yahoo!', 'what-is-it.', 'item_', 'x?id=Ab3_', 'a:']) {
      const target = `https://partner.example/${path}`
      for (const [format, raw] of [['html', gutenberg], ['markdown', 'Most late invoices are not bad faith, because people forget and people travel. So write to them.']] as const) {
        const edited = insertLink(format, raw, sentence(1), target)
        assert.ok(linksTo({ format, raw: edited.raw }, target), `${format} ${path}`)
      }
    }
  })

  test('a link is recognised in every spelling of its address, and an address without a link is none', () => {
    const target = 'https://partner.example/guide'
    for (const raw of ['<a href="http://www.partner.example/guide/">x</a>', "<a class='b' href='https://partner.example/guide?utm_source=y'>x</a>"]) assert.ok(linksTo({ format: 'html', raw }, target), raw)
    for (const raw of ['[x](https://partner.example/guide/)', '[x](https://partner.example/guide),[y](/z)', '<https://partner.example/guide>', '[x]: https://partner.example/guide']) assert.ok(linksTo({ format: 'markdown', raw }, target), raw)
    assert.ok(linksTo({ format: 'lexical', raw: JSON.stringify({ html: '<a href="https://partner.example/guide">x</a>' }) }, target))
    for (const raw of ['<p>https://partner.example/guide</p>', '<a href="https://partner.example/guide-2">x</a>', '<a href="https://other.example/?u=https://partner.example/guide">x</a>']) assert.ok(!linksTo({ format: 'html', raw }, target), raw)
  })

  test('only paragraphs that readers can see are kept', () => {
    const paragraphs = paragraphsOf('markdown', markdown)
    const page = 'Late payment letters\nMost late invoices are not bad faith. A friendly payment reminder fixes nine out of ten of them, see our templates or run send payment reminder yourself.\nRelated posts'
    assert.deepEqual(shownOn(page, paragraphs).map(({ text }) => text.slice(0, 10)), ['Most late '])
    assert.deepEqual(shownOn('A page builder shows a text of its own here, and it is about something else entirely.', paragraphs), [])
    const quotes = paragraphsOf('html', '<p>"It\'s fine," they said... and it wasn\'t -- not that week, and not in the 3 weeks after it.</p>')
    assert.equal(shownOn('“It’s fine,” they said… and it wasn’t – not that week, and not in the 3 weeks after it.', quotes).length, 1, 'WordPress shows nicer quotation marks than it stores')
  })

  test('undo survives edits elsewhere in the post, and says so when the link itself was edited', () => {
    const { raw, change } = linkWords('html', gutenberg, 'friendly payment reminder')
    const later = raw.replace('Our <a', 'All of our <a')
    assert.equal(undoChange('html', later, change), gutenberg.replace('Our <a', 'All of our <a'))
    assert.throws(() => undoChange('html', raw.replace('friendly payment', 'kind payment'), change), CannotInsert)
  })
})
