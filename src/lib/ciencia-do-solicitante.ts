/**
 * Data de recebimento da Carta-Convite pelo Interessado Solicitante, e o
 * recálculo do prazo da documentação a partir dela (docs/02: o prazo conta do
 * RECEBIMENTO, não da emissão).
 *
 * Dois caminhos chegam aqui:
 *
 *   - o operador vincula o laudo ou comprovante e informa a data (manual);
 *   - a AR Online confirma a entrega da carta ao Solicitante (automático,
 *     decisão do cliente em 12/2026). A data é a de entrega que a própria
 *     AR Online informa.
 *
 * O automático nunca sobrescreve uma data já registrada: se o operador já
 * informou, vale a dele.
 */
import { Prisma, StatusEnvio, TipoDocumento, TipoEvento } from "@prisma/client";
import { db } from "./db";
import { calcularPrazoDocumentacao, FUSO } from "./prazos";

function formatarData(data: Date): string {
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeZone: FUSO }).format(data);
}

/** Grava a ciência no ato, recalcula o prazo e registra na linha do tempo. */
export async function registrarCiencia(
  tx: Prisma.TransactionClient,
  dados: { atoId: string; recebidoEm: Date; usuarioId: string | null; origem: string }
): Promise<Date> {
  const config = await tx.configuracaoSistema.findFirst();
  const prazo = calcularPrazoDocumentacao(dados.recebidoEm, config?.prazoDocumentacaoDias ?? 15);
  await tx.ato.update({
    where: { id: dados.atoId },
    data: { dataCienciaSolicitante: dados.recebidoEm, prazoDocumentacaoAte: prazo },
  });
  await tx.eventoAto.create({
    data: {
      atoId: dados.atoId,
      tipo: TipoEvento.OBSERVACAO,
      descricao:
        `Ciência do Interessado Solicitante em ${formatarData(dados.recebidoEm)}${dados.origem}. ` +
        `Prazo da documentação recalculado para ${formatarData(prazo)}.`,
      usuarioId: dados.usuarioId,
    },
  });
  return prazo;
}

/**
 * Marca o envio como entregue, na data que a AR Online informou. Se for a
 * Carta-Convite ao Solicitante e o ato ainda não tiver ciência registrada,
 * registra e recalcula o prazo.
 *
 * Idempotente: a AR Online manda vários avisos de entrega (Entregue,
 * Visualizado, Lido…) e reenvia os que falharam. Só o primeiro conta.
 */
export async function confirmarEntrega(dados: {
  envioId: string;
  recebidoEm: Date;
  usuarioId: string | null;
}): Promise<void> {
  await db.$transaction(async (tx) => {
    const marcado = await tx.envio.updateMany({
      where: { id: dados.envioId, entregueEm: null },
      data: { status: StatusEnvio.ENTREGUE, entregueEm: dados.recebidoEm },
    });
    if (marcado.count === 0) return;

    const envio = await tx.envio.findUniqueOrThrow({
      where: { id: dados.envioId },
      select: { atoId: true, documento: { select: { tipo: true } } },
    });
    if (envio.documento.tipo !== TipoDocumento.CARTA_CONVITE_SOLICITANTE) return;

    // só se ninguém registrou antes; a trava fica no próprio UPDATE
    const semCiencia = await tx.ato.updateMany({
      where: { id: envio.atoId, dataCienciaSolicitante: null },
      data: { dataCienciaSolicitante: dados.recebidoEm },
    });
    if (semCiencia.count === 0) return;

    await registrarCiencia(tx, {
      atoId: envio.atoId,
      recebidoEm: dados.recebidoEm,
      usuarioId: dados.usuarioId,
      origem: ", conforme a entrega confirmada pela AR Online",
    });
  });
}
