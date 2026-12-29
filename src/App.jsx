import { useEffect, useMemo, useRef, useState } from 'react'
import JSZip from 'jszip'
import {
  CheckCircle2,
  Download,
  ExternalLink,
  FileDown,
  FileText,
  FolderOpen,
  History,
  Loader2,
  MonitorDown,
  Search,
  Square,
  Star,
  Trash2,
  Upload,
  Video,
} from 'lucide-react'

const STORAGE_KEY = 'download_hub_state_v1'
const DEFAULT_PRESET_URL = 'https://antroposof.sk/horne_menu/diela_tlac.html'
const RELEASES_URL = 'https://github.com/lkrobotka-droid/download_HUB/releases/latest'

function loadSavedState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) {
      return {
        bookmarks: [{ name: 'Antroposof.sk – Diela na tlač', url: DEFAULT_PRESET_URL }],
        downloadedUrls: [],
        history: [],
        delayMs: 500,
      }
    }
    const parsed = JSON.parse(raw)
    return {
      bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
      downloadedUrls: Array.isArray(parsed.downloadedUrls) ? parsed.downloadedUrls : [],
      history: Array.isArray(parsed.history) ? parsed.history : [],
      delayMs: typeof parsed.delayMs === 'number' ? parsed.delayMs : 500,
    }
  } catch {
    return {
      bookmarks: [{ name: 'Antroposof.sk – Diela na tlač', url: DEFAULT_PRESET_URL }],
      downloadedUrls: [],
      history: [],
      delayMs: 500,
    }
  }
}

function makeUniqueFilename(name, usedSet) {
  let candidate = name
  let counter = 2
  const dotIdx = name.lastIndexOf('.')
  const base = dotIdx > 0 ? name.slice(0, dotIdx) : name
  const ext = dotIdx > 0 ? name.slice(dotIdx) : ''

  while (usedSet.has(candidate.toLowerCase())) {
    candidate = `${base}_${counter}${ext}`
    counter += 1
  }
  usedSet.add(candidate.toLowerCase())
  return candidate
}

function formatDuration(sec) {
  if (!sec || Number.isNaN(Number(sec))) return ''
  const s = Math.floor(Number(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
  return `${m}:${String(r).padStart(2, '0')}`
}

export default function App() {
  const [saved, setSaved] = useState(loadSavedState)
  const [activeTab, setActiveTab] = useState('docs')

  const [envStatus, setEnvStatus] = useState({
    mode: 'cloud',
    youtubeAvailable: false,
    nativeFolderPicker: false,
    ffmpegReady: false,
  })

  // Cílová složka
  const [dirHandle, setDirHandle] = useState(null)
  const [localFolderPath, setLocalFolderPath] = useState('')
  const supportsFsApi = typeof window !== 'undefined' && 'showDirectoryPicker' in window

  // Dokumenty z webu
  const [pageUrl, setPageUrl] = useState(DEFAULT_PRESET_URL)
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState('')
  const [scanMeta, setScanMeta] = useState(null)
  const [docs, setDocs] = useState([])
  const [selectedUrls, setSelectedUrls] = useState(new Set())
  const [searchFilter, setSearchFilter] = useState('')
  const [extFilter, setExtFilter] = useState('all')
  const [hideDownloaded, setHideDownloaded] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0, current: '' })
  const [logs, setLogs] = useState([])
  const stopFlagRef = useRef(false)

  // FFmpeg instalátor (lokální .exe režim)
  const [ffmpegInstall, setFfmpegInstall] = useState({
    installing: false,
    percent: 0,
    message: '',
    error: '',
  })

  // YouTube (lokální .exe režim)
  const [ytUrl, setYtUrl] = useState('')
  const [ytMode, setYtMode] = useState('audio')
  const [ytQuality, setYtQuality] = useState('1080')
  const [ytLoadingInfo, setYtLoadingInfo] = useState(false)
  const [ytError, setYtError] = useState('')
  const [ytInfo, setYtInfo] = useState(null)
  const [ytSelected, setYtSelected] = useState(new Set())
  const [ytCreateSubfolder, setYtCreateSubfolder] = useState(true)
  const [ytStatus, setYtStatus] = useState({
    running: false,
    done: 0,
    total: 0,
    currentTitle: '',
    percent: 0,
    speed: '',
    eta: '',
    status: 'Připraveno',
    logs: [],
  })
  const recordedYtUrlsRef = useRef(new Set())

  const importInputRef = useRef(null)

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved))
    } catch {
      // ignorujeme chybu kvóty
    }
  }, [saved])

  useEffect(() => {
    fetch('/api/status')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && data.mode) setEnvStatus(data)
      })
      .catch(() => {})
  }, [])

  // Polling stavu instalace FFmpeg
  useEffect(() => {
    if (!ffmpegInstall.installing) return
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/ffmpeg/status')
        if (!res.ok) return
        const data = await res.json()
        setFfmpegInstall({
          installing: Boolean(data.installing),
          percent: data.percent || 0,
          message: data.message || '',
          error: data.error || '',
        })
        if (data.ffmpegReady) {
          setEnvStatus((prev) => ({ ...prev, ffmpegReady: true }))
        }
      } catch {
        // pokračujeme
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [ffmpegInstall.installing])

  // Polling průběhu YouTube stahování
  useEffect(() => {
    if (!ytStatus.running) return
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/youtube/status')
        if (!res.ok) return
        const data = await res.json()
        setYtStatus(data)

        if (Array.isArray(data.completedItems) && data.completedItems.length > 0) {
          const fresh = data.completedItems.filter((it) => !recordedYtUrlsRef.current.has(it.url))
          if (fresh.length > 0) {
            fresh.forEach((it) => recordedYtUrlsRef.current.add(it.url))
            setSaved((prev) => ({
              ...prev,
              downloadedUrls: Array.from(
                new Set([...prev.downloadedUrls, ...fresh.map((f) => f.url)])
              ),
              history: [...fresh.reverse(), ...prev.history].slice(0, 300),
            }))
          }
        }
      } catch {
        // pokračujeme
      }
    }, 700)
    return () => clearInterval(timer)
  }, [ytStatus.running])

  const downloadedSet = useMemo(() => new Set(saved.downloadedUrls), [saved.downloadedUrls])

  const availableExts = useMemo(() => {
    const counts = {}
    for (const d of docs) counts[d.ext] = (counts[d.ext] || 0) + 1
    return Object.entries(counts).sort((a, b) => b[1] - a[1])
  }, [docs])

  const filteredDocs = useMemo(() => {
    const q = searchFilter.trim().toLowerCase()
    return docs.filter((item) => {
      if (extFilter !== 'all' && item.ext !== extFilter) return false
      if (hideDownloaded && downloadedSet.has(item.url)) return false
      if (q && !`${item.title} ${item.filename}`.toLowerCase().includes(q)) return false
      return true
    })
  }, [docs, extFilter, hideDownloaded, downloadedSet, searchFilter])

  const selectedCount = useMemo(
    () => filteredDocs.filter((d) => selectedUrls.has(d.url)).length,
    [filteredDocs, selectedUrls]
  )

  function appendLog(text, type = 'info') {
    const time = new Date().toLocaleTimeString('cs-CZ')
    setLogs((prev) => [{ time, text, type }, ...prev].slice(0, 150))
  }

  async function handlePickFolder() {
    if (envStatus.nativeFolderPicker) {
      try {
        const res = await fetch('/api/select-folder', { method: 'POST' })
        const data = await res.json()
        if (data.path) setLocalFolderPath(data.path)
      } catch (e) {
        appendLog(`Výběr složky selhal: ${e.message}`, 'error')
      }
      return
    }

    if (!supportsFsApi) {
      alert(
        'Tento prohlížeč nepodporuje přímý zápis do složky. Soubory se automaticky zabalí do ZIPu. Pro přímý zápis na HDD použij Chrome nebo Edge.'
      )
      return
    }

    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' })
      setDirHandle(handle)
    } catch (err) {
      if (err.name !== 'AbortError') {
        appendLog(`Nepodařilo se otevřít složku: ${err.message}`, 'error')
      }
    }
  }

  async function handleScan(e) {
    e?.preventDefault()
    const cleanUrl = pageUrl.trim()
    if (!cleanUrl) return

    setScanning(true)
    setScanError('')
    setDocs([])
    setSelectedUrls(new Set())
    setExtFilter('all')

    try {
      const res = await fetch('/api/docs/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: cleanUrl }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || data.detail || `HTTP ${res.status}`)

      setScanMeta({ title: data.pageTitle, url: data.sourceUrl, count: data.count })
      setDocs(data.items || [])
      setSelectedUrls(new Set((data.items || []).map((i) => i.url)))
      appendLog(`Nalezeno ${data.count} dokumentů na ${data.sourceUrl}`, 'success')
    } catch (err) {
      setScanError(err.message)
      appendLog(`Chyba při skenování: ${err.message}`, 'error')
    } finally {
      setScanning(false)
    }
  }

  function toggleOne(url) {
    setSelectedUrls((prev) => {
      const next = new Set(prev)
      if (next.has(url)) next.delete(url)
      else next.add(url)
      return next
    })
  }

  function selectAllVisible() {
    setSelectedUrls((prev) => {
      const next = new Set(prev)
      filteredDocs.forEach((d) => next.add(d.url))
      return next
    })
  }

  function clearAllVisible() {
    setSelectedUrls((prev) => {
      const next = new Set(prev)
      filteredDocs.forEach((d) => next.delete(d.url))
      return next
    })
  }

  function addBookmark() {
    const cleanUrl = pageUrl.trim()
    if (!cleanUrl || saved.bookmarks.some((b) => b.url === cleanUrl)) return
    const label = scanMeta?.title || cleanUrl.replace(/^https?:\/\//, '').slice(0, 45)
    setSaved((prev) => ({
      ...prev,
      bookmarks: [{ name: label, url: cleanUrl }, ...prev.bookmarks],
    }))
  }

  function removeBookmark(url) {
    setSaved((prev) => ({
      ...prev,
      bookmarks: prev.bookmarks.filter((b) => b.url !== url),
    }))
  }

  async function handleDownloadSelected() {
    const queue = filteredDocs.filter((d) => selectedUrls.has(d.url))
    if (queue.length === 0) return

    if (envStatus.nativeFolderPicker && !localFolderPath) {
      alert('Nejprve nahoře klikni na "Vybrat složku" a zvol místo na PC nebo externím HDD.')
      return
    }

    setDownloading(true)
    stopFlagRef.current = false
    setProgress({ done: 0, total: queue.length, current: '' })

    const usedNames = new Set()
    const useZipFallback = !envStatus.nativeFolderPicker && !dirHandle
    const zip = useZipFallback ? new JSZip() : null
    const newlyDownloaded = []
    const newHistoryItems = []

    appendLog(
      useZipFallback
        ? `Spouštím stažení ${queue.length} souborů do jednoho ZIP archivu...`
        : `Spouštím přímé ukládání ${queue.length} souborů do vybrané složky...`,
      'info'
    )

    for (let i = 0; i < queue.length; i++) {
      if (stopFlagRef.current) {
        appendLog('Stahování bylo zastaveno uživatelem.', 'warn')
        break
      }

      const item = queue[i]
      const uniqueName = makeUniqueFilename(item.filename, usedNames)
      setProgress({ done: i, total: queue.length, current: uniqueName })

      try {
        if (envStatus.nativeFolderPicker) {
          const res = await fetch('/api/docs/save-local', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: item.url,
              filename: uniqueName,
              folder: localFolderPath,
            }),
          })
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}))
            throw new Error(errData.detail || errData.error || `HTTP ${res.status}`)
          }
        } else {
          const res = await fetch(`/api/docs/download?url=${encodeURIComponent(item.url)}`)
          if (!res.ok) {
            if (res.status === 413) {
              throw new Error('Soubor je větší než limit cloudové proxy (~4,5 MB) – použij lokální .exe.')
            }
            throw new Error(`HTTP ${res.status}`)
          }
          const blob = await res.blob()
          if (dirHandle) {
            const fileHandle = await dirHandle.getFileHandle(uniqueName, { create: true })
            const writable = await fileHandle.createWritable()
            await writable.write(blob)
            await writable.close()
          } else {
            zip.file(uniqueName, blob)
          }
        }

        newlyDownloaded.push(item.url)
        newHistoryItems.push({
          title: item.title,
          filename: uniqueName,
          url: item.url,
          date: new Date().toISOString(),
          kind: 'doc',
        })
        appendLog(`Staženo: ${uniqueName}`, 'success')
      } catch (err) {
        appendLog(`Chyba (${uniqueName}): ${err.message}`, 'error')
      }

      setProgress({ done: i + 1, total: queue.length, current: uniqueName })

      if (i < queue.length - 1 && !stopFlagRef.current && saved.delayMs > 0) {
        await new Promise((r) => setTimeout(r, saved.delayMs))
      }
    }

    if (useZipFallback && newlyDownloaded.length > 0) {
      appendLog('Balím stažené soubory do ZIPu...', 'info')
      const zipBlob = await zip.generateAsync({ type: 'blob' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(zipBlob)
      a.download = `dokumenty_${new Date().toISOString().slice(0, 10)}.zip`
      a.click()
      URL.revokeObjectURL(a.href)
      appendLog('ZIP archiv připraven ke stažení.', 'success')
    }

    if (newlyDownloaded.length > 0) {
      setSaved((prev) => ({
        ...prev,
        downloadedUrls: Array.from(new Set([...prev.downloadedUrls, ...newlyDownloaded])),
        history: [...newHistoryItems, ...prev.history].slice(0, 300),
      }))
    }

    setDownloading(false)
  }

  // --- YouTube funkce (lokální .exe režim) ---
  async function handleInstallFfmpeg() {
    setFfmpegInstall({ installing: true, percent: 2, message: 'Spouštím stahování FFmpeg...', error: '' })
    try {
      await fetch('/api/ffmpeg/install', { method: 'POST' })
    } catch (err) {
      setFfmpegInstall({ installing: false, percent: 0, message: '', error: err.message })
    }
  }

  async function handleYtAnalyze(e) {
    e?.preventDefault()
    const clean = ytUrl.trim()
    if (!clean) return

    setYtLoadingInfo(true)
    setYtError('')
    setYtInfo(null)
    setYtSelected(new Set())

    try {
      const res = await fetch('/api/youtube/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: clean }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || data.error || `HTTP ${res.status}`)

      setYtInfo(data)
      setYtSelected(new Set((data.items || []).map((i) => i.url)))
    } catch (err) {
      setYtError(err.message)
    } finally {
      setYtLoadingInfo(false)
    }
  }

  async function handleYtStartDownload() {
    if (!localFolderPath) {
      alert('Nejprve nahoře klikni na "Vybrat složku" na PC nebo externím HDD.')
      return
    }
    const urlsToDownload = ytInfo
      ? ytInfo.items.filter((i) => ytSelected.has(i.url)).map((i) => i.url)
      : ytUrl.trim()
        ? [ytUrl.trim()]
        : []

    if (urlsToDownload.length === 0) return

    setYtError('')
    recordedYtUrlsRef.current = new Set()

    try {
      const res = await fetch('/api/youtube/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          urls: urlsToDownload,
          folder: localFolderPath,
          mode: ytMode,
          quality: ytQuality,
          playlistSubfolder: ytInfo?.isPlaylist && ytCreateSubfolder ? ytInfo.title : null,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || data.error || `HTTP ${res.status}`)

      setYtStatus((prev) => ({ ...prev, running: true, status: 'Startuji...' }))
    } catch (err) {
      setYtError(err.message)
    }
  }

  async function handleYtStop() {
    await fetch('/api/youtube/stop', { method: 'POST' }).catch(() => {})
  }

  function handleExportJson() {
    const blob = new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `download-hub-zaloha-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  function handleImportJson(event) {
    const file = event.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result))
        setSaved({
          bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
          downloadedUrls: Array.isArray(parsed.downloadedUrls) ? parsed.downloadedUrls : [],
          history: Array.isArray(parsed.history) ? parsed.history : [],
          delayMs: typeof parsed.delayMs === 'number' ? parsed.delayMs : 500,
        })
        appendLog('Nastavení a historie byly úspěšně importovány.', 'success')
      } catch {
        alert('Soubor nemá platný JSON formát.')
      }
    }
    reader.readAsText(file)
    event.target.value = ''
  }

  const folderLabel = envStatus.nativeFolderPicker
    ? localFolderPath || 'Nevybrána (vyber složku na PC/HDD)'
    : dirHandle
      ? `Složka: ${dirHandle.name}`
      : supportsFsApi
        ? 'Nevybrána (uloží se jako ZIP, nebo vyber složku na HDD)'
        : 'Prohlížeč ukládá jako ZIP (pro přímý zápis použij Chrome/Edge)'

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 font-bold text-white">
              DH
            </div>
            <div>
              <h1 className="text-lg font-semibold leading-tight">Download HUB</h1>
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <span
                  className={`inline-block h-2 w-2 rounded-full ${
                    envStatus.mode === 'local' ? 'bg-emerald-400' : 'bg-sky-400'
                  }`}
                />
                {envStatus.mode === 'local' ? 'Lokální režim (.exe)' : 'Online režim (Web)'}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {envStatus.mode !== 'local' && (
              <a
                href={RELEASES_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
              >
                <MonitorDown className="h-4 w-4" />
                Windows .exe (pro YouTube)
              </a>
            )}
            <button
              onClick={handleExportJson}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs hover:bg-slate-700"
            >
              <Download className="h-3.5 w-3.5" />
              Export JSON
            </button>
            <button
              onClick={() => importInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs hover:bg-slate-700"
            >
              <Upload className="h-3.5 w-3.5" />
              Import JSON
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept="application/json"
              onChange={handleImportJson}
              className="hidden"
            />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-5 px-4 py-6">
        {/* Výběr složky */}
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900 p-4">
          <div className="flex items-center gap-3">
            <FolderOpen className="h-5 w-5 text-amber-400" />
            <div>
              <div className="text-xs font-medium uppercase tracking-wide text-slate-400">
                Cílová složka na PC / externím HDD
              </div>
              <div className="text-sm font-medium text-slate-100">{folderLabel}</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {dirHandle && (
              <button
                onClick={() => setDirHandle(null)}
                className="rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
              >
                Zrušit složku (ZIP)
              </button>
            )}
            <button
              onClick={handlePickFolder}
              className="inline-flex items-center gap-2 rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-amber-400"
            >
              <FolderOpen className="h-4 w-4" />
              Vybrat složku
            </button>
          </div>
        </section>

        {/* Záložky */}
        <div className="flex gap-2 border-b border-slate-800">
          <button
            onClick={() => setActiveTab('docs')}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition ${
              activeTab === 'docs'
                ? 'border-indigo-500 text-indigo-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <FileText className="h-4 w-4" />
            Dokumenty z webu
          </button>
          <button
            onClick={() => setActiveTab('youtube')}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition ${
              activeTab === 'youtube'
                ? 'border-red-500 text-red-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Video className="h-4 w-4" />
            YouTube (MP3 / MP4 / Playlist)
          </button>
          <button
            onClick={() => setActiveTab('history')}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 text-sm font-medium transition ${
              activeTab === 'history'
                ? 'border-emerald-500 text-emerald-400'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <History className="h-4 w-4" />
            Historie ({saved.history.length})
          </button>
        </div>

        {/* ZÁLOŽKA 1: DOKUMENTY */}
        {activeTab === 'docs' && (
          <div className="space-y-4">
            <form
              onSubmit={handleScan}
              className="space-y-3 rounded-xl border border-slate-800 bg-slate-900 p-4"
            >
              <label className="block text-xs font-medium uppercase tracking-wide text-slate-400">
                Adresa stránky s hypertextovými odkazy na dokumenty
              </label>
              <div className="flex flex-wrap gap-2">
                <input
                  type="url"
                  required
                  value={pageUrl}
                  onChange={(e) => setPageUrl(e.target.value)}
                  placeholder="https://antroposof.sk/horne_menu/diela_tlac.html"
                  className="min-w-[260px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-indigo-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={scanning}
                  className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {scanning ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                  Načíst odkazy
                </button>
                <button
                  type="button"
                  onClick={addBookmark}
                  title="Uložit URL mezi oblíbené"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-sm hover:bg-slate-700"
                >
                  <Star className="h-4 w-4 text-amber-400" />
                </button>
              </div>

              {saved.bookmarks.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <span className="text-xs text-slate-500">Oblíbené:</span>
                  {saved.bookmarks.map((b) => (
                    <div
                      key={b.url}
                      className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-800/70 px-2.5 py-1 text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => setPageUrl(b.url)}
                        className="text-slate-200 hover:text-indigo-400"
                      >
                        {b.name}
                      </button>
                      <button
                        type="button"
                        onClick={() => removeBookmark(b.url)}
                        className="ml-1 text-slate-500 hover:text-red-400"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {scanError && (
                <div className="rounded-lg border border-red-900 bg-red-950/60 p-3 text-sm text-red-300">
                  {scanError}
                </div>
              )}
            </form>

            {docs.length > 0 && (
              <section className="space-y-4 rounded-xl border border-slate-800 bg-slate-900 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold">{scanMeta?.title}</h2>
                    <p className="text-xs text-slate-400">
                      Nalezeno {docs.length} dokumentů · Vybráno k uložení: {selectedCount}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs text-slate-400">
                      Pauza (ms):
                      <input
                        type="number"
                        min={0}
                        max={5000}
                        step={100}
                        value={saved.delayMs}
                        onChange={(e) =>
                          setSaved((prev) => ({
                            ...prev,
                            delayMs: Math.max(0, Number(e.target.value) || 0),
                          }))
                        }
                        className="w-20 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-white"
                      />
                    </label>

                    {!downloading ? (
                      <button
                        onClick={handleDownloadSelected}
                        disabled={selectedCount === 0}
                        className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
                      >
                        <FileDown className="h-4 w-4" />
                        Stáhnout vybrané ({selectedCount})
                      </button>
                    ) : (
                      <button
                        onClick={() => {
                          stopFlagRef.current = true
                        }}
                        className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-500"
                      >
                        <Square className="h-4 w-4" />
                        Zastavit
                      </button>
                    )}
                  </div>
                </div>

                {downloading && (
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-xs text-slate-300">
                      <span className="truncate">Stahuji: {progress.current}</span>
                      <span>
                        {progress.done} / {progress.total}
                      </span>
                    </div>
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
                      <div
                        className="h-full bg-emerald-500 transition-all"
                        style={{
                          width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%`,
                        }}
                      />
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 border-y border-slate-800 py-3">
                  <input
                    type="text"
                    value={searchFilter}
                    onChange={(e) => setSearchFilter(e.target.value)}
                    placeholder="Filtrovat podle názvu..."
                    className="w-60 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white focus:border-indigo-500 focus:outline-none"
                  />

                  <button
                    onClick={() => setExtFilter('all')}
                    className={`rounded-md px-2.5 py-1 text-xs ${
                      extFilter === 'all' ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    Vše ({docs.length})
                  </button>
                  {availableExts.map(([ext, count]) => (
                    <button
                      key={ext}
                      onClick={() => setExtFilter(ext)}
                      className={`rounded-md px-2.5 py-1 text-xs uppercase ${
                        extFilter === ext ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      .{ext} ({count})
                    </button>
                  ))}

                  <label className="ml-auto flex items-center gap-1.5 text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={hideDownloaded}
                      onChange={(e) => setHideDownloaded(e.target.checked)}
                    />
                    Skrýt již stažené
                  </label>

                  <button
                    onClick={selectAllVisible}
                    className="rounded border border-slate-700 px-2 py-1 text-xs hover:bg-slate-800"
                  >
                    Vybrat vše
                  </button>
                  <button
                    onClick={clearAllVisible}
                    className="rounded border border-slate-700 px-2 py-1 text-xs hover:bg-slate-800"
                  >
                    Zrušit výběr
                  </button>
                </div>

                <div className="max-h-[420px] divide-y divide-slate-800/70 overflow-y-auto">
                  {filteredDocs.map((item) => {
                    const isDone = downloadedSet.has(item.url)
                    return (
                      <label
                        key={item.url}
                        className="flex cursor-pointer items-center gap-3 px-2 py-2.5 text-sm hover:bg-slate-800/50"
                      >
                        <input
                          type="checkbox"
                          checked={selectedUrls.has(item.url)}
                          onChange={() => toggleOne(item.url)}
                          className="h-4 w-4 rounded border-slate-600"
                        />
                        <span className="w-12 shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-center text-[11px] font-semibold uppercase text-indigo-300">
                          {item.ext}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium text-slate-100">{item.title}</div>
                          <div className="truncate text-xs text-slate-400">{item.filename}</div>
                        </div>
                        {isDone && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-950 px-2 py-0.5 text-xs text-emerald-400">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Staženo
                          </span>
                        )}
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="text-slate-500 hover:text-slate-200"
                        >
                          <ExternalLink className="h-4 w-4" />
                        </a>
                      </label>
                    )
                  })}
                </div>
              </section>
            )}

            {logs.length > 0 && (
              <section className="rounded-xl border border-slate-800 bg-slate-900 p-4">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium uppercase tracking-wide text-slate-400">
                    Průběh
                  </span>
                  <button
                    onClick={() => setLogs([])}
                    className="text-xs text-slate-500 hover:text-slate-300"
                  >
                    Vyčistit log
                  </button>
                </div>
                <div className="max-h-40 space-y-1 overflow-y-auto font-mono text-xs">
                  {logs.map((entry, idx) => (
                    <div
                      key={idx}
                      className={
                        entry.type === 'error'
                          ? 'text-red-400'
                          : entry.type === 'success'
                            ? 'text-emerald-400'
                            : entry.type === 'warn'
                              ? 'text-amber-400'
                              : 'text-slate-300'
                      }
                    >
                      <span className="text-slate-500">[{entry.time}]</span> {entry.text}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}

        {/* ZÁLOŽKA 2: YOUTUBE */}
        {activeTab === 'youtube' && (
          <section className="space-y-4 rounded-xl border border-slate-800 bg-slate-900 p-5">
            {!envStatus.youtubeAvailable ? (
              <div className="space-y-3 rounded-xl border border-amber-800/60 bg-amber-950/30 p-5">
                <h2 className="text-base font-semibold text-amber-300">
                  YouTube stahovač vyžaduje lokální Windows verzi (.exe)
                </h2>
                <p className="text-sm text-slate-300">
                  Online verze na webu slouží pro okamžité stahování dokumentů bez instalace. Pro
                  stahování YouTube audia (MP3 192 kbps), videí (MP4) a celých playlistů spusť
                  přenosný soubor <strong>StudyHub.exe</strong> — otevře se ti toto stejné rozhraní
                  s plně funkčním YouTube motorem.
                </p>
                <a
                  href={RELEASES_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500"
                >
                  <MonitorDown className="h-4 w-4" />
                  Stáhnout StudyHub.exe pro Windows
                </a>
              </div>
            ) : (
              <>
                {/* Kontrola FFmpeg */}
                {!envStatus.ffmpegReady && (
                  <div className="space-y-3 rounded-xl border border-amber-800 bg-amber-950/40 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h3 className="text-sm font-semibold text-amber-300">
                          Jednorázová příprava: chybí FFmpeg
                        </h3>
                        <p className="text-xs text-slate-300">
                          FFmpeg slouží pro převod do MP3 a spojování HD videa. Uloží se do složky{' '}
                          <code>bin/</code> vedle <code>StudyHub.exe</code> (ideálně rovnou na tvůj
                          externí HDD).
                        </p>
                      </div>
                      <button
                        onClick={handleInstallFfmpeg}
                        disabled={ffmpegInstall.installing}
                        className="inline-flex items-center gap-2 rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                      >
                        {ffmpegInstall.installing ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Download className="h-4 w-4" />
                        )}
                        {ffmpegInstall.installing ? 'Stahuji FFmpeg...' : 'Stáhnout FFmpeg automaticky'}
                      </button>
                    </div>
                    {ffmpegInstall.installing && (
                      <div className="space-y-1">
                        <div className="text-xs text-amber-200">{ffmpegInstall.message}</div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                          <div
                            className="h-full bg-amber-400 transition-all"
                            style={{ width: `${ffmpegInstall.percent}%` }}
                          />
                        </div>
                      </div>
                    )}
                    {ffmpegInstall.error && (
                      <div className="text-xs text-red-400">{ffmpegInstall.error}</div>
                    )}
                  </div>
                )}

                {/* Formulář YouTube */}
                <form onSubmit={handleYtAnalyze} className="space-y-3">
                  <label className="block text-xs font-medium uppercase tracking-wide text-slate-400">
                    YouTube URL (jedno video nebo celý playlist)
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <input
                      type="url"
                      required
                      value={ytUrl}
                      onChange={(e) => setYtUrl(e.target.value)}
                      placeholder="https://www.youtube.com/watch?v=... nebo odkaz na playlist"
                      className="min-w-[260px] flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-red-500 focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={ytLoadingInfo || ytStatus.running}
                      className="inline-flex items-center gap-2 rounded-lg bg-slate-800 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
                    >
                      {ytLoadingInfo ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Search className="h-4 w-4" />
                      )}
                      Načíst náhled
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <select
                      value={ytMode}
                      onChange={(e) => setYtMode(e.target.value)}
                      className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm"
                    >
                      <option value="audio">Pouze audio – MP3 (192 kbps)</option>
                      <option value="video">Video – MP4</option>
                    </select>

                    {ytMode === 'video' && (
                      <select
                        value={ytQuality}
                        onChange={(e) => setYtQuality(e.target.value)}
                        className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm"
                      >
                        <option value="720">720p</option>
                        <option value="1080">1080p</option>
                        <option value="best">Nejlepší dostupná</option>
                      </select>
                    )}

                    {ytInfo?.isPlaylist && (
                      <label className="flex items-center gap-1.5 text-xs text-slate-300">
                        <input
                          type="checkbox"
                          checked={ytCreateSubfolder}
                          onChange={(e) => setYtCreateSubfolder(e.target.checked)}
                        />
                        Vytvořit podsložku podle názvu playlistu
                      </label>
                    )}

                    <div className="ml-auto flex items-center gap-2">
                      {!ytStatus.running ? (
                        <button
                          type="button"
                          onClick={handleYtStartDownload}
                          disabled={!envStatus.ffmpegReady || (!ytInfo && !ytUrl.trim())}
                          className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-500 disabled:opacity-40"
                        >
                          <FileDown className="h-4 w-4" />
                          {ytInfo
                            ? `Stáhnout vybrané (${ytSelected.size})`
                            : 'Stáhnout rovnou'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={handleYtStop}
                          className="inline-flex items-center gap-2 rounded-lg bg-slate-700 px-4 py-2 text-sm font-medium text-white hover:bg-slate-600"
                        >
                          <Square className="h-4 w-4" />
                          Zastavit
                        </button>
                      )}
                    </div>
                  </div>
                </form>

                {ytError && (
                  <div className="rounded-lg border border-red-900 bg-red-950/60 p-3 text-sm text-red-300">
                    {ytError}
                  </div>
                )}

                {/* Průběh stahování YouTube */}
                {(ytStatus.running || ytStatus.total > 0) && (
                  <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="flex flex-wrap justify-between gap-2 text-xs text-slate-300">
                      <span className="truncate font-medium">
                        {ytStatus.currentTitle || ytStatus.status}
                      </span>
                      <span>
                        {ytStatus.done} / {ytStatus.total}
                        {ytStatus.speed ? ` · ${ytStatus.speed}` : ''}
                        {ytStatus.eta ? ` · zbývá ${ytStatus.eta}` : ''}
                      </span>
                    </div>
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
                      <div
                        className="h-full bg-red-500 transition-all"
                        style={{ width: `${ytStatus.percent || 0}%` }}
                      />
                    </div>
                    <div className="text-xs text-slate-400">{ytStatus.status}</div>
                  </div>
                )}

                {/* Náhled položek playlistu / videa */}
                {ytInfo && ytInfo.items?.length > 0 && (
                  <div className="space-y-2 border-t border-slate-800 pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-sm font-semibold">{ytInfo.title}</div>
                        <div className="text-xs text-slate-400">
                          Položek: {ytInfo.items.length} · Vybráno: {ytSelected.size}
                        </div>
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => setYtSelected(new Set(ytInfo.items.map((i) => i.url)))}
                          className="rounded border border-slate-700 px-2 py-1 text-xs hover:bg-slate-800"
                        >
                          Vybrat vše
                        </button>
                        <button
                          type="button"
                          onClick={() => setYtSelected(new Set())}
                          className="rounded border border-slate-700 px-2 py-1 text-xs hover:bg-slate-800"
                        >
                          Zrušit výběr
                        </button>
                      </div>
                    </div>

                    <div className="max-h-80 divide-y divide-slate-800/70 overflow-y-auto">
                      {ytInfo.items.map((item, idx) => (
                        <label
                          key={item.url}
                          className="flex cursor-pointer items-center gap-3 px-2 py-2 text-sm hover:bg-slate-800/50"
                        >
                          <input
                            type="checkbox"
                            checked={ytSelected.has(item.url)}
                            onChange={() => {
                              setYtSelected((prev) => {
                                const next = new Set(prev)
                                if (next.has(item.url)) next.delete(item.url)
                                else next.add(item.url)
                                return next
                              })
                            }}
                          />
                          <span className="w-7 text-xs text-slate-500">{idx + 1}.</span>
                          <span className="min-w-0 flex-1 truncate">{item.title}</span>
                          {item.duration && (
                            <span className="text-xs text-slate-500">
                              {formatDuration(item.duration)}
                            </span>
                          )}
                          {downloadedSet.has(item.url) && (
                            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                          )}
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {/* Log YouTube */}
                {ytStatus.logs?.length > 0 && (
                  <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs">
                    {ytStatus.logs.map((entry, idx) => (
                      <div
                        key={idx}
                        className={
                          entry.type === 'error'
                            ? 'text-red-400'
                            : entry.type === 'success'
                              ? 'text-emerald-400'
                              : entry.type === 'warn'
                                ? 'text-amber-400'
                                : 'text-slate-300'
                        }
                      >
                        <span className="text-slate-500">[{entry.time}]</span> {entry.text}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </section>
        )}

        {/* ZÁLOŽKA 3: HISTORIE */}
        {activeTab === 'history' && (
          <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900 p-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">Stažené položky v paměti prohlížeče</h2>
              {saved.history.length > 0 && (
                <button
                  onClick={() => {
                    if (confirm('Opravdu vymazat historii stažených položek?')) {
                      setSaved((prev) => ({ ...prev, downloadedUrls: [], history: [] }))
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded border border-red-900 px-2.5 py-1 text-xs text-red-400 hover:bg-red-950"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Vymazat vše
                </button>
              )}
            </div>

            {saved.history.length === 0 ? (
              <p className="text-sm text-slate-400">Zatím tu nejsou žádné stažené soubory.</p>
            ) : (
              <div className="max-h-[420px] divide-y divide-slate-800 overflow-y-auto">
                {saved.history.map((h, idx) => (
                  <div
                    key={`${h.url}-${idx}`}
                    className="flex items-center justify-between gap-3 py-2 text-sm"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-medium text-slate-200">{h.filename}</div>
                      <div className="truncate text-xs text-slate-500">{h.url}</div>
                    </div>
                    <span className="shrink-0 text-xs text-slate-500">
                      {new Date(h.date).toLocaleString('cs-CZ')}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  )
}