# Gravação da Sessão Privada de Conciliação — Zoom

Pedido do cliente (16/12/2026): ligar a sessão realizada à Ata, trazendo do
Zoom a gravação, a conversa (chat) e a transcrição da respectiva sessão. Fora
do escopo da Etapa 1, como a própria integração com o Zoom (`docs/13`).

## O que o sistema faz

Quando o Zoom termina de processar a gravação em nuvem de uma reunião criada
pelo sistema, ele avisa o webhook. O sistema então:

1. confere a assinatura do aviso (HMAC-SHA256 com o *Secret Token* do app,
   tolerância de 5 minutos no carimbo) — aviso sem assinatura válida é
   recusado com 401;
2. acha o procedimento pelo ID da reunião (`Ato.idReuniao`); reunião que o
   sistema não criou é ignorada;
3. responde ao Zoom na hora (ele exige resposta em 3 segundos) e, depois da
   resposta, **consulta a gravação pela API** — as URLs do aviso não são
   usadas — e baixa para o repositório:

| Do Zoom | Vira o documento | Nome do arquivo |
|---|---|---|
| vídeo (MP4), uma só vista, todos os trechos | `GRAVACAO_SESSAO` | `2026.0142-gravacao-2026-12-16-1405.mp4` |
| conversa da reunião (chat) | `CONVERSA_SESSAO` | `2026.0142-conversa-….txt` |
| transcrição de áudio | `TRANSCRICAO_SESSAO` | `2026.0142-transcricao-….vtt` |

Da vista do vídeo, o sistema prefere a tela compartilhada com quem fala, depois
quem fala, depois galeria — uma só, para não guardar o mesmo vídeo três vezes.

Cada arquivo guarda o ID que o Zoom deu a ele (`Documento.idExterno`, único):
aviso repetido, o aviso da transcrição (que chega depois) e o botão não
duplicam nada. Arquivo acima de 1 GB não é baixado; a linha do tempo diz qual.

Na página do procedimento, o cartão **Gravação da sessão** lista os arquivos e
tem o botão **Buscar gravação no Zoom**, para quando o aviso não chegou ou o
Zoom ainda estava processando.

Regra em `src/lib/gravacao-da-sessao.ts`; rota em
`src/app/api/webhooks/zoom/route.ts`; chamadas ao Zoom em `src/lib/zoom.ts`.

## Quem vê

**Só a equipe da câmara** (ADMIN e OPERADOR). Interessado e procurador não
veem a gravação, a conversa nem a transcrição — nem na página do procedimento,
nem em Documentos (`filtroDeDocumentos()` em `src/lib/autorizacao.ts`).

É o lado mais conservador enquanto o cliente não decide. A gravação traz
imagem, voz e documento de identidade mostrado na câmera: liberar para as
partes é decisão da controladora (LGPD), não da NX. Se decidir liberar, basta
tirar o tipo de `TIPOS_SO_DA_EQUIPE`.

## O que não vem

- **Arquivos enviados pelo chat do Zoom.** A API de gravação entrega o texto
  da conversa, não os anexos.
- **Gravação local** (no computador do anfitrião). Só gravação em nuvem passa
  pela API.
- Sessão realizada fora do Zoom, ou numa reunião que não foi criada pelo
  sistema.

## O que depende do cliente

Passo a passo para o cliente em `infra/passo-a-passo-zoom.md`, seção 9.

1. **Plano pago do Zoom com gravação em nuvem.**
2. No app *Server-to-Server OAuth* já criado no Zoom Marketplace:
   - adicionar o escopo de leitura de gravação (`cloud_recording:read:recording:admin`,
     ou `recording:read:admin` nos apps de escopo antigo);
   - em *Feature › Event Subscriptions*, criar uma inscrição com a URL
     `<AUTH_URL>/api/webhooks/zoom` e os eventos **All Recordings have
     completed** (`recording.completed`) e **Recording transcript files have
     completed** (`recording.transcript_completed`). O Zoom valida a URL na
     hora; o sistema responde sozinho ao desafio;
   - copiar o *Secret Token* da página do app para `ZOOM_WEBHOOK_SECRET_TOKEN`.
3. **Gravar.** Ou o conciliador clica em "Gravar na nuvem" em cada sessão, ou
   liga `ZOOM_GRAVACAO_AUTOMATICA=1` e toda reunião criada ou remarcada pelo
   sistema já nasce gravando em nuvem. Vem desligado: gravar a sessão é
   decisão da câmara, e as partes precisam ser avisadas. A transcrição só
   existe se a conta tiver ligado, em *Configurações › Gravação*, a opção de
   criar a transcrição de áudio da gravação em nuvem.
4. Decidir se as partes podem ver a gravação (seção anterior) e por quanto
   tempo guardá-la (`docs/04`, Dados pessoais tratados).

Sem `ZOOM_WEBHOOK_SECRET_TOKEN`, a rota responde 404 e o resto do sistema
segue igual; o botão continua funcionando se as credenciais do Zoom existirem.

## Sala de espera

O cliente pediu também uma mensagem na sala de espera ("sua sessão já vai
começar…"). **Não foi feito**: é configuração da conta do Zoom da câmara, à
qual a NX não tem acesso, e não faz parte do serviço. O passo a passo foi
enviado ao cliente para ele configurar no portal do Zoom.
