/**
 * Agendamento da Sessão Privada de Conciliação no Zoom.
 *
 * O que resolve: os três campos da videoconferência (link, ID e senha) nunca
 * eram preenchidos por ninguém — só lidos pelas cartas, que saíam dizendo
 * "a ser informado". Agora a reunião nasce junto com o procedimento e a
 * Carta-Convite ao Interessado Solicitante já leva o link.
 *
 * O Zoom é a plataforma oficial da câmara, definida na reunião de 24/08.
 *
 * Autenticação Server-to-Server OAuth (não é OAuth de usuário, não há tela de
 * consentimento): as credenciais são de conta, e o token vale uma hora.
 *   token    POST https://zoom.us/oauth/token?grant_type=account_credentials
 *   criar    POST https://api.zoom.us/v2/users/me/meetings
 *   remarcar PATCH  https://api.zoom.us/v2/meetings/{id}
 *   cancelar DELETE https://api.zoom.us/v2/meetings/{id}
 *   gravação GET    https://api.zoom.us/v2/meetings/{id ou uuid}/recordings
 *
 * Gravação da sessão (pedido do cliente em 12/2026): quando a gravação em
 * nuvem termina, o Zoom avisa (recording.completed) e o sistema traz o vídeo,
 * o chat e a transcrição para o repositório do procedimento. Ver
 * src/lib/gravacao-da-sessao.ts. A gravação só existe se a conta do Zoom tiver
 * gravação em nuvem e ela for ligada — automática por ZOOM_GRAVACAO_AUTOMATICA,
 * ou pelo conciliador, na hora, no botão "Gravar na nuvem".
 *
 * A integração é OPCIONAL, como a da D4Sign: sem credencial o sistema segue
 * inteiro e o operador informa os dados da reunião por fora. Nada aqui é
 * caminho obrigatório de nenhum passo do fluxo.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { ErroDeNegocio } from "./erros";
import { FUSO } from "./prazos";

const OAUTH = "https://zoom.us/oauth/token";
const API = "https://api.zoom.us/v2";
const TEMPO_LIMITE_MS = 20_000;

/** Reunião agendada, não recorrente nem instantânea. */
const TIPO_AGENDADA = 2;

/**
 * Gravação em nuvem automática da Sessão Privada de Conciliação. Desligada
 * por padrão: gravar é tratamento de dado pessoal das partes (LGPD), e a
 * câmara liga quando tiver definido o aviso às partes. ZOOM_GRAVACAO_AUTOMATICA=1
 * liga para as salas criadas ou remarcadas daí em diante.
 */
export function gravacaoAutomatica(
  valor: string | undefined = process.env.ZOOM_GRAVACAO_AUTOMATICA
): boolean {
  return /^(1|sim|true|on)$/i.test(valor?.trim() ?? "");
}

export function modoDeGravacao(): "cloud" | "none" {
  return gravacaoAutomatica() ? "cloud" : "none";
}

export function videoconferenciaAtiva(): boolean {
  return Boolean(
    process.env.ZOOM_ACCOUNT_ID &&
      process.env.ZOOM_CLIENT_ID &&
      process.env.ZOOM_CLIENT_SECRET
  );
}

function credenciais(): { contaId: string; clienteId: string; segredo: string } {
  const contaId = process.env.ZOOM_ACCOUNT_ID;
  const clienteId = process.env.ZOOM_CLIENT_ID;
  const segredo = process.env.ZOOM_CLIENT_SECRET;

  if (!contaId || !clienteId || !segredo) {
    throw new ErroDeNegocio(
      "A integração com o Zoom não está configurada neste ambiente."
    );
  }
  return { contaId, clienteId, segredo };
}

/** Erro técnico da API. Quem chama traduz para mensagem de negócio. */
export class ErroDoZoom extends Error {
  constructor(
    readonly status: number,
    readonly corpo: string,
    mensagem?: string
  ) {
    super(mensagem ?? `Zoom respondeu ${status}: ${corpo.slice(0, 300)}`);
    this.name = "ErroDoZoom";
  }
}

export type ReuniaoDoZoom = {
  idReuniao: string;
  link: string;
  senha: string | null;
};

/**
 * Instante no formato que o Zoom espera, com o fuso declarado à parte.
 *
 * Mandar UTC com "Z" e declarar timezone junto faz o Zoom converter duas
 * vezes. O jeito certo é a hora de parede local, sem sufixo, e o campo
 * `timezone` dizendo qual é o fuso.
 */
export function instanteParaZoom(quando: Date, fuso = FUSO): string {
  const partes = new Intl.DateTimeFormat("sv-SE", {
    timeZone: fuso,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(quando);

  // o locale sueco já entrega "AAAA-MM-DD HH:MM:SS"; o Zoom quer "T" no meio
  return partes.replace(" ", "T");
}

/** Assunto da reunião. Sem nome de parte: o Zoom é serviço de terceiro. */
export function topicoDaReuniao(numeroDoAto: string): string {
  return `Sessão Privada de Conciliação — Procedimento ${numeroDoAto}`;
}

async function token(): Promise<string> {
  const { contaId, clienteId, segredo } = credenciais();
  const basica = Buffer.from(`${clienteId}:${segredo}`).toString("base64");

  const resposta = await fetch(
    `${OAUTH}?grant_type=account_credentials&account_id=${encodeURIComponent(contaId)}`,
    {
      method: "POST",
      headers: { Authorization: `Basic ${basica}` },
      signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
    }
  );

  const corpo = await resposta.text();
  if (!resposta.ok) throw new ErroDoZoom(resposta.status, corpo);

  const dados = JSON.parse(corpo) as { access_token?: string };
  if (!dados.access_token) throw new ErroDoZoom(resposta.status, corpo, "Zoom não devolveu token.");
  return dados.access_token;
}

async function chamar(
  caminho: string,
  metodo: "GET" | "POST" | "PATCH" | "DELETE",
  corpo?: unknown
): Promise<string> {
  const resposta = await fetch(`${API}${caminho}`, {
    method: metodo,
    headers: {
      Authorization: `Bearer ${await token()}`,
      "Content-Type": "application/json",
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
    signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
  });

  const texto = await resposta.text();
  if (!resposta.ok) throw new ErroDoZoom(resposta.status, texto);
  return texto;
}

export async function criarReuniao(params: {
  numeroDoAto: string;
  quando: Date;
  duracaoMinutos: number;
}): Promise<ReuniaoDoZoom> {
  const texto = await chamar("/users/me/meetings", "POST", {
    topic: topicoDaReuniao(params.numeroDoAto),
    type: TIPO_AGENDADA,
    start_time: instanteParaZoom(params.quando),
    timezone: FUSO,
    duration: params.duracaoMinutos,
    settings: {
      // sala de espera ligada: sessão privada não recebe quem chega sem convite
      waiting_room: true,
      join_before_host: false,
      // gravação em nuvem automática só com ZOOM_GRAVACAO_AUTOMATICA ligada;
      // sem ela, gravar continua sendo decisão do conciliador na hora
      auto_recording: modoDeGravacao(),
    },
  });

  const dados = JSON.parse(texto) as { id?: number; join_url?: string; password?: string };
  if (!dados.id || !dados.join_url) {
    throw new ErroDoZoom(200, texto, "Zoom criou a reunião sem id ou link.");
  }

  return {
    idReuniao: String(dados.id),
    link: dados.join_url,
    senha: dados.password || null,
  };
}

/** A sessão mudou de data ou de duração: a sala precisa acompanhar. */
export async function remarcarReuniao(params: {
  idReuniao: string;
  quando: Date;
  duracaoMinutos: number;
}): Promise<void> {
  await chamar(`/meetings/${params.idReuniao}`, "PATCH", {
    start_time: instanteParaZoom(params.quando),
    timezone: FUSO,
    duration: params.duracaoMinutos,
    // a sala criada antes de a gravação automática ser ligada passa a gravar
    settings: { auto_recording: modoDeGravacao() },
  });
}

export async function cancelarReuniao(idReuniao: string): Promise<void> {
  await chamar(`/meetings/${idReuniao}`, "DELETE");
}

// ------------------------------------------------------------------ gravação

/** O que a câmara guarda de cada sessão gravada. */
export type TipoDeArquivoDaSessao = "GRAVACAO" | "CONVERSA" | "TRANSCRICAO";

export type ArquivoDaGravacao = {
  /** id do arquivo no Zoom: é ele que impede arquivar duas vezes */
  id: string;
  tipo: TipoDeArquivoDaSessao;
  extensao: string;
  tamanhoBytes: number | null;
  url: string;
  inicio: Date | null;
};

export type GravacaoDaReuniao = {
  uuid: string;
  idReuniao: string;
  inicio: Date | null;
  arquivos: ArquivoDaGravacao[];
  /** algum arquivo que interessa ainda está sendo processado pelo Zoom */
  processando: boolean;
};

/**
 * Vídeo preferido, nesta ordem. O Zoom grava a mesma sessão em várias
 * visões; uma basta, e a que mostra quem fala é a que serve de registro.
 */
const VISOES_DO_VIDEO = [
  "shared_screen_with_speaker_view",
  "active_speaker",
  "speaker_view",
  "shared_screen_with_gallery_view",
  "gallery_view",
  "shared_screen",
  "shared_screen_with_speaker_view(CC)",
];

function data(valor: unknown): Date | null {
  if (typeof valor !== "string") return null;
  const d = new Date(valor);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Lê a resposta de GET /meetings/{id}/recordings e escolhe o que se guarda:
 * um vídeo (a visão preferida, com todos os trechos, se a gravação foi
 * pausada e retomada), o chat e a transcrição. O resto — áudio avulso,
 * legenda, linha do tempo, miniaturas, resumo de IA — fica no Zoom.
 *
 * Função pura, para testar sem rede.
 */
export function interpretarGravacoes(dados: unknown): GravacaoDaReuniao {
  const d = (dados ?? {}) as Record<string, unknown>;
  const brutos = Array.isArray(d.recording_files) ? (d.recording_files as Record<string, unknown>[]) : [];

  let processando = false;
  const prontos = brutos.filter((a) => {
    const interessa = ["MP4", "CHAT", "TRANSCRIPT"].includes(String(a.file_type ?? ""));
    if (!interessa) return false;
    // status ausente: a documentação omite em alguns tipos; só "completed" é pronto
    if (a.status !== undefined && a.status !== "completed") {
      processando = true;
      return false;
    }
    return typeof a.id === "string" && a.id !== "" && typeof a.download_url === "string";
  });

  const videos = prontos.filter((a) => a.file_type === "MP4");
  const visao = VISOES_DO_VIDEO.find((v) => videos.some((a) => a.recording_type === v));
  const escolhidos = prontos.filter((a) =>
    a.file_type === "MP4"
      ? visao
        ? a.recording_type === visao
        : a === videos[0]
      : true
  );

  const tipo: Record<string, TipoDeArquivoDaSessao> = {
    MP4: "GRAVACAO",
    CHAT: "CONVERSA",
    TRANSCRIPT: "TRANSCRICAO",
  };

  return {
    uuid: String(d.uuid ?? ""),
    idReuniao: d.id === undefined || d.id === null ? "" : String(d.id),
    inicio: data(d.start_time),
    processando,
    arquivos: escolhidos
      .map((a) => ({
        id: String(a.id),
        tipo: tipo[String(a.file_type)]!,
        extensao: String(a.file_extension ?? "").toLowerCase() ||
          (a.file_type === "MP4" ? "mp4" : a.file_type === "CHAT" ? "txt" : "vtt"),
        tamanhoBytes: typeof a.file_size === "number" ? a.file_size : null,
        url: String(a.download_url),
        inicio: data(a.recording_start),
      }))
      .sort((x, y) => (x.inicio?.getTime() ?? 0) - (y.inicio?.getTime() ?? 0)),
  };
}

/**
 * Caminho da reunião na API. O número da reunião vai como está; o UUID de
 * uma ocorrência que começa com "/" ou contém "//" precisa ser codificado
 * DUAS vezes, regra do Zoom.
 */
export function caminhoDaReuniao(idOuUuid: string): string {
  const uma = encodeURIComponent(idOuUuid);
  return idOuUuid.startsWith("/") || idOuUuid.includes("//") ? encodeURIComponent(uma) : uma;
}

/**
 * Gravações de uma reunião. Com o número da reunião, o Zoom devolve a última
 * ocorrência; com o UUID (que vem no aviso), a ocorrência exata. Sem gravação
 * nenhuma, devolve null.
 */
export async function consultarGravacoes(idOuUuid: string): Promise<GravacaoDaReuniao | null> {
  try {
    return interpretarGravacoes(
      JSON.parse(await chamar(`/meetings/${caminhoDaReuniao(idOuUuid)}/recordings`, "GET"))
    );
  } catch (erro) {
    // 3301 "There is no recording for this meeting"; 404 também para reunião apagada
    if (erro instanceof ErroDoZoom && erro.status === 404) return null;
    throw erro;
  }
}

/**
 * Baixa um arquivo da gravação com a chave da conta, no cabeçalho. O link do
 * Zoom redireciona para o armazenamento deles; o fetch segue sozinho e não
 * leva o cabeçalho de autorização para outro domínio.
 */
export async function baixarArquivoDaGravacao(url: string, limiteBytes: number): Promise<Buffer> {
  if (!/^https:\/\/([a-z0-9-]+\.)*zoom\.us\//i.test(url)) {
    throw new ErroDoZoom(0, url.slice(0, 100), "Endereço de gravação fora do Zoom recusado.");
  }
  const resposta = await fetch(url, {
    headers: { Authorization: `Bearer ${await token()}` },
    // vídeo grande: o limite de tempo é do download inteiro
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!resposta.ok) {
    throw new ErroDoZoom(resposta.status, "", `Download da gravação respondeu ${resposta.status}.`);
  }
  const declarado = Number(resposta.headers.get("content-length") ?? "0");
  if (declarado > limiteBytes) {
    throw new ErroDoZoom(200, "", "O arquivo da gravação passou do tamanho máximo.");
  }
  const conteudo = Buffer.from(await resposta.arrayBuffer());
  if (conteudo.length === 0) throw new ErroDoZoom(200, "", "O Zoom entregou o arquivo da gravação vazio.");
  if (conteudo.length > limiteBytes) {
    throw new ErroDoZoom(200, "", "O arquivo da gravação passou do tamanho máximo.");
  }
  return conteudo;
}

// ------------------------------------------------------------------- webhook

/** Sem o segredo do webhook, a rota recusa tudo. */
export function avisosDoZoomAtivos(): boolean {
  return Boolean(process.env.ZOOM_WEBHOOK_SECRET_TOKEN);
}

/** Tolerância do carimbo de tempo do aviso: barra a repetição de aviso antigo. */
const TOLERANCIA_MS = 5 * 60_000;

/**
 * Confere a assinatura do aviso do Zoom: HMAC-SHA256, com o segredo do
 * webhook, de "v0:{x-zm-request-timestamp}:{corpo como chegou}", em hexa,
 * com o prefixo "v0=". Diferente da ZapSign, o aviso do Zoom É assinado.
 */
export function assinaturaDoAvisoConfere(params: {
  corpo: string;
  carimbo: string | null;
  assinatura: string | null;
  segredo?: string | undefined;
  agora?: number;
}): boolean {
  const segredo = params.segredo ?? process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
  if (!segredo || !params.carimbo || !params.assinatura) return false;
  if (!/^\d{1,13}$/.test(params.carimbo)) return false;

  // o Zoom manda em segundos; aceita milissegundos também
  const valor = Number(params.carimbo);
  const instante = valor < 1e12 ? valor * 1000 : valor;
  if (Math.abs((params.agora ?? Date.now()) - instante) > TOLERANCIA_MS) return false;

  const esperado = `v0=${createHmac("sha256", segredo)
    .update(`v0:${params.carimbo}:${params.corpo}`)
    .digest("hex")}`;
  const a = Buffer.from(params.assinatura);
  const b = Buffer.from(esperado);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Resposta ao desafio de validação do endereço (endpoint.url_validation). */
export function respostaAoDesafio(
  plainToken: string,
  segredo: string | undefined = process.env.ZOOM_WEBHOOK_SECRET_TOKEN
): { plainToken: string; encryptedToken: string } {
  if (!segredo) throw new Error("ZOOM_WEBHOOK_SECRET_TOKEN não configurado.");
  return {
    plainToken,
    encryptedToken: createHmac("sha256", segredo).update(plainToken).digest("hex"),
  };
}

export type AvisoDoZoom =
  | { tipo: "desafio"; plainToken: string }
  | { tipo: "gravacao"; idReuniao: string; uuid: string }
  | { tipo: "outro"; evento: string };

/** Eventos em que há arquivo novo: a gravação, e a transcrição, que fica pronta depois. */
const EVENTOS_DE_GRAVACAO = ["recording.completed", "recording.transcript_completed"];

/**
 * Do aviso só interessa QUAL reunião. Os links e arquivos que vêm nele são
 * ignorados: o sistema consulta a API com a chave da câmara.
 */
export function lerAvisoDoZoom(corpo: unknown): AvisoDoZoom | null {
  if (!corpo || typeof corpo !== "object") return null;
  const c = corpo as { event?: unknown; payload?: { plainToken?: unknown; object?: { id?: unknown; uuid?: unknown } } };
  const evento = typeof c.event === "string" ? c.event : "";

  if (evento === "endpoint.url_validation") {
    const plainToken = c.payload?.plainToken;
    return typeof plainToken === "string" && plainToken ? { tipo: "desafio", plainToken } : null;
  }
  if (EVENTOS_DE_GRAVACAO.includes(evento)) {
    const id = c.payload?.object?.id;
    const uuid = c.payload?.object?.uuid;
    if ((typeof id !== "number" && typeof id !== "string") || String(id) === "") return null;
    return { tipo: "gravacao", idReuniao: String(id), uuid: typeof uuid === "string" ? uuid : "" };
  }
  return { tipo: "outro", evento };
}

/** Frase para o operador, sem token nem endereço. */
export function explicarFalhaDoZoom(erro: unknown): string {
  if (erro instanceof ErroDeNegocio) return erro.message;
  if (erro instanceof ErroDoZoom) {
    if (erro.status === 401 || erro.status === 403) {
      return "O Zoom recusou o acesso às gravações. Confira se o app da câmara no Zoom tem a permissão de leitura de gravações em nuvem.";
    }
    if (erro.status === 429) return "O Zoom limitou as requisições. Aguarde um minuto e tente de novo.";
    if (erro.status >= 500) return "O Zoom está instável. Tente de novo em alguns minutos.";
    return `Não foi possível trazer a gravação do Zoom: ${erro.message}`;
  }
  if (erro instanceof Error && (erro.name === "TimeoutError" || erro.name === "AbortError")) {
    return "O Zoom demorou demais para entregar a gravação. Tente de novo em alguns minutos.";
  }
  return "Não foi possível falar com o Zoom. Tente de novo em alguns minutos.";
}
