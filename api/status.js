export default function handler(req, res) {
  res.status(200).json({
    mode: 'cloud',
    youtubeAvailable: false,
    nativeFolderPicker: false,
    ffmpegReady: false,
  })
}