# Audio Bank (Banco de Áudios Pré-Gravados)

Este diretório armazena saudações pré-geradas por nome e clipes genéricos de contingência para garantir latência próxima de `0ms`, prévia instantânea para os pais e fallback contínuo sem chamadas extras de TTS:

- **Saudações por nome (`120` nomes em `TOP_NAMES` + `extraNames` opcionais)**: `ola_<slug>.wav`, `<slug>.wav`, `ola_<slug>.mp3` ou `<slug>.mp3` — ex.: `ola_vinicius.wav`, `ola_maria.wav`, `ola_joao.wav`, `ola_sofia.wav`.
- **9 clipes genéricos (total padrão de 129 WAVs)**:
  1. `ola_generico.wav` — saudação genérica e prévia de voz de 5s para nomes fora do banco
  2. `ponte_generica.wav` — ponte (Ato 2) de contingência
  3. `despedida_mamae.wav` — despedida motivo mamãe
  4. `despedida_duendes.wav` — despedida motivo duendes
  5. `despedida_renas.wav` — despedida motivo renas
  6. `despedida_carta.wav` — despedida motivo carta
  7. `despedida_generica.wav` — despedida genérica de contingência
  8. `reply_fallback_1.wav` — resposta genérica 1 (`"Ah, que legal! Me conta mais!"`)
  9. `reply_fallback_2.wav` — resposta genérica 2 (`"Ho ho ho, entendi! E o que mais?"`)

### Regras Atuais do Servidor (`server.ts`)
1. Ao gerar arquivos via `POST /api/admin/bank/generate` (protegido por `x-admin-token`, aceitando `extraNames` separados por vírgula), o servidor normaliza o pico de todos os buffers WAV PCM 16-bit para **`0.89`** (`≈ -1 dBFS`) antes de gravá-los em disco.
2. `GET /api/bank/names` retorna os 120 nomes de `TOP_NAMES`, os nomes prontos em disco e a contagem dos clipes genéricos.
3. O lookup estático (`lookupDiskAudioBank`) é usado na **primeira chamada** (`callCount === 1`) sem elogio/conselho customizados, na prévia de voz de 5s do `ParentPanel` (custo zero de TTS) e como contingência imediata em caso de erro de cota (`429`) no Gemini TTS.
4. Arquivos válidos em `public/audio/bank/` são servidos diretamente na rota `/audio/bank/*`.  
