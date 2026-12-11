# Nexus Gateway

Relay lokal **OpenAI-compatible** + chat console profesional.
Jalankan di Windows, lalu arahkan **XRouter** (atau klien OpenAI apa pun) ke gateway ini.

Zero dependency — hanya modul bawaan Node. Butuh **Node.js 18+**.

---

## 1. Menjalankan

```
start.bat
```

atau manual:

```
node server.js
```

Buka <http://127.0.0.1:8787> → klik **Settings** → isi Base URL + API Key provider upstream (XRouter).

| Env | Default | Keterangan |
|---|---|---|
| `PORT` | `8787` | port gateway |
| `HOST` | `127.0.0.1` | pakai `0.0.0.0` bila perlu diakses dari perangkat lain |
| `GATEWAY_API_KEY` | _(kosong)_ | bila diisi, semua `/v1/*` wajib `Authorization: Bearer <key>` |
| `CONFIG_PATH` | `./config.json` | lokasi file konfigurasi |
| `UPSTREAM_TIMEOUT_MS` | `180000` | timeout request ke upstream |

## 2. Konfigurasi

Tersimpan di `config.json` (dibuat otomatis) atau lewat UI Settings:

```json
{
  "baseUrl": "https://xrouter.example.com/v1",
  "apiKey": "ISI_API_KEY_UPSTREAM",
  "model": "nama-model",
  "systemPrompt": "",
  "temperature": 0.7,
  "maxTokens": 0
}
```

`apiKey` **tidak pernah** dikirim balik ke browser — API hanya mengembalikan `apiKeySet` + `apiKeyMasked`.

## 3. Endpoint

| Method | Path | Fungsi |
|---|---|---|
| POST | `/v1/chat/completions` | Chat completion, mendukung `stream: true` (SSE) — ini yang dipakai XRouter |
| GET | `/v1/models` | Daftar model (diteruskan dari upstream, ada fallback) |
| GET | `/api/health` | Status gateway + upstream |
| GET/POST | `/api/config` | Baca / ubah konfigurasi |
| POST | `/api/test` | Uji koneksi ke upstream |
| POST | `/api/chat` | Endpoint streaming untuk UI |
| POST | `/api/eval` | Eval batch: jalankan banyak prompt, balas NDJSON / JSON + ringkasan |

### Pasang di XRouter

- **Base URL**: `http://127.0.0.1:8787/v1`
- **API Key**: isi `GATEWAY_API_KEY` bila diaktifkan, atau sembarang string bila tidak
- **Model**: nama model yang tersedia di upstream (diteruskan apa adanya)

Contoh uji:

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer bebas" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"halo"}]}'
```

Streaming:

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","stream":true,"messages":[{"role":"user","content":"halo"}]}'
```

## 3b. Eval batch (opsional)

Halaman terpisah di `http://127.0.0.1:8787/eval.html` — tampilan chat utama tidak berubah sama sekali.

- Tempel daftar prompt (satu per paragraf, atau pisahkan dengan `---`).
- Atur model, temperature, max tokens, dan konkurensi (1–3).
- Hasil per prompt (output, latensi, token, error) muncul begitu tiap item selesai.
- Ringkasan: jumlah ok/gagal, rata-rata, p50, p95, total token, durasi.
- Ekspor CSV / JSON atau salin semua hasil.

Lewat API:

```bash
curl -s http://127.0.0.1:8787/api/eval \
  -H "Content-Type: application/json" \
  -d '{"prompts":["1+1?","Apa itu HTTP?"],"stream":false}'
```

| Field | Default | Catatan |
|---|---|---|
| `prompts` | — | array string atau satu teks (dipisah baris kosong / `---`), maks 100 |
| `model` | model di Settings | salah satu wajib terisi |
| `systemPrompt` | system prompt Settings | — |
| `concurrency` | 1 | maks 3 |
| `stream` | `true` | `true` → NDJSON (`start`/`item`/`done`), `false` → JSON tunggal |

## 4. Catatan

- `baseUrl` dinormalisasi: tanpa path → ditambah `/v1`; trailing slash dibuang.
- Error upstream diteruskan dengan bentuk OpenAI (`error.message`, `error.type`, `error.code`) + status asli.
- CORS terbuka agar bisa dipanggil dari halaman web lain.
- Log tidak pernah menulis API key; key hanya di `config.json` / env.

## 5. Struktur

```
E:\AI agent
├─ server.js            # gateway + static server (zero dependency)
├─ public/index.html    # chat console (satu file, tanpa build step)
├─ config.example.json  # contoh konfigurasi
├─ start.bat            # launcher Windows
└─ README.md
```
