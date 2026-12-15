/**
 * Cliente da AR Online — o "AR digital" do fluxo (docs/02).
 *
 * O que resolve: hoje o operador envia a Carta-Convite por fora, volta aqui,
 * marca "enviado" na mão e, dias depois, anexa o laudo baixado do portal.
 * Com a integração o envio sai daqui, o status volta por webhook e o laudo é
 * arquivado sozinho no procedimento.
 *
 * Documentação: https://docs.ar-online.com.br
 *   enviar       POST /gw/email                     um endpoint para todos os canais
 *   status       GET  /gw/{canal}/{id}
 *   comprovante  GET  /gw/sending-proof/{id}        JSON com PDF em base64
 *   laudo        GET  /gw/email/laudo/{id}          PDF binário, NÃO é base64
 *
 * Três detalhes da API que custam tempo se ninguém avisar:
 *
 *   1. O token vai no header `Authorization` **sem o prefixo Bearer**.
 *   2. O endpoint é `/gw/email` para qualquer canal. WhatsApp, SMS, voz e carta
 *      registrada são blocos dentro do mesmo corpo, e podem ser combinados.
 *      O identificador devolvido chama-se `idEmail` mesmo quando não há e-mail.
 *   3. Comprovante e laudo são coisas diferentes e chegam diferente: o
 *      comprovante vem em JSON com o PDF em base64; o laudo vem binário. Tentar
 *      dar JSON.parse no laudo é o erro óbvio.
 *
 * A integração é OPCIONAL, como as da D4Sign e do Zoom: sem token o sistema
 * segue inteiro, com o envio manual de sempre.
 */
import { timingSafeEqual } from "node:crypto";
import { TipoDocumento } from "@prisma/client";
import { ErroDeNegocio } from "./erros";

const BASE = process.env.AR_ONLINE_BASE_URL || "https://api.ar-online.com.br";
const TEMPO_LIMITE_MS = 30_000;

export function envioAutomaticoAtivo(): boolean {
  return Boolean(process.env.AR_ONLINE_TOKEN);
}

function token(): string {
  const valor = process.env.AR_ONLINE_TOKEN;
  if (!valor) {
    throw new ErroDeNegocio("A integração de AR digital não está configurada neste ambiente.");
  }
  return valor;
}

/** Erro técnico da API. Quem chama traduz para mensagem de negócio. */
export class ErroDaArOnline extends Error {
  constructor(
    readonly status: number,
    readonly corpo: string
  ) {
    super(`AR Online respondeu ${status}: ${corpo.slice(0, 300)}`);
    this.name = "ErroDaArOnline";
  }
}

/** Canais da AR Online. O nome do bloco no corpo é o mesmo do caminho de status. */
export type CanalArOnline = "email" | "whatsapp" | "sms" | "voz" | "carta";

export type Destinatario = {
  nome: string;
  email: string | null;
  telefone: string | null;
};

export type Anexo = { nome: string; conteudo: Buffer };

/**
 * Só dígitos, como a API exige ("sem máscaras").
 *
 * Devolve null quando não sobra número plausível: mandar telefone quebrado
 * gasta envio e devolve "número inválido" horas depois.
 */
export function normalizarTelefone(telefone: string | null | undefined): string | null {
  const digitos = (telefone ?? "").replace(/\D/g, "");
  if (digitos.length < 10 || digitos.length > 13) return null;
  return digitos;
}

/**
 * Canais que dá para usar com os contatos que a pessoa tem cadastrada.
 *
 * WhatsApp só entra se houver template configurado: a AR Online exige um
 * template aprovado, e o identificador dele é da conta do cliente.
 */
export function canaisPossiveis(
  destinatario: Destinatario,
  templateWhatsapp: string | undefined = process.env.AR_ONLINE_TEMPLATE_WHATSAPP
): CanalArOnline[] {
  const canais: CanalArOnline[] = [];
  if (destinatario.email) canais.push("email");
  if (normalizarTelefone(destinatario.telefone) && templateWhatsapp) {
    canais.push("whatsapp");
  }
  return canais;
}

/**
 * Canal da AR Online por Carta-Convite. Pedido do cliente em 12/2026:
 *
 *   - Carta ao Interessado Solicitante: **somente WhatsApp**;
 *   - Carta ao Interessado Convidado: **somente e-mail**.
 *
 * Antes as duas saíam pelos dois canais ao mesmo tempo. Qualquer outro
 * documento devolve null: segue o comportamento de sempre, todos os canais
 * que o cadastro permite (é o caso do aviso de cancelamento).
 */
export function canalDaCarta(tipo: TipoDocumento): "whatsapp" | "email" | null {
  if (tipo === TipoDocumento.CARTA_CONVITE_SOLICITANTE) return "whatsapp";
  if (tipo === TipoDocumento.CARTA_CONVITE_CONVIDADO) return "email";
  return null;
}

/**
 * Confere, antes de registrar o envio, se o destinatário tem o contato que o
 * canal exige. Falhar aqui, com mensagem clara, é melhor que registrar um
 * envio que nunca vai sair.
 */
export function exigirContatoDoCanal(
  destinatario: Destinatario,
  canal: "whatsapp" | "email",
  templateWhatsapp: string | undefined = process.env.AR_ONLINE_TEMPLATE_WHATSAPP
): void {
  if (canal === "email" && !destinatario.email) {
    throw new ErroDeNegocio(
      `A Carta-Convite ao Interessado Convidado sai somente por e-mail, e ${destinatario.nome} não tem e-mail cadastrado. Complete o cadastro antes de enviar.`
    );
  }
  if (canal === "whatsapp") {
    if (!templateWhatsapp) {
      throw new ErroDeNegocio(
        "A Carta-Convite ao Interessado Solicitante sai somente por WhatsApp, e o template de WhatsApp da AR Online não está configurado neste ambiente."
      );
    }
    if (!normalizarTelefone(destinatario.telefone)) {
      throw new ErroDeNegocio(
        `A Carta-Convite ao Interessado Solicitante sai somente por WhatsApp, e ${destinatario.nome} não tem celular válido cadastrado. Complete o cadastro antes de enviar.`
      );
    }
  }
}

export type PedidoDeEnvio = {
  destinatario: Destinatario;
  assunto: string;
  /** Corpo em HTML. Vai para o e-mail e para o texto de acompanhamento. */
  conteudoHtml: string;
  /** Nosso id do Envio, devolvido nos avisos para correlacionar. */
  referencia: string;
  anexo?: Anexo;
  /** Variáveis do template de WhatsApp, combinadas com o cliente. */
  variaveisDoTemplate?: Record<string, string>;
  /**
   * Template de WhatsApp deste envio. Ausente = o da carta-convite
   * (AR_ONLINE_TEMPLATE_WHATSAPP). Vazio = envio só por e-mail.
   */
  templateWhatsapp?: string;
  /**
   * Restringe o envio a um canal só (ver canalDaCarta). Ausente = todos os
   * canais que o cadastro permite.
   */
  canalUnico?: "whatsapp" | "email";
};

/** "" = sem WhatsApp. Não devolve undefined, que cairia no padrão de canaisPossiveis. */
function templateDoPedido(pedido: PedidoDeEnvio): string {
  return pedido.templateWhatsapp ?? process.env.AR_ONLINE_TEMPLATE_WHATSAPP ?? "";
}

/** Canais em que este pedido vai sair, já com a restrição de canal único. */
function canaisDoPedido(pedido: PedidoDeEnvio): CanalArOnline[] {
  const template = templateDoPedido(pedido);
  if (pedido.canalUnico) {
    exigirContatoDoCanal(pedido.destinatario, pedido.canalUnico, template);
    return [pedido.canalUnico];
  }
  const canais = canaisPossiveis(pedido.destinatario, template);
  if (canais.length === 0) {
    throw new ErroDeNegocio(
      "O destinatário não tem e-mail nem telefone cadastrado para o envio por AR digital."
    );
  }
  return canais;
}

/**
 * Variáveis do template de WhatsApp da carta-convite, com os nomes exatos que
 * a AR Online aprovou: INSTITUICAO, DATA, HORA e LINK_REUNIAO. O texto do
 * template é "…carta-convite para sessão de CONCILIAÇÃO EXTRAJUDICIAL –
 * [INSTITUICAO], em [DATA], às [HORA]…"; o link do AR Digital é anexado pela
 * própria AR Online.
 *
 * O template tem uma variável só para as partes, e quem recebe precisa ver
 * as duas — teste do cliente em 24/09: só um nome aparecia. Por isso vão
 * juntas, "Solicitante x Convidado".
 *
 * LINK_REUNIAO depende da modalidade (pedido do cliente em 24/09): sessão
 * presencial não tem sala, então a variável leva a orientação de comparecimento;
 * virtual e híbrida levam o link do Zoom. A AR Online recusa variável vazia, e
 * nem toda sessão tem a sala já criada: sem link, manda consultar a carta.
 */
export const ORIENTACAO_PRESENCIAL =
  "As orientações para comparecimento e a relação dos documentos necessários constam na carta-convite.";

export function montarVariaveisDoConvite(dados: {
  solicitante: string;
  convidado: string;
  data: string;
  hora: string;
  presencial: boolean;
  linkDaReuniao: string | null;
}): Record<string, string> {
  return {
    INSTITUICAO: `${dados.solicitante} x ${dados.convidado}`,
    DATA: dados.data,
    HORA: dados.hora,
    LINK_REUNIAO: dados.presencial
      ? ORIENTACAO_PRESENCIAL
      : dados.linkDaReuniao || "consulte a carta-convite em anexo",
  };
}

/**
 * Monta o corpo do envio. Separado da chamada de rede para poder ser testado
 * sem tocar na API — é aqui que mora a chance de errar campo.
 */
export function montarCorpo(pedido: PedidoDeEnvio): Record<string, unknown> {
  const template = templateDoPedido(pedido);
  const canais = canaisDoPedido(pedido);

  // nameTo, subject e content são obrigatórios mesmo no envio só por
  // WhatsApp; o `to` é que só entra quando há e-mail (docs da AR Online)
  const corpo: Record<string, unknown> = {
    nameTo: pedido.destinatario.nome,
    subject: pedido.assunto,
    content: pedido.conteudoHtml,
    customID: pedido.referencia,
  };

  if (canais.includes("email")) corpo.to = pedido.destinatario.email;

  if (pedido.anexo) {
    corpo.attachments = [
      { name: pedido.anexo.nome, base64: pedido.anexo.conteudo.toString("base64") },
    ];
  }

  if (canais.includes("whatsapp")) {
    corpo.whatsapp = {
      number: normalizarTelefone(pedido.destinatario.telefone),
      variables: {
        template,
        ...(pedido.variaveisDoTemplate ?? {}),
      },
    };
  }

  return corpo;
}

async function chamar(caminho: string, metodo: "GET" | "POST", corpo?: unknown): Promise<Response> {
  const resposta = await fetch(`${BASE}${caminho}`, {
    method: metodo,
    headers: {
      // sem "Bearer": é assim que a AR Online espera
      Authorization: token(),
      ...(corpo === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
    signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
  });

  if (!resposta.ok) throw new ErroDaArOnline(resposta.status, await resposta.text());
  return resposta;
}

/** Dispara a notificação e devolve o protocolo (o `idEmail` da AR Online). */
export async function enviarNotificacao(pedido: PedidoDeEnvio): Promise<{
  protocolo: string;
  canais: CanalArOnline[];
}> {
  const canais = canaisDoPedido(pedido);
  const resposta = await chamar("/gw/email", "POST", montarCorpo(pedido));
  const texto = await resposta.text();

  const dados = JSON.parse(texto) as { idEmail?: string };
  if (!dados.idEmail) {
    throw new ErroDaArOnline(resposta.status, texto);
  }

  return { protocolo: dados.idEmail, canais };
}

/**
 * Laudo pericial do envio, em PDF.
 *
 * Vem BINÁRIO, ao contrário do comprovante. Não tente decodificar como base64.
 * É este arquivo que o fluxo arquiva no procedimento como Laudo de AR.
 */
export async function baixarLaudo(protocolo: string): Promise<Buffer> {
  const resposta = await chamar(`/gw/email/laudo/${encodeURIComponent(protocolo)}`, "GET");
  return Buffer.from(await resposta.arrayBuffer());
}

/**
 * Comprovante de entrega do envio, em PDF. É a prova de entrega do WhatsApp,
 * que não tem laudo (o laudo só existe para e-mail).
 *
 * Vem em JSON, `{ "content": "<PDF em base64>" }` — o contrário do laudo.
 * Devolve null enquanto a AR Online não liberou: ela responde 404 até o envio
 * chegar ao status final em todos os canais usados.
 */
export async function baixarComprovante(protocolo: string): Promise<Buffer | null> {
  try {
    const resposta = await chamar(`/gw/sending-proof/${encodeURIComponent(protocolo)}`, "GET");
    const dados = JSON.parse(await resposta.text()) as { content?: string };
    if (!dados.content) return null;
    return Buffer.from(dados.content, "base64");
  } catch (erro) {
    if (erro instanceof ErroDaArOnline && erro.status === 404) return null;
    throw erro;
  }
}

/**
 * Qual prova de entrega buscar para o envio: o laudo, quando houve e-mail;
 * o comprovante, quando saiu só por WhatsApp.
 *
 * Envio sem canal gravado é anterior a 12/2026, quando todo envio levava
 * e-mail: segue com o laudo, como sempre foi.
 */
export function provaDeEntrega(canais: string[]): "laudo" | "comprovante" {
  if (canais.length > 0 && !canais.includes("email")) return "comprovante";
  return "laudo";
}

/** Situação atual do envio num canal. Usado quando o webhook não chegou. */
export async function consultarStatus(
  canal: CanalArOnline,
  protocolo: string
): Promise<Record<string, unknown>> {
  const resposta = await chamar(`/gw/${canal}/${encodeURIComponent(protocolo)}`, "GET");
  return JSON.parse(await resposta.text()) as Record<string, unknown>;
}

/**
 * Status que significam entrega concluída, em qualquer canal.
 *
 * A AR Online devolve texto livre em português, com variação entre canais
 * ("Entregue", "Visualizado", "Confirmou o recebimento"). Comparação sem
 * acento e sem caixa, porque a grafia oscila.
 */
const ENTREGUES = ["entregue", "visualizado", "lido", "confirmou o recebimento", "respondido"];

export function statusIndicaEntrega(status: string | null | undefined): boolean {
  if (!status) return false;
  const limpo = status
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "") // a AR Online oscila entre grafar com e sem acento
    .toLowerCase()
    .trim();
  return ENTREGUES.some((termo) => limpo.startsWith(termo));
}

/**
 * Confere o header fixo que a AR Online envia nos avisos.
 *
 * Comparação em tempo constante: igualdade com `===` vaza, pelo tempo de
 * resposta, quantos caracteres do começo o atacante já acertou.
 */
export function avisoAutentico(cabecalho: string | null): boolean {
  const esperado = process.env.AR_ONLINE_WEBHOOK_TOKEN;
  if (!esperado || !cabecalho) return false;

  const a = Buffer.from(cabecalho);
  const b = Buffer.from(esperado);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
