// Each request uses the same private Composio session. No caller-supplied
// account, handle, search, fields, URL or pagination cursor is accepted.
export const creatorReaders = ['youtube', 'instagram', 'tiktok', 'canva', 'pinterest', 'threads']

function stop(message) {
  throw Object.assign(Error(message), { expose: true })
}
const text = (value) => (typeof value === 'string' ? value.trim() : '')
const digits = (value) => typeof value === 'string' && /^[1-9]\d{0,30}$/.test(value)
const meta = (...values) => values.filter(Boolean).join(' · ')
const lines = (...values) => values.filter(Boolean).join('\n')
function count(value, label) {
  if (Number.isSafeInteger(value)) value = String(value)
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) return ''
  return BigInt(value).toLocaleString('en-US') + ' ' + label
}
function date(value) {
  const stamp = Number.isSafeInteger(value) ? value * 1000 : Date.parse(text(value))
  if (!Number.isFinite(stamp) || stamp < 0 || stamp > 253402300799999) return ''
  return new Date(stamp).toISOString().slice(0, 10)
}
function firstPage(data, rows) {
  if (data?.error || data?.errors || !Array.isArray(rows)) throw Error()
  return rows.slice(0, 10)
}

// Fetch IDs from the owner's uploads playlist. Request titles, descriptions
// and counters only for public videos. Check ownership and visibility again
// before exposing any text. Never follow a link from a provider response.
// https://developers.google.com/youtube/v3/guides/implementation/videos
async function youtube(get, item) {
  const list = (resource, params) =>
    get('https://www.googleapis.com/youtube/v3/' + resource + '?' + new URLSearchParams(params))
  const page = await list('channels', {
    part: 'snippet,contentDetails,statistics',
    mine: 'true',
    maxResults: '2',
    fields:
      'nextPageToken,pageInfo/totalResults,items(id,snippet/title,contentDetails/relatedPlaylists/uploads,statistics(viewCount,videoCount,subscriberCount,hiddenSubscriberCount))',
  })
  if (
    page.error ||
    page.items?.length !== 1 ||
    page.nextPageToken ||
    (page.pageInfo?.totalResults != null && page.pageInfo.totalResults !== 1)
  )
    stop('Choose an account with one YouTube channel. Check the channel selected during sign-in.')
  const [channel] = page.items
  const name = text(channel.snippet?.title)
  const playlistId = channel.contentDetails?.relatedPlaylists?.uploads
  if (
    !name ||
    typeof channel.id !== 'string' ||
    !/^UC[\w-]{22}$/.test(channel.id) ||
    typeof playlistId !== 'string' ||
    !/^[\w-]{1,80}$/.test(playlistId)
  )
    stop('Could not verify the YouTube channel and its uploads playlist.')
  const stats = channel.statistics
  const totals = meta(
    count(stats?.videoCount, 'public videos'),
    count(stats?.viewCount, 'views'),
    stats?.hiddenSubscriberCount === false && count(stats.subscriberCount, 'subscribers (rounded)'),
  )
  const playlist = await list('playlistItems', {
    playlistId,
    part: 'snippet,contentDetails,status',
    maxResults: '10',
    fields:
      'items(snippet(channelId,playlistId,videoOwnerChannelId),contentDetails/videoId,status/privacyStatus)',
  })
  const ids = []
  for (const entry of firstPage(playlist, playlist.items)) {
    if (entry?.status?.privacyStatus !== 'public') continue
    const id = entry.contentDetails?.videoId
    const info = entry.snippet
    if (
      info?.playlistId !== playlistId ||
      info.channelId !== channel.id ||
      info.videoOwnerChannelId !== channel.id ||
      typeof id !== 'string' ||
      !/^[\w-]{11}$/.test(id) ||
      ids.includes(id)
    )
      stop('YouTube returned an unexpected upload. Check your connected channel.')
    ids.push(id)
  }
  const byId = new Map()
  if (ids.length) {
    const videos = await list('videos', {
      id: ids.join(','),
      part: 'snippet,status,statistics',
      fields:
        'items(id,snippet(channelId,title,publishedAt,description),status/privacyStatus,statistics(viewCount,likeCount,commentCount))',
    })
    for (const video of firstPage(videos, videos.items)) {
      if (!ids.includes(video?.id) || byId.has(video.id) || video.snippet?.channelId !== channel.id)
        stop('YouTube returned a different video or channel. Try the read again.')
      if (video.status?.privacyStatus !== 'public' || !text(video.snippet.title)) continue
      const info = video.statistics
      const detail = meta(
        date(video.snippet.publishedAt),
        count(info?.viewCount, 'views'),
        count(info?.likeCount, 'likes'),
        count(info?.commentCount, 'comments'),
      )
      byId.set(
        video.id,
        item(
          video.snippet.title,
          detail,
          lines(name, detail, 'https://www.youtube.com/watch?v=' + video.id, text(video.snippet.description)),
        ),
      )
    }
  }
  // videos.list need not preserve request order. The first excerpt is a
  // single reviewable comparison, without piling descriptions into a prompt.
  const uploads = ids.map((id) => byId.get(id)).filter(Boolean)
  const overview = uploads.length
    ? lines('Recent public uploads', ...uploads.map((row) => meta(row.title, row.detail)))
    : 'No public uploads found in the first 10 playlist entries.'
  return [
    item(
      name,
      meta('Channel overview', totals),
      lines(totals, 'https://www.youtube.com/channel/' + channel.id, '\n' + overview),
    ),
    ...uploads,
  ]
}

// https://developers.tiktok.com/doc/tiktok-api-v2-video-list/
// This endpoint lists only the signed-in user's public uploads. Its JSON
// POST body is fixed in the proxy wrapper and cannot publish or upload.
async function tiktok(get, item) {
  const result = await get(
    'https://open.tiktokapis.com/v2/video/list/?fields=id,title,video_description,create_time,view_count,like_count,comment_count,share_count',
  )
  if (result?.error?.code !== 'ok') stop('TikTok could not list public videos. Check video list access.')
  const rows = firstPage(result.data, result.data?.videos)
  return rows.map((video) => {
    if (!digits(video?.id)) throw Error()
    const title = text(video.title)
    const detail = meta(
      date(video.create_time),
      count(video.view_count, 'views'),
      count(video.like_count, 'likes'),
      count(video.comment_count, 'comments'),
      count(video.share_count, 'shares'),
    )
    const description = text(video.video_description)
    return item(title || 'TikTok video', detail, lines(detail, title !== description && description))
  })
}

// https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/get-started
// https://developers.facebook.com/documentation/threads/retrieve-and-discover-posts/retrieve-posts
async function posts(slug, get, item) {
  const ig = slug === 'instagram'
  const base = ig ? 'https://graph.instagram.com/v27.0/' : 'https://graph.threads.com/v1.0/'
  const me = await get(base + (ig ? 'me?fields=user_id,username' : 'me?fields=id,username'))
  const id = ig ? me?.user_id : me?.id
  if (me?.error || !digits(id) || typeof me.username !== 'string' || !/^[a-z0-9_.]{1,64}$/i.test(me.username))
    stop(
      ig
        ? 'Check your Instagram Business or Creator account and Instagram Login access.'
        : 'Check the profile and permissions on your Threads connection.',
    )
  const page = await get(
    base +
      (ig
        ? id + '/media?fields=id,username,caption,timestamp,like_count,comments_count&limit=10'
        : 'me/threads?fields=id,username,owner,text,timestamp,media_type&limit=10'),
  )
  const result = []
  for (const post of firstPage(page, page.data)) {
    // Skip other authors' collaborations and reposts. Omit media and links.
    if (!digits(post?.id) || post.username !== me.username || post.media_type === 'REPOST_FACADE') continue
    if (!ig && (post.owner?.id ?? post.owner) !== id) continue
    const body = text(ig ? post.caption : post.text)
    if (!body) continue
    const detail = meta(
      '@' + me.username,
      date(post.timestamp),
      ig && count(post.like_count, 'likes'),
      ig && count(post.comments_count, 'comments'),
    )
    // The list can abbreviate the first line. Preserve the full post once
    // in the editable review, including long unbroken text and line breaks.
    const row = item(body.split('\n', 1)[0], detail, '')
    const review = item(detail, '', body)
    result.push({ ...review, title: row.title, detail })
  }
  return result
}

// https://www.canva.dev/docs/apps/rest-apis/reference/designs/list-designs/
async function canva(get, item) {
  const me = await get('https://api.canva.com/rest/v1/users/me')
  const team = me?.team_user
  if (me?.error || !text(team?.user_id) || !text(team.team_id)) throw Error()
  const page = await get(
    'https://api.canva.com/rest/v1/designs?ownership=owned&sort_by=modified_descending&limit=10',
  )
  return firstPage(page, page.items).map((design) => {
    if (design?.owner?.user_id !== team.user_id || design.owner.team_id !== team.team_id)
      stop('A Canva design did not match the connected user and team. Check the selected account.')
    const updated = date(design.updated_at)
    const detail = meta(
      updated && 'Updated ' + updated,
      count(design.page_count, design.page_count === 1 ? 'page' : 'pages'),
    )
    return item(design.title || 'Untitled design', detail, detail)
  })
}

// https://developers.pinterest.com/docs/api/v5/pins-list/
async function pinterest(get, item) {
  const page = await get('https://api.pinterest.com/v5/pins?page_size=10')
  return firstPage(page, page.items)
    .filter((pin) => pin?.is_owner === true && digits(pin.id) && (text(pin.title) || text(pin.description)))
    .map((pin) => {
      const when = date(pin.created_at)
      return item(text(pin.title) || 'Pinterest Pin', when, lines(when, text(pin.description)))
    })
}

export async function readCreator(slug, query, get, item) {
  if (query) stop('This reader only checks the connected account. Leave the search empty.')
  if (slug === 'youtube') return youtube(get, item)
  if (slug === 'tiktok') return tiktok(get, item)
  if (slug === 'instagram' || slug === 'threads') return posts(slug, get, item)
  if (slug === 'canva') return canva(get, item)
  if (slug === 'pinterest') return pinterest(get, item)
  throw Error()
}
