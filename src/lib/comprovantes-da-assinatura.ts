/**
 * Comprovantes da assinatura eletrônica pela ZapSign — pedido do cliente em
 * 12/2026: "baixar dentro do sistema o documento assinado com os respectivos
 * comprovantes e validação de assinatura digital", como já se faz com a
 * Carta-Convite e o comprovante da AR Online.
 *
 * Depois que o PDF assinado é arquivado, três coisas a mais:
 *
 *   1. o HISTÓRICO DE ATIVIDADES da ZapSign, em PDF (quem abriu, quem assinou,
 *      quando, como se identificou), arquivado como HISTORICO_ASSINATURA;
 *   2. a VALIDAÇÃO da assinatura digital do PDF assinado, pelo validador da
 *      ZapSign, gravada na operação;
 *   3. o PDF ÚNICO (ASSINADO_COM_COMPROVANTES): o assinado, o histórico e uma
 *      página com o resultado da validação, nessa ordem.
 *
 * O PDF único é cópia de consulta. Juntar páginas não transporta a
 * assinatura digital: o assinado original continua no repositório, intacto,
 * e é nele que a assinatura se verifica — a página de validação diz isso.
 *
 * Só para envios da ZapSign. Os antigos da D4Sign ficam como estão.
 *
 * Idempotente por etapa: o que já foi feito não se refaz, e o vínculo é por
 * UPDATE condicional — o webhook e o botão podem correr juntos.
 */
import { ProvedorAssinatura, StatusAssinatura, TipoDocumento, TipoEvento } from "@prisma/client";
import { paginaDeValidacao } from "@/documentos/validacao-da-assinatura";
import { registrarAuditoria } from "./auditoria";
import { db } from "./db";
import { juntarPdfs } from "./documento-unico";
import { timbrarComCodigoExistente } from "./emissao";
import { ErroDeNegocio } from "./erros";
import { formatarDataHora } from "./formato";
import { gerarPdf } from "./pdf";
import { baixarArquivo, calcularHash, enviarArquivo, montarChave } from "./storage";
import { guardarValidacao, lerValidacaoGuardada } from "./validacao-da-assinatura";
import {
  baixarHistorico,
  explicarFalhaDaZapSign,
  validarAssinaturaDoPdf,
  type ValidacaoDaAssinatura,
} from "./zapsign";

const NOME_DO_DOCUMENTO: Partial<Record<TipoDocumento, string>> = {
  ATA: "Ata de Sessão Privada de Conciliação",
  TERMO_ACORDO: "Termo de Acordo",
};

export type DependenciasDosComprovantes = {
  baixarHistorico?: (token: string) => Promise<Buffer>;
  validar?: (pdf: Buffer, nome: string) => Promise<ValidacaoDaAssinatura>;
};

export type ResultadoDosComprovantes = "gerado" | "ja_existe";

class JaVinculado extends Error {}

/** Guarda um PDF no repositório como documento do procedimento. */
async function guardarPdf(params: {
  atoId: string;
  tipo: TipoDocumento;
  nomeArquivo: string;
  conteudo: Buffer;
}) {
  const chave = montarChave(params.atoId, params.tipo.toLowerCase(), params.nomeArquivo);
  const guardado = await enviarArquivo({ chave, conteudo: params.conteudo, mimeType: "application/pdf" });
  return {
    atoId: params.atoId,
    tipo: params.tipo,
    nomeArquivo: params.nomeArquivo,
    chaveStorage: guardado.chave,
    mimeType: "application/pdf",
    tamanhoBytes: guardado.tamanhoBytes,
    hashSha256: guardado.hashSha256 || calcularHash(params.conteudo),
    emitidoPelaCamara: false,
  };
}

/**
 * Faz o que falta dos três passos e devolve "gerado" quando o PDF único
 * existe ao fim. Falha técnica sobe como exceção: quem chama decide se vira
 * mensagem na tela (botão) ou evento na linha do tempo (webhook).
 */
export async function gerarComprovantesDaAssinatura(
  operacaoId: string,
  usuarioId: string | null,
  dependencias: DependenciasDosComprovantes = {}
): Promise<ResultadoDosComprovantes> {
  const buscarHistorico = dependencias.baixarHistorico ?? baixarHistorico;
  const validar = dependencias.validar ?? validarAssinaturaDoPdf;

  const operacao = await db.operacaoAssinatura.findUnique({
    where: { id: operacaoId },
    include: {
      ato: { select: { numero: true } },
      documento: { select: { tipo: true, codigoVerificacao: true, nomeArquivo: true } },
      assinado: { select: { chaveStorage: true, nomeArquivo: true, hashSha256: true } },
      historico: { select: { chaveStorage: true } },
    },
  });
  if (!operacao) throw new ErroDeNegocio("Assinatura eletrônica não encontrada.");
  if (operacao.documentoUnicoId) return "ja_existe";
  if (operacao.provedor !== ProvedorAssinatura.ZAPSIGN) {
    throw new ErroDeNegocio("Os comprovantes da assinatura só são gerados para documentos assinados pela ZapSign.");
  }
  if (operacao.status !== StatusAssinatura.ARQUIVADA || !operacao.assinado) {
    throw new ErroDeNegocio("O documento ainda não voltou assinado da ZapSign.");
  }

  const atoId = operacao.atoId;
  const base =
    operacao.documento.codigoVerificacao ?? operacao.documento.nomeArquivo.replace(/\.pdf$/i, "");
  const assinado = await baixarArquivo(operacao.assinado.chaveStorage);

  // ---------------------------------------------------------- 1. histórico
  let historico: Buffer;
  if (operacao.historico) {
    historico = await baixarArquivo(operacao.historico.chaveStorage);
  } else {
    historico = await buscarHistorico(operacao.identificadorExterno);
    const dados = await guardarPdf({
      atoId,
      tipo: TipoDocumento.HISTORICO_ASSINATURA,
      nomeArquivo: `${base}-historico-zapsign.pdf`,
      conteudo: historico,
    });
    const criado = await db
      .$transaction(async (tx) => {
        const documento = await tx.documento.create({ data: dados });
        const vinculado = await tx.operacaoAssinatura.updateMany({
          where: { id: operacao.id, historicoId: null },
          data: { historicoId: documento.id },
        });
        if (vinculado.count === 0) throw new JaVinculado();
        await tx.eventoAto.create({
          data: {
            atoId,
            tipo: TipoEvento.DOCUMENTO_RECEBIDO,
            descricao: `Histórico de atividades da ZapSign arquivado: ${base}.`,
            usuarioId,
          },
        });
        return documento;
      })
      .catch((erro: unknown) => {
        if (erro instanceof JaVinculado) return null;
        throw erro;
      });
    if (criado) {
      await registrarAuditoria({
        usuarioId,
        acao: "ARQUIVOU_ASSINADO",
        entidade: "Documento",
        entidadeId: criado.id,
        metadados: { atoId, origem: "zapsign", tipo: TipoDocumento.HISTORICO_ASSINATURA },
        ...(usuarioId ? {} : { semIdentificacao: true }),
      });
    }
  }

  // ---------------------------------------------------------- 2. validação
  let validacao: ValidacaoDaAssinatura;
  let validadaEm: Date;
  if (operacao.assinaturaValida !== null && operacao.validadaEm) {
    validacao = lerValidacaoGuardada(operacao.assinaturaValida, operacao.validacaoDetalhe);
    validadaEm = operacao.validadaEm;
  } else {
    validacao = await validar(assinado, operacao.assinado.nomeArquivo);
    validadaEm = new Date();
    await db.operacaoAssinatura.update({
      where: { id: operacao.id },
      data: {
        assinaturaValida: validacao.valida,
        validacaoDetalhe: guardarValidacao(validacao),
        validadaEm,
      },
    });
    await db.eventoAto.create({
      data: {
        atoId,
        tipo: TipoEvento.OBSERVACAO,
        descricao: validacao.valida
          ? `Assinatura digital de ${base} conferida pelo validador da ZapSign: válida.`
          : `Atenção: o validador da ZapSign não confirmou a assinatura digital de ${base}. Resposta: ${validacao.mensagem}`,
        usuarioId,
      },
    });
    await registrarAuditoria({
      usuarioId,
      acao: "VALIDOU_ASSINATURA",
      entidade: "OperacaoAssinatura",
      entidadeId: operacao.id,
      metadados: { atoId, valida: validacao.valida, hash: operacao.assinado.hashSha256 },
      ...(usuarioId ? {} : { semIdentificacao: true }),
    });
  }

  // ------------------------------------------------------- 3. PDF único
  const pagina = await gerarPdf({
    html: await timbrarComCodigoExistente(
      paginaDeValidacao({
        numeroDoAto: operacao.ato.numero,
        documento: NOME_DO_DOCUMENTO[operacao.documento.tipo] ?? operacao.documento.nomeArquivo,
        codigoDoDocumento: base,
        nomeDoArquivoAssinado: operacao.assinado.nomeArquivo,
        hashDoAssinado: operacao.assinado.hashSha256,
        valida: validacao.valida,
        mensagem: validacao.mensagem,
        autoridade: validacao.autoridade,
        certificado: validacao.certificado,
        dataDaAssinatura: validacao.dataDaAssinatura,
        validadaEm: formatarDataHora(validadaEm),
      }),
      base
    ),
  });

  const unico = await juntarPdfs([assinado, historico, pagina]);
  const dados = await guardarPdf({
    atoId,
    tipo: TipoDocumento.ASSINADO_COM_COMPROVANTES,
    nomeArquivo: `${base}-assinado-com-comprovantes.pdf`,
    conteudo: unico,
  });

  const documento = await db
    .$transaction(async (tx) => {
      const criado = await tx.documento.create({ data: dados });
      const vinculado = await tx.operacaoAssinatura.updateMany({
        where: { id: operacao.id, documentoUnicoId: null },
        data: { documentoUnicoId: criado.id },
      });
      if (vinculado.count === 0) throw new JaVinculado();
      await tx.eventoAto.create({
        data: {
          atoId,
          tipo: TipoEvento.DOCUMENTO_RECEBIDO,
          descricao: `Documento único gerado: ${base} assinado, com o histórico da ZapSign e a validação da assinatura digital.`,
          usuarioId,
        },
      });
      return criado;
    })
    .catch((erro: unknown) => {
      if (erro instanceof JaVinculado) return null;
      throw erro;
    });

  if (!documento) return "ja_existe";

  await registrarAuditoria({
    usuarioId,
    acao: "GEROU_DOCUMENTO",
    entidade: "Documento",
    entidadeId: documento.id,
    metadados: { atoId, operacaoId: operacao.id, tipo: TipoDocumento.ASSINADO_COM_COMPROVANTES },
    ...(usuarioId ? {} : { semIdentificacao: true }),
  });
  return "gerado";
}

/** Frase para o operador a partir de qualquer falha da geração. */
export function explicarFalhaDosComprovantes(erro: unknown): string {
  if (erro instanceof ErroDeNegocio) return erro.message;
  return explicarFalhaDaZapSign(erro);
}

/**
 * Versão que nunca lança: chamada logo depois de arquivar o assinado, sem
 * arriscar o arquivamento. Falha vira evento na linha do tempo, e a tela
 * oferece o botão para gerar de novo.
 */
export async function tentarGerarComprovantesDaAssinatura(
  operacaoId: string,
  usuarioId: string | null,
  dependencias: DependenciasDosComprovantes = {}
): Promise<void> {
  try {
    await gerarComprovantesDaAssinatura(operacaoId, usuarioId, dependencias);
  } catch (erro) {
    console.error("[comprovantes-da-assinatura] falha ao gerar", operacaoId, erro);
    try {
      const operacao = await db.operacaoAssinatura.findUnique({
        where: { id: operacaoId },
        select: { atoId: true },
      });
      if (!operacao) return;
      await db.eventoAto.create({
        data: {
          atoId: operacao.atoId,
          tipo: TipoEvento.OBSERVACAO,
          descricao: `Os comprovantes da assinatura não foram gerados: ${explicarFalhaDosComprovantes(erro)} Use o botão "Gerar assinado + comprovantes" no documento.`,
          usuarioId,
        },
      });
    } catch (erroAoRegistrar) {
      console.error("[comprovantes-da-assinatura] falha ao registrar o evento", operacaoId, erroAoRegistrar);
    }
  }
}
