import os
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
import webbrowser
import zipfile
from pathlib import Path
from typing import List, Optional
from urllib.parse import unquote, urljoin, urlparse

import requests
import uvicorn
import yt_dlp
from bs4 import BeautifulSoup
from fastapi import FastAPI, HTTPException
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

DOC_EXTENSIONS = {
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
    "odt", "ods", "odp", "rtf", "txt", "csv",
    "epub", "mobi", "djvu",
    "zip", "rar", "7z",
    "mp3", "m4a", "wav", "ogg",
}

FFMPEG_URLS = [
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
]


def get_app_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent.parent


def get_dist_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / "dist"
    return Path(__file__).resolve().parent.parent / "dist"


def sanitize_filename(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip()
    return cleaned.rstrip(". ") or "soubor"


def find_ffmpeg_dir() -> Optional[str]:
    app_dir = get_app_dir()
    candidates = [
        app_dir / "bin" / "ffmpeg.exe",
        app_dir / "ffmpeg.exe",
        Path(r"C:\ffmpeg\ffmpeg.exe"),
    ]
    for exe in candidates:
        if exe.exists():
            return str(exe.parent)

    in_path = shutil.which("ffmpeg")
    if in_path:
        return str(Path(in_path).resolve().parent)
    return None


# --- Stav instalace FFmpeg ---
ffmpeg_lock = threading.Lock()
ffmpeg_state = {
    "installing": False,
    "percent": 0,
    "message": "",
    "error": "",
}


def run_ffmpeg_install():
    bin_dir = get_app_dir() / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)

    with ffmpeg_lock:
        ffmpeg_state.update(installing=True, percent=0, message="Stahuji FFmpeg...", error="")

    tmp_zip = Path(tempfile.gettempdir()) / "studyhub_ffmpeg.zip"
    last_error = ""

    try:
        downloaded = False
        for url in FFMPEG_URLS:
            try:
                with requests.get(url, stream=True, timeout=60) as r:
                    r.raise_for_status()
                    total = int(r.headers.get("content-length") or 0)
                    done = 0
                    with open(tmp_zip, "wb") as f:
                        for chunk in r.iter_content(chunk_size=1024 * 256):
                            if not chunk:
                                continue
                            f.write(chunk)
                            done += len(chunk)
                            if total > 0:
                                pct = min(90, int(done * 90 / total))
                                with ffmpeg_lock:
                                    ffmpeg_state["percent"] = pct
                                    ffmpeg_state["message"] = f"Stahuji FFmpeg... {pct}%"
                downloaded = True
                break
            except Exception as exc:
                last_error = str(exc)

        if not downloaded:
            raise RuntimeError(f"Nepodařilo se stáhnout FFmpeg: {last_error}")

        with ffmpeg_lock:
            ffmpeg_state["message"] = "Rozbaluji ffmpeg.exe a ffprobe.exe..."
            ffmpeg_state["percent"] = 95

        extracted = 0
        with zipfile.ZipFile(tmp_zip, "r") as zf:
            for member in zf.namelist():
                base = os.path.basename(member).lower()
                if base in ("ffmpeg.exe", "ffprobe.exe"):
                    target = bin_dir / base
                    with zf.open(member) as src, open(target, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    extracted += 1

        if extracted < 2:
            raise RuntimeError("V archivu nebyly nalezeny oba soubory (ffmpeg.exe, ffprobe.exe).")

        with ffmpeg_lock:
            ffmpeg_state.update(
                installing=False,
                percent=100,
                message="FFmpeg je připraven.",
                error="",
            )
    except Exception as exc:
        with ffmpeg_lock:
            ffmpeg_state.update(
                installing=False,
                percent=0,
                message="",
                error=str(exc),
            )
    finally:
        if tmp_zip.exists():
            try:
                tmp_zip.unlink()
            except OSError:
                pass


# --- Stav YouTube stahování ---
class DownloadCancelled(Exception):
    pass


yt_lock = threading.Lock()
yt_stop_event = threading.Event()
yt_state = {
    "running": False,
    "done": 0,
    "total": 0,
    "currentTitle": "",
    "percent": 0.0,
    "speed": "",
    "eta": "",
    "status": "Připraveno",
    "logs": [],
    "completedItems": [],
}


ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*m")
DENO_WIN_URL = "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip"


def strip_ansi(text: str) -> str:
    return ANSI_ESCAPE_RE.sub("", text)


def yt_log(text: str, kind: str = "info"):
    ts = time.strftime("%H:%M:%S")
    with yt_lock:
        yt_state["logs"].insert(0, {"time": ts, "text": strip_ansi(text), "type": kind})
        yt_state["logs"] = yt_state["logs"][:200]


def ensure_bin_in_path():
    bin_dir = str(get_app_dir() / "bin")
    current_path = os.environ.get("PATH", "")
    if bin_dir not in current_path.split(os.pathsep):
        os.environ["PATH"] = bin_dir + os.pathsep + current_path


def ensure_deno():
    ensure_bin_in_path()
    if shutil.which("deno") or (get_app_dir() / "bin" / "deno.exe").exists():
        return True

    yt_log("Jednorázová příprava: stahuji JS modul (Deno) pro YouTube...", "info")
    bin_dir = get_app_dir() / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    tmp_zip = Path(tempfile.gettempdir()) / "studyhub_deno.zip"

    try:
        with requests.get(DENO_WIN_URL, stream=True, timeout=60) as r:
            r.raise_for_status()
            with open(tmp_zip, "wb") as f:
                for chunk in r.iter_content(chunk_size=1024 * 256):
                    if chunk:
                        f.write(chunk)

        with zipfile.ZipFile(tmp_zip, "r") as zf:
            for member in zf.namelist():
                if os.path.basename(member).lower() == "deno.exe":
                    with zf.open(member) as src, open(bin_dir / "deno.exe", "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    ensure_bin_in_path()
                    yt_log("JS modul (Deno) je připraven.", "success")
                    return True

        yt_log("Upozornění: deno.exe nebyl v archivu nalezen.", "warn")
        return False
    except Exception as exc:
        yt_log(f"Upozornění: stažení Deno selhalo ({exc}), pokračuji bez něj.", "warn")
        return False
    finally:
        if tmp_zip.exists():
            try:
                tmp_zip.unlink()
            except OSError:
                pass


def run_youtube_job(
    urls: List[str],
    folder: str,
    mode: str,
    quality: str,
    playlist_subfolder: Optional[str],
):
    yt_stop_event.clear()
    ffmpeg_dir = find_ffmpeg_dir()

    target_dir = Path(folder)
    if playlist_subfolder:
        target_dir = target_dir / sanitize_filename(playlist_subfolder)
    target_dir.mkdir(parents=True, exist_ok=True)

    with yt_lock:
        yt_state.update(
            running=True,
            done=0,
            total=len(urls),
            currentTitle="",
            percent=0.0,
            speed="",
            eta="",
            status="Připravuji stahování...",
            completedItems=[],
        )

    ensure_deno()
    yt_log(f"Spouštím stahování ({len(urls)} položek) do: {target_dir}", "info")

    # Výchozí klient (s Deno JS řešičem) první, poté záložní profily
    client_profiles = [
        ("výchozí", {}),
        ("web/tv", {"youtube": {"player_client": ["web", "tv"]}}),
        ("android_vr", {"youtube": {"player_client": ["android_vr"]}}),
        ("mweb", {"youtube": {"player_client": ["mweb"]}}),
    ]

    for idx, item_url in enumerate(urls):
        if yt_stop_event.is_set():
            yt_log("Stahování bylo zastaveno uživatelem.", "warn")
            break

        with yt_lock:
            yt_state["done"] = idx
            yt_state["percent"] = 0.0
            yt_state["speed"] = ""
            yt_state["eta"] = ""
            yt_state["status"] = f"Načítám položku {idx + 1} / {len(urls)}..."

        def progress_hook(d):
            if yt_stop_event.is_set():
                raise DownloadCancelled()

            status = d.get("status")
            info = d.get("info_dict") or {}
            title = info.get("title") or os.path.basename(d.get("filename") or "")

            if status == "downloading":
                total_bytes = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                downloaded = d.get("downloaded_bytes") or 0
                pct = round((downloaded / total_bytes) * 100, 1) if total_bytes > 0 else 0.0
                speed_val = d.get("speed")
                speed_str = f"{speed_val / (1024 * 1024):.2f} MB/s" if speed_val else ""
                eta_val = d.get("eta")
                eta_str = f"{int(eta_val)} s" if eta_val is not None else ""

                with yt_lock:
                    yt_state["currentTitle"] = title
                    yt_state["percent"] = pct
                    yt_state["speed"] = speed_str
                    yt_state["eta"] = eta_str
                    yt_state["status"] = f"Stahuji ({idx + 1}/{len(urls)}): {pct}%"
            elif status == "finished":
                with yt_lock:
                    yt_state["currentTitle"] = title
                    yt_state["percent"] = 100.0
                    yt_state["status"] = "Zpracovávám přes FFmpeg..."

        base_opts = {
            "outtmpl": str(target_dir / "%(title)s.%(ext)s"),
            "progress_hooks": [progress_hook],
            "nocolor": True,
            "noplaylist": True,
            "ignoreerrors": False,
            "quiet": True,
            "no_warnings": True,
            "retries": 5,
            "fragment_retries": 5,
            "concurrent_fragments": 1,
        }

        if ffmpeg_dir:
            base_opts["ffmpeg_location"] = ffmpeg_dir

        if mode == "audio":
            base_opts["format"] = "bestaudio/best"
            base_opts["postprocessors"] = [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "192",
                },
                {"key": "FFmpegMetadata"},
            ]
        else:
            if quality == "720":
                fmt = "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best"
            elif quality == "1080":
                fmt = "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best"
            else:
                fmt = "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best"
            base_opts["format"] = fmt
            base_opts["merge_output_format"] = "mp4"

        succeeded = False
        last_error = ""

        for profile_idx, (profile_name, extractor_args) in enumerate(client_profiles):
            if yt_stop_event.is_set():
                break

            ydl_opts = dict(base_opts)
            if extractor_args:
                ydl_opts["extractor_args"] = extractor_args

            try:
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    info = ydl.extract_info(item_url, download=True)
                    title = (info or {}).get("title") or item_url

                yt_log(f"Staženo ({profile_name}): {title}", "success")
                with yt_lock:
                    yt_state["completedItems"].append(
                        {
                            "title": title,
                            "filename": f"{title}.{'mp3' if mode == 'audio' else 'mp4'}",
                            "url": item_url,
                            "date": time.strftime("%Y-%m-%dT%H:%M:%S"),
                            "kind": f"youtube-{mode}",
                        }
                    )
                succeeded = True
                break
            except DownloadCancelled:
                yt_log("Aktuální stahování přerušeno.", "warn")
                break
            except Exception as exc:
                last_error = strip_ansi(str(exc))
                if profile_idx < len(client_profiles) - 1:
                    reason = "HTTP 403" if "403" in last_error else "formát/klient"
                    yt_log(
                        f"Profil {profile_name} selhal ({reason}), zkouším záložní profil...",
                        "warn",
                    )
                    continue
                break

        if not succeeded and not yt_stop_event.is_set():
            yt_log(f"Chyba u {item_url}: {last_error[-220:]}", "error")

        with yt_lock:
            yt_state["done"] = idx + 1

        if idx < len(urls) - 1 and not yt_stop_event.is_set():
            yt_stop_event.wait(2.0)

    with yt_lock:
        yt_state["running"] = False
        yt_state["status"] = "Zastaveno" if yt_stop_event.is_set() else "Hotovo"


# --- FastAPI aplikace ---
app = FastAPI(title="Download HUB Local Engine")


class ScanRequest(BaseModel):
    url: str


class SaveDocRequest(BaseModel):
    url: str
    filename: str
    folder: str


class YoutubeInfoRequest(BaseModel):
    url: str


class YoutubeStartRequest(BaseModel):
    urls: List[str]
    folder: str
    mode: str = "audio"
    quality: str = "1080"
    playlistSubfolder: Optional[str] = None


@app.get("/api/status")
def api_status():
    return {
        "mode": "local",
        "youtubeAvailable": True,
        "nativeFolderPicker": True,
        "ffmpegReady": find_ffmpeg_dir() is not None,
    }


@app.post("/api/select-folder")
def api_select_folder():
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        selected = filedialog.askdirectory(parent=root, title="Vyberte cílovou složku")
        root.destroy()
        return {"path": selected or ""}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Dialog pro výběr složky selhal: {exc}")


@app.post("/api/ffmpeg/install")
def api_ffmpeg_install():
    if find_ffmpeg_dir() is not None:
        return {"status": "ready"}
    with ffmpeg_lock:
        if ffmpeg_state["installing"]:
            return {"status": "installing"}
    threading.Thread(target=run_ffmpeg_install, daemon=True).start()
    return {"status": "started"}


@app.get("/api/ffmpeg/status")
def api_ffmpeg_status():
    with ffmpeg_lock:
        return {
            **ffmpeg_state,
            "ffmpegReady": find_ffmpeg_dir() is not None,
        }


@app.post("/api/docs/scan")
def api_docs_scan(payload: ScanRequest):
    url = payload.url.strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Zadejte platnou HTTP/HTTPS adresu.")

    try:
        resp = requests.get(
            url,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"},
            timeout=30,
        )
        resp.raise_for_status()
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Nepodařilo se načíst stránku: {exc}")

    # Správné kódování (důležité pro starší české/slovenské weby)
    if not resp.encoding or resp.encoding.lower() == "iso-8859-1":
        resp.encoding = resp.apparent_encoding or "utf-8"

    base_url = resp.url or url
    soup = BeautifulSoup(resp.text, "html.parser")
    seen = set()
    items = []

    for a in soup.find_all("a", href=True):
        href = a["href"].strip()
        if not href or href.startswith(("#", "mailto:", "javascript:")):
            continue

        full_url = urljoin(base_url, href)
        parsed = urlparse(full_url)
        if parsed.scheme not in ("http", "https"):
            continue

        match = re.search(r"\.([a-zA-Z0-9]{2,5})$", parsed.path)
        if not match:
            continue
        ext = match.group(1).lower()
        if ext not in DOC_EXTENSIONS:
            continue

        if full_url in seen:
            continue
        seen.add(full_url)

        raw_name = unquote(parsed.path.rsplit("/", 1)[-1] or f"dokument.{ext}")
        link_text = " ".join(a.get_text().split()).strip()
        items.append(
            {
                "url": full_url,
                "filename": sanitize_filename(raw_name),
                "title": link_text or raw_name,
                "ext": ext,
            }
        )

    page_title = (
        " ".join(soup.title.get_text().split()).strip()
        if soup.title and soup.title.string
        else base_url
    )

    return {
        "sourceUrl": base_url,
        "pageTitle": page_title,
        "count": len(items),
        "items": items,
    }


@app.post("/api/docs/save-local")
def api_docs_save_local(payload: SaveDocRequest):
    folder = Path(payload.folder)
    if not folder.exists():
        folder.mkdir(parents=True, exist_ok=True)

    target = folder / sanitize_filename(payload.filename)
    try:
        with requests.get(
            payload.url,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"},
            stream=True,
            timeout=60,
        ) as resp:
            resp.raise_for_status()
            with open(target, "wb") as f:
                for chunk in resp.iter_content(chunk_size=1024 * 128):
                    if chunk:
                        f.write(chunk)
        return {"saved": str(target)}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Chyba ukládání: {exc}")


@app.post("/api/youtube/info")
def api_youtube_info(payload: YoutubeInfoRequest):
    url = payload.url.strip()
    if not url:
        raise HTTPException(status_code=400, detail="Vložte YouTube URL.")

    ydl_opts = {
        "extract_flat": "in_playlist",
        "quiet": True,
        "no_warnings": True,
        "nocolor": True,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Nepodařilo se načíst YouTube odkaz: {exc}")

    if not info:
        raise HTTPException(status_code=400, detail="Žádná data nebyla vrácena.")

    if info.get("_type") == "playlist" or "entries" in info:
        entries = []
        for entry in info.get("entries") or []:
            if not entry:
                continue
            vid_id = entry.get("id")
            vid_url = entry.get("url") or (f"https://www.youtube.com/watch?v={vid_id}" if vid_id else None)
            if vid_url and not vid_url.startswith("http"):
                vid_url = f"https://www.youtube.com/watch?v={vid_url}"
            if not vid_url:
                continue
            entries.append(
                {
                    "id": vid_id or vid_url,
                    "title": entry.get("title") or vid_url,
                    "url": vid_url,
                    "duration": entry.get("duration"),
                }
            )
        return {
            "isPlaylist": True,
            "title": info.get("title") or "YouTube Playlist",
            "items": entries,
        }

    return {
        "isPlaylist": False,
        "title": info.get("title") or "YouTube Video",
        "items": [
            {
                "id": info.get("id") or url,
                "title": info.get("title") or url,
                "url": info.get("webpage_url") or url,
                "duration": info.get("duration"),
            }
        ],
    }


@app.post("/api/youtube/start")
def api_youtube_start(payload: YoutubeStartRequest):
    if not payload.urls:
        raise HTTPException(status_code=400, detail="Nejsou vybrána žádná videa.")
    if not payload.folder:
        raise HTTPException(status_code=400, detail="Nejprve vyberte cílovou složku na PC/HDD.")
    if find_ffmpeg_dir() is None:
        raise HTTPException(
            status_code=400,
            detail="Chybí FFmpeg. Klikněte nejprve na tlačítko 'Stáhnout FFmpeg'.",
        )

    with yt_lock:
        if yt_state["running"]:
            raise HTTPException(status_code=409, detail="Stahování už běží.")

    threading.Thread(
        target=run_youtube_job,
        args=(
            payload.urls,
            payload.folder,
            payload.mode,
            payload.quality,
            payload.playlistSubfolder,
        ),
        daemon=True,
    ).start()
    return {"started": True}


@app.get("/api/youtube/status")
def api_youtube_status():
    with yt_lock:
        return dict(yt_state)


@app.post("/api/youtube/stop")
def api_youtube_stop():
    yt_stop_event.set()
    return {"stopping": True}


# Servírování zkompilovaného React rozhraní
dist_dir = get_dist_dir()
if dist_dir.exists():
    app.mount("/", StaticFiles(directory=str(dist_dir), html=True), name="static")


def find_free_port(preferred: int = 8765) -> int:
    for port in range(preferred, preferred + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("127.0.0.1", port)) != 0:
                return port
    return preferred


if __name__ == "__main__":
    port = find_free_port(8765)
    url = f"http://127.0.0.1:{port}"
    print("=" * 56)
    print("  Download HUB (lokální Windows motor)")
    print(f"  Otevírám rozhraní v prohlížeči: {url}")
    print("  Zavřením tohoto okna aplikaci ukončíte.")
    print("=" * 56)
    threading.Timer(1.2, lambda: webbrowser.open(url)).start()
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")