/**
 * ToonForge — server.js v2.0
 * Production-ready pour Render.com (plan gratuit)
 *
 * Corrections v2 :
 *   ✓ extractFirstFrame via .output().run() (pas .screenshots())
 *   ✓ SSE : res.flushHeaders() + X-Accel-Buffering: no
 *   ✓ Nettoyage auto des fichiers output > 1h
 *   ✓ Validation whitelist style/voice
 *   ✓ Vérification content-type ElevenLabs
 *   ✓ -movflags +faststart pour streaming vidéo
 *   ✓ PORT 0.0.0.0 pour Render
 */

require('dotenv').config();
const express    = require('express');
const multer     = require('multer');
const axios      = require('axios');
const ffmpeg     = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const cors       = require('cors');
const path       = require('path');
const fs         = require('fs');

ffmpeg.setFfmpegPath(ffmpegPath);

const app  = express();
const PORT = process.env.PORT || 3000;
const TMP  = path.join(__dirname, 'tmp');
const OUT  = path.join(__dirname, 'output');

[TMP, OUT].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

// Nettoyage auto fichiers output > 1h (disque éphémère Render)
function cleanOldOutputs() {
  try {
    const now = Date.now();
    fs.readdirSync(OUT).forEach(f => {
      const fp   = path.join(OUT, f);
      const stat = fs.statSync(fp);
      if (now - stat.mtimeMs > 60 * 60 * 1000) fs.unlinkSync(fp);
    });
  } catch {}
}
setInterval(cleanOldOutputs, 15 * 60 * 1000);

app.use(cors());
app.use(express.json());
app.use('/output', express.static(OUT));
app.use(express.static(path.join(__dirname, 'public')));

const storage = multer.diskStorage({
  destination: TMP,
  filename: (_, file, cb) => cb(null, `upload_${Date.now()}${path.extname(file.originalname)}`)
});
const upload = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (_, file, cb) => {
    if (file.mimetype.startsWith('video/')) cb(null, true);
    else cb(new Error('Seules les vidéos sont acceptées'));
  }
});

/* ─── UTILITAIRES FFMPEG ─── */

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function extractFirstFrame(videoPath, outPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .inputOptions(['-ss', '00:00:01'])
      .outputOptions(['-vframes', '1', '-q:v', '2', '-vf', 'scale=1280:-2'])
      .output(outPath)
      .on('error', err => reject(new Error(`FFmpeg frame: ${err.message}`)))
      .on('end',   ()  => resolve(outPath))
      .run();
  });
}

function cropTo916(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .videoFilters([
        'crop=ih*9/16:ih:(iw-ih*9/16)/2:0',
        'scale=1080:1920:force_original_aspect_ratio=decrease',
        'pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black'
      ])
      .outputOptions(['-c:v', 'libx264', '-preset', 'fast', '-crf', '22', '-an'])
      .output(outputPath)
      .on('error', err => reject(new Error(`FFmpeg crop: ${err.message}`)))
      .on('end',   ()  => resolve(outputPath))
      .run();
  });
}

function mergeVideoAudio(videoPath, audioPath, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg()
      .input(videoPath)
      .input(audioPath)
      .outputOptions([
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-shortest',
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-movflags', '+faststart'
      ])
      .output(outputPath)
      .on('error', err => reject(new Error(`FFmpeg merge: ${err.message}`)))
      .on('end',   ()  => resolve(outputPath))
      .run();
  });
}

/* ─── RUNWAYML GEN-3 ─── */

const VALID_STYLES = ['cinema', 'cartoon'];

const STYLE_PROMPTS = {
  cinema:  'cinematic animated noir film, dramatic shadows, high contrast lighting, muted desaturated palette, thick ink outlines, Studio Ghibli meets Sin City, 9:16 vertical, masterpiece quality',
  cartoon: 'vibrant cartoon animation, bold clean outlines, bright saturated colors, expressive stylized characters, Cartoon Network aesthetic, smooth cel shading, 9:16 vertical, masterpiece quality'
};

async function runwayStylize(imagePath, style, apiKey) {
  const base64 = fs.readFileSync(imagePath).toString('base64');

  const { data: job } = await axios.post(
    'https://api.dev.runwayml.com/v1/image_to_video',
    {
      model: 'gen3a_turbo',
      promptImage: `data:image/jpeg;base64,${base64}`,
      promptText: STYLE_PROMPTS[style],
      duration: 10,
      ratio: '768:1280',
      watermark: false
    },
    {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'X-Runway-Version': '2024-11-06',
        'Content-Type': 'application/json'
      },
      timeout: 30000
    }
  );

  const taskId = job.id;
  if (!taskId) throw new Error('RunwayML: aucun taskId. Vérifiez votre clé API.');
  console.log(`[Runway] Job → ${taskId}`);

  for (let i = 0; i < 72; i++) {
    await sleep(5000);
    const { data: task } = await axios.get(
      `https://api.dev.runwayml.com/v1/tasks/${taskId}`,
      {
        headers: { 'Authorization': `Bearer ${apiKey}`, 'X-Runway-Version': '2024-11-06' },
        timeout: 15000
      }
    );
    console.log(`[Runway] ${task.status} (${i + 1}/72)`);

    if (task.status === 'SUCCEEDED') {
      if (!task.output?.[0]) throw new Error('RunwayML: output vide');
      const { data } = await axios.get(task.output[0], { responseType: 'arraybuffer', timeout: 120000 });
      const out      = path.join(TMP, `runway_${Date.now()}.mp4`);
      fs.writeFileSync(out, Buffer.from(data));
      return out;
    }
    if (task.status === 'FAILED') {
      throw new Error(`RunwayML échoué: ${task.failureCode || JSON.stringify(task.failure)}`);
    }
  }
  throw new Error('RunwayML timeout (> 6 min)');
}

/* ─── ELEVENLABS ─── */

const VALID_VOICES = ['dramatic', 'comic', 'romantic'];

const VOICE_CONFIG = {
  dramatic: {
    voiceId: 'onwK4e9ZLuTAKqWW03F9',
    text: "Dans un monde où chaque image cache une vérité profonde, cette histoire va vous transporter au-delà de l'imaginaire. Préparez-vous à vivre une expérience inoubliable.",
    settings: { stability: 0.30, similarity_boost: 0.85, style: 0.90, use_speaker_boost: true }
  },
  comic: {
    voiceId: 'pqHfZKP75CvOlQylNhV4',
    text: "Et voilà, la grande aventure commence ! Enfin, si on peut appeler ça une aventure. Accrochez-vous bien, parce que ça va partir dans tous les sens !",
    settings: { stability: 0.55, similarity_boost: 0.75, style: 0.65, use_speaker_boost: false }
  },
  romantic: {
    voiceId: 'ThT5KcBeYPX3keUQqHPh',
    text: "Il était une fois une histoire d'amour plus belle que toutes les autres. Une rencontre, un regard, et soudain, le monde entier s'illumine de mille couleurs.",
    settings: { stability: 0.70, similarity_boost: 0.80, style: 0.45, use_speaker_boost: false }
  }
};

async function elevenLabsSpeak(voiceTone, apiKey) {
  const cfg = VOICE_CONFIG[voiceTone];
  const res = await axios.post(
    `https://api.elevenlabs.io/v1/text-to-speech/${cfg.voiceId}`,
    { text: cfg.text, model_id: 'eleven_multilingual_v2', voice_settings: cfg.settings },
    {
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
      responseType: 'arraybuffer',
      timeout: 60000
    }
  );

  const ct = res.headers['content-type'] || '';
  if (!ct.includes('audio') && !ct.includes('mpeg')) {
    throw new Error(`ElevenLabs erreur: ${Buffer.from(res.data).toString('utf8').slice(0, 200)}`);
  }

  const out = path.join(TMP, `voice_${Date.now()}.mp3`);
  fs.writeFileSync(out, Buffer.from(res.data));
  console.log(`[ElevenLabs] Audio → ${out}`);
  return out;
}

/* ─── ROUTE PRINCIPALE ─── */

app.post('/api/transform', upload.single('video'), async (req, res) => {
  const { style, voice, runwayKey, elevenLabsKey } = req.body;

  if (!req.file)                    return res.status(400).json({ error: 'Aucune vidéo fournie.' });
  if (!VALID_STYLES.includes(style)) return res.status(400).json({ error: `Style invalide: ${style}` });
  if (!VALID_VOICES.includes(voice)) return res.status(400).json({ error: `Voix invalide: ${voice}` });
  if (!runwayKey?.trim())            return res.status(400).json({ error: 'Clé RunwayML manquante.' });
  if (!elevenLabsKey?.trim())        return res.status(400).json({ error: 'Clé ElevenLabs manquante.' });

  const videoPath = req.file.path;
  const jobId     = Date.now().toString();
  const tmpFiles  = [videoPath];

  // SSE — flush immédiat (fix Render/nginx buffering)
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const keepalive = setInterval(() => { try { res.write(`: ping\n\n`); if (typeof res.flush === "function") res.flush(); } catch { clearInterval(keepalive); } }, 20000);
  res.on("close", () => clearInterval(keepalive));

  const send = (step, pct, message) => {
    try {
      res.write(`data: ${JSON.stringify({ step, pct, message })}\n\n`);
      if (typeof res.flush === 'function') res.flush();
    } catch {}
  };

  try {
    send('frame', 5,  'Extraction de la frame de référence...');
    const framePath = path.join(TMP, `frame_${jobId}.jpg`);
    await extractFirstFrame(videoPath, framePath);
    tmpFiles.push(framePath);

    send('crop', 14,  'Recadrage de la vidéo en 9:16...');
    const croppedPath = path.join(TMP, `cropped_${jobId}.mp4`);
    await cropTo916(videoPath, croppedPath);
    tmpFiles.push(croppedPath);

    send('runway', 22, `Génération IA "${style}" via RunwayML Gen-3… (2-4 min)`);
    const styledPath = await runwayStylize(framePath, style, runwayKey.trim());
    tmpFiles.push(styledPath);
    send('runway_done', 68, 'Stylisation IA terminée ✓');

    send('voice', 73,  `Synthèse vocale "${voice}" via ElevenLabs…`);
    const audioPath = await elevenLabsSpeak(voice, elevenLabsKey.trim());
    tmpFiles.push(audioPath);
    send('voice_done', 82, 'Voix générée ✓');

    send('crop2', 86,  'Mise en 9:16 de la vidéo stylisée...');
    const styled916 = path.join(TMP, `styled916_${jobId}.mp4`);
    await cropTo916(styledPath, styled916);
    tmpFiles.push(styled916);

    send('merge', 92,  'Assemblage final vidéo + voix...');
    const finalPath = path.join(OUT, `toonforge_${jobId}.mp4`);
    await mergeVideoAudio(styled916, audioPath, finalPath);

    send('done', 100, 'Transformation terminée !');
    res.write(`data: ${JSON.stringify({ done: true, url: `/output/toonforge_${jobId}.mp4` })}\n\n`);
    res.end();
    console.log(`[ToonForge] ✅ ${finalPath}`);

  } catch (err) {
    console.error('[ToonForge] ❌', err.message);
    try {
      res.write(`data: ${JSON.stringify({ step: 'error', pct: 0, message: err.message, isError: true })}\n\n`);
      res.end();
    } catch {}
  } finally {
    tmpFiles.forEach(f => { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {} });
  }
});

app.get('/api/health', (_, res) => res.json({ status: 'ok', version: '2.0.0', uptime: process.uptime() }));

app.get('*', (_, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n╔══════════════════════════════════════════╗\n║  ToonForge v2.0 — http://localhost:${PORT}  ║\n╚══════════════════════════════════════════╝\n`);
});
