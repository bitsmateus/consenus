/**
 * Arquiva no procedimento a prova de entrega de um envio pela AR Online.
 *
 * Duas provas, conforme o canal (ver provaDeEntrega em ar-online.ts):
 *
 *   - e-mail: o **laudo de AR**, como sempre foi (docs/02);
 *   - só WhatsApp: o **comprovante de entrega**, porque a AR Online não emite
 *     laudo de WhatsApp. É o caso da Carta-Convite ao Interessado Solicitante
 *     desde 12/2026.
 *
 * Usado pelo webhook, quando a AR Online avisa a entrega, e pelo botão
 * "Buscar comprovante" da tela do procedimento, para quando o aviso não veio
 * ou chegou antes de o comprovante estar pronto.
 *
 * Nada do que chega no aviso vira conteúdo: o arquivo é sempre baixado da API
 * da AR Online, autenticado, pelo protocolo que já estava gravado aqui.
 */
import { TipoDocumento, TipoEvento } from "@prisma/client";
import { baixarComprovante, baixarLaudo, provaDeEntrega } from "./ar-online";
import { registrarAuditoria } from "./auditoria";
import { db } from "./db";
import { tentarGerarDocumentoUnico } from "./documento-unico";
import { calcularHash, enviarArquivo, montarChave } from "./storage";

class JaArquivado extends Error {}

export type EnvioParaArquivar = {
  id: string;
  atoId: string;
  protocoloExterno: string;
  canaisExternos: string[];
};

/**
 * "arquivado" quando o PDF foi guardado e vinculado ao envio;
 * "indisponivel" quando a AR Online ainda não liberou o comprovante.
 * Falha técnica sobe como exceção.
 */
export async function arquivarProvaDeEntrega(
  envio: EnvioParaArquivar,
  usuarioId: string | null
): Promise<"arquivado" | "indisponivel"> {
  const protocolo = envio.protocoloExterno;
  const prova = provaDeEntrega(envio.canaisExternos);

  const pdf =
    prova === "laudo" ? await baixarLaudo(protocolo) : await baixarComprovante(protocolo);
  if (!pdf) return "indisponivel";

  const tipo = prova === "laudo" ? TipoDocumento.LAUDO_AR : TipoDocumento.COMPROVANTE_ENTREGA;
  const nomeArquivo =
    prova === "laudo" ? `laudo-ar-${protocolo}.pdf` : `comprovante-entrega-${protocolo}.pdf`;
  const chave = montarChave(envio.atoId, tipo, nomeArquivo);

  await enviarArquivo({ chave, conteudo: pdf, mimeType: "application/pdf" });

  const documento = await db
    .$transaction(async (tx) => {
      const criado = await tx.documento.create({
        data: {
          atoId: envio.atoId,
          tipo,
          nomeArquivo,
          chaveStorage: chave,
          mimeType: "application/pdf",
          tamanhoBytes: pdf.length,
          hashSha256: calcularHash(pdf),
          emitidoPelaCamara: false,
        },
      });
      // a trava contra arquivar duas vezes: o webhook e o botão podem correr
      // juntos. Só vincula se ninguém vinculou antes; senão desfaz tudo.
      const vinculado = await tx.envio.updateMany({
        where: { id: envio.id, comprovanteId: null },
        data: { comprovanteId: criado.id },
      });
      if (vinculado.count === 0) throw new JaArquivado();

      await tx.eventoAto.create({
        data: {
          atoId: envio.atoId,
          tipo: TipoEvento.DOCUMENTO_RECEBIDO,
          descricao:
            prova === "laudo"
              ? "Laudo de AR arquivado automaticamente pela AR Online."
              : "Comprovante de entrega do WhatsApp baixado da AR Online e arquivado.",
          usuarioId,
        },
      });
      return criado;
    })
    .catch((erro: unknown) => {
      if (erro instanceof JaArquivado) return null;
      throw erro;
    });

  // já arquivado por outra chamada: nada a fazer, e não é erro
  if (!documento) return "arquivado";

  await registrarAuditoria({
    usuarioId,
    acao: "ARQUIVOU_ASSINADO",
    entidade: "Documento",
    entidadeId: documento.id,
    metadados: { origem: "ar-online", protocolo, prova },
    ...(usuarioId ? {} : { semIdentificacao: true }),
  });

  // a carta e a prova juntas num PDF só (pedido do cliente em 12/2026)
  await tentarGerarDocumentoUnico(envio.id, usuarioId);

  return "arquivado";
}
