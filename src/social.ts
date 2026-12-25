import { type ChannelSettings, secret } from './config.ts'
import { callJson, callText } from './http.ts'
import type { Post } from './web/posts.ts'

/** Places where the owner can recommend a page. Each one posts to a single account that the owner controls. */
export interface Channel {
  /** Tells channels apart in the history, so no two may share a name. */
  name: string
  /** Returns where the post can be seen, or what happened to it. */
  post(text: string, page: Post): Promise<string>
}

export function createChannel(settings: ChannelSettings): Channel {
  switch (settings.type) {
    case 'bluesky': return bluesky(settings.server, settings.handle.replace(/^@/, ''), secret(settings.password_env, 'Bluesky'))
    case 'buffer': return buffer(settings.channel, secret(settings.key_env, 'Buffer'))
    case 'webhook': return webhook(settings.url_env, secret(settings.url_env, 'the social webhook'))
  }
}

function bluesky(server: string, handle: string, password: string): Channel {
  const at = (method: string) => new URL(`/xrpc/${method}`, server).href
  return {
    name: `Bluesky ${handle}`,
    async post(text, page) {
      const session = await callJson<{ did: string; accessJwt: string }>('Bluesky', at('com.atproto.server.createSession'), { json: { identifier: handle, password } })
      const { uri } = await callJson<{ uri: string }>('Bluesky', at('com.atproto.repo.createRecord'), {
        headers: { authorization: `Bearer ${session.accessJwt}` },
        json: {
          repo: session.did,
          collection: 'app.bsky.feed.post',
          record: {
            $type: 'app.bsky.feed.post',
            text,
            createdAt: new Date().toISOString(),
            embed: { $type: 'app.bsky.embed.external', external: { uri: page.url, title: page.title, description: [...page.summary].slice(0, 200).join('') } },
          },
        },
      })
      return `https://bsky.app/profile/${session.did}/post/${uri.split('/').at(-1)}`
    },
  }
}

/** Buffer passes posts on to LinkedIn, X, Threads, Facebook pages and others, which are hard to reach directly. */
function buffer(wanted: string, key: string): Channel {
  async function ask<T>(query: string, input?: object): Promise<T> {
    const { data, errors } = await callJson<{ data?: T; errors?: { message: string }[] }>('Buffer', 'https://api.buffer.com', {
      repeatable: query.startsWith('query'), headers: { authorization: `Bearer ${key}` }, json: { query, variables: { input } },
    })
    if (!data || errors?.length) throw new Error(`Buffer: ${errors?.[0]?.message ?? 'no answer'}`)
    return data
  }

  /** Buffer goes by ids that nobody knows. A network such as "linkedin" or the name of the channel is easier to write down. */
  async function findChannel(): Promise<string> {
    const { account } = await ask<{ account: { organizations: { id: string }[] } }>('query { account { organizations { id } } }')
    const channels: { id: string; name: string; service: string }[] = []
    for (const { id: organizationId } of account.organizations) {
      channels.push(...(await ask<{ channels: typeof channels }>('query($input: ChannelsInput!) { channels(input: $input) { id name service } }', { organizationId })).channels)
    }
    const name = wanted.toLowerCase() === 'x' ? 'twitter' : wanted.toLowerCase()
    const found = channels.filter((channel) => [channel.id, channel.name, channel.service].some((known) => known.toLowerCase() === name))
    if (found.length === 1) return found[0]!.id
    throw new Error(`Buffer has ${found.length || 'no'} channel${found.length ? 's' : ''} "${wanted}". Name one of these in the settings: ${channels.map((channel) => `"${channel.name}" (${channel.service}, ${channel.id})`).join(', ') || 'there are none yet'}`)
  }

  return {
    name: `Buffer ${wanted}`,
    async post(text, page) {
      const { createPost } = await ask<{ createPost: { post?: { id: string }; message?: string } }>(
        'mutation($input: CreatePostInput!) { createPost(input: $input) { ... on PostActionSuccess { post { id } } ... on MutationError { message } } }',
        { channelId: await findChannel(), schedulingType: 'automatic', mode: 'addToQueue', text: `${text}\n\n${page.url}`, aiAssisted: true },
      )
      if (!createPost.post) throw new Error(`Buffer: ${createPost.message ?? 'no answer'}`)
      return 'in your Buffer queue'
    },
  }
}

function webhook(name: string, url: string): Channel {
  return {
    name: `webhook ${name}`,
    async post(text, page) {
      await callText('The webhook', url, { json: { type: 'link.live', text, url: page.url, title: page.title } })
      return 'handed to your webhook'
    },
  }
}
