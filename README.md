# Baixador de Vídeos — extensão para Google Chrome

[![testes](https://github.com/igortude/baixador-de-videos/actions/workflows/testes.yml/badge.svg)](https://github.com/igortude/baixador-de-videos/actions/workflows/testes.yml)

Detecta os vídeos que a página carrega (inclusive dentro de players embutidos/iframes)
e faz o download direto do Chrome, sem precisar de outro navegador.

> **Uso responsável.** Use apenas para baixar conteúdo que você tem direito de baixar:
> material próprio, licenciado para download ou de domínio público. A extensão **não
> contorna DRM**. Vídeos protegidos (Widevine, FairPlay, PlayReady, SAMPLE-AES) são
> recusados de propósito. Respeite os termos de uso de cada site. O uso é de
> responsabilidade de quem instala.

## Instalar

A extensão não está na Chrome Web Store e é instalada em modo desenvolvedor.

1. Baixe o `.zip` da [última versão](https://github.com/igortude/baixador-de-videos/releases/latest) e descompacte
   (ou clone este repositório).
2. Abra `chrome://extensions` no Chrome.
3. Ative o **Modo do desenvolvedor** (canto superior direito).
4. Clique em **Carregar sem compactação** e escolha a pasta descompactada.
5. (Opcional) Clique no ícone de quebra-cabeça da barra e fixe o **Baixador de Vídeos**.

> Páginas que já estavam abertas antes da instalação precisam ser recarregadas (F5).

## Usar

**Jeito rápido:** passe o mouse sobre o vídeo → clique no botão vermelho **⬇ Baixar vídeo**
que aparece no canto superior direito do player. Abre a aba de download (passo 4 abaixo).
Se o botão disser “Dê play no vídeo primeiro”, dê play e clique de novo.
O botão some sozinho depois de ~2,5 s com o mouse parado (também em tela cheia) e volta
quando você mexe o mouse. Com o mouse parado em cima dele, ele não some.
O botão pode ser desligado no popup (caixa “Mostrar botão…” no rodapé).

**Pelo ícone da extensão:**

1. Abra a página do vídeo e dê **play** (é assim que o vídeo é detectado).
2. O ícone da extensão mostra um número vermelho com a quantidade de vídeos encontrados.
3. Clique no ícone → **Baixar** no vídeo desejado.
4. Abre uma aba de download: confira o nome, escolha a qualidade (se houver) e clique em **Baixar**.
5. Escolha onde salvar. O arquivo é gravado direto no disco enquanto baixa — mantenha a aba aberta.

Se nada aparecer, clique em **Escanear página** no popup.
**Copiar link** copia o endereço do vídeo (útil para usar no `yt-dlp`).

## O que funciona

| Tipo | Suporte |
|---|---|
| MP4 / WebM / MOV direto | ✅ grava no disco conforme baixa |
| HLS (`.m3u8`, a maioria dos sites de streaming) | ✅ baixa os segmentos em paralelo e converte para **MP4** |
| HLS criptografado com AES-128 | ✅ |
| Sites com proteção de hotlink (exigem Referer) | ✅ a extensão envia o Referer do site original |
| Várias qualidades | ✅ escolhe a melhor por padrão |
| DASH (`.mpd`) | ❌ use “Copiar link” + `yt-dlp` |
| Vídeos com DRM (Netflix, Prime, Disney+, etc.) | ❌ impossível por design |
| HLS com áudio em trilha separada | ⚠️ o vídeo pode ficar sem som (a página avisa) |

## Arquivos

- `background.js` — detecta vídeos pelo tráfego de rede e gerencia o selo do ícone
- `content.js` — botão flutuante “Baixar vídeo” sobre os vídeos (roda em todos os frames)
- `popup.*` — lista de vídeos da aba atual
- `downloader.*` — página de download (progresso, qualidade, cancelar)
- `hls.js` — motor HLS: playlist, segmentos em paralelo, AES-128, conversão
- `common.js` — utilitários e regras de Referer
- `lib/mux-mp4.min.js` — [mux.js](https://github.com/videojs/mux.js) 7.1.1 (Apache-2.0), conversão TS → MP4

## Como funciona o HLS

1. Lê a playlist master, escolhe a qualidade e lê a playlist de mídia.
2. Seis downloads de segmentos rodam em paralelo, com retry e backoff exponencial (erros 4xx não são repetidos).
3. Uma janela limita quantos segmentos ficam em memória à frente da escrita, e um único escritor grava **em ordem** no disco.
4. Segmentos AES-128 são decifrados com WebCrypto. O IV vem da playlist ou do número de sequência, conforme a RFC 8216.
5. MPEG-TS é convertido para MP4 em streaming pelo mux.js. fMP4 é gravado direto, com o segmento de inicialização na frente.

## Testes

O `hls.js` não depende de DOM e roda em Node. Os testes cobrem o parser de playlist,
a decifragem AES-128 (IV explícito e derivado da sequência), a ordem de escrita com
segmentos chegando fora de ordem, BYTERANGE, fMP4, cancelamento e recusa de DRM.

```sh
npm test   # Node 20+, sem dependências
```

## Gerar o pacote

```sh
npm run package   # gera dist/baixador-de-videos-<versão>.zip só com os arquivos da extensão
```

Cada tag `v*` publica o `.zip` automaticamente em [Releases](https://github.com/igortude/baixador-de-videos/releases).

## Licença

[MIT](LICENSE). O mux.js é distribuído sob Apache-2.0. Veja [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
