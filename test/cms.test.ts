import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { describe, test } from 'node:test'
import { ghost } from '../src/cms/ghost.ts'
import { github } from '../src/cms/github.ts'
import { CannotEdit } from '../src/cms/index.ts'
import { wordpress } from '../src/cms/wordpress.ts'
import { ServiceError } from '../src/http.ts'
import { fakeServices } from './services.ts'

const base64 = (text: string) => Buffer.from(text).toString('base64')

describe('WordPress', () => {
  const api = 'https://acme.example/wp-json/wp/v2'
  const post = { id: 7, link: 'https://acme.example/2026/on-call/', modified_gmt: '2026-12-01T10:00:00', content: { raw: '<p>Old</p>' }, _links: { 'wp:action-unfiltered-html': [{}] } }
  const answers = {
    [`GET ${api}/types`]: { post: { rest_base: 'posts' }, page: { rest_base: 'pages' }, guide: { rest_base: 'guides' }, attachment: { rest_base: 'media' } },
    [`GET ${api}/posts?slug=on-call`]: [{ ...post, id: 3, link: 'https://acme.example/2020/on-call/' }],
    [`GET ${api}/pages?slug=on-call`]: new Response('no', { status: 403 }),
    [`GET ${api}/guides?slug=on-call`]: [post],
    [`GET ${api}/guides/7`]: post,
  }
  const cms = wordpress({ siteUrl: 'https://acme.example', username: 'dana', password: 'secret' })

  test('finds the post by its full address, whatever its type, and saves the raw text', async (context) => {
    const calls = fakeServices(context, { ...answers, [`POST ${api}/guides/7`]: { ...post, content: { raw: '<p>New</p>' } } })
    const source = await cms.load('https://acme.example/2026/on-call')
    assert.deepEqual([source.id, source.raw], [`${api}/guides/7`, '<p>Old</p>'])
    assert.equal(await cms.save(source, '<p>New</p>', ''), null)
    const { body, headers } = calls.at(-1)!
    assert.deepEqual([body, headers.get('content-type'), headers.get('authorization')], [{ content: '<p>New</p>' }, 'application/json', `Basic ${base64('dana:secret')}`])
  })

  test('refuses to save over a change by somebody else', async (context) => {
    const calls = fakeServices(context, { ...answers, [`GET ${api}/guides/7`]: { ...post, modified_gmt: '2026-12-02T10:00:00' } })
    const source = await cms.load('https://acme.example/2026/on-call/')
    await assert.rejects(cms.save(source, '<p>New</p>', ''), /edited in the meantime/)
    assert.ok(!calls.some(({ method }) => method === 'POST'))
  })

  test('says so when a kind of post has no text of its own', async (context) => {
    const { content: _, ...withoutText } = post
    fakeServices(context, { ...answers, [`GET ${api}/guides?slug=on-call`]: [withoutText] })
    await assert.rejects(cms.load('https://acme.example/2026/on-call/'), (error) => error instanceof CannotEdit && /outside its editor/.test(error.message))
  })

  test('stays out when saving would strip embeds, and says who can help', async (context) => {
    fakeServices(context, { ...answers, [`GET ${api}/guides?slug=on-call`]: [{ ...post, _links: { 'wp:action-publish': [{}] } }] })
    await assert.rejects(cms.load('https://acme.example/2026/on-call/'), (error) => error instanceof CannotEdit && /would strip embeds .* takes an Editor or Administrator, on a network of sites a Super Admin/.test(error.message))
  })

  test('finds a post it has edited before under a new address, and one that was made again under the old one', async (context) => {
    const calls = fakeServices(context, { ...answers, [`GET ${api}/guides/8`]: new Response('no', { status: 404 }) })
    assert.equal((await cms.load('https://acme.example/on-call-for-everybody/', `${api}/guides/7`)).id, `${api}/guides/7`)
    assert.equal(calls.length, 1)
    assert.equal((await cms.load('https://acme.example/2026/on-call/', `${api}/guides/8`)).id, `${api}/guides/7`)
  })

  test('refuses to save over a change from the same second, and says so when a plugin rewrites the text', async (context) => {
    let calls = fakeServices(context, { ...answers, [`GET ${api}/guides/7`]: { ...post, content: { raw: '<p>Edited</p>' } } })
    await assert.rejects(cms.save(await cms.load('https://acme.example/2026/on-call/'), '<p>New</p>', ''), /edited in the meantime/)
    assert.ok(!calls.some(({ method }) => method === 'POST'))
    context.mock.restoreAll()
    calls = fakeServices(context, { ...answers, [`POST ${api}/guides/7`]: { ...post, content: { raw: '<p>Other</p>' } } })
    await assert.rejects(cms.save(await cms.load('https://acme.example/2026/on-call/'), '<p>New</p>', ''), CannotEdit)
  })

  test('works without pretty links', async (context) => {
    context.mock.method(globalThis, 'fetch', async (address: string, { method }: RequestInit = {}) => {
      if (method === 'HEAD') return new Response(null, { headers: { link: '<https://acme.example/index.php?rest_route=/>; rel="https://api.w.org/"' } })
      return new Response(JSON.stringify(address.includes('types') ? { post: { rest_base: 'posts' } } : [post]))
    })
    assert.equal((await cms.load('https://acme.example/2026/on-call/')).id, 'https://acme.example/index.php?rest_route=%2Fwp%2Fv2%2Fposts%2F7')
  })

  test('an outage is not "no such post", and the message says who is down', async (context) => {
    for (const status of [401, 500]) {
      fakeServices(context, { ...answers, [`GET ${api}/posts?slug=on-call`]: new Response('{}', { status, headers: { 'retry-after': '0.01' } }) })
      await assert.rejects(cms.load('https://acme.example/2026/on-call/'), (error) => error instanceof ServiceError && error.status === status)
      context.mock.restoreAll()
    }
    fakeServices(context, { ...answers, [`GET ${api}/guides/7`]: new Response('{}', { status: 500, headers: { 'retry-after': '0.01' } }) })
    await assert.rejects(cms.load('https://acme.example/2026/on-call/', `${api}/guides/7`), ServiceError)
    context.mock.restoreAll()
    context.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND acme.example') }) })
    await assert.rejects(cms.load('https://acme.example/2026/on-call/'), /^Error: WordPress could not be reached: getaddrinfo ENOTFOUND acme\.example$/)
  })
})

describe('Ghost', () => {
  const cms = ghost({ adminUrl: 'https://acme.example', key: `abc:${'0f'.repeat(32)}` })
  const post = { id: '9', updated_at: '2026-12-01T10:00:00.000Z', lexical: '{"root":{}}' }

  const answers = { 'https://acme.example/ghost/api/admin/posts/slug/on-call/': { posts: [post] }, 'https://acme.example/ghost/api/admin/posts/9/': { posts: [post] } }

  test('loads and saves with the version it has seen', async (context) => {
    const calls = fakeServices(context, answers)
    const source = await cms.load('https://acme.example/on-call/')
    await cms.save(source, '{"root":{"x":1}}', '')
    assert.match(calls[0]!.headers.get('authorization')!, /^Ghost [\w-]+\.[\w-]+\.[\w-]+$/)
    assert.deepEqual([calls.at(-1)!.method, calls.at(-1)!.body], ['PUT', { posts: [{ lexical: '{"root":{"x":1}}', updated_at: post.updated_at }] }])
  })

  test('refuses to save over a change from the same second', async (context) => {
    const calls = fakeServices(context, { ...answers, 'https://acme.example/ghost/api/admin/posts/9/': { posts: [{ ...post, lexical: '{"root":{"y":2}}' }] } })
    await assert.rejects(cms.save(await cms.load('https://acme.example/on-call/'), '{"root":{"x":1}}', ''), /edited in the meantime/)
    assert.ok(!calls.some(({ method }) => method === 'PUT'))
  })

  test('looks among the pages too, and explains posts in the old format', async (context) => {
    fakeServices(context, { 'https://acme.example/ghost/api/admin/pages/slug/about-us/': { pages: [{ ...post, lexical: null }] } })
    await assert.rejects(cms.load('https://acme.example/about-us/'), /old format/)
    await assert.rejects(cms.load('https://acme.example/nothing/'), /has no post/)
  })

  test('has an idea why a key is not accepted', async (context) => {
    for (const key of ['abc', 'abc:', ':abc', '']) assert.throws(() => ghost({ adminUrl: 'https://acme.example', key }), /looks like "id:secret"/, key)
    fakeServices(context, { 'https://acme.example/ghost/': new Response('{"errors":[{"message":"Authorization failed"}]}', { status: 403 }) })
    await assert.rejects(cms.load('https://acme.example/on-call/'), /^Error: Ghost answered 403: Authorization failed\. If the key is right and .* set "admin_url"/)
  })

  test('finds a post it has edited before under a new address', async (context) => {
    fakeServices(context, answers)
    assert.equal((await cms.load('https://acme.example/on-call-for-everybody/', 'posts/9')).id, 'posts/9')
  })
})

test('Ghost gets its key as a signed pass that ends after a few minutes', async (context) => {
  const secret = 'aa11bb22cc33dd44ee55ff6600112233445566778899aabbccddeeff00112233'
  const calls = fakeServices(context, { 'https://blog.example/ghost/api/admin/posts/slug/on-call/': { posts: [{ id: 'p', updated_at: 'u', lexical: '{}' }] } })
  await ghost({ adminUrl: 'https://blog.example/', key: `keyid:${secret}` }).load('https://blog.example/on-call/')
  const [header, payload, signature] = calls[0]!.headers.get('authorization')!.replace('Ghost ', '').split('.') as [string, string, string]
  const read = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())
  assert.equal(signature, createHmac('sha256', Buffer.from(secret, 'hex')).update(`${header}.${payload}`).digest('base64url'))
  assert.deepEqual(read(header), { alg: 'HS256', typ: 'JWT', kid: 'keyid' })
  const { iat, exp, aud } = read(payload)
  assert.ok(aud === '/admin/' && Math.abs(iat - Date.now() / 1000) < 5 && exp > iat && exp - iat <= 300)
})

describe('GitHub', () => {
  const api = 'https://api.github.com/repos/acme/site'
  const file = { content: base64('# On call\n'), sha: 'abcdef1234' }
  const answers = {
    [`GET ${api}/contents/blog/on-call.mdx?ref=main`]: file,
    [`GET ${api}/git/ref/heads/main`]: { object: { sha: 'tip' } },
    [`POST ${api}/git/refs`]: {},
    [`PUT ${api}/contents/blog/on-call.mdx`]: {},
    [`POST ${api}/pulls`]: { html_url: 'https://github.com/acme/site/pull/5' },
    [`GET ${api}`]: { default_branch: 'main' },
  }
  const settings = { repo: 'acme/site', path: 'blog/{slug}.md', token: 'secret' }

  test('opens a pull request that the owner merges', async (context) => {
    // The address of the repository itself is the start of every other one, so what is missing has to say so.
    const calls = fakeServices(context, { [`GET ${api}/contents/blog/on-call.md?`]: new Response('no', { status: 404 }), ...answers })
    const cms = github({ ...settings, pullRequest: true })
    const source = await cms.load('https://acme.example/blog/on-call')
    assert.deepEqual([source.id, source.raw], ['blog/on-call.mdx', '# On call\n'])
    assert.deepEqual(await cms.save(source, '# On-call\n', 'Add a link'), { note: 'Merge https://github.com/acme/site/pull/5 to publish the change.', needsOwner: true })
    const { branch, ...saved } = calls.find(({ method }) => method === 'PUT')!.body as { branch: string }
    assert.deepEqual(saved, { message: 'Add a link', content: base64('# On-call\n'), sha: 'abcdef1234' })
    assert.match(branch, /^haystack\/on-call-[\da-f]{8}$/)
    assert.deepEqual(calls.at(-1)!.body, { title: 'Add a link', head: branch, base: 'main', body: 'Opened by backlinks-in-a-haystack.' })
  })

  test('finds a Jekyll post, which has its date in front of the name', async (context) => {
    fakeServices(context, {
      [`GET ${api}/contents/_posts/on-call`]: new Response('no', { status: 404 }),
      [`GET ${api}/contents/_posts/2026-12-01-on-call.md?ref=main`]: file,
      [`GET ${api}/contents/_posts?ref=main`]: [{ path: '_posts/2025-01-09-not-on-call.md' }, { path: '_posts/2026-12-01-on-call.md' }],
      ...answers,
    })
    const cms = github({ ...settings, path: '_posts/{slug}.md', pullRequest: true })
    assert.equal((await cms.load('https://acme.example/2026/12/01/on-call.html')).id, '_posts/2026-12-01-on-call.md')
  })

  test('of two Jekyll posts with one name, takes the one whose date is in the address', async (context) => {
    const posts = ['_posts/2024-12-31-year-in-review.md', '_posts/2025-12-31-year-in-review.md']
    const both = {
      [`GET ${api}/contents/_posts/year-in-review`]: new Response('no', { status: 404 }),
      ...Object.fromEntries(posts.map((path) => [`GET ${api}/contents/${path}?ref=main`, file])),
      [`GET ${api}/contents/_posts?ref=main`]: posts.map((path) => ({ path })),
      ...answers,
    }
    fakeServices(context, both)
    const cms = github({ ...settings, path: '_posts/{slug}.md', pullRequest: true })
    assert.equal((await cms.load('https://acme.example/2025/12/31/year-in-review.html')).id, posts[1])
    assert.equal((await cms.load('https://acme.example/2024/12/year-in-review/')).id, posts[0])
    await assert.rejects(cms.load('https://acme.example/year-in-review/'), (error) => error instanceof CannotEdit && /several posts with this name/.test(error.message))
  })

  test('believes the file and not the lost answer when a commit seems to fail', async (context) => {
    for (const [arrived, note] of [['# New\n', /shows up once your site has been built/], ['# On call\n', null]] as const) {
      let committed = false
      fakeServices(context, { ...answers, [`PUT ${api}/contents/blog/on-call.mdx`]: () => { committed = true; return new Response('', { status: 502 }) }, [`GET ${api}/contents/blog/on-call.mdx?ref=main`]: () => ({ ...file, ...(committed && { content: base64(arrived) }) }) })
      const cms = github({ ...settings, path: 'blog/{slug}.mdx', pullRequest: false })
      const save = cms.save(await cms.load('https://acme.example/blog/on-call'), '# New\n', 'Add a link')
      if (note) assert.match((await save)!.note, note)
      else await assert.rejects(save, ServiceError)
      context.mock.restoreAll()
    }
  })

  test('says which files it looked for when there is none', async (context) => {
    fakeServices(context, { [`GET ${api}/contents/`]: new Response('no', { status: 404 }), ...answers })
    await assert.rejects(github({ ...settings, pullRequest: true }).load('https://acme.example/blog/on-call'), (error) => error instanceof CannotEdit && /no file blog\/on-call\.md or blog\/on-call\.mdx/.test(error.message))
  })

  test('finds files with names in any script, and a file it has edited before', async (context) => {
    const names = ['zahlungserinnerung-für-kunden', '付款提醒']
    fakeServices(context, { ...Object.fromEntries(names.map((name) => [`GET ${api}/contents/blog/${encodeURIComponent(name)}.md?ref=main`, file])), ...answers })
    const cms = github({ ...settings, pullRequest: true })
    for (const name of names) assert.equal((await cms.load(`https://acme.example/blog/${name}/`)).id, `blog/${name}.md`)
    assert.equal((await cms.load('https://acme.example/blog/moved/', 'blog/on-call.mdx')).id, 'blog/on-call.mdx')
  })

  test('leaves a file alone that is not UTF-8, because its accents would be lost', async (context) => {
    fakeServices(context, { ...answers, [`GET ${api}/contents/blog/on-call.mdx?ref=main`]: { ...file, content: Buffer.from('Verspätet', 'latin1').toString('base64') } })
    await assert.rejects(github({ ...settings, path: 'blog/{slug}.mdx', pullRequest: true }).load('https://acme.example/blog/on-call'), (error) => error instanceof CannotEdit && /not saved as UTF-8/.test(error.message))
  })

  test('leaves no branch behind when the pull request fails, and says why it failed', async (context) => {
    const calls = fakeServices(context, { ...answers, [`POST ${api}/pulls`]: new Response('{"message":"Pull requests are disabled"}', { status: 422 }), [`DELETE ${api}/git/refs/heads/haystack/`]: new Response(null, { status: 204 }) })
    const cms = github({ ...settings, path: 'blog/{slug}.mdx', pullRequest: true })
    await assert.rejects(cms.save(await cms.load('https://acme.example/blog/on-call'), 'x', 'Add a link'), /Pull requests are disabled/)
    const made = (calls.find(({ method, url }) => method === 'POST' && url.endsWith('/git/refs'))!.body as { ref: string }).ref
    assert.deepEqual([calls.at(-1)!.method, calls.at(-1)!.url], ['DELETE', `${api}/git/${made}`])
  })

  test('reads the branch of the settings, and an outage is not "no such file"', async (context) => {
    const calls = fakeServices(context, { [`GET ${api}/contents/blog/on-call.md?ref=site`]: file })
    const cms = github({ ...settings, branch: 'site', pullRequest: true })
    await cms.load('https://acme.example/blog/on-call')
    assert.equal(calls.length, 1)
    context.mock.restoreAll()
    fakeServices(context, { 'https://api.github.com/': new Response('{"message":"Bad credentials"}', { status: 401 }) })
    await assert.rejects(cms.load('https://acme.example/blog/on-call'), /^Error: GitHub answered 401: Bad credentials$/)
  })

  test('or commits straight to the branch and waits for the build', async (context) => {
    const calls = fakeServices(context, answers)
    const cms = github({ ...settings, path: 'blog/{slug}.mdx', pullRequest: false })
    const todo = await cms.save(await cms.load('https://acme.example/blog/on-call'), 'x', 'Add a link')
    assert.equal(todo?.needsOwner, false)
    assert.ok(!calls.some(({ url }) => /pulls|git\/refs/.test(url)))
  })
})
