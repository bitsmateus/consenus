/**
 * Documento único: a Carta-Convite seguida da prova de entrega da AR Online
 * (comprovante do WhatsApp ou laudo do e-mail), num PDF só. Pedido do cliente
 * em 12/2026, para ter num arquivo a carta e a prova de que ela chegou.
 *
 * É um documento A MAIS. Os originais ficam no repositório, intactos:
 *
 *   - a carta tem o próprio código de verificação (CO-CC) e o hash dela é o
 *     que a página de verificação confere;
 *   - o comprovante é o arquivo que a AR Online emitiu. Copiar as páginas para
 *     outro PDF não leva junto uma eventual assinatura digital dele, então o
 *     original continua sendo a prova com validade própria.
 *
 * Gerado sozinho assim que a prova de entrega é arquivada (webhook, botão
 * "Buscar comprovante" ou vínculo manual do laudo). Falha aqui nunca derruba
 * o arquivamento da prova: vira evento na linha do tempo, e a tela oferece o
 * botão para gerar de novo.
 */
import { TipoDocumento, TipoEvento } from "@prisma/client";
import { PDFDocument } from "pdf-lib";
import { registrarAuditoria } from "./auditoria";
import { db } from "./db";
import { ErroDeNegocio } from "./erros";
import { baixarArquivo, calcularHash, enviarArquivo, montarChave } from "./storage";

const CARTAS: TipoDocumento[] = [
  TipoDocumento.CARTA_CONVITE_SOLICITANTE,
  TipoDocumento.CARTA_CONVITE_CONVIDADO,
];

/** Só a Carta-Convite ganha documento único. */
export function envioTemDocumentoUnico(tipoDoDocumentoEnviado: TipoDocumento): boolean {
  return CARTAS.includes(tipoDoDocumentoEnviado);
}

/** Junta os PDFs na ordem dada, página por página. */
export async function juntarPdfs(partes: Buffer[]): Promise<Buffer> {
  const final = await PDFDocument.create();
  for (const parte of partes) {
    // ignoreEncryption: o comprovante pode vir protegido contra edição, o que
    // não impede copiar as páginas para um arquivo novo
    const origem = await PDFDocument.load(parte, { ignoreEncryption: true });
    const paginas = await final.copyPages(origem, origem.getPageIndices());
    for (const pagina of paginas) final.addPage(pagina);
  }
  return Buffer.from(await final.save());
}

class JaGerado extends Error {}

export type ResultadoDoDocumentoUnico = "gerado" | "ja_existe";

/**
 * Monta e arquiva o documento único de um envio. Exige a carta e a prova de
 * entrega já arquivadas, as duas em PDF.
 */
export async function gerarDocumentoUnico(
  envioId: string,
  usuarioId: string | null
): Promise<ResultadoDoDocumentoUnico> {
  const envio = await db.envio.findUnique({
    where: { id: envioId },
    select: {
      id: true,
      atoId: true,
      documentoUnicoId: true,
      documento: {
        select: { tipo: true, codigoVerificacao: true, chaveStorage: true, mimeType: true, nomeArquivo: true },
      },
      comprovante: { select: { chaveStorage: true, mimeType: true } },
    },
  });
  if (!envio) throw new ErroDeNegocio("Envio não encontrado.");
  if (envio.documentoUnicoId) return "ja_existe";
  if (!envioTemDocumentoUnico(envio.documento.tipo)) {
    throw new ErroDeNegocio("O documento único é só da Carta-Convite.");
  }
  if (!envio.comprovante) {
    throw new ErroDeNegocio("A prova de entrega deste envio ainda não foi arquivada.");
  }
  if (envio.documento.mimeType !== "application/pdf" || envio.comprovante.mimeType !== "application/pdf") {
    throw new ErroDeNegocio(
      "A carta e a prova de entrega precisam estar em PDF para virar um documento único."
    );
  }

  const pdf = await juntarPdfs([
    await baixarArquivo(envio.documento.chaveStorage),
    await baixarArquivo(envio.comprovante.chaveStorage),
  ]);

  const base = envio.documento.codigoVerificacao ?? envio.documento.nomeArquivo.replace(/\.pdf$/i, "");
  const nomeArquivo = `${base}-com-comprovante.pdf`;
  const chave = montarChave(envio.atoId, TipoDocumento.CARTA_COM_COMPROVANTE, nomeArquivo);
  await enviarArquivo({ chave, conteudo: pdf, mimeType: "application/pdf" });

  const documento = await db
    .$transaction(async (tx) => {
      const criado = await tx.documento.create({
        data: {
          atoId: envio.atoId,
          tipo: TipoDocumento.CARTA_COM_COMPROVANTE,
          nomeArquivo,
          chaveStorage: chave,
          mimeType: "application/pdf",
          tamanhoBytes: pdf.length,
          hashSha256: calcularHash(pdf),
          emitidoPelaCamara: false,
        },
      });
      // webhook e botão podem correr juntos: só o primeiro vincula
      const vinculado = await tx.envio.updateMany({
        where: { id: envio.id, documentoUnicoId: null },
        data: { documentoUnicoId: criado.id },
      });
      if (vinculado.count === 0) throw new JaGerado();

      await tx.eventoAto.create({
        data: {
          atoId: envio.atoId,
          tipo: TipoEvento.DOCUMENTO_RECEBIDO,
          descricao: `Documento único gerado: ${base} com o comprovante de entrega.`,
          usuarioId,
        },
      });
      return criado;
    })
    .catch((erro: unknown) => {
      if (erro instanceof JaGerado) return null;
      throw erro;
    });

  if (!documento) return "ja_existe";

  await registrarAuditoria({
    usuarioId,
    acao: "GEROU_DOCUMENTO",
    entidade: "Documento",
    entidadeId: documento.id,
    metadados: { atoId: envio.atoId, envioId: envio.id, tipo: TipoDocumento.CARTA_COM_COMPROVANTE },
    ...(usuarioId ? {} : { semIdentificacao: true }),
  });
  return "gerado";
}

/**
 * Versão que nunca lança: para chamar logo depois de arquivar a prova de
 * entrega, sem arriscar o arquivamento. Falha vira evento na linha do tempo.
 */
export async function tentarGerarDocumentoUnico(envioId: string, usuarioId: string | null): Promise<void> {
  try {
    const envio = await db.envio.findUnique({
      where: { id: envioId },
      select: { atoId: true, documento: { select: { tipo: true } } },
    });
    if (!envio || !envioTemDocumentoUnico(envio.documento.tipo)) return;
    try {
      await gerarDocumentoUnico(envioId, usuarioId);
    } catch (erro) {
      console.error("[documento-unico] falha ao gerar", envioId, erro);
      await db.eventoAto.create({
        data: {
          atoId: envio.atoId,
          tipo: TipoEvento.OBSERVACAO,
          descricao:
            erro instanceof ErroDeNegocio
              ? `Documento único não gerado: ${erro.message}`
              : "Não foi possível gerar o documento único (carta + comprovante). Use o botão \"Gerar documento único\" no envio.",
          usuarioId,
        },
      });
    }
  } catch (erro) {
    console.error("[documento-unico] falha inesperada", envioId, erro);
  }
}
