/**
 * Gravação da Sessão Privada de Conciliação no repositório do procedimento —
 * pedido do cliente em 12/2026: "vincular o zoom ao sistema para ligar a
 * sessão realizada à ATA, no que for possível: a gravação ou o link da
 * gravação, documentos e conversas da respectiva sessão".
 *
 * O que se traz do Zoom, de cada sessão gravada em nuvem:
 *   - o vídeo (GRAVACAO_SESSAO), uma visão só — a que mostra quem fala;
 *   - o chat da reunião (CONVERSA_SESSAO), com as mensagens trocadas;
 *   - a transcrição do áudio (TRANSCRICAO_SESSAO), se a conta gerar.
 *
 * O link da gravação no Zoom NÃO é guardado: ele expira com a retenção da
 * conta e abre o vídeo para quem tiver a senha. A cópia no repositório da
 * câmara é a que fica, com download pelo sistema, como todo documento.
 *
 * Arquivo compartilhado DENTRO do chat do Zoom não vem: a API de gravação não
 * entrega esses anexos, só o texto da conversa (onde aparece o nome do arquivo).
 *
 * Só a equipe da câmara vê esses arquivos (TIPOS_SO_DA_EQUIPE, em
 * autorizacao.ts). Liberar a gravação para Interessados e procuradores é
 * decisão do cliente, ainda não tomada.
 *
 * Quem chama: o aviso do Zoom (recording.completed), sozinho, e o botão
 * "Buscar gravação no Zoom" da tela do procedimento. Idempotente pelo id de
 * cada arquivo no Zoom (Documento.idExterno, único).
 */
import { Prisma, TipoDocumento, TipoEvento } from "@prisma/client";
import { registrarAuditoria } from "./auditoria";
import { db } from "./db";
import { ErroDeNegocio } from "./erros";
import { FUSO } from "./prazos";
import { enviarArquivo, montarChave, removerArquivo } from "./storage";
import {
  baixarArquivoDaGravacao,
  consultarGravacoes,
  type ArquivoDaGravacao,
  type GravacaoDaReuniao,
  type TipoDeArquivoDaSessao,
} from "./zoom";

/**
 * Teto por arquivo. A sessão dura 10 minutos; um vídeo de uma hora em 720p
 * fica bem abaixo disso. Acima, algo está errado — e o arquivo é baixado em
 * memória.
 */
export const TAMANHO_MAXIMO_DA_GRAVACAO = 1024 * 1024 * 1024;

const TIPO_DO_DOCUMENTO: Record<TipoDeArquivoDaSessao, TipoDocumento> = {
  GRAVACAO: TipoDocumento.GRAVACAO_SESSAO,
  CONVERSA: TipoDocumento.CONVERSA_SESSAO,
  TRANSCRICAO: TipoDocumento.TRANSCRICAO_SESSAO,
};

const MIME: Record<TipoDeArquivoDaSessao, string> = {
  GRAVACAO: "video/mp4",
  CONVERSA: "text/plain",
  TRANSCRICAO: "text/vtt",
};

const NOME: Record<TipoDeArquivoDaSessao, string> = {
  GRAVACAO: "gravacao",
  CONVERSA: "conversa",
  TRANSCRICAO: "transcricao",
};

const ROTULO: Record<TipoDeArquivoDaSessao, string> = {
  GRAVACAO: "vídeo",
  CONVERSA: "conversa (chat)",
  TRANSCRICAO: "transcrição",
};

/** "2026.0142-gravacao-2026-12-16-1405.mp4", na hora de São Paulo. */
export function nomeDoArquivoDaSessao(
  numeroDoAto: string,
  arquivo: Pick<ArquivoDaGravacao, "tipo" | "extensao" | "inicio">,
  reserva: Date | null
): string {
  const quando = arquivo.inicio ?? reserva;
  let carimbo = "";
  if (quando) {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: FUSO,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(quando)
        .map((x) => [x.type, x.value])
    );
    carimbo = `-${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}`;
  }
  const extensao = arquivo.extensao.replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
  return `${numeroDoAto}-${NOME[arquivo.tipo]}${carimbo}.${extensao}`;
}

export type ResultadoDaGravacao = {
  /** o Zoom não tem gravação desta reunião */
  semGravacao: boolean;
  /** algum arquivo ainda está sendo processado no Zoom: tentar mais tarde */
  processando: boolean;
  arquivados: TipoDeArquivoDaSessao[];
  jaArquivados: number;
  /** arquivos acima do teto, deixados no Zoom */
  grandesDemais: number;
};

export type DependenciasDaGravacao = {
  consultar?: (idOuUuid: string) => Promise<GravacaoDaReuniao | null>;
  baixar?: (url: string, limiteBytes: number) => Promise<Buffer>;
};

function ehDuplicado(erro: unknown): boolean {
  return erro instanceof Prisma.PrismaClientKnownRequestError && erro.code === "P2002";
}

/**
 * Traz os arquivos da gravação de uma reunião do procedimento. `reuniao` é o
 * UUID da ocorrência (vem no aviso) ou o número da reunião (botão: a última
 * ocorrência). A reunião consultada tem de ser a do procedimento — o aviso é
 * assinado, mas a regra não depende disso.
 */
export async function arquivarGravacaoDaSessao(
  params: { atoId: string; reuniao: string; usuarioId: string | null; origem: string },
  dependencias: DependenciasDaGravacao = {}
): Promise<ResultadoDaGravacao> {
  const consultar = dependencias.consultar ?? consultarGravacoes;
  const baixar = dependencias.baixar ?? baixarArquivoDaGravacao;

  const ato = await db.ato.findUnique({
    where: { id: params.atoId },
    select: { id: true, numero: true, idReuniao: true },
  });
  if (!ato) throw new ErroDeNegocio("Procedimento não encontrado.");
  if (!ato.idReuniao) {
    throw new ErroDeNegocio("Este procedimento não tem sala no Zoom: não há gravação a buscar.");
  }

  const resultado: ResultadoDaGravacao = {
    semGravacao: false,
    processando: false,
    arquivados: [],
    jaArquivados: 0,
    grandesDemais: 0,
  };

  const gravacao = await consultar(params.reuniao);
  if (!gravacao || gravacao.arquivos.length === 0) {
    resultado.semGravacao = !gravacao || !gravacao.processando;
    resultado.processando = Boolean(gravacao?.processando);
    return resultado;
  }
  if (gravacao.idReuniao && gravacao.idReuniao !== ato.idReuniao) {
    throw new ErroDeNegocio("A gravação devolvida pelo Zoom é de outra reunião. Nada foi arquivado.");
  }
  resultado.processando = gravacao.processando;

  for (const arquivo of gravacao.arquivos) {
    const existente = await db.documento.findUnique({
      where: { idExterno: arquivo.id },
      select: { atoId: true },
    });
    if (existente) {
      resultado.jaArquivados++;
      continue;
    }
    if (arquivo.tamanhoBytes !== null && arquivo.tamanhoBytes > TAMANHO_MAXIMO_DA_GRAVACAO) {
      resultado.grandesDemais++;
      continue;
    }

    const conteudo = await baixar(arquivo.url, TAMANHO_MAXIMO_DA_GRAVACAO);
    const nomeArquivo = nomeDoArquivoDaSessao(ato.numero, arquivo, gravacao.inicio);
    const tipo = TIPO_DO_DOCUMENTO[arquivo.tipo];
    const guardado = await enviarArquivo({
      chave: montarChave(ato.id, tipo.toLowerCase(), nomeArquivo),
      conteudo,
      mimeType: MIME[arquivo.tipo],
    });

    let documentoId: string;
    try {
      const criado = await db.documento.create({
        data: {
          atoId: ato.id,
          tipo,
          idExterno: arquivo.id,
          nomeArquivo,
          chaveStorage: guardado.chave,
          mimeType: MIME[arquivo.tipo],
          tamanhoBytes: guardado.tamanhoBytes,
          hashSha256: guardado.hashSha256,
          emitidoPelaCamara: false,
        },
      });
      documentoId = criado.id;
    } catch (erro) {
      // o aviso e o botão correram juntos: o outro já arquivou este arquivo.
      // A cópia que acabou de subir não é de documento nenhum: sai do bucket.
      // Só se a chave for outra: na mesma chave, a cópia É a do documento.
      if (ehDuplicado(erro)) {
        const quemFicou = await db.documento.findUnique({
          where: { idExterno: arquivo.id },
          select: { chaveStorage: true },
        });
        if (quemFicou && quemFicou.chaveStorage !== guardado.chave) {
          await removerArquivo(guardado.chave).catch((e: unknown) =>
            console.error("[zoom] cópia duplicada não removida", guardado.chave, e)
          );
        }
        resultado.jaArquivados++;
        continue;
      }
      throw erro;
    }

    resultado.arquivados.push(arquivo.tipo);
    await registrarAuditoria({
      usuarioId: params.usuarioId,
      acao: "ARQUIVOU_GRAVACAO",
      entidade: "Documento",
      entidadeId: documentoId,
      metadados: { atoId: ato.id, origem: params.origem, tipo, hash: guardado.hashSha256 },
      ...(params.usuarioId ? {} : { semIdentificacao: true }),
    });
  }

  if (resultado.arquivados.length > 0) {
    const oQue = [...new Set(resultado.arquivados)].map((t) => ROTULO[t]).join(", ");
    await db.eventoAto.create({
      data: {
        atoId: ato.id,
        tipo: TipoEvento.DOCUMENTO_RECEBIDO,
        descricao: `Gravação da Sessão Privada de Conciliação trazida do Zoom e arquivada no repositório: ${oQue}.`,
        usuarioId: params.usuarioId,
      },
    });
  }
  if (resultado.grandesDemais > 0) {
    await db.eventoAto.create({
      data: {
        atoId: ato.id,
        tipo: TipoEvento.OBSERVACAO,
        descricao:
          "Um arquivo da gravação passou do tamanho máximo e ficou só no Zoom. Baixe pelo painel do Zoom antes que a retenção da conta o apague.",
        usuarioId: params.usuarioId,
      },
    });
  }

  return resultado;
}

/** Para o operador: o que aconteceu, numa frase. */
export function resumoDaBusca(r: ResultadoDaGravacao): string {
  if (r.arquivados.length > 0) {
    const oQue = [...new Set(r.arquivados)].map((t) => ROTULO[t]).join(", ");
    return `Gravação arquivada: ${oQue}.${r.processando ? " O Zoom ainda processa parte dos arquivos; busque de novo mais tarde." : ""}`;
  }
  if (r.processando) return "O Zoom ainda está processando a gravação. Tente de novo em alguns minutos.";
  if (r.jaArquivados > 0) return "A gravação desta sessão já está no repositório.";
  if (r.grandesDemais > 0) return "A gravação passou do tamanho máximo e ficou só no Zoom.";
  return "O Zoom não tem gravação desta sessão. Confira se ela foi gravada na nuvem (e não no computador).";
}
