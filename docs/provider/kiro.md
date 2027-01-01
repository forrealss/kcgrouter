# Kiro Provider (AWS CodeWhisperer)

Catatan teknis adapter Kiro: aturan protokol yang ditemukan lewat reverse-engineering,
bug yang sudah diperbaiki, dan yang masih terbuka.

Kode: `src/server/providers/kiro/`
Endpoint: `POST https://q.us-east-1.amazonaws.com/generateAssistantResponse`

## Endpoint dan identitas klien

- **Host**: API key hanya diterima di host regional Amazon Q (`q.<region>.amazonaws.com`).
  `codewhisperer.us-east-1` menjawab 400 untuk payload yang sama, dan penerusnya,
  `runtime.<region>.kiro.dev`, menolak `tokentype: API_KEY`. Kiro mendokumentasikan `q.*`
  sebagai legacy yang akan dihentikan, jadi host ini perlu dicek ulang nanti.
- **Region EU**: key dari `eu-central-1` butuh provider sendiri. UI belum bisa membuatnya,
  jadi lewat API (butuh sesi login):
  `POST /api/providers` dengan
  `{"name":"Kiro EU","transport":"kiro","baseUrl":"https://q.eu-central-1.amazonaws.com","prefix":"kiro-eu"}`.
- **Versi klien**: Kiro menolak versi IDE lama ("This version of Kiro is no longer
  supported") dan hanya membaca `User-Agent`. Semua request memakai `kiroIdentityHeaders()`
  di `identity.ts`. Kalau batas versinya naik, ubah `KIRO_IDE_VERSION` di sana.

Endpoint, identitas, dan perubahan Desember 2026 lainnya diambil dari dokumentasi Kiro serta
kode 9router dan OmniRoute. Test-nya memakai respons tiruan; belum dicoba dengan key asli.

## Ringkasan

Kiro bukan endpoint OpenAI-compatible. Formatnya milik AWS CodeWhisperer:

- **Request**: struktur `conversationState` dengan `history` + `currentMessage`, bukan array `messages`
- **Response**: frame biner AWS EventStream, bukan SSE
- **Tools**: `userInputMessageContext.tools` dengan bentuk `toolSpecification`, bukan field `tools` top-level

Protokolnya tidak terdokumentasi publik. Semua aturan di bawah diverifikasi terhadap
Kiro live (Agustus 2026) dan/atau diturunkan dari implementasi OmniRoute
(`open-sse/translator/request/openai-to-kiro.ts`, `open-sse/executors/kiro.ts`).

Kalau mengubah adapter, jalankan dulu:

```bash
bun test src/server/providers/kiro/
```

## Aturan struktural payload

Aturan ini wajib. Melanggar salah satunya menghasilkan
`400 {"message":"Improperly formed request.","reason":"REQUEST_BODY..."}` — atau lebih
buruk, **hang tanpa error**, karena Kiro menolak request tanpa mengirim frame terminasi.

### 1. Tools hanya di `currentMessage`, bukan di history

Kiro memvalidasi `toolUses`/`toolResults` di history terhadap skema tools di
`currentMessage`. Skema yang menempel di turn history membuat request ditolak.

```
currentMessage.userInputMessage.userInputMessageContext.tools  ← WAJIB di sini
history[*].userInputMessage.userInputMessageContext.tools      ← WAJIB dibersihkan
```

Ini penyebab bug paling membingungkan di sesi debugging: request pertama sukses,
request kedua hang. Sebabnya, di request pertama user turn satu-satunya *adalah*
`currentMessage`, jadi penempatan yang salah kebetulan benar. Di request kedua turn itu
bergeser ke history, skema ikut terkubur, `currentMessage` kosong.

### 2. Tool result `content` harus array blok teks

```js
content: "total 196"                 // ditolak
content: [{ text: "total 196" }]     // benar
content: [{ text: "" }]              // ditolak — string kosong tidak boleh
```

String kosong didegradasi ke `"(no output)"`. `status` berisi `"error"` untuk hasil yang
gagal (`is_error` dari klien Anthropic), selain itu `"success"`.

Isi tool result hanya dikirim di `toolResults`. `content` turn-nya dibiarkan `""`; kalau
disalin ke sana juga, output tool dibayar dua kali.

### 3. Skema tool harus disanitasi

Kiro menolak 17 keyword JSON Schema (`SCHEMA_STRIP_KEYS`, `types.ts`):

`additionalProperties`, `anyOf`, `oneOf`, `allOf`, `not`, `$schema`, `$id`, `$ref`,
`$defs`, `definitions`, `if`, `then`, `else`, `unevaluatedProperties`,
`unevaluatedItems`, `contentEncoding`, `contentMediaType`

Juga:
- `required: []` (array kosong) ditolak → dihapus
- `required` wajib ada di skema top-level → ditambahkan bila absen, dan hanya memuat
  parameter yang memang dideklarasikan
- Nama di dalam `properties` adalah nama parameter, bukan keyword → parameter bernama
  `not` atau `if` tidak ikut terhapus
- `allOf`/`oneOf`/`anyOf` di root digabung menjadi satu skema objek, supaya parameternya
  tidak hilang
- Deskripsi tool dipotong di 10.000 karakter
- Nama tool > 64 karakter ditolak → dipotong 56 char + hash SHA-256 7 char (deterministik).
  Nama yang sama dipakai di spec dan history, lalu dikembalikan ke nama asli di respons

Penting untuk klien seperti opencode yang skemanya lazim di-generate dengan
`additionalProperties: false`.

### 4. History wajib dibuka user turn

History yang diawali `assistantResponseMessage` ditolak. Disisipkan user turn
sintetis `"(empty)"`.

### 5. Peran wajib beralternasi

Dua turn berurutan dengan peran yang sama digabung: teks disambung dengan baris kosong,
`toolResults`, `images`, dan `toolUses` disatukan. Turn yang kosong diisi `"(empty)"`.

### 6. Setiap `toolUses` berpasangan dengan `toolResults` di user turn berikutnya

Pasangan dicocokkan per id. Yang tidak punya pasangan (misal history terpotong) ditolak
Kiro, jadi diubah menjadi teks:

```
[Tool Result (toolUseId)]
<isi>

[Tool call: nama({...argumen})]
```

Argumen tool yang bukan objek JSON dikirim sebagai `{}`.

### 7. Tools disintesis dari history bila caller tidak mengirimnya

Kalau history mereferensi `toolUses` tapi request tidak membawa `tools`, Kiro menolak.
Spesifikasi minimal dibuat dari nama tool yang ada di history supaya konteks tool-call
tidak hilang di turn lanjutan.

## Gambar

Hanya model Claude dan `kimi-k3` yang menerima gambar, dan hanya dalam bentuk base64
inline. Gambar lain diganti catatan `[N image(s) omitted: ...]` di teks turn-nya, supaya
model tahu ada yang hilang. `gpt-5.6-*` dan `auto` belum diaktifkan karena belum ada bukti
bahwa Kiro menerimanya.

## Batas output dan reasoning effort

`maxTokens` default 32.000 dan dibatasi 64.000.

Effort dari klien dikirim lewat `additionalModelRequestFields`, sesuai keluarga model:

| Model | Field |
|---|---|
| Claude Opus/Sonnet 4.6 ke atas | `output_config.effort` + `thinking: {type: "adaptive", display: "summarized"}` |
| `gpt-5.6-*`, `amazon-ergo` | `reasoning.effort` |
| Lainnya | tidak dikirim |

`minimal` menjadi `low`, dan `xhigh` menjadi `high` di versi 4.6. `none` hanya berlaku untuk
GPT-5.6. `temperature` dibuang setiap kali field ini dikirim, karena modelnya menolak
kombinasi itu.

## Terminasi stream

Bagian tersulit. **Kiro sering tidak mengirim `messageStopEvent`**, dan AWS menahan
socket tetap terbuka setelah turn selesai — jadi EOF juga tidak datang.

Tiga varian trailer yang teramati dari log live:

| # | Urutan trailer | Akhir |
|---|---|---|
| 1 | `metadataEvent` → `contextUsageEvent` → `meteringEvent` | EOF |
| 2 | `metadataEvent` → `contextUsageEvent` → `meteringEvent` | socket ditahan |
| 3 | `metadataEvent` → `contextUsageEvent` | socket ditahan |

`meteringEvent` **opsional** (varian 3 membuktikannya). `metadataEvent` satu-satunya
frame yang hadir di ketiga varian dan selalu paling awal — jadi itu penanda terminal
yang dipakai.

Detail penting: terminasi di `metadataEvent` **tidak langsung** menutup stream.
Trailer biasanya datang dalam satu read, jadi `drainQueue` menghabiskan seluruh chunk
dulu. Kalau sesudah itu belum ada data usage, stream menunggu paling lama 500 ms
(`TRAILER_WAIT_MS`) untuk `contextUsageEvent` yang datang di read berikutnya.

Sinyal terminasi yang dikenali, semuanya di `handleFrame`:

- `messageStopEvent` (terdokumentasi, tapi jarang dikirim)
- `eventType === "done"`
- `payload.messageStopEvent` (bentuk bersarang)
- `meteringEvent`
- `metadataEvent` (andalan utama)
- EOF (`done=true`) sebagai fallback

`stopReason` di `metadataEvent`/`messageStopEvent` menentukan alasan selesai: `MAX_TOKENS`
dan `MODEL_CONTEXT_WINDOW_EXCEEDED` → `length`, `CONTENT_FILTERED` dan
`GUARDRAIL_INTERVENED` → `content_filter`, `MALFORMED*` → error 502. Selain itu `tool_call`
atau `stop`, tergantung ada tidaknya tool call.

## Error di tengah stream

Kiro bisa menjawab 200 lalu mengirim kegagalan sebagai frame. Semuanya dilempar sebagai
`ProviderError`, sehingga router bisa pindah akun selama belum ada output:

| Kejadian | Status |
|---|---|
| Frame `exception` (`:exception-type`) atau `error` (`:error-code`): `Throttl*` | 429 |
| idem: `Validation*` | 400 |
| idem: `ServiceUnavailable*` | 503 |
| idem: lainnya | 502 |
| Panjang frame tidak masuk akal (< 16 byte atau > 16 MiB) | 502 |
| EOF tanpa output dan tanpa sinyal selesai | 502 |

## Tool calling

`toolUseEvent.input` datang dalam **dua bentuk berbeda**, dan salah menanganinya
membuat tool gagal jalan tanpa pesan error:

| Bentuk | Sifat | Penanganan |
|---|---|---|
| `string` | fragmen JSON inkremental, bisa digabung | diteruskan langsung |
| `object` | **partial object yang tumbuh** — tiap frame menggantikan sebelumnya | dibuffer, di-flush sekali |

Kalau bentuk object diteruskan tiap frame, hasilnya prefiks JSON yang saling tumpang:

```
{"command":"l"}{"command":"ls -la"}   ← JSON rusak, tool tidak jalan
```

Flush bersifat idempotent (`emittedToolArgs`) supaya frame `stop: true` yang disusul
`messageStopEvent` tidak mengirim argumen dua kali.

Satu frame juga bisa membawa **array** tool use, bukan hanya satu objek. Tool use tanpa
`toolUseId` diberi id buatan yang unik.

## Frame event yang ditangani

| Event | Aksi |
|---|---|
| `assistantResponseEvent` | konten teks, dipisah dari tag `<thinking>` inline |
| `reasoningContentEvent` | reasoning → channel `reasoning` (4 bentuk payload) |
| `codeEvent` | konten teks |
| `toolUseEvent` | tool call (objek atau array) |
| `metricsEvent` | **token usage asli** (`inputTokens`/`outputTokens`, bisa bersarang di `payload.metricsEvent`) |
| `usageEvent` | token usage asli (alternatif) |
| `meteringEvent` | **credits** (`usage` + `unit`) + terminal — BUKAN token |
| `metadataEvent` | terminal, `stopReason`, dan kadang token usage asli di `usage` |
| `contextUsageEvent` | `contextUsagePercentage` (dipakai fallback estimasi usage) |
| `followupPromptEvent` | dikonsumsi, tanpa aksi |

Reasoning dikirim ke field `reasoning`, bukan `delta`. Kalau salah channel, teks
thinking bocor sebagai konten biasa ke pengguna.

## Deteksi token usage

Kiro **tidak mengirim token count secara konsisten**. Yang terverifikasi dari
OmniRouter/9router (`open-sse/executors/kiro.js`) dan log live:

- **`metricsEvent`/`usageEvent`/`metadataEvent.usage`** — frame yang bisa membawa token
  asli (`inputTokens`/`outputTokens`, camelCase). Jarang muncul di log live.
- **`meteringEvent`** — membawa **credits** (`usage` + `unit`), bukan token.
  Membacanya sebagai `inputTokens`/`outputTokens` (asumsi lama) menghasilkan
  usage 0 permanen. Credits hanya dicatat di log `KIRO_DEBUG`.
- **Fallback estimasi** — saat tidak ada token asli (sering terjadi), usage
  diestimasi ala OmniRouter: output dari panjang karakter yang dikirim ÷ 4 (termasuk
  nama dan argumen tool), input dari `contextUsagePercentage` × context window model
  dikurangi output, karena persentase itu sudah mencakup seluruh konteks.

Implementasi di `src/server/providers/kiro/usage.ts`.

## Debugging

Set `KIRO_DEBUG=1` untuk mencatat tiap frame upstream:

```bash
KIRO_DEBUG=1 bun dev
```

Output:

```
[kiro] stream opened 200
[kiro] read done=false bytes=252 queued=252
[kiro] frame {":event-type":"assistantResponseEvent",...}
[kiro] frame {":event-type":"metadataEvent",...}
[kiro] finishing on stop signal
```

Yang perlu dilihat saat request hang:

1. Ada baris `[kiro] finishing ...`? Kalau tidak, stream tidak pernah menutup.
2. `:event-type` frame terakhir — paling menentukan.
3. `done=` pernah `true`?
4. `queued=` di baris terakhir — kalau bukan nol, ada byte sisa yang tak membentuk frame utuh.

Karena protokolnya tidak terdokumentasi, log frame adalah satu-satunya cara andal
mendiagnosis. Menebak dari gejala gagal lima kali berturut-turut di sesi debugging awal;
log mentah menyelesaikannya dalam satu iterasi.

## Bug yang sudah diperbaiki

Sebelas bug, tiga lapisan.

**Payload**
1. `req.tools` tidak pernah dikirim ke Kiro — model tidak tahu ada tool sama sekali
2. Tool result dikirim sebagai string, bukan `[{ text }]`
3. Skema tool tidak disanitasi → 400
4. Tools ditempel ke history, bukan `currentMessage`
5. Tool result di message role `user` (bentuk Anthropic) dibuang total
6. History bisa dibuka assistant turn / peran tidak beralternasi
7. Tool result orphan tidak di-inline
8. Tools tidak disintesis dari history
9. Tool results ditempatkan di ujung history setelah assistant berikutnya → `400 TOOL_USE_RESULT_MISMATCH`

**Stream**
10. Terminasi turn — `messageStopEvent` diasumsikan selalu ada
11. Tool args bentuk object digabung, bukan dibuffer; flush tidak idempotent

## Yang masih terbuka

- **`conversationId` masih acak per request.** Id yang stabil mungkin membuat cache prompt
  Kiro terpakai (`conversationId()` di `helpers.ts` sudah tersedia), tapi dua chat dengan
  pembuka yang sama akan berbagi id. Pastikan dulu dengan key asli bahwa Kiro tidak membawa
  state antar chat.
- **Gambar untuk `gpt-5.6-*` dan `auto`** menunggu satu request live yang berhasil.
- **`claude-haiku-5.5` dan `kimi-k3`**: id-nya diambil dari klien Kiro lain, belum tercantum
  di daftar id resmi.

## Jalur non-streaming (`send()`)

Kiro selalu menjawab dengan EventStream, jadi `send()` mengumpulkan hasil `sendStream()`.
Terminasi, error, usage, dan alasan selesai otomatis sama di kedua jalur. Argumen tool tetap
berupa string JSON, atau `{}` bila kosong.

## Test

| File | Cakupan |
|---|---|
| `__tests__/adapter.payload.test.ts` | bentuk payload: tools, tool result, sanitasi skema, aturan struktural, effort, endpoint, identitas |
| `__tests__/adapter.stream.test.ts` | parsing frame, terminasi, tool call, reasoning, usage, error |

Keduanya memakai encoder frame AWS EventStream sendiri (`buildFrameWithHeaders`) untuk
mensimulasi respons Kiro tanpa jaringan, plus `mockFetchNoClose` untuk mereproduksi
socket yang ditahan terbuka. Test stream punya timeout 3 detik dan gagal dengan
`STREAM_HANG` — jadi regresi terminasi langsung terdeteksi, bukan menggantung.

```bash
bun test src/server/providers/kiro/                              # semua
bun test src/server/providers/kiro/__tests__/adapter.stream.test.ts
```

## Pelajaran

Setiap gejala di sesi debugging ini punya penyebab di lapisan yang **berbeda** dari
tempat gejala muncul. Tool tidak jalan → payload, bukan stream. Stream hang → payload
ditolak, bukan parsing. Perbaikan streaming yang benar tidak menyembuhkan payload yang
sudah ditolak sejak awal.

Untuk protokol tanpa dokumentasi, urutan yang terbukti bekerja:

1. Ambil data mentah (`KIRO_DEBUG=1`) sebelum mengubah apa pun
2. Tulis test yang mereproduksi urutan frame persis dari log
3. Pastikan test itu **gagal** dulu
4. Baru perbaiki

Lima perbaikan pertama di sesi ini dibuat tanpa langkah 1 dan gagal semua.
