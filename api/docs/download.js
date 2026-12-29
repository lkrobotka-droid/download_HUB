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

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Povolena je pouze metoda GET.' })
  }

  const targetUrl = req.query?.url
  if (!targetUrl || !isSafePublicUrl(targetUrl)) {
    return res.status(400).json({ error: 'Neplatná adresa souboru.' })
  }

  try {
    const upstream = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      redirect: 'follow',
    })

    if (!upstream.ok) {
      return res.status(upstream.status).json({
        error: `Soubor se nepodařilo stáhnout (HTTP ${upstream.status}).`,
      })
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream'
    const arrayBuffer = await upstream.arrayBuffer()
    const buffer = Buffer.from(arrayBuffer)

    res.setHeader('Content-Type', contentType)
    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).send(buffer)
  } catch (err) {
    return res.status(500).json({ error: `Chyba při stahování: ${err.message}` })
  }
}