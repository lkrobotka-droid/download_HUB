import * as cheerio from 'cheerio'

const DOC_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'odt', 'ods', 'odp', 'rtf', 'txt', 'csv',
  'epub', 'mobi', 'djvu',
  'zip', 'rar', '7z',
  'mp3', 'm4a', 'wav', 'ogg',
])

function isSafePublicUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    if (!['http:', 'https:'].includes(parsed.protocol)) return false
    const host = parsed.hostname.toLowerCase()
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.endsWith('.local')
    ) {
      return false
    }
    return true
  } catch {
    return false
  }
}

function detectCharset(contentType, buffer) {
  const headerMatch = contentType?.match(/charset=([^\s;]+)/i)
  if (headerMatch) return headerMatch[1].replace(/['"]/g, '').trim()

  const asciiHead = Buffer.from(buffer).subarray(0, 4096).toString('latin1')
  const metaMatch = asciiHead.match(/charset=["']?([a-zA-Z0-9_-]+)/i)
  if (metaMatch) return metaMatch[1].trim()

  return 'utf-8'
}

function decodeHtml(buffer, contentType) {
  const charset = detectCharset(contentType, buffer)
  try {
    return new TextDecoder(charset).decode(buffer)
  } catch {
    return new TextDecoder('utf-8').decode(buffer)
  }
}

function sanitizeFilename(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim()
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Povolena je pouze metoda POST.' })
  }

  const { url } = req.body || {}
  if (!url || !isSafePublicUrl(url)) {
    return res.status(400).json({ error: 'Zadejte platnou veřejnou HTTP/HTTPS adresu.' })
  }

  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
      redirect: 'follow',
    })

    if (!response.ok) {
      return res.status(response.status).json({
        error: `Stránka vrátila chybu HTTP ${response.status}.`,
      })
    }

    const buffer = await response.arrayBuffer()
    const html = decodeHtml(buffer, response.headers.get('content-type'))
    const baseUrl = response.url || url
    const $ = cheerio.load(html)

    const seen = new Set()
    const items = []

    $('a[href]').each((_, el) => {
      const href = $(el).attr('href')?.trim()
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('javascript:')) {
        return
      }

      let resolved
      try {
        resolved = new URL(href, baseUrl)
      } catch {
        return
      }

      if (!['http:', 'https:'].includes(resolved.protocol)) return

      const pathName = resolved.pathname
      const extMatch = pathName.match(/\.([a-zA-Z0-9]{2,5})$/)
      if (!extMatch) return

      const ext = extMatch[1].toLowerCase()
      if (!DOC_EXTENSIONS.has(ext)) return

      const fullUrl = resolved.href
      if (seen.has(fullUrl)) return
      seen.add(fullUrl)

      let rawFilename = pathName.split('/').pop() || `dokument.${ext}`
      try {
        rawFilename = decodeURIComponent(rawFilename)
      } catch {
        // ponecháme původní název, pokud dekódování selže
      }

      const linkText = $(el).text().replace(/\s+/g, ' ').trim()

      items.push({
        url: fullUrl,
        filename: sanitizeFilename(rawFilename),
        title: linkText || rawFilename,
        ext,
      })
    })

    const pageTitle = $('title').first().text().replace(/\s+/g, ' ').trim() || baseUrl

    return res.status(200).json({
      sourceUrl: baseUrl,
      pageTitle,
      count: items.length,
      items,
    })
  } catch (err) {
    return res.status(500).json({
      error: `Nepodařilo se načíst stránku: ${err.message}`,
    })
  }
}